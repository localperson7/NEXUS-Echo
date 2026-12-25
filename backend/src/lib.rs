//! Untitled Echo — backend library (prototype ANE-00).
//!
//! Device targets come from local config. Playback uses fixed, opt-in operations.

mod alice_speech;
pub mod api;
mod audio;
mod audio_library;
mod audio_playback;
mod audio_routes;
pub mod clock;
pub mod config;
pub mod device;
pub mod http;
pub mod json;
pub mod probe;
pub mod rgb;
pub mod server;
pub mod shutdown;
mod sound_catalog;
pub mod void;
