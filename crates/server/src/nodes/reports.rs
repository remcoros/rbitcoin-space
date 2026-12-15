//! Serve only the aggregate reports prepared by the address book worker.
use std::sync::{Arc, Mutex, PoisonError};

use axum::body::Bytes;
use axum::extract::{RawQuery, State};
use axum::http::{StatusCode, header};
use engine::history::{DAY, unix_now};
use engine::peers::{self, BOOK_INTERVAL, BookPoint};
use engine::store::Store;
use serde::Serialize;
use tokio::sync::Notify;
use tokio::time::{Duration, sleep};

use crate::{ApiError, NetworkContext};

#[derive(Default)]
pub(crate) struct Reports {
    current: Mutex<Option<Periods>>,
    changed: Notify,
}

struct Periods {
    day: Bytes,
    week: Bytes,
    month: Bytes,
}

#[derive(Serialize)]
struct Report<'a> {
    interval: u64,
    from: u64,
    expected: u64,
    day_ago: Option<&'a BookPoint>,
    week_ago: Option<&'a BookPoint>,
    points: &'a [BookPoint],
}

fn encode(points: &[BookPoint], last: u64, days: u64) -> Result<Bytes, serde_json::Error> {
    let expected = days * DAY / BOOK_INTERVAL;
    let start = last.saturating_sub(expected - 1);
    let bucket = |p: &BookPoint| p.time / BOOK_INTERVAL;
    let before = |days| {
        let target = last.checked_sub(days * DAY / BOOK_INTERVAL)?;
        points.iter().find(|p| bucket(p) == target)
    };
    let first = points.partition_point(|p| bucket(p) < start);
    let report = Report {
        interval: BOOK_INTERVAL,
        from: start * BOOK_INTERVAL,
        expected,
        day_ago: before(1),
        week_ago: before(7),
        points: points.get(first..).unwrap_or_default(),
    };
    serde_json::to_vec(&report).map(Bytes::from)
}

impl Reports {
    pub(super) fn committed(&self) {
        self.changed.notify_one();
    }

    // Store reads log their own failures. Retrying them must never trigger another RPC.
    async fn publish(&self, store: &Store) {
        let mut delay = 30;
        loop {
            let wait = match self.refresh(store, unix_now()).await {
                Ok(None) => return,
                Ok(Some(seconds)) => seconds.min(BOOK_INTERVAL),
                Err(_) => {
                    let wait = delay;
                    delay = (delay * 2).min(BOOK_INTERVAL);
                    wait
                }
            };
            tokio::select! {
                _ = self.changed.notified() => {}
                _ = sleep(Duration::from_secs(wait)) => {}
            }
        }
    }

    // After a clock rollback, wake when the next committed observation becomes visible.
    async fn refresh(&self, store: &Store, now: u64) -> Result<Option<u64>, &'static str> {
        let rows = peers::book_history(store).await.map_err(|e| e.label())?;
        let first_future = rows.partition_point(|point| point.time <= now);
        let next = rows.get(first_future).map(|p| p.time.saturating_sub(now));
        let points = rows.get(..first_future).unwrap_or_default();
        let Some(latest) = points.last() else {
            return Ok(next);
        };
        let last = latest.time / BOOK_INTERVAL;
        let period = |days| encode(points, last, days).map_err(|_| "encode");
        let reports = Periods {
            day: period(1)?,
            week: period(7)?,
            month: period(30)?,
        };
        *self.current.lock().unwrap_or_else(PoisonError::into_inner) = Some(reports);
        Ok(next)
    }

    fn body(&self, query: Option<&str>) -> Result<Bytes, ApiError> {
        let guard = self.current.lock().unwrap_or_else(PoisonError::into_inner);
        let reports = guard.as_ref();
        let body = match query {
            None | Some("period=24h") => reports.map(|r| &r.day),
            Some("period=7d") => reports.map(|r| &r.week),
            Some("period=30d") => reports.map(|r| &r.month),
            _ => return Err(ApiError::bad_request("invalid period")),
        };
        body.cloned().ok_or(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "address book unavailable",
        ))
    }
}

pub(crate) async fn run(ctx: Arc<NetworkContext>) {
    let Some(table) = &ctx.blocks else { return };
    // A stamped file identifies its chain even if the node is offline at restart.
    if !table.store.unstamped() {
        ctx.books.committed();
    }
    loop {
        ctx.books.changed.notified().await;
        ctx.books.publish(&table.store).await;
    }
}

