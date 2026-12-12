//! Transactions are immutable after preflight. A timeout at any later await leaves
//! a durable reservation and only one possible transaction to recover.
use std::time::Duration;

use bitcoin::{Transaction, Txid};
use tokio::time::{Instant, timeout_at};

use crate::{
    Chain, Error, Limits, Result, Signer, Status,
    funding::headroom,
    journal::Purpose,
    spending,
    wallet::{Coin, Signed, Target},
};

const BATCH_TIME: Duration = Duration::from_secs(5);
const PAYMENT_TIME: Duration = Duration::from_secs(4);

// Only a retry of the same claim can reuse an interrupted repeat check.
pub struct RepeatScan {
    account: String,
    request: String,
    progress: Instant,
    through: i64,
}

impl<N: Chain> Signer<N> {
    pub async fn recheck_before_claim(
        &mut self,
        account: &str,
        request: &str,
        now: u64,
        used: u32,
    ) -> Result<()> {
        let check = async |id| {
            let state = self.node.status(id).await?;
            self.db.observe(id, state, now.max((self.clock)()?), None)?;
            if state == Status::Missing {
                return Err(Error::Waiting);
            }
            Ok(())
        };
        if self.cfg.operator.as_deref() == Some(account) || self.cfg.repeat_days > 0 {
            self.cached = None;
            if self.repeat_scan.as_ref().is_some_and(|s| {
                s.account != account
                    || s.request != request
                    || s.progress.elapsed() >= Duration::from_secs(30)
            }) {
                self.repeat_scan = None;
            }
            let scan = self.repeat_scan.get_or_insert_with(|| RepeatScan {
                account: account.to_owned(),
                request: request.to_owned(),
                progress: Instant::now(),
                through: 0,
            });
            loop {
                let page = self.db.submitted_after(account, scan.through)?;
                if page.is_empty() {
                    break;
                }
                for (seq, id) in page {
                    if let Err(e) = check(id).await {
                        self.repeat_scan = None;
                        return Err(e);
                    }
                    scan.through = seq;
                    scan.progress = Instant::now();
                }
            }
            self.repeat_scan = None;
        }
        for id in self.db.expired_slots(&self.cfg, now, used)? {
            self.cached = None;
            check(id).await?;
        }
        Ok(())
    }

    pub async fn record(
        &mut self,
        purpose: Purpose<'_>,
        inputs: &[Coin],
        signed: &Signed,
        now: u64,
    ) -> Result<()> {
        self.node.preflight(&signed.tx).await?;
        self.db.commit(&self.cfg, purpose, inputs, signed, now)?;
        self.cached = None;
        self.submit(&signed.tx, now).await
    }

    async fn submit(&self, tx: &Transaction, now: u64) -> Result<()> {
        let id = tx.compute_txid();
        self.db.attempt(id, now)?;
        let status = match self.node.submit(tx).await {
            Ok(()) => Status::Mempool,
            // An unavailable lookup leaves the original reservation and observation intact.
            Err(_) => self.node.status(id).await?,
        };
        self.db.observe(id, status, now.max((self.clock)()?), None)
    }

    pub async fn maintain(&mut self, now: u64) -> Result<()> {
        spending(&self.cfg)?;
        if !self.cfg.maintenance || !self.db.can_split(now)? {
            return Ok(());
        }
        let funding = self.funding().await?;
        let Some((coin, count)) = funding.split(self.cfg.payout)? else {
            return Ok(());
        };
        let signed = self
            .wallet
            .build(&[coin], Target::Split(count), funding.fees)?;
        self.record(Purpose::Split, &[coin], &signed, now).await
    }

