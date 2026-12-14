//! Connection counts from the operator's node. Each five-minute interval keeps its latest sample.
use serde::Serialize;

use crate::history::{DAY, MINUTE};
use crate::store::{self, Sql, params};

const STEP: u64 = 5 * MINUTE;

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Count {
    pub time: i64,
    pub inbound: i64,
    pub outbound: i64,
}

/// One complete UTC day. No endpoint identifiers enter the store.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Day {
    pub start: i64,
    pub ipv4: u32,
    pub ipv6: u32,
}

pub struct History {
    pub counts: Vec<Count>,
    pub days: Vec<Day>,
}

/// Return a consistent series only once this observation commits.
pub async fn observe(
    store: &store::Store,
    generation: u64,
    point: Count,
    daily: bool,
    completed: Option<Day>,
) -> Result<History, store::Error> {
    store
        .try_write_from(generation, move |sql| {
            let today = point.time / DAY as i64 * DAY as i64;
            let days = if daily {
                record_days(sql, today, completed)?
            } else {
                Vec::new()
            };
            Ok(History {
                counts: record(sql, point)?,
                days,
            })
        })
        .await
}

fn record_days(sql: &Sql, today: i64, completed: Option<Day>) -> Result<Vec<Day>, store::Error> {
    let first = today - 91 * DAY as i64;
    if let Some(day) = completed {
        sql.prepare("INSERT INTO peer_days (start, ipv4, ipv6) VALUES (?1, ?2, ?3) ON CONFLICT(start) DO NOTHING")?
            .execute(params![day.start, day.ipv4, day.ipv6])?;
    }
    sql.prepare("DELETE FROM peer_days WHERE start < ?1")?
        .execute([first])?;
    // The last minute can commit before midnight. Publish only after the day ends.
    let mut stmt = sql.prepare(
        "SELECT start, ipv4, ipv6 FROM peer_days WHERE start >= ?1 AND start < ?2 ORDER BY start",
    )?;
    let rows = stmt.query_map(params![first, today], |r| {
        Ok(Day {
            start: r.get(0)?,
            ipv4: r.get(1)?,
            ipv6: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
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
    async fn only_closed_days_appear_and_expire_after_91_days() {
        let dir = std::env::temp_dir().join(format!("peer-days-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let day = Day {
            start: 0,
            ipv4: 0,
            ipv6: 0,
        };
        for (time, expected) in [
            (DAY - MINUTE, vec![]),
            (DAY, vec![day]),
            (91 * DAY, vec![day]),
            (92 * DAY - MINUTE, vec![day]),
            // After a restart in the last minute, no completed day is supplied again.
            (92 * DAY - 1, vec![day]),
            (
                92 * DAY,
                vec![Day {
                    start: 91 * DAY as i64,
                    ipv4: 4,
                    ipv6: 2,
                }],
            ),
        ] {
            let history = observe(
                &store,
                store.generation(),
                Count {
                    time: time as i64,
                    inbound: 0,
                    outbound: 0,
                },
                true,
                if time < DAY {
                    Some(day)
                } else if time == 92 * DAY - MINUTE {
                    Some(Day {
                        start: 91 * DAY as i64,
                        ipv4: 4,
                        ipv6: 2,
                    })
                } else {
                    None
                },
            )
            .await
            .unwrap();
            assert_eq!(history.days, expected);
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
                false,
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
