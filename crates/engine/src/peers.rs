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

/// Return a consistent series only once this observation commits.
pub async fn observe(
    store: &store::Store,
    generation: u64,
    point: Count,
) -> Result<Vec<Count>, store::Error> {
    store
        .try_write_from(generation, move |sql| record(sql, point))
        .await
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
            )
            .await
            .unwrap();
            assert_eq!(history.iter().map(|c| c.time).collect::<Vec<_>>(), expected);
        }
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}
