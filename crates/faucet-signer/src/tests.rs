#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use std::{
    cell::RefCell,
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use bitcoin::{Address, Network, Script, ScriptBuf, hashes::Hash};

use super::*;
use admin::Command;
use journal::DAY;

const NOW: u64 = DAY * 10;
const POLICY: &str = "epoch-1";
const AMOUNT: u64 = 1_000_000;

fn destination() -> String {
    Address::p2wsh(Script::new(), Network::Testnet4).to_string()
}

fn account(n: u32) -> String {
    format!("{n:064x}")
}
fn request(n: u32) -> String {
    format!("{n:032x}")
}

fn deposit(n: u8, value: u64) -> Coin {
    Coin {
        outpoint: OutPoint::new(Txid::from_byte_array([n; 32]), 0),
        value,
        change: false,
        confirmed: true,
    }
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "faucet-signer-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn signer(&self) -> Signer<Fake> {
        self.load(true)
    }

    fn load(&self, create: bool) -> Signer<Fake> {
        let cfg = SignerConfig {
            enabled: true,
            recovery: false,
            retired: false,
            maintenance: false,
            version: POLICY.into(),
            payout: AMOUNT,
            limit: 500,
            repeat_days: 0,
            max_chain: 8,
            max_fee_rate: 10,
            max_fee: 10_000,
            operator: None,
            rpc: String::new(),
            cookie: String::new(),
            esplora: String::new(),
            wallet_dir: self.0.display().to_string(),
            socket: self.0.join("claims").display().to_string(),
            admin_socket: self.0.join("admin").display().to_string(),
        };
        validate(&cfg).unwrap();
        let (_, wallet, db) = open(&self.0, create, false).unwrap();
        let fake = Fake {
            limits: Limits {
                min_rate: 1,
                max_count: 64,
                max_vsize: 101_000,
            },
            change: wallet.change_script(),
            chain: RefCell::new(ChainState::default()),
            reject: false,
            lose_reply: false,
            drop_tx: false,
            wrong_chain: false,
            recipient_spends: 0,
            bad_status: None,
            fail_lookup: false,
            blocked: None,
            policy_delay: Duration::ZERO,
            status_delay: Duration::ZERO,
        };
        fake.chain.borrow_mut().coins.push(deposit(1, 100 * AMOUNT));
        let mut s = Signer::new(cfg, fake, wallet, db);
        s.clock = || Ok(0);
        s
    }

    fn restart(&self, s: Signer<Fake>) -> Signer<Fake> {
        let Signer { node, cfg, .. } = s;
        let (_, wallet, db) = open(&self.0, false, false).unwrap();
        let mut s = Signer::new(cfg, node, wallet, db);
        s.clock = || Ok(0);
        s
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[derive(Default)]
struct ChainState {
    coins: Vec<Coin>,
    seen: HashMap<Txid, Status>,
    broadcast: Vec<Transaction>,
}

struct Fake {
    chain: RefCell<ChainState>,
    change: ScriptBuf,
    limits: Limits,
    reject: bool,
    lose_reply: bool,
    drop_tx: bool,
    wrong_chain: bool,
    recipient_spends: u8,
    bad_status: Option<Txid>,
    fail_lookup: bool,
    blocked: Option<Txid>,
    policy_delay: Duration,
    status_delay: Duration,
}

impl Fake {
    fn confirm(&self) {
        let mut chain = self.chain.borrow_mut();
        for status in chain.seen.values_mut() {
            *status = Status::Confirmed;
        }
        for coin in &mut chain.coins {
            coin.confirmed = true;
        }
    }

    fn evict(&self) {
        let mut chain = self.chain.borrow_mut();
        chain.seen.clear();
        chain.coins = vec![deposit(1, 100 * AMOUNT)];
    }
}

impl Chain for Fake {
    async fn policy(&self) -> Result<Limits> {
        if !self.policy_delay.is_zero() {
            tokio::time::sleep(self.policy_delay).await;
        }
        if self.wrong_chain {
            Err(Error::Identity)
        } else {
            Ok(self.limits)
        }
    }
    async fn funds(&self, _: &Wallet, _: &[Coin]) -> Result<(Vec<Coin>, u64)> {
        Ok((self.chain.borrow().coins.clone(), 0))
    }
    async fn unspent(&self, _: &Wallet, point: OutPoint) -> Result<Option<Coin>> {
        Ok(self
            .chain
            .borrow()
            .coins
            .iter()
            .find(|coin| coin.outpoint == point)
            .copied())
    }
    async fn status(&self, txid: Txid) -> Result<Status> {
        if self.blocked == Some(txid) {
            return std::future::pending().await;
        }
        if !self.status_delay.is_zero() {
            tokio::time::sleep(self.status_delay).await;
        }
        if self.fail_lookup || self.bad_status == Some(txid) {
            return Err(Error::Node);
        }
        Ok(self
            .chain
            .borrow()
            .seen
            .get(&txid)
            .copied()
            .unwrap_or(Status::Missing))
    }
    async fn cluster(&self, _: Txid) -> Result<Cluster> {
        let mut members: Vec<_> = self
            .chain
            .borrow()
            .seen
            .iter()
            .filter_map(|(id, s)| (*s == Status::Mempool).then_some(*id))
            .collect();
        members.extend((0..self.recipient_spends).map(|n| Txid::from_byte_array([n; 32])));
        Ok(Cluster {
            vsize: 250 * members.len() as u64,
            members,
        })
    }
    async fn preflight(&self, tx: &Transaction) -> Result<()> {
        if self.reject
            || !tx.input.iter().all(|i| {
                self.chain
                    .borrow()
                    .coins
                    .iter()
                    .any(|c| c.outpoint == i.previous_output)
            })
        {
            return Err(Error::Rejected);
        }
        Ok(())
    }
    async fn submit(&self, tx: &Transaction) -> Result<()> {
        let mut chain = self.chain.borrow_mut();
        chain.broadcast.push(tx.clone());
        if self.drop_tx {
            return Err(Error::Node);
        }
        let id = tx.compute_txid();
        chain.seen.insert(id, Status::Mempool);
        for i in &tx.input {
            chain.coins.retain(|c| c.outpoint != i.previous_output);
        }
        for (index, out) in tx.output.iter().enumerate() {
            if out.script_pubkey == self.change {
                chain.coins.push(Coin {
                    outpoint: OutPoint::new(id, index as u32),
                    value: out.value.to_sat(),
                    change: true,
                    confirmed: false,
                });
            }
        }
        if self.lose_reply {
            Err(Error::Node)
        } else {
            Ok(())
        }
    }
}

impl Signer<Fake> {
    async fn pay(&mut self, user: u32, id: u32, at: u64) -> Result<Receipt> {
        self.claim(&account(user), &request(id), &destination(), POLICY, at)
            .await
    }
}

#[test]
fn single_owner_and_missing_wallet_or_journal_fail_closed() {
    let dir = Temp::new();
    assert!(open(&dir.0, false, false).is_err());
    let owner = open(&dir.0, true, false).unwrap();
    assert!(matches!(open(&dir.0, false, false), Err(Error::Busy)));
    drop(owner);
    assert!(open(&dir.0, true, false).is_err());
    fs::remove_file(dir.0.join("journal.sqlite")).unwrap();
    assert!(open(&dir.0, false, false).is_err());
    assert!(open(&dir.0, true, false).is_err());
    let dir = Temp::new();
    drop(open(&dir.0, true, false).unwrap());
    fs::remove_file(dir.0.join("wallet.key")).unwrap();
    assert!(open(&dir.0, false, false).is_err());
}

#[tokio::test]
async fn restored_parent_precedes_children_and_reuses_the_same_bytes() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.lose_reply = true;
    let first = s.pay(1, 1, NOW).await.unwrap();
    assert_eq!(first.state, "submitted");
    let second = s.pay(2, 2, NOW).await.unwrap();
    let txs = s.node.chain.borrow().broadcast.clone();
    assert_eq!(txs[1].input[0].previous_output.txid.to_string(), first.txid);
    assert_eq!(txs[1].compute_txid().to_string(), second.txid);
    assert_eq!(txs[0].output[0].value.to_sat(), AMOUNT);
    s.node.evict();
    let mut s = dir.restart(s);
    s.cfg.recovery = true;
    s.reconcile(NOW + DAY, true).await.unwrap();
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 2);
    assert_eq!(s.db.counts().unwrap().unresolved, 2);
    s.cfg.recovery = false;
    s.cfg.enabled = false;
    s.reconcile(NOW + DAY, true).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast, txs);
    s.cfg.enabled = true;
    s.reconcile(NOW + DAY, true).await.unwrap();
    assert_eq!(&s.node.chain.borrow().broadcast[2..], txs);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 0);
    assert_eq!(s.pay(1, 1, NOW + DAY).await.unwrap().txid, first.txid);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 4);
    assert_eq!(s.pay(2, 1, NOW + DAY).await.unwrap_err(), Error::Ineligible);
    assert_eq!(
        s.status(Some(&account(2)), NOW)
            .await
            .unwrap()
            .receipts
            .len(),
        1
    );
    assert!(s.status(None, NOW).await.unwrap().receipts.is_empty());
}

