//! Only this in-memory window holds endpoints. Its public projection contains counts.
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;

use engine::history::{DAY, HOUR, MINUTE};
use engine::peers::{
    DailySample, Day,
    sampling::{self, CAPACITY, Checkpoint, Endpoint},
};
use engine::store::Store;
use node::rpc::model::PeerSample;
use serde::Serialize;

use super::software;

pub(super) mod key;
use key::{Key, SamplingFiles};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Identity {
    Socket(SocketAddr),
    Tag([u8; 32]),
}

struct Recovery {
    key: Key,
    reset: bool,
    changed: HashMap<[u8; 32], Endpoint>,
}

#[derive(Default)]
pub(super) struct Window {
    generation: u64,
    pending: Option<Day>,
    uncommitted: bool,
    first: u64,
    last: Option<u64>,
    minutes: [u64; 24],
    recovery: Option<Recovery>,
    seen: HashMap<Identity, &'static str>,
    ipv4: u32,
    clients: BTreeMap<&'static str, u32>,
}

#[derive(Serialize)]
pub(super) struct Report {
    first: u64,
    hours: [u8; 24],
    ipv4: u32,
    ipv6: u32,
    clients: BTreeMap<&'static str, u32>,
    days: Vec<Day>,
    partial_days: Vec<Day>,
    recovery: bool,
}

impl Window {
    // Drop yesterday's sockets even if the node is now unreachable.
    pub fn expire(&mut self, generation: u64, time: u64) {
        if self.generation != generation || self.first / DAY != time / DAY {
            // Retain at most one failed aggregate across midnight, preferring a complete day.
            let mut pending = self.pending;
            if self.generation != generation {
                pending = None;
            } else if self.uncommitted {
                let day = self.totals();
                if pending.is_none_or(|prior| prior.minutes <= day.minutes) {
                    pending = Some(day);
                }
            }
            *self = Self {
                generation,
                pending,
                ..Self::default()
            };
        }
    }

