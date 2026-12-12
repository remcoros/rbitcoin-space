//! Browser-bound OAuth flows. Only an opaque account code survives sign-in.
//! All state lives in this process, so restart, restore and policy changes invalidate it.

mod http;
mod provider;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::fmt::Write as _;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use faucet_protocol::{Client, WebConfig};
use hyper::HeaderMap;
use hyper::header::{COOKIE, HOST, ORIGIN};
use hyper::http::uri::Authority;
use ring::hmac;
use ring::rand::{SecureRandom as _, SystemRandom};
use subtle::ConstantTimeEq;
use tokio::time::Instant;

use http::Http;
use provider::{Callback, Provider};

const LOGIN_COOKIE: &str = "__Host-faucet-login";
const SESSION_COOKIE: &str = "__Host-faucet";
const LOGIN_TTL: Duration = Duration::from_secs(300);
const SESSION_TTL: Duration = Duration::from_secs(1800);
const MAX_LOGINS: usize = 1024;
const MAX_CLIENT_LOGINS: usize = 32;
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_SESSIONS: usize = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthError {
    Disabled,
    Invalid,
    Provider,
    Cancelled,
    Age,
    Busy,
    Unavailable,
}

pub struct Login {
    pub url: String,
    pub cookie: String,
}

#[derive(Clone)]
pub struct Session {
    pub account: String,
    pub provider: String,
    pub csrf: String,
    pub expires: Instant,
}

impl Session {
    pub fn check_csrf(&self, token: &str) -> bool {
        self.csrf.as_bytes().ct_eq(token.as_bytes()).into()
    }
}

struct Pending {
    client: IpAddr,
    expires: Instant,
    provider: Provider,
    state: String,
    verifier: Option<String>,
}

#[derive(Default)]
struct Store {
    pending: HashMap<String, Pending>,
    // Keep the initiating login handle private so logout can revoke a cookie still in transit.
    sessions: HashMap<String, (String, Session)>,
}

// A provider error, timeout or dropped handler must release the consumed browser's slot.
struct Exchange<'a> {
    store: &'a Mutex<Store>,
    handle: &'a str,
}

impl Drop for Exchange<'_> {
    fn drop(&mut self) {
        if let Ok(mut store) = self.store.lock() {
            store.pending.remove(self.handle);
        }
    }
}

pub struct Auth {
    origin: String,
    proxy: IpAddr,
    version: String,
    months: u32,
    clients: Vec<(Provider, Client)>,
    key: hmac::Key,
    store: Mutex<Store>,
    http: Http,
}

impl Auth {
    /// Exercise the server's callback routes against a local provider with dummy credentials.
    #[cfg(any(test, feature = "test-provider"))]
    pub fn set_test_provider(&mut self, port: u16) {
        self.http.mock = Some((std::net::Ipv4Addr::LOCALHOST, port).into());
    }

    pub fn new(config: WebConfig, identity_key: [u8; 32]) -> Result<Self, AuthError> {
        // Clearing the ingress disables login, but all saved providers must
        // still be usable when the operator sets the public origin again.
        let mut clients = Vec::new();
        for (provider, client) in [
            (Provider::Github, config.github),
            (Provider::Discord, config.discord),
            (Provider::X, config.x),
        ] {
            let Some(client) = client else { continue };
            let valid = |s: &str| {
                !s.is_empty() && s.len() <= 512 && s.bytes().all(|b| b.is_ascii_graphic())
            };
            if !valid(&client.client_id)
                || client.client_id.contains(':')
                || !valid(&client.client_secret)
            {
                return Err(AuthError::Invalid);
            }
            clients.push((provider, client));
        }

        let (origin, proxy) = match (config.origin, config.proxy) {
            (None, None) => return Err(AuthError::Disabled),
            (Some(origin), Some(proxy)) => (origin, proxy),
            _ => return Err(AuthError::Invalid),
        };
        let proxy = proxy
            .parse::<IpAddr>()
            .map_err(|_| AuthError::Invalid)?
            .to_canonical();
        if !valid_origin(&origin)
            || proxy.is_unspecified()
            || proxy.is_multicast()
            || matches!(proxy, IpAddr::V4(ip) if ip.is_broadcast())
            || identity_key == [0; 32]
            || config.version.is_empty()
        {
            return Err(AuthError::Invalid);
        }
        Ok(Self {
            origin,
            proxy,
            version: config.version,
            months: config.min_age_months,
            clients,
            key: hmac::Key::new(hmac::HMAC_SHA256, &identity_key),
            store: Mutex::default(),
            http: Http::new()?,
        })
    }

