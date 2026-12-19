//! How a crawl opens a connection.

use std::future::Future;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Semaphore, SemaphorePermit};
use tokio::time::{Instant, timeout, timeout_at};

use crate::Failure;
use crate::endpoint::{Endpoint, Family, Host};
use crate::onion;

/// A reserved slot for one visit in a shared limit (and, for a Tor pool, which client it
/// belongs to). Kept until the visit ends; dropping it returns the slot.
pub struct Place {
    _permit: Option<SemaphorePermit<'static>>,
    tor: Option<(Arc<Clients>, usize)>,
    /// Whether this is the one visit a failing Tor client is tried with.
    trial: bool,
}

impl Place {
    fn none() -> Self {
        Self {
            _permit: None,
            tor: None,
            trial: false,
        }
    }

    fn from_permit(permit: SemaphorePermit<'static>) -> Self {
        Self {
            _permit: Some(permit),
            tor: None,
            trial: false,
        }
    }

    fn tor_index(&self) -> Option<usize> {
        self.tor.as_ref().map(|(_, idx)| *idx)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if let Some((clients, at)) = self.tor.take() {
            let mut state = clients.state();
            if let Some(health) = state.health.get_mut(at) {
                health.busy = health.busy.saturating_sub(1);
                if self.trial {
                    health.on_trial = false;
                }
            }
        }
    }
}

/// Opens connections for a crawl, and says how many of each family it will hold open at once.
pub trait Dial: Send + Sync + 'static {
    type Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static;

    /// Connections of `family` open at once. Zero means this dialer cannot reach the family: its
    /// endpoints are counted as known and never tried.
    fn slots(&self, family: Family) -> usize;

    /// One limit on `family`'s open connections that this dialer shares with other crawls,
    /// beside its own slots, for a dialer whose limits are no more than that: `try_place` takes
    /// a visit's place in it.
    fn shared(&self, _family: Family) -> Option<&'static Semaphore> {
        None
    }

    /// A visit's place in the limits `family` shares with other crawls, as a server's rounds
    /// share its Tor clients. It is taken before the visit is counted or its connection
    /// opened, and kept until the visit ends. `None` when there is no place now.
    fn try_place(&self, family: Family) -> Option<Place> {
        match self.shared(family) {
            Some(limit) => limit.try_acquire().ok().map(Place::from_permit),
            None => Some(Place::none()),
        }
    }

    /// Opens a connection to `endpoint`, within a time limit of the dialer's own.
    fn dial(
        &self,
        endpoint: Endpoint,
    ) -> impl Future<Output = Result<Self::Stream, Failure>> + Send;

    /// Opens a connection using the `place` reserved by [`Dial::try_place`].
    fn dial_placed(
        &self,
        endpoint: Endpoint,
        _place: Option<&Place>,
    ) -> impl Future<Output = Result<Self::Stream, Failure>> + Send {
        self.dial(endpoint)
    }
}

/// Plain TCP for IPv4 and IPv6, and one or more Tor clients' SOCKS ports for Tor services where
/// configured. An IP address is never dialled through Tor, and a Tor service never without it.
#[derive(Clone, Debug)]
pub struct Tcp {
    pub connect: Duration,
    pub ipv4: usize,
    /// Zero on a host with no IPv6 route: IPv6 is then reported as unmeasured, not as failures.
    pub ipv6: usize,
    /// `None` where no Tor client is at hand: Tor services are then known and never tried.
    pub tor: Option<Tor>,
}

/// One Tor client's SOCKS port and the limit shared across every crawl that uses it.
#[derive(Clone, Copy, Debug)]
pub struct TorProxy {
    /// The client's SOCKS port. It is the operator's own, never an address a peer gave.
    pub addr: SocketAddr,
    /// The limit on connections through this client over every crawl that uses it.
    pub shared: Option<&'static Semaphore>,
}

/// The Tor clients of a pool, and how each is doing.
#[derive(Debug)]
struct Clients {
    proxies: Box<[TorProxy]>,
    /// Read and changed in one step, so a visit is placed on what is true of every client at
    /// that moment. Never held across a connection.
    state: Mutex<State>,
}

