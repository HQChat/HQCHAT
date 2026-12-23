//! What the app checks before it uses anything a worker sent back. A worker
//! that decoded attacker bytes may itself be the attacker's: its output is
//! held to the limits the app set, not to what the worker claims.

use thiserror::Error;

use crate::frame::{Job, Output};
use crate::{encode, playable, text};

/// The caps one job runs under.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Widest image accepted, in pixels.
    pub max_width: u32,
    /// Tallest image accepted, in pixels.
    pub max_height: u32,
    /// Largest output accepted, in bytes.
    pub max_output_bytes: u32,
    /// Address space the worker may map, in MiB.
    pub memory_mib: u32,
    /// CPU time the worker may use, in seconds.
    pub cpu_seconds: u32,
    /// Wall-clock time before the app kills the worker, in seconds.
    pub wall_seconds: u32,
}

impl Limits {
    /// Caps for the check of one video file: a picture up to 1920 pixels a
    /// side (HQChat sends at most 1280), an answer of a few bytes, in a
    /// 768 MiB address space (the whole file is in it), for 20 s of CPU and
    /// 30 s in all.
    pub fn video() -> Self {
        Self {
            max_width: 1920,
            max_height: 1920,
            max_output_bytes: 1024,
            memory_mib: 768,
            cpu_seconds: 20,
            wall_seconds: 30,
        }
    }
}

impl Limits {
    /// Caps for a still someone else sent: at most what HQChat sends,
    /// [`encode::LONGEST_SIDE`] pixels a side, which is 16 MiB of RGBA. A
    /// larger picture did not come from an HQChat encoder and is refused from
    /// its header, before anything is decoded, so a small file cannot make
    /// the app hold hundreds of megabytes each time it is shown.
    pub fn received() -> Self {
        Self {
            max_width: encode::LONGEST_SIDE,
            max_height: encode::LONGEST_SIDE,
            max_output_bytes: 16 * 1024 * 1024,
            ..Self::default()
        }
    }
}

impl Default for Limits {
    /// Caps for one still: 8192 × 8192 pixels at most, which is 256 MiB of
    /// RGBA, in a 512 MiB address space, for 10 s of CPU and 15 s in all.
    fn default() -> Self {
        Self {
            max_width: 8192,
            max_height: 8192,
            max_output_bytes: 256 * 1024 * 1024,
            memory_mib: 512,
            cpu_seconds: 10,
            wall_seconds: 15,
        }
    }
}

/// Output that breaks the limits or does not fit the job.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum ValidationError {
    /// A zero width or height.
    #[error("the image is empty")]
    Empty,
    /// Wider or taller than the limits.
    #[error("the image is larger than the limits")]
    Dimensions,
    /// The pixel buffer is not exactly `width × height × 4` bytes.
    #[error("the pixel buffer does not match the image size")]
    BufferLength,
    /// More bytes than the limits allow.
    #[error("the output is larger than the limits")]
    TooLarge,
    /// A kind of output this job never produces.
    #[error("the output does not fit the job")]
    WrongKind,
    /// The self-test did not echo its input.
    #[error("the self-test answer is wrong")]
    SelfTestMismatch,
    /// Text that is not UTF-8 or still holds what cleaning removes.
    #[error("the text is not clean")]
    UncleanText,
    /// An encoded image that is not exactly what the encoder writes: it may
    /// carry metadata, or is not the size the app sends.
    #[error("the encoded image is not a plain JPEG")]
    NotAPlainJpeg(encode::EncodedError),
    /// A video check's answer that does not parse or breaks the limits.
    #[error("the video answer does not fit the request")]
    Video,
}

/// Checks `output` of `job`, run on `input`, against `limits`.
pub fn check(
    job: Job,
    input: &[u8],
    output: &Output,
    limits: &Limits,
) -> Result<(), ValidationError> {
    match (job, output) {
        (Job::SelfTest, Output::Bytes(bytes)) => {
            within(bytes.len(), limits)?;
            if bytes.as_slice() == input {
                Ok(())
            } else {
                Err(ValidationError::SelfTestMismatch)
            }
        }
        (
            Job::DecodeJpeg,
            Output::Image {
                width,
                height,
                pixels,
            },
        ) => check_image(*width, *height, pixels, limits),
        (Job::CleanText, Output::Bytes(bytes)) => {
            within(bytes.len(), limits)?;
            if bytes.len() > text::max_cleaned_len(input.len()) || !text::is_clean(bytes) {
                return Err(ValidationError::UncleanText);
            }
            Ok(())
        }
        (Job::EncodeJpeg, Output::Bytes(bytes)) => {
            within(bytes.len(), limits)?;
            let (width, height) = encode::sent_size(input, limits.max_width, limits.max_height)
                .ok_or(ValidationError::WrongKind)?;
            encode::check_encoded(bytes, width, height).map_err(ValidationError::NotAPlainJpeg)
        }
        (Job::CheckVideo, Output::Bytes(bytes)) => {
            let info = playable::VideoInfo::from_bytes(bytes).ok_or(ValidationError::Video)?;
            check_video_size(info.width, info.height, limits)?;
            if info.frames == 0 || info.frames > playable::MAX_FRAMES || !info.audio_is_valid() {
                return Err(ValidationError::Video);
            }
            Ok(())
        }
        (
            Job::SelfTest | Job::CleanText | Job::EncodeJpeg | Job::CheckVideo,
            Output::Image { .. },
        )
        | (Job::DecodeJpeg, Output::Bytes(_)) => Err(ValidationError::WrongKind),
    }
}

