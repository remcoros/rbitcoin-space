//! One visit to one endpoint: the Bitcoin handshake, then the addresses the peer knows.

use std::hash::{BuildHasher, RandomState};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::time::{Instant, timeout, timeout_at};

use crate::chain::Chain;
use crate::endpoint::Endpoint;
use crate::wire::{self, MAX_ADDRESSES, Message, WireError};
use crate::{Failure, Transport};

/// Addresses kept from one peer. A peer answers `getaddr` with one message of at most
/// [`MAX_ADDRESSES`]; twice that leaves room for one that splits its answer, and no more.
pub const MAX_LEARNED: usize = 2 * MAX_ADDRESSES;
/// An answer to `getaddr` is longer than this. A shorter `addr` is a peer announcing itself.
const AN_ANSWER: usize = 10;
/// Bytes read from one peer: a handshake and two full address messages fit several times over.
const BUDGET: usize = 4 << 20;
/// Messages a peer may send between its `version` and its `verack`.
const MAX_BEFORE_VERACK: usize = 16;

/// How long each part of a visit may take.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    /// From the connection opening to the peer's `verack`.
    pub handshake: Duration,
    /// From our `getaddr` to the end of the visit, answer or none, whatever the peer does.
    pub addresses: Duration,
    /// After an answer arrives, how long to wait for the rest of it.
    pub settle: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            handshake: Duration::from_secs(10),
            addresses: Duration::from_secs(8),
            settle: Duration::from_secs(1),
        }
    }
}

/// A completed handshake: what the peer reported of itself, and the addresses it gave.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Observed {
    pub transport: Transport,
    pub protocol_version: i32,
    pub services: u64,
    pub user_agent: String,
    pub learned: Vec<Endpoint>,
    pub unsupported: u64,
    pub refused: u64,
}

/// Completes the handshake over `stream` and asks for addresses. A peer counts as reached once
/// it has sent its `version` under this chain's magic and acknowledged ours; what happens after
/// (no addresses, a dropped connection) only decides how much we learn from it.
pub(crate) async fn observe<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    chain: &Chain,
    user_agent: &str,
    timing: &Timing,
) -> Result<Observed, Failure> {
    let mut budget = BUDGET;
    let version = timeout(
        timing.handshake,
        handshake(&mut stream, chain, user_agent, &mut budget),
    )
    .await
    .map_err(|_| Failure::Silent)??;
    let mut observed = Observed {
        transport: Transport::V1,
        protocol_version: version.version,
        services: version.services,
        user_agent: version.user_agent,
        learned: Vec::new(),
        unsupported: 0,
        refused: 0,
    };
    // The limit is on the whole exchange, our writes included: a peer that pings and never reads
    // would otherwise hold a write, and with it the visit, for as long as it liked.
    let _ = timeout(
        timing.addresses,
        addresses(&mut stream, chain, timing, &mut budget, &mut observed),
    )
    .await;
    // Dropping the stream closes it; nothing more is awaited from the peer.
    Ok(observed)
}

async fn handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    chain: &Chain,
    user_agent: &str,
    budget: &mut usize,
) -> Result<wire::Version, Failure> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0));
    // Only to tell our own connection from another: any unpredictable number will do.
    let nonce = RandomState::new().hash_one(now);
    let ours = wire::frame(
        chain.magic,
        "version",
        &wire::version_payload(now, nonce, user_agent),
    );
    send(stream, &ours).await?;
    let Message::Version(version) = wire::read(stream, chain.magic, budget).await? else {
        return Err(Failure::Malformed);
    };
    // Asked before the acknowledgement, as BIP 155 requires, and only of a peer that knows it.
    // The two go out as one write, so the second does not wait on the first's acknowledgement.
    let mut reply = Vec::new();
    if version.version >= wire::PROTOCOL_VERSION {
        reply.extend(wire::frame(chain.magic, "sendaddrv2", &[]));
    }
    reply.extend(wire::frame(chain.magic, "verack", &[]));
    send(stream, &reply).await?;
    for _ in 0..MAX_BEFORE_VERACK {
        if wire::read(stream, chain.magic, budget).await? == Message::Verack {
            return Ok(version);
        }
    }
    Err(Failure::Malformed)
}

/// Asks for addresses and reads until the answer is in or the peer misbehaves. The caller bounds
/// its time. Nothing here fails the visit: the peer was already reached.
async fn addresses<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    chain: &Chain,
    timing: &Timing,
    budget: &mut usize,
    observed: &mut Observed,
) {
    if send(stream, &wire::frame(chain.magic, "getaddr", &[]))
        .await
        .is_err()
    {
        return;
    }
    // Set once an answer has arrived: how long the rest of it is waited for.
    let mut settle = None;
    while observed.learned.len() < MAX_LEARNED {
        let message = wire::read(stream, chain.magic, budget);
        let message = match settle {
            Some(deadline) => timeout_at(deadline, message).await,
            None => Ok(message.await),
        };
        match message {
            Ok(Ok(Message::Addresses(list))) => {
                let count =
                    list.endpoints.len() + list.unsupported as usize + list.refused as usize;
                let room = MAX_LEARNED - observed.learned.len();
                observed
                    .learned
                    .extend(list.endpoints.into_iter().take(room));
                observed.unsupported += u64::from(list.unsupported);
                observed.refused += u64::from(list.refused);
                // A wait too long to be a time at all is no wait: the caller's limit still holds.
                if count > AN_ANSWER && settle.is_none() {
                    settle = Instant::now().checked_add(timing.settle);
                }
            }
            // A peer drops a connection that leaves its pings unanswered.
            Ok(Ok(Message::Ping(nonce))) => {
                let pong = wire::frame(chain.magic, "pong", &nonce.to_le_bytes());
                if send(stream, &pong).await.is_err() {
                    return;
                }
            }
            Ok(Ok(_)) => {}
            Ok(Err(_)) | Err(_) => return,
        }
    }
}

async fn send<S: AsyncWrite + Unpin>(stream: &mut S, bytes: &[u8]) -> Result<(), Failure> {
    stream.write_all(bytes).await.map_err(|_| Failure::Closed)?;
    stream.flush().await.map_err(|_| Failure::Closed)
}

impl From<WireError> for Failure {
    fn from(error: WireError) -> Failure {
        match error {
            WireError::Closed => Failure::Closed,
            WireError::WrongNetwork => Failure::WrongNetwork,
            WireError::Malformed => Failure::Malformed,
        }
    }
}
