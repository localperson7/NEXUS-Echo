//! Loopback-only sound catalog and private personal media API.
use crate::{
    api::AppState,
    audio::{AudioError, Format},
    audio_library::{default_directory, upload_name},
    audio_playback::{Source, Track},
    http::{MediaRange, Request, Response},
    server::{command_guard, origin_guard},
};
use serde_json::{json, Value};
use std::{
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// Catalog entries carry no probed duration. Quasar sounds are short cues; anything still
/// streaming after this is cut off and reported as a timeout.
const SYSTEM_PLAY_LIMIT: Duration = Duration::from_secs(90);

fn json_response(status: u16, value: Value) -> Response {
    Response::json(status, value.to_string())
}

fn error(status: u16, message: &str) -> Response {
    json_response(status, json!({"message":message}))
}

fn audio_error(problem: AudioError) -> Response {
    error(problem.status(), problem.message())
}

fn canonical_path(path: &Path) -> io::Result<PathBuf> {
    match path.canonicalize() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let Some((parent, name)) = path.parent().zip(path.file_name()) else {
                return Err(e);
            };
            Ok(canonical_path(parent)?.join(name))
        }
        result => result,
    }
}

fn library_root(state: &AppState) -> Result<PathBuf, AudioError> {
    let path = state
        .config
        .audio_dir
        .clone()
        .or_else(default_directory)
        .ok_or(AudioError::Storage)?;
    let checked = canonical_path(&path).map_err(|_| AudioError::Storage)?;
    let static_dir = state.config.static_dir();
    let static_path = std::env::current_dir()
        .map_err(|_| AudioError::Storage)?
        .join(static_dir);
    let static_root = canonical_path(&static_path).map_err(|_| AudioError::Storage)?;
    if checked.starts_with(static_root)
        || checked.ancestors().any(|ancestor| {
            let git = ancestor.join(".git");
            git.is_file() || git.join("HEAD").is_file()
        })
    {
        return Err(AudioError::Storage);
    }
    Ok(path)
}

fn upload_length(req: &Request, limit: usize) -> Result<usize, Response> {
    let mut lengths = req
        .headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("content-length"));
    let length = lengths.next().and_then(|(_, value)| {
        value
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| value.parse::<usize>().ok())
            .flatten()
    });
    if lengths.next().is_some()
        || req.header("transfer-encoding").is_some()
        || req.header("expect").is_some()
        || req.header("content-type") != Some("application/octet-stream")
    {
        return Err(error(400, "Нужен один двоичный файл с указанным размером."));
    }
    match length {
        Some(0) | None => Err(error(400, "Пустой файл или отсутствует размер загрузки.")),
        Some(length) if length > limit => Err(audio_error(AudioError::Quota)),
        Some(length) => Ok(length),
    }
}

fn read_upload(body: &mut impl Read, length: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(length);
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut buffer = [0; 16 * 1024];
    while bytes.len() < length {
        if Instant::now() >= deadline {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "upload deadline"));
        }
        let count = buffer.len().min(length - bytes.len());
        let read = body.read(&mut buffer[..count])?;
        if read == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        bytes.extend_from_slice(&buffer[..read]);
    }
    Ok(bytes)
}

