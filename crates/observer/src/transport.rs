//! How messages travel once a connection is open: in the clear (V1), or encrypted (V2, BIP 324).
//!
//! The encrypted transport hides the same messages from the network between us and the peer. It
//! proves nothing about who the peer is, and we send nothing secret: it is spoken because some
//! nodes accept nothing else. The cipher and its key exchange are the `bip324` crate's; the
//! reads, their sizes and their time limits are ours.

use std::sync::LazyLock;

use bip324::{
    FillBytes, GarbageResult, Handshake, InboundCipher, Initialized, OutboundCipher, PacketType,
    Role, VersionResult,
};
use bitcoin::secp256k1::{Secp256k1, VerifyOnly};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
};

use crate::Failure;
use crate::wire::{self, MAX_PAYLOAD, Message, WireError};

/// Shared verification context for BIP 324 ElligatorSwift key generation.
static SECP: LazyLock<Secp256k1<VerifyOnly>> = LazyLock::new(Secp256k1::verification_only);

/// A peer's public key in the encoding BIP 324 sends: 64 bytes that look like noise.
const KEY: usize = 64;
/// The marker that ends the random bytes a peer may send after its key.
const TERMINATOR: usize = 16;
/// The most random bytes a peer may send before that marker.
const MAX_GARBAGE: usize = 4095;
/// Decoy packets a peer may send before its real first packet.
const MAX_DECOYS: usize = 16;
/// The encrypted length of a packet, which comes first.
const LENGTH: usize = 3;
/// What a packet carries beside its contents: a header byte and the authentication tag.
const OVERHEAD: usize = 1 + 16;
/// The longest contents read: a message, with its command written out in full.
const MAX_CONTENTS: usize = MAX_PAYLOAD + 1 + 12;

/// The one-byte names BIP 324 gives the common messages, by number. A command we send or read
/// that is not here goes by its full name.
const SHORT: [&str; 29] = [
    "",
    "addr",
    "block",
    "blocktxn",
    "cmpctblock",
    "feefilter",
    "filteradd",
    "filterclear",
    "filterload",
    "getblocks",
    "getblocktxn",
    "getdata",
    "getheaders",
    "headers",
    "inv",
    "mempool",
    "merkleblock",
    "notfound",
    "ping",
    "pong",
    "sendcmpct",
    "tx",
    "getcfilters",
    "cfilter",
    "getcfheaders",
    "cfheaders",
    "getcfcheckpt",
    "cfcheckpt",
    "addrv2",
];

/// An open connection's framing.
pub(crate) enum Link {
    V1,
    V2(Box<Ciphers>),
}

pub(crate) struct Ciphers {
    inbound: InboundCipher,
    outbound: OutboundCipher,
}

impl Link {
    /// Exchanges keys with the peer and returns the encrypted link. Any failure here leaves it
    /// unknown whether the peer speaks V1 instead: the caller may try that on a new connection.
    pub(crate) async fn open_v2<S: AsyncBufRead + AsyncWrite + Unpin>(
        stream: &mut S,
        magic: [u8; 4],
        budget: &mut usize,
    ) -> Result<Link, Failure> {
        let mut random = Random::new()?;
        let handshake =
            Handshake::<Initialized>::new_with_rng(magic, Role::Initiator, &mut random, &SECP)
                .map_err(|_| Failure::Local)?;

        let mut ours = [0u8; KEY];
        let handshake = handshake
            .send_key(None, &mut ours)
            .map_err(|_| Failure::Local)?;
        write(stream, &ours).await?;

        let mut theirs = [0u8; KEY];
        read(stream, &mut theirs, budget).await?;
        // A reply that opens with the chain's magic is a V1 peer answering in V1.
        let handshake = handshake
            .receive_key(theirs)
            .map_err(|_| Failure::Malformed)?;

        // Our marker and our first, empty packet. We send no random bytes and no decoys: we have
        // nothing to hide but the fact of a handshake.
        let mut version = vec![0u8; Handshake::send_version_len(None)];
        let mut handshake = handshake
            .send_version(&mut version, None)
            .map_err(|_| Failure::Local)?;
        write(stream, &version).await?;

        // The peer's random bytes end at its marker. They are taken as they arrive, a chunk at a
        // time, and nothing past the marker leaves the caller's buffer.
        let mut garbage = Vec::with_capacity(TERMINATOR);
        let mut handshake = loop {
            let prev = garbage.len();
            let remaining = (MAX_GARBAGE + TERMINATOR).saturating_sub(prev);
            let allowed = remaining.min(*budget);
            if allowed == 0 {
                return Err(Failure::Malformed);
            }
            let available = stream.fill_buf().await.map_err(|_| Failure::Closed)?;
            if available.is_empty() {
                return Err(Failure::Closed);
            }
            let take = available.len().min(allowed);
            let Some(chunk) = available.get(..take) else {
                return Err(Failure::Local);
            };
            garbage.extend_from_slice(chunk);
            match handshake.receive_garbage(&garbage) {
                Ok(GarbageResult::FoundGarbage {
                    handshake,
                    consumed_bytes,
                }) => {
                    let used = consumed_bytes.saturating_sub(prev);
                    stream.consume(used);
                    *budget = budget.saturating_sub(used);
                    break handshake;
                }
                Ok(GarbageResult::NeedMoreData(again)) => {
                    stream.consume(take);
                    *budget -= take;
                    handshake = again;
                    if garbage.len() >= MAX_GARBAGE + TERMINATOR {
                        return Err(Failure::Malformed);
                    }
                }
                // No marker in all a peer may send before it. Those bytes were read and looked
                // at, so they count against the endpoint like any others.
                Err(_) => {
                    stream.consume(take);
                    *budget -= take;
                    return Err(Failure::Malformed);
                }
            }
        };

        // Decoys, then the peer's first real packet, which completes the exchange.
        for _ in 0..=MAX_DECOYS {
            let mut length = [0u8; LENGTH];
            read(stream, &mut length, budget).await?;
            let len = handshake
                .decrypt_packet_len(length)
                .map_err(|_| Failure::Malformed)?;
            if len > MAX_CONTENTS + OVERHEAD {
                return Err(Failure::Malformed);
            }
            let mut packet = vec![0u8; len];
            read(stream, &mut packet, budget).await?;
            match handshake.receive_version(&mut packet) {
                Ok(VersionResult::Complete { cipher }) => {
                    let (inbound, outbound) = cipher.into_split();
                    return Ok(Link::V2(Box::new(Ciphers { inbound, outbound })));
                }
                Ok(VersionResult::Decoy(again)) => handshake = again,
                Err(_) => return Err(Failure::Malformed),
            }
        }
        Err(Failure::Malformed)
    }

