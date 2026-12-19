//! One round against a real network, printed as totals. No address is printed or kept.
//!
//! ```text
//! cargo run --release -p observer --example crawl -- mainnet [minutes] [connections] [dials a second]
//! ```
//!
//! It connects out from this machine to every public IPv4 endpoint the chain's peers advertise,
//! one short handshake each. The defaults (10 minutes, 128 connections, 50 dials a second) stop
//! well short of a whole mainnet round.

#![allow(
    clippy::print_stdout,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use observer::{Chain, Family, Limits, Tcp, Timing, Transport, crawl, resolve};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let chain = match args.first().map(String::as_str) {
        Some("mainnet") => Chain::MAINNET,
        Some("signet") => Chain::SIGNET,
        Some("testnet4") => Chain::TESTNET4,
        _ => {
            panic!("usage: crawl mainnet|signet|testnet4 [minutes] [connections] [dials a second]")
        }
    };
    let number = |at: usize, default: u64| args.get(at).map_or(default, |n| n.parse().unwrap());
    let (minutes, connections, rate) = (number(1, 10), number(2, 128), number(3, 50));

    let seeds = resolve(&chain).await;
    println!(
        "{}: {} endpoints from {} DNS seeds",
        chain.name,
        seeds.len(),
        chain.dns_seeds.len()
    );
    let limits = Limits {
        max_candidates: 500_000,
        dials_per_second: rate as u32,
        round: Duration::from_secs(minutes * 60),
        timing: Timing::default(),
        user_agent: concat!("/rbitcoin.space-observer:", env!("CARGO_PKG_VERSION"), "/").into(),
    };
    let dial = Arc::new(Tcp {
        connect: Duration::from_secs(5),
        ipv4: connections as usize,
        ipv6: 0,
    });
    let started = std::time::Instant::now();
    let seeds = seeds.into_iter().map(|seed| (seed, Transport::V1));
    let round = crawl(chain, seeds, dial, &limits).await;

    println!(
        "ended {:?} after {:.0?}{}",
        round.ended,
        started.elapsed(),
        if round.truncated { ", truncated" } else { "" }
    );
    println!(
        "{:<8} {:>9} {:>8} {:>8} {:>8}",
        "family", "measured", "known", "tried", "reached"
    );
    for family in Family::ALL {
        let c = round.family(family);
        println!(
            "{:<8} {:>9} {:>8} {:>8} {:>8}",
            format!("{family:?}"),
            c.measured,
            c.known,
            c.tried,
            c.reached
        );
    }
    let f = round.family(Family::Ipv4).failed;
    println!(
        "IPv4 failures: {} connect timeout, {} unreachable, {} closed, {} silent, {} wrong network, {} malformed, {} local; {} unfinished",
        f.connect_timeout,
        f.unreachable,
        f.closed,
        f.silent,
        f.wrong_network,
        f.malformed,
        f.local,
        round.family(Family::Ipv4).unfinished
    );
    println!(
        "advertised and not used: {} on other networks, {} refused (repeats counted)",
        round.unsupported, round.refused
    );
    let seeded = round.reached.iter().filter(|s| s.seeded).count();
    println!(
        "reached: {} from the seeds, {} learned from peers",
        seeded,
        round.reached.len() - seeded
    );
    let advertise = round.reached.iter().filter(|s| s.services & (1 << 11) != 0);
    let spoke = round
        .reached
        .iter()
        .filter(|s| s.transport == Transport::V2);
    let (advertise, spoke) = (advertise.count(), spoke.count());
    println!(
        "advertise V2 transport: {advertise}; reached over V2: {spoke}, over V1: {}",
        round.reached.len() - spoke
    );

    // Grouped by the client's name alone: `/Satoshi:30.0.0/` and `/Satoshi:29.1.0/` are one row.
    let mut clients: HashMap<String, usize> = HashMap::new();
    for sighting in &round.reached {
        let name = sighting.user_agent.trim_start_matches('/');
        let name = name.split([':', '/', '(']).next().unwrap_or("");
        let shown: String = name
            .chars()
            .filter(|c| c.is_ascii_graphic())
            .take(24)
            .collect();
        *clients.entry(shown).or_default() += 1;
    }
    let mut clients: Vec<_> = clients.into_iter().collect();
    clients.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    for (name, count) in clients.iter().take(12) {
        println!("{count:>8}  {name}");
    }
}
