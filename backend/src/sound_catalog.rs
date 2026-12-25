//! Allowlisted, read-only catalog. Browser URLs carry IDs found in a scan, never device paths.
use crate::{
    audio::{AudioError, Format},
    audio_library::unhex,
    config::Config,
    device::{
        adb_read, adb_shell_limited, adb_shell_request, shell_output_body, DeviceError,
        ADB_REQUEST_LIMIT,
    },
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const DATA: &str = "/data/quasar/data/sounds";
const SYSTEM: &str = "/system/vendor/quasar/sounds";
const PREVIEW_LIMIT: u64 = 8 * 1024 * 1024;
const SCAN_LIMIT: usize = 4 * 1024 * 1024;
const SCAN_TIMEOUT: Duration = Duration::from_secs(45);
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(12);
const PREVIEW_TTL: Duration = Duration::from_secs(20);
const PATH_LIMIT: usize = 4095;
const PREVIEW_MARKER: &str = "ANE_SOUND";

// Allow mount aliases, including Android's /system/vendor compatibility path.
// Reject further redirection under the mount before looking at any file.
const RESOLVE_ROOT: &str = r#"
resolve_root() {
    base=$1
    tail=${base#/}
    mount=$(readlink -f "/${tail%%/*}") || return 1
    root="${mount%/}/${tail#*/}"
    resolved=$(readlink -f "$base") || return 1
    if [ "$resolved" != "$root" ]; then
        [ "$base" = /system/vendor/quasar/sounds ] || return 1
        vendor=$(readlink -f /vendor) || return 1
        [ "$resolved" = "${vendor%/}/quasar/sounds" ] || return 1
        root=$resolved
    fi
    printf "%s" "$root"
}
"#;

const SCAN: &str = r#"
for tag in data system; do
    case "$tag" in
        data) base=/data/quasar/data/sounds ;;
        system) base=/system/vendor/quasar/sounds ;;
    esac
    if [ ! -e "$base" ] && [ ! -L "$base" ]; then
        printf 'ROOT\t%s\tmissing\n' "$tag"
        continue
    fi
    if [ ! -d "$base" ] || [ ! -r "$base" ] || [ ! -x "$base" ] || [ -L "$base" ]; then
        printf 'ROOT\t%s\tunreadable\n' "$tag"
        continue
    fi
    root=$(resolve_root "$base") || { printf 'ROOT\t%s\tunreadable\n' "$tag"; continue; }
    if find "$root" \( -type f -o -type l \) -exec sh -c '
        tag=$1
        root=$2
        shift 2
        for path do
            relative=${path#"$root"/}
            name=$(printf "%s" "$relative" | od -An -v -tx1 | tr -d " \n")
            if [ -L "$path" ] || [ "$(readlink -f "$path")" != "$path" ]; then
                printf "SKIP\t%s\tlink\t%s\n" "$tag" "$name"
                continue
            fi
            if ! (
                [ -f "$path" ] && [ -r "$path" ] || exit 1
                exec 3< "$path" || exit 1
                [ "$(readlink /proc/self/fd/3)" = "$path" ] || exit 1
                [ -f /proc/self/fd/3 ] || exit 1
                # Reopen the verified descriptor for counting, leaving fd 3 at offset zero.
                size=$(wc -c < /proc/self/fd/3) || exit 1
                signature=$(od -An -v -tx1 -N320 <&3) || exit 1
                signature=$(printf "%s" "$signature" | tr -d " \n")
                printf "FILE\t%s\t%s\t%s\t%s\n" "$tag" "$size" "$signature" "$name"
            ); then
                printf "SKIP\t%s\tunreadable\t%s\n" "$tag" "$name"
            fi
        done
    ' sh "$tag" "$root" {} + 2>/dev/null; then
        printf 'ROOT\t%s\tok\n' "$tag"
    else
        printf 'ROOT\t%s\tpartial\n' "$tag"
    fi
done
for cfg in /data/quasar/data/quasar.cfg /system/vendor/quasar/quasar.cfg; do
    if [ -f "$cfg" ] && [ -r "$cfg" ] && [ ! -L "$cfg" ]; then
        if grep -qF 'activation_feedback_player' "$cfg" 2>/dev/null; then printf 'META\tactivation\n'; fi
        printf 'META\tchecked\n'
    fi
done
printf 'DONE\n'
"#;

#[derive(Clone)]
struct Sound {
    id: String,
    root: &'static str,
    relative: String,
    name: String,
    size: u64,
    format: Option<Format>,
}

fn root_for(tag: &str) -> Option<&'static str> {
    match tag {
        "data" => Some(DATA),
        "system" => Some(SYSTEM),
        _ => None,
    }
}

