//! RGB Studio: the light ring on top of the Yandex Station Mini 2 with clock.
//!
//! Hardware (confirmed read-only on the owner's speaker, ANE-06):
//! six RGB positions driven by an ISSI IS31FL3236 PWM controller on I²C
//! (`1-003c`, driver `is31fl32xx`), exposed as 18 sysfs LEDs
//! `/sys/class/leds/mini2:{red,green,blue}:ring{1..6}`, `max_brightness` 255, trigger `none`.
//! Quasar (`maind --platformd`, engine "oknix") plays its own animations from
//! `/system/vendor/quasar/ledpatterns/oknix/*.led` by writing the same files and leaves the
//! ring dark (all 0) when idle. No process keeps the files open.
//!
//! Safety model:
//! - writes need `ANE_RGB_WRITES=1` on a loopback-only panel and are off by default;
//! - only fixed file names and numbers computed here from validated colours reach the shell;
//! - the write script refuses to run when any channel has a kernel trigger other than `none`;
//! - ANE never draws over a running Quasar animation (a lit ring that ANE did not draw);
//! - the ring as it was before ANE's first write is kept until a restore is confirmed by
//!   read-back, and a restore never overwrites an animation Quasar started in the meantime;
//! - one operation at a time; a second one is rejected as busy.

pub mod anim;

use crate::{api::now_ms, config::Config, device::DeviceError, json::Json};
use std::{
    sync::{Arc, Mutex, TryLockError},
    time::{Duration, Instant},
};

pub const POSITIONS: usize = 6;
pub const MAX_RAW: u8 = 255;
const COLORS: [&str; 3] = ["red", "green", "blue"];
const READ_CACHE: Duration = Duration::from_millis(1500);
/// How long a colour stays before ANE gives the ring back on its own, in seconds.
pub const DURATIONS: [u64; 4] = [10, 60, 300, 900];
pub const DEFAULT_DURATION: u64 = 300;
pub const PRESET_COLOR: [[u8; 3]; POSITIONS] = [[0x2f, 0x54, 0xff]; POSITIONS];
pub const PRESET_BRIGHTNESS: u8 = 10;
pub const PRESET_DURATION: u64 = 10;

pub fn show_allowed(
    config: &Config,
    colors: &[[u8; 3]; POSITIONS],
    percent: u8,
    duration: u64,
) -> bool {
    config.rgb_writes_enabled()
        || (config.rgb_preset_enabled()
            && *colors == PRESET_COLOR
            && percent == PRESET_BRIGHTNESS
            && duration == PRESET_DURATION)
}
/// How long a timer or a shutdown waits for a running user operation.
const TIMER_PATIENCE: Duration = Duration::from_secs(30);
const SYSFS: &str = "/sys/class/leds/mini2:";

/// The 18 channel names in frame order: ring1 red, green, blue … ring6 blue.
pub fn channel_names() -> Vec<String> {
    (1..=POSITIONS)
        .flat_map(|i| COLORS.iter().map(move |c| format!("{c}:ring{i}")))
        .collect()
}

/// PWM value of every channel, by position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ring(pub [[u8; 3]; POSITIONS]);

impl Ring {
    pub const OFF: Ring = Ring([[0; 3]; POSITIONS]);

    fn flat(&self) -> impl Iterator<Item = u8> + '_ {
        self.0.iter().flat_map(|c| c.iter().copied())
    }

    pub fn parse(values: &str) -> Option<Ring> {
        let nums: Vec<u8> = values
            .split_whitespace()
            .map(|n| n.parse::<u8>().ok())
            .collect::<Option<_>>()?;
        if nums.len() != POSITIONS * 3 {
            return None;
        }
        Some(Ring(std::array::from_fn(|i| {
            [nums[i * 3], nums[i * 3 + 1], nums[i * 3 + 2]]
        })))
    }

    /// Validated colours scaled to `percent` (1..=100) of each channel. A lit channel never rounds to 0.
    pub fn from_colors(colors: &[[u8; 3]; POSITIONS], percent: u8) -> Option<Ring> {
        if !(1..=100).contains(&percent) {
            return None;
        }
        let scale = |v: u8| {
            if v == 0 {
                0
            } else {
                ((v as u32 * percent as u32 + 50) / 100).max(1) as u8
            }
        };
        Some(Ring(colors.map(|c| c.map(scale))))
    }

    pub fn is_off(&self) -> bool {
        self.flat().all(|v| v == 0)
    }

    pub fn kind(&self) -> &'static str {
        if self.is_off() {
            "off"
        } else if self.0.iter().all(|c| *c == self.0[0]) {
            "solid"
        } else {
            "mixed"
        }
    }

    pub fn hex(&self) -> [String; POSITIONS] {
        self.0.map(|[r, g, b]| format!("#{r:02x}{g:02x}{b:02x}"))
    }

    /// Shell that checks the triggers, writes this frame (fixed names, numbers only) and reads it back.
    fn write_script(&self) -> String {
        let pairs: Vec<String> = channel_names()
            .iter()
            .zip(self.flat())
            .map(|(n, v)| format!("{n}:{v}"))
            .collect();
        format!(
            "L={SYSFS}\n{GUARD}for e in {}; do echo \"${{e##*:}}\" > \"$L${{e%:*}}/brightness\" || exit 3; done\n{RING}",
            pairs.join(" ")
        )
    }
}

/// Every channel must exist, be writable and have no kernel trigger driving it.
const GUARD: &str = r#"for n in red:ring1 green:ring1 blue:ring1 red:ring2 green:ring2 blue:ring2 red:ring3 green:ring3 blue:ring3 red:ring4 green:ring4 blue:ring4 red:ring5 green:ring5 blue:ring5 red:ring6 green:ring6 blue:ring6; do
    [ -w "$L$n/brightness" ] || { echo ANE_RING_MISSING; exit 0; }
    case "$(cat "$L$n/trigger" 2>/dev/null)" in *"[none]"*) ;; *) echo ANE_RING_TRIGGER; exit 0;; esac
done
"#;

const RING: &str = r#"printf 'RING'
for n in red:ring1 green:ring1 blue:ring1 red:ring2 green:ring2 blue:ring2 red:ring3 green:ring3 blue:ring3 red:ring4 green:ring4 blue:ring4 red:ring5 green:ring5 blue:ring5 red:ring6 green:ring6 blue:ring6; do
    v=$(cat "/sys/class/leds/mini2:$n/brightness" 2>/dev/null) || v=x
    printf ' %s' "$v"
