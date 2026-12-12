//! Single wallet owner. The web process can request a fixed payout and read its receipts.
//! Only the separate management socket accepts retirement requests.

mod admin;
mod daemon;
mod funding;
mod journal;
mod node;
mod reader;
mod recovery;
mod wallet;

use bitcoin::{OutPoint, Transaction, Txid};
use faucet_protocol::{Receipt, Reply, Request, SignerConfig};
use journal::{Journal, Purpose};
use node::{Cluster, Limits, Status};
use std::{fs::File, path::Path};
use wallet::{Coin, Target, Wallet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Error {
    Node,
    Identity,
    Funds,
    Fee,
    Destination,
    Policy,
    Storage,
    Rejected,
    Ineligible,
    Limit,
    Waiting,
    Stale,
    Retired,
    Paused,
    Recovery,
    Busy,
}

type Result<T> = std::result::Result<T, Error>;

impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::Storage
    }
}

trait Chain {
    fn deposits_limited(&self) -> bool {
        false
    }
    async fn policy(&self) -> Result<Limits>;
    async fn funds(&self, wallet: &Wallet, change: &[Coin]) -> Result<(Vec<Coin>, u64)>;
    async fn unspent(&self, wallet: &Wallet, outpoint: OutPoint) -> Result<Option<Coin>>;
    async fn status(&self, txid: Txid) -> Result<Status>;
    async fn cluster(&self, txid: Txid) -> Result<Cluster>;
    async fn preflight(&self, tx: &Transaction) -> Result<()>;
    async fn submit(&self, tx: &Transaction) -> Result<()>;
}

impl Error {
    fn code(self) -> &'static str {
        match self {
            Self::Node | Self::Identity | Self::Policy | Self::Storage => "unavailable",
            Self::Funds => "unfunded",
            Self::Fee => "fee",
            Self::Rejected | Self::Waiting => "waiting",
            Self::Destination => "invalid_address",
            Self::Ineligible => "ineligible",
            Self::Limit => "limit",
            Self::Stale => "stale",
            Self::Retired => "retired",
            Self::Paused => "paused",
            Self::Recovery => "recovery",
            Self::Busy => "busy",
        }
    }
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate(cfg: &SignerConfig) -> Result<()> {
    if !(1..=10_000).contains(&cfg.limit)
        || !(1_000..=100_000_000).contains(&cfg.payout)
        || !(1..=64).contains(&cfg.max_chain)
        || !(1..=1_000).contains(&cfg.max_fee_rate)
        || !(1..=1_000_000).contains(&cfg.max_fee)
        || cfg.repeat_days > 36_500
        || cfg.operator.as_ref().is_some_and(|s| !hex(s, 64))
        || cfg.version.is_empty()
        || cfg.version.len() > 128
        || !cfg.version.is_ascii()
        || cfg.admin_socket == cfg.socket
        || [
            cfg.wallet_dir.as_str(),
            cfg.socket.as_str(),
            cfg.admin_socket.as_str(),
        ]
        .iter()
        .any(|p| !Path::new(p).is_absolute())
    {
        return Err(Error::Policy);
    }
    Ok(())
}

fn spending(cfg: &SignerConfig) -> Result<()> {
    if cfg.recovery {
        Err(Error::Recovery)
    } else if cfg.retired {
        Err(Error::Retired)
    } else if !cfg.enabled {
        Err(Error::Paused)
    } else {
        Ok(())
    }
}

fn open(dir: &Path, create: bool, regtest: bool) -> Result<(File, Wallet, Journal)> {
    let lock = File::open(dir)?;
    lock.try_lock().map_err(|_| Error::Busy)?;
    if create && std::fs::read_dir(dir)?.next().is_some() {
        return Err(Error::Identity);
    }
    let wallet = Wallet::open(&dir.join("wallet.key"), create, regtest)?;
    let db = Journal::open(&dir.join("journal.sqlite"), &wallet.address(), create)?;
    if create {
        lock.sync_all()?;
    }
    Ok((lock, wallet, db))
}

#[derive(Clone, Copy)]
struct Snapshot {
    balance: Option<u64>,
    can_pay: Result<()>,
    payable: [bool; 2],
    history_gap: bool,
}

struct Signer<N> {
    cfg: SignerConfig,
    node: N,
    wallet: Wallet,
    db: Journal,
    preview: Option<admin::Approval>,
    cached: Option<(u64, Snapshot)>,
    repeat_scan: Option<recovery::RepeatScan>,
    funding_cursor: funding::Cursor,
    clock: fn() -> Result<u64>,
}