#[tokio::test]
async fn confirmed_inputs_first_then_shortest_change_and_shared_eight_claim_cap() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let first = s.pay(1, 1, NOW).await.unwrap();
    for n in 2..=8 {
        s.pay(n, n, NOW).await.unwrap();
        let chain = s.node.chain.borrow();
        let last = chain.broadcast.last().unwrap();
        assert_eq!(last.input[0].previous_output.txid.to_string(), first.txid);
    }
    assert_eq!(s.pay(9, 9, NOW).await.unwrap_err(), Error::Waiting);
    s.node.chain.borrow_mut().coins.push(deposit(2, 4 * AMOUNT));
    s.pay(9, 9, NOW).await.unwrap();
    assert_eq!(
        s.node.chain.borrow().broadcast[8].input[0].previous_output,
        deposit(2, 0).outpoint
    );
    s.node.confirm();
    s.reconcile(NOW + 11, false).await.unwrap();
    assert_eq!(s.db.counts().unwrap().confirmed, 9);
    s.pay(10, 10, NOW + 11).await.unwrap();
}

mod funds;

#[tokio::test]
async fn recipient_activity_and_fake_unconfirmed_returns_cannot_expand_capacity() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.pay(1, 1, NOW).await.unwrap();
    s.node.recipient_spends = 62;
    assert_eq!(s.pay(2, 2, NOW).await.unwrap_err(), Error::Waiting);
    s.node.recipient_spends = 1;
    s.node.limits.max_vsize = 2_000;
    assert_eq!(s.pay(2, 2, NOW).await.unwrap_err(), Error::Waiting);
    s.node.limits.max_vsize = 101_000;
    s.pay(2, 2, NOW).await.unwrap();
    let mut unknown = deposit(3, 10 * AMOUNT);
    unknown.confirmed = false;
    s.node.chain.borrow_mut().coins = vec![
        unknown,
        Coin {
            change: true,
            confirmed: false,
            ..deposit(4, 10 * AMOUNT)
        },
    ];
    assert_eq!(s.pay(3, 3, NOW).await.unwrap_err(), Error::Funds);
    assert_eq!(s.db.slots(NOW).unwrap(), 2);
}

