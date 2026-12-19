//! How a crawl opens a connection.

use std::future::Future;
use std::io::ErrorKind;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::Failure;
use crate::endpoint::{Endpoint, Family};

/// Opens connections for a crawl, and says how many of each family it will hold open at once.
pub trait Dial: Send + Sync + 'static {
    type Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static;

    /// Connections of `family` open at once. Zero means this dialer cannot reach the family: its
    /// endpoints are counted as known and never tried.
    fn slots(&self, family: Family) -> usize;

    /// Opens a connection to `endpoint`, within a time limit of the dialer's own.
    fn dial(
        &self,
        endpoint: Endpoint,
    ) -> impl Future<Output = Result<Self::Stream, Failure>> + Send;
}

/// Plain TCP, for IPv4 and IPv6. It cannot reach Tor.
#[derive(Clone, Copy, Debug)]
pub struct Tcp {
    pub connect: Duration,
    pub ipv4: usize,
    /// Zero on a host with no IPv6 route: IPv6 is then reported as unmeasured, not as failures.
    pub ipv6: usize,
}

impl Dial for Tcp {
    type Stream = TcpStream;

    fn slots(&self, family: Family) -> usize {
        match family {
            Family::Ipv4 => self.ipv4,
            Family::Ipv6 => self.ipv6,
            Family::OnionV3 => 0,
        }
    }

    async fn dial(&self, endpoint: Endpoint) -> Result<TcpStream, Failure> {
        let Some(socket) = endpoint.socket() else {
            return Err(Failure::Unreachable);
        };
        match timeout(self.connect, TcpStream::connect(socket)).await {
            Ok(Ok(stream)) => {
                // Our messages are a few small writes: none should wait to be batched.
                let _ = stream.set_nodelay(true);
                Ok(stream)
            }
            Ok(Err(error)) => Err(match error.kind() {
                ErrorKind::TimedOut => Failure::ConnectTimeout,
                ErrorKind::ConnectionRefused
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::HostUnreachable
                | ErrorKind::NetworkUnreachable => Failure::Unreachable,
                // Out of sockets or ports, or refused by this host: not the endpoint's doing.
                _ => Failure::Local,
            }),
            Err(_) => Err(Failure::ConnectTimeout),
        }
    }
}
