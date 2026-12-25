//! Animations of the ring. The frames are computed here, the loop runs on the speaker itself, so
//! nothing is streamed over the network. Only numbers and fixed names reach its shell.
//! The loop reads the ring before every frame and leaves at once when someone else (Alice) has
//! drawn on it; it also ends by itself when its time is up.

use super::*;

pub const EFFECTS: [&str; 6] = ["spin", "breathe", "rainbow", "wave", "blink", "timer"];
pub const SPEEDS_US: [u64; 5] = [220_000, 150_000, 100_000, 70_000, 45_000];
const PID: &str = "/tmp/ane-ring.pid";
const FILE: &str = "/tmp/ane-ring.sh";
/// The speaker's adbd refuses long commands, so the loop is sent in pieces.
const PIECE: usize = 2500;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Animation {
    pub effect: &'static str,
    pub colors: [[u8; 3]; 2],
    pub percent: u8,
    /// 1 (slow) to 5 (fast).
    pub speed: u8,
    pub duration: u64,
}

type Frame = [[u8; 3]; POSITIONS];

fn mix(a: [u8; 3], b: [u8; 3], t: f64) -> [u8; 3] {
    std::array::from_fn(|i| (a[i] as f64 * (1.0 - t) + b[i] as f64 * t).round() as u8)
}

fn hue(turn: f64) -> [u8; 3] {
    let h = (turn.rem_euclid(1.0)) * 6.0;
    let x = (255.0 * (1.0 - (h % 2.0 - 1.0).abs())).round() as u8;
    match h as u8 {
        0 => [255, x, 0],
        1 => [x, 255, 0],
        2 => [0, 255, x],
        3 => [0, x, 255],
        4 => [x, 0, 255],
        _ => [255, 0, x],
    }
}

/// One cycle and the time each of its frames stays, in microseconds.
pub fn frames(a: &Animation) -> (Vec<Frame>, u64) {
    use std::f64::consts::TAU;
    let [one, two] = a.colors;
    let delay = SPEEDS_US[(a.speed.clamp(1, 5) - 1) as usize];
    let dark = [0u8; 3];
    let (cycle, delay): (Vec<Frame>, u64) = match a.effect {
        // A head with a fading tail; the second colour fills the rest.
        "spin" => (
            (0..POSITIONS)
                .map(|step| {
                    std::array::from_fn(|i| {
                        let behind = (step + POSITIONS - i) % POSITIONS;
                        mix(two, one, [1.0, 0.45, 0.15, 0.0, 0.0, 0.0][behind])
                    })
                })
                .collect(),
            delay,
        ),
        "breathe" => (
            (0..20)
                .map(|n| [mix(two, one, 0.5 - 0.5 * (TAU * n as f64 / 20.0).cos()); POSITIONS])
                .collect(),
            delay,
        ),
        "rainbow" => (
            (0..24)
                .map(|n| std::array::from_fn(|i| hue(n as f64 / 24.0 + i as f64 / 6.0)))
                .collect(),
            delay,
        ),
        "wave" => (
            (0..18)
                .map(|n| {
                    std::array::from_fn(|i| {
                        let phase = TAU * (n as f64 / 18.0 - i as f64 / 6.0);
                        mix(one, two, 0.5 - 0.5 * phase.cos())
                    })
                })
                .collect(),
            delay,
        ),
        "blink" => (vec![[one; POSITIONS], [two; POSITIONS]], delay * 4),
        // Six positions go out one by one; the whole duration is one cycle.
        _ => (
            (0..POSITIONS)
                .map(|gone| std::array::from_fn(|i| if i < POSITIONS - gone { one } else { dark }))
                .collect(),
            a.duration * 1_000_000 / POSITIONS as u64,
        ),
    };
    let scaled = cycle
        .into_iter()
        .map(|f| Ring::from_colors(&f, a.percent).map_or([dark; POSITIONS], |r| r.0))
        .collect();
    (scaled, delay)
}

/// The loop the speaker runs.
pub fn script(a: &Animation) -> Option<String> {
    if !EFFECTS.contains(&a.effect) || !(1..=100).contains(&a.percent) || !DURATIONS.contains(&a.duration) {
        return None;
    }
    let (cycle, delay) = frames(a);
    let rounds = (a.duration * 1_000_000).div_ceil(delay * cycle.len() as u64).max(1);
    let body: String = cycle
        .iter()
        .map(|f| {
            let values: Vec<String> = f.iter().flatten().map(u8::to_string).collect();
            format!("f {}\n", values.join(" "))
        })
        .collect();
    Some(format!(
        "C='{names}'\nL={SYSFS}\nLAST=\n\
         z(){{ for c in $C; do echo 0 > $L$c/brightness; done; rm -f {PID}; }}\n\
         f(){{ if [ -n \"$LAST\" ]; then n=; for c in $C; do read v < $L$c/brightness; n=\"$n $v\"; done; [ \"$n\" = \"$LAST\" ] || {{ rm -f {PID}; exit 0; }}; fi\n\
         LAST=; for c in $C; do echo $1 > $L$c/brightness; LAST=\"$LAST $1\"; shift; done; usleep {delay}; }}\n\
         trap 'z; exit 0' TERM INT\nk=0\nwhile [ $k -lt {rounds} ]; do\n{body}k=$((k+1))\ndone\nz\n",
        names = channel_names().join(" "),
    ))
}

