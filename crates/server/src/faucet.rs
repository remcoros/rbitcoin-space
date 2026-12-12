//! Browser-only Testnet5 faucet. The signer is a separate process with its own
//! settings and wallet. Only the constrained claims socket is mounted here.

use std::{fmt, net::SocketAddr, sync::Arc, time::Duration};

use crate::limits::Client;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, State, rejection::JsonRejection};
use axum::http::header::{CACHE_CONTROL, ORIGIN, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use bitcoin::hex::FromHex;
use faucet_auth::{Auth, AuthError, Session, cookie, generate_csrf};
use faucet_protocol::{Reply, Request, Status, WebConfig};
use serde::Deserialize;
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::Semaphore;
use tower_http::set_header::SetResponseHeaderLayer;

const CSRF_COOKIE: &str = "__Host-faucet-csrf";
const PAGE: &str = "/testnet5/faucet";

pub struct Faucet {
    auth: Option<Auth>,
    version: String,
    min_age_months: u32,
    socket: String,
    offline: Status,
    slots: Semaphore,
    reads: Semaphore,
}

impl fmt::Debug for Faucet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Faucet { .. }")
    }
}

impl Faucet {
    pub fn load(path: &str) -> Result<Self, String> {
        let raw = std::fs::read(path).map_err(|_| "Cannot read FAUCET_CONFIG")?;
        let config: WebConfig =
            serde_json::from_slice(&raw).map_err(|_| "Invalid FAUCET_CONFIG")?;
        if !std::path::Path::new(&config.socket).is_absolute()
            || config.version.is_empty()
            || config.version.len() > 128
            || !config.version.is_ascii()
        {
            return Err("Invalid faucet socket or policy version".into());
        }
        if !(1_000..=100_000_000).contains(&config.payout)
            || config.repeat_days > 36_500
            || config.min_age_months > 1_200
        {
            return Err("Invalid faucet payout or account policy".into());
        }
        if config.origin.is_some() != config.proxy.is_some() {
            return Err("Configure both faucet origin and proxy, or neither".into());
        }
        let version = config.version.clone();
        let socket = config.socket.clone();
        let min_age_months = config.min_age_months;
        let offline = Status {
            version: version.clone(),
            payable_lengths: Vec::new(),
            state: "unavailable".into(),
            payout: config.payout,
            balance: None,
            return_address: None,
            repeat_days: config.repeat_days,
            eligible: false,
            receipts: Vec::new(),
        };
        // A deliberately unconfigured origin is a supported read-only mode.
        // Never treat bad credentials as a successful, anonymous installation.
        let key = <[u8; 32]>::from_hex(&config.identity_key)
            .ok()
            .filter(|v| *v != [0; 32])
            .ok_or("Invalid faucet identity key")?;
        let auth = match Auth::new(config, key) {
            Ok(auth) => Some(auth),
            Err(AuthError::Disabled) => None,
            Err(_) => return Err("Invalid faucet sign-in settings".into()),
        };
        Ok(Self {
            auth,
            version,
            min_age_months,
            socket,
            offline,
            slots: Semaphore::new(16),
            reads: Semaphore::new(6),
        })
    }

    fn ingress(&self, peer: SocketAddr, headers: &HeaderMap) -> Option<&Auth> {
        self.auth
            .as_ref()
            .filter(|auth| auth.ingress(headers, peer.ip()))
    }

    /// The pre-login cookie is a double-submit token. After login only the
    /// token bound to the server session can authorize a mutation.
    fn authorize(
        &self,
        peer: SocketAddr,
        headers: &HeaderMap,
    ) -> Result<(&Auth, Option<Session>), Problem> {
        let auth = self.ingress(peer, headers).ok_or(Problem("origin"))?;
        let mut tokens = headers.get_all("x-faucet-csrf").iter();
        let token = tokens
            .next()
            .and_then(|v| v.to_str().ok())
            .ok_or(Problem("origin"))?;
        if !auth.same_origin(headers) || tokens.next().is_some() {
            return Err(Problem("origin"));
        }
        let session = auth.session(headers, &self.version);
        let valid = match &session {
            Some(s) => s.check_csrf(token),
            None => cookie(headers, CSRF_COOKIE)
                .is_some_and(|expected| bool::from(token.as_bytes().ct_eq(expected.as_bytes()))),
        };
        if !valid {
            return Err(Problem("signed_out"));
        }
        Ok((auth, session))
    }