#[derive(Debug)]
struct State {
    /// One for each of `proxies`, in their order.
    health: Vec<Health>,
    /// Which client is first among equals for the next visit.
    turn: usize,
}

#[derive(Clone, Copy, Debug, Default)]
struct Health {
    /// This crawl's visits open through the client.
    busy: usize,
    /// Visits through it in a row that failed on our side.
    failed: usize,
    /// While it fails, when it may next be tried: milliseconds after `Tor::made`.
    rests_until: u64,
    /// Whether the one visit it is tried with is still open.
    on_trial: bool,
}

/// Failures on our side in a row after which a Tor client is taken to be failing.
const FAILING: usize = 3;
/// How long a failing client rests after a visit fails, before it is tried again: milliseconds.
const REST: u64 = 30_000;

impl Clients {
    fn new(proxies: Vec<TorProxy>) -> Clients {
        Clients {
            state: Mutex::new(State {
                health: vec![Health::default(); proxies.len()],
                turn: 0,
            }),
            proxies: proxies.into_boxed_slice(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Each change under the lock is whole, so a state left by a panic is still right.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// How a visit through the client at `at` ended: `ours` when the failure was on our side,
    /// which is the client's or this host's and says nothing of the service.
    fn heard(&self, at: usize, ours: bool, now: u64) {
        let mut state = self.state();
        let Some(health) = state.health.get_mut(at) else {
            return;
        };
        if ours {
            health.failed = health.failed.saturating_add(1);
            // Never brought forward: two visits' ends may be told out of their order.
            health.rests_until = health.rests_until.max(now.saturating_add(REST));
        } else {
            health.failed = 0;
        }
    }
}

/// One or more Tor clients to reach Tor services through. A copy is the same clients: their
/// slots are counted over every copy.
#[derive(Clone, Debug)]
pub struct Tor {
    clients: Arc<Clients>,
    /// Connections through each client at once. Each costs the client circuits to build.
    pub slots: usize,
    /// How long Tor has to reach a service: finding it and meeting it takes several relays'
    /// time, so this is longer than a TCP connection's.
    pub connect: Duration,
    /// When this was made: what the clients' rests are counted from.
    made: Instant,
}

impl Dial for Tcp {
    type Stream = TcpStream;

    fn slots(&self, family: Family) -> usize {
        match family {
            Family::Ipv4 => self.ipv4,
            Family::Ipv6 => self.ipv6,
            Family::OnionV3 => self
                .tor
                .as_ref()
                .map_or(0, |tor| tor.slots.saturating_mul(tor.clients.proxies.len())),
        }
    }

    fn try_place(&self, family: Family) -> Option<Place> {
        if family != Family::OnionV3 {
            return Some(Place::none());
        }
        self.tor.as_ref()?.place()
    }

    async fn dial(&self, endpoint: Endpoint) -> Result<TcpStream, Failure> {
        self.dial_placed(endpoint, None).await
    }

    async fn dial_placed(
        &self,
        endpoint: Endpoint,
        place: Option<&Place>,
    ) -> Result<TcpStream, Failure> {
        let socket = match endpoint.host() {
            Host::OnionV3(key) => {
                let Some(tor) = &self.tor else {
                    return Err(Failure::Local);
                };
                let at = place.and_then(Place::tor_index).unwrap_or(0);
                let proxy = tor.clients.proxies.get(at).ok_or(Failure::Local)?;
                let stream =
                    through(proxy.addr, tor.connect, &onion::name(&key), endpoint.port()).await;
                tor.clients
                    .heard(at, matches!(stream, Err(Failure::Local)), tor.now());
                return stream;
            }
            Host::V4(_) | Host::V6(_) => endpoint.socket(),
        };
        let Some(socket) = socket else {
            return Err(Failure::Unreachable);
        };
        match timeout(self.connect, TcpStream::connect(socket)).await {
            Ok(Ok(stream)) => {
                // Our messages are a few small writes: none should wait to be batched.
                let _ = stream.set_nodelay(true);
                Ok(stream)
            }
            Ok(Err(error)) => Err(match error.kind() {
                ErrorKind::TimedOut => Failure::ConnectTimeout,
                ErrorKind::ConnectionRefused
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::HostUnreachable
                | ErrorKind::NetworkUnreachable => Failure::Unreachable,
                // Out of sockets or ports, or refused by this host: not the endpoint's doing.
                _ => Failure::Local,
            }),
            Err(_) => Err(Failure::ConnectTimeout),
        }
    }
}

/// SOCKS 5 (RFC 1928), as much of it as asking Tor for a service takes.
const SOCKS: u8 = 5;
const NO_AUTHENTICATION: u8 = 0;
const CONNECT: u8 = 1;
const BY_NAME: u8 = 3;

impl Tor {
    /// How long the Tor client has to say it is there, when a round asks before using it. A
    /// client busy with another round's services answers in seconds, not at once.
    pub const READY: Duration = Duration::from_secs(15);

    /// A single Tor client.
    pub fn single(
        proxy: SocketAddr,
        slots: usize,
        connect: Duration,
        shared: Option<&'static Semaphore>,
    ) -> Self {
        Self {
            clients: Arc::new(Clients::new(vec![TorProxy {
                addr: proxy,
                shared,
            }])),
            slots,
            connect,
            made: Instant::now(),
        }
    }

    /// One or more Tor clients sharing the work of a round, each with `slots` of its own. Each
    /// address is taken as a client of its own: one named twice is asked for twice as much.
    /// `None` when there is none.
    pub fn pool(
        proxies: impl IntoIterator<Item = TorProxy>,
        slots: usize,
        connect: Duration,
    ) -> Option<Self> {
        let proxies: Vec<TorProxy> = proxies.into_iter().collect();
        if proxies.is_empty() {
            return None;
        }
        Some(Self {
            clients: Arc::new(Clients::new(proxies)),
            slots,
            connect,
            made: Instant::now(),
        })
    }

    /// A visit's place with one of the clients: the one with the fewest of this crawl's visits
    /// open that has room in its own limit and in the one it shares with other crawls.
    fn place(&self) -> Option<Place> {
        let now = self.now();
        let mut state = self.clients.state();
        // A client that fails on our side fails at once, so by its open visits it looks the
        // least busy and would be given every visit. While another client works it is given
        // one visit at a time instead, half a minute after the last one failed. With no other
        // client working there is nothing to spare it for, and the visits go on as with one.
        let working = state.health.iter().any(|health| health.failed < FAILING);
        // Equals take turns at being first, so one that fails at once is not always chosen.
        let count = state.health.len();
        let first = state.turn % count.max(1);
        let mut order: Vec<(usize, usize, usize)> = (0..count)
            .filter_map(|turn| {
                let at = (first + turn) % count;
                let health = state.health.get(at)?;
                let spared = working && health.failed >= FAILING;
                let tried = !health.on_trial && health.rests_until <= now;
                (health.busy < self.slots && (!spared || tried)).then_some((health.busy, turn, at))
            })
            .collect();
        order.sort_unstable();
        for (_, _, at) in order {
            let (Some(proxy), Some(health)) =
                (self.clients.proxies.get(at), state.health.get_mut(at))
            else {
                continue;
            };
            let permit = match proxy.shared.map(Semaphore::try_acquire) {
                Some(Ok(permit)) => Some(permit),
                Some(Err(_)) => continue,
                None => None,
            };
            let trial = working && health.failed >= FAILING;
            health.busy += 1;
            health.on_trial |= trial;
            // The next turn is the client after this one's, whichever had this turn.
            state.turn = at + 1;
            return Some(Place {
                _permit: permit,
                tor: Some((Arc::clone(&self.clients), at)),
                trial,
            });
        }
        None
    }

    /// Milliseconds since this was made.
    fn now(&self) -> u64 {
        u64::try_from(self.made.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// The SOCKS addresses of the configured Tor clients.
    pub fn proxies(&self) -> impl Iterator<Item = SocketAddr> + '_ {
        self.clients.proxies.iter().map(|proxy| proxy.addr)
    }

    /// The shared limits of the configured Tor clients, in order.
    pub fn shared_limits(&self) -> impl Iterator<Item = Option<&'static Semaphore>> + '_ {
        self.clients.proxies.iter().map(|proxy| proxy.shared)
    }

    /// Whether a Tor client answers at `proxy` and will take a request without a password.
    pub async fn ready_at(proxy: SocketAddr) -> bool {
        timeout(Self::READY, greet(proxy))
            .await
            .is_ok_and(|s| s.is_ok())
    }
}

/// A connection to the Tor client that has agreed to take a request without a password.
async fn greet(proxy: SocketAddr) -> Result<TcpStream, Failure> {
    let mut stream = TcpStream::connect(proxy)
        .await
        .map_err(|_| Failure::Local)?;
    let _ = stream.set_nodelay(true);
    agree(&mut stream).await?;
    Ok(stream)
}

/// Asks the Tor client at `proxy` for a connection to the service called `name`. What comes back
/// is the stream to the service itself: Tor carries the bytes and reads none of them.
async fn through(
    proxy: SocketAddr,
    connect: Duration,
    name: &str,
    port: u16,
) -> Result<TcpStream, Failure> {
    within(Instant::now() + connect, greet(proxy), name, port).await
}

/// One limit, `by`, over both steps. A client too busy to greet us in that time is our own
/// trouble; one that greets us and then finds no service in it is the service's.
async fn within<S: AsyncRead + AsyncWrite + Unpin>(
    by: Instant,
    greeted: impl Future<Output = Result<S, Failure>>,
    name: &str,
    port: u16,
) -> Result<S, Failure> {
    let mut stream = timeout_at(by, greeted)
        .await
        .map_err(|_| Failure::Local)??;
    ask(&mut stream, name, port, by).await?;
    Ok(stream)
}

/// The opening of SOCKS: we offer to speak without a password, and the client must agree.
async fn agree<S: AsyncRead + AsyncWrite + Unpin>(stream: &mut S) -> Result<(), Failure> {
    let hello = [SOCKS, 1, NO_AUTHENTICATION];
    stream.write_all(&hello).await.map_err(|_| Failure::Local)?;
    let mut chosen = [0u8; 2];
    stream
        .read_exact(&mut chosen)
        .await
        .map_err(|_| Failure::Local)?;
    if chosen != [SOCKS, NO_AUTHENTICATION] {
        return Err(Failure::Local);
    }
    Ok(())
}

/// The request for `name` and the client's answer, read to its last byte so the stream is left
/// at the service's first.
///
/// A failure of the client (gone, not SOCKS, an answer we cannot read) is ours and is `Local`;
/// only what the client says of the service is counted against the endpoint. So with time: a
/// client that has not begun to answer by `by` is still looking for the service, and one that
/// will not take the request or stops part way through its answer is at fault itself.
async fn ask<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    name: &str,
    port: u16,
    by: Instant,
) -> Result<(), Failure> {
    let Ok(length) = u8::try_from(name.len()) else {
        return Err(Failure::Local);
    };
    let mut request = Vec::with_capacity(7 + name.len());
    request.extend_from_slice(&[SOCKS, CONNECT, 0, BY_NAME, length]);
    request.extend_from_slice(name.as_bytes());
    request.extend_from_slice(&port.to_be_bytes());
    timeout_at(by, stream.write_all(&request))
        .await
        .map_err(|_| Failure::Local)?
        .map_err(|_| Failure::Local)?;
    let mut version = [0u8; 1];
    timeout_at(by, stream.read_exact(&mut version))
        .await
        .map_err(|_| Failure::ConnectTimeout)?
        .map_err(|_| Failure::Local)?;
    timeout_at(by, answer(stream, u8::from_be_bytes(version)))
        .await
        .map_err(|_| Failure::Local)?
}

/// The rest of the client's answer after its first byte, `version`, and what it says.
async fn answer<S: AsyncRead + Unpin>(stream: &mut S, version: u8) -> Result<(), Failure> {
    let mut head = [0u8; 3];
    stream
        .read_exact(&mut head)
        .await
        .map_err(|_| Failure::Local)?;
    let [reply, reserved, bound] = head;
    if version != SOCKS || reserved != 0 {
        return Err(Failure::Local);
    }
    // The address the client bound, which nothing uses. It is read before the reply is believed:
    // only a whole, well-formed answer says anything of the service.
    let rest = match bound {
        1 => 4 + 2,
        4 => 16 + 2,
        BY_NAME => {
            let mut length = [0u8; 1];
            stream
                .read_exact(&mut length)
                .await
                .map_err(|_| Failure::Local)?;
            usize::from(u8::from_be_bytes(length)) + 2
        }
        _ => return Err(Failure::Local),
    };
    let mut skipped = [0u8; 255 + 2];
    let skipped = skipped.get_mut(..rest).ok_or(Failure::Local)?;
    stream
        .read_exact(skipped)
        .await
        .map_err(|_| Failure::Local)?;
    match reply {
        0 => Ok(()),
        // Network unreachable, host unreachable, connection refused: Tor found no such service,
        // or the service has nothing on this port. A general failure is Tor's answer to a key
        // that is no service's at all, which peers are free to advertise.
        1 | 3..=5 => Err(Failure::Unreachable),
        // Tor's own codes for a service (its proposal 304), which Arti always sends: no
        // descriptor, a bad one, a failed introduction or rendezvous, a service that wants a
        // key from its clients, or a name that is no service's.
        0xf0..=0xf6 => Err(Failure::Unreachable),
        // "TTL expired" is how Tor says it gave up waiting for the service, and its own code
        // for an introduction that timed out.
        6 | 0xf7 => Err(Failure::ConnectTimeout),
        // A refusal by the client's own rules, or a code SOCKS does not have: the client's
        // trouble, which says nothing of the service.
        _ => Err(Failure::Local),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]
    use tokio::io::duplex;
    use tokio::time::sleep;

    use super::*;

    const NAME: &str = "aaaqeayeaudaocajbifqydiob4ibceqtcqkrmfyydenbwha5dyp3kead.onion";

    /// A Tor client in memory: it agrees to speak, reads one request, checks it names `NAME` on
    /// port 8333, sends `answer`, and then `after` as the service's own first bytes.
    async fn asked(answer: &'static [u8], after: &'static [u8]) -> (Result<(), Failure>, Vec<u8>) {
        let (mut ours, mut client) = duplex(1024);
        let tor = tokio::spawn(async move {
            let mut hello = [0u8; 3];
            client.read_exact(&mut hello).await.unwrap();
            assert_eq!(hello, [5, 1, 0]);
            client.write_all(&[5, 0]).await.unwrap();
            let mut request = vec![0u8; 5 + NAME.len() + 2];
            client.read_exact(&mut request).await.unwrap();
            assert_eq!(&request[..5], [5, 1, 0, 3, 62]);
            assert_eq!(&request[5..67], NAME.as_bytes());
            assert_eq!(&request[67..], 8333u16.to_be_bytes());
            client.write_all(answer).await.unwrap();
            client.write_all(after).await.unwrap();
        });
        agree(&mut ours).await.unwrap();
        let far = Instant::now() + Duration::from_secs(60);
        let outcome = ask(&mut ours, NAME, 8333, far).await;
        tor.await.unwrap();
        let mut rest = Vec::new();
        ours.read_to_end(&mut rest).await.unwrap();
        (outcome, rest)
    }

    #[tokio::test]
    async fn a_service_is_asked_for_by_name_and_the_stream_is_left_at_its_first_byte() {
        // The bound address in each of the three forms SOCKS has for it.
        let v4: &[u8] = &[5, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        let v6: &[u8] = &[
            5, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ];
        let named: &[u8] = &[5, 0, 0, 3, 3, b't', b'o', b'r', 0, 0];
        for answer in [v4, v6, named] {
            assert_eq!(asked(answer, b"hello").await, (Ok(()), b"hello".to_vec()));
        }
    }

    #[tokio::test]
    async fn what_tor_says_of_a_service_is_the_endpoint_s_and_its_own_trouble_is_ours() {
        for (reply, failure) in [
            (1, Failure::Unreachable),
            (2, Failure::Local),
            (3, Failure::Unreachable),
            (4, Failure::Unreachable),
            (5, Failure::Unreachable),
            (6, Failure::ConnectTimeout),
            (7, Failure::Local),
            (8, Failure::Local),
            (0xef, Failure::Local),
            (0xf0, Failure::Unreachable),
            (0xf2, Failure::Unreachable),
            (0xf6, Failure::Unreachable),
            (0xf7, Failure::ConnectTimeout),
            (0xf8, Failure::Local),
        ] {
            let answer: &'static [u8] = Box::leak(Box::new([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]));
            assert_eq!(asked(answer, b"").await.0, Err(failure), "reply {reply}");
        }
    }

    #[tokio::test]
    async fn an_answer_that_is_not_socks_or_stops_short_is_our_own_failure() {
        // Another protocol's answer, an address form SOCKS does not have, and a client that
        // hangs up part way through.
        assert_eq!(asked(b"HTTP/1.1 400", b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5, 0, 0, 9, 0, 0], b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5, 0, 0, 1, 0, 0], b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5], b"").await.0, Err(Failure::Local));
        // A refusal is believed only whole and well formed too: with an address form SOCKS does
        // not have, cut short, or with its reserved byte set, it says nothing of the service.
        assert_eq!(asked(&[5, 5, 0, 9], b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5, 4, 0, 1, 0, 0], b"").await.0, Err(Failure::Local));
        let reserved: &[u8] = &[5, 4, 1, 1, 0, 0, 0, 0, 0, 0];
        assert_eq!(asked(reserved, b"").await.0, Err(Failure::Local));
        let reserved: &[u8] = &[5, 0, 1, 1, 0, 0, 0, 0, 0, 0];
        assert_eq!(asked(reserved, b"").await.0, Err(Failure::Local));
    }

