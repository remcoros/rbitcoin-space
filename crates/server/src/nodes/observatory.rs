//! Independently scheduled, read-only observations of the configured node's address book.
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use engine::history::unix_now;
use engine::peers::{self, BOOK_INTERVAL, BookCounts};
use engine::store::{Gate, Store};
use logging::events::{ObservatoryFailed, ObservatoryReady};
use node::rpc::{AddressBook, Limits, Rpc, model::PeerSample};
use tokio::time::{sleep, timeout};

use super::{DEADLINE, MAX_SESSIONS, next_interval, outbound, rpc_error};
use crate::{Network, NetworkContext};

fn counts(book: &AddressBook, rows: &[PeerSample]) -> Result<BookCounts, &'static str> {
    if rows.len() > MAX_SESSIONS {
        return Err("too_many_sessions");
    }
    let mut connected = HashSet::new();
    for row in rows {
        if let Some(addr) = outbound(row)?
            && book.contains(&addr)
        {
            connected.insert(addr);
        }
    }
    let (ipv4, ipv6) = book.counts();
    Ok(BookCounts {
        ipv4,
        ipv6,
        connected: connected.len() as u32,
    })
}

async fn read(rpc: &Rpc, network: Network) -> Result<BookCounts, &'static str> {
    let status = rpc.blockchain_info().await.map_err(rpc_error)?;
    if status.chain != network.rpc_chain() || status.initialblockdownload {
        return Err("peer_syncing");
    }
    let book = rpc.address_book().await.map_err(rpc_error)?;
    let sessions = rpc.peer_samples().await.map_err(rpc_error)?;
    counts(&book, &sessions)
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
    let source = &ctx.config.rpc;
    // These larger replies must not occupy the foreground RPC pool.
    let limits = Limits {
        timeout: Duration::from_secs(DEADLINE),
        max_response_bytes: 4 << 20,
        max_concurrent: 1,
    };
    let Ok(rpc) = Rpc::with_limits(
        &source.host,
        source.port,
        &source.user,
        source.password.expose(),
        limits,
    ) else {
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
        let result = sample(&table.store, read(&rpc, ctx.config.network)).await;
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
                    ipv4: 2,
                    ipv6: 1,
                    connected: 1,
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
        let rows = [
            peer(1, false, 1),
            peer(1, false, 1),
            peer(2, true, 1),
            peer(3, false, 0),
            peer(4, false, 1),
        ];
        let sample = counts(&book, &rows).unwrap();
        assert_eq!((sample.ipv4, sample.ipv6, sample.connected), (3, 0, 1));
    }
}
