//! The media worker built for `wasm32-wasip1`: iOS translates it to C with
//! wasm2c and runs it in the app's process, one fresh instance per job (see
//! `hqchat-media-wasm-host`). It reads one request from standard input and
//! writes the answer to standard output, the same frames the worker process
//! serves on Android and the desktop.
//!
//! Its confinement is the module's: a linear memory the host bounds-checks,
//! and no import beyond what the host gives it (stdin, stdout and exit; every
//! other WASI call fails). It claims [`Confinement::Wasm`].

use std::io;
use std::process::ExitCode;

use hqchat_media_sandbox::Confinement;
use hqchat_media_sandbox::worker;

fn main() -> ExitCode {
    match worker::serve(io::stdin().lock(), io::stdout().lock(), Confinement::Wasm) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
