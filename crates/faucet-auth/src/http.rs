//! Single-use HTTPS connections to fixed provider endpoints. No redirects, retries or logs.
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::client::conn::http1;
use hyper::header::{ACCEPT, HOST, USER_AGENT};
use hyper::{Request, StatusCode};
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::AuthError::{self, Unavailable};

pub(crate) struct Http {
    tls: TlsConnector,
    #[cfg(any(test, feature = "test-provider"))]
    pub(crate) mock: Option<std::net::SocketAddr>,
}

impl Http {
    pub(crate) fn new() -> Result<Self, AuthError> {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|_| Unavailable)?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Ok(Self {
            tls: TlsConnector::from(Arc::new(config)),
            #[cfg(any(test, feature = "test-provider"))]
            mock: None,
        })
    }

    pub(crate) async fn json(
        &self,
        host: &'static str,
        builder: hyper::http::request::Builder,
        body: String,
    ) -> Result<Bytes, AuthError> {
        let request = builder
            .header(HOST, host)
            .header(USER_AGENT, "rbitcoin-space-faucet")
            .header(ACCEPT, "application/json")
            .body(Full::new(Bytes::from(body)))
            .map_err(|_| Unavailable)?;
        tokio::time::timeout(Duration::from_secs(5), async {
            #[cfg(any(test, feature = "test-provider"))]
            if let Some(mock) = self.mock {
                return send(
                    TcpStream::connect(mock).await.map_err(|_| Unavailable)?,
                    request,
                )
                .await;
            }
            let name = ServerName::try_from(host).map_err(|_| Unavailable)?;
            let tcp = TcpStream::connect((host, 443))
                .await
                .map_err(|_| Unavailable)?;
            let tls = self.tls.connect(name, tcp).await.map_err(|_| Unavailable)?;
            send(tls, request).await
        })
        .await
        .map_err(|_| Unavailable)?
    }
}

async fn send(
    io: impl AsyncRead + AsyncWrite + Unpin,
    request: Request<Full<Bytes>>,
) -> Result<Bytes, AuthError> {
    let (mut client, connection) = http1::Builder::new()
        .max_buf_size(32 * 1024)
        .handshake(TokioIo::new(io))
        .await
        .map_err(|_| Unavailable)?;
    let response = async move {
        let response = client
            .send_request(request)
            .await
            .map_err(|_| Unavailable)?;
        if response.status() != StatusCode::OK {
            return Err(Unavailable);
        }
        let body = Limited::new(response.into_body(), 64 * 1024);
        Ok(body.collect().await.map_err(|_| Unavailable)?.to_bytes())
    };
    // Drive both futures here so a timeout or cancelled request drops the socket too.
    tokio::pin!(response);
    tokio::select! {
        result = &mut response => result,
        _ = connection => response.await,
    }
}