impl<N: Chain> Signer<N> {
    fn new(cfg: SignerConfig, node: N, wallet: Wallet, db: Journal) -> Self {
        Self {
            cfg,
            node,
            wallet,
            db,
            preview: None,
            cached: None,
            repeat_scan: None,
            funding_cursor: funding::Cursor::default(),
            clock: daemon::now,
        }
    }

    async fn snapshot(&mut self, now: u64) -> Snapshot {
        if let Some((at, s)) = self.cached
            && (at..at + 3).contains(&now)
        {
            return s;
        }
        let cursor = self.funding_cursor.get();
        let snapshot = match self.funding().await {
            Ok(f) => {
                let segwit = f.select(self.cfg.payout, 22).map(|_| ());
                let taproot = f.select(self.cfg.payout, 34).map(|_| ());
                Snapshot {
                    balance: Some(f.balance),
                    payable: [segwit.is_ok(), taproot.is_ok()],
                    history_gap: f.history_gap,
                    can_pay: taproot.or(segwit),
                }
            }
            Err(e) => Snapshot {
                balance: None,
                payable: [false, false],
                history_gap: false,
                can_pay: Err(e),
            },
        };
        // A successful quote must leave these candidates available to a
        // following claim. Unusable pages advance to avoid starving later coins.
        if snapshot.can_pay.is_ok() {
            self.funding_cursor.set(cursor);
        }
        self.cached = Some((now, snapshot));
        snapshot
    }

    async fn status(&mut self, account: Option<&str>, now: u64) -> Result<faucet_protocol::Status> {
        let cfg = &self.cfg;
        let (eligible, receipts) = match account {
            None => (true, Vec::new()),
            Some(a) if hex(a, 64) => (self.db.eligible(cfg, a, now)?, self.db.history(a)?),
            _ => return Err(Error::Ineligible),
        };
        let snapshot = self.snapshot(now).await;
        let cfg = &self.cfg;
        let ready = spending(cfg)
            .and(snapshot.can_pay)
            .and(if self.db.slots(now)? >= cfg.limit {
                Err(Error::Limit)
            } else {
                Ok(())
            });
        Ok(faucet_protocol::Status {
            version: cfg.version.clone(),
            payable_lengths: [22, 34]
                .into_iter()
                .zip(snapshot.payable)
                .filter_map(|(len, ok)| (ready.is_ok() && ok).then_some(len))
                .collect(),
            state: ready.map_or_else(Error::code, |_| "ready").to_owned(),
            payout: cfg.payout,
            balance: snapshot.balance,
            return_address: (!cfg.retired && !self.node.deposits_limited())
                .then(|| self.wallet.address()),
            repeat_days: cfg.repeat_days,
            eligible,
            receipts,
        })
    }

    async fn claim(
        &mut self,
        account: &str,
        id: &str,
        address: &str,
        version: &str,
        now: u64,
    ) -> Result<Receipt> {
        if !hex(account, 64) || !hex(id, 32) {
            return Err(Error::Ineligible);
        }
        if let Some(receipt) = self.db.find(account, id)? {
            return Ok(receipt);
        }
        let cfg = &self.cfg;
        if cfg.version != version {
            return Err(Error::Stale);
        }
        spending(cfg)?;
        let script = self.wallet.destination(address)?;
        let used = self.db.slots(now)?;
        if used >= cfg.limit {
            return Err(Error::Limit);
        }
        if !self.db.eligible(cfg, account, now)? {
            return Err(Error::Ineligible);
        }
        let funding = self.funding().await?;
        self.recheck_before_claim(account, id, now, used).await?;
        let cfg = &self.cfg;
        let (inputs, reserves) = funding.select(cfg.payout, script.len())?;
        let signed = self.wallet.build(
            &inputs,
            Target::Pay {
                script,
                amount: cfg.payout,
                reserves,
            },
            funding.fees,
        )?;
        self.record(Purpose::Claim { account, id }, &inputs, &signed, now)
            .await?;
        self.db.find(account, id)?.ok_or(Error::Storage)
    }

    async fn handle(&mut self, request: Request, now: u64) -> Result<Reply> {
        let mut reply = Reply::default();
        match request {
            Request::Status { account } => {
                reply.status = Some(self.status(account.as_deref(), now).await?)
            }
            Request::Receipt { account, id } => {
                if !hex(&account, 64) || !hex(&id, 32) {
                    return Err(Error::Ineligible);
                }
                reply.receipt = match self.db.find(&account, &id) {
                    // A request belonging to another account is indistinguishable from an unknown ID.
                    Err(Error::Ineligible) => None,
                    result => result?,
                };
            }
            Request::Claim {
                account,
                id,
                address,
                version,
            } => reply.receipt = Some(self.claim(&account, &id, &address, &version, now).await?),
        }
        Ok(reply)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    daemon::run().await
}

#[cfg(test)]
mod tests;
