//! The few messages a crawl writes and reads, and the legacy (V1) framing of them. The encrypted
//! framing is in `transport.rs`.
//!
//! Every byte read here was chosen by a stranger. A message is refused past [`MAX_PAYLOAD`], a
//! list past [`MAX_ADDRESSES`], and a session past the byte budget its caller gives; nothing is
//! indexed without a length check, and a message we have no use for is read and dropped unparsed.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use bitcoin::hashes::{Hash, sha256d};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::endpoint::Endpoint;

/// The protocol version we speak: the first with `sendaddrv2` (BIP 155), so peers may tell us of
/// Tor addresses.
pub const PROTOCOL_VERSION: i32 = 70016;
/// The protocol's own cap on one `addr` or `addrv2` message.
pub const MAX_ADDRESSES: usize = 1000;
/// The longest user agent a peer may report (BIP 14's limit, which Bitcoin Core also enforces).
pub const MAX_USER_AGENT: usize = 256;
/// The largest message read. A full `addrv2` is about half of this; nothing we ask for is larger.
pub(crate) const MAX_PAYLOAD: usize = 1 << 20;

const HEADER: usize = 24;
/// The longest address `addrv2` allows for any network.
const MAX_ADDRV2_ADDRESS: u64 = 512;

/// What a peer said of itself in its `version` message. All of it is the peer's own claim.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Version {
    pub version: i32,
    pub services: u64,
    pub user_agent: String,
    pub start_height: i32,
}

/// The addresses in one `addr` or `addrv2` message, sorted by what we can do with them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Addresses {
    pub endpoints: Vec<Learned>,
    /// On a network we have no family for (I2P, CJDNS, Tor v2, or one not yet invented).
    pub unsupported: u32,
    /// Not on the public internet, or on a reserved port: never dialled.
    pub refused: u32,
}

/// An address a peer advertised that we may visit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Learned {
    pub endpoint: Endpoint,
    /// Whether the advertisement says the node speaks the V2 transport (BIP 324's service bit).
    /// It is the advertiser's word: it decides which transport is tried first, nothing more.
    pub v2: bool,
}

