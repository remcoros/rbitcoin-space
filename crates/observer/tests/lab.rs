//! A private Bitcoin network in memory, and what a round finds in it.
//!
//! Every peer here speaks through rust-bitcoin's message types, a second implementation of the
//! protocol, over an in-memory pipe: no socket is opened and nothing leaves the process. The
//! addresses are public ones only because the crawl dials nothing else; the lab's dialer maps
//! them to its own peers.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bitcoin::consensus::{deserialize, serialize};
use bitcoin::p2p::address::{AddrV2, AddrV2Message, Address};
use bitcoin::p2p::message::{NetworkMessage, RawNetworkMessage};
use bitcoin::p2p::message_network::VersionMessage;
use bitcoin::p2p::{Magic, ServiceFlags};
use observer::{
    Chain, Dial, Ended, Endpoint, Failure, Family, Host, Limits, Round, Timing, Transport, crawl,
};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf, duplex,
};

const CHAIN: Chain = Chain::SIGNET;

fn at(ip: &str, port: u16) -> Endpoint {
    Endpoint::from_ip(ip.parse().unwrap(), port).unwrap()
}

/// The lab's `n`th IPv4 listener, on the default port.
fn v4(n: u8) -> Endpoint {
    at(&format!("45.0.0.{n}"), CHAIN.default_port)
}

fn v6(n: u8) -> Endpoint {
    at(&format!("2a01:4f8::{n}"), CHAIN.default_port)
}

fn onion(n: u8) -> Endpoint {
    Endpoint::onion_v3([n; 32], CHAIN.default_port).unwrap()
}

#[derive(Clone)]
enum Kind {
    /// A node of this chain. `modern` ones speak BIP 155 and answer with `addrv2`.
    Node { modern: bool },
    /// A node of another chain: the same protocol under another magic.
    OtherChain,
    /// Something else listening on the port.
    WebServer,
    /// Accepts the connection and says nothing.
    Mute,
    /// Accepts the connection and closes it, as a node that speaks only V2 does to a V1 hello.
    HangsUp,
    /// Nothing listens.
    Down,
    /// Sends its version, then never acknowledges ours.
    NeverAcks,
    /// Finishes the handshake, then sends ping after ping and reads none of our answers.
    PingsAndNeverReads,
}

#[derive(Clone)]
struct Peer {
    kind: Kind,
    agent: String,
    /// What it answers `getaddr` with, repeats and all.
    knows: Vec<Advert>,
}

#[derive(Clone)]
enum Advert {
    Endpoint(Endpoint),
    /// An address `addrv2` carries verbatim: one the crawl must refuse or cannot use.
    Raw(AddrV2, u16),
}

fn node(knows: &[Endpoint]) -> Peer {
    Peer {
        kind: Kind::Node { modern: true },
        agent: "/Satoshi:30.0.0/".into(),
        knows: knows.iter().copied().map(Advert::Endpoint).collect(),
    }
}

fn other(kind: Kind) -> Peer {
    Peer {
        kind,
        agent: "/Satoshi:30.0.0/".into(),
        knows: Vec::new(),
    }
}

struct Lab {
    peers: HashMap<Endpoint, Peer>,
    slots: [usize; 3],
    dialled: Mutex<Vec<Endpoint>>,
    open: Arc<AtomicUsize>,
    most_open: AtomicUsize,
    /// What each peer was sent, by command, for the tests that check our side of the handshake.
    heard: Arc<Mutex<Vec<(Endpoint, String)>>>,
}

impl Lab {
    fn new(peers: impl IntoIterator<Item = (Endpoint, Peer)>) -> Lab {
        Lab {
            peers: peers.into_iter().collect(),
            slots: [8, 8, 8],
            dialled: Mutex::default(),
            open: Arc::default(),
            most_open: AtomicUsize::new(0),
            heard: Arc::default(),
        }
    }

    fn slots(mut self, ipv4: usize, ipv6: usize, onion: usize) -> Lab {
        self.slots = [ipv4, ipv6, onion];
        self
    }

