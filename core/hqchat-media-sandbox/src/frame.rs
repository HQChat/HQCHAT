//! The two messages between the app and a worker. A worker serves exactly one
//! request and exits, so nothing from one untrusted input survives into the
//! next.
//!
//! ```text
//! request  = "HQMQ" ‖ 0x01 ‖ job u8 ‖ max_width u32 ‖ max_height u32
//!            ‖ max_output u32 ‖ input_len u32 ‖ input
//! response = "HQMR" ‖ 0x01 ‖ 0x00 ‖ confinement u8 ‖ output
//!          | "HQMR" ‖ 0x01 ‖ 0x01 ‖ error u8
//! output   = 0x01 ‖ width u32 ‖ height u32 ‖ pixels_len u32 ‖ pixels   (RGBA8, rows packed)
//!          | 0x02 ‖ len u32 ‖ bytes
//! ```
//!
//! Integers are big-endian. A frame is exactly as long as its lengths say:
//! a short frame, a trailing byte, an unknown tag or a length over the
//! caller's cap is an error, and nothing is allocated past the cap.

use thiserror::Error;

const REQUEST_MAGIC: &[u8; 4] = b"HQMQ";
const RESPONSE_MAGIC: &[u8; 4] = b"HQMR";
const VERSION: u8 = 1;

/// The most input a request may carry: the largest blob the server accepts
/// (64 MiB), with room for the media header and padding.
pub const MAX_INPUT_BYTES: u32 = 80 * 1024 * 1024;

/// A request's bytes before its input.
pub const REQUEST_HEADER_BYTES: u32 = 22;

/// The most a worker reads: a header, the largest input, and one byte more,
/// so that an oversized request reads as too long rather than as cut short.
pub fn request_cap() -> u64 {
    u64::from(MAX_INPUT_BYTES)
        .saturating_add(u64::from(REQUEST_HEADER_BYTES))
        .saturating_add(1)
}

/// What a worker is asked to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Job {
    /// Echo the input back as bytes. The app runs it before trusting the
    /// sandbox with media: it proves a worker starts, confines itself and
    /// answers on this device.
    SelfTest,
    /// Decode a baseline or progressive JPEG to RGBA8 pixels.
    DecodeJpeg,
    /// Check that the input is UTF-8 text and clean it for display (see
    /// [`crate::text`]).
    CleanText,
    /// Encode the app's own image (or PDF page) to the JPEG it sends (see
    /// [`crate::encode`]).
    EncodeJpeg,
    /// Read an AV1 video's size, frame count, duration and sound (see
    /// [`crate::video::probe`]).
    ProbeVideo,
    /// Decode a run of an AV1 video's frames to RGBA8 (see
    /// [`crate::video::decode`]).
    DecodeVideo,
    /// Decode an AV1 video's keyframes, scaled down, for the safety engine
    /// (see [`crate::video::keyframes`]).
    VideoKeyframes,
    /// Name the byte ranges of a video a job needs, from its head (see
    /// [`crate::video::ranges`]).
    VideoRanges,
    /// Decode a span of a video's sound to 16-bit PCM (see
    /// [`crate::video::decode_audio`]).
    DecodeAudio,
    /// Check a whole video file's structure before the platform's player
    /// reads it, and report its size, frame count, duration and sound (see
    /// [`crate::playable::check`]).
    CheckVideo,
}

impl Job {
    fn tag(self) -> u8 {
        match self {
            Self::SelfTest => 1,
            Self::DecodeJpeg => 2,
            Self::CleanText => 3,
            Self::EncodeJpeg => 4,
            Self::ProbeVideo => 5,
            Self::DecodeVideo => 6,
            Self::VideoKeyframes => 7,
            Self::VideoRanges => 8,
            Self::DecodeAudio => 9,
            Self::CheckVideo => 10,
        }
    }

    fn from_tag(tag: u8) -> Result<Self, FrameError> {
        match tag {
            1 => Ok(Self::SelfTest),
            2 => Ok(Self::DecodeJpeg),
            3 => Ok(Self::CleanText),
            4 => Ok(Self::EncodeJpeg),
            5 => Ok(Self::ProbeVideo),
            6 => Ok(Self::DecodeVideo),
            7 => Ok(Self::VideoKeyframes),
            8 => Ok(Self::VideoRanges),
            9 => Ok(Self::DecodeAudio),
            10 => Ok(Self::CheckVideo),
            other => Err(FrameError::UnknownTag(other)),
        }
    }
}

/// One job, the caps its output must fit, and its input. The worker refuses
/// early what would break the caps; the app checks the output against its
/// own copy of them regardless.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    /// The job.
    pub job: Job,
    /// Widest image accepted, in pixels.
    pub max_width: u32,
    /// Tallest image accepted, in pixels.
    pub max_height: u32,
    /// Largest output accepted, in bytes.
    pub max_output_bytes: u32,
    /// The untrusted bytes it runs on.
    pub input: Vec<u8>,
}

