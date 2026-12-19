//! The worker's side: read one request, run it, write one response. The
//! worker binary confines itself (see [`crate::confine`]) before it calls
//! [`serve`], so the request's bytes are first read under confinement.

use std::io::{self, Read, Write};

use crate::frame::{Confinement, Job, JobError, MAX_INPUT_BYTES, Output, Request, Response};

/// Runs one job on its input.
pub fn run(job: Job, input: Vec<u8>) -> Result<Output, JobError> {
    match job {
        Job::SelfTest => Ok(Output::Bytes(input)),
    }
}

/// Reads one request from `input` (to its end), answers it on `output` and
/// flushes. A request that does not parse is answered with
/// [`JobError::BadRequest`].
pub fn serve(input: impl Read, mut output: impl Write, confinement: Confinement) -> io::Result<()> {
    let mut bytes = Vec::new();
    // The header (10 bytes) and the largest input, plus one byte so that an
    // oversized request reads as too long rather than as cut short.
    let cap = u64::from(MAX_INPUT_BYTES).saturating_add(11);
    input.take(cap).read_to_end(&mut bytes)?;
    let response = match Request::decode(&bytes) {
        Ok(request) => match run(request.job, request.input) {
            Ok(out) => Response::Done {
                confinement,
                output: out,
            },
            Err(error) => Response::Failed(error),
        },
        Err(_) => Response::Failed(JobError::BadRequest),
    };
    let encoded = response
        .encode()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    output.write_all(&encoded)?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(request: &[u8]) -> Response {
        let mut out = Vec::new();
        serve(request, &mut out, Confinement::Full).unwrap();
        Response::decode(&out, MAX_INPUT_BYTES).unwrap()
    }

    #[test]
    fn the_self_test_echoes() {
        let req = Request {
            job: Job::SelfTest,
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
    fn garbage_is_a_bad_request() {
        assert_eq!(answer(b""), Response::Failed(JobError::BadRequest));
        assert_eq!(
            answer(b"not a frame"),
            Response::Failed(JobError::BadRequest)
        );
    }
}
