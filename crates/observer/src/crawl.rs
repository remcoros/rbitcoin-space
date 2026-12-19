//! One round: visit every endpoint we hear of, once.

use std::collections::{HashMap, HashSet, VecDeque};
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
    /// New connections a second, over all families: at least one, at most a thousand.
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
pub async fn crawl<D: Dial>(
    chain: Chain,
    seeds: impl IntoIterator<Item = Endpoint>,
    dial: Arc<D>,
    limits: &Limits,
) -> Round {
    let slots = Family::ALL.map(|family| dial.slots(family));
    let mut frontier = Frontier::new(limits.max_candidates, slots, chain.default_port);
    for seed in seeds {
        frontier.offer(seed, true);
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
    let mut visits = JoinSet::new();
    let mut open: HashMap<Id, Family> = HashMap::new();
    let mut turn = 0;
    loop {
        let next = frontier.ready(&open, turn);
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
                match visit {
                    Some(visit) => record(&mut round, &mut frontier, visit),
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
                let Some((endpoint, seeded)) = next.and_then(|family| frontier.take(family)) else {
                    continue;
                };
                // The turn passes only when a dial is made: a pass of the loop that joins a
                // finished visit must not cost a family its place.
                turn = endpoint.family().index() + 1;
                if let Some(count) = round.families.get_mut(endpoint.family().index()) {
                    count.tried += 1;
                }
                let (dial, timing) = (Arc::clone(&dial), limits.timing);
                let user_agent = limits.user_agent.clone();
                let handle = visits.spawn(async move {
                    let outcome = match dial.dial(endpoint).await {
                        Ok(stream) => session::observe(stream, &chain, &user_agent, &timing).await,
                        Err(failure) => Err(failure),
                    };
                    Visit { endpoint, seeded, outcome }
                });
                open.insert(handle.id(), endpoint.family());
            }
        }
    }
    for (count, known) in round.families.iter_mut().zip(frontier.known) {
        count.known = known;
        count.unfinished = open.values().filter(|&&f| f == count.family).count() as u64;
    }
    round.truncated = frontier.truncated;
    round.refused += frontier.crowded;
    round
}

struct Visit {
    endpoint: Endpoint,
    seeded: bool,
    outcome: Result<session::Observed, Failure>,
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
            for endpoint in observed.learned {
                frontier.offer(endpoint, false);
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
        Err(failure) => count.failed.count(failure),
    }
}

/// The endpoints heard of, and those still to visit. Each endpoint enters once, so nothing a
/// peer repeats, and nothing two peers both say, is visited or counted twice.
struct Frontier {
    seen: HashSet<Endpoint>,
    /// How many ports of each address are in `seen`.
    ports: HashMap<Host, u8>,
    /// Addresses dropped for being one port too many of their address.
    crowded: u64,
    /// One queue per family, so a slow family (Tor) cannot hold up the others.
    queues: [VecDeque<(Endpoint, bool)>; 3],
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
            seen: HashSet::new(),
            ports: HashMap::new(),
            crowded: 0,
            queues: Default::default(),
            slots,
            known: [0; 3],
            max,
            truncated: false,
            default_port,
        }
    }

    fn offer(&mut self, endpoint: Endpoint, seeded: bool) {
        if self.seen.contains(&endpoint) {
            return;
        }
        // The default port is exempt, so a peer cannot hide a node by naming eight other ports of
        // its address first. That is one more visit an address, at most.
        let usual = endpoint.port() == self.default_port;
        let ports = self.ports.get(&endpoint.host()).copied().unwrap_or(0);
        if !usual && ports >= MAX_PORTS {
            self.crowded += 1;
            return;
        }
        if self.seen.len() >= self.max {
            self.truncated = true;
            return;
        }
        if !usual {
            self.ports.insert(endpoint.host(), ports + 1);
        }
        self.seen.insert(endpoint);
        let family = endpoint.family().index();
        if let Some(known) = self.known.get_mut(family) {
            *known += 1;
        }
        // An unmeasured family is counted and never queued.
        if self.slots.get(family).is_some_and(|&n| n > 0)
            && let Some(queue) = self.queues.get_mut(family)
        {
            queue.push_back((endpoint, seeded));
        }
    }

    /// A family with an endpoint waiting and a free slot, looking first at the one whose `turn`
    /// it is. Families take turns, so one with a long queue does not use every dial.
    fn ready(&self, open: &HashMap<Id, Family>, turn: usize) -> Option<Family> {
        for step in 0..Family::ALL.len() {
            let at = (turn + step) % Family::ALL.len();
            let (Some(&family), Some(queue), Some(&slots)) =
                (Family::ALL.get(at), self.queues.get(at), self.slots.get(at))
            else {
                continue;
            };
            let busy = open.values().filter(|&&f| f == family).count();
            if !queue.is_empty() && busy < slots {
                return Some(family);
            }
        }
        None
    }

    fn take(&mut self, family: Family) -> Option<(Endpoint, bool)> {
        self.queues.get_mut(family.index())?.pop_front()
    }
}