fn relative_path(raw: &str) -> Option<String> {
    let path = String::from_utf8(unhex(raw)?).ok()?;
    if path.len() > PATH_LIMIT
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".."))
    {
        return None;
    }
    Some(path)
}

fn scan_request() -> String {
    format!("{RESOLVE_ROOT}\n{SCAN}")
}

fn language(relative: &str) -> String {
    let dirs = relative.rsplit_once('/').map_or("", |(dirs, _)| dirs);
    let mut locale_directory = false;
    for (index, directory) in dirs.split('/').enumerate() {
        let code = directory.to_ascii_lowercase().replace('_', "-");
        if code == "common" {
            return code;
        }
        let mut parts = code.split('-');
        let primary = parts.next().unwrap_or_default();
        if !(2..=3).contains(&primary.len()) || !primary.bytes().all(|b| b.is_ascii_lowercase()) {
            locale_directory = matches!(
                code.as_str(),
                "locale" | "locales" | "lang" | "languages" | "i18n"
            );
            continue;
        }
        let suffix = parts.collect::<Vec<_>>();
        let is_script =
            |part: &str| part.len() == 4 && part.bytes().all(|b| b.is_ascii_lowercase());
        let is_region = |part: &str| {
            (part.len() == 2 && part.bytes().all(|b| b.is_ascii_lowercase()))
                || (part.len() == 3 && part.bytes().all(|b| b.is_ascii_digit()))
        };
        let language_tag = match suffix.as_slice() {
            [] => locale_directory || (index == 0 && primary.len() == 2),
            [part] => is_script(part) || is_region(part),
            [script, region] => is_script(script) && is_region(region),
            _ => false,
        };
        if language_tag {
            return code;
        }
        locale_directory = false;
    }
    "unknown".into()
}

// Documented Quasar filenames and unambiguous names observed in the catalog.
const KNOWN_NAMES: &[(&str, &str)] = &[
    ("spotter_start", "Начало прослушивания"),
    ("spotter_cancel", "Отмена прослушивания"),
    ("volume_sound", "Изменение громкости"),
    ("notification_sound", "Звук уведомления"),
    ("timer", "Таймер"),
    ("calls_fail", "Ошибка звонка"),
    ("calls_ringing_incoming", "Сигнал входящего звонка"),
    (
        "cannot_connect_to_the_wifi",
        "Не удалось подключиться к Wi-Fi",
    ),
    ("wrong_wifi_password", "Неверный пароль Wi-Fi"),
    ("bluetooth_turning_on", "Включение Bluetooth"),
    ("bluetooth_turning_off", "Выключение Bluetooth"),
];

