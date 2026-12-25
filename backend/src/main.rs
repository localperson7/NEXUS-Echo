use ane_backend::{api::AppState, config::Config, server};
use std::net::TcpListener;
use std::sync::Arc;

fn main() {
    let (config, config_path) = match Config::load() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("ane-backend: configuration error: {e}");
            std::process::exit(2);
        }
    };

    let listener = match TcpListener::bind(config.bind) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("ane-backend: cannot bind {}: {e}", config.bind);
            std::process::exit(1);
        }
    };

    eprintln!("Untitled Echo backend v{}", ane_backend::api::VERSION);
    eprintln!("  UI/API:   http://{}/", config.bind);
    match &config_path {
        Some(p) => eprintln!("  config:   {}", p.display()),
        None => eprintln!("  config:   (none found — using defaults + ANE_* env)"),
    }
    match &config.device_host {
        // The address stays out of logs: it is in the config file for whoever needs it.
        Some(_) => eprintln!(
            "  device:   configured (adb {}, ssh {}, luna {})",
            config.adb_port, config.ssh_port, config.luna_port
        ),
        None => {
            eprintln!("  device:   not configured (set ANE_DEVICE_HOST) — demo mode still works")
        }
    }
    eprintln!("  static:   {}", config.static_dir.display());
    if config.allow_lan {
        eprintln!("  WARNING:  ANE_ALLOW_LAN=1 — the panel is reachable from your network");
    }

    let state = Arc::new(AppState::new(config, config_path.is_some()));
    // On SIGTERM/SIGINT: give back the clock and the ring if ANE changed them, then exit.
    ane_backend::shutdown::install(Arc::clone(&state));
    server::serve(listener, state);
}
