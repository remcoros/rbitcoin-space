//! Reduce getnodeaddresses to distinct IP endpoints as the rows decode.
use std::collections::HashSet;
use std::fmt;
use std::net::{IpAddr, SocketAddr};

use serde::de::{Error as _, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};

use super::{Error, Rpc};

mod geography;
pub use geography::{Distribution, Geography};

const MAX_ROWS: usize = 16_384;

/// Deliberately neither serializable nor printable. Raw addresses stay in the RPC client.
pub struct AddressBook(HashSet<SocketAddr>);

impl AddressBook {
    pub fn counts(&self) -> (u32, u32) {
        let ipv4 = self.0.iter().filter(|s| s.is_ipv4()).count();
        (ipv4 as u32, (self.0.len() - ipv4) as u32)
    }

    /// Combine books without exposing their contents to the caller.
    pub fn merge(&mut self, other: Self) {
        self.0.extend(other.0);
    }

    pub fn contains(&self, endpoint: &SocketAddr) -> bool {
        self.0.contains(endpoint)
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
                let mut endpoints = HashSet::new();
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
                    endpoints.insert(SocketAddr::new(ip, row.port));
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
}