fn describe(name: &str) -> (String, Vec<&'static str>) {
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let key = stem.to_lowercase().replace('-', "_");
    let words = key
        .split(|c: char| !c.is_alphanumeric())
        .collect::<Vec<_>>();
    let has = |terms: &[&str]| terms.iter().any(|term| words.contains(term));
    let feedback = key
        .strip_prefix("seam_activation_feedback_")
        .and_then(|number| number.parse::<u32>().ok());
    let readable = stem
        .split(|ch: char| matches!(ch, '_' | '-' | '.') || ch.is_whitespace())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let title = if let Some((_, title)) = KNOWN_NAMES.iter().find(|(known, _)| *known == key) {
        (*title).to_owned()
    } else if let Some(number) = feedback {
        format!("Сигнал активации {number}")
    } else {
        let mut chars = readable.chars();
        chars.next().map_or_else(
            || name.to_owned(),
            |first| format!("{}{}", first.to_uppercase(), chars.as_str()),
        )
    };

    let tags = [
        (
            "activation",
            feedback.is_some() || has(&["spotter", "activation", "wakeword", "listening"]),
        ),
        (
            "notifications",
            has(&[
                "notification",
                "notifications",
                "timer",
                "alarm",
                "reminder",
            ]),
        ),
        (
            "errors",
            has(&[
                "error", "errors", "fail", "failed", "failure", "wrong", "invalid", "warning",
                "cannot", "denied", "timeout",
            ]),
        ),
        ("calls", has(&["calls", "call"])),
        ("bluetooth", has(&["bluetooth"])),
        (
            "connectivity",
            has(&["wifi", "wlan", "network", "internet", "ssid"]) || key.contains("wi_fi"),
        ),
        (
            "setup",
            has(&[
                "setup",
                "onboarding",
                "configuration",
                "configure",
                "config",
                "pairing",
            ]),
        ),
        (
            "smart-home",
            has(&["iot", "smarthome"]) || key.contains("smart_home"),
        ),
        ("media", has(&["playback", "media", "volume", "music"])),
    ];
    let mut categories: Vec<_> = tags
        .into_iter()
        .filter_map(|(tag, matches)| matches.then_some(tag))
        .collect();
    if categories.is_empty() {
        categories.push("other");
    }
    (title, categories)
}

fn audio_extension(name: &str) -> Option<&'static str> {
    const EXTENSIONS: &[&str] = &[
        "opus", "ogg", "oga", "mp3", "wav", "flac", "aac", "m4a", "aiff", "wma", "amr",
    ];
    let (_, extension) = name.rsplit_once('.')?;
    EXTENSIONS
        .iter()
        .copied()
        .find(|ext| ext.eq_ignore_ascii_case(extension))
}

