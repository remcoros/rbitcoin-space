//! One round: visit every endpoint we hear of, once.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::time::Duration;

use tokio::task::{Id, JoinSet};
use tokio::time::{Instant, MissedTickBehavior, interval, sleep_until};

use crate::chain::Chain;
use crate::dial::Dial;
use crate::endpoint::{Endpoint, Family, Host};
use crate::session::{self, Timing};
use crate::{Failure, Transport};

/// Ports of one address a round will hear of, beside the chain's default. A node listens on one
/// or two; a stranger naming hundreds is pointing us at someone else's machine.
pub const MAX_PORTS: u8 = 8;
/// The fastest a round dials, whatever its limits ask.
const MAX_DIALS_PER_SECOND: u32 = 1000;
/// The longest a round runs, whatever its limits ask.
const MAX_ROUND: Duration = Duration::from_secs(7 * 24 * 3600);

/// The bounds on one round. Each is a ceiling on what strangers' addresses can make us do.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Distinct endpoints a round will hear of. Past it new addresses are dropped, and the round
    /// says it was truncated.
    pub max_candidates: usize,
    /// New connections a second, over all families, second connections to an endpoint included:
    /// at least one, at most a thousand.
    pub dials_per_second: u32,
    /// The longest a round runs, at most a week. Visits still open at the end are abandoned.
    pub round: Duration,
    pub timing: Timing,
    /// What we call ourselves in the handshake (BIP 14), so an operator can tell who called.
    pub user_agent: String,
}

/// How a round ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    /// Every endpoint heard of, in every family the dialer measures, was visited.
    Complete,
    /// The round's time ran out first: its counts are a floor, not the measurement.
    OutOfTime,
}

/// Why visits to a family's endpoints failed. One visit is one cause.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Failures {
    pub unreachable: u64,
    pub connect_timeout: u64,
    pub closed: u64,
    pub silent: u64,
    pub wrong_network: u64,
    pub malformed: u64,
    /// Not the endpoints' doing: this host could not open the connection.
    pub local: u64,
}

impl Failures {
    pub fn total(&self) -> u64 {
        self.unreachable
            + self.connect_timeout
            + self.closed
            + self.silent
            + self.wrong_network
            + self.malformed
            + self.local
    }

    fn count(&mut self, failure: Failure) {
        *match failure {
            Failure::Unreachable => &mut self.unreachable,
            Failure::ConnectTimeout => &mut self.connect_timeout,
            Failure::Closed => &mut self.closed,
            Failure::Silent => &mut self.silent,
            Failure::WrongNetwork => &mut self.wrong_network,
            Failure::Malformed => &mut self.malformed,
            Failure::Local => &mut self.local,
        } += 1;
    }
}

/// One family's part of a round. `tried` is `reached` plus `failed.total()` plus `unfinished`; in
/// a complete round of a measured family nothing is unfinished and `tried` is also `known`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FamilyCount {
    pub family: Family,
    /// Whether the dialer could reach this family at all.
    pub measured: bool,
    /// Distinct endpoints heard of, from the seeds or from peers.
    pub known: u64,
    /// Endpoints a connection was attempted to.
    pub tried: u64,
    pub reached: u64,
    pub failed: Failures,
    /// Visits still open when the round ran out of time: tried, and neither reached nor failed.
    pub unfinished: u64,
}

/// An endpoint that completed the handshake, and what it reported of itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sighting {
    pub endpoint: Endpoint,
    /// Whether the round began with this endpoint, rather than learning it from a peer.
    pub seeded: bool,
    pub transport: Transport,
    pub protocol_version: i32,
    pub services: u64,
    /// The peer's own text, at most [`crate::MAX_USER_AGENT`] bytes. Never show it as markup.
    pub user_agent: String,
}

/// What a round found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Round {
    pub ended: Ended,
    /// Whether [`Limits::max_candidates`] was reached, so addresses went unheard.
    pub truncated: bool,
    /// One per family, in [`Family::ALL`]'s order.
    pub families: [FamilyCount; 3],
    /// Addresses peers advertised on networks we have no family for. Repeats are counted.
    pub unsupported: u64,
    /// Addresses peers advertised that were never tried: not public, on a reserved port, or one
    /// port more than [`MAX_PORTS`] of an address. Repeats are counted.
    pub refused: u64,
    pub reached: Vec<Sighting>,
}

impl Round {
    pub fn family(&self, family: Family) -> &FamilyCount {
        let [v4, v6, onion] = &self.families;
        match family {
            Family::Ipv4 => v4,
            Family::Ipv6 => v6,
            Family::OnionV3 => onion,
        }
    }
}