done
printf '\nTRIG'
for n in red:ring1 green:ring1 blue:ring1 red:ring2 green:ring2 blue:ring2 red:ring3 green:ring3 blue:ring3 red:ring4 green:ring4 blue:ring4 red:ring5 green:ring5 blue:ring5 red:ring6 green:ring6 blue:ring6; do
    t=$(sed -n 's/.*\[\([^]]*\)\].*/\1/p' "/sys/class/leds/mini2:$n/trigger" 2>/dev/null)
    printf ' %s' "${t:-x}"
done
printf '\nUTC %s\n' "$(date +%s)"
"#;

/// Read-only: the ring, its triggers, the hardware maximum and how many stock animations Quasar has.
const READ: &str = r#"[ -r /sys/class/leds/mini2:red:ring1/brightness ] || { echo ANE_RING_MISSING; exit 0; }
printf 'MAX %s\n' "$(cat /sys/class/leds/mini2:red:ring1/max_brightness 2>/dev/null)"
printf 'PATTERNS %s\n' "$(ls /system/vendor/quasar/ledpatterns/oknix 2>/dev/null | grep -c '\.led$')"
"#;

#[derive(Clone, Debug, PartialEq)]
pub struct Reading {
    pub ring: Ring,
    /// Every channel's trigger is `none`: nothing in the kernel drives the ring.
    pub triggers_free: bool,
    pub max: Option<u16>,
    pub patterns: Option<u32>,
}

impl Reading {
    pub fn parse(raw: &str) -> Result<Reading, DeviceError> {
        if raw.contains("ANE_RING_MISSING") {
            return Err(DeviceError::Invalid);
        }
        let line = |tag: &str| raw.lines().find_map(|l| l.strip_prefix(tag)).map(str::trim);
        let ring = line("RING")
            .and_then(Ring::parse)
            .ok_or(DeviceError::Invalid)?;
        let triggers: Vec<&str> = line("TRIG")
            .map(|t| t.split_whitespace().collect())
            .unwrap_or_default();
        if triggers.len() != POSITIONS * 3 {
            return Err(DeviceError::Invalid);
        }
        Ok(Reading {
            ring,
            triggers_free: triggers.iter().all(|t| *t == "none"),
            max: line("MAX ").and_then(|s| s.parse().ok()),
            patterns: line("PATTERNS ")
                .and_then(|s| s.parse().ok())
                .filter(|n: &u32| *n <= 1000),
        })
    }
}

type Transport = dyn Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RgbError {
    Device(DeviceError),
    Locked,
    Busy,
    Invalid,
    NoSnapshot,
    Triggered,
    QuasarActive,
}

impl RgbError {
    pub fn status(&self) -> u16 {
        match self {
            Self::Locked => 403,
            Self::Busy | Self::NoSnapshot | Self::Triggered | Self::QuasarActive => 409,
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
            Self::Triggered => "triggered",
            Self::QuasarActive => "quasar_active",
        }
    }
    pub fn message(&self) -> &'static str {
        match self {
            Self::Device(DeviceError::Invalid) => "Кольцо подсветки не найдено или ответ колонки не распознан.",
            Self::Device(e) => e.message(),
            Self::Locked => "Эта операция с кольцом не разрешена владельцем.",
            Self::Busy => "Другая операция с подсветкой ещё выполняется. Повторите через секунду.",
            Self::Invalid => "Недопустимый цвет или яркость.",
            Self::NoSnapshot => "Нет снимка подсветки: ANE ничего не менял или подсветка уже возвращена.",
            Self::Triggered => "Каналом кольца управляет триггер ядра: ANE его не трогает.",
            Self::QuasarActive => "Кольцо сейчас занято: анимация Quasar (Алиса, громкость и т. п.) или эквалайзер Spotiya во время музыки. Повторите, когда кольцо погаснет.",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum RestoreFailure {
    Device(DeviceError),
    Unconfirmed,
}

impl RestoreFailure {
    fn message(self) -> &'static str {
        match self {
            Self::Device(e) => RgbError::Device(e).message(),
            Self::Unconfirmed => "Чтение после записи не совпало со снимком подсветки.",
        }
    }
}

#[derive(Default)]
struct State {
    /// The ring before ANE's first write; kept until a restore is confirmed.
    recovery: Option<Ring>,
    /// What ANE last drew and confirmed. `None` after a failed or unconfirmed write.
    active: Option<Ring>,
    /// The expected frame of the scoped write, even if its confirmation was lost.
    scoped_frame: Option<Ring>,
    /// A loop runs on the speaker until this time, ms.
    animating: Option<f64>,
    restore_failure: Option<RestoreFailure>,
    /// Bumped by every show and restore: a timer only acts for the show that started it.
    generation: u64,
    expires_at_ms: Option<f64>,
}

struct Inner {
    transport: Box<Transport>,
    /// One ring operation at a time. Only user requests write, so a second one is simply busy.
    op: Mutex<()>,
    state: Mutex<State>,
    cache: Mutex<Option<(Instant, Result<Reading, DeviceError>)>>,
    /// Start auto-restore timers; off in tests, which call `expire` themselves.
    timers: bool,
}

#[derive(Clone)]
pub struct Rgb(Arc<Inner>);

impl Default for Rgb {
    fn default() -> Self {
        Self::with_transport(crate::device::adb_shell)
    }
}

#[derive(Debug)]
pub struct Outcome {
    /// The read-back matched what was written.
    pub confirmed: bool,
    /// Something was written. A restore after Quasar took the ring over writes nothing.
    pub written: bool,
    pub ring: Ring,
}

impl Rgb {
    pub fn with_transport(
        transport: impl Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync + 'static,
    ) -> Self {
        Self::build(transport, true)
    }

    fn build(
        transport: impl Fn(&Config, &str) -> Result<String, DeviceError> + Send + Sync + 'static,
        timers: bool,
    ) -> Self {
        Rgb(Arc::new(Inner {
            transport: Box::new(transport),
            op: Mutex::new(()),
            state: Mutex::default(),
            cache: Mutex::new(None),
            timers,
        }))
    }

