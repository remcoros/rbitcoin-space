//! Prepare public, aggregate JSON once per observation, never per reader.
use axum::body::Bytes;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use miniz_oxide::deflate::compress_to_vec_zlib;

#[derive(Clone, Debug)]
pub(super) struct Payload {
    pub json: Bytes,
    deflated: Option<Bytes>,
}

impl Payload {
    pub fn plain(json: Bytes) -> Self {
        Self {
            json,
            deflated: None,
        }
    }

    // HTTP deflate uses a zlib wrapper. Skip the extra copy for small responses.
    pub fn compress(&mut self) {
        if self.json.len() >= 1024 {
            let compressed = compress_to_vec_zlib(&self.json, 6);
            if compressed.len() < self.json.len() {
                self.deflated = Some(compressed.into_boxed_slice().into());
            }
        }
    }

    pub fn response(self, headers: &HeaderMap) -> Response {
        let common = [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
            (header::VARY, "Accept-Encoding"),
        ];
        if let Some(bytes) = self.deflated
            && accepts_deflate(headers)
        {
            (common, [(header::CONTENT_ENCODING, "deflate")], bytes).into_response()
        } else {
            (common, self.json).into_response()
        }
    }
}

// Opt in only on an explicit, unweighted browser token. Keep plain JSON for ambiguous lists.
fn accepts_deflate(headers: &HeaderMap) -> bool {
    let mut accepted = false;
    for header in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(list) = header.to_str() else {
            return false;
        };
        for entry in list.split(',').map(str::trim) {
            if entry.eq_ignore_ascii_case("deflate") {
                accepted = true;
            } else if entry
                .split_once(';')
                .is_some_and(|(name, _)| name.trim().eq_ignore_ascii_case("deflate"))
            {
                return false;
            }
        }
    }
    accepted
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use axum::body::to_bytes;
    use miniz_oxide::inflate::decompress_to_vec_zlib;

    #[tokio::test]
    async fn compressed_and_plain_responses_are_the_same_report() {
        let json = Bytes::from(format!("[{}]", "12345,67890,".repeat(256) + "0"));
        let mut payload = Payload::plain(json.clone());
        let mut headers = HeaderMap::new();
        headers.append(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        headers.append(
            header::ACCEPT_ENCODING,
            " br, DeFlAtE , zstd".parse().unwrap(),
        );
        let first = payload.clone().response(&headers);
        assert_eq!(to_bytes(first.into_body(), json.len()).await.unwrap(), json);
        payload.compress();
        let compressed = payload.clone().response(&headers);
        let h = compressed.headers();
        assert_eq!(h.get(header::CONTENT_ENCODING).unwrap(), "deflate");
        assert_eq!(h.get(header::VARY).unwrap(), "Accept-Encoding");
        assert_eq!(h.get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(h.get(header::CONTENT_TYPE).unwrap(), "application/json");
        let bytes = to_bytes(compressed.into_body(), json.len() - 1)
            .await
            .unwrap();
        assert_eq!(decompress_to_vec_zlib(&bytes).unwrap(), json);
        let mut tiny = Payload::plain(Bytes::from_static(b"{}"));
        tiny.compress();
        assert!(tiny.deflated.is_none());
        headers.append(header::ACCEPT_ENCODING, "deflate;q=0".parse().unwrap());
        assert!(!accepts_deflate(&headers));
        for value in ["", "gzip, br", "*", "x-deflate", "deflate ;q=0, gzip"] {
            headers.insert(header::ACCEPT_ENCODING, value.parse().unwrap());
            let plain = payload.clone().response(&headers);
            assert!(plain.headers().get(header::CONTENT_ENCODING).is_none());
            assert_eq!(
                plain.headers().get(header::VARY).unwrap(),
                "Accept-Encoding"
            );
            assert_eq!(to_bytes(plain.into_body(), json.len()).await.unwrap(), json);
        }
        assert!(!accepts_deflate(&HeaderMap::new()));
    }
}
