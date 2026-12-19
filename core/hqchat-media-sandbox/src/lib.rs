//! Media from other people is decoded in a separate, confined process: if a
//! decoder is exploited, the attacker holds a process that can read its
//! stdin, write its stdout and exit, for a few seconds, and nothing else.
//!
//! - [`frame`]: the request and response bytes between app and worker.
//! - [`confine`]: what the worker does to itself before reading input.
//! - [`worker`]: the worker's loop of one job: [`jpeg`] decoding and
//!   [`text`] cleaning.
//! - [`supervisor`]: the app's side, with the wall-clock deadline.
//! - [`validate`]: the checks on a worker's output before the app uses it.
//!
//! One worker process per job. The app accepts a worker's answer only when
//! the worker reports the confinement this platform requires
//! ([`Sandbox::required_confinement`]): full confinement on Linux, and no
//! other platform yet.

pub mod confine;
pub mod frame;
pub mod jpeg;
pub mod supervisor;
pub mod text;
pub mod validate;
pub mod worker;

pub use frame::{Confinement, Job, JobError, Output};
pub use supervisor::{Sandbox, SandboxError};
pub use validate::Limits;
