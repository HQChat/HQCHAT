//! The media sandbox for apps that carry the bytes themselves (Android): the
//! app encodes a request with [`media_request`], hands it to a worker running
//! [`media_worker_respond`] in an isolated process, reads back at most
//! [`media_answer_cap`] bytes, and checks them with [`media_accept_isolated`].
//! Nothing a worker returns is used before that check.

use hqchat_media_sandbox::frame::{self, Confinement};
use hqchat_media_sandbox::validate::Limits;
use hqchat_media_sandbox::{
    Job, JobError, Output, SandboxError, encode, host, text, video, worker,
};

/// A job for the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MediaJob {
    /// Echo: proves a worker starts isolated and answers.
    SelfTest,
    /// JPEG to RGBA8 pixels.
    DecodeJpeg,
    /// UTF-8 text, cleaned for display, and for sending.
    CleanText,
    /// The app's own image or PDF page, from [`media_image_input`], to the
    /// JPEG it sends.
    EncodeJpeg,
    /// An AV1 video's size, frame count and duration: read the answer's
    /// bytes with [`media_video_info`].
    ProbeVideo,
    /// A run of an AV1 video's frames, from [`media_video_decode_input`], to
    /// RGBA8.
    DecodeVideo,
    /// An AV1 video's keyframes, scaled to fit 448 pixels, for the safety
    /// engine to rate before the video plays.
    VideoKeyframes,
}

impl From<MediaJob> for Job {
    fn from(job: MediaJob) -> Self {
        match job {
            MediaJob::SelfTest => Job::SelfTest,
            MediaJob::DecodeJpeg => Job::DecodeJpeg,
            MediaJob::CleanText => Job::CleanText,
            MediaJob::EncodeJpeg => Job::EncodeJpeg,
            MediaJob::ProbeVideo => Job::ProbeVideo,
            MediaJob::DecodeVideo => Job::DecodeVideo,
            MediaJob::VideoKeyframes => Job::VideoKeyframes,
        }
    }
}

/// The caps on one job. The app enforces the wall-clock limit itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MediaLimits {
    /// Widest image accepted, in pixels.
    pub max_width: u32,
    /// Tallest image accepted, in pixels.
    pub max_height: u32,
    /// Largest output accepted, in bytes.
    pub max_output_bytes: u32,
    /// Seconds a job may take before the app gives up on its worker.
    pub wall_seconds: u32,
}

impl From<MediaLimits> for Limits {
    fn from(l: MediaLimits) -> Self {
        Limits {
            max_width: l.max_width,
            max_height: l.max_height,
            max_output_bytes: l.max_output_bytes,
            wall_seconds: l.wall_seconds,
            ..Limits::default()
        }
    }
}

/// A job's checked output.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MediaOutput {
    /// RGBA8 pixels, row by row, `width × height × 4` bytes.
    Image {
        /// Pixels across.
        width: u32,
        /// Pixels down.
        height: u32,
        /// The pixels.
        pixels: Vec<u8>,
    },
    /// Bytes: the cleaned text (UTF-8), or the self-test's echo.
    Bytes {
        /// The bytes.
        bytes: Vec<u8>,
    },
    /// A run of video frames, each `width × height × 4` RGBA8 bytes, one
    /// after the other.
    Video {
        /// Pixels across.
        width: u32,
        /// Pixels down.
        height: u32,
        /// Each frame's presentation time, in microseconds.
        times_us: Vec<u64>,
        /// The frames' pixels.
        pixels: Vec<u8>,
    },
}

impl From<Output> for MediaOutput {
    fn from(out: Output) -> Self {
        match out {
            Output::Image {
                width,
                height,
                pixels,
            } => MediaOutput::Image {
                width,
                height,
                pixels,
            },
            Output::Bytes(bytes) => MediaOutput::Bytes { bytes },
            Output::Video {
                width,
                height,
                times_us,
                pixels,
            } => MediaOutput::Video {
                width,
                height,
                times_us,
                pixels,
            },
        }
    }
}

