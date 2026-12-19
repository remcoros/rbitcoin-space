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

use bip324::{
    CipherSession, FillBytes, GarbageResult, Handshake, InboundCipher, Initialized, OutboundCipher,
    PacketType, Role, VersionResult,
};
use bitcoin::consensus::{deserialize, serialize};
use bitcoin::hashes::{Hash, sha256d};
use bitcoin::p2p::address::{AddrV2, AddrV2Message, Address};
use bitcoin::p2p::message::{CommandString, NetworkMessage, RawNetworkMessage};
use bitcoin::p2p::message_network::VersionMessage;
use bitcoin::p2p::{Magic, ServiceFlags};
use bitcoin::secp256k1::Secp256k1;
use observer::{
    Chain, Dial, Ended, Endpoint, Failure, Family, Host, Limits, Round, Timing, Transport, crawl,
};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf, duplex,
};
use tokio::sync::Semaphore;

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
    /// Answers a V2 key with its own, then random bytes without end and never the marker.
    GarbageWithoutEnd,
    /// Sends its `version`, then messages of no use to anyone, as large as it is let: in V1 a few
    /// before it hangs up, in V2 without end.
    Floods,
}

/// Which transports a node accepts.
#[derive(Clone, Copy, PartialEq)]
enum Speaks {
    /// Hangs up on anything that does not open with the chain's magic.
    V1,
    /// Hangs up on a V1 hello, as rbitcoin does.
    V2,
    Both,
}

#[derive(Clone)]
struct Peer {
    kind: Kind,
    speaks: Speaks,
    agent: String,
    /// What it answers `getaddr` with, repeats and all.
    knows: Vec<Advert>,
}

#[derive(Clone)]
enum Advert {
    Endpoint(Endpoint),
    /// The same, advertised with the service bit that says it speaks V2.
    SpeaksV2(Endpoint),
    /// An address `addrv2` carries verbatim: one the crawl must refuse or cannot use.
    Raw(AddrV2, u16),
}

fn node(knows: &[Endpoint]) -> Peer {
    Peer {
        kind: Kind::Node { modern: true },
        speaks: Speaks::V1,
        agent: "/Satoshi:30.0.0/".into(),
        knows: knows.iter().copied().map(Advert::Endpoint).collect(),
    }
}

