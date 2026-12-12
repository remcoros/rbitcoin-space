use super::*;
use bitcoin::WPubkeyHash;

#[tokio::test]
async fn restoring_a_pre_funding_journal_recovers_confirmed_change_without_guessing_claims() {
    let dir = Temp::new();
    drop(dir.signer());
    let journal = dir.0.join("journal.sqlite");
    let backup = dir.0.join("before.sqlite");
    fs::copy(&journal, &backup).unwrap();

    let mut s = dir.load(false);
    s.pay(1, 1, NOW).await.unwrap();
    let expected = s.funding().await.unwrap();
    assert!(!expected.history_gap);
    assert!(expected.balance > AMOUNT);
    let chain = s.node.chain.take();
    drop(s);
    fs::copy(backup, journal).unwrap();
    let mut s = dir.load(false);
    s.node.chain.replace(chain);
    s.cfg.enabled = false;
    s.cfg.recovery = true;
    // Without its journal, even our own unconfirmed change is untrusted.
    assert_eq!(s.funding().await.unwrap().balance, 0);
    s.node.confirm();
    let status = s.admin(Command::Status, NOW).await.unwrap();
    assert_eq!(status["spendable"], expected.balance);
    assert_eq!(status["history_gap"], true);
    assert_eq!(status["paused"], true);
    assert!(s.db.history(&account(1)).unwrap().is_empty());
    assert_eq!(s.db.slots(NOW).unwrap(), 0);

    let mut s = dir.restart(s);
    assert!(s.funding().await.unwrap().history_gap);
    s.cfg.recovery = false;
    s.cfg.retired = true;
    let summary = s
        .admin(
            Command::Preview {
                version: POLICY.into(),
                destination: destination(),
            },
            NOW,
        )
        .await
        .unwrap();
    assert_eq!(
        summary["amount"].as_u64().unwrap() + summary["fee"].as_u64().unwrap(),
        expected.balance
    );
    assert_eq!(summary["excluded"], 0);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
}

#[tokio::test]
async fn payment_avoids_two_reserves_that_would_both_hit_the_fee_cap() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.chain.borrow_mut().coins = vec![deposit(1, 3_002_447)];
    s.pay(1, 1, NOW).await.unwrap();
    assert_eq!(s.node.chain.borrow().coins.len(), 1);
    s.pay(2, 2, NOW).await.unwrap();
    assert_eq!(s.db.slots(NOW).unwrap(), 2);
}

#[tokio::test]
async fn a_smaller_exact_pair_can_pay_even_when_the_largest_inputs_cannot() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.max_fee = 157;
    s.node.chain.borrow_mut().coins = vec![
        deposit(1, 500_100),
        deposit(2, 500_079),
        deposit(3, 500_078),
    ];
    let script = ScriptBuf::new_p2wpkh(&WPubkeyHash::from_byte_array([7; 20]));
    let address = Address::from_script(&script, Network::Testnet4)
        .unwrap()
        .to_string();
    assert_eq!(s.status(None, NOW).await.unwrap().state, "ready");
    s.claim(&account(1), &request(1), &address, POLICY, NOW)
        .await
        .unwrap();
    let chain = s.node.chain.borrow();
    assert_eq!(chain.coins, vec![deposit(1, 500_100)]);
    assert_eq!(chain.broadcast[0].vsize(), 157);
    assert_eq!(chain.broadcast[0].output.len(), 1);
}

#[tokio::test]
async fn maintenance_falls_back_to_two_useful_outputs_when_eight_are_too_expensive() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.max_fee = 160;
    s.cfg.maintenance = true;
    s.node.chain.borrow_mut().coins = vec![deposit(1, 10_000_000)];
    s.maintain(NOW).await.unwrap();
    let split = s.node.chain.borrow().broadcast[0].clone();
    assert_eq!(split.output.len(), 2);
    assert_eq!(split.vsize(), 154);
    s.pay(1, 1, NOW).await.unwrap();
}

// Each split creates an independent journal parent. Only the last is present locally.
fn independent_splits(s: &mut Signer<Fake>, outputs: u8) {
    let mut chain = s.node.chain.borrow_mut();
    chain.coins.clear();
    for i in 1..=17 {
        let input = deposit(i, (20 - u64::from(i)) * 10 * AMOUNT);
        let signed = s
            .wallet
            .build(
                &[input],
                Target::Split(outputs),
                funding::fees(&s.cfg, s.node.limits),
            )
            .unwrap();
        s.db.commit(&s.cfg, Purpose::Split, &[input], &signed, NOW)
            .unwrap();
        if outputs == 2 || i == 17 {
            chain.coins.extend_from_slice(&signed.change);
        }
        if i == 17 {
            chain.seen.insert(signed.tx.compute_txid(), Status::Mempool);
        }
    }
}

#[tokio::test]
async fn failed_cluster_checks_rotate_and_the_next_claim_can_use_the_ready_page() {
    let dir = Temp::new();
    let mut s = dir.signer();
    independent_splits(&mut s, 2);
    assert_eq!(s.funding().await.unwrap().balance, 0);
    assert_eq!(s.status(None, NOW).await.unwrap().state, "ready");
    s.pay(1, 1, NOW).await.unwrap();
}

#[tokio::test]
async fn missing_first_page_of_change_does_not_hide_the_next_page() {
    let dir = Temp::new();
    let mut s = dir.signer();
    independent_splits(&mut s, 8);
    assert_eq!(s.funding().await.unwrap().balance, 0);
    let ready = s.funding().await.unwrap();
    assert!(ready.balance > AMOUNT);
    assert!(!ready.history_gap);
    assert!(!s.funding().await.unwrap().history_gap);
}

#[tokio::test(start_paused = true)]
async fn cancelled_cluster_scan_resumes_at_the_next_independent_parent() {
    let dir = Temp::new();
    let mut s = dir.signer();
    independent_splits(&mut s, 2);
    s.node.blocked = Some(s.node.chain.borrow().coins[0].outpoint.txid);
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), s.funding())
            .await
            .is_err()
    );
    let ready = tokio::time::timeout(std::time::Duration::from_secs(1), s.funding())
        .await
        .unwrap()
        .unwrap();
    assert!(ready.balance > AMOUNT);
    assert_eq!(s.db.slots(NOW).unwrap(), 0);
}
