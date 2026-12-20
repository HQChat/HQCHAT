//! The iOS media sandbox: the media worker (`hqchat-media-wasm`), built as
//! WebAssembly, metered by `hqchat-wasm-fuel` and translated to C by wasm2c
//! (`generate.sh`), runs here in the app's own process, a fresh instance per
//! job. iOS starts no child processes, so this stands where Android has its
//! isolated process and the desktop its confined worker.
//!
//! What confines the worker is the translation: its memory is its own
//! bounds-checked linear memory, capped at 768 MiB; it calls nothing but the
//! WASI functions `csrc/host.c` gives it (its request in, its answer out, the
//! time); its loops burn fuel and its calls count depth, so it can neither run
//! nor recurse without bound. A fault, a panic or an empty tank traps, and the
//! trap ends the job, not the app.
//!
//! The answer is the worker's frame, as untrusted as one from a process:
//! `hqchat_media_sandbox::host::accept` checks it.
//!
//! The one `unsafe` block is the call into the translated worker, and says
//! why it is sound.

use std::thread;

/// Whether this build carries the translated worker. Without it (any build
/// but iOS that did not run `generate.sh`) every job fails with
/// [`WasmError::Unavailable`].
pub const AVAILABLE: bool = cfg!(hq_media_wasm);

/// Loop iterations a job may run per second of CPU its limits allow. The
/// media jobs burn about 220 million a second on an Apple M-series core
/// (720p AV1, its keyframes, AAC), so a job gets roughly its CPU limit of
/// time there, and longer on a slower phone. A real job is far inside it:
/// 30 frames of 720p take 114 million, 2% of a video job's 20 s.
pub const FUEL_PER_CPU_SECOND: u64 = 250_000_000;

/// The stack the job's thread gets: the translated worker's calls run on it,
/// up to 500 deep, and rav1d's frames are large.
const STACK_BYTES: usize = 64 * 1024 * 1024;

/// Why a job produced no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WasmError {
    /// This build has no translated worker.
    #[error("this build has no media sandbox")]
    Unavailable,
    /// The worker trapped: a fault, a panic, no fuel or call depth left, or
    /// no memory. The code is wasm2c's trap number.
    #[error("the media sandbox stopped the job (trap {0})")]
    Trapped(u32),
    /// The worker exited with a non-zero code.
    #[error("the media worker exited with {0}")]
    Exited(u32),
    /// The worker wrote more than the answer cap.
    #[error("the media worker's answer was too long")]
    AnswerTooLong,
    /// There was no memory for a new instance.
    #[error("no memory for the media sandbox")]
    NoMemory,
    /// The job's thread could not start, or died.
    #[error("the media sandbox could not run the job")]
    Thread,
}

impl WasmError {
    /// wasm2c's number for running out of fuel or hitting `unreachable`
    /// (the fuel meter's trap; a Rust panic in the worker also ends there).
    pub const TRAP_UNREACHABLE: u32 = 5;
}

/// Runs the worker on one request frame, in a fresh instance on its own
/// thread, with `fuel` loop iterations, and returns its answer frame, at most
/// `answer_cap` bytes.
pub fn respond(request: &[u8], answer_cap: usize, fuel: u64) -> Result<Vec<u8>, WasmError> {
    if !AVAILABLE {
        return Err(WasmError::Unavailable);
    }
    let request = request.to_vec();
    thread::Builder::new()
        .name("hqchat-media-wasm".into())
        .stack_size(STACK_BYTES)
        .spawn(move || run(&request, answer_cap, fuel))
        .map_err(|_| WasmError::Thread)?
        .join()
        .map_err(|_| WasmError::Thread)?
}

#[cfg(hq_media_wasm)]
mod ffi {
    unsafe extern "C" {
        /// See `csrc/host.c`.
        pub fn hq_media_wasm_run(
            request: *const u8,
            request_len: usize,
            answer: *mut u8,
            answer_cap: usize,
            answer_len: *mut usize,
            fuel: u64,
            detail: *mut u32,
        ) -> i32;
    }
}

/// `csrc/host.c`'s results.
#[cfg(hq_media_wasm)]
const DONE: i32 = 0;
#[cfg(hq_media_wasm)]
const TRAPPED: i32 = 1;
#[cfg(hq_media_wasm)]
const EXITED: i32 = 2;
#[cfg(hq_media_wasm)]
const ANSWER_TOO_LONG: i32 = 3;

#[cfg(hq_media_wasm)]
fn run(request: &[u8], answer_cap: usize, fuel: u64) -> Result<Vec<u8>, WasmError> {
    let mut answer = vec![0u8; answer_cap];
    let mut len: usize = 0;
    let mut detail: u32 = 0;
    // SAFETY: `request` is valid for reads of `request.len()` bytes and
    // `answer` for writes of `answer.len()` bytes for the whole call; `len`
    // and `detail` are valid for one write each. host.c writes only inside
    // those bounds, keeps no pointer after it returns, and catches every
    // trap of the worker itself (its longjmp never crosses this frame).
    let code = unsafe {
        ffi::hq_media_wasm_run(
            request.as_ptr(),
            request.len(),
            answer.as_mut_ptr(),
            answer.len(),
            &mut len,
            fuel,
            &mut detail,
        )
    };
    match code {
        DONE => {
            answer.truncate(len);
            Ok(answer)
        }
        TRAPPED => Err(WasmError::Trapped(detail)),
        EXITED => Err(WasmError::Exited(detail)),
        ANSWER_TOO_LONG => Err(WasmError::AnswerTooLong),
        _ => Err(WasmError::NoMemory),
    }
}

#[cfg(not(hq_media_wasm))]
fn run(_request: &[u8], _answer_cap: usize, _fuel: u64) -> Result<Vec<u8>, WasmError> {
    Err(WasmError::Unavailable)
}