#[tokio::test]
async fn policy_fees_and_preflight_never_consume_a_slot() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let mut bad = s.cfg.clone();
    bad.limit = 0;
    assert_eq!(validate(&bad), Err(Error::Policy));
    bad.limit = 1;
    bad.operator = Some("A".repeat(64));
    assert_eq!(validate(&bad), Err(Error::Policy));
    s.cfg.enabled = false;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Paused);
    s.cfg.enabled = true;
    s.node.wrong_chain = true;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Identity);
    assert!(s.status(None, NOW).await.unwrap().balance.is_none());
    s.node.wrong_chain = false;
    s.node.limits.min_rate = 11;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Fee);
    s.node.limits.min_rate = 1;
    s.cfg.max_fee = 1;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Fee);
    s.cfg.max_fee = 10_000;
    s.node.reject = true;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Rejected);
    assert_eq!(s.db.slots(NOW).unwrap(), 0);
    s.node.reject = false;
    s.cfg.version = "new".into();
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Stale);
    s.cfg.version = POLICY.into();
    s.pay(1, 1, NOW).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
}

#[tokio::test]
async fn five_hundred_slots_expire_exactly_once_and_a_lower_limit_preserves_history() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.chain.borrow_mut().coins = vec![deposit(1, 1_000 * AMOUNT)];
    for n in 1..=500 {
        let id = s.pay(n, n, NOW).await.unwrap().txid.parse().unwrap();
        s.node.confirm();
        s.db.observe(id, Status::Confirmed, NOW, None).unwrap();
    }
    assert_eq!(s.db.slots(NOW).unwrap(), 500);
    assert_eq!(
        s.pay(501, 501, NOW + DAY - 1).await.unwrap_err(),
        Error::Limit
    );
    assert!(s.db.history(&account(501)).unwrap().is_empty());
    let mut s = dir.restart(s);
    s.cfg.limit = 1;
    s.cfg.payout *= 2;
    assert_eq!(
        s.pay(501, 501, NOW + DAY - 1).await.unwrap_err(),
        Error::Limit
    );
    assert_eq!(s.pay(501, 501, NOW + DAY).await.unwrap().amount, 2 * AMOUNT);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);
    assert_eq!(s.pay(502, 502, NOW + DAY).await.unwrap_err(), Error::Limit);
    assert_eq!(s.pay(1, 1, NOW + DAY).await.unwrap().amount, AMOUNT);
}