    /// Reads one message. `budget` is the bytes this session may still read, and is charged.
    pub(crate) async fn read<S: AsyncRead + Unpin>(
        &mut self,
        stream: &mut S,
        magic: [u8; 4],
        budget: &mut usize,
    ) -> Result<Message, WireError> {
        let Link::V2(ciphers) = self else {
            return wire::read(stream, magic, budget).await;
        };
        loop {
            let mut length = [0u8; LENGTH];
            read(stream, &mut length, budget).await?;
            let len = ciphers.inbound.decrypt_packet_len(length);
            if len > MAX_CONTENTS + OVERHEAD {
                return Err(WireError::Malformed);
            }
            let mut packet = vec![0u8; len];
            read(stream, &mut packet, budget).await?;
            let mut plain = vec![0u8; InboundCipher::decryption_buffer_len(len)];
            // The tag is checked here: a packet altered on the way ends the visit.
            match ciphers.inbound.decrypt(&packet, &mut plain, None) {
                Ok(PacketType::Genuine) => {}
                Ok(PacketType::Decoy) => continue,
                Err(_) => return Err(WireError::Malformed),
            }
            // The header byte, then the message's name (one byte, or a zero and twelve), then
            // its payload.
            let Some((&[_, name], rest)) = plain.split_first_chunk::<2>() else {
                return Ok(Message::Other);
            };
            let (command, payload) = if name == 0 {
                let Some((command, payload)) = rest.split_first_chunk::<12>() else {
                    return Err(WireError::Malformed);
                };
                (wire::command_name(command), payload)
            } else {
                let command = SHORT.get(usize::from(name)).copied().unwrap_or("");
                (command.as_bytes(), rest)
            };
            // The packet's limit allows for a name written out; a short one leaves no extra room.
            if payload.len() > MAX_PAYLOAD {
                return Err(WireError::Malformed);
            }
            let Some(parse) = wire::parser(command) else {
                return Ok(Message::Other);
            };
            return parse(payload).ok_or(WireError::Malformed);
        }
    }

    /// One message, framed for this link. Encrypted packets are numbered by the order they are
    /// framed in, so frames must be written in that order.
    pub(crate) fn frame(
        &mut self,
        magic: [u8; 4],
        command: &str,
        payload: &[u8],
    ) -> Result<Vec<u8>, Failure> {
        let Link::V2(ciphers) = self else {
            return Ok(wire::frame(magic, command, payload));
        };
        let mut contents = Vec::with_capacity(13 + payload.len());
        match SHORT.iter().position(|&short| short == command) {
            Some(short) if short > 0 => contents.push(u8::try_from(short).unwrap_or(0)),
            _ => {
                let mut name = [0u8; 12];
                for (to, from) in name.iter_mut().zip(command.bytes()) {
                    *to = from;
                }
                contents.push(0);
                contents.extend_from_slice(&name);
            }
        }
        contents.extend_from_slice(payload);
        let mut packet = vec![0u8; OutboundCipher::encryption_buffer_len(contents.len())];
        ciphers
            .outbound
            .encrypt(&contents, &mut packet, PacketType::Genuine, None)
            .map_err(|_| Failure::Local)?;
        Ok(packet)
    }
}

