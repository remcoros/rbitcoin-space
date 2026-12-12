//! Optional, separately launched StartOS RPC reader. It mounts the node
//! cookie but neither the wallet nor any signer socket. Rebuild each request
//! for the fixed node endpoint. Never forward explorer headers or URLs.
use std::{convert::Infallible, env, net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode, Uri,
    body::Incoming,
    header::{AUTHORIZATION, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinSet, time::timeout};

use crate::{
    Error, Result,
    node::{authorization, endpoint},
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Read {
    jsonrpc: String,
    id: usize,
    method: String,
    params: Vec<Value>,
}

impl Read {
    // Match the exact methods in crates/node/src/rpc.rs. Batch calls have
    // a smaller allowlist. No proposal or long-poll mode for templates.
    fn allowed(&self, batch: bool) -> bool {
        let method = self.method.as_str();
        if batch {
            return self.jsonrpc == "2.0"
                && matches!(
                    method,
                    "getblockstats" | "getmempoolentry" | "getrawtransaction" | "getmempoolcluster"
                );
        }
        self.jsonrpc == "1.0"
            && match method {
                "getblocktemplate" => {
                    self.params == [json!({"mode":"template","rules":["segwit","signet"]})]
                }
                "getblockchaininfo"
                | "getblockheader"
                | "getblock"
                | "getblockhash"
                | "getblockstats"
                | "getchaintips"
                | "getdifficulty"
                | "getnetworkhashps"
                | "getmininginfo"
                | "getmempoolinfo"
                | "getrawmempool"
                | "getmempoolentry"
                | "getmempoolcluster"
                | "getmempoolancestors"
                | "getmempooldescendants"
                | "getmempoolfeeratediagram"
                | "gettxspendingprevout"
                | "estimatesmartfee"
                | "getnetworkinfo" => true,
                _ => false,
            }
    }
}

fn approved(input: &[u8]) -> Option<Bytes> {
    let output = if input.first() == Some(&b'[') {
        let calls: Vec<Read> = serde_json::from_slice(input).ok()?;
        if calls.is_empty()
            || calls.len() > ::node::rpc::MAX_BATCH
            || !calls.iter().all(|c| c.allowed(true))
        {
            return None;
        }
        serde_json::to_vec(&calls)
    } else {
        let call: Read = serde_json::from_slice(input).ok()?;
        if !call.allowed(false) {
            return None;
        }
        serde_json::to_vec(&call)
    };
    output.ok().map(Bytes::from)
}

struct Reader {
    client: Client<HttpConnector, Full<Bytes>>,
    url: Uri,
    cookie: PathBuf,
    local_auth: String,
}

impl Reader {
    async fn forward(
        &self,
        req: Request<Incoming>,
    ) -> std::result::Result<Response<Full<Bytes>>, StatusCode> {
        if req.method() != Method::POST
            || req.uri().path_and_query().map(|p| p.as_str()) != Some("/")
            || !req
                .headers()
                .get(AUTHORIZATION)
                .is_some_and(|h| h.as_bytes() == self.local_auth.as_bytes())
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let bytes = Limited::new(req.into_body(), 256 << 10)
            .collect()
            .await
            .map_err(|_| StatusCode::BAD_REQUEST)?
            .to_bytes();
        let body = approved(&bytes).ok_or(StatusCode::FORBIDDEN)?;
        let error = StatusCode::BAD_GATEWAY;
        let query = Request::post(&self.url)
            .header(CONTENT_TYPE, "application/json")
            .header(
                AUTHORIZATION,
                authorization(&self.cookie).map_err(|_| error)?,
            )
            .body(Full::new(body))
            .map_err(|_| error)?;
        let upstream = self.client.request(query).await.map_err(|_| error)?;
        let status = upstream.status();
        let bytes = Limited::new(
            upstream.into_body(),
            ::node::rpc::Limits::default().max_response_bytes,
        )
        .collect()
        .await
        .map_err(|_| error)?
        .to_bytes();
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(bytes))
            .map_err(|_| error)
    }
}

pub async fn run() -> Result<()> {
    let setting = |key| env::var(key).map_err(|_| Error::Policy);
    let port = setting("READER_PORT")?
        .parse::<u16>()
        .map_err(|_| Error::Policy)?;
    let password = setting("READER_PASSWORD")?;
    if !super::hex(&password, 64) || port == 0 {
        return Err(Error::Policy);
    }
    let reader = Arc::new(Reader {
        client: Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .retry_canceled_requests(false)
            .build_http(),
        url: endpoint(&setting("NODE_RPC")?)?,
        cookie: PathBuf::from(setting("NODE_COOKIE")?),
        local_auth: format!("Basic {}", STANDARD.encode(format!("explorer:{password}"))),
    });
    let listen = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let mut tasks = JoinSet::new();
    loop {
        // Four normal explorer permits plus room for startup and health checks.
        if tasks.len() >= 6 {
            tasks.join_next().await;
        }
        while tasks.try_join_next().is_some() {}
        let (socket, _) = listen.accept().await?;
        let reader = Arc::clone(&reader);
        tasks.spawn(async move {
            let handler = service_fn(move |request| {
                let reader = Arc::clone(&reader);
                async move {
                    Ok::<_, Infallible>(reader.forward(request).await.unwrap_or_else(|status| {
                        let mut reply = Response::new(Full::new(Bytes::new()));
                        *reply.status_mut() = status;
                        reply
                    }))
                }
            });
            let _ = timeout(
                Duration::from_secs(10),
                http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(socket), handler),
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explorer_reads_are_forwarded() {
        let call = |method: &str| json!({"method":method,"jsonrpc":"1.0","id":0,"params":[]});
        let batch =
            json!({"method":"getrawtransaction","jsonrpc":"2.0","id":0,"params":["11",false]});
        let template = json!({"method":"getblocktemplate","jsonrpc":"1.0","id":0,"params":[{"mode":"template","rules":["segwit","signet"]}]});
        for valid in [call("getblockchaininfo"), json!([batch]), template] {
            assert!(approved(valid.to_string().as_bytes()).is_some());
        }
        for blocked in [
            call("sendrawtransaction"),
            call("getblocktemplate"),
            call("unused"),
            json!([batch, call("unused")]),
            json!([]),
        ] {
            assert!(approved(blocked.to_string().as_bytes()).is_none());
        }
        assert!(approved(br#"{"id":0,"jsonrpc":"1.0","method":"getnetworkinfo","params":[],"method":"unused"}"#).is_none());
    }
}
