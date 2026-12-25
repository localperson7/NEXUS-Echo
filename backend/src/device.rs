//! Fixed, allowlisted operations over the existing local ADB server.
use crate::{api::now_ms, config::Config, json::Json, probe::sanitize};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::Mutex,
    time::{Duration, Instant},
};

const ADB_SERVER: &str = "127.0.0.1:5037";
const MAX_OUTPUT: usize = 32 * 1024;
const SPOTIYA: &str = "/data/opt/spotify-connect/spotiya";
const METRICS: &str = r#"
IFS= read -r line </proc/stat && printf 'CPU %s\n' "$line"
grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null
IFS= read -r line </proc/uptime && printf 'UPTIME %s\n' "$line"
df -Pk /data 2>/dev/null | awk 'NR == 2 {print "STORAGE", $2, $4 }'
for zone in /sys/class/thermal/thermal_zone*; do
    [ -r "$zone/temp" ] || continue
    IFS= read -r kind <"$zone/type" 2>/dev/null || kind=unknown
    IFS= read -r value <"$zone/temp" 2>/dev/null && printf 'TEMP %s %s\n' "$value" "$kind"
done
true
"#;
/// Identity facts for the terminal view. Every line is a read: no writes, no service calls.
const INFO: &str = r#"
printf 'HOSTNAME %s\n' "$(cat /proc/sys/kernel/hostname 2>/dev/null)"
printf 'KERNEL %s\n' "$(uname -r 2>/dev/null)"
printf 'ARCH %s\n' "$(uname -m 2>/dev/null)"
printf 'MODEL %s\n' "$(tr -d '\000' </proc/device-tree/model 2>/dev/null)"
printf 'SOC %s\n' "$(tr '\000' '\n' </proc/device-tree/compatible 2>/dev/null | tail -n 1)"
printf 'OS %s\n' "$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | tr -d '"')"
printf 'FIRMWARE %s\n' "$(head -n 1 /system/vendor/quasar/VERSION 2>/dev/null)"
printf 'CORES %s\n' "$(grep -c '^processor' /proc/cpuinfo 2>/dev/null)"
printf 'MAXFREQ %s\n' "$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null)"
printf 'SHELL %s\n' "$(busybox 2>&1 | head -n 1 | cut -d' ' -f1-2)"
printf 'PACKAGES %s\n' "$(grep -c '^Package:' /opt/lib/opkg/status 2>/dev/null)"
printf 'PROCESSES %s\n' "$(ls /proc 2>/dev/null | grep -c '^[0-9]')"
printf 'IP %s\n' "$(ip -4 -o addr show wlan0 2>/dev/null | awk '{print $4; exit}')"
df -Pk / 2>/dev/null | awk 'NR == 2 {print "ROOTFS", $2, $4}'
true
"#;
const SPOTIFY_STATUS: &str = r#"
expected=$(readlink -f /data/opt/spotify-connect/spotiya 2>/dev/null)
for item in 'receiver:/run/spotify-connect.pid' 'supervisor:/run/spotiya-supervisor.pid'; do
    file=${item#*:}
    if [ -n "$expected" ] && pid=$(cat "$file" 2>/dev/null); then
        case "$pid" in
            ''|*[!0-9]*) ;;
            *) if [ "$(readlink "/proc/$pid/exe" 2>/dev/null)" = "$expected" ]; then
                printf '%s %s\n' "${item%:*}" "$pid"
            fi ;;
        esac
    fi
done
printf 'ANE_SPOTIFY_JSON\n'
/data/opt/spotify-connect/spotiya --status
"#;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceError {
    Unconfigured,
    AdbUnavailable,
    Offline,
    Failed,
    Invalid,
    NotReady,
    Locked,
}

impl DeviceError {
    pub fn id(self) -> &'static str {
        match self {
            Self::Unconfigured => "unconfigured",
            Self::AdbUnavailable => "adb_unavailable",
            Self::Offline => "offline",
            Self::Failed => "unavailable",
            Self::Invalid => "invalid_data",
            Self::NotReady => "not_ready",
            Self::Locked => "locked",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::Unconfigured => "Адрес колонки не задан.",
            Self::AdbUnavailable => "Локальный сервер ADB недоступен.",
            Self::Offline => "Колонка недоступна через существующее подключение ADB.",
            Self::Failed => "Колонка не вернула подтверждённый результат.",
            Self::Invalid => "Ответ колонки не удалось распознать.",
            Self::NotReady => "Нет активного сеанса Spotify для этой команды.",
            Self::Locked => "Управление Spotify выключено владельцем.",
        }
    }

    fn json(self) -> Json {
        Json::obj()
            .field("state", Json::str(self.id()))
            .field("message", Json::str(self.message()))
            .build()
    }
}

