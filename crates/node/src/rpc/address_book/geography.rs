//! Only counts leave this module. The two embedded DB-IP Lite files are shared across networks.
use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::LazyLock;

use maxminddb::{PathElement::Key, Reader, geoip2::Asn};
use serde::{Deserialize, Serialize};

use super::AddressBook;

const EDITION: &str = include_str!("../../../../../data/geoip/EDITION");
const TOP: usize = 32;
type Database = Reader<&'static [u8]>;
static DATABASES: LazyLock<Option<(Database, Database)>> = LazyLock::new(|| {
    let country = include_bytes!("../../../../../data/geoip/country.mmdb");
    let asn = include_bytes!("../../../../../data/geoip/asn.mmdb");
    Some((
        Reader::from_source(country.as_slice()).ok()?,
        Reader::from_source(asn.as_slice()).ok()?,
    ))
});

#[derive(Serialize, Deserialize)]
pub struct Geography {
    pub edition: String,
    pub known: Distribution,
    pub reached: Distribution,
}

/// Where a set of endpoints someone reached is, for a caller with no address book to set beside
/// it: a round of the network observer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reached {
    pub edition: String,
    pub reached: Distribution,
}

impl Reached {
    /// Each address counts once as given: the caller passes one for each distinct endpoint.
    pub fn measure(reached: impl Iterator<Item = IpAddr>) -> Option<Self> {
        let (country, asn) = DATABASES.as_ref()?;
        Some(Self {
            edition: EDITION.trim().into(),
            reached: distribution(reached, country, asn),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Distribution {
    pub countries: BTreeMap<String, u32>,
    pub unknown_country: u32,
    pub networks: Vec<Network>,
    pub other_networks: u32,
    pub unknown_network: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Network {
    pub asn: u32,
    pub organization: Option<String>,
    pub count: u32,
}

impl Geography {
    /// Each input is already a union of distinct sockets, including different ports on one IP.
    pub fn measure<'a>(
        book: &AddressBook,
        reached: impl Iterator<Item = &'a SocketAddr>,
    ) -> Option<Self> {
        let (country, asn) = DATABASES.as_ref()?;
        Some(Self {
            edition: EDITION.trim().into(),
            known: distribution(book.0.keys().map(SocketAddr::ip), country, asn),
            reached: distribution(reached.map(SocketAddr::ip), country, asn),
        })
    }
}

fn distribution(
    endpoints: impl Iterator<Item = IpAddr>,
    country: &Database,
    asn: &Database,
) -> Distribution {
    let mut result = Distribution::default();
    let mut networks = BTreeMap::new();
    for ip in endpoints {
        if !eligible(ip) {
            result.unknown_country += 1;
            result.unknown_network += 1;
            continue;
        }
        let code = country
            .lookup(ip)
            .and_then(|r| r.decode_path::<&str>(&[Key("country"), Key("iso_code")]))
            .ok()
            .flatten();
        if let Some(code) =
            code.filter(|s| s.len() == 2 && *s != "ZZ" && s.bytes().all(|b| b.is_ascii_uppercase()))
        {
            *result.countries.entry(code.into()).or_default() += 1;
        } else {
            result.unknown_country += 1;
        }
        let entry = asn
            .lookup(ip)
            .and_then(|r| r.decode::<Asn>())
            .ok()
            .flatten();
        let Some(Asn {
            autonomous_system_number: Some(number @ 1..),
            autonomous_system_organization: name,
        }) = entry
        else {
            result.unknown_network += 1;
            continue;
        };
        let name = name
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control));
        let (count, label) = networks.entry(number).or_insert((0u32, name));
        *count += 1;
        // Some ranges carry different names for the same AS. Ignore endpoint iteration order.
        *label = match (*label, name) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
    }
    let mut ranked: Vec<_> = networks.into_iter().collect();
    ranked.sort_by_key(|(_, (count, _))| std::cmp::Reverse(*count));
    for (i, (asn, (count, label))) in ranked.into_iter().enumerate() {
        if i < TOP {
            result.networks.push(Network {
                asn,
                organization: label.map(str::to_owned),
                count,
            });
        } else {
            result.other_networks += count;
        }
    }
    result
}

// Do not attribute private, local or documentation ranges to a country or network.
fn eligible(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !v4.is_private()
                && !v4.is_loopback()
                && !v4.is_link_local()
                && !v4.is_documentation()
                && !matches!(
                    v4.octets(),
                    [0 | 224.., ..] | [100, 64..=127, ..] | [198, 18..=19, ..] | [192, 0, 0, _]
                )
        }
        IpAddr::V6(v6) => {
            matches!(v6.segments(), [0x2000..=0x3fff, ..])
                && !matches!(v6.segments(), [0x2001, 0xdb8, ..] | [0x3fff, 0..=0xfff, ..])
        }
    }
}

