//! Independently scheduled, read-only observations of the configured observers.
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use engine::history::unix_now;
use engine::peers::{self, BOOK_INTERVAL, BookCounts, Coverage, Versions};
use engine::store::{Gate, Store};
use logging::events::{ObservatoryFailed, ObservatoryReady, ObserverStatus};
use node::rpc::{AddressBook, Limits, Rpc, model::PeerSample};
use tokio::time::{sleep, timeout};

use super::{DEADLINE, MAX_SESSIONS, next_interval, outbound, ranked_versions, rpc_error};
use crate::{Network, NetworkContext};

struct Profile {
    software: String,
    protocol: String,
}

impl Profile {
    // A disagreement in one dimension does not invalidate the other.
    fn merge(&mut self, other: &Self) {
        if self.software != other.software {
            self.software = "Mixed".into();
        }
        if self.protocol != other.protocol {
            self.protocol = "Mixed".into();
        }
    }
}

struct Snapshot {
    book: AddressBook,
    reached: HashMap<SocketAddr, Profile>,
}

impl Snapshot {
    fn new(book: AddressBook, rows: &[PeerSample]) -> Result<Self, &'static str> {
        if rows.len() > MAX_SESSIONS {
            return Err("too_many_sessions");
        }
        let mut reached = HashMap::<SocketAddr, Profile>::new();
        for row in rows {
            if let Some(addr) = outbound(row)? {
                let (client, release) = super::software(&row.peer.subver);
                let profile = Profile {
                    software: super::software_label(client, release.as_deref()),
                    protocol: row.peer.version.to_string(),
                };
                reached
                    .entry(addr)
                    .and_modify(|old| old.merge(&profile))
                    .or_insert(profile);
            }
        }
        Ok(Self { book, reached })
    }

    fn counts(mut self, others: Vec<Self>, observers: u32) -> BookCounts {
        // Capture the primary's figures before taking the union, keeping its history comparable.
        let (ipv4, ipv6) = self.book.counts();
        let matched = |s: &Self| s.reached.keys().filter(|a| s.book.contains(a)).count() as u32;
        let connected = matched(&self);
        let reporting = others.len() as u32 + 1;
        let mut shared = HashSet::new();
        for other in others {
            self.book.merge(other.book);
            for (addr, profile) in other.reached {
                self.reached
                    .entry(addr)
                    .and_modify(|old| {
                        shared.insert(addr);
                        old.merge(&profile);
                    })
                    .or_insert(profile);
            }
        }
        let (v4, v6) = self.book.counts();
        let reached_v4 = self.reached.keys().filter(|a| a.is_ipv4()).count() as u32;
        let matched = matched(&self);
        let reached_v6 = self.reached.len() as u32 - reached_v4;
        let geography = node::rpc::Geography::measure(&self.book, self.reached.keys());
        let mut versions = Versions::default();
        for profile in self.reached.into_values() {
            *versions.software.entry(profile.software).or_default() += 1;
            *versions.protocol.entry(profile.protocol).or_default() += 1;
        }
        BookCounts {
            geography,
            versions: Versions {
                software: ranked_versions(versions.software, 8),
                protocol: ranked_versions(versions.protocol, 8),
            },
            ipv4,
            ipv6,
            connected,
            coverage: Coverage {
                observers,
                reporting,
                known: v4 + v6,
                reached_v4,
                reached_v6,
                shared: shared.len() as u32,
                matched,
            },
        }
    }
}

async fn read(rpc: &Rpc, network: Network) -> Result<Snapshot, &'static str> {
    let status = rpc.blockchain_info().await.map_err(rpc_error)?;
    if crate::health::other_chain(network, &status).is_some() || status.initialblockdownload {
        return Err("peer_syncing");
    }
    let book = rpc.address_book().await.map_err(rpc_error)?;
    let sessions = rpc.peer_samples().await.map_err(rpc_error)?;
    Snapshot::new(book, &sessions)
}

struct Observer {
    rpc: Rpc,
    failures: u32,
}