/// The service bit of BIP 324.
pub(crate) const P2P_V2: u64 = 1 << 11;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Message {
    Version(Version),
    Verack,
    Addresses(Addresses),
    Ping(u64),
    /// Anything else. Its payload was read and dropped.
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WireError {
    /// The connection ended, or failed, before a whole message arrived.
    Closed,
    /// The message does not open with this chain's magic.
    WrongNetwork,
    /// Under our magic, but not a message the protocol allows: too large, a wrong checksum, a
    /// truncated or overlong field.
    Malformed,
}

/// Reads one message. `budget` is the bytes this session may still read, and is charged.
pub(crate) async fn read<R: AsyncRead + Unpin>(
    stream: &mut R,
    magic: [u8; 4],
    budget: &mut usize,
) -> Result<Message, WireError> {
    if *budget < HEADER {
        return Err(WireError::Malformed);
    }
    // The magic first and alone: another service's short greeting is told apart at once, without
    // waiting for the rest of a header it will never send.
    let mut theirs = [0u8; 4];
    stream
        .read_exact(&mut theirs)
        .await
        .map_err(|_| WireError::Closed)?;
    if theirs != magic {
        return Err(WireError::WrongNetwork);
    }
    let mut head = [0u8; HEADER - 4];
    stream
        .read_exact(&mut head)
        .await
        .map_err(|_| WireError::Closed)?;
    let mut fields = Fields(&head);
    let (Some(command), Some(len), Some(checksum)) =
        (fields.array::<12>(), fields.u32(), fields.array::<4>())
    else {
        return Err(WireError::Malformed);
    };
    let len = usize::try_from(len).map_err(|_| WireError::Malformed)?;
    if len > MAX_PAYLOAD || len + HEADER > *budget {
        return Err(WireError::Malformed);
    }
    *budget -= len + HEADER;
    let mut payload = vec![0u8; len];
    stream
        .read_exact(&mut payload)
        .await
        .map_err(|_| WireError::Closed)?;

    let Some(parse) = parser(command_name(&command)) else {
        return Ok(Message::Other);
    };
    if checksum_of(&payload) != checksum {
        return Err(WireError::Malformed);
    }
    parse(&payload).ok_or(WireError::Malformed)
}

/// Reads one message's payload; `None` when it is malformed.
pub(crate) type Parser = fn(&[u8]) -> Option<Message>;

/// How to read the payload of the message named `command`, if it is one we read.
pub(crate) fn parser(command: &[u8]) -> Option<Parser> {
    Some(match command {
        b"version" => |p| version(p).map(Message::Version),
        b"verack" => |_| Some(Message::Verack),
        b"addr" => |p| addr(p).map(Message::Addresses),
        b"addrv2" => |p| addrv2(p).map(Message::Addresses),
        b"ping" => |p| Some(Fields(p).u64().map_or(Message::Other, Message::Ping)),
        _ => return None,
    })
}

/// One whole message: its header, then `payload`.
pub(crate) fn frame(magic: [u8; 4], command: &str, payload: &[u8]) -> Vec<u8> {
    let mut name = [0u8; 12];
    for (to, from) in name.iter_mut().zip(command.bytes()) {
        *to = from;
    }
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&magic);
    out.extend_from_slice(&name);
    out.extend_from_slice(
        &u32::try_from(payload.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    out.extend_from_slice(&checksum_of(payload));
    out.extend_from_slice(payload);
    out
}

/// Our `version`: no services, no relay, no addresses of our own, height zero. We take part in
/// nothing but the handshake.
pub(crate) fn version_payload(now: i64, nonce: u64, user_agent: &str) -> Vec<u8> {
    // BIP 14's limit, and under 253 so the length is one byte.
    let agent = user_agent.as_bytes();
    let agent = agent.get(..agent.len().min(252)).unwrap_or(agent);
    let mut out = Vec::with_capacity(86 + agent.len());
    out.extend_from_slice(&PROTOCOL_VERSION.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&now.to_le_bytes());
    // Receiver and sender, each: services, an IPv6 address, a port. Peers ignore both.
    out.extend_from_slice(&[0u8; 52]);
    out.extend_from_slice(&nonce.to_le_bytes());
    out.push(u8::try_from(agent.len()).unwrap_or(0));
    out.extend_from_slice(agent);
    out.extend_from_slice(&0i32.to_le_bytes());
    out.push(0);
    out
}

fn checksum_of(payload: &[u8]) -> [u8; 4] {
    let hash = sha256d::Hash::hash(payload).to_byte_array();
    let [a, b, c, d, ..] = hash;
    [a, b, c, d]
}

pub(crate) fn command_name(command: &[u8; 12]) -> &[u8] {
    let end = command.iter().position(|&b| b == 0).unwrap_or(12);
    command.get(..end).unwrap_or(command)
}

fn version(payload: &[u8]) -> Option<Version> {
    let mut f = Fields(payload);
    let version = f.i32()?;
    let services = f.u64()?;
    // Timestamp, the receiver's address, the sender's address, the nonce.
    f.skip(8 + 26 + 26 + 8)?;
    let len = f.compact()?;
    if len > MAX_USER_AGENT as u64 {
        return None;
    }
    let agent = f.take(usize::try_from(len).ok()?)?;
    Some(Version {
        version,
        services,
        user_agent: text(agent),
        // Old peers stop before the height.
        start_height: f.i32().unwrap_or(0),
    })
}

/// A peer's text as a string of at most [`MAX_USER_AGENT`] bytes. Bytes that are not UTF-8 become
/// the replacement mark, which is three bytes for one, so the result is cut again.
fn text(bytes: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    let mut end = text.len().min(MAX_USER_AGENT);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text
}

fn addr(payload: &[u8]) -> Option<Addresses> {
    let mut f = Fields(payload);
    let count = f.compact()?;
    if count > MAX_ADDRESSES as u64 {
        return None;
    }
    // Room for what the message can hold, whatever count it claims.
    let room = usize::try_from(count).unwrap_or(0).min(payload.len() / 30);
    let mut out = Addresses {
        endpoints: Vec::with_capacity(room),
        ..Addresses::default()
    };
    for _ in 0..count {
        // When it was last seen is not used.
        f.skip(4)?;
        let v2 = f.u64()? & P2P_V2 != 0;
        let ip = Ipv6Addr::from(f.array::<16>()?);
        let port = f.u16_be()?;
        out.sort(Endpoint::from_ip(IpAddr::V6(ip), port), v2);
    }
    Some(out)
}

fn addrv2(payload: &[u8]) -> Option<Addresses> {
    let mut f = Fields(payload);
    let count = f.compact()?;
    if count > MAX_ADDRESSES as u64 {
        return None;
    }
    let room = usize::try_from(count).unwrap_or(0).min(payload.len() / 13);
    let mut out = Addresses {
        endpoints: Vec::with_capacity(room),
        ..Addresses::default()
    };
    for _ in 0..count {
        f.skip(4)?;
        let v2 = f.compact()? & P2P_V2 != 0;
        let network = f.u8()?;
        let len = f.compact()?;
        if len > MAX_ADDRV2_ADDRESS {
            return None;
        }
        let address = f.take(usize::try_from(len).ok()?)?;
        let port = f.u16_be()?;
        // BIP 155's network ids. A known network with the wrong length is malformed.
        match network {
            1 => {
                let ip = Ipv4Addr::from(*address.first_chunk::<4>().filter(|_| len == 4)?);
                out.sort(Endpoint::from_ip(IpAddr::V4(ip), port), v2);
            }
            2 => {
                let ip = Ipv6Addr::from(*address.first_chunk::<16>().filter(|_| len == 16)?);
                // An IPv4 address has its own id; wrapped in IPv6 here it is not allowed.
                let wrapped = ip.to_ipv4_mapped().is_some();
                let endpoint = (!wrapped).then(|| Endpoint::from_ip(IpAddr::V6(ip), port));
                out.sort(endpoint.flatten(), v2);
            }
            4 => {
                let key = *address.first_chunk::<32>().filter(|_| len == 32)?;
                out.sort(Endpoint::onion_v3(key, port), v2);
            }
            _ => out.unsupported += 1,
        }
    }
    Some(out)
}

impl Addresses {
    fn sort(&mut self, endpoint: Option<Endpoint>, v2: bool) {
        match endpoint {
            Some(endpoint) => self.endpoints.push(Learned { endpoint, v2 }),
            None => self.refused += 1,
        }
    }
}

/// A cursor over a payload. Every read is checked: past the end is `None`, never a panic.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.0.split_at_checked(n)?;
        self.0 = rest;
        Some(head)
    }

    fn skip(&mut self, n: usize) -> Option<()> {
        self.take(n).map(|_| ())
    }

    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.take(N)?.first_chunk::<N>().copied()
    }

    fn u8(&mut self) -> Option<u8> {
        self.array::<1>().map(|[b]| b)
    }

    fn u16_be(&mut self) -> Option<u16> {
        self.array().map(u16::from_be_bytes)
    }

    fn u32(&mut self) -> Option<u32> {
        self.array().map(u32::from_le_bytes)
    }

    fn i32(&mut self) -> Option<i32> {
        self.array().map(i32::from_le_bytes)
    }

    fn u64(&mut self) -> Option<u64> {
        self.array().map(u64::from_le_bytes)
    }

    /// Bitcoin's variable-length integer.
    fn compact(&mut self) -> Option<u64> {
        match self.u8()? {
            0xfd => self.array().map(|b| u64::from(u16::from_le_bytes(b))),
            0xfe => self.u32().map(u64::from),
            0xff => self.u64(),
            n => Some(u64::from(n)),
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]

    use std::net::SocketAddr;

    use bitcoin::consensus::{deserialize, serialize};
    use bitcoin::p2p::address::{AddrV2, AddrV2Message, Address};
    use bitcoin::p2p::message::{NetworkMessage, RawNetworkMessage};
    use bitcoin::p2p::message_network::VersionMessage;
    use bitcoin::p2p::{Magic, ServiceFlags};

    use super::*;

    const MAGIC: [u8; 4] = [0xf9, 0xbe, 0xb4, 0xd9];

    /// A message as rust-bitcoin writes it: a second implementation to read ours against.
    fn theirs(message: NetworkMessage) -> Vec<u8> {
        serialize(&RawNetworkMessage::new(Magic::from_bytes(MAGIC), message))
    }

    async fn parse(bytes: &[u8]) -> Result<Message, WireError> {
        let mut budget = usize::MAX;
        read(&mut &*bytes, MAGIC, &mut budget).await
    }

    fn their_version(agent: &str) -> NetworkMessage {
        let nowhere = Address::new(&SocketAddr::from(([0, 0, 0, 0], 0)), ServiceFlags::NONE);
        let mut version = VersionMessage::new(
            ServiceFlags::NETWORK | ServiceFlags::WITNESS | ServiceFlags::P2P_V2,
            1_800_000_000,
            nowhere.clone(),
            nowhere,
            7,
            agent.to_owned(),
            900_123,
        );
        version.version = 70016;
        NetworkMessage::Version(version)
    }

    #[tokio::test]
    async fn a_peers_version_is_read_as_rust_bitcoin_wrote_it() {
        let got = parse(&theirs(their_version("/Satoshi:30.0.0/"))).await;
        assert_eq!(
            got,
            Ok(Message::Version(Version {
                version: 70016,
                services: 0x809,
                user_agent: "/Satoshi:30.0.0/".into(),
                start_height: 900_123,
            }))
        );
    }

    #[test]
    fn our_version_is_one_rust_bitcoin_reads() {
        let bytes = frame(
            MAGIC,
            "version",
            &version_payload(1_800_000_000, 42, "/observer:1/"),
        );
        let message: RawNetworkMessage = deserialize(&bytes).unwrap();
        let NetworkMessage::Version(version) = message.payload() else {
            panic!("not a version: {message:?}");
        };
        assert_eq!(version.version, 70016);
        assert_eq!(version.services, ServiceFlags::NONE);
        assert_eq!(version.timestamp, 1_800_000_000);
        assert_eq!(version.nonce, 42);
        assert_eq!(version.user_agent, "/observer:1/");
        assert_eq!(version.start_height, 0);
        assert!(!version.relay);
        for (command, want) in [
            ("verack", NetworkMessage::Verack),
            ("getaddr", NetworkMessage::GetAddr),
            ("sendaddrv2", NetworkMessage::SendAddrV2),
        ] {
            let message: RawNetworkMessage = deserialize(&frame(MAGIC, command, &[])).unwrap();
            assert_eq!(message.payload(), &want);
        }
    }

    #[tokio::test]
    async fn addresses_are_sorted_into_dialable_unsupported_and_refused() {
        let v2 = |addr, port| AddrV2Message {
            time: 1,
            services: ServiceFlags::NETWORK,
            addr,
            port,
        };
        let message = NetworkMessage::AddrV2(vec![
            AddrV2Message {
                services: ServiceFlags::NETWORK | ServiceFlags::P2P_V2,
                ..v2(AddrV2::Ipv4("45.1.2.3".parse().unwrap()), 8333)
            },
            v2(AddrV2::Ipv6("2a01:4f8::9".parse().unwrap()), 8333),
            v2(AddrV2::TorV3([9; 32]), 8333),
            v2(AddrV2::I2p([1; 32]), 0),
            v2(AddrV2::Cjdns("fc00::1".parse().unwrap()), 8333),
            v2(AddrV2::Ipv4("192.168.1.9".parse().unwrap()), 8333),
            v2(AddrV2::Ipv4("45.1.2.3".parse().unwrap()), 22),
        ]);
        let Ok(Message::Addresses(got)) = parse(&theirs(message)).await else {
            panic!("not addresses");
        };
        let endpoints: Vec<_> = got.endpoints.iter().map(|l| l.endpoint).collect();
        assert_eq!(
            endpoints,
            [
                Endpoint::from_ip("45.1.2.3".parse().unwrap(), 8333).unwrap(),
                Endpoint::from_ip("2a01:4f8::9".parse().unwrap(), 8333).unwrap(),
                Endpoint::onion_v3([9; 32], 8333).unwrap(),
            ]
        );
        // The first says it speaks V2, the others do not.
        let hints: Vec<_> = got.endpoints.iter().map(|l| l.v2).collect();
        assert_eq!(hints, [true, false, false]);
        assert_eq!((got.unsupported, got.refused), (2, 2));

        let legacy = |ip: &str, port| {
            let socket = SocketAddr::new(ip.parse().unwrap(), port);
            (1, Address::new(&socket, ServiceFlags::NETWORK))
        };
        let message = NetworkMessage::Addr(vec![
            legacy("45.1.2.3", 8333),
            legacy("2a01:4f8::9", 18333),
            legacy("10.0.0.1", 8333),
        ]);
        let Ok(Message::Addresses(got)) = parse(&theirs(message)).await else {
            panic!("not addresses");
        };
        assert_eq!(got.endpoints.len(), 2);
        assert_eq!(got.endpoints[0].endpoint.family(), crate::Family::Ipv4);
        assert!(!got.endpoints[0].v2);
        assert_eq!((got.unsupported, got.refused), (0, 1));
    }

    #[tokio::test]
    async fn messages_we_have_no_use_for_are_skipped() {
        let mut bytes = theirs(NetworkMessage::FeeFilter(1000));
        bytes.extend(theirs(NetworkMessage::WtxidRelay));
        bytes.extend(theirs(NetworkMessage::Ping(5)));
        let mut stream = &*bytes;
        let mut budget = usize::MAX;
        assert_eq!(
            read(&mut stream, MAGIC, &mut budget).await,
            Ok(Message::Other)
        );
        assert_eq!(
            read(&mut stream, MAGIC, &mut budget).await,
            Ok(Message::Other)
        );
        assert_eq!(
            read(&mut stream, MAGIC, &mut budget).await,
            Ok(Message::Ping(5))
        );
        assert_eq!(
            read(&mut stream, MAGIC, &mut budget).await,
            Err(WireError::Closed)
        );
    }

    #[tokio::test]
    async fn what_the_protocol_does_not_allow_is_refused() {
        let good = theirs(their_version("/Satoshi:30.0.0/"));

        let mut other_chain = good.clone();
        other_chain[..4].copy_from_slice(&[0x0a, 0x03, 0xcf, 0x40]);
        assert_eq!(parse(&other_chain).await, Err(WireError::WrongNetwork));
        assert_eq!(
            parse(b"HTTP/1.1 400 Bad Request\r\nServer: nginx\r\n\r\n").await,
            Err(WireError::WrongNetwork)
        );
        // A greeting shorter than a header is still another service, not a closed connection.
        assert_eq!(parse(b"SSH-2.0-x\r\n").await, Err(WireError::WrongNetwork));

        let mut flipped = good.clone();
        *flipped.last_mut().unwrap() ^= 1;
        assert_eq!(parse(&flipped).await, Err(WireError::Malformed));

        let long = "x".repeat(MAX_USER_AGENT + 1);
        assert_eq!(
            parse(&theirs(their_version(&long))).await,
            Err(WireError::Malformed)
        );
        assert!(parse(&theirs(their_version(&long[1..]))).await.is_ok());

        // Bytes that are not UTF-8 grow when replaced: the text is still no longer than the cap.
        assert_eq!(text(&[0xff; MAX_USER_AGENT]).len(), 255);
        assert_eq!(text("é".repeat(128).as_bytes()).len(), MAX_USER_AGENT);

        // A length past the cap is refused from the header alone: the payload is never awaited.
        let mut huge = frame(MAGIC, "addr", &[]);
        huge[16..20].copy_from_slice(&(MAX_PAYLOAD as u32 + 1).to_le_bytes());
        assert_eq!(parse(&huge).await, Err(WireError::Malformed));

        // One address more than a message may carry, by its count alone.
        let mut payload = vec![0xfd, 0xe9, 0x03];
        payload.extend(vec![0u8; 30 * 1001]);
        assert_eq!(
            parse(&frame(MAGIC, "addr", &payload)).await,
            Err(WireError::Malformed)
        );

        // An IPv4 address of five bytes.
        let payload = [1, 0, 0, 0, 0, 0, 1, 5, 1, 2, 3, 4, 5, 0x20, 0x8d];
        assert_eq!(
            parse(&frame(MAGIC, "addrv2", &payload)).await,
            Err(WireError::Malformed)
        );
    }

    #[tokio::test]
    async fn a_session_reads_no_more_than_its_budget() {
        let bytes = theirs(NetworkMessage::Ping(5));
        let mut budget = bytes.len();
        assert_eq!(
            read(&mut &*bytes, MAGIC, &mut budget).await,
            Ok(Message::Ping(5))
        );
        assert_eq!(budget, 0);
        assert_eq!(
            read(&mut &*bytes, MAGIC, &mut budget).await,
            Err(WireError::Malformed)
        );
    }

    /// Every way to cut a message short, and every byte of it changed, is an error or another
    /// message: never a panic, and never a read past the end.
    #[tokio::test]
    async fn no_damaged_message_panics() {
        let v2 = AddrV2Message {
            time: 1,
            services: ServiceFlags::from(0xffff_ffff_ffff),
            addr: AddrV2::TorV3([9; 32]),
            port: 8333,
        };
        for message in [
            their_version("/Satoshi:30.0.0/"),
            NetworkMessage::AddrV2(vec![v2.clone(), v2]),
            NetworkMessage::Ping(1),
        ] {
            let whole = theirs(message);
            for cut in 0..whole.len() {
                assert_eq!(parse(&whole[..cut]).await, Err(WireError::Closed));
                // The same cut with the header's length made to agree: a short payload.
                if cut >= HEADER {
                    let payload = &whole[HEADER..cut];
                    let command = std::str::from_utf8(command_name(
                        whole[4..16].first_chunk::<12>().unwrap(),
                    ))
                    .unwrap();
                    let _ = parse(&frame(MAGIC, command, payload)).await;
                }
            }
            for at in HEADER..whole.len() {
                for bit in [0x01, 0x80, 0xff] {
                    let mut payload = whole[HEADER..].to_vec();
                    payload[at - HEADER] ^= bit;
                    let command = std::str::from_utf8(command_name(
                        whole[4..16].first_chunk::<12>().unwrap(),
                    ))
                    .unwrap();
                    let _ = parse(&frame(MAGIC, command, &payload)).await;
                }
            }
        }
    }
}
