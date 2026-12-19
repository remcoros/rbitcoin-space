//! Rounds of the network observer (docs/OBSERVER.md): the count of Bitcoin nodes anyone can
//! connect to, taken by going to them. Only counts are kept. No address a round hears of or
//! reaches is written to disk or to the log, and none outlives its round in memory.
use std::collections::BTreeMap;
use std::net::{Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use engine::history::{HOUR, unix_now};
use engine::peers::Versions;
use engine::peers::rounds::{self, Failed, Families, Family};
use engine::store::{Gate, Store};
use logging::events::{NetworkRoundFailed, NetworkRoundFinished};
use observer::{Chain, Ended, FamilyCount, Limits, Tcp, Timing, Transport};
use tokio::net::UdpSocket;
use tokio::time::{Instant, sleep, sleep_until};

use super::{ranked_versions, software, software_label};
use crate::NetworkContext;

/// From one round's start to the next. A mainnet round takes about forty minutes.
const INTERVAL: u64 = 6 * HOUR;
/// The longest a round runs. One that is cut off is kept and marked incomplete.
const ROUND: Duration = Duration::from_secs(2 * HOUR);
/// The server's first minute belongs to the node's checks and the page's own data.
const WARM_UP: Duration = Duration::from_secs(60);
/// Connections open at once, for each family.
const IPV4: usize = 512;
const IPV6: usize = 256;
const DIALS_PER_SECOND: u32 = 100;
/// Endpoints one round will hear of: about three times what mainnet advertised in 2026.
const MAX_CANDIDATES: usize = 1_000_000;
const CONNECT: Duration = Duration::from_secs(5);
/// Rows of each ranking a round keeps. The rest are summed into one.
const SOFTWARE: usize = 24;
const PROTOCOLS: usize = 8;
/// What we call ourselves to every node we reach, so its operator can tell who called.
const USER_AGENT: &str = concat!("/rbitcoin.space:", env!("CARGO_PKG_VERSION"), "/");

pub(crate) async fn run(ctx: Arc<NetworkContext>) {
    let (Some(table), Some(chain)) = (&ctx.blocks, ctx.config.network.chain()) else {
        return;
    };
    let network = ctx.config.network.name();
    let mut failures = 0u32;
    sleep(WARM_UP).await;
    loop {
        let kept = async {
            let last = rounds::latest(&table.store).await.map_err(|e| e.label())?;
            due(last, unix_now()).await;
            // Asked after the wait, not before it: a round whose counts the store would refuse
            // is an hour of connections for nothing.
            match table.store.gate() {
                Gate::Open => round(&table.store, chain).await.map(Outcome::Kept),
                Gate::Refused => Ok(Outcome::Refused),
                Gate::Held | Gate::Waiting => Ok(Outcome::Waiting),
            }
        };
        match kept.await {
            Ok(Outcome::Waiting) => sleep(Duration::from_secs(2)).await,
            // The store is for another chain and takes nothing more: no round can be kept.
            Ok(Outcome::Refused) => return,
            Ok(Outcome::Kept(round)) => {
                failures = 0;
                logging::emit(&NetworkRoundFinished {
                    network,
                    seconds: round.seconds,
                    complete: round.complete,
                    reached: round.reached,
                    v2: round.v2,
                });
                // By this process's own clock, which no correction of the wall clock moves: the
                // stored time alone would start a round at once after the clock jumped ahead.
                sleep_until(round.began + Duration::from_secs(INTERVAL)).await;
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                if failures.is_power_of_two() {
                    logging::emit(&NetworkRoundFailed {
                        network,
                        error,
                        failures,
                    });
                }
                // Nothing was kept, so the next round is due at once: wait before trying again.
                let minutes = (5 << (failures - 1).min(4)).min(60);
                sleep(Duration::from_secs(minutes * 60)).await;
            }
        }
    }
}

/// Waits until a round is due by the stored time: [`INTERVAL`] after the last one kept began. A
/// restart does not start a round early, and a server that was down does not run the ones it
/// missed.
async fn due(last: Option<u64>, now: u64) {
    let wait = last.map_or(0, |last| last.saturating_add(INTERVAL).saturating_sub(now));
    // A clock set back must not put the next round further away than one interval.
    sleep(Duration::from_secs(wait.min(INTERVAL))).await;
}

enum Outcome {
    Kept(Kept),
    /// The store is not accepting writes yet, or for now.
    Waiting,
    Refused,
}

/// What is logged of a round.
struct Kept {
    began: Instant,
    seconds: u32,
    complete: bool,
    reached: u32,
    v2: u32,
}

async fn round(store: &Store, chain: Chain) -> Result<Kept, &'static str> {
    let seeds = observer::resolve(&chain).await;
    if seeds.is_empty() {
        return Err("no_seeds");
    }
    // IPv6 is dialled only from a host that has a route to it. Without one the family is kept
    // as unmeasured, not as a hundred thousand failures.
    let ipv6 = seeds
        .iter()
        .find_map(|seed| seed.socket().filter(SocketAddr::is_ipv6));
    let ipv6 = match ipv6 {
        Some(to) if routed(to).await => IPV6,
        _ => 0,
    };
    let dial = Arc::new(Tcp {
        connect: CONNECT,
        ipv4: IPV4,
        ipv6,
    });
    let limits = Limits {
        max_candidates: MAX_CANDIDATES,
        dials_per_second: DIALS_PER_SECOND,
        round: ROUND,
        timing: Timing::default(),
        user_agent: USER_AGENT.into(),
    };
    let (started, began) = (unix_now(), Instant::now());
    let found = observer::crawl(chain, seeds, dial, &limits).await;
    let seconds = began.elapsed().as_secs();
    // Tens of thousands of user agents to read: off the async workers. The sightings, the only
    // place a round's addresses are, are dropped there.
    let round = tokio::task::spawn_blocking(move || counts(started, seconds, &found))
        .await
        .map_err(|_| "task")?;
    // A round that reached nobody measured this host's connection, not the network.
    if round.reached == 0 {
        return Err("nothing_reached");
    }
    let kept = Kept {
        began,
        seconds: round.seconds,
        complete: round.complete,
        reached: round.reached,
        v2: round.v2,
    };
    rounds::record(store, round).await.map_err(|e| e.label())?;
    Ok(kept)
}