    pub fn providers(&self) -> Vec<&'static str> {
        self.clients.iter().map(|(p, _)| p.name()).collect()
    }

    fn client(&self, name: &str) -> Result<(Provider, &Client), AuthError> {
        self.clients
            .iter()
            .find(|(p, _)| p.name() == name)
            .map(|(p, c)| (*p, c))
            .ok_or(AuthError::Disabled)
    }

    /// Check this before reading or issuing any cookie, including on the OAuth callback.
    /// The peer is the socket address, never a forwarded client address.
    pub fn ingress(&self, headers: &HeaderMap, peer: IpAddr) -> bool {
        peer.to_canonical() == self.proxy
            && single(headers, HOST.as_str()) == self.origin.strip_prefix("https://")
            && single(headers, "x-forwarded-proto") == Some("https")
    }

    /// Required for every browser POST, in addition to the anti-forgery token.
    pub fn same_origin(&self, headers: &HeaderMap) -> bool {
        single(headers, ORIGIN.as_str()) == Some(self.origin.as_str())
    }

    /// Use the server rate limiter's trusted client key (IPv4 address or IPv6 /64).
    pub fn begin(
        &self,
        name: &str,
        headers: &HeaderMap,
        version: &str,
        client_key: IpAddr,
    ) -> Result<Login, AuthError> {
        if version != self.version || !self.same_origin(headers) {
            return Err(AuthError::Invalid);
        }
        let (provider, client) = self.client(name)?;
        let handle = random_token()?;
        let state = random_token()?;
        let verifier = random_token()?;
        let url = provider.authorization_url(client, &self.origin, &state, &verifier);
        let mut store = self.store.lock().map_err(|_| AuthError::Unavailable)?;
        let now = Instant::now();
        store.pending.retain(|_, p| p.expires > now);
        if let Some(old) = cookie(headers, LOGIN_COOKIE) {
            store.pending.remove(old);
        }
        if store.pending.len() >= MAX_LOGINS
            || store
                .pending
                .values()
                .filter(|p| p.client == client_key)
                .count()
                >= MAX_CLIENT_LOGINS
        {
            return Err(AuthError::Busy);
        }
        let cookie = set_cookie(LOGIN_COOKIE, &handle, LOGIN_TTL);
        store.pending.insert(
            handle,
            Pending {
                client: client_key,
                expires: now + LOGIN_TTL,
                provider,
                state,
                verifier: Some(verifier),
            },
        );
        Ok(Login { url, cookie })
    }

    /// The router supplies the provider from its fixed callback path and the raw query.
    /// Success returns a Set-Cookie value. The router always redirects to the faucet.
    pub async fn callback(
        &self,
        name: &str,
        headers: &HeaderMap,
        query: &str,
        version: &str,
        deadline: Instant,
    ) -> Result<String, AuthError> {
        if version != self.version {
            return Err(AuthError::Invalid);
        }
        let (provider, client) = self.client(name)?;
        let handle = cookie(headers, LOGIN_COOKIE).ok_or(AuthError::Invalid)?;
        let callback = Callback::parse(query)?;
        let (verifier, expires) = {
            let mut store = self.store.lock().map_err(|_| AuthError::Unavailable)?;
            let pending = store.pending.get_mut(handle).ok_or(AuthError::Invalid)?;
            if pending.expires <= Instant::now()
                || pending.provider != provider
                || !bool::from(pending.state.as_bytes().ct_eq(callback.state.as_bytes()))
            {
                return Err(AuthError::Invalid);
            }
            // Consume before any network call. Keep the handle so logout can cancel in-flight work.
            (
                pending.verifier.take().ok_or(AuthError::Invalid)?,
                pending.expires,
            )
        };

        let _exchange = Exchange {
            store: &self.store,
            handle,
        };
        let code = callback.code(provider)?;
        // Token and profile share a budget that leaves room for the router's redirect.
        let now = Instant::now();
        let deadline = deadline.min(now + EXCHANGE_TIMEOUT).min(expires);
        if deadline <= now {
            return Err(AuthError::Unavailable);
        }
        let id = tokio::time::timeout_at(
            deadline,
            provider.identify(
                &self.http,
                client,
                &self.origin,
                &verifier,
                &code,
                self.months,
            ),
        )
        .await
        .map_err(|_| AuthError::Unavailable)??;
        let session = Session {
            account: account_code(&self.key, provider, id),
            provider: name.to_owned(),
            csrf: generate_csrf()?,
            expires: Instant::now() + SESSION_TTL,
        };
        let token = random_token()?;
        let mut store = self.store.lock().map_err(|_| AuthError::Unavailable)?;
        let now = Instant::now();
        if !store.pending.contains_key(handle) || now >= expires {
            return Err(AuthError::Invalid);
        }
        if now >= deadline {
            return Err(AuthError::Unavailable);
        }
        store
            .sessions
            .retain(|_, (_, session)| session.expires > now);
        if let Some(old) = cookie(headers, SESSION_COOKIE) {
            store.sessions.remove(old);
        }
        if store.sessions.len() >= MAX_SESSIONS {
            return Err(AuthError::Busy);
        }
        let cookie = set_cookie(SESSION_COOKIE, &token, SESSION_TTL);
        store.sessions.insert(token, (handle.to_owned(), session));
        Ok(cookie)
    }

    pub fn session(&self, headers: &HeaderMap, version: &str) -> Option<Session> {
        if version != self.version {
            return None;
        }
        let token = cookie(headers, SESSION_COOKIE)?;
        let store = self.store.lock().ok()?;
        let (_, session) = store.sessions.get(token)?;
        (session.expires > Instant::now()).then(|| session.clone())
    }

    pub fn logout(&self, headers: &HeaderMap) -> String {
        if let Ok(mut store) = self.store.lock() {
            if let Some(handle) = cookie(headers, LOGIN_COOKIE) {
                store.pending.remove(handle);
                store.sessions.retain(|_, (login, _)| login != handle);
            }
            if let Some(token) = cookie(headers, SESSION_COOKIE) {
                store.sessions.remove(token);
            }
        }
        set_cookie(SESSION_COOKIE, "", Duration::ZERO)
    }
}