fn other(kind: Kind) -> Peer {
    Peer {
        kind,
        speaks: Speaks::V1,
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
    /// A limit on Tor connections that other crawls share, as a server's rounds share a client.
    shared: Option<&'static Semaphore>,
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
            shared: None,
            heard: Arc::default(),
        }
    }

    fn slots(mut self, ipv4: usize, ipv6: usize, onion: usize) -> Lab {
        self.slots = [ipv4, ipv6, onion];
        self
    }

    fn sharing(mut self, limit: &'static Semaphore) -> Lab {
        self.shared = Some(limit);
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

    fn shared(&self, family: Family) -> Option<&'static Semaphore> {
        self.shared.filter(|_| family == Family::OnionV3)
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
            Kind::OtherChain
            | Kind::NeverAcks
            | Kind::PingsAndNeverReads
            | Kind::GarbageWithoutEnd
            | Kind::Floods => true,
        };

        // The first four bytes tell a V1 hello, which opens with the magic, from a V2 key.
        let mut opening = [0u8; 4];
        let mut wire = if matches!(self.kind, Kind::OtherChain) {
            // A node of another chain drops a hello under the wrong magic, as ours would theirs;
            // it answers here so the crawl is what has to tell them apart.
            Wire::Plain(None)
        } else {
            stream.read_exact(&mut opening).await.ok()?;
            let v1 = opening == CHAIN.magic;
            if matches!(self.kind, Kind::GarbageWithoutEnd) {
                if v1 {
                    return Some(());
                }
                let mut rest = [0u8; 60];
                stream.read_exact(&mut rest).await.ok()?;
                stream.write_all(&[0x5a; 64]).await.ok()?;
                loop {
                    stream.write_all(&[0xa5; 512]).await.ok()?;
                }
            }
            match (v1, self.speaks) {
                (true, Speaks::V2) | (false, Speaks::V1) => return Some(()),
                (true, _) => Wire::Plain(Some(opening)),
                (false, _) => Wire::respond(&mut stream, opening).await?,
            }
        };

        let hear = |message: &NetworkMessage| {
            heard.lock().unwrap().push((me, message.cmd().to_owned()));
        };
        if !matches!(self.kind, Kind::OtherChain) {
            let NetworkMessage::Version(theirs) = wire.receive(&mut stream, magic).await? else {
                return None;
            };
            assert_eq!(theirs.services, ServiceFlags::NONE);
            assert!(!theirs.relay);
            hear(&NetworkMessage::Version(theirs));
        }
        let nowhere = Address::new(&SocketAddr::from(([0, 0, 0, 0], 0)), ServiceFlags::NONE);
        let mut services = ServiceFlags::NETWORK | ServiceFlags::WITNESS;
        if self.speaks != Speaks::V1 {
            services |= ServiceFlags::P2P_V2;
        }
        let mut version = VersionMessage::new(
            services,
            1_800_000_000,
            nowhere.clone(),
            nowhere,
            1,
            self.agent.clone(),
            250_000,
        );
        version.version = if modern { 70016 } else { 70015 };
        wire.send(&mut stream, magic, NetworkMessage::Version(version))
            .await?;
        if matches!(self.kind, Kind::OtherChain) {
            return Some(());
        }
        // What Bitcoin Core sends between its version and its verack.
        wire.send(&mut stream, magic, NetworkMessage::WtxidRelay)
            .await?;
        if modern {
            wire.send(&mut stream, magic, NetworkMessage::SendAddrV2)
                .await?;
        }
        if matches!(self.kind, Kind::Floods) {
            let v1 = matches!(wire, Wire::Plain(_));
            let flood = NetworkMessage::Unknown {
                command: CommandString::try_from_static("flood").unwrap(),
                payload: vec![0; FLOOD],
            };
            for sent in 0.. {
                if v1 && sent == FLOODS_IN_V1 {
                    return Some(());
                }
                wire.send(&mut stream, magic, flood.clone()).await?;
                // Written in full only if the crawl read it.
                heard.lock().unwrap().push((me, "flood".into()));
            }
        }
        if matches!(self.kind, Kind::NeverAcks) {
            let mut rest = Vec::new();
            stream.read_to_end(&mut rest).await.ok()?;
            return Some(());
        }
        wire.send(&mut stream, magic, NetworkMessage::Verack)
            .await?;
        if matches!(self.kind, Kind::PingsAndNeverReads) {
            loop {
                wire.send(&mut stream, magic, NetworkMessage::Ping(1))
                    .await?;
            }
        }
        wire.send(&mut stream, magic, NetworkMessage::SendHeaders)
            .await?;
        wire.send(&mut stream, magic, NetworkMessage::Ping(77))
            .await?;
        wire.send(&mut stream, magic, NetworkMessage::FeeFilter(1000))
            .await?;

        let mut asked_v2 = false;
        loop {
            let message = wire.receive(&mut stream, magic).await?;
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
                        wire.send(&mut stream, magic, message).await?;
                    }
                }
                _ => {}
            }
        }
    }
}

/// The size of one of a flooding peer's messages, and how many it sends in V1 before it hangs up:
/// most of what one endpoint may send in a round.
const FLOOD: usize = 900 << 10;
const FLOODS_IN_V1: usize = 4;

/// A lab peer's side of a connection: in the clear, or encrypted with the `bip324` crate's own
/// responder.
enum Wire {
    /// The four bytes already read from the stream, until the first message takes them back.
    Plain(Option<[u8; 4]>),
    Encrypted(Box<(InboundCipher, OutboundCipher)>),
}

/// The messages BIP 324 gives a one-byte name, of those the lab sends or reads.
const SHORT: [(u8, &str); 5] = [
    (1, "addr"),
    (5, "feefilter"),
    (18, "ping"),
    (19, "pong"),
    (28, "addrv2"),
];

/// Randomness for a lab peer's key: any bytes that make a valid key will do.
struct Fixed(u8);

