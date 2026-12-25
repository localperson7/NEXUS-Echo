//! Minimal HTTP/1.1 primitives: request-head parsing, responses, Host-header
//! guard (DNS-rebinding protection) and safe static-path resolution.

use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_HEAD_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn query_flag(&self, key: &str) -> bool {
        self.query.split('&').any(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, "1"));
            k == key && matches!(v, "1" | "true" | "")
        })
    }
}

#[derive(Debug, PartialEq)]
pub enum ParseError {
    TooLarge,
    Malformed,
    Incomplete,
}

pub fn parse_head(raw: &[u8]) -> Result<Request, ParseError> {
    let text = std::str::from_utf8(raw).map_err(|_| ParseError::Malformed)?;
    let head = text.split("\r\n\r\n").next().ok_or(ParseError::Malformed)?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or(ParseError::Malformed)?;
    let mut parts = request_line.split(' ');
    let method = parts
        .next()
        .filter(|m| !m.is_empty())
        .ok_or(ParseError::Malformed)?;
    let target = parts.next().ok_or(ParseError::Malformed)?;
    let version = parts.next().ok_or(ParseError::Malformed)?;
    if !version.starts_with("HTTP/1.") || parts.next().is_some() || !target.starts_with('/') {
        return Err(ParseError::Malformed);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut headers = Vec::new();
    for line in lines {
        let (k, v) = line.split_once(':').ok_or(ParseError::Malformed)?;
        headers.push((k.trim().to_string(), v.trim().to_string()));
    }
    Ok(Request {
        method: method.to_string(),
        path: path.to_string(),
        query: query.to_string(),
        headers,
    })
}

/// Read just the bounded HTTP head. Bytes buffered after the blank line remain
/// available for the one endpoint which accepts a body.
pub fn read_head<R: BufRead>(stream: &mut R) -> Result<Request, ParseError> {
    let mut bounded = stream.take(MAX_HEAD_BYTES as u64 + 1);
    let mut buf = Vec::with_capacity(1024);
    loop {
        let n = bounded
            .read_until(b'\n', &mut buf)
            .map_err(|_| ParseError::Incomplete)?;
        if buf.len() > MAX_HEAD_BYTES {
            return Err(ParseError::TooLarge);
        }
        if n == 0 {
            return Err(ParseError::Incomplete);
        }
        if buf.ends_with(b"\r\n\r\n") {
            return parse_head(&buf);
        }
    }
}

/// Accept only loopback Host headers for the port we are bound to. This blocks
/// DNS-rebinding attacks where a malicious site resolves its own name to
/// 127.0.0.1 and then reads our API.
pub fn host_allowed(host_header: Option<&str>, bound_port: u16, allow_any: bool) -> bool {
    if allow_any {
        return true;
    }
    let Some(host) = host_header else {
        return false;
    };
    let host = host.trim().to_ascii_lowercase();
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host == format!("{name}:{bound_port}"))
}

pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
    pub cache: &'static str,
    pub media: Option<MediaRange>,
}

pub struct MediaRange {
    pub length: usize,
    pub total: usize,
    pub range: Option<(usize, usize)>,
}

impl Response {
    pub fn json(status: u16, body: String) -> Response {
        Response {
            status,
            content_type: "application/json; charset=utf-8",
            body: body.into_bytes(),
            cache: "no-store",
            media: None,
        }
    }

    pub fn text(status: u16, body: &str) -> Response {
        Response {
            status,
            content_type: "text/plain; charset=utf-8",
            body: body.as_bytes().to_vec(),
            cache: "no-store",
            media: None,
        }
    }

