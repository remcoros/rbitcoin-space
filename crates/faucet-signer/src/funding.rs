//! Candidate selection never combines independent unconfirmed funding groups.
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
};

use bitcoin::Txid;
use faucet_protocol::SignerConfig;

use crate::{
    Chain, Error, Limits, Result, Signer, Status,
    wallet::{Coin, Fees, MAX_INPUTS, MIN_COIN, Wallet},
};

const RESERVE_TARGET: usize = 8;
const MAX_CLUSTERS: usize = 16;
// A single key spend plus payout and up to eight reserve outputs fits in 512 vB.
const CHILD_VSIZE: u64 = 512;
const RECIPIENT_VSIZE: u64 = 1_000;

// Offset in the ordered journal, then offset within this page's unconfirmed candidates.
pub type Cursor = Cell<(usize, usize)>;

pub struct Funding {
    pub history_gap: bool,
    pub confirmed: Vec<Coin>,
    unconfirmed: Vec<(usize, Coin)>,
    pub fees: Fees,
    pub limits: Limits,
    pub total: u64,
    pub balance: u64,
    pub waiting: bool,
}

impl Funding {
    fn ready_reserves(&self, payout: u64) -> usize {
        self.confirmed
            .iter()
            .chain(self.unconfirmed.iter().map(|(_, c)| c))
            .filter(|coin| Wallet::usable_reserve(coin.value, payout, self.fees))
            .take(RESERVE_TARGET + 1)
            .count()
    }

    pub fn select(&self, payout: u64, script_len: usize) -> Result<(Vec<Coin>, u8)> {
        let reserve_count = self.ready_reserves(payout);
        let change = RESERVE_TARGET
            .saturating_sub(reserve_count.saturating_sub(1))
            .max(1) as u8;
        // A deposit can leave a remainder too small for change and too large for the fee cap.
        // Test the actual destination size without signing, and continue past unusable inputs.
        let mut failure = if self.waiting || self.balance >= payout {
            Error::Waiting
        } else {
            Error::Funds
        };
        let mut usable = |n: usize, total: u64| {
            let bound = CHILD_VSIZE + 58 * n.saturating_sub(1) as u64;
            if !headroom(self.limits, 0, 0, bound) {
                failure = Error::Waiting;
                return false;
            }
            match Wallet::payout_possible(n, total, payout, script_len, change, self.fees) {
                Ok(()) => true,
                Err(Error::Fee) => {
                    failure = Error::Fee;
                    false
                }
                Err(_) => false,
            }
        };
        if let Some(coin) = self
            .confirmed
            .iter()
            .rev()
            .find(|coin| usable(1, coin.value))
        {
            return Ok((vec![*coin], change));
        }
        // A tight fee cap can make the largest pair miss an exact no-change payment.
        if let Ok(fee) = Wallet::pair_fee(script_len, self.fees)
            && let Some(target) = payout.checked_add(fee)
        {
            let mut candidates = self.confirmed.as_slice();
            while let [large, rest @ ..] = candidates {
                let need = target.saturating_sub(large.value);
                let end = rest.partition_point(|c| c.value >= need);
                if let Some(small) = end.checked_sub(1).and_then(|i| rest.get(i)) {
                    let total = large.value.checked_add(small.value).ok_or(Error::Node)?;
                    if usable(2, total) {
                        return Ok((vec![*large, *small], change));
                    }
                } else {
                    break;
                }
                candidates = rest;
            }
        }
        let mut inputs = Vec::new();
        let mut value = 0u64;
        for coin in self.confirmed.iter().take(MAX_INPUTS) {
            inputs.push(*coin);
            value = value.checked_add(coin.value).ok_or(Error::Node)?;
            if inputs.len() > 1 && usable(inputs.len(), value) {
                return Ok((inputs, change));
            }
        }
        if let Some((_, coin)) = self
            .unconfirmed
            .iter()
            .find(|(_, coin)| usable(1, coin.value))
        {
            return Ok((vec![*coin], change));
        }
        Err(failure)
    }

    pub fn split(&self, payout: u64) -> Result<Option<(Coin, u8)>> {
        if self.ready_reserves(payout) >= 2 || !headroom(self.limits, 0, 0, CHILD_VSIZE) {
            return Ok(None);
        }
        let Some(&coin) = self.confirmed.first() else {
            return Ok(None);
        };
        Ok(
            Wallet::split_count(coin.value, payout, RESERVE_TARGET as u8, self.fees)?
                .map(|count| (coin, count)),
        )
    }
}

pub fn fees(cfg: &SignerConfig, limits: Limits) -> Fees {
    Fees {
        rate: limits.min_rate.max(1),
        max_rate: cfg.max_fee_rate,
        max_fee: cfg.max_fee,
    }
}

