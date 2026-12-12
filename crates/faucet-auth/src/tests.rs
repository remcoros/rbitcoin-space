#![allow(clippy::unwrap_used)]

use super::*;
use axum::Router;
use bytes::Bytes;
use hyper::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use hyper::{Method, StatusCode, Uri};
use jiff::Timestamp;
use ring::digest::{SHA256, digest};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

const ORIGIN_URL: &str = "https://faucet.example";
const VERSION: &str = "epoch";
const CLIENT: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
const TOKEN: &str = r#"{"access_token":"mock-token","scope":"","token_type":"bearer"}"#;
const GITHUB_ISS: &str = "iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth";
const GITHUB_USER: &str =
    r#"{"login":"example","id":123456789012345678,"created_at":"2010-01-01T00:00:00Z"}"#;

fn config() -> WebConfig {
    let client = || {
        Some(Client {
            client_id: "app".into(),
            client_secret: "test-only".into(),
        })
    };
    WebConfig {
        origin: Some(ORIGIN_URL.into()),
        proxy: Some("192.0.2.1".into()),
        min_age_months: 6,
        payout: 1_000_000,
        repeat_days: 0,
        version: VERSION.into(),
        identity_key: "2a".repeat(32),
        github: client(),
        discord: client(),
        x: client(),
        socket: String::new(),
    }
}

fn auth() -> Auth {
    let mut auth = Auth::new(config(), [42; 32]).unwrap();
    // Even an unexpected token request must stay local in negative tests.
    auth.set_test_provider(0);
    auth
}

fn browser() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(HOST, "faucet.example".parse().unwrap());
    h.insert(ORIGIN, ORIGIN_URL.parse().unwrap());
    h.insert("x-forwarded-proto", "https".parse().unwrap());
    h
}

fn with_cookie(set_cookie: &str) -> HeaderMap {
    let mut h = browser();
    let (pair, _) = set_cookie.split_once(';').unwrap();
    h.insert(COOKIE, pair.parse().unwrap());
    h
}

fn params(form: &str) -> HashMap<String, String> {
    form_urlencoded::parse(form.as_bytes())
        .into_owned()
        .collect()
}

fn deadline() -> Instant {
    Instant::now() + EXCHANGE_TIMEOUT
}

fn begin(auth: &Auth, provider: &str) -> (HeaderMap, String) {
    let login = auth.begin(provider, &browser(), VERSION, CLIENT).unwrap();
    let fields = params(login.url.split_once('?').unwrap().1);
    let query = format!("state={}", fields.get("state").unwrap());
    (with_cookie(&login.cookie), query)
}

#[test]
fn only_configured_https_origins_with_an_exact_proxy() {
    for invalid in [
        "http://faucet.example",
        "https://",
        "https://faucet.example/",
        "https://faucet.example?param",
        "https://faucet.example#hash",
        "https://user@faucet.example",
        "https://faucet.example:99999",
        "https://faucet.example:443",
        "https://faucet.example:",
    ] {
        assert!(!valid_origin(invalid), "{invalid}");
    }
    assert!(valid_origin("https://faucet.example:8443"));
    let auth = auth();
    let peer = "192.0.2.1".parse().unwrap();
    let headers = browser();
    assert!(auth.ingress(&headers, peer));
    assert!(auth.ingress(&headers, "::ffff:192.0.2.1".parse().unwrap()));
    assert!(!auth.ingress(&headers, "192.0.2.2".parse().unwrap()));
    for (name, value) in [
        ("host", "other.example"),
        ("host", "faucet.example:444"),
        ("x-forwarded-proto", "https,http"),
        ("x-forwarded-proto", "http"),
    ] {
        let mut h = browser();
        h.insert(name, value.parse().unwrap());
        assert!(!auth.ingress(&h, peer));
    }
    for name in ["host", "x-forwarded-proto", "origin"] {
        let mut h = browser();
        let same = h.get(name).unwrap().clone();
        h.append(name, same);
        assert!(!auth.ingress(&h, peer) || !auth.same_origin(&h));
        h.remove(name);
        assert!(!auth.ingress(&h, peer) || !auth.same_origin(&h));
    }
    let mut h = browser();
    h.insert(ORIGIN, "https://faucet.example.invalid".parse().unwrap());
    assert!(!auth.same_origin(&h));
    assert!(auth.begin("github", &h, VERSION, CLIENT).is_err());
}