/// One inclusive byte range. Multiple ranges are not needed by browser audio.
fn requested_range(value: Option<&str>, total: usize) -> Result<Option<(usize, usize)>, ()> {
    let Some(value) = value else {
        return Ok(None);
    };
    let (first, last) = value
        .strip_prefix("bytes=")
        .and_then(|v| v.split_once('-'))
        .ok_or(())?;
    if total == 0 {
        return Err(());
    }
    if first.is_empty() {
        let size = last
            .parse::<usize>()
            .ok()
            .filter(|&size| size != 0)
            .ok_or(())?;
        return Ok(Some((total.saturating_sub(size), total - 1)));
    }
    let start = first.parse::<usize>().map_err(|_| ())?;
    let end = if last.is_empty() {
        total - 1
    } else {
        last.parse::<usize>().map_err(|_| ())?.min(total - 1)
    };
    if start > end {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn media(
    req: &Request,
    format: Format,
    total: usize,
    read: impl FnOnce(usize, usize) -> Result<Vec<u8>, AudioError>,
) -> Response {
    let range = requested_range(req.header("range"), total);
    let (status, range, length, start) = match range {
        Ok(Some((start, end))) => (206, Some((start, end)), end - start + 1, start),
        Ok(None) => (200, None, total, 0),
        Err(()) => (416, None, 0, 0),
    };
    let body = if req.method == "HEAD" || status == 416 {
        Vec::new()
    } else {
        match read(start, length) {
            Ok(bytes) => bytes,
            Err(problem) => return audio_error(problem),
        }
    };
    Response {
        status,
        content_type: format.mime(),
        body,
        cache: "no-store",
        media: Some(MediaRange {
            range,
            length,
            total,
        }),
    }
}

fn uploaded_routes(state: &AppState, req: &Request, body: &mut impl Read) -> Response {
    let root = match library_root(state) {
        Ok(root) => root,
        Err(e) => return audio_error(e),
    };
    match req.method.as_str() {
        "GET" | "HEAD" => match state.audio.list(&root) {
            Ok(items) => json_response(
                200,
                json!({"items":items.iter().map(|i| i.json()).collect::<Vec<_>>(),
                "max_bytes":state.config.audio_upload_limit}),
            ),
            Err(problem) => audio_error(problem),
        },
        "POST" => {
            if let Some(denied) = origin_guard(req, "audio") {
                return denied;
            }
            let Some(name) = req.header("x-ane-name").and_then(upload_name) else {
                return error(400, "Недопустимое имя файла.");
            };
            let length = match upload_length(req, state.config.audio_upload_limit) {
                Ok(n) => n,
                Err(e) => return e,
            };
            let Ok(_permit) = state.audio.begin_upload() else {
                return error(409, "Дождитесь окончания текущей загрузки.");
            };
            let Ok(bytes) = read_upload(body, length) else {
                return error(400, "Загрузка прервана. Попробуйте снова.");
            };
            match state.audio.save(&root, name, &bytes) {
                Ok(item) => json_response(200, item.json()),
                Err(problem) => audio_error(problem),
            }
        }
        _ => error(405, "Метод недоступен для аудиотеки."),
    }
}

fn item_route(state: &AppState, req: &Request, id: &str, action: &str) -> Response {
    let root = match library_root(state) {
        Ok(root) => root,
        Err(e) => return audio_error(e),
    };
    match (req.method.as_str(), action) {
        ("GET" | "HEAD", "media") => {
            let (item, mut file) = match state.audio.open(&root, id) {
                Ok(value) => value,
                Err(e) => return audio_error(e),
            };
            if item.size > 32 * 1024 * 1024 {
                return audio_error(AudioError::Quota);
            }
            media(req, item.format, item.size as usize, |start, length| {
                file.seek(SeekFrom::Start(start as u64))
                    .map_err(|_| AudioError::Storage)?;
                let mut bytes = vec![0; length];
                file.read_exact(&mut bytes)
                    .map_err(|_| AudioError::Storage)?;
                Ok(bytes)
            })
        }
        ("DELETE", "") => {
            if let Some(denied) = command_guard(req, "audio") {
                return denied;
            }
            match state.audio.delete(&root, id) {
                Ok(()) => json_response(200, json!({"removed":true})),
                Err(e) => audio_error(e),
            }
        }
        ("POST", "play") => {
            if let Some(denied) = command_guard(req, "audio") {
                return denied;
            }
            let target = playback_target(state, req);
            if target.is_none() {
                return audio_error(AudioError::Locked);
            }
            let (item, file) = match state.audio.open(&root, id) {
                Ok(value) => value,
                Err(e) => return audio_error(e),
            };
            if let Some(busy) = spotify_guard(state) {
                return busy;
            }
            match state.audio_playback.start(
                target,
                Track::library(&item),
                Source::File(file),
                state.config.audio_stream_volume,
            ) {
                Ok(()) => json_response(202, json!({"accepted":true})),
                Err(e) => audio_error(e),
            }
        }
        _ => error(404, "Маршрут аудиозаписи не найден."),
    }
}

/// The configured sink, unless the owner left playback off or the page is in demo mode.
fn playback_target<'a>(state: &'a AppState, req: &Request) -> Option<&'a str> {
    state
        .config
        .audio_target()
        .filter(|_| !req.query_flag("demo"))
}

fn spotify_guard(state: &AppState) -> Option<Response> {
    let playback = state.device.spotify(&state.config).render();
    let playback = serde_json::from_str::<Value>(&playback).unwrap_or(Value::Null);
    matches!(
        playback["playback"].as_str(),
        Some("playing" | "loading" | "external")
    )
    .then(|| {
        error(
            409,
            "Spotify активен. Остановите его перед запуском записи.",
        )
    })
}

