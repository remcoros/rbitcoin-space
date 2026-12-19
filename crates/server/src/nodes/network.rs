//! Rounds of the network observer (docs/OBSERVER.md): the count of Bitcoin nodes anyone can
//! connect to, taken by going to them. Only counts are kept. No address a round hears of or
//! reaches is written to disk or to the log, and none outlives its round in memory.
use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;

use engine::history::{HOUR, unix_now};
use engine::peers::Versions;
use engine::peers::rounds::{self, Failed, Families, Family};
use engine::store::{Gate, Store};
use logging::events::{NetworkRoundFailed, NetworkRoundFinished, NetworkTorUnavailable};
use node::rpc::{self, AddressBook, Reached, Rpc};
use observer::{
    Chain, Ended, Endpoint, FamilyCount, Limits, Tcp, Timing, Tor, TorProxy, Transport,
};
use serde::Serialize;
use tokio::net::{UdpSocket, lookup_host};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep, sleep_until, timeout};

use super::payload::Payload;
use super::{ranked_versions, rpc_error, software, software_label};
use crate::config::MAX_CRAWL_TOR_PROXIES;
use crate::{ApiError, NetworkContext};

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
/// Tor services visited at once through each Tor client. One C Tor client carries this many on
/// one core; past it the client falls behind and services time out that would have answered
/// (docs/OBSERVER.md).
const ONION: usize = 48;
/// One limit for each Tor client named, over every network's round: they start together, and
/// with a limit each, four networks would ask a client for four times what it carries. A
/// client's limit is the one at its place in the setting, the same in every round.
static TOR: [Semaphore; MAX_CRAWL_TOR_PROXIES] =
    [const { Semaphore::const_new(ONION) }; MAX_CRAWL_TOR_PROXIES];
/// Addresses of the Tor client's name that a round asks. A name has one or two.
const PROXY_ADDRESSES: usize = 8;
/// How long Tor has to find a service and meet it: several relays' time, not one connection's.
const TOR_CONNECT: Duration = Duration::from_secs(30);
/// How long the node has to answer with its address book, where a round starts from it.
const BOOK: Duration = Duration::from_secs(10);
/// Rows of each ranking a round keeps. The rest are summed into one.
const SOFTWARE: usize = 24;
const PROTOCOLS: usize = 8;
/// Rounds in the report: thirty days of them at four a day.
const REPORTED: u32 = 120;
/// What we call ourselves to every node we reach, so its operator can tell who called.
const USER_AGENT: &str = concat!("/rbitcoin.space:", env!("CARGO_PKG_VERSION"), "/");

pub(crate) async fn run(ctx: Arc<NetworkContext>) {
    let (Some(table), Some(chain)) = (&ctx.blocks, ctx.config.network.chain()) else {
        return;
    };
    // The report is kept beside the rounds, not between them: a store slow to read holds no
    // round up, and a round holds no report up.
    tokio::select! {
        () = schedule(&ctx, &table.store, chain) => {}
        () = ctx.network.keep(&table.store) => {}
    }
}

