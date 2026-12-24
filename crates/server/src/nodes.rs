//! Observations of the configured node's connections. Only counts reach disk by default.
mod daily;
pub(crate) mod network;
pub(crate) mod observatory;
mod payload;
pub(crate) mod reports;

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{RawQuery, Request, State};
use axum::http::StatusCode;
use axum::response::Response;
pub(super) use daily::key::SamplingFiles;
use engine::history::{DAY, MINUTE, unix_now};
use engine::peers::{self, Count};
use engine::store::{self, Gate};
use logging::events::{PeerSampleFailed, PeerSampleRecovered};
use node::rpc::{
    Error as RpcError,
    model::{PeerInfo, PeerSample},
};
use payload::Payload;
use serde::Serialize;

use crate::{NetworkContext, error::ApiError};

const PAGE: usize = 25;
const MAX_SESSIONS: usize = 1024;
const DEADLINE: u64 = 10;

#[derive(Default)]
pub(super) struct Snapshots {
    pages: Mutex<Vec<Payload>>,
    failures: Mutex<Failures>,
}

#[derive(Default)]
struct Failures {
    sampling: u32,
    revocation: u32,
}

impl Failures {
    fn record(&mut self, error: &str) -> u32 {
        // An RPC outage must never suppress the first warning that a reset could be lost.
        let n = if error == "sampling_revoke" {
            &mut self.revocation
        } else {
            &mut self.sampling
        };
        *n = n.saturating_add(1);
        *n
    }
}

impl Snapshots {
    pub(super) fn failed(&self, network: &'static str, error: &'static str) {
        let failures = self
            .failures
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .record(error);
        if failures.is_power_of_two() {
            logging::emit(&PeerSampleFailed {
                network,
                error,
                failures,
            });
        }
    }

    fn publish(&self, network: &'static str, pages: Vec<Payload>) {
        *self.pages.lock().unwrap_or_else(PoisonError::into_inner) = pages;
        let counts =
            std::mem::take(&mut *self.failures.lock().unwrap_or_else(PoisonError::into_inner));
        let failures = counts.sampling.saturating_add(counts.revocation);
        if failures > 0 {
            logging::emit(&PeerSampleRecovered { network, failures });
        }
    }
}

pub(super) async fn route(
    State(ctx): State<Arc<NetworkContext>>,
    RawQuery(query): RawQuery,
    request: Request,
) -> Result<Response, ApiError> {
    if !ctx.config.nodes {
        return Err(ApiError::NOT_FOUND);
    }
    let page = query
        .as_deref()
        .unwrap_or("page=1")
        .strip_prefix("page=")
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or(ApiError::bad_request("invalid page"))?;
    let index = usize::from(page)
        .checked_sub(1)
        .ok_or(ApiError::bad_request("invalid page"))?;
    let pages = ctx
        .nodes
        .pages
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if pages.is_empty() {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "peer observations unavailable",
        ));
    }
    // A refresh can shrink the directory while a reader is on its last page.
    let body = pages
        .get(index)
        .or_else(|| pages.last())
        .cloned()
        .ok_or(ApiError::INTERNAL)?;
    drop(pages);
    Ok(body.response(request.headers()))
}

#[derive(Serialize)]
struct Peer {
    network: &'static str,
    transport: &'static str,
    inbound: bool,
    client: &'static str,
    release: Option<String>,
    minutes: u64,
}

// User agents can contain contact details, comments and arbitrary markup.
fn software(agent: &str) -> (&'static str, Option<String>) {
    let Some((name, rest)) = agent.strip_prefix('/').and_then(|s| s.split_once(':')) else {
        return ("Unknown", None);
    };
    // btcd can advertise its wire library before the client.
    let (name, rest) = if name == "btcwire"
        && let Some((_, next)) = rest.split_once('/')
        && let Some(version) = next.strip_prefix("btcd:")
    {
        ("btcd", version)
    } else {
        (name, rest)
    };
    let client = match name {
        "Satoshi" if rest.contains("/Knots:") => "Bitcoin Knots",
        "Satoshi" => "Bitcoin Core",
        "Knots" => "Bitcoin Knots",
        "rbitcoin" => "rbitcoin",
        "btcd" => "btcd",
        _ => return ("Other", None),
    };
    let version = rest.split(['/', '(', '-']).next().unwrap_or_default();
    let valid = version.len() <= 11
        && version.split('.').count() <= 3
        && version.split('.').all(|part| {
            !part.is_empty() && part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit())
        });
    (client, valid.then(|| version.to_owned()))
}