/// Commands that put `text` into the file on the speaker, each short enough for its adbd.
pub fn upload(text: &str) -> Vec<String> {
    let mut pieces = vec![String::new()];
    for line in text.lines() {
        if pieces.last().is_some_and(|p| p.len() + line.len() > PIECE) {
            pieces.push(String::new());
        }
        let last = pieces.last_mut().expect("never empty");
        last.push_str(line);
        last.push('\n');
    }
    pieces
        .iter()
        .enumerate()
        .map(|(n, p)| format!("cat {} {FILE} <<'ANE_END'\n{p}ANE_END", if n == 0 { ">" } else { ">>" }))
        .collect()
}

/// Looks at the ring and, when it is dark and free, lets the uploaded loop go.
fn start_script() -> String {
    format!(
        "L={SYSFS}\nif [ -f {PID} ] && kill \"$(cat {PID})\" 2>/dev/null; then usleep 500000; fi\n{GUARD}\
         for n in {names}; do read v < $L$n/brightness; [ \"$v\" = 0 ] || {{ echo ANE_RING_CHANGED; exit 0; }}; done\n\
         setsid sh {FILE} >/dev/null 2>&1 </dev/null &\necho $! > {PID}\nusleep 500000\necho ANE_OK\n",
        names = channel_names().join(" "),
    )
}

fn stop_script() -> String {
    format!("if [ -f {PID} ] && kill \"$(cat {PID})\" 2>/dev/null; then usleep 500000; fi\nrm -f {PID}\necho ANE_OK\n")
}

impl Rgb {
    /// The caller holds `op`. Ends a running loop, which puts the ring dark.
    pub(super) fn stop_animation_locked(&self, config: &Config) -> Result<bool, RgbError> {
        if self.state().animating.is_none() {
            return Ok(false);
        }
        self.forget_reading();
        (self.0.transport)(config, &stop_script()).map_err(RgbError::Device)?;
        self.forget_reading();
        self.state().animating = None;
        Ok(true)
    }

    pub fn animate(&self, config: &Config, a: &Animation) -> Result<(), RgbError> {
        if !config.rgb_writes_enabled() {
            return Err(RgbError::Locked);
        }
        let text = script(a).ok_or(RgbError::Invalid)?;
        let _op = self.lock_op()?;
        if crate::shutdown::stopping() {
            return Err(RgbError::Busy);
        }
        self.stop_animation_locked(config)?;
        // A colour of ours that is still lit goes first; anything else on the ring is Alice's.
        if self.state().recovery.is_some() {
            self.restore_locked(config)?;
        }
        for piece in upload(&text) {
            (self.0.transport)(config, &piece).map_err(RgbError::Device)?;
        }
        // Also ends a loop left by an earlier run of the panel.
        let start = start_script();
        self.forget_reading();
        let raw = (self.0.transport)(config, &start).map_err(RgbError::Device)?;
        self.forget_reading();
        if raw.contains("ANE_RING_CHANGED") {
            return Err(RgbError::QuasarActive);
        }
        if raw.contains("ANE_RING_TRIGGER") {
            return Err(RgbError::Triggered);
        }
        if !raw.contains("ANE_OK") {
            return Err(RgbError::Device(DeviceError::Invalid));
        }
        self.state().animating = Some(now_ms() + a.duration as f64 * 1000.0);
        Ok(())
    }

    pub fn stop_animation(&self, config: &Config) -> Result<(), RgbError> {
        if !config.rgb_writes_enabled() {
            return Err(RgbError::Locked);
        }
        let _op = self.lock_op()?;
        self.forget_reading();
        (self.0.transport)(config, &stop_script()).map_err(RgbError::Device)?;
        self.forget_reading();
        self.state().animating = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all() -> impl Iterator<Item = Animation> {
        EFFECTS.into_iter().map(|effect| Animation {
            effect,
            colors: [[255, 0, 128], [0, 0, 0]],
            percent: 100,
            speed: 3,
            duration: 60,
        })
    }

    #[test]
    fn every_effect_is_short_valid_shell_with_only_numbers_and_fixed_names() {
        for a in all() {
            let text = script(&a).expect(a.effect);
            let check = std::process::Command::new("sh").args(["-n", "-c", &text]).status().unwrap();
            assert!(check.success(), "{}", a.effect);
            let pieces = upload(&text);
            assert!(pieces.iter().all(|p| p.len() < 3200), "{}", a.effect);
            assert!(pieces[0].starts_with("cat > ") && pieces.iter().skip(1).all(|p| p.starts_with("cat >> ")));
        }
    }

    #[test]
    fn frames_respect_brightness_and_the_timer_takes_the_whole_time() {
        for mut a in all() {
            a.percent = 10;
            assert!(frames(&a).0.iter().flatten().flatten().all(|v| *v <= 26), "{}", a.effect);
        }
        let timer = Animation { effect: "timer", colors: [[9, 9, 9], [0; 3]], percent: 100, speed: 1, duration: 60 };
        let (cycle, delay) = frames(&timer);
        assert_eq!(cycle.len() as u64 * delay, 60_000_000);
        assert_eq!(cycle.last().unwrap().iter().filter(|c| **c != [0; 3]).count(), 1);
    }

    #[test]
    fn the_start_names_the_leds_before_it_checks_them() {
        let text = start_script();
        assert!(text.find("L=").unwrap() < text.find("$L$n/trigger").unwrap());
        let check = std::process::Command::new("sh").args(["-n", "-c", &text]).status().unwrap();
        assert!(check.success());
    }

    #[test]
    fn bad_input_makes_no_script() {
        let good = all().next().unwrap();
        assert!(script(&Animation { percent: 0, ..good }).is_none());
        assert!(script(&Animation { duration: 7, ..good }).is_none());
        assert!(script(&Animation { effect: "rm", ..good }).is_none());
    }
}