/// Stream one scanned system sound to the Bluetooth sink. `fetch` is the catalog's
/// read-only ADB reader: it accepts only IDs from the last scan, re-verifies the path on
/// the station, enforces the byte limit and timeout, and checks the bytes it returns.
/// Nothing is written on the station or on the host.
fn play_system(
    state: &AppState,
    req: &Request,
    id: &str,
    fetch: impl FnOnce(&str) -> Result<(Format, Arc<[u8]>), AudioError>,
    spotify: impl FnOnce(&AppState) -> Option<Response>,
) -> Response {
    if let Some(denied) = command_guard(req, "audio") {
        return denied;
    }
    let target = playback_target(state, req);
    if target.is_none() {
        return audio_error(AudioError::Locked);
    }
    // Check the cheap local conditions before pulling a file over ADB.
    if state.audio_playback.active() {
        return audio_error(AudioError::Busy);
    }
    if let Some(busy) = spotify(state) {
        return busy;
    }
    let (format, bytes) = match fetch(id) {
        Ok(value) => value,
        Err(AudioError::Offline) => return error(503, "Нет связи с колонкой через ADB."),
        Err(e) => return audio_error(e),
    };
    let track = Track {
        id: id.to_owned(),
        format,
        limit: SYSTEM_PLAY_LIMIT,
    };
    match state.audio_playback.start(
        target,
        track,
        Source::Bytes(bytes),
        state.config.audio_stream_volume,
    ) {
        Ok(()) => json_response(202, json!({"accepted":true})),
        Err(e) => audio_error(e),
    }
}

