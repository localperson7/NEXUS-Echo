//! Read-only reachability probes.
//!
//! Every probe here is passive or equivalent to what a browser does:
//! * ADB  — TCP connect only, nothing is sent.
//! * SSH  — TCP connect, read the server's identification banner, close.
//!   No key exchange, no authentication attempt.
//! * Luna — a single `GET /` (exactly what opening the page in a browser does).
//!
//! No probe can modify the speaker. The target host comes ONLY from local
//! config, never from an HTTP request, so the endpoint cannot be used as an
//! SSRF/port-scanner by a web page.

use crate::json::Json;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceKind {
    Adb,
    Ssh,
    Luna,
}

impl ServiceKind {
    pub fn id(self) -> &'static str {
        match self {
            ServiceKind::Adb => "adb",
            ServiceKind::Ssh => "ssh",
            ServiceKind::Luna => "luna",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            ServiceKind::Adb => "Network ADB",
            ServiceKind::Ssh => "Dropbear SSH",
            ServiceKind::Luna => "Luna Web",
        }
    }
    pub fn method(self) -> &'static str {
        match self {
            ServiceKind::Adb => "tcp-connect",
            ServiceKind::Ssh => "ssh-banner",
            ServiceKind::Luna => "http-get-root",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeState {
    Reachable,
    Refused,
    Timeout,
    Unresolved,
    Error,
}

impl ProbeState {
    pub fn id(self) -> &'static str {
        match self {
            ProbeState::Reachable => "reachable",
            ProbeState::Refused => "refused",
            ProbeState::Timeout => "timeout",
            ProbeState::Unresolved => "unresolved",
            ProbeState::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ServiceResult {
    pub kind: ServiceKind,
    pub port: u16,
    pub state: ProbeState,
    pub latency_ms: Option<f64>,
    /// Short, sanitized, human-readable detail (banner, HTTP status, error).
    pub detail: Option<String>,
}

impl ServiceResult {
    pub fn to_json(&self) -> Json {
        Json::obj()
            .field("id", Json::str(self.kind.id()))
            .field("label", Json::str(self.kind.label()))
            .field("port", Json::Num(self.port as f64))
            .field("method", Json::str(self.kind.method()))
            .field("state", Json::str(self.state.id()))
            .field("latency_ms", Json::opt_num(self.latency_ms))
            .field("detail", Json::opt_str(self.detail.clone()))
            .build()
    }
}

/// Drop control/bidi characters and cap the length — device output is untrusted.
/// (The frontend renders it as text, never as HTML.)
pub fn sanitize(s: &str, max: usize) -> String {
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
        .take(max)
        .collect();
    cleaned.trim().to_string()
}

pub fn parse_ssh_banner(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    text.lines()
        .map(str::trim)
        .find(|l| l.starts_with("SSH-"))
        .map(|l| sanitize(l, 120))
}

/// Returns (status code, Server header, <title>).
pub fn parse_http_response(bytes: &[u8]) -> (Option<u16>, Option<String>, Option<String>) {
    let text = String::from_utf8_lossy(bytes);
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok());
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let server = head.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim()
            .eq_ignore_ascii_case("server")
            .then(|| sanitize(v, 80))
    });
    let lower = body.to_ascii_lowercase();
    let title = lower.find("<title").and_then(|start| {
        let open_end = lower[start..].find('>')? + start + 1;
        let close = lower[open_end..].find("</title>")? + open_end;
        let t = sanitize(&body[open_end..close], 80);
        (!t.is_empty()).then_some(t)
    });
    (status, server, title)
}

fn resolve(host: &str, port: u16) -> Option<SocketAddr> {
    (host, port).to_socket_addrs().ok()?.next()
}

fn classify(err: &std::io::Error) -> ProbeState {
    use std::io::ErrorKind::*;
    match err.kind() {
        ConnectionRefused => ProbeState::Refused,
        TimedOut | WouldBlock => ProbeState::Timeout,
        _ => ProbeState::Error,
    }
}