#[cfg(test)]
mod tests {
    // Public resolver addresses are lookup keys only. No network connections.
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn bundled_databases_resolve_both_families_and_preserve_unknowns() {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let socket = |ip: &str| SocketAddr::new(ip.parse().unwrap(), port);
        let public = [socket("8.8.8.8"), socket("2606:4700:4700::1111")];
        let private = [
            socket("10.1.2.3"),
            socket("100.64.0.1"),
            socket("192.0.0.1"),
            socket("198.18.0.1"),
            socket("3fff::1"),
            socket("fd00::1"),
            socket("::ffff:10.1.2.3"),
        ];
        let book = AddressBook(
            public
                .into_iter()
                .chain(private)
                .map(|socket| (socket, false))
                .collect(),
        );
        let data = Geography::measure(&book, public.iter()).unwrap();
        assert_eq!(data.known.unknown_country as usize, private.len());
        assert_eq!(data.known.unknown_network as usize, private.len());
        assert_eq!(data.reached.countries.values().sum::<u32>(), 2);
        let networks = &data.reached.networks;
        assert_eq!(
            networks.iter().map(|n| n.asn).collect::<Vec<_>>(),
            [13335, 15169]
        );
        assert!(
            networks
                .iter()
                .all(|n| n.count == 1 && n.organization.is_some())
        );
    }

    #[test]
    fn reached_endpoints_are_located_without_a_book() {
        let ips = ["8.8.8.8", "8.8.4.4", "2606:4700:4700::1111", "10.1.2.3"];
        let data = Reached::measure(ips.iter().map(|ip| ip.parse().unwrap())).unwrap();
        assert_eq!(data.edition, EDITION.trim());
        assert_eq!(data.reached.countries.values().sum::<u32>(), 3);
        assert_eq!(
            (data.reached.unknown_country, data.reached.unknown_network),
            (1, 1)
        );
        // Two endpoints of one network are one row of two.
        assert_eq!(
            data.reached
                .networks
                .iter()
                .map(|n| (n.asn, n.count))
                .collect::<Vec<_>>(),
            [(15169, 2), (13335, 1)]
        );
    }

    #[test]
    fn only_the_largest_networks_are_named_and_the_rest_still_count() {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let book = AddressBook(
            (1..=512u32)
                .map(|i| {
                    // Spread the lookup keys across unrelated IPv4 ranges.
                    let ip = std::net::Ipv4Addr::from(i.wrapping_mul(2_654_435_761));
                    (SocketAddr::new(ip.into(), port), false)
                })
                .collect(),
        );
        let d = Geography::measure(&book, std::iter::empty()).unwrap().known;
        assert_eq!(d.networks.len(), TOP);
        assert!(d.other_networks > 0);
        let key = |n: &Network| (std::cmp::Reverse(n.count), n.asn);
        assert!(d.networks.iter().map(key).is_sorted());
        let named = d.networks.iter().map(|n| n.count).sum::<u32>();
        assert_eq!(named + d.other_networks + d.unknown_network, 512);
    }
}