    fn dialled(&self) -> Vec<Endpoint> {
        self.dialled.lock().unwrap().clone()
    }

    fn heard(&self, endpoint: Endpoint) -> Vec<String> {
        let heard = self.heard.lock().unwrap();
        heard
            .iter()
            .filter(|(to, _)| *to == endpoint)
            .map(|(_, command)| command.clone())
            .collect()
    }
}

impl Dial for Lab {
    type Stream = Counted;

    fn slots(&self, family: Family) -> usize {
        match family {
            Family::Ipv4 => self.slots[0],
            Family::Ipv6 => self.slots[1],
            Family::OnionV3 => self.slots[2],
        }
    }

    async fn dial(&self, endpoint: Endpoint) -> Result<Counted, Failure> {
        self.dialled.lock().unwrap().push(endpoint);
        let peer = match self.peers.get(&endpoint) {
            Some(peer) if !matches!(peer.kind, Kind::Down) => peer.clone(),
            _ => return Err(Failure::Unreachable),
        };
        let (ours, theirs) = duplex(1 << 16);
        let open = self.open.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_open.fetch_max(open, Ordering::SeqCst);
        let heard = Arc::clone(&self.heard);
        tokio::spawn(async move {
            let _ = peer.serve(theirs, endpoint, heard).await;
        });
        Ok(Counted(ours, Arc::clone(&self.open)))
    }
}

/// Our end of a lab connection. It leaves the lab's count of open connections when dropped.
struct Counted(DuplexStream, Arc<AtomicUsize>);