type Transport = dyn Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync;
type MetricsCache = (Option<(Instant, Json)>, Option<Cpu>);

pub struct Device {
    transport: Box<Transport>,
    spotify: Mutex<Option<(Instant, Json)>>,
    metrics: Mutex<MetricsCache>,
    info: Mutex<Option<(Instant, bool, Json)>>,
}

impl Default for Device {
    fn default() -> Self {
        Self::with_transport(adb_shell)
    }
}

impl Device {
    pub(crate) fn with_transport(
        transport: impl Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            transport: Box::new(transport),
            spotify: Mutex::new(None),
            metrics: Mutex::new((None, None)),
            info: Mutex::new(None),
        }
    }

    pub fn metrics(&self, config: &Config) -> Json {
        let mut cache = self.metrics.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, data)) = &cache.0 {
            if at.elapsed() < Duration::from_secs(8) {
                return data.clone();
            }
        }
        let data = match (self.transport)(config, METRICS) {
            Ok(raw) => {
                let mut sample = Metrics::parse(&raw);
                let cpu = sample
                    .cpu
                    .zip(cache.1)
                    .and_then(|(current, previous)| current.usage_since(previous));
                cache.1 = sample.cpu.take();
                sample.json(cpu)
            }
            Err(error) => {
                cache.1 = None;
                error.json()
            }
        };
        cache.0 = Some((Instant::now(), data.clone()));
        data
    }

    /// Identity rarely changes: keep a good answer for a minute, a failure for 10 s.
    pub fn info(&self, config: &Config) -> Json {
        let mut cache = self.info.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, ok, data)) = &*cache {
            if at.elapsed() < Duration::from_secs(if *ok { 60 } else { 10 }) {
                return data.clone();
            }
        }
        let (ok, data) = match (self.transport)(config, INFO) {
            Ok(raw) => {
                let info = Info::parse(&raw);
                (
                    info.is_some(),
                    info.map_or_else(|| DeviceError::Invalid.json(), |i| i.json()),
                )
            }
            Err(error) => (false, error.json()),
        };
        *cache = Some((Instant::now(), ok, data.clone()));
        data
    }

    pub fn spotify(&self, config: &Config) -> Json {
        let mut cache = self.spotify.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, data)) = &*cache {
            if at.elapsed() < Duration::from_secs(2) {
                return data.clone();
            }
        }
        let data = self
            .read_spotify(config)
            .map(|s| s.json(config.spotify_controls_enabled()))
            .unwrap_or_else(|error| error.json());
        *cache = Some((Instant::now(), data.clone()));
        data
    }

    fn read_spotify(&self, config: &Config) -> Result<Spotify, DeviceError> {
        // If the CLI cannot read a status file, the prefix still carries process health.
        let command = format!("{SPOTIFY_STATUS} 2>/dev/null || true");
        Spotify::parse(&(self.transport)(config, &command)?)
    }

    /// A scoped ring show must not interrupt an active or indeterminate Spotiya session.
    pub(crate) fn ring_idle(&self, config: &Config) -> Result<bool, DeviceError> {
        let status = self.read_spotify(config)?;
        // A service diagnostic can coexist with a confirmed idle receiver.
        // When a diagnostic is present, require explicit inactivity and no pending retry.
        let idle_with_diagnostic = status.connected
            && [
                "active",
                "loading",
                "retry_required",
                "airplay_active",
                "youtube_active",
            ]
            .into_iter()
            .all(|key| status.data[key].as_bool() == Some(false));
        Ok(!status.external
            && (!status.error || idle_with_diagnostic)
            && if status.receiver {
                status.confirmed
                    && status.data["active"].is_boolean()
                    && !status.loading
                    && (!status.active || status.paused)
            } else {
                !status.supervisor && status.data.is_null()
            })
    }

    pub fn control(&self, config: &Config, action: Action) -> Result<(), DeviceError> {
        if !config.spotify_controls_enabled() {
            return Err(DeviceError::Locked);
        }
        let mut cache = self.spotify.lock().unwrap_or_else(|p| p.into_inner());
        let current = self.read_spotify(config)?;
        if !current.can_control()
            || (matches!(
                action,
                Action::Resume | Action::Pause | Action::Next | Action::Previous
            ) && (!current.active || current.loading))
        {
            return Err(DeviceError::NotReady);
        }
        let reply = (self.transport)(config, &format!("{SPOTIYA} {}", action.argument()));
        *cache = None;
        if reply?.trim() != "OK" {
            return Err(DeviceError::Failed);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Resume,
    Pause,
    Next,
    Previous,
    Volume(u8),
}

impl Action {
    pub fn parse(action: &str, query: &str) -> Option<Self> {
        match (action, query) {
            ("resume", "") => Some(Self::Resume),
            ("pause", "") => Some(Self::Pause),
            ("next", "") => Some(Self::Next),
            ("previous", "") => Some(Self::Previous),
            ("volume", value) => {
                let digits = value.strip_prefix("value=")?;
                if digits.is_empty()
                    || digits.len() > 3
                    || !digits.bytes().all(|b| b.is_ascii_digit())
                {
                    return None;
                }
                digits
                    .parse::<u8>()
                    .ok()
                    .filter(|n| *n <= 100)
                    .map(Self::Volume)
            }
            _ => None,
        }
    }

    fn argument(self) -> String {
        match self {
            Self::Resume => "--resume".into(),
            Self::Pause => "--pause".into(),
            Self::Next => "--next".into(),
            Self::Previous => "--previous".into(),
            Self::Volume(n) => format!("--volume {n}"),
        }
    }
}

pub(crate) const ADB_REQUEST_LIMIT: usize = 4096;

fn adb_request(stream: &mut (impl Read + Write), command: &str) -> io::Result<()> {
    if command.len() > ADB_REQUEST_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "ADB request too long",
        ));
    }
    write!(stream, "{:04x}{command}", command.len())?;
    let mut status = [0; 4];
    stream.read_exact(&mut status)?;
    if &status != b"OKAY" {
        return Err(io::Error::other("ADB request rejected"));
    }
    Ok(())
}

