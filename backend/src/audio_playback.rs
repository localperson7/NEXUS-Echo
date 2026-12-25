//! Optional host-to-station playback over an already paired PipeWire Bluetooth sink.
use crate::audio::{command_output, kill_wait, AudioError, Format};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Write,
    os::unix::fs::PermissionsExt,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const POLL: Duration = Duration::from_millis(50);
/// How long `bluetoothctl connect` may take, and how long the A2DP sink may take to appear.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const SINK_WAIT: Duration = if cfg!(test) {
    Duration::from_millis(300)
} else {
    Duration::from_secs(8)
};
const LINK_PROPERTIES: &str = r#"{
    "node.dont-fallback": true,
    "node.dont-move": true,
    "node.dont-reconnect": true,
    "node.exclusive": true
}"#;

/// Config names a single exact Bluetooth sink, never a default target or an HTTP argument.
pub(crate) fn valid_target(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("bluez_output.") else {
        return false;
    };
    let (address, suffix) = rest.split_once('.').unwrap_or((rest, ""));
    let parts: Vec<_> = address.split('_').collect();
    parts.len() == 6
        && parts
            .iter()
            .all(|part| part.len() == 2 && part.bytes().all(|b| b.is_ascii_hexdigit()))
        && suffix.len() <= 24
        && suffix
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_'))
}

/// "AA:BB:CC:DD:EE:FF" for a valid configured target. Only this address is ever queried or
/// connected; no other Bluetooth device is touched.
fn bt_address(target: &str) -> Option<String> {
    if !valid_target(target) {
        return None;
    }
    let address = target.strip_prefix("bluez_output.")?.split('.').next()?;
    Some(address.replace('_', ":").to_ascii_uppercase())
}

/// What BlueZ reports about the configured station. Reading it changes nothing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Link {
    Connected,
    /// Paired with this PC but not connected: an explicit Play may connect it.
    Paired,
    Unknown,
}

fn parse_link(info: &str) -> Link {
    let has = |key: &str| info.lines().any(|line| line.trim() == key);
    // The owner blocked the station in Bluetooth settings: never reach around that.
    if has("Blocked: yes") {
        return Link::Unknown;
    }
    if has("Connected: yes") {
        Link::Connected
    } else if has("Paired: yes") {
        Link::Paired
    } else {
        Link::Unknown
    }
}

fn on_path(tool: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|dir| {
            dir.join(tool)
                .metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
    })
}