pub fn headroom(limits: Limits, count: usize, vsize: u64, child_vsize: u64) -> bool {
    (count as u64).saturating_add(2) <= limits.max_count
        && vsize
            .saturating_add(child_vsize)
            .saturating_add(RECIPIENT_VSIZE)
            <= limits.max_vsize
}

impl<N: Chain> Signer<N> {
    pub async fn funding(&self) -> Result<Funding> {
        let limits = self.node.policy().await?;
        let fees = fees(&self.cfg, limits);
        let complete = self.cfg.retired || self.cfg.recovery;
        let (offset, start) = if complete {
            (0, 0)
        } else {
            self.funding_cursor.get()
        };
        let (known, more) = self.db.change(complete, offset)?;
        let mut next = if more {
            (offset.saturating_add(known.len()), 0)
        } else {
            (0, 0)
        };
        self.funding_cursor.set(next);
        let (coins, excluded) = self.node.funds(&self.wallet, &known).await?;
        let mut seen = HashSet::new();
        let mut pending = Vec::new();
        let mut result = Funding {
            history_gap: false,
            confirmed: Vec::new(),
            unconfirmed: Vec::new(),
            fees,
            limits,
            total: excluded,
            balance: 0,
            waiting: more || offset != 0 || start != 0,
        };
        for coin in coins {
            if !seen.insert(coin.outpoint) || coin.value < MIN_COIN {
                continue;
            }
            result.total = result.total.checked_add(coin.value).ok_or(Error::Node)?;
            if self.db.reserved(&coin)? {
                result.waiting = true;
                continue;
            }
            if coin.confirmed {
                if coin.change {
                    match self.db.recorded_value(coin.outpoint)? {
                        Some(value) if value != coin.value => return Err(Error::Storage),
                        None => result.history_gap = true,
                        _ => {}
                    }
                }
                result.confirmed.push(coin);
                result.balance = result.balance.checked_add(coin.value).ok_or(Error::Node)?;
            } else if coin.change
                && known
                    .iter()
                    .any(|c| c.outpoint == coin.outpoint && c.value == coin.value)
            {
                pending.push(coin);
            }
        }
        // Finish a bounded page in several passes when the parents are independent.
        let mut clusters = HashMap::<Txid, Option<usize>>::new();
        let mut checked = 0;
        let start = if start < pending.len() { start } else { 0 };
        for (index, coin) in pending.iter().copied().enumerate().skip(start) {
            let id = coin.outpoint.txid;
            if !clusters.contains_key(&id) {
                if checked == MAX_CLUSTERS {
                    next = (offset, index);
                    result.waiting = true;
                    break;
                }
                // A request can time out during a cluster check. Leave the next
                // distinct parent first in line before yielding to the node.
                self.funding_cursor.set(
                    pending
                        .iter()
                        .enumerate()
                        .skip(index + 1)
                        .find(|(_, c)| c.outpoint.txid != id)
                        .map_or(next, |(i, _)| (offset, i)),
                );
                checked += 1;
                match self.check_cluster(id, limits).await {
                    Ok(members) => {
                        for member in &members {
                            clusters.insert(*member, Some(self.db.depth(*member, &members)?));
                        }
                    }
                    Err(Error::Waiting | Error::Rejected | Error::Node) => {
                        clusters.insert(id, None);
                    }
                    Err(error) => return Err(error),
                }
            }
            let Some(Some(weight)) = clusters.get(&id) else {
                result.waiting = true;
                continue;
            };
            result.unconfirmed.push((*weight, coin));
            result.balance = result.balance.checked_add(coin.value).ok_or(Error::Node)?;
        }
        self.funding_cursor.set(next);
        result
            .confirmed
            .sort_by_key(|c| (std::cmp::Reverse(c.value), c.outpoint));
        result
            .unconfirmed
            .sort_by_key(|(size, c)| (*size, c.value, c.outpoint));
        Ok(result)
    }

    async fn check_cluster(&self, id: Txid, limits: Limits) -> Result<Vec<Txid>> {
        if self.node.status(id).await? != Status::Mempool {
            return Err(Error::Waiting);
        }
        let cluster = self.node.cluster(id).await?;
        if cluster.members.len() > 256
            || !cluster.members.contains(&id)
            || !headroom(limits, cluster.members.len(), cluster.vsize, CHILD_VSIZE)
            || self.db.cluster_claims(&cluster.members, false)? >= self.cfg.max_chain
        {
            return Err(Error::Waiting);
        }
        Ok(cluster.members)
    }
}
