//! Clock Studio Live: the front display of the Yandex Station Mini 2 with clock.
//!
//! Interface (confirmed read-only on the owner's speaker, firmware Quasar):
//! 32 sysfs LEDs `/sys/class/leds/mini2:white:clock{A..G}{1..4}`, `PLUS1`/`PLUS2`
//! (colon dots), `MINUS`, `DEGREE`; `max_brightness` 170. Quasar's
//! `maind --platformd` writes the same files (see `leds.clock.brightnessFilename`
//! in quasar.cfg) when the minute changes, so anything ANE writes is replaced by
//! the real clock at the next minute unless ANE keeps re-asserting it.
//!
//! The owner's persistent clock settings (`/data/quasar/data/clock_display_settings.dat`)
//! come from the Yandex app; there is no local API to change them, so they are read only.
//!
//! Writes are limited to fixed segment values computed here from validated input,
//! need `ANE_CLOCK_WRITES=1` on a loopback-only panel, run one at a time and are
//! confirmed by reading the segments back.
//!
//! Safety model (ANE-05.1):
//! - the real clock is snapshotted before the first write and kept until a restore is
//!   confirmed by read-back, so failed writes, failed reads and lost connections never lose it;
//! - every show and restore starts a new generation; a hold timer only acts for its own
//!   generation and checks it under the display gate, so it cannot overwrite a newer frame;
//! - one gate serialises all display writes: user operations reject each other as busy and
//!   wait for an in-flight hold tick.

use crate::{api::now_ms, config::Config, device::DeviceError, json::Json};
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

pub const MAX_RAW: u8 = 170;
const PARTS: [char; 7] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const EXTRAS: [&str; 4] = ["PLUS1", "PLUS2", "MINUS", "DEGREE"];
pub const HOLDS: [u64; 4] = [0, 60, 300, 900];
pub const DIM_LIMIT: u64 = 60;
const READ_CACHE: Duration = Duration::from_millis(1500);
const TICK: Duration = Duration::from_secs(1);

/// The 32 LED names in frame order: digit 1 A–G … digit 4 A–G, then the extras.
pub fn led_names() -> Vec<String> {
    let mut names: Vec<String> = (1..=4)
        .flat_map(|p| PARTS.iter().map(move |s| format!("{s}{p}")))
        .collect();
    names.extend(EXTRAS.iter().map(|s| s.to_string()));
    names
}

/// Seven-segment font shared with the frontend (`frontend/src/lib/segments.ts`).
/// Digits match Quasar's own `digitValues`.
const GLYPHS: [(char, &str); 31] = [
    ('0', "abcdef"),
    ('1', "bc"),
    ('2', "abdeg"),
    ('3', "abcdg"),
    ('4', "bcfg"),
    ('5', "acdfg"),
    ('6', "acdefg"),
    ('7', "abc"),
    ('8', "abcdefg"),
    ('9', "abcdfg"),
    ('A', "abcefg"),
    ('B', "cdefg"),
    ('C', "adef"),
    ('D', "bcdeg"),
    ('E', "adefg"),
    ('F', "aefg"),
    ('H', "bcefg"),
    ('I', "ef"),
    ('J', "bcde"),
    ('L', "def"),
    ('N', "ceg"),
    ('O', "abcdef"),
    ('P', "abefg"),
    ('R', "eg"),
    ('S', "acdfg"),
    ('T', "defg"),
    ('U', "bcdef"),
    ('Y', "bcdfg"),
    ('-', "g"),
    ('_', "d"),
    (' ', ""),
];

fn glyph(ch: char) -> Option<&'static str> {
    GLYPHS.iter().find(|(c, _)| *c == ch).map(|(_, s)| *s)
}

fn mask(segs: &str) -> u8 {
    segs.bytes().fold(0, |m, b| m | 1 << (b - b'a'))
}

/// Segment mask → character. Digits win over look-alike letters (O, S).
fn char_for(m: u8) -> Option<char> {
    GLYPHS.iter().find(|(_, s)| mask(s) == m).map(|(c, _)| *c)
}

/// Frame indices of the four indicator LEDs (after the 28 digit segments, see `led_names()`).
pub const PLUS1: usize = 28;
pub const PLUS2: usize = 29;
pub const MINUS: usize = 30;
pub const DEGREE: usize = 31;

/// The indicator LEDs beside the digits, by their sysfs names.
///
/// Placement, from two independent sources (not yet checked on the speaker by ANE):
/// Quasar's `leds.clock.frameBuilder` builds ':' from PLUS1+PLUS2 and '+' from PLUS1+PLUS2+MINUS
/// at the colon slot, and the degree after the last digit; YAPanel's `MINI2_CLOCK` maps the
/// upper colon dot to PLUS2, the lower one to PLUS1 and MINUS to the middle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Indicators {
    pub plus1: bool,
    pub plus2: bool,
    pub minus: bool,
    pub degree: bool,
}

impl Indicators {
    /// Both colon dots, nothing else: what `colon=1` always meant.
    pub const fn colon(on: bool) -> Indicators {
        Indicators {
            plus1: on,
            plus2: on,
            minus: false,
            degree: false,
        }
    }
}

/// Brightness of every LED, in `led_names()` order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Frame(pub [u8; 32]);

#[derive(Clone, Debug, PartialEq)]
pub struct Decoded {
    /// Recognised characters; `None` where the lit segments form no known glyph.
    pub cells: [Option<char>; 4],
    /// Lit segments per digit as letters a–g, for drawing what is really lit.
    pub segments: [String; 4],
    /// Both colon dots lit.
    pub colon: bool,
    pub plus1: bool,
    pub plus2: bool,
    pub minus: bool,
    pub degree: bool,
    /// Highest brightness among lit LEDs, 0 when the display is dark.
    pub brightness: u8,
}

impl Frame {
    /// Validated text (≤ 4 chars of the shared font, right-aligned), optional colon, raw brightness 1..=170.
    pub fn from_text(text: &str, colon: bool, raw: u8) -> Option<Frame> {
        Frame::compose(text, Indicators::colon(colon), raw)
    }

    /// Validated text plus any combination of the four indicators, all at raw brightness 1..=170.
    /// Only indices of the fixed LED list are set; nothing from the caller names a file.
    pub fn compose(text: &str, ind: Indicators, raw: u8) -> Option<Frame> {
        let chars: Vec<char> = text.chars().map(|c| c.to_ascii_uppercase()).collect();
        if chars.len() > 4
            || !(1..=MAX_RAW).contains(&raw)
            || chars.iter().any(|c| glyph(*c).is_none())
        {
            return None;
        }
        let mut cells = vec![' '; 4 - chars.len()];
        cells.extend(chars);
        let mut v = [0u8; 32];
        for (p, ch) in cells.iter().enumerate() {
            let segs = glyph(*ch)?;
            for (i, part) in PARTS.iter().enumerate() {
                if segs.contains(part.to_ascii_lowercase()) {
                    v[p * 7 + i] = raw;
                }
            }
        }
        for (index, on) in [
            (PLUS1, ind.plus1),
            (PLUS2, ind.plus2),
            (MINUS, ind.minus),
            (DEGREE, ind.degree),
        ] {
            if on {
                v[index] = raw;
            }
        }
        Some(Frame(v))
    }

    /// A clock reading HH:MM (hours tens may be blank) at `raw` brightness.
    fn time(hour: u32, minute: u32, blank_lead: bool, colon: bool, raw: u8) -> Option<Frame> {
        let h = format!("{hour:02}");
        let lead = if blank_lead && hour < 10 {
            " ".to_string()
        } else {
            h[..1].to_string()
        };
        Frame::from_text(&format!("{lead}{}{minute:02}", &h[1..]), colon, raw)
    }

    pub fn parse(values: &str) -> Option<Frame> {
        let nums: Vec<u8> = values
            .split_whitespace()
            .map(|n| n.parse::<u8>().ok())
            .collect::<Option<_>>()?;
        <[u8; 32]>::try_from(nums).ok().map(Frame)
    }

    pub fn decode(&self) -> Decoded {
        let v = &self.0;
        let mut cells = [None; 4];
        let segments: [String; 4] = std::array::from_fn(|p| {
            PARTS
                .iter()
                .enumerate()
                .filter(|(i, _)| v[p * 7 + i] > 0)
                .map(|(_, s)| s.to_ascii_lowercase())
                .collect()
        });
        for (p, s) in segments.iter().enumerate() {
            cells[p] = char_for(mask(s));
        }
        Decoded {
            cells,
            segments,
            colon: v[PLUS1] > 0 && v[PLUS2] > 0,
            plus1: v[PLUS1] > 0,
            plus2: v[PLUS2] > 0,
            minus: v[MINUS] > 0,
            degree: v[DEGREE] > 0,
            brightness: *v.iter().max().unwrap_or(&0),
        }
    }

    /// True when the frame is a valid HH:MM time (with colon), every lit segment has the exact
    /// same non-zero brightness (never a partial mid-frame write), and any extra indicators
    /// (minus, degree) match the original clock snapshot.
    fn is_uniform_time(&self, snapshot: &Frame) -> bool {
        let d = self.decode();
        d.as_time().is_some()
            && d.brightness > 0
            && self.0[MINUS] == snapshot.0[MINUS]
            && self.0[DEGREE] == snapshot.0[DEGREE]
            && self
                .0
                .iter()
                .copied()
                .filter(|&v| v > 0)
                .all(|v| v == d.brightness)
    }

    /// Shell that writes this frame (fixed names, numeric values only) and reads the result back.
    fn write_script(&self) -> String {
        let pairs: Vec<String> = led_names()
            .iter()
            .zip(self.0)
            .map(|(n, v)| format!("{n}:{v}"))
            .collect();
        format!(
            "L=/sys/class/leds/mini2:white:clock\n[ -w \"${{L}}A1/brightness\" ] || {{ echo ANE_CLOCK_MISSING; exit 0; }}\n\
             for e in {}; do echo \"${{e#*:}}\" > \"$L${{e%:*}}/brightness\" || exit 3; done\n{SEGMENTS}",
            pairs.join(" ")
        )
    }
}

impl Decoded {
    /// HH:MM as Quasar draws it: four digits (hours tens may be blank) and the colon.
    fn as_time(&self) -> Option<(u32, u32, bool)> {
        let d = |i: usize| self.cells[i].and_then(|c| c.to_digit(10));
        let blank = self.cells[0] == Some(' ');
        let (h1, h2, m1, m2) = (if blank { Some(0) } else { d(0) }, d(1)?, d(2)?, d(3)?);
        let (hour, minute) = (h1? * 10 + h2, m1 * 10 + m2);
        (self.colon && hour < 24 && minute < 60).then_some((hour, minute, blank))
    }

    fn kind(&self) -> &'static str {
        if self.brightness == 0 {
            "blank"
        } else if self.as_time().is_some() {
            "time"
        } else if self.cells.iter().all(Option::is_some) {
            "text"
        } else {
            "unknown"
        }
    }

    fn text(&self) -> Option<String> {
        self.cells.iter().copied().collect::<Option<String>>()
    }
}

const SEGMENTS: &str = r#"printf 'SEG'
for n in A1 B1 C1 D1 E1 F1 G1 A2 B2 C2 D2 E2 F2 G2 A3 B3 C3 D3 E3 F3 G3 A4 B4 C4 D4 E4 F4 G4 PLUS1 PLUS2 MINUS DEGREE; do
    v=$(cat "/sys/class/leds/mini2:white:clock$n/brightness" 2>/dev/null) || v=x
    printf ' %s' "$v"
done
printf '\nUTC %s\n' "$(date +%s)"
"#;