    async fn request(&self, request: Request) -> Result<Reply, Problem> {
        // Leave signer connections for actual claims even when balance
        // checks are slow. No permit means nothing has been sent yet.
        let _read = if matches!(request, Request::Claim { .. }) {
            None
        } else {
            Some(self.reads.try_acquire().map_err(|_| Problem("busy"))?)
        };
        let _slot = self.slots.try_acquire().map_err(|_| Problem("busy"))?;
        let reply = tokio::time::timeout(Duration::from_secs(8), exchange(&self.socket, request))
            .await
            .map_err(|_| Problem("unavailable"))?
            .map_err(|_| Problem("unavailable"))?;
        // Never propagate arbitrary strings, paths or upstream error details.
        if let Some(reason) = reply.problem.as_deref() {
            let code = [
                "invalid_address",
                "fee",
                "stale",
                "ineligible",
                "paused",
                "recovery",
                "unfunded",
                "waiting",
                "limit",
                "retired",
            ]
            .into_iter()
            .find(|code| *code == reason)
            .unwrap_or("unavailable");
            return Err(Problem(code));
        }
        Ok(reply)
    }
}

async fn exchange(socket: &str, request: Request) -> std::io::Result<Reply> {
    let mut stream = UnixStream::connect(socket).await?;
    let mut bytes = serde_json::to_vec(&request)?;
    bytes.push(b'\n');
    stream.write_all(&bytes).await?;
    let mut response = Vec::new();
    BufReader::new(stream.take(65_536))
        .read_until(b'\n', &mut response)
        .await?;
    if response.last() != Some(&b'\n') {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(serde_json::from_slice(&response)?)
}

struct Problem(&'static str);

impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        let status = match self.0 {
            "origin" => StatusCode::FORBIDDEN,
            "signed_out" => StatusCode::UNAUTHORIZED,
            "invalid" | "invalid_address" => StatusCode::BAD_REQUEST,
            "unavailable" | "busy" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::CONFLICT,
        };
        (status, Json(json!({"problem":self.0}))).into_response()
    }
}

pub(crate) fn routes(faucet: Arc<Faucet>) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::temporary("/testnet5/") }))
        .route("/faucet", get(|| async { Redirect::temporary(PAGE) }))
        .route("/testnet5/app/faucet", get(status))
        .route("/testnet5/app/faucet/login", post(login))
        .route("/testnet5/app/faucet/logout", post(logout))
        .route("/testnet5/app/faucet/claim", post(claim))
        .route("/testnet5/app/faucet/receipt", post(receipt))
        .route("/auth/callback/{provider}", get(callback))
        .layer(DefaultBodyLimit::max(1024))
        .layer(SetResponseHeaderLayer::overriding(
            CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        ))
        .with_state(faucet)
}

type Action = Result<Response, Problem>;
type Payload<T> = Result<Json<T>, JsonRejection>;