pub(crate) fn adb_shell(config: &Config, command: &str) -> Result<String, DeviceError> {
    let timeout = Duration::from_millis(config.probe_timeout_ms.clamp(750, 2500));
    adb_shell_limited(config, command, timeout, MAX_OUTPUT)
}

pub(crate) fn adb_shell_limited(
    config: &Config,
    command: &str,
    timeout: Duration,
    limit: usize,
) -> Result<String, DeviceError> {
    parse_shell_output(&adb_read(
        config,
        &adb_shell_request(command),
        timeout,
        limit,
    )?)
}

pub(crate) fn adb_shell_request(command: &str) -> String {
    format!("shell:(\n{command}\n)\nrc=$?\nprintf '\\nANE_EXIT:%s\\n' \"$rc\"")
}

/// One ADB service stream on the configured device, through the existing local ADB server.
/// `service` is a fixed request such as `shell:…` or `tcp:9875` (adbd connects to that port on
/// the device's own loopback). Nothing is forwarded or opened on the host.
pub(crate) fn adb_stream(
    config: &Config,
    service: &str,
    timeout: Duration,
) -> Result<TcpStream, DeviceError> {
    let host = config
        .device_host
        .as_deref()
        .ok_or(DeviceError::Unconfigured)?;
    let serial = if host.contains(':') {
        format!("[{host}]:{}", config.adb_port)
    } else {
        format!("{host}:{}", config.adb_port)
    };
    let address: SocketAddr = ADB_SERVER.parse().expect("literal address");
    let setup = timeout.min(Duration::from_millis(
        config.probe_timeout_ms.clamp(750, 2500),
    ));
    let mut stream =
        TcpStream::connect_timeout(&address, setup).map_err(|_| DeviceError::AdbUnavailable)?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|_| DeviceError::Failed)?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|_| DeviceError::Failed)?;
    adb_request(&mut stream, &format!("host:transport:{serial}"))
        .map_err(|_| DeviceError::Offline)?;
    adb_request(&mut stream, service).map_err(|_| DeviceError::Failed)?;
    Ok(stream)
}

pub(crate) fn adb_read(
    config: &Config,
    request: &str,
    timeout: Duration,
    limit: usize,
) -> Result<Vec<u8>, DeviceError> {
    let mut stream = adb_stream(config, request, timeout)?;
    let mut output = Vec::new();
    let deadline = Instant::now() + timeout;
    let mut chunk = [0u8; 4096];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(DeviceError::Failed);
        }
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|_| DeviceError::Failed)?;
        let count = stream.read(&mut chunk).map_err(|_| DeviceError::Failed)?;
        if count == 0 {
            break;
        }
        if output.len() + count > limit {
            return Err(DeviceError::Invalid);
        }
        output.extend_from_slice(&chunk[..count]);
    }
    Ok(output)
}

fn parse_shell_output(output: &[u8]) -> Result<String, DeviceError> {
    Ok(shell_output_body(output)?.replace("\r\n", "\n"))
}

