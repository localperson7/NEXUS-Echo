//! End-to-end: start the real server on an ephemeral loopback port and talk
//! raw HTTP to it.

use ane_backend::{api::AppState, config::Config, server};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;

fn start(device_host: Option<&str>, static_dir: PathBuf) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let cfg = Config {
        bind: listener.local_addr().unwrap(),
        device_host: device_host.map(str::to_string),
        static_dir,
        probe_timeout_ms: 300,
        ..Config::default()
    };
    let state = Arc::new(AppState::new(cfg, false));
    std::thread::spawn(move || server::serve(listener, state));
    port
}

fn raw(port: u16, request: &str) -> (u16, String, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.write_all(request.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let status = out.split_whitespace().nth(1).unwrap().parse().unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    (status, head.to_string(), body.to_string())
}

fn get(port: u16, path: &str) -> (u16, String, String) {
    raw(
        port,
        &format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
    )
}

fn temp_dist() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ane-dist-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "<!doctype html><title>ANE</title>").unwrap();
    std::fs::write(dir.join("assets/app.js"), "console.log(1)").unwrap();
    dir
}

#[test]
fn health_endpoint_reports_read_only() {
    let port = start(None, temp_dist());
    let (status, head, body) = get(port, "/api/health");
    assert_eq!(status, 200);
    assert!(head.contains("application/json"));
    assert!(head.contains("Content-Security-Policy"));
    assert!(body.contains(r#""read_only":true"#));
    assert!(body.contains(r#""hardware_writes":false"#));
    assert!(body.contains(r#""audio_playback":false"#));
    assert!(body.contains(r#""alice_speech":false"#));
}

fn speak_post(port: u16, origin: &str, body: &str) -> (u16, String) {
    let request = format!(
        "POST /api/speak HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n\
         Sec-Fetch-Site: same-origin\r\nX-ANE-Action: speak\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let (status, _, body) = raw(port, &request);
    (status, body)
}

#[test]
fn alice_speech_is_locked_by_default_and_reported_apart_from_hardware_writes() {
    // Off by default: a valid phrase from the panel origin is refused before ADB is contacted.
    let port = start_with(|c| c.device_host = Some("192.0.2.1".into()));
    let origin = format!("http://127.0.0.1:{port}");
    let (status, body) = speak_post(port, &origin, r#"{"text":"Привет"}"#);
    assert_eq!(status, 403, "{body}");
    assert!(body.contains(r#""error":"locked""#), "{body}");
    let (_, _, state) = get(port, "/api/speak");
    assert!(state.contains(r#""enabled":false"#), "{state}");

    // Enabled: health says so, clock/RGB/Spotify stay off. Only rejected requests are sent here,
    // so the test never opens the speech channel.
    let port = start_with(|c| {
        c.device_host = Some("192.0.2.1".into());
        c.alice_speech = true;
    });
    let (_, _, health) = get(port, "/api/health");
    assert!(health.contains(r#""read_only":false"#), "{health}");
    assert!(health.contains(r#""hardware_writes":false"#), "{health}");
    assert!(health.contains(r#""audio_playback":false"#), "{health}");
    assert!(health.contains(r#""alice_speech":true"#), "{health}");
    let (status, _) = speak_post(port, "https://evil.invalid", r#"{"text":"Привет"}"#);
    assert_eq!(status, 403);
    let origin = format!("http://127.0.0.1:{port}");
    let (status, _) = speak_post(port, &origin, r#"{"text":"<speak>a</speak>"}"#);
    assert_eq!(status, 400);
    let (_, _, state) = get(port, "/api/speak");
    assert!(
        state.contains(r#""enabled":true"#) && state.contains(r#""job":0"#),
        "{state}"
    );
}

#[test]
fn approved_audio_playback_is_reported_apart_from_hardware_writes() {
    let port = start_with(|c| {
        c.device_host = Some("192.0.2.1".into());
        c.audio_playback = true;
        c.audio_bt_sink = Some("bluez_output.AA_BB_CC_DD_EE_FF.1".into());
    });
    let (_, _, health) = get(port, "/api/health");
    // Not read-only any more, but clock, RGB and Spotify commands stay off.
    assert!(health.contains(r#""read_only":false"#), "{health}");
    assert!(health.contains(r#""hardware_writes":false"#), "{health}");
    assert!(health.contains(r#""audio_playback":true"#), "{health}");
    let origin = format!("http://127.0.0.1:{port}");
    let (status, body) = spotify_post(port, "pause", &origin);
    assert_eq!(status, 403);
    assert!(body.contains(r#""error":"locked""#), "{body}");
}

#[test]
fn non_get_methods_are_rejected() {
    let port = start(None, temp_dist());
    for m in ["POST", "PUT", "DELETE", "PATCH"] {
        let (status, _, body) = raw(
            port,
            &format!(
                "{m} /api/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"
            ),
        );
        assert_eq!(status, 405, "{m}");
        assert!(body.contains("read_only"));
    }
}

#[test]
fn foreign_host_header_is_forbidden() {
    let port = start(None, temp_dist());
    let (status, _, _) = raw(
        port,
        "GET /api/status HTTP/1.1\r\nHost: attacker.example\r\n\r\n",
    );
    assert_eq!(status, 403);
}

#[test]
fn unconfigured_and_demo_status() {
    let port = start(None, temp_dist());
    let (_, _, live) = get(port, "/api/status");
    assert!(live.contains(r#""mode":"unconfigured""#));
    assert!(live.contains(r#""synthetic":false"#));
    let (_, _, demo) = get(port, "/api/status?demo=1");
    assert!(demo.contains(r#""synthetic":true"#));
}

#[test]
fn live_probe_against_closed_local_ports_reports_offline() {
    // 127.0.0.1 with default ports 5555/2222/8100 — on a CI box these are
    // closed, so the device must be reported as offline, never as online.
    let port = start(Some("127.0.0.1"), temp_dist());
    let (status, _, body) = get(port, "/api/status");
    assert_eq!(status, 200);
    assert!(body.contains(r#""mode":"live""#));
    assert!(
        !body.contains(r#""overall":"online""#) || std::env::var("ANE_TEST_LOCAL_SPEAKER").is_ok()
    );
}

#[test]
fn static_files_and_traversal() {
    let port = start(None, temp_dist());
    let (s, _, body) = get(port, "/");
    assert_eq!(s, 200);
    assert!(body.contains("<title>ANE</title>"));
    let (s, head, _) = get(port, "/assets/app.js");
    assert_eq!(s, 200);
    assert!(head.contains("text/javascript"));
    let (s, _, _) = get(port, "/../Cargo.toml");
    assert_eq!(s, 404);
    let (s, _, _) = get(port, "/api/nope");
    assert_eq!(s, 404);
}

#[test]
fn malformed_request_gets_400() {
    let port = start(None, temp_dist());
    let (s, _, _) = raw(port, "BROKEN\r\n\r\n");
    assert_eq!(s, 400);
}

fn start_with(configure: impl FnOnce(&mut Config)) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut cfg = Config {
        bind: listener.local_addr().unwrap(),
        static_dir: temp_dist(),
        probe_timeout_ms: 300,
        ..Config::default()
    };
    configure(&mut cfg);
    let state = Arc::new(AppState::new(cfg, false));
    std::thread::spawn(move || server::serve(listener, state));
    port
}

fn spotify_post(port: u16, action: &str, origin: &str) -> (u16, String) {
    let (status, _, body) = raw(
        port,
        &format!(
            "POST /api/spotify/{action} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n\
         X-ANE-Action: spotify\r\nSec-Fetch-Site: same-origin\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    (status, body)
}

#[test]
fn live_routes_report_unconfigured_without_contacting_adb() {
    let port = start_with(|_| {});
    for path in ["/api/spotify", "/api/device/metrics", "/api/device/info"] {
        let (status, head, body) = get(port, path);
        assert_eq!(status, 200, "{path}");
        assert!(head.contains("application/json"));
        assert!(body.contains(r#""state":"unconfigured""#), "{path}: {body}");
        // An unavailable device must never look like zeroed telemetry.
        assert!(
            !body.contains("cpu_percent") && !body.contains(r#""playback""#),
            "{path}: {body}"
        );
    }
}

#[test]
fn spotify_commands_are_locked_by_default_even_from_the_panel_origin() {
    // Device configured, owner has NOT opted in: every command is refused before any transport call.
    let port = start_with(|c| c.device_host = Some("192.0.2.1".into()));
    let origin = format!("http://127.0.0.1:{port}");
    for action in ["pause", "resume", "next", "previous", "volume?value=10"] {
        let (status, body) = spotify_post(port, action, &origin);
        assert_eq!(status, 403, "{action}");
        assert!(body.contains(r#""error":"locked""#), "{action}: {body}");
    }
    let (_, _, health) = get(port, "/api/health");
    assert!(health.contains(r#""read_only":true"#));
}

#[test]
fn enabled_spotify_commands_still_reject_cross_site_and_lan_requests() {
    let port = start_with(|c| {
        c.device_host = Some("192.0.2.1".into());
        c.spotify_controls = true;
    });
    let (_, _, health) = get(port, "/api/health");
    assert!(health.contains(r#""read_only":false"#));
    let (status, body) = spotify_post(port, "pause", "https://evil.example");
    assert_eq!(status, 403);
    assert!(body.contains("origin_not_allowed"));
    let (status, _, _) = raw(port, &format!(
        "POST /api/spotify/pause HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"
    ));
    assert_eq!(status, 403, "missing X-ANE-Action header must be refused");
    // Other write methods on Spotify paths stay closed.
    let (status, _, _) = raw(port, &format!("PUT /api/spotify/pause HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"));
    assert_eq!(status, 405);

    // Opting into LAN exposure disables controls even when the flag is set.
    let lan = start_with(|c| {
        c.device_host = Some("192.0.2.1".into());
        c.spotify_controls = true;
        c.allow_lan = true;
    });
    let (status, body) = spotify_post(lan, "pause", &format!("http://127.0.0.1:{lan}"));
    assert_eq!(status, 403);
    assert!(body.contains(r#""error":"locked""#));
}

#[test]
fn rgb_is_read_only_by_default_end_to_end() {
    // Unconfigured: the status answers without contacting ADB and offers nothing.
    let port = start_with(|_| {});
    let (status, head, body) = get(port, "/api/rgb");
    assert_eq!(status, 200);
    assert!(head.contains("application/json"));
    assert!(
        body.contains(r#""state":"unconfigured""#) && body.contains(r#""writes_enabled":false"#),
        "{body}"
    );
    assert!(
        !body.contains(r#""leds""#),
        "no invented ring state: {body}"
    );

    // Configured, owner has NOT opted in (even with clock writes on): every ring command is refused.
    let port = start_with(|c| {
        c.device_host = Some("192.0.2.1".into());
        c.clock_writes = true;
    });
    for action in ["show?color=ff0000&brightness=10", "restore"] {
        let (status, _, body) = raw(port, &format!(
            "POST /api/rgb/{action} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\n\
             X-ANE-Action: rgb\r\nSec-Fetch-Site: same-origin\r\nContent-Length: 0\r\n\r\n"
        ));
        assert_eq!(status, 403, "{action}");
        assert!(body.contains(r#""error":"locked""#), "{action}: {body}");
    }
    let (status, _, _) = raw(
        port,
        &format!(
            "PUT /api/rgb/show HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    assert_eq!(status, 405);
}