    pub async fn prepare(
        &mut self,
        store: &Store,
        files: &SamplingFiles,
        observer: &str,
        time: u64,
    ) -> Result<(), &'static str> {
        if self.recovery.is_some() {
            return Ok(());
        }
        let generation = self.generation;
        let files = files.clone();
        let observer = observer.to_owned();
        let key =
            tokio::task::spawn_blocking(move || files.open(&observer, time / DAY, generation != 0))
                .await
                .map_err(|_| "sampling_key")?
                .map_err(|_| "sampling_key")?;
        let saved = sampling::load(store, key.binding)
            .await
            .map_err(|e| e.label())?;
        let restored =
            tokio::task::spawn_blocking(move || saved.and_then(|s| Self::restore(s, time)))
                .await
                .map_err(|_| "sampling_restore")?;
        let reset = restored.is_none();
        let pending = self.pending;
        *self = restored.unwrap_or_else(|| Self {
            first: time,
            ..Self::default()
        });
        self.generation = generation;
        self.pending = pending;
        self.recovery = Some(Recovery {
            key,
            reset,
            changed: HashMap::new(),
        });
        Ok(())
    }

    fn restore(saved: Checkpoint, time: u64) -> Option<Self> {
        let first = u64::try_from(saved.first).ok()?;
        if first / DAY != time / DAY || saved.endpoints.len() > CAPACITY {
            return None;
        }
        let mut day = Self {
            first,
            minutes: saved.minutes,
            ..Self::default()
        };
        for (hour, mask) in day.minutes.iter().enumerate() {
            if mask >> 60 != 0 {
                return None;
            }
            if *mask == 0 {
                continue;
            }
            let start = first / DAY * (DAY / MINUTE) + hour as u64 * 60;
            if day.last.is_none() && start + u64::from(mask.trailing_zeros()) != first / MINUTE {
                return None;
            }
            day.last = Some(start + 63 - u64::from(mask.leading_zeros()));
        }
        day.last?;
        for row in saved.endpoints {
            // Only known labels can enter a response, even from an operator-supplied backup.
            let client = [
                "Bitcoin Core",
                "Bitcoin Knots",
                "btcd",
                "rbitcoin",
                "Other",
                "Unknown",
            ]
            .into_iter()
            .find(|&name| name == row.client)?;
            day.seen.insert(Identity::Tag(row.tag), client);
            day.ipv4 += u32::from(row.ipv4);
            *day.clients.entry(client).or_default() += 1;
        }
        (day.counts() == (saved.ipv4, saved.ipv6)).then_some(day)
    }

    fn checkpoint(&self) -> Option<Checkpoint> {
        let recovery = self.recovery.as_ref()?;
        let (ipv4, ipv6) = self.counts();
        Some(Checkpoint {
            binding: recovery.key.binding,
            first: self.first as i64,
            minutes: self.minutes,
            ipv4,
            ipv6,
            endpoints: recovery.changed.values().cloned().collect(),
            reset: recovery.reset,
        })
    }

    pub fn committed(&mut self) {
        self.pending = None;
        self.uncommitted = false;
        if let Some(recovery) = &mut self.recovery {
            recovery.reset = false;
            recovery.changed.clear();
        }
    }

    pub fn add(
        &mut self,
        generation: u64,
        time: u64,
        rows: &[PeerSample],
    ) -> Result<(), &'static str> {
        let slot = time / MINUTE;
        let start = time / DAY * DAY;
        self.expire(generation, time);
        // A restart can refresh the directory within an already committed minute.
        if self.recovery.is_some() && self.last == Some(slot) && time >= self.first {
            for row in rows {
                super::outbound(row)?;
            }
            return Ok(());
        }
        if self.last.is_some_and(|last| slot <= last) {
            return Err("clock");
        }
        let mut sample = HashMap::new();
        for row in rows {
            let p = &row.peer;
            let Some(addr) = super::outbound(row)? else {
                continue;
            };
            let id = match &self.recovery {
                Some(r) => Identity::Tag(r.key.tag(addr)),
                None => Identity::Socket(addr),
            };
            sample.insert(id, (addr.is_ipv4(), software(&p.subver).0));
        }
        let new = sample
            .keys()
            .filter(|key| !self.seen.contains_key(*key))
            .count();
        if self.seen.len() + new > CAPACITY {
            return Err("peer_capacity");
        }
        let hour = self
            .minutes
            .get_mut(((time - start) / HOUR) as usize)
            .ok_or("clock")?;
        *hour |= 1 << (slot % 60);
        if self.last.is_none() {
            self.first = time;
        }
        self.last = Some(slot);
        // A reconnect can change client. Update the totals only after validating the whole sample.
        for (id, (ipv4, client)) in sample {
            match self.seen.insert(id, client) {
                Some(old) if old == client => continue,
                Some(old) => {
                    if let Some(n) = self.clients.get_mut(old) {
                        *n -= 1;
                        if *n == 0 {
                            self.clients.remove(old);
                        }
                    }
                }
                None => self.ipv4 += u32::from(ipv4),
            }
            if let (Some(r), Identity::Tag(tag)) = (&mut self.recovery, id) {
                r.changed.insert(
                    tag,
                    Endpoint {
                        tag,
                        ipv4,
                        client: client.to_owned(),
                    },
                );
            }
            *self.clients.entry(client).or_default() += 1;
        }
        self.uncommitted = true;
        Ok(())
    }

    fn totals(&self) -> Day {
        let (ipv4, ipv6) = self.counts();
        Day {
            start: (self.first / DAY * DAY) as i64,
            ipv4,
            ipv6,
            minutes: self.minutes.iter().map(|n| n.count_ones() as u16).sum(),
        }
    }

    pub fn daily(&self) -> DailySample {
        DailySample {
            current: self.totals(),
            pending: self.pending,
            checkpoint: self.checkpoint(),
        }
    }

    fn counts(&self) -> (u32, u32) {
        (self.ipv4, self.seen.len() as u32 - self.ipv4)
    }

    pub fn report(&self, days: Vec<Day>, partial_days: Vec<Day>) -> Report {
        let (ipv4, ipv6) = self.counts();
        Report {
            first: self.first,
            hours: self.minutes.map(|n| n.count_ones() as u8),
            ipv4,
            ipv6,
            clients: self.clients.clone(),
            days,
            partial_days,
            recovery: self.recovery.is_some(),
        }
    }
}

#[cfg(test)]
mod tests {
    // Test addresses use ephemeral ports from sockets owned by this test.
    #![allow(clippy::unwrap_used)]
    use super::*;
    use node::rpc::model::PeerInfo;
    use std::net::{Ipv4Addr, TcpListener};

    fn row(addr: SocketAddr) -> PeerSample {
        PeerSample {
            addr: addr.to_string(),
            peer: PeerInfo {
                inbound: false,
                network: if addr.is_ipv4() { "ipv4" } else { "ipv6" }.into(),
                transport_protocol_type: "v2".into(),
                subver: "/Satoshi:30.0(private)/".into(),
                version: 70016,
                conntime: 0,
            },
        }
    }