#[tokio::test]
async fn operator_can_repeat_after_submission_but_cannot_duplicate_a_missing_payment() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.operator = Some(account(1));
    s.node.drop_tx = true;
    let original = s.pay(1, 1, NOW).await.unwrap();
    assert_eq!(original.state, "unresolved");
    assert_eq!(s.pay(1, 2, NOW + DAY).await.unwrap_err(), Error::Ineligible);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);
    assert_eq!(s.pay(2, 2, NOW + DAY).await.unwrap_err(), Error::Waiting);
    s.node.drop_tx = false;
    s.reconcile(NOW + DAY, false).await.unwrap();
    assert_eq!(
        s.node.chain.borrow().broadcast[1]
            .compute_txid()
            .to_string(),
        original.txid
    );
    s.pay(1, 2, NOW + DAY).await.unwrap();
    s.cfg.limit = 2;
    assert_eq!(s.pay(1, 3, NOW + DAY).await.unwrap_err(), Error::Limit);
    s.cfg.operator = None;
    assert_eq!(
        s.pay(1, 3, NOW + 2 * DAY).await.unwrap_err(),
        Error::Ineligible
    );
    s.cfg.repeat_days = 2;
    assert_eq!(
        s.pay(1, 3, NOW + 3 * DAY - 1).await.unwrap_err(),
        Error::Ineligible
    );
    s.pay(1, 3, NOW + 3 * DAY).await.unwrap();
    assert_eq!(s.db.history(&account(1)).unwrap().len(), 3);
}