const READ: &str = r#"[ -r /sys/class/leds/mini2:white:clockA1/brightness ] || { echo ANE_CLOCK_MISSING; exit 0; }
printf 'MAX %s\n' "$(cat /sys/class/leds/mini2:white:clockA1/max_brightness 2>/dev/null)"
for d in /sys/bus/iio/devices/iio:device*; do
    case "$(cat "$d/name" 2>/dev/null)" in *als*) printf 'LUX %s\n' "$(cat "$d/in_intensity_input" 2>/dev/null)"; printf 'ALSEN %s\n' "$(cat "$d/in_intensity_en" 2>/dev/null)"; break;; esac
done
printf 'CURVE %s\n' "$(head -c 128 /sys/class/leds/mini2:white:clockA1/brightness_scale 2>/dev/null | tr -d '\n')"
printf 'QSET %s\n' "$(head -c 512 /data/quasar/data/clock_display_settings.dat 2>/dev/null | tr -d '\n')"
"#;

/// The owner's clock settings as Quasar stores them (set from the Yandex app).
#[derive(Clone, Debug, PartialEq)]
pub struct QuasarSettings {
    pub brightness: Option<f64>,
    pub clock_enabled: Option<bool>,
    pub is_clock_on: Option<bool>,
    pub show_during_dnd: Option<bool>,
}

impl QuasarSettings {
    fn parse(raw: &str) -> Option<Self> {
        let v: Value = serde_json::from_str(raw.trim()).ok()?;
        let b = |k: &str| v.get(k).and_then(Value::as_bool);
        Some(Self {
            brightness: v
                .get("brightness")
                .and_then(Value::as_f64)
                .filter(|b| (0.0..=1.0).contains(b)),
            clock_enabled: b("clockEnabled"),
            is_clock_on: b("isClockOn"),
            show_during_dnd: b("showClockDuringDnd"),
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reading {
    pub frame: Frame,
    pub device_utc: i64,
    pub max: Option<u16>,
    pub lux: Option<f64>,
    /// The light sensor is switched on (`in_intensity_en`): Quasar's automatic brightness reads it.
    pub light_sensor_on: Option<bool>,
    /// The driver's own brightness mapping (`brightness_scale` of the IS31FL3236): written value → PWM.
    pub curve: Option<Vec<(u16, u16)>>,
    pub quasar: Option<QuasarSettings>,
}

/// `1;1;6;6;60;50;…` → [(1, 1), (6, 6), (60, 50), …]. Anything malformed reads as unknown.
pub fn parse_curve(raw: &str) -> Option<Vec<(u16, u16)>> {
    let nums: Vec<u16> = raw
        .trim()
        .split(';')
        .map(|n| n.trim().parse().ok())
        .collect::<Option<_>>()?;
    if nums.is_empty() || !nums.len().is_multiple_of(2) || nums.len() > 32 {
        return None;
    }
    Some(nums.chunks(2).map(|p| (p[0], p[1])).collect())
}

impl Reading {
    pub fn parse(raw: &str) -> Result<Reading, DeviceError> {
        if raw.contains("ANE_CLOCK_MISSING") {
            return Err(DeviceError::Invalid);
        }
        let line = |tag: &str| raw.lines().find_map(|l| l.strip_prefix(tag)).map(str::trim);
        let frame = line("SEG ")
            .and_then(Frame::parse)
            .ok_or(DeviceError::Invalid)?;
        let device_utc = line("UTC ")
            .and_then(|s| s.parse().ok())
            .ok_or(DeviceError::Invalid)?;
        Ok(Reading {
            frame,
            device_utc,
            max: line("MAX ").and_then(|s| s.parse().ok()),
            lux: line("LUX ")
                .and_then(|s| s.parse().ok())
                .filter(|l: &f64| l.is_finite() && *l >= 0.0),
            light_sensor_on: line("ALSEN ").and_then(|s| match s {
                "1" => Some(true),
                "0" => Some(false),
                _ => None,
            }),
            curve: line("CURVE ").and_then(parse_curve),
            quasar: line("QSET ").and_then(QuasarSettings::parse),
        })
    }
}

type Transport = dyn Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync;

#[derive(Clone, Debug, PartialEq)]
pub enum ClockError {
    Device(DeviceError),
    Locked,
    Busy,
    Invalid,
    NoSnapshot,
    /// `dim` needs Quasar's time on the display; it showed something else (e.g. an animation).
    NotTime,
}

impl ClockError {
    pub fn status(&self) -> u16 {
        match self {
            Self::Locked => 403,
            Self::Busy | Self::NoSnapshot | Self::NotTime => 409,
            Self::Invalid => 400,
            Self::Device(_) => 503,
        }
    }
    pub fn id(&self) -> &'static str {
        match self {
            Self::Device(e) => e.id(),
            Self::Locked => "locked",
            Self::Busy => "busy",
            Self::Invalid => "invalid_input",
            Self::NoSnapshot => "no_snapshot",
            Self::NotTime => "not_time",
        }
    }
    pub fn message(&self) -> &'static str {
        match self {
            Self::Device(DeviceError::Invalid) => {
                "Дисплей часов не найден или ответ колонки не распознан."
            }
            Self::Device(e) => e.message(),
            Self::Locked => "Эта операция с дисплеем не разрешена владельцем.",
            Self::Busy => "Другая операция с дисплеем ещё выполняется. Повторите через секунду.",
            Self::Invalid => "Недопустимый текст, яркость или время удержания.",
            Self::NoSnapshot => {
                "Нет снимка штатных часов: Quasar сам вернёт время при смене минуты (до 60 с)."
            }
            Self::NotTime => {
                "На дисплее сейчас не время (возможно, анимация Алисы). Повторите, когда Quasar снова покажет часы."
            }
        }
    }
}

/// The real clock as it was before ANE's first write.
///
/// Taken before anything is written and kept until a restore is confirmed by reading the
/// segments back, so a failed write, a failed read-back or a lost connection never loses it.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Snapshot {
    frame: Frame,
    utc: i64,
}

/// The frame ANE currently asserts.
#[derive(Clone, Debug)]
struct Active {
    /// The frame ANE last wrote. In `dim` mode it follows Quasar's time minute by minute.
    frame: Frame,
    text: String,
    /// `Some(raw)`: ANE redraws whatever time Quasar shows at this brightness (no own text).
    dim: Option<u8>,
    /// Re-assert until then; `None` = one-shot, Quasar replaces it at the next minute.
    hold_until: Option<Instant>,
    hold_until_ms: Option<f64>,
    /// The last tick saw Quasar drawing something that is not the time (an Alice animation) and
    /// left it alone. ANE takes the display back only once Quasar shows the time again.
    yielding: bool,
    /// Consecutive ticks that could not read the display. At `MAX_LOST_TICKS` ANE lets go.
    lost: u8,
    /// Whether the write that established this session was confirmed by read-back.
    confirmed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ScopedDim {
    /// Latest dimmed frame ANE attempted to write in this session.
    latest: Frame,
    /// Last dimmed frame ANE confirmed by read-back in this session (if any).
    confirmed: Option<Frame>,
}

impl ScopedDim {
    fn owns(&self, frame: &Frame) -> bool {
        *frame == self.latest || self.confirmed == Some(*frame)
    }

    /// True when `current` proves Quasar has redrawn the native clock over this scoped dim.
    /// Never true for ANE's own dimmed frame(s), an animation, a blank display, or a partial write.
    fn native_restored(&self, snapshot: &Frame, current: &Frame, restore_failed: bool) -> bool {
        if self.owns(current) {
            return false;
        }
        if *current == *snapshot {
            return true;
        }
        if !current.is_uniform_time(snapshot) {
            return false;
        }
        let now_time = current.decode().as_time();
        let advanced = now_time != self.latest.decode().as_time()
            && self
                .confirmed
                .is_none_or(|c| now_time != c.decode().as_time());
        advanced || (self.confirmed.is_some() && !restore_failed)
    }
}

/// Why the last restore did not confirm the real clock (the snapshot is then still kept).
#[derive(Clone, Copy, Debug, PartialEq)]
enum RestoreFailure {
    Device(DeviceError),
    Unconfirmed,
}

impl RestoreFailure {
    fn message(self) -> &'static str {
        match self {
            Self::Device(e) => ClockError::Device(e).message(),
            Self::Unconfirmed => "Чтение после записи не совпало со снимком штатных часов.",
        }
    }
}

#[derive(Default)]
struct State {
    /// Bumped by every show and restore. A hold timer acts only for the generation that started
    /// it, and checks that under the gate, so an older timer can never touch a newer frame.
    generation: u64,
    recovery: Option<Snapshot>,
    active: Option<Active>,
    restore_failure: Option<RestoreFailure>,
    /// The expected and last-confirmed frames of a scoped dim session.
    scoped_dim: Option<ScopedDim>,
}

impl State {
    /// True when a live reading proves Quasar has already redrawn the native clock and taken
    /// back ownership, so no pending recovery or active session remains.
    fn native_restored(&self, writes_enabled: bool, current: &Frame) -> bool {
        let Some(snapshot) = self.recovery else {
            return false;
        };
        let restore_failed = self.restore_failure.is_some();
        if let Some(dim) = self.scoped_dim {
            return dim.native_restored(&snapshot.frame, current, restore_failed);
        }
        // An unrestricted hold loop re-asserts across minute changes until its deadline.
        if writes_enabled
            && self
                .active
                .as_ref()
                .is_some_and(|a| a.hold_until.is_some())
        {
            return false;
        }
        if !current.is_uniform_time(&snapshot.frame) {
            return false;
        }
        let now_time = current.decode().as_time();
        match &self.active {
            Some(active) => {
                if !active.confirmed || restore_failed || *current == active.frame {
                    return false;
                }
                let active_time = active.frame.decode().as_time();
                *current == snapshot.frame || active_time.is_none() || now_time != active_time
            }
            None => now_time != snapshot.frame.decode().as_time(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Owner {
    User,
    Hold,
}

/// Serialises everything that writes the display.
///
/// A user operation (show, restore) never runs beside another one: the second is rejected as
/// busy. An in-flight hold tick is short, so a user operation waits for it instead of failing.
#[derive(Default)]
struct Gate {
    owner: Mutex<Option<Owner>>,
    freed: Condvar,
    /// Threads waiting for the gate; lets tests order interleavings without sleeping.
    waiting: AtomicUsize,
}

struct Pass<'a>(&'a Gate);

impl Drop for Pass<'_> {
    fn drop(&mut self) {
        *self.0.owner.lock().unwrap_or_else(|p| p.into_inner()) = None;
        self.0.freed.notify_all();
    }
}

impl Gate {
    fn enter(&self, who: Owner, patience: Duration) -> Option<Pass<'_>> {
        let deadline = Instant::now() + patience;
        let mut owner = self.owner.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            match *owner {
                None => {
                    *owner = Some(who);
                    return Some(Pass(self));
                }
                Some(Owner::User) if who == Owner::User => return None,
                Some(_) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return None;
                    }
                    self.waiting.fetch_add(1, Ordering::SeqCst);
                    let (guard, _) = self
                        .freed
                        .wait_timeout(owner, left)
                        .unwrap_or_else(|p| p.into_inner());
                    self.waiting.fetch_sub(1, Ordering::SeqCst);
                    owner = guard;
                }
            }
        }
    }
}

/// A hold whose ticks cannot read the display this many times in a row ends: ANE never keeps
/// re-asserting blind. Quasar redraws the time at the next minute on its own.
const MAX_LOST_TICKS: u8 = 3;

/// The same frame with every lit LED at `raw`: Quasar's own time, brighter or dimmer.
pub fn rebrightened(frame: &Frame, raw: u8) -> Frame {
    Frame(frame.0.map(|v| if v > 0 { raw } else { 0 }))
}

/// 1..=100 % of the hardware maximum → raw value, never 0.
fn raw_for(percent: u8) -> u8 {
    ((percent as u32 * MAX_RAW as u32 + 50) / 100).max(1) as u8
}