#[test]
fn anonymous_tokens_reject_ambiguous_or_malformed_cookies() {
    let token = generate_csrf().unwrap();
    let mut h = browser();
    h.append(
        COOKIE,
        format!("other=ignored; csrf={token}").parse().unwrap(),
    );
    assert_eq!(cookie(&h, "csrf"), Some(token.as_str()));
    h.append(COOKIE, format!("csrf={token}").parse().unwrap());
    assert_eq!(cookie(&h, "csrf"), None);
    for value in [
        format!("{token}; csrf={token}"),
        "short".into(),
        "*".repeat(43),
    ] {
        h.insert(COOKIE, format!("csrf={value}").parse().unwrap());
        assert_eq!(cookie(&h, "csrf"), None);
    }
}

#[test]
fn incomplete_configuration_cannot_open_an_oauth_flow() {
    let mut cfg = config();
    cfg.github = None;
    cfg.x.as_mut().unwrap().client_secret.clear();
    assert!(matches!(
        Auth::new(cfg.clone(), [42; 32]),
        Err(AuthError::Invalid)
    ));
    cfg.x = None;
    let auth = Auth::new(cfg.clone(), [42; 32]).unwrap();
    assert_eq!(auth.providers(), vec!["discord"]);
    for provider in ["github", "x", "unknown"] {
        assert!(matches!(
            auth.begin(provider, &browser(), VERSION, CLIENT),
            Err(AuthError::Disabled)
        ));
    }
    assert!(Auth::new(cfg.clone(), [0; 32]).is_err());
    for ip in [
        "0.0.0.0",
        "::",
        "::ffff:0.0.0.0",
        "224.0.0.1",
        "ff02::1",
        "255.255.255.255",
    ] {
        cfg.proxy = Some(ip.to_owned());
        assert!(matches!(
            Auth::new(cfg.clone(), [42; 32]),
            Err(AuthError::Invalid)
        ));
    }
    cfg.proxy = None;
    assert!(matches!(
        Auth::new(cfg.clone(), [42; 32]),
        Err(AuthError::Invalid)
    ));
    cfg.origin = None;
    assert!(matches!(
        Auth::new(cfg.clone(), [42; 32]),
        Err(AuthError::Disabled)
    ));
    cfg.discord.as_mut().unwrap().client_secret.clear();
    assert!(matches!(Auth::new(cfg, [42; 32]), Err(AuthError::Invalid)));
}