#[tokio::test]
async fn maintenance_pays_no_claim_slot_and_respects_cooldown() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.maintain(NOW).await.unwrap();
    assert!(s.node.chain.borrow().broadcast.is_empty());
    s.cfg.maintenance = true;
    s.maintain(NOW).await.unwrap();
    assert_eq!(s.db.slots(NOW).unwrap(), 0);
    assert_eq!(s.node.chain.borrow().broadcast[0].output.len(), 8);
    assert!(!s.db.can_split(NOW + DAY).unwrap());
    s.node.confirm();
    s.reconcile(NOW + 10, false).await.unwrap();
    assert!(!s.db.can_split(NOW + 3599).unwrap());
    assert!(s.db.can_split(NOW + 3600).unwrap());
    s.maintain(NOW + 3600).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
    s.cfg.limit = 1;
    s.pay(1, 1, NOW + 3600).await.unwrap();
    assert_eq!(s.db.slots(NOW + 3600).unwrap(), 1);
}

#[tokio::test]
async fn conflict_freezes_the_branch_but_independent_deposits_remain_usable() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.pay(1, 1, NOW).await.unwrap();
    s.pay(2, 2, NOW).await.unwrap();
    s.node.evict();
    s.node.chain.borrow_mut().coins = vec![deposit(3, 10 * AMOUNT)];
    s.node
        .chain
        .borrow_mut()
        .seen
        .insert(deposit(1, 0).outpoint.txid, Status::Confirmed);
    s.reconcile(NOW + 10, false).await.unwrap();
    assert_eq!(s.db.counts().unwrap().unresolved, 2);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 2);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 2);
    s.node
        .chain
        .borrow_mut()
        .coins
        .push(deposit(1, 100 * AMOUNT));
    s.reconcile(NOW + 60, false).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 2);
    s.pay(3, 3, NOW + 60).await.unwrap();
    assert_eq!(
        s.node.chain.borrow().broadcast[2].input[0].previous_output,
        deposit(3, 0).outpoint
    );
    s.reconcile(NOW + 60, true).await.unwrap();
    assert_eq!(s.db.counts().unwrap().unresolved, 0);
}