pub(crate) fn shell_output_body(output: &[u8]) -> Result<&str, DeviceError> {
    let text = std::str::from_utf8(output).map_err(|_| DeviceError::Invalid)?;
    let (body, status) = text
        .trim_end_matches(['\r', '\n'])
        .rsplit_once('\n')
        .ok_or(DeviceError::Failed)?;
    if status != "ANE_EXIT:0" {
        return Err(DeviceError::Failed);
    }
    Ok(body.trim_end_matches(['\r', '\n']))
}

#[derive(Clone, Copy)]
struct Cpu {
    total: u64,
    idle: u64,
}

impl Cpu {
    fn parse(line: &str) -> Option<Self> {
        let fields = line
            .strip_prefix("CPU cpu ")?
            .split_whitespace()
            .take(8)
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        if fields.len() < 4 {
            return None;
        }
        let total = fields
            .iter()
            .try_fold(0u64, |sum, value| sum.checked_add(*value))?;
        let idle = fields[3].checked_add(fields.get(4).copied().unwrap_or(0))?;
        Some(Self { total, idle })
    }

    fn usage_since(self, previous: Self) -> Option<f64> {
        let total = self.total.checked_sub(previous.total)?;
        let idle = self.idle.checked_sub(previous.idle)?;
        if total == 0 || idle > total {
            return None;
        }
        Some(100.0 * (total - idle) as f64 / total as f64)
    }
}

#[derive(Default)]
struct Metrics {
    cpu: Option<Cpu>,
    ram_total: Option<u64>,
    ram_available: Option<u64>,
    storage: Option<(u64, u64)>,
    uptime: Option<f64>,
    temperature: Option<Temperature>,
}

/// One thermal zone reading. Linux reports millidegrees; a few drivers report degrees.
#[derive(Clone, Debug, PartialEq)]
struct Temperature {
    celsius: f64,
    sensor: String,
}

impl Temperature {
    fn parse(value: &str, sensor: &str) -> Option<Self> {
        let raw = value.parse::<i64>().ok()?;
        let celsius = if raw.abs() >= 1000 {
            raw as f64 / 1000.0
        } else {
            raw as f64
        };
        if !(-40.0..=150.0).contains(&celsius) {
            return None;
        }
        let sensor: String = sensor
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            .take(40)
            .collect();
        Some(Self {
            celsius: (celsius * 10.0).round() / 10.0,
            sensor: if sensor.is_empty() {
                "unknown".into()
            } else {
                sensor
            },
        })
    }

    /// SoC/CPU zones describe the chip the dashboard cares about; otherwise keep the first valid zone.
    fn preferred(&self) -> bool {
        let name = self.sensor.to_ascii_lowercase();
        name.contains("soc") || name.contains("cpu")
    }
}

