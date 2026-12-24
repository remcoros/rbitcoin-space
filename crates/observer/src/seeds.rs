//! Where a first round starts.

use std::time::Duration;

use tokio::net::lookup_host;
use tokio::task::JoinSet;
use tokio::time::timeout;

use crate::chain::Chain;
use crate::endpoint::Endpoint;

/// One seed's answer is waited for this long. A seed that is down costs a round nothing more.
const LOOKUP: Duration = Duration::from_secs(10);

/// The endpoints the chain's DNS seeds name now. An empty answer is possible: the seeds are
/// other people's servers. Every seed is asked together so a slow or dead one does not delay
/// the rest.
pub async fn resolve(chain: &Chain) -> Vec<Endpoint> {
    let port = chain.default_port;
    let mut lookups = JoinSet::new();
    for &seed in chain.dns_seeds {
        lookups.spawn(async move {
            match timeout(LOOKUP, lookup_host((seed, port))).await {
                Ok(Ok(addresses)) => addresses.filter_map(Endpoint::from_socket).collect(),
                _ => Vec::new(),
            }
        });
    }
    let mut found = Vec::new();
    while let Some(result) = lookups.join_next().await {
        if let Ok(endpoints) = result {
            found.extend(endpoints);
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}