/// How far a worker confined itself before it read its input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Confinement {
    /// A syscall allow-list, a filesystem and network ruleset, and resource
    /// limits (Linux).
    Full,
    /// Resource limits only (other Unix systems). Not enough for media.
    ResourceLimitsOnly,
    /// An Android isolated process: its own throwaway uid with no
    /// permissions, in the `isolated_app` SELinux domain (no network, no app
    /// or user files).
    Isolated,
    /// WebAssembly translated ahead of time to C, in the app's process (iOS,
    /// which starts no child processes): the worker sees only its own
    /// bounds-checked memory and the few host functions it imports (its
    /// request in, its answer out), and meters its own loops.
    Wasm,
}

impl Confinement {
    fn tag(self) -> u8 {
        match self {
            Self::Full => 1,
            Self::ResourceLimitsOnly => 2,
            Self::Isolated => 3,
            Self::Wasm => 4,
        }
    }

    fn from_tag(tag: u8) -> Result<Self, FrameError> {
        match tag {
            1 => Ok(Self::Full),
            2 => Ok(Self::ResourceLimitsOnly),
            3 => Ok(Self::Isolated),
            4 => Ok(Self::Wasm),
            other => Err(FrameError::UnknownTag(other)),
        }
    }
}

/// What a job produced. Unchecked: see [`crate::validate`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Output {
    /// Decoded pixels, RGBA8, rows packed with no padding.
    Image {
        /// Width in pixels.
        width: u32,
        /// Height in pixels.
        height: u32,
        /// `width × height × 4` bytes, row by row.
        pixels: Vec<u8>,
    },
    /// Bytes, such as cleaned text.
    Bytes(Vec<u8>),
    /// A run of video frames, RGBA8, each packed like [`Output::Image`],
    /// one after the other.
    Video {
        /// Width in pixels.
        width: u32,
        /// Height in pixels.
        height: u32,
        /// Each frame's presentation time, in microseconds.
        times_us: Vec<u64>,
        /// `width × height × 4` bytes per frame, frame by frame.
        pixels: Vec<u8>,
    },
}

/// Why a worker refused or failed a job. One byte on the wire, so a worker
/// cannot send the app text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum JobError {
    /// The request did not parse.
    #[error("the worker could not read the request")]
    BadRequest,
    /// The input is not something this job accepts.
    #[error("the input is not in an accepted format")]
    Unsupported,
    /// The input asks for more than the limits allow.
    #[error("the input exceeds the limits")]
    TooLarge,
    /// The input is damaged.
    #[error("the input is damaged")]
    Corrupt,
}

impl JobError {
    fn tag(self) -> u8 {
        match self {
            Self::BadRequest => 1,
            Self::Unsupported => 2,
            Self::TooLarge => 3,
            Self::Corrupt => 4,
        }
    }

    fn from_tag(tag: u8) -> Result<Self, FrameError> {
        match tag {
            1 => Ok(Self::BadRequest),
            2 => Ok(Self::Unsupported),
            3 => Ok(Self::TooLarge),
            4 => Ok(Self::Corrupt),
            other => Err(FrameError::UnknownTag(other)),
        }
    }
}

/// A worker's answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Response {
    /// The job ran.
    Done {
        /// How the worker was confined when it ran it.
        confinement: Confinement,
        /// What it produced.
        output: Output,
    },
    /// The job was refused or failed.
    Failed(JobError),
}

/// A frame that is not exactly what the format allows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum FrameError {
    /// The frame ends before its lengths say it should.
    #[error("the frame is truncated")]
    Truncated,
    /// Bytes follow the end of the frame.
    #[error("the frame has trailing bytes")]
    Trailing,
    /// Wrong magic.
    #[error("the frame is not a sandbox frame")]
    BadMagic,
    /// A version this build does not speak.
    #[error("the frame has an unknown version")]
    BadVersion,
    /// A tag byte with no meaning.
    #[error("the frame has an unknown tag {0}")]
    UnknownTag(u8),
    /// A length over the cap.
    #[error("the frame is over its size cap")]
    TooLarge,
}

