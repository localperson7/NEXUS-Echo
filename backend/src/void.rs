//! Untitled Void inside the panel. The panel only carries one JSON request to Void's own local
//! socket and brings its answer back: the models, the keys and the voice stay with Void.

use crate::{
    api::AppState,
    http::{Request, Response},
    server::origin_guard,
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::PathBuf,
    time::Duration,
};

const BODY_LIMIT: usize = 12_000;
const REPLY_LIMIT: u64 = 200_000;
const OPS: [&str; 6] = ["status", "set", "ask", "say", "pull", "station"];

pub fn socket() -> PathBuf {
    if let Some(home) = std::env::var_os("NEXUS_HOME") {
        return PathBuf::from(home).join("nexus.sock");
    }
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/nexus-2/nexus.sock")
}

fn fail(status: u16, message: &str) -> Response {
    Response::json(status, json!({ "error": message }).to_string())
}

fn length(req: &Request) -> Option<usize> {
    let json = req.header("content-type").is_some_and(|v| v.starts_with("application/json"));
    let mut all = req.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("content-length"));
    let n = all.next()?.1.parse().ok()?;
    (json && all.next().is_none() && req.header("transfer-encoding").is_none() && (1..=BODY_LIMIT).contains(&n)).then_some(n)
}

fn relay(path: PathBuf, request: &Value) -> Result<Value, &'static str> {
    let asleep = "Void не запущен. Откройте его на компьютере.";
    let mut stream = UnixStream::connect(path).map_err(|_| asleep)?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    write!(stream, "api {request}").and_then(|()| stream.shutdown(Shutdown::Write)).map_err(|_| asleep)?;
    let mut reply = Vec::new();
    stream.take(REPLY_LIMIT).read_to_end(&mut reply).map_err(|_| "Void думает слишком долго.")?;
    // An older Void answers a bare «ok»: it has no such door yet.
    serde_json::from_slice(&reply).map_err(|_| "Эта версия Void ещё не умеет работать с панелью. Обновите его.")
}

pub fn route(state: &AppState, req: &Request, body: &mut impl Read) -> Response {
    if req.method != "POST" {
        return fail(405, "Только POST.");
    }
    if let Some(denied) = origin_guard(req, "void") {
        return denied;
    }
    if !state.config.bind.ip().is_loopback() || state.config.allow_lan {
        return fail(403, "Void доступен только с этого компьютера.");
    }
    let Some(n) = length(req) else { return fail(400, "Нужен один небольшой JSON-запрос.") };
    let mut bytes = vec![0; n];
    if body.read_exact(&mut bytes).is_err() {
        return fail(400, "Запрос пришёл не полностью.");
    }
    let request: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    if !request["op"].as_str().is_some_and(|op| OPS.contains(&op)) {
        return fail(400, "Неизвестная просьба.");
    }
    match relay(socket(), &request) {
        Ok(v) => Response::json(if v["error"].is_string() { 409 } else { 200 }, v.to_string()),
        Err(e) => fail(503, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn one_request_goes_to_the_socket_and_its_answer_comes_back() {
        let path = std::env::temp_dir().join(format!("echo-void-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let door = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (mut s, _) = door.accept().unwrap();
            let mut got = String::new();
            s.read_to_string(&mut got).unwrap();
            s.write_all(br#"{"answer":"yes"}"#).unwrap();
            got
        });
        let reply = relay(path.clone(), &json!({"op": "ask", "text": "a\nb"})).unwrap();
        assert_eq!(reply["answer"], "yes");
        let sent = server.join().unwrap();
        assert!(sent.starts_with("api {") && !sent.contains('\n'), "{sent}");
        let _ = std::fs::remove_file(&path);
        assert!(relay(path, &json!({"op": "status"})).is_err());
    }
}