impl FillBytes for Fixed {
    fn fill_bytes(&mut self, dest: &mut [u8; 32]) {
        self.0 = self.0.wrapping_add(1).max(1);
        *dest = [self.0; 32];
    }
}

impl Wire {
    /// The responder's half of the V2 key exchange, given the first four bytes of the crawl's
    /// key. It sends random bytes before its marker and a decoy before its first packet, as a
    /// peer may, so the crawl has to get past both.
    async fn respond(stream: &mut DuplexStream, opening: [u8; 4]) -> Option<Wire> {
        let mut theirs = [0u8; 64];
        theirs[..4].copy_from_slice(&opening);
        stream.read_exact(&mut theirs[4..]).await.ok()?;

        let secp = Secp256k1::new();
        let handshake = Handshake::<Initialized>::new_with_rng(
            CHAIN.magic,
            Role::Responder,
            &mut Fixed(40),
            &secp,
        )
        .unwrap();
        let garbage = [0x77u8; 300];
        let mut key = vec![0u8; Handshake::<Initialized>::send_key_len(Some(&garbage))];
        let handshake = handshake.send_key(Some(&garbage), &mut key).unwrap();
        stream.write_all(&key).await.ok()?;
        let handshake = handshake.receive_key(theirs).unwrap();
        let decoys: &[&[u8]] = &[&[1, 2, 3]];
        let mut version = vec![0u8; Handshake::send_version_len(Some(decoys))];
        let handshake = handshake.send_version(&mut version, Some(decoys)).unwrap();
        stream.write_all(&version).await.ok()?;

        // The crawl sends no random bytes: its marker comes first.
        let mut marker = [0u8; 16];
        stream.read_exact(&mut marker).await.ok()?;
        let GarbageResult::FoundGarbage { mut handshake, .. } =
            handshake.receive_garbage(&marker).unwrap()
        else {
            panic!("the crawl sent no marker");
        };
        let mut length = [0u8; 3];
        stream.read_exact(&mut length).await.ok()?;
        let mut packet = vec![0u8; handshake.decrypt_packet_len(length).unwrap()];
        stream.read_exact(&mut packet).await.ok()?;
        let VersionResult::Complete { cipher } = handshake.receive_version(&mut packet).unwrap()
        else {
            panic!("the crawl's first packet was a decoy");
        };
        let cipher: CipherSession = cipher;
        Some(Wire::Encrypted(Box::new(cipher.into_split())))
    }

    async fn send(
        &mut self,
        stream: &mut DuplexStream,
        magic: Magic,
        message: NetworkMessage,
    ) -> Option<()> {
        let framed = serialize(&RawNetworkMessage::new(magic, message.clone()));
        let Wire::Encrypted(ciphers) = self else {
            return stream.write_all(&framed).await.ok();
        };
        let command = message.cmd();
        let mut contents = match SHORT.iter().find(|(_, name)| *name == command) {
            Some((short, _)) => vec![*short],
            None => {
                let mut long = vec![0u8; 13];
                long[1..1 + command.len()].copy_from_slice(command.as_bytes());
                long
            }
        };
        contents.extend_from_slice(&framed[24..]);
        let mut packet = vec![0u8; OutboundCipher::encryption_buffer_len(contents.len())];
        ciphers
            .1
            .encrypt(&contents, &mut packet, PacketType::Genuine, None)
            .unwrap();
        stream.write_all(&packet).await.ok()
    }

