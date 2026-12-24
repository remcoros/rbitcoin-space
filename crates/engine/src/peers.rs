//! Aggregate observations from the operator's node. Each interval keeps its latest sample.
pub mod rounds;
pub mod sampling;

use rusqlite::types::Type;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::history::{DAY, MINUTE};
use crate::store::{self, Sql, SqlError, params};

const STEP: u64 = 5 * MINUTE;

pub const BOOK_INTERVAL: u64 = 15 * MINUTE;
const BOOK_LIMIT: i64 = (30 * DAY / BOOK_INTERVAL) as i64;

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct BookPoint {
    pub time: u64,
    pub ipv4: u32,
    pub ipv6: u32,
    pub connected: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage: Option<Coverage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub versions: Option<Versions>,
    #[serde(skip)]
    geography: Option<String>,
}

impl BookPoint {
    /// Decode one ranking at a time, outside the SQLite reader's deadline.
    pub fn geography(&self) -> Option<node::rpc::Geography> {
        serde_json::from_str(self.geography.as_deref()?).ok()
    }
}

/// Two independent distributions over the same reached endpoints.
#[derive(Default, Deserialize, Serialize, Debug, PartialEq, Eq)]
pub struct Versions {
    pub software: BTreeMap<String, usize>,
    pub protocol: BTreeMap<String, usize>,
}

/// Deduplicated across all observers that reported in this snapshot.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Coverage {
    pub observers: u32,
    pub reporting: u32,
    pub known: u32,
    pub reached_v4: u32,
    pub reached_v6: u32,
    pub shared: u32,
    pub matched: u32,
}

