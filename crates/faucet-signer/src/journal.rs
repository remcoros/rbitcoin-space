//! A payment is its own reservation. No path deletes or replaces the input or request.
use std::path::Path;

use bitcoin::{OutPoint, Transaction, Txid, consensus};
use faucet_protocol::{Receipt, SignerConfig};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, TransactionBehavior, params};

use crate::{
    Error, Result, Status,
    wallet::{Coin, Signed},
};

pub const DAY: u64 = 86_400;
const BATCH: usize = 32;

pub enum Purpose<'a> {
    Claim { account: &'a str, id: &'a str },
    Split,
    Sweep,
}

pub struct Payment {
    pub tx: Transaction,
    pub fee: u64,
    pub sweep: bool,
    pub retry: u64,
    pub conflict: bool,
}

#[derive(Default)]
pub struct Counts {
    pub pending: u64,
    pub unresolved: u64,
    pub unconfirmed: u64,
    pub confirmed: u64,
}

pub struct Journal(Connection);

fn receipt(row: &Row<'_>) -> rusqlite::Result<Receipt> {
    Ok(Receipt {
        id: row.get(0)?,
        txid: row.get(1)?,
        amount: row.get(2)?,
        created: row.get(3)?,
        state: row.get(4)?,
    })
}

fn slots(conn: &Connection, now: u64) -> Result<u32> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM payments WHERE kind='claim' AND
         (state IN ('pending','unresolved') OR submitted+?1>?2)",
        params![DAY, now],
        |r| r.get(0),
    )?)
}

// Do not rely on an expired slot until the node has verified the transaction
// at or beyond expiry. Confirmed transactions follow the reorg scanning queue.
fn unverified(conn: &Connection, now: u64) -> Result<u32> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM payments WHERE kind='claim' AND state='submitted'
          AND submitted<=?2-?1 AND verified<submitted+?1",
        params![DAY, now],
        |r| r.get(0),
    )?)
}

fn eligible(conn: &Connection, cfg: &SignerConfig, account: &str, now: u64) -> Result<bool> {
    let repeat = cfg.operator.as_deref() == Some(account);
    Ok(conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM payments WHERE account=?1 AND
        (state IN ('pending','unresolved') OR (NOT ?2 AND (?3=0 OR submitted+?3>?4))))",
        params![account, repeat, DAY * u64::from(cfg.repeat_days), now],
        |r| r.get(0),
    )?)
}