/// How long a user operation waits for a running hold tick (one ADB call) before reporting busy.
const USER_PATIENCE: Duration = Duration::from_secs(8);
/// How long a hold tick waits for a user operation (snapshot read + write + read-back).
const HOLD_PATIENCE: Duration = Duration::from_secs(30);

struct Inner {
    transport: Box<Transport>,
    gate: Gate,
    /// Short critical sections only: never held across a transport call.
    state: Mutex<State>,
    cache: Mutex<Option<(Instant, Result<Reading, DeviceError>)>>,
    /// Hold re-assert period; `None` leaves ticks to the caller (deterministic tests).
    tick: Option<Duration>,
}

#[derive(Clone)]
pub struct Clock(Arc<Inner>);

impl Default for Clock {
    fn default() -> Self {
        Self::with_transport(crate::device::adb_shell)
    }
}

#[derive(Debug)]
pub struct Outcome {
    pub confirmed: bool,
    pub written: bool,
    pub reading: Reading,
}

#[derive(Debug, PartialEq, Eq)]
enum Tick {
    Again,
    Done,
}

impl Clock {
    pub fn with_transport(
        transport: impl Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync + 'static,
    ) -> Self {
        Self::build(transport, Some(TICK))
    }

    fn build(
        transport: impl Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync + 'static,
        tick: Option<Duration>,
    ) -> Self {
        Clock(Arc::new(Inner {
            transport: Box::new(transport),
            gate: Gate::default(),
            state: Mutex::default(),
            cache: Mutex::new(None),
            tick,
        }))
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn run(&self, config: &Config, script: &str) -> Result<String, DeviceError> {
        (self.0.transport)(config, script)
    }

    pub fn read(&self, config: &Config) -> Result<Reading, DeviceError> {
        let mut cache = self.0.cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, r)) = &*cache {
            if at.elapsed() < READ_CACHE {
                return r.clone();
            }
        }
        let r = self
            .run(config, &format!("{READ}{SEGMENTS}"))
            .and_then(|raw| Reading::parse(&raw));
        *cache = Some((Instant::now(), r.clone()));
        r
    }

    fn forget_reading(&self) {
        *self.0.cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Write `frame` and read it back. The caller holds the gate.
    fn write(&self, config: &Config, frame: &Frame) -> Result<Outcome, DeviceError> {
        self.write_checked(config, frame, None)
    }

    fn write_checked(
        &self,
        config: &Config,
        frame: &Frame,
        current: Option<Frame>,
    ) -> Result<Outcome, DeviceError> {
        self.forget_reading();
        let mut script = String::new();
        if let Some(current) = current {
            let pairs: Vec<_> = led_names()
                .iter()
                .zip(current.0)
                .map(|(name, value)| format!("{name}:{value}"))
                .collect();
            script = format!(
                "L=/sys/class/leds/mini2:white:clock\nfor p in {}; do f=\"$L${{p%:*}}/brightness\"; \
                 [ -w \"$f\" ] && [ \"$(cat \"$f\")\" = \"${{p#*:}}\" ] || exit 4; done\n",
                pairs.join(" ")
            );
        }
        script.push_str(&frame.write_script());
        let raw = self.run(config, &script);
        self.forget_reading(); // even a failed write may have changed some segments
        let raw = raw?;
        let back = Frame::parse(
            raw.lines()
                .find_map(|l| l.strip_prefix("SEG "))
                .ok_or(DeviceError::Invalid)?,
        )
        .ok_or(DeviceError::Invalid)?;
        let utc = raw
            .lines()
            .find_map(|l| l.strip_prefix("UTC "))
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        Ok(Outcome {
            confirmed: back == *frame,
            written: true,
            reading: Reading {
                frame: back,
                device_utc: utc,
                max: None,
                lux: None,
                light_sensor_on: None,
                curve: None,
                quasar: None,
            },
        })
    }

    fn enter_user(&self) -> Result<Pass<'_>, ClockError> {
        let pass = self
            .0
            .gate
            .enter(Owner::User, USER_PATIENCE)
            .ok_or(ClockError::Busy)?;
        if crate::shutdown::stopping() {
            return Err(ClockError::Busy);
        }
        Ok(pass)
    }

    /// A new operation takes over the display: older hold timers stop, nothing is re-asserted.
    fn take_over(&self) -> u64 {
        let mut st = self.state();
        st.generation += 1;
        st.active = None;
        st.generation
    }

    /// Show validated text. `percent` 1..=100 of the hardware maximum; `hold` one of `HOLDS` seconds.
    /// The frame comes from `plan`, so a dry run and a real show can never compute different values.
    pub fn show(
        &self,
        config: &Config,
        text: &str,
        ind: Indicators,
        percent: u8,
        hold: u64,
    ) -> Result<Outcome, ClockError> {
        if !config.clock_writes_enabled() {
            return Err(ClockError::Locked);
        }
        let frame = plan(text, ind, percent, hold)?;
        let _pass = self.enter_user()?;
        self.snapshot_once(config)?;
        self.start(config, frame, text.to_ascii_uppercase(), None, hold)
    }

    /// Quasar's own time at another brightness, for `hold` seconds (one of `HOLDS`).
    ///
    /// ANE draws no digits of its own: it re-lights exactly the segments Quasar lit, so the time
    /// is always Quasar's. Each minute Quasar redraws at its brightness and the next tick (≤ 1 s)
    /// dims it again. Refused unless the display shows the time right now (not an animation).
    pub fn dim(&self, config: &Config, percent: u8, hold: u64) -> Result<Outcome, ClockError> {
        if !config.clock_dim_enabled() {
            return Err(ClockError::Locked);
        }
        let scoped = !config.clock_writes_enabled();
        if scoped && hold != DIM_LIMIT {
            return Err(ClockError::Locked);
        }
        if !(1..=100).contains(&percent) || !HOLDS.contains(&hold) {
            return Err(ClockError::Invalid);
        }
        let raw = raw_for(percent);
        let _pass = self.enter_user()?;
        self.forget_reading();
        let now = self.read(config).map_err(ClockError::Device)?;
        self.reconcile_read(config, &now);
        if now.frame.decode().as_time().is_none() {
            return Err(ClockError::NotTime);
        }
        {
            let st = self.state();
            if st
                .active
                .as_ref()
                .is_some_and(|a| a.dim.is_none() && a.frame == now.frame)
            {
                return Err(ClockError::NotTime);
            }
            if st.recovery.is_none() && !now.frame.is_uniform_time(&now.frame) {
                return Err(ClockError::NotTime);
            }
        }
        if scoped {
            return self.dim_once(config, &now, raw);
        }
        self.snapshot_once(config)?;
        self.start(
            config,
            rebrightened(&now.frame, raw),
            "время".into(),
            Some(raw),
            hold,
        )
    }

    /// Clear pending recovery when a live reading proves Quasar has already redrawn the clock.
    fn reconcile_read(&self, config: &Config, reading: &Reading) {
        let mut st = self.state();
        if st.native_restored(config.clock_writes_enabled(), &reading.frame) {
            st.generation += 1;
            st.recovery = None;
            st.active = None;
            st.scoped_dim = None;
            st.restore_failure = None;
        }
    }

    /// One write of Quasar's current time. The deadline is a fallback for manual restore.
    /// A native redraw takes over without ANE reapplying brightness. Updating brightness during an
    /// active session preserves the original native snapshot.
    fn dim_once(&self, config: &Config, now: &Reading, raw: u8) -> Result<Outcome, ClockError> {
        let frame = rebrightened(&now.frame, raw);
        let prev_confirmed = self.state().scoped_dim.and_then(|d| d.confirmed);
        let generation = self.take_over();
        {
            let mut st = self.state();
            if st.recovery.is_none() {
                st.recovery = Some(Snapshot {
                    frame: now.frame,
                    utc: now.device_utc,
                });
            }
            st.scoped_dim = Some(ScopedDim {
                latest: frame,
                confirmed: prev_confirmed,
            });
            st.active = Some(Active {
                frame,
                text: "время".into(),
                dim: Some(raw),
                hold_until: Some(Instant::now() + Duration::from_secs(DIM_LIMIT)),
                hold_until_ms: Some(now_ms() + DIM_LIMIT as f64 * 1000.0),
                yielding: false,
                lost: 0,
                confirmed: false,
            });
        }
        self.spawn_hold(config.clone(), generation);
        match self.write_checked(config, &frame, Some(now.frame)) {
            Ok(outcome) => {
                let mut st = self.state();
                let confirmed = if outcome.confirmed {
                    Some(frame)
                } else if prev_confirmed == Some(outcome.reading.frame) {
                    prev_confirmed
                } else {
                    None
                };
                st.scoped_dim = Some(ScopedDim {
                    latest: frame,
                    confirmed,
                });
                if outcome.confirmed {
                    if let Some(active) = st.active.as_mut() {
                        active.confirmed = true;
                    }
                    st.restore_failure = None;
                } else if let Some(prev) = confirmed {
                    if let Some(active) = st.active.as_mut() {
                        active.frame = prev;
                        active.dim = Some(prev.decode().brightness);
                        active.confirmed = true;
                    }
                } else {
                    st.active = None;
                }
                Ok(outcome)
            }
            Err(e) => {
                let mut st = self.state();
                if let Some(prev) = prev_confirmed {
                    if let Some(active) = st.active.as_mut() {
                        active.frame = prev;
                        active.dim = Some(prev.decode().brightness);
                        active.confirmed = true;
                    }
                } else {
                    st.active = None;
                }
                Err(ClockError::Device(e))
            }
        }
    }

    /// Remember the real clock before the first write. Later writes, failed or not, keep it.
    /// The caller holds the gate.
    fn snapshot_once(&self, config: &Config) -> Result<(), ClockError> {
        if self.state().recovery.is_none() {
            self.forget_reading();
            let r = self.read(config).map_err(ClockError::Device)?;
            self.state().recovery = Some(Snapshot {
                frame: r.frame,
                utc: r.device_utc,
            });
        }
        Ok(())
    }

    /// Write `frame`, record the session and start its hold. The caller holds the gate.
    fn start(
        &self,
        config: &Config,
        frame: Frame,
        text: String,
        dim: Option<u8>,
        hold: u64,
    ) -> Result<Outcome, ClockError> {
        let generation = self.take_over();
        let outcome = self.write(config, &frame).map_err(ClockError::Device)?;
        let hold_until = (hold > 0).then(|| Instant::now() + Duration::from_secs(hold));
        {
            let mut st = self.state();
            st.scoped_dim = None;
            st.active = Some(Active {
                frame,
                text,
                dim,
                hold_until,
                hold_until_ms: (hold > 0).then(|| now_ms() + hold as f64 * 1000.0),
                yielding: false,
                lost: 0,
                confirmed: outcome.confirmed,
            });
            st.restore_failure = None;
        }
        if hold > 0 {
            self.spawn_hold(config.clone(), generation);
        }
        Ok(outcome)
    }

    /// Give the display back to Quasar: used when the backend shuts down. Ends any hold and
    /// restores the real clock if ANE still keeps its snapshot. Never fails loudly: if the
    /// speaker does not answer, Quasar redraws the time at the next minute anyway.
    pub fn release(&self, config: &Config) -> bool {
        let Some(_pass) = self.0.gate.enter(Owner::User, HOLD_PATIENCE) else {
            return false;
        };
        self.take_over();
        let recovery = self.state().recovery; // the guard must be gone before restore locks state
        match recovery {
            Some(snapshot) => self
                .restore_locked(config, snapshot)
                .is_ok_and(|o| o.confirmed),
            None => true,
        }
    }

    /// Put the real clock back: the snapshot, advanced by the minutes that passed.
    /// Safe to repeat: the snapshot stays until a restore is confirmed.
    pub fn restore(&self, config: &Config) -> Result<Outcome, ClockError> {
        if !config.clock_dim_enabled() {
            return Err(ClockError::Locked);
        }
        let _pass = self.enter_user()?;
        let snapshot = self.state().recovery.ok_or(ClockError::NoSnapshot)?;
        self.take_over();
        self.restore_locked(config, snapshot)
    }

    /// The caller holds the gate. Drops the snapshot only when the read-back matches the restored clock.
    fn restore_locked(&self, config: &Config, snapshot: Snapshot) -> Result<Outcome, ClockError> {
        self.forget_reading();
        let (dim, restore_failed) = {
            let st = self.state();
            (st.scoped_dim, st.restore_failure.is_some())
        };
        let result = self.read(config).and_then(|r| {
            if let Some(dim) = dim {
                if !dim.owns(&r.frame) {
                    return Ok(Outcome {
                        confirmed: dim.native_restored(&snapshot.frame, &r.frame, restore_failed),
                        written: false,
                        reading: r,
                    });
                }
            }
            let target =
                if dim.is_some() && snapshot.utc.div_euclid(60) == r.device_utc.div_euclid(60) {
                    snapshot.frame
                } else {
                    restored_frame(&snapshot.frame, snapshot.utc, r.device_utc)
                };
            self.write_checked(config, &target, dim.map(|_| r.frame))
        });
        let mut st = self.state();
        match &result {
            Ok(o) if o.confirmed => {
                if st.recovery == Some(snapshot) {
                    st.recovery = None;
                }
                st.scoped_dim = None;
                st.restore_failure = None;
            }
            Ok(_) => st.restore_failure = Some(RestoreFailure::Unconfirmed),
            Err(e) => st.restore_failure = Some(RestoreFailure::Device(*e)),
        }
        result.map_err(ClockError::Device)
    }

    fn spawn_hold(&self, config: Config, generation: u64) {
        let Some(tick) = self.0.tick else { return };
        let tick = if config.clock_writes_enabled() {
            tick
        } else {
            Duration::from_secs(DIM_LIMIT)
        };
        let clock = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(tick);
            if clock.hold_tick(&config, generation) == Tick::Done {
                return;
            }
        });
    }

    /// One step of a hold started by `generation`. Reads the display first and decides:
    /// - ANE's frame is still there → nothing is written;
    /// - Quasar redrew the time (minute change, end of an animation) → ANE's frame goes back
    ///   (in `dim` mode: Quasar's new time at ANE's brightness);
    /// - anything else (an Alice animation, a frame nobody recognises) → ANE leaves it alone;
    /// - the display cannot be read `MAX_LOST_TICKS` times in a row → the hold ends;
    /// - the hold is over → the real clock is put back.
    ///
    /// So a hold writes about once a minute, never over Alice, and never blind.
    fn hold_tick(&self, config: &Config, generation: u64) -> Tick {
        let Some(_pass) = self.0.gate.enter(Owner::Hold, HOLD_PATIENCE) else {
            return Tick::Again;
        };
        if crate::shutdown::stopping() {
            return Tick::Done;
        }
        // Checked under the gate: a show or restore that ran while this tick waited has a newer generation.
        let (active, recovery) = {
            let st = self.state();
            if st.generation != generation {
                return Tick::Done;
            }
            (st.active.clone(), st.recovery)
        };
        let Some(active) = active else {
            return Tick::Done;
        };
        let Some(until) = active.hold_until else {
            return Tick::Done;
        };
        if Instant::now() >= until {
            self.state().active = None;
            // A failed restore keeps the snapshot for a manual one; Quasar redraws at the next minute anyway.
            if let Some(snapshot) = recovery {
                let _ = self.restore_locked(config, snapshot);
            }
            return Tick::Done;
        }
        if !config.clock_writes_enabled() {
            return Tick::Again;
        }
        self.forget_reading();
        let shown = self
            .run(config, SEGMENTS)
            .ok()
            .and_then(|raw| Reading::parse(&raw).ok());
        let Some(shown) = shown else {
            let mut st = self.state();
            let Some(a) = st.active.as_mut() else {
                return Tick::Done;
            };
            a.lost += 1;
            if a.lost >= MAX_LOST_TICKS {
                // Snapshot kept for a manual restore; Quasar redraws the time at the next minute.
                st.active = None;
                st.restore_failure = Some(RestoreFailure::Device(DeviceError::Offline));
                return Tick::Done;
            }
            return Tick::Again;
        };
        let next = if shown.frame == active.frame {
            None
        } else if shown.frame.decode().as_time().is_some() {
            Some(
                active
                    .dim
                    .map_or(active.frame, |raw| rebrightened(&shown.frame, raw)),
            )
        } else {
            None // not ours and not the time: Quasar is animating, ANE yields
        };
        let yielding = next.is_none() && shown.frame != active.frame;
        if let Some(frame) = next {
            let _ = self.run(config, &frame.write_script());
            self.forget_reading();
        }
        let mut st = self.state();
        if let Some(a) = st.active.as_mut() {
            a.lost = 0;
            a.yielding = yielding;
            if let Some(frame) = next {
                a.frame = frame;
            }
        }
        Tick::Again
    }

    pub fn status(&self, config: &Config) -> Json {
        let show = config.clock_writes_enabled();
        let writes = config.clock_dim_enabled();
        let reading = self.read(config);
        if let Ok(r) = &reading {
            self.reconcile_read(config, r);
        }
        let (active, snapshot, scoped_dim, failure) = {
            let st = self.state();
            (st.active.clone(), st.recovery, st.scoped_dim, st.restore_failure)
        };
        let pending = snapshot.is_some();
        let mut out = Json::obj().field("checked_at_ms", Json::Num(now_ms()));
        out = match &reading {
            Ok(r) => {
                let d = r.frame.decode();
                let is_ane = active
                    .as_ref()
                    .is_some_and(|s| s.confirmed && s.frame == r.frame)
                    || scoped_dim.is_some_and(|dim| dim.confirmed == Some(r.frame));
                let uniform_time = snapshot.is_some_and(|s| r.frame.is_uniform_time(&s.frame));
                let controller = if is_ane {
                    "ane"
                }
                // After a failed write the display may hold a partial ANE frame: do not call it Quasar's.
                else if pending
                    && (!uniform_time || active.is_none() || failure.is_some())
                    && !active.as_ref().is_some_and(|s| s.yielding)
                {
                    "unknown"
                } else {
                    "quasar"
                };
                out.field("state", Json::str("ok"))
                    .field("display", display_json(&d, r.max.unwrap_or(MAX_RAW as u16)))
                    .field("controller", Json::str(controller))
                    .field("light", Json::opt_num(r.lux))
                    .field("hardware", hardware_json(r))
                    .field("quasar", r.quasar.as_ref().map_or(Json::Null, quasar_json))
            }
            Err(e) => out
                .field("state", Json::str(e.id()))
                .field("message", Json::str(ClockError::Device(*e).message())),
        };
        let session_json = active.map_or(Json::Null, |s| {
            Json::obj()
                .field("text", Json::str(s.text))
                .field(
                    "mode",
                    Json::str(if s.dim.is_some() { "dim" } else { "text" }),
                )
                .field("hold_until_ms", Json::opt_num(s.hold_until_ms))
                .field("yielding", Json::Bool(s.yielding))
                .build()
        });
        out.field("writes_enabled", Json::Bool(writes))
            .field("show_enabled", Json::Bool(show))
            .field("session", session_json)
            .field("restore_pending", Json::Bool(pending))
            .field(
                "restore_error",
                failure.map_or(Json::Null, |f| Json::str(f.message())),
            )
            .field("max_brightness", Json::Num(MAX_RAW as f64))
            .field(
                "holds",
                Json::Arr(
                    (if show { &HOLDS[..] } else { &[DIM_LIMIT] })
                        .iter()
                        .map(|h| Json::Num(*h as f64))
                        .collect(),
                ),
            )
            .field("capabilities", capabilities(reading.is_ok(), show, writes))
            .build()
    }
}

