# The network observer

`crates/observer` counts the Bitcoin nodes anyone can connect to, on the whole network and not only among our node's peers. It is a library: it measures and returns values, and stores and logs nothing. Nothing in the server calls it yet.

## What a round does

A node's own peers are a few dozen of the network's listeners, so no amount of watching them counts the network ([`STORE.md`](STORE.md#address_book_counts)). A round goes to the listeners instead:

1. It starts from seeds: what the chain's DNS seeds answer (`resolve`), or endpoints a caller kept from an earlier round.
2. It opens a connection to each endpoint and completes the ordinary Bitcoin handshake: our `version`, the peer's `version`, both `verack`s.
3. It asks for the addresses the peer knows (`getaddr`, as every node asks its peers), reads the answer and closes the connection.
4. Every address it has not heard before joins the queue. The round ends when the queue is empty or its time is up.

It sends no transaction or block and asks for none, relays nothing, and keeps no connection open after the answer. Our `version` claims no services and names us in its user agent, so an operator can tell who called.

Only the legacy (V1) transport is spoken. A node that accepts only the encrypted V2 transport closes the connection, and is counted under `closed`, not as reached.

## What is counted

| Term | Meaning |
|---|---|
| Endpoint | An address and a port. Two ports on one address are two endpoints; one machine on IPv4 and Tor is two |
| Known | Distinct endpoints heard of in the round, from the seeds or from peers |
| Tried | Endpoints a connection was attempted to. Each is tried once a round. Tried is reached, plus failed, plus the visits still open when a round ran out of time (`unfinished`) |
| Reached | Endpoints that sent a `version` under the chain's magic and acknowledged ours |
| Measured | Whether the round could reach the family at all. An unmeasured family has known endpoints and none tried |

An advertised address, an open port, a node of another chain or another service on the port earns nothing. A failure describes one visit: a timeout is not an outage. Nodes that accept no inbound connections are not seen at all, so the count is of reachable endpoints, never of all nodes or of operators.

A visit that fails has one cause:

| Cause | The visit |
|---|---|
| `unreachable` | The connection was refused or had no route |
| `connect_timeout` | The connection did not open in time |
| `closed` | The peer closed the connection before finishing the handshake |
| `silent` | The connection opened and the handshake did not finish in time |
| `wrong_network` | Something answered without this chain's magic: another chain, or another service |
| `malformed` | It answered under this chain's magic with something the protocol does not allow |
| `local` | This host could not open the connection: no free socket or port, or its own firewall. It says nothing of the endpoint, and many of them mean our own limits were hit |

What a reached peer reports (its user agent, protocol version and services) is its own claim, and the user agent is its own text: at most 256 bytes, to be shown only as text.

## Every address is a stranger's

Peers choose what they advertise, so each address is a stranger asking us to connect somewhere. The bounds:

| Bound | Value |
|---|---|
| Where a connection may go | A public IPv4 or IPv6 address, or a Tor v3 service. Private, loopback, link-local, shared (`100.64.0.0/10`), documentation, 6to4, Teredo and multicast ranges are refused, and so is an IPv4 address wrapped in IPv6 that fails the IPv4 test. Only an `Endpoint` can be dialled, and one cannot be built for a refused address |
| Which ports | 1024 and above on an IP address: lower ports belong to well-known services. Any but zero on a Tor service, whose ports are its own |
| Visits to one endpoint | One a round |
| Ports of one address | 8 a round (`MAX_PORTS`) beside the chain's default port, so a peer cannot point us at every port of someone else's machine, nor hide a node behind ports named first |
| Addresses taken from one peer | 2,000 (`MAX_LEARNED`): a full answer is 1,000 |
| Endpoints heard of in a round | `Limits::max_candidates`. Past it new addresses are dropped and the round reports `truncated` |
| Connections open at once | `Dial::slots`, for each family on its own |
| New connections a second | `Limits::dials_per_second` |
| Bytes read from one peer | 4 MiB, and 1 MiB a message |
| Time | `Timing` bounds each part of a visit, our own writes included, so a peer that stops reading cannot hold one open. `Limits::round` bounds the whole round |

A message we have no use for is read and dropped unparsed and unchecked. In one we do read, a list longer than the protocol allows, a wrong checksum or a field past its length ends the visit.

## Families

IPv4 and IPv6 are dialled over plain TCP (`Tcp`). A host with no IPv6 route gives IPv6 no slots, and the family is reported as unmeasured rather than as thousands of failures. Tor v3 addresses are learned and counted as known; no dialer reaches them yet. I2P, CJDNS and Tor v2 addresses are counted as `unsupported` and not kept.

## Tests

The crate's tests open no socket. `tests/lab.rs` builds a private network in memory whose peers speak through rust-bitcoin's message types, a second implementation of the protocol, and checks that a round finds exactly the listeners in it: every node from one seed, each once however often it is advertised, and none of a node of another chain, a web server, a mute listener, one that hangs up or one that never acknowledges. `src/wire.rs` checks our messages against rust-bitcoin's encoding in both directions, and that no truncated or altered message panics.

## A round against a real network

```sh
cargo run --release -p observer --example crawl -- signet
cargo run --release -p observer --example crawl -- mainnet 25 256 60   # minutes, connections, dials a second
```

It prints totals only: no address is printed or kept. It connects out from the machine it runs on to every public IPv4 endpoint the chain's peers advertise, so run it where that traffic is acceptable.

## Measured

On 2026-12-18, from one home connection with no IPv6 route: IPv4 only, V1 only. Both rounds ran to the end.

| | Signet | Mainnet |
|---|---|---|
| Seeds from DNS | 15 | 242 |
| Connections, dials a second | 64, 30 | 512, 100 |
| Time | 205 s | 2,187 s |
| IPv4 known and tried | 2,887 | 217,735 |
| IPv4 reached | 155 | 7,325 |
| Reached from the seeds, learned from peers | 10, 145 | 127, 7,198 |
| Connect timeout, unreachable | 2,483, 241 | 180,511, 29,100 |
| Closed, silent, wrong network, malformed | 8, 0, 0, 0 | 694, 92, 12, 1 |
| Reached that advertise the V2 transport | 137 | 6,247 |
| IPv6 and Tor v3 known, not tried | 1,259, 106 | 89,459, 18,189 |

Most advertised addresses are stale: one in thirty answered on mainnet. That is the cost of a round, and why its time and its dials are bounded rather than its list filtered: an address is not known to be dead until it is tried. The 694 that closed the connection are where V2-only nodes would be. These figures were not compared with another observer's.
