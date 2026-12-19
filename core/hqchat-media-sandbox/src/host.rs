//! The app's side of a job, whatever carries the bytes: [`request`] encodes
//! what to send, [`answer_cap`] bounds what to read back, and [`accept`]
//! turns the answer into checked output. The desktop [`crate::Sandbox`]
//! carries them over a child process's pipes; on Android the app carries
//! them to an isolated service.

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

/// The encoded request for `job` on `input`, carrying the caps of `limits`.
pub fn request(job: Job, input: &[u8], limits: &Limits) -> Result<Vec<u8>, SandboxError> {
    Request {
        job,
        max_width: limits.max_width,
        max_height: limits.max_height,
        max_output_bytes: limits.max_output_bytes,
        input: input.to_vec(),
    }
    .encode()
    .map_err(SandboxError::Protocol)
}

/// The most to read from a worker: a response header, the largest output,
/// and one more byte, so that an answer of this length or longer is known
/// to be too long rather than exactly at the cap.
pub fn answer_cap(limits: &Limits) -> u64 {
    u64::from(limits.max_output_bytes).saturating_add(32)
}

/// Checks a worker's `answer` to `job` on `input`: a well-formed frame, at
/// least as confined as `required`, and output that fits the job and
/// `limits`.
pub fn accept(
    job: Job,
    input: &[u8],
    answer: &[u8],
    limits: &Limits,
    required: Confinement,
) -> Result<Output, SandboxError> {
    if u64::try_from(answer.len()).map_or(true, |n| n >= answer_cap(limits)) {
        return Err(SandboxError::Protocol(FrameError::TooLarge));
    }
    match Response::decode(answer, limits.max_output_bytes).map_err(SandboxError::Protocol)? {
        Response::Failed(error) => Err(SandboxError::Refused(error)),
        Response::Done {
            confinement,
            output,
        } => {
            if confinement != required {
                return Err(SandboxError::Unconfined);
            }
            check(job, input, &output, limits).map_err(SandboxError::Invalid)?;
            Ok(output)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::respond;

    fn limits() -> Limits {
        Limits {
            max_output_bytes: 64,
            ..Limits::default()
        }
    }

    #[test]
    fn a_round_trip_through_the_worker_is_accepted() {
        let l = limits();
        let req = request(Job::CleanText, b"a\r\nb", &l).unwrap();
        let answer = respond(&req, Confinement::Isolated);
        let out = accept(
            Job::CleanText,
            b"a\r\nb",
            &answer,
            &l,
            Confinement::Isolated,
        )
        .unwrap();
        assert_eq!(out, Output::Bytes(b"a\nb".to_vec()));
    }

    #[test]
    fn any_other_confinement_is_refused() {
        let l = limits();
        let req = request(Job::SelfTest, b"ping", &l).unwrap();
        for claimed in [Confinement::Full, Confinement::ResourceLimitsOnly] {
            let answer = respond(&req, claimed);
            let err =
                accept(Job::SelfTest, b"ping", &answer, &l, Confinement::Isolated).unwrap_err();
            assert!(matches!(err, SandboxError::Unconfined), "{err:?}");
        }
    }

    #[test]
    fn refusals_garbage_and_long_answers_are_errors() {
        let l = limits();
        let answer = respond(b"garbage", Confinement::Isolated);
        let err = accept(Job::SelfTest, b"", &answer, &l, Confinement::Isolated).unwrap_err();
        assert!(
            matches!(err, SandboxError::Refused(JobError::BadRequest)),
            "{err:?}"
        );

        let err = accept(Job::SelfTest, b"", b"", &l, Confinement::Isolated).unwrap_err();
        assert!(
            matches!(err, SandboxError::Protocol(FrameError::Truncated)),
            "{err:?}"
        );

        let long = vec![0; 96];
        let err = accept(Job::SelfTest, b"", &long, &l, Confinement::Isolated).unwrap_err();
        assert!(
            matches!(err, SandboxError::Protocol(FrameError::TooLarge)),
            "{err:?}"
        );
    }

    #[test]
    fn a_wrong_echo_is_invalid() {
        let l = limits();
        let req = request(Job::SelfTest, b"ping", &l).unwrap();
        let answer = respond(&req, Confinement::Isolated);
        let err = accept(Job::SelfTest, b"pong", &answer, &l, Confinement::Isolated).unwrap_err();
        assert!(
            matches!(
                err,
                SandboxError::Invalid(ValidationError::SelfTestMismatch)
            ),
            "{err:?}"
        );
    }
}