    /// A whole answer that the service was reached.
    const REACHED: &[u8] = &[5, 0, 0, 1, 0, 0, 0, 0, 0, 0];

    /// A visit under one `limit` to a Tor client in memory that greets us after `greeting`,
    /// sends `reply` to the request after `answer`, or never, and then says no more.
    async fn timed(
        limit: Duration,
        greeting: Duration,
        answer: Option<Duration>,
        reply: &'static [u8],
    ) -> Result<(), Failure> {
        let (mut ours, mut client) = duplex(1024);
        let tor = tokio::spawn(async move {
            let mut hello = [0u8; 3];
            client.read_exact(&mut hello).await.unwrap();
            sleep(greeting).await;
            let _ = client.write_all(&[5, 0]).await;
            let mut request = vec![0u8; 5 + NAME.len() + 2];
            if client.read_exact(&mut request).await.is_err() {
                return;
            }
            match answer {
                Some(after) => sleep(after).await,
                None => std::future::pending().await,
            }
            let _ = client.write_all(reply).await;
            // The connection stays open, as a client's does while it has nothing to say.
            std::future::pending::<()>().await;
        });
        let greeted = async move {
            agree(&mut ours).await?;
            Ok(ours)
        };
        let outcome = within(Instant::now() + limit, greeted, NAME, 8333).await;
        tor.abort();
        outcome.map(|_| ())
    }