    mod restart;

    #[test]
    fn reconnects_count_once_and_only_totals_leave_the_window() {
        let a = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let b = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = a.local_addr().unwrap();
        let other = b.local_addr().unwrap();
        let v6 = SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, addr.port()));
        let mut inbound = row(other);
        inbound.peer.inbound = true;
        let mut pending = row(v6);
        pending.peer.version = 0;
        let mut w = Window::default();
        w.add(1, DAY, &[row(addr), inbound, pending]).unwrap();
        assert_eq!(w.counts(), (1, 0));
        w.add(1, DAY + MINUTE, &[]).unwrap();
        w.add(1, DAY + 2 * MINUTE, &[row(addr), row(other), row(v6)])
            .unwrap();
        assert_eq!(w.counts(), (2, 1));
        let report = w.report(vec![], vec![]);
        assert_eq!(report.clients.get("Bitcoin Core"), Some(&3));
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("private") && !json.contains(&addr.to_string()));
        w.add(2, DAY + 3 * MINUTE, &[row(other)]).unwrap();
        assert_eq!(w.counts(), (1, 0));
        w.expire(2, 2 * DAY);
        assert_eq!(w.counts(), (0, 0));
    }

    #[test]
    fn only_the_last_valid_client_for_each_socket_counts() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let other = SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, addr.port()));
        let changed = |socket| {
            let mut r = row(socket);
            r.peer.subver = "/rbitcoin:1.0/".into();
            r
        };
        let mut w = Window::default();
        w.add(1, DAY, &[row(addr), row(other)]).unwrap();
        w.add(1, DAY + MINUTE, &[row(addr), changed(addr), row(other)])
            .unwrap();
        let split = BTreeMap::from([("Bitcoin Core", 1), ("rbitcoin", 1)]);
        assert_eq!(w.report(vec![], vec![]).clients, split);
        let mut bad = row(addr);
        bad.addr.clear();
        assert!(w.add(1, DAY + 2 * MINUTE, &[changed(other), bad]).is_err());
        assert_eq!(w.report(vec![], vec![]).clients, split);
        w.add(1, DAY + 2 * MINUTE, &[changed(other)]).unwrap();
        assert_eq!(
            w.report(vec![], vec![]).clients,
            BTreeMap::from([("rbitcoin", 2)])
        );
        assert_eq!(w.counts(), (1, 1));
        w.expire(2, DAY + 3 * MINUTE);
        assert!(w.report(vec![], vec![]).clients.is_empty());
        assert_eq!(w.counts(), (0, 0));
    }

    #[test]
    fn retries_keep_one_aggregate_and_drop_it_on_a_chain_change() {
        let mut w = Window::default();
        w.add(0, DAY, &[]).unwrap();
        w.add(0, DAY + MINUTE, &[]).unwrap();
        let first = w.totals();
        w.add(0, 2 * DAY, &[]).unwrap();
        assert_eq!(w.pending, Some(first));
        w.add(0, 3 * DAY, &[]).unwrap();
        assert_eq!(w.pending, Some(first));
        w.add(0, 3 * DAY + MINUTE, &[]).unwrap();
        let later = w.totals();
        w.expire(0, 4 * DAY);
        assert_eq!(w.pending, Some(later));
        w.expire(1, 4 * DAY);
        assert_eq!(w.pending, None);
    }

    #[test]
    fn a_gap_or_bad_sample_never_completes_a_day() {
        let mut w = Window::default();
        let a = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = a.local_addr().unwrap();
        let mut bad = row(addr);
        bad.addr = "invalid".into();
        assert!(w.add(0, 0, &[row(addr), bad]).is_err());
        assert_eq!(w.counts(), (0, 0));
        for time in (MINUTE..DAY).step_by(60) {
            w.add(0, time, &[]).unwrap();
            assert!(w.totals().minutes < 1440);
        }
        assert!(w.add(0, DAY - 1, &[]).is_err());
        for time in (DAY..2 * DAY).step_by(60) {
            w.add(0, time, &[]).unwrap();
        }
        assert_eq!(
            w.totals(),
            Day {
                start: DAY as i64,
                ipv4: 0,
                ipv6: 0,
                minutes: 1440,
            }
        );
        w.expire(1, 2 * DAY);
        assert_eq!(w.pending, None);
    }
}