impl Request {
    /// The request's bytes, or [`FrameError::TooLarge`] when the input is
    /// over [`MAX_INPUT_BYTES`].
    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        let len = u32::try_from(self.input.len()).map_err(|_| FrameError::TooLarge)?;
        if len > MAX_INPUT_BYTES {
            return Err(FrameError::TooLarge);
        }
        let mut out = Vec::with_capacity(self.input.len().saturating_add(22));
        out.extend_from_slice(REQUEST_MAGIC);
        out.push(VERSION);
        out.push(self.job.tag());
        out.extend_from_slice(&self.max_width.to_be_bytes());
        out.extend_from_slice(&self.max_height.to_be_bytes());
        out.extend_from_slice(&self.max_output_bytes.to_be_bytes());
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&self.input);
        Ok(out)
    }

    /// Parses a whole request.
    pub fn decode(bytes: &[u8]) -> Result<Self, FrameError> {
        let mut r = Reader::new(bytes);
        r.magic(REQUEST_MAGIC)?;
        let job = Job::from_tag(r.u8()?)?;
        let max_width = r.u32()?;
        let max_height = r.u32()?;
        let max_output_bytes = r.u32()?;
        let len = r.u32()?;
        if len > MAX_INPUT_BYTES {
            return Err(FrameError::TooLarge);
        }
        let input = r.bytes(len)?.to_vec();
        r.end()?;
        Ok(Self {
            job,
            max_width,
            max_height,
            max_output_bytes,
            input,
        })
    }
}

impl Response {
    /// The response's bytes. A length that does not fit in a u32 is
    /// [`FrameError::TooLarge`].
    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        let mut out = Vec::new();
        out.extend_from_slice(RESPONSE_MAGIC);
        out.push(VERSION);
        match self {
            Self::Done {
                confinement,
                output,
            } => {
                out.push(0);
                out.push(confinement.tag());
                match output {
                    Output::Image {
                        width,
                        height,
                        pixels,
                    } => {
                        out.push(1);
                        out.extend_from_slice(&width.to_be_bytes());
                        out.extend_from_slice(&height.to_be_bytes());
                        put_bytes(&mut out, pixels)?;
                    }
                    Output::Bytes(bytes) => {
                        out.push(2);
                        put_bytes(&mut out, bytes)?;
                    }
                    Output::Video {
                        width,
                        height,
                        times_us,
                        pixels,
                    } => {
                        out.push(3);
                        out.extend_from_slice(&width.to_be_bytes());
                        out.extend_from_slice(&height.to_be_bytes());
                        let count =
                            u32::try_from(times_us.len()).map_err(|_| FrameError::TooLarge)?;
                        out.extend_from_slice(&count.to_be_bytes());
                        for at in times_us {
                            out.extend_from_slice(&at.to_be_bytes());
                        }
                        put_bytes(&mut out, pixels)?;
                    }
                }
            }
            Self::Failed(error) => {
                out.push(1);
                out.push(error.tag());
            }
        }
        Ok(out)
    }

    /// Parses a whole response whose output is at most `max_output` bytes.
    pub fn decode(bytes: &[u8], max_output: u32) -> Result<Self, FrameError> {
        let mut r = Reader::new(bytes);
        r.magic(RESPONSE_MAGIC)?;
        let response = match r.u8()? {
            0 => {
                let confinement = Confinement::from_tag(r.u8()?)?;
                let output = match r.u8()? {
                    1 => {
                        let width = r.u32()?;
                        let height = r.u32()?;
                        let pixels = r.capped_bytes(max_output)?.to_vec();
                        Output::Image {
                            width,
                            height,
                            pixels,
                        }
                    }
                    2 => Output::Bytes(r.capped_bytes(max_output)?.to_vec()),
                    3 => {
                        let width = r.u32()?;
                        let height = r.u32()?;
                        let count = r.u32()?;
                        // Every frame is at least 4 bytes of pixels, so a
                        // count past what the output cap holds is refused
                        // before anything is allocated for it.
                        if count > max_output / 4 {
                            return Err(FrameError::TooLarge);
                        }
                        let mut times_us = Vec::new();
                        for _ in 0..count {
                            times_us.push(r.u64()?);
                        }
                        let pixels = r.capped_bytes(max_output)?.to_vec();
                        Output::Video {
                            width,
                            height,
                            times_us,
                            pixels,
                        }
                    }
                    other => return Err(FrameError::UnknownTag(other)),
                };
                Self::Done {
                    confinement,
                    output,
                }
            }
            1 => Self::Failed(JobError::from_tag(r.u8()?)?),
            other => return Err(FrameError::UnknownTag(other)),
        };
        r.end()?;
        Ok(response)
    }
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), FrameError> {
    let len = u32::try_from(bytes.len()).map_err(|_| FrameError::TooLarge)?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
    Ok(())
}

