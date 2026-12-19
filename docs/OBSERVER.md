# The network observer

`crates/observer` counts the Bitcoin nodes anyone can connect to, on the whole network and not only among our node's peers. It is a library: it measures and returns values, and stores and logs nothing. The server runs it [when asked to](#in-the-server).

## What a round does

A node's own peers are a few dozen of the network's listeners, so no amount of watching them counts the network ([`STORE.md`](STORE.md#address_book_counts)). A round goes to the listeners instead:

1. It starts from seeds: what the chain's DNS seeds answer (`resolve`), or endpoints its caller brings. Testnet 5 has no DNS seeds, so a round of it always starts from the second.
2. It opens a connection to each endpoint and completes the ordinary Bitcoin handshake: our `version`, the peer's `version`, both `verack`s. It speaks either transport ([below](#two-transports)).
3. It asks for the addresses the peer knows (`getaddr`, as every node asks its peers), reads the answer and closes the connection.
4. Every address it has not heard before joins the queue. The round ends when the queue is empty or its time is up.

It sends no transaction or block and asks for none, relays nothing, and keeps no connection open after the answer. Our `version` claims no services and names us in its user agent, so an operator can tell who called.

## Two transports

Bitcoin nodes speak the legacy transport in the clear (V1), the encrypted one of BIP 324 (V2), or both. Most accept both; rbitcoin accepts only V2, and older nodes only V1. A round that spoke one would not see the other's nodes, so it speaks both:

- An endpoint is first tried on the transport its advertisement names: V2 when the address came with the service bit that says so (`P2P_V2`, bit 11), V1 otherwise. A seed from DNS comes with no such bit and is tried on V1 first; one from a node's address book comes with the bit that node heard.
- When the connection opens and the handshake then fails in a way the wrong transport explains, the endpoint is tried once more on the other, over a new connection. From V1 that is a peer that hangs up. From V2 it is one that hangs up, answers with something that is not a key exchange, or says nothing.
- An endpoint that does not accept the connection is not tried again. No endpoint gets more than two connections in a round, and it is counted once: as reached on the transport that worked, or as one failure. Of two failures the V1 one is kept, because only V1 can tell a node of another chain from a closed door.

A second connection waits its turn at the round's dial rate like any other, ahead of endpoints not yet tried, and the bytes the endpoint may send are counted over both.

The encrypted transport hides the messages from the network in between. It proves nothing about who the peer is, and the round sends nothing secret: it is spoken because some nodes accept nothing else. The cipher and key exchange come from the [`bip324`](https://crates.io/crates/bip324) crate. The reads around them are the crawler's own and are bounded like the rest: a peer may send at most 4,095 random bytes before its marker, which is the protocol's limit, and 16 decoy packets before its first real one, which is ours, and every byte counts against the same budget as a V1 message.

## What is counted

| Term | Meaning |
|---|---|
| Endpoint | An address and a port. Two ports on one address are two endpoints; one machine on IPv4 and Tor is two |
| Known | Distinct endpoints heard of in the round, from the seeds or from peers |
| Tried | Endpoints a connection was attempted to. Each is tried once a round. Tried is reached, plus failed, plus the visits still open when a round ran out of time (`unfinished`) |
| Reached | Endpoints that sent a `version` under the chain's magic and acknowledged ours, on either transport. Each sighting records which |
| Measured | Whether the round could reach the family at all. An unmeasured family has known endpoints and none tried |

An advertised address, an open port, a node of another chain or another service on the port earns nothing. A failure describes one visit: a timeout is not an outage. Nodes that accept no inbound connections are not seen at all, so the count is of reachable endpoints, never of all nodes or of operators.

A visit that fails has one cause:

| Cause | The visit |
|---|---|
| `unreachable` | The connection was refused or had no route |
| `connect_timeout` | The connection did not open in time |
| `closed` | The peer closed the connection before finishing the handshake. When both transports were tried, this is what happened on V1 |
| `silent` | The connection opened and the handshake did not finish in time |
| `wrong_network` | Something answered without this chain's magic: another chain, or another service |
| `malformed` | It answered under this chain's magic with something the protocol does not allow |
| `local` | This host could not open the connection: no free socket or port, or its own firewall. It says nothing of the endpoint, and many of them mean our own limits were hit |

What a reached peer reports (its user agent, protocol version and services) is its own claim, and the user agent is its own text: at most 256 bytes, to be shown only as text.

## Every address is a stranger's

Peers choose what they advertise, so each address is a stranger asking us to connect somewhere. The bounds:

| Bound | Value |
|---|---|
| Where a connection may go | A public IPv4 or IPv6 address, or a Tor v3 service through the operator's Tor client ([families](#families)). Private, loopback, link-local, shared (`100.64.0.0/10`), documentation, 6to4, Teredo and multicast ranges are refused, and so is an IPv4 address wrapped in IPv6 that fails the IPv4 test. Only an `Endpoint` can be dialled, and one cannot be built for a refused address |
| Which ports | 1024 and above on an IP address: lower ports belong to well-known services. Any but zero on a Tor service, whose ports are its own |
| Visits to one endpoint | One a round, of at most two connections ([two transports](#two-transports)) |
| Ports of one address | 8 a round (`MAX_PORTS`) beside the chain's default port, so a peer cannot point us at every port of someone else's machine, nor hide a node behind ports named first |
| Addresses taken from one peer | 2,000 (`MAX_LEARNED`): a full answer is 1,000 |
| Endpoints heard of in a round | `Limits::max_candidates`. Past it new addresses are dropped and the round reports `truncated` |
| Connections open at once | `Dial::slots`, for each family on its own. A family can also have a limit it shares with other crawls (`Dial::try_place`: each Tor client's, where there are several): a visit takes its place there before it is counted or opened, and a crawl with no place waits its turn without holding up its other families |
| New connections a second | `Limits::dials_per_second`, second connections included |
| Bytes read from one endpoint | 4 MiB a round over its connections, and 1 MiB a message |
| Time | `Timing` bounds each part of a visit, our own writes included, so a peer that stops reading cannot hold one open. `Limits::round` bounds the whole round |

A message we have no use for is read and dropped unparsed and unchecked. In one we do read, a list longer than the protocol allows, a wrong checksum or a field past its length ends the visit.

## Families

IPv4 and IPv6 are dialled over plain TCP (`Tcp`). A host with no IPv6 route gives IPv6 no slots, and the family is reported as unmeasured rather than as thousands of failures. I2P, CJDNS and Tor v2 addresses are counted as `unsupported` and not kept.

Tor v3 services are dialled through a Tor client's SOCKS port (`Tor`), where the operator runs one. With several clients each visit goes to the one with the fewest of this round's visits open, equals taking turns, and each keeps its own limit. A client that has stopped fails each visit at once, so it would always look the least busy: after three visits in a row that fail on our side, and while another client works, it is tried with one visit at a time, half a minute after the last one failed, until one ends some other way. A peer advertises a service as its 32-byte key. We write the service's name from the key ourselves (`src/onion.rs`: the key, a two-byte SHA3-256 checksum and the version, in base32) and ask the client for that name and port, so nothing a peer wrote is sent to the client as text. An IP address is never sent through the client, and a Tor service is never dialled without it. With no client the family has no slots: its addresses are learned and counted as known, and it is reported as unmeasured.

What the client says of a service is counted like a TCP connection's end, whether it says it in SOCKS's own codes, as C Tor does, or in Tor's codes for services, as Arti does. No such service, nothing on that port, a failed introduction or rendezvous, or a key that is no valid service's, which a peer is free to advertise, is `unreachable`. Tor giving up the wait is a connect timeout, and so is our own limit running out (`Tor::connect`), which is longer than TCP's because Tor finds a service and meets it over several relays. A client that is gone, busy past that limit, or answers with something that is not a whole SOCKS reply is our own trouble and is `local`, as a full socket table is. The stream the client hands back is the service's own: both transports and every bound above apply to it unchanged.

## In the server

With [`{NET}_CRAWL_ENABLED=true`](CONFIG.md#network-observer) the server runs rounds for that network (`crates/server/src/nodes/network.rs`), on any network but regtest. It is off by default.

| | |
|---|---|
| When | The first round a minute after start, then one every six hours, counted from the start of the last round kept. A restart does not bring a round forward, rounds missed while the server was down are not made up, and no round starts while the store is not accepting writes ([`STORE.md`](STORE.md#chain)) |
| Seeds | What the chain's DNS seeds answer at the start of each round. Testnet 5 has none, so its rounds start from the configured node's address book instead: one `getnodeaddresses` a round, of which only the addresses a round may dial are taken. No address is kept from one round to the next |
| Connections | 512 open at once to IPv4 and 256 to IPv6, 100 new ones a second over every family, 5 s to open one |
| IPv6 | Dialled only when the host's routing table has a route to an IPv6 seed. Otherwise the family is kept as unmeasured |
| Tor | With [`CRAWL_TOR_PROXY`](CONFIG.md#network-observer) set, 48 services at once through each Tor client it names, over every network's round together since they share the clients, and 30 s to reach one. Each round first looks each client's name up (5 s) and asks whether it is there, at each address the name resolves to, the first eight at most (15 s in all). A client's limit is the same in every round. Each name is taken as a client of its own, so one client must be named once: when two names answer at one address, Tor is left out of the round and that is logged (`same_client`). A client that does not answer is left out of that round; when none answers the family is left unmeasured for that round and that is logged as [`network_tor_unavailable`](LOGGING.md). A round in which more than half of the Tor visits failed on our side, after a client that answered at the start, is logged the same way (`lost`); the round is kept as it is, with those visits under our own failures. Without the setting, counted as known and not dialled |
| Round | At most 1,000,000 endpoints heard of and two hours. A round cut off by time is kept and marked incomplete |
| Our name | `/rbitcoin.space:<version>/` as the user agent, so a node's operator can tell who called |

What is kept of a round is one row of counts ([`STORE.md`](STORE.md#network_rounds)): the totals of each family, the failures by cause, how many were reached over V2, two rankings of what the reached nodes say they run, and where the reached IPv4 and IPv6 endpoints are: counts by country and by network from the bundled DB-IP databases, looked up in memory before the addresses are dropped. The addresses a round heard of and reached exist only in memory while it runs and are dropped once they are counted. They are never written to disk, logged or served.

A round that reached nothing is not kept, since it measured this host's connection and not the network, and is logged as [`network_round_failed`](LOGGING.md); a kept round is logged as `network_round_finished`. After a failure the next try is 5 minutes later, doubling up to an hour. The rounds kept are served as one report ([`API.md`](API.md#public-network)).

## Tests

The crate's tests open no socket: the SOCKS exchange with a Tor client is checked over an in-memory pipe, and the service names against published ones and Python's SHA3-256. `tests/lab.rs` builds a private network in memory whose peers speak through rust-bitcoin's message types, a second implementation of the protocol, and checks that a round finds exactly the listeners in it: every node from one seed, each once however often it is advertised, and none of a node of another chain, a web server, a mute listener, one that hangs up or one that never acknowledges. Its V2 peers answer through the `bip324` crate's responder, with random bytes and a decoy before their first packet: a node that accepts only V2 is reached on the second connection, an advertised transport is tried first, and a key exchange that never ends is given up. `src/wire.rs` checks our messages against rust-bitcoin's encoding in both directions, and that no truncated or altered message panics.

## A round against a real network

```sh
cargo run --release -p observer --example crawl -- signet
cargo run --release -p observer --example crawl -- mainnet 25 256 60   # minutes, connections, dials a second
```

It prints totals only: no address is printed or kept. It connects out from the machine it runs on to every public IPv4 endpoint the chain's peers advertise, so run it where that traffic is acceptable.

With a Tor client running, name its SOCKS port and the round visits Tor services through it too. Several clients are named with commas between them:

```sh
TOR_PROXY=127.0.0.1:9050 cargo run --release -p observer --example crawl -- signet
```

## Measured

On 2026-12-18, from one home connection with no IPv6 route, so IPv4 only. Every round ran to the end.

| | Signet, V1 only | Signet, both transports | Mainnet, V1 only | Mainnet, both transports |
|---|---|---|---|---|
| Seeds from DNS | 15 | 14 | 242 | 245 |
| Connections, dials a second | 64, 30 | 256, 50 | 512, 100 | 512, 100 |
| Time | 205 s | 64 s | 2,187 s | 2,189 s |
| IPv4 known and tried | 2,887 | 2,891 | 217,735 | 217,564 |
| IPv4 reached | 155 | 156 | 7,325 | 7,335 |
| Reached over V2, over V1 | 0, 155 | 132, 24 | 0, 7,325 | 5,792, 1,543 |
| Reached from the seeds, learned from peers | 10, 145 | 7, 149 | 127, 7,198 | 137, 7,198 |
| Connect timeout, unreachable | 2,483, 241 | 2,486, 244 | 180,511, 29,100 | 180,221, 29,239 |
| Closed, silent, wrong network, malformed | 8, 0, 0, 0 | 5, 0, 0, 0 | 694, 92, 12, 1 | 672, 84, 12, 1 |
| Reached that advertise the V2 transport | 137 | 138 | 6,247 | 6,259 |
| IPv6 and Tor v3 known, not tried | 1,259, 106 | 1,269, 106 | 89,459, 18,189 | 90,078, 18,152 |

Most advertised addresses are stale: one in thirty answered on mainnet. That is the cost of a round, and why its time and its dials are bounded rather than its list filtered: an address is not known to be dead until it is tried.

Filtering was tried. On 2026-12-19, a mainnet round that skipped every address advertised as last seen more than 48 hours before took 596 s where the round before it took 2,200 s, and reached 7,187 nodes where that one reached 7,319: 132 fewer. In the unfiltered round 114 of the nodes reached had no advertisement newer than 48 hours. The filtered round tried 56,304 addresses of the 216,713 it knew. So nothing is skipped. Visiting those addresses first was tried too and left out: an address a peer dated old could then be left out of a round that ran out of time.

Speaking both transports reaches nodes that V1 alone counts as closed. On signet an rbitcoin node, which accepts only V2, and two bridges appeared, and the closed count fell from 8 to 5. On mainnet six rbitcoin nodes appeared and the closed count fell from 694 to 672. The rounds ran minutes to hours apart, so their totals differ by more than the transport. Four in five of the nodes reached on mainnet were spoken to over V2. These figures were not compared with another observer's.

Testnet 5 is small. A round in the server on the same day started from the 85 addresses in its node's address book, heard of 129 IPv4 endpoints and reached 12 of them in 7 seconds, all over V2: ten Bitcoin Core 32.1.0, one 32.99.0 and one rbitcoin.

### Through Tor

On 2026-12-19, from the same connection, through C Tor 0.4.9.17 in a container beside the round.

Signet, in the server: a round of 47 s knew of 113 Tor services, tried them all and reached 38. 69 were unreachable, 6 timed out and none failed on our side. With IPv4's 155 the round reached 193.

On mainnet the Tor client is the limit, and a round that asks too much of it counts the client and not the network. C Tor does this work on one thread. Ten-minute stretches of a mainnet round, each with a client of its own:

| Client, services at once | Visits | Reached | Timed out | The client's CPU, of one core |
|---|---|---|---|---|
| C Tor, 32 | 1,921 | 76.3% | 0.8% | 33 to 42% |
| C Tor, 48 | 2,607 | 75.3% | 0.6% | 63 to 100% |
| C Tor, 64 | 2,424 | 74.5% | 2.1% | 100% |
| C Tor with `MaxCircuitDirtiness 60`, 64 | 3,892 | 73.5% | 0.7% | 62 to 80% |
| C Tor with `MaxCircuitDirtiness 60`, 96 | 4,374 | 74.2% | 1.6% | 85 to 100% |
| Arti 2.5.1, 64 | 4,612 | 65.4% | 0.5% | 14 to 19%, over several threads |
| Arti 2.5.1, 128 | 8,472 | 69.4% | 0.6% | 33 to 42%, over several threads |

C Tor's load grows with the circuits it holds open. By default it keeps a circuit for reuse until ten minutes after its last use, and a round never comes back to a service. With that limit at one minute (`MaxCircuitDirtiness 60`, which [`compose.crawl.yml`](../deploy/compose.crawl.yml) sets) it retires them sooner and carries about twice the visits. Past its one core it falls behind: services that would have answered time out, and it visits fewer in the same time, not more. Hence 48 at once in the server.

Arti carries several times the visits with CPU to spare, and answers in Tor's own codes, which the dialer reads. It found fewer of the same services, though: of the first 2,500 connections asked for, 76% opened through Arti in each of two runs, against 81% and 82% through C Tor. Its memory grew by about 65 MB a minute at 128 at once, to 666 MB after ten minutes. So the compose file runs C Tor.

A whole mainnet round at 48 at once, run from the example through C Tor with `MaxCircuitDirtiness 60`, ended complete after 4,447 s: 74 minutes of the two hours a round may take. It knew of 19,936 Tor services, tried them all and reached 12,428. 6,566 were unreachable, 580 closed the connection, 294 timed out, 68 were silent and none failed on our side. That is three in five over a whole round, against three in four in the ten-minute stretches above. With IPv4's 7,343 of 228,328 the round reached 19,771 endpoints, 16,478 of them over V2. The Tor client used 28 to 79% of its one core, read every five minutes, and its memory rose from 142 MB to 577 MB, levelling off in the last ten minutes. It kept that memory once the round was over: 554 MB three quarters of an hour later, with nothing asked of it.

With four such clients named in `CRAWL_TOR_PROXY`, 192 services at once in all, a whole mainnet round the same day ended complete after 2,531 s, 42 minutes: what 100 dials a second allow for that many endpoints, so Tor no longer set its length. The Tor services were done after about 22 minutes: 12,319 reached of 19,822, with 6,095 unreachable, 769 timed out, 557 closed, 82 silent and none failed on our side. That is 109 fewer reached than through one client and 475 more timed out, in one round each. IPv4 reached 7,356 of 229,017. Each client used up to 73% of its core while Tor services were visited and held 165 to 212 MB after.

Those rounds waited 8 s for a peer's addresses and 1 s after an answer for the rest of it. A visit now waits 5 s and 150 ms, since each wait holds one of Tor's few places. Through one client a whole round with those waits ended complete after 3,980 s, 66 minutes where 74 were needed: 12,462 of 19,855 Tor services reached and 7,336 of 228,180 IPv4 endpoints, the same as the round above within 34 nodes. It was measured on an earlier version of this change, which also visited recently seen addresses first. The cost is a peer whose answer comes after 5 s, or in parts more than 150 ms apart: the late part is not read. A round bound by the dial rate, as IPv4 alone is, takes as long as before.