async fn status(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Action {
    let auth = f
        .ingress(peer, &headers)
        .filter(|a| !headers.contains_key(ORIGIN) || a.same_origin(&headers));
    let session = auth.and_then(|a| a.session(&headers, &f.version));
    let mut status = f
        .request(Request::Status {
            account: session.as_ref().map(|session| session.account.clone()),
        })
        .await
        .ok()
        .and_then(|r| r.status)
        // During settings changes never quote one instance's amount under
        // another's version. Offline browsers can still end a session.
        .filter(|s| {
            s.version == f.version
                && s.payout == f.offline.payout
                && s.repeat_days == f.offline.repeat_days
        })
        .unwrap_or_else(|| f.offline.clone());
    // Logout or expiry may have invalidated the session during the signer call.
    let session = session.filter(|s| {
        auth.and_then(|a| a.session(&headers, &f.version))
            .is_some_and(|active| active.check_csrf(&s.csrf))
    });
    if session.is_none() {
        status.receipts.clear();
    }
    let mut set_cookie = None;
    let csrf = if let Some(s) = &session {
        Some(s.csrf.clone())
    } else if auth.is_some() {
        Some(if let Some(token) = cookie(&headers, CSRF_COOKIE) {
            token.to_owned()
        } else {
            let token = generate_csrf().map_err(|_| Problem("unavailable"))?;
            set_cookie = Some(format!(
                "{CSRF_COOKIE}={token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800"
            ));
            token
        })
    } else {
        None
    };
    let mut response = Json(json!({
        "status":status,
        "providers":auth.map(Auth::providers).unwrap_or_default(),
        "session_remaining":session.as_ref().map(|s| s.expires.saturating_duration_since(tokio::time::Instant::now()).as_secs().max(1)),
        "provider":session.map(|s| s.provider),
        "version":f.version,
        "secure":auth.is_some(),
        "min_age_months":f.min_age_months,
        "csrf":csrf
    }))
    .into_response();
    if let Some(cookie) = set_cookie {
        response.headers_mut().insert(
            SET_COOKIE,
            HeaderValue::from_str(&cookie).map_err(|_| Problem("unavailable"))?,
        );
    }
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    provider: String,
}

async fn login(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    client: Option<Extension<Client>>,
    payload: Payload<Login>,
) -> Action {
    let (auth, _) = f.authorize(peer, &headers)?;
    let Json(input) = payload.map_err(|_| Problem("invalid"))?;
    let flow = auth
        .begin(
            &input.provider,
            &headers,
            &f.version,
            client.map_or_else(
                || crate::limits::client_key(peer.ip()),
                |c| crate::limits::client_key(c.addr),
            ),
        )
        .map_err(|e| match e {
            AuthError::Busy => Problem("busy"),
            AuthError::Unavailable => Problem("unavailable"),
            _ => Problem("invalid"),
        })?;
    Ok(([(SET_COOKIE, flow.cookie)], Json(json!({"url":flow.url}))).into_response())
}

async fn callback(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    client: Option<Extension<Client>>,
    method: Method,
    uri: Uri,
) -> Action {
    let auth = f.ingress(peer, &headers).ok_or(Problem("origin"))?;
    if method != Method::GET || uri.path() != format!("/auth/callback/{provider}") {
        return Err(Problem("invalid"));
    }
    let deadline = client.map_or_else(
        || tokio::time::Instant::now() + Duration::from_secs(8),
        |c| c.deadline - Duration::from_millis(100),
    );
    match auth
        .callback(
            &provider,
            &headers,
            uri.query().unwrap_or_default(),
            &f.version,
            deadline,
        )
        .await
    {
        Ok(cookie) => Ok(([(SET_COOKIE, cookie)], Redirect::to(PAGE)).into_response()),
        Err(error) => {
            let code = match error {
                AuthError::Cancelled => "denied",
                AuthError::Invalid => "expired",
                AuthError::Provider => "provider",
                AuthError::Age => "age",
                _ => "auth",
            };
            Ok(Redirect::to(&format!("{PAGE}?error={code}")).into_response())
        }
    }
}

async fn logout(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Action {
    let (auth, _) = f.authorize(peer, &headers)?;
    Ok(([(SET_COOKIE, auth.logout(&headers))], Json(json!({}))).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    address: String,
    id: String,
    version: String,
}

async fn claim(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    payload: Payload<Claim>,
) -> Action {
    let session = f
        .authorize(peer, &headers)?
        .1
        .ok_or(Problem("signed_out"))?;
    let Json(input) = payload.map_err(|_| Problem("invalid"))?;
    if input.version != f.version {
        return Err(Problem("stale"));
    }
    if !valid_id(&input.id) {
        return Err(Problem("invalid"));
    }
    if !input.address.to_ascii_lowercase().starts_with("tb1")
        || input.address.len() > 90
        || !input.address.is_ascii()
    {
        return Err(Problem("invalid_address"));
    }
    let receipt = f
        .request(Request::Claim {
            account: session.account,
            address: input.address,
            id: input.id,
            version: input.version,
        })
        .await?
        .receipt
        .ok_or(Problem("unavailable"))?;
    f.authorize(peer, &headers)?
        .1
        .ok_or(Problem("signed_out"))?;
    Ok(Json(json!({"receipt":receipt})).into_response())
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    id: String,
}

// The ID stays in the POST body, out of URLs and caches. This operation
// can only read the authenticated account's journal, even while paused.
async fn receipt(
    State(f): State<Arc<Faucet>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    payload: Payload<Lookup>,
) -> Action {
    let session = f
        .authorize(peer, &headers)?
        .1
        .ok_or(Problem("signed_out"))?;
    let Json(input) = payload.map_err(|_| Problem("invalid"))?;
    if !valid_id(&input.id) {
        return Err(Problem("invalid"));
    }
    let reply = f
        .request(Request::Receipt {
            account: session.account,
            id: input.id.clone(),
        })
        .await?;
    f.authorize(peer, &headers)?
        .1
        .ok_or(Problem("signed_out"))?;
    if reply.receipt.as_ref().is_some_and(|r| r.id != input.id) {
        return Err(Problem("unavailable"));
    }
    Ok(Json(json!({"receipt":reply.receipt})).into_response())
}

#[cfg(test)]
mod tests;