    #[tokio::test(start_paused = true)]
    async fn one_limit_covers_the_greeting_and_the_request_and_says_whose_the_delay_was() {
        let (limit, s) = (Duration::from_secs(30), Duration::from_secs);
        // A client too busy to greet us is our own trouble.
        let late = timed(limit, s(31), Some(s(0)), REACHED).await;
        assert_eq!(late, Err(Failure::Local));
        // One that greets us and never finds the service is the service's.
        let never = timed(limit, s(1), None, REACHED).await;
        assert_eq!(never, Err(Failure::ConnectTimeout));
        // The request has what the greeting left of the limit, and no more.
        assert_eq!(timed(limit, s(25), Some(s(4)), REACHED).await, Ok(()));
        let over = timed(limit, s(25), Some(s(6)), REACHED).await;
        assert_eq!(over, Err(Failure::ConnectTimeout));
        // A client that begins an answer and never ends it is at fault, whatever it began to
        // say: a refusal cut short says nothing of the service.
        for begun in [
            &[5u8][..],
            &[5, 4, 0],
            &[5, 4, 0, 1, 0, 0],
            &[5, 0, 0, 3, 9, b't'],
        ] {
            let begun: &'static [u8] = Box::leak(begun.to_vec().into_boxed_slice());
            let stalled = timed(limit, s(1), Some(s(1)), begun).await;
            assert_eq!(stalled, Err(Failure::Local), "{begun:?}");
        }
    }