/// Visits `seeds`, then every endpoint a reached peer advertises, each once, until none is left
/// or the round's time is up. Dropping the future abandons the round and closes what is open.
///
/// A seed comes with the transport to try first: V2 when whoever named it says it speaks that,
/// V1 when nothing is known of it. The other is still tried when the first is refused.
pub async fn crawl<D: Dial>(
    chain: Chain,
    seeds: impl IntoIterator<Item = (Endpoint, Transport)>,
    dial: Arc<D>,
    limits: &Limits,
) -> Round {
    let slots = Family::ALL.map(|family| dial.slots(family));
    let mut frontier = Frontier::new(limits.max_candidates, slots, chain.default_port);
    for (seed, first) in seeds {
        frontier.offer(seed, true, first == Transport::V2);
    }
    let mut round = Round {
        ended: Ended::Complete,
        truncated: false,
        families: Family::ALL.map(|family| FamilyCount {
            family,
            measured: slots.get(family.index()).is_some_and(|&n| n > 0),
            known: 0,
            tried: 0,
            reached: 0,
            failed: Failures::default(),
            unfinished: 0,
        }),
        unsupported: 0,
        refused: 0,
        reached: Vec::new(),
    };

    let deadline = Instant::now() + limits.round.min(MAX_ROUND);
    let rate = limits.dials_per_second.clamp(1, MAX_DIALS_PER_SECOND);
    let mut pace = interval(Duration::from_secs(1) / rate);
    pace.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let user_agent: Arc<str> = Arc::from(limits.user_agent.as_str());
    let mut visits: JoinSet<Visit> = JoinSet::new();
    let mut open: HashMap<Id, Family> = HashMap::new();
    let mut open_counts = [0usize; 3];
    let mut turn = 0;
    loop {
        let next = frontier.ready(&open_counts, turn, &[false; Family::ALL.len()]);
        if next.is_none() && visits.is_empty() {
            break;
        }
        tokio::select! {
            biased;
            () = sleep_until(deadline) => {
                round.ended = Ended::OutOfTime;
                break;
            }
            Some(done) = visits.join_next_with_id(), if !visits.is_empty() => {
                let (id, visit) = match done {
                    Ok((id, visit)) => (id, Some(visit)),
                    Err(error) => (error.id(), None),
                };
                let family = open.remove(&id);
                if let Some(f) = family
                    && let Some(c) = open_counts.get_mut(f.index())
                {
                    *c = c.saturating_sub(1);
                }
                match visit {
                    Some(visit) => match visit.again() {
                        // Back to the front of its queue, to wait its turn at the dial rate
                        // like any other connection.
                        Some(waiting) => frontier.again(waiting),
                        None => record(&mut round, &mut frontier, visit),
                    },
                    // A visit that panicked was tried and tells us nothing of its endpoint: the
                    // fault is ours, and is counted as ours so the sums still hold.
                    None => {
                        let count = family.and_then(|f| round.families.get_mut(f.index()));
                        if let Some(count) = count {
                            count.failed.local += 1;
                        }
                    }
                }
            }
            _ = pace.tick(), if next.is_some() => {
                // A family whose limit is shared with other crawls needs a place there too. With
                // none free its endpoints stay where they are, uncounted and undialled, and the
                // tick goes to the next family with one waiting: a limit another crawl has filled
                // must not cost this one's other families their dials.
                let mut full = [false; Family::ALL.len()];
                let taken = loop {
                    let Some(family) = frontier.ready(&open_counts, turn, &full) else {
                        break None;
                    };
                    let Some(place) = dial.try_place(family) else {
                        if let Some(slot) = full.get_mut(family.index()) {
                            *slot = true;
                        }
                        continue;
                    };
                    break frontier.take(family).map(|waiting| (waiting, place));
                };
                let Some((waiting, place)) = taken else {
                    continue;
                };
                let family = waiting.endpoint.family();
                // The turn passes only at a tick: a pass of the loop that joins a finished
                // visit must not cost a family its place.
                turn = family.index() + 1;
                let Waiting { endpoint, seeded, transport, first, mut budget } = waiting;
                // An endpoint is tried once, however many connections that takes.
                if let (None, Some(count)) = (first, round.families.get_mut(family.index())) {
                    count.tried += 1;
                }
                let (dial, timing) = (Arc::clone(&dial), limits.timing);
                let user_agent = Arc::clone(&user_agent);
                let handle = visits.spawn(async move {
                    // Kept until the visit is over, connection and all.
                    let place = place;
                    let outcome = async {
                        let stream = dial.dial_placed(endpoint, Some(&place)).await?;
                        session::observe(stream, &chain, &user_agent, &timing, transport, &mut budget).await
                    }
                    .await;
                    Visit { endpoint, seeded, transport, first, budget, outcome }
                });
                open.insert(handle.id(), family);
                if let Some(c) = open_counts.get_mut(family.index()) {
                    *c += 1;
                }
            }
        }
    }
    // An endpoint still waiting for its second connection when the time ran out failed its first.
    for waiting in frontier.queues.iter().flatten() {
        let count = round.families.get_mut(waiting.endpoint.family().index());
        if let (Some(failure), Some(count)) = (waiting.first, count) {
            count.failed.count(failure);
        }
    }
    for (count, (known, unfinished)) in round
        .families
        .iter_mut()
        .zip(frontier.known.into_iter().zip(open_counts))
    {
        count.known = known;
        count.unfinished = unfinished as u64;
    }
    round.truncated = frontier.truncated;
    round.refused += frontier.crowded;
    round
}

