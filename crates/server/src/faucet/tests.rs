#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use super::*;
use crate::{App, Config};
use axum::body::{Body, to_bytes};
use axum::http::Request as HttpRequest;
use axum::http::header::{
    ACCEPT, ACCESS_CONTROL_ALLOW_ORIGIN, AUTHORIZATION, COOKIE, HOST, LOCATION, REFERRER_POLICY,
};
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::net::{TcpListener, UnixListener};
use tower::ServiceExt;

const ORIGIN_URL: &str = "https://faucet.example";
const STATUS: &str = "/testnet5/app/faucet";
const ACCOUNT: &str = "1e93d26fac686841becfe96acf306668e94f0b839c5fcbe3bab156fcc0a5e2f4";
const GITHUB_ISS: &str = "iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth";

fn request(uri: &str) -> axum::http::request::Builder {
    HttpRequest::builder()
        .uri(uri)
        .extension(ConnectInfo(
            "127.0.0.1:12345".parse::<SocketAddr>().unwrap(),
        ))
        .header(HOST, "faucet.example")
        .header("x-forwarded-proto", "https")
}

async fn send(
    app: &Router,
    req: axum::http::request::Builder,
    payload: Value,
    status: u16,
) -> (HeaderMap, Value) {
    let req = if payload.is_null() {
        req.body(Body::empty())
    } else {
        req.method(Method::POST)
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
    }
    .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 65536).await.unwrap();
    assert_eq!(parts.status.as_u16(), status, "{:?}", bytes);
    assert!(!parts.headers.contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
    assert_eq!(parts.headers[REFERRER_POLICY], "no-referrer");
    let json = serde_json::from_slice(&bytes).unwrap_or_default();
    (parts.headers, json)
}

fn cookie_pair(headers: &HeaderMap) -> &str {
    let cookie = headers[SET_COOKIE].to_str().unwrap();
    assert!(cookie.contains("Secure") && cookie.contains("HttpOnly") && !cookie.contains("Domain"));
    cookie.split(';').next().unwrap()
}

async fn github_callback(
    app: &Router,
    login: axum::http::request::Builder,
) -> impl Fn(&str, &str) -> axum::http::request::Builder {
    let (headers, flow) = send(
        app,
        login.header(ORIGIN, ORIGIN_URL),
        json!({"provider":"github"}),
        200,
    )
    .await;
    let url = flow["url"].as_str().unwrap();
    assert!(url.starts_with("https://github.com/login/oauth/authorize?"));
    let state = url
        .split('&')
        .find_map(|part| part.strip_prefix("state="))
        .unwrap()
        .to_owned();
    let cookie = cookie_pair(&headers).to_owned();
    move |name, query| {
        request(&format!("/auth/callback/{name}?{query}&state={state}")).header(COOKIE, &cookie)
    }
}

fn settings(path: &str) -> Result<Config, String> {
    Config::from_vars(|k| {
        Some(
            match k {
                "TESTNET5_RPC_HOST" => "127.0.0.1",
                "TESTNET5_RPC_PORT" => "1",
                "TESTNET5_RPC_USER" => "test",
                "TESTNET5_RPC_PASSWORD" => "unused",
                "TESTNET5_ESPLORA_URL" => "http://127.0.0.1:1",
                "TESTNET5_ELECTRUM_ADDR" => "127.0.0.1:1",
                "FAUCET_CONFIG" => path,
                "BROADCAST_ENABLED" => "false",
                "LOG_REQUESTS" => "off",
                _ => return None,
            }
            .to_owned(),
        )
    })
}