fn valid_origin(origin: &str) -> bool {
    let Some(raw) = origin.strip_prefix("https://") else {
        return false;
    };
    let Ok(authority) = raw.parse::<Authority>() else {
        return false;
    };
    let host = authority.host();
    let port = authority.port_u16();
    let suffix = port.map(|p| format!(":{p}")).unwrap_or_default();
    !host.is_empty()
        && !raw.contains(['@', '%'])
        && !matches!(port, Some(0 | 443))
        && raw == format!("{host}{suffix}")
        && raw == raw.to_ascii_lowercase()
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

/// Read a single 32-byte token cookie, rejecting ambiguous duplicates.
pub fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut found = None;
    for header in headers.get_all(COOKIE) {
        for pair in header.to_str().ok()?.split(';') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if key != name {
                continue;
            }
            if found.is_some() || value.len() != 43 || URL_SAFE_NO_PAD.decode(value).is_err() {
                return None;
            }
            found = Some(value);
        }
    }
    found
}

fn set_cookie(name: &str, token: &str, ttl: Duration) -> String {
    format!(
        "{name}={token}; Path=/; Max-Age={}; Secure; HttpOnly; SameSite=Lax",
        ttl.as_secs()
    )
}

pub fn generate_csrf() -> Result<String, AuthError> {
    random_token()
}

fn random_token() -> Result<String, AuthError> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| AuthError::Unavailable)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn account_code(key: &hmac::Key, provider: Provider, id: u64) -> String {
    let message = format!("faucet-v1\0{}\0{id}", provider.name());
    let tag = hmac::sign(key, message.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in tag.as_ref() {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}