#[tokio::test]
async fn sweep_is_private_single_use_revalidated_and_never_automatic() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let preview = || Command::Preview {
        version: POLICY.into(),
        destination: destination(),
    };
    let confirm = |v: &serde_json::Value| Command::Sweep {
        version: POLICY.into(),
        token: v["token"].as_str().unwrap().into(),
    };
    assert!(serde_json::from_str::<Request>(r#"{"op":"sweep","token":"x"}"#).is_err());
    assert!(s.admin(preview(), NOW).await.is_err());
    s.cfg.enabled = false;
    s.cfg.retired = true;
    assert!(s.status(None, NOW).await.unwrap().return_address.is_none());
    let old = s.admin(preview(), NOW).await.unwrap();
    assert_eq!(
        s.admin(confirm(&old), NOW + 120).await.unwrap_err(),
        Error::Stale
    );
    let old = s.admin(preview(), NOW).await.unwrap();
    s.node.chain.borrow_mut().coins.push(deposit(2, AMOUNT));
    assert_eq!(
        s.admin(confirm(&old), NOW + 1).await.unwrap_err(),
        Error::Stale
    );
    let valid = s.admin(preview(), NOW).await.unwrap();
    assert_eq!(
        valid["fee"].as_u64().unwrap() + valid["amount"].as_u64().unwrap(),
        101 * AMOUNT
    );
    assert!(s.node.chain.borrow().broadcast.is_empty());
    s.node.drop_tx = true;
    let tx = s.admin(confirm(&valid), NOW + 1).await.unwrap();
    assert_eq!(s.db.slots(NOW + 1).unwrap(), 0);
    assert_eq!(
        s.admin(confirm(&valid), NOW + 1).await.unwrap_err(),
        Error::Stale
    );
    assert_eq!(
        s.admin(preview(), NOW + 1).await.unwrap_err(),
        Error::Waiting
    );
    s.node.drop_tx = false;
    s.reconcile(NOW + 60, false).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
    assert!(serde_json::from_str::<Command>(r#"{"op":"reconcile"}"#).is_err());
    assert_eq!(
        s.admin(
            Command::Reconcile {
                version: "stale".into()
            },
            NOW + 60
        )
        .await
        .unwrap_err(),
        Error::Stale
    );
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
    s.admin(
        Command::Reconcile {
            version: POLICY.into(),
        },
        NOW + 60,
    )
    .await
    .unwrap();
    assert_eq!(
        s.node.chain.borrow().broadcast[1]
            .compute_txid()
            .to_string(),
        tx["txid"]
    );
}

#[tokio::test]
async fn dust_remainder_never_blocks_a_better_coin_or_advertises_ready() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let tricky = deposit(9, AMOUNT + 1125);
    s.node.chain.borrow_mut().coins = vec![tricky];
    assert_eq!(s.status(None, NOW).await.unwrap().state, "fee");
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Fee);
    assert_eq!(s.db.slots(NOW).unwrap(), 0);
    s.node
        .chain
        .borrow_mut()
        .coins
        .push(deposit(2, 10 * AMOUNT));
    s.node.limits.max_count = 1;
    assert_eq!(s.pay(1, 1, NOW + 5).await.unwrap_err(), Error::Waiting);
    s.node.limits.max_count = 64;
    assert_eq!(s.status(None, NOW + 10).await.unwrap().state, "ready");
    s.pay(1, 1, NOW + 10).await.unwrap();
    let chain = s.node.chain.borrow();
    assert_eq!(chain.broadcast[0].input.len(), 1);
    assert_eq!(
        chain.broadcast[0].input[0].previous_output,
        deposit(2, 0).outpoint
    );
}

#[tokio::test]
async fn retry_checks_current_chain_policy_and_a_bad_status_does_not_starve_other_payments() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.clock = || Ok(NOW + 7);
    let first = s.pay(1, 1, NOW).await.unwrap();
    let second = s.pay(2, 2, NOW).await.unwrap();
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 2);
    assert_eq!(s.db.slots(NOW + DAY + 7).unwrap(), 0);
    s.node.evict();
    s.cfg.max_chain = 1;
    s.reconcile(NOW + 30, false).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 3);
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    s.node.confirm();
    s.reconcile(NOW + 60, false).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 4);
    s.node.confirm();
    s.node.bad_status = Some(second.txid.parse().unwrap());
    assert_eq!(s.reconcile(NOW + 90, true).await, Err(Error::Node));
    assert_eq!(
        s.db.find(&account(1), &first.id).unwrap().unwrap().state,
        "confirmed"
    );
    assert_eq!(
        s.db.find(&account(2), &second.id).unwrap().unwrap().state,
        "submitted"
    );
}