    /// Reads one message with rust-bitcoin's decoder, which checks the magic and the checksum.
    async fn receive(&mut self, stream: &mut DuplexStream, magic: Magic) -> Option<NetworkMessage> {
        let bytes = match self {
            Wire::Plain(opening) => {
                let mut bytes = vec![0u8; 24];
                match opening.take() {
                    Some(opening) => {
                        bytes[..4].copy_from_slice(&opening);
                        stream.read_exact(&mut bytes[4..]).await.ok()?;
                    }
                    None => {
                        stream.read_exact(&mut bytes).await.ok()?;
                    }
                };
                let len = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
                bytes.resize(24 + len, 0);
                stream.read_exact(&mut bytes[24..]).await.ok()?;
                bytes
            }
            Wire::Encrypted(ciphers) => {
                let mut length = [0u8; 3];
                stream.read_exact(&mut length).await.ok()?;
                let mut packet = vec![0u8; ciphers.0.decrypt_packet_len(length)];
                stream.read_exact(&mut packet).await.ok()?;
                let mut plain = vec![0u8; InboundCipher::decryption_buffer_len(packet.len())];
                let kind = ciphers.0.decrypt(&packet, &mut plain, None);
                assert!(
                    matches!(kind, Ok(PacketType::Genuine)),
                    "the crawl's packet"
                );
                // Rebuilt as a V1 message, for the same decoder.
                let (command, payload) = match plain[1] {
                    0 => (plain[2..14].to_vec(), &plain[14..]),
                    short => {
                        let name = SHORT.iter().find(|(id, _)| *id == short).unwrap().1;
                        let mut command = name.as_bytes().to_vec();
                        command.resize(12, 0);
                        (command, &plain[2..])
                    }
                };
                let mut bytes = magic.to_bytes().to_vec();
                bytes.extend(command);
                bytes.extend((payload.len() as u32).to_le_bytes());
                bytes.extend(&sha256d::Hash::hash(payload).to_byte_array()[..4]);
                bytes.extend(payload);
                bytes
            }
        };
        let message: RawNetworkMessage =
            deserialize(&bytes).expect("the crawl sent a valid message");
        assert_eq!(*message.magic(), magic);
        Some(message.into_payload())
    }
}

fn addr_v2(advert: &Advert) -> AddrV2Message {
    let (addr, port) = match advert {
        Advert::Endpoint(endpoint) | Advert::SpeaksV2(endpoint) => (
            match endpoint.host() {
                Host::V4(ip) => AddrV2::Ipv4(ip),
                Host::V6(ip) => AddrV2::Ipv6(ip),
                Host::OnionV3(key) => AddrV2::TorV3(key),
            },
            endpoint.port(),
        ),
        Advert::Raw(addr, port) => (addr.clone(), *port),
    };
    let mut services = ServiceFlags::NETWORK;
    if matches!(advert, Advert::SpeaksV2(_)) {
        services |= ServiceFlags::P2P_V2;
    }
    AddrV2Message {
        time: 1_800_000_000,
        services,
        addr,
        port,
    }
}