/// Whether this host has a route to `to`, asked of its routing table: connecting a UDP socket
/// sends nothing.
async fn routed(to: SocketAddr) -> bool {
    match UdpSocket::bind((Ipv6Addr::UNSPECIFIED, 0)).await {
        Ok(socket) => socket.connect(to).await.is_ok(),
        Err(_) => false,
    }
}

fn number(n: u64) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn family(count: &FamilyCount) -> Family {
    Family {
        measured: count.measured,
        known: number(count.known),
        tried: number(count.tried),
        reached: number(count.reached),
        unfinished: number(count.unfinished),
        failed: Failed {
            unreachable: number(count.failed.unreachable),
            connect_timeout: number(count.failed.connect_timeout),
            closed: number(count.failed.closed),
            silent: number(count.failed.silent),
            wrong_network: number(count.failed.wrong_network),
            malformed: number(count.failed.malformed),
            local: number(count.failed.local),
        },
    }
}

/// A round as it is kept: its counts, and what the reached nodes said they run. A user agent is
/// a stranger's text and is not kept: it is read into one of a few client names and a version
/// made of digits and dots, or into "Other".
fn counts(started: u64, seconds: u64, found: &observer::Round) -> rounds::Round {
    let mut software_counts = BTreeMap::<String, usize>::new();
    let mut protocols = BTreeMap::<String, usize>::new();
    let mut v2 = 0u64;
    for sighting in &found.reached {
        let (client, release) = software(&sighting.user_agent);
        *software_counts
            .entry(software_label(client, release.as_deref()))
            .or_default() += 1;
        *protocols
            .entry(sighting.protocol_version.to_string())
            .or_default() += 1;
        v2 += u64::from(sighting.transport == Transport::V2);
    }
    rounds::Round {
        started,
        seconds: number(seconds),
        complete: found.ended == Ended::Complete,
        truncated: found.truncated,
        reached: number(found.reached.len() as u64),
        v2: number(v2),
        families: Families {
            ipv4: family(found.family(observer::Family::Ipv4)),
            ipv6: family(found.family(observer::Family::Ipv6)),
            onion: family(found.family(observer::Family::OnionV3)),
        },
        versions: Versions {
            software: ranked_versions(software_counts, SOFTWARE),
            protocol: ranked_versions(protocols, PROTOCOLS),
        },
    }
}