pub(crate) fn route(state: &AppState, req: &Request, body: &mut impl Read) -> Response {
    let host = req.header("host").map(|host| format!("http://{host}"));
    if !state.config.local_audio_allowed()
        || matches!(req.header("sec-fetch-site"), Some(site) if !matches!(site, "same-origin" | "none"))
        || req
            .header("origin")
            .is_some_and(|origin| host.as_deref() != Some(origin))
    {
        return error(403, "Аудиотека доступна только с локальной страницы ANE.");
    }
    match (req.method.as_str(), req.path.as_str()) {
        ("GET" | "HEAD", "/api/sounds/catalog") => {
            if req.query_flag("demo") {
                return json_response(
                    200,
                    json!({"state":"demo", "sounds":[], "message":"В демо системные звуки колонки недоступны."}),
                );
            }
            json_response(
                200,
                state.catalog.list(&state.config, req.query_flag("refresh")),
            )
        }
        (_, "/api/sounds/library") => uploaded_routes(state, req, body),
        ("GET" | "HEAD", "/api/sounds/playback") => json_response(
            200,
            state.audio_playback.status(playback_target(state, req)),
        ),
        ("POST", "/api/sounds/playback/stop") => {
            if let Some(denied) = command_guard(req, "audio") {
                return denied;
            }
            let target = playback_target(state, req);
            match state.audio_playback.stop(target) {
                Ok(()) => json_response(202, json!({"accepted":true})),
                Err(e) => audio_error(e),
            }
        }
        ("POST", path) if path.starts_with("/api/sounds/system/") && path.ends_with("/play") => {
            let id = path
                .strip_prefix("/api/sounds/system/")
                .and_then(|rest| rest.strip_suffix("/play"))
                .unwrap_or_default();
            play_system(
                state,
                req,
                id,
                |id| state.catalog.preview(&state.config, id),
                spotify_guard,
            )
        }
        ("GET" | "HEAD", path) if path.starts_with("/api/sounds/system/") => {
            let id = path.strip_prefix("/api/sounds/system/").unwrap_or_default();
            if req.query_flag("demo") {
                return audio_error(AudioError::NotFound);
            }
            match state.catalog.preview(&state.config, id) {
                Ok((format, bytes)) => media(req, format, bytes.len(), |start, len| {
                    Ok(bytes[start..start + len].to_vec())
                }),
                Err(AudioError::Offline) => error(503, "Нет связи с колонкой через ADB."),
                Err(e) => audio_error(e),
            }
        }
        (_, path) if path.starts_with("/api/sounds/library/") => {
            let suffix = path
                .strip_prefix("/api/sounds/library/")
                .unwrap_or_default();
            let (id, action) = suffix.split_once('/').unwrap_or((suffix, ""));
            item_route(state, req, id, action)
        }
        _ => error(404, "Маршрут аудиотеки не найден."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{audio::command_output, config::Config, http};
    use std::{fs, io::Cursor, process::Command, time::SystemTime};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let unique = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("ane-audio-test-{}-{unique}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn state(&self) -> AppState {
            AppState::new(
                Config {
                    audio_dir: Some(self.0.join("library")),
                    ..Config::default()
                },
                false,
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn request(method: &str, path: &str) -> Request {
        let raw = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nOrigin: http://127.0.0.1:8787\r\nX-ANE-Action: audio\r\nSec-Fetch-Site: same-origin\r\n\r\n");
        http::parse_head(raw.as_bytes()).unwrap()
    }

    fn upload(bytes: &[u8], name: &str) -> Request {
        let mut req = request("POST", "/api/sounds/library");
        req.headers.extend([
            ("Content-Length".into(), bytes.len().to_string()),
            ("Content-Type".into(), "application/octet-stream".into()),
            ("X-ANE-Name".into(), name.into()),
        ]);
        req
    }

    fn json(response: Response) -> Value {
        serde_json::from_slice(&response.body).unwrap()
    }

    fn fixture_audio(codec: &str, container: &str) -> Option<Vec<u8>> {
        let mut generator = Command::new("ffmpeg");
        generator.args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=mono",
            "-t",
            "0.2",
            "-c:a",
            codec,
            "-f",
            container,
            "pipe:1",
        ]);
        let output = command_output(generator, Duration::from_secs(8), 100_000).ok()?;
        output.status.success().then_some(output.stdout)
    }

    #[test]
    fn audio_upload_persists_real_formats_and_supports_range_and_deletion() {
        // Fixture generation and validation use the same optional host tools as the feature.
        if Command::new("ffprobe").arg("-version").output().is_err() {
            return;
        }
        let fixture = Fixture::new();
        let state = fixture.state();
        let mut tested = 0;
        for (codec, container, format) in [
            ("libmp3lame", "mp3", "mp3"),
            ("pcm_s16le", "wav", "wav"),
            ("libopus", "ogg", "opus"),
            ("libvorbis", "ogg", "vorbis"),
        ] {
            let Some(bytes) = fixture_audio(codec, container) else {
                continue;
            };
            let label = "%D0%97%D0%B2%D1%83%D0%BA%20%231.any";
            let response = route(&state, &upload(&bytes, label), &mut Cursor::new(&bytes));
            assert_eq!(
                response.status,
                200,
                "{format}: {}",
                String::from_utf8_lossy(&response.body)
            );
            let info = json(response);
            assert_eq!(info["format"], format, "extension cannot set the format");
            assert_eq!(info["name"], "Звук #1.any");
            assert_eq!(info["size"], bytes.len());
            assert!(info["duration_ms"].as_u64().unwrap() > 100);
            let id = info["id"].as_str().unwrap();
            let fresh = fixture.state(); // Simulate another process with nothing cached.
            let items = json(route(
                &fresh,
                &request("GET", "/api/sounds/library"),
                &mut io::empty(),
            ));
            assert_eq!(items["items"][0]["id"], id);

            let mut preview = request("GET", &format!("/api/sounds/library/{id}/media"));
            preview.headers.push(("Range".into(), "bytes=0-7".into()));
            let resp = route(&fresh, &preview, &mut io::empty());
            assert_eq!(resp.status, 206);
            assert_eq!(resp.body, bytes[..8]);
            let mut wire = Vec::new();
            resp.write_to(&mut wire, false).unwrap();
            assert!(wire
                .windows(b"Content-Range: bytes 0-7/".len())
                .any(|w| w == b"Content-Range: bytes 0-7/"));
            assert_eq!(
                route(
                    &fresh,
                    &request("DELETE", &format!("/api/sounds/library/{id}")),
                    &mut io::empty()
                )
                .status,
                200
            );
            assert_eq!(route(&fresh, &preview, &mut io::empty()).status, 404);
            tested += 1;
        }
        eprintln!("Actual FFmpeg/ffprobe formats exercised: {tested}");
    }

    #[test]
    fn invalid_upload_names_bodies_lengths_and_origins_are_rejected() {
        let fixture = Fixture::new();
        let mut state = fixture.state();
        for name in ["..%2Fsecret.mp3", "unsafe%5Cname.mp3", "%00.mp3", "%xx", ""] {
            let req = upload(b"not audio", name);
            assert_eq!(
                route(&state, &req, &mut b"not audio".as_slice()).status,
                400,
                "{name}"
            );
        }
        let data = b"image wrapped as audio";
        let req = upload(data, "test.mp3");
        assert_eq!(route(&state, &req, &mut data.as_slice()).status, 400);
        assert_eq!(route(&state, &req, &mut b"short".as_slice()).status, 400);
        assert!(state
            .config
            .audio_dir
            .as_ref()
            .is_some_and(|path| !path.exists()));
        let mut duplicate = req.clone();
        duplicate
            .headers
            .push(("content-length".into(), data.len().to_string()));
        assert_eq!(route(&state, &duplicate, &mut data.as_slice()).status, 400);
        let mut cross = req.clone();
        cross
            .headers
            .iter_mut()
            .find(|(key, _)| key == "Origin")
            .unwrap()
            .1 = "http://outside.example".into();
        assert_eq!(route(&state, &cross, &mut data.as_slice()).status, 403);
        state.config.audio_upload_limit = 10;
        assert_eq!(route(&state, &req, &mut data.as_slice()).status, 413);
        state.config.allow_lan = true;
        assert_eq!(route(&state, &req, &mut data.as_slice()).status, 403);
    }

    #[test]
    fn catalog_demo_and_unknown_ids_do_not_access_device_and_playback_is_locked() {
        let fixture = Fixture::new();
        let state = fixture.state();
        let demo = route(
            &state,
            &request("GET", "/api/sounds/catalog?demo=1"),
            &mut io::empty(),
        );
        assert_eq!(json(demo)["state"], "demo");
        let live = route(
            &state,
            &request("GET", "/api/sounds/catalog"),
            &mut io::empty(),
        );
        assert_eq!(json(live)["state"], "unconfigured");
        for path in [
            "/api/sounds/system/etc/passwd",
            "/api/sounds/system/../secret",
            "/api/sounds/library/../media",
        ] {
            assert_eq!(
                route(&state, &request("GET", path), &mut io::empty()).status,
                404,
                "{path}"
            );
        }
        for method in ["POST", "DELETE"] {
            for path in ["/api/sounds/catalog", "/api/sounds/system/data-61"] {
                assert_eq!(
                    route(&state, &request(method, path), &mut io::empty()).status,
                    404
                );
            }
        }
        assert_eq!(
            route(
                &state,
                &request(
                    "POST",
                    "/api/sounds/library/0123456789abcdef0123456789abcdef/play"
                ),
                &mut io::empty()
            )
            .status,
            403
        );
        assert_eq!(
            route(
                &state,
                &request("POST", "/api/sounds/playback/stop"),
                &mut io::empty()
            )
            .status,
            403
        );
        let playback = json(route(
            &state,
            &request("GET", "/api/sounds/playback"),
            &mut io::empty(),
        ));
        assert_eq!(playback["can_play"], false);
    }

    #[test]
    fn system_sounds_stream_verified_bytes_to_the_station_only_when_unlocked() {
        use crate::audio_playback::{testing, Playback};
        const SINK: &str = "bluez_output.AA_BB_CC_DD_EE_FF.1";
        let fixture = Fixture::new();
        let wav: Arc<[u8]> = b"RIFF\0\0\0\0WAVE".as_slice().into();
        type Fetch<'a> = &'a mut dyn FnMut(&str) -> Result<(Format, Arc<[u8]>), AudioError>;
        let play = |state: &AppState, req: &Request, fetch: Fetch| {
            play_system(state, req, "system-61", |id| fetch(id), |_| None)
        };
        let path = "/api/sounds/system/system-61/play";
        let never = &mut |_: &str| -> Result<(Format, Arc<[u8]>), AudioError> {
            panic!("ADB read before the gate")
        };

        // Launcher default: playback flag off. The route itself is locked before any read.
        let locked = fixture.state();
        assert_eq!(
            route(&locked, &request("POST", path), &mut io::empty()).status,
            403
        );
        assert_eq!(play(&locked, &request("POST", path), never).status, 403);

        let mut state = fixture.state();
        state.config.audio_playback = true;
        state.config.audio_bt_sink = Some(SINK.into());
        let fake = testing::Fake::waiting();
        let seen = fake.seen.clone();
        state.audio_playback = Playback::with_output(fake);

        // Demo, a foreign origin, a missing action header, or a LAN bind never reach ADB.
        assert_eq!(
            play(&state, &request("POST", &format!("{path}?demo=1")), never).status,
            403
        );
        let mut cross = request("POST", path);
        cross.headers.retain(|(key, _)| key != "Origin");
        cross
            .headers
            .push(("Origin".into(), "http://outside.example".into()));
        assert_eq!(play(&state, &cross, never).status, 403);
        let mut bare = request("POST", path);
        bare.headers.retain(|(key, _)| key != "X-ANE-Action");
        assert_eq!(play(&state, &bare, never).status, 403);
        let mut lan = fixture.state();
        lan.config.audio_playback = true;
        lan.config.audio_bt_sink = Some(SINK.into());
        lan.config.allow_lan = true;
        assert_eq!(play(&lan, &request("POST", path), never).status, 403);
        // Spotify keeps priority, still before the ADB read.
        let spotify = play_system(
            &state,
            &request("POST", path),
            "system-61",
            |_| panic!("read"),
            |_| Some(error(409, "Spotify")),
        );
        assert_eq!(spotify.status, 409);
        // Unknown or unscanned IDs stay 404 and start nothing.
        let missing = play(&state, &request("POST", path), &mut |_| {
            Err(AudioError::NotFound)
        });
        assert_eq!(missing.status, 404);
        let offline = play(&state, &request("POST", path), &mut |_| {
            Err(AudioError::Offline)
        });
        assert_eq!(offline.status, 503);
        assert!(seen.lock().unwrap().is_empty());

        let mut asked = Vec::new();
        let started = play(&state, &request("POST", path), &mut |id| {
            asked.push(id.to_owned());
            Ok((Format::Wav, wav.clone()))
        });
        assert_eq!(started.status, 202);
        assert_eq!(asked, ["system-61"]);
        let status = json(route(
            &state,
            &request("GET", "/api/sounds/playback"),
            &mut io::empty(),
        ));
        assert_eq!(status["state"], "active");
        assert_eq!(status["id"], "system-61");
        // A second start, from either tab, is refused without another ADB read.
        assert_eq!(play(&state, &request("POST", path), never).status, 409);
        assert_eq!(
            route(
                &state,
                &request(
                    "POST",
                    "/api/sounds/library/0123456789abcdef0123456789abcdef/play"
                ),
                &mut io::empty()
            )
            .status,
            404,
            "library lookup happens first, but nothing new may start"
        );
        assert_eq!(
            route(
                &state,
                &request("POST", "/api/sounds/playback/stop"),
                &mut io::empty()
            )
            .status,
            202
        );
        testing::eventually(|| {
            json(route(
                &state,
                &request("GET", "/api/sounds/playback"),
                &mut io::empty(),
            ))["state"]
                == "stopped"
        });
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0.as_deref(), Some(&wav[..]));
        assert_eq!(seen[0].1, Format::Wav);
        assert_eq!(seen[0].2, state.config.audio_stream_volume);
        assert_eq!(seen[0].3, SYSTEM_PLAY_LIMIT);
        // The read-only GET preview route is unchanged and is not a play route.
        assert_eq!(
            route(&state, &request("GET", path), &mut io::empty()).status,
            404
        );
    }

    #[test]
    fn media_ranges_and_request_buffering_preserve_audio_bytes() {
        assert_eq!(requested_range(Some("bytes=0-1"), 5), Ok(Some((0, 1))));
        assert_eq!(requested_range(Some("bytes=-3"), 5), Ok(Some((2, 4))));
        assert_eq!(requested_range(Some("bytes=1-99"), 5), Ok(Some((1, 4))));
        assert_eq!(requested_range(Some("bytes=9-"), 5), Err(()));
        assert_eq!(requested_range(Some("bytes=1-2,3-"), 5), Err(()));
        let payload = b"POST /api/sounds/library HTTP/1.1\r\nContent-Length: 3\r\n\r\n\x00\x88\xff";
        let mut reader = io::BufReader::new(payload.as_slice());
        let req = http::read_head(&mut reader).unwrap();
        assert_eq!(req.header("content-length"), Some("3"));
        assert_eq!(read_upload(&mut reader, 3).unwrap(), [0x00, 0x88, 0xff]);
    }

    #[test]
    fn site_output_and_symlinked_libraries_are_rejected() {
        let fixture = Fixture::new();
        let mut state = fixture.state();
        state.config.static_dir = fixture.0.clone();
        let req = request("GET", "/api/sounds/library");
        assert_eq!(route(&state, &req, &mut io::empty()).status, 500);
        let audio = fixture.0.join("library");
        std::os::unix::fs::symlink(fixture.0.join("missing"), audio).unwrap();
        state.config.static_dir = PathBuf::from("../frontend/dist");
        assert_eq!(route(&state, &req, &mut io::empty()).status, 500);
    }
}