fn software_label(client: &str, release: Option<&str>) -> String {
    match release {
        Some(v) => format!("{client} {v}"),
        None => client.to_owned(),
    }
}

// Keep reports bounded even if every endpoint claims a different version.
fn ranked_versions(counts: BTreeMap<String, usize>, limit: usize) -> BTreeMap<String, usize> {
    if counts.len() <= limit {
        return counts;
    }
    let mut ranked: Vec<_> = counts.into_iter().collect();
    ranked.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    let remaining = ranked.drain(limit..).map(|(_, n)| n).sum();
    ranked.push(("Remaining versions".into(), remaining));
    ranked.into_iter().collect()
}

fn session(p: PeerInfo, now: u64) -> Peer {
    let (client, release) = software(&p.subver);
    Peer {
        network: match p.network.as_str() {
            "ipv4" => "IPv4",
            "ipv6" => "IPv6",
            "onion" => "Tor",
            "i2p" => "I2P",
            "cjdns" => "CJDNS",
            _ => "Other",
        },
        transport: match p.transport_protocol_type.as_str() {
            "v1" => "v1",
            "v2" => "v2",
            _ => "Unknown",
        },
        client,
        release,
        inbound: p.inbound,
        minutes: now.saturating_sub(p.conntime) / MINUTE,
    }
}

#[derive(Serialize)]
struct Summary {
    time: u64,
    total: usize,
    clients: BTreeMap<&'static str, usize>,
    versions: BTreeMap<String, usize>,
    networks: BTreeMap<&'static str, usize>,
    v2: usize,
    ages: [usize; 6],
    history: Vec<Count>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observation: Option<daily::Report>,
}

#[derive(Serialize)]
struct Answer<'a> {
    summary: &'a serde_json::value::RawValue,
    page: usize,
    pages: usize,
    peers: &'a [Peer],
}

fn encode(
    time: u64,
    peers: &[Peer],
    history: Vec<Count>,
    observation: Option<daily::Report>,
) -> Result<Vec<Payload>, serde_json::Error> {
    let mut summary = Summary {
        time,
        total: peers.len(),
        clients: BTreeMap::new(),
        versions: BTreeMap::new(),
        networks: BTreeMap::new(),
        v2: 0,
        ages: [0; 6],
        history,
        observation,
    };
    let mut versions = BTreeMap::new();
    for p in peers {
        let label = software_label(p.client, p.release.as_deref());
        *versions.entry(label).or_insert(0usize) += 1;
        *summary.clients.entry(p.client).or_default() += 1;
        *summary.networks.entry(p.network).or_default() += 1;
        let band = [5, 30, 120, 720, 1440].partition_point(|&limit| p.minutes >= limit);
        if let Some(count) = summary.ages.get_mut(band) {
            *count += 1;
        }
        summary.v2 += usize::from(p.transport == "v2");
    }
    summary.versions = ranked_versions(versions, 6);
    let summary = serde_json::value::to_raw_value(&summary)?;
    let pages = peers.len().div_ceil(PAGE).max(1);
    (0..pages)
        .map(|index| {
            let peers = peers.get(index * PAGE..).unwrap_or_default();
            let peers = peers.get(..PAGE).unwrap_or(peers);
            let json = serde_json::to_vec(&Answer {
                summary: &summary,
                page: index + 1,
                pages,
                peers,
            })?;
            let mut page = Payload::plain(json.into());
            page.compress();
            Ok(page)
        })
        .collect()
}

fn outbound(row: &PeerSample) -> Result<Option<SocketAddr>, &'static str> {
    let p = &row.peer;
    if p.inbound || p.version == 0 || matches!(p.network.as_str(), "onion" | "cjdns" | "i2p") {
        return Ok(None);
    }
    let addr = row.addr.parse::<SocketAddr>().map_err(|_| "peer_address")?;
    if addr.port() == 0
        || row.addr.contains('%')
        || p.network != if addr.is_ipv4() { "ipv4" } else { "ipv6" }
    {
        return Err("peer_address");
    }
    Ok(Some(addr))
}

fn rpc_error(error: RpcError) -> &'static str {
    match error {
        RpcError::Busy => "rpc_busy",
        RpcError::Timeout => "rpc_timeout",
        RpcError::Decode(_) => "rpc_decode",
        RpcError::ResponseTooBig => "rpc_response_too_big",
        RpcError::Auth => "rpc_auth",
        RpcError::Rpc { .. } => "rpc_error",
        _ => "rpc_unavailable",
    }
}

