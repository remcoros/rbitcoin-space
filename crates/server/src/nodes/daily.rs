//! Only this in-memory window holds endpoints. Its public projection contains counts.
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;

use engine::history::{DAY, HOUR, MINUTE};
use engine::peers::Day;
use node::rpc::model::PeerSample;
use serde::Serialize;

use super::software;

const CAPACITY: usize = 65_536;

#[derive(Default)]
pub(super) struct Window {
    generation: u64,
    pub pending: Option<Day>,
    first: u64,
    last: Option<u64>,
    hours: [u8; 24],
    seen: HashMap<SocketAddr, &'static str>,
}

#[derive(Serialize)]
pub(super) struct Report {
    first: u64,
    hours: [u8; 24],
    ipv4: u32,
    ipv6: u32,
    clients: BTreeMap<&'static str, u32>,
    pub days: Vec<Day>,
}

impl Window {
    // Drop yesterday's sockets even if the node is now unreachable.
    pub fn expire(&mut self, generation: u64, time: u64) {
        if self.generation != generation || self.first / DAY != time / DAY {
            // Only a completed aggregate can survive midnight for a failed write retry.
            let pending = self.pending.filter(|_| self.generation == generation);
            *self = Self {
                generation,
                pending,
                ..Self::default()
            };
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
        if self.last.is_some_and(|last| slot <= last) {
            return Err("clock");
        }
        let mut sample = HashMap::new();
        for row in rows {
            let p = &row.peer;
            if p.inbound
                || p.version == 0
                || matches!(p.network.as_str(), "onion" | "cjdns" | "i2p")
            {
                continue;
            }
            let addr = row.addr.parse::<SocketAddr>().map_err(|_| "peer_address")?;
            if addr.port() == 0
                || row.addr.contains('%')
                || p.network != if addr.is_ipv4() { "ipv4" } else { "ipv6" }
            {
                return Err("peer_address");
            }
            sample.insert(addr, software(&p.subver).0);
        }
        let new = sample
            .keys()
            .filter(|key| !self.seen.contains_key(*key))
            .count();
        if self.seen.len() + new > CAPACITY {
            return Err("peer_capacity");
        }
        let hour = self
            .hours
            .get_mut(((time - start) / HOUR) as usize)
            .ok_or("clock")?;
        *hour += 1;
        if self.last.is_none() {
            self.first = time;
        }
        self.last = Some(slot);
        self.seen.extend(sample);
        if !self.hours.iter().all(|&n| n == 60) {
            return Ok(());
        }
        let (ipv4, ipv6) = self.counts();
        self.pending = Some(Day {
            start: i64::try_from(start).map_err(|_| "clock")?,
            ipv4,
            ipv6,
        });
        Ok(())
    }

    fn counts(&self) -> (u32, u32) {
        let ipv4 = self.seen.keys().filter(|a| a.is_ipv4()).count();
        (ipv4 as u32, (self.seen.len() - ipv4) as u32)
    }

    pub fn report(&self, days: Vec<Day>) -> Report {
        let mut clients = BTreeMap::new();
        for client in self.seen.values() {
            *clients.entry(*client).or_default() += 1;
        }
        let (ipv4, ipv6) = self.counts();
        Report {
            first: self.first,
            hours: self.hours,
            ipv4,
            ipv6,
            clients,
            days,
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
        let report = w.report(vec![]);
        assert_eq!(report.clients.get("Bitcoin Core"), Some(&3));
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("private") && !json.contains(&addr.to_string()));
        w.add(2, DAY + 3 * MINUTE, &[row(other)]).unwrap();
        assert_eq!(w.counts(), (1, 0));
        w.expire(2, 2 * DAY);
        assert_eq!(w.counts(), (0, 0));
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
            assert_eq!(w.pending, None);
        }
        assert!(w.add(0, DAY - 1, &[]).is_err());
        for time in (DAY..2 * DAY).step_by(60) {
            w.add(0, time, &[]).unwrap();
        }
        assert_eq!(
            w.pending,
            Some(Day {
                start: DAY as i64,
                ipv4: 0,
                ipv6: 0
            })
        );
        w.expire(1, 2 * DAY);
        assert_eq!(w.pending, None);
    }
}
