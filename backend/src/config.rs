//! Configuration: defaults < `ane.local.conf` (key=value) < environment.
//!
//! ANE-00 stores NO credentials. The config only says where the speaker is
//! and which ports to look at. `ane.local.conf` is git-ignored anyway.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub bind: SocketAddr,
    pub allow_lan: bool,
    pub spotify_controls: bool,
    /// Owner opt-in for writes to the clock display (ANE_CLOCK_WRITES=1).
    pub clock_writes: bool,
    /// Owner opt-in for writes to the light ring (ANE_RGB_WRITES=1). Off by default.
    pub rgb_writes: bool,
    pub device_host: Option<String>,
    pub adb_port: u16,
    pub ssh_port: u16,
    pub luna_port: u16,
    pub probe_timeout_ms: u64,
    pub static_dir: PathBuf,
}

#[derive(Debug, PartialEq)]
pub enum ConfigError {
    InvalidValue { key: String, value: String, reason: &'static str },
    NonLoopbackBind(SocketAddr),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConfigError::InvalidValue { key, value, reason } => {
                write!(f, "invalid value for {key}: {value:?} ({reason})")
            }
            ConfigError::NonLoopbackBind(addr) => write!(
                f,
                "refusing to bind to non-loopback address {addr}; \
                 set ANE_ALLOW_LAN=1 only if you understand the risk"
            ),
        }
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            bind: "127.0.0.1:8787".parse().unwrap(),
            allow_lan: false,
            spotify_controls: false,
            clock_writes: false,
            rgb_writes: false,
            device_host: None,
            adb_port: 5555,
            ssh_port: 2222,
            luna_port: 8100,
            probe_timeout_ms: 900,
            static_dir: PathBuf::from("../frontend/dist"),
        }
    }
}

/// Parse simple `KEY=value` lines. `#` starts a comment. Quotes are stripped.
pub fn parse_kv(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let v = v.trim().trim_matches('"').trim_matches('\'');
            map.insert(k.trim().to_ascii_uppercase(), v.to_string());
        }
    }
    map
}

/// Hostname / IPv4 / IPv6 literal. Rejects anything that could smuggle a
/// path, credentials (`user@`), a scheme or whitespace.
pub fn is_valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

fn parse_port(key: &str, v: &str) -> Result<u16, ConfigError> {
    v.parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or(ConfigError::InvalidValue {
            key: key.into(),
            value: v.into(),
            reason: "expected port 1-65535",
        })
}

impl Config {
    pub fn spotify_controls_enabled(&self) -> bool {
        self.spotify_controls && self.bind.ip().is_loopback() && !self.allow_lan && self.device_host.is_some()
    }

    /// Same rule as Spotify: explicit flag, loopback-only panel, configured device.
    pub fn clock_writes_enabled(&self) -> bool {
        self.clock_writes && self.bind.ip().is_loopback() && !self.allow_lan && self.device_host.is_some()
    }

    /// Same rule as the clock: explicit flag, loopback-only panel, configured device.
    pub fn rgb_writes_enabled(&self) -> bool {
        self.rgb_writes && self.bind.ip().is_loopback() && !self.allow_lan && self.device_host.is_some()
    }

    /// Build config from an explicit map (file values overlaid by env values).
    pub fn from_map(map: &HashMap<String, String>) -> Result<Config, ConfigError> {
        let mut c = Config::default();
        for (key, value) in map {
            let v = value.trim();
            match key.as_str() {
                "ANE_BIND" => {
                    c.bind = v.parse().map_err(|_| ConfigError::InvalidValue {
                        key: key.clone(),
                        value: v.into(),
                        reason: "expected ip:port",
                    })?
                }
                "ANE_ALLOW_LAN" => c.allow_lan = matches!(v, "1" | "true" | "yes"),
                "ANE_SPOTIFY_CONTROLS" => c.spotify_controls = v == "1",
                "ANE_CLOCK_WRITES" => c.clock_writes = v == "1",
                "ANE_RGB_WRITES" => c.rgb_writes = v == "1",
                "ANE_DEVICE_HOST" => {
                    if v.is_empty() {
                        c.device_host = None;
                    } else if is_valid_host(v) {
                        c.device_host = Some(v.to_string());
                    } else {
                        return Err(ConfigError::InvalidValue {
                            key: key.clone(),
                            value: v.into(),
                            reason: "expected bare hostname or IP (no scheme, port, user)",
                        });
                    }
                }
                "ANE_ADB_PORT" => c.adb_port = parse_port(key, v)?,
                "ANE_SSH_PORT" => c.ssh_port = parse_port(key, v)?,
                "ANE_LUNA_PORT" => c.luna_port = parse_port(key, v)?,
                "ANE_PROBE_TIMEOUT_MS" => {
                    c.probe_timeout_ms = v
                        .parse::<u64>()
                        .ok()
                        .filter(|t| (100..=10_000).contains(t))
                        .ok_or(ConfigError::InvalidValue {
                            key: key.clone(),
                            value: v.into(),
                            reason: "expected 100..10000",
                        })?
                }
                "ANE_STATIC_DIR" => c.static_dir = PathBuf::from(v),
                _ => {} // unknown keys are ignored on purpose
            }
        }
        if !c.bind.ip().is_loopback() && !c.allow_lan {
            return Err(ConfigError::NonLoopbackBind(c.bind));
        }
        Ok(c)
    }

