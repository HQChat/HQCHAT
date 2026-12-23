//! Media from other people is read in a separate, confined process: if a
//! decoder or parser is exploited, the attacker holds a process that can read its
//! stdin, write its stdout and exit, for a few seconds, and nothing else.
//!
//! - [`frame`]: the request and response bytes between app and worker.
//! - [`confine`]: what the worker does to itself before reading input.
//! - [`worker`]: the worker's loop of one job: [`jpeg`] decoding, [`text`]
//!   cleaning, [`encode`] (what the app sends) and [`playable`] (the check
//!   of a video file's structure before the platform's player reads it; the
//!   file comes as a [`sparse`] input).
//! - [`host`]: the app's side of a job, whatever carries the bytes.
//! - [`supervisor`]: carries them to a child process, with the wall-clock
//!   deadline (desktop).
//! - [`validate`]: the checks on a worker's output before the app uses it.
//!
//! One worker process per job. The app accepts a worker's answer only when
//! the worker reports the confinement this platform requires
//! ([`Sandbox::required_confinement`]): full confinement on Linux. On
//! Android the app runs [`worker::respond`] in an isolated service process
//! and requires [`Confinement::Isolated`].

pub mod confine;
pub mod encode;
pub mod frame;
pub mod host;
pub mod jpeg;
pub mod playable;
pub mod sparse;
pub mod supervisor;
pub mod text;
pub mod validate;
pub mod worker;

pub use frame::{Confinement, Job, JobError, Output};
pub use supervisor::{Sandbox, SandboxError};
pub use validate::Limits;
