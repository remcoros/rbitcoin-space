//! Observations of the configured node's connections. Only counts reach disk.
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{RawQuery, State};
use axum::http::{StatusCode, header};
use engine::history::{MINUTE, unix_now};
use engine::peers::{self, Count};
use engine::store::{self, Gate};
use logging::events::{PeerSampleFailed, PeerSampleRecovered};
use node::rpc::{Error as RpcError, model::PeerInfo};
use serde::Serialize;

use crate::{NetworkContext, error::ApiError};

const PAGE: usize = 25;
const MAX_SESSIONS: usize = 1024;

#[derive(Default)]
pub(super) struct Snapshots(Mutex<Vec<Bytes>>);

pub(super) async fn route(
    State(ctx): State<Arc<NetworkContext>>,
    RawQuery(query): RawQuery,
) -> Result<([(header::HeaderName, &'static str); 2], Bytes), ApiError> {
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
    let pages = ctx.nodes.0.lock().unwrap_or_else(PoisonError::into_inner);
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
        .ok_or(ApiError::INTERNAL)?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.clone(),
    ))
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
}

#[derive(Serialize)]
struct Answer<'a> {
    summary: &'a Summary,
    page: usize,
    pages: usize,
    peers: &'a [Peer],
}

fn encode(time: u64, peers: &[Peer], history: Vec<Count>) -> Result<Vec<Bytes>, serde_json::Error> {
    let mut summary = Summary {
        time,
        total: peers.len(),
        clients: BTreeMap::new(),
        versions: BTreeMap::new(),
        networks: BTreeMap::new(),
        v2: 0,
        ages: [0; 6],
        history,
    };
    let mut versions = BTreeMap::new();
    for p in peers {
        let label = match &p.release {
            Some(v) => format!("{} {v}", p.client),
            None => p.client.to_owned(),
        };
        *versions.entry(label).or_insert(0usize) += 1;
        *summary.clients.entry(p.client).or_default() += 1;
        *summary.networks.entry(p.network).or_default() += 1;
        let band = [5, 30, 120, 720, 1440].partition_point(|&limit| p.minutes >= limit);
        if let Some(count) = summary.ages.get_mut(band) {
            *count += 1;
        }
        summary.v2 += usize::from(p.transport == "v2");
    }
    // Keep the overview bounded even if every session claims a different release.
    let mut ranked: Vec<_> = versions.into_iter().collect();
    ranked.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    for (i, (label, count)) in ranked.into_iter().enumerate() {
        let key = if i < 6 {
            label
        } else {
            "Remaining versions".to_owned()
        };
        *summary.versions.entry(key).or_default() += count;
    }
    let pages = peers.len().div_ceil(PAGE).max(1);
    (0..pages)
        .map(|index| {
            let peers = peers.get(index * PAGE..).unwrap_or_default();
            let peers = peers.get(..PAGE).unwrap_or(peers);
            serde_json::to_vec(&Answer {
                summary: &summary,
                page: index + 1,
                pages,
                peers,
            })
            .map(Bytes::from)
        })
        .collect()
}

async fn sample(ctx: &NetworkContext, store: &store::Store) -> Result<Vec<Bytes>, &'static str> {
    let generation = store.generation();
    if store.gate() != Gate::Open {
        return Err("held");
    }
    let rows = ctx.rpc.peer_info().await.map_err(|error| match error {
        RpcError::Busy => "rpc_busy",
        RpcError::Timeout => "rpc_timeout",
        RpcError::Decode(_) => "rpc_decode",
        RpcError::ResponseTooBig => "rpc_response_too_big",
        RpcError::Auth => "rpc_auth",
        RpcError::Rpc { .. } => "rpc_error",
        _ => "rpc_unavailable",
    })?;
    if rows.len() > MAX_SESSIONS {
        return Err("too_many_sessions");
    }
    let time = unix_now();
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
    let history = peers::observe(store, generation, point)
        .await
        .map_err(|e| e.label())?;
    encode(time, &peers, history).map_err(|_| "encode")
}

pub(super) async fn run(ctx: Arc<NetworkContext>) {
    let Some(table) = &ctx.blocks else { return };
    let network = ctx.config.network.name();
    let mut failures = 0u32;
    loop {
        if table.store.gate() != Gate::Open {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        match sample(&ctx, &table.store).await {
            Ok(pages) => {
                *ctx.nodes.0.lock().unwrap_or_else(PoisonError::into_inner) = pages;
                if failures > 0 {
                    logging::emit(&PeerSampleRecovered { network, failures });
                    failures = 0;
                }
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                if failures.is_power_of_two() {
                    logging::emit(&PeerSampleFailed {
                        network,
                        error,
                        failures,
                    });
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(MINUTE)).await;
    }
}

#[cfg(test)]
mod tests {
    // These fixtures and their expected shapes are local to the tests.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn only_known_labels_and_numeric_releases_reach_the_directory() {
        let row = json!({"inbound": true, "version":70016, "addr":"private", "subver":"/Satoshi:29.1.0(private)/Knots:20260101/",
            "network":"onion","transport_protocol_type":"v2","conntime":150});
        let peers: Vec<_> = (0..26)
            .map(|_| session(serde_json::from_value(row.clone()).unwrap(), 300))
            .collect();
        let pages = encode(300, &peers, vec![]).unwrap();
        let last: Value = serde_json::from_slice(pages.last().unwrap()).unwrap();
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
        assert_eq!(encode(300, &[], vec![]).unwrap().len(), 1);
    }
}