impl Journal {
    pub fn open(path: &Path, address: &str, create: bool) -> Result<Self> {
        if create {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(path)?;
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
        if create {
            db.execute_batch(include_str!("schema.sql"))?;
            db.execute("INSERT INTO identity VALUES(?)", [address])?;
        }
        let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let owner: String = db.query_row("SELECT address FROM identity", [], |r| r.get(0))?;
        if version != 1 || owner != address {
            return Err(Error::Identity);
        }
        Ok(Self(db))
    }

    pub fn slots(&self, now: u64) -> Result<u32> {
        slots(&self.0, now)
    }

    pub fn eligible(&self, cfg: &SignerConfig, account: &str, now: u64) -> Result<bool> {
        eligible(&self.0, cfg, account, now)
    }

    pub fn submitted_after(&self, account: &str, through: i64) -> Result<Vec<(i64, Txid)>> {
        // Rows can leave the submitted set as they confirm. An offset would skip their successors.
        let mut query = self.0.prepare(
            "SELECT rowid,txid FROM payments WHERE account=?1 AND state='submitted'
             AND rowid>?2 ORDER BY rowid LIMIT ?3",
        )?;
        let mut rows = query.query(params![account, through, BATCH])?;
        let mut page = Vec::new();
        while let Some(row) = rows.next()? {
            let txid = row
                .get::<_, String>(1)?
                .parse()
                .map_err(|_| Error::Storage)?;
            page.push((row.get(0)?, txid));
        }
        Ok(page)
    }

    pub fn expired_slots(&self, cfg: &SignerConfig, now: u64, used: u32) -> Result<Vec<Txid>> {
        let mut ids = Vec::new();
        let held = used.saturating_add(unverified(&self.0, now)?);
        if held >= cfg.limit {
            let need = (held - cfg.limit + 1).min(BATCH as u32);
            let mut query = self.0.prepare(
                "SELECT txid FROM payments WHERE kind='claim' AND state='submitted'
                 AND submitted<=?2-?1 AND verified<submitted+?1 ORDER BY checked LIMIT ?3",
            )?;
            let mut rows = query.query(params![DAY, now, need])?;
            while let Some(row) = rows.next()? {
                let id = row
                    .get::<_, String>(0)?
                    .parse()
                    .map_err(|_| Error::Storage)?;
                ids.push(id);
            }
        }
        Ok(ids)
    }

    pub fn find(&self, account: &str, id: &str) -> Result<Option<Receipt>> {
        let payment = self
            .0
            .query_row(
                "SELECT request,txid,amount,created,state,account FROM payments WHERE request=?",
                [id],
                |r| Ok((receipt(r)?, r.get::<_, String>(5)?)),
            )
            .optional()?;
        match payment {
            Some((_, owner)) if owner != account => Err(Error::Ineligible),
            other => Ok(other.map(|(r, _)| r)),
        }
    }

    pub fn history(&self, account: &str) -> Result<Vec<Receipt>> {
        let mut stmt = self.0.prepare(
            "SELECT request,txid,amount,created,state FROM payments WHERE account=?
            ORDER BY created DESC,rowid DESC LIMIT 50",
        )?;
        Ok(stmt
            .query_map([account], receipt)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn counts(&self) -> Result<Counts> {
        let mut counts = Counts::default();
        let mut stmt = self
            .0
            .prepare("SELECT state, COUNT(*) FROM payments GROUP BY state")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let count = row.get(1)?;
            match row.get::<_, String>(0)?.as_str() {
                "pending" => counts.pending = count,
                "unresolved" => counts.unresolved = count,
                "submitted" => counts.unconfirmed = count,
                "confirmed" => counts.confirmed = count,
                _ => return Err(Error::Storage),
            }
        }
        Ok(counts)
    }

    pub fn can_split(&self, now: u64) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM payments WHERE kind='split'
              AND (state!='confirmed' OR created+3600>?))",
            [now],
            |r| r.get(0),
        )?)
    }

    pub fn reserved(&self, coin: &Coin) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM inputs WHERE parent=? AND vout=?)",
            params![coin.outpoint.txid.to_string(), coin.outpoint.vout],
            |r| r.get(0),
        )?)
    }

    pub fn recorded_value(&self, point: OutPoint) -> Result<Option<u64>> {
        Ok(self
            .0
            .query_row(
                "SELECT value FROM change WHERE parent=? AND vout=?",
                params![point.txid.to_string(), point.vout],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn change(&self, require_all: bool, offset: usize) -> Result<(Vec<Coin>, bool)> {
        let cap = if require_all {
            crate::node::MAX_RETIRED_CHANGE
        } else {
            crate::wallet::MAX_INPUTS
        };
        let mut stmt = self.0.prepare(
            "SELECT c.parent,c.vout,c.value FROM change c LEFT JOIN inputs i USING(parent,vout)
             WHERE i.child IS NULL ORDER BY c.value DESC,c.parent,c.vout LIMIT ? OFFSET ?",
        )?;
        let mut rows = stmt.query([cap + 1, if require_all { 0 } else { offset }])?;
        let mut coins = Vec::new();
        while let Some(row) = rows.next()? {
            if coins.len() == cap {
                return if require_all {
                    Err(Error::Storage)
                } else {
                    Ok((coins, true))
                };
            }
            let txid = row
                .get::<_, String>(0)?
                .parse()
                .map_err(|_| Error::Storage)?;
            coins.push(Coin {
                outpoint: OutPoint {
                    txid,
                    vout: row.get(1)?,
                },
                value: row.get(2)?,
                confirmed: false,
                change: true,
            });
        }
        Ok((coins, false))
    }

    pub fn depth(&self, mut id: Txid, members: &[Txid]) -> Result<usize> {
        let mut query = self
            .0
            .prepare("SELECT parent FROM inputs WHERE child=? AND is_change")?;
        let mut depth = 1;
        // An unconfirmed extension always spends a single change output.
        while let Some(parent) = query
            .query_row([id.to_string()], |r| r.get::<_, String>(0))
            .optional()?
        {
            id = parent.parse().map_err(|_| Error::Storage)?;
            if !members.contains(&id) {
                break;
            }
            depth += 1;
            if depth > members.len() {
                return Err(Error::Storage);
            }
        }
        Ok(depth)
    }

    // An evicted sibling is still reserved. Do not extend its surviving branch.
    pub fn cluster_claims(&self, members: &[Txid], recovering: bool) -> Result<u32> {
        let mut count = 0;
        let mut payment = self.0.prepare("SELECT kind FROM payments WHERE txid=?")?;
        let mut children = self.0.prepare("SELECT child FROM inputs WHERE parent=?")?;
        for member in members {
            let id = member.to_string();
            let kind: Option<String> = payment.query_row([&id], |r| r.get(0)).optional()?;
            if kind.as_deref() == Some("claim") {
                count += 1;
            }
            if recovering {
                continue;
            }
            let mut rows = children.query([&id])?;
            while let Some(row) = rows.next()? {
                let child = row
                    .get::<_, String>(0)?
                    .parse()
                    .map_err(|_| Error::Storage)?;
                if !members.contains(&child) {
                    return Err(Error::Waiting);
                }
            }
        }
        Ok(count)
    }

    pub fn commit(
        &mut self,
        cfg: &SignerConfig,
        purpose: Purpose<'_>,
        inputs: &[Coin],
        signed: &Signed,
        now: u64,
    ) -> Result<()> {
        let db = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (kind, request, account, amount) = match purpose {
            Purpose::Claim { account, id } => {
                let used = slots(&db, now)?;
                if used >= cfg.limit {
                    return Err(Error::Limit);
                }
                if used.saturating_add(unverified(&db, now)?) >= cfg.limit {
                    return Err(Error::Waiting);
                }
                if !eligible(&db, cfg, account, now)? {
                    return Err(Error::Ineligible);
                }
                ("claim", Some(id), Some(account), Some(cfg.payout))
            }
            Purpose::Split => ("split", None, None, None),
            Purpose::Sweep => ("sweep", None, None, None),
        };
        let txid = signed.tx.compute_txid().to_string();
        db.execute(
            "INSERT INTO payments(txid,raw,kind,fee,created,request,account,amount)
             VALUES(?,?,?,?,?,?,?,?)",
            params![
                txid,
                consensus::serialize(&signed.tx),
                kind,
                signed.fee,
                now,
                request,
                account,
                amount
            ],
        )?;
        for c in inputs {
            db.execute(
                "INSERT INTO inputs VALUES(?,?,?,?,?)",
                params![
                    c.outpoint.txid.to_string(),
                    c.outpoint.vout,
                    c.value,
                    c.change,
                    txid
                ],
            )?;
        }
        for c in &signed.change {
            db.execute(
                "INSERT INTO change VALUES(?,?,?)",
                params![txid, c.outpoint.vout, c.value],
            )?;
        }
        db.commit()?;
        Ok(())
    }

    pub fn recovery_remaining(&self, cfg: &SignerConfig) -> Result<u64> {
        if !cfg.recovery {
            return Ok(0);
        }
        Ok(self.0.query_row(
            "SELECT COUNT(*) FROM payments WHERE restored IS NOT ?",
            [&cfg.version],
            |r| r.get(0),
        )?)
    }

    pub fn due(&self, cfg: &SignerConfig, now: u64, manual: bool) -> Result<Vec<Txid>> {
        let mut ids = Vec::new();
        // Every restore gets a fresh policy version. Successful observations are
        // checkpointed, so a restart resumes the scan while failed reads rotate.
        if cfg.recovery {
            let mut stmt = self.0.prepare(
                "SELECT txid FROM payments WHERE restored IS NOT ? ORDER BY checked,rowid LIMIT ?",
            )?;
            let mut rows = stmt.query(params![cfg.version, BATCH])?;
            while let Some(row) = rows.next()? {
                ids.push(
                    row.get::<_, String>(0)?
                        .parse()
                        .map_err(|_| Error::Storage)?,
                );
            }
            if !ids.is_empty() {
                return Ok(ids);
            }
        }
        // A cancelled batch must resume with the least recently attempted rows.
        let mut stmt = self.0.prepare(
            "WITH active AS (
                SELECT txid,checked,rowid AS seq FROM payments
                 WHERE state IN ('pending','unresolved','submitted') AND (?1 OR checked+10<=?2)
                 ORDER BY checked,seq LIMIT ?3
             ), settled AS (
                SELECT txid,checked,rowid AS seq FROM payments
                 WHERE state='confirmed' AND (?1 OR checked+10<=?2)
                 ORDER BY checked,seq LIMIT 4
             )
             SELECT * FROM active UNION ALL SELECT * FROM settled ORDER BY checked,seq",
        )?;
        let mut rows = stmt.query(params![manual, now, BATCH])?;
        while let Some(row) = rows.next()? {
            ids.push(
                row.get::<_, String>(0)?
                    .parse()
                    .map_err(|_| Error::Storage)?,
            );
        }
        Ok(ids)
    }

    pub fn load(&self, id: Txid) -> Result<Payment> {
        let (raw, fee, sweep, retry, conflict) = self.0.query_row(
            "SELECT raw,fee,kind='sweep',retry,conflict FROM payments WHERE txid=?",
            [id.to_string()],
            |r| {
                Ok((
                    r.get::<_, Vec<u8>>(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                ))
            },
        )?;
        let tx: Transaction = consensus::deserialize(&raw).map_err(|_| Error::Storage)?;
        if tx.compute_txid() != id {
            return Err(Error::Storage);
        }
        Ok(Payment {
            tx,
            fee,
            sweep,
            retry,
            conflict,
        })
    }

    pub fn input(&self, point: OutPoint) -> Result<(u64, bool)> {
        Ok(self.0.query_row(
            "SELECT value,is_change FROM inputs WHERE parent=? AND vout=?",
            params![point.txid.to_string(), point.vout],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn attempt(&self, id: Txid, now: u64) -> Result<()> {
        self.0.execute(
            "UPDATE payments SET retry=?1+MIN(3600,10 << MIN(attempts,9)),
             attempts=attempts+1 WHERE txid=?2",
            params![now, id.to_string()],
        )?;
        Ok(())
    }

    pub fn conflict(&self, id: Txid) -> Result<()> {
        self.0.execute(
            "UPDATE payments SET conflict=1 WHERE txid=?",
            [id.to_string()],
        )?;
        Ok(())
    }

    pub fn deferred(&self, id: Txid, now: u64) -> Result<()> {
        self.0.execute(
            "UPDATE payments SET checked=?1,restored=NULL WHERE txid=?2",
            params![now, id.to_string()],
        )?;
        Ok(())
    }

    pub fn observe(
        &self,
        id: Txid,
        status: Status,
        now: u64,
        restored: Option<&str>,
    ) -> Result<()> {
        let state = match status {
            Status::Missing => "unresolved",
            Status::Confirmed => "confirmed",
            Status::Mempool => "submitted",
        };
        self.0.execute(
            "UPDATE payments SET checked=?1,verified=?1,state=?2,restored=?4,
             submitted=CASE WHEN ?2='unresolved' THEN submitted ELSE COALESCE(submitted,?1) END,
             conflict=CASE WHEN ?2='unresolved' THEN conflict ELSE 0 END WHERE txid=?3",
            params![now, state, id.to_string(), restored],
        )?;
        Ok(())
    }
}