/// The legacy message has room for an IP address only.
fn addr_v1(advert: &Advert) -> Option<(u32, Address)> {
    let socket = match advert {
        Advert::Endpoint(endpoint) | Advert::SpeaksV2(endpoint) => endpoint.socket()?,
        Advert::Raw(AddrV2::Ipv4(ip), port) => SocketAddr::new((*ip).into(), *port),
        Advert::Raw(..) => return None,
    };
    Some((1_800_000_000, Address::new(&socket, ServiceFlags::NETWORK)))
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
    let seeds = seeds.iter().map(|&seed| (seed, Transport::V1));
    let round = crawl(CHAIN, seeds, Arc::clone(&lab), &limits).await;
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
        speaks: Speaks::V1,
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
        speaks: Speaks::V1,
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
async fn a_limit_shared_with_other_crawls_is_taken_before_a_visit_is_counted_or_opened() {
    let limit: &'static Semaphore = Box::leak(Box::new(Semaphore::new(1)));
    let services = [onion(1), onion(2), onion(3)];
    // The seed tells of the Tor services first and an IPv4 node after them.
    let peers = || {
        let mut told = services.to_vec();
        told.push(v4(2));
        let mut peers = vec![(v4(1), node(&told)), (v4(2), node(&[]))];
        peers.extend(services.map(|service| (service, node(&[]))));
        peers
    };

    // Another crawl holds the only place for the whole round. No Tor service is dialled or
    // counted as tried, though the family has slots of its own, and IPv4 goes on beside it:
    // the node heard of with the services is reached while they wait.
    let held = limit.try_acquire().unwrap();
    let short = Limits {
        round: Duration::from_secs(60),
        ..limits()
    };
    let (round, lab) = run_with(Lab::new(peers()).sharing(limit), &[v4(1)], short).await;
    assert_eq!(round.ended, Ended::OutOfTime);
    assert_eq!(reached(&round), [v4(1), v4(2)].into());
    let tor = round.family(Family::OnionV3);
    assert!(tor.measured);
    assert_eq!((tor.known, tor.tried, tor.unfinished), (3, 0, 0));
    assert_eq!(lab.dialled(), [v4(1), v4(2)]);

    // With the place free the services are visited one at a time, beside the IPv4 node's one
    // visit, and the place is given back.
    drop(held);
    let (round, lab) = run(Lab::new(peers()).sharing(limit), &[v4(1)]).await;
    assert_eq!(round.ended, Ended::Complete);
    let tor = round.family(Family::OnionV3);
    assert_eq!((tor.tried, tor.reached), (3, 3));
    assert_eq!(lab.most_open.load(Ordering::SeqCst), 2);
    assert_eq!(limit.available_permits(), 1);

    // Without the shared limit all three are open together with it: the limit is what held them.
    let (_, lab) = run(Lab::new(peers()), &[v4(1)]).await;
    assert_eq!(lab.most_open.load(Ordering::SeqCst), 4);
}

#[tokio::test(start_paused = true)]
async fn a_shared_limit_with_no_place_costs_the_other_families_no_dials() {
    // Another crawl holds every place, so the Tor service waits for the whole round.
    let limit: &'static Semaphore = Box::leak(Box::new(Semaphore::new(0)));
    let nodes: Vec<_> = (2..=11).map(v4).collect();
    let mut told = vec![onion(1)];
    told.extend(&nodes);
    let mut peers = vec![(v4(1), node(&told)), (onion(1), node(&[]))];
    peers.extend(nodes.iter().map(|&e| (e, other(Kind::Down))));
    // Eleven IPv4 dials at two a second take five seconds. Were every other tick spent asking
    // for a place that is not there, they would take ten and the round would end before them.
    let limits = Limits {
        dials_per_second: 2,
        round: Duration::from_secs(7),
        timing: Timing {
            addresses: Duration::from_millis(100),
            ..Timing::default()
        },
        ..limits()
    };
    let (round, _) = run_with(Lab::new(peers).sharing(limit), &[v4(1)], limits).await;

    assert_eq!(round.ended, Ended::OutOfTime);
    let ipv4 = round.family(Family::Ipv4);
    assert_eq!((ipv4.tried, ipv4.unfinished), (11, 0));
    let tor = round.family(Family::OnionV3);
    assert_eq!((tor.known, tor.tried), (1, 0));
}

#[tokio::test(start_paused = true)]
async fn dials_are_spaced_by_the_rate() {
    let nodes: Vec<_> = (2..=11).map(v4).collect();
    let mut peers = vec![(v4(1), node(&nodes))];
    peers.extend(nodes.iter().map(|&e| (e, other(Kind::Down))));
    // The seed's visit ends at once, so the time that passes is the spacing of the dials and not
    // its wait for more addresses.
    let brief = Duration::from_millis(100);
    let limits = Limits {
        dials_per_second: 2,
        timing: Timing {
            addresses: brief,
            ..Timing::default()
        },
        ..limits()
    };
    let started = tokio::time::Instant::now();
    let (round, _) = run_with(Lab::new(peers), &[v4(1)], limits).await;

    assert_eq!(round.family(Family::Ipv4).tried, 11);
    // Eleven dials at two a second: the last starts five seconds after the first. The clock is
    // paused, so this is the spacing itself, not how fast the machine ran.
    assert!(started.elapsed() >= Duration::from_secs(5));
    assert!(started.elapsed() < Duration::from_secs(5) + 2 * brief);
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

fn speaking(speaks: Speaks, knows: &[Advert]) -> Peer {
    Peer {
        kind: Kind::Node { modern: true },
        speaks,
        agent: "/rbitcoin:0.10.1/".into(),
        knows: knows.to_vec(),
    }
}

fn dials(lab: &Lab, endpoint: Endpoint) -> usize {
    lab.dialled().iter().filter(|e| **e == endpoint).count()
}

#[tokio::test(start_paused = true)]
async fn a_node_that_speaks_only_v2_is_reached_on_a_second_connection() {
    // Nothing says v4(2) speaks V2: it hangs up on the V1 hello and is asked again in V2. What it
    // knows, sent encrypted, is learned like any other answer.
    let lab = Lab::new([
        (v4(1), node(&[v4(2)])),
        (v4(2), speaking(Speaks::V2, &[Advert::Endpoint(v4(3))])),
        (v4(3), node(&[])),
    ]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1), v4(2), v4(3)].into());
    let count = round.family(Family::Ipv4);
    assert_eq!((count.known, count.tried, count.reached), (3, 3, 3));
    assert_eq!(
        count.failed.total(),
        0,
        "the hang-up was not the visit's outcome"
    );
    assert_eq!(dials(&lab, v4(2)), 2);

    let sighting = round.reached.iter().find(|s| s.endpoint == v4(2)).unwrap();
    assert_eq!(sighting.transport, Transport::V2);
    assert_eq!(sighting.user_agent, "/rbitcoin:0.10.1/");
    assert_eq!(sighting.services & (1 << 11), 1 << 11);
    // The same exchange as in the clear, inside the encrypted link.
    assert_eq!(
        lab.heard(v4(2)),
        ["version", "sendaddrv2", "verack", "getaddr", "pong"]
    );
}

