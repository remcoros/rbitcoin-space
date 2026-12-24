//! Counts the Bitcoin nodes anyone can connect to.
//!
//! A node's own peers are a few dozen of the network's listeners. To count the rest, a round
//! starts from a few known endpoints, completes the ordinary Bitcoin handshake with each, asks it
//! for the addresses it knows (`getaddr`, as every node asks its peers), and visits those in
//! turn, each once, until none is left. It is what a node does to fill its address book, done
//! for the whole book at once. It sends no transaction or block, asks for none, and keeps no
//! connection open.
//!
//! **What is counted.** An endpoint, an address and port, is *reached* when it answers with a
//! `version` under the chain's magic and acknowledges ours. An advertised address, an open port
//! or a service that speaks something else earns nothing. One operator may run many endpoints,
//! and one machine reachable over IPv4 and Tor is two; nodes that accept no connections are not
//! seen at all.
//!
//! **Every address is a stranger's.** Peers choose what they advertise, so each address is a
//! request that we connect somewhere. Only an [`Endpoint`] can be dialled, and one exists only
//! for a public address and an unreserved port (`endpoint.rs`). Each is visited once a round; a
//! peer gives at most [`MAX_LEARNED`] addresses, a round hears of at most
//! [`Limits::max_candidates`] and at most [`MAX_PORTS`] ports of one address, opens at most
//! [`Dial::slots`] connections a family and [`Limits::dials_per_second`] new ones a second, and
//! reads a bounded number of bytes from each (`wire.rs`).
//!
//! **Both transports.** Some nodes accept only the legacy transport and some only the encrypted
//! one of BIP 324, so an endpoint whose handshake fails on one is tried once on the other
//! ([`Transport`], `transport.rs`).
//!
//! This crate measures and reports through values. It stores nothing and logs nothing: what a
//! caller keeps of a [`Round`], and for how long, is the caller's decision.

mod chain;
mod crawl;
mod dial;
mod endpoint;
mod onion;
mod seeds;
mod session;
mod transport;
mod wire;

pub use chain::Chain;
pub use crawl::{Ended, Failures, FamilyCount, Limits, MAX_PORTS, Round, Sighting, crawl};
pub use dial::{Dial, Place, Tcp, Tor, TorProxy};
pub use endpoint::{Endpoint, Family, Host, MIN_PORT};
pub use seeds::resolve;
pub use session::{MAX_LEARNED, Timing};
pub use wire::{MAX_ADDRESSES, MAX_USER_AGENT, PROTOCOL_VERSION};

/// How we spoke to a peer that answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Transport {
    /// The legacy, unencrypted transport.
    V1,
    /// The encrypted transport of BIP 324.
    V2,
}

/// Why a visit earned no credit. It describes this visit only: a timeout is not an outage.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Failure {
    /// The connection was refused or had no route.
    Unreachable,
    /// The connection did not open in time.
    ConnectTimeout,
    /// The peer closed the connection before finishing the handshake.
    Closed,
    /// The connection opened and the handshake did not finish in time.
    Silent,
    /// Something answered, but not with this chain's magic: another chain, or another service.
    WrongNetwork,
    /// It answered under this chain's magic with something the protocol does not allow.
    Malformed,
    /// The connection could not be attempted from here: no free socket or port, or the host
    /// refused it. It says nothing of the endpoint, and many of them mean our own limits.
    Local,
}
