//! Connection handling and routing.

use crate::api::{self, AppState};
use crate::clock::{ClockError, Indicators};
use crate::rgb::{RgbError, POSITIONS};
use crate::device::{Action, DeviceError};
use crate::http::{self, ParseError, Request, Response};
use crate::json::Json;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MAX_CONNECTIONS: usize = 64;

fn error_json(status: u16, code: &str, message: &str) -> Response {
    Response::json(
        status,
        Json::obj()
            .field("error", Json::str(code))
            .field("message", Json::str(message))
            .build()
            .render(),
    )
}

pub fn route(state: &AppState, req: &Request) -> Response {
    let bound_port = state.config.bind.port();
    if !http::host_allowed(req.header("host"), bound_port, state.config.allow_lan) {
        return error_json(403, "host_not_allowed", "Доступ разрешён только через localhost.");
    }
    if req.method == "POST" {
        if let Some(action) = req.path.strip_prefix("/api/spotify/") {
            return spotify_command(state, req, action);
        }
        if let Some(action) = req.path.strip_prefix("/api/clock/") {
            return clock_command(state, req, action);
        }
        if let Some(action) = req.path.strip_prefix("/api/rgb/") {
            return rgb_command(state, req, action);
        }
    }
    if req.method != "GET" && req.method != "HEAD" {
        return error_json(405, "read_only", "Этот маршрут доступен только для чтения.");
    }
    match req.path.as_str() {
        "/api/health" => Response::json(200, api::health(state).render()),
        "/api/device/metrics" => Response::json(200, state.device.metrics(&state.config).render()),
        "/api/device/info" => Response::json(200, state.device.info(&state.config).render()),
        "/api/spotify" => Response::json(200, state.device.spotify(&state.config).render()),
        "/api/clock" => Response::json(200, state.clock.status(&state.config).render()),
        "/api/rgb" => Response::json(200, state.rgb.status(&state.config).render()),
        "/api/status" => {
            let body = if req.query_flag("demo") {
                api::demo_status(state)
            } else {
                api::live_status(state, req.query_flag("refresh"))
            };
            Response::json(200, body.render())
        }
        p if p.starts_with("/api/") => error_json(404, "not_found", "Неизвестный endpoint."),
        p => serve_static(state, p),
    }
}

/// Commands are accepted only from the ANE page itself: same origin, a custom header, no body.
fn command_guard(req: &Request, action_header: &str) -> Option<Response> {
    let origin = req.header("host").map(|host| format!("http://{host}"));
    if origin.as_deref() != req.header("origin")
        || req.header("x-ane-action") != Some(action_header)
        || matches!(req.header("sec-fetch-site"), Some(site) if site != "same-origin")
    {
        return Some(error_json(403, "origin_not_allowed", "Команда доступна с локальной страницы ANE."));
    }
    if req.header("transfer-encoding").is_some()
        || req.headers.iter().any(|(name, value)| name == "content-length" && value != "0")
    {
        return Some(error_json(400, "unexpected_body", "Тело запроса не поддерживается."));
    }
    None
}