#[tokio::test(start_paused = true)]
async fn the_advertised_transport_is_tried_first() {
    let lab = Lab::new([
        (
            v4(1),
            speaking(
                Speaks::V1,
                &[
                    Advert::SpeaksV2(v4(2)),
                    Advert::SpeaksV2(v4(3)),
                    Advert::Endpoint(v4(4)),
                ],
            ),
        ),
        (v4(2), speaking(Speaks::Both, &[])),
        // Advertised as speaking V2 by a peer that was wrong, or lying.
        (v4(3), speaking(Speaks::V1, &[])),
        (v4(4), speaking(Speaks::Both, &[])),
    ]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(reached(&round), [v4(1), v4(2), v4(3), v4(4)].into());
    let transport = |e| {
        round
            .reached
            .iter()
            .find(|s| s.endpoint == e)
            .unwrap()
            .transport
    };
    assert_eq!((transport(v4(2)), dials(&lab, v4(2))), (Transport::V2, 1));
    assert_eq!((transport(v4(3)), dials(&lab, v4(3))), (Transport::V1, 2));
    // Without the advertisement a node that speaks both is spoken to in V1.
    assert_eq!((transport(v4(4)), dials(&lab, v4(4))), (Transport::V1, 1));
    let count = round.family(Family::Ipv4);
    assert_eq!((count.tried, count.reached), (4, 4));
}

#[tokio::test(start_paused = true)]
async fn a_seed_is_first_tried_on_the_transport_it_came_with() {
    let lab = Arc::new(Lab::new([
        (v4(1), speaking(Speaks::Both, &[])),
        (v4(2), speaking(Speaks::V2, &[])),
        // Named as speaking V2 by a source that was wrong.
        (v4(3), speaking(Speaks::V1, &[])),
        (v4(4), speaking(Speaks::Both, &[])),
    ]));
    let seeds = [
        (v4(1), Transport::V2),
        (v4(2), Transport::V2),
        (v4(3), Transport::V2),
        (v4(4), Transport::V1),
    ];
    let round = crawl(CHAIN, seeds, Arc::clone(&lab), &limits()).await;

    assert_eq!(reached(&round), [v4(1), v4(2), v4(3), v4(4)].into());
    let transport = |e| {
        round
            .reached
            .iter()
            .find(|s| s.endpoint == e)
            .unwrap()
            .transport
    };
    assert_eq!((transport(v4(1)), dials(&lab, v4(1))), (Transport::V2, 1));
    assert_eq!((transport(v4(2)), dials(&lab, v4(2))), (Transport::V2, 1));
    assert_eq!((transport(v4(3)), dials(&lab, v4(3))), (Transport::V1, 2));
    assert_eq!((transport(v4(4)), dials(&lab, v4(4))), (Transport::V1, 1));
    assert!(round.reached.iter().all(|s| s.seeded));
}

#[tokio::test(start_paused = true)]
async fn a_key_exchange_that_never_ends_is_given_up() {
    let lab = Lab::new([
        (v4(1), speaking(Speaks::V1, &[Advert::SpeaksV2(v4(2))])),
        (v4(2), other(Kind::GarbageWithoutEnd)),
    ]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1)].into());
    let count = round.family(Family::Ipv4);
    assert_eq!((count.tried, count.reached), (2, 1));
    // One endpoint, one failure, though it was asked both ways: the V1 answer is the one kept.
    assert_eq!(count.failed.total(), 1);
    assert_eq!(count.failed.closed, 1);
    assert_eq!(dials(&lab, v4(2)), 2);
    assert_eq!(lab.open.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn second_connections_wait_their_turn_at_the_rate() {
    // Ten nodes that hang up on V1: twenty connections, and one to the node that names them.
    let nodes: Vec<_> = (2..=11).map(v4).collect();
    let mut peers = vec![(v4(1), node(&nodes))];
    peers.extend(nodes.iter().map(|&e| (e, speaking(Speaks::V2, &[]))));
    // Visits that end at once, so the time that passes is the spacing of the dials and not the
    // wait for an answer.
    let brief = Duration::from_millis(100);
    let limits = Limits {
        dials_per_second: 2,
        timing: Timing {
            addresses: brief,
            ..Timing::default()
        },
        ..limits()
    };
    let started = tokio::time::Instant::now();
    let (round, lab) = run_with(Lab::new(peers), &[v4(1)], limits).await;

    let count = round.family(Family::Ipv4);
    assert_eq!((count.tried, count.reached), (11, 11));
    assert_eq!(lab.dialled().len(), 21);
    // Twenty-one dials at two a second: the last starts ten seconds after the first. Were the
    // second connections not spaced, eleven dials would take five.
    assert!(started.elapsed() >= Duration::from_secs(10));
    assert!(started.elapsed() < Duration::from_secs(10) + 2 * brief);
}

#[tokio::test(start_paused = true)]
async fn an_endpoint_gets_one_allowance_of_bytes_for_both_connections() {
    let floods = Peer {
        speaks: Speaks::Both,
        ..other(Kind::Floods)
    };
    let lab = Lab::new([(v4(1), node(&[v4(2)])), (v4(2), floods)]);
    let (round, lab) = run(lab, &[v4(1)]).await;

    assert_eq!(round.ended, Ended::Complete);
    assert_eq!(reached(&round), [v4(1)].into());
    let count = round.family(Family::Ipv4);
    assert_eq!((count.tried, count.failed.closed), (2, 1));
    assert_eq!(dials(&lab, v4(2)), 2);
    // Its first connection used most of the allowance, so the second, on V2, was dropped at
    // its first large message and not after as many again.
    let floods = lab.heard(v4(2)).iter().filter(|m| *m == "flood").count();
    assert_eq!(floods, FLOODS_IN_V1);
}

#[tokio::test(start_paused = true)]
async fn an_endpoint_waiting_for_its_second_connection_at_the_end_is_a_failure() {
    // One dial a second, and half a second after the seed's visit ends: time for the V1 hello
    // the node hangs up on, and none for the V2 one.
    let lab = Lab::new([
        (v4(1), node(&[v4(2), v4(3)])),
        (v4(2), speaking(Speaks::V2, &[])),
        (v4(3), other(Kind::Mute)),
    ])
    .slots(1, 0, 0);
    let limits = Limits {
        dials_per_second: 1,
        round: Timing::default().addresses + Duration::from_millis(500),
        ..limits()
    };
    let (round, _) = run_with(lab, &[v4(1)], limits).await;

    assert_eq!(round.ended, Ended::OutOfTime);
    let count = round.family(Family::Ipv4);
    assert_eq!(count.tried, 2);
    assert_eq!(
        count.tried,
        count.reached + count.failed.total() + count.unfinished
    );
    assert_eq!((count.reached, count.failed.closed), (1, 1));
}
