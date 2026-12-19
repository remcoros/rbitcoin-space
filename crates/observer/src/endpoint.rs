//! Where a crawl may connect.
//!
//! Peers choose the addresses they advertise, so an address is a stranger's request that we open
//! a connection somewhere. An [`Endpoint`] can only be built from an address on the public
//! internet and a port no well-known service listens on: holding one is the proof that it passed,
//! and nothing else in the crate can dial.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

/// Ports below this belong to well-known services (SSH, mail, the web). A Bitcoin node may listen
/// there, but a stranger naming one is more likely pointing us at something else.
pub const MIN_PORT: u16 = 1024;

/// The kind of address an endpoint has. Each is counted, queued and limited on its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Family {
    Ipv4,
    Ipv6,
    OnionV3,
}

impl Family {
    pub const ALL: [Family; 3] = [Family::Ipv4, Family::Ipv6, Family::OnionV3];

    pub(crate) const fn index(self) -> usize {
        match self {
            Family::Ipv4 => 0,
            Family::Ipv6 => 1,
            Family::OnionV3 => 2,
        }
    }
}

/// A public address a Bitcoin node may listen on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Host {
    V4(Ipv4Addr),
    V6(Ipv6Addr),
    /// A Tor v3 service's public key. It has no location and is reached only through Tor.
    OnionV3([u8; 32]),
}

/// One listener: an address and a port. Two ports on one address are two endpoints.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Endpoint {
    host: Host,
    port: u16,
}

impl Endpoint {
    /// An endpoint at `ip`, or `None` when the address is not on the public internet or the port
    /// is reserved. An IPv4 address written as IPv6 (`::ffff:a.b.c.d`) is the IPv4 address.
    pub fn from_ip(ip: IpAddr, port: u16) -> Option<Endpoint> {
        if port < MIN_PORT {
            return None;
        }
        let host = match ip {
            IpAddr::V4(v4) => Host::V4(v4),
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => Host::V4(v4),
                None => Host::V6(v6),
            },
        };
        let public = match host {
            Host::V4(v4) => public_v4(v4),
            Host::V6(v6) => public_v6(v6),
            Host::OnionV3(_) => false,
        };
        public.then_some(Endpoint { host, port })
    }

    pub fn from_socket(addr: SocketAddr) -> Option<Endpoint> {
        Endpoint::from_ip(addr.ip(), addr.port())
    }

    /// An endpoint at a Tor v3 service. Its port is the service's own, so only zero is refused.
    pub fn onion_v3(key: [u8; 32], port: u16) -> Option<Endpoint> {
        (port != 0).then_some(Endpoint {
            host: Host::OnionV3(key),
            port,
        })
    }

    pub fn host(&self) -> Host {
        self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn family(&self) -> Family {
        match self.host {
            Host::V4(_) => Family::Ipv4,
            Host::V6(_) => Family::Ipv6,
            Host::OnionV3(_) => Family::OnionV3,
        }
    }

    /// The socket address to connect to, for the two families that have one.
    pub fn socket(&self) -> Option<SocketAddr> {
        match self.host {
            Host::V4(v4) => Some(SocketAddr::new(IpAddr::V4(v4), self.port)),
            Host::V6(v6) => Some(SocketAddr::new(IpAddr::V6(v6), self.port)),
            Host::OnionV3(_) => None,
        }
    }
}

/// Whether `ip` is an address a host on the public internet can have: nothing private, local,
/// shared, reserved or kept for documentation (IANA's IPv4 special-purpose registry).
fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..128).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

/// Whether `ip` is a global unicast address (`2000::/3`) outside the ranges set aside within it:
/// protocol assignments such as Teredo (`2001::/23`), 6to4 (`2002::/16`, which wraps an IPv4
/// address we would not have checked) and documentation (`2001:db8::/32`, `3fff::/20`).
fn public_v6(ip: Ipv6Addr) -> bool {
    let [a, b, ..] = ip.segments();
    (a & 0xe000) == 0x2000
        && !((a == 0x2001 && b < 0x0200)
            || (a == 0x2001 && b == 0x0db8)
            || a == 0x2002
            || (a == 0x3fff && b < 0x1000))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn ok(ip: &str, port: u16) -> bool {
        Endpoint::from_ip(ip.parse().unwrap(), port).is_some()
    }

    #[test]
    fn only_public_addresses_become_endpoints() {
        for ip in [
            "8.8.8.8",
            "45.33.1.7",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.0.1",
            "172.32.0.1",
            "198.17.0.1",
            "198.20.0.1",
            "223.255.255.254",
            "2a01:4f8::1",
            "2001:4860:4860::8888",
            "2600::1",
            "3fff:1000::1",
        ] {
            assert!(ok(ip, 8333), "{ip} is public");
        }
        for ip in [
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.0.1",
            "192.168.255.255",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.1",
            "203.0.113.9",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd7a:115c:a1e0::1",
            "ff02::1",
            "64:ff9b::808:808",
            "2001::1",
            "2001:db8::1",
            "2002:c0a8:0101::1",
            "3fff::1",
            "3fff:fff::1",
            "4000::1",
        ] {
            assert!(!ok(ip, 8333), "{ip} is not public");
        }
    }

    #[test]
    fn an_ipv4_address_written_as_ipv6_is_checked_as_ipv4() {
        let mapped = Endpoint::from_ip("::ffff:8.8.8.8".parse().unwrap(), 8333).unwrap();
        let plain = Endpoint::from_ip("8.8.8.8".parse().unwrap(), 8333).unwrap();
        assert_eq!(mapped, plain);
        assert_eq!(mapped.family(), Family::Ipv4);
        assert!(!ok("::ffff:192.168.1.1", 8333));
        assert!(!ok("::ffff:127.0.0.1", 8333));
    }

    #[test]
    fn reserved_ports_are_refused() {
        assert!(!ok("8.8.8.8", 0));
        assert!(!ok("8.8.8.8", 22));
        assert!(!ok("8.8.8.8", 443));
        assert!(!ok("8.8.8.8", 1023));
        assert!(ok("8.8.8.8", 1024));
        assert!(Endpoint::onion_v3([7; 32], 0).is_none());
        assert!(Endpoint::onion_v3([7; 32], 80).is_some());
    }
}