/// Checked reads over a frame.
struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { rest: bytes }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], FrameError> {
        let (head, tail) = self.rest.split_at_checked(n).ok_or(FrameError::Truncated)?;
        self.rest = tail;
        Ok(head)
    }

    fn magic(&mut self, magic: &[u8; 4]) -> Result<(), FrameError> {
        if self.take(4)? != magic {
            return Err(FrameError::BadMagic);
        }
        if self.u8()? != VERSION {
            return Err(FrameError::BadVersion);
        }
        Ok(())
    }

    fn u8(&mut self) -> Result<u8, FrameError> {
        let [b] = self.take(1)? else {
            return Err(FrameError::Truncated);
        };
        Ok(*b)
    }

    fn u32(&mut self) -> Result<u32, FrameError> {
        let raw: [u8; 4] = self
            .take(4)?
            .try_into()
            .map_err(|_| FrameError::Truncated)?;
        Ok(u32::from_be_bytes(raw))
    }

    fn u64(&mut self) -> Result<u64, FrameError> {
        let raw: [u8; 8] = self
            .take(8)?
            .try_into()
            .map_err(|_| FrameError::Truncated)?;
        Ok(u64::from_be_bytes(raw))
    }

    fn bytes(&mut self, len: u32) -> Result<&'a [u8], FrameError> {
        let len = usize::try_from(len).map_err(|_| FrameError::TooLarge)?;
        self.take(len)
    }

    fn capped_bytes(&mut self, cap: u32) -> Result<&'a [u8], FrameError> {
        let len = self.u32()?;
        if len > cap {
            return Err(FrameError::TooLarge);
        }
        self.bytes(len)
    }

    fn end(&self) -> Result<(), FrameError> {
        if self.rest.is_empty() {
            Ok(())
        } else {
            Err(FrameError::Trailing)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(input: Vec<u8>) -> Request {
        Request {
            job: Job::SelfTest,
            max_width: 2,
            max_height: 3,
            max_output_bytes: 4,
            input,
        }
    }

    fn image() -> Response {
        Response::Done {
            confinement: Confinement::Full,
            output: Output::Image {
                width: 2,
                height: 1,
                pixels: vec![1, 2, 3, 4, 5, 6, 7, 8],
            },
        }
    }

    #[test]
    fn request_round_trips() {
        let req = request(b"abc".to_vec());
        let bytes = req.encode().unwrap();
        assert_eq!(
            bytes,
            b"HQMQ\x01\x01\x00\x00\x00\x02\x00\x00\x00\x03\x00\x00\x00\x04\x00\x00\x00\x03abc"
        );
        assert_eq!(Request::decode(&bytes).unwrap(), req);
    }

    #[test]
    fn responses_round_trip() {
        for resp in [
            image(),
            Response::Done {
                confinement: Confinement::ResourceLimitsOnly,
                output: Output::Bytes(b"text".to_vec()),
            },
            Response::Failed(JobError::Corrupt),
        ] {
            let bytes = resp.encode().unwrap();
            assert_eq!(Response::decode(&bytes, 1024).unwrap(), resp);
        }
    }

    #[test]
    fn every_truncation_is_refused() {
        let bytes = image().encode().unwrap();
        for n in 0..bytes.len() {
            assert_eq!(
                Response::decode(&bytes[..n], 1024),
                Err(FrameError::Truncated),
                "{n}"
            );
        }
        let req = request(vec![9; 5]).encode().unwrap();
        for n in 0..req.len() {
            assert_eq!(
                Request::decode(&req[..n]),
                Err(FrameError::Truncated),
                "{n}"
            );
        }
    }

    #[test]
    fn trailing_bytes_are_refused() {
        let mut bytes = image().encode().unwrap();
        bytes.push(0);
        assert_eq!(Response::decode(&bytes, 1024), Err(FrameError::Trailing));
        let mut req = request(vec![]).encode().unwrap();
        req.push(0);
        assert_eq!(Request::decode(&req), Err(FrameError::Trailing));
    }

    #[test]
    fn magic_version_and_tags_are_checked() {
        assert_eq!(
            Request::decode(
                b"HQMR\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
            ),
            Err(FrameError::BadMagic)
        );
        assert_eq!(
            Request::decode(
                b"HQMQ\x02\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
            ),
            Err(FrameError::BadVersion)
        );
        assert_eq!(
            Request::decode(
                b"HQMQ\x01\x0b\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
            ),
            Err(FrameError::UnknownTag(11))
        );
        assert_eq!(
            Response::decode(b"HQMR\x01\x01\x09", 10),
            Err(FrameError::UnknownTag(9))
        );
        assert_eq!(
            Response::decode(b"HQMR\x01\x00\x05\x02\x00\x00\x00\x00", 10),
            Err(FrameError::UnknownTag(5))
        );
    }

    #[test]
    fn lengths_over_the_cap_allocate_nothing() {
        // Claims 4 GiB of input in a 22-byte frame.
        assert_eq!(
            Request::decode(
                b"HQMQ\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xff\xff\xff\xff"
            ),
            Err(FrameError::TooLarge)
        );
        let bytes = image().encode().unwrap();
        assert_eq!(Response::decode(&bytes, 7), Err(FrameError::TooLarge));
        assert!(Response::decode(&bytes, 8).is_ok());
    }
}