impl Drop for Counted {
    fn drop(&mut self) {
        self.1.fetch_sub(1, Ordering::SeqCst);
    }
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

type Heard = Arc<Mutex<Vec<(Endpoint, String)>>>;

impl Peer {
    async fn serve(self, mut stream: DuplexStream, me: Endpoint, heard: Heard) -> Option<()> {
        let magic = match self.kind {
            Kind::OtherChain => Magic::from_bytes(Chain::MAINNET.magic),
            _ => Magic::from_bytes(CHAIN.magic),
        };
        let modern = match self.kind {
            Kind::Node { modern } => modern,
            Kind::WebServer => {
                let mut request = [0u8; 24];
                stream.read_exact(&mut request).await.ok()?;
                stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                    .await
                    .ok()?;
                return Some(());
            }
            Kind::Mute => {
                // Holds the connection open until the crawl gives up.
                let mut rest = Vec::new();
                stream.read_to_end(&mut rest).await.ok()?;
                return Some(());
            }
            Kind::HangsUp | Kind::Down => return Some(()),
            Kind::OtherChain | Kind::NeverAcks | Kind::PingsAndNeverReads => true,
        };

        let hear = |message: &NetworkMessage| {
            heard.lock().unwrap().push((me, message.cmd().to_owned()));
        };
        // A node of another chain drops a hello under the wrong magic, as ours would theirs; it
        // answers here so the crawl is what has to tell them apart.
        if !matches!(self.kind, Kind::OtherChain) {
            let NetworkMessage::Version(theirs) = receive(&mut stream, magic).await? else {
                return None;
            };
            assert_eq!(theirs.services, ServiceFlags::NONE);
            assert!(!theirs.relay);
            hear(&NetworkMessage::Version(theirs));
        }
        let nowhere = Address::new(&SocketAddr::from(([0, 0, 0, 0], 0)), ServiceFlags::NONE);
        let mut version = VersionMessage::new(
            ServiceFlags::NETWORK | ServiceFlags::WITNESS,
            1_800_000_000,
            nowhere.clone(),
            nowhere,
            1,
            self.agent.clone(),
            250_000,
        );
        version.version = if modern { 70016 } else { 70015 };
        send(&mut stream, magic, NetworkMessage::Version(version)).await?;
        if matches!(self.kind, Kind::OtherChain) {
            return Some(());
        }
        // What Bitcoin Core sends between its version and its verack.
        send(&mut stream, magic, NetworkMessage::WtxidRelay).await?;
        if modern {
            send(&mut stream, magic, NetworkMessage::SendAddrV2).await?;
        }
        if matches!(self.kind, Kind::NeverAcks) {
            let mut rest = Vec::new();
            stream.read_to_end(&mut rest).await.ok()?;
            return Some(());
        }
        send(&mut stream, magic, NetworkMessage::Verack).await?;
        if matches!(self.kind, Kind::PingsAndNeverReads) {
            loop {
                send(&mut stream, magic, NetworkMessage::Ping(1)).await?;
            }
        }
        send(&mut stream, magic, NetworkMessage::SendHeaders).await?;
        send(&mut stream, magic, NetworkMessage::Ping(77)).await?;
        send(&mut stream, magic, NetworkMessage::FeeFilter(1000)).await?;

        let mut asked_v2 = false;
        loop {
            let message = receive(&mut stream, magic).await?;
            hear(&message);
            match message {
                NetworkMessage::SendAddrV2 => asked_v2 = true,
                NetworkMessage::GetAddr => {
                    // A node announces itself too: one address, before the answer.
                    // Then its answer, in messages of at most the protocol's thousand.
                    let own = [Advert::Endpoint(me)];
                    for batch in own.chunks(1).chain(self.knows.chunks(1000)) {
                        let message = if modern && asked_v2 {
                            NetworkMessage::AddrV2(batch.iter().map(addr_v2).collect())
                        } else {
                            NetworkMessage::Addr(batch.iter().filter_map(addr_v1).collect())
                        };
                        send(&mut stream, magic, message).await?;
                    }
                }
                _ => {}
            }
        }
    }
}

fn addr_v2(advert: &Advert) -> AddrV2Message {
    let (addr, port) = match advert {
        Advert::Endpoint(endpoint) => (
            match endpoint.host() {
                Host::V4(ip) => AddrV2::Ipv4(ip),
                Host::V6(ip) => AddrV2::Ipv6(ip),
                Host::OnionV3(key) => AddrV2::TorV3(key),
            },
            endpoint.port(),
        ),
        Advert::Raw(addr, port) => (addr.clone(), *port),
    };
    AddrV2Message {
        time: 1_800_000_000,
        services: ServiceFlags::NETWORK,
        addr,
        port,
    }
}

/// The legacy message has room for an IP address only.
fn addr_v1(advert: &Advert) -> Option<(u32, Address)> {
    let socket = match advert {
        Advert::Endpoint(endpoint) => endpoint.socket()?,
        Advert::Raw(AddrV2::Ipv4(ip), port) => SocketAddr::new((*ip).into(), *port),
        Advert::Raw(..) => return None,
    };
    Some((1_800_000_000, Address::new(&socket, ServiceFlags::NETWORK)))
}

async fn send(stream: &mut DuplexStream, magic: Magic, message: NetworkMessage) -> Option<()> {
    let bytes = serialize(&RawNetworkMessage::new(magic, message));
    stream.write_all(&bytes).await.ok()
}

/// Reads one message with rust-bitcoin's decoder, which checks the magic and the checksum.
async fn receive(stream: &mut DuplexStream, magic: Magic) -> Option<NetworkMessage> {
    let mut bytes = vec![0u8; 24];
    stream.read_exact(&mut bytes).await.ok()?;
    let len = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    bytes.resize(24 + len, 0);
    stream.read_exact(&mut bytes[24..]).await.ok()?;
    let message: RawNetworkMessage = deserialize(&bytes).expect("the crawl sent a valid message");
    assert_eq!(*message.magic(), magic);
    Some(message.into_payload())
}

fn limits() -> Limits {
    Limits {
        max_candidates: 10_000,
        dials_per_second: 1000,
        round: Duration::from_secs(3600),
        timing: Timing::default(),
        user_agent: "/lab:1/".into(),
    }
}

async fn run(lab: Lab, seeds: &[Endpoint]) -> (Round, Arc<Lab>) {
    run_with(lab, seeds, limits()).await
}

async fn run_with(lab: Lab, seeds: &[Endpoint], limits: Limits) -> (Round, Arc<Lab>) {
    let lab = Arc::new(lab);
    let round = crawl(CHAIN, seeds.iter().copied(), Arc::clone(&lab), &limits).await;
    (round, lab)
}

fn reached(round: &Round) -> BTreeSet<Endpoint> {
    let set: BTreeSet<_> = round.reached.iter().map(|s| s.endpoint).collect();
    assert_eq!(
        set.len(),
        round.reached.len(),
        "an endpoint was counted twice"
    );
    set
}

/// The time limits in these tests run on tokio's paused clock: a wait that would take seconds
/// takes none, and ends exactly when the code says.
#[tokio::test(start_paused = true)]
async fn a_round_finds_every_listener_from_one_seed() {
    // A chain of introductions with a loop in it: 1 → 2, 3 → 4 → 5 → 1, and 3 → 6.
    let lab = Lab::new([
        (v4(1), node(&[v4(2), v4(3)])),
        (v4(2), node(&[v4(1)])),
        (v4(3), node(&[v4(4), v4(6)])),
        (v4(4), node(&[v4(5), v4(3)])),
        (v4(5), node(&[v4(1)])),
        (v4(6), node(&[])),
    ]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert!(!round.truncated);
    assert_eq!(reached(&round), (1..=6).map(v4).collect());
    let count = round.family(Family::Ipv4);
    assert_eq!((count.known, count.tried, count.reached), (6, 6, 6));
    assert_eq!(count.failed.total(), 0);
    assert!(count.measured);

    // Each was visited once, although most were advertised several times.
    let mut dialled = lab.dialled();
    dialled.sort();
    assert_eq!(dialled, (1..=6).map(v4).collect::<Vec<_>>());

    let seeded: Vec<_> = round.reached.iter().filter(|s| s.seeded).collect();
    assert_eq!(seeded.len(), 1);
    assert_eq!(seeded[0].endpoint, v4(1));
    let sighting = &round.reached[0];
    assert_eq!(sighting.transport, Transport::V1);
    assert_eq!(sighting.protocol_version, 70016);
    assert_eq!(sighting.services, 0x9);
    assert_eq!(sighting.user_agent, "/Satoshi:30.0.0/");
}

#[tokio::test(start_paused = true)]
async fn our_side_of_the_handshake_is_what_a_node_expects() {
    let old = Peer {
        kind: Kind::Node { modern: false },
        agent: "/Satoshi:0.16.3/".into(),
        knows: vec![Advert::Endpoint(v4(3))],
    };
    let lab = Lab::new([(v4(1), node(&[v4(2)])), (v4(2), old), (v4(3), node(&[]))]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    // A modern peer is asked for addrv2 before the acknowledgement, and its ping is answered.
    assert_eq!(
        lab.heard(v4(1)),
        ["version", "sendaddrv2", "verack", "getaddr", "pong"]
    );
    // A peer from before BIP 155 is not sent a message it does not know, and its legacy answer
    // is read all the same.
    assert_eq!(lab.heard(v4(2)), ["version", "verack", "getaddr", "pong"]);
    assert_eq!(reached(&round), [v4(1), v4(2), v4(3)].into());
    let old = round.reached.iter().find(|s| s.endpoint == v4(2)).unwrap();
    assert_eq!(old.protocol_version, 70015);
    assert_eq!(old.user_agent, "/Satoshi:0.16.3/");
}

#[tokio::test(start_paused = true)]
async fn only_a_finished_bitcoin_handshake_on_this_chain_is_counted() {
    let everything: Vec<_> = (2..=8).map(v4).collect();
    let lab = Lab::new([
        (v4(1), node(&everything)),
        (v4(2), other(Kind::OtherChain)),
        (v4(3), other(Kind::WebServer)),
        (v4(4), other(Kind::Mute)),
        (v4(5), other(Kind::HangsUp)),
        (v4(6), other(Kind::Down)),
        (v4(7), other(Kind::NeverAcks)),
        // v4(8) was advertised and is not in the lab at all.
    ]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1)].into());
    let count = round.family(Family::Ipv4);
    assert_eq!((count.known, count.tried, count.reached), (8, 8, 1));
    assert_eq!(
        count.failed.wrong_network, 2,
        "another chain, and a web server"
    );
    assert_eq!(
        count.failed.silent, 2,
        "one mute, one that never acknowledged"
    );
    assert_eq!(count.failed.closed, 1);
    assert_eq!(count.failed.unreachable, 2);
    assert_eq!(count.failed.total(), 7);
    assert_eq!(
        lab.open.load(Ordering::SeqCst),
        0,
        "every connection was closed"
    );
}

#[tokio::test(start_paused = true)]
async fn an_endpoint_is_an_address_and_a_port_counted_once() {
    let second_port = at("45.0.0.2", 38334);
    // One peer repeats itself a hundred times; two peers name the same third.
    let mut repeats = vec![v4(2); 100];
    repeats.extend([second_port, v4(3)]);
    let lab = Lab::new([
        (v4(1), node(&repeats)),
        (v4(2), node(&[v4(3), v4(1), v4(2)])),
        (second_port, node(&[v4(3)])),
        (v4(3), node(&[])),
    ]);
    let (round, lab) = run(lab, &[v4(1), v4(1)]).await;

    assert_eq!(reached(&round), [v4(1), v4(2), second_port, v4(3)].into());
    assert_eq!(round.family(Family::Ipv4).known, 4);
    assert_eq!(lab.dialled().len(), 4);
}

#[tokio::test(start_paused = true)]
async fn addresses_that_are_not_public_are_never_dialled() {
    let hostile = Peer {
        kind: Kind::Node { modern: true },
        agent: "/Satoshi:30.0.0/".into(),
        knows: vec![
            Advert::Raw(AddrV2::Ipv4("192.168.1.1".parse().unwrap()), 8333),
            Advert::Raw(AddrV2::Ipv4("127.0.0.1".parse().unwrap()), 8332),
            Advert::Raw(AddrV2::Ipv4("169.254.169.254".parse().unwrap()), 8080),
            Advert::Raw(AddrV2::Ipv4("100.127.255.255".parse().unwrap()), 8332),
            Advert::Raw(AddrV2::Ipv6("fd7a:115c:a1e0::1".parse().unwrap()), 8333),
            Advert::Raw(AddrV2::Ipv6("::1".parse().unwrap()), 8333),
            Advert::Raw(AddrV2::Ipv4("45.0.0.9".parse().unwrap()), 22),
            Advert::Raw(AddrV2::I2p([3; 32]), 0),
            Advert::Raw(AddrV2::Cjdns("fc00::7".parse().unwrap()), 8333),
            Advert::Endpoint(v4(2)),
        ],
    };
    let lab = Lab::new([(v4(1), hostile), (v4(2), node(&[]))]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    let mut dialled = lab.dialled();
    dialled.sort();
    assert_eq!(dialled, [v4(1), v4(2)]);
    assert_eq!(round.refused, 7);
    assert_eq!(round.unsupported, 2);
    assert_eq!(round.family(Family::Ipv4).known, 2);
    assert_eq!(round.family(Family::Ipv6).known, 0);
}

#[tokio::test(start_paused = true)]
async fn a_family_the_dialer_cannot_reach_is_counted_and_not_tried() {
    let lab = Lab::new([
        (v4(1), node(&[v4(2), v6(1), v6(2), onion(1)])),
        (v4(2), node(&[v6(1), onion(1), onion(2), onion(3)])),
        (v6(1), node(&[])),
        (onion(1), node(&[])),
    ])
    .slots(8, 0, 0);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1), v4(2)].into());
    let (v6s, onions) = (round.family(Family::Ipv6), round.family(Family::OnionV3));
    assert!(!v6s.measured && !onions.measured);
    assert_eq!((v6s.known, v6s.tried, v6s.failed.total()), (2, 0, 0));
    assert_eq!((onions.known, onions.tried), (3, 0));
    assert!(lab.dialled().iter().all(|e| e.family() == Family::Ipv4));
}

