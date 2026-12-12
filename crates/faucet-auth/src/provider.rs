//! Provider-specific endpoints, code exchange and transient identity checks.

use std::time::SystemTime;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use faucet_protocol::Client;
use form_urlencoded::Serializer;
use hyper::Request;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use jiff::tz::Offset;
use jiff::{Span, Timestamp};
use ring::digest::{SHA256, digest};
use serde::Deserialize;

use crate::AuthError::{self, Age, Cancelled, Invalid, Unavailable};
use crate::http::Http;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Provider {
    Github,
    Discord,
    X,
}

impl Provider {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Discord => "discord",
            Self::X => "x",
        }
    }

    fn issuer(self) -> &'static str {
        match self {
            Self::Github => "https://github.com/login/oauth",
            Self::Discord => "https://discord.com",
            Self::X => "https://x.com",
        }
    }

    fn redirect(self, origin: &str) -> String {
        format!("{origin}/auth/callback/{}", self.name())
    }

    pub(crate) fn authorization_url(
        self,
        client: &Client,
        origin: &str,
        state: &str,
        verifier: &str,
    ) -> String {
        let (path, scope) = match self {
            Self::Github => ("/authorize", ""),
            Self::Discord => ("/oauth2/authorize", "identify"),
            Self::X => ("/i/oauth2/authorize", "users.read tweet.read"),
        };
        let challenge = URL_SAFE_NO_PAD.encode(digest(&SHA256, verifier.as_bytes()));
        let mut query = Serializer::new(String::new());
        query
            .append_pair("client_id", &client.client_id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", &self.redirect(origin))
            .append_pair("state", state)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &challenge)
            .append_pair("scope", scope);
        format!(
            "{}{path}?{}",
            self.issuer(),
            query.finish().replace('+', "%20")
        )
    }

    async fn exchange(
        self,
        http: &Http,
        client: &Client,
        origin: &str,
        verifier: &str,
        code: &str,
    ) -> Result<String, AuthError> {
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct Token {
            access_token: String,
            token_type: String,
            error: Option<String>,
            scope: Option<String>,
        }

        let (host, path) = match self {
            Self::Github => ("github.com", "/login/oauth/access_token"),
            Self::Discord => ("discord.com", "/api/oauth2/token"),
            Self::X => ("api.x.com", "/2/oauth2/token"),
        };
        let mut req = Request::post(path).header(CONTENT_TYPE, "application/x-www-form-urlencoded");
        let body = {
            let mut form = Serializer::new(String::new());
            form.append_pair("grant_type", "authorization_code")
                .append_pair("code", code)
                .append_pair("redirect_uri", &self.redirect(origin))
                .append_pair("code_verifier", verifier);
            if self == Self::X {
                let basic =
                    STANDARD.encode(format!("{}:{}", client.client_id, client.client_secret));
                req = req.header(AUTHORIZATION, format!("Basic {basic}"));
            } else {
                form.append_pair("client_id", &client.client_id)
                    .append_pair("client_secret", &client.client_secret);
            }
            form.finish()
        };
        let bytes = http.json(host, req, body).await?;
        let token: Token = serde_json::from_slice(&bytes).map_err(|_| Unavailable)?;
        // GitHub can return an OAuth error in a successful HTTP response.
        if token.error.is_some() {
            return Err(AuthError::Provider);
        }
        if !token.token_type.eq_ignore_ascii_case("bearer")
            || token.access_token.is_empty()
            || token.access_token.len() > 4096
            || !token.access_token.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(Unavailable);
        }
        // A shared registration can carry previous grants. Verify public-only access before /user.
        if self == Self::Github && token.scope.as_deref() != Some("") {
            return Err(AuthError::Provider);
        }
        Ok(token.access_token)
    }

    pub(crate) async fn identify(
        self,
        http: &Http,
        client: &Client,
        origin: &str,
        verifier: &str,
        code: &str,
        months: u32,
    ) -> Result<u64, AuthError> {
        let (host, path) = match self {
            Self::Github => ("api.github.com", "/user"),
            Self::Discord => ("discord.com", "/api/v10/users/@me"),
            Self::X if months != 0 => ("api.x.com", "/2/users/me?user.fields=created_at"),
            Self::X => ("api.x.com", "/2/users/me"),
        };
        let token = self.exchange(http, client, origin, verifier, code).await?;
        let req = Request::get(path).header(AUTHORIZATION, format!("Bearer {token}"));
        let profile = http.json(host, req, String::new()).await?;
        let now = Timestamp::try_from(SystemTime::now()).map_err(|_| Unavailable)?;
        self.eligible_id(&profile, months, now)
    }

    pub(crate) fn eligible_id(
        self,
        profile: &[u8],
        months: u32,
        now: Timestamp,
    ) -> Result<u64, AuthError> {
        #[derive(Deserialize)]
        struct User<T> {
            id: T,
            created_at: Option<String>,
        }
        #[derive(Deserialize)]
        struct Response {
            data: User<String>,
        }

        let (id, created) = match self {
            Self::Github => {
                let user: User<u64> = serde_json::from_slice(profile).map_err(|_| Unavailable)?;
                (user.id, timestamp(user.created_at))
            }
            Self::Discord => {
                let user: User<String> =
                    serde_json::from_slice(profile).map_err(|_| Unavailable)?;
                let id = decimal_id(&user.id)?;
                // Discord snowflake, milliseconds from 2015-01-01 UTC.
                let created =
                    Timestamp::from_millisecond((id >> 22) as i64 + 1_420_070_400_000).ok();
                (id, created)
            }
            Self::X => {
                let user: Response = serde_json::from_slice(profile).map_err(|_| Unavailable)?;
                (decimal_id(&user.data.id)?, timestamp(user.data.created_at))
            }
        };
        if id == 0 {
            return Err(Unavailable);
        }
        if months != 0 {
            // Add whole calendar months in UTC, clamping to the target month's last day.
            let age = Span::new().try_months(months).map_err(|_| Age)?;
            let created = Offset::UTC.to_datetime(created.ok_or(Age)?);
            let eligible = created.checked_add(age).map_err(|_| Age)?;
            if eligible > Offset::UTC.to_datetime(now) {
                return Err(Age);
            }
        }
        Ok(id)
    }
}