pub fn probe_service(host: &str, kind: ServiceKind, port: u16, timeout: Duration) -> ServiceResult {
    let mut result = ServiceResult {
        kind,
        port,
        state: ProbeState::Error,
        latency_ms: None,
        detail: None,
    };
    let Some(addr) = resolve(host, port) else {
        result.state = ProbeState::Unresolved;
        result.detail = Some("имя хоста не разрешается".into());
        return result;
    };
    let started = Instant::now();
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(s) => s,
        Err(e) => {
            result.state = classify(&e);
            result.detail = Some(sanitize(&e.to_string(), 120));
            return result;
        }
    };
    result.latency_ms = Some((started.elapsed().as_secs_f64() * 10_000.0).round() / 10.0);
    result.state = ProbeState::Reachable;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    match kind {
        ServiceKind::Adb => {
            result.detail = Some("порт открыт (протокол ADB не использовался)".into());
        }
        ServiceKind::Ssh => {
            let mut buf = [0u8; 256];
            result.detail = match stream.read(&mut buf) {
                Ok(n) if n > 0 => parse_ssh_banner(&buf[..n])
                    .or_else(|| Some("порт открыт, баннер SSH не распознан".into())),
                _ => Some("порт открыт, баннер не получен".into()),
            };
        }
        ServiceKind::Luna => {
            let req = format!(
                "GET / HTTP/1.0\r\nHost: {host}:{port}\r\nUser-Agent: ANE/0.1 read-only-probe\r\nAccept: text/html\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).is_err() {
                result.detail = Some("порт открыт, запрос не отправлен".into());
                return result;
            }
            let mut buf = Vec::with_capacity(8192);
            let _ = stream.take(64 * 1024).read_to_end(&mut buf);
            let (status, server, title) = parse_http_response(&buf);
            result.detail = Some(match (status, title, server) {
                (Some(code), Some(t), _) => format!("HTTP {code} · «{t}»"),
                (Some(code), None, Some(s)) => format!("HTTP {code} · {s}"),
                (Some(code), None, None) => format!("HTTP {code}"),
                (None, ..) => "порт открыт, ответ не похож на HTTP".into(),
            });
        }
    }
    result
}

/// Probe all known services in parallel.
pub fn probe_all(
    host: &str,
    ports: &[(ServiceKind, u16)],
    timeout: Duration,
) -> Vec<ServiceResult> {
    let handles: Vec<_> = ports
        .iter()
        .map(|&(kind, port)| {
            let host = host.to_string();
            std::thread::spawn(move || probe_service(&host, kind, port, timeout))
        })
        .collect();
    handles
        .into_iter()
        .zip(ports)
        .map(|(h, &(kind, port))| {
            h.join().unwrap_or(ServiceResult {
                kind,
                port,
                state: ProbeState::Error,
                latency_ms: None,
                detail: Some("внутренняя ошибка проверки".into()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_dropbear_banner() {
        let b = parse_ssh_banner(b"SSH-2.0-dropbear_2022.83\r\n").unwrap();
        assert_eq!(b, "SSH-2.0-dropbear_2022.83");
        assert!(parse_ssh_banner(b"hello").is_none());
    }

    #[test]
    fn parses_http_status_server_and_title() {
        let raw = b"HTTP/1.1 200 OK\r\nServer: lighttpd\r\n\r\n<html><head><TITLE>Luna \x1b[31m</title></head>";
        let (s, server, title) = parse_http_response(raw);
        assert_eq!(s, Some(200));
        assert_eq!(server.as_deref(), Some("lighttpd"));
        assert_eq!(title.as_deref(), Some("Luna [31m"));
    }

    #[test]
    fn sanitize_strips_control_chars_and_caps_length() {
        assert_eq!(sanitize("a\u{7}b\nc", 10), "abc");
        assert_eq!(sanitize("abcdef", 3), "abc");
    }

    #[test]
    fn reachable_ssh_like_listener_reports_banner() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let _ = s.write_all(b"SSH-2.0-dropbear_test\r\n");
            }
        });
        let r = probe_service(
            "127.0.0.1",
            ServiceKind::Ssh,
            port,
            Duration::from_millis(800),
        );
        assert_eq!(r.state, ProbeState::Reachable);
        assert_eq!(r.detail.as_deref(), Some("SSH-2.0-dropbear_test"));
        assert!(r.latency_ms.is_some());
    }

    #[test]
    fn closed_port_is_reported_as_refused() {
        // Bind then drop to obtain a port that is (almost certainly) closed.
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let r = probe_service(
            "127.0.0.1",
            ServiceKind::Adb,
            port,
            Duration::from_millis(500),
        );
        assert_eq!(r.state, ProbeState::Refused);
        assert!(r.latency_ms.is_none());
    }

    #[test]
    fn luna_probe_sends_only_get_root() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut buf = [0u8; 1024];
                let n = s.read(&mut buf).unwrap_or(0);
                tx.send(String::from_utf8_lossy(&buf[..n]).to_string()).ok();
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\n\r\n<title>Luna</title>");
            }
        });
        let r = probe_service(
            "127.0.0.1",
            ServiceKind::Luna,
            port,
            Duration::from_millis(800),
        );
        let req = rx.recv().unwrap();
        assert!(req.starts_with("GET / HTTP/1.0\r\n"));
        assert_eq!(r.detail.as_deref(), Some("HTTP 200 · «Luna»"));
    }
}