fn spotify_command(state: &AppState, req: &Request, action: &str) -> Response {
    if !state.config.spotify_controls_enabled() {
        return error_json(403, "locked", DeviceError::Locked.message());
    }
    if let Some(rejected) = command_guard(req, "spotify") { return rejected; }
    let Some(action) = Action::parse(action, &req.query) else {
        return error_json(400, "invalid_action", "Недопустимое действие или громкость.");
    };
    match state.device.control(&state.config, action) {
        Ok(()) => Response::json(202, r#"{"queued":true}"#.into()),
        Err(error) => error_json(
            if error == DeviceError::NotReady { 409 } else { 503 },
            error.id(),
            error.message(),
        ),
    }
}

/// `show?text=HI&brightness=40&hold=0` plus optional indicator flags `plus1`, `plus2`, `minus`,
/// `degree` (each `0`/`1`) or the older `colon=1` (= both dots). `colon` cannot be mixed with
/// `plus1`/`plus2`. Unknown or repeated keys are rejected.
pub fn parse_show(query: &str) -> Option<(String, Indicators, u8, u64)> {
    let (mut text, mut brightness, mut hold) = (None, None, None);
    let (mut colon, mut plus1, mut plus2, mut minus, mut degree) = (None, None, None, None, None);
    let flag = |value: &str| match value { "1" => Some(true), "0" => Some(false), _ => None };
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        let slot_was_empty = match key {
            "text" => {
                // Only the display font travels: letters, digits, '-', '_' and spaces ('+' or %20).
                let decoded = value.replace("%20", " ").replace('+', " ");
                if decoded.chars().count() > 4 || !decoded.chars().all(|c| c.is_ascii_alphanumeric() || " -_".contains(c)) { return None; }
                text.replace(decoded).is_none()
            }
            "colon" => colon.replace(flag(value)?).is_none(),
            "plus1" => plus1.replace(flag(value)?).is_none(),
            "plus2" => plus2.replace(flag(value)?).is_none(),
            "minus" => minus.replace(flag(value)?).is_none(),
            "degree" => degree.replace(flag(value)?).is_none(),
            "brightness" => {
                if value.is_empty() || value.len() > 3 || !value.bytes().all(|b| b.is_ascii_digit()) { return None; }
                brightness.replace(value.parse::<u8>().ok()?).is_none()
            }
            "hold" => {
                if value.is_empty() || value.len() > 4 || !value.bytes().all(|b| b.is_ascii_digit()) { return None; }
                hold.replace(value.parse::<u64>().ok()?).is_none()
            }
            _ => return None,
        };
        if !slot_was_empty { return None; }
    }
    if colon.is_some() && (plus1.is_some() || plus2.is_some()) { return None; }
    let both = colon.unwrap_or(false);
    let ind = Indicators {
        plus1: plus1.unwrap_or(both), plus2: plus2.unwrap_or(both),
        minus: minus.unwrap_or(false), degree: degree.unwrap_or(false),
    };
    Some((text?, ind, brightness?, hold.unwrap_or(0)))
}

fn clock_command(state: &AppState, req: &Request, action: &str) -> Response {
    if !state.config.clock_writes_enabled() {
        return error_json(403, "locked", ClockError::Locked.message());
    }
    if let Some(rejected) = command_guard(req, "clock") { return rejected; }
    let result = match (action, req.query.as_str()) {
        ("restore", "") => state.clock.restore(&state.config),
        ("show", query) => match parse_show(query) {
            Some((text, ind, brightness, hold)) => state.clock.show(&state.config, &text, ind, brightness, hold),
            None => Err(ClockError::Invalid),
        },
        _ => Err(ClockError::Invalid),
    };
    match result {
        Ok(outcome) => {
            let d = outcome.reading.frame.decode();
            Response::json(200, Json::obj()
                .field("confirmed", Json::Bool(outcome.confirmed))
                .field("text", Json::opt_str(d.cells.iter().copied().collect::<Option<String>>()))
                .field("brightness_raw", Json::Num(d.brightness as f64))
                .field("plus1", Json::Bool(d.plus1))
                .field("plus2", Json::Bool(d.plus2))
                .field("minus", Json::Bool(d.minus))
                .field("degree", Json::Bool(d.degree))
                .build().render())
        }
        Err(error) => error_json(error.status(), error.id(), error.message()),
    }
}

fn hex_color(v: &str) -> Option<[u8; 3]> {
    if v.len() != 6 || !v.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
    let n = u32::from_str_radix(v, 16).ok()?;
    Some([(n >> 16) as u8, (n >> 8) as u8, n as u8])
}

/// `show?color=8b5cf6&brightness=40` (all six positions) or `show?leds=ff0000,…(6)&brightness=40`.
/// Exactly one of `color`/`leds`, `brightness` 1..=100; unknown or repeated keys are rejected.
pub fn parse_rgb_show(query: &str) -> Option<([[u8; 3]; POSITIONS], u8)> {
    let (mut colors, mut brightness) = (None, None);
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        let was_empty = match key {
            "color" => colors.replace([hex_color(value)?; POSITIONS]).is_none(),
            "leds" => {
                let list: Vec<[u8; 3]> = value.split(',').map(hex_color).collect::<Option<_>>()?;
                colors.replace(<[[u8; 3]; POSITIONS]>::try_from(list).ok()?).is_none()
            }
            "brightness" => {
                if value.is_empty() || value.len() > 3 || !value.bytes().all(|b| b.is_ascii_digit()) { return None; }
                let b: u8 = value.parse().ok()?;
                if !(1..=100).contains(&b) { return None; }
                brightness.replace(b).is_none()
            }
            _ => return None,
        };
        if !was_empty { return None; }
    }
    Some((colors?, brightness?))
}