    /// Load from `ANE_CONFIG` path (or `./ane.local.conf`, `../ane.local.conf`)
    /// and the process environment. Environment wins.
    pub fn load() -> Result<(Config, Option<PathBuf>), ConfigError> {
        let mut map = HashMap::new();
        let candidates: Vec<PathBuf> = match std::env::var("ANE_CONFIG") {
            Ok(p) => vec![PathBuf::from(p)],
            Err(_) => vec![
                PathBuf::from("ane.local.conf"),
                PathBuf::from("../ane.local.conf"),
            ],
        };
        let mut used = None;
        for path in candidates {
            if let Ok(text) = std::fs::read_to_string(&path) {
                map.extend(parse_kv(&text));
                used = Some(path);
                break;
            }
        }
        for (k, v) in std::env::vars() {
            if k.starts_with("ANE_") && k != "ANE_CONFIG" {
                map.insert(k, v);
            }
        }
        Ok((Config::from_map(&map)?, used))
    }

    pub fn static_dir(&self) -> &Path {
        &self.static_dir
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn defaults_are_loopback_and_unconfigured() {
        let c = Config::from_map(&HashMap::new()).unwrap();
        assert!(c.bind.ip().is_loopback());
        assert_eq!(c.device_host, None);
        assert_eq!((c.adb_port, c.ssh_port, c.luna_port), (5555, 2222, 8100));
    }

    #[test]
    fn parses_kv_file_with_comments_and_quotes() {
        let m = parse_kv("# comment\nane_device_host = \"192.168.1.50\"\n\nANE_LUNA_PORT=8100\n");
        assert_eq!(m.get("ANE_DEVICE_HOST").unwrap(), "192.168.1.50");
        let c = Config::from_map(&m).unwrap();
        assert_eq!(c.device_host.as_deref(), Some("192.168.1.50"));
    }

    #[test]
    fn rejects_non_loopback_bind_without_opt_in() {
        let err = Config::from_map(&map(&[("ANE_BIND", "0.0.0.0:8787")])).unwrap_err();
        assert!(matches!(err, ConfigError::NonLoopbackBind(_)));
        let ok = Config::from_map(&map(&[("ANE_BIND", "0.0.0.0:8787"), ("ANE_ALLOW_LAN", "1")]));
        assert!(ok.is_ok());
    }

    #[test]
    fn rejects_hosts_with_schemes_users_or_paths() {
        for bad in ["http://x", "root@10.0.0.2", "10.0.0.2/a", "a b", "-x.lan", "", "x..y"] {
            assert!(!is_valid_host(bad), "{bad} should be rejected");
        }
        for good in ["192.168.0.10", "yandex-mini.lan", "::1", "station"] {
            assert!(is_valid_host(good), "{good} should be accepted");
        }
        assert!(Config::from_map(&map(&[("ANE_DEVICE_HOST", "root@1.2.3.4")])).is_err());
    }

    #[test]
    fn rejects_bad_ports_and_timeouts() {
        assert!(Config::from_map(&map(&[("ANE_ADB_PORT", "0")])).is_err());
        assert!(Config::from_map(&map(&[("ANE_SSH_PORT", "70000")])).is_err());
        assert!(Config::from_map(&map(&[("ANE_PROBE_TIMEOUT_MS", "5")])).is_err());
    }
}