#[tokio::test]
async fn interruption_at_journal_boundaries_never_changes_the_payment() {
    const CHILD: &str = "FAUCET_SIGNER_TEST_BOUNDARY";
    const DIRECTORY: &str = "FAUCET_SIGNER_TEST_DIR";
    if let Ok(at) = std::env::var(CHILD) {
        let path = PathBuf::from(std::env::var_os(DIRECTORY).unwrap());
        let dir = std::mem::ManuallyDrop::new(Temp(path));
        let mut s = dir.signer();
        let f = s.funding().await.unwrap();
        let script = s.wallet.destination(&destination()).unwrap();
        let (coins, reserves) = f.select(AMOUNT, script.len()).unwrap();
        let signed = s
            .wallet
            .build(
                &coins,
                Target::Pay {
                    script,
                    amount: AMOUNT,
                    reserves,
                },
                f.fees,
            )
            .unwrap();
        s.node.preflight(&signed.tx).await.unwrap();
        fs::write(
            dir.0.join("expected"),
            bitcoin::consensus::serialize(&signed.tx),
        )
        .unwrap();
        if at == "preflight" {
            std::process::exit(42);
        }
        s.db.commit(
            &s.cfg,
            Purpose::Claim {
                account: &account(1),
                id: &request(1),
            },
            &coins,
            &signed,
            NOW,
        )
        .unwrap();
        if at == "committed" {
            std::process::exit(42);
        }
        let id = signed.tx.compute_txid();
        s.db.attempt(id, NOW).unwrap();
        s.node.submit(&signed.tx).await.unwrap();
        if at == "broadcast" {
            std::process::exit(42);
        }
        s.db.observe(id, Status::Mempool, NOW, None).unwrap();
        std::process::exit(42);
    }
    for at in ["preflight", "committed", "broadcast", "acknowledged"] {
        let dir = Temp::new();
        let stopped = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::interruption_at_journal_boundaries_never_changes_the_payment",
            ])
            .env(CHILD, at)
            .env(DIRECTORY, &dir.0)
            .output()
            .unwrap();
        assert_eq!(
            stopped.status.code(),
            Some(42),
            "{}",
            String::from_utf8_lossy(&stopped.stderr)
        );
        let mut s = dir.load(false);
        let expected: Transaction =
            bitcoin::consensus::deserialize(&fs::read(dir.0.join("expected")).unwrap()).unwrap();
        if at == "preflight" {
            assert_eq!(s.db.slots(NOW).unwrap(), 0);
        }
        if matches!(at, "broadcast" | "acknowledged") {
            s.node.submit(&expected).await.unwrap();
        }
        s.reconcile(NOW + 60, false).await.unwrap();
        assert_eq!(
            s.pay(1, 1, NOW + 60).await.unwrap().txid,
            expected.compute_txid().to_string()
        );
        assert_eq!(s.db.slots(NOW + 60).unwrap(), 1);
        assert_eq!(s.node.chain.borrow().broadcast, vec![expected]);
    }
}

#[tokio::test]
async fn sweep_excludes_unaffordable_inputs_and_reorged_deposits_can_recover() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.pay(1, 1, NOW).await.unwrap();
    s.node.evict();
    s.node.chain.borrow_mut().coins.clear();
    s.reconcile(NOW + 10, false).await.unwrap();
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    s.node
        .chain
        .borrow_mut()
        .coins
        .push(deposit(1, 100 * AMOUNT));
    s.reconcile(NOW + 20, false).await.unwrap();
    assert_eq!(s.db.counts().unwrap().unconfirmed, 1);
    s.node.confirm();
    s.reconcile(NOW + 30, false).await.unwrap();
    s.node.chain.borrow_mut().coins = (2..=131).map(|id| deposit(id, AMOUNT)).collect();
    s.cfg.retired = true;
    s.cfg.enabled = false;
    s.cfg.max_fee = 200;
    let summary = s
        .admin(
            Command::Preview {
                version: POLICY.into(),
                destination: destination(),
            },
            NOW + 30,
        )
        .await
        .unwrap();
    assert_eq!(summary["excluded"], 128 * AMOUNT);
    assert_eq!(
        summary["fee"].as_u64().unwrap() + summary["amount"].as_u64().unwrap(),
        2 * AMOUNT
    );
}

#[tokio::test]
async fn restore_scans_the_entire_journal_across_restarts_without_skipping_failed_lookups() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let mut first = None;
    for n in 1..=35 {
        let id = s.pay(n, n, NOW).await.unwrap().txid.parse().unwrap();
        s.node.confirm();
        s.db.observe(id, Status::Confirmed, NOW, None).unwrap();
        first.get_or_insert(id);
    }
    let status = s.admin(Command::Status, NOW).await.unwrap();
    assert_eq!(status["recovery_remaining"], 0);
    s.cfg.recovery = true;
    s.cfg.enabled = false;
    s.cfg.version = "restore-1".into();
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 35);
    s.node.bad_status = first;
    assert_eq!(s.reconcile(NOW + 1, true).await, Err(Error::Node));
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 4);
    let mut s = dir.restart(s);
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 4);
    assert_eq!(s.reconcile(NOW + 2, true).await, Err(Error::Node));
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 1);
    s.node.bad_status = None;
    s.node.chain.borrow_mut().seen.remove(&first.unwrap());
    let status = s
        .admin(
            Command::Reconcile {
                version: s.cfg.version.clone(),
            },
            NOW + 3,
        )
        .await
        .unwrap();
    assert_eq!(status["recovery_remaining"], 0);
    assert_eq!(status["unresolved"], 1);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 35);
    s.cfg.version = "restore-2".into();
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 35);
}