fn rgb_command(state: &AppState, req: &Request, action: &str) -> Response {
    if !state.config.rgb_writes_enabled() {
        return error_json(403, "locked", RgbError::Locked.message());
    }
    if let Some(rejected) = command_guard(req, "rgb") { return rejected; }
    let result = match (action, req.query.as_str()) {
        ("restore", "") => state.rgb.restore(&state.config),
        ("show", query) => match parse_rgb_show(query) {
            Some((colors, brightness)) => state.rgb.show(&state.config, &colors, brightness),
            None => Err(RgbError::Invalid),
        },
        _ => Err(RgbError::Invalid),
    };
    match result {
        Ok(o) => Response::json(200, Json::obj()
            .field("confirmed", Json::Bool(o.confirmed))
            .field("written", Json::Bool(o.written))
            .field("leds", Json::Arr(o.ring.hex().into_iter().map(Json::str).collect()))
            .build().render()),
        Err(error) => error_json(error.status(), error.id(), error.message()),
    }
}

fn serve_static(state: &AppState, path: &str) -> Response {
    let root = state.config.static_dir();
    let Some(file) = http::resolve_static(root, path) else {
        return Response::text(404, "not found");
    };
    match std::fs::read(&file) {
        Ok(body) => Response {
            status: 200,
            content_type: http::content_type_for(&file),
            body,
            cache: if path.starts_with("/assets/") { "public, max-age=300" } else { "no-cache" },
        },
        Err(_) if file.extension().is_none() => {
            // SPA fallback for extension-less paths.
            match std::fs::read(root.join("index.html")) {
                Ok(body) => Response { status: 200, content_type: "text/html; charset=utf-8", body, cache: "no-cache" },
                Err(_) => frontend_missing(),
            }
        }
        Err(_) if path == "/" => frontend_missing(),
        Err(_) => Response::text(404, "not found"),
    }
}

fn frontend_missing() -> Response {
    Response::text(
        503,
        "Frontend is not built yet. Run: cd frontend && npm install && npm run build",
    )
}

pub fn handle(state: &AppState, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let response = match http::read_head(&mut stream) {
        Ok(req) => {
            let head_only = req.method == "HEAD";
            let resp = route(state, &req);
            let _ = resp.write_to(&mut stream, head_only);
            return;
        }
        Err(ParseError::TooLarge) => error_json(413, "too_large", "Request head too large."),
        Err(ParseError::Malformed) => error_json(400, "bad_request", "Malformed request."),
        Err(ParseError::Incomplete) => return,
    };
    let _ = response.write_to(&mut stream, false);
}