async fn sample(
    ctx: &NetworkContext,
    store: &store::Store,
    window: &mut Option<daily::Window>,
    started: u64,
    generation: u64,
) -> Result<Vec<Payload>, &'static str> {
    if store.gate() != Gate::Open || store.generation() != generation {
        return Err("held");
    }
    let (rows, time) = if let Some(day) = window {
        let status = ctx.rpc.blockchain_info().await.map_err(rpc_error)?;
        if crate::health::other_chain(ctx.config.network, &status).is_some()
            || status.initialblockdownload
        {
            return Err("peer_syncing");
        }
        let samples = ctx.rpc.peer_samples().await.map_err(rpc_error)?;
        if samples.len() > MAX_SESSIONS {
            return Err("too_many_sessions");
        }
        let time = unix_now();
        if time / MINUTE != started / MINUTE || time < started || time - started >= DEADLINE {
            return Err("peer_late");
        }
        day.add(generation, time, &samples)?;
        (samples.into_iter().map(|row| row.peer).collect(), time)
    } else {
        let rows = ctx.rpc.peer_info().await.map_err(rpc_error)?;
        if rows.len() > MAX_SESSIONS {
            return Err("too_many_sessions");
        }
        (rows, unix_now())
    };
    let mut peers: Vec<_> = rows
        .into_iter()
        .filter(|p| p.version != 0)
        .map(|p| session(p, time))
        .collect();
    peers.sort_by_key(|p| std::cmp::Reverse(p.minutes));
    let inbound = peers.iter().filter(|p| p.inbound).count();
    let point = Count {
        time: i64::try_from(time).map_err(|_| "clock")?,
        inbound: inbound as i64,
        outbound: (peers.len() - inbound) as i64,
    };
    let history = save(store, generation, point, window.as_mut()).await?;
    let observation = window
        .as_ref()
        .map(|day| day.report(history.days, history.partial_days));
    tokio::task::spawn_blocking(move || encode(time, &peers, history.counts, observation))
        .await
        .map_err(|_| "encode")?
        .map_err(|_| "encode")
}

async fn save(
    store: &store::Store,
    generation: u64,
    point: Count,
    window: Option<&mut daily::Window>,
) -> Result<peers::History, &'static str> {
    let Some(day) = window else {
        return peers::observe(store, generation, point, None)
            .await
            .map_err(|e| e.label());
    };
    // A store hold can otherwise keep yesterday's addresses in memory indefinitely.
    let write = peers::observe(store, generation, point, Some(day.daily()));
    let history = tokio::time::timeout(Duration::from_secs(DEADLINE), write)
        .await
        .map_err(|_| "peer_late")?
        .map_err(|e| e.label())?;
    day.committed();
    Ok(history)
}

// A late reply may already have crossed the boundary. Recheck UTC after an early wake.
async fn next_interval(started: u64, interval: u64, mut clock: impl FnMut() -> u64) {
    loop {
        let now = clock();
        if now / interval != started / interval {
            return;
        }
        tokio::time::sleep(Duration::from_secs(interval - now % interval)).await;
    }
}