/// The observer prepares all report periods from one bounded, committed snapshot.
pub async fn book_history(store: &store::Store) -> Result<Vec<BookPoint>, store::Error> {
    store
        .read(store::Read::AddressBook, move |sql| {
            let mut stmt = sql.prepare(
                "SELECT observed, ipv4, ipv6, connected, observers, reporting, known,
                        reached_v4, reached_v6, shared, matched, versions, geography FROM address_book_counts
                 WHERE observed >= 0 ORDER BY bucket DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map([BOOK_LIMIT], |r| {
                Ok(BookPoint {
                    time: r.get::<_, i64>(0)? as u64,
                    ipv4: r.get(1)?,
                    ipv6: r.get(2)?,
                    connected: r.get(3)?,
                    geography: r.get(12)?,
                    versions: r
                        .get::<_, Option<String>>(11)?
                        .map(|json| {
                            serde_json::from_str(&json).map_err(|e| {
                                SqlError::FromSqlConversionFailure(11, Type::Text, Box::new(e))
                            })
                        })
                        .transpose()?,
                    coverage: match r.get(4)? {
                        None => None,
                        Some(observers) => Some(Coverage {
                            observers,
                            reporting: r.get(5)?,
                            known: r.get(6)?,
                            reached_v4: r.get(7)?,
                            reached_v6: r.get(8)?,
                            shared: r.get(9)?,
                            matched: r.get(10)?,
                        }),
                    },
                })
            })?;
            let mut points = rows.collect::<Result<Vec<_>, _>>()?;
            points.reverse();
            Ok(points)
        })
        .await
}

/// Known IP endpoints, including ones the node may never have connected to.
pub struct BookCounts {
    pub ipv4: u32,
    pub ipv6: u32,
    pub connected: u32,
    pub coverage: Coverage,
    pub versions: Versions,
    pub geography: Option<node::rpc::Geography>,
}

pub async fn record_book(
    store: &store::Store,
    generation: u64,
    time: i64,
    counts: BookCounts,
) -> Result<(), store::Error> {
    let bucket = time / BOOK_INTERVAL as i64;
    store.try_write_from(generation, move |sql| {
        let c = counts.coverage;
        let versions = serde_json::to_string(&counts.versions)
            .map_err(|e| SqlError::ToSqlConversionFailure(Box::new(e)))?;
        let geography = counts.geography.as_ref().map(serde_json::to_string).transpose()
            .map_err(|e| SqlError::ToSqlConversionFailure(Box::new(e)))?;
        sql.prepare("INSERT INTO address_book_counts
                     (bucket, observed, ipv4, ipv6, connected, observers, reporting, known,
                      reached_v4, reached_v6, shared, matched, versions, geography)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                     ON CONFLICT(bucket) DO UPDATE SET observed=excluded.observed, ipv4=excluded.ipv4,
                         ipv6=excluded.ipv6, connected=excluded.connected, observers=excluded.observers,
                         reporting=excluded.reporting, known=excluded.known, reached_v4=excluded.reached_v4,
                         reached_v6=excluded.reached_v6, shared=excluded.shared, matched=excluded.matched,
                         versions=excluded.versions,
                         geography=excluded.geography
                     WHERE excluded.observed >= observed")?
            .execute(params![bucket, time, counts.ipv4, counts.ipv6, counts.connected,
                c.observers, c.reporting, c.known, c.reached_v4, c.reached_v6, c.shared, c.matched, versions, geography])?;
        sql.prepare("DELETE FROM address_book_counts WHERE bucket <=
                     (SELECT MAX(bucket) FROM address_book_counts) - ?1")?.execute([BOOK_LIMIT])?;
        Ok(())
    }).await
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Count {
    pub time: i64,
    pub inbound: i64,
    pub outbound: i64,
}

/// Totals from one sampling window, never the sum of independent windows.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Day {
    pub start: i64,
    pub ipv4: u32,
    pub ipv6: u32,
    // Keep the existing complete-day response unchanged.
    #[serde(skip_serializing_if = "complete")]
    pub minutes: u16,
}

fn complete(minutes: &u16) -> bool {
    u64::from(*minutes) == DAY / MINUTE
}

pub struct DailySample {
    pub current: Day,
    pub pending: Option<Day>,
    pub checkpoint: Option<sampling::Checkpoint>,
}

pub struct History {
    pub counts: Vec<Count>,
    pub days: Vec<Day>,
    pub partial_days: Vec<Day>,
}

/// Return a consistent series only once this observation commits.
pub async fn observe(
    store: &store::Store,
    generation: u64,
    point: Count,
    daily: Option<DailySample>,
) -> Result<History, store::Error> {
    store
        .try_write_from(generation, move |sql| {
            let (days, partial_days) = if let Some(daily) = daily {
                sampling::save(sql, daily.checkpoint)?;
                record_days(sql, daily.current, daily.pending)?
            } else {
                sampling::save(sql, None)?;
                (Vec::new(), Vec::new())
            };
            Ok(History {
                counts: record(sql, point)?,
                days,
                partial_days,
            })
        })
        .await
}

fn record_days(
    sql: &Sql,
    current: Day,
    pending: Option<Day>,
) -> Result<(Vec<Day>, Vec<Day>), store::Error> {
    let today = current.start;
    let first = today - 91 * DAY as i64;
    // A reset can start another window on the same date. Their endpoints may overlap.
    let mut save = sql.prepare(
        "INSERT INTO peer_days (start, ipv4, ipv6, minutes) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(start) DO UPDATE SET ipv4=excluded.ipv4, ipv6=excluded.ipv6, minutes=excluded.minutes
         WHERE excluded.minutes >= peer_days.minutes AND peer_days.minutes < 1440",
    )?;
    for day in pending.into_iter().chain([current]) {
        save.execute(params![day.start, day.ipv4, day.ipv6, day.minutes])?;
    }
    sql.prepare("DELETE FROM peer_days WHERE start < ?1")?
        .execute([first])?;
    // The last minute can commit before midnight. Publish only after the day ends.
    let mut stmt = sql.prepare(
        "SELECT start, ipv4, ipv6, minutes FROM peer_days WHERE start >= ?1 AND start < ?2 ORDER BY start",
    )?;
    let rows = stmt.query_map(params![first, today], |r| {
        Ok(Day {
            start: r.get(0)?,
            ipv4: r.get(1)?,
            ipv6: r.get(2)?,
            minutes: r.get(3)?,
        })
    })?;
    let mut days = Vec::new();
    let mut partial = Vec::new();
    for row in rows {
        let day = row?;
        if complete(&day.minutes) {
            days.push(day);
        } else {
            partial.push(day);
        }
    }
    Ok((days, partial))
}

fn record(sql: &Sql, point: Count) -> Result<Vec<Count>, store::Error> {
    let bucket = point.time / STEP as i64;
    let first = bucket - (DAY / STEP) as i64 + 1;
    sql.prepare("DELETE FROM peer_counts WHERE bucket < ?1")?
        .execute(params![first])?;
    sql.prepare("INSERT OR REPLACE INTO peer_counts (bucket, observed, inbound, outbound) VALUES (?1, ?2, ?3, ?4)")?
        .execute(params![bucket, point.time, point.inbound, point.outbound])?;
    let mut stmt = sql.prepare(
        "SELECT observed, inbound, outbound FROM peer_counts WHERE bucket <= ?1 ORDER BY bucket",
    )?;
    let rows = stmt.query_map([bucket], |r| {
        Ok(Count {
            time: r.get(0)?,
            inbound: r.get(1)?,
            outbound: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[cfg(test)]
mod tests {
    // The store and all inputs are made in this test.
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[tokio::test]
    async fn address_book_replaces_only_older_samples_and_expires_whole_intervals() {
        let dir = std::env::temp_dir().join(format!("address-book-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let generation = store.generation();
        let coverage = || Coverage {
            observers: 3,
            reporting: 2,
            known: 5,
            reached_v4: 1,
            reached_v6: 2,
            shared: 1,
            matched: 2,
        };
        let versions = |time: u64| Versions {
            software: [("Bitcoin Core 30.0".into(), 3)].into(),
            protocol: [(time.to_string(), 3)].into(),
        };
        let geography = |time: u64| node::rpc::Geography {
            edition: time.to_string(),
            known: Default::default(),
            reached: Default::default(),
        };
        let write = |time: u64| {
            record_book(
                &store,
                generation,
                time as i64,
                BookCounts {
                    ipv4: 2,
                    ipv6: 1,
                    connected: 1,
                    coverage: coverage(),
                    versions: versions(time),
                    geography: Some(geography(time)),
                },
            )
        };
        let end = 30 * DAY;
        for time in [
            0,
            BOOK_INTERVAL,
            BOOK_INTERVAL + 1,
            BOOK_INTERVAL,
            end - 1,
            end,
        ] {
            write(time).await.unwrap();
        }
        store.set_gate(store::Gate::Held);
        store.set_gate(store::Gate::Open);
        assert!(matches!(write(end + 1).await, Err(store::Error::Held)));
        let rows = book_history(&store).await.unwrap();
        for point in &rows {
            assert_eq!(point.geography().unwrap().edition, point.time.to_string());
        }
        assert_eq!(
            rows.iter().map(|p| p.time).collect::<Vec<_>>(),
            [BOOK_INTERVAL + 1, end - 1, end]
        );
        assert_eq!(
            rows.first().unwrap().versions,
            Some(versions(BOOK_INTERVAL + 1))
        );
        assert_eq!(
            rows.last().unwrap(),
            &BookPoint {
                time: end,
                ipv4: 2,
                ipv6: 1,
                connected: 1,
                coverage: Some(coverage()),
                versions: Some(versions(end)),
                geography: Some(serde_json::to_string(&geography(end)).unwrap()),
            }
        );
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn only_closed_days_appear_and_expire_after_91_days() {
        let dir = std::env::temp_dir().join(format!("peer-days-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let full = Day {
            start: 0,
            ipv4: 0,
            ipv6: 0,
            minutes: 1440,
        };
        let partial = Day {
            start: DAY as i64,
            ipv4: 3,
            ipv6: 2,
            minutes: 1439,
        };
        let latest = Day {
            start: 91 * DAY as i64,
            ipv4: 4,
            ipv6: 2,
            minutes: 1440,
        };
        let one = |n: u64| Day {
            start: (n * DAY) as i64,
            minutes: 1,
            ..full
        };
        for (current, days, partial_days) in [
            (full, vec![], vec![]),
            (Day { ipv4: 5, ..partial }, vec![full], vec![]),
            // On equal coverage the later partial commit wins.
            (partial, vec![full], vec![]),
            // Losing a key can start a second window that day. Keep the better coverage.
            (one(1), vec![full], vec![]),
            (one(91), vec![full], vec![partial]),
            (latest, vec![full], vec![partial]),
            // A restart in the last minute cannot downgrade today's completed row.
            (one(91), vec![full], vec![partial]),
            (one(92), vec![latest], vec![partial]),
            (one(93), vec![latest], vec![one(92)]),
        ] {
            let history = observe(
                &store,
                store.generation(),
                Count {
                    time: current.start + DAY as i64 - 1,
                    inbound: 0,
                    outbound: 0,
                },
                Some(DailySample {
                    current,
                    pending: None,
                    checkpoint: None,
                }),
            )
            .await
            .unwrap();
            assert_eq!(history.days, days);
            assert_eq!(history.partial_days, partial_days);
        }
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn report_replaces_the_current_bucket_leaves_gaps_and_expires_old_counts() {
        let dir = std::env::temp_dir().join(format!("peer-counts-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        for (time, expected) in [
            (0, vec![0]),
            (60, vec![60]),
            (900, vec![60, 900]),
            (DAY as i64, vec![900, DAY as i64]),
        ] {
            let history = observe(
                &store,
                store.generation(),
                Count {
                    time,
                    inbound: 1,
                    outbound: 2,
                },
                None,
            )
            .await
            .unwrap();
            assert_eq!(
                history.counts.iter().map(|c| c.time).collect::<Vec<_>>(),
                expected
            );
        }
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}