pub fn serve(listener: TcpListener, state: Arc<AppState>) {
    let active = Arc::new(AtomicUsize::new(0));
    for conn in listener.incoming() {
        let Ok(stream) = conn else { continue };
        if active.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
            let _ = error_json(503, "busy", "Too many connections.").write_to(&mut &stream, false);
            continue;
        }
        active.fetch_add(1, Ordering::SeqCst);
        let state = Arc::clone(&state);
        let active = Arc::clone(&active);
        std::thread::spawn(move || {
            handle(&state, stream);
            active.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::Config, device::Device};
    use std::sync::Mutex;

    const STATUS: &str = r#"receiver 42
supervisor 43
ANE_SPOTIFY_JSON
{"receiver_pid":42,"connected":true,"active":true,"paused":false,"title":"Sample","duration_ms":90000,"position_ms":12000,"volume":32,"profile":"fixture-private"}
"#;

    fn request(method: &str, path: &str, query: &str, origin: &str) -> Request {
        Request {
            method: method.into(), path: path.into(), query: query.into(),
            headers: vec![
                ("host".into(), "127.0.0.1:8787".into()),
                ("origin".into(), origin.into()),
                ("sec-fetch-site".into(), "same-origin".into()),
                ("x-ane-action".into(), "spotify".into()),
            ],
        }
    }

    fn fixture(enabled: bool, spotify_reply: &'static str) -> (AppState, Arc<Mutex<Vec<String>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&calls);
        let config = Config { device_host: Some("127.0.0.1".into()), spotify_controls: enabled, ..Config::default() };
        let mut state = AppState::new(config, true);
        state.device = Device::with_transport(move |_, command| {
            sink.lock().unwrap().push(command.to_owned());
            if command.contains(" --status") { return Ok(STATUS.into()); }
            if command.contains("/proc/meminfo") { return Ok("UPTIME 3600 0\nMemTotal: 1024 kB\nMemAvailable: 512 kB".into()); }
            Ok(spotify_reply.into())
        });
        (state, calls)
    }

    #[test]
    fn approved_same_origin_operations_reach_only_fixed_cli_commands() {
        let (state, calls) = fixture(true, "OK\n");
        let origin = "http://127.0.0.1:8787";
        for (path, query, command) in [
            ("pause", "", "--pause"), ("resume", "", "--resume"),
            ("previous", "", "--previous"), ("next", "", "--next"),
            ("volume", "value=41", "--volume 41"),
        ] {
            let response = route(&state, &request("POST", &format!("/api/spotify/{path}"), query, origin));
            assert_eq!(response.status, 202);
            assert_eq!(calls.lock().unwrap().last().unwrap(), &format!("/data/opt/spotify-connect/spotiya {command}"));
        }
    }

    #[test]
    fn protection_rejects_foreign_origin_disabled_mode_and_unvalidated_input() {
        let (mut state, calls) = fixture(true, "OK");
        let origin = "http://127.0.0.1:8787";
        assert_eq!(route(&state, &request("POST", "/api/spotify/pause", "", "https://other.invalid")).status, 403);
        for (path, query) in [("restart", ""), ("volume", "value=101"), ("volume", "value=10;ls"), ("pause", "cmd=ls")] {
            assert_eq!(route(&state, &request("POST", &format!("/api/spotify/{path}"), query, origin)).status, 400);
        }
        let mut body = request("POST", "/api/spotify/next", "", origin);
        body.headers.push(("content-length".into(), "10".into()));
        assert_eq!(route(&state, &body).status, 400);
        let valid = request("POST", "/api/spotify/pause", "", origin);
        state.config.allow_lan = true;
        assert_eq!(route(&state, &valid).status, 403);
        state.config.allow_lan = false;
        state.config.spotify_controls = false;
        assert_eq!(route(&state, &valid).status, 403);
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn read_routes_return_filtered_real_shape_and_command_errors_are_reported() {
        let (state, _) = fixture(true, "ERROR fixture");
        let origin = "http://127.0.0.1:8787";
        let response = route(&state, &request("GET", "/api/spotify", "", origin));
        let payload: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(payload["title"], "Sample");
        assert!(payload.get("profile").is_none());
        let response = route(&state, &request("GET", "/api/device/metrics", "", origin));
        let metrics: serde_json::Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(metrics["ram_used_bytes"], 524288);
        assert!(metrics["cpu_percent"].is_null());
        let response = route(&state, &request("POST", "/api/spotify/pause", "", origin));
        assert_eq!(response.status, 503);
        assert!(!String::from_utf8(response.body).unwrap().contains("fixture"));
    }

    #[test]
    fn clock_show_query_is_strictly_validated() {
        let none = Indicators::default();
        assert_eq!(parse_show("text=HI&colon=0&brightness=40&hold=0"), Some(("HI".into(), none, 40, 0)));
        assert_eq!(parse_show("text=+12+&brightness=5"), Some((" 12 ".into(), none, 5, 0)));
        assert_eq!(parse_show("text=1%2034&brightness=5&colon=1&hold=300"), Some(("1 34".into(), Indicators::colon(true), 5, 300)));
        let only = |plus1, plus2, minus, degree| Indicators { plus1, plus2, minus, degree };
        assert_eq!(parse_show("text=21&brightness=5&plus2=1&degree=1").unwrap().1, only(false, true, false, true));
        assert_eq!(parse_show("text=&brightness=5&plus1=1").unwrap().1, only(true, false, false, false));
        assert_eq!(parse_show("text=&brightness=5&minus=1").unwrap().1, only(false, false, true, false));
        assert_eq!(parse_show("text=8&brightness=5&plus1=1&plus2=1&minus=1&degree=1").unwrap().1, only(true, true, true, true));
        assert_eq!(parse_show("text=8&brightness=5&plus1=0&plus2=0&minus=0&degree=0").unwrap().1, only(false, false, false, false));
        assert_eq!(parse_show("text=8&brightness=5&colon=1&degree=1").unwrap().1, only(true, true, false, true));
        for bad in ["", "text=HI", "brightness=5", "text=HELLO&brightness=5", "text=H%3B&brightness=5",
                    "text=HI&brightness=5&text=X", "text=HI&brightness=-1", "text=HI&brightness=5&cmd=ls",
                    "text=HI&brightness=5&colon=yes", "text=$(id)&brightness=5", "text=HI&brightness=99999",
                    "text=HI&brightness=5&degree=2", "text=HI&brightness=5&minus=true", "text=HI&brightness=5&plus1=1&plus1=0",
                    "text=HI&brightness=5&colon=1&plus2=0", "text=HI&brightness=5&plus3=1", "text=HI&brightness=5&led=PLUS1",
                    "text=HI&brightness=5&degree=1;reboot"] {
            assert_eq!(parse_show(bad), None, "{bad}");
        }
    }

    #[test]
    fn clock_commands_are_locked_by_default_and_guarded_when_enabled() {
        use crate::clock::Clock;
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&calls);
        let fake = move |_: &Config, script: &str| {
            sink.lock().unwrap().push(script.to_owned());
            Ok("MAX 170\nSEG 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\nUTC 1\n".to_string())
        };
        let origin = "http://127.0.0.1:8787";
        let mut clock_req = request("POST", "/api/clock/show", "text=HI&brightness=40", origin);
        clock_req.headers.retain(|(k, _)| k != "x-ane-action");
        clock_req.headers.push(("x-ane-action".into(), "clock".into()));

        let mut state = AppState::new(Config { device_host: Some("127.0.0.1".into()), ..Config::default() }, true);
        state.clock = Clock::with_transport(fake.clone());
        assert_eq!(route(&state, &clock_req).status, 403, "locked without ANE_CLOCK_WRITES");
        let status = route(&state, &request("GET", "/api/clock", "", origin));
        assert_eq!(status.status, 200);
        assert!(String::from_utf8(status.body).unwrap().contains(r#""writes_enabled":false"#));
        let reads = calls.lock().unwrap().len();
        assert!(calls.lock().unwrap().iter().all(|c| !c.contains("for e in")), "status only reads");

        state.config.clock_writes = true;
        let spotify_header = request("POST", "/api/clock/show", "text=HI&brightness=40", origin);
        assert_eq!(route(&state, &spotify_header).status, 403, "wrong action header");
        assert_eq!(route(&state, &request("POST", "/api/clock/show", "text=HI&brightness=40", "https://evil.invalid")).status, 403);
        let mut bad = clock_req.clone();
        bad.query = "text=HI;reboot&brightness=40".into();
        assert_eq!(route(&state, &bad).status, 400);
        let mut unknown = clock_req.clone();
        unknown.path = "/api/clock/reboot".into();
        unknown.query = String::new();
        assert_eq!(route(&state, &unknown).status, 400);
        assert_eq!(calls.lock().unwrap().len(), reads, "rejected requests never reach the speaker");

        let ok = route(&state, &clock_req);
        assert_eq!(ok.status, 200);
        // The fake ignores writes, so the read-back does not match: the API must say so.
        assert!(String::from_utf8(ok.body).unwrap().contains(r#""confirmed":false"#));
    }

    #[test]
    fn rgb_show_query_is_strictly_validated() {
        let (c, b) = parse_rgb_show("color=8B5CF6&brightness=40").unwrap();
        assert_eq!((c[0], c[5], b), ([0x8b, 0x5c, 0xf6], [0x8b, 0x5c, 0xf6], 40));
        let (c, _) = parse_rgb_show("leds=ff0000,00ff00,0000ff,ffffff,000000,123456&brightness=1").unwrap();
        assert_eq!((c[1], c[5]), ([0, 255, 0], [0x12, 0x34, 0x56]));
        for bad in ["", "color=ff0000", "brightness=5", "color=ff000&brightness=5", "color=gg0000&brightness=5",
                    "color=%23ff0000&brightness=5", "color=ff0000&brightness=0", "color=ff0000&brightness=101",
                    "color=ff0000&leds=ff0000,ff0000,ff0000,ff0000,ff0000,ff0000&brightness=5",
                    "leds=ff0000,ff0000&brightness=5", "leds=ff0000,ff0000,ff0000,ff0000,ff0000,ff0000,ff0000&brightness=5",
                    "color=ff0000&brightness=5&cmd=ls", "color=ff0000&brightness=5&brightness=6", "color=$(id)&brightness=5"] {
            assert_eq!(parse_rgb_show(bad), None, "{bad}");
        }
    }

    #[test]
    fn rgb_commands_are_locked_by_default_and_guarded_when_enabled() {
        use crate::rgb::Rgb;
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&calls);
        let fake = move |_: &Config, script: &str| {
            sink.lock().unwrap().push(script.to_owned());
            Ok(format!("MAX 255\nPATTERNS 31\nRING {}\nTRIG {}\n", ["0"; 18].join(" "), ["none"; 18].join(" ")))
        };
        let origin = "http://127.0.0.1:8787";
        let mut rgb_req = request("POST", "/api/rgb/show", "color=ff0000&brightness=10", origin);
        rgb_req.headers.retain(|(k, _)| k != "x-ane-action");
        rgb_req.headers.push(("x-ane-action".into(), "rgb".into()));

        let mut state = AppState::new(Config { device_host: Some("127.0.0.1".into()), clock_writes: true, ..Config::default() }, true);
        state.rgb = Rgb::with_transport(fake);
        assert_eq!(route(&state, &rgb_req).status, 403, "clock flag does not unlock the ring");
        let status = route(&state, &request("GET", "/api/rgb", "", origin));
        let body = String::from_utf8(status.body).unwrap();
        assert!(body.contains(r#""writes_enabled":false"#) && body.contains(r#""controller":"idle""#), "{body}");
        assert!(calls.lock().unwrap().iter().all(|c| !c.contains("for e in") && !c.replace("2>/dev/null", "").contains('>')), "status only reads");
        let reads = calls.lock().unwrap().len();

        state.config.rgb_writes = true;
        assert_eq!(route(&state, &request("POST", "/api/rgb/show", "color=ff0000&brightness=10", origin)).status, 403, "spotify header");
        let mut foreign = rgb_req.clone();
        foreign.headers.retain(|(k, _)| k != "origin");
        foreign.headers.push(("origin".into(), "https://evil.invalid".into()));
        assert_eq!(route(&state, &foreign).status, 403);
        let mut bad = rgb_req.clone();
        bad.query = "color=ff0000;reboot&brightness=10".into();
        assert_eq!(route(&state, &bad).status, 400);
        let mut unknown = rgb_req.clone();
        unknown.path = "/api/rgb/pattern".into();
        assert_eq!(route(&state, &unknown).status, 400);
        let mut body = rgb_req.clone();
        body.headers.push(("content-length".into(), "4".into()));
        assert_eq!(route(&state, &body).status, 400);
        assert_eq!(calls.lock().unwrap().len(), reads, "rejected requests never reach the speaker");

        let ok = route(&state, &rgb_req);
        assert_eq!(ok.status, 200);
        // The fake ignores writes, so the read-back does not match: the API must say so.
        assert!(String::from_utf8(ok.body).unwrap().contains(r#""confirmed":false"#));
    }

    #[test]
    fn offline_status_does_not_send_a_control_command() {
        let mut state = AppState::new(Config { device_host: Some("station".into()), spotify_controls: true, ..Config::default() }, true);
        state.device = Device::with_transport(|_, command| {
            assert!(command.contains(" --status"));
            Err(DeviceError::Offline)
        });
        let origin = "http://127.0.0.1:8787";
        let status = route(&state, &request("GET", "/api/spotify", "", origin));
        assert!(String::from_utf8(status.body).unwrap().contains(r#""state":"offline""#));
        let response = route(&state, &request("POST", "/api/spotify/pause", "", origin));
        assert_eq!(response.status, 503);
    }
}
