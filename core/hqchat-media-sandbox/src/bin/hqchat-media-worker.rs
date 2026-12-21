//! The media worker: confines itself, then serves one job from stdin to
//! stdout (see the `hqchat_media_sandbox` crate).
//!
//! ```text
//! hqchat-media-worker --memory-mib <64..=4096> --cpu-seconds <1..=600>
//! hqchat-media-worker --memory-mib <n> --cpu-seconds <n> --probe-open <path>
//! ```
//!
//! `--probe-open` confines the worker and then tries to open a file, so a
//! test can see confinement stop it: under the seccomp filter the open kills
//! the process. It reads no input.

use std::io;
use std::process::ExitCode;

use hqchat_media_sandbox::confine::{self, Caps};
use hqchat_media_sandbox::worker;

/// Exit codes the supervisor can tell apart in a test.
const BAD_ARGUMENTS: u8 = 2;
const CONFINEMENT_FAILED: u8 = 3;
const SERVE_FAILED: u8 = 4;
const PROBE_DENIED: u8 = 5;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some((caps, probe)) = parse(&args) else {
        return ExitCode::from(BAD_ARGUMENTS);
    };
    let Ok(confinement) = confine::apply(caps) else {
        return ExitCode::from(CONFINEMENT_FAILED);
    };
    if let Some(path) = probe {
        return match std::fs::File::open(path) {
            Ok(_) => ExitCode::SUCCESS,
            Err(_) => ExitCode::from(PROBE_DENIED),
        };
    }
    match worker::serve(io::stdin().lock(), io::stdout().lock(), confinement) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(SERVE_FAILED),
    }
}

/// The caps, and the path for `--probe-open` if given. Anything else, in
/// any other order, is refused.
fn parse(args: &[String]) -> Option<(Caps, Option<&str>)> {
    let (caps, probe) = match args {
        [m, mem, c, cpu] if m == "--memory-mib" && c == "--cpu-seconds" => ((mem, cpu), None),
        [m, mem, c, cpu, p, path]
            if m == "--memory-mib" && c == "--cpu-seconds" && p == "--probe-open" =>
        {
            ((mem, cpu), Some(path.as_str()))
        }
        _ => return None,
    };
    let memory_mib = number(caps.0, 64, 4096)?;
    let cpu_seconds = number(caps.1, 1, 600)?;
    Some((
        Caps {
            memory_mib,
            cpu_seconds,
        },
        probe,
    ))
}

fn number(text: &str, min: u32, max: u32) -> Option<u32> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok().filter(|n| (min..=max).contains(n))
}