pub(super) async fn run(ctx: Arc<NetworkContext>) {
    let Some(table) = &ctx.blocks else { return };
    let network = ctx.config.network.name();
    let mut window = ctx.config.node_history.then(daily::Window::default);
    let observer = format!("{}:{}", ctx.config.rpc.host, ctx.config.rpc.port);
    loop {
        let now = unix_now();
        let generation = table.store.generation();
        if let Some(day) = &mut window {
            day.expire(generation, now);
        }
        if matches!(table.store.gate(), Gate::Held | Gate::Refused) {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        let prepared = match (&mut window, &ctx.sampling_files) {
            (Some(day), Some(files)) => day.prepare(&table.store, files, &observer, now).await,
            _ => Ok(()),
        };
        if prepared.is_ok() && table.store.gate() != Gate::Open {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        let started = unix_now();
        if started / DAY != now / DAY {
            continue;
        }
        let result = match prepared {
            Ok(()) => sample(&ctx, &table.store, &mut window, started, generation).await,
            Err(e) => Err(e),
        };
        match result {
            Ok(pages) => ctx.nodes.publish(network, pages),
            Err(error) => ctx.nodes.failed(network, error),
        }
        if window.is_some() {
            next_interval(started, MINUTE, unix_now).await;
        } else {
            tokio::time::sleep(Duration::from_secs(MINUTE)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    // These fixtures and their expected shapes are local to the tests.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn revocation_warnings_start_at_one_even_after_an_outage() {
        let mut failures = Failures::default();
        assert_eq!(failures.record("rpc_unavailable"), 1);
        assert_eq!(failures.record("rpc_unavailable"), 2);
        assert_eq!(failures.record("sampling_revoke"), 1);
        assert_eq!(failures.record("sampling_revoke"), 2);
        assert_eq!(failures.record("peer_late"), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn crossed_minute_is_due_now_and_early_wakes_recheck_the_clock() {
        let start = tokio::time::Instant::now();
        next_interval(59, MINUTE, || 60).await;
        assert_eq!(start.elapsed(), Duration::ZERO);
        let mut times = [60, 119, 120].into_iter();
        next_interval(60, MINUTE, || times.next().unwrap()).await;
        assert_eq!(start.elapsed(), Duration::from_secs(61));
    }

    #[tokio::test]
    async fn failed_final_write_retries_only_the_daily_totals_after_midnight() {
        use engine::history::DAY;
        let dir = std::env::temp_dir().join(format!("peer-retry-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let generation = store.generation();
        let mut window = daily::Window::default();
        for time in (DAY..2 * DAY).step_by(60) {
            window.add(generation, time, &[]).unwrap();
        }
        let point = |time: u64| Count {
            time: time as i64,
            inbound: 0,
            outbound: 0,
        };
        let day = window.daily().current;
        assert_eq!(day.minutes, 1440);
        store.write(|sql| {
            sql.prepare("CREATE TEMP TRIGGER fail_write BEFORE INSERT ON peer_counts BEGIN SELECT RAISE(ABORT, 'test'); END")?.execute([])?;
            Ok(())
        }).await.unwrap();
        let failed = save(
            &store,
            generation,
            point(2 * DAY - MINUTE),
            Some(&mut window),
        )
        .await;
        assert!(failed.is_err());
        store
            .write(|sql| {
                sql.prepare("DROP TRIGGER fail_write")?.execute([])?;
                Ok(())
            })
            .await
            .unwrap();
        window.add(generation, 2 * DAY, &[]).unwrap();
        assert_eq!(window.daily().pending, Some(day));
        let history = save(&store, generation, point(2 * DAY), Some(&mut window))
            .await
            .unwrap();
        assert_eq!(history.days, [day]);
        assert_eq!(history.counts.len(), 1);
        assert_eq!(window.daily().pending, None);
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_store_hold_cannot_block_daily_expiration() {
        let dir = std::env::temp_dir().join(format!("peer-hold-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let generation = store.generation();
        store.set_gate(Gate::Held);
        let point = Count {
            time: 0,
            inbound: 0,
            outbound: 0,
        };
        let result = tokio::time::timeout(
            Duration::from_secs(MINUTE),
            save(
                &store,
                generation,
                point,
                Some(&mut daily::Window::default()),
            ),
        )
        .await;
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
        assert!(matches!(result, Ok(Err("peer_late"))));
    }

    #[test]
    fn only_known_labels_and_numeric_releases_reach_the_directory() {
        let row = json!({"inbound": true, "version":70016, "addr":"private", "subver":"/Satoshi:29.1.0(private)/Knots:20260101/",
            "network":"onion","transport_protocol_type":"v2","conntime":150});
        let peers: Vec<_> = (0..26)
            .map(|_| session(serde_json::from_value(row.clone()).unwrap(), 300))
            .collect();
        let pages = encode(300, &peers, vec![], None).unwrap();
        let last: Value = serde_json::from_slice(&pages.last().unwrap().json).unwrap();
        assert_eq!(last["summary"]["clients"]["Bitcoin Knots"], 26);
        assert_eq!(last["summary"]["networks"]["Tor"], 26);
        assert_eq!(last["summary"]["versions"]["Bitcoin Knots 29.1.0"], 26);
        assert_eq!(last["pages"], 2);
        assert_eq!(last["summary"]["ages"], json!([26, 0, 0, 0, 0, 0]));
        assert_eq!(
            last["peers"],
            json!([{"inbound":true,"client":"Bitcoin Knots","release":"29.1.0","network":"Tor","minutes":2,"transport":"v2"}])
        );
        assert_eq!(software("/Satoshi:<script>/"), ("Bitcoin Core", None));
        assert_eq!(software("/private:1.0/"), ("Other", None));
        assert_eq!(
            software("/btcwire:0.5.0/btcd:0.24.2/"),
            ("btcd", Some("0.24.2".into()))
        );
        assert_eq!(software("/btcwire:0.5.0/private:1.0/"), ("Other", None));
        assert_eq!(encode(300, &[], vec![], None).unwrap().len(), 1);
    }
}