/// Dry run: the exact frame a show with these inputs would write. Pure: no transport, no gate,
/// no state, and it works while writes are locked, so the owner can check a request first.
pub fn plan(text: &str, ind: Indicators, percent: u8, hold: u64) -> Result<Frame, ClockError> {
    if !(1..=100).contains(&percent) || !HOLDS.contains(&hold) {
        return Err(ClockError::Invalid);
    }
    Frame::compose(text, ind, raw_for(percent)).ok_or(ClockError::Invalid)
}

/// What `plan` computed, for `GET /api/clock/plan`. States plainly that nothing was sent.
pub fn plan_json(frame: &Frame, hold: u64, writes: bool) -> Json {
    let d = frame.decode();
    Json::obj()
        .field("dry_run", Json::Bool(true))
        .field("sent_to_device", Json::Bool(false))
        .field("writes_enabled", Json::Bool(writes))
        .field("text", Json::opt_str(d.text()))
        .field("brightness_raw", Json::Num(d.brightness as f64))
        .field("brightness_max", Json::Num(MAX_RAW as f64))
        .field("hold", Json::Num(hold as f64))
        .field(
            "lit",
            Json::Num(frame.0.iter().filter(|v| **v > 0).count() as f64),
        )
        .field(
            "leds",
            Json::Arr(
                led_names()
                    .into_iter()
                    .zip(frame.0)
                    .map(|(n, v)| {
                        Json::obj()
                            .field("name", Json::str(n))
                            .field("value", Json::Num(v as f64))
                            .build()
                    })
                    .collect(),
            ),
        )
        .build()
}

/// The snapshot as the real clock would show it `now_utc`: if it was HH:MM, add the elapsed minutes.
pub fn restored_frame(snapshot: &Frame, snapshot_utc: i64, now_utc: i64) -> Frame {
    let d = snapshot.decode();
    let Some((hour, minute, blank)) = d.as_time() else {
        return *snapshot;
    };
    let elapsed = (now_utc.div_euclid(60) - snapshot_utc.div_euclid(60)).max(0) as u32;
    let total = (hour * 60 + minute + elapsed) % 1440;
    let Some(mut frame) = Frame::time(total / 60, total % 60, blank, d.colon, d.brightness.max(1))
    else {
        return *snapshot;
    };
    // Whatever else the real clock had lit beside the time (minus, degree) comes back as it was.
    frame.0[MINUS] = snapshot.0[MINUS];
    frame.0[DEGREE] = snapshot.0[DEGREE];
    frame
}

fn display_json(d: &Decoded, max: u16) -> Json {
    Json::obj()
        .field("kind", Json::str(d.kind()))
        .field("text", Json::opt_str(d.text()))
        .field(
            "cells",
            Json::Arr(
                d.cells
                    .iter()
                    .map(|c| c.map_or(Json::Null, |c| Json::str(c.to_string())))
                    .collect(),
            ),
        )
        .field(
            "segments",
            Json::Arr(d.segments.iter().map(|s| Json::str(s.clone())).collect()),
        )
        .field("colon", Json::Bool(d.colon))
        .field("plus1", Json::Bool(d.plus1))
        .field("plus2", Json::Bool(d.plus2))
        .field("minus", Json::Bool(d.minus))
        .field("degree", Json::Bool(d.degree))
        .field("brightness_raw", Json::Num(d.brightness as f64))
        .field("brightness_max", Json::Num(max as f64))
        .build()
}

/// Read-only facts about the display hardware that Quasar's own brightness control relies on.
fn hardware_json(r: &Reading) -> Json {
    Json::obj()
        .field(
            "light_sensor_enabled",
            r.light_sensor_on.map_or(Json::Null, Json::Bool),
        )
        .field(
            "brightness_curve",
            r.curve.as_ref().map_or(Json::Null, |c| {
                Json::Arr(
                    c.iter()
                        .map(|(i, o)| Json::Arr(vec![Json::Num(*i as f64), Json::Num(*o as f64)]))
                        .collect(),
                )
            }),
        )
        .build()
}