    /// Wait (bounded) for the running operation instead of failing: for timers and shutdown.
    fn wait_op(&self) -> Option<std::sync::MutexGuard<'_, ()>> {
        let until = Instant::now() + TIMER_PATIENCE;
        loop {
            match self.0.op.try_lock() {
                Ok(g) => return Some(g),
                Err(TryLockError::Poisoned(p)) => return Some(p.into_inner()),
                Err(TryLockError::WouldBlock) if Instant::now() >= until => return None,
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn forget_reading(&self) {
        *self.0.cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    pub fn read(&self, config: &Config) -> Result<Reading, DeviceError> {
        let mut cache = self.0.cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, r)) = &*cache {
            if at.elapsed() < READ_CACHE {
                return r.clone();
            }
        }
        let r = (self.0.transport)(config, &format!("{READ}{RING}"))
            .and_then(|raw| Reading::parse(&raw));
        *cache = Some((Instant::now(), r.clone()));
        r
    }

    fn fresh(&self, config: &Config) -> Result<Reading, RgbError> {
        self.forget_reading();
        self.read(config).map_err(RgbError::Device)
    }

    /// Write and read back. The caller holds `op`.
    fn write(
        &self,
        config: &Config,
        ring: &Ring,
        current: Option<Ring>,
    ) -> Result<Outcome, RgbError> {
        self.forget_reading();
        let mut script = String::new();
        if let Some(current) = current {
            let pairs: Vec<_> = channel_names()
                .iter()
                .zip(current.flat())
                .map(|(name, value)| format!("{name}:{value}"))
                .collect();
            script = format!(
                "L={SYSFS}\nfor p in {}; do [ \"$(cat \"$L${{p%:*}}/brightness\")\" = \"${{p##*:}}\" ] || \
                 {{ echo ANE_RING_CHANGED; exit 0; }}; done\n",
                pairs.join(" ")
            );
        }
        script.push_str(&ring.write_script());
        let raw = (self.0.transport)(config, &script);
        self.forget_reading();
        let raw = raw.map_err(RgbError::Device)?;
        if raw.contains("ANE_RING_TRIGGER") {
            return Err(RgbError::Triggered);
        }
        if raw.contains("ANE_RING_CHANGED") {
            return Err(RgbError::QuasarActive);
        }
        if raw.contains("ANE_RING_MISSING") {
            return Err(RgbError::Device(DeviceError::Invalid));
        }
        let back = raw
            .lines()
            .find_map(|l| l.strip_prefix("RING"))
            .and_then(Ring::parse)
            .ok_or(RgbError::Device(DeviceError::Invalid))?;
        Ok(Outcome {
            confirmed: back == *ring,
            written: true,
            ring: back,
        })
    }

    fn lock_op(&self) -> Result<std::sync::MutexGuard<'_, ()>, RgbError> {
        match self.0.op.try_lock() {
            Ok(g) => Ok(g),
            Err(TryLockError::WouldBlock) => Err(RgbError::Busy),
            Err(TryLockError::Poisoned(p)) => Ok(p.into_inner()),
        }
    }

    /// Light the six positions with validated colours at `percent` (1..=100) of their value for
    /// `duration` seconds (one of `DURATIONS`); then ANE gives the ring back by itself.
    /// One write per request: no loop, no animation streaming.
    pub fn show(
        &self,
        config: &Config,
        colors: &[[u8; 3]; POSITIONS],
        percent: u8,
        duration: u64,
    ) -> Result<Outcome, RgbError> {
        if !show_allowed(config, colors, percent, duration) {
            return Err(RgbError::Locked);
        }
        if !DURATIONS.contains(&duration) {
            return Err(RgbError::Invalid);
        }
        let ring = Ring::from_colors(colors, percent).ok_or(RgbError::Invalid)?;
        let _op = self.lock_op()?;
        if crate::shutdown::stopping() {
            return Err(RgbError::Busy);
        }
        let scoped = !config.rgb_writes_enabled();
        self.stop_animation_locked(config)?;
        let now = self.fresh(config)?;
        self.reconcile_read(&now);
        if !now.triggers_free {
            return Err(RgbError::Triggered);
        }
        let (recovery, active) = {
            let st = self.state();
            (st.recovery, st.active)
        };
        if scoped && recovery.is_some() {
            return Err(RgbError::Busy);
        }
        // A lit ring ANE did not draw belongs to Quasar: never draw over its animation. The one
        // exception is ANE's own failed write (snapshot kept, nothing confirmed): a retry may fix it.
        let own_failed_write = recovery.is_some() && active.is_none();
        if !now.ring.is_off() && active != Some(now.ring) && !own_failed_write {
            return Err(RgbError::QuasarActive);
        }
        if recovery.is_none() {
            self.state().recovery = Some(now.ring);
        }
        let generation = {
            let mut st = self.state();
            st.active = None;
            st.scoped_frame = scoped.then_some(ring);
            st.generation += 1;
            st.expires_at_ms = Some(now_ms() + duration as f64 * 1000.0);
            st.generation
        };
        // The timer starts before the write: even a failed or partial write is given back.
        self.spawn_timer(config.clone(), generation, Duration::from_secs(duration));
        let outcome = self.write(config, &ring, scoped.then_some(now.ring))?;
        let mut st = self.state();
        st.active = outcome.confirmed.then_some(ring);
        st.restore_failure = None;
        Ok(outcome)
    }

