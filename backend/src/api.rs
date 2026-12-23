//! Existing status endpoints and shared application state.

use crate::clock::Clock;
use crate::config::Config;
use crate::device::Device;
use crate::json::Json;
use crate::probe::{probe_all, ProbeState, ServiceKind, ServiceResult};
use crate::rgb::Rgb;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SCHEMA: f64 = 1.0;
const CACHE_TTL: Duration = Duration::from_secs(3);
const MIN_REFRESH: Duration = Duration::from_millis(1000);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapStatus {
    /// Works now, read-only, verified by a live probe.
    Available,
    /// Should work read-only, but the probe failed right now.
    Unavailable,
    /// Needs a verified API + explicit owner approval before implementation.
    Locked,
    /// Roadmap item, not started.
    Planned,
}

impl CapStatus {
    fn id(self) -> &'static str {
        match self {
            CapStatus::Available => "available",
            CapStatus::Unavailable => "unavailable",
            CapStatus::Locked => "locked",
            CapStatus::Planned => "planned",
        }
    }
}

pub struct AppState {
    pub config: Config,
    pub config_file_found: bool,
    cache: Mutex<Option<(Instant, Json)>>,
    pub device: Device,
    pub clock: Clock,
    pub rgb: Rgb,
}

impl AppState {
    pub fn new(config: Config, config_file_found: bool) -> AppState {
        AppState { config, config_file_found, cache: Mutex::new(None), device: Device::default(), clock: Clock::default(), rgb: Rgb::default() }
    }
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

pub fn health(state: &AppState) -> Json {
    Json::obj()
        .field("ok", Json::Bool(true))
        .field("name", Json::str("Alice Nexus Edition backend"))
        .field("version", Json::str(VERSION))
        .field("read_only", Json::Bool(!state.config.spotify_controls_enabled() && !state.config.clock_writes_enabled() && !state.config.rgb_writes_enabled()))
        .field("device_configured", Json::Bool(state.config.device_host.is_some()))
        .build()
}

pub fn overall(services: &[ServiceResult]) -> &'static str {
    let up = services.iter().filter(|s| s.state == ProbeState::Reachable).count();
    match (up, services.len()) {
        (_, 0) => "unknown",
        (0, _) => "offline",
        (u, n) if u == n => "online",
        _ => "partial",
    }
}

fn cap(id: &str, title: &str, status: CapStatus, note: &str) -> Json {
    Json::obj()
        .field("id", Json::str(id))
        .field("title", Json::str(title))
        .field("status", Json::str(status.id()))
        .field("note", Json::str(note))
        .build()
}

pub fn capabilities(configured: bool, services: &[ServiceResult], clock_writes: bool, rgb_writes: bool) -> Json {
    let reachable = |k: ServiceKind| services.iter().any(|s| s.kind == k && s.state == ProbeState::Reachable);
    let luna_http = services
        .iter()
        .any(|s| s.kind == ServiceKind::Luna && s.state == ProbeState::Reachable && s.detail.as_deref().is_some_and(|d| d.contains("HTTP ")));
    // The probe itself works whenever a host is configured; whether the
    // device answered is reported separately in `device.overall`.
    let probe_status = if configured { CapStatus::Available } else { CapStatus::Unavailable };
    Json::Arr(vec![
        cap("network_probe", "Проверка доступности сервисов", probe_status,
            "TCP-подключение к ADB, чтение баннера SSH и GET / к Luna. Ничего не изменяет."),
        cap("luna_detect", "Обнаружение Luna Web", if luna_http { CapStatus::Available } else { CapStatus::Unavailable },
            "Только обнаружение страницы. API Luna ещё не задокументирован в проекте — запросы к нему не отправляются."),
        cap("ssh_detect", "Обнаружение Dropbear SSH", if reachable(ServiceKind::Ssh) { CapStatus::Available } else { CapStatus::Unavailable },
            "Читается только баннер сервера. Аутентификация не выполняется, ключи не используются."),
        cap("device_info", "Модель и прошивка", CapStatus::Locked,
            "Нужен проверенный read-only канал (ADB getprop или документированный endpoint Luna)."),
        if rgb_writes {
            cap("rgb_write", "RGB Studio — запись подсветки", CapStatus::Available,
                "Цвет и яркость шести позиций кольца через каналы sysfs, с возвратом. Включено владельцем (ANE_RGB_WRITES=1).")
        } else {
            cap("rgb_write", "RGB Studio — запись подсветки", CapStatus::Locked,
                "Интерфейс найден (18 каналов sysfs mini2:*:ring1–6, чтение работает). Запись включает владелец: ANE_RGB_WRITES=1.")
        },
        if clock_writes {
            cap("clock_write", "Clock Studio — запись на дисплей", CapStatus::Available,
                "Текст, яркость и возврат штатных часов через сегменты sysfs. Включено владельцем (ANE_CLOCK_WRITES=1).")
        } else {
            cap("clock_write", "Clock Studio — запись на дисплей", CapStatus::Locked,
                "Интерфейс найден (сегменты sysfs mini2:white:clock*). Запись включает владелец: ANE_CLOCK_WRITES=1.")
        },
        cap("audio_control", "Управление другими источниками звука", CapStatus::Locked,
            "Управление Spotiya доступно отдельно в разделе Spotify."),
        cap("addon_manager", "Менеджер дополнений (YAM/Entware)", CapStatus::Locked,
            "Установка пакетов запрещена до отдельного этапа и одобрения."),
        cap("custom_voice", "Собственный голос ассистента", CapStatus::Planned,
            "Дорожная карта: исследование замены голоса (в стиле JARVIS)."),
    ])
}