/// One connection to an endpoint, finished.
struct Visit {
    endpoint: Endpoint,
    seeded: bool,
    transport: Transport,
    /// How the first connection failed, when this was the second.
    first: Option<Failure>,
    /// What is left of the bytes the endpoint may send us this round.
    budget: usize,
    outcome: Result<session::Observed, Failure>,
}

impl Visit {
    /// The endpoint's second connection, on the other transport, if this was its first and
    /// failed in a way the wrong transport explains. A peer that speaks only V2 hangs up on a V1
    /// hello, and one that speaks only V1 cannot read a V2 key, so neither failure says the
    /// endpoint is not a node. An endpoint that did not accept the connection gets no second.
    fn again(&self) -> Option<Waiting> {
        let (None, Err(failure)) = (self.first, &self.outcome) else {
            return None;
        };
        let other = match (self.transport, failure) {
            // What a V2-only node does to a V1 hello.
            (Transport::V1, Failure::Closed) => Transport::V2,
            // A V1 peer hangs up on a key, answers it in V1, or waits for a message that never
            // ends.
            (Transport::V2, Failure::Closed | Failure::Malformed | Failure::Silent) => {
                Transport::V1
            }
            _ => return None,
        };
        Some(Waiting {
            endpoint: self.endpoint,
            seeded: self.seeded,
            transport: other,
            first: Some(*failure),
            budget: self.budget,
        })
    }
}

fn record(round: &mut Round, frontier: &mut Frontier, visit: Visit) {
    let Some(count) = round.families.get_mut(visit.endpoint.family().index()) else {
        return;
    };
    match visit.outcome {
        Ok(observed) => {
            count.reached += 1;
            round.unsupported += observed.unsupported;
            round.refused += observed.refused;
            for learned in observed.learned {
                frontier.offer(learned.endpoint, false, learned.v2);
            }
            round.reached.push(Sighting {
                endpoint: visit.endpoint,
                seeded: visit.seeded,
                transport: observed.transport,
                protocol_version: observed.protocol_version,
                services: observed.services,
                user_agent: observed.user_agent,
            });
        }
        // Of two failures, the V1 one says more: it tells another chain from a closed door.
        Err(failure) => count.failed.count(match visit.first {
            Some(first) if visit.transport == Transport::V2 => first,
            _ => failure,
        }),
    }
}

/// An endpoint waiting for its visit.
struct Waiting {
    endpoint: Endpoint,
    seeded: bool,
    /// The transport to speak: first the one its advertisement names, V1 when it names none.
    transport: Transport,
    /// How its first connection failed, when it waits for its second.
    first: Option<Failure>,
    /// The bytes it may still send us this round, over both connections.
    budget: usize,
}

/// The endpoints heard of, and those still to visit. Each endpoint enters once, so nothing a
/// peer repeats, and nothing two peers both say, is visited or counted twice.
struct Frontier {
    // Kept per family so IPv4 entries do not pay the 32-byte width of an onion key.
    seen_v4: HashSet<(Ipv4Addr, u16)>,
    seen_v6: HashSet<(Ipv6Addr, u16)>,
    seen_onion: HashSet<([u8; 32], u16)>,
    /// How many non-default ports of each address are queued/tried.
    ports_v4: HashMap<Ipv4Addr, u8>,
    ports_v6: HashMap<Ipv6Addr, u8>,
    ports_onion: HashMap<[u8; 32], u8>,
    /// Addresses dropped for being one port too many of their address.
    crowded: u64,
    /// One queue per family, so a slow family (Tor) cannot hold up the others.
    queues: [VecDeque<Waiting>; 3],
    slots: [usize; 3],
    known: [u64; 3],
    max: usize,
    truncated: bool,
    /// The chain's own port, which the cap on ports never refuses.
    default_port: u16,
}

