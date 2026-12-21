//! JPEG to RGBA8, with zune-jpeg built without SIMD (no `unsafe`).
//!
//! The header is read first and its dimensions checked against the caps, so
//! an image that claims to be huge is refused before its pixels are
//! allocated. Strict mode refuses streams that end early or carry bad
//! markers rather than filling in the gaps. Metadata (EXIF, ICC, comments)
//! is never returned: only pixels leave the worker. Senders bake any
//! rotation into the pixels, so orientation tags are ignored.

use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;
use zune_jpeg::errors::DecodeErrors;

use crate::frame::{JobError, Output};

/// Decodes `input` to an RGBA8 image no larger than the caps.
pub fn decode(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    // The decoder reads any header JPEG allows (16-bit sides); the caps are
    // checked below, before decode() allocates anything.
    let options = DecoderOptions::default()
        .set_max_width(usize::from(u16::MAX))
        .set_max_height(usize::from(u16::MAX))
        .set_strict_mode(true)
        .jpeg_set_out_colorspace(ColorSpace::RGBA);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(input), options);
    decoder.decode_headers().map_err(error)?;
    let info = decoder.info().ok_or(JobError::Corrupt)?;
    let (width, height) = (u32::from(info.width), u32::from(info.height));
    if width == 0 || height == 0 {
        return Err(JobError::Corrupt);
    }
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    let bytes = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|n| n.checked_mul(4))
        .ok_or(JobError::TooLarge)?;
    if bytes > u64::from(max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    if decoder.output_colorspace() != Some(ColorSpace::RGBA) {
        return Err(JobError::Unsupported);
    }
    let pixels = decoder.decode().map_err(error)?;
    if u64::try_from(pixels.len()).ok() != Some(bytes) {
        return Err(JobError::Corrupt);
    }
    Ok(Output::Image {
        width,
        height,
        pixels,
    })
}

fn error(e: DecodeErrors) -> JobError {
    match e {
        DecodeErrors::LargeDimensions(_) => JobError::TooLarge,
        DecodeErrors::Unsupported(_) => JobError::Unsupported,
        _ => JobError::Corrupt,
    }
}

#[cfg(test)]
mod tests {
    //! Fixtures: a 64 × 48 gradient (red = 4x, green = 5y, blue = 128),
    //! written by libjpeg-turbo 3.2.1's `cjpeg -quality 95` as baseline
    //! (`-optimize`), progressive, grayscale and arithmetic-coded files.

    use super::*;

    const BASELINE: &[u8] = include_bytes!("../tests/fixtures/baseline.jpg");
    const PROGRESSIVE: &[u8] = include_bytes!("../tests/fixtures/progressive.jpg");
    const GRAYSCALE: &[u8] = include_bytes!("../tests/fixtures/grayscale.jpg");
    const ARITHMETIC: &[u8] = include_bytes!("../tests/fixtures/arithmetic.jpg");
    const CAP: u32 = 1 << 20;

    fn pixels(input: &[u8]) -> (u32, u32, Vec<u8>) {
        match decode(input, 64, 48, CAP).unwrap() {
            Output::Image {
                width,
                height,
                pixels,
            } => (width, height, pixels),
            other => panic!("{other:?}"),
        }
    }

    /// Mean absolute error against the gradient, over red, green and blue.
    fn error_from_gradient(px: &[u8], gray: bool) -> f64 {
        let mut total = 0u64;
        for (i, p) in px.chunks_exact(4).enumerate() {
            let (x, y) = ((i % 64) as i64, (i / 64) as i64);
            let rgb = [x * 4, y * 5, 128];
            let want = if gray {
                // The ITU-R BT.601 luma cjpeg computes.
                let l = (0.299 * rgb[0] as f64 + 0.587 * rgb[1] as f64 + 0.114 * rgb[2] as f64)
                    .round() as i64;
                [l, l, l]
            } else {
                rgb
            };
            for c in 0..3 {
                total += (i64::from(p[c]) - want[c]).unsigned_abs();
            }
            assert_eq!(p[3], 255, "opaque");
        }
        total as f64 / (px.len() / 4 * 3) as f64
    }

    #[test]
    fn baseline_progressive_and_grayscale_decode_to_the_gradient() {
        for (name, input, gray) in [
            ("baseline", BASELINE, false),
            ("progressive", PROGRESSIVE, false),
            ("grayscale", GRAYSCALE, true),
        ] {
            let (w, h, px) = pixels(input);
            assert_eq!((w, h, px.len()), (64, 48, 64 * 48 * 4), "{name}");
            let err = error_from_gradient(&px, gray);
            assert!(err < 3.0, "{name}: mean error {err}");
        }
    }

    #[test]
    fn arithmetic_coding_is_not_accepted() {
        // Built without the `arith` feature; senders never produce it.
        assert!(decode(ARITHMETIC, 64, 48, CAP).is_err());
    }

    #[test]
    fn dimensions_and_size_over_the_caps_are_refused() {
        assert_eq!(decode(BASELINE, 63, 48, CAP), Err(JobError::TooLarge));
        assert_eq!(decode(BASELINE, 64, 47, CAP), Err(JobError::TooLarge));
        assert_eq!(
            decode(BASELINE, 64, 48, 64 * 48 * 4 - 1),
            Err(JobError::TooLarge)
        );
        assert!(decode(BASELINE, 64, 48, 64 * 48 * 4).is_ok());
    }

    #[test]
    fn a_huge_claimed_size_is_refused_from_the_header() {
        // Rewrite the frame header to claim 65535 × 65535 (16 GiB of RGBA).
        let mut input = BASELINE.to_vec();
        let sof = input.windows(2).position(|w| w == [0xff, 0xc0]).unwrap();
        input[sof + 5..sof + 9].copy_from_slice(&[0xff, 0xff, 0xff, 0xff]);
        assert_eq!(decode(&input, 8192, 8192, CAP), Err(JobError::TooLarge));
        assert_eq!(
            decode(&input, 65535, 65535, u32::MAX),
            Err(JobError::TooLarge)
        );
    }

    #[test]
    fn truncated_empty_and_garbage_input_is_refused() {
        assert!(decode(&[], 64, 48, CAP).is_err());
        assert!(decode(b"not a jpeg at all", 64, 48, CAP).is_err());
        for cut in [2, 20, 200, BASELINE.len() - 2] {
            assert!(
                decode(&BASELINE[..cut], 64, 48, CAP).is_err(),
                "cut at {cut}"
            );
        }
    }

    #[test]
    fn mutated_files_never_panic_and_never_return_a_wrong_buffer() {
        // xorshift64, fixed seed: the same 3000 cases every run.
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for base in [BASELINE, PROGRESSIVE, GRAYSCALE] {
            for _ in 0..1000 {
                let mut input = base.to_vec();
                for _ in 0..(1 + next() % 8) {
                    let at = (next() % input.len() as u64) as usize;
                    input[at] = next() as u8;
                }
                if let Ok(Output::Image {
                    width,
                    height,
                    pixels,
                }) = decode(&input, 64, 48, CAP)
                {
                    assert!(width <= 64 && height <= 48);
                    assert_eq!(
                        pixels.len() as u64,
                        u64::from(width) * u64::from(height) * 4
                    );
                }
            }
        }
    }
}