/// Why a media job produced nothing usable. Names no input or output.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum MediaError {
    /// The input is over the largest a worker takes.
    #[error("input too large")]
    InputTooLarge,
    /// The file is damaged or not what it claims to be.
    #[error("corrupt")]
    Corrupt,
    /// The file uses a feature the decoder does not take.
    #[error("unsupported")]
    Unsupported,
    /// The decoded file would be over the caps.
    #[error("too large")]
    TooLarge,
    /// The worker's answer is malformed, invalid, or from a worker that was
    /// not isolated; or the worker could not be started or died: treat the
    /// worker as broken or compromised.
    #[error("worker failed")]
    Worker,
    /// The worker missed its deadline. Raised by the app, which carries the
    /// bytes and keeps the clock.
    #[error("timed out")]
    Timeout,
}

impl From<SandboxError> for MediaError {
    fn from(e: SandboxError) -> Self {
        match e {
            SandboxError::Refused(JobError::Corrupt) => MediaError::Corrupt,
            SandboxError::Refused(JobError::Unsupported) => MediaError::Unsupported,
            SandboxError::Refused(JobError::TooLarge) => MediaError::TooLarge,
            SandboxError::Timeout => MediaError::Timeout,
            _ => MediaError::Worker,
        }
    }
}

/// The default caps: 8192 × 8192 pixels, 256 MiB of output, 15 seconds.
#[uniffi::export]
pub fn media_default_limits() -> MediaLimits {
    let l = Limits::default();
    MediaLimits {
        max_width: l.max_width,
        max_height: l.max_height,
        max_output_bytes: l.max_output_bytes,
        wall_seconds: l.wall_seconds,
    }
}

/// The caps for video jobs: 1920 pixels a side, 128 MiB of frames per run
/// (34 frames at 720p), 30 seconds.
#[uniffi::export]
pub fn media_video_limits() -> MediaLimits {
    let l = Limits::video();
    MediaLimits {
        max_width: l.max_width,
        max_height: l.max_height,
        max_output_bytes: l.max_output_bytes,
        wall_seconds: l.wall_seconds,
    }
}

/// A video as [`MediaJob::ProbeVideo`] reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MediaVideoInfo {
    /// Pixels across.
    pub width: u32,
    /// Pixels down.
    pub height: u32,
    /// Number of frames.
    pub frames: u32,
    /// Duration in microseconds.
    pub duration_us: u64,
}

/// Reads the bytes of an accepted [`MediaJob::ProbeVideo`] answer; `None`
/// if they are not one.
#[uniffi::export]
pub fn media_video_info(bytes: Vec<u8>) -> Option<MediaVideoInfo> {
    video::VideoInfo::from_bytes(&bytes).map(|i| MediaVideoInfo {
        width: i.width,
        height: i.height,
        frames: i.frames,
        duration_us: i.duration_us,
    })
}

/// A [`MediaJob::DecodeVideo`] input: frames `first` to `first + count - 1`
/// of the video `file`. Fails when it would be over the largest a worker
/// takes.
#[uniffi::export]
pub fn media_video_decode_input(
    first: u32,
    count: u32,
    file: Vec<u8>,
) -> Result<Vec<u8>, MediaError> {
    let input = video::decode_input(first, count, &file);
    if u32::try_from(input.len()).map_or(true, |n| n > frame::MAX_INPUT_BYTES) {
        return Err(MediaError::InputTooLarge);
    }
    Ok(input)
}