impl Metrics {
    fn parse(raw: &str) -> Self {
        let mut out = Self::default();
        for line in raw.lines() {
            if let Some(cpu) = Cpu::parse(line) {
                out.cpu = Some(cpu);
            }
            let mut fields = line.split_whitespace();
            let tag = fields.next();
            let first = fields.next();
            let second = fields.next();
            let kib = |s: Option<&str>| s?.parse::<u64>().ok()?.checked_mul(1024);
            match (tag, second) {
                (Some("MemTotal:"), Some("kB")) => out.ram_total = kib(first).filter(|n| *n > 0),
                (Some("MemAvailable:"), Some("kB")) => out.ram_available = kib(first),
                (Some("UPTIME"), _) => {
                    out.uptime = first
                        .and_then(|s| s.parse::<f64>().ok())
                        .filter(|n| n.is_finite() && *n >= 0.0)
                }
                (Some("STORAGE"), _) => {
                    out.storage = kib(first)
                        .zip(kib(second))
                        .filter(|(total, available)| *total > 0 && available <= total)
                }
                (Some("TEMP"), _) => {
                    if let Some(reading) =
                        first.and_then(|value| Temperature::parse(value, second.unwrap_or("")))
                    {
                        if out
                            .temperature
                            .as_ref()
                            .is_none_or(|current| !current.preferred() && reading.preferred())
                        {
                            out.temperature = Some(reading);
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn json(&self, usage: Option<f64>) -> Json {
        let ram = self
            .ram_total
            .zip(self.ram_available)
            .filter(|(total, available)| available <= total);
        let available = ram.is_some()
            || self.storage.is_some()
            || self.uptime.is_some()
            || usage.is_some()
            || self.cpu.is_some()
            || self.temperature.is_some();
        Json::obj()
            .field(
                "state",
                Json::str(if available { "ok" } else { "unavailable" }),
            )
            .field("checked_at_ms", Json::Num(now_ms()))
            .field("cpu_percent", Json::opt_num(usage))
            .field(
                "ram_total_bytes",
                Json::opt_num(ram.map(|(total, _)| total as f64)),
            )
            .field(
                "ram_used_bytes",
                Json::opt_num(ram.map(|(total, available)| (total - available) as f64)),
            )
            .field(
                "storage_total_bytes",
                Json::opt_num(self.storage.map(|(total, _)| total as f64)),
            )
            .field(
                "storage_available_bytes",
                Json::opt_num(self.storage.map(|(_, available)| available as f64)),
            )
            .field("uptime_seconds", Json::opt_num(self.uptime))
            .field(
                "temperature_c",
                Json::opt_num(self.temperature.as_ref().map(|t| t.celsius)),
            )
            .field(
                "temperature_sensor",
                Json::opt_str(self.temperature.as_ref().map(|t| t.sensor.clone())),
            )
            .build()
    }
}

/// Device identity. Each field is validated on its own; a missing or odd value becomes null.
#[derive(Default, Debug, PartialEq)]
struct Info {
    hostname: Option<String>,
    model: Option<String>,
    os: Option<String>,
    kernel: Option<String>,
    arch: Option<String>,
    soc: Option<String>,
    firmware: Option<String>,
    shell: Option<String>,
    cores: Option<u32>,
    max_mhz: Option<u32>,
    packages: Option<u32>,
    processes: Option<u32>,
    ip: Option<std::net::Ipv4Addr>,
    rootfs: Option<(u64, u64)>,
}

impl Info {
    fn parse(raw: &str) -> Option<Self> {
        let mut out = Self::default();
        let text = |v: &str, max: usize| Some(sanitize(v, max)).filter(|s| !s.is_empty());
        let count =
            |v: &str, max: u32| v.trim().parse::<u32>().ok().filter(|n| *n > 0 && *n <= max);
        for line in raw.lines() {
            let Some((key, value)) = line.split_once(' ') else {
                continue;
            };
            match key {
                "HOSTNAME" => {
                    out.hostname = text(value, 64).filter(|h| {
                        h.chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
                    })
                }
                "MODEL" => out.model = text(value, 80),
                "OS" => out.os = text(value, 80),
                "KERNEL" => out.kernel = text(value, 64),
                "ARCH" => out.arch = text(value, 24),
                "SOC" => out.soc = text(value, 48),
                "FIRMWARE" => out.firmware = text(value, 40),
                "SHELL" => out.shell = text(value, 48),
                "CORES" => out.cores = count(value, 64),
                "MAXFREQ" => {
                    out.max_mhz = value
                        .trim()
                        .parse::<u64>()
                        .ok()
                        .map(|khz| khz / 1000)
                        .filter(|mhz| (100..=10_000).contains(mhz))
                        .map(|mhz| mhz as u32)
                }
                "PACKAGES" => out.packages = count(value, 100_000),
                "PROCESSES" => out.processes = count(value, 1_000_000),
                "IP" => out.ip = value.split('/').next().and_then(|a| a.trim().parse().ok()),
                "ROOTFS" => {
                    let mut f = value
                        .split_whitespace()
                        .map(|n| n.parse::<u64>().ok().and_then(|k| k.checked_mul(1024)));
                    out.rootfs = f
                        .next()
                        .flatten()
                        .zip(f.next().flatten())
                        .filter(|(t, a)| *t > 0 && a <= t);
                }
                _ => {}
            }
        }
        (out != Self::default()).then_some(out)
    }

    fn json(&self) -> Json {
        let s = |v: &Option<String>| Json::opt_str(v.clone());
        let n = |v: Option<u32>| Json::opt_num(v.map(f64::from));
        Json::obj()
            .field("state", Json::str("ok"))
            .field("checked_at_ms", Json::Num(now_ms()))
            .field("hostname", s(&self.hostname))
            .field("model", s(&self.model))
            .field("os", s(&self.os))
            .field("kernel", s(&self.kernel))
            .field("arch", s(&self.arch))
            .field("soc", s(&self.soc))
            .field("firmware", s(&self.firmware))
            .field("shell", s(&self.shell))
            .field("cpu_cores", n(self.cores))
            .field("cpu_max_mhz", n(self.max_mhz))
            .field("packages", n(self.packages))
            .field("processes", n(self.processes))
            .field("ip", Json::opt_str(self.ip.map(|ip| ip.to_string())))
            .field(
                "rootfs_total_bytes",
                Json::opt_num(self.rootfs.map(|(t, _)| t as f64)),
            )
            .field(
                "rootfs_available_bytes",
                Json::opt_num(self.rootfs.map(|(_, a)| a as f64)),
            )
            .build()
    }
}

struct Spotify {
    receiver: bool,
    confirmed: bool,
    supervisor: bool,
    connected: bool,
    active: bool,
    paused: bool,
    loading: bool,
    external: bool,
    error: bool,
    data: Value,
}

impl Spotify {
    fn parse(raw: &str) -> Result<Self, DeviceError> {
        let (processes, body) = raw
            .split_once("ANE_SPOTIFY_JSON\n")
            .or_else(|| {
                raw.strip_suffix("ANE_SPOTIFY_JSON")
                    .map(|prefix| (prefix, ""))
            })
            .ok_or(DeviceError::Invalid)?;
        let pid = |kind: &str| {
            processes.lines().find_map(|line| {
                let (name, number) = line.split_once(' ')?;
                if name != kind {
                    return None;
                }
                number.parse::<u64>().ok().filter(|p| *p > 0)
            })
        };
        let receiver_pid = pid("receiver");
        let supervisor_pid = pid("supervisor");
        let data = if body.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).map_err(|_| DeviceError::Invalid)?
        };
        if !data.is_null() && !data.is_object() {
            return Err(DeviceError::Invalid);
        }
        let flag = |name: &str| data[name].as_bool() == Some(true);
        let external = flag("airplay_active") || flag("youtube_active");
        let receiver = receiver_pid.is_some() && receiver_pid != supervisor_pid;
        let confirmed = receiver && receiver_pid == data["receiver_pid"].as_u64();
        Ok(Self {
            receiver,
            confirmed,
            supervisor: supervisor_pid.is_some() && supervisor_pid != receiver_pid,
            connected: confirmed && flag("connected"),
            active: confirmed && flag("active") && !external,
            paused: flag("paused"),
            loading: confirmed && flag("loading") && !external,
            external,
            error: confirmed
                && (flag("retry_required")
                    || data["error"].as_str().is_some_and(|s| !s.is_empty())),
            data,
        })
    }

    fn can_control(&self) -> bool {
        self.connected && !self.external && !self.error
    }

    fn json(&self, enabled: bool) -> Json {
        let track = self.connected && self.active;
        let string = |name: &str| {
            track
                .then(|| self.data[name].as_str().map(|s| sanitize(s, 220)))
                .flatten()
                .filter(|s| !s.is_empty())
        };
        let duration = track
            .then(|| self.data["duration_ms"].as_u64())
            .flatten()
            .filter(|n| *n > 0 && *n <= u32::MAX as u64);
        let position = duration
            .zip(self.data["position_ms"].as_u64())
            .map(|(d, p)| p.min(d) as f64);
        let playback = if self.external {
            "external"
        } else if !self.connected {
            "idle"
        } else if self.loading {
            "loading"
        } else if !self.active {
            "idle"
        } else if self.paused {
            "paused"
        } else {
            "playing"
        };
        Json::obj()
            .field("state", Json::str("ok"))
            .field("checked_at_ms", Json::Num(now_ms()))
            .field("receiver", Json::Bool(self.receiver))
            .field("supervisor", Json::Bool(self.supervisor))
            .field("connected", Json::Bool(self.connected))
            .field("service_error", Json::Bool(self.error))
            .field("playback", Json::str(playback))
            .field("controls_enabled", Json::Bool(enabled))
            .field("can_control", Json::Bool(enabled && self.can_control()))
            .field("has_session", Json::Bool(self.active))
            .field("title", Json::opt_str(string("title")))
            .field("artist", Json::opt_str(string("artist")))
            .field("album", Json::opt_str(string("album")))
            .field("duration_ms", Json::opt_num(duration.map(|n| n as f64)))
            .field("position_ms", Json::opt_num(position))
            .field(
                "volume",
                Json::opt_num(
                    self.connected
                        .then(|| self.data["volume"].as_u64())
                        .flatten()
                        .filter(|n| *n <= 100)
                        .map(|n| n as f64),
                ),
            )
            .build()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_use_real_counters_and_leave_missing_values_empty() {
        let previous = Cpu::parse("CPU cpu 100 0 0 100 0 0 0 0 500").unwrap();
        let sample = Metrics::parse("CPU cpu 110 0 0 130 0 0 0 0 900\nMemTotal: 1000 kB\nMemAvailable: 400 kB\nSTORAGE 2000 500\nUPTIME 523.5 2.0\n");
        let usage = sample.cpu.unwrap().usage_since(previous);
        assert_eq!(usage, Some(25.0));
        assert!(sample
            .json(usage)
            .render()
            .contains(r#""ram_used_bytes":614400"#));
        assert!(Metrics::parse("MemTotal: 100 kB")
            .json(None)
            .render()
            .contains(r#""ram_used_bytes":null"#));
        assert_eq!(previous.usage_since(sample.cpu.unwrap()), None);
    }

    #[test]
    fn temperature_is_reported_only_from_a_plausible_sensor() {
        let parsed =
            Metrics::parse("TEMP 41000 battery\nTEMP 55000 soc_thermal\nTEMP 30000 board\n");
        assert_eq!(
            parsed.temperature,
            Some(Temperature {
                celsius: 55.0,
                sensor: "soc_thermal".into()
            })
        );
        assert!(parsed
            .json(None)
            .render()
            .contains(r#""temperature_c":55,"temperature_sensor":"soc_thermal""#));
        // First valid zone wins when none is SoC/CPU; degree-scaled drivers are accepted.
        assert_eq!(
            Metrics::parse("TEMP 47 board\nTEMP 39000 other")
                .temperature
                .unwrap()
                .celsius,
            47.0
        );
        // Missing, garbage, out-of-range and hostile sensor names never become telemetry.
        for raw in [
            "",
            "TEMP\n",
            "TEMP abc soc",
            "TEMP 900000 soc",
            "TEMP -99000 cpu",
        ] {
            assert!(
                Metrics::parse(raw)
                    .json(None)
                    .render()
                    .contains(r#""temperature_c":null"#),
                "{raw}"
            );
        }
        assert_eq!(
            Metrics::parse("TEMP 50500 <script>cpu\"x")
                .temperature
                .unwrap()
                .sensor,
            "scriptcpux"
        );
    }

    #[test]
    fn spotify_requires_a_matching_process_and_omits_external_metadata() {
        let data = r#"{"receiver_pid":42,"connected":true,"active":true,"title":"One","artist":"Artist","duration_ms":100,"position_ms":120,"volume":32}"#;
        let raw = format!("receiver 42\nsupervisor 43\nANE_SPOTIFY_JSON\n{data}");
        let status = Spotify::parse(&raw).unwrap();
        assert!(status.can_control());
        assert!(status.json(true).render().contains(r#""position_ms":100"#));
        let stale = Spotify::parse(&raw.replace("receiver 42", "receiver 41")).unwrap();
        assert!(!stale.can_control());
        assert!(stale.json(true).render().contains(r#""title":null"#));
        let external = raw.replace("\"active\":true", "\"active\":true,\"airplay_active\":true");
        assert!(Spotify::parse(&external)
            .unwrap()
            .json(true)
            .render()
            .contains(r#""playback":"external""#));
    }

    #[test]
    fn scoped_rgb_distinguishes_confirmed_spotiya_idle_from_a_service_error() {
        let raw = |changes: &[(&str, Value)]| {
            let mut status = serde_json::json!({
                "receiver_pid": 42, "connected": true,
                "active": false, "paused": false, "loading": false,
                "retry_required": false, "airplay_active": false, "youtube_active": false,
                "error": "service diagnostic"
            });
            for (key, value) in changes {
                status[*key] = value.clone();
            }
            format!("receiver 42\nsupervisor 43\nANE_SPOTIFY_JSON\n{status}")
        };
        let config = Config::default();
        let idle = raw(&[]);
        let device = Device::with_transport(move |_, command| {
            assert!(command.contains("spotiya --status"));
            Ok(idle.clone())
        });
        assert!(device.ring_idle(&config).unwrap());
        let status = device.spotify(&config).render();
        assert!(status.contains(r#""service_error":true"#));
        assert!(status.contains(r#""playback":"idle""#));
        for (key, value) in [
            ("active", Value::Bool(true)),
            ("active", Value::Null),
            ("loading", Value::Bool(true)),
            ("loading", Value::Null),
            ("airplay_active", Value::Bool(true)),
            ("youtube_active", Value::Bool(true)),
            ("youtube_active", Value::Null),
            ("retry_required", Value::Bool(true)),
            ("retry_required", Value::Null),
            ("connected", Value::Bool(false)),
            ("receiver_pid", Value::from(41)),
        ] {
            let snapshot = raw(&[(key, value)]);
            let device = Device::with_transport(move |_, _| Ok(snapshot.clone()));
            assert!(!device.ring_idle(&config).unwrap(), "{key}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn published_pid_files_work_without_trailing_newlines() {
        use std::{
            fs,
            os::unix::fs::{symlink, PermissionsExt},
            process::Command,
        };
        let path = std::env::temp_dir().join(format!("ane-test-spotiya-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let path_text = path.to_str().unwrap();
        let executable = path.join("spotiya");
        fs::write(&executable, "#!/bin/sh\nprintf '%s\\n' '{\"receiver_pid\":42,\"active\":true,\"connected\":true}'\n").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        for (name, pid) in [
            ("spotify-connect.pid", "42"),
            ("spotiya-supervisor.pid", "43"),
        ] {
            fs::write(path.join(name), pid).unwrap();
            fs::create_dir(path.join(pid)).unwrap();
            symlink(&executable, path.join(pid).join("exe")).unwrap();
        }
        let script = SPOTIFY_STATUS
            .replace("/data/opt/spotify-connect", path_text)
            .replace("/run/", &format!("{path_text}/"))
            .replace("/proc/", &format!("{path_text}/"));
        let result = Command::new("sh").args(["-c", &script]).output().unwrap();
        fs::remove_dir_all(&path).unwrap();
        assert!(result.status.success());
        let status = Spotify::parse(std::str::from_utf8(&result.stdout).unwrap()).unwrap();
        assert!(status.receiver && status.supervisor && status.connected);
    }

    #[cfg(unix)]
    #[test]
    fn metrics_script_reads_thermal_zones_and_tolerates_none() {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("ane-test-thermal-{}", std::process::id()));
        let run = |dir: &std::path::Path| {
            let script = METRICS.replace("/sys/class/thermal", dir.to_str().unwrap());
            let out = Command::new("sh").args(["-c", &script]).output().unwrap();
            assert!(out.status.success());
            Metrics::parse(std::str::from_utf8(&out.stdout).unwrap()).temperature
        };
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::create_dir_all(root.join("zones/thermal_zone0")).unwrap();
        fs::write(root.join("zones/thermal_zone0/type"), "soc_thermal\n").unwrap();
        fs::write(root.join("zones/thermal_zone0/temp"), "55000\n").unwrap();
        let none = run(&root.join("empty"));
        let soc = run(&root.join("zones"));
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(none, None);
        assert_eq!(
            soc,
            Some(Temperature {
                celsius: 55.0,
                sensor: "soc_thermal".into()
            })
        );
    }

    #[test]
    fn info_keeps_only_validated_identity_fields() {
        let raw = "HOSTNAME yandex-mini2-KAVK\nKERNEL 4.9.68\nARCH aarch64\nMODEL Yandex Station Mini 2 \n\
                   SOC amlogic, axg\nOS Buildroot 2020.02.1\nFIRMWARE 3.21\nCORES 4\nMAXFREQ 1200000\n\
                   SHELL BusyBox v1.31.1\nPACKAGES 51\nPROCESSES 228\nIP 192.168.1.50/24\nROOTFS 66400 11728\n";
        let info = Info::parse(raw).unwrap();
        assert_eq!(info.model.as_deref(), Some("Yandex Station Mini 2"));
        assert_eq!(
            (info.cores, info.max_mhz, info.packages),
            (Some(4), Some(1200), Some(51))
        );
        assert_eq!(info.ip, Some(std::net::Ipv4Addr::new(192, 168, 1, 50)));
        let json = info.json().render();
        assert!(
            json.contains(r#""hostname":"yandex-mini2-KAVK""#)
                && json.contains(r#""rootfs_available_bytes":12009472"#)
        );

        // Empty probes (missing files) and hostile values never become facts.
        let odd = Info::parse("HOSTNAME a b;rm\nCORES 0\nMAXFREQ \nIP not-an-ip\nPACKAGES \nROOTFS 10 20\nKERNEL 4.9\u{202E}x\n").unwrap();
        assert_eq!(
            (
                odd.hostname,
                odd.cores,
                odd.max_mhz,
                odd.ip,
                odd.packages,
                odd.rootfs
            ),
            (None, None, None, None, None, None)
        );
        assert_eq!(odd.kernel.as_deref(), Some("4.9x"));
        assert_eq!(Info::parse("HOSTNAME \nKERNEL \n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn info_script_is_valid_shell_and_tolerates_missing_files() {
        // Run against the host: paths that do not exist must yield empty values, not a failure.
        let out = std::process::Command::new("sh")
            .args(["-c", INFO])
            .output()
            .unwrap();
        assert!(out.status.success());
        let text = String::from_utf8(out.stdout).unwrap();
        for key in ["HOSTNAME", "KERNEL", "MODEL", "FIRMWARE", "PACKAGES", "IP"] {
            assert!(
                text.lines().any(|l| l.starts_with(key)),
                "{key} missing:\n{text}"
            );
        }
    }

    #[test]
    fn legacy_shell_requires_a_success_marker() {
        assert_eq!(
            parse_shell_output(b"OK\r\n\r\nANE_EXIT:0\r\n").unwrap(),
            "OK"
        );
        assert_eq!(
            parse_shell_output(b"OK\nANE_EXIT:1\n"),
            Err(DeviceError::Failed)
        );
        assert_eq!(parse_shell_output(b"OK\n"), Err(DeviceError::Failed));
    }
}
