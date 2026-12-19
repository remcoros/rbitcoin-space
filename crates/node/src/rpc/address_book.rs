//! Reduce getnodeaddresses to distinct IP endpoints as the rows decode.
use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, SocketAddr};

use serde::de::{Error as _, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;

use super::{Error, Rpc};

mod geography;
pub use geography::{Distribution, Geography, Reached};

const MAX_ROWS: usize = 16_384;
/// The service bit of an address that accepts the encrypted transport (BIP 324).
const P2P_V2: u64 = 1 << 11;

/// Each endpoint, and whether it is advertised as accepting the encrypted transport.
///
/// Deliberately neither serializable nor printable. The addresses leave it one way,
/// [`AddressBook::into_endpoints`], and no caller of that may keep, log or serve one.
pub struct AddressBook(HashMap<SocketAddr, bool>);

impl AddressBook {
    pub fn counts(&self) -> (u32, u32) {
        let ipv4 = self.0.keys().filter(|s| s.is_ipv4()).count();
        (ipv4 as u32, (self.0.len() - ipv4) as u32)
    }

    /// Combine books without exposing their contents to the caller.
    pub fn merge(&mut self, other: Self) {
        for (endpoint, v2) in other.0 {
            *self.0.entry(endpoint).or_default() |= v2;
        }
    }

    pub fn contains(&self, endpoint: &SocketAddr) -> bool {
        self.0.contains_key(endpoint)
    }

    /// The endpoints themselves, each with whether it is advertised as accepting the encrypted
    /// transport, for the network observer to connect to where a chain has no DNS seeds. The
    /// book is spent.
    pub fn into_endpoints(self) -> impl Iterator<Item = (SocketAddr, bool)> {
        self.0.into_iter()
    }
}

impl Rpc {
    /// Ask for one extra row so a truncated book cannot appear complete.
    pub async fn address_book(&self) -> Result<AddressBook, Error> {
        self.call("getnodeaddresses", [MAX_ROWS + 1]).await
    }
}

#[derive(Deserialize)]
struct Entry {
    network: String,
    address: String,
    port: u16,
    /// Only a hint of the transport to try first, so it is kept as the text it came as and never
    /// built into a value: absent, or anything but a plain unsigned number, it says nothing, and
    /// neither costs the book its row nor more memory than its own text.
    #[serde(default)]
    services: Option<Box<RawValue>>,
}

impl<'de> Deserialize<'de> for AddressBook {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Book;
        impl<'de> Visitor<'de> for Book {
            type Value = AddressBook;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of known endpoints")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut rows: A) -> Result<AddressBook, A::Error> {
                let mut endpoints = HashMap::new();
                let mut count = 0;
                while let Some(row) = rows.next_element::<Entry>()? {
                    count += 1;
                    if count > MAX_ROWS {
                        return Err(A::Error::custom("address book exceeds row limit"));
                    }
                    if matches!(row.network.as_str(), "onion" | "i2p" | "cjdns") {
                        continue;
                    }
                    if row.port == 0 {
                        return Err(A::Error::custom("invalid IP endpoint port"));
                    }
                    let ip = match (row.network.as_str(), row.address.parse::<IpAddr>()) {
                        ("ipv4", Ok(ip @ IpAddr::V4(_))) | ("ipv6", Ok(ip @ IpAddr::V6(_))) => ip,
                        _ => return Err(A::Error::custom("invalid address book entry")),
                    };
                    *endpoints.entry(SocketAddr::new(ip, row.port)).or_default() |= row
                        .services
                        .and_then(|raw| raw.get().parse::<u64>().ok())
                        .is_some_and(|services| services & P2P_V2 != 0);
                }
                Ok(AddressBook(endpoints))
            }
        }
        d.deserialize_seq(Book)
    }
}

#[cfg(test)]
mod tests {
    // Only test-owned loopback sockets and constructed JSON.
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    #[test]
    fn invalid_or_truncated_books_never_yield_partial_counts() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let valid = json!({"network":"ipv4","address":"192.0.2.1","port":port});
        for bad in [
            json!({"network":"ipv4","address":"::1","port":port}),
            json!({"network":"ipv6","address":"::1","port":0}),
            json!({"network":"ipv4","address":"bad","port":port}),
        ] {
            assert!(serde_json::from_value::<AddressBook>(json!([valid, bad])).is_err());
        }
        let rows = vec![valid; MAX_ROWS + 1];
        assert!(serde_json::from_value::<AddressBook>(rows.into()).is_err());
    }

    #[test]
    fn services_name_the_transport_and_unusable_ones_cost_no_row() {
        // As text, the way a node sends it: the hint is read from the reply's own bytes.
        let row = |last: u8, services: &str| {
            format!(
                r#"{{"network":"ipv4","address":"192.0.2.{last}","port":18353,"services":{services}}}"#
            )
        };
        let rows = [
            row(1, "2057"),
            row(2, "9"),
            row(3, "null"),
            row(4, r#""0000000000000809""#),
            row(5, "-1"),
            row(6, r#"{"p2p_v2":[true,{"deep":[1,2,3]}]}"#),
            // Numbers no integer holds, which a typed read would refuse the whole reply for.
            row(7, "1e400"),
            row(8, "2057.0"),
            row(9, "36893488147419103232"),
            r#"{"network":"ipv4","address":"192.0.2.10","port":18353}"#.into(),
            // The same endpoint heard twice is V2 if either row says so, in either order.
            row(11, "1"),
            row(11, "2048"),
            row(12, "2048"),
            row(12, "1"),
        ];
        let book = serde_json::from_str::<AddressBook>(&format!("[{}]", rows.join(","))).unwrap();
        assert_eq!(book.counts(), (12, 0));
        let mut v2: Vec<_> = book
            .into_endpoints()
            .filter_map(|(socket, v2)| v2.then_some(socket.to_string()))
            .collect();
        v2.sort();
        assert_eq!(
            v2,
            ["192.0.2.11:18353", "192.0.2.12:18353", "192.0.2.1:18353"]
        );
    }
}