fn decimal_id(raw: &str) -> Result<u64, AuthError> {
    let id = raw.parse::<u64>().map_err(|_| Unavailable)?;
    if id.to_string() != raw {
        return Err(Unavailable);
    }
    Ok(id)
}

fn timestamp(value: Option<String>) -> Option<Timestamp> {
    value?.parse().ok()
}

#[derive(Default)]
pub(crate) struct Callback {
    pub(crate) state: String,
    issuer: Option<String>,
    code: Option<String>,
    error: Option<String>,
    ambiguous: bool,
}

impl Callback {
    pub(crate) fn parse(query: &str) -> Result<Self, AuthError> {
        if query.len() > 4096 {
            return Err(Invalid);
        }
        let mut out = Self::default();
        let mut state = None;
        for (key, value) in form_urlencoded::parse(query.as_bytes()) {
            let field = match key.as_ref() {
                "state" => &mut state,
                "iss" => &mut out.issuer,
                "code" => &mut out.code,
                "error" => &mut out.error,
                _ => continue,
            };
            if field.replace(value.into_owned()).is_some() {
                if key == "state" {
                    return Err(Invalid);
                }
                // Consume a valid browser-bound state before reporting a malformed response.
                out.ambiguous = true;
            }
        }
        out.state = state.ok_or(Invalid)?;
        Ok(out)
    }

    pub(crate) fn code(self, provider: Provider) -> Result<String, AuthError> {
        // GitHub and Discord advertise RFC 9207. Validate the issuer even on denials.
        if self.ambiguous
            || self
                .issuer
                .as_deref()
                .map_or(provider != Provider::X, |s| s != provider.issuer())
        {
            return Err(AuthError::Provider);
        }
        match (self.error, self.code) {
            (Some(err), None) if err == "access_denied" => Err(Cancelled),
            (None, Some(code))
                if !code.is_empty()
                    && code.len() <= 2048
                    && code.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                Ok(code)
            }
            _ => Err(AuthError::Provider),
        }
    }
}