    #[tokio::test]
    async fn a_client_that_wants_a_password_or_is_not_socks_is_not_used() {
        for chosen in [[5, 2], [5, 0xff], [4, 0], *b"HT"] {
            let (mut ours, mut client) = duplex(64);
            let tor = tokio::spawn(async move {
                let mut hello = [0u8; 3];
                client.read_exact(&mut hello).await.unwrap();
                client.write_all(&chosen).await.unwrap();
            });
            assert_eq!(agree(&mut ours).await, Err(Failure::Local));
            tor.await.unwrap();
        }
    }

    #[tokio::test]
    async fn tor_services_have_no_slots_and_are_not_dialled_without_a_tor_client() {
        let tcp = Tcp {
            connect: Duration::from_secs(1),
            ipv4: 8,
            ipv6: 0,
            tor: None,
        };
        assert_eq!(tcp.slots(Family::OnionV3), 0);
        let service = Endpoint::onion_v3([7; 32], 8333).unwrap();
        assert_eq!(tcp.dial(service).await.err(), Some(Failure::Local));
        let tor = Tor::single(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            32,
            Duration::from_secs(30),
            None,
        );
        assert_eq!(
            Tcp {
                tor: Some(tor),
                ..tcp
            }
            .slots(Family::OnionV3),
            32
        );
        let pool = Tor::pool(
            [
                TorProxy {
                    addr: SocketAddr::from(([127, 0, 0, 1], 0)),
                    shared: None,
                },
                TorProxy {
                    addr: SocketAddr::from(([127, 0, 0, 1], 1)),
                    shared: None,
                },
            ],
            32,
            Duration::from_secs(30),
        )
        .unwrap();
        assert_eq!(
            Tcp {
                tor: Some(pool),
                ..tcp
            }
            .slots(Family::OnionV3),
            64
        );
    }

