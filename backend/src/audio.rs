//! Audio container identification and bounded host-side inspection.
use serde_json::Value;
use std::{
    io::{self, Read},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Format {
    Mp3,
    Wav,
    Opus,
    Vorbis,
}

impl Format {
    pub fn id(self) -> &'static str {
        match self {
            Self::Mp3 => "mp3",
            Self::Wav => "wav",
            Self::Opus => "opus",
            Self::Vorbis => "vorbis",
        }
    }

    pub fn demuxer(self) -> &'static str {
        match self {
            Self::Opus | Self::Vorbis => "ogg",
            _ => self.id(),
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Self::Mp3 => "audio/mpeg",
            Self::Wav => "audio/wav",
            Self::Opus | Self::Vorbis => "audio/ogg",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        [Self::Mp3, Self::Wav, Self::Opus, Self::Vorbis]
            .into_iter()
            .find(|f| f.id() == id)
    }

    pub fn detect(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
            return Some(Self::Wav);
        }
        if bytes.starts_with(b"OggS\0") && bytes.get(5).is_some_and(|flags| flags & 2 != 0) {
            let packets = usize::from(*bytes.get(26)?);
            let start = 27 + packets;
            let body = bytes.get(start..)?;
            if packets > 0 && bytes[27] >= 19 && body.starts_with(b"OpusHead") {
                return Some(Self::Opus);
            }
            if packets > 0 && bytes[27] >= 30 && body.starts_with(b"\x01vorbis") {
                return Some(Self::Vorbis);
            }
            return None;
        }
        if bytes.starts_with(b"ID3")
            && bytes.get(3..10).is_some_and(|id| {
                matches!(id[0], 2..=4) && id[2..].iter().skip(1).all(|b| *b < 128)
            })
        {
            return Some(Self::Mp3);
        }
        let header = bytes.get(..4)?;
        // MPEG frame sync, a non-reserved version, Layer III, a valid bitrate and sample rate.
        (header[0] == 0xff
            && header[1] & 0xe0 == 0xe0
            && header[1] & 0x18 != 0x08
            && header[1] & 6 == 2
            && !matches!(header[2] >> 4, 0 | 15)
            && header[2] & 0x0c != 0x0c)
            .then_some(Self::Mp3)
    }

    fn matches_codec(self, codec: &str) -> bool {
        match self {
            Self::Wav => codec.starts_with("pcm_"),
            _ => codec == self.id(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AudioError {
    Unavailable,
    Invalid,
    NotFound,
    Storage,
    Quota,
    Locked,
    Offline,
    /// The station is connected over Bluetooth, but its card offers no A2DP output.
    NoA2dp,
    Busy,
}

impl AudioError {
    pub fn status(self) -> u16 {
        match self {
            Self::Invalid => 400,
            Self::NotFound => 404,
            Self::Locked => 403,
            Self::Busy => 409,
            Self::Quota => 413,
            Self::Storage => 500,
            Self::Unavailable | Self::Offline | Self::NoA2dp => 503,
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::Unavailable => "Сервис обработки звука недоступен.",
            Self::Invalid => "Файл не распознан как поддерживаемая аудиозапись.",
            Self::NotFound => "Запись не найдена.",
            Self::Storage => "Локальная аудиотека недоступна для чтения или записи.",
            Self::Quota => "Превышен лимит размера файла или аудиотеки.",
            Self::Locked => "Воспроизведение на колонке выключено владельцем.",
            Self::Offline => "Колонка недоступна по Bluetooth. Звук не отправлен на другие устройства.",
            Self::NoA2dp => "Колонка подключена по Bluetooth, но без профиля A2DP. Выберите для неё профиль A2DP в настройках звука.",
            Self::Busy => {
                "На выбранном выходе уже есть активный звук. Остановите его перед запуском записи."
            }
        }
    }
}

pub(crate) fn kill_wait(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Read a bounded stdout concurrently so a long response cannot fill the pipe.
/// Only used with fixed host tools and arguments. stderr stays private.
pub(crate) fn command_output(
    mut command: Command,
    timeout: Duration,
    limit: usize,
) -> io::Result<Output> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(io::Error::other("output limit"));
        }
        Ok(bytes)
    });
    let deadline = Instant::now() + timeout;
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                kill_wait(&mut child);
                break Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "audio tool timeout",
                ));
            }
            Err(error) => {
                kill_wait(&mut child);
                break Err(error);
            }
        }
    };
    let stdout = reader
        .join()
        .map_err(|_| io::Error::other("stdout reader"))??;
    Ok(Output {
        status: result?,
        stdout,
        stderr: Vec::new(),
    })
}

pub(crate) fn probe_duration(path: &std::path::Path, format: Format) -> Result<u64, AudioError> {
    let mut probe = Command::new("ffprobe");
    probe
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-f",
            format.demuxer(),
            "-i",
        ])
        .arg(path)
        .args([
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name:format=duration",
            "-of",
            "json",
        ]);
    let output = command_output(probe, Duration::from_secs(6), 16 * 1024)
        .map_err(|_| AudioError::Unavailable)?;
    if !output.status.success() {
        return Err(AudioError::Invalid);
    }
    let data: Value = serde_json::from_slice(&output.stdout).map_err(|_| AudioError::Invalid)?;
    let codec = data["streams"][0]["codec_name"]
        .as_str()
        .ok_or(AudioError::Invalid)?;
    if !format.matches_codec(codec) {
        return Err(AudioError::Invalid);
    }
    let seconds = data["format"]["duration"]
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0 && *value <= 3_600.0)
        .ok_or(AudioError::Invalid)?;
    Ok((seconds * 1000.0).round().max(1.0) as u64)
}