fn ports(c: &Config) -> [(ServiceKind, u16); 3] {
    [(ServiceKind::Adb, c.adb_port), (ServiceKind::Ssh, c.ssh_port), (ServiceKind::Luna, c.luna_port)]
}

fn backend_block(state: &AppState) -> Json {
    Json::obj()
        .field("version", Json::str(VERSION))
        .field("bind", Json::str(state.config.bind.to_string()))
        .field("read_only", Json::Bool(!state.config.spotify_controls_enabled() && !state.config.clock_writes_enabled() && !state.config.rgb_writes_enabled()))
        .field("config_file_found", Json::Bool(state.config_file_found))
        .field("probe_timeout_ms", Json::Num(state.config.probe_timeout_ms as f64))
        .build()
}

pub fn live_status(state: &AppState, force_refresh: bool) -> Json {
    let mut cache = state.cache.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, json)) = cache.as_ref() {
        let age = at.elapsed();
        if age < CACHE_TTL && (!force_refresh || age < MIN_REFRESH) {
            return json.clone();
        }
    }
    let json = build_live_status(state);
    *cache = Some((Instant::now(), json.clone()));
    json
}

fn build_live_status(state: &AppState) -> Json {
    let c = &state.config;
    let (mode, services) = match &c.device_host {
        None => ("unconfigured", Vec::new()),
        Some(host) => ("live", probe_all(host, &ports(c), Duration::from_millis(c.probe_timeout_ms))),
    };
    Json::obj()
        .field("schema", Json::Num(SCHEMA))
        .field("mode", Json::str(mode))
        .field("synthetic", Json::Bool(false))
        .field("checked_at_ms", Json::Num(now_ms()))
        .field("backend", backend_block(state))
        .field(
            "device",
            Json::obj()
                .field("host", Json::opt_str(c.device_host.clone()))
                .field("configured", Json::Bool(c.device_host.is_some()))
                .field("overall", Json::str(overall(&services)))
                .build(),
        )
        .field("services", Json::Arr(services.iter().map(ServiceResult::to_json).collect()))
        .field("capabilities", capabilities(c.device_host.is_some(), &services, c.clock_writes_enabled(), c.rgb_writes_enabled()))
        .build()
}

/// Synthetic payload for demo mode. Flagged `synthetic: true` and
/// `mode: "demo"`; the host is an RFC 2606 `.invalid` name so it can never be
/// confused with a real device.
pub fn demo_status(state: &AppState) -> Json {
    let fake = |kind, port, ms: f64, detail: &str| ServiceResult {
        kind,
        port,
        state: ProbeState::Reachable,
        latency_ms: Some(ms),
        detail: Some(format!("[ДЕМО] {detail}")),
    };
    let services = vec![
        fake(ServiceKind::Adb, 5555, 3.1, "порт открыт"),
        fake(ServiceKind::Ssh, 2222, 4.7, "SSH-2.0-demo"),
        fake(ServiceKind::Luna, 8100, 12.4, "HTTP 200"),
    ];
    Json::obj()
        .field("schema", Json::Num(SCHEMA))
        .field("mode", Json::str("demo"))
        .field("synthetic", Json::Bool(true))
        .field("checked_at_ms", Json::Num(now_ms()))
        .field("backend", backend_block(state))
        .field(
            "device",
            Json::obj()
                .field("host", Json::str("demo-station.invalid"))
                .field("configured", Json::Bool(true))
                .field("overall", Json::str("online"))
                .build(),
        )
        .field("services", Json::Arr(services.iter().map(ServiceResult::to_json).collect()))
        .field("capabilities", capabilities(true, &services, false, false))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn svc(kind: ServiceKind, state: ProbeState) -> ServiceResult {
        ServiceResult { kind, port: 1, state, latency_ms: None, detail: None }
    }

    #[test]
    fn overall_state_is_derived_from_probes() {
        assert_eq!(overall(&[]), "unknown");
        assert_eq!(overall(&[svc(ServiceKind::Adb, ProbeState::Timeout)]), "offline");
        assert_eq!(
            overall(&[svc(ServiceKind::Adb, ProbeState::Reachable), svc(ServiceKind::Ssh, ProbeState::Refused)]),
            "partial"
        );
        assert_eq!(overall(&[svc(ServiceKind::Adb, ProbeState::Reachable)]), "online");
    }

    #[test]
    fn write_capabilities_are_never_available() {
        let all_up = vec![
            svc(ServiceKind::Adb, ProbeState::Reachable),
            svc(ServiceKind::Ssh, ProbeState::Reachable),
            svc(ServiceKind::Luna, ProbeState::Reachable),
        ];
        let rendered = capabilities(true, &all_up, false, false).render();
        for id in ["rgb_write", "clock_write", "audio_control", "addon_manager"] {
            let needle = format!(r#""id":"{id}","#);
            let pos = rendered.find(&needle).expect(id);
            assert!(rendered[pos..].split('}').next().unwrap().contains(r#""status":"locked""#), "{id}");
        }
    }

    #[test]
    fn unconfigured_status_has_no_services_and_is_not_synthetic() {
        let st = AppState::new(Config::default(), false);
        let out = live_status(&st, false).render();
        assert!(out.contains(r#""mode":"unconfigured""#));
        assert!(out.contains(r#""synthetic":false"#));
        assert!(out.contains(r#""services":[]"#));
    }

    #[test]
    fn demo_status_is_flagged_synthetic() {
        let st = AppState::new(Config::default(), false);
        let out = demo_status(&st).render();
        assert!(out.contains(r#""mode":"demo""#));
        assert!(out.contains(r#""synthetic":true"#));
        assert!(out.contains("demo-station.invalid"));
        // Demo must look like a fully-detected device, otherwise the demo misleads.
        assert!(out.contains(r#""id":"luna_detect","title":"Обнаружение Luna Web","status":"available""#));
    }
}