    pub async fn reconcile(&mut self, now: u64, manual: bool) -> Result<()> {
        self.cached = None;
        let ids = self.db.due(&self.cfg, now, manual)?;
        // An operator-requested reconcile also checks the configured node and credentials.
        if !manual && ids.is_empty() {
            return Ok(());
        }
        let cutoff = Instant::now() + BATCH_TIME;
        let limits = timeout_at(cutoff, self.node.policy())
            .await
            .map_err(|_| Error::Node)??;
        // Limit when we start another row, never shorten its budget. Otherwise a
        // healthy lookup after a slow one could get the same short window every poll.
        let mut degraded = false;
        for (index, id) in ids.into_iter().enumerate() {
            let at = Instant::now();
            if index > 0 && at >= cutoff {
                break;
            }
            // Advance the queue before yielding. This does not mark the row verified or free funds.
            self.db.deferred(id, now)?;
            let deadline = at + PAYMENT_TIME;
            let Ok(Ok(status)) = timeout_at(deadline, self.node.status(id)).await else {
                degraded = true;
                continue;
            };
            self.db.observe(
                id,
                status,
                now.max((self.clock)()?),
                self.cfg.recovery.then_some(self.cfg.version.as_str()),
            )?;
            // A child can retry only once the node independently confirms its parent is present.
            if status == Status::Missing && !self.cfg.recovery {
                match timeout_at(deadline, self.retry(id, limits, now, manual)).await {
                    Ok(Err(Error::Storage)) => return Err(Error::Storage),
                    Err(_) | Ok(Err(Error::Node | Error::Identity)) => degraded = true,
                    _ => {}
                }
            }
        }
        if degraded { Err(Error::Node) } else { Ok(()) }
    }

    async fn retry(&self, id: Txid, limits: Limits, now: u64, manual: bool) -> Result<()> {
        let saved = self.db.load(id)?;
        if saved.sweep {
            if !manual || !self.cfg.retired || self.cfg.enabled {
                return Ok(());
            }
        } else {
            spending(&self.cfg)?;
        }
        if !manual && (saved.conflict || saved.retry > now) {
            return Ok(());
        }
        let size = saved.tx.vsize() as u64;
        if !headroom(limits, 0, 0, size) {
            return Err(Error::Waiting);
        }
        if saved.fee > self.cfg.max_fee
            || saved.fee > size.saturating_mul(self.cfg.max_fee_rate)
            || saved.fee < size.saturating_mul(limits.min_rate)
        {
            return Err(Error::Fee);
        }
        for input in &saved.tx.input {
            let point = input.previous_output;
            let (value, change) = self.db.input(point)?;
            let mut checked_unconfirmed = false;
            if change {
                match self.node.status(point.txid).await? {
                    Status::Missing => return Err(Error::Waiting),
                    Status::Mempool => {
                        // A recovered coin can match the change script without a journaled parent.
                        if saved.tx.input.len() != 1
                            || self.db.recorded_value(point)? != Some(value)
                        {
                            return Err(Error::Waiting);
                        }
                        let group = self.node.cluster(point.txid).await?;
                        if group.members.len() > 256
                            || !group.members.contains(&point.txid)
                            || !headroom(limits, group.members.len(), group.vsize, size)
                            || self.db.cluster_claims(&group.members, true)? >= self.cfg.max_chain
                        {
                            return Err(Error::Waiting);
                        }
                        checked_unconfirmed = true;
                    }
                    Status::Confirmed => {}
                }
            }
            let Some(coin) = self.node.unspent(&self.wallet, point).await? else {
                // A reorg can remove the deposit itself. A spent outpoint of a
                // still-confirmed parent, however, requires manual review.
                if self.node.status(point.txid).await? == Status::Confirmed {
                    self.db.conflict(id)?;
                }
                return Err(Error::Waiting);
            };
            if coin.value != value
                || coin.change != change
                || coin.outpoint != point
                || (!checked_unconfirmed && !coin.confirmed)
            {
                return Err(Error::Waiting);
            }
        }
        self.node.preflight(&saved.tx).await?;
        self.submit(&saved.tx, now).await
    }
}
