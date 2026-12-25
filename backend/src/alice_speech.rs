//! Speak on Speaker in Alice's own voice, through the station's native speech service.
//!
//! Quasar keeps its speech stack behind a local IPC socket on the station (`127.0.0.1:9875`,
//! loopback only there). ANE reaches it through adbd's built-in `tcp:` stream service via the
//! existing local ADB server: nothing is installed or started on the station, no port is
//! forwarded or opened on the host, and nothing listens on the LAN.
//!
//! One connection carries one conversation: a subscription to `AliceCapability` events, then one
//! `START_VOCALIZE` directive. The station synthesises the phrase exactly as for a spoken answer
//! and plays it through its own player. There is no local TTS and no fallback voice.
//!
//! Framing (as in alice-say.py / alice-control-center): uint32 little-endian length, then a
//! protobuf envelope `{252: remote, 253: 210}` where `remote = {7: "AliceCapability", method: …}`.
//! Requests are never retried, and the phrase text is neither logged nor kept after sending.
use crate::{
    api::AppState,
    config::Config,
    device::{adb_stream, DeviceError},
    http::{Request, Response},
    server::origin_guard,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Characters (Unicode scalar values) per phrase, after whitespace is collapsed.
pub(crate) const TEXT_LIMIT: usize = 240;
/// The JSON request body: `{"text": "…"}`. 240 four-byte characters plus JSON escaping fit.
const BODY_LIMIT: usize = 4 * 1024;
const MAX_FRAME: usize = 512 * 1024;
const IPC_SERVICE: &str = "tcp:9875";
const CAPABILITY: &[u8] = b"AliceCapability";
/// The cloud round trip normally takes about a second; without a start event by then the
/// directive was not taken up.
const START_LIMIT: Duration = Duration::from_secs(15);
const SETUP_LIMIT: Duration = Duration::from_millis(2500);

const METHOD_SUBSCRIBE: u64 = 20;
const METHOD_REQUEST: u64 = 8;
const START_VOCALIZE: u64 = 18;
const MODE_APPEND: u64 = 1;
const ENVELOPE_REQUEST: u64 = 210;
const ENVELOPE_EVENT: u64 = 3;

// ------------------------------------------------------------------ protocol: encoding

fn varint(mut value: u64, out: &mut Vec<u8>) {
    while value >= 0x80 {
        out.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn int_field(field: u64, value: u64, out: &mut Vec<u8>) {
    varint(field << 3, out);
    varint(value, out);
}

fn bytes_field(field: u64, value: &[u8], out: &mut Vec<u8>) {
    varint((field << 3) | 2, out);
    varint(value.len() as u64, out);
    out.extend_from_slice(value);
}

/// One length-prefixed RPC envelope addressed to `AliceCapability`.
fn rpc_frame(method: u64, payload: &[u8]) -> Vec<u8> {
    let mut remote = Vec::new();
    bytes_field(7, CAPABILITY, &mut remote);
    bytes_field(method, payload, &mut remote);
    let mut envelope = Vec::new();
    bytes_field(252, &remote, &mut envelope);
    int_field(253, ENVELOPE_REQUEST, &mut envelope);
    let mut frame = (envelope.len() as u32).to_le_bytes().to_vec();
    frame.extend_from_slice(&envelope);
    frame
}

/// Subscription first, so the station reports the speech state on this connection, then
/// `START_VOCALIZE` (18) with events on and `TVocalizeDirective { text, mode: Append }`.
pub(crate) fn vocalize_frames(text: &str) -> Vec<u8> {
    let mut subscribe = Vec::new();
    bytes_field(1, CAPABILITY, &mut subscribe);
    let mut directive = Vec::new();
    bytes_field(1, text.as_bytes(), &mut directive);
    int_field(2, MODE_APPEND, &mut directive);
    let mut request = Vec::new();
    int_field(1, START_VOCALIZE, &mut request);
    int_field(3, 1, &mut request);
    bytes_field(13, &directive, &mut request);
    let mut frames = rpc_frame(METHOD_SUBSCRIBE, &subscribe);
    frames.extend(rpc_frame(METHOD_REQUEST, &request));
    frames
}

// ------------------------------------------------------------------ protocol: decoding

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Field<'a> {
    Int(u64),
    Bytes(&'a [u8]),
}

fn read_varint(data: &[u8], at: &mut usize) -> Option<u64> {
    let mut value = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = *data.get(*at)?;
        *at += 1;
        if shift == 63 && byte > 1 {
            return None;
        }
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

/// The fields of one message; a repeated field keeps its last value.
fn fields(data: &[u8]) -> Option<HashMap<u64, Field<'_>>> {
    let mut out = HashMap::new();
    let mut at = 0;
    while at < data.len() {
        let key = read_varint(data, &mut at)?;
        let number = key >> 3;
        if number == 0 {
            return None;
        }
        let value = match key & 7 {
            0 => Field::Int(read_varint(data, &mut at)?),
            2 => {
                let size = usize::try_from(read_varint(data, &mut at)?).ok()?;
                let end = at.checked_add(size).filter(|end| *end <= data.len())?;
                let bytes = &data[at..end];
                at = end;
                Field::Bytes(bytes)
            }
            1 | 5 => {
                let size = if key & 7 == 1 { 8 } else { 4 };
                at = at.checked_add(size).filter(|end| *end <= data.len())?;
                continue;
            }
            _ => return None,
        };
        out.insert(number, value);
    }
    Some(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Event {
    Started,
    Completed,
    Error,
}

#[derive(Debug, PartialEq, Eq)]
struct ProtocolError;

/// Frames arrive split across reads; the unfinished tail stays buffered.
#[derive(Default)]
struct FrameReader {
    buffer: Vec<u8>,
    saw_capability: bool,
}

impl FrameReader {
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<Event>, ProtocolError> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        while let Some(head) = self.buffer.get(..4) {
            let size = u32::from_le_bytes(head.try_into().expect("four bytes")) as usize;
            if size == 0 || size > MAX_FRAME {
                return Err(ProtocolError);
            }
            if self.buffer.len() < 4 + size {
                break;
            }
            let frame: Vec<u8> = self.buffer.drain(..4 + size).skip(4).collect();
            if let Some(event) = self.event(&frame)? {
                events.push(event);
            }
        }
        Ok(events)
    }

    fn event(&mut self, frame: &[u8]) -> Result<Option<Event>, ProtocolError> {
        let envelope = fields(frame).ok_or(ProtocolError)?;
        // Pushed events carry 253=3; replies and unrelated broadcasts are skipped.
        if envelope.get(&253) != Some(&Field::Int(ENVELOPE_EVENT)) {
            return Ok(None);
        }
        let Some(Field::Bytes(remote)) = envelope.get(&252) else {
            return Ok(None);
        };
        // A state frame this reader does not understand is not a reason to fail the phrase.
        let Some(remote) = fields(remote) else {
            return Ok(None);
        };
        if let Some(Field::Bytes(capability)) = remote.get(&18) {
            self.saw_capability = true;
            return Ok(match fields(capability).and_then(|f| f.get(&1).copied()) {
                Some(Field::Int(6)) => Some(Event::Started), // TTS_STARTED
                Some(Field::Int(1)) => Some(Event::Completed), // TTS_COMPLETED
                Some(Field::Int(4)) => Some(Event::Error),   // ON_ALICE_ERROR
                _ => None,
            });
        }
        if self.saw_capability {
            return Ok(None);
        }
        // Firmware without AliceCapability events publishes the speech session instead: a
        // request record (field 10, `1=2`) while speaking, and `1=0` when playback ends.
        if let Some(Field::Bytes(request)) = remote.get(&10) {
            if fields(request).and_then(|f| f.get(&1).copied()) == Some(Field::Int(2)) {
                return Ok(Some(Event::Started));
            }
        } else if remote.get(&1) == Some(&Field::Int(0)) {
            return Ok(Some(Event::Completed));
        }
        Ok(None)
    }
}

// ------------------------------------------------------------------ input validation

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TextError {
    Empty,
    TooLong,
    Control,
    Markup,
}

impl TextError {
    fn message(self) -> String {
        match self {
            Self::Empty => "Введите текст, который должна произнести Алиса.".into(),
            Self::TooLong => format!("Сократите текст до {TEXT_LIMIT} символов."),
            Self::Control => "Текст содержит управляющие символы.".into(),
            Self::Markup => {
                "Разметка не поддерживается: станция прочитает теги вслух. Интонацию задают знаки препинания.".into()
            }
        }
    }
}

/// Collapse whitespace and refuse what the synthesiser would read wrongly or that has no place
/// in a phrase: empty text, overlong text, control and invisible formatting characters, markup.
pub(crate) fn prepare_text(raw: &str) -> Result<String, TextError> {
    let text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return Err(TextError::Empty);
    }
    if text.chars().count() > TEXT_LIMIT {
        return Err(TextError::TooLong);
    }
    if text.chars().any(|c| {
        c.is_control()
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
    }) {
        return Err(TextError::Control);
    }
    if text.contains(['<', '>']) {
        return Err(TextError::Markup);
    }
    Ok(text)
}

// ------------------------------------------------------------------ the speech job

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Failure {
    Unconfigured,
    AdbUnavailable,
    Offline,
    Channel,
    AliceError,
    Protocol,
    NotStarted,
    Closed,
}

impl Failure {
    fn from_device(error: DeviceError) -> Self {
        match error {
            DeviceError::Unconfigured => Self::Unconfigured,
            DeviceError::AdbUnavailable => Self::AdbUnavailable,
            DeviceError::Offline => Self::Offline,
            _ => Self::Channel,
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Unconfigured => "unconfigured",
            Self::AdbUnavailable => "adb_unavailable",
            Self::Offline => "offline",
            Self::Channel => "channel",
            Self::AliceError => "alice_error",
            Self::Protocol => "protocol",
            Self::NotStarted => "not_started",
            Self::Closed => "closed",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Unconfigured => "Адрес колонки не задан.",
            Self::AdbUnavailable => "Локальный сервер ADB недоступен.",
            Self::Offline => "Колонка недоступна через существующее подключение ADB.",
            Self::Channel => "Речевой сервис станции (127.0.0.1:9875) не принял подключение.",
            Self::AliceError => "Речевой сервис станции вернул ошибку. Проверьте, что колонка онлайн и привязана к аккаунту.",
            Self::Protocol => "Станция ответила не по протоколу озвучки.",
            Self::NotStarted => "Алиса не подтвердила начало озвучки. Фраза могла не прозвучать; повторите позже вручную.",
            Self::Closed => "Канал до речевого сервиса закрылся до подтверждения озвучки.",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Idle,
    /// Directive sent or being sent; the station has not confirmed the start yet.
    Sending,
    Speaking,
    Completed,
    /// The station confirmed the start but the end was not seen before the deadline.
    Unconfirmed,
    Failed(Failure),
}

impl Phase {
    fn busy(self) -> bool {
        matches!(self, Self::Sending | Self::Speaking)
    }

    fn id(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Sending => "sending",
            Self::Speaking => "speaking",
            Self::Completed => "completed",
            Self::Unconfirmed => "unconfirmed",
            Self::Failed(_) => "failed",
        }
    }
}

#[derive(Clone, Copy)]
struct Status {
    job: u64,
    phase: Phase,
}

/// The IPC stream: a TCP stream through the ADB server in production, a fixture in tests.
pub(crate) trait Channel: Read + Write + Send {
    fn set_read_limit(&mut self, limit: Duration) -> io::Result<()>;
}

impl Channel for std::net::TcpStream {
    fn set_read_limit(&mut self, limit: Duration) -> io::Result<()> {
        self.set_read_timeout(Some(limit.max(Duration::from_millis(1))))
    }
}

type Opener = dyn Fn(&Config) -> Result<Box<dyn Channel>, DeviceError> + Send + Sync;

fn open_ipc(config: &Config) -> Result<Box<dyn Channel>, DeviceError> {
    Ok(Box::new(adb_stream(config, IPC_SERVICE, SETUP_LIMIT)?))
}

pub(crate) struct Speech {
    status: Arc<Mutex<Status>>,
    opener: Arc<Opener>,
}

impl Default for Speech {
    fn default() -> Self {
        Self::with_opener(open_ipc)
    }
}

/// An upper bound above the real playback time: about 14 characters per second plus the
/// cloud round trip.
fn speech_limit(text: &str) -> Duration {
    let chars = text.chars().count() as u64;
    Duration::from_millis((chars * 75 + 15_000).clamp(20_000, 60_000))
}

impl Speech {
    pub(crate) fn with_opener(
        opener: impl Fn(&Config) -> Result<Box<dyn Channel>, DeviceError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            status: Arc::new(Mutex::new(Status {
                job: 0,
                phase: Phase::Idle,
            })),
            opener: Arc::new(opener),
        }
    }

    fn status(&self) -> Status {
        *self.status.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Claim the single speech slot and run the job on its own thread. `None` while busy.
    fn start(&self, config: &Config, text: String) -> Option<u64> {
        let job = {
            let mut status = self.status.lock().unwrap_or_else(|p| p.into_inner());
            if status.phase.busy() {
                return None;
            }
            status.job += 1;
            status.phase = Phase::Sending;
            status.job
        };
        let status = Arc::clone(&self.status);
        let opener = Arc::clone(&self.opener);
        let config = config.clone();
        std::thread::spawn(move || {
            let phase = run(&*opener, &config, &text, |phase| {
                set_phase(&status, job, phase);
            });
            set_phase(&status, job, phase);
        });
        Some(job)
    }
}

fn set_phase(status: &Mutex<Status>, job: u64, phase: Phase) {
    let mut status = status.lock().unwrap_or_else(|p| p.into_inner());
    if status.job == job {
        status.phase = phase;
    }
}

/// One conversation, no retries. Dropping the stream at the end closes the connection.
fn run(opener: &Opener, config: &Config, text: &str, report: impl Fn(Phase)) -> Phase {
    let mut channel = match opener(config) {
        Ok(channel) => channel,
        Err(e) => return Phase::Failed(Failure::from_device(e)),
    };
    if channel.write_all(&vocalize_frames(text)).is_err() || channel.flush().is_err() {
        return Phase::Failed(Failure::Channel);
    }
    let begun = Instant::now();
    let deadline = begun + speech_limit(text);
    let mut reader = FrameReader::default();
    let mut started = false;
    let mut chunk = [0u8; 4096];
    loop {
        let now = Instant::now();
        let limit = if started {
            deadline
        } else {
            deadline.min(begun + START_LIMIT)
        };
        if now >= limit {
            return if started {
                Phase::Unconfirmed
            } else {
                Phase::Failed(Failure::NotStarted)
            };
        }
        if channel.set_read_limit(limit - now).is_err() {
            return Phase::Failed(Failure::Channel);
        }
        let count = match channel.read(&mut chunk) {
            Ok(0) => {
                return if started {
                    Phase::Unconfirmed
                } else {
                    Phase::Failed(Failure::Closed)
                }
            }
            Ok(count) => count,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                continue
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) if started => return Phase::Unconfirmed,
            Err(_) => return Phase::Failed(Failure::Closed),
        };
        let events = match reader.push(&chunk[..count]) {
            Ok(events) => events,
            Err(ProtocolError) if started => return Phase::Unconfirmed,
            Err(ProtocolError) => return Phase::Failed(Failure::Protocol),
        };
        for event in events {
            match event {
                Event::Started if !started => {
                    started = true;
                    report(Phase::Speaking);
                }
                // An idle state before the start belongs to whatever came before this phrase.
                Event::Completed if started => return Phase::Completed,
                Event::Error => return Phase::Failed(Failure::AliceError),
                _ => {}
            }
        }
    }
}

// ------------------------------------------------------------------ HTTP

fn json_response(status: u16, value: Value) -> Response {
    Response::json(status, value.to_string())
}

fn error(status: u16, code: &str, message: &str) -> Response {
    json_response(status, json!({"error": code, "message": message}))
}

fn status_json(state: &AppState) -> Value {
    let status = state.speech.status();
    let mut body = json!({
        "enabled": state.config.alice_speech_enabled(),
        "limit": TEXT_LIMIT,
        "job": status.job,
        "state": status.phase.id(),
        "busy": status.phase.busy(),
        "voice": "alice",
        "stop_supported": false,
    });
    if let Phase::Failed(failure) = status.phase {
        body["error"] = json!(failure.id());
        body["message"] = json!(failure.message());
    }
    body
}

/// A single JSON body with an exact, small length. Nothing else is accepted.
fn body_length(req: &Request) -> Result<usize, Response> {
    let mut lengths = req
        .headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("content-length"));
    let length = lengths.next().and_then(|(_, value)| {
        (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
            .then(|| value.parse::<usize>().ok())
            .flatten()
    });
    let json = req
        .header("content-type")
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if lengths.next().is_some()
        || req.header("transfer-encoding").is_some()
        || req.header("expect").is_some()
        || !json
    {
        return Err(error(
            400,
            "bad_request",
            "Нужен один JSON-запрос с указанным размером.",
        ));
    }
    match length {
        Some(0) | None => Err(error(400, "bad_request", "Пустой запрос.")),
        Some(length) if length > BODY_LIMIT => {
            Err(error(413, "too_large", "Запрос слишком большой."))
        }
        Some(length) => Ok(length),
    }
}

fn read_body(body: &mut impl Read, length: usize) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; length];
    body.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// `{"text": "…"}` and nothing else; serde_json rejects bytes that are not UTF-8.
fn parse_text(bytes: &[u8]) -> Result<String, Response> {
    let invalid = || error(400, "bad_request", "Ожидается JSON вида {\"text\": \"…\"}.");
    let value: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let object = value
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or_else(invalid)?;
    let raw = object
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    prepare_text(raw).map_err(|e| error(400, "invalid_text", &e.message()))
}

fn speak(state: &AppState, req: &Request, body: &mut impl Read) -> Response {
    if let Some(denied) = origin_guard(req, "speak") {
        return denied;
    }
    if !state.config.alice_speech_enabled() {
        return error(
            403,
            "locked",
            "Озвучка голосом Алисы выключена владельцем (ALICE_SPEECH в launcher.conf).",
        );
    }
    let length = match body_length(req) {
        Ok(length) => length,
        Err(denied) => return denied,
    };
    let Ok(bytes) = read_body(body, length) else {
        return error(400, "bad_request", "Запрос пришёл не полностью.");
    };
    let text = match parse_text(&bytes) {
        Ok(text) => text,
        Err(denied) => return denied,
    };
    match state.speech.start(&state.config, text) {
        Some(job) => json_response(202, json!({"accepted": true, "job": job})),
        None => error(409, "busy", "Алиса уже озвучивает предыдущую фразу."),
    }
}

pub(crate) fn route(state: &AppState, req: &Request, body: &mut impl Read) -> Response {
    match req.method.as_str() {
        "GET" | "HEAD" => json_response(200, status_json(state)),
        "POST" => speak(state, req, body),
        _ => error(405, "method_not_allowed", "Метод не поддерживается."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// What the fake station sends back: each entry is one read() result.
    enum Reply {
        Bytes(Vec<u8>),
        Timeout,
    }

    struct Fixture {
        replies: VecDeque<Reply>,
        written: Arc<Mutex<Vec<u8>>>,
        fail_write: bool,
    }

    impl Read for Fixture {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.replies.pop_front() {
                None => Ok(0),
                Some(Reply::Timeout) => Err(io::ErrorKind::WouldBlock.into()),
                Some(Reply::Bytes(mut bytes)) => {
                    let n = bytes.len().min(buf.len());
                    buf[..n].copy_from_slice(&bytes[..n]);
                    if n < bytes.len() {
                        self.replies.push_front(Reply::Bytes(bytes.split_off(n)));
                    }
                    Ok(n)
                }
            }
        }
    }

    impl Write for Fixture {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.fail_write {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            self.written.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Channel for Fixture {
        fn set_read_limit(&mut self, _: Duration) -> io::Result<()> {
            Ok(())
        }
    }

    fn event_frame(remote: &[u8]) -> Vec<u8> {
        let mut envelope = Vec::new();
        bytes_field(252, remote, &mut envelope);
        int_field(253, ENVELOPE_EVENT, &mut envelope);
        let mut frame = (envelope.len() as u32).to_le_bytes().to_vec();
        frame.extend(envelope);
        frame
    }

    fn capability_event(code: u64) -> Vec<u8> {
        let mut event = Vec::new();
        int_field(1, code, &mut event);
        let mut remote = Vec::new();
        bytes_field(7, CAPABILITY, &mut remote);
        bytes_field(18, &event, &mut remote);
        event_frame(&remote)
    }

    /// The idle state frame the owner's station pushed on connect (remote fields 1, 5, 6, 11, 12).
    fn idle_state() -> Vec<u8> {
        let mut remote = Vec::new();
        int_field(1, 0, &mut remote);
        int_field(5, 1, &mut remote);
        bytes_field(6, b"x", &mut remote);
        int_field(11, 0, &mut remote);
        int_field(12, 0, &mut remote);
        event_frame(&remote)
    }

    fn run_with(replies: Vec<Reply>, text: &str) -> (Phase, Vec<Phase>, Vec<u8>) {
        let written = Arc::new(Mutex::new(Vec::new()));
        let cell = Mutex::new(Some(Fixture {
            replies: replies.into(),
            written: Arc::clone(&written),
            fail_write: false,
        }));
        let opener = move |_: &Config| -> Result<Box<dyn Channel>, DeviceError> {
            Ok(Box::new(
                cell.lock().unwrap().take().expect("one connection only"),
            ))
        };
        let reported = Mutex::new(Vec::new());
        let phase = run(&opener, &Config::default(), text, |p| {
            reported.lock().unwrap().push(p)
        });
        let bytes = written.lock().unwrap().clone();
        (phase, reported.into_inner().unwrap(), bytes)
    }

    #[test]
    fn frames_match_the_documented_quasar_encoding() {
        let frames = vocalize_frames("Привет");
        // Subscription: remote {7: "AliceCapability", 20: {1: "AliceCapability"}}, 253=210.
        let size = u32::from_le_bytes(frames[..4].try_into().unwrap()) as usize;
        let envelope = fields(&frames[4..4 + size]).unwrap();
        assert_eq!(envelope[&253], Field::Int(210));
        let Field::Bytes(remote) = envelope[&252] else {
            panic!()
        };
        let remote = fields(remote).unwrap();
        assert_eq!(remote[&7], Field::Bytes(CAPABILITY));
        let Field::Bytes(sub) = remote[&20] else {
            panic!()
        };
        assert_eq!(fields(sub).unwrap()[&1], Field::Bytes(CAPABILITY));

        // Directive: remote {7, 8: {1: 18, 3: 1, 13: {1: text, 2: 1}}}.
        let rest = &frames[4 + size..];
        let size2 = u32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
        assert_eq!(rest.len(), 4 + size2, "exactly two frames");
        let envelope = fields(&rest[4..]).unwrap();
        assert_eq!(envelope[&253], Field::Int(210));
        let Field::Bytes(remote) = envelope[&252] else {
            panic!()
        };
        let remote = fields(remote).unwrap();
        let Field::Bytes(request) = remote[&8] else {
            panic!()
        };
        let request = fields(request).unwrap();
        assert_eq!(request[&1], Field::Int(18));
        assert_eq!(request[&3], Field::Int(1));
        let Field::Bytes(directive) = request[&13] else {
            panic!()
        };
        let directive = fields(directive).unwrap();
        assert_eq!(directive[&1], Field::Bytes("Привет".as_bytes()));
        assert_eq!(directive[&2], Field::Int(1));

        // Byte-exact against the alice-control-center encoder (buildAliceFrames, run in Node).
        const REFERENCE: &str = "2c000000e20f253a0f416c6963654361706162696c697479a201110a0f416c69\
            63654361706162696c697479e80fd20138000000e20f313a0f416c6963654361706162696c697479421e\
            081218016a180a14d09fd180d0b8d0b2d0b5d1822c20d0bcd0b8d1801001e80fd201";
        let hex: String = vocalize_frames("Привет, мир")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hex, REFERENCE.replace(' ', ""));
    }

    #[test]
    fn varints_and_long_texts_round_trip() {
        let text = "Я".repeat(TEXT_LIMIT);
        let frames = vocalize_frames(&text);
        let mut reader = FrameReader::default();
        // Our own request frames are not events, but they must parse cleanly.
        assert_eq!(reader.push(&frames), Ok(vec![]));
        let mut out = Vec::new();
        varint(300, &mut out);
        assert_eq!(out, [0xac, 0x02]);
        assert_eq!(read_varint(&out, &mut 0), Some(300));
        assert_eq!(read_varint(&[0xff; 11], &mut 0), None);
    }

    #[test]
    fn reader_handles_split_frames_and_rejects_bad_sizes() {
        let mut bytes = idle_state();
        bytes.extend(capability_event(6));
        bytes.extend(capability_event(1));
        let mut reader = FrameReader::default();
        let mut events = Vec::new();
        for byte in &bytes {
            events.extend(reader.push(std::slice::from_ref(byte)).unwrap());
        }
        // The idle frame before any capability event reads as "completed"; run() ignores it.
        assert_eq!(events, [Event::Completed, Event::Started, Event::Completed]);
        assert_eq!(
            FrameReader::default().push(&[0, 0, 0, 0]),
            Err(ProtocolError)
        );
        assert_eq!(
            FrameReader::default().push(&(MAX_FRAME as u32 + 1).to_le_bytes()),
            Err(ProtocolError)
        );
        assert_eq!(
            FrameReader::default().push(&[3, 0, 0, 0, 0xff, 0xff, 0xff]),
            Err(ProtocolError)
        );
        // A non-event envelope (253=207, seen on the station) is skipped.
        let mut other = Vec::new();
        bytes_field(252, &[0x08, 0x01], &mut other);
        int_field(253, 207, &mut other);
        let mut frame = (other.len() as u32).to_le_bytes().to_vec();
        frame.extend(other);
        assert_eq!(FrameReader::default().push(&frame), Ok(vec![]));
    }

    #[test]
    fn session_fallback_without_capability_events() {
        let mut speaking = Vec::new();
        let mut record = Vec::new();
        int_field(1, 2, &mut record);
        bytes_field(10, &record, &mut speaking);
        int_field(1, 1, &mut speaking);
        let mut bytes = event_frame(&speaking);
        bytes.extend(idle_state());
        let (phase, reported, _) = run_with(vec![Reply::Bytes(bytes)], "Раз два три");
        assert_eq!(phase, Phase::Completed);
        assert_eq!(reported, [Phase::Speaking]);
    }

    #[test]
    fn completed_speech_sends_exactly_one_conversation() {
        let replies = vec![
            Reply::Bytes(idle_state()),
            Reply::Timeout,
            Reply::Bytes(capability_event(6)),
            Reply::Bytes(capability_event(1)),
        ];
        let (phase, reported, written) = run_with(replies, "Доброе утро");
        assert_eq!(phase, Phase::Completed);
        assert_eq!(reported, [Phase::Speaking]);
        assert_eq!(written, vocalize_frames("Доброе утро"));
    }

    #[test]
    fn errors_closures_and_garbage_are_reported_honestly() {
        let (phase, ..) = run_with(vec![Reply::Bytes(capability_event(4))], "x");
        assert_eq!(phase, Phase::Failed(Failure::AliceError));
        let (phase, ..) = run_with(vec![Reply::Bytes(idle_state())], "x");
        assert_eq!(phase, Phase::Failed(Failure::Closed));
        let (phase, ..) = run_with(vec![Reply::Bytes(vec![0, 0, 0, 0])], "x");
        assert_eq!(phase, Phase::Failed(Failure::Protocol));
        // Started, then the stream ended without the end event: spoken, end not confirmed.
        let (phase, ..) = run_with(vec![Reply::Bytes(capability_event(6))], "x");
        assert_eq!(phase, Phase::Unconfirmed);

        let opener =
            |_: &Config| -> Result<Box<dyn Channel>, DeviceError> { Err(DeviceError::Offline) };
        assert_eq!(
            run(&opener, &Config::default(), "x", |_| {}),
            Phase::Failed(Failure::Offline)
        );
        let opener = |_: &Config| -> Result<Box<dyn Channel>, DeviceError> {
            Ok(Box::new(Fixture {
                replies: VecDeque::new(),
                written: Arc::default(),
                fail_write: true,
            }))
        };
        assert_eq!(
            run(&opener, &Config::default(), "x", |_| {}),
            Phase::Failed(Failure::Channel)
        );
    }

    #[test]
    fn real_tcp_channel_against_a_fake_station() {
        // A loopback stand-in for 127.0.0.1:9875: it checks the request bytes, idles past one
        // read timeout, then reports the start and end of speech.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let station = std::thread::spawn(move || {
            let (mut peer, _) = listener.accept().unwrap();
            let expected = vocalize_frames("Проверка связи");
            let mut got = vec![0; expected.len()];
            peer.read_exact(&mut got).unwrap();
            peer.write_all(&idle_state()).unwrap();
            std::thread::sleep(Duration::from_millis(120));
            peer.write_all(&capability_event(6)).unwrap();
            std::thread::sleep(Duration::from_millis(120));
            peer.write_all(&capability_event(1)).unwrap();
            got == expected
        });
        struct Short(std::net::TcpStream);
        impl Read for Short {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.0.read(buf)
            }
        }
        impl Write for Short {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.write(buf)
            }
            fn flush(&mut self) -> io::Result<()> {
                self.0.flush()
            }
        }
        impl Channel for Short {
            // Short reads so the timeout branch runs while the fake station is silent.
            fn set_read_limit(&mut self, limit: Duration) -> io::Result<()> {
                self.0.set_read_limit(limit.min(Duration::from_millis(30)))
            }
        }
        let opener = move |_: &Config| -> Result<Box<dyn Channel>, DeviceError> {
            Ok(Box::new(Short(
                std::net::TcpStream::connect(address).unwrap(),
            )))
        };
        let reported = Mutex::new(Vec::new());
        let phase = run(
            &opener,
            &Config::default(),
            "Проверка связи",
            |p| reported.lock().unwrap().push(p),
        );
        assert_eq!(phase, Phase::Completed);
        assert_eq!(*reported.lock().unwrap(), [Phase::Speaking]);
        assert!(
            station.join().unwrap(),
            "request bytes reached the station intact"
        );
    }

    #[test]
    fn text_is_normalised_and_strictly_limited() {
        assert_eq!(prepare_text("  Привет,\n\tмир  ").unwrap(), "Привет, мир");
        assert_eq!(prepare_text(" \n "), Err(TextError::Empty));
        assert_eq!(
            prepare_text(&"Я".repeat(TEXT_LIMIT))
                .unwrap()
                .chars()
                .count(),
            TEXT_LIMIT
        );
        assert_eq!(
            prepare_text(&"Я".repeat(TEXT_LIMIT + 1)),
            Err(TextError::TooLong)
        );
        assert_eq!(prepare_text("a\u{0007}b"), Err(TextError::Control));
        assert_eq!(prepare_text("a\u{202e}b"), Err(TextError::Control));
        assert_eq!(prepare_text("<speak>Да</speak>"), Err(TextError::Markup));
        assert_eq!(speech_limit("x"), Duration::from_secs(20));
        assert_eq!(
            speech_limit(&"x".repeat(TEXT_LIMIT)),
            Duration::from_millis(33_000)
        );
    }

    fn enabled_state(
        opener: impl Fn(&Config) -> Result<Box<dyn Channel>, DeviceError> + Send + Sync + 'static,
    ) -> AppState {
        let config = Config {
            alice_speech: true,
            device_host: Some("192.0.2.10".into()),
            ..Config::default()
        };
        let mut state = AppState::new(config, true);
        state.speech = Speech::with_opener(opener);
        state
    }

    fn post(body: &str) -> Request {
        Request {
            method: "POST".into(),
            path: "/api/speak".into(),
            query: String::new(),
            headers: vec![
                ("host".into(), "127.0.0.1:8787".into()),
                ("origin".into(), "http://127.0.0.1:8787".into()),
                ("sec-fetch-site".into(), "same-origin".into()),
                ("x-ane-action".into(), "speak".into()),
                ("content-type".into(), "application/json".into()),
                ("content-length".into(), body.len().to_string()),
            ],
        }
    }

    fn call(state: &AppState, req: &Request, body: &str) -> (u16, Value) {
        let response = route(state, req, &mut body.as_bytes());
        let value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
        (response.status, value)
    }

    fn wait_idle(state: &AppState) -> Value {
        for _ in 0..200 {
            let status = status_json(state);
            if status["busy"] == false {
                return status;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("speech job did not finish");
    }

    #[test]
    fn locked_by_default_and_never_opens_the_channel() {
        let opened = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&opened);
        let mut state = AppState::new(
            Config {
                device_host: Some("192.0.2.10".into()),
                ..Config::default()
            },
            true,
        );
        state.speech = Speech::with_opener(move |_| {
            *counter.lock().unwrap() += 1;
            Err(DeviceError::Offline)
        });
        let body = r#"{"text":"Привет"}"#;
        let (status, value) = call(&state, &post(body), body);
        assert_eq!((status, value["error"].as_str()), (403, Some("locked")));
        assert_eq!(status_json(&state)["enabled"], false);
        // LAN mode disables speech even with the flag on.
        let lan = Config {
            alice_speech: true,
            allow_lan: true,
            device_host: Some("h".into()),
            ..Config::default()
        };
        assert!(!lan.alice_speech_enabled());
        let no_device = Config {
            alice_speech: true,
            ..Config::default()
        };
        assert!(!no_device.alice_speech_enabled());
        assert_eq!(*opened.lock().unwrap(), 0);
    }

    #[test]
    fn requests_are_validated_before_any_station_contact() {
        let opened = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&opened);
        let state = enabled_state(move |_| {
            *counter.lock().unwrap() += 1;
            Err(DeviceError::Offline)
        });
        let good = r#"{"text":"Привет"}"#;
        let cases: Vec<(Request, &str, u16)> = vec![
            (
                {
                    let mut r = post(good);
                    r.headers.retain(|(k, _)| k != "origin");
                    r
                },
                good,
                403,
            ),
            (
                {
                    let mut r = post(good);
                    r.headers.retain(|(k, _)| k != "x-ane-action");
                    r
                },
                good,
                403,
            ),
            (
                {
                    let mut r = post(good);
                    r.headers
                        .push(("sec-fetch-site".into(), "cross-site".into()));
                    r.headers
                        .retain(|(k, v)| k != "sec-fetch-site" || v == "cross-site");
                    r
                },
                good,
                403,
            ),
            (
                {
                    let mut r = post(good);
                    r.headers.retain(|(k, _)| k != "content-type");
                    r
                },
                good,
                400,
            ),
            (
                {
                    let mut r = post(good);
                    r.headers
                        .push(("transfer-encoding".into(), "chunked".into()));
                    r
                },
                good,
                400,
            ),
            (
                {
                    let mut r = post(good);
                    r.headers.push(("content-length".into(), "3".into()));
                    r
                },
                good,
                400,
            ),
            (post(""), "", 400),
            (post(r#"{"text":""}"#), r#"{"text":""}"#, 400),
            (post(r#"{"text":"a","x":1}"#), r#"{"text":"a","x":1}"#, 400),
            (post(r#"{"text":5}"#), r#"{"text":5}"#, 400),
            (post(r#"["a"]"#), r#"["a"]"#, 400),
            (
                post(r#"{"text":"<b>a</b>"}"#),
                r#"{"text":"<b>a</b>"}"#,
                400,
            ),
        ];
        for (req, body, expected) in cases {
            assert_eq!(call(&state, &req, body).0, expected, "{body:?}");
        }
        // Invalid UTF-8 in the body.
        let mut req = post("xxxxxxxxxxxxxx");
        req.headers.retain(|(k, _)| k != "content-length");
        let raw = b"{\"text\":\"\xff\xfe\"}";
        req.headers
            .push(("content-length".into(), raw.len().to_string()));
        assert_eq!(route(&state, &req, &mut &raw[..]).status, 400);
        // Too long, by characters and by bytes.
        let long = format!(r#"{{"text":"{}"}}"#, "Я".repeat(TEXT_LIMIT + 1));
        assert_eq!(call(&state, &post(&long), &long).0, 400);
        let huge = format!(r#"{{"text":"{}"}}"#, "a".repeat(BODY_LIMIT));
        assert_eq!(call(&state, &post(&huge), &huge).0, 413);
        // A truncated body.
        let req = post(good);
        assert_eq!(route(&state, &req, &mut &good.as_bytes()[..5]).status, 400);
        // Other methods.
        let mut put = post(good);
        put.method = "PUT".into();
        assert_eq!(call(&state, &put, good).0, 405);
        assert_eq!(*opened.lock().unwrap(), 0);
    }

    #[test]
    fn one_phrase_at_a_time_and_status_never_echoes_the_text() {
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let gate = Mutex::new(gate);
        let written = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&written);
        let state = enabled_state(move |_| {
            // Hold the first job open until the test lets it finish.
            gate.lock().unwrap().recv().ok();
            Ok(Box::new(Fixture {
                replies: vec![
                    Reply::Bytes(capability_event(6)),
                    Reply::Bytes(capability_event(1)),
                ]
                .into(),
                written: Arc::clone(&sink),
                fail_write: false,
            }))
        });
        let body = r#"{"text":"  Секретная   фраза "}"#;
        let (status, value) = call(&state, &post(body), body);
        assert_eq!((status, value["job"].as_u64()), (202, Some(1)));
        let (status, value) = call(&state, &post(body), body);
        assert_eq!((status, value["error"].as_str()), (409, Some("busy")));
        let get = Request {
            method: "GET".into(),
            ..post("")
        };
        let (_, busy) = call(&state, &get, "");
        assert_eq!(busy["state"], "sending");
        assert!(!busy.to_string().contains("Секретная"));
        release.send(()).unwrap();
        let done = wait_idle(&state);
        assert_eq!(done["state"], "completed");
        assert_eq!(done["job"], 1);
        assert_eq!(done["stop_supported"], false);
        assert!(!done.to_string().contains("Секретная"));
        assert_eq!(*written.lock().unwrap(), vocalize_frames("Секретная фраза"));
    }

    #[test]
    fn failures_are_reported_without_retrying() {
        let attempts = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&attempts);
        let state = enabled_state(move |_| {
            *counter.lock().unwrap() += 1;
            Err(DeviceError::AdbUnavailable)
        });
        let body = r#"{"text":"Привет"}"#;
        assert_eq!(call(&state, &post(body), body).0, 202);
        let done = wait_idle(&state);
        assert_eq!(done["state"], "failed");
        assert_eq!(done["error"], "adb_unavailable");
        assert_eq!(*attempts.lock().unwrap(), 1);
    }
}
