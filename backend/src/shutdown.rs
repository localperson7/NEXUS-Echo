//! Give the clock and the ring back when the backend stops.
//!
//! systemd (`alice-off`, `alice-restart`) stops the backend with SIGTERM, a terminal with SIGINT.
//! The handler only sets a flag (async-signal-safe); a watcher thread then asks the clock and the
//! ring to put back what ANE changed, waits at most `RELEASE_BUDGET`, and exits. If ANE owns
//! nothing, nothing is sent to the speaker. If the backend is killed outright, Quasar still
//! redraws the time at the next minute and its next animation replaces a static ring colour.

use crate::api::AppState;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    time::Duration,
};

const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;
/// Release is best effort: never hold up a stop longer than this.
pub const RELEASE_BUDGET: Duration = Duration::from_secs(20);

static STOP: AtomicBool = AtomicBool::new(false);

pub(crate) fn stopping() -> bool {
    STOP.load(Ordering::SeqCst)
}

extern "C" fn on_signal(_: i32) {
    STOP.store(true, Ordering::SeqCst);
}

extern "C" {
    fn signal(signum: i32, handler: extern "C" fn(i32)) -> usize;
}

/// What ANE gave back, for the log.
#[derive(Debug, PartialEq, Eq)]
pub struct Released {
    pub clock: bool,
    pub rgb: bool,
}

/// Put back what ANE changed. Each part is skipped (no speaker call) while its writes are locked:
/// nothing can be owned then.
pub fn release(state: &AppState) -> Released {
    std::thread::scope(|scope| {
        let clock =
            scope.spawn(|| !state.config.clock_dim_enabled() || state.clock.release(&state.config));
        let rgb = !state.config.rgb_preset_enabled() || state.rgb.release(&state.config);
        Released {
            clock: clock.join().unwrap_or(false),
            rgb,
        }
    })
}

/// Install the handlers and the watcher. Call once, before serving.
pub fn install(state: Arc<AppState>) {
    // SAFETY: `on_signal` only stores to an atomic, which is async-signal-safe.
    unsafe {
        signal(SIGINT, on_signal);
        signal(SIGTERM, on_signal);
    }
    std::thread::spawn(move || {
        while !stopping() {
            std::thread::sleep(Duration::from_millis(200));
        }
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(release(&state));
        });
        let released = match rx.recv_timeout(RELEASE_BUDGET) {
            Ok(r) => {
                eprintln!(
                    "ane-backend: stopping; clock released={}, ring released={}",
                    r.clock, r.rgb
                );
                r.clock && r.rgb
            }
            Err(_) => {
                eprintln!("ane-backend: stopping; release did not finish in time");
                false
            }
        };
        std::process::exit(i32::from(!released));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{clock::Clock, config::Config, device::DeviceError, rgb::Rgb};
    use std::sync::Mutex;

    #[test]
    fn locked_writes_mean_no_speaker_call_on_stop() {
        let calls = Arc::new(Mutex::new(0usize));
        let (a, b) = (Arc::clone(&calls), Arc::clone(&calls));
        let mut state = AppState::new(
            Config {
                device_host: Some("127.0.0.1".into()),
                ..Config::default()
            },
            true,
        );
        state.clock = Clock::with_transport(move |_, _| {
            *a.lock().unwrap() += 1;
            Err(DeviceError::Offline)
        });
        state.rgb = Rgb::with_transport(move |_, _| {
            *b.lock().unwrap() += 1;
            Err(DeviceError::Offline)
        });
        assert_eq!(
            release(&state),
            Released {
                clock: true,
                rgb: true
            }
        );
        assert_eq!(*calls.lock().unwrap(), 0);
        // Writes on but nothing owned: still nothing sent.
        state.config.clock_writes = true;
        state.config.rgb_writes = true;
        assert_eq!(
            release(&state),
            Released {
                clock: true,
                rgb: true
            }
        );
        assert_eq!(*calls.lock().unwrap(), 0);
    }
}