    fn spawn_timer(&self, config: Config, generation: u64, after: Duration) {
        if !self.0.timers {
            return;
        }
        let rgb = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(after);
            rgb.expire(&config, generation);
        });
    }

    /// The timer of the show `generation` ran out: give the ring back, unless a newer show or a
    /// restore already took over. Uses the normal restore, so a ring Quasar or Spotiya has drawn
    /// since is left alone. Returns whether anything was done.
    fn expire(&self, config: &Config, generation: u64) -> bool {
        let Some(_op) = self.wait_op() else {
            return false;
        };
        if crate::shutdown::stopping() {
            return false;
        }
        {
            let st = self.state();
            if st.generation != generation || st.recovery.is_none() {
                return false;
            }
        }
        let _ = self.restore_locked(config);
        true
    }

    /// Give the ring back: used when the backend shuts down. Best effort and bounded.
    pub fn release(&self, config: &Config) -> bool {
        let Some(_op) = self.wait_op() else {
            return false;
        };
        let _ = self.stop_animation_locked(config);
        let pending = self.state().recovery.is_some();
        !pending || self.restore_locked(config).is_ok_and(|o| o.confirmed)
    }

    /// Put back the ring as it was before ANE. Safe to repeat: the snapshot stays until confirmed.
    /// If Quasar has drawn over ANE's confirmed frame since, nothing is written: the ring is Quasar's.
    pub fn restore(&self, config: &Config) -> Result<Outcome, RgbError> {
        if !config.rgb_preset_enabled() {
            return Err(RgbError::Locked);
        }
        let _op = self.lock_op()?;
        if crate::shutdown::stopping() {
            return Err(RgbError::Busy);
        }
        if self.stop_animation_locked(config)? && self.state().recovery.is_none() {
            return Ok(Outcome { confirmed: true, written: true, ring: Ring::OFF });
        }
        self.restore_locked(config)
    }

    /// The caller holds `op`. Ends the session (and its timer) whatever the outcome.
    fn restore_locked(&self, config: &Config) -> Result<Outcome, RgbError> {
        let snapshot = {
            let mut st = self.state();
            st.generation += 1;
            st.expires_at_ms = None;
            st.recovery.ok_or(RgbError::NoSnapshot)?
        };
        let (active, scoped, restore_failed) = {
            let st = self.state();
            (st.active, st.scoped_frame, st.restore_failure.is_some())
        };
        let result = self.fresh(config).and_then(|now| {
            let foreign = active.is_some_and(|a| a != now.ring)
                && !now.ring.is_off()
                && (scoped.is_none() || !restore_failed);
            let already_idle = now.ring == snapshot
                && now.triggers_free
                && (scoped.is_some()
                    || (active.is_some_and(|a| a != now.ring) && !restore_failed));
            if foreign || already_idle {
                return Ok(Outcome {
                    confirmed: true,
                    written: false,
                    ring: now.ring,
                });
            }
            if scoped.is_some_and(|frame| frame != now.ring) {
                return Ok(Outcome {
                    confirmed: false,
                    written: false,
                    ring: now.ring,
                });
            }
            self.write(config, &snapshot, scoped)
        });
        let mut st = self.state();
        match &result {
            Ok(o) if o.confirmed => {
                st.recovery = None;
                st.active = None;
                st.scoped_frame = None;
                st.restore_failure = None;
            }
            Ok(_) => st.restore_failure = Some(RestoreFailure::Unconfirmed),
            Err(RgbError::Device(e)) => st.restore_failure = Some(RestoreFailure::Device(*e)),
            Err(_) => st.restore_failure = Some(RestoreFailure::Unconfirmed),
        }
        result
    }

    /// Clear stale ownership when a confirmed ANE frame has already been returned to the idle
    /// snapshot (`Ring::OFF`) by Quasar with all kernel triggers free.
    fn reconcile_read(&self, reading: &Reading) {
        if !reading.triggers_free {
            return;
        }
        let mut st = self.state();
        if st.recovery == Some(reading.ring) && st.active.is_some_and(|a| a != reading.ring) {
            st.recovery = None;
            st.active = None;
            st.scoped_frame = None;
            st.restore_failure = None;
            st.expires_at_ms = None;
            st.generation += 1;
        }
    }

    pub fn status(&self, config: &Config) -> Json {
        let full = config.rgb_writes_enabled();
        let writes = config.rgb_preset_enabled();
        let reading = self.read(config);
        if let Ok(r) = &reading {
            self.reconcile_read(r);
        }
        let (active, pending, failure) = {
            let st = self.state();
            (st.active, st.recovery.is_some(), st.restore_failure)
        };
        let mut out = Json::obj().field("checked_at_ms", Json::Num(now_ms()));
        out = match &reading {
            Ok(r) => {
                let controller = if active == Some(r.ring) && !r.ring.is_off() {
                    "ane"
                } else if r.ring.is_off() {
                    "idle"
                } else if pending {
                    "unknown"
                } else {
                    "quasar"
                };
                out.field("state", Json::str("ok"))
                    .field("ring", ring_json(&r.ring, r.max.unwrap_or(MAX_RAW as u16)))
                    .field("controller", Json::str(controller))
                    .field("triggers_free", Json::Bool(r.triggers_free))
                    .field(
                        "stock_patterns",
                        r.patterns.map_or(Json::Null, |n| Json::Num(n as f64)),
                    )
            }
            Err(e) => out
                .field("state", Json::str(e.id()))
                .field("message", Json::str(RgbError::Device(*e).message())),
        };
        let expires = self.state().expires_at_ms.filter(|_| pending);
        out.field("writes_enabled", Json::Bool(writes))
            .field("preset_only", Json::Bool(!full))
            .field("restore_pending", Json::Bool(pending))
            .field("expires_at_ms", Json::opt_num(expires))
            .field(
                "durations",
                Json::Arr(
                    (if full {
                        &DURATIONS[..]
                    } else {
                        &[PRESET_DURATION]
                    })
                    .iter()
                    .map(|d| Json::Num(*d as f64))
                    .collect(),
                ),
            )
            .field(
                "restore_error",
                failure.map_or(Json::Null, |f| Json::str(f.message())),
            )
            .field("positions", Json::Num(POSITIONS as f64))
            .field("max_brightness", Json::Num(MAX_RAW as f64))
            .field("capabilities", capabilities(reading.is_ok(), full, writes))
            .build()
    }
}

/// Dry run for `GET /api/rgb/plan`: the 18 PWM values a show with these inputs would write.
/// Pure: no transport, no lock, no state; works while writes are locked. `show` builds the same
/// ring with `Ring::from_colors`, so the two can never disagree.
pub fn plan_json(colors: &[[u8; 3]; POSITIONS], percent: u8, writes: bool) -> Option<Json> {
    let ring = Ring::from_colors(colors, percent)?;
    Some(
        Json::obj()
            .field("dry_run", Json::Bool(true))
            .field("sent_to_device", Json::Bool(false))
            .field("writes_enabled", Json::Bool(writes))
            .field(
                "leds",
                Json::Arr(ring.hex().into_iter().map(Json::str).collect()),
            )
            .field(
                "channels",
                Json::Arr(
                    channel_names()
                        .into_iter()
                        .zip(ring.flat())
                        .map(|(n, v)| {
                            Json::obj()
                                .field("name", Json::str(n))
                                .field("value", Json::Num(v as f64))
                                .build()
                        })
                        .collect(),
                ),
            )
            .field(
                "brightness_raw",
                Json::Num(ring.flat().max().unwrap_or(0) as f64),
            )
            .field("brightness_max", Json::Num(MAX_RAW as f64))
            .build(),
    )
}

fn ring_json(r: &Ring, max: u16) -> Json {
    Json::obj()
        .field("kind", Json::str(r.kind()))
        .field(
            "leds",
            Json::Arr(r.hex().into_iter().map(Json::str).collect()),
        )
        .field(
            "brightness_raw",
            Json::Num(r.flat().max().unwrap_or(0) as f64),
        )
        .field("brightness_max", Json::Num(max as f64))
        .build()
}

/// How sure ANE is that the hardware can do it. Never `confirmed` without ANE's own proof.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Support {
    Confirmed,
    Potential,
    Unsupported,
    Unknown,
}

impl Support {
    fn id(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::Potential => "potential",
            Self::Unsupported => "unsupported",
            Self::Unknown => "unknown",
        }
    }
}

fn cap(id: &str, title: &str, support: Support, status: &str, note: &str) -> Json {
    Json::obj()
        .field("id", Json::str(id))
        .field("title", Json::str(title))
        .field("support", Json::str(support.id()))
        .field("status", Json::str(status))
        .field("note", Json::str(note))
        .build()
}