/// Runs the rounds, each when it is due, for as long as the store can take them.
async fn schedule(ctx: &NetworkContext, store: &Store, chain: Chain) {
    let network = ctx.config.network.name();
    let mut failures = 0u32;
    // A chain nobody runs a DNS seed for starts each round from what the configured node has
    // heard of: one read of its address book, on a connection of its own.
    let node = if chain.dns_seeds.is_empty() {
        let to = &ctx.config.rpc;
        let limits = rpc::Limits {
            timeout: BOOK,
            max_response_bytes: 4 << 20,
            max_concurrent: 1,
        };
        match Rpc::with_limits(&to.host, to.port, &to.user, to.password.expose(), limits) {
            Ok(node) => Some(node),
            Err(_) => {
                logging::emit(&NetworkRoundFailed {
                    network,
                    error: "rpc_config",
                    failures: 1,
                });
                return;
            }
        }
    } else {
        None
    };
    sleep(WARM_UP).await;
    loop {
        let kept = async {
            let last = rounds::latest(store).await.map_err(|e| e.label())?;
            due(last, unix_now()).await;
            // Asked after the wait, not before it: a round whose counts the store would refuse
            // is an hour of connections for nothing.
            match store.gate() {
                Gate::Open => round(ctx, store, chain, node.as_ref())
                    .await
                    .map(Outcome::Kept),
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
                ctx.network.kept.notify_one();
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

/// The report of the rounds kept, prepared once a round and served from memory.
#[derive(Default)]
pub(crate) struct Published {
    report: Mutex<Option<Payload>>,
    /// Told of each round kept.
    kept: Notify,
}

impl Published {
    /// Keeps the report current: it is read at the start, so what earlier runs kept is served at
    /// once, and again after each round kept. A read that fails is tried again until one works,
    /// after 30 seconds and then twice as long each time, up to 15 minutes; the report before it
    /// stays meanwhile. The store logs its own failures.
    async fn keep(&self, store: &Store) {
        // A file not yet stamped with its chain may be another network's: it is read once the
        // store has taken a round of this one.
        if store.unstamped() {
            self.kept.notified().await;
        }
        loop {
            let mut wait = 30;
            while self.refresh(store).await.is_err() {
                sleep(Duration::from_secs(wait)).await;
                wait = (wait * 2).min(900);
            }
            self.kept.notified().await;
        }
    }

    async fn refresh(&self, store: &Store) -> Result<(), &'static str> {
        let kept = rounds::history(store, REPORTED)
            .await
            .map_err(|e| e.label())?;
        let body = tokio::task::spawn_blocking(move || {
            let mut body = Payload::plain(report(&kept)?.ok()?.into());
            body.compress();
            Some(body)
        })
        .await
        .map_err(|_| "task")?;
        if let Some(body) = body {
            *self.report.lock().unwrap_or_else(PoisonError::into_inner) = Some(body);
        }
        Ok(())
    }
}

/// `GET /app/nodes/public` (docs/API.md, "Public network").
pub(crate) async fn route(
    State(ctx): State<Arc<NetworkContext>>,
    request: Request,
) -> Result<Response, ApiError> {
    if !ctx.config.crawl {
        return Err(ApiError::NOT_FOUND);
    }
    let body = ctx
        .network
        .report
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .ok_or(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "network observations unavailable",
        ))?;
    Ok(body.response(request.headers()))
}

#[derive(Serialize)]
struct Report<'a> {
    /// Seconds from one round's start to the next.
    interval: u64,
    /// The newest round, with every count and both rankings.
    latest: &'a rounds::Round,
    /// Every round reported, oldest first, the newest included.
    rounds: Vec<Point>,
}

/// One round on a chart. A family the round could not dial is `null`, not zero.
#[derive(Serialize)]
struct Point {
    started: u64,
    seconds: u32,
    complete: bool,
    reached: u32,
    v2: u32,
    ipv4: Option<u32>,
    ipv6: Option<u32>,
    onion: Option<u32>,
}

/// The report's JSON, or `None` when no round is kept.
fn report(kept: &[rounds::Round]) -> Option<Result<Vec<u8>, serde_json::Error>> {
    let reached = |family: &Family| family.measured.then_some(family.reached);
    let report = Report {
        interval: INTERVAL,
        latest: kept.last()?,
        rounds: kept
            .iter()
            .map(|round| Point {
                started: round.started,
                seconds: round.seconds,
                complete: round.complete,
                reached: round.reached,
                v2: round.v2,
                ipv4: reached(&round.families.ipv4),
                ipv6: reached(&round.families.ipv6),
                onion: reached(&round.families.onion),
            })
            .collect(),
    };
    Some(serde_json::to_vec(&report))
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

/// A place to start and the transport to try there first.
type Seed = (Endpoint, Transport);

/// Where a round starts: what the chain's DNS seeds answer, or the address book of `node`.
async fn seeds(chain: &Chain, node: Option<&Rpc>) -> Result<Vec<Seed>, &'static str> {
    match node {
        // DNS says nothing of what an address speaks.
        None => Ok(observer::resolve(chain)
            .await
            .into_iter()
            .map(|seed| (seed, Transport::V1))
            .collect()),
        Some(node) => node.address_book().await.map(dialable).map_err(rpc_error),
    }
}

/// A node's book is what strangers advertised to it: only what a round may dial is taken, and
/// the rest of it is dropped here. The transport is the one the advertisement names, as for an
/// address a round hears from a peer.
fn dialable(book: AddressBook) -> Vec<Seed> {
    // An IPv4 address and its IPv4-mapped form are one endpoint, V2 if either was advertised so.
    // In no order: a round takes few ports of one address, and must not take the same ones each
    // time.
    let mut seeds = HashMap::new();
    for (socket, v2) in book.into_endpoints() {
        if let Some(endpoint) = Endpoint::from_socket(socket) {
            *seeds.entry(endpoint).or_default() |= v2;
        }
    }
    seeds
        .into_iter()
        .map(|(endpoint, v2)| (endpoint, if v2 { Transport::V2 } else { Transport::V1 }))
        .collect()
}

async fn round(
    ctx: &NetworkContext,
    store: &Store,
    chain: Chain,
    node: Option<&Rpc>,
) -> Result<Kept, &'static str> {
    let seeds = seeds(&chain, node).await?;
    if seeds.is_empty() {
        return Err("no_seeds");
    }
    // IPv6 is dialled only from a host that has a route to it. Without one the family is kept
    // as unmeasured, not as a hundred thousand failures.
    let ipv6 = seeds
        .iter()
        .find_map(|(seed, _)| seed.socket().filter(SocketAddr::is_ipv6));
    let ipv6 = match ipv6 {
        Some(to) if routed(to).await => IPV6,
        _ => 0,
    };
    // Tor services are dialled only through operator-configured Tor clients that answer now.
    // When none answers, the family stays unmeasured for this round, as a missing route leaves
    // IPv6.
    let tor = if ctx.config.crawl_tor.is_empty() {
        None
    } else {
        match tor(&ctx.config.crawl_tor).await {
            Ok(tor) => Some(tor),
            Err(error) => {
                logging::emit(&NetworkTorUnavailable {
                    network: ctx.config.network.name(),
                    error,
                });
                None
            }
        }
    };
    let dial = Arc::new(Tcp {
        connect: CONNECT,
        ipv4: IPV4,
        ipv6,
        tor,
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
    // A client that answered at the start and was gone for most of the visits: the family's
    // count says more of the client than of the network, and the operator is told.
    let onion = found.family(observer::Family::OnionV3);
    if onion.measured && onion.failed.local.saturating_mul(2) > onion.tried {
        logging::emit(&NetworkTorUnavailable {
            network: ctx.config.network.name(),
            error: "lost",
        });
    }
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

/// The operator's Tor clients at `proxies`, each one that answers. The names are looked up
/// each round: beside the server in a compose file, a client's address is whatever the last
/// restart gave it.
async fn tor(proxies: &[String]) -> Result<Tor, &'static str> {
    let mut lookups = JoinSet::new();
    for (at, proxy) in proxies.iter().take(MAX_CRAWL_TOR_PROXIES).enumerate() {
        let proxy = proxy.clone();
        lookups.spawn(async move {
            let Ok(Ok(found)) = timeout(CONNECT, lookup_host(proxy.as_str())).await else {
                return (at, Err("resolve"));
            };
            let found: Vec<SocketAddr> = found.collect();
            if found.is_empty() {
                return (at, Err("resolve"));
            }
            (at, answering(found).await.ok_or("no_answer"))
        });
    }
    let mut ready = Vec::new();
    let mut error = "resolve";
    while let Some(looked) = lookups.join_next().await {
        match looked {
            Ok((at, Ok(address))) => ready.push((at, address)),
            Ok((_, Err(found))) if found == "no_answer" => error = found,
            _ => {}
        }
    }
    // In the order they are named, each with the limit at its place.
    ready.sort_unstable_by_key(|(at, _)| *at);
    // Two names that answer at one address are one client named twice, which would have two
    // limits and be asked for twice what it carries. That is a setting to put right, not one
    // to guess at: Tor is left out until it is.
    let twice = ready
        .iter()
        .enumerate()
        .any(|(i, (_, a))| ready.iter().skip(i + 1).any(|(_, b)| same(a, b)));
    if twice {
        return Err("same_client");
    }
    let clients = ready.into_iter().filter_map(|(at, addr)| {
        let shared = Some(TOR.get(at)?);
        Some(TorProxy { addr, shared })
    });
    Tor::pool(clients, ONION, TOR_CONNECT).ok_or(error)
}

/// Whether two addresses are one listener's: an IPv4 address is also reached through the IPv6
/// address that wraps it.
fn same(a: &SocketAddr, b: &SocketAddr) -> bool {
    (a.ip().to_canonical(), a.port()) == (b.ip().to_canonical(), b.port())
}

/// The first of one client's addresses to answer as a Tor client. A name can resolve to an IPv6
/// and an IPv4 address where the client listens on one, so they are asked together: each has
/// the whole of `Tor::READY`, and one that stays silent costs the others nothing.
async fn answering(addresses: Vec<SocketAddr>) -> Option<SocketAddr> {
    let mut asked = JoinSet::new();
    for proxy in addresses.into_iter().take(PROXY_ADDRESSES) {
        asked.spawn(async move { Tor::ready_at(proxy).await.then_some(proxy) });
    }
    while let Some(answer) = asked.join_next().await {
        if let Ok(Some(addr)) = answer {
            return Some(addr);
        }
    }
    None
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
        // By the bundled databases, and only as counts by country and network. A Tor endpoint
        // has no place to look up.
        geography: Reached::measure(
            found
                .reached
                .iter()
                .filter_map(|sighting| Some(sighting.endpoint.socket()?.ip())),
        ),
    }
}

#[cfg(test)]
mod tests {
    // Public documentation addresses stand in for endpoints, and the report read is our own.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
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

    #[tokio::test(start_paused = true)]
    async fn a_report_that_could_not_be_read_is_read_again_until_it_can() {
        use engine::store::{Event, Options, Read};

        let dir = std::env::temp_dir().join(format!("network-report-{}", std::process::id()));
        let failed = Arc::new(Notify::new());
        let notify = Arc::clone(&failed);
        let options = Options {
            observer: Arc::new(move |event| {
                if matches!(
                    event,
                    Event::ReadFailed {
                        read: Read::NetworkRounds,
                        failures: 4,
                        ..
                    }
                ) {
                    notify.notify_one();
                }
            }),
            ..Options::default()
        };
        let store = Store::open(&dir, "regtest", options).unwrap();
        // A row whose counts cannot be parsed fails the read. It is repaired after the fourth
        // failure: a report that gave up after a few tries would never be read.
        let families = serde_json::to_string(&Families::default()).unwrap();
        store
            .write(|sql| {
                sql.prepare(
                    "INSERT INTO network_rounds VALUES
                     (7, 1, 1, 0, 0, 0, 'torn', '{\"software\":{},\"protocol\":{}}', NULL)",
                )?
                .execute([])?;
                Ok(())
            })
            .await
            .unwrap();
        let published = Published::default();
        {
            let keep = published.keep(&store);
            tokio::pin!(keep);
            tokio::select! {
                () = failed.notified() => {}
                () = &mut keep => unreachable!("the report is kept for as long as the server runs"),
            }
            assert!(published.report.lock().unwrap().is_none());
            store
                .write(move |sql| {
                    sql.prepare("UPDATE network_rounds SET families = ?1")?
                        .execute([families])?;
                    Ok(())
                })
                .await
                .unwrap();
            let read = async {
                while published.report.lock().unwrap().is_none() {
                    sleep(Duration::from_secs(1)).await;
                }
            };
            tokio::select! {
                () = read => {}
                () = &mut keep => unreachable!("the report is kept for as long as the server runs"),
            }
        }
        let body = published.report.lock().unwrap().clone().unwrap();
        let report: serde_json::Value = serde_json::from_slice(&body.json).unwrap();
        assert_eq!(report["latest"]["started"], 7);
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn tor_services_get_slots_only_from_a_tor_client_that_answers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        // A SOCKS port that takes requests without a password, as a Tor client's does.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = listener.local_addr().unwrap();
        let client = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut hello = [0u8; 3];
            stream.read_exact(&mut hello).await.unwrap();
            stream.write_all(&[5, 0]).await.unwrap();
            hello
        });
        let limits = |tor: &Tor| -> Vec<*const Semaphore> {
            tor.shared_limits()
                .map(|limit| std::ptr::from_ref(limit.unwrap()))
                .collect()
        };
        let found = tor(&[proxy.to_string()]).await.unwrap();
        assert_eq!(found.proxies().collect::<Vec<_>>(), vec![proxy]);
        assert_eq!(found.slots, ONION);
        // Every network's round is handed the one limit for it.
        assert_eq!(limits(&found), [std::ptr::from_ref(&TOR[0])]);
        assert_eq!(client.await.unwrap(), [5, 1, 0]);

        // The listener is gone: nothing answers at its port now.
        assert_eq!(tor(&[proxy.to_string()]).await.err(), Some("no_answer"));

        // Something that is not SOCKS, such as a web server, is not a Tor client.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        });
        assert_eq!(tor(&[other.to_string()]).await.err(), Some("no_answer"));

        // A name with two addresses where the client listens at the second: it is found there.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut hello = [0u8; 3];
            stream.read_exact(&mut hello).await.unwrap();
            stream.write_all(&[5, 0]).await.unwrap();
        });
        let found = answering(vec![proxy, second]).await.unwrap();
        assert_eq!(found, second);
        assert_eq!(answering(vec![proxy, other]).await, None);

        // A SOCKS port that greets as many callers as come.
        async fn greets() -> SocketAddr {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move {
                while let Ok((mut stream, _)) = listener.accept().await {
                    let mut hello = [0u8; 3];
                    if stream.read_exact(&mut hello).await.is_ok() {
                        let _ = stream.write_all(&[5, 0]).await;
                    }
                }
            });
            address
        }

        // A port that stays taken and greets no one: a client that is down, at a port no
        // listener made later in this test can be given.
        async fn down() -> SocketAddr {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move { while listener.accept().await.is_ok() {} });
            address
        }

        // Several clients: each that answers has the limit at its place in the setting, and
        // one that is down is left out without costing the round the others.
        let (a, b, gone) = (greets().await, greets().await, down().await);
        let named = [a.to_string(), gone.to_string(), b.to_string()];
        let pool = tor(&named).await.unwrap();
        assert_eq!(pool.proxies().collect::<Vec<_>>(), vec![a, b]);
        let place = |at: usize| std::ptr::from_ref(&TOR[at]);
        assert_eq!(limits(&pool), [place(0), place(2)]);
        // A round that finds only the last of them has the same limit for it.
        let named = [gone.to_string(), down().await.to_string(), b.to_string()];
        assert_eq!(limits(&tor(&named).await.unwrap()), [place(2)]);

        // One client named twice would have two limits: Tor is left out and the reason given.
        let named = [a.to_string(), b.to_string(), a.to_string()];
        assert_eq!(tor(&named).await.err(), Some("same_client"));
        // An IPv4 address wrapped in IPv6 is the same listener.
        let wrapped: SocketAddr = format!("[::ffff:127.0.0.1]:{}", a.port()).parse().unwrap();
        assert!(same(&a, &wrapped) && !same(&a, &b));

        // A first address that takes the connection and says nothing does not use up the time
        // of the second: the client is found there at once, not when the first is given up.
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mute = silent.local_addr().unwrap();
        let held = tokio::spawn(async move {
            let _held = silent.accept().await;
            std::future::pending::<()>().await;
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let second = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut hello = [0u8; 3];
            stream.read_exact(&mut hello).await.unwrap();
            stream.write_all(&[5, 0]).await.unwrap();
        });
        let found = timeout(Duration::from_secs(5), answering(vec![mute, second])).await;
        assert_eq!(found.unwrap(), Some(second));
        held.abort();
    }

    #[test]
    fn only_what_may_be_dialled_is_taken_from_a_node_s_book() {
        let rows = serde_json::json!([
            {"network": "ipv4", "address": "8.8.8.8", "port": 18353, "services": 2057},
            {"network": "ipv6", "address": "2001:4860:4860::8888", "port": 18353, "services": 9},
            {"network": "ipv4", "address": "9.9.9.9", "port": 18353},
            {"network": "ipv4", "address": "1.1.1.1", "port": 18353, "services": 9},
            {"network": "ipv6", "address": "::ffff:1.1.1.1", "port": 18353, "services": 2057},
            {"network": "ipv4", "address": "8.8.4.4", "port": 443},
            {"network": "ipv4", "address": "192.168.1.9", "port": 18353},
            {"network": "ipv4", "address": "127.0.0.1", "port": 18353},
            {"network": "ipv6", "address": "fd00::1", "port": 18353},
            {"network": "onion", "address": "hidden", "port": 18353},
        ]);
        let book = serde_json::from_str::<AddressBook>(&rows.to_string()).unwrap();
        let mut taken = dialable(book);
        taken.sort_unstable_by_key(|(endpoint, _)| *endpoint);
        let public = |ip: &str| Endpoint::from_ip(ip.parse().unwrap(), 18353).unwrap();
        let mut expected = [
            (public("8.8.8.8"), Transport::V2),
            (public("2001:4860:4860::8888"), Transport::V1),
            (public("9.9.9.9"), Transport::V1),
            // Named twice, once in each form: one endpoint, and V2 because one of them said so.
            (public("1.1.1.1"), Transport::V2),
        ];
        expected.sort_unstable_by_key(|(endpoint, _)| *endpoint);
        assert_eq!(taken, expected);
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
        // Three endpoints of one public resolver's range: one country, one network.
        let places = round.geography.unwrap().reached;
        assert_eq!(places.countries.values().sum::<u32>(), 3);
        assert_eq!((places.unknown_country, places.unknown_network), (0, 0));
        assert_eq!(places.networks.iter().map(|n| n.count).sum::<u32>(), 3);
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

    #[test]
    fn the_report_is_the_newest_round_in_full_and_each_round_as_a_point() {
        assert!(report(&[]).is_none());
        let older = counts(1_800_000_000, 2_187, &found());
        let mut newer = counts(1_800_021_600, 2_000, &found());
        newer.families.ipv6 = Family {
            measured: true,
            reached: 2,
            ..newer.families.ipv6
        };
        newer.reached = 5;
        let json = report(&[older, newer]).unwrap().unwrap();
        let report: serde_json::Value = serde_json::from_slice(&json).unwrap();

        assert_eq!(report["interval"], 21_600);
        assert_eq!(report["latest"]["started"], 1_800_021_600u64);
        assert_eq!(
            report["latest"]["families"]["ipv4"]["failed"]["connect_timeout"],
            7
        );
        assert_eq!(report["latest"]["versions"]["software"]["Other"], 1);
        // A family that was not dialled is null: nobody counted it, which is not a count of zero.
        assert_eq!(
            report["rounds"],
            serde_json::json!([
                {"started": 1_800_000_000u64, "seconds": 2_187, "complete": false, "reached": 3,
                 "v2": 2, "ipv4": 3, "ipv6": null, "onion": null},
                {"started": 1_800_021_600u64, "seconds": 2_000, "complete": false, "reached": 5,
                 "v2": 2, "ipv4": 3, "ipv6": 2, "onion": null},
            ])
        );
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
