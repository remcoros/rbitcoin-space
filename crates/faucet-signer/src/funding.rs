//! Candidate selection never combines independent unconfirmed funding groups.
use std::collections::{HashMap, HashSet};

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

pub struct Funding {
    pub confirmed: Vec<Coin>,
    unconfirmed: Vec<(usize, Coin)>,
    pub fees: Fees,
    pub limits: Limits,
    pub total: u64,
    pub balance: u64,
    pub waiting: bool,
}

impl Funding {
    pub fn select(&self, payout: u64, script_len: usize) -> Result<(Vec<Coin>, u8)> {
        let minimum = payout + Wallet::payout_cost(1, self.fees).unwrap_or(0);
        let reserve_count = self.confirmed.iter().filter(|c| c.value >= minimum).count()
            + self
                .unconfirmed
                .iter()
                .filter(|(_, c)| c.value >= minimum)
                .count();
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
        let minimum = payout + Wallet::payout_cost(1, self.fees)?;
        let ready = self.confirmed.iter().filter(|c| c.value >= minimum).count()
            + self
                .unconfirmed
                .iter()
                .filter(|(_, c)| c.value >= minimum)
                .count();
        if ready >= 2 || !headroom(self.limits, 0, 0, CHILD_VSIZE) {
            return Ok(None);
        }
        let Some(&coin) = self.confirmed.first() else {
            return Ok(None);
        };
        let available = coin.value.saturating_sub(self.fees.max_fee) / minimum;
        let n = available.min(RESERVE_TARGET as u64) as u8;
        Ok((n >= 2).then_some((coin, n)))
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
        let known = self.db.change(self.cfg.retired || self.cfg.recovery)?;
        let (coins, excluded) = self.node.funds(&self.wallet, &known).await?;
        let mut seen = HashSet::new();
        let mut clusters = HashMap::<Txid, Option<usize>>::new();
        let mut checked = 0;
        let mut result = Funding {
            confirmed: Vec::new(),
            unconfirmed: Vec::new(),
            fees,
            limits,
            total: excluded,
            balance: 0,
            waiting: false,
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
            if coin.change
                && !known
                    .iter()
                    .any(|c| c.outpoint == coin.outpoint && c.value == coin.value)
            {
                continue;
            }
            if coin.confirmed {
                result.confirmed.push(coin);
            } else if coin.change {
                let id = coin.outpoint.txid;
                if !clusters.contains_key(&id) && checked < MAX_CLUSTERS {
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
            } else {
                continue;
            }
            result.balance = result.balance.checked_add(coin.value).ok_or(Error::Node)?;
        }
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