async fn signer(listener: UnixListener) {
    let mut paid = false;
    while let Ok((mut stream, _)) = listener.accept().await {
        let mut line = String::new();
        BufReader::new(&mut stream)
            .read_line(&mut line)
            .await
            .unwrap();
        let req: Request = serde_json::from_str(&line).unwrap();
        let receipt = json!({"id":"ab".repeat(16),"amount":1000000,"txid":"11".repeat(32),"created":12345678,"state":"submitted"});
        let reply = match req {
            Request::Status { account } => {
                if let Some(account) = account {
                    assert_eq!(account, ACCOUNT);
                }
                // Even if a faulty peer includes history in a public reply it must be stripped.
                json!({"status":{"version":"policy1","payable_lengths":[22,34],"state":"ready","payout":1000000,"balance":4000000,
                    "return_address":"tb1qexample","repeat_days":0,"eligible":!paid,
                    "receipts":if paid {vec![receipt]} else {vec![]}}})
            }
            Request::Receipt { account, id } => {
                assert_eq!(account, ACCOUNT);
                json!({"receipt":(paid && id=="ab".repeat(16)).then_some(receipt)})
            }
            Request::Claim {
                account,
                id,
                address,
                version,
            } => {
                assert_eq!(account, ACCOUNT);
                assert_eq!(id, "ab".repeat(16));
                assert_eq!(address, "tb1qexample");
                assert_eq!(version, "policy1");
                assert!(!paid);
                paid = true;
                json!({"receipt":receipt})
            }
        };
        stream
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn browser_session_owns_claim_and_receipts() {
    let dir = std::env::temp_dir().join(format!("faucet-{}", generate_csrf().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let socket = dir.join("s");
    let path = dir.join("web.json");
    std::fs::write(
        &path,
        json!({
            "version":"policy1","socket":socket,"origin":ORIGIN_URL,"proxy":"127.0.0.1",
            "min_age_months":6,"payout":1000000,"repeat_days":0,"identity_key":"2a".repeat(32),
            "github":{"client_id":"test","client_secret":"example"}
        })
        .to_string(),
    )
    .unwrap();
    let mut config = settings(path.to_str().unwrap()).unwrap();
    assert!(!format!("{config:?}").contains(&"2a".repeat(32)));
    let exchanges = Arc::new(AtomicUsize::new(0));
    let counter = exchanges.clone();
    let mock = Router::new()
        .route(
            "/login/oauth/access_token",
            post(move |headers: HeaderMap, form: String| async move {
                counter.fetch_add(1, Ordering::Relaxed);
                assert_eq!(headers[HOST], "github.com");
                assert_eq!(headers[ACCEPT], "application/json");
                assert!(form.split('&').any(|kv| kv == "code=local"));
                Json(json!({"access_token":"mock","scope":"","token_type":"bearer"}))
            }),
        )
        .route(
            "/user",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers[HOST], "api.github.com");
                assert_eq!(headers[AUTHORIZATION], "Bearer mock");
                Json(json!({"id":123456789012345678_u64,"login":"example","created_at":"2010-01-01T00:00:00Z"}))
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    Arc::get_mut(config.faucet.as_mut().unwrap())
        .unwrap()
        .auth
        .as_mut()
        .unwrap()
        .set_test_provider(port);
    let app = App::new(&config).router();
    let (_, offline) = send(&app, request(STATUS), Value::Null, 200).await;
    assert_eq!(offline["status"]["state"], "unavailable");
    assert!(offline["status"]["balance"].is_null());
    assert_eq!(
        send(&app, request("/"), Value::Null, 307).await.0[LOCATION],
        "/testnet5/"
    );
    assert_eq!(
        send(&app, request("/faucet"), Value::Null, 307).await.0[LOCATION],
        PAGE
    );
    let (_, info) = send(&app, request("/app/config"), Value::Null, 200).await;
    assert_eq!(info["faucet"], true);
    assert_eq!(info["broadcast"], false);
    let server = tokio::spawn(signer(UnixListener::bind(&socket).unwrap()));
    let impostor = || {
        request(STATUS).extension(ConnectInfo(
            "127.0.0.2:12345".parse::<SocketAddr>().unwrap(),
        ))
    };
    let (h, public) = send(&app, impostor(), Value::Null, 200).await;
    assert!(public["csrf"].is_null() && public["secure"] == false && !h.contains_key(SET_COOKIE));
    let (h, anon) = send(&app, request(STATUS), Value::Null, 200).await;
    assert_eq!(h[CACHE_CONTROL], "private, no-store");
    let login = || {
        request(&format!("{STATUS}/login"))
            .header(COOKIE, cookie_pair(&h))
            .header("x-faucet-csrf", anon["csrf"].as_str().unwrap())
    };
    send(
        &app,
        login().header(ORIGIN, "https://other.example"),
        json!({"provider":"github"}),
        403,
    )
    .await;
    send(
        &app,
        login()
            .header(ORIGIN, ORIGIN_URL)
            .header("x-faucet-csrf", "repeated"),
        json!({"provider":"github"}),
        403,
    )
    .await;
    let valid = format!("code=local&{GITHUB_ISS}");
    for (query, expected) in [
        ("code=local", "provider"),
        ("code=local&iss=https%3A%2F%2Fgithub.com", "provider"),
        (&format!("{valid}&%69ss=https://github.com"), "provider"),
        (&format!("{valid}&code=duplicate"), "provider"),
        (&format!("error=access_denied&{GITHUB_ISS}"), "denied"),
        (
            &format!("error=redirect_uri_mismatch&error_description=private&{GITHUB_ISS}"),
            "provider",
        ),
    ] {
        let callback = github_callback(&app, login()).await;
        let (failure, _) = send(&app, callback("github", query), Value::Null, 303).await;
        assert_eq!(failure[LOCATION], format!("{PAGE}?error={expected}"));
        assert!(!failure.contains_key(SET_COOKIE));
        let (replay, _) = send(&app, callback("github", &valid), Value::Null, 303).await;
        assert_eq!(replay[LOCATION], format!("{PAGE}?error=expired"));
        assert!(!replay.contains_key(SET_COOKIE));
    }
    assert_eq!(exchanges.load(Ordering::Relaxed), 0);
    let callback = github_callback(&app, login()).await;
    send(&app, callback("%67ithub", &valid), Value::Null, 400).await;
    let (session, _) = send(&app, callback("github", &valid), Value::Null, 303).await;
    assert_eq!(session[LOCATION], PAGE);
    assert_eq!(session[CACHE_CONTROL], "private, no-store");
    let (replay, _) = send(&app, callback("github", &valid), Value::Null, 303).await;
    assert_eq!(replay[LOCATION], format!("{PAGE}?error=expired"));
    assert!(!replay.contains_key(SET_COOKIE));
    assert_eq!(exchanges.load(Ordering::Relaxed), 1);
    let me = || request(STATUS).header(COOKIE, cookie_pair(&session));
    let (_, view) = send(&app, me(), Value::Null, 200).await;
    assert_eq!(view["provider"], "github");
    assert!(!view.to_string().contains(ACCOUNT));
    let action = |name: &str| {
        request(&format!("{STATUS}/{name}"))
            .header(COOKIE, cookie_pair(&session))
            .header(ORIGIN, ORIGIN_URL)
            .header("x-faucet-csrf", view["csrf"].as_str().unwrap())
    };
    let mut claim = json!({"id":"ab".repeat(16),"address":"tb1qexample","version":"old"});
    send(&app, action("claim"), claim.clone(), 409).await;
    claim["version"] = json!("policy1");
    claim["account"] = json!("untrusted");
    send(&app, action("claim"), claim.clone(), 400).await;
    claim.as_object_mut().unwrap().remove("account");
    let (_, paid) = send(&app, action("claim"), claim.clone(), 200).await;
    assert_eq!(paid["receipt"]["amount"], 1000000);
    assert!(matches!(view["session_remaining"].as_u64(), Some(1..=1800)));
    assert_eq!(view["status"]["payable_lengths"], json!([22, 34]));
    let lookup = json!({"id":"ab".repeat(16)});
    assert_eq!(
        send(&app, action("receipt"), lookup.clone(), 200).await.1,
        paid
    );
    assert_eq!(
        send(&app, action("receipt"), json!({"id":"ac".repeat(16)}), 200)
            .await
            .1,
        json!({"receipt":null})
    );
    send(&app, action("receipt"), json!({"id":"bad"}), 400).await;
    send(
        &app,
        action("receipt"),
        json!({"id":"ab".repeat(16),"account":ACCOUNT}),
        400,
    )
    .await;
    assert_eq!(
        send(&app, me(), Value::Null, 200).await.1["status"]["receipts"][0],
        paid["receipt"]
    );
    assert_eq!(
        send(
            &app,
            impostor().header(COOKIE, cookie_pair(&session)),
            Value::Null,
            200
        )
        .await
        .1["status"]["receipts"],
        json!([])
    );
    server.abort();
    let _ = server.await;
    let (_, offline) = send(&app, me(), Value::Null, 200).await;
    assert_eq!(offline["provider"], "github");
    assert_eq!(offline["csrf"], view["csrf"]);
    assert_eq!(offline["status"]["state"], "unavailable");
    send(&app, action("logout"), json!({}), 200).await;
    send(&app, action("claim"), claim, 401).await;
    send(&app, action("receipt"), lookup, 401).await;
    assert_eq!(
        send(&app, me(), Value::Null, 200).await.1["status"]["receipts"],
        json!([])
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn bad_configuration_and_stale_or_busy_signers_fail_closed() {
    let dir = std::env::temp_dir().join(format!("faucet-{}", generate_csrf().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let socket = dir.join("s");
    let path = dir.join("web.json");
    let mut config = json!({
        "version":"policy2","socket":socket,"origin":ORIGIN_URL,"proxy":"127.0.0.1",
        "min_age_months":6,"payout":1000000,"repeat_days":0,"identity_key":"2a".repeat(32),
        "github":{"client_id":"test","client_secret":"example"}
    });
    let load = |config: &Value| {
        std::fs::write(&path, config.to_string()).unwrap();
        Faucet::load(path.to_str().unwrap())
    };
    for (key, value) in [
        ("origin", json!(null)),
        ("payout", json!(0)),
        ("proxy", json!("localhost")),
        ("github", json!({"client_id":"test","client_secret":""})),
        ("identity_key", json!("00".repeat(32))),
    ] {
        let mut invalid = config.clone();
        invalid[key] = value;
        assert!(load(&invalid).is_err(), "{key}");
    }
    config["origin"] = Value::Null;
    config["proxy"] = Value::Null;
    let f = Arc::new(load(&config).unwrap());
    let listener = UnixListener::bind(&socket).unwrap();
    let task = tokio::spawn(signer(listener));
    let response = status(
        State(f.clone()),
        ConnectInfo("127.0.0.1:42".parse().unwrap()),
        HeaderMap::new(),
    )
    .await
    .ok()
    .unwrap();
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    let public: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(public["status"]["state"], "unavailable");
    assert_eq!(public["status"]["version"], "policy2");
    assert!(public["status"]["balance"].is_null());
    task.abort();
    std::fs::remove_file(&socket).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    let _all_reads = f.reads.try_acquire_many(6).unwrap();
    assert!(matches!(
        f.request(Request::Status { account: None }).await,
        Err(Problem("busy"))
    ));
    let peer = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut line = String::new();
        BufReader::new(&mut stream)
            .read_line(&mut line)
            .await
            .unwrap();
        assert!(matches!(
            serde_json::from_str::<Request>(&line).unwrap(),
            Request::Claim { .. }
        ));
        stream.write_all(b"{\"problem\":\"busy\"}\n").await.unwrap();
    });
    let result = f
        .request(Request::Claim {
            account: ACCOUNT.into(),
            id: "ab".repeat(16),
            address: "tb1qexample".into(),
            version: "policy2".into(),
        })
        .await;
    assert!(matches!(result, Err(Problem("unavailable"))));
    peer.await.unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
}