/// An [`MediaJob::EncodeJpeg`] input: RGBA8 pixels, row by row, as the
/// platform decoded the user's photo (rotation applied) or rendered a PDF
/// page. Fails when `rgba` is not `width × height × 4` bytes or the input
/// would be over the largest a worker takes.
#[uniffi::export]
pub fn media_image_input(width: u32, height: u32, rgba: Vec<u8>) -> Result<Vec<u8>, MediaError> {
    let input = encode::input(width, height, &rgba).ok_or(MediaError::Corrupt)?;
    if u32::try_from(input.len()).map_or(true, |n| n > frame::MAX_INPUT_BYTES) {
        return Err(MediaError::InputTooLarge);
    }
    Ok(input)
}

/// What the app sends at most: the longest side of an image or PDF page in
/// pixels, the pages of a PDF, and the bytes of a text file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MediaSendLimits {
    /// Longest side of a sent image or page, in pixels.
    pub longest_side: u32,
    /// Most pages of a PDF.
    pub max_pdf_pages: u32,
    /// Most bytes of a text file, once cleaned.
    pub max_text_bytes: u32,
}

/// What the app sends at most.
#[uniffi::export]
pub fn media_send_limits() -> MediaSendLimits {
    MediaSendLimits {
        longest_side: encode::LONGEST_SIDE,
        max_pdf_pages: encode::MAX_PDF_PAGES,
        max_text_bytes: u32::try_from(text::MAX_TEXT_BYTES).unwrap_or(u32::MAX),
    }
}

/// The encoded request for `job` on `input`.
#[uniffi::export]
pub fn media_request(
    job: MediaJob,
    input: Vec<u8>,
    limits: MediaLimits,
) -> Result<Vec<u8>, MediaError> {
    if u32::try_from(input.len()).map_or(true, |n| n > frame::MAX_INPUT_BYTES) {
        return Err(MediaError::InputTooLarge);
    }
    host::request(job.into(), &input, &limits.into()).map_err(MediaError::from)
}

/// The most bytes a worker reads; the service stops reading there.
#[uniffi::export]
pub fn media_request_cap() -> u64 {
    frame::request_cap()
}

/// The most bytes to read back from a worker. An answer this long or longer
/// is refused.
#[uniffi::export]
pub fn media_answer_cap(limits: MediaLimits) -> u64 {
    host::answer_cap(&limits.into())
}

/// Checks a worker's `answer` to `job` on `input`: well formed, from an
/// isolated process, and fitting the job and `limits`.
#[uniffi::export]
pub fn media_accept_isolated(
    job: MediaJob,
    input: Vec<u8>,
    answer: Vec<u8>,
    limits: MediaLimits,
) -> Result<MediaOutput, MediaError> {
    host::accept(
        job.into(),
        &input,
        &answer,
        &limits.into(),
        Confinement::Isolated,
    )
    .map(MediaOutput::from)
    .map_err(MediaError::from)
}