/// Checks an RGBA8 image against `limits`: non-empty, within the
/// dimensions, and a buffer of exactly `width × height × 4` bytes.
pub fn check_image(
    width: u32,
    height: u32,
    pixels: &[u8],
    limits: &Limits,
) -> Result<(), ValidationError> {
    if width == 0 || height == 0 {
        return Err(ValidationError::Empty);
    }
    if width > limits.max_width || height > limits.max_height {
        return Err(ValidationError::Dimensions);
    }
    within(pixels.len(), limits)?;
    let expected = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|n| n.checked_mul(4))
        .ok_or(ValidationError::Dimensions)?;
    if u64::try_from(pixels.len()).ok() != Some(expected) {
        return Err(ValidationError::BufferLength);
    }
    Ok(())
}

/// A video's frame size: non-empty and within the limits.
fn check_video_size(width: u32, height: u32, limits: &Limits) -> Result<(), ValidationError> {
    if width == 0 || height == 0 {
        return Err(ValidationError::Empty);
    }
    if width > limits.max_width || height > limits.max_height {
        return Err(ValidationError::Dimensions);
    }
    Ok(())
}

fn within(len: usize, limits: &Limits) -> Result<(), ValidationError> {
    match u32::try_from(len) {
        Ok(n) if n <= limits.max_output_bytes => Ok(()),
        _ => Err(ValidationError::TooLarge),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small() -> Limits {
        Limits {
            max_width: 4,
            max_height: 2,
            max_output_bytes: 32,
            ..Limits::default()
        }
    }

    #[test]
    fn a_packed_image_within_the_limits_passes() {
        assert_eq!(check_image(4, 2, &[0; 32], &small()), Ok(()));
        assert_eq!(check_image(1, 1, &[0; 4], &small()), Ok(()));
    }

    #[test]
    fn empty_oversized_and_mismatched_images_fail() {
        let l = small();
        assert_eq!(check_image(0, 2, &[], &l), Err(ValidationError::Empty));
        assert_eq!(
            check_image(5, 1, &[0; 20], &l),
            Err(ValidationError::Dimensions)
        );
        assert_eq!(
            check_image(4, 3, &[0; 48], &l),
            Err(ValidationError::Dimensions)
        );
        assert_eq!(
            check_image(4, 2, &[0; 31], &l),
            Err(ValidationError::BufferLength)
        );
        assert_eq!(
            check_image(2, 2, &[0; 32], &l),
            Err(ValidationError::BufferLength)
        );
        assert_eq!(
            check_image(4, 2, &[0; 33], &l),
            Err(ValidationError::TooLarge)
        );
    }

    #[test]
    fn huge_dimensions_do_not_overflow() {
        let l = Limits {
            max_width: u32::MAX,
            max_height: u32::MAX,
            max_output_bytes: u32::MAX,
            ..Limits::default()
        };
        // The byte count overflows u64: refused, not wrapped.
        assert_eq!(
            check_image(u32::MAX, u32::MAX, &[0; 4], &l),
            Err(ValidationError::Dimensions)
        );
        assert_eq!(
            check_image(65_536, 65_536, &[0; 4], &l),
            Err(ValidationError::BufferLength)
        );
    }

    #[test]
    fn decoded_images_and_cleaned_text_are_held_to_their_job() {
        let l = small();
        let image = Output::Image {
            width: 1,
            height: 1,
            pixels: vec![0; 4],
        };
        assert_eq!(check(Job::DecodeJpeg, b"x", &image, &l), Ok(()));
        assert_eq!(
            check(Job::DecodeJpeg, b"x", &Output::Bytes(vec![]), &l),
            Err(ValidationError::WrongKind)
        );
        assert_eq!(
            check(Job::CleanText, b"ab", &Output::Bytes(b"ab".to_vec()), &l),
            Ok(())
        );
        assert_eq!(
            check(Job::CleanText, b"ab", &Output::Bytes(b"a\rb".to_vec()), &l),
            Err(ValidationError::UncleanText)
        );
        assert_eq!(
            check(Job::CleanText, b"", &Output::Bytes(b"ab".to_vec()), &l),
            Err(ValidationError::UncleanText)
        );
        assert_eq!(
            check(Job::CleanText, b"a", &image, &l),
            Err(ValidationError::WrongKind)
        );
    }

    #[test]
    fn the_self_test_must_echo_its_input() {
        let l = small();
        assert_eq!(
            check(Job::SelfTest, b"hi", &Output::Bytes(b"hi".to_vec()), &l),
            Ok(())
        );
        assert_eq!(
            check(Job::SelfTest, b"hi", &Output::Bytes(b"ho".to_vec()), &l),
            Err(ValidationError::SelfTestMismatch)
        );
        assert_eq!(
            check(
                Job::SelfTest,
                b"",
                &Output::Image {
                    width: 1,
                    height: 1,
                    pixels: vec![0; 4]
                },
                &l
            ),
            Err(ValidationError::WrongKind)
        );
    }

    #[test]
    fn a_video_checks_answer_must_parse_and_fit_the_limits() {
        let l = Limits::video();
        let info = playable::VideoInfo {
            width: 1280,
            height: 720,
            frames: 1800,
            duration_us: 60_000_000,
            audio_rate: 48_000,
            audio_channels: 2,
        };
        let answer = |info: playable::VideoInfo| {
            check(
                Job::CheckVideo,
                &[],
                &Output::Bytes(info.to_bytes().to_vec()),
                &l,
            )
        };
        assert_eq!(answer(info), Ok(()));
        let silent = playable::VideoInfo {
            audio_rate: 0,
            audio_channels: 0,
            ..info
        };
        assert_eq!(answer(silent), Ok(()));
        // Not the record: a byte short, a byte long.
        for len in [playable::INFO_BYTES - 1, playable::INFO_BYTES + 1] {
            assert_eq!(
                check(Job::CheckVideo, &[], &Output::Bytes(vec![0; len]), &l),
                Err(ValidationError::Video)
            );
        }
        let too_wide = playable::VideoInfo {
            width: l.max_width + 1,
            ..info
        };
        assert_eq!(answer(too_wide), Err(ValidationError::Dimensions));
        let flat = playable::VideoInfo { height: 0, ..info };
        assert_eq!(answer(flat), Err(ValidationError::Empty));
        for frames in [0, playable::MAX_FRAMES + 1] {
            let wrong = playable::VideoInfo { frames, ..info };
            assert_eq!(answer(wrong), Err(ValidationError::Video));
        }
        for (audio_rate, audio_channels) in [(96_000, 2), (48_000, 3), (48_000, 0), (0, 2)] {
            let wrong = playable::VideoInfo {
                audio_rate,
                audio_channels,
                ..info
            };
            assert_eq!(answer(wrong), Err(ValidationError::Video));
        }
        let image = Output::Image {
            width: 1,
            height: 1,
            pixels: vec![0; 4],
        };
        assert_eq!(
            check(Job::CheckVideo, &[], &image, &l),
            Err(ValidationError::WrongKind)
        );
    }

    #[test]
    fn received_pictures_are_capped_at_what_hqchat_sends() {
        let l = Limits::received();
        let side = u64::from(encode::LONGEST_SIDE);
        assert_eq!(
            (l.max_width, l.max_height),
            (encode::LONGEST_SIDE, encode::LONGEST_SIDE)
        );
        assert_eq!(u64::from(l.max_output_bytes), side * side * 4);
    }

    #[test]
    fn a_received_picture_wider_than_hqchat_sends_is_refused_before_decoding() {
        let l = Limits::received();
        let jpeg = |w: u16, h: u16| {
            let mut out = Vec::new();
            let pixels = vec![128u8; usize::from(w) * usize::from(h) * 3];
            jpeg_encoder::Encoder::new(&mut out, 50)
                .encode(&pixels, w, h, jpeg_encoder::ColorType::Rgb)
                .unwrap();
            out
        };
        let at_cap = crate::jpeg::decode(
            &jpeg(2048, 1),
            l.max_width,
            l.max_height,
            l.max_output_bytes,
        );
        assert!(matches!(
            at_cap,
            Ok(Output::Image {
                width: 2048,
                height: 1,
                ..
            })
        ));
        for (w, h) in [(2049, 1), (1, 2049), (8192, 8)] {
            assert_eq!(
                crate::jpeg::decode(&jpeg(w, h), l.max_width, l.max_height, l.max_output_bytes),
                Err(crate::frame::JobError::TooLarge),
                "{w} x {h}"
            );
        }
    }
}