#[tokio::test]
async fn expiry_and_immediate_operator_repeats_recheck_unconfirmed_receipts() {
    for repeat in [false, true] {
        let dir = Temp::new();
        let mut s = dir.signer();
        if repeat {
            s.cfg.operator = Some(account(1));
        } else {
            s.cfg.limit = 1;
        }
        s.pay(1, 1, NOW).await.unwrap();
        s.node.evict();
        s.node
            .chain
            .borrow_mut()
            .coins
            .push(deposit(2, 10 * AMOUNT));
        let at = if repeat { NOW + 1 } else { NOW + DAY };
        let user = if repeat { 1 } else { 2 };
        assert_eq!(s.pay(user, 2, at).await.unwrap_err(), Error::Waiting);
        assert!(s.db.find(&account(user), &request(2)).unwrap().is_none());
        assert_eq!(s.db.slots(at).unwrap(), 1);
        assert_eq!(s.db.counts().unwrap().unresolved, 1);
        s.reconcile(at, true).await.unwrap();
        s.pay(user, 2, at).await.unwrap();
    }
}

mod reconciliation;

#[tokio::test]
async fn pause_requires_current_version_and_survives_an_old_config_restart() {
    let dir = Temp::new();
    let mut signer = dir.signer();
    let mut stale = signer.cfg.clone();
    let pause = |version: &str| Command::Pause {
        version: version.into(),
    };
    assert!(matches!(
        signer.admin(pause("stale"), NOW).await,
        Err(Error::Stale)
    ));
    assert!(signer.cfg.enabled);
    let response = signer.admin(pause(POLICY), NOW).await.unwrap();
    assert_eq!(
        response,
        serde_json::json!({"paused":true,"version":POLICY})
    );
    assert!(matches!(signer.pay(1, 1, NOW).await, Err(Error::Paused)));
    admin::apply_pause(&mut stale).unwrap();
    assert!(!stale.enabled);
    stale.enabled = true;
    stale.version = "new-version".into();
    admin::apply_pause(&mut stale).unwrap();
    assert!(stale.enabled);
}

#[tokio::test]
async fn private_receipt_lookup_during_pause_cannot_disclose_another_account() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let paid = s.pay(1, 1, NOW).await.unwrap();
    s.cfg.enabled = false;
    let lookup = |user, id| Request::Receipt {
        account: account(user),
        id: request(id),
    };
    let receipt = s.handle(lookup(1, 1), NOW).await.unwrap().receipt.unwrap();
    assert_eq!(receipt.txid, paid.txid);
    assert!(s.handle(lookup(2, 1), NOW).await.unwrap().receipt.is_none());
    assert!(s.handle(lookup(2, 9), NOW).await.unwrap().receipt.is_none());
    assert_eq!(s.db.slots(NOW).unwrap(), 1);
}

#[tokio::test(start_paused = true)]
async fn timeout_after_commit_returns_an_uncertain_result_and_keeps_the_receipt() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.lose_reply = true;
    s.node.status_delay = Duration::from_secs(30);
    let claim = Request::Claim {
        account: account(1),
        id: request(1),
        address: destination(),
        version: POLICY.to_owned(),
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    let reply = daemon::web_reply(&mut s, claim, NOW, deadline).await;
    assert_eq!(reply.problem.as_deref(), Some("unavailable"));
    let saved = s.db.find(&account(1), &request(1)).unwrap().unwrap();
    let retried = s.pay(1, 1, NOW + 10).await.unwrap();
    assert_eq!(saved.txid, retried.txid);
    assert_eq!(s.db.slots(NOW + 10).unwrap(), 1);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
}
