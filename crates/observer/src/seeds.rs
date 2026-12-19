//! Where a first round starts.

use std::time::Duration;

use tokio::net::lookup_host;
use tokio::time::timeout;

use crate::chain::Chain;
use crate::endpoint::Endpoint;

/// One seed's answer is waited for this long. A seed that is down costs a round nothing more.
const LOOKUP: Duration = Duration::from_secs(10);

/// The endpoints the chain's DNS seeds name now. An empty answer is possible: the seeds are
/// other people's servers.
pub async fn resolve(chain: &Chain) -> Vec<Endpoint> {
    let mut found = Vec::new();
    for seed in chain.dns_seeds {
        if let Ok(Ok(addresses)) = timeout(LOOKUP, lookup_host((*seed, chain.default_port))).await {
            found.extend(addresses.filter_map(Endpoint::from_socket));
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}