fn valid_id(id: &str) -> bool {
    id.split_once('-').is_some_and(|(tag, hex)| {
        root_for(tag).is_some()
            && (2..=PATH_LIMIT * 2).contains(&hex.len())
            && hex.len() & 1 == 0
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

impl Sound {
    fn previewable(&self) -> bool {
        self.format.is_some()
            && (1..=PREVIEW_LIMIT).contains(&self.size)
            && preview_request(self).len() <= ADB_REQUEST_LIMIT
    }
}

#[derive(Default)]
struct Scan {
    sounds: Vec<Sound>,
    roots: Vec<Value>,
    skipped: Vec<Value>,
    config_checked: bool,
    feedback: bool,
    ignored: usize,
}

impl Scan {
    fn parse(raw: &str) -> Result<Self, DeviceError> {
        if raw.lines().last() != Some("DONE") {
            return Err(DeviceError::Invalid);
        }
        let mut scan = Self::default();
        let mut seen_roots = HashSet::new();
        for line in raw.lines() {
            let fields: Vec<_> = line.split('\t').collect();
            match fields.as_slice() {
                ["ROOT", tag, state @ ("ok" | "missing" | "partial" | "unreadable")] => {
                    if let Some(path) = root_for(tag) {
                        if !seen_roots.insert(path) {
                            return Err(DeviceError::Invalid);
                        }
                        scan.roots.push(json!({"path": path, "state": state}));
                    }
                }
                ["META", "activation"] => scan.feedback = true,
                ["META", "checked"] => scan.config_checked = true,
                ["SKIP", tag, reason @ ("link" | "unreadable"), encoded] => {
                    scan.skipped.push(json!({"root": root_for(tag), "relative": relative_path(encoded), "reason": reason}));
                }
                ["FILE", tag, size, signature, encoded] => {
                    if let (Some(root), Some(relative), Ok(size)) =
                        (root_for(tag), relative_path(encoded), size.trim().parse())
                    {
                        let name = relative.rsplit('/').next().unwrap_or_default().to_string();
                        let detected = unhex(signature).and_then(|bytes| Format::detect(&bytes));
                        if detected.is_none() && audio_extension(&name).is_none() {
                            scan.ignored += 1;
                            continue;
                        }
                        scan.sounds.push(Sound {
                            id: format!("{tag}-{}", encoded.to_ascii_lowercase()),
                            root,
                            relative,
                            name,
                            size,
                            format: detected,
                        });
                    } else {
                        scan.skipped
                            .push(json!({"root": root_for(tag), "relative": relative_path(encoded), "reason": "invalid_record"}));
                    }
                }
                _ => (),
            }
        }
        if scan.roots.len() != 2 {
            return Err(DeviceError::Invalid);
        }
        scan.sounds
            .sort_by(|a, b| a.relative.cmp(&b.relative).then_with(|| a.root.cmp(b.root)));
        scan.sounds.dedup_by(|a, b| a.id == b.id);
        Ok(scan)
    }

    fn json(&self) -> Value {
        let mut names = HashMap::new();
        for sound in &self.sounds {
            *names.entry(sound.name.as_str()).or_insert(0usize) += 1;
        }
        let mut language_counts = BTreeMap::new();
        let entries: Vec<_> = self.sounds.iter().map(|sound| {
            let (title, categories) = describe(&sound.name);
            let language = language(&sound.relative);
            *language_counts.entry(language.clone()).or_insert(0) += 1;
            json!({"id":sound.id, "name": sound.name, "title": title, "categories": categories,
                "root": sound.root, "relative": sound.relative, "path": format!("{}/{}", sound.root, sound.relative),
                "language": language, "size": sound.size, "format": sound.format.map(Format::id),
                "extension": audio_extension(&sound.name), "duration_ms": null,
                "previewable": sound.previewable(), "duplicate": names[sound.name.as_str()] > 1})
        }).collect();
        let languages: Vec<_> = language_counts
            .into_iter()
            .map(|(code, count)| json!({"code":code, "count":count}))
            .collect();
        json!({"state":"ok", "sounds": entries, "total": entries.len(), "languages":languages,
            "roots":self.roots, "skipped":self.skipped, "ignored":self.ignored,
            "config_checked":self.config_checked, "activation_metadata":self.feedback})
    }
}

type Cached = (Instant, Result<Scan, DeviceError>);

struct Preview {
    scan_at: Instant,
    fetched_at: Instant,
    id: String,
    bytes: Arc<[u8]>,
}

#[derive(Default)]
pub(crate) struct Catalog {
    scan: Mutex<Option<Cached>>,
    media: Mutex<Option<Preview>>,
}

impl Catalog {
    pub fn list(&self, config: &Config, refresh: bool) -> Value {
        let mut cache = self.scan.lock().unwrap_or_else(|p| p.into_inner());
        let reuse = cache.as_ref().is_some_and(|(time, result)| {
            time.elapsed() < Duration::from_secs(if refresh || result.is_err() { 2 } else { 30 })
        });
        if !reuse {
            let result = adb_shell_limited(config, &scan_request(), SCAN_TIMEOUT, SCAN_LIMIT)
                .and_then(|raw| Scan::parse(&raw));
            *cache = Some((Instant::now(), result));
            *self.media.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }
        match &cache.as_ref().expect("cached catalog").1 {
            Ok(scan) => scan.json(),
            Err(error) => json!({"state": error.id(), "message": error.message(), "sounds":[]}),
        }
    }

    pub fn preview(&self, config: &Config, id: &str) -> Result<(Format, Arc<[u8]>), AudioError> {
        self.preview_with(id, |request, limit| {
            adb_read(config, request, PREVIEW_TIMEOUT, limit)
        })
    }

    fn preview_with(
        &self,
        id: &str,
        read: impl FnOnce(&str, usize) -> Result<Vec<u8>, DeviceError>,
    ) -> Result<(Format, Arc<[u8]>), AudioError> {
        if !valid_id(id) {
            return Err(AudioError::NotFound);
        }
        let (scan_at, sound) = {
            let cache = self.scan.lock().unwrap_or_else(|p| p.into_inner());
            let (scan_at, scan) = cache.as_ref().ok_or(AudioError::NotFound)?;
            let scan = scan.as_ref().map_err(|&error| preview_error(error))?;
            let sound = scan
                .sounds
                .iter()
                .find(|sound| sound.id == id && sound.previewable())
                .cloned()
                .ok_or(AudioError::NotFound)?;
            (*scan_at, sound)
        };
        let format = sound.format.ok_or(AudioError::NotFound)?;

        // Browsers often request several byte ranges. Retain only the most recent
        // file in memory, and serialize misses so they cannot flood the ADB server.
        let mut cache = self.media.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = cache.as_ref().filter(|entry| {
            entry.scan_at == scan_at && entry.id == id && entry.fetched_at.elapsed() < PREVIEW_TTL
        }) {
            return Ok((format, entry.bytes.clone()));
        }
        *cache = None;
        let length = sound.size as usize;
        // Allow two hex digits and spacing per byte, plus the marker and exit status.
        let response = read(&preview_request(&sound), 4 * length + 64).map_err(preview_error)?;
        let bytes = decode_preview(shell_output_body(&response).map_err(preview_error)?, length)?;
        if Format::detect(&bytes) != Some(format) {
            return Err(AudioError::Invalid);
        }
        let bytes: Arc<[u8]> = bytes.into();
        *cache = Some(Preview {
            scan_at,
            fetched_at: Instant::now(),
            id: id.to_owned(),
            bytes: bytes.clone(),
        });
        Ok((format, bytes))
    }
}

fn preview_error(error: DeviceError) -> AudioError {
    match error {
        DeviceError::Offline | DeviceError::AdbUnavailable => AudioError::Offline,
        _ => AudioError::Unavailable,
    }
}

fn preview_request(sound: &Sound) -> String {
    // Single quotes delimit one literal string. IDs come from an actual scan and all path
    // components were validated independently. The bytes are from a verified open file.
    let relative = sound.relative.replace('\'', "'\\''");
    adb_shell_request(&format!(
        r#"{RESOLVE_ROOT}
root=$(resolve_root '{}') || exit 1
[ ! -L '{}' ] || exit 1
file="$root"/'{}'
[ -f "$file" ] && [ "$(readlink -f "$file")" = "$file" ] || exit 1
exec 3< "$file" || exit 1
[ "$(readlink /proc/self/fd/3)" = "$file" ] || exit 1
[ -f /proc/self/fd/3 ] || exit 1
printf '{PREVIEW_MARKER}\n' || exit 1
od -An -v -tx1 -N{} <&3"#,
        sound.root,
        sound.root,
        relative,
        sound.size + 1
    ))
}

fn decode_preview(body: &str, length: usize) -> Result<Vec<u8>, AudioError> {
    let (marker, encoded) = body.split_once('\n').ok_or(AudioError::NotFound)?;
    if marker.trim_end_matches('\r') != PREVIEW_MARKER {
        return Err(AudioError::NotFound);
    }
    // Legacy shell can translate line endings. Only ASCII hex tokens carry audio.
    let mut bytes = Vec::with_capacity(length);
    for token in encoded.split_ascii_whitespace() {
        if bytes.len() == length {
            return Err(AudioError::NotFound);
        }
        if token.len() != 2 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(AudioError::Invalid);
        }
        bytes.push(u8::from_str_radix(token, 16).map_err(|_| AudioError::Invalid)?);
    }
    if bytes.len() != length {
        return Err(AudioError::NotFound);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio_library::hex;
    use std::{fs, os::unix::fs::symlink, process::Command, time::SystemTime};

    struct Temp(std::path::PathBuf);

    impl Temp {
        fn new() -> Self {
            let id = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path =
                std::env::temp_dir().join(format!("ane-sound-catalog-{}-{id}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn scan_and_preview_work_with_only_legacy_shell_and_no_stat() {
        let tmp = Temp::new();
        let bin = tmp.0.join("bin");
        fs::create_dir(&bin).unwrap();
        let host_path = std::env::var_os("PATH").unwrap();
        for name in ["sh", "readlink", "find", "od", "tr", "wc", "grep"] {
            let program = std::env::split_paths(&host_path)
                .map(|dir| dir.join(name))
                .find(|path| path.is_file())
                .unwrap_or_else(|| panic!("missing test utility {name}"));
            symlink(program, bin.join(name)).unwrap();
        }
        let shell = |script: &str| {
            Command::new(bin.join("sh"))
                .env("PATH", &bin)
                .args(["-c", script])
                .output()
                .unwrap()
        };
        assert_eq!(shell("stat").status.code(), Some(127));
        let root = tmp.0.join("new");
        let vendor = tmp.0.join("vendor");
        let old = tmp.0.join("system/vendor/quasar/sounds");
        let cfg = tmp.0.join("quasar.cfg");
        let mut audio = b"RIFF\x00\x00\x00\x00WAVE".to_vec();
        audio.extend(0..=255);
        audio.extend([0; 64]);
        let preview = audio.as_slice();
        fs::create_dir_all(root.join("common")).unwrap();
        fs::create_dir_all(&vendor).unwrap();
        fs::create_dir_all(tmp.0.join("system")).unwrap();
        symlink(&vendor, tmp.0.join("system/vendor")).unwrap();
        fs::create_dir_all(old.join("ru-RU")).unwrap();
        fs::create_dir_all(root.join("voices/locales/ar-SA/nested/deeper")).unwrap();
        fs::write(root.join("common/spotter_start.wav"), preview).unwrap();
        fs::write(old.join("ru-RU/spotter_start.wav"), preview).unwrap();
        fs::write(old.join("ru-RU/calls_fail.wav"), preview).unwrap();
        fs::write(old.join("ru-RU/Sample's recording.wav"), preview).unwrap();
        fs::write(root.join("common/mystery.opus"), b"unknown content").unwrap();
        for number in 0..60 {
            fs::write(
                root.join(format!(
                    "voices/locales/ar-SA/nested/deeper/sample_{number}.WAV"
                )),
                preview,
            )
            .unwrap();
        }
        fs::write(root.join("readme"), "metadata").unwrap();
        fs::write(&cfg, "activation_feedback_player").unwrap();
        symlink(&cfg, root.join("link")).unwrap();
        symlink(old.join("ru-RU"), root.join("alias")).unwrap();

        let fixture_paths = |script: String| {
            script
                .replace(DATA, root.to_str().unwrap())
                .replace(SYSTEM, old.to_str().unwrap())
                .replace(
                    "readlink -f /vendor",
                    &format!("readlink -f {}", vendor.display()),
                )
        };
        let script = fixture_paths(scan_request())
            .replace("/data/quasar/data/quasar.cfg", cfg.to_str().unwrap())
            .replace(
                "/system/vendor/quasar/quasar.cfg",
                tmp.0.join("missing").to_str().unwrap(),
            );
        let output = shell(&script);
        assert!(output.status.success());
        let scan = Scan::parse(std::str::from_utf8(&output.stdout).unwrap()).unwrap();
        assert_eq!(scan.sounds.len(), 65);
        assert_eq!(scan.skipped.len(), 2);
        assert!(scan.config_checked && scan.feedback);
        let values = scan.json();
        let items = values["sounds"].as_array().unwrap();
        assert_eq!(values["total"], 65);
        assert_eq!(values["ignored"], 1);
        assert_eq!(
            values["languages"],
            json!([
                {"code":"ar-sa", "count":60}, {"code":"common", "count":2}, {"code":"ru-ru", "count":3}
            ])
        );
        assert_eq!(
            items
                .iter()
                .map(|sound| sound["id"].as_str().unwrap())
                .collect::<HashSet<_>>()
                .len(),
            65
        );
        assert_eq!(
            items
                .iter()
                .filter(|sound| sound["duplicate"] == true)
                .count(),
            2
        );
        let mystery = items
            .iter()
            .find(|sound| sound["name"] == "mystery.opus")
            .unwrap();
        assert_eq!(mystery["format"], Value::Null);
        assert_eq!(mystery["categories"], json!(["other"]));
        assert_eq!(mystery["previewable"], false);
        let calls = items
            .iter()
            .find(|sound| sound["name"] == "calls_fail.wav")
            .unwrap();
        assert_eq!(calls["path"], format!("{SYSTEM}/ru-RU/calls_fail.wav"));
        assert_eq!(calls["categories"], json!(["errors", "calls"]));
        assert_eq!(calls["title"], "Ошибка звонка");
        assert_eq!(calls["size"], preview.len());
        let id = scan
            .sounds
            .iter()
            .find(|sound| sound.name == "Sample's recording.wav")
            .unwrap()
            .id
            .clone();
        let legacy_adb = |request: &str, limit: usize| {
            let command = request.strip_prefix("shell:").ok_or(DeviceError::Failed)?;
            let output = shell(&fixture_paths(command.to_owned()));
            assert!(output.status.success(), "expected the shell status trailer");
            let wire = String::from_utf8(output.stdout)
                .unwrap()
                .replace('\n', "\r\n");
            assert!(wire.len() <= limit);
            Ok(wire.into_bytes())
        };
        assert_eq!(
            legacy_adb("exec:echo ANE_TEST", 128),
            Err(DeviceError::Failed)
        );
        let catalog = Catalog::default();
        *catalog.scan.lock().unwrap() = Some((Instant::now(), Ok(scan)));
        let (format, bytes) = catalog.preview_with(&id, legacy_adb).unwrap();
        assert_eq!(format, Format::Wav);
        assert_eq!(&*bytes, preview);
        assert_eq!(
            fs::read(old.join("ru-RU/Sample's recording.wav")).unwrap(),
            preview
        );
        assert_eq!(
            fs::read_to_string(&cfg).unwrap(),
            "activation_feedback_player"
        );

        let path = old.join("ru-RU/Sample's recording.wav");
        *catalog.media.lock().unwrap() = None;
        fs::write(&path, &preview[..preview.len() - 1]).unwrap();
        assert_eq!(
            catalog.preview_with(&id, legacy_adb),
            Err(AudioError::NotFound)
        );
        fs::write(&path, [preview, &[1, 2, 3]].concat()).unwrap();
        assert_eq!(
            catalog.preview_with(&id, legacy_adb),
            Err(AudioError::NotFound)
        );

        // The same scanned ID cannot be used after the on-device file is replaced with a link.
        fs::remove_file(&path).unwrap();
        symlink(&cfg, &path).unwrap();
        assert_eq!(
            catalog.preview_with(&id, |request, limit| {
                let blocked = legacy_adb(request, limit)?;
                assert_eq!(blocked, b"\r\nANE_EXIT:1\r\n");
                Ok(blocked)
            }),
            Err(AudioError::Unavailable)
        );
    }

    #[test]
    fn preview_rejects_invalid_hex_and_failed_or_missing_shell_status() {
        assert_eq!(
            decode_preview("ANE_SOUND\n 0g", 1),
            Err(AudioError::Invalid)
        );
        assert_eq!(
            decode_preview("ANE_SOUND\n +a", 1),
            Err(AudioError::Invalid)
        );
        for output in [
            b"ANE_SOUND\n 0a\n".as_slice(),
            b"ANE_SOUND\n 0a\nANE_EXIT:1\n",
        ] {
            assert_eq!(shell_output_body(output), Err(DeviceError::Failed));
        }
    }

    #[test]
    fn missing_roots_and_untrusted_paths_are_not_fabricated_as_sounds() {
        let raw = format!(
            "ROOT\tdata\tmissing\nROOT\tsystem\tunreadable\nFILE\tdata\t12\t{}\t{}\nDONE",
            hex(b"RIFF\0\0\0\0WAVE"),
            hex(b"common/../bad")
        );
        let scan = Scan::parse(&raw).unwrap();
        assert!(scan.sounds.is_empty());
        assert_eq!(scan.skipped.len(), 1);
        assert_eq!(scan.json()["roots"][1]["state"], "unreadable");
        assert!(Scan::parse("ROOT\tdata\tok").is_err());
        assert!(!valid_id("/data/quasar/data/sounds/../a.wav"));
        assert!(!valid_id("data-2G"));
        assert_eq!(relative_path(&hex(b"/common/a.wav")), None);
        assert_eq!(relative_path(&hex(b"ru-RU/line\nname.wav")), None);
        assert_eq!(language("localized/zh-Hant-TW/nested/t.wav"), "zh-hant-tw");
        assert_eq!(language("stock/t.wav"), "unknown");
    }

    #[test]
    fn catalog_uses_headers_to_recognize_mp3_wav_opus_and_ogg() {
        fn ogg_header(packet_size: u8, signature: &[u8]) -> Vec<u8> {
            let mut header = vec![0; 28 + usize::from(packet_size)];
            header[..4].copy_from_slice(b"OggS");
            header[5] = 2;
            header[26] = 1;
            header[27] = packet_size;
            header[28..28 + signature.len()].copy_from_slice(signature);
            header
        }
        let variants = [
            ("misnamed.opus", b"\xff\xfb\x90\x00".to_vec(), Format::Mp3),
            ("x.wav", b"RIFF\0\0\0\0WAVE".to_vec(), Format::Wav),
            ("x.opus", ogg_header(19, b"OpusHead"), Format::Opus),
            ("x.ogg", ogg_header(30, b"\x01vorbis"), Format::Vorbis),
        ];
        let mut raw = String::from("ROOT\tdata\tok\nROOT\tsystem\tmissing\n");
        for (name, bytes, _) in &variants {
            raw += &format!(
                "FILE\tdata\t{}\t{}\t{}\n",
                bytes.len(),
                hex(bytes),
                hex(name.as_bytes())
            );
        }
        raw += "DONE";
        let scan = Scan::parse(&raw).unwrap();
        assert_eq!(scan.sounds.len(), variants.len());
        for (name, _, format) in variants {
            let sound = scan.sounds.iter().find(|sound| sound.name == name).unwrap();
            assert_eq!(sound.format, Some(format));
            assert!(sound.previewable());
        }
    }

    #[test]
    fn only_scanned_ids_can_read_and_recent_reads_are_reused_until_rescan() {
        let catalog = Catalog::default();
        let path = "common/quoted' name.wav";
        let payload = b"RIFF\0\0\0\0WAVE";
        let id = format!("data-{}", hex(path.as_bytes()));
        let scan = format!(
            "ROOT\tdata\tok\nROOT\tsystem\tmissing\nFILE\tdata\t12\t{}\t{}\nDONE",
            hex(payload),
            hex(path.as_bytes())
        );
        *catalog.scan.lock().unwrap() = Some((Instant::now(), Ok(Scan::parse(&scan).unwrap())));

        for bad in ["data-2e2e2f", "system-61", "../file", "data-zz"] {
            let result = catalog.preview_with(bad, |_, _| panic!("invalid ID reached ADB"));
            assert!(matches!(result, Err(AudioError::NotFound)));
        }
        let (format, bytes) = catalog
            .preview_with(&id, |request, limit| {
                assert!(request.starts_with("shell:"));
                assert!(request.contains("quoted'\\'' name.wav"));
                assert_eq!(limit, 4 * payload.len() + 64);
                let encoded = payload
                    .iter()
                    .map(|byte| format!(" {byte:02x}"))
                    .collect::<String>();
                Ok(format!("{PREVIEW_MARKER}\n{encoded}\n\nANE_EXIT:0\n").into_bytes())
            })
            .unwrap();
        assert_eq!(format, Format::Wav);
        assert_eq!(&*bytes, payload);
        let (_, cached) = catalog
            .preview_with(&id, |_, _| panic!("range reopened ADB"))
            .unwrap();
        assert!(Arc::ptr_eq(&cached, &bytes));

        *catalog.scan.lock().unwrap() = Some((Instant::now(), Err(DeviceError::AdbUnavailable)));
        assert!(matches!(
            catalog.preview_with(&id, |_, _| panic!("used a failed scan")),
            Err(AudioError::Offline)
        ));
        *catalog.scan.lock().unwrap() = Some((Instant::now(), Ok(Scan::parse(&scan).unwrap())));
        assert!(matches!(
            catalog.preview_with(&id, |_, _| Err(DeviceError::Offline)),
            Err(AudioError::Offline)
        ));
    }
}