fn bluetoothctl(args: &[&str], timeout: Duration) -> Option<String> {
    if !on_path("bluetoothctl") {
        return None;
    }
    let mut command = Command::new("bluetoothctl");
    command.args(args).env("LC_ALL", "C");
    let output = command_output(command, timeout, 256 * 1024).ok()?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The station's card and the index of its A2DP profile, when that card is connected in
/// another profile (WirePlumber may pick the headset gateway). None when nothing is to do.
fn a2dp_switch(data: &Value, target: &str) -> Option<(u64, u64)> {
    let address = bt_address(target)?;
    let card = data.as_array()?.iter().find(|object| {
        let props = &object["info"]["props"];
        object["type"] == "PipeWire:Interface:Device"
            && props["device.api"] == "bluez5"
            && props["api.bluez5.address"]
                .as_str()
                .is_some_and(|a| a.eq_ignore_ascii_case(&address))
    })?;
    let params = &card["info"]["params"];
    let active = params["Profile"].as_array()?.first()?["name"].as_str()?;
    if active.starts_with("a2dp") {
        return None;
    }
    let profile = params["EnumProfile"].as_array()?.iter().find(|p| {
        matches!(p["name"].as_str(), Some("a2dp-sink" | "a2dp-duplex")) && p["available"] != "no"
    })?;
    Some((card["id"].as_u64()?, profile["index"].as_u64()?))
}

fn pw_dump() -> Result<Value, AudioError> {
    let output = command_output(
        Command::new("pw-dump"),
        Duration::from_secs(3),
        2 * 1024 * 1024,
    )
    .map_err(|_| AudioError::Unavailable)?;
    if !output.status.success() {
        return Err(AudioError::Unavailable);
    }
    serde_json::from_slice(&output.stdout).map_err(|_| AudioError::Unavailable)
}

fn check_graph(data: &Value, target: &str) -> Result<u64, AudioError> {
    let entries = data.as_array().ok_or(AudioError::Unavailable)?;
    let managed = entries.iter().any(|object| {
        object["type"] == "PipeWire:Interface:Client"
            && object["info"]["props"]["application.name"]
                .as_str()
                .is_some_and(|v| v.starts_with("WirePlumber"))
    });
    if !managed {
        return Err(AudioError::Unavailable);
    }
    let mut candidates = entries.iter().filter(|object| {
        let props = &object["info"]["props"];
        object["type"] == "PipeWire:Interface:Node"
            && props["media.class"] == "Audio/Sink"
            && props["node.name"] == target
    });
    let node = candidates.next().ok_or(AudioError::Offline)?;
    if candidates.next().is_some() {
        return Err(AudioError::Offline);
    }
    let configured_address = target
        .strip_prefix("bluez_output.")
        .and_then(|name| name.split('.').next())
        .ok_or(AudioError::Offline)?;
    let props = &node["info"]["props"];
    let address_matches = props["api.bluez5.address"].as_str().is_some_and(|address| {
        address
            .replace(':', "_")
            .eq_ignore_ascii_case(configured_address)
    });
    let a2dp = matches!(
        props["api.bluez5.profile"].as_str(),
        Some("a2dp-sink" | "a2dp_sink")
    );
    if !address_matches || !a2dp {
        return Err(AudioError::Offline);
    }
    // WirePlumber can match a name by node.name or object.path. Pin this job to the
    // exact object just validated, so another node cannot win a name lookup.
    let serial = &props["object.serial"];
    let serial = serial
        .as_u64()
        .or_else(|| serial.as_str()?.parse().ok())
        .filter(|&id| id > 0)
        .ok_or(AudioError::Offline)?;
    match node["info"]["state"].as_str() {
        Some("idle" | "suspended") => Ok(serial),
        Some("running") => Err(AudioError::Busy),
        _ => Err(AudioError::Offline),
    }
}

/// What a job plays. Files come from the private host library. Bytes were already read
/// from the station through the read-only catalog and verified there; nothing is staged
/// on either side, the decoder reads them from a pipe.
pub(crate) enum Source {
    File(File),
    Bytes(Arc<[u8]>),
}

/// The selected recording, as far as the adapter needs to know it.
pub(crate) struct Track {
    pub id: String,
    pub format: Format,
    /// Hard ceiling for the whole stream. The worker is killed when it is reached.
    pub limit: Duration,
}

impl Track {
    pub fn library(item: &crate::audio_library::Item) -> Self {
        Self {
            id: item.id.clone(),
            format: item.format,
            limit: Duration::from_millis(item.duration_ms) + Duration::from_secs(20),
        }
    }
}

fn decoder_args(format: Format) -> [&'static str; 22] {
    [
        "-v",
        "error",
        "-xerror",
        "-nostdin",
        "-protocol_whitelist",
        "pipe",
        "-f",
        format.demuxer(),
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-f",
        "s16le",
        "pipe:1",
    ]
}

/// pw-play gets the numeric serial of the validated Bluetooth node, never a name,
/// "default" or an empty target, and the stream may not fall back or be moved.
fn player_args(serial: u64, volume: u8) -> Vec<String> {
    let mut args: Vec<String> = ["--target".into(), serial.to_string()].into();
    args.extend(
        [
            "--properties",
            LINK_PROPERTIES,
            "--raw",
            "--format",
            "s16",
            "--rate",
            "48000",
            "--channels",
            "2",
            "--volume",
        ]
        .map(String::from),
    );
    args.push(format!("{:.2}", f32::from(volume) / 100.0));
    args.push("-".into());
    args
}

/// Start ffmpeg on the source. For bytes a writer thread feeds stdin; it ends on its own
/// once the decoder exits or is killed, because the pipe then closes.
fn spawn_decoder(
    format: Format,
    source: Source,
) -> Option<(Child, Option<thread::JoinHandle<()>>)> {
    let mut command = Command::new("ffmpeg");
    command
        .args(decoder_args(format))
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    match source {
        Source::File(file) => {
            let child = command.stdin(Stdio::from(file)).spawn().ok()?;
            Some((child, None))
        }
        Source::Bytes(bytes) => {
            let mut child = command.stdin(Stdio::piped()).spawn().ok()?;
            let mut stdin = child.stdin.take().expect("piped stdin");
            let writer = thread::Builder::new()
                .name("ane-audio-feed".into())
                .spawn(move || {
                    // A write error only means the decoder is gone; its exit status is
                    // what the worker reports.
                    let _ = stdin.write_all(&bytes);
                });
            match writer {
                Ok(writer) => Some((child, Some(writer))),
                Err(_) => {
                    kill_wait(&mut child);
                    None
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Exit {
    Completed,
    Stopped,
    Failed,
    TimedOut,
}

trait Output: Send + Sync {
    fn ready(&self, target: &str) -> Result<u64, AudioError>;
    fn link(&self, target: &str) -> Link;
    /// Connect the already paired station. Called only from an explicit start.
    fn connect(&self, target: &str) -> bool;
    /// Put the station's own card into its A2DP profile. Only from an explicit start; the
    /// default output and every other device stay as they are. True when it switched.
    fn select_a2dp(&self, target: &str) -> bool;
    fn run(
        &self,
        serial: u64,
        source: Source,
        format: Format,
        volume: u8,
        limit: Duration,
        cancel: &AtomicBool,
    ) -> Exit;
}

struct PipeWire;

impl Output for PipeWire {
    fn ready(&self, target: &str) -> Result<u64, AudioError> {
        if !["ffmpeg", "pw-play", "pw-dump"].into_iter().all(on_path) {
            return Err(AudioError::Unavailable);
        }
        check_graph(&pw_dump()?, target)
    }

    fn link(&self, target: &str) -> Link {
        bt_address(target)
            .and_then(|address| bluetoothctl(&["info", &address], Duration::from_secs(3)))
            .map_or(Link::Unknown, |info| parse_link(&info))
    }

    fn connect(&self, target: &str) -> bool {
        let Some(address) = bt_address(target) else {
            return false;
        };
        // Never pair or trust here: only an existing pairing may be connected.
        if self.link(target) != Link::Paired {
            return false;
        }
        // bluetoothctl exits once the command finishes; the process timeout bounds a hang.
        // A station that has just woken up can miss the first page, so try twice.
        (0..2).any(|attempt| {
            if attempt > 0 {
                thread::sleep(Duration::from_secs(2));
            }
            bluetoothctl(&["connect", &address], CONNECT_TIMEOUT)
                .is_some_and(|out| out.contains("Connection successful"))
        })
    }

    fn select_a2dp(&self, target: &str) -> bool {
        let Some((card, index)) = pw_dump().ok().and_then(|data| a2dp_switch(&data, target)) else {
            return false;
        };
        if !on_path("wpctl") {
            return false;
        }
        let mut command = Command::new("wpctl");
        command.args(["set-profile", &card.to_string(), &index.to_string()]);
        command_output(command, Duration::from_secs(3), 64 * 1024).is_ok_and(|o| o.status.success())
    }

    fn run(
        &self,
        serial: u64,
        source: Source,
        format: Format,
        volume: u8,
        limit: Duration,
        cancel: &AtomicBool,
    ) -> Exit {
        if cancel.load(Ordering::Acquire) {
            return Exit::Stopped;
        }
        let Some((mut decoder, feed)) = spawn_decoder(format, source) else {
            return Exit::Failed;
        };
        let pcm = decoder.stdout.take().expect("piped PCM");
        let mut player = match Command::new("pw-play")
            .args(player_args(serial, volume))
            .env("LC_ALL", "C")
            .stdin(Stdio::from(pcm))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => {
                kill_wait(&mut decoder);
                if let Some(feed) = feed {
                    let _ = feed.join();
                }
                return Exit::Failed;
            }
        };
        let start = Instant::now();
        let exit = loop {
            if cancel.load(Ordering::Acquire) {
                break Exit::Stopped;
            }
            if start.elapsed() >= limit {
                break Exit::TimedOut;
            }
            match (decoder.try_wait(), player.try_wait()) {
                (Ok(Some(a)), _) if !a.success() => break Exit::Failed,
                (Ok(Some(a)), Ok(Some(b))) if a.success() && b.success() => break Exit::Completed,
                (_, Ok(Some(b))) if !b.success() => break Exit::Failed,
                (Err(_), _) | (_, Err(_)) => break Exit::Failed,
                _ => thread::sleep(POLL),
            }
        };
        kill_wait(&mut player);
        kill_wait(&mut decoder);
        if let Some(feed) = feed {
            let _ = feed.join();
        }
        exit
    }
}

#[derive(Default)]
struct Job {
    active: Option<(String, Arc<AtomicBool>)>,
    /// A start that is connecting the station. It holds the output like a running job.
    connecting: Option<(String, Arc<AtomicBool>)>,
    last: Option<(String, Exit)>,
}

pub(crate) struct Playback {
    job: Arc<Mutex<Job>>,
    output: Arc<dyn Output>,
}

impl Default for Playback {
    fn default() -> Self {
        Self {
            job: Arc::new(Mutex::new(Job::default())),
            output: Arc::new(PipeWire),
        }
    }
}

impl Playback {
    pub fn status(&self, target: Option<&str>) -> Value {
        let Some(target) = target else {
            return json!({"state":"locked", "can_play":false, "message":AudioError::Locked.message()});
        };
        let job = self.job.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((id, _)) = &job.connecting {
            return json!({"state":"connecting", "id":id, "can_play":false,
                "message":"Подключаю колонку по Bluetooth…"});
        }
        if let Some((id, stop)) = &job.active {
            let stopping = stop.load(Ordering::Acquire);
            return json!({"state":if stopping {"stopping"} else {"active"}, "id":id, "can_play":false,
                "message":if stopping {"Останавливаю поток."} else {"Запрос на Bluetooth-воспроизведение запущен на хосте. Подтверждения от колонки нет."}});
        }
        if let Err(error) = self.output.ready(target) {
            let error = match (error, self.output.link(target)) {
                // Paired but asleep: Play connects it, so the button stays usable.
                (AudioError::Offline, Link::Paired) => {
                    return json!({"state":"standby", "can_play":true,
                        "message":"Колонка подключится по Bluetooth при запуске."});
                }
                (AudioError::Offline, Link::Connected) => {
                    return json!({"state":"standby", "can_play":true,
                        "message":"Колонка подключена. Режим A2DP включится при запуске."});
                }
                (error, _) => error,
            };
            let state = match error {
                AudioError::Offline | AudioError::NoA2dp => "offline",
                AudioError::Busy => "busy",
                _ => "unavailable",
            };
            return json!({"state":state, "can_play":false, "message":error.message()});
        }
        let Some((id, exit)) = &job.last else {
            return json!({"state":"ready", "can_play":true, "message":"Bluetooth-выход готов. Запуск может прервать звук на колонке."});
        };
        let (state, message) = match exit {
            Exit::Completed => (
                "completed",
                "Хост закончил передачу. Подтверждения слышимости от колонки нет.",
            ),
            Exit::Stopped => ("stopped", "Поток остановлен."),
            Exit::Failed => (
                "failed",
                "Хост не смог передать запись по выбранному Bluetooth-выходу.",
            ),
            Exit::TimedOut => ("failed", "Превышено время ожидания Bluetooth-потока."),
        };
        json!({"state":state, "id":id, "can_play":true, "message":message})
    }

    /// True while a stream is connecting, running or stopping. Callers use it to avoid
    /// reading a station file over ADB when the output is taken anyway; `start` re-checks.
    pub fn active(&self) -> bool {
        let job = self.job.lock().unwrap_or_else(|p| p.into_inner());
        job.active.is_some() || job.connecting.is_some()
    }

    /// The validated sink serial. Only when the sink is missing: connect the configured
    /// station if it is paired but asleep, put its own card into A2DP if needed, and wait
    /// for that exact sink. Nothing else is connected, switched or used instead.
    fn reach(&self, target: &str) -> Result<u64, AudioError> {
        match self.output.ready(target) {
            Err(AudioError::Offline) => (),
            other => return other,
        }
        match self.output.link(target) {
            Link::Paired if self.output.connect(target) => (),
            Link::Connected => (),
            _ => return Err(AudioError::Offline),
        }
        let deadline = Instant::now() + SINK_WAIT;
        let mut switched = false;
        loop {
            match self.output.ready(target) {
                Err(AudioError::Offline) if Instant::now() < deadline => {
                    // The card may appear a moment after the connection.
                    switched = switched || self.output.select_a2dp(target);
                    thread::sleep(Duration::from_millis(250))
                }
                Err(AudioError::Offline) if self.output.link(target) == Link::Connected => {
                    return Err(AudioError::NoA2dp)
                }
                other => return other,
            }
        }
    }

    pub fn start(
        &self,
        target: Option<&str>,
        track: Track,
        source: Source,
        volume: u8,
    ) -> Result<(), AudioError> {
        let target = target.ok_or(AudioError::Locked)?;
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut job = self.job.lock().unwrap_or_else(|p| p.into_inner());
            if job.active.is_some() || job.connecting.is_some() {
                return Err(AudioError::Busy);
            }
            job.connecting = Some((track.id.clone(), stop.clone()));
        }
        // Connecting can take seconds; the reservation keeps every other start out.
        let serial = self.reach(target);
        let mut job = self.job.lock().unwrap_or_else(|p| p.into_inner());
        job.connecting = None;
        let serial = serial?;
        if stop.load(Ordering::Acquire) {
            job.last = Some((track.id, Exit::Stopped));
            return Ok(());
        }
        let worker_stop = stop.clone();
        let jobs = self.job.clone();
        let output = self.output.clone();
        job.active = Some((track.id.clone(), stop));
        job.last = None;
        let task = thread::Builder::new()
            .name("ane-audio-playback".into())
            .spawn(move || {
                let exit = output.run(
                    serial,
                    source,
                    track.format,
                    volume,
                    track.limit,
                    &worker_stop,
                );
                let mut job = jobs.lock().unwrap_or_else(|p| p.into_inner());
                job.last = Some((track.id, exit));
                job.active = None;
            });
        if task.is_err() {
            job.active = None;
            return Err(AudioError::Unavailable);
        }
        Ok(())
    }

    pub fn stop(&self, target: Option<&str>) -> Result<(), AudioError> {
        target.ok_or(AudioError::Locked)?;
        let job = self.job.lock().unwrap_or_else(|p| p.into_inner());
        for (_, stop) in job.active.iter().chain(&job.connecting) {
            stop.store(true, Ordering::Release);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio_library::Item;

    const TARGET: &str = "bluez_output.AA_BB_CC_DD_EE_FF.1";

    #[test]
    fn exact_bluetooth_target_and_idle_graph_are_required() {
        assert!(valid_target(TARGET));
        for bad in [
            "auto",
            "bluez_output.fake",
            "bluez_output.AA_BB_CC_DD_EE_FF;false",
            "alsa_output.0",
        ] {
            assert!(!valid_target(bad), "{bad}");
        }
        let graph = |state: &str, profile: &str| {
            json!([
                {"type":"PipeWire:Interface:Client", "info":{"props":{"application.name":"WirePlumber"}}},
                {"type":"PipeWire:Interface:Node", "info":{"state":state, "props":{"media.class":"Audio/Sink",
                    "node.name":TARGET,"api.bluez5.profile":profile,"api.bluez5.address":"AA:BB:CC:DD:EE:FF",
                    "object.serial":481}}}
            ])
        };
        assert_eq!(check_graph(&graph("idle", "a2dp-sink"), TARGET), Ok(481));
        assert_eq!(
            check_graph(&graph("running", "a2dp-sink"), TARGET),
            Err(AudioError::Busy)
        );
        assert_eq!(
            check_graph(&graph("idle", "headset-head-unit"), TARGET),
            Err(AudioError::Offline)
        );
        assert_eq!(
            check_graph(
                &graph("idle", "a2dp-sink"),
                "bluez_output.00_00_00_00_00_00"
            ),
            Err(AudioError::Offline)
        );
        assert_eq!(
            check_graph(&json!([]), TARGET),
            Err(AudioError::Unavailable)
        );
        let mut changed = graph("idle", "a2dp-sink");
        changed[1]["info"]["props"]["api.bluez5.address"] = json!("00:00:00:00:00:00");
        assert_eq!(check_graph(&changed, TARGET), Err(AudioError::Offline));
        let mut no_serial = graph("idle", "a2dp-sink");
        no_serial[1]["info"]["props"]["object.serial"] = json!(0);
        assert_eq!(check_graph(&no_serial, TARGET), Err(AudioError::Offline));
        no_serial[1]["info"]["props"]["object.serial"] = json!("481");
        assert_eq!(check_graph(&no_serial, TARGET), Ok(481));
        let mut ambiguous = graph("idle", "a2dp-sink");
        let duplicate = ambiguous[1].clone();
        ambiguous.as_array_mut().unwrap().push(duplicate);
        assert_eq!(check_graph(&ambiguous, TARGET), Err(AudioError::Offline));
    }

    #[test]
    fn only_the_stations_own_card_is_switched_to_a2dp() {
        let card = |address: &str, active: &str| {
            json!({"type":"PipeWire:Interface:Device", "id":98, "info":{
                "props":{"device.api":"bluez5", "api.bluez5.address":address},
                "params":{"Profile":[{"index":65536, "name":active}],
                    "EnumProfile":[{"index":0,"name":"off","available":"yes"},
                        {"index":65536,"name":"audio-gateway","available":"yes"},
                        {"index":131073,"name":"a2dp-duplex","available":"yes"}]}}})
        };
        let headset = json!([card("aa:bb:cc:dd:ee:ff", "audio-gateway")]);
        assert_eq!(a2dp_switch(&headset, TARGET), Some((98, 131073)));
        assert_eq!(
            a2dp_switch(&json!([card("AA:BB:CC:DD:EE:FF", "a2dp-duplex")]), TARGET),
            None
        );
        // Another Bluetooth device (e.g. headphones) is never touched.
        assert_eq!(
            a2dp_switch(&json!([card("AA:BB:CC:DD:EE:01", "audio-gateway")]), TARGET),
            None
        );
        assert_eq!(a2dp_switch(&headset, "alsa_output.pci"), None);
    }

    use testing::Fake;

    fn track() -> Track {
        Track::library(&Item {
            id: "abc".into(),
            name: "fixture".into(),
            size: 1,
            format: Format::Wav,
            duration_ms: 100,
        })
    }

    fn null() -> Source {
        Source::File(File::open("/dev/null").unwrap())
    }

    #[test]
    fn playback_worker_is_gated_cancellable_and_reports_failure() {
        let output = Playback::with_output(Fake::waiting());
        let start = |target| output.start(target, track(), null(), 50);
        assert_eq!(start(None), Err(AudioError::Locked));
        assert_eq!(output.status(Some(TARGET))["state"], "ready");
        assert!(!output.active());
        start(Some(TARGET)).unwrap();
        assert!(output.active());
        assert_eq!(output.status(Some(TARGET))["state"], "active");
        assert_eq!(start(Some(TARGET)), Err(AudioError::Busy));
        output.stop(Some(TARGET)).unwrap();
        testing::eventually(|| output.status(Some(TARGET))["state"] == "stopped");
        assert!(!output.active());

        let offline = Playback::with_output(Fake {
            connected: false,
            ..Fake::waiting()
        });
        assert_eq!(
            offline.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::Offline)
        );
        let broken = Playback::with_output(Fake {
            wait: false,
            ..Fake::waiting()
        });
        broken.start(Some(TARGET), track(), null(), 50).unwrap();
        testing::eventually(|| broken.status(Some(TARGET))["state"] == "failed");
    }

    #[test]
    fn only_the_configured_paired_station_is_connected_and_only_on_start() {
        assert_eq!(bt_address(TARGET).as_deref(), Some("AA:BB:CC:DD:EE:FF"));
        assert_eq!(bt_address("bluez_output.AA_BB_CC_DD_EE_FF;rm"), None);
        assert_eq!(bt_address("alsa_output.pci"), None);
        assert_eq!(
            parse_link("Device X\n\tPaired: yes\n\tConnected: no\n"),
            Link::Paired
        );
        assert_eq!(
            parse_link("\tPaired: yes\n\tConnected: yes\n"),
            Link::Connected
        );
        assert_eq!(
            parse_link("\tPaired: yes\n\tBlocked: yes\n\tConnected: no\n"),
            Link::Unknown
        );
        assert_eq!(
            parse_link("Device AA:BB:CC:DD:EE:FF not available\n"),
            Link::Unknown
        );

        // Paired but asleep: the status keeps Play usable and never connects by itself.
        let fake = Fake {
            connected: false,
            link: Link::Paired,
            connects: true,
            ..Fake::waiting()
        };
        let calls = fake.connect_calls.clone();
        let output = Playback::with_output(fake);
        let status = output.status(Some(TARGET));
        assert_eq!(
            (status["state"].as_str(), status["can_play"].as_bool()),
            (Some("standby"), Some(true))
        );
        assert_eq!(*calls.lock().unwrap(), 0);
        output.start(Some(TARGET), track(), null(), 50).unwrap();
        assert_eq!(*calls.lock().unwrap(), 1);
        assert_eq!(output.status(Some(TARGET))["state"], "active");
        output.stop(Some(TARGET)).unwrap();
        testing::eventually(|| output.status(Some(TARGET))["state"] == "stopped");

        // Unknown to BlueZ: no connect attempt, a clear failure, nothing plays elsewhere.
        let fake = Fake {
            connected: false,
            ..Fake::waiting()
        };
        let (calls, seen) = (fake.connect_calls.clone(), fake.seen.clone());
        let output = Playback::with_output(fake);
        assert_eq!(output.status(Some(TARGET))["can_play"], false);
        assert_eq!(
            output.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::Offline)
        );
        assert_eq!(*calls.lock().unwrap(), 0);
        // A refused connection fails the same way.
        let fake = Fake {
            connected: false,
            link: Link::Paired,
            ..Fake::waiting()
        };
        let refused = Playback::with_output(fake);
        assert_eq!(
            refused.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::Offline)
        );
        assert!(!refused.active());

        // Connected in a headset profile: Play switches that card to A2DP, then plays.
        let fake = Fake {
            connected: false,
            link: Link::Connected,
            switches: true,
            ..Fake::waiting()
        };
        let output = Playback::with_output(fake);
        assert_eq!(output.status(Some(TARGET))["state"], "standby");
        output.start(Some(TARGET), track(), null(), 50).unwrap();
        assert_eq!(output.status(Some(TARGET))["state"], "active");
        output.stop(Some(TARGET)).unwrap();
        // No A2DP profile at all: explained, not rerouted.
        let fake = Fake {
            connected: false,
            link: Link::Connected,
            ..Fake::waiting()
        };
        let output = Playback::with_output(fake);
        assert_eq!(
            output.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::NoA2dp)
        );
        let fake = Fake {
            connected: false,
            link: Link::Paired,
            connects: true,
            a2dp: false,
            ..Fake::waiting()
        };
        let output = Playback::with_output(fake);
        assert_eq!(
            output.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::NoA2dp)
        );
        assert!(!output.active());
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn library_and_station_bytes_share_one_exclusive_job() {
        let fake = Fake::waiting();
        let seen = fake.seen.clone();
        let output = Playback::with_output(fake);
        let bytes: Arc<[u8]> = b"RIFF\0\0\0\0WAVE".as_slice().into();
        let station = Track {
            id: "system-61".into(),
            format: Format::Wav,
            limit: Duration::from_secs(3),
        };
        output
            .start(Some(TARGET), station, Source::Bytes(bytes.clone()), 40)
            .unwrap();
        // A library file cannot start while a station sound streams, and vice versa.
        assert_eq!(
            output.start(Some(TARGET), track(), null(), 50),
            Err(AudioError::Busy)
        );
        assert_eq!(output.status(Some(TARGET))["id"], "system-61");
        output.stop(Some(TARGET)).unwrap();
        testing::eventually(|| output.status(Some(TARGET))["state"] == "stopped");
        let seen = seen.lock().unwrap().clone();
        assert_eq!(
            seen,
            vec![(
                Some(bytes.to_vec()),
                Format::Wav,
                40,
                Duration::from_secs(3)
            )]
        );
        assert_eq!(track().limit, Duration::from_millis(20_100));
    }

    #[test]
    fn player_is_pinned_to_the_validated_serial_without_fallback() {
        let args = player_args(481, 25);
        assert_eq!(args[..2], ["--target".to_string(), "481".to_string()]);
        assert_eq!(args.iter().filter(|a| *a == "--target").count(), 1);
        let props: Value = serde_json::from_str(&args[3]).unwrap();
        for key in [
            "node.dont-fallback",
            "node.dont-move",
            "node.dont-reconnect",
        ] {
            assert_eq!(props[key], true, "{key}");
        }
        assert!(!args
            .iter()
            .any(|a| a == "default" || a == "auto" || a.is_empty()));
        assert_eq!(args[args.len() - 2], "0.25");
        assert_eq!(args.last().unwrap(), "-");
        // The decoder only ever reads a pipe.
        let decoder = decoder_args(Format::Opus);
        assert!(decoder
            .windows(2)
            .any(|w| w == ["-protocol_whitelist", "pipe"]));
        assert!(decoder.windows(2).any(|w| w == ["-i", "pipe:0"]));
        assert!(decoder.windows(2).any(|w| w == ["-f", "ogg"]));
    }

    #[test]
    fn in_memory_bytes_decode_through_the_same_ffmpeg_pipeline() {
        if Command::new("ffmpeg").arg("-version").output().is_err() {
            return; // Optional host tool, as for the feature itself.
        }
        // A well-formed mono 16-bit WAV, 0.25 s at 48 kHz, like a file read from the station.
        let samples: Vec<u8> = (0..12_000u32)
            .flat_map(|n| (((n % 109) as i16 - 54) * 300).to_le_bytes())
            .collect();
        let mut wav = b"RIFF".to_vec();
        wav.extend((36 + samples.len() as u32).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16u32.to_le_bytes());
        wav.extend([1, 0, 1, 0]);
        wav.extend(48_000u32.to_le_bytes());
        wav.extend(96_000u32.to_le_bytes());
        wav.extend([2, 0, 16, 0]);
        wav.extend(b"data");
        wav.extend((samples.len() as u32).to_le_bytes());
        wav.extend(&samples);
        assert_eq!(Format::detect(&wav), Some(Format::Wav));
        let wav: Arc<[u8]> = wav.into();
        let (mut decoder, feed) = spawn_decoder(Format::Wav, Source::Bytes(wav)).unwrap();
        let mut pcm = Vec::new();
        std::io::Read::read_to_end(&mut decoder.stdout.take().unwrap(), &mut pcm).unwrap();
        assert!(decoder.wait().unwrap().success());
        feed.unwrap().join().unwrap();
        // 0.25 s, 48 kHz, two 16-bit channels.
        assert_eq!(pcm.len(), 48_000 / 4 * 2 * 2);

        // Garbage is rejected by the decoder instead of producing sound.
        let junk: Arc<[u8]> = vec![0x55; 4096].into();
        let (mut decoder, feed) = spawn_decoder(Format::Wav, Source::Bytes(junk)).unwrap();
        let mut pcm = Vec::new();
        std::io::Read::read_to_end(&mut decoder.stdout.take().unwrap(), &mut pcm).unwrap();
        assert!(!decoder.wait().unwrap().success());
        feed.unwrap().join().unwrap();
        assert!(pcm.is_empty());
    }
}

/// A stand-in for PipeWire, shared with route tests.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    type Seen = (Option<Vec<u8>>, Format, u8, Duration);

    pub(crate) struct Fake {
        pub connected: bool,
        pub wait: bool,
        pub seen: Arc<Mutex<Vec<Seen>>>,
        /// BlueZ state while the sink is missing, and whether a connect brings it up.
        pub link: Link,
        pub connects: bool,
        pub a2dp: bool,
        /// Connected in a headset profile until select_a2dp switches the card.
        pub switches: bool,
        pub connect_calls: Arc<Mutex<usize>>,
        pub sink_up: Arc<AtomicBool>,
    }

    impl Fake {
        pub fn waiting() -> Self {
            Self {
                connected: true,
                wait: true,
                seen: Arc::default(),
                link: Link::Unknown,
                connects: false,
                a2dp: true,
                switches: false,
                connect_calls: Arc::default(),
                sink_up: Arc::default(),
            }
        }
    }

    impl Output for Fake {
        fn ready(&self, _: &str) -> Result<u64, AudioError> {
            if self.connected || self.sink_up.load(Ordering::Acquire) {
                Ok(481)
            } else {
                Err(AudioError::Offline)
            }
        }
        fn link(&self, _: &str) -> Link {
            if self.sink_up.load(Ordering::Acquire)
                || (self.link == Link::Paired
                    && !self.a2dp
                    && *self.connect_calls.lock().unwrap() > 0)
            {
                Link::Connected
            } else {
                self.link
            }
        }
        fn connect(&self, _: &str) -> bool {
            *self.connect_calls.lock().unwrap() += 1;
            if self.connects && self.a2dp {
                self.sink_up.store(true, Ordering::Release);
            }
            self.connects
        }
        fn select_a2dp(&self, _: &str) -> bool {
            if self.switches && !self.sink_up.load(Ordering::Acquire) {
                self.sink_up.store(true, Ordering::Release);
                return true;
            }
            false
        }
        fn run(
            &self,
            serial: u64,
            source: Source,
            format: Format,
            volume: u8,
            limit: Duration,
            cancel: &AtomicBool,
        ) -> Exit {
            assert_eq!(serial, 481);
            let bytes = match source {
                Source::Bytes(bytes) => Some(bytes.to_vec()),
                Source::File(_) => None,
            };
            self.seen
                .lock()
                .unwrap()
                .push((bytes, format, volume, limit));
            if !self.wait {
                return Exit::Failed;
            }
            for _ in 0..200 {
                if cancel.load(Ordering::Acquire) {
                    return Exit::Stopped;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Exit::TimedOut
        }
    }

    impl Playback {
        pub(crate) fn with_output(output: Fake) -> Self {
            Self {
                job: Arc::new(Mutex::new(Job::default())),
                output: Arc::new(output),
            }
        }
    }

    pub(crate) fn eventually(check: impl Fn() -> bool) {
        for _ in 0..200 {
            if check() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("playback did not settle");
    }
}
