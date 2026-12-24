//! Rounds of the network observer: how many Bitcoin nodes anyone could connect to, counted by
//! going to them (docs/OBSERVER.md). One row a round, and counts only.

use rusqlite::types::Type;
use serde::{Deserialize, Serialize};

use super::Versions;
use crate::store::{self, SqlError, params};

/// Rounds kept: the newest, about eight months of them at four a day.
const KEEP: i64 = 1_000;

/// One address family's part of a round.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Family {
    /// Whether the round could dial the family at all. An unmeasured family has endpoints known
    /// and none tried: that is not zero reachable nodes.
    pub measured: bool,
    pub known: u32,
    pub tried: u32,
    pub reached: u32,
    /// Visits still open when the round's time ran out.
    pub unfinished: u32,
    pub failed: Failed,
}

/// Why visits failed. One endpoint is one cause.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Failed {
    pub unreachable: u32,
    pub connect_timeout: u32,
    pub closed: u32,
    pub silent: u32,
    pub wrong_network: u32,
    pub malformed: u32,
    pub local: u32,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Families {
    pub ipv4: Family,
    pub ipv6: Family,
    pub onion: Family,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Round {
    /// Unix seconds.
    pub started: u64,
    pub seconds: u32,
    /// False when the round's time ran out: its counts are then a floor.
    pub complete: bool,
    /// The round heard of more endpoints than it keeps.
    pub truncated: bool,
    /// Endpoints that completed the handshake, over all families.
    pub reached: u32,
    /// Of those, the ones spoken to over the encrypted transport.
    pub v2: u32,
    pub families: Families,
    pub versions: Versions,
    /// Where the reached IPv4 and IPv6 endpoints are. `None` for a round kept before this was
    /// recorded.
    pub geography: Option<node::rpc::Reached>,
}

fn json<T: Serialize>(value: &T) -> Result<String, store::Error> {
    Ok(serde_json::to_string(value).map_err(|e| SqlError::ToSqlConversionFailure(Box::new(e)))?)
}

/// Keeps a finished round and drops the oldest past [`KEEP`].
pub async fn record(store: &store::Store, round: Round) -> Result<(), store::Error> {
    store
        .write(move |sql| {
            let started = i64::try_from(round.started).unwrap_or(i64::MAX);
            sql.prepare(
                "INSERT OR REPLACE INTO network_rounds
                 (started, seconds, complete, truncated, reached, v2, families, versions, geography)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?
            .execute(params![
                started,
                round.seconds,
                round.complete,
                round.truncated,
                round.reached,
                round.v2,
                json(&round.families)?,
                json(&round.versions)?,
                round.geography.as_ref().map(json).transpose()?,
            ])?;
            sql.prepare(
                "DELETE FROM network_rounds WHERE started NOT IN
                 (SELECT started FROM network_rounds ORDER BY started DESC LIMIT ?1)",
            )?
            .execute([KEEP])?;
            Ok(())
        })
        .await
}

/// When the newest kept round began, in Unix seconds.
pub async fn latest(store: &store::Store) -> Result<Option<u64>, store::Error> {
    store
        .read(store::Read::NetworkRounds, |sql| {
            let started: Option<i64> = sql
                .prepare("SELECT MAX(started) FROM network_rounds")?
                .query_row([], |r| r.get(0))?;
            Ok(started.and_then(|s| u64::try_from(s).ok()))
        })
        .await
}

/// The newest `limit` rounds, oldest first.
pub async fn history(store: &store::Store, limit: u32) -> Result<Vec<Round>, store::Error> {
    store
        .read(store::Read::NetworkRounds, move |sql| {
            let mut stmt = sql.prepare(
                "SELECT started, seconds, complete, truncated, reached, v2, families, versions,
                        geography
                 FROM network_rounds ORDER BY started DESC LIMIT ?1",
            )?;
            let parsed = |at: usize, e: serde_json::Error| {
                SqlError::FromSqlConversionFailure(at, Type::Text, Box::new(e))
            };
            let rows = stmt.query_map([limit], |r| {
                Ok(Round {
                    started: r.get::<_, i64>(0)? as u64,
                    seconds: r.get(1)?,
                    complete: r.get(2)?,
                    truncated: r.get(3)?,
                    reached: r.get(4)?,
                    v2: r.get(5)?,
                    families: serde_json::from_str(&r.get::<_, String>(6)?)
                        .map_err(|e| parsed(6, e))?,
                    versions: serde_json::from_str(&r.get::<_, String>(7)?)
                        .map_err(|e| parsed(7, e))?,
                    geography: r
                        .get::<_, Option<String>>(8)?
                        .map(|text| serde_json::from_str(&text).map_err(|e| parsed(8, e)))
                        .transpose()?,
                })
            })?;
            let mut rounds = rows.collect::<Result<Vec<_>, _>>()?;
            rounds.reverse();
            Ok(rounds)
        })
        .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::store::{Gate, Options, Store};

    fn round(started: u64, reached: u32) -> Round {
        let mut round = Round {
            started,
            seconds: 2_187,
            complete: true,
            truncated: false,
            reached,
            v2: reached / 2,
            families: Families::default(),
            versions: Versions::default(),
            geography: Some(node::rpc::Reached {
                edition: "2026-12".into(),
                reached: node::rpc::Distribution {
                    countries: [("US".into(), reached - 1)].into(),
                    unknown_country: 1,
                    unknown_network: reached,
                    ..Default::default()
                },
            }),
        };
        round.families.ipv4 = Family {
            measured: true,
            known: 217_735,
            tried: 217_735,
            reached,
            unfinished: 0,
            failed: Failed {
                connect_timeout: 180_511,
                ..Failed::default()
            },
        };
        round.families.onion.known = 18_189;
        round
            .versions
            .software
            .insert("Bitcoin Core 30.0".into(), 7);
        round
    }

    fn open(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir, "regtest", Options::default()).unwrap();
        store.set_gate(Gate::Open);
        store
    }

    #[tokio::test]
    async fn a_round_is_read_back_as_it_was_kept() {
        let store = open("rounds-kept");
        assert_eq!(latest(&store).await.unwrap(), None);
        record(&store, round(1_800_000_000, 7_325)).await.unwrap();
        record(&store, round(1_800_021_600, 7_400)).await.unwrap();

        assert_eq!(latest(&store).await.unwrap(), Some(1_800_021_600));
        let kept = history(&store, 10).await.unwrap();
        assert_eq!(
            kept,
            [round(1_800_000_000, 7_325), round(1_800_021_600, 7_400)]
        );
        assert_eq!(
            history(&store, 1).await.unwrap(),
            [round(1_800_021_600, 7_400)]
        );
    }

    #[tokio::test]
    async fn a_round_kept_before_geography_was_recorded_has_none() {
        let store = open("rounds-unlocated");
        store
            .write(|sql| {
                sql.prepare(
                    "INSERT INTO network_rounds
                     (started, seconds, complete, truncated, reached, v2, families, versions)
                     VALUES (5, 1, 1, 0, 0, 0, ?1, ?2)",
                )?
                .execute([json(&Families::default())?, json(&Versions::default())?])?;
                Ok(())
            })
            .await
            .unwrap();
        let kept = history(&store, 10).await.unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept.first().unwrap().geography, None);
    }

    #[tokio::test]
    async fn only_the_newest_rounds_are_kept() {
        let store = open("rounds-pruned");
        let rounds = KEEP as u64 + 3;
        store
            .write(move |sql| {
                for n in 0..rounds {
                    sql.prepare(
                        "INSERT INTO network_rounds VALUES (?1, 1, 1, 0, 0, 0, '{}', '{}', NULL)",
                    )?
                    .execute([n as i64])?;
                }
                Ok(())
            })
            .await
            .unwrap();
        record(&store, round(rounds, 1)).await.unwrap();

        let count = store
            .read(store::Read::NetworkRounds, |sql| {
                Ok(sql
                    .prepare("SELECT COUNT(*), MIN(started) FROM network_rounds")?
                    .query_row([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?)
            })
            .await
            .unwrap();
        assert_eq!(count, (KEEP, 4));
    }
}