#[test]
fn calendar_month_anniversary_is_inclusive_in_utc_for_every_provider() {
    let created: Timestamp = "2023-08-31T12:34:56.123Z".parse().unwrap();
    let eligible: Timestamp = "2024-02-29T12:34:56.123Z".parse().unwrap();
    let snowflake = ((created.as_millisecond() - 1_420_070_400_000) << 22) | 320;
    let discord = format!(r#"{{"id":"{snowflake}"}}"#);
    for (provider, profile) in [
        (
            Provider::Github,
            r#"{"id":7,"created_at":"2023-08-31T14:34:56.123+02:00"}"#,
        ),
        (Provider::Discord, discord.as_str()),
        (
            Provider::X,
            r#"{"data":{"id":"7","created_at":"2023-08-31T12:34:56.123Z"}}"#,
        ),
    ] {
        let profile = profile.as_bytes();
        assert!(provider.eligible_id(profile, 6, eligible).is_ok());
        assert_eq!(
            provider.eligible_id(profile, 6, eligible - Duration::from_millis(1)),
            Err(AuthError::Age)
        );
        assert_eq!(
            provider.eligible_id(profile, u32::MAX, eligible),
            Err(AuthError::Age)
        );
        assert!(provider.eligible_id(profile, 0, created).is_ok());
    }
}

#[test]
fn age_uses_the_utc_month_even_when_the_provider_reports_the_next_day() {
    let profile = br#"{"id":7,"created_at":"2024-03-01T00:30:00+01:00"}"#;
    let anniversary = "2024-03-29T23:30:00Z".parse().unwrap();
    assert_eq!(Provider::Github.eligible_id(profile, 1, anniversary), Ok(7));
    assert_eq!(
        Provider::Github.eligible_id(profile, 1, anniversary - Duration::from_millis(1)),
        Err(AuthError::Age)
    );
}

#[test]
fn missing_age_requires_zero_months_and_missing_id_always_fails() {
    let now = "2026-03-01T12:34:56Z".parse().unwrap();
    for (provider, profile) in [
        (Provider::Github, r#"{"id":1}"#),
        (Provider::X, r#"{"data":{"id":"1","created_at":"invalid"}}"#),
    ] {
        assert_eq!(
            provider.eligible_id(profile.as_bytes(), 6, now),
            Err(AuthError::Age)
        );
        assert_eq!(provider.eligible_id(profile.as_bytes(), 0, now), Ok(1));
    }
    for (provider, profile) in [
        (Provider::Github, r#"{"id":0}"#),
        (Provider::Discord, r#"{"id":"0001"}"#),
        (Provider::Discord, r#"{"id":"18446744073709551616"}"#),
        (Provider::X, r#"{"data":{"id":"+9"}}"#),
        (Provider::X, r#"{"id":"1"}"#),
    ] {
        assert!(provider.eligible_id(profile.as_bytes(), 0, now).is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn fresh_browsers_share_a_client_limit_and_denial_releases_capacity() {
    let auth = auth();
    let (h, state) = begin(&auth, "github");
    for _ in 1..MAX_CLIENT_LOGINS {
        begin(&auth, "discord");
    }
    assert!(matches!(
        auth.begin("x", &browser(), VERSION, CLIENT),
        Err(AuthError::Busy)
    ));
    let other = "192.0.2.2".parse().unwrap();
    let login = auth.begin("x", &browser(), VERSION, other).unwrap();
    let query = format!("{state}&{GITHUB_ISS}&error=access_denied");
    assert_eq!(
        auth.callback("github", &h, &query, VERSION, deadline())
            .await,
        Err(AuthError::Cancelled)
    );
    let retry = auth.begin("discord", &browser(), VERSION, CLIENT).unwrap();
    // Replacing an existing attempt does not require an additional slot.
    auth.begin("x", &with_cookie(&retry.cookie), VERSION, CLIENT)
        .unwrap();
    auth.logout(&with_cookie(&login.cookie));
    assert_eq!(auth.store.lock().unwrap().pending.len(), MAX_CLIENT_LOGINS);
    tokio::time::advance(LOGIN_TTL).await;
    begin(&auth, "github");
    assert_eq!(auth.store.lock().unwrap().pending.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn login_is_browser_provider_and_policy_bound_then_consumed_on_denial() {
    let auth = auth();
    let (h, state) = begin(&auth, "github");
    let (other, _) = begin(&auth, "github");
    let query = format!("{state}&{GITHUB_ISS}&error=access_denied");
    for (name, headers, version) in [
        ("discord", &h, VERSION),
        ("github", &other, VERSION),
        ("github", &h, "changed"),
    ] {
        assert_eq!(
            auth.callback(name, headers, &query, version, deadline())
                .await,
            Err(AuthError::Invalid)
        );
    }
    assert_eq!(
        auth.callback("github", &h, &query, VERSION, deadline())
            .await,
        Err(AuthError::Cancelled)
    );
    assert_eq!(
        auth.callback("github", &h, &query, VERSION, deadline())
            .await,
        Err(AuthError::Invalid)
    );
    let (h, state) = begin(&auth, "x");
    tokio::time::advance(LOGIN_TTL).await;
    assert_eq!(
        auth.callback(
            "x",
            &h,
            &format!("{state}&error=access_denied"),
            VERSION,
            deadline()
        )
        .await,
        Err(AuthError::Invalid)
    );
}

#[tokio::test]
async fn issuer_and_ambiguous_responses_are_rejected_before_exchange() {
    let mock = mock(StatusCode::OK, TOKEN, GITHUB_USER).await;
    let auth = &mock.auth;
    for (provider, suffix) in [
        ("discord", "code=abc"),
        ("discord", "iss=https://github.com&code=abc"),
        ("x", "iss=https://discord.com&code=abc"),
        ("github", "code=abc"),
        ("github", "code=abc&iss=https://github.com"),
        ("github", "code=abc&iss=https://github.com/login/oauth/"),
        ("github", "error=access_denied"),
        ("github", "iss=https://discord.com&error=access_denied"),
        ("github", &format!("{GITHUB_ISS}&{GITHUB_ISS}&code=abc")),
        ("github", &format!("{GITHUB_ISS}&code=abc&%63ode=another")),
        (
            "github",
            &format!("{GITHUB_ISS}&code=abc&error=access_denied"),
        ),
        (
            "github",
            &format!("{GITHUB_ISS}&error=access_denied&error=other"),
        ),
        (
            "github",
            &format!("{GITHUB_ISS}&error=redirect_uri_mismatch"),
        ),
        ("github", &format!("{GITHUB_ISS}&code=%0D%0A")),
        ("github", &format!("{GITHUB_ISS}&code=")),
    ] {
        let (h, state) = begin(auth, provider);
        let query = format!("{state}&{suffix}");
        assert_eq!(
            auth.callback(provider, &h, &query, VERSION, deadline())
                .await,
            Err(AuthError::Provider)
        );
        assert_eq!(
            auth.callback(provider, &h, &query, VERSION, deadline())
                .await,
            Err(AuthError::Invalid)
        );
    }
    let (h, state) = begin(auth, "github");
    let query = format!("{state}&%73tate=another&{GITHUB_ISS}&code=abc");
    assert_eq!(
        auth.callback("github", &h, &query, VERSION, deadline())
            .await,
        Err(AuthError::Invalid)
    );
    assert!(mock.calls.lock().unwrap().is_empty());
    assert!(Callback::parse(&"a".repeat(4097)).is_err());
}

struct Call {
    uri: Uri,
    headers: HeaderMap,
    body: String,
}

struct Mock {
    auth: Auth,
    calls: Arc<Mutex<Vec<Call>>>,
    task: JoinHandle<()>,
}

impl Drop for Mock {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn mock(status: StatusCode, token: &str, profile: &str) -> Mock {
    mock_with_latency(status, token, profile, Duration::ZERO).await
}

async fn mock_with_latency(
    status: StatusCode,
    token: &str,
    profile: &str,
    latency: Duration,
) -> Mock {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = calls.clone();
    let token = token.to_owned();
    let profile = profile.to_owned();
    let router = Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let response = if method == Method::POST {
                (status, token.clone())
            } else {
                (StatusCode::OK, profile.clone())
            };
            log.lock().unwrap().push(Call {
                uri,
                headers,
                body: String::from_utf8(body.to_vec()).unwrap(),
            });
            async move {
                if !latency.is_zero() {
                    // Keep the clock running during real loopback I/O.
                    tokio::time::pause();
                    tokio::time::advance(latency).await;
                    tokio::time::resume();
                }
                response
            }
        },
    );
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let mut auth = auth();
    auth.set_test_provider(listener.local_addr().unwrap().port());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Mock { auth, calls, task }
}

#[tokio::test]
async fn token_and_profile_share_the_callback_deadline() {
    let mock = mock_with_latency(StatusCode::OK, TOKEN, GITHUB_USER, Duration::from_secs(3)).await;
    let (h, state) = begin(&mock.auth, "github");
    let query = format!("{state}&{GITHUB_ISS}&code=abc");
    let limit = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        mock.auth
            .callback("github", &h, &query, VERSION, limit)
            .await,
        Err(AuthError::Unavailable)
    );
    assert_eq!(mock.calls.lock().unwrap().len(), 2);
    let store = mock.auth.store.lock().unwrap();
    assert!(store.pending.is_empty());
    assert!(store.sessions.is_empty());
}

#[tokio::test]
async fn cancellation_frees_the_pending_slot_and_logout_revokes_the_login_at_every_stage() {
    use std::task::{Context, Waker};
    let mock = mock(StatusCode::OK, TOKEN, GITHUB_USER).await;
    let auth = &mock.auth;
    for logout in [false, true] {
        let (h, state) = begin(auth, "github");
        let query = format!("{state}&{GITHUB_ISS}&code=abc");
        let mut callback = Box::pin(auth.callback("github", &h, &query, VERSION, deadline()));
        // Poll once before the local provider gets a chance to reply.
        assert!(
            callback
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        assert_eq!(auth.store.lock().unwrap().pending.len(), 1);
        if logout {
            auth.logout(&h);
            assert_eq!(callback.await, Err(AuthError::Invalid));
        } else {
            drop(callback);
        }
        assert!(auth.store.lock().unwrap().pending.is_empty());
        assert!(auth.store.lock().unwrap().sessions.is_empty());
    }

    // A logout may reach the server before the callback cookie reaches the browser.
    let (h, state) = begin(auth, "github");
    let query = format!("{state}&{GITHUB_ISS}&code=abc");
    let session = auth
        .callback("github", &h, &query, VERSION, deadline())
        .await
        .unwrap();
    assert!(auth.session(&with_cookie(&session), VERSION).is_some());
    auth.logout(&h);
    assert!(auth.session(&with_cookie(&session), VERSION).is_none());
}

#[tokio::test]
async fn successful_login_with_each_provider_uses_pkce_and_keeps_only_an_account_code() {
    for (name, endpoint, scope, profile, host, token_path, user_path, expected) in [
        (
            "github",
            "https://github.com/login/oauth/authorize",
            Some(""),
            GITHUB_USER,
            "github.com",
            "/login/oauth/access_token",
            "/user",
            "1e93d26fac686841becfe96acf306668e94f0b839c5fcbe3bab156fcc0a5e2f4",
        ),
        (
            "discord",
            "https://discord.com/oauth2/authorize",
            Some("identify"),
            r#"{"id":"123456789012345678"}"#,
            "discord.com",
            "/api/oauth2/token",
            "/api/v10/users/@me",
            "63c5d5e3f0766a4b92bfcbf9ede54fa3c1afc7f2b601e935b34df1f58bab1c30",
        ),
        (
            "x",
            "https://x.com/i/oauth2/authorize",
            Some("users.read tweet.read"),
            r#"{"data":{"id":"123456789012345678","created_at":"2010-01-01T00:00:00Z"}}"#,
            "api.x.com",
            "/2/oauth2/token",
            "/2/users/me?user.fields=created_at",
            "d22e3545ac98bf8fe5e5b96c7a97670583dd0ff0c8dbce855f763c7dea0b92ef",
        ),
    ] {
        let mock = mock(StatusCode::OK, TOKEN, profile).await;
        let auth = &mock.auth;
        let login = auth.begin(name, &browser(), VERSION, CLIENT).unwrap();
        let (url, query) = login.url.split_once('?').unwrap();
        assert_eq!(url, endpoint);
        assert!(!login.url.contains("test-only"));
        let fields = params(query);
        let redirect = format!("{ORIGIN_URL}/auth/callback/{name}");
        assert_eq!(fields.get("scope").map(String::as_str), scope);
        assert_eq!(fields.get("redirect_uri"), Some(&redirect));
        assert_eq!(fields.get("code_challenge_method").unwrap(), "S256");
        let state = fields.get("state").unwrap();
        assert!(!login.cookie.contains(state));
        let iss = match name {
            "github" => GITHUB_ISS,
            "discord" => "iss=https%3A%2F%2Fdiscord.com",
            _ => "",
        };
        let query = format!("code=abc%26%2B%3D&{iss}&state={state}");
        let h = with_cookie(&login.cookie);
        let set = auth
            .callback(name, &h, &query, VERSION, deadline())
            .await
            .unwrap();
        assert_eq!(
            auth.callback(name, &h, &query, VERSION, deadline()).await,
            Err(AuthError::Invalid)
        );
        assert!(auth.session(&h, VERSION).is_none());
        for value in [&login.cookie, &set] {
            assert!(value.starts_with("__Host-"));
            assert!(value.contains("Path=/"));
            assert!(value.contains("Secure; HttpOnly; SameSite=Lax"));
            assert!(!value.contains("Domain="));
            assert!(!value.contains("mock-token") && !value.contains(expected));
        }
        let h = with_cookie(&set);
        let session = auth.session(&h, VERSION).unwrap();
        assert_eq!(session.account, expected);
        assert_eq!(session.provider, name);
        assert!(session.check_csrf(&session.csrf));
        assert!(!session.check_csrf("wrong"));
        assert!(auth.session(&h, "changed").is_none());
        assert!(auth.logout(&h).contains("Max-Age=0"));
        assert!(auth.session(&h, VERSION).is_none());

        let calls = mock.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        let exchange = calls.first().unwrap();
        assert_eq!(exchange.uri, token_path);
        assert_eq!(exchange.headers.get(HOST).unwrap(), host);
        assert_eq!(exchange.headers.get(ACCEPT).unwrap(), "application/json");
        assert_eq!(
            exchange.headers.get(CONTENT_TYPE).unwrap(),
            "application/x-www-form-urlencoded"
        );
        let form = params(&exchange.body);
        assert_eq!(form.get("code").unwrap(), "abc&+=");
        assert_eq!(form.get("redirect_uri"), Some(&redirect));
        assert_eq!(form.get("grant_type").unwrap(), "authorization_code");
        let verifier = form.get("code_verifier").unwrap();
        assert!(!login.url.contains(verifier));
        let challenge = URL_SAFE_NO_PAD.encode(digest(&SHA256, verifier.as_bytes()));
        assert_eq!(fields.get("code_challenge"), Some(&challenge));
        if name == "x" {
            assert_eq!(
                exchange.headers.get(AUTHORIZATION).unwrap(),
                "Basic YXBwOnRlc3Qtb25seQ=="
            );
            assert!(!form.contains_key("client_secret"));
        } else {
            assert_eq!(form.get("client_id").unwrap(), "app");
            assert_eq!(form.get("client_secret").unwrap(), "test-only");
        }
        let user = calls.last().unwrap();
        assert_eq!(user.uri, user_path);
        let user_host = if name == "github" {
            "api.github.com"
        } else {
            host
        };
        assert_eq!(user.headers.get(HOST).unwrap(), user_host);
        assert_eq!(
            user.headers.get(AUTHORIZATION).unwrap(),
            "Bearer mock-token"
        );
        assert!(user.body.is_empty());
    }
}

#[tokio::test]
async fn exchange_failure_consumes_state_and_never_uses_an_invalid_token() {
    for (status, body, expected) in [
        (StatusCode::FOUND, TOKEN, AuthError::Unavailable),
        (
            StatusCode::OK,
            r#"{"error":"bad_verification_code","error_description":"unused"}"#,
            AuthError::Provider,
        ),
        (
            StatusCode::OK,
            r#"{"error":"invalid_grant","access_token":"mock","token_type":"bearer"}"#,
            AuthError::Provider,
        ),
        (
            StatusCode::OK,
            r#"{"access_token":"mock","token_type":"other"}"#,
            AuthError::Unavailable,
        ),
        (
            StatusCode::OK,
            r#"{"access_token":"mock","token_type":"bearer"}"#,
            AuthError::Provider,
        ),
        (
            StatusCode::OK,
            r#"{"access_token":"mock","token_type":"bearer","scope":"read:user,repo"}"#,
            AuthError::Provider,
        ),
        (
            StatusCode::OK,
            &format!("{TOKEN}{}", " ".repeat(65_536)),
            AuthError::Unavailable,
        ),
    ] {
        let mock = mock(status, body, GITHUB_USER).await;
        let (h, state) = begin(&mock.auth, "github");
        let query = format!("{state}&{GITHUB_ISS}&code=abc");
        assert_eq!(
            mock.auth
                .callback("github", &h, &query, VERSION, deadline())
                .await,
            Err(expected)
        );
        assert_eq!(
            mock.auth
                .callback("github", &h, &query, VERSION, deadline())
                .await,
            Err(AuthError::Invalid)
        );
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        assert!(mock.auth.store.lock().unwrap().pending.is_empty());
    }
}

#[tokio::test]
async fn disabled_age_check_omits_x_date_and_sessions_expire_or_disappear_after_restart() {
    let mut mock = mock(StatusCode::OK, TOKEN, r#"{"data":{"id":"1"}}"#).await;
    let auth = &mut mock.auth;
    let (h, state) = begin(auth, "x");
    assert_eq!(
        auth.callback("x", &h, &format!("{state}&code=abc"), VERSION, deadline())
            .await,
        Err(AuthError::Age)
    );
    assert!(auth.store.lock().unwrap().pending.is_empty());
    auth.months = 0;
    let (h, state) = begin(auth, "x");
    let set = auth
        .callback("x", &h, &format!("{state}&code=abc"), VERSION, deadline())
        .await
        .unwrap();
    assert_eq!(
        mock.calls.lock().unwrap().last().unwrap().uri,
        "/2/users/me"
    );
    let h = with_cookie(&set);
    assert!(auth.session(&h, VERSION).is_some());
    assert!(
        Auth::new(config(), [42; 32])
            .unwrap()
            .session(&h, VERSION)
            .is_none()
    );
    tokio::time::pause();
    tokio::time::advance(SESSION_TTL).await;
    assert!(auth.session(&h, VERSION).is_none());
}
