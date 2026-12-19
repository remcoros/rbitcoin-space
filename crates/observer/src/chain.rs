//! What tells one Bitcoin network from another on the wire.

/// A network's wire parameters and where a crawl of it may start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Chain {
    pub name: &'static str,
    /// The four bytes that open every message. A peer answering with others is on another chain.
    pub magic: [u8; 4],
    pub default_port: u16,
    /// Hosts whose DNS answers are nodes of this chain. Each is only a starting point: a round
    /// learns the rest from the peers themselves. Empty where the chain has none, and a round
    /// starts from what its caller brings.
    pub dns_seeds: &'static [&'static str],
}

impl Chain {
    pub const MAINNET: Chain = Chain {
        name: "mainnet",
        magic: [0xf9, 0xbe, 0xb4, 0xd9],
        default_port: 8333,
        dns_seeds: &[
            "seed.bitcoin.sipa.be",
            "dnsseed.bluematt.me",
            "seed.bitcoin.jonasschnelli.ch",
            "seed.btc.petertodd.net",
            "seed.bitcoin.sprovoost.nl",
            "dnsseed.emzy.de",
            "seed.bitcoin.wiz.biz",
            "seed.mainnet.achownodes.xyz",
        ],
    };
    pub const SIGNET: Chain = Chain {
        name: "signet",
        magic: [0x0a, 0x03, 0xcf, 0x40],
        default_port: 38333,
        dns_seeds: &[
            "seed.signet.bitcoin.sprovoost.nl",
            "seed.signet.achownodes.xyz",
        ],
    };
    pub const TESTNET4: Chain = Chain {
        name: "testnet4",
        magic: [0x1c, 0x16, 0x3f, 0x28],
        default_port: 48333,
        dns_seeds: &[
            "seed.testnet4.bitcoin.sprovoost.nl",
            "seed.testnet4.wiz.biz",
        ],
    };
    /// Testnet 5 (BIP 95). Nobody runs a DNS seed for it yet.
    pub const TESTNET5: Chain = Chain {
        name: "testnet5",
        magic: *b"FIVE",
        default_port: 18353,
        dns_seeds: &[],
    };
}
