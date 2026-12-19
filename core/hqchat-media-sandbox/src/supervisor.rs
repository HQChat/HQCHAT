//! The app's side: start a worker for one job, hand it the input, read its
//! answer under a deadline, kill it when the deadline passes, and check the
//! answer before returning it.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use thiserror::Error;

use crate::frame::{Confinement, FrameError, Job, JobError, Output, Request, Response};
use crate::validate::{Limits, ValidationError, check};

/// Why a job produced nothing usable. The messages name no input or output.
#[derive(Debug, Error)]
#[non_exhaustive]
pub enum SandboxError {
    /// This platform cannot confine a worker.
    #[error("this platform has no media sandbox")]
    Unsupported,
    /// The worker could not be started or talked to.
    #[error("the worker could not be run")]
    Io(#[source] std::io::Error),
    /// The worker ran past its wall-clock limit and was killed.
    #[error("the worker ran out of time")]
    Timeout,
    /// The worker exited without success, or was killed by the system (for
    /// a syscall outside its allow-list, or past its CPU or memory limit).
    #[error("the worker stopped abnormally")]
    Crashed,
    /// The worker's answer is not a valid frame.
    #[error("the worker's answer is malformed")]
    Protocol(#[source] FrameError),
    /// The worker refused the job.
    #[error("the worker refused the job")]
    Refused(#[source] JobError),
    /// The worker ran less confined than this platform requires.
    #[error("the worker was not confined enough")]
    Unconfined,
    /// The answer breaks the limits or does not fit the job.
    #[error("the worker's answer is invalid")]
    Invalid(#[source] ValidationError),
}

/// Runs jobs, each in a fresh worker process.
#[derive(Clone, Debug)]
pub struct Sandbox {
    worker: PathBuf,
    limits: Limits,
}

impl Sandbox {
    /// A sandbox whose workers are the `hqchat-media-worker` executable at
    /// `worker`, under `limits`.
    pub fn new(worker: PathBuf, limits: Limits) -> Self {
        Self { worker, limits }
    }

    /// The confinement a worker must report on this platform: full on
    /// Linux, and nothing is accepted elsewhere yet.
    pub fn required_confinement() -> Option<Confinement> {
        if cfg!(target_os = "linux") {
            Some(Confinement::Full)
        } else {
            None
        }
    }

    /// Runs the self-test: a worker starts, confines itself and echoes. The
    /// app turns media decoding on only after this passes.
    pub fn self_test(&self) -> Result<(), SandboxError> {
        let probe = b"hqchat media sandbox self-test".to_vec();
        match self.run(Job::SelfTest, &probe)? {
            Output::Bytes(_) => Ok(()),
            Output::Image { .. } => Err(SandboxError::Invalid(ValidationError::WrongKind)),
        }
    }

    /// Runs `job` on `input` in a new worker and returns its checked output.
    pub fn run(&self, job: Job, input: &[u8]) -> Result<Output, SandboxError> {
        let required = Self::required_confinement().ok_or(SandboxError::Unsupported)?;
        let request = Request {
            job,
            max_width: self.limits.max_width,
            max_height: self.limits.max_height,
            max_output_bytes: self.limits.max_output_bytes,
            input: input.to_vec(),
        }
        .encode()
        .map_err(SandboxError::Protocol)?;
        let answer = self.exchange(request)?;
        match Response::decode(&answer, self.limits.max_output_bytes)
            .map_err(SandboxError::Protocol)?
        {
            Response::Failed(error) => Err(SandboxError::Refused(error)),
            Response::Done {
                confinement,
                output,
            } => {
                if confinement != required {
                    return Err(SandboxError::Unconfined);
                }
                check(job, input, &output, &self.limits).map_err(SandboxError::Invalid)?;
                Ok(output)
            }
        }
    }

    /// Writes `request` to a new worker and reads its whole answer, within
    /// the wall-clock limit.
    fn exchange(&self, request: Vec<u8>) -> Result<Vec<u8>, SandboxError> {
        let deadline =
            Instant::now().checked_add(Duration::from_secs(u64::from(self.limits.wall_seconds)));
        let deadline = deadline.ok_or(SandboxError::Timeout)?;
        let mut child = Command::new(&self.worker)
            .arg("--memory-mib")
            .arg(self.limits.memory_mib.to_string())
            .arg("--cpu-seconds")
            .arg(self.limits.cpu_seconds.to_string())
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(SandboxError::Io)?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            kill(&mut child);
            return Err(SandboxError::Io(std::io::ErrorKind::BrokenPipe.into()));
        };

        // Both directions on their own threads: a worker that stops reading
        // or never answers cannot block the app past the deadline.
        let writer = thread::spawn(move || {
            // A worker that exits early closes the pipe; its answer says why.
            let _ = stdin.write_all(&request);
        });
        // Header, the largest output, and one more byte to tell "too long"
        // from "exactly at the cap".
        let cap = u64::from(self.limits.max_output_bytes).saturating_add(32);
        let (tx, rx) = mpsc::channel();
        let reader = thread::spawn(move || {
            let mut answer = Vec::new();
            let read = stdout.take(cap).read_to_end(&mut answer).map(|_| answer);
            let _ = tx.send(read);
        });

        let left = deadline.saturating_duration_since(Instant::now());
        let answer = match rx.recv_timeout(left) {
            Ok(Ok(answer)) => answer,
            Ok(Err(e)) => {
                kill(&mut child);
                return Err(SandboxError::Io(e));
            }
            Err(_) => {
                kill(&mut child);
                return Err(SandboxError::Timeout);
            }
        };
        if u64::try_from(answer.len()).map_or(true, |n| n >= cap) {
            // More than any valid answer: the worker may still be writing.
            kill(&mut child);
            return Err(SandboxError::Protocol(FrameError::TooLarge));
        }
        let status = wait_until(&mut child, deadline)?;
        // Both threads have finished or will on the closed pipes.
        let _ = writer.join();
        let _ = reader.join();
        if !status.success() {
            return Err(SandboxError::Crashed);
        }
        Ok(answer)
    }
}

/// Waits for `child` to exit, killing it at `deadline`.
fn wait_until(child: &mut Child, deadline: Instant) -> Result<ExitStatus, SandboxError> {
    loop {
        if let Some(status) = child.try_wait().map_err(SandboxError::Io)? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            kill(child);
            return Err(SandboxError::Timeout);
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn kill(child: &mut Child) {
    // Already gone is fine; reap it either way so no zombie is left.
    let _ = child.kill();
    let _ = child.wait();
}