#[tokio::test(start_paused = true)]
async fn every_family_is_measured_when_the_dialer_reaches_it() {
    let lab = Lab::new([
        (v4(1), node(&[v6(1), onion(1)])),
        (v6(1), node(&[onion(2)])),
        (onion(1), node(&[v4(2)])),
        (onion(2), node(&[])),
        (v4(2), node(&[])),
    ]);
    let (round, _) = run(lab, &[v4(1)]).await;

    assert_eq!(
        reached(&round),
        [v4(1), v4(2), v6(1), onion(1), onion(2)].into()
    );
    for (family, want) in [(Family::Ipv4, 2), (Family::Ipv6, 1), (Family::OnionV3, 2)] {
        let count = round.family(family);
        assert_eq!(
            (count.known, count.tried, count.reached),
            (want, want, want)
        );
    }
}

#[tokio::test(start_paused = true)]
async fn no_more_connections_are_open_than_the_dialer_allows() {
    // Thirty mute listeners hold their connections for the whole handshake limit.
    let mutes: Vec<_> = (2..=31).map(v4).collect();
    let mut peers = vec![(v4(1), node(&mutes))];
    peers.extend(mutes.iter().map(|&e| (e, other(Kind::Mute))));
    let (round, lab) = run(Lab::new(peers).slots(4, 0, 0), &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(round.family(Family::Ipv4).failed.silent, 30);
    assert_eq!(lab.most_open.load(Ordering::SeqCst), 4);
}

#[tokio::test(start_paused = true)]
async fn a_round_hears_of_no_more_endpoints_than_its_limit() {
    // One peer advertises two thousand addresses, none of which exists.
    let flood: Vec<_> = (0..2000u16)
        .map(|n| at(&format!("46.0.{}.{}", n / 250, n % 250 + 1), 8333))
        .collect();
    let lab = Lab::new([(v4(1), node(&flood))]);
    let limits = Limits {
        max_candidates: 50,
        ..limits()
    };
    let (round, lab) = run_with(lab, &[v4(1)], limits).await;

    assert!(round.truncated);
    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(round.family(Family::Ipv4).known, 50);
    assert_eq!(lab.dialled().len(), 50);
    assert_eq!(reached(&round), [v4(1)].into());
}

#[tokio::test(start_paused = true)]
async fn a_peer_gives_no_more_addresses_than_two_full_messages() {
    // Five full messages of a thousand: the visit stops listening after two.
    let flood: Vec<_> = (0..5000u16)
        .map(|n| at(&format!("46.0.{}.{}", n / 250, n % 250 + 1), 8333))
        .collect();
    let lab = Lab::new([(v4(1), node(&flood))]);
    let (round, _) = run(lab, &[v4(1)]).await;

    assert_eq!(observer::MAX_LEARNED, 2000);
    // Its own address, which opens its answer, is one of the two thousand.
    assert_eq!(round.family(Family::Ipv4).known, 2000);
    assert!(!round.truncated);
}

#[tokio::test(start_paused = true)]
async fn a_round_out_of_time_says_so_and_keeps_what_it_found() {
    let mutes: Vec<_> = (3..=40).map(v4).collect();
    let mut peers = vec![(v4(1), node(&[v4(2)])), (v4(2), node(&mutes))];
    peers.extend(mutes.iter().map(|&e| (e, other(Kind::Mute))));
    let limits = Limits {
        // Enough for the two nodes; the mutes, two at a time for ten seconds each, need minutes.
        round: Duration::from_secs(45),
        ..limits()
    };
    let (round, lab) = run_with(Lab::new(peers).slots(2, 0, 0), &[v4(1)], limits).await;

    assert_eq!(round.ended, Ended::OutOfTime);
    assert_eq!(reached(&round), [v4(1), v4(2)].into());
    let count = round.family(Family::Ipv4);
    assert_eq!(count.known, 40);
    assert!(count.tried < count.known);
    // The two visits open at the end were tried, and are neither reached nor failed.
    assert_eq!(count.unfinished, 2);
    assert_eq!(
        count.tried,
        count.reached + count.failed.total() + count.unfinished
    );
    assert_eq!(lab.dialled().len() as u64, count.tried);
    // Returning dropped the visits still open.
    tokio::task::yield_now().await;
    assert_eq!(lab.open.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn dials_are_spaced_by_the_rate() {
    let nodes: Vec<_> = (2..=11).map(v4).collect();
    let mut peers = vec![(v4(1), node(&nodes))];
    peers.extend(nodes.iter().map(|&e| (e, other(Kind::Down))));
    let limits = Limits {
        dials_per_second: 2,
        ..limits()
    };
    let started = tokio::time::Instant::now();
    let (round, _) = run_with(Lab::new(peers), &[v4(1)], limits).await;

    assert_eq!(round.family(Family::Ipv4).tried, 11);
    // Eleven dials at two a second: the last starts five seconds after the first. The clock is
    // paused, so this is the spacing itself, not how fast the machine ran.
    assert!(started.elapsed() >= Duration::from_secs(5));
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_pings_and_never_reads_is_let_go_in_time() {
    let lab = Lab::new([
        (v4(1), node(&[v4(2), v4(3)])),
        (v4(2), other(Kind::PingsAndNeverReads)),
        (v4(3), node(&[])),
    ])
    .slots(1, 0, 0);
    let started = tokio::time::Instant::now();
    let (round, lab) = run(lab, &[v4(1)]).await;

    // It finished the handshake, so it is reached; what it did after cost one visit's time, not
    // the round's hour, and the endpoint queued behind it on the only slot was still visited.
    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1), v4(2), v4(3)].into());
    assert_eq!(lab.open.load(Ordering::SeqCst), 0);
    let whole_round = limits().round;
    assert!(started.elapsed() >= Timing::default().addresses);
    assert_ne!(tokio::time::Instant::now(), started + whole_round);
}

#[tokio::test(start_paused = true)]
async fn families_share_the_dials_when_every_visit_is_slow() {
    // Four hundred mute listeners in each of two families, and time for a fraction of them.
    let mutes: Vec<_> = (0..400u16)
        .flat_map(|n| {
            [
                at(&format!("45.1.{}.{}", n / 200, n % 200 + 1), 8333),
                at(&format!("2a01:4f8::{:x}", n + 1), 8333),
            ]
        })
        .collect();
    let lab = Lab::new(mutes.iter().map(|&e| (e, other(Kind::Mute)))).slots(400, 400, 0);
    let limits = Limits {
        dials_per_second: 10,
        round: Duration::from_secs(45),
        ..limits()
    };
    let (round, _) = run_with(lab, &mutes, limits).await;

    assert_eq!(round.ended, Ended::OutOfTime);
    let (v4s, v6s) = (round.family(Family::Ipv4), round.family(Family::Ipv6));
    assert!(v4s.tried + v6s.tried >= 400, "the dials were made");
    assert!(
        v4s.tried.abs_diff(v6s.tried) <= 1,
        "{} and {}",
        v4s.tried,
        v6s.tried
    );
}

#[tokio::test(start_paused = true)]
async fn a_round_tries_few_ports_of_one_address() {
    // A peer names two hundred ports of a node's address, and only then the port it listens on.
    let mut ports: Vec<_> = (0..200).map(|n| at("46.0.0.1", 2000 + n)).collect();
    let real = at("46.0.0.1", CHAIN.default_port);
    ports.push(real);
    let lab = Lab::new([(v4(1), node(&ports)), (real, node(&[]))]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    let max = u64::from(observer::MAX_PORTS);
    let there = lab.dialled().iter().filter(|e| **e != v4(1)).count() as u64;
    assert_eq!(there, max + 1, "eight of the ports, and the default");
    assert_eq!(round.refused, 200 - max);
    assert_eq!(round.family(Family::Ipv4).known, 2 + max);
    // The node was not hidden behind the ports named before it.
    assert_eq!(reached(&round), [v4(1), real].into());
}
