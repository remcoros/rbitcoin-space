use super::*;

#[tokio::test]
async fn recovered_change_must_still_be_confirmed_when_retrying_a_payment() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let parent = {
        let mut chain = s.node.chain.borrow_mut();
        chain.coins[0].change = true;
        chain.coins[0].outpoint.txid
    };
    assert!(s.funding().await.unwrap().history_gap);
    s.node.drop_tx = true;
    let receipt = s.pay(1, 1, NOW).await.unwrap();
    s.node.drop_tx = false;
    {
        let mut chain = s.node.chain.borrow_mut();
        chain.coins[0].confirmed = false;
        chain.seen.insert(parent, Status::Mempool);
    }

    s.reconcile(NOW + 10, false).await.unwrap();
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);

    s.node.confirm();
    s.reconcile(NOW + 20, false).await.unwrap();
    let chain = s.node.chain.borrow();
    assert_eq!(chain.broadcast.len(), 2);
    assert_eq!(chain.broadcast[0], chain.broadcast[1]);
    assert_eq!(chain.broadcast[1].compute_txid().to_string(), receipt.txid);
}

#[tokio::test]
async fn lost_submit_reply_and_failed_lookup_keep_the_pending_receipt() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.operator = Some(account(1));
    s.node.lose_reply = true;
    s.node.fail_lookup = true;
    assert_eq!(s.pay(1, 1, NOW).await.unwrap_err(), Error::Node);
    let mut s = dir.restart(s);
    let pending = s.pay(1, 1, NOW).await.unwrap();
    assert_eq!(pending.state, "pending");
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);
    assert_eq!(s.pay(1, 2, NOW).await.unwrap_err(), Error::Ineligible);
    assert_eq!(s.db.counts().unwrap().unresolved, 0);
    s.node.fail_lookup = false;
    s.reconcile(NOW + 10, false).await.unwrap();
    let resolved = s.pay(1, 1, NOW + 10).await.unwrap();
    assert_eq!(resolved.state, "submitted");
    assert_eq!(resolved.txid, pending.txid);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 1);
}

#[tokio::test]
async fn older_independent_payment_must_be_accounted_for_before_an_operator_repeat() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.operator = Some(account(1));
    s.node.chain.borrow_mut().coins = (1..=36).map(|id| deposit(id, AMOUNT + 111)).collect();
    for n in 1..=34 {
        s.pay(1, n, NOW).await.unwrap();
    }
    // The vanished payment is neither in the first 32 records nor the latest one.
    let missing = s.node.chain.borrow().broadcast[32].compute_txid();
    s.node.chain.borrow_mut().seen.remove(&missing);
    assert_eq!(s.pay(1, 35, NOW + 1).await.unwrap_err(), Error::Waiting);
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    assert_eq!(s.db.slots(NOW + 1).unwrap(), 34);
    assert!(s.db.find(&account(1), &request(35)).unwrap().is_none());
    s.pay(2, 36, NOW + 1).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_new_request_cannot_resume_a_cancelled_repeat_check() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.operator = Some(account(1));
    s.node.chain.borrow_mut().coins = (1..=3).map(|id| deposit(id, AMOUNT + 111)).collect();
    let first = s.pay(1, 1, NOW).await.unwrap();
    let second = s.pay(1, 2, NOW).await.unwrap();
    s.node.blocked = Some(second.txid.parse().unwrap());
    assert!(
        tokio::time::timeout(Duration::from_secs(1), s.pay(1, 3, NOW + 1))
            .await
            .is_err()
    );
    s.node.blocked = None;
    let missing: Txid = first.txid.parse().unwrap();
    s.node.chain.borrow_mut().seen.remove(&missing);

    assert_eq!(s.pay(1, 4, NOW + 2).await.unwrap_err(), Error::Waiting);
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn cancelled_repeat_resumes_with_the_first_unchecked_payment() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.cfg.operator = Some(account(1));
    s.node.chain.borrow_mut().coins = (1..=14).map(|id| deposit(id, AMOUNT + 111)).collect();
    for n in 1..=12 {
        s.pay(1, n, NOW).await.unwrap();
    }
    s.node.status_delay = Duration::from_secs(3);
    let budget = Duration::from_secs(7);
    // Two rows finish per deadline. A busy account can take longer than the idle timeout.
    for n in 0..5 {
        assert!(
            tokio::time::timeout(budget, s.pay(1, 13, NOW + n * 7))
                .await
                .is_err()
        );
        assert_eq!(s.db.slots(NOW).unwrap(), 12);
    }
    tokio::time::timeout(budget, s.pay(1, 13, NOW + 35))
        .await
        .unwrap()
        .unwrap();
    // A completed scan cannot be reused for a different payment.
    s.node.status_delay = Duration::ZERO;
    let first = s.node.chain.borrow().broadcast[0].compute_txid();
    s.node.chain.borrow_mut().seen.remove(&first);
    assert_eq!(s.pay(1, 14, NOW + 42).await.unwrap_err(), Error::Waiting);
}