async fn collect(
    primary: &Rpc,
    network: Network,
    others: &mut [Observer],
) -> Result<BookCounts, &'static str> {
    // Leave headroom for merging. An offline secondary must not cost the primary its sample.
    let mut reads = tokio::task::JoinSet::new();
    for (i, source) in others.iter().enumerate() {
        let rpc = source.rpc.clone();
        reads.spawn(async move {
            let result = timeout(Duration::from_secs(8), read(&rpc, network))
                .await
                .unwrap_or(Err("timeout"));
            (i, result)
        });
    }
    let primary = read(primary, network).await?;
    let mut extra = Vec::new();
    while let Some(result) = reads.join_next().await {
        let (i, snapshot) = result.map_err(|_| "observer_task")?;
        let source = others.get_mut(i).ok_or("observer_task")?;
        let error = match snapshot {
            Ok(value) => {
                extra.push(value);
                if source.failures == 0 {
                    continue;
                }
                None
            }
            Err(e) => {
                source.failures = source.failures.saturating_add(1);
                if !source.failures.is_power_of_two() {
                    continue;
                }
                Some(e)
            }
        };
        logging::emit(&ObserverStatus {
            network: network.name(),
            observer: i + 1,
            error,
            failures: source.failures,
        });
        if error.is_none() {
            source.failures = 0;
        }
    }
    // The union can need over 100,000 local lookups. Keep it off the async workers.
    let observers = others.len() as u32 + 1;
    tokio::task::spawn_blocking(move || primary.counts(extra, observers))
        .await
        .map_err(|_| "observer_task")
}

async fn sample(
    store: &Store,
    read: impl Future<Output = Result<BookCounts, &'static str>>,
) -> Result<u64, &'static str> {
    let generation = store.generation();
    if store.gate() != Gate::Open {
        return Err("held");
    }
    let started = unix_now();
    // Dropping a queued write cannot cancel its commit. Only time out the reads.
    let totals = timeout(Duration::from_secs(DEADLINE), read)
        .await
        .map_err(|_| "timeout")??;
    let now = unix_now();
    if now < started || now - started >= DEADLINE {
        return Err("clock");
    }
    let time = i64::try_from(now).map_err(|_| "clock")?;
    peers::record_book(store, generation, time, totals)
        .await
        .map_err(|e| e.label())?;
    Ok(now)
}