/// Runs in the worker: answers one encoded request. `isolated` is whether
/// this process is an isolated one (Android's `Process.isIsolated()`); the
/// app refuses answers from any other.
#[uniffi::export]
pub fn media_worker_respond(request: Vec<u8>, isolated: bool) -> Vec<u8> {
    let confinement = if isolated {
        Confinement::Isolated
    } else {
        Confinement::ResourceLimitsOnly
    };
    worker::respond(&request, confinement)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JPEG: &[u8] = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/baseline.jpg");

    fn run(job: MediaJob, input: &[u8], isolated: bool) -> Result<MediaOutput, MediaError> {
        let limits = media_default_limits();
        let request = media_request(job, input.to_vec(), limits)?;
        let answer = media_worker_respond(request, isolated);
        media_accept_isolated(job, input.to_vec(), answer, limits)
    }

    #[test]
    fn jobs_round_trip_through_an_isolated_worker() {
        assert_eq!(
            run(MediaJob::SelfTest, b"ping", true),
            Ok(MediaOutput::Bytes {
                bytes: b"ping".to_vec()
            })
        );
        assert_eq!(
            run(MediaJob::CleanText, "a\u{202e}b".as_bytes(), true),
            Ok(MediaOutput::Bytes {
                bytes: b"ab".to_vec()
            })
        );
        match run(MediaJob::DecodeJpeg, JPEG, true) {
            Ok(MediaOutput::Image {
                width,
                height,
                pixels,
            }) => {
                assert_eq!((width, height, pixels.len()), (64, 48, 64 * 48 * 4));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_video_is_probed_and_played_in_runs_through_an_isolated_worker() {
        const CLIP: &[u8] = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/clip.mp4");
        let limits = media_video_limits();
        let go = |job: MediaJob, input: Vec<u8>| {
            let request = media_request(job, input.clone(), limits).unwrap();
            media_accept_isolated(job, input, media_worker_respond(request, true), limits)
        };
        let Ok(MediaOutput::Bytes { bytes }) = go(MediaJob::ProbeVideo, CLIP.to_vec()) else {
            panic!("no probe")
        };
        let info = media_video_info(bytes).unwrap();
        assert_eq!((info.width, info.height, info.frames), (96, 64, 10));
        let input = media_video_decode_input(8, 2, CLIP.to_vec()).unwrap();
        match go(MediaJob::DecodeVideo, input) {
            Ok(MediaOutput::Video {
                times_us, pixels, ..
            }) => {
                assert_eq!(times_us, [800_000, 900_000]);
                assert_eq!(pixels.len(), 96 * 64 * 4 * 2);
            }
            other => panic!("{other:?}"),
        }
        match go(MediaJob::VideoKeyframes, CLIP.to_vec()) {
            Ok(MediaOutput::Video { times_us, .. }) => assert_eq!(times_us, [0, 500_000]),
            other => panic!("{other:?}"),
        }
        assert_eq!(media_video_info(vec![0; 3]), None);
    }

    #[test]
    fn an_image_is_encoded_for_sending_and_decodes_on_receipt() {
        let (w, h) = (4000u32, 3000u32);
        let rgba = vec![200u8; 4000 * 3000 * 4];
        let input = media_image_input(w, h, rgba).unwrap();
        let jpeg = match run(MediaJob::EncodeJpeg, &input, true) {
            Ok(MediaOutput::Bytes { bytes }) => bytes,
            other => panic!("{other:?}"),
        };
        match run(MediaJob::DecodeJpeg, &jpeg, true) {
            Ok(MediaOutput::Image { width, height, .. }) => {
                assert_eq!((width, height), (2048, 1536))
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            media_image_input(2, 2, vec![0; 15]),
            Err(MediaError::Corrupt)
        );
        assert_eq!(media_send_limits().longest_side, 2048);
    }

    #[test]
    fn a_worker_that_is_not_isolated_is_refused() {
        assert_eq!(
            run(MediaJob::SelfTest, b"ping", false),
            Err(MediaError::Worker)
        );
    }

    #[test]
    fn refusals_map_to_their_reason() {
        assert_eq!(
            run(MediaJob::DecodeJpeg, b"nope", true),
            Err(MediaError::Corrupt)
        );
        assert_eq!(
            run(MediaJob::CleanText, b"\xff", true),
            Err(MediaError::Corrupt)
        );
        let small = MediaLimits {
            max_width: 8,
            ..media_default_limits()
        };
        let request = media_request(MediaJob::DecodeJpeg, JPEG.to_vec(), small).unwrap();
        let answer = media_worker_respond(request, true);
        assert_eq!(
            media_accept_isolated(MediaJob::DecodeJpeg, JPEG.to_vec(), answer, small),
            Err(MediaError::TooLarge)
        );
    }

    #[test]
    fn garbage_answers_are_worker_failures() {
        let limits = media_default_limits();
        for answer in [vec![], b"HQMR".to_vec(), vec![0; 64]] {
            assert_eq!(
                media_accept_isolated(MediaJob::SelfTest, vec![], answer, limits),
                Err(MediaError::Worker)
            );
        }
    }
}
