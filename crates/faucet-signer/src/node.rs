//! The private signer's RPC methods are deliberately separate from the explorer's read-only client.
//! The sole submit path receives a journaled transaction, never bytes from the web socket.

use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use ::node::{
    esplora::{self, ChainTip, Esplora, ScriptHash, ScriptRef},
    rpc::model,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bitcoin::{
    Amount, BlockHash, Denomination, Network, OutPoint, ScriptBuf, Transaction, Txid, Wtxid,
    consensus::encode::serialize_hex,
    constants::{COINBASE_MATURITY, genesis_block},
};
use bytes::Bytes;
use faucet_protocol::SignerConfig;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::{
    Request, StatusCode, Uri,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue},
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{json, value::RawValue};

use crate::{
    Chain, Error, Result,
    wallet::{Coin, MAX_INPUTS, MIN_COIN, Wallet},
};

// BIP95. Never infer the payment network from a tb1 address.
const TESTNET5_GENESIS: &str = "00000000000008c1637e7d3252dc1c333d4546fd6fff6a474b200d674a91d497";
const TIMEOUT: Duration = Duration::from_secs(4);
const MAX_RESPONSE: usize = 1 << 20;
pub const MAX_RETIRED_CHANGE: usize = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    pub min_rate: u64,
    pub max_count: u64,
    pub max_vsize: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cluster {
    pub members: Vec<Txid>,
    pub vsize: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Missing,
    Mempool,
    Confirmed,
}

pub struct Node {
    rpc: Uri,
    cookie: PathBuf,
    client: Client<HttpConnector, Full<Bytes>>,
    esplora: Esplora,
    genesis: BlockHash,
    name: &'static str,
    recovery: bool,
    retired: bool,
    deposits_limited: Cell<bool>,
}

pub(super) fn endpoint(url: &str) -> Result<Uri> {
    let uri: Uri = url.parse().map_err(|_| Error::Node)?;
    if uri.scheme_str() != Some("http")
        || uri.host().is_none()
        || uri.port_u16().is_none()
        || uri.path() != "/"
        || uri.query().is_some()
        || url.contains(['@', '#'])
    {
        return Err(Error::Node);
    }
    Ok(uri)
}

/// Read on every request. StartOS replaces this file when the provider restarts.
pub(super) fn authorization(path: &Path) -> Result<HeaderValue> {
    let mut credentials = String::new();
    File::open(path)
        .and_then(|f| f.take(4097).read_to_string(&mut credentials))
        .map_err(|_| Error::Node)?;
    let pair = credentials.trim_end_matches(['\r', '\n']);
    if credentials.len() > 4096
        || pair.contains(['\n', '\r'])
        || !pair
            .split_once(':')
            .is_some_and(|(user, pass)| !user.is_empty() && !pass.is_empty())
    {
        return Err(Error::Node);
    }
    let mut header = HeaderValue::try_from(format!("Basic {}", STANDARD.encode(pair)))
        .map_err(|_| Error::Node)?;
    header.set_sensitive(true);
    Ok(header)
}

#[derive(Deserialize)]
struct Reply<T> {
    id: usize,
    result: T,
    error: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct Mempool {
    loaded: bool,
    relay_enabled: bool,
    mempoolminfee: Box<RawValue>,
    minrelaytxfee: Box<RawValue>,
    limitclustercount: u64,
    limitclustersize: u64,
}

// rbitcoin serializes BTC with eight decimal places. Preserve every satoshi on input.
fn sats(value: &RawValue) -> Result<u64> {
    Amount::from_str_in(value.get(), Denomination::Bitcoin)
        .ok()
        .filter(|n| *n <= Amount::MAX_MONEY)
        .map(Amount::to_sat)
        .ok_or(Error::Node)
}

impl Mempool {
    fn limits(self) -> Result<Limits> {
        if !self.loaded
            || !self.relay_enabled
            || self.limitclustercount == 0
            || self.limitclustersize == 0
        {
            return Err(Error::Node);
        }
        let floor = sats(&self.mempoolminfee)?.max(sats(&self.minrelaytxfee)?);
        Ok(Limits {
            min_rate: floor.div_ceil(1000).max(1),
            max_count: self.limitclustercount,
            max_vsize: self.limitclustersize,
        })
    }
}

#[derive(Deserialize)]
struct Output {
    bestblock: BlockHash,
    confirmations: u32,
    coinbase: bool,
    value: Box<RawValue>,
    #[serde(rename = "scriptPubKey")]
    script: Script,
}

#[derive(Deserialize)]
struct Script {
    hex: ScriptBuf,
}

impl Output {
    fn coin(self, wallet: &Wallet, outpoint: OutPoint) -> Result<Option<Coin>> {
        let change = self.script.hex == wallet.change_script();
        let confirmed = self.confirmations != 0;
        let value = sats(&self.value)?;
        if value < MIN_COIN
            || (self.coinbase && self.confirmations < COINBASE_MATURITY)
            || (!change && self.script.hex != wallet.script())
        {
            return Ok(None);
        }
        Ok(Some(Coin {
            outpoint,
            value,
            confirmed,
            change,
        }))
    }
}

impl Node {
    pub fn open(config: &SignerConfig, regtest: bool) -> Result<Self> {
        let (name, genesis) = if regtest && cfg!(feature = "regtest") {
            ("regtest", genesis_block(Network::Regtest).block_hash())
        } else if regtest {
            return Err(Error::Identity);
        } else {
            (
                "testnet5",
                TESTNET5_GENESIS.parse().map_err(|_| Error::Identity)?,
            )
        };
        let mut http = HttpConnector::new();
        http.set_nodelay(true);
        let client = Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .retry_canceled_requests(false)
            .build(http);
        endpoint(&config.esplora)?;
        Ok(Self {
            name,
            genesis,
            recovery: config.recovery,
            retired: config.retired,
            deposits_limited: Cell::new(false),
            rpc: endpoint(&config.rpc)?,
            cookie: PathBuf::from(&config.cookie),
            client,
            esplora: Esplora::with_limits(&config.esplora, TIMEOUT, MAX_RESPONSE)
                .map_err(|_| Error::Node)?,
        })
    }

    async fn post<T: DeserializeOwned>(&self, body: impl Serialize) -> Result<T> {
        let body = serde_json::to_vec(&body).map_err(|_| Error::Node)?;
        if body.len() > 128 << 10 {
            return Err(Error::Policy);
        }
        let request = Request::post(&self.rpc)
            .header(CONTENT_TYPE, "application/json")
            .header(AUTHORIZATION, authorization(&self.cookie)?)
            .body(Full::new(Bytes::from(body)))
            .map_err(|_| Error::Node)?;
        tokio::time::timeout(TIMEOUT, async {
            let response = self
                .client
                .request(request)
                .await
                .map_err(|_| Error::Node)?;
            if response.status() != StatusCode::OK {
                return Err(Error::Node);
            }
            let bytes = Limited::new(response.into_body(), MAX_RESPONSE)
                .collect()
                .await
                .map_err(|_| Error::Node)?
                .to_bytes();
            serde_json::from_slice(&bytes).map_err(|_| Error::Node)
        })
        .await
        .map_err(|_| Error::Node)?
    }

    async fn rpc<T: DeserializeOwned>(
        &self,
        method: &'static str,
        params: impl Serialize,
    ) -> Result<T> {
        let reply: Reply<T> = self
            .post(json!({"jsonrpc":"2.0","id":0,"method":method,"params":params}))
            .await?;
        if reply.id != 0 || reply.error.is_some() {
            return Err(Error::Node);
        }
        Ok(reply.result)
    }

    async fn tip(&self) -> Result<ChainTip> {
        let chain: model::BlockchainInfo = self.rpc("getblockchaininfo", json!([])).await?;
        if chain.chain != self.name || chain.initialblockdownload || chain.blocks != chain.headers {
            return Err(Error::Node);
        }
        Ok(ChainTip {
            hash: chain.bestblockhash,
            height: chain.blocks,
        })
    }

    async fn guard(&self) -> Result<ChainTip> {
        let hash: BlockHash = self.rpc("getblockhash", [0]).await?;
        if hash != self.genesis
            || self
                .esplora
                .block_hash(0)
                .await
                .map_err(|_| Error::Node)?
                .value
                != hash
        {
            return Err(Error::Identity);
        }
        let tip = self.tip().await?;
        // This empty script lookup checks the address index watermark without a history join.
        let index = self
            .esplora
            .script_utxo(ScriptRef::ScriptHash(ScriptHash::NONE), None)
            .await
            .map_err(|_| Error::Node)?;
        if index.tip != Some(tip) {
            return Err(Error::Node);
        }
        Ok(tip)
    }

    async fn check_coins(
        &self,
        wallet: &Wallet,
        candidates: &[Coin],
        tip: ChainTip,
        mut excluded: u64,
    ) -> Result<(Vec<Coin>, u64)> {
        let mut coins = Vec::new();
        for candidates in candidates.chunks(MAX_INPUTS) {
            let calls: Vec<_> = candidates
                .iter()
                .enumerate()
                .map(|(id, coin)| {
                    json!({"jsonrpc":"2.0","id":id,"method":"gettxout",
                   "params":[coin.outpoint.txid, coin.outpoint.vout, true]})
                })
                .collect();
            let mut replies: Vec<Reply<Option<Output>>> = self.post(calls).await?;
            if replies.len() != candidates.len() {
                return Err(Error::Node);
            }
            replies.sort_unstable_by_key(|r| r.id);
            for (index, (reply, expected)) in replies.into_iter().zip(candidates).enumerate() {
                if reply.id != index || reply.error.is_some() {
                    return Err(Error::Node);
                }
                let Some(output) = reply.result else { continue };
                if output.bestblock != tip.hash {
                    return Err(Error::Node);
                }
                match output.coin(wallet, expected.outpoint)? {
                    Some(coin)
                        if coin.value == expected.value
                            && coin.change == expected.change
                            && (coin.confirmed || (coin.change && !expected.confirmed)) =>
                    {
                        coins.push(coin)
                    }
                    _ => excluded = excluded.checked_add(expected.value).ok_or(Error::Node)?,
                }
            }
        }
        Ok((coins, excluded))
    }
}

impl Chain for Node {
    fn deposits_limited(&self) -> bool {
        self.deposits_limited.get()
    }

    async fn policy(&self) -> Result<Limits> {
        self.guard().await?;
        self.rpc::<Mempool>("getmempoolinfo", json!([]))
            .await?
            .limits()
    }

    async fn funds(&self, wallet: &Wallet, change: &[Coin]) -> Result<(Vec<Coin>, u64)> {
        let require_all = self.retired || self.recovery;
        let max_change = if require_all {
            MAX_RETIRED_CHANGE
        } else {
            MAX_INPUTS
        };
        if change.len() > max_change {
            return Err(Error::Storage);
        }
        let mut recorded = HashMap::new();
        for coin in change {
            if !coin.change || recorded.insert(coin.outpoint, coin.value).is_some() {
                return Err(Error::Storage);
            }
        }
        let mut seen = HashSet::new();
        let mut candidates = Vec::new();
        let mut excluded = 0u64;
        let mut scan_tip = esplora::TipCheck::default();
        self.deposits_limited.set(false);
        for (internal, script) in [(false, wallet.script()), (true, wallet.change_script())] {
            let hash = ScriptRef::ScriptHash(ScriptHash::from_script(&script));
            let page = match self.esplora.script_utxo(hash, None).await {
                Ok(page) if page.tip.is_some() => scan_tip.take(page).map_err(|_| Error::Node)?,
                Ok(_) => return Err(Error::Node),
                // rbitcoin caps history by script creation count. Recovery must see both scripts.
                Err(esplora::Error::TooLarge | esplora::Error::ResponseTooBig) => {
                    self.deposits_limited.set(true);
                    if require_all {
                        return Err(Error::Node);
                    }
                    // If the public scan fails, preserve the journal-only fallback.
                    if !internal {
                        break;
                    }
                    continue;
                }
                Err(_) => return Err(Error::Node),
            };
            for utxo in page {
                let coin = Coin {
                    outpoint: OutPoint::new(utxo.txid, utxo.vout),
                    value: utxo.value,
                    confirmed: utxo.status.confirmed,
                    change: internal,
                };
                if !seen.insert(coin.outpoint) || coin.value > Amount::MAX_MONEY.to_sat() {
                    return Err(Error::Node);
                }
                if let Some(&value) = recorded.get(&coin.outpoint) {
                    if !internal || value != coin.value {
                        return Err(Error::Storage);
                    }
                    continue;
                }
                if coin.confirmed && coin.value >= MIN_COIN {
                    candidates.push(coin);
                } else {
                    excluded = excluded.checked_add(coin.value).ok_or(Error::Node)?;
                }
            }
        }
        let tip = if let Some(scanned) = scan_tip.tip() {
            if self.tip().await? != scanned {
                return Err(Error::Node);
            }
            scanned
        } else if self.deposits_limited.get() && !change.is_empty() {
            self.guard().await?
        } else {
            return Err(Error::Node);
        };
        // A flood of small returns must never displace recorded change or fan out to unbounded RPCs.
        candidates.sort_unstable_by_key(|coin| (std::cmp::Reverse(coin.value), coin.outpoint));
        for coin in candidates.iter().skip(max_change) {
            // Restore requires a complete inventory. Retired wallets can
            // still preview bounded sweeps with the excess explicitly excluded.
            if self.recovery {
                self.deposits_limited.set(true);
                return Err(Error::Node);
            }
            excluded = excluded.checked_add(coin.value).ok_or(Error::Node)?;
        }
        candidates.truncate(max_change);
        candidates.extend_from_slice(change);
        let funds = self.check_coins(wallet, &candidates, tip, excluded).await?;
        if self.deposits_limited.get() && funds.0.is_empty() {
            return Err(Error::Node);
        }
        Ok(funds)
    }

    async fn unspent(&self, wallet: &Wallet, outpoint: OutPoint) -> Result<Option<Coin>> {
        match self
            .rpc::<Option<Output>>("gettxout", (outpoint.txid, outpoint.vout, true))
            .await?
        {
            // After a reorg a present coinbase can be immature again. Only null
            // means the outpoint is absent from the node's UTXO view.
            Some(output) => output
                .coin(wallet, outpoint)?
                .map(Some)
                .ok_or(Error::Waiting),
            None => Ok(None),
        }
    }

    async fn status(&self, txid: Txid) -> Result<Status> {
        // Esplora::raw checks outspend/0 and repeats status. A bare confirmed:false
        // also describes absent or reorged transactions on rbitcoin 0.10.2.
        match self.esplora.tx_status(txid, None).await {
            Ok(answer) if !answer.value.confirmed => Ok(Status::Mempool),
            Ok(answer)
                if answer.value.block_height.is_some() && answer.value.block_hash.is_some() =>
            {
                Ok(Status::Confirmed)
            }
            Err(esplora::Error::NotFound) => Ok(Status::Missing),
            _ => Err(Error::Node),
        }
    }

    async fn cluster(&self, txid: Txid) -> Result<Cluster> {
        let data: model::Cluster = self.rpc("getmempoolcluster", [txid]).await?;
        let mut members: Vec<_> = data
            .chunks
            .into_iter()
            .flat_map(|chunk| chunk.txs)
            .collect();
        members.sort_unstable();
        members.dedup();
        if members.len() as u64 != data.txcount
            || !members.contains(&txid)
            || data.clusterweight == 0
        {
            return Err(Error::Node);
        }
        Ok(Cluster {
            members,
            vsize: data.clusterweight.div_ceil(4),
        })
    }

    async fn preflight(&self, tx: &Transaction) -> Result<()> {
        #[derive(Deserialize)]
        struct Verdict {
            txid: Txid,
            wtxid: Wtxid,
            allowed: bool,
            vsize: Option<usize>,
        }
        self.guard().await?;
        let [verdict]: [Verdict; 1] = self.rpc("testmempoolaccept", [[serialize_hex(tx)]]).await?;
        if verdict.txid != tx.compute_txid() || verdict.wtxid != tx.compute_wtxid() {
            return Err(Error::Node);
        }
        if !verdict.allowed || verdict.vsize != Some(tx.vsize()) {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    async fn submit(&self, tx: &Transaction) -> Result<()> {
        self.guard().await?;
        let txid: Txid = self.rpc("sendrawtransaction", [serialize_hex(tx)]).await?;
        if txid != tx.compute_txid() {
            return Err(Error::Node);
        }
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use bitcoin::hashes::Hash as _;
    use std::{env, fs, process};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[test]
    fn exact_satoshi_conversion_and_relay_floor() {
        let amount = |value: &str| sats(&RawValue::from_string(value.to_owned()).unwrap());
        assert_eq!(amount("0.00000001"), Ok(1));
        assert_eq!(amount("20999999.99999999"), Ok(2_099_999_999_999_999));
        for value in ["-1", "21000000.00000001", "0.000000001", "null"] {
            assert_eq!(amount(value), Err(Error::Node));
        }
        let pool = || {
            serde_json::from_str::<Mempool>(
                r#"{
            "loaded":true,"relay_enabled":true,"mempoolminfee":0.00001001,
            "minrelaytxfee":0.00000100,"limitclustercount":32,"limitclustersize":55000
        }"#,
            )
            .unwrap()
        };
        assert_eq!(
            pool().limits(),
            Ok(Limits {
                min_rate: 2,
                max_count: 32,
                max_vsize: 55_000
            })
        );
        assert_eq!(
            Mempool {
                relay_enabled: false,
                ..pool()
            }
            .limits(),
            Err(Error::Node)
        );
    }

    #[test]
    fn immature_coinbase_and_unowned_or_tiny_outputs_are_unavailable() {
        let wallet = Wallet::test_wallet().unwrap();
        let outpoint = OutPoint::new(Txid::all_zeros(), 1);
        let output = |confirmations, script: ScriptBuf, value: &str| {
            Output {
                confirmations,
                coinbase: true,
                bestblock: BlockHash::all_zeros(),
                value: RawValue::from_string(value.to_owned()).unwrap(),
                script: Script { hex: script },
            }
            .coin(&wallet, outpoint)
            .unwrap()
        };
        assert!(output(99, wallet.script(), "50.00000000").is_none());
        let mature = output(100, wallet.script(), "50.00000000").unwrap();
        assert_eq!(mature.value, 5_000_000_000);
        assert!(mature.confirmed && !mature.change);
        assert!(output(200, ScriptBuf::new(), "0.10000000").is_none());
        assert!(output(200, wallet.script(), "0.00000999").is_none());
    }

    fn test_node(socket: &TcpListener, path: &Path) -> Node {
        let url = format!("http://{}", socket.local_addr().unwrap());
        let cfg = SignerConfig {
            enabled: false,
            recovery: false,
            retired: false,
            maintenance: false,
            version: "test".into(),
            payout: 1_000_000,
            limit: 500,
            repeat_days: 0,
            max_chain: 8,
            max_fee_rate: 10,
            max_fee: 5_000,
            operator: None,
            rpc: url.clone(),
            esplora: url,
            cookie: path.display().to_string(),
            wallet_dir: String::new(),
            socket: String::new(),
            admin_socket: String::new(),
        };
        Node::open(&cfg, false).unwrap()
    }

    async fn reply(socket: &TcpListener, expected: &str, status: u16, body: &str) -> String {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let (mut stream, _) = socket.accept().await.unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut headers).await.unwrap() > 0 && headers.len() < 4096);
        }
        let length = headers
            .lines()
            .find_map(|h| h.strip_prefix("content-length: "))
            .map_or(0, |n| n.parse::<usize>().unwrap());
        assert!(length < 128 << 10);
        let mut data = vec![0; length];
        reader.read_exact(&mut data).await.unwrap();
        let request = headers + &String::from_utf8(data).unwrap();
        assert!(request.contains(expected));
        let response = format!(
            "HTTP/1.1 {status} test\r\nConnection: close\r\nContent-Length: {}\r\nX-Bitcoin-Chain-Tip: {TESTNET5_GENESIS}\r\nX-Bitcoin-Chain-Tip-Height: 0\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        request
    }

    async fn reply_tip(socket: &TcpListener) {
        let chain = json!({"jsonrpc":"2.0","id":0,"result":{
            "chain":"testnet5","headers":0,"blocks":0,"bestblockhash":TESTNET5_GENESIS,
            "time":0,"mediantime":0,"bits":"","target":"","difficulty":1,"verificationprogress":1,
            "initialblockdownload":false,"chainwork":"","size_on_disk":0,"pruned":false
        }});
        reply(socket, "getblockchaininfo", 200, &chain.to_string()).await;
    }

    #[tokio::test]
    async fn absent_or_reorged_transactions_are_not_accepted_as_mempool_payments() {
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let node = test_node(&socket, Path::new(""));
        let id = Txid::all_zeros();
        let responder = tokio::spawn(async move {
            let status = format!("/tx/{id}/status");
            let probe = format!("/tx/{id}/outspend/0");
            let unconfirmed = r#"{"confirmed":false}"#;
            reply(&socket, &status, 200, unconfirmed).await;
            reply(&socket, &probe, 404, "not found").await;
            reply(&socket, &status, 200, unconfirmed).await;
            reply(&socket, &probe, 503, "chain view moved").await;
            reply(&socket, &status, 200, unconfirmed).await;
            reply(&socket, &probe, 200, r#"{"spent":false}"#).await;
            reply(&socket, &status, 200, unconfirmed).await;
        });
        assert_eq!(node.status(id).await, Ok(Status::Missing));
        assert_eq!(node.status(id).await, Err(Error::Node));
        assert_eq!(node.status(id).await, Ok(Status::Mempool));
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn recovery_verifies_both_scripts_and_requires_confirmation_for_unknown_change() {
        let wallet = Wallet::test_wallet().unwrap();
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let path = env::temp_dir().join(format!("faucet-rescan-{}", process::id()));
        File::create_new(&path).unwrap();
        fs::write(&path, "test:secret").unwrap();
        let mut node = test_node(&socket, &path);
        node.recovery = true;
        let receive = ScriptHash::from_script(&wallet.script()).digest_hex();
        let internal = wallet.change_script();
        let change = ScriptHash::from_script(&internal).digest_hex();
        let coin = Coin {
            outpoint: OutPoint::new(Txid::all_zeros(), 1),
            value: 1_000_000,
            confirmed: true,
            change: true,
        };
        let responder = tokio::spawn(async move {
            let item = |vout, confirmed| {
                json!({"txid":coin.outpoint.txid, "vout":vout,
                "value":coin.value,"status":{"confirmed":confirmed}})
            };
            let page = json!([item(1, true), item(2, false)]).to_string();
            for confirmations in [1, 0, 0] {
                reply(&socket, &receive, 200, "[]").await;
                reply(&socket, &change, 200, &page).await;
                reply_tip(&socket).await;
                let output = json!([{"id":0,"result":{"bestblock":TESTNET5_GENESIS,
                    "value":0.01,"confirmations":confirmations,"coinbase":false,
                    "scriptPubKey":{"hex":internal}}}]);
                let request = reply(&socket, "gettxout", 200, &output.to_string()).await;
                assert_eq!(request.matches("gettxout").count(), 1);
            }
            reply(&socket, &receive, 200, "[]").await;
            reply(
                &socket,
                &change,
                503,
                "scripthash join exceeds --max-sh-creates (10001 creates, cap 10000)",
            )
            .await;
        });
        assert_eq!(node.funds(&wallet, &[]).await, Ok((vec![coin], coin.value)));
        // A reorg between the index and gettxout cannot promote an untrusted coin.
        assert_eq!(node.funds(&wallet, &[]).await, Ok((vec![], 2 * coin.value)));
        // The journal and index may report the same outpoint. Verify it only once.
        let known = Coin {
            confirmed: false,
            ..coin
        };
        assert_eq!(
            node.funds(&wallet, &[known]).await,
            Ok((vec![known], coin.value))
        );
        assert_eq!(node.funds(&wallet, &[known]).await, Err(Error::Node));
        assert!(node.deposits_limited());
        responder.await.unwrap();
        fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn only_a_size_refusal_allows_independently_verified_change() {
        let wallet = Wallet::test_wallet().unwrap();
        let coin = Coin {
            outpoint: OutPoint::new(Txid::all_zeros(), 1),
            value: 1_000_000,
            confirmed: false,
            change: true,
        };
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let path = env::temp_dir().join(format!("faucet-limit-{}", process::id()));
        File::create_new(&path).unwrap();
        fs::write(&path, "test:secret").unwrap();
        let mut node = test_node(&socket, &path);
        let deposit = ScriptHash::from_script(&wallet.script()).digest_hex();
        let change = wallet.change_script();
        let responder = tokio::spawn(async move {
            let refusal = "scripthash join exceeds --max-sh-creates (10001 creates, cap 10000)";
            reply(&socket, &deposit, 503, "scripthash index rebuilding").await;
            reply(&socket, &deposit, 503, refusal).await;
            reply(&socket, &deposit, 200, &format!("[{}]", " ".repeat(512))).await;
            let rpc = |result| json!({"jsonrpc":"2.0","id":0,"result":result}).to_string();
            reply(&socket, "getblockhash", 200, &rpc(json!(TESTNET5_GENESIS))).await;
            reply(&socket, "/block-height/0", 200, TESTNET5_GENESIS).await;
            reply_tip(&socket).await;
            reply(&socket, &ScriptHash::NONE.digest_hex(), 200, "[]").await;
            let output = rpc(json!({"bestblock":TESTNET5_GENESIS,"confirmations":0,
                "value":0.01,"coinbase":false,"scriptPubKey":{"hex":change}}));
            reply(&socket, "gettxout", 200, &format!("[{output}]")).await;
        });
        assert_eq!(node.funds(&wallet, &[coin]).await, Err(Error::Node));
        assert!(!node.deposits_limited());
        node.recovery = true;
        assert_eq!(node.funds(&wallet, &[coin]).await, Err(Error::Node));
        assert!(node.deposits_limited());
        node.recovery = false;
        node.deposits_limited.set(false);
        node.esplora = Esplora::with_limits(&node.rpc.to_string(), TIMEOUT, 256).unwrap();
        assert_eq!(node.funds(&wallet, &[coin]).await, Ok((vec![coin], 0)));
        assert!(node.deposits_limited());
        responder.await.unwrap();
        fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn retirement_checks_each_batch_and_retry_distinguishes_immature_from_absent() {
        let wallet = Wallet::test_wallet().unwrap();
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let path = env::temp_dir().join(format!("faucet-batches-{}", process::id()));
        File::create_new(&path).unwrap();
        fs::write(&path, "test:secret").unwrap();
        let mut node = test_node(&socket, &path);
        let change = wallet.change_script();
        let responder = tokio::spawn(async move {
            let dust = json!([{"txid":Txid::all_zeros(),"vout":9999,"value":13,"status":{"confirmed":false}}]);
            reply(&socket, "/utxo", 200, &dust.to_string()).await;
            reply(&socket, "/utxo", 200, "[]").await;
            reply_tip(&socket).await;
            let output = |id, coinbase| {
                json!({"jsonrpc":"2.0","id":id,"result":{
                "bestblock":TESTNET5_GENESIS,"confirmations":1,
                "value":0.01,"coinbase":coinbase,"scriptPubKey":{"hex":change}}})
            };
            for n in [MAX_INPUTS, 1] {
                let batch: Vec<_> = (0..n).rev().map(|id| output(id, false)).collect();
                reply(&socket, "gettxout", 200, &json!(batch).to_string()).await;
            }
            reply(&socket, "gettxout", 200, &output(0, true).to_string()).await;
            reply(
                &socket,
                "gettxout",
                200,
                r#"{"jsonrpc":"2.0","id":0,"result":null}"#,
            )
            .await;
        });
        let candidates: Vec<_> = (0..=MAX_INPUTS as u32)
            .map(|vout| Coin {
                outpoint: OutPoint::new(Txid::all_zeros(), vout),
                value: 1_000_000,
                confirmed: true,
                change: true,
            })
            .collect();
        assert_eq!(node.funds(&wallet, &candidates).await, Err(Error::Storage));
        node.retired = true;
        let verified = node.funds(&wallet, &candidates).await.unwrap();
        let point = candidates.first().unwrap().outpoint;
        assert_eq!(verified, (candidates, 13));
        assert_eq!(node.unspent(&wallet, point).await, Err(Error::Waiting));
        assert_eq!(node.unspent(&wallet, point).await, Ok(None));
        responder.await.unwrap();
        fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn wrong_genesis_stops_before_any_preflight_and_cookie_rotation_is_seen() {
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let path = env::temp_dir().join(format!("faucet-cookie-{}", process::id()));
        File::create_new(&path).unwrap();
        let node = test_node(&socket, &path);
        let responder = tokio::spawn(async move {
            for password in ["before", "after"] {
                let body = json!({"jsonrpc":"2.0","id":0,"result":genesis_block(Network::Testnet4).block_hash()});
                let basic = format!("Basic {}", STANDARD.encode(format!("test:{password}")));
                let request = reply(&socket, &basic, 200, &body.to_string()).await;
                assert!(request.contains("\"getblockhash\""));
            }
        });
        for password in ["before", "after"] {
            fs::write(&path, format!("test:{password}\n")).unwrap();
            assert!(authorization(&path).unwrap().is_sensitive());
            assert_eq!(node.policy().await, Err(Error::Identity));
        }
        responder.await.unwrap();
        fs::remove_file(path).unwrap();
    }
}