pub(crate) async fn route(
    State(ctx): State<Arc<NetworkContext>>,
    RawQuery(query): RawQuery,
) -> Result<([(header::HeaderName, &'static str); 2], Bytes), ApiError> {
    if !ctx.config.publishes_book() {
        return Err(ApiError::NOT_FOUND);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        ctx.books.body(query.as_deref())?,
    ))
}

#[cfg(test)]
mod tests {
    // Only synthetic counts and a test-owned store.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;
    use engine::peers::BookCounts;
    use serde_json::{Value, json};

    #[tokio::test(start_paused = true)]
    async fn a_failed_read_recovers_without_a_live_sample() {
        use engine::store::{Event, Gate, Options, Read};

        let dir = std::env::temp_dir().join(format!("book-retry-{}", std::process::id()));
        let failed = Arc::new(Notify::new());
        let notify = failed.clone();
        let options = Options {
            observer: Arc::new(move |event| {
                if matches!(
                    event,
                    Event::ReadFailed {
                        read: Read::AddressBook,
                        ..
                    }
                ) {
                    notify.notify_one();
                }
            }),
            ..Options::default()
        };
        let store = Store::open(&dir, "regtest", options).unwrap();
        // Force a read conversion error, then repair the test row before the next attempt.
        store
            .write(|sql| {
                sql.prepare("INSERT INTO address_book_counts (bucket,observed,ipv4,ipv6,connected) VALUES (1, 900, -1, 2, 1)")?
                    .execute([])?;
                Ok(())
            })
            .await
            .unwrap();
        let reports = Reports::default();
        {
            let publish = reports.publish(&store);
            tokio::pin!(publish);
            let failed_read = tokio::select! {
                _ = failed.notified() => true,
                _ = &mut publish => false,
            };
            assert!(failed_read);
            store
                .write(|sql| {
                    sql.prepare("UPDATE address_book_counts SET ipv4 = 5")?
                        .execute([])?;
                    Ok(())
                })
                .await
                .unwrap();
            store.set_gate(Gate::Waiting);
            publish.await;
        }
        let day: Value = serde_json::from_slice(&reports.body(None).unwrap()).unwrap();
        assert_eq!(day["points"][0]["ipv4"], 5);
        assert!(day["points"][0].get("coverage").is_none());
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reports_use_committed_buckets_and_exact_comparisons_even_across_gaps() {
        let dir = std::env::temp_dir().join(format!("book-reports-{}", std::process::id()));
        let store = Store::open(&dir, "regtest", engine::store::Options::default()).unwrap();
        let reports = Reports::default();
        let last = 30 * DAY;
        let observe = |time, ipv4| {
            peers::record_book(
                &store,
                store.generation(),
                time as i64,
                BookCounts {
                    geography: None,
                    versions: peers::Versions::default(),
                    ipv4,
                    ipv6: 0,
                    connected: 0,
                    coverage: peers::Coverage {
                        observers: 1,
                        reporting: 1,
                        known: ipv4,
                        reached_v4: 0,
                        reached_v6: 0,
                        shared: 0,
                        matched: 0,
                    },
                },
            )
        };
        let read = |query| serde_json::from_slice::<Value>(&reports.body(query).unwrap()).unwrap();
        reports.refresh(&store, last).await.unwrap();
        assert_eq!(
            reports.body(None).unwrap_err().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        observe(last + 1, 22).await.unwrap();
        observe(last, 17).await.unwrap();
        assert_eq!(reports.refresh(&store, last).await.unwrap(), Some(1));
        assert!(reports.body(None).is_err());
        observe(last - 7 * DAY + 1, 0).await.unwrap();
        observe(last - DAY - 1, 8).await.unwrap();
        observe(last - DAY + BOOK_INTERVAL, 10).await.unwrap();
        assert_eq!(reports.refresh(&store, last).await.unwrap(), Some(1));
        assert_eq!(read(None)["points"][1]["ipv4"], 10);
        assert_eq!(reports.refresh(&store, last + 1).await.unwrap(), None);
        let day = read(None);
        assert_eq!(day, read(Some("period=24h")));
        assert_eq!(day["expected"], 96);
        assert_eq!(day["from"], last - DAY + BOOK_INTERVAL);
        assert_eq!(day["interval"], BOOK_INTERVAL);
        assert_eq!(day["points"].as_array().unwrap().len(), 2);
        assert_eq!(
            day["points"][1],
            json!({"time": last+1, "ipv4":22, "ipv6":0, "connected":0,"versions":{"software":{},"protocol":{}},"coverage":{"observers":1,"reporting":1,"known":22,"reached_v4":0,"reached_v6":0,"shared":0,"matched":0}})
        );
        assert_eq!(day["day_ago"], Value::Null);
        assert_eq!(day["week_ago"]["ipv4"], 0);
        let week = read(Some("period=7d"));
        assert_eq!(week["expected"], 672);
        assert_eq!(week["points"].as_array().unwrap().len(), 3);
        let month = read(Some("period=30d"));
        assert_eq!(month["expected"], 2880);
        assert_eq!(month["points"].as_array().unwrap().len(), 4);
        observe(last + 2, 24).await.unwrap();
        assert_eq!(read(None), day);
        reports.refresh(&store, last + 2).await.unwrap();
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(read(None)["points"][1]["ipv4"], 24);
    }
}