impl Frontier {
    fn new(max: usize, slots: [usize; 3], default_port: u16) -> Frontier {
        Frontier {
            seen_v4: HashSet::new(),
            seen_v6: HashSet::new(),
            seen_onion: HashSet::new(),
            ports_v4: HashMap::new(),
            ports_v6: HashMap::new(),
            ports_onion: HashMap::new(),
            crowded: 0,
            queues: Default::default(),
            slots,
            known: [0; 3],
            max,
            truncated: false,
            default_port,
        }
    }

    fn seen_len(&self) -> usize {
        self.seen_v4.len() + self.seen_v6.len() + self.seen_onion.len()
    }

    fn seen_contains(&self, endpoint: Endpoint) -> bool {
        let port = endpoint.port();
        match endpoint.host() {
            Host::V4(ip) => self.seen_v4.contains(&(ip, port)),
            Host::V6(ip) => self.seen_v6.contains(&(ip, port)),
            Host::OnionV3(key) => self.seen_onion.contains(&(key, port)),
        }
    }

    fn seen_insert(&mut self, endpoint: Endpoint) {
        let port = endpoint.port();
        match endpoint.host() {
            Host::V4(ip) => {
                self.seen_v4.insert((ip, port));
            }
            Host::V6(ip) => {
                self.seen_v6.insert((ip, port));
            }
            Host::OnionV3(key) => {
                self.seen_onion.insert((key, port));
            }
        }
    }

    fn ports_get(&self, host: Host) -> u8 {
        match host {
            Host::V4(ip) => self.ports_v4.get(&ip).copied().unwrap_or(0),
            Host::V6(ip) => self.ports_v6.get(&ip).copied().unwrap_or(0),
            Host::OnionV3(key) => self.ports_onion.get(&key).copied().unwrap_or(0),
        }
    }

    fn ports_insert(&mut self, host: Host, count: u8) {
        match host {
            Host::V4(ip) => {
                self.ports_v4.insert(ip, count);
            }
            Host::V6(ip) => {
                self.ports_v6.insert(ip, count);
            }
            Host::OnionV3(key) => {
                self.ports_onion.insert(key, count);
            }
        }
    }

    fn offer(&mut self, endpoint: Endpoint, seeded: bool, v2: bool) {
        if self.seen_contains(endpoint) {
            return;
        }
        // The default port is exempt, so a peer cannot hide a node by naming eight other ports
        // of its address first. That is one more visit an address, at most.
        let usual = endpoint.port() == self.default_port;
        let ports = if usual {
            0
        } else {
            let n = self.ports_get(endpoint.host());
            if n >= MAX_PORTS {
                self.crowded += 1;
                return;
            }
            n
        };
        if self.seen_len() >= self.max {
            self.truncated = true;
            return;
        }
        if !usual {
            self.ports_insert(endpoint.host(), ports + 1);
        }
        self.seen_insert(endpoint);
        let family = endpoint.family().index();
        if let Some(known) = self.known.get_mut(family) {
            *known += 1;
        }
        // An unmeasured family is counted and never queued.
        if self.slots.get(family).is_some_and(|&n| n > 0)
            && let Some(queue) = self.queues.get_mut(family)
        {
            queue.push_back(Waiting {
                endpoint,
                seeded,
                transport: if v2 { Transport::V2 } else { Transport::V1 },
                first: None,
                budget: session::BUDGET,
            });
        }
    }

    /// Puts an endpoint back at the front of its queue for its second connection, ahead of those
    /// not yet tried.
    fn again(&mut self, waiting: Waiting) {
        if let Some(queue) = self.queues.get_mut(waiting.endpoint.family().index()) {
            queue.push_front(waiting);
        }
    }

    /// A family with an endpoint waiting and a free slot, looking first at the one whose `turn`
    /// it is and past those marked `full`. Families take turns, so one with a long queue does
    /// not use every dial.
    fn ready(
        &self,
        open_counts: &[usize; 3],
        turn: usize,
        full: &[bool; Family::ALL.len()],
    ) -> Option<Family> {
        for step in 0..Family::ALL.len() {
            let at = (turn + step) % Family::ALL.len();
            let (Some(&family), Some(queue), Some(&slots), Some(&busy)) = (
                Family::ALL.get(at),
                self.queues.get(at),
                self.slots.get(at),
                open_counts.get(at),
            ) else {
                continue;
            };
            if !queue.is_empty() && busy < slots && full.get(at) != Some(&true) {
                return Some(family);
            }
        }
        None
    }

    fn take(&mut self, family: Family) -> Option<Waiting> {
        self.queues.get_mut(family.index())?.pop_front()
    }
}