fn quasar_json(q: &QuasarSettings) -> Json {
    let b = |v: Option<bool>| v.map_or(Json::Null, Json::Bool);
    Json::obj()
        .field("brightness", Json::opt_num(q.brightness))
        .field("clock_enabled", b(q.clock_enabled))
        .field("is_clock_on", b(q.is_clock_on))
        .field("show_during_dnd", b(q.show_during_dnd))
        .build()
}

/// `verified`: ANE has seen this work on the owner's speaker (a physical test), not just on mocks.
fn cap(id: &str, title: &str, status: &str, verified: bool, note: &str) -> Json {
    Json::obj()
        .field("id", Json::str(id))
        .field("title", Json::str(title))
        .field("status", Json::str(status))
        .field("note", Json::str(note))
        .field("verified", Json::Bool(verified))
        .build()
}

/// Honest list: what the hardware really allows, what the owner must enable, what does not exist locally.
pub fn capabilities(readable: bool, writes: bool, dim: bool) -> Json {
    let read = if readable { "available" } else { "unavailable" };
    let write = if !readable {
        "unavailable"
    } else if writes {
        "available"
    } else {
        "locked"
    };
    let dim_access = if !readable {
        "unavailable"
    } else if dim {
        "available"
    } else {
        "locked"
    };
    let lock_note = "В основном ANE этот режим доступен для предпросмотра.";
    Json::Arr(vec![
        cap("read_display", "Чтение дисплея", read, true,
            "32 сегмента из /sys/class/leds/mini2:white:clock*: что горит и с какой яркостью."),
        cap("read_settings", "Настройки часов Quasar", read, true,
            "Яркость и включение часов из clock_display_settings.dat (их задаёт приложение Яндекса). Только чтение."),
        cap("show_text", "Текст до 4 символов", write, true,
            if writes { "Цифры, часть латиницы, «-» и «_». На колонке проверен «HI» (ANE-05). Quasar заменит текст временем при смене минуты, если не включено удержание." } else { lock_note }),
        cap("indicators", "Точки двоеточия, минус и градус", write, false,
            if writes { "Каждый из PLUS1, PLUS2, MINUS, DEGREE отдельно и вместе с текстом. Ни один не проверен на колонке; верх/низ точек — по данным YAPanel (верхняя PLUS2, нижняя PLUS1)." } else { lock_note }),
        cap("brightness", "Яркость показанного текста", write, true,
            if writes { "1–100 % от аппаратного максимума 170 (на колонке проверено 10 %). Действует на кадр ANE; штатные часы Quasar рисует со своей яркостью." } else { lock_note }),
        cap("hold", "Удержание до 15 минут", write, false,
            if writes { "Раз в секунду ANE читает дисплей и пишет, только когда Quasar перерисовал время (обычно раз в минуту, до 1 с обычного кадра). Анимации Алисы не перебивает — ждёт, пока Quasar снова покажет время. Три неудачных чтения подряд — ANE отпускает дисплей. На колонке не проверялось." } else { lock_note }),
        cap("dim_time", "Яркость штатного времени (временно)", dim_access, true,
            "На колонке проверены яркость 5 % и ручной возврат. Автовозврат по таймеру, смена минуты и анимации Алисы глазами не проверены. Разрешение лаунчера: CLOCK_DIM=1."),
        cap("restore", "Вернуть штатные часы", dim_access, true,
            "Возвращает сохранённое штатное время, пока дисплеем владеет ANE."),
        cap("ambient_light", "Датчик освещённости", read, true,
            "LTR-308ALS (iio:device0): освещённость и включён ли датчик. Его читает автояркость Quasar. Только чтение."),
        cap("auto_brightness", "Автояркость часов", "unavailable", false,
            "Работает на этой колонке: при падении освещённости 1,74 → 1,55 Quasar сам снизил яркость 28 → 26 и сохранил её в настройках (наблюдение ANE 29.11.2026, только чтение). Управляет maind (LightSensor, LimitedBrightnessHandler). Локального переключателя нет; ANE её не трогает."),
        cap("persistent_brightness", "Постоянная яркость часов", "unavailable", false,
            "Quasar хранит её в clock_display_settings.dat (доля 0–1, ×255 = значение в sysfs: 0,1098 → 28, 0,1020 → 26) и сам меняет по датчику света; задаётся из приложения Яндекса. Локального API нет, файл настроек ANE не трогает. Временно — «Яркость штатного времени»."),
        cap("time_format", "12/24 ч и мигание двоеточия на колонке", "unavailable", false,
            "Формат приходит в облачной конфигурации устройства (led.time_visualization.format). Локального переключателя нет. В ANE это только предпросмотр."),
        cap("effects", "Эффекты и анимации часов", "unavailable", false,
            "Анимации есть в прошивке (ledpatterns/clock/*.binscled.zst: Алиса слушает/думает/говорит, плеер, звонок), но запускает их только Quasar; локальной команды нет."),
        cap("clock_power", "Включение и выключение часов", "unavailable", false,
            "Директивы ShowClock/HideClock приходят из облака Алисы. Проверенного локального интерфейса нет."),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{mpsc, Mutex as StdMutex};

    // 00:34 at brightness 15, as read from the owner's speaker.
    const REAL: &str =
        "15 15 15 15 15 15 0 15 15 15 15 15 15 0 15 15 15 15 0 0 15 0 15 15 0 0 15 15 15 15 0 0";

    fn fake_read(seg: &str, utc: i64) -> String {
        format!("MAX 170\nLUX 0.750000\nQSET {{\"brightness\":0.0588235294117647,\"clockEnabled\":true,\"isClockOn\":true,\"showClockDuringDnd\":true}}\nSEG {seg}\nUTC {utc}\n")
    }

    #[test]
    fn real_reading_decodes_to_the_time_and_quasar_settings() {
        let r = Reading::parse(&fake_read(REAL, 1_764_272_040)).unwrap();
        let d = r.frame.decode();
        assert_eq!(d.text().as_deref(), Some("0034"));
        assert_eq!(d.kind(), "time");
        assert_eq!(d.brightness, 15);
        let q = r.quasar.unwrap();
        assert!((q.brightness.unwrap() * 255.0 - 15.0).abs() < 0.01); // Quasar's setting is exactly what is lit
        assert_eq!(r.lux, Some(0.75));
        assert!(Reading::parse("ANE_CLOCK_MISSING").is_err());
        assert!(Reading::parse("SEG 1 2 3\nUTC 5").is_err());
        assert!(Frame::parse(&REAL.replace("15", "999")).is_none());
    }

    #[test]
    fn text_frames_are_validated_and_built_from_the_shared_font() {
        let f = Frame::from_text("hi", false, 40).unwrap();
        let d = f.decode();
        assert_eq!(d.cells, [Some(' '), Some(' '), Some('H'), Some('I')]);
        assert_eq!(d.segments[3], "ef");
        assert!(!d.colon);
        assert_eq!(Frame::from_text("12:34", true, 10), None); // ':' is not a glyph; colon is a flag
        assert!(Frame::from_text("1234", true, 10).unwrap().decode().colon);
        for bad in [
            ("ABCDE", 10),
            ("Ж", 10),
            ("1;rm", 10),
            ("12", 0),
            ("12", 171),
        ] {
            assert_eq!(Frame::from_text(bad.0, false, bad.1), None, "{bad:?}");
        }
    }

    #[test]
    fn write_script_contains_only_fixed_names_and_numbers() {
        let s = Frame::from_text("AB-1", true, 170).unwrap().write_script();
        assert!(s.contains("A1:170") && s.contains("PLUS1:170") && s.contains("DEGREE:0"));
        let list = s
            .split("for e in ")
            .nth(1)
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        assert!(
            list.split_whitespace()
                .all(|p| p.chars().all(|c| c.is_ascii_alphanumeric() || c == ':')),
            "{list}"
        );
        let out = std::process::Command::new("sh")
            .args(["-n", "-c", &s])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn restore_advances_the_clock_by_the_minutes_that_passed() {
        let snap = Frame::parse(REAL).unwrap(); // 00:34
        let later = restored_frame(&snap, 1_000_020, 1_000_020 + 27 * 60);
        assert_eq!(later.decode().text().as_deref(), Some("0101"));
        assert_eq!(later.decode().brightness, 15);
        let wrap = Frame::time(23, 59, false, true, 9).unwrap();
        assert_eq!(
            restored_frame(&wrap, 0, 120).decode().text().as_deref(),
            Some("0001")
        );
        let lead = Frame::time(8, 5, true, true, 9).unwrap(); // blank hours tens stays blank
        assert_eq!(
            restored_frame(&lead, 0, 3600).decode().cells,
            [Some(' '), Some('9'), Some('0'), Some('5')]
        );
        assert_eq!(
            restored_frame(&lead, 0, 7200).decode().text().as_deref(),
            Some("1005")
        );
        let text = Frame::from_text("HI", false, 9).unwrap();
        assert_eq!(restored_frame(&text, 0, 600), text); // not a clock → returned as it was
    }

    fn enabled() -> Config {
        Config {
            device_host: Some("127.0.0.1".into()),
            clock_writes: true,
            ..Config::default()
        }
    }

    #[test]
    fn scoped_dim_writes_once_and_never_restores_over_a_native_redraw() {
        let config = Config {
            clock_writes: false,
            clock_dim: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        assert_eq!(
            clock.show(&config, "HI", Indicators::default(), 5, 0).err(),
            Some(ClockError::Locked)
        );
        assert_eq!(clock.dim(&config, 5, 300).err(), Some(ClockError::Locked));
        assert_eq!(speaker.calls(), 0);
        assert!(clock.dim(&config, 5, DIM_LIMIT).unwrap().confirmed);
        let native = Frame::time(12, 35, false, true, 22).unwrap();
        *speaker.leds.lock().unwrap() = native;
        assert_eq!(clock.hold_tick(&config, generation(&clock)), Tick::Again);
        let returned = clock.restore(&config).unwrap();
        assert!(returned.confirmed && !returned.written);
        assert_eq!(speaker.writes().len(), 1);
        assert_eq!(speaker.leds(), native);
        assert!(!pending(&clock));
    }

    #[test]
    fn scoped_dim_can_be_released_without_losing_the_native_frame() {
        let config = Config {
            clock_writes: false,
            clock_dim: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let native = speaker.leds();
        assert!(clock.dim(&config, 5, DIM_LIMIT).unwrap().confirmed);
        let active = generation(&clock);
        assert!(clock.release(&config));
        assert_eq!(clock.hold_tick(&config, active), Tick::Done);
        assert_eq!(speaker.leds(), native);
        assert_eq!(speaker.writes().len(), 2);
        assert!(!pending(&clock));
    }

    #[test]
    fn scoped_dim_does_not_confirm_a_partially_written_frame_as_native() {
        let config = Config {
            clock_writes: false,
            clock_dim: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let native = speaker.leds();
        speaker.fail_next(Fault::Pass);
        speaker.fail_next(Fault::CutAfter(9));
        assert!(clock.dim(&config, 5, DIM_LIMIT).is_err());
        assert!(!clock.release(&config));
        assert!(pending(&clock));
        assert_eq!(speaker.writes().len(), 1);
        *speaker.leds.lock().unwrap() = native;
        assert!(clock.release(&config));
        assert!(!pending(&clock));
        assert_eq!(speaker.writes().len(), 1);
    }

    /// What the fake speaker does with the next transport call.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Fault {
        /// This call works normally (placeholder to target a later call).
        Pass,
        /// The connection is gone: nothing is applied.
        Offline,
        /// The connection drops after `n` of the 32 LED writes: a partial frame stays lit.
        CutAfter(usize),
        /// The writes do not stick (Quasar redrew in between): read-back shows the old frame.
        Ignore,
    }

    /// The speaker blocks inside the transport while writing `on`, so a test can line up another
    /// operation at exactly that moment.
    struct Pause {
        on: Frame,
        entered: mpsc::Sender<()>,
        release: mpsc::Receiver<()>,
    }

    /// Fake speaker: segment files in memory, applying the same write script semantics.
    struct Speaker {
        leds: StdMutex<Frame>,
        utc: StdMutex<i64>,
        scripts: StdMutex<Vec<String>>,
        /// Every frame a write script carried, in order, applied or not.
        writes: StdMutex<Vec<Frame>>,
        faults: StdMutex<VecDeque<Fault>>,
        pause: StdMutex<Option<Pause>>,
    }

    impl Speaker {
        fn new() -> Arc<Speaker> {
            Arc::new(Speaker {
                leds: StdMutex::new(Frame::parse(REAL).unwrap()),
                utc: StdMutex::new(1_000_020),
                scripts: StdMutex::default(),
                writes: StdMutex::default(),
                faults: StdMutex::default(),
                pause: StdMutex::default(),
            })
        }

        /// A clock on this speaker. `tick: None` = hold ticks only when a test calls them.
        fn clock(self: &Arc<Self>, tick: Option<Duration>) -> Clock {
            let me = Arc::clone(self);
            Clock::build(move |_, script| me.respond(script), tick)
        }

        fn fail_next(&self, fault: Fault) {
            self.faults.lock().unwrap().push_back(fault);
        }
        fn leds(&self) -> Frame {
            *self.leds.lock().unwrap()
        }
        fn text(&self) -> Option<String> {
            self.leds().decode().text()
        }
        fn writes(&self) -> Vec<Frame> {
            self.writes.lock().unwrap().clone()
        }
        fn calls(&self) -> usize {
            self.scripts.lock().unwrap().len()
        }

        /// Block the write of `frame` until the returned sender fires; the receiver says it started.
        fn pause_on(&self, frame: Frame) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
            let (entered_tx, entered_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            *self.pause.lock().unwrap() = Some(Pause {
                on: frame,
                entered: entered_tx,
                release: release_rx,
            });
            (entered_rx, release_tx)
        }

        fn respond(&self, script: &str) -> Result<String, DeviceError> {
            self.scripts.lock().unwrap().push(script.to_owned());
            let fault = self.faults.lock().unwrap().pop_front();
            if let Some(list) = script.split("for e in ").nth(1) {
                let mut wanted = Frame([0; 32]);
                for (i, pair) in list
                    .split(';')
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .enumerate()
                {
                    wanted.0[i] = pair.split(':').nth(1).unwrap().parse().unwrap();
                }
                self.writes.lock().unwrap().push(wanted);
                let pause = {
                    let mut p = self.pause.lock().unwrap();
                    if p.as_ref().is_some_and(|p| p.on == wanted) {
                        p.take()
                    } else {
                        None
                    }
                };
                if let Some(p) = pause {
                    p.entered.send(()).unwrap();
                    p.release.recv().unwrap();
                }
                match fault {
                    Some(Fault::Offline) => return Err(DeviceError::Offline),
                    Some(Fault::CutAfter(n)) => {
                        self.leds.lock().unwrap().0[..n].copy_from_slice(&wanted.0[..n]);
                        return Err(DeviceError::Offline);
                    }
                    Some(Fault::Ignore) => {}
                    Some(Fault::Pass) | None => *self.leds.lock().unwrap() = wanted,
                }
            } else if fault == Some(Fault::Offline) {
                return Err(DeviceError::Offline);
            }
            let seg: Vec<String> = self.leds().0.iter().map(u8::to_string).collect();
            Ok(fake_read(&seg.join(" "), *self.utc.lock().unwrap()))
        }
    }

    fn generation(clock: &Clock) -> u64 {
        clock.state().generation
    }
    fn pending(clock: &Clock) -> bool {
        clock.state().recovery.is_some()
    }

    /// Spin (bounded) until `n` threads wait for the display gate.
    fn wait_for_waiters(clock: &Clock, n: usize) {
        let until = Instant::now() + Duration::from_secs(5);
        while clock.0.gate.waiting.load(Ordering::SeqCst) < n {
            assert!(Instant::now() < until, "no thread reached the gate");
            std::thread::yield_now();
        }
    }

    fn text_frame(text: &str, percent: u8) -> Frame {
        Frame::from_text(
            text,
            false,
            ((percent as u32 * MAX_RAW as u32 + 50) / 100) as u8,
        )
        .unwrap()
    }

    #[test]
    fn writes_need_the_owner_flag_and_valid_input() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let locked = Config {
            clock_writes: false,
            ..enabled()
        };
        assert_eq!(
            clock
                .show(&locked, "12", Indicators::colon(false), 50, 0)
                .err(),
            Some(ClockError::Locked)
        );
        assert_eq!(clock.restore(&locked).err(), Some(ClockError::Locked));
        let lan = Config {
            allow_lan: true,
            ..enabled()
        };
        assert_eq!(
            clock
                .show(&lan, "12", Indicators::colon(false), 50, 0)
                .err(),
            Some(ClockError::Locked)
        );
        assert_eq!(
            speaker.calls(),
            0,
            "nothing reaches the speaker while locked"
        );
        for (text, pct, hold) in [
            ("12345", 50, 0),
            ("12", 0, 0),
            ("12", 101, 0),
            ("12", 50, 30),
            ("$(x)", 50, 0),
        ] {
            assert_eq!(
                clock
                    .show(&enabled(), text, Indicators::default(), pct, hold)
                    .err(),
                Some(ClockError::Invalid)
            );
        }
        assert_eq!(speaker.calls(), 0);
    }

    #[test]
    fn show_is_confirmed_by_read_back_and_restore_returns_the_clock() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        let out = clock
            .show(&cfg, "HI", Indicators::colon(false), 25, 0)
            .unwrap();
        assert!(out.confirmed);
        assert_eq!(speaker.leds().decode().segments[2], "bcefg");
        assert_eq!(speaker.leds().decode().brightness, 43); // 25 % of 170
        let status = clock.status(&cfg).render();
        assert!(status.contains(r#""controller":"ane""#), "{status}");
        assert!(status.contains(r#""restore_pending":true"#), "{status}");
        let back = clock.restore(&cfg).unwrap();
        assert!(back.confirmed);
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert_eq!(clock.restore(&cfg).err(), Some(ClockError::NoSnapshot));
        let status = clock.status(&cfg).render();
        assert!(
            status.contains(r#""controller":"quasar""#)
                && status.contains(r#""restore_pending":false"#),
            "{status}"
        );
        assert!(status.contains(r#""restore_error":null"#), "{status}");
    }

    #[test]
    fn a_second_show_keeps_the_original_snapshot() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "1", Indicators::colon(false), 50, 0)
            .unwrap();
        clock
            .show(&cfg, "2", Indicators::colon(false), 50, 0)
            .unwrap();
        clock.restore(&cfg).unwrap();
        assert_eq!(speaker.text().as_deref(), Some("0034"));
    }

    #[test]
    fn unconfirmed_write_is_reported_as_such() {
        // The speaker ignores writes (e.g. Quasar redrew in between): never claim success.
        let clock = Clock::build(|_, _| Ok(fake_read(REAL, 1)), None);
        let out = clock
            .show(&enabled(), "HI", Indicators::colon(false), 50, 0)
            .unwrap();
        assert!(!out.confirmed);
    }

    /* ----- ANE-05.2: the four indicator LEDs ----- */

    const ALL_OFF: Indicators = Indicators {
        plus1: false,
        plus2: false,
        minus: false,
        degree: false,
    };

    #[test]
    fn each_indicator_lights_exactly_its_own_led() {
        let names = led_names();
        assert_eq!(
            [&names[PLUS1], &names[PLUS2], &names[MINUS], &names[DEGREE]],
            ["PLUS1", "PLUS2", "MINUS", "DEGREE"]
        );
        for (ind, index, name) in [
            (
                Indicators {
                    plus1: true,
                    ..ALL_OFF
                },
                PLUS1,
                "PLUS1",
            ),
            (
                Indicators {
                    plus2: true,
                    ..ALL_OFF
                },
                PLUS2,
                "PLUS2",
            ),
            (
                Indicators {
                    minus: true,
                    ..ALL_OFF
                },
                MINUS,
                "MINUS",
            ),
            (
                Indicators {
                    degree: true,
                    ..ALL_OFF
                },
                DEGREE,
                "DEGREE",
            ),
        ] {
            let f = Frame::compose("", ind, 17).unwrap();
            let lit: Vec<usize> = (0..32).filter(|&i| f.0[i] > 0).collect();
            assert_eq!(lit, vec![index], "{name}");
            assert_eq!(f.0[index], 17, "{name}");
            let script = f.write_script();
            assert!(
                script.contains(&format!(" {name}:17 "))
                    || script.contains(&format!(" {name}:17;")),
                "{name}: {script}"
            );
            let d = f.decode();
            assert_eq!(
                [d.plus1, d.plus2, d.minus, d.degree],
                [ind.plus1, ind.plus2, ind.minus, ind.degree],
                "{name}"
            );
            assert!(!d.colon, "one dot is not a colon: {name}");
            assert_eq!(
                d.kind(),
                "text",
                "{name}: four blank cells with an indicator"
            );
        }
    }

    #[test]
    fn indicators_combine_with_text_and_each_other() {
        let all = Indicators {
            plus1: true,
            plus2: true,
            minus: true,
            degree: true,
        };
        let f = Frame::compose(
            "23",
            Indicators {
                minus: true,
                degree: true,
                ..ALL_OFF
            },
            40,
        )
        .unwrap();
        let d = f.decode();
        assert_eq!(d.text().as_deref(), Some("  23"));
        assert_eq!(
            [d.plus1, d.plus2, d.minus, d.degree],
            [false, false, true, true]
        );
        assert!(Frame::compose("1234", all, 40).unwrap().decode().colon);
        assert!(Frame::compose("1234", all, 40).unwrap().0[28..]
            .iter()
            .all(|&v| v == 40));
        assert_eq!(
            Frame::compose("1234", ALL_OFF, 40).unwrap().0[28..],
            [0, 0, 0, 0],
            "all off"
        );
        // `colon` keeps its old meaning exactly.
        for on in [false, true] {
            assert_eq!(
                Frame::from_text("12", on, 9),
                Frame::compose("12", Indicators::colon(on), 9)
            );
        }
        // Validation is unchanged: indicators never make bad text or brightness acceptable.
        assert_eq!(Frame::compose("ABCDE", all, 40), None);
        assert_eq!(Frame::compose("12", all, 0), None);
        assert_eq!(Frame::compose("12", all, 171), None);
        // The text '-' is segment G of a digit, not the MINUS LED.
        let dash = Frame::compose("-", ALL_OFF, 9).unwrap();
        assert_eq!((dash.0[3 * 7 + 6], dash.0[MINUS]), (9, 0));
    }

    #[test]
    fn indicator_frames_are_written_confirmed_held_and_restored_on_the_fake_speaker() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        let ind = Indicators {
            plus2: true,
            degree: true,
            ..ALL_OFF
        };
        let out = clock.show(&cfg, "21", ind, 10, 60).unwrap();
        assert!(out.confirmed);
        let leds = speaker.leds();
        assert_eq!(
            [leds.0[PLUS1], leds.0[PLUS2], leds.0[MINUS], leds.0[DEGREE]],
            [0, 17, 0, 17]
        );
        let status = clock.status(&cfg).render();
        assert!(
            status.contains(r#""plus1":false,"plus2":true,"minus":false,"degree":true"#),
            "{status}"
        );
        assert!(status.contains(r#""controller":"ane""#));
        // Quasar redraws the minute; the current hold puts the indicators back.
        *speaker.leds.lock().unwrap() = Frame::parse(REAL).unwrap();
        assert_eq!(clock.hold_tick(&cfg, generation(&clock)), Tick::Again);
        assert_eq!(speaker.leds(), leds);
        // A newer show without indicators wins over the old timer, as in ANE-05.1.
        let old = generation(&clock);
        clock.show(&cfg, "21", ALL_OFF, 10, 0).unwrap();
        assert_eq!(clock.hold_tick(&cfg, old), Tick::Done);
        assert_eq!(speaker.leds().0[28..], [0, 0, 0, 0]);
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert_eq!(
            speaker.text().as_deref(),
            Some("0034"),
            "the snapshot is the real clock, not an indicator frame"
        );
    }

    #[test]
    fn restore_keeps_whatever_indicators_the_real_clock_had() {
        let mut snap = Frame::parse(REAL).unwrap(); // 00:34
        snap.0[DEGREE] = 15;
        let later = restored_frame(&snap, 0, 120);
        assert_eq!(later.decode().text().as_deref(), Some("0036"));
        assert_eq!((later.0[DEGREE], later.0[MINUS]), (15, 0));
    }

    /* ----- FIX 1: the snapshot survives every failed or unconfirmed restore ----- */

    #[test]
    fn restore_failing_on_the_read_keeps_the_snapshot_and_a_retry_succeeds() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "HI", Indicators::colon(false), 10, 0)
            .unwrap();
        speaker.fail_next(Fault::Offline);
        assert_eq!(
            clock.restore(&cfg).err(),
            Some(ClockError::Device(DeviceError::Offline))
        );
        assert!(pending(&clock), "snapshot kept after a lost connection");
        let status = clock.status(&cfg).render();
        assert!(status.contains(r#""restore_pending":true"#), "{status}");
        assert!(status.contains(DeviceError::Offline.message()), "{status}");
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert!(!pending(&clock));
    }

    #[test]
    fn restore_cut_mid_frame_keeps_the_snapshot_and_reports_an_unknown_controller() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "HI", Indicators::colon(false), 10, 0)
            .unwrap();
        speaker.fail_next(Fault::Pass); // the restore's read works…
        speaker.fail_next(Fault::CutAfter(9)); // …then the write drops after 9 of 32 LEDs
        assert_eq!(
            clock.restore(&cfg).err(),
            Some(ClockError::Device(DeviceError::Offline))
        );
        let partial = speaker.leds().decode();
        assert_eq!(partial.kind(), "unknown", "{partial:?}");
        assert!(pending(&clock));
        let status = clock.status(&cfg).render();
        assert!(status.contains(r#""controller":"unknown""#), "{status}");
        assert!(clock.restore(&cfg).unwrap().confirmed, "repeat is safe");
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert!(!pending(&clock));
    }

    #[test]
    fn unconfirmed_restore_keeps_the_snapshot() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "HI", Indicators::colon(false), 10, 0)
            .unwrap();
        speaker.fail_next(Fault::Pass); // the read
        speaker.fail_next(Fault::Ignore); // the write does not stick
        let out = clock.restore(&cfg).unwrap();
        assert!(!out.confirmed);
        assert!(
            pending(&clock),
            "only a matching read-back drops the snapshot"
        );
        assert!(clock
            .status(&cfg)
            .render()
            .contains(RestoreFailure::Unconfirmed.message()));
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert!(!pending(&clock));
    }

    #[test]
    fn failed_show_keeps_the_snapshot_of_the_real_clock() {
        for fault in [Fault::Offline, Fault::CutAfter(20)] {
            let speaker = Speaker::new();
            let clock = speaker.clock(None);
            let cfg = enabled();
            speaker.fail_next(Fault::Pass); // snapshot read
            speaker.fail_next(fault); // the first write fails
            assert_eq!(
                clock
                    .show(&cfg, "HI", Indicators::colon(false), 10, 0)
                    .err(),
                Some(ClockError::Device(DeviceError::Offline)),
                "{fault:?}"
            );
            assert!(pending(&clock), "{fault:?}");
            assert!(
                clock.state().active.is_none(),
                "a failed frame is never re-asserted"
            );
            // A later show must not replace the snapshot with whatever is lit now.
            clock
                .show(&cfg, "NO", Indicators::colon(false), 10, 0)
                .unwrap();
            assert!(clock.restore(&cfg).unwrap().confirmed);
            assert_eq!(speaker.text().as_deref(), Some("0034"), "{fault:?}");
        }
    }

    #[test]
    fn a_show_that_cannot_read_the_snapshot_writes_nothing() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        speaker.fail_next(Fault::Offline);
        assert_eq!(
            clock
                .show(&enabled(), "HI", Indicators::colon(false), 10, 0)
                .err(),
            Some(ClockError::Device(DeviceError::Offline))
        );
        assert!(speaker.writes().is_empty());
        assert_eq!(
            clock.restore(&enabled()).err(),
            Some(ClockError::NoSnapshot)
        );
    }

    #[test]
    fn repeated_restores_follow_the_real_time() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "HI", Indicators::colon(false), 10, 0)
            .unwrap();
        *speaker.utc.lock().unwrap() += 120;
        speaker.fail_next(Fault::Pass);
        speaker.fail_next(Fault::Offline);
        assert!(clock.restore(&cfg).is_err());
        *speaker.utc.lock().unwrap() += 60;
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert_eq!(
            speaker.text().as_deref(),
            Some("0037"),
            "snapshot 00:34 + 3 minutes"
        );
    }

    /* ----- FIX 2: generations and the display gate ----- */

    #[test]
    fn a_stale_hold_tick_never_rewrites_an_older_frame() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "AAAA", Indicators::colon(false), 50, 60)
            .unwrap();
        let first = generation(&clock);
        clock
            .show(&cfg, "BBBB", Indicators::colon(false), 50, 0)
            .unwrap();
        let writes = speaker.writes().len();
        assert_eq!(clock.hold_tick(&cfg, first), Tick::Done);
        assert_eq!(
            speaker.writes().len(),
            writes,
            "the old timer wrote nothing"
        );
        assert_eq!(speaker.text().as_deref(), Some("BBBB"));
        assert!(pending(&clock));
    }

    #[test]
    fn an_expired_stale_timer_does_not_restore_over_a_newer_frame() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "AAAA", Indicators::colon(false), 50, 60)
            .unwrap();
        let first = generation(&clock);
        clock
            .show(&cfg, "BBBB", Indicators::colon(false), 50, 60)
            .unwrap();
        clock.state().active.as_mut().unwrap().hold_until = Some(Instant::now()); // both holds over
        assert_eq!(clock.hold_tick(&cfg, first), Tick::Done);
        assert_eq!(
            speaker.text().as_deref(),
            Some("BBBB"),
            "only the current timer may restore"
        );
        assert_eq!(clock.hold_tick(&cfg, generation(&clock)), Tick::Done);
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert!(!pending(&clock));
    }

    #[test]
    fn a_timer_waiting_behind_a_newer_show_gives_up_instead_of_writing_its_frame() {
        // The audited race: the tick for AAAA reaches the gate while BBBB is being written.
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "AAAA", Indicators::colon(false), 50, 60)
            .unwrap();
        let first = generation(&clock);
        let (entered, release) = speaker.pause_on(text_frame("BBBB", 50));
        let shower = {
            let (c, cfg) = (clock.clone(), cfg.clone());
            std::thread::spawn(move || c.show(&cfg, "BBBB", Indicators::colon(false), 50, 0))
        };
        entered.recv().unwrap(); // BBBB is inside the transport, holding the gate
        let ticker = {
            let (c, cfg) = (clock.clone(), cfg.clone());
            std::thread::spawn(move || c.hold_tick(&cfg, first))
        };
        wait_for_waiters(&clock, 1);
        release.send(()).unwrap();
        assert!(shower.join().unwrap().unwrap().confirmed);
        assert_eq!(ticker.join().unwrap(), Tick::Done);
        assert_eq!(
            speaker.writes().last(),
            Some(&text_frame("BBBB", 50)),
            "AAAA was not written after BBBB"
        );
        assert_eq!(speaker.text().as_deref(), Some("BBBB"));
    }

    #[test]
    fn a_user_operation_waits_for_an_in_flight_tick_instead_of_failing() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "AAAA", Indicators::colon(false), 50, 60)
            .unwrap();
        let first = generation(&clock);
        *speaker.leds.lock().unwrap() = Frame::parse(REAL).unwrap(); // Quasar's minute redraw
        let (entered, release) = speaker.pause_on(text_frame("AAAA", 50));
        let ticker = {
            let (c, cfg) = (clock.clone(), cfg.clone());
            std::thread::spawn(move || c.hold_tick(&cfg, first))
        };
        entered.recv().unwrap(); // the tick re-asserts AAAA
        let restorer = {
            let (c, cfg) = (clock.clone(), cfg.clone());
            std::thread::spawn(move || c.restore(&cfg))
        };
        wait_for_waiters(&clock, 1);
        release.send(()).unwrap();
        assert_eq!(ticker.join().unwrap(), Tick::Again);
        assert!(
            restorer.join().unwrap().unwrap().confirmed,
            "restore waited for the tick, then ran"
        );
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert_eq!(
            clock.hold_tick(&cfg, first),
            Tick::Done,
            "the hold ended with the restore"
        );
        assert_eq!(speaker.text().as_deref(), Some("0034"));
    }

    #[test]
    fn concurrent_user_operations_are_rejected_not_interleaved() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        let (entered, release) = speaker.pause_on(text_frame("AAAA", 50));
        let first = {
            let (c, cfg) = (clock.clone(), cfg.clone());
            std::thread::spawn(move || c.show(&cfg, "AAAA", Indicators::colon(false), 50, 0))
        };
        entered.recv().unwrap();
        let calls = speaker.calls();
        assert_eq!(
            clock
                .show(&cfg, "BBBB", Indicators::colon(false), 50, 0)
                .err(),
            Some(ClockError::Busy)
        );
        assert_eq!(clock.restore(&cfg).err(), Some(ClockError::Busy));
        assert_eq!(
            speaker.calls(),
            calls,
            "the rejected operations never reached the speaker"
        );
        release.send(()).unwrap();
        assert!(first.join().unwrap().unwrap().confirmed);
        assert_eq!(speaker.text().as_deref(), Some("AAAA"));
    }

    #[test]
    fn many_concurrent_requests_leave_one_consistent_state() {
        let speaker = Speaker::new();
        let clock = speaker.clock(Some(Duration::from_millis(2)));
        let cfg = enabled();
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let (c, cfg) = (clock.clone(), cfg.clone());
                std::thread::spawn(move || {
                    for n in 0..20 {
                        let _ = if (i + n) % 5 == 0 {
                            c.restore(&cfg)
                        } else {
                            c.show(
                                &cfg,
                                &format!("{}", (i + n) % 10),
                                Indicators::default(),
                                50,
                                60,
                            )
                        };
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        // Only the current hold may write: after a few ticks the display shows exactly its frame.
        std::thread::sleep(Duration::from_millis(30));
        if let Some(active) = clock.state().active.clone() {
            assert_eq!(speaker.leds(), active.frame);
        }
        // The snapshot was never replaced by an ANE frame: one more restore always gives the real clock,
        // and no stale timer writes after it.
        match clock.restore(&cfg) {
            Ok(out) => assert!(out.confirmed),
            Err(e) => assert_eq!(
                e,
                ClockError::NoSnapshot,
                "the last operation was already a confirmed restore"
            ),
        }
        let writes = speaker.writes().len();
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(speaker.writes().len(), writes, "every hold timer stopped");
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert!(!pending(&clock));
    }

    #[test]
    fn hold_puts_the_frame_back_after_quasar_redraws_and_restore_ends_it() {
        let speaker = Speaker::new();
        let clock = speaker.clock(Some(Duration::from_millis(20)));
        let cfg = enabled();
        let shown = clock
            .show(&cfg, "HI", Indicators::colon(false), 50, 60)
            .unwrap();
        assert!(shown.confirmed);
        let ane = speaker.leds();
        *speaker.leds.lock().unwrap() = Frame::parse(REAL).unwrap(); // Quasar's minute redraw
        let until = Instant::now() + Duration::from_secs(5);
        while speaker.leds() != ane {
            assert!(Instant::now() < until, "hold re-asserts the ANE frame");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(clock.status(&cfg).render().contains(r#""hold_until_ms":"#));
        clock.restore(&cfg).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            speaker.text().as_deref(),
            Some("0034"),
            "hold stopped after restore"
        );
    }

    #[test]
    fn expired_hold_restores_and_a_failed_auto_restore_keeps_the_snapshot() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock
            .show(&cfg, "HI", Indicators::colon(false), 50, 60)
            .unwrap();
        let g = generation(&clock);
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        clock.state().active.as_mut().unwrap().hold_until = Some(Instant::now());
        speaker.fail_next(Fault::Offline);
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Done);
        assert!(pending(&clock), "auto-restore failed: snapshot kept");
        assert!(
            clock.state().active.is_none(),
            "the hold is over either way"
        );
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert_eq!(speaker.text().as_deref(), Some("0034"));
    }

    /// Something Quasar draws that is neither the time nor ANE's frame (an Alice animation).
    fn animation() -> Frame {
        let mut f = Frame([0; 32]);
        for i in [0, 9, 17, 26] {
            f.0[i] = 40;
        }
        f
    }

    #[test]
    fn a_hold_reads_first_writes_only_after_quasar_redrew_the_time_and_yields_to_animations() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock.show(&cfg, "HI", ALL_OFF, 10, 300).unwrap();
        let g = generation(&clock);
        let hi = speaker.leds();
        let writes = speaker.writes().len();
        for _ in 0..5 {
            assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        }
        assert_eq!(
            speaker.writes().len(),
            writes,
            "frame intact: nothing written"
        );

        *speaker.leds.lock().unwrap() = animation(); // Alice starts talking
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        assert_eq!(speaker.leds(), animation(), "ANE never draws over Alice");
        assert_eq!(speaker.writes().len(), writes);
        assert!(clock.status(&cfg).render().contains(r#""yielding":true"#));

        *speaker.leds.lock().unwrap() = Frame::parse(REAL).unwrap(); // animation over, time back
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        assert_eq!(speaker.leds(), hi, "ANE takes the display back");
        assert_eq!(speaker.writes().len(), writes + 1);
        assert!(clock.status(&cfg).render().contains(r#""yielding":false"#));
    }

    #[test]
    fn a_hold_that_loses_the_speaker_lets_go_and_keeps_the_snapshot() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        clock.show(&cfg, "HI", ALL_OFF, 10, 900).unwrap();
        let g = generation(&clock);
        let writes = speaker.writes().len();
        for _ in 0..MAX_LOST_TICKS - 1 {
            speaker.fail_next(Fault::Offline);
            assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        }
        speaker.fail_next(Fault::Pass); // one good read resets the count
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Again);
        for _ in 0..MAX_LOST_TICKS {
            speaker.fail_next(Fault::Offline);
            clock.hold_tick(&cfg, g);
        }
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Done, "hold over");
        assert!(clock.state().active.is_none());
        assert!(pending(&clock), "snapshot kept for a manual restore");
        assert_eq!(speaker.writes().len(), writes, "never written blind");
        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert_eq!(speaker.text().as_deref(), Some("0034"));
    }

    #[test]
    fn dim_relights_quasars_own_time_and_follows_its_minute_redraw() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        let locked = Config {
            clock_writes: false,
            ..enabled()
        };
        assert_eq!(clock.dim(&locked, 50, 300).unwrap_err(), ClockError::Locked);
        for (p, h) in [(0, 300), (101, 300), (50, 7)] {
            assert_eq!(clock.dim(&cfg, p, h).unwrap_err(), ClockError::Invalid);
        }
        assert_eq!(speaker.calls(), 0, "rejected before any speaker call");

        let out = clock.dim(&cfg, 50, 300).unwrap();
        assert!(out.confirmed);
        assert_eq!(
            speaker.leds(),
            rebrightened(&Frame::parse(REAL).unwrap(), 85)
        );
        assert_eq!(
            speaker.text().as_deref(),
            Some("0034"),
            "Quasar's digits, ANE's brightness"
        );
        let status = clock.status(&cfg).render();
        assert!(status.contains(r#""controller":"ane""#), "{status}");
        assert!(status.contains(r#""mode":"dim""#));

        // Quasar's next minute at its own brightness: the tick dims 00:35 again.
        let next = Frame::time(0, 35, false, true, 15).unwrap();
        *speaker.leds.lock().unwrap() = next;
        assert_eq!(clock.hold_tick(&cfg, generation(&clock)), Tick::Again);
        assert_eq!(speaker.leds(), rebrightened(&next, 85));
        assert!(clock
            .status(&cfg)
            .render()
            .contains(r#""controller":"ane""#));

        // An animation is never dimmed or drawn over.
        *speaker.leds.lock().unwrap() = animation();
        clock.hold_tick(&cfg, generation(&clock));
        assert_eq!(speaker.leds(), animation());

        assert!(clock.restore(&cfg).unwrap().confirmed);
        assert!(!pending(&clock));
        let back = speaker.leds();
        assert_eq!(back.decode().brightness, 15, "Quasar's brightness again");
    }

    #[test]
    fn dim_is_refused_while_quasar_shows_anything_but_the_time() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        *speaker.leds.lock().unwrap() = animation();
        assert_eq!(
            clock.dim(&enabled(), 50, 60).unwrap_err(),
            ClockError::NotTime
        );
        assert!(speaker.writes().is_empty());
        assert!(!pending(&clock), "no snapshot of an animation");
    }

    #[test]
    fn release_ends_the_hold_and_puts_the_real_clock_back() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let cfg = enabled();
        assert!(clock.release(&cfg), "nothing to release");
        assert!(
            speaker.writes().is_empty(),
            "release without a session writes nothing"
        );
        clock.show(&cfg, "HI", ALL_OFF, 10, 900).unwrap();
        let g = generation(&clock);
        assert!(clock.release(&cfg));
        assert_eq!(speaker.text().as_deref(), Some("0034"));
        assert!(!pending(&clock));
        assert_eq!(clock.hold_tick(&cfg, g), Tick::Done, "the old hold stops");
        assert_eq!(speaker.text().as_deref(), Some("0034"));
    }

    #[test]
    fn plan_is_pure_and_matches_what_show_writes() {
        let ind = Indicators::colon(true);
        let frame = plan("12", ind, 10, 0).unwrap();
        assert_eq!(
            frame,
            Frame::compose("12", ind, 17).unwrap(),
            "10 % of 170, rounded"
        );
        for (text, percent, hold) in [
            ("12345", 10, 0),
            ("HI", 0, 0),
            ("HI", 101, 0),
            ("HI", 10, 7),
            ("W", 10, 0),
        ] {
            assert_eq!(
                plan(text, ind, percent, hold),
                Err(ClockError::Invalid),
                "{text} {percent} {hold}"
            );
        }
        // The proposed first hardware test: degree only, nothing else lit.
        let degree = Indicators {
            degree: true,
            ..Indicators::default()
        };
        let only = plan("", degree, 10, 0).unwrap();
        assert_eq!(only.0.iter().filter(|v| **v > 0).count(), 1);
        assert_eq!(only.0[DEGREE], 17);
        let json = plan_json(&frame, 0, false).render();
        assert!(json.contains(r#""dry_run":true,"sent_to_device":false,"writes_enabled":false"#));
        assert!(json.contains(r#""brightness_raw":17"#));
        assert!(json.contains(r#"{"name":"PLUS1","value":17}"#));
        assert_eq!(json.matches(r#""name":"#).count(), 32);

        // The same request through show writes exactly the planned frame.
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        clock.show(&enabled(), "12", ind, 10, 0).unwrap();
        assert_eq!(speaker.leds(), frame);
    }

    #[test]
    fn reading_reports_light_sensor_and_driver_curve() {
        let raw = format!(
            "MAX 170\nLUX 1.741666\nALSEN 1\nCURVE 1;1;6;6;60;50;120;90;170;130;255;130\nSEG {}\nUTC 60\n",
            ["0"; 32].join(" ")
        );
        let r = Reading::parse(&raw).unwrap();
        assert_eq!(r.light_sensor_on, Some(true));
        assert_eq!(
            r.curve,
            Some(vec![
                (1, 1),
                (6, 6),
                (60, 50),
                (120, 90),
                (170, 130),
                (255, 130)
            ])
        );
        for bad in ["", "1;2;3", "a;b", "1;;2;3"] {
            assert_eq!(parse_curve(bad), None, "{bad:?}");
        }
        let old = Reading::parse(&format!("SEG {}\nUTC 60\n", ["0"; 32].join(" "))).unwrap();
        assert_eq!(
            (old.light_sensor_on, old.curve),
            (None, None),
            "older output stays unknown"
        );
        let odd = Reading::parse(&raw.replace("ALSEN 1", "ALSEN maybe")).unwrap();
        assert_eq!(odd.light_sensor_on, None);
    }

    #[test]
    fn status_lists_honest_capabilities() {
        let speaker = Speaker::new();
        let clock = speaker.clock(None);
        let locked = clock
            .status(&Config {
                clock_writes: false,
                ..enabled()
            })
            .render();
        assert!(locked.contains(r#""writes_enabled":false"#));
        assert!(
            locked.contains(r#""id":"show_text","title":"Текст до 4 символов","status":"locked""#)
        );
        for id in [
            "persistent_brightness",
            "time_format",
            "effects",
            "clock_power",
            "auto_brightness",
        ] {
            let at = locked.find(&format!(r#""id":"{id}""#)).unwrap();
            assert!(
                locked[at..]
                    .split('}')
                    .next()
                    .unwrap()
                    .contains(r#""status":"unavailable""#),
                "{id}"
            );
        }
        assert!(locked.contains(
            r#""id":"ambient_light","title":"Датчик освещённости","status":"available""#
        ));
        // Owner-confirmed on the speaker (ANE-CLOCK-RGB-02: 5 % and the manual restore); the
        // hold scenarios (timer, minute change, Alice animations) are not.
        let verified = |json: &str, id: &str| {
            let at = json.find(&format!(r#""id":"{id}""#)).unwrap();
            json[at..]
                .split('}')
                .next()
                .unwrap()
                .contains(r#""verified":true"#)
        };
        assert!(verified(&locked, "dim_time"));
        for id in ["hold", "indicators", "auto_brightness", "clock_power"] {
            assert!(!verified(&locked, id), "{id} must stay unverified");
        }
        let open_note = clock.status(&enabled()).render();
        let at = open_note.find(r#""id":"dim_time""#).unwrap();
        let entry = open_note[at..].split('}').next().unwrap();
        assert!(
            entry.contains("5 %") && entry.contains("глазами не проверены"),
            "{entry}"
        );
        // Nothing reached from the cloud is ever offered as a local switch, even with writes on.
        let open = clock.status(&enabled()).render();
        for id in ["auto_brightness", "persistent_brightness", "clock_power"] {
            let at = open.find(&format!(r#""id":"{id}""#)).unwrap();
            assert!(
                open[at..]
                    .split('}')
                    .next()
                    .unwrap()
                    .contains(r#""status":"unavailable""#),
                "{id}"
            );
        }
        let offline = Clock::build(|_, _| Err(DeviceError::Offline), None)
            .status(&enabled())
            .render();
        assert!(offline.contains(r#""state":"offline""#));
        assert!(offline
            .contains(r#""id":"show_text","title":"Текст до 4 символов","status":"unavailable""#));
    }
}