#[tokio::test(start_paused = true)]
async fn a_cancelled_lookup_advances_the_queue_without_releasing_funds() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.drop_tx = true;
    let first = s.pay(1, 1, NOW).await.unwrap();
    s.node.drop_tx = false;
    s.node.chain.borrow_mut().coins.push(deposit(2, 2 * AMOUNT));
    let second = s.pay(2, 2, NOW).await.unwrap();
    s.node.confirm();
    s.node.blocked = Some(first.txid.parse().unwrap());
    assert!(
        tokio::time::timeout(Duration::from_secs(1), s.reconcile(NOW + 11, false))
            .await
            .is_err()
    );
    let mut s = dir.restart(s);
    let due = s.db.due(&s.cfg, NOW + 21, false).unwrap();
    assert_eq!(due[0].to_string(), second.txid);
    assert_eq!(s.reconcile(NOW + 21, false).await, Err(Error::Node));
    assert_eq!(s.db.counts().unwrap().confirmed, 1);
    assert_eq!(s.db.counts().unwrap().unresolved, 1);
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);
}

#[tokio::test(start_paused = true)]
async fn slow_policy_and_a_stalled_lookup_do_not_block_the_rest_of_a_restore() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let first = s.pay(1, 1, NOW).await.unwrap();
    s.pay(2, 2, NOW).await.unwrap();
    s.node.confirm();
    s.cfg.recovery = true;
    s.cfg.enabled = false;
    s.cfg.version = "restore".into();
    s.node.policy_delay = Duration::from_millis(4500);
    s.node.status_delay = Duration::from_millis(900);
    s.node.blocked = Some(first.txid.parse().unwrap());
    assert_eq!(s.reconcile(NOW + 10, false).await, Err(Error::Node));
    let mut s = dir.restart(s);
    s.reconcile(NOW + 20, false).await.unwrap();
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 1);
    assert_eq!(s.db.counts().unwrap().confirmed, 1);
    s.node.blocked = None;
    s.reconcile(NOW + 30, false).await.unwrap();
    assert_eq!(s.db.recovery_remaining(&s.cfg).unwrap(), 0);
    assert_eq!(s.node.chain.borrow().broadcast.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn healthy_lookup_after_a_stalled_one_gets_its_full_window() {
    let dir = Temp::new();
    let mut s = dir.signer();
    let first = s.pay(1, 1, NOW).await.unwrap();
    s.pay(2, 2, NOW).await.unwrap();
    s.node.confirm();
    s.node.blocked = Some(first.txid.parse().unwrap());
    s.node.status_delay = Duration::from_secs(2);
    assert_eq!(s.reconcile(NOW + 10, false).await, Err(Error::Node));
    assert_eq!(s.db.counts().unwrap().confirmed, 1);
    assert_eq!(s.db.counts().unwrap().unconfirmed, 1);
}

#[tokio::test(start_paused = true)]
async fn timeout_after_rebroadcast_keeps_the_same_reservation() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.drop_tx = true;
    let first = s.pay(1, 1, NOW).await.unwrap();
    s.node.drop_tx = false;
    s.node.lose_reply = true;
    s.node.status_delay = Duration::from_secs(3);
    // Observing absence and rechecking after the lost reply exceed one payment window.
    assert_eq!(s.reconcile(NOW + 10, false).await, Err(Error::Node));
    assert_eq!(s.db.slots(NOW + DAY).unwrap(), 1);
    let mut s = dir.restart(s);
    s.reconcile(NOW + 21, false).await.unwrap();
    let resolved = s.pay(1, 1, NOW + 21).await.unwrap();
    assert_eq!(resolved.state, "submitted");
    assert_eq!(resolved.txid, first.txid);
    let chain = s.node.chain.borrow();
    assert_eq!(chain.broadcast.len(), 2);
    assert_eq!(chain.broadcast[0], chain.broadcast[1]);
}

#[tokio::test]
async fn manual_reconcile_checks_the_node_even_when_the_journal_is_empty() {
    let dir = Temp::new();
    let mut s = dir.signer();
    s.node.wrong_chain = true;
    assert_eq!(s.reconcile(NOW, true).await, Err(Error::Identity));
}