/// The capability matrix. `support` is what the hardware is known to do; `status` is whether ANE offers it now.
pub fn capabilities(readable: bool, writes: bool, preset: bool) -> Json {
    use Support::*;
    let read = if readable { "available" } else { "unavailable" };
    let write = if !readable {
        "unavailable"
    } else if writes {
        "available"
    } else {
        "locked"
    };
    let preset_access = if !readable {
        "unavailable"
    } else if preset {
        "available"
    } else {
        "locked"
    };
    // Notes describe the hardware; whether ANE offers the action is `status`.
    Json::Arr(vec![
        cap("read_state", "Чтение состояния кольца", Confirmed, read,
            "18 каналов sysfs mini2:{red,green,blue}:ring1–6 (драйвер IS31FL3236, ШИМ 0–255) и их триггеры. Только чтение."),
        cap("blue_preset", "Синий #2f54ff · 10 % · 10 с", Confirmed, preset_access,
            "Цвет и автоматический возврат проверены на колонке в ANE-RGB-03. Разрешение основного лаунчера: RGB_PRESET=1."),
        cap("static_color", "Статичный цвет", Confirmed, write,
            "В ANE-06 отдельно проверен красный #ff0000 при 10 %. Любой цвет, яркость и анимации открывает RGB_WRITES=1 в launcher.conf."),
        cap("brightness", "Яркость", Potential, write,
            "Программное масштабирование ШИМ каждого канала 1–100 %. На колонке проверен только уровень 10 %. Атрибут brightness_scale драйвера не трогается."),
        cap("individual_leds", "Отдельные светодиоды (6 позиций)", Potential, write,
            "У каждой позиции свои три канала; штатные анимации Quasar зажигают до 6 разных цветов в кадре. Физический порядок позиций на корпусе не проверен."),
        cap("gradient", "Градиент и радуга (неподвижный кадр)", Potential, write,
            "Один кадр из шести разных цветов — тот же механизм, что и отдельные светодиоды."),
        cap("animations", "Дыхание, пульс, вращение", Potential, "unavailable",
            "Прошивка умеет (smooth, rotate, gradient в файлах .led), но запускает их только Quasar. Потоковая запись кадров через ADB не реализована и не проверена: в ANE — только предпросмотр."),
        cap("music_reactive", "Подсветка под музыку", Unsupported, "unavailable",
            "В Quasar есть внутренняя SpectrogramAnimation (порт 127.0.0.1:9923, протокол не документирован). У ANE нет ни звука, ни API для неё."),
        cap("custom_effects", "Свои временные эффекты через led_util", Unknown, "unavailable",
            "led_util — режим maind; нужен файл .led на колонке, поведение на этой прошивке не проверено (clock_led_util здесь падает). ANE файлы на колонку не кладёт."),
        cap("restore", "Возврат штатной подсветки", Confirmed, preset_access,
            "Физический тест ANE: возврат записал 18 нулей и подтвердил чтением; после него анимация громкости Quasar прошла и погасла как обычно. Анимацию, начатую Quasar позже записи ANE, ANE не перезаписывает."),
        cap("quasar_settings", "Яркость кольца и ночной режим Quasar", Unsupported, "unavailable",
            "Внутренние настройки Quasar (oknixBrightnessHandler, NightModeCapability, night_mode_enabled) приходят из облака Алисы и приложения Яндекса. Локального API нет."),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Mutex as StdMutex};

    fn enabled() -> Config {
        Config {
            device_host: Some("127.0.0.1".into()),
            rgb_writes: true,
            ..Config::default()
        }
    }

    const RED: [u8; 3] = [255, 0, 0];

    /// Fake speaker: 18 channel files and triggers in memory, applying the write script's semantics.
    struct Speaker {
        ring: StdMutex<Ring>,
        triggers: StdMutex<Vec<String>>,
        scripts: StdMutex<Vec<String>>,
        /// Next calls fail with these errors (None = works).
        faults: StdMutex<Vec<Option<DeviceError>>>,
        /// Writes do not stick (Quasar drew in between).
        ignore_writes: StdMutex<bool>,
        pause: StdMutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    }

    impl Speaker {
        fn new() -> Arc<Speaker> {
            Arc::new(Speaker {
                ring: StdMutex::new(Ring::OFF),
                triggers: StdMutex::new(vec!["none".into(); 18]),
                scripts: StdMutex::default(),
                faults: StdMutex::default(),
                ignore_writes: StdMutex::new(false),
                pause: StdMutex::default(),
            })
        }
        fn rgb(self: &Arc<Self>) -> Rgb {
            let me = Arc::clone(self);
            Rgb::build(move |_, script| me.respond(script), false)
        }
        fn writes(&self) -> usize {
            self.scripts
                .lock()
                .unwrap()
                .iter()
                .filter(|s| s.contains("for e in"))
                .count()
        }
        fn calls(&self) -> usize {
            self.scripts.lock().unwrap().len()
        }
        fn ring(&self) -> Ring {
            *self.ring.lock().unwrap()
        }

        fn respond(&self, script: &str) -> Result<String, DeviceError> {
            self.scripts.lock().unwrap().push(script.to_owned());
            let fault = {
                let mut f = self.faults.lock().unwrap();
                if f.is_empty() {
                    None
                } else {
                    f.remove(0)
                }
            };
            if let Some(list) = script.split("for e in ").nth(1) {
                if let Some((entered, release)) = self.pause.lock().unwrap().take() {
                    entered.send(()).unwrap();
                    release.recv().unwrap();
                }
                if self.triggers.lock().unwrap().iter().any(|t| t != "none") {
                    return Ok("ANE_RING_TRIGGER\n".into());
                }
                let mut values = [0u8; 18];
                for (i, pair) in list
                    .split(';')
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .enumerate()
                {
                    assert!(
                        pair.chars().all(|c| c.is_ascii_alphanumeric() || c == ':'),
                        "{pair}"
                    );
                    values[i] = pair.rsplit(':').next().unwrap().parse().unwrap();
                }
                if let Some(e) = fault {
                    return Err(e);
                }
                if !*self.ignore_writes.lock().unwrap() {
                    *self.ring.lock().unwrap() =
                        Ring::parse(&values.map(|v| v.to_string()).join(" ")).unwrap();
                }
            } else if let Some(e) = fault {
                return Err(e);
            }
            let ring: Vec<String> = self.ring().flat().map(|v| v.to_string()).collect();
            Ok(format!(
                "MAX 255\nPATTERNS 31\nRING {}\nTRIG {}\nUTC 1\n",
                ring.join(" "),
                self.triggers.lock().unwrap().join(" ")
            ))
        }
    }

    fn quasar_animation() -> Ring {
        Ring([[0x6b, 0x0f, 0xff]; POSITIONS])
    } // a frame of alice_listening.led

    #[test]
    fn real_reading_parses_and_reports_an_idle_ring() {
        let names = channel_names();
        assert_eq!(names.len(), 18);
        assert_eq!(
            (names[0].as_str(), names[17].as_str()),
            ("red:ring1", "blue:ring6")
        );
        let raw = format!(
            "MAX 255\nPATTERNS 31\nRING {}\nTRIG {}\nUTC 1\n",
            ["0"; 18].join(" "),
            ["none"; 18].join(" ")
        );
        let r = Reading::parse(&raw).unwrap();
        assert!(r.ring.is_off() && r.triggers_free);
        assert_eq!(
            (r.max, r.patterns, r.ring.kind()),
            (Some(255), Some(31), "off")
        );
        assert!(Reading::parse("ANE_RING_MISSING").is_err());
        assert!(Reading::parse("RING 1 2 3\nTRIG none").is_err());
        assert!(Reading::parse(&raw.replace("RING 0 ", "RING 256 ")).is_err());
        let timer = raw.replace("TRIG none", "TRIG timer");
        assert!(!Reading::parse(&timer).unwrap().triggers_free);
    }

    #[test]
    fn colours_are_scaled_and_never_round_a_lit_channel_to_zero() {
        let c = [[255, 128, 1]; POSITIONS];
        assert_eq!(Ring::from_colors(&c, 100).unwrap().0[0], [255, 128, 1]);
        assert_eq!(Ring::from_colors(&c, 10).unwrap().0[0], [26, 13, 1]);
        assert_eq!(Ring::from_colors(&c, 0), None);
        assert_eq!(Ring::from_colors(&c, 101), None);
        let mut mixed = [[0, 0, 0]; POSITIONS];
        mixed[2] = RED;
        let r = Ring::from_colors(&mixed, 50).unwrap();
        assert_eq!(r.kind(), "mixed");
        assert_eq!(r.hex()[2], "#800000");
        assert_eq!(
            Ring::from_colors(&[RED; POSITIONS], 50).unwrap().kind(),
            "solid"
        );
    }

    #[test]
    fn write_script_contains_only_fixed_names_and_numbers_and_is_valid_shell() {
        let s = Ring::from_colors(&[[255, 0, 128]; POSITIONS], 100)
            .unwrap()
            .write_script();
        assert!(s.contains("red:ring1:255") && s.contains("blue:ring6:128"));
        let list = s
            .split("for e in ")
            .nth(1)
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        assert_eq!(list.split_whitespace().count(), 18);
        assert!(
            list.split_whitespace()
                .all(|p| p.chars().all(|c| c.is_ascii_alphanumeric() || c == ':')),
            "{list}"
        );
        assert!(
            s.find("ANE_RING_TRIGGER").unwrap() < s.find("for e in").unwrap(),
            "triggers are checked before any write"
        );
        for script in [s.as_str(), &format!("{READ}{RING}")] {
            let out = std::process::Command::new("sh")
                .args(["-n", "-c", script])
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        assert!(
            !format!("{READ}{RING}")
                .replace("2>/dev/null", "")
                .contains('>'),
            "the read script writes nowhere"
        );
    }

    #[test]
    fn write_script_runs_against_a_fake_sysfs() {
        // Exercise the real shell semantics on a temporary directory instead of the speaker.
        let dir = std::env::temp_dir().join(format!("ane-rgb-{}", std::process::id()));
        for n in channel_names() {
            let d = dir.join(format!("mini2:{n}"));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("brightness"), "0\n").unwrap();
            std::fs::write(d.join("trigger"), "[none] timer heartbeat\n").unwrap();
        }
        let ring = Ring::from_colors(&[[10, 20, 30]; POSITIONS], 100).unwrap();
        let script = ring
            .write_script()
            .replace(SYSFS, &format!("{}/mini2:", dir.display()))
            .replace(
                "/sys/class/leds/mini2:",
                &format!("{}/mini2:", dir.display()),
            );
        let out = std::process::Command::new("sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let back = text
            .lines()
            .find_map(|l| l.strip_prefix("RING"))
            .and_then(Ring::parse)
            .unwrap();
        assert_eq!(back, ring, "{text}");
        assert!(
            text.contains(&format!("TRIG {}", ["none"; 18].join(" "))),
            "{text}"
        );
        std::fs::write(dir.join("mini2:green:ring4/trigger"), "none [timer]\n").unwrap();
        std::fs::write(dir.join("mini2:red:ring1/brightness"), "7\n").unwrap();
        let out = std::process::Command::new("sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("ANE_RING_TRIGGER"));
        assert_eq!(
            std::fs::read_to_string(dir.join("mini2:red:ring1/brightness")).unwrap(),
            "7\n",
            "nothing written"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_need_the_owner_flag_and_valid_input() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        for cfg in [
            Config {
                rgb_writes: false,
                ..enabled()
            },
            Config {
                allow_lan: true,
                ..enabled()
            },
            Config {
                clock_writes: true,
                rgb_writes: false,
                ..enabled()
            },
        ] {
            assert_eq!(
                rgb.show(&cfg, &[RED; POSITIONS], 50, 300).err(),
                Some(RgbError::Locked)
            );
            assert_eq!(rgb.restore(&cfg).err(), Some(RgbError::Locked));
        }
        assert_eq!(
            rgb.show(&enabled(), &[RED; POSITIONS], 0, 300).err(),
            Some(RgbError::Invalid)
        );
        assert_eq!(speaker.calls(), 0, "nothing reaches the speaker");
        assert!(!Config::default().rgb_writes_enabled(), "off by default");
    }

    #[test]
    fn scoped_preset_is_exact_and_auto_restores_only_its_frame() {
        let config = Config {
            rgb_writes: false,
            rgb_preset: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        for (colors, brightness, duration) in [
            ([RED; POSITIONS], 10, 10),
            (PRESET_COLOR, 11, 10),
            (PRESET_COLOR, 10, 60),
        ] {
            assert_eq!(
                rgb.show(&config, &colors, brightness, duration).err(),
                Some(RgbError::Locked)
            );
        }
        assert_eq!(speaker.calls(), 0);
        let shown = rgb.show(&config, &PRESET_COLOR, 10, 10).unwrap();
        assert!(shown.confirmed);
        assert_eq!(shown.ring, Ring([[5, 8, 26]; POSITIONS]));
        assert_eq!(
            rgb.show(&config, &PRESET_COLOR, 10, 10).err(),
            Some(RgbError::Busy)
        );
        assert!(rgb.expire(&config, generation(&rgb)));
        assert_eq!(speaker.ring(), Ring::OFF);
        assert_eq!(speaker.writes(), 2);
        assert!(rgb.release(&config));
        assert_eq!(speaker.writes(), 2);
    }

    #[test]
    fn scoped_preset_will_not_clear_an_unknown_frame_after_an_unconfirmed_show() {
        let config = Config {
            rgb_writes: false,
            rgb_preset: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        *speaker.ignore_writes.lock().unwrap() = true;
        assert!(!rgb.show(&config, &PRESET_COLOR, 10, 10).unwrap().confirmed);
        let native = quasar_animation();
        *speaker.ring.lock().unwrap() = native;
        assert!(rgb.expire(&config, generation(&rgb)));
        assert_eq!(speaker.ring(), native);
        assert_eq!(speaker.writes(), 1);
        assert!(!rgb.release(&config));
        assert_eq!(speaker.writes(), 1);
        assert!(rgb.state().recovery.is_some());
    }

    #[test]
    fn scoped_preset_schedules_the_real_ten_second_timer_with_fake_transport() {
        let config = Config {
            rgb_writes: false,
            rgb_preset: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let fake = Arc::clone(&speaker);
        let (tx, rx) = mpsc::channel();
        let rgb = Rgb::with_transport(move |_, script| {
            let result = fake.respond(script);
            if script.contains("for e in ") {
                tx.send(Instant::now()).unwrap();
            }
            result
        });
        assert!(rgb.show(&config, &PRESET_COLOR, 10, 10).unwrap().confirmed);
        let shown = rx.try_recv().unwrap();
        let restored = rx.recv_timeout(Duration::from_secs(13)).unwrap();
        assert!(restored.duration_since(shown) >= Duration::from_millis(9900));
        assert_eq!(speaker.ring(), Ring::OFF);
        assert!(rgb.release(&config));
        assert_eq!(speaker.writes(), 2);
    }

    #[test]
    fn scoped_preset_does_not_confirm_a_partial_restore_as_native() {
        let config = Config {
            rgb_writes: false,
            rgb_preset: true,
            ..enabled()
        };
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        assert!(rgb.show(&config, &PRESET_COLOR, 10, 10).unwrap().confirmed);
        *speaker.ignore_writes.lock().unwrap() = true;
        assert!(!rgb.restore(&config).unwrap().confirmed);
        speaker.ring.lock().unwrap().0[0][0] = 0;
        assert!(!rgb.release(&config));
        assert!(rgb.state().recovery.is_some());
        assert_eq!(speaker.writes(), 2);
    }

    #[test]
    fn show_is_confirmed_by_read_back_and_restore_returns_the_dark_ring() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        let out = rgb.show(&cfg, &[RED; POSITIONS], 20, 300).unwrap();
        assert!(out.confirmed && out.written);
        assert_eq!(speaker.ring().0[5], [51, 0, 0]);
        let status = rgb.status(&cfg).render();
        assert!(
            status.contains(r#""controller":"ane""#)
                && status.contains(r#""restore_pending":true"#),
            "{status}"
        );
        assert!(status.contains(r##""leds":["#330000""##), "{status}");
        let back = rgb.restore(&cfg).unwrap();
        assert!(back.confirmed && back.written);
        assert!(speaker.ring().is_off());
        assert_eq!(rgb.restore(&cfg).err(), Some(RgbError::NoSnapshot));
        assert!(rgb.status(&cfg).render().contains(r#""controller":"idle""#));
    }

    #[test]
    fn never_draws_over_a_quasar_animation_or_a_kernel_trigger() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        *speaker.ring.lock().unwrap() = quasar_animation();
        assert_eq!(
            rgb.show(&enabled(), &[RED; POSITIONS], 50, 300).err(),
            Some(RgbError::QuasarActive)
        );
        assert_eq!(speaker.writes(), 0);
        assert!(rgb
            .status(&enabled())
            .render()
            .contains(r#""controller":"quasar""#));
        *speaker.ring.lock().unwrap() = Ring::OFF;
        speaker.triggers.lock().unwrap()[4] = "timer".into();
        assert_eq!(
            rgb.show(&enabled(), &[RED; POSITIONS], 50, 300).err(),
            Some(RgbError::Triggered)
        );
        assert_eq!(speaker.writes(), 0);
        assert!(speaker.ring().is_off());
    }

    #[test]
    fn restore_leaves_an_animation_quasar_started_since() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        rgb.show(&cfg, &[RED; POSITIONS], 50, 300).unwrap();
        *speaker.ring.lock().unwrap() = quasar_animation(); // "Алиса" was called
        let writes = speaker.writes();
        let out = rgb.restore(&cfg).unwrap();
        assert!(!out.written && out.confirmed);
        assert_eq!(speaker.writes(), writes);
        assert_eq!(
            speaker.ring(),
            quasar_animation(),
            "Quasar's frame untouched"
        );
        assert_eq!(rgb.restore(&cfg).err(), Some(RgbError::NoSnapshot));
    }

    #[test]
    fn a_failed_or_unconfirmed_restore_keeps_the_snapshot() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        rgb.show(&cfg, &[RED; POSITIONS], 50, 300).unwrap();
        speaker
            .faults
            .lock()
            .unwrap()
            .extend([None, Some(DeviceError::Offline)]); // read ok, write lost
        assert_eq!(
            rgb.restore(&cfg).err(),
            Some(RgbError::Device(DeviceError::Offline))
        );
        assert!(rgb
            .status(&cfg)
            .render()
            .contains(DeviceError::Offline.message()));
        *speaker.ignore_writes.lock().unwrap() = true;
        assert!(!rgb.restore(&cfg).unwrap().confirmed);
        assert!(rgb
            .status(&cfg)
            .render()
            .contains(r#""restore_pending":true"#));
        *speaker.ignore_writes.lock().unwrap() = false;
        assert!(rgb.restore(&cfg).unwrap().confirmed, "repeat is safe");
        assert!(speaker.ring().is_off());
    }

    #[test]
    fn a_failed_show_keeps_the_snapshot_and_a_second_show_does_not_replace_it() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        speaker
            .faults
            .lock()
            .unwrap()
            .extend([None, Some(DeviceError::Failed)]);
        assert!(rgb.show(&cfg, &[RED; POSITIONS], 50, 300).is_err());
        assert!(rgb
            .status(&cfg)
            .render()
            .contains(r#""restore_pending":true"#));
        rgb.show(&cfg, &[[0, 0, 255]; POSITIONS], 50, 300).unwrap();
        rgb.show(&cfg, &[[0, 255, 0]; POSITIONS], 50, 300).unwrap(); // ANE's own frame is not "Quasar"
        rgb.restore(&cfg).unwrap();
        assert!(
            speaker.ring().is_off(),
            "the snapshot is still the dark ring"
        );
    }

    #[test]
    fn concurrent_operations_are_rejected_not_interleaved() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *speaker.pause.lock().unwrap() = Some((entered_tx, release_rx));
        let first = {
            let (r, c) = (rgb.clone(), cfg.clone());
            std::thread::spawn(move || r.show(&c, &[RED; POSITIONS], 50, 300))
        };
        entered_rx.recv().unwrap();
        let calls = speaker.calls();
        assert_eq!(
            rgb.show(&cfg, &[[0, 0, 255]; POSITIONS], 50, 300).err(),
            Some(RgbError::Busy)
        );
        assert_eq!(rgb.restore(&cfg).err(), Some(RgbError::Busy));
        assert_eq!(speaker.calls(), calls);
        release_tx.send(()).unwrap();
        assert!(first.join().unwrap().unwrap().confirmed);
        assert_eq!(speaker.ring().0[0], [128, 0, 0]);
    }

    fn generation(rgb: &Rgb) -> u64 {
        rgb.state().generation
    }

    #[test]
    fn every_colour_is_bounded_and_given_back_when_its_timer_runs_out() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        for d in [0, 30, 301, 3600] {
            assert_eq!(
                rgb.show(&cfg, &[RED; POSITIONS], 50, d).err(),
                Some(RgbError::Invalid)
            );
        }
        assert_eq!(
            speaker.calls(),
            0,
            "an unbounded request never reaches the speaker"
        );
        rgb.show(&cfg, &[RED; POSITIONS], 50, 60).unwrap();
        let g = generation(&rgb);
        assert!(rgb.status(&cfg).render().contains(r#""expires_at_ms":"#));
        assert!(rgb.expire(&cfg, g));
        assert!(
            speaker.ring().is_off(),
            "the ring is back as it was before ANE"
        );
        assert!(!rgb.state().recovery.is_some());
        assert!(rgb
            .status(&cfg)
            .render()
            .contains(r#""expires_at_ms":null"#));
        assert!(!rgb.expire(&cfg, g), "a timer acts once");
    }

    #[test]
    fn an_old_timer_never_ends_a_newer_colour() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        rgb.show(&cfg, &[RED; POSITIONS], 50, 60).unwrap();
        let old = generation(&rgb);
        rgb.show(&cfg, &[[0, 0, 255]; POSITIONS], 50, 900).unwrap();
        let writes = speaker.writes();
        assert!(!rgb.expire(&cfg, old));
        assert_eq!(speaker.writes(), writes);
        assert_eq!(speaker.ring().0[0], [0, 0, 128]);
        // A manual restore also ends the newer timer.
        let newer = generation(&rgb);
        rgb.restore(&cfg).unwrap();
        assert!(!rgb.expire(&cfg, newer));
    }

    #[test]
    fn a_timer_leaves_a_ring_someone_else_has_drawn_since() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        rgb.show(&cfg, &[RED; POSITIONS], 50, 300).unwrap();
        let g = generation(&rgb);
        *speaker.ring.lock().unwrap() = Ring([[0, 90, 200]; POSITIONS]); // Quasar or Spotiya
        let writes = speaker.writes();
        assert!(rgb.expire(&cfg, g));
        assert_eq!(
            speaker.writes(),
            writes,
            "nothing written over their animation"
        );
        assert!(rgb.state().recovery.is_none(), "ANE has let go");
    }

    #[test]
    fn release_gives_the_ring_back_and_writes_nothing_without_a_session() {
        let speaker = Speaker::new();
        let rgb = speaker.rgb();
        let cfg = enabled();
        assert!(rgb.release(&cfg));
        assert_eq!(speaker.calls(), 0);
        rgb.show(&cfg, &[RED; POSITIONS], 50, 900).unwrap();
        let g = generation(&rgb);
        assert!(rgb.release(&cfg));
        assert!(speaker.ring().is_off());
        assert!(!rgb.expire(&cfg, g), "the timer is void after release");
    }

    #[test]
    fn plan_is_pure_and_matches_what_show_writes() {
        let red = [[255, 0, 0]; POSITIONS];
        let json = plan_json(&red, 10, false).unwrap().render();
        assert!(json.contains(r#""dry_run":true,"sent_to_device":false,"writes_enabled":false"#));
        assert!(
            json.contains(r#"{"name":"red:ring1","value":26}"#),
            "{json}"
        );
        assert!(json.contains(r#"{"name":"green:ring6","value":0}"#));
        assert_eq!(json.matches(r#""name":"#).count(), 18);
        assert!(plan_json(&red, 0, true).is_none());
        assert!(plan_json(&red, 101, true).is_none());

        let speaker = Speaker::new();
        speaker.rgb().show(&enabled(), &red, 10, 300).unwrap();
        assert_eq!(speaker.ring(), Ring::from_colors(&red, 10).unwrap());
    }

    #[test]
    fn capability_matrix_never_claims_unverified_writes() {
        let speaker = Speaker::new();
        let locked = speaker
            .rgb()
            .status(&Config {
                rgb_writes: false,
                ..enabled()
            })
            .render();
        let entry = |json: &str, id: &str| {
            let at = json.find(&format!(r#""id":"{id}""#)).unwrap();
            json[at..].split('}').next().unwrap().to_string()
        };
        assert!(
            entry(&locked, "read_state").contains(r#""support":"confirmed","status":"available""#)
        );
        // Historical static color and the scoped blue preset each have physical evidence.
        for id in ["blue_preset", "static_color", "restore"] {
            assert!(
                entry(&locked, id).contains(r#""support":"confirmed","status":"locked""#),
                "{id}"
            );
        }
        for id in ["brightness", "individual_leds", "gradient"] {
            assert!(
                entry(&locked, id).contains(r#""support":"potential","status":"locked""#),
                "{id}"
            );
        }
        for (id, support) in [
            ("animations", "potential"),
            ("music_reactive", "unsupported"),
            ("custom_effects", "unknown"),
            ("quasar_settings", "unsupported"),
        ] {
            assert!(
                entry(&locked, id)
                    .contains(&format!(r#""support":"{support}","status":"unavailable""#)),
                "{id}"
            );
        }
        assert_eq!(
            locked.matches(r#""support":"confirmed""#).count(),
            4,
            "only what ANE proved on the speaker"
        );
        let open = speaker.rgb().status(&enabled()).render();
        assert!(
            entry(&open, "animations").contains(r#""status":"unavailable""#),
            "never offered, even with writes on"
        );
        let offline = Rgb::with_transport(|_, _| Err(DeviceError::Offline))
            .status(&enabled())
            .render();
        assert!(offline.contains(r#""state":"offline""#));
        assert!(entry(&offline, "static_color").contains(r#""status":"unavailable""#));
    }
}