pub(crate) async fn run(ctx: Arc<NetworkContext>) {
    let Some(table) = &ctx.blocks else { return };
    let network = ctx.config.network.name();
    // These larger replies must not occupy the foreground RPC pool.
    let limits = Limits {
        timeout: Duration::from_secs(DEADLINE),
        max_response_bytes: 4 << 20,
        max_concurrent: 1,
    };
    let client = |source: &crate::config::RpcEndpoint| {
        Rpc::with_limits(
            &source.host,
            source.port,
            &source.user,
            source.password.expose(),
            limits,
        )
    };
    let extra = ctx
        .config
        .observers
        .iter()
        .map(|s| client(s).map(|rpc| Observer { rpc, failures: 0 }))
        .collect::<Result<Vec<_>, _>>();
    let (Ok(rpc), Ok(mut observers)) = (client(&ctx.config.rpc), extra) else {
        logging::emit(&ObservatoryFailed {
            network,
            error: "rpc_config",
            failures: 1,
        });
        return;
    };
    let mut failures = 0u32;
    let mut first = true;
    loop {
        match table.store.gate() {
            Gate::Open => {}
            Gate::Refused => return,
            Gate::Held | Gate::Waiting => {
                sleep(Duration::from_secs(2)).await;
                continue;
            }
        }
        let result = sample(
            &table.store,
            collect(&rpc, ctx.config.network, &mut observers),
        )
        .await;
        match result {
            Ok(observed) => {
                if ctx.config.publishes_book() {
                    ctx.books.committed();
                }
                if first || failures > 0 {
                    logging::emit(&ObservatoryReady { network, failures });
                    first = false;
                    failures = 0;
                }
                next_interval(observed, BOOK_INTERVAL, unix_now).await;
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                if failures.is_power_of_two() {
                    logging::emit(&ObservatoryFailed {
                        network,
                        error,
                        failures,
                    });
                }
                let delay = (30 << (failures - 1).min(5)).min(BOOK_INTERVAL);
                sleep(Duration::from_secs(delay)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    // Synthetic address book and locally allocated ports.
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    #[tokio::test(start_paused = true)]
    async fn slow_commit_still_acknowledges_a_timely_read() {
        let dir = std::env::temp_dir().join(format!("book-slow-{}", std::process::id()));
        let store = Store::open(&dir, "regtest", engine::store::Options::default()).unwrap();
        let (started, busy) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let blocker = store.write(move |_| {
            started.send(()).unwrap();
            wait.recv().unwrap();
            Ok(())
        });
        let check = async {
            busy.await.unwrap();
            assert_eq!(sample(&store, std::future::pending()).await, Err("timeout"));
            let write = sample(&store, async {
                Ok(BookCounts {
                    geography: None,
                    versions: Versions::default(),
                    ipv4: 2,
                    ipv6: 1,
                    connected: 1,
                    coverage: Coverage {
                        observers: 1,
                        reporting: 1,
                        known: 3,
                        reached_v4: 1,
                        reached_v6: 0,
                        shared: 0,
                        matched: 1,
                    },
                })
            });
            tokio::pin!(write);
            let waiting = timeout(Duration::from_secs(DEADLINE + 1), &mut write).await;
            release.send(()).unwrap();
            assert!(
                waiting.is_err(),
                "the read deadline cancelled a queued write"
            );
            write.await.unwrap();
        };
        let (done, ()) = tokio::join!(blocker, check);
        done.unwrap();
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn overlap_counts_only_negotiated_outbound_endpoints_in_the_book() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let book = serde_json::from_value::<AddressBook>(json!([
            {"network":"ipv4","address":"192.0.2.1","port":port},
            {"network":"ipv4","address":"192.0.2.2","port":port},
            {"network":"ipv4","address":"192.0.2.3","port":port}
        ]))
        .unwrap();
        let peer = |host: u8, inbound: bool, version: u32| {
            serde_json::from_value::<PeerSample>(json!({
                "network":"ipv4","addr":format!("192.0.2.{host}:{port}"),"inbound":inbound,
                "version":version,"transport_protocol_type":"v2","subver":"","conntime":0
            }))
            .unwrap()
        };
        let core = |host, version| {
            let mut row = peer(host, false, version);
            row.peer.subver = "/Satoshi:30.1(comment)/".into();
            row
        };
        let rows = [
            core(1, 1),
            peer(1, false, 1),
            peer(2, true, 1),
            peer(3, false, 0),
            core(4, 2),
        ];
        let extra = || {
            let book = serde_json::from_value::<AddressBook>(json!([
                {"network":"ipv4","address":"192.0.2.1","port":port},
                {"network":"ipv4","address":"192.0.2.4","port":port},
                {"network":"ipv6","address":"2001:db8::1","port":port}
            ]))
            .unwrap();
            let v6 = serde_json::from_value::<PeerSample>(json!({
                "network":"ipv6","addr":format!("[2001:db8::1]:{port}"),"inbound":false,
                "version":1,"transport_protocol_type":"v2","subver":"","conntime":0
            }))
            .unwrap();
            Snapshot::new(book, &[core(1, 1), core(4, 1), peer(5, false, 1), v6]).unwrap()
        };
        let sample = Snapshot::new(book, &rows)
            .unwrap()
            .counts(vec![extra(), extra()], 4);
        assert_eq!(
            sample.coverage,
            Coverage {
                observers: 4,
                reporting: 3,
                known: 5,
                reached_v4: 3,
                reached_v6: 1,
                shared: 4,
                matched: 3
            }
        );
        let geo = sample.geography.unwrap();
        assert_eq!(geo.known.unknown_country, 5);
        assert_eq!(geo.reached.unknown_network, 4);
        assert_eq!((sample.ipv4, sample.ipv6, sample.connected), (3, 0, 1));
        assert_eq!(
            serde_json::to_value(sample.versions).unwrap(),
            json!({"software":{"Mixed":1,"Bitcoin Core 30.1":1,"Unknown":2},
                   "protocol":{"1":3,"Mixed":1}})
        );
    }

    #[test]
    fn many_versions_keep_the_same_totals_and_bound_the_payload() {
        let versions = Versions {
            software: ranked_versions(
                (0..1000)
                    .map(|n| (format!("Bitcoin Knots 123.456.{n:03}"), 1))
                    .collect(),
                8,
            ),
            protocol: ranked_versions(
                (0..8192).map(|n| ((u32::MAX - n).to_string(), 1)).collect(),
                8,
            ),
        };
        assert_eq!(versions.protocol.get("Remaining versions"), Some(&8184));
        assert_eq!(versions.software.len(), 9);
        assert!(serde_json::to_vec(&versions).unwrap().len() < 1024);
    }
}