async fn write<S: AsyncWrite + Unpin>(stream: &mut S, bytes: &[u8]) -> Result<(), Failure> {
    stream.write_all(bytes).await.map_err(|_| Failure::Closed)?;
    stream.flush().await.map_err(|_| Failure::Closed)
}

/// Fills `into` from the stream, charging the session's budget.
async fn read<S: AsyncRead + Unpin>(
    stream: &mut S,
    into: &mut [u8],
    budget: &mut usize,
) -> Result<(), WireError> {
    if into.len() > *budget {
        return Err(WireError::Malformed);
    }
    *budget -= into.len();
    stream
        .read_exact(into)
        .await
        .map(|_| ())
        .map_err(|_| WireError::Closed)
}

/// The operating system's randomness, taken once: the handshake asks for two values of 32 bytes,
/// our key and the randomness of its encoding.
struct Random {
    bytes: [u8; 64],
    taken: usize,
}

impl Random {
    fn new() -> Result<Random, Failure> {
        let mut bytes = [0u8; 64];
        getrandom::getrandom(&mut bytes).map_err(|_| Failure::Local)?;
        Ok(Random { bytes, taken: 0 })
    }
}

impl FillBytes for Random {
    fn fill_bytes(&mut self, dest: &mut [u8; 32]) {
        // A third request has nothing fresh left to give. The handshake never makes one; if it
        // did, it would get the system's randomness again, or zeros, which it refuses as a key.
        match self.bytes.get(self.taken..self.taken + 32) {
            Some(fresh) => dest.copy_from_slice(fresh),
            None => {
                if getrandom::getrandom(dest).is_err() {
                    *dest = [0; 32];
                }
            }
        }
        self.taken += 32;
    }
}

#[cfg(test)]
mod tests {
    // Tests may panic: that is how they fail.
    #![allow(clippy::unwrap_used)]

    use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader, duplex};

    use super::*;

    #[tokio::test]
    async fn random_bytes_without_a_marker_are_counted_to_the_last() {
        let (ours, mut theirs) = duplex(1 << 16);
        let peer = tokio::spawn(async move {
            let mut key = [0u8; KEY];
            theirs.read_exact(&mut key).await.unwrap();
            theirs.write_all(&[0x42; KEY]).await.unwrap();
            // As many bytes as a peer may send before its marker, and no marker.
            theirs
                .write_all(&[0x77u8; MAX_GARBAGE + TERMINATOR])
                .await
                .unwrap();
            theirs
        });
        let mut budget = 10_000;
        // They arrive over many reads, the last of them a short one.
        let mut stream = BufReader::with_capacity(500, ours);
        let opened = Link::open_v2(&mut stream, *b"\xf9\xbe\xb4\xd9", &mut budget).await;
        assert_eq!(opened.err(), Some(Failure::Malformed));
        // What is left is what the second connection, on V1, may still read.
        assert_eq!(budget, 10_000 - KEY - MAX_GARBAGE - TERMINATOR);
        drop(peer.await.unwrap());
    }

    #[tokio::test]
    async fn a_marker_split_across_reads_is_found_and_only_what_was_used_is_counted() {
        let magic = *b"\xf9\xbe\xb4\xd9";
        let (ours, mut theirs) = duplex(1 << 16);
        let peer = tokio::spawn(async move {
            let mut key = [0u8; KEY];
            theirs.read_exact(&mut key).await.unwrap();
            let mut random = Random::new().unwrap();
            let handshake =
                Handshake::<Initialized>::new_with_rng(magic, Role::Responder, &mut random, &SECP)
                    .unwrap();
            // Its key, random bytes, its marker and its first packet, then bytes of a later one.
            let noise = [0x77u8; 300];
            let mut reply = vec![0u8; Handshake::<Initialized>::send_key_len(Some(&noise))];
            let handshake = handshake.send_key(Some(&noise), &mut reply).unwrap();
            let handshake = handshake.receive_key(key).unwrap();
            let mut version = vec![0u8; Handshake::send_version_len(None)];
            let _ = handshake.send_version(&mut version, None).unwrap();
            reply.extend_from_slice(&version);
            let exchange = reply.len();
            reply.extend_from_slice(&[0x55; 5]);
            theirs.write_all(&reply).await.unwrap();
            (theirs, exchange)
        });
        let mut budget = 10_000;
        // Seven bytes a read: the 16-byte marker cannot come in one.
        let mut stream = BufReader::with_capacity(7, ours);
        let opened = Link::open_v2(&mut stream, magic, &mut budget).await;
        assert!(matches!(opened, Ok(Link::V2(_))));
        let (mut theirs, exchange) = peer.await.unwrap();
        assert_eq!(budget, 10_000 - exchange);
        // What follows the exchange is still there to read, from its first byte.
        theirs.shutdown().await.unwrap();
        let mut after = Vec::new();
        stream.read_to_end(&mut after).await.unwrap();
        assert_eq!(after, [0x55; 5]);
    }
}
