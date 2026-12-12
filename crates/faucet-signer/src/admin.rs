//! Management operations are decoded only on the private operator socket.
use std::{fs::File, io::Read};

use bitcoin::{ScriptBuf, Txid, hex::DisplayHex as _};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    Chain, Error, Result, Signer,
    journal::Purpose,
    spending,
    wallet::{Coin, Fees, MAX_INPUTS, Signed, Target},
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Status,
    Reconcile {
        version: String,
    },
    Preview {
        version: String,
        destination: String,
    },
    Sweep {
        version: String,
        token: String,
    },
}

pub struct Approval {
    token: String,
    expires: u64,
    destination: String,
    id: Txid,
    excluded: u64,
}

impl<N: Chain> Signer<N> {
    async fn sweep_plan(&self, script: &ScriptBuf) -> Result<(Vec<Coin>, Fees, u64, Signed)> {
        if self.cfg.recovery {
            return Err(Error::Recovery);
        }
        if !self.cfg.retired || self.cfg.enabled {
            return Err(Error::Policy);
        }
        let counts = self.db.counts()?;
        if counts.pending > 0 || counts.unconfirmed > 0 || counts.unresolved > 0 {
            return Err(Error::Waiting);
        }
        let mut funding = self.funding().await?;
        let fees = funding.fees;
        // A key-spend input costs at most 58 vB. Leave uneconomic inputs for a lower fee floor.
        funding
            .confirmed
            .retain(|c| c.value > fees.rate.saturating_mul(58));
        funding.confirmed.truncate(MAX_INPUTS);
        while !funding.confirmed.is_empty() {
            match self
                .wallet
                .preview_sweep(&funding.confirmed, script.clone(), fees)
            {
                Ok(plan)
                    if crate::funding::headroom(funding.limits, 0, 0, plan.fee / fees.rate) =>
                {
                    let selected = funding.confirmed.iter().map(|c| c.value).sum::<u64>();
                    return Ok((funding.confirmed, fees, funding.total - selected, plan));
                }
                Ok(_) | Err(Error::Fee) => {
                    funding.confirmed.pop();
                }
                Err(e) => return Err(e),
            }
        }
        Err(if funding.total > 0 {
            Error::Fee
        } else {
            Error::Funds
        })
    }

    async fn preview(&mut self, destination: String, now: u64) -> Result<Value> {
        self.preview = None;
        let script = self.wallet.destination(&destination)?;
        let (_, _, excluded, plan) = self.sweep_plan(&script).await?;
        let amount = plan.tx.output.first().ok_or(Error::Funds)?.value.to_sat();
        let mut random = [0; 32];
        File::open("/dev/urandom")?.read_exact(&mut random)?;
        let token = random.to_lower_hex_string();
        let expires = now.saturating_add(120);
        let summary = json!({
            "destination":destination,"fee":plan.fee,"amount":amount,
            "excluded":excluded,"token":token,"expires":expires
        });
        self.preview = Some(Approval {
            token,
            expires,
            destination,
            id: plan.tx.compute_txid(),
            excluded,
        });
        Ok(summary)
    }

    async fn sweep(&mut self, token: &str, now: u64) -> Result<Value> {
        let approval = self.preview.take().ok_or(Error::Stale)?;
        if token != approval.token || now >= approval.expires {
            return Err(Error::Stale);
        }
        let script = self.wallet.destination(&approval.destination)?;
        let (coins, fees, excluded, plan) = self.sweep_plan(&script).await?;
        if excluded != approval.excluded || plan.tx.compute_txid() != approval.id {
            return Err(Error::Stale);
        }
        let signed = self.wallet.build(&coins, Target::Sweep(script), fees)?;
        if signed.tx.compute_txid() != approval.id {
            return Err(Error::Stale);
        }
        self.record(Purpose::Sweep, &coins, &signed, now).await?;
        Ok(json!({"txid":approval.id}))
    }

    pub async fn admin(&mut self, command: Command, now: u64) -> Result<Value> {
        match command {
            Command::Status => {}
            Command::Preview {
                version,
                destination,
            } if version == self.cfg.version => return self.preview(destination, now).await,
            Command::Sweep { version, token } if version == self.cfg.version => {
                return self.sweep(&token, now).await;
            }
            Command::Reconcile { version } if version == self.cfg.version => {
                self.reconcile(now, true).await?
            }
            _ => return Err(Error::Stale),
        }
        let counts = self.db.counts()?;
        let slots = self.db.slots(now)?;
        let snapshot = self.snapshot(now).await;
        let cfg = &self.cfg;
        Ok(json!({
            "address":self.wallet.address(),
            "spendable":snapshot.balance,
            "slots":slots,
            "pending":counts.pending,
            "unresolved":counts.unresolved,
            "unconfirmed":counts.unconfirmed,
            "confirmed":counts.confirmed,
            "node_ready":snapshot.balance.is_some(),
            "deposits_limited":self.node.deposits_limited(),
            "available":spending(cfg).is_ok() && snapshot.can_pay.is_ok() && slots < cfg.limit,
            "can_enable":snapshot.can_pay.is_ok() && !cfg.recovery && !cfg.retired,
            "paused":!cfg.enabled,
            "recovery":cfg.recovery,
            "recovery_remaining":self.db.recovery_remaining(cfg)?,
            "version":cfg.version,
        }))
    }
}
