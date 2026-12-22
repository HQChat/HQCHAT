//! The worker's side: read one request, run it, write one response. The
//! worker binary confines itself (see [`crate::confine`]) before it calls
//! [`serve`], so the request's bytes are first read under confinement.

use std::io::{self, Read, Write};

use crate::frame::{Confinement, Job, JobError, Output, Request, Response, request_cap};
use crate::{encode, jpeg, playable, text, video};

/// Runs one job on its input, within the request's caps.
pub fn run(request: Request) -> Result<Output, JobError> {
    let Request {
        job,
        max_width,
        max_height,
        max_output_bytes,
        input,
    } = request;
    let output = match job {
        Job::SelfTest => Output::Bytes(input),
        Job::DecodeJpeg => jpeg::decode(&input, max_width, max_height, max_output_bytes)?,
        Job::EncodeJpeg => encode::encode(&input, max_width, max_height, max_output_bytes)?,
        Job::CleanText => Output::Bytes(text::clean(&input).map_err(JobError::from)?.into_bytes()),
        Job::ProbeVideo => video::probe(&input, max_width, max_height)?,
        Job::DecodeVideo => video::decode(&input, max_width, max_height, max_output_bytes)?,
        Job::VideoKeyframes => video::keyframes(&input, max_width, max_height, max_output_bytes)?,
        Job::VideoRanges => video::ranges(&input, max_width, max_height)?,
        Job::DecodeAudio => video::decode_audio(&input, max_width, max_height, max_output_bytes)?,
        Job::CheckVideo => playable::check(&input, max_width, max_height)?,
    };
    let len = match &output {
        Output::Bytes(bytes) => bytes.len(),
        Output::Image { pixels, .. } | Output::Video { pixels, .. } => pixels.len(),
    };
    if u32::try_from(len).map_or(true, |n| n > max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    Ok(output)
}

/// Answers one encoded request. A request that does not parse is answered
/// with [`JobError::BadRequest`]. Never fails: an answer that cannot be
/// encoded is replaced by a refusal, and as a last resort by nothing, which
/// the app reads as a truncated frame.
pub fn respond(request: &[u8], confinement: Confinement) -> Vec<u8> {
    let response = match Request::decode(request) {
        Ok(request) => match run(request) {
            Ok(out) => Response::Done {
                confinement,
                output: out,
            },
            Err(error) => Response::Failed(error),
        },
        Err(_) => Response::Failed(JobError::BadRequest),
    };
    response
        .encode()
        .or_else(|_| Response::Failed(JobError::TooLarge).encode())
        .unwrap_or_default()
}

/// Reads one request from `input` (to its end, at most [`request_cap`]
/// bytes), answers it on `output` and flushes.
pub fn serve(input: impl Read, mut output: impl Write, confinement: Confinement) -> io::Result<()> {
    let mut bytes = Vec::new();
    input.take(request_cap()).read_to_end(&mut bytes)?;
    output.write_all(&respond(&bytes, confinement))?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(request: &[u8]) -> Response {
        let mut out = Vec::new();
        serve(request, &mut out, Confinement::Full).unwrap();
        Response::decode(&out, crate::frame::MAX_INPUT_BYTES).unwrap()
    }

    #[test]
    fn the_self_test_echoes() {
        let req = Request {
            job: Job::SelfTest,
            max_width: 1,
            max_height: 1,
            max_output_bytes: 64,
            input: b"ping".to_vec(),
        };
        assert_eq!(
            answer(&req.encode().unwrap()),
            Response::Done {
                confinement: Confinement::Full,
                output: Output::Bytes(b"ping".to_vec()),
            }
        );
    }

    #[test]
    fn output_over_the_cap_is_refused() {
        let req = Request {
            job: Job::SelfTest,
            max_width: 1,
            max_height: 1,
            max_output_bytes: 3,
            input: b"ping".to_vec(),
        };
        assert_eq!(
            answer(&req.encode().unwrap()),
            Response::Failed(JobError::TooLarge)
        );
    }

    #[test]
    fn an_input_of_the_largest_size_is_read_whole() {
        // Refused for its output, not cut short: the read cap counts the
        // whole header.
        let req = Request {
            job: Job::SelfTest,
            max_width: 1,
            max_height: 1,
            max_output_bytes: 1,
            input: vec![0; crate::frame::MAX_INPUT_BYTES as usize],
        };
        assert_eq!(
            answer(&req.encode().unwrap()),
            Response::Failed(JobError::TooLarge)
        );
    }

    #[test]
    fn garbage_is_a_bad_request() {
        assert_eq!(answer(b""), Response::Failed(JobError::BadRequest));
        assert_eq!(
            answer(b"not a frame"),
            Response::Failed(JobError::BadRequest)
        );
    }
}