    pub fn reason(status: u16) -> &'static str {
        match status {
            200 => "OK",
            202 => "Accepted",
            206 => "Partial Content",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            409 => "Conflict",
            413 => "Payload Too Large",
            416 => "Range Not Satisfiable",
            500 => "Internal Server Error",
            503 => "Service Unavailable",
            _ => "Unknown",
        }
    }

    pub fn write_to<W: Write>(&self, out: &mut W, head_only: bool) -> std::io::Result<()> {
        let mut head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {}\r\n",
            self.status,
            Self::reason(self.status),
            self.content_type,
            self.media
                .as_ref()
                .map_or(self.body.len(), |range| range.length),
            self.cache
        );
        if let Some(media) = &self.media {
            head.push_str("Accept-Ranges: bytes\r\n");
            if let Some((start, end)) = media.range {
                head.push_str(&format!(
                    "Content-Range: bytes {start}-{end}/{}\r\n",
                    media.total
                ));
            } else if self.status == 416 {
                head.push_str(&format!("Content-Range: bytes */{}\r\n", media.total));
            }
        }
        head.push_str(concat!(
            "X-Content-Type-Options: nosniff\r\n",
            "X-Frame-Options: DENY\r\n",
            "Referrer-Policy: no-referrer\r\n",
            "Cross-Origin-Opener-Policy: same-origin\r\n",
            "Cross-Origin-Resource-Policy: same-origin\r\n",
            "Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; ",
            "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\r\n",
            "Connection: close\r\n\r\n"
        ));
        out.write_all(head.as_bytes())?;
        if !head_only {
            out.write_all(&self.body)?;
        }
        out.flush()
    }
}

/// Map a URL path to a file under `root`, refusing anything suspicious.
/// Only plain segments of `[A-Za-z0-9._-]` are allowed, no `..`, no `%`.
pub fn resolve_static(root: &Path, url_path: &str) -> Option<PathBuf> {
    let rel = url_path.strip_prefix('/')?;
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let mut out = root.to_path_buf();
    for seg in rel.split('/') {
        let ok = !seg.is_empty()
            && seg != "."
            && seg != ".."
            && !seg.starts_with('.')
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !ok {
            return None;
        }
        out.push(seg);
    }
    Some(out)
}

pub fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "glb" => "model/gltf-binary",
        "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_station_model_as_binary_gltf() {
        let root = Path::new("dist");
        let asset = resolve_static(root, "/assets/models/station-mini2-VXU5CJEK.glb").unwrap();
        assert_eq!(content_type_for(&asset), "model/gltf-binary");
    }

    #[test]
    fn parses_basic_get() {
        let r =
            parse_head(b"GET /api/status?demo=1 HTTP/1.1\r\nHost: localhost:8787\r\n\r\n").unwrap();
        assert_eq!(r.method, "GET");
        assert_eq!(r.path, "/api/status");
        assert!(r.query_flag("demo"));
        assert!(!r.query_flag("refresh"));
        assert_eq!(r.header("host"), Some("localhost:8787"));
    }

    #[test]
    fn rejects_malformed_request_lines() {
        assert_eq!(parse_head(b"GET\r\n\r\n"), Err(ParseError::Malformed));
        assert_eq!(
            parse_head(b"GET http://evil/ HTTP/1.1\r\n\r\n"),
            Err(ParseError::Malformed)
        );
        assert_eq!(
            parse_head(b"GET / SPDY/3\r\n\r\n"),
            Err(ParseError::Malformed)
        );
    }

    #[test]
    fn read_head_enforces_size_limit() {
        let mut big = b"GET / HTTP/1.1\r\nX: ".to_vec();
        big.extend(std::iter::repeat_n(b'a', MAX_HEAD_BYTES + 10));
        assert_eq!(read_head(&mut big.as_slice()), Err(ParseError::TooLarge));
    }

    #[test]
    fn host_guard_blocks_rebinding() {
        assert!(host_allowed(Some("127.0.0.1:8787"), 8787, false));
        assert!(host_allowed(Some("LOCALHOST:8787"), 8787, false));
        assert!(host_allowed(Some("[::1]:8787"), 8787, false));
        assert!(!host_allowed(Some("evil.example:8787"), 8787, false));
        assert!(!host_allowed(Some("localhost:9999"), 8787, false));
        assert!(!host_allowed(None, 8787, false));
        assert!(host_allowed(Some("anything"), 8787, true));
    }

    #[test]
    fn static_resolution_rejects_traversal() {
        let root = Path::new("/srv/dist");
        assert_eq!(resolve_static(root, "/"), Some(root.join("index.html")));
        assert_eq!(
            resolve_static(root, "/assets/app.js"),
            Some(root.join("assets/app.js"))
        );
        for bad in [
            "/../etc/passwd",
            "/a/../../b",
            "/%2e%2e/x",
            "/.env",
            "//x",
            "/a\\b",
        ] {
            assert_eq!(resolve_static(root, bad), None, "{bad}");
        }
    }
}
