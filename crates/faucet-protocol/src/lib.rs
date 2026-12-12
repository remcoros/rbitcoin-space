//! Testnet5 faucet process boundary. Neither wallet management nor raw signing
//! is available through the web process's socket. One JSON line per connection.

use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Client {
    pub client_id: String,
    pub client_secret: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WebConfig {
    pub origin: Option<String>,
    pub proxy: Option<String>,
    pub min_age_months: u32,
    pub payout: u64,
    pub repeat_days: u32,
    pub version: String,
    pub identity_key: String,
    pub github: Option<Client>,
    pub discord: Option<Client>,
    pub x: Option<Client>,
    pub socket: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SignerConfig {
    pub enabled: bool,
    pub recovery: bool,
    #[serde(default)]
    pub retired: bool,
    #[serde(default)]
    pub maintenance: bool,
    pub version: String,
    pub payout: u64,
    pub limit: u32,
    pub repeat_days: u32,
    pub max_chain: u32,
    pub max_fee_rate: u64,
    pub max_fee: u64,
    pub operator: Option<String>,
    pub rpc: String,
    pub cookie: String,
    pub esplora: String,
    pub wallet_dir: String,
    pub socket: String,
    pub admin_socket: String,
}

/// Only an authenticated server session can supply the account reference.
/// The signer independently enforces the rolling count and fee bounds.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Status {
        account: Option<String>,
    },
    Receipt {
        account: String,
        id: String,
    },
    Claim {
        account: String,
        id: String,
        address: String,
        version: String,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Reply {
    pub status: Option<Status>,
    pub receipt: Option<Receipt>,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Status {
    pub version: String,
    pub payable_lengths: Vec<usize>,
    pub state: String,
    pub payout: u64,
    pub balance: Option<u64>,
    pub return_address: Option<String>,
    pub repeat_days: u32,
    pub eligible: bool,
    pub receipts: Vec<Receipt>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Receipt {
    pub id: String,
    pub txid: String,
    pub amount: u64,
    pub created: u64,
    pub state: String,
}