    fn pool(limits: [&'static Semaphore; 2], slots: usize) -> Tcp {
        let clients = [1, 2]
            .into_iter()
            .zip(limits)
            .map(|(port, limit)| TorProxy {
                addr: SocketAddr::from(([127, 0, 0, 1], port)),
                shared: Some(limit),
            });
        Tcp {
            connect: Duration::from_secs(1),
            ipv4: 8,
            ipv6: 0,
            tor: Tor::pool(clients, slots, Duration::from_secs(30)),
        }
    }

    fn limit(places: usize) -> &'static Semaphore {
        Box::leak(Box::new(Semaphore::new(places)))
    }

    /// A visit through the client at `at` ends, on our side or not.
    fn heard(tcp: &Tcp, at: usize, ours: bool) {
        let tor = tcp.tor.as_ref().unwrap();
        tor.clients.heard(at, ours, tor.now());
    }

    #[tokio::test]
    async fn a_pool_gives_each_visit_to_the_client_with_fewest_open_within_each_limit() {
        // Each client's own limit, with room to spare in the limits it shares.
        let (first, second) = (limit(8), limit(8));
        let tcp = pool([first, second], 2);
        assert_eq!(tcp.slots(Family::OnionV3), 4);
        let places: Vec<_> = (0..4)
            .map(|_| tcp.try_place(Family::OnionV3).unwrap())
            .collect();
        let at: Vec<_> = places.iter().map(|p| p.tor_index().unwrap()).collect();
        assert_eq!(at, [0, 1, 0, 1]);
        assert!(tcp.try_place(Family::OnionV3).is_none());
        assert_eq!(
            (first.available_permits(), second.available_permits()),
            (6, 6)
        );

        // A visit that ends frees its client, and the next goes there.
        let mut places = places;
        drop(places.remove(1));
        let again = tcp.try_place(Family::OnionV3).unwrap();
        assert_eq!(again.tor_index(), Some(1));
        assert!(tcp.try_place(Family::OnionV3).is_none());
        // One dropped unused, as when its visit is cut off, is given back too.
        drop((places, again));
        assert_eq!(
            (first.available_permits(), second.available_permits()),
            (8, 8)
        );
        assert!(tcp.try_place(Family::OnionV3).is_some());

        // The fewest open decides before the turn does: with both clients free to take a
        // visit and the first's turn, the visit goes to the second, which has fewer.
        let tcp = pool([limit(8), limit(8)], 3);
        let mut places: Vec<_> = (0..4)
            .map(|_| tcp.try_place(Family::OnionV3).unwrap())
            .collect();
        places.retain(|place| place.tor_index() == Some(0));
        assert_eq!(places.len(), 2);
        let next = tcp.try_place(Family::OnionV3).unwrap();
        assert_eq!(next.tor_index(), Some(1));

        // The limit a client shares with other crawls holds whatever its own has free.
        let (first, second) = (limit(1), limit(0));
        let tcp = pool([first, second], 2);
        let only = tcp.try_place(Family::OnionV3).unwrap();
        assert_eq!(only.tor_index(), Some(0));
        assert!(tcp.try_place(Family::OnionV3).is_none());
        drop(only);
        assert_eq!(first.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_keeps_failing_on_our_side_is_tried_one_visit_at_a_time() {
        let tcp = pool([limit(8), limit(8)], 4);
        let rest = Duration::from_millis(REST);
        let place = || tcp.try_place(Family::OnionV3).unwrap();
        let none = || tcp.try_place(Family::OnionV3).is_none();
        let fail = |at: usize| {
            for _ in 0..FAILING {
                heard(&tcp, at, true);
            }
        };
        // The first client fails on our side. The visits go to the one that works, and wait
        // for it when it is full, though the first has every slot free.
        fail(0);
        let held: Vec<_> = (0..4).map(|_| place()).collect();
        assert!(held.iter().all(|place| place.tor_index() == Some(1)));
        assert!(none());

        // Half a minute after its last failure it is tried with one visit. However long that
        // visit takes, there is no second through it meanwhile.
        tokio::time::advance(rest).await;
        let trial = place();
        assert_eq!(trial.tor_index(), Some(0));
        tokio::time::advance(rest * 3).await;
        assert!(none());
        // The visit fails: the wait starts again from there.
        heard(&tcp, 0, true);
        drop(trial);
        assert!(none());
        tokio::time::advance(rest).await;
        // One cut off before it ends, as at the round's deadline, frees the client to be tried.
        drop(place());
        let trial = place();
        assert_eq!(trial.tor_index(), Some(0));
        assert!(none());
        // It ends some other way than on our side: the client is back, with all its slots.
        heard(&tcp, 0, false);
        drop(trial);
        let back: Vec<_> = (0..4).map(|_| place()).collect();
        assert!(back.iter().all(|place| place.tor_index() == Some(0)));
        assert!(none());
        drop((held, back));

        // A failure told late, of a visit that ended before the last, does not shorten the rest.
        let tor = tcp.tor.as_ref().unwrap();
        tor.clients.heard(1, true, 12_000);
        tor.clients.heard(1, true, 10_000);
        assert_eq!(tor.clients.state().health[1].rests_until, 12_000 + REST);
        heard(&tcp, 1, false);

        // With no client working there is nothing to spare one for: the visits go on through
        // both and fail as our own, as they do with one client. One that fails at once is free
        // again each time, and the other still has its turn, so it is seen when it comes back.
        fail(0);
        fail(1);
        let turns: Vec<_> = (0..4).map(|_| place().tor_index().unwrap()).collect();
        assert!(turns.contains(&0) && turns.contains(&1), "{turns:?}");
        let open: Vec<_> = (0..8).map(|_| place()).collect();
        assert_eq!(open.iter().filter(|p| p.tor_index() == Some(0)).count(), 4);
        let one = Tcp {
            tor: Some(Tor::single(
                SocketAddr::from(([127, 0, 0, 1], 1)),
                4,
                Duration::from_secs(30),
                None,
            )),
            ..tcp.clone()
        };
        for _ in 0..FAILING {
            heard(&one, 0, true);
        }
        let open: Vec<_> = (0..4).map(|_| one.try_place(Family::OnionV3)).collect();
        assert!(open.iter().all(Option::is_some));
    }
}