#[cfg(test)]
mod tests {
    // Public documentation addresses stand in for endpoints.
    #![allow(clippy::unwrap_used)]
    use super::*;
    use observer::{Endpoint, Failures, Sighting};
    use std::net::{IpAddr, Ipv4Addr};

    fn sighting(n: u8, transport: Transport, user_agent: &str) -> Sighting {
        Sighting {
            endpoint: Endpoint::from_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, n)), 8333).unwrap(),
            seeded: false,
            transport,
            protocol_version: 70016,
            services: 0,
            user_agent: user_agent.into(),
        }
    }

    fn found() -> observer::Round {
        let family = |family, measured, known, reached| FamilyCount {
            family,
            measured,
            known,
            tried: if measured { known } else { 0 },
            reached,
            failed: Failures {
                connect_timeout: if measured { known - reached } else { 0 },
                ..Failures::default()
            },
            unfinished: 0,
        };
        observer::Round {
            ended: Ended::OutOfTime,
            truncated: true,
            families: [
                family(observer::Family::Ipv4, true, 10, 3),
                family(observer::Family::Ipv6, false, 7, 0),
                family(observer::Family::OnionV3, false, 2, 0),
            ],
            unsupported: 0,
            refused: 0,
            reached: vec![
                sighting(1, Transport::V2, "/Satoshi:30.0.0/"),
                sighting(
                    2,
                    Transport::V1,
                    "/Satoshi:30.0.0(contact me at example.com)/",
                ),
                sighting(3, Transport::V2, "/<script>alert(1)</script>:1.0/"),
            ],
        }
    }

    #[test]
    fn a_round_is_kept_as_counts_and_nothing_a_stranger_wrote() {
        let round = counts(1_800_000_000, 2_187, &found());

        assert_eq!((round.started, round.seconds), (1_800_000_000, 2_187));
        assert!(!round.complete && round.truncated);
        assert_eq!((round.reached, round.v2), (3, 2));
        assert_eq!(round.families.ipv4.failed.connect_timeout, 7);
        assert!(!round.families.ipv6.measured);
        assert_eq!(
            (round.families.ipv6.known, round.families.ipv6.tried),
            (7, 0)
        );
        assert_eq!(round.families.onion.known, 2);
        let software: Vec<_> = round.versions.software.into_iter().collect();
        assert_eq!(
            software,
            [("Bitcoin Core 30.0.0".into(), 2), ("Other".into(), 1)]
        );
        assert_eq!(round.versions.protocol, [("70016".into(), 3)].into());
    }

    #[test]
    fn a_ranking_is_bounded_however_many_versions_are_claimed() {
        let mut found = found();
        found.reached = (0..200u8)
            .map(|n| sighting(n, Transport::V1, &format!("/Satoshi:{n}.0.0/")))
            .collect();
        for (at, sighting) in found.reached.iter_mut().enumerate() {
            sighting.protocol_version = 70000 + at as i32;
        }
        let round = counts(0, 0, &found);

        assert_eq!(round.versions.software.len(), SOFTWARE + 1);
        assert_eq!(round.versions.protocol.len(), PROTOCOLS + 1);
        assert_eq!(round.versions.software.values().sum::<usize>(), 200);
        assert_eq!(round.versions.protocol.values().sum::<usize>(), 200);
    }

    #[tokio::test(start_paused = true)]
    async fn the_next_round_waits_out_the_interval_and_no_longer() {
        let now = 1_800_000_000;
        let waited = |last| async move {
            let started = Instant::now();
            due(last, now).await;
            started.elapsed().as_secs()
        };
        assert_eq!(waited(None).await, 0);
        assert_eq!(waited(Some(now - HOUR)).await, 5 * HOUR);
        assert_eq!(waited(Some(now - 7 * HOUR)).await, 0);
        // The last round's time is in the future: the clock was set back.
        assert_eq!(waited(Some(now + 30 * HOUR)).await, INTERVAL);
    }
}
