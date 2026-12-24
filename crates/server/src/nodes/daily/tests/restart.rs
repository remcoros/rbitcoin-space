use super::*;
use crate::test_dir::TempDir;
use std::path::Path;

fn files(dir: &Path) -> SamplingFiles {
    SamplingFiles::new(dir, dir, "regtest")
}

async fn resume(store: &Store, dir: &Path, now: u64) -> Window {
    let mut w = Window::default();
    w.expire(store.generation(), now);
    w.prepare(store, &files(dir), "observer", now)
        .await
        .unwrap();
    w
}

async fn save(
    store: &Store,
    w: &mut Window,
    now: u64,
) -> Result<engine::peers::History, &'static str> {
    crate::nodes::save(
        store,
        store.generation(),
        engine::peers::Count {
            time: now as i64,
            inbound: 0,
            outbound: 0,
        },
        Some(w),
    )
    .await
}

#[tokio::test]
async fn restart_restores_the_last_commit_with_gaps_and_reconnects() {
    let root = TempDir::new().unwrap();
    let dir = root.0.join("store");
    let open = || Store::open(&dir, "regtest", Default::default()).unwrap();
    let store = open();
    let a = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = a.local_addr().unwrap();
    let other = SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, addr.port()));
    let first = DAY + HOUR - 1;
    let mut day = resume(&store, &dir, first).await;
    day.add(0, first, &[row(addr)]).unwrap();
    save(&store, &mut day, first).await.unwrap();
    assert!(day.checkpoint().unwrap().endpoints.is_empty());
    store.close().await;

    let store = open();
    let mut day = resume(&store, &dir, first).await;
    let mut bad = row(addr);
    bad.addr.clear();
    let minutes = day.minutes;
    assert_eq!(day.add(0, first, &[row(other), bad]), Err("peer_address"));
    day.add(0, first, &[row(other)]).unwrap();
    assert_eq!(day.counts(), (1, 0));
    assert_eq!(day.minutes, minutes);
    assert!(day.checkpoint().unwrap().endpoints.is_empty());
    let next = first + 2 * MINUTE;
    let mut updated = row(addr);
    updated.peer.subver = "/rbitcoin:1.2/".into();
    day.add(0, next, &[updated, row(other)]).unwrap();
    assert_eq!(day.checkpoint().unwrap().endpoints.len(), 2);
    // A failure after checkpointing rolls the whole minute back, retaining the retry delta.
    store
        .write(|sql| {
            sql.prepare(
                "CREATE TEMP TRIGGER fail_sample BEFORE INSERT ON peer_counts
                 BEGIN SELECT RAISE(ABORT, 'test'); END",
            )?
            .execute([])?;
            Ok(())
        })
        .await
        .unwrap();
    assert!(save(&store, &mut day, next).await.is_err());
    let prior = resume(&store, &dir, next).await;
    assert_eq!(prior.counts(), (1, 0));
    assert_eq!(prior.last, Some(first / MINUTE));
    store
        .write(|sql| {
            sql.prepare("DROP TRIGGER fail_sample")?.execute([])?;
            Ok(())
        })
        .await
        .unwrap();
    save(&store, &mut day, next).await.unwrap();
    let mut restored = resume(&store, &dir, next).await;
    let report = restored.report(vec![], vec![]);
    assert_eq!(report.first, first);
    assert_eq!((report.ipv4, report.ipv6), (1, 1));
    assert_eq!(
        report.clients,
        BTreeMap::from([("Bitcoin Core", 1), ("rbitcoin", 1)])
    );
    assert_eq!(report.hours.get(..2), Some([1, 1].as_slice()));
    restored.add(0, next + MINUTE, &[row(other)]).unwrap();
    assert!(restored.checkpoint().unwrap().endpoints.is_empty());
    let mut bad = restored.checkpoint().unwrap();
    bad.minutes.fill(u64::MAX);
    assert!(Window::restore(bad, next).is_none());
    let mut changed = Window::default();
    changed
        .prepare(&store, &files(&dir), "another", next)
        .await
        .unwrap();
    assert_eq!(changed.counts(), (0, 0));
    let path = dir.join("regtest.sampling-key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(files(&dir).open("observer", first / DAY, false).is_err());
    }
    std::fs::remove_file(path).unwrap();
    assert_eq!(resume(&store, &dir, next).await.counts(), (0, 0));
    store.close().await;
}

#[tokio::test]
async fn a_restart_after_midnight_publishes_only_committed_minutes() {
    let root = TempDir::new().unwrap();
    let dir = root.0.join("store");
    let open = || Store::open(&dir, "regtest", Default::default()).unwrap();
    let store = open();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let first = DAY + HOUR;
    let mut day = resume(&store, &dir, first).await;
    day.add(0, first, &[row(addr)]).unwrap();
    save(&store, &mut day, first).await.unwrap();
    let next = first + 2 * MINUTE;
    let mut day = resume(&store, &dir, next).await;
    day.add(0, next, &[row(addr)]).unwrap();
    let history = save(&store, &mut day, next).await.unwrap();
    assert!(history.days.is_empty() && history.partial_days.is_empty());
    assert!(day.report(vec![], vec![]).recovery);
    store.close().await;

    // A new window with no key has no way to identify reconnects to the old one.
    let store = open();
    let mut day = Window::default();
    day.add(0, next + MINUTE, &[]).unwrap();
    save(&store, &mut day, next + MINUTE).await.unwrap();
    store.close().await;

    let store = open();
    let mut day = Window::default();
    day.add(0, 3 * DAY, &[]).unwrap();
    let history = save(&store, &mut day, 3 * DAY).await.unwrap();
    let report = day.report(history.days, history.partial_days);
    assert!(!report.recovery);
    assert!(report.days.is_empty());
    assert_eq!(
        serde_json::to_value(report.partial_days).unwrap(),
        serde_json::json!([{"start":DAY,"minutes":2,"ipv4":1,"ipv6":0}])
    );
    store.close().await;
}

#[tokio::test]
async fn a_complete_day_can_span_restarts_and_only_totals_survive_midnight() {
    let root = TempDir::new().unwrap();
    let dir = root.0.join("store");
    let store = Store::open(&dir, "regtest", Default::default()).unwrap();
    let a = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = a.local_addr().unwrap();
    let mut day = resume(&store, &dir, DAY).await;
    for time in (DAY..2 * DAY).step_by(MINUTE as usize) {
        day.add(0, time, &[row(addr)]).unwrap();
        if (time + MINUTE).is_multiple_of(2 * HOUR) {
            save(&store, &mut day, time).await.unwrap();
            day = resume(&store, &dir, time).await;
        }
    }
    let old = day.checkpoint().unwrap().binding;
    day.expire(0, 2 * DAY);
    day.prepare(&store, &files(&dir), "observer", 2 * DAY)
        .await
        .unwrap();
    day.add(0, 2 * DAY, &[]).unwrap();
    let history = save(&store, &mut day, 2 * DAY).await.unwrap();
    assert_eq!(
        history.days,
        [Day {
            start: DAY as i64,
            ipv4: 1,
            ipv6: 0,
            minutes: 1440,
        }]
    );
    assert!(history.partial_days.is_empty());
    assert_eq!(
        serde_json::to_value(history.days).unwrap(),
        serde_json::json!([{"start":DAY,"ipv4":1,"ipv6":0}])
    );
    assert!(sampling::load(&store, old).await.unwrap().is_none());
    assert_eq!(
        resume(&store, &dir, 2 * DAY).await.last,
        Some(2 * DAY / MINUTE)
    );
    store.set_gate(engine::store::Gate::Held);
    files(&dir).revoke().await.unwrap();
    store.close().await;
    // The sampler did not run again before shutdown, and the reopened generation is zero.
    let store = Store::open(&dir, "regtest", Default::default()).unwrap();
    assert_eq!(store.generation(), 0);
    assert_eq!(resume(&store, &dir, 2 * DAY).await.last, None);
    store.close().await;
}

#[tokio::test]
async fn an_unavailable_key_mount_cannot_revive_a_revoked_checkpoint() {
    let root = TempDir::new().unwrap();
    let data = root.0.join("store");
    let keys = root.0.join("keys");
    let detached = root.0.join("offline");
    std::fs::create_dir(&keys).unwrap();
    let files = SamplingFiles::new(&keys, &data, "regtest");
    let open = || Store::open(&data, "regtest", Default::default()).unwrap();
    let store = open();
    let mut day = Window::default();
    day.prepare(&store, &files, "observer", DAY).await.unwrap();
    day.add(0, DAY, &[]).unwrap();
    save(&store, &mut day, DAY).await.unwrap();
    let binding = day.checkpoint().unwrap().binding;
    store.set_gate(engine::store::Gate::Held);
    std::fs::rename(&keys, &detached).unwrap();
    std::fs::write(&keys, []).unwrap();
    files.revoke().await.unwrap();
    store.close().await;

    let store = open();
    let mut next = Window::default();
    assert!(next.prepare(&store, &files, "observer", DAY).await.is_err());
    let copy = data.join("regtest.sampling-binding");
    assert!(!copy.exists());
    std::fs::remove_file(&keys).unwrap();
    // Restart offline with a writable replacement mount. No checkpoint write can follow.
    std::fs::create_dir(&keys).unwrap();
    next.prepare(&store, &files, "observer", DAY).await.unwrap();
    assert_eq!(next.last, None);
    assert_ne!(std::fs::read(&copy).unwrap(), binding);
    store.close().await;
    std::fs::remove_dir_all(&keys).unwrap();
    std::fs::rename(&detached, &keys).unwrap();

    let store = open();
    assert!(sampling::load(&store, binding).await.unwrap().is_some());
    let mut next = Window::default();
    next.prepare(&store, &files, "observer", DAY).await.unwrap();
    assert_eq!(next.last, None);
    assert!(next.checkpoint().unwrap().binding != binding);
    next.add(0, DAY + MINUTE, &[]).unwrap();
    save(&store, &mut next, DAY + MINUTE).await.unwrap();
    let mut recovered = Window::default();
    recovered
        .prepare(&store, &files, "observer", DAY + MINUTE)
        .await
        .unwrap();
    assert_eq!(recovered.first, DAY + MINUTE);
    assert_eq!(recovered.last, Some(DAY / MINUTE + 1));
    store.close().await;
}
