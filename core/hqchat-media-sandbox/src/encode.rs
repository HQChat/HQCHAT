//! What the app sends, as a JPEG holding nothing but the image.
//!
//! The platform decodes the user's own photo (or renders a PDF page) to
//! RGBA8 pixels. The worker flattens transparency onto white, scales the
//! image so its longest side is at most [`LONGEST_SIDE`], and encodes it
//! with jpeg-encoder (built without SIMD: no `unsafe`). The file has a JFIF
//! header and the image: no EXIF, no ICC profile, no comment, no
//! thumbnail. Rotation is the platform's to bake into the pixels.
//!
//! [`check_encoded`] is the app's check that a worker's JPEG is exactly
//! that, read from its segment headers without decoding the image.

use jpeg_encoder::{ColorType, Encoder, SamplingFactor};

use crate::frame::{JobError, Output};

/// The longest side of a sent image or PDF page, in pixels.
pub const LONGEST_SIDE: u32 = 2048;

/// The most pages of a PDF the app sends.
pub const MAX_PDF_PAGES: u32 = 50;

/// JPEG quality for sent images.
const QUALITY: u8 = 82;

/// Bytes before the pixels in an encode job's input.
const HEADER: usize = 8;

/// An encode job's input: `width u32 ‖ height u32 ‖ RGBA8 pixels`, row by
/// row. `None` when the pixels are not `width × height × 4` bytes.
pub fn input(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    if rgba_len(width, height)? != u64::try_from(rgba.len()).ok()? {
        return None;
    }
    let mut out = Vec::with_capacity(rgba.len().saturating_add(HEADER));
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(rgba);
    Some(out)
}

/// An encode job's input, read back and held to the caps.
struct Pixels<'a> {
    width: u32,
    height: u32,
    rgba: &'a [u8],
}

fn parse(input: &[u8], max_width: u32, max_height: u32) -> Result<Pixels<'_>, JobError> {
    let (header, rgba) = input.split_at_checked(HEADER).ok_or(JobError::Corrupt)?;
    let (w, h) = header.split_at_checked(4).ok_or(JobError::Corrupt)?;
    let width = u32::from_be_bytes(w.try_into().map_err(|_| JobError::Corrupt)?);
    let height = u32::from_be_bytes(h.try_into().map_err(|_| JobError::Corrupt)?);
    if width == 0 || height == 0 {
        return Err(JobError::Corrupt);
    }
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    if rgba_len(width, height) != u64::try_from(rgba.len()).ok() {
        return Err(JobError::Corrupt);
    }
    Ok(Pixels {
        width,
        height,
        rgba,
    })
}

fn rgba_len(width: u32, height: u32) -> Option<u64> {
    u64::from(width)
        .checked_mul(u64::from(height))?
        .checked_mul(4)
}

/// The size an image of `width × height` is sent at: its longest side at
/// most [`LONGEST_SIDE`], the other scaled to match (at least 1).
pub fn target_size(width: u32, height: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= LONGEST_SIDE {
        return (width, height);
    }
    let scale = |side: u32| -> u32 {
        let scaled = div_round(
            u64::from(side).saturating_mul(u64::from(LONGEST_SIDE)),
            u64::from(longest),
        );
        u32::try_from(scaled)
            .unwrap_or(LONGEST_SIDE)
            .clamp(1, LONGEST_SIDE)
    };
    (scale(width), scale(height))
}

/// Encodes an encode job's input to a JPEG within the caps.
pub fn encode(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let pixels = parse(input, max_width, max_height)?;
    let rgb = flatten(pixels.rgba);
    let (width, height) = target_size(pixels.width, pixels.height);
    let rgb = resize(&rgb, (pixels.width, pixels.height), (width, height))?;
    let w = u16::try_from(width).map_err(|_| JobError::TooLarge)?;
    let h = u16::try_from(height).map_err(|_| JobError::TooLarge)?;
    let mut jpeg = Vec::new();
    let mut encoder = Encoder::new(&mut jpeg, QUALITY);
    encoder.set_sampling_factor(SamplingFactor::F_2_2);
    encoder
        .encode(&rgb, w, h, ColorType::Rgb)
        .map_err(|_| JobError::Corrupt)?;
    if u32::try_from(jpeg.len()).map_or(true, |n| n > max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    Ok(Output::Bytes(jpeg))
}

/// RGBA8 to RGB8 over a white background.
fn flatten(rgba: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity(rgba.len().saturating_div(4).saturating_mul(3));
    for px in rgba.chunks_exact(4) {
        let [r, g, b, a] = [0, 1, 2, 3].map(|i| u64::from(px.get(i).copied().unwrap_or(0)));
        let white = 255u64.saturating_sub(a).saturating_mul(255);
        for c in [r, g, b] {
            let v = div_round(c.saturating_mul(a).saturating_add(white), 255);
            rgb.push(u8::try_from(v).unwrap_or(u8::MAX));
        }
    }
    rgb
}

/// One output pixel's sources along an axis: the first source index and
/// each source's overlap with the output pixel, summing to the source
/// length (an exact area average).
struct Tap {
    start: usize,
    weights: Vec<u64>,
}

fn taps(src: u32, dst: u32) -> Vec<Tap> {
    let (s, d) = (u64::from(src), u64::from(dst));
    (0..d)
        .map(|i| {
            // In units of 1/d of a source pixel: source j spans [j·d, (j+1)·d),
            // output i spans [i·s, (i+1)·s).
            let lo = i.saturating_mul(s);
            let hi = lo.saturating_add(s);
            let first = lo.checked_div(d).unwrap_or(0);
            let last = hi.saturating_sub(1).checked_div(d).unwrap_or(0);
            let weights = (first..=last)
                .map(|j| {
                    let start = j.saturating_mul(d).max(lo);
                    let end = j.saturating_add(1).saturating_mul(d).min(hi);
                    end.saturating_sub(start)
                })
                .collect();
            Tap {
                start: usize::try_from(first).unwrap_or(usize::MAX),
                weights,
            }
        })
        .collect()
}

/// Scales RGB8 pixels from `src` to `dst` (no larger) by area averaging,
/// across then down.
fn resize(rgb: &[u8], src: (u32, u32), dst: (u32, u32)) -> Result<Vec<u8>, JobError> {
    if src == dst {
        return Ok(rgb.to_vec());
    }
    let size = |n: u32| usize::try_from(n).map_err(|_| JobError::TooLarge);
    let (sw, sh, dw) = (size(src.0)?, size(src.1)?, size(dst.0)?);
    let src_row = sw.checked_mul(3).ok_or(JobError::TooLarge)?;
    let dst_row = dw.checked_mul(3).ok_or(JobError::TooLarge)?;

    let across = taps(src.0, dst.0);
    let mut wide = Vec::with_capacity(dst_row.saturating_mul(sh));
    for row in rgb.chunks_exact(src_row) {
        for tap in &across {
            for c in 0..3 {
                let sum = tap.weights.iter().enumerate().fold(0u64, |acc, (k, w)| {
                    let x = tap
                        .start
                        .saturating_add(k)
                        .saturating_mul(3)
                        .saturating_add(c);
                    acc.saturating_add(
                        w.saturating_mul(u64::from(row.get(x).copied().unwrap_or(0))),
                    )
                });
                wide.push(average(sum, src.0));
            }
        }
    }

    let down = taps(src.1, dst.1);
    let mut out = Vec::with_capacity(dst_row.saturating_mul(down.len()));
    for tap in &down {
        for x in 0..dst_row {
            let sum = tap.weights.iter().enumerate().fold(0u64, |acc, (k, w)| {
                let at = tap
                    .start
                    .saturating_add(k)
                    .saturating_mul(dst_row)
                    .saturating_add(x);
                acc.saturating_add(w.saturating_mul(u64::from(wide.get(at).copied().unwrap_or(0))))
            });
            out.push(average(sum, src.1));
        }
    }
    Ok(out)
}

fn average(sum: u64, total: u32) -> u8 {
    u8::try_from(div_round(sum, u64::from(total))).unwrap_or(u8::MAX)
}

/// `n / d` rounded half up; 0 when `d` is 0.
fn div_round(n: u64, d: u64) -> u64 {
    n.saturating_add(d.checked_div(2).unwrap_or(0))
        .checked_div(d)
        .unwrap_or(0)
}

/// Why a worker's JPEG was not accepted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EncodedError {
    /// Not a well-formed sequence of JPEG segments.
    Malformed,
    /// A segment that may carry metadata or that this encoder never writes.
    UnexpectedSegment(u8),
    /// The frame header names another size, depth or component count.
    WrongFrame,
}

/// Checks that `jpeg` is what [`encode`] writes for an image sent at
/// `width × height`: a JFIF header, quantization and Huffman tables, one
/// baseline 8-bit three-component frame of that size, one scan, and the
/// end-of-image marker; no other segment. The entropy-coded data is not
/// read.
pub fn check_encoded(jpeg: &[u8], width: u32, height: u32) -> Result<(), EncodedError> {
    let mut rest = jpeg
        .strip_prefix(&[0xFF, 0xD8])
        .ok_or(EncodedError::Malformed)?;
    let mut seen_frame = false;
    let mut first = true;
    loop {
        let (marker, after) = match rest {
            [0xFF, marker, after @ ..] => (*marker, after),
            _ => return Err(EncodedError::Malformed),
        };
        let (len, _) = after
            .split_first_chunk::<2>()
            .ok_or(EncodedError::Malformed)?;
        let len = usize::from(u16::from_be_bytes(*len));
        let body_len = len.checked_sub(2).ok_or(EncodedError::Malformed)?;
        let body = after.get(2..len).ok_or(EncodedError::Malformed)?;
        let next = after.get(len..).ok_or(EncodedError::Malformed)?;
        match marker {
            0xE0 if first => {
                if !body.starts_with(b"JFIF\0") {
                    return Err(EncodedError::UnexpectedSegment(marker));
                }
            }
            0xDB | 0xC4 => {}
            0xC0 if !seen_frame => {
                check_frame(body, width, height)?;
                seen_frame = true;
            }
            0xDA if seen_frame => {
                // The scan runs to the end-of-image marker, which ends the file.
                return if body_len > 0 && next.ends_with(&[0xFF, 0xD9]) {
                    Ok(())
                } else {
                    Err(EncodedError::Malformed)
                };
            }
            other => return Err(EncodedError::UnexpectedSegment(other)),
        }
        first = false;
        rest = next;
    }
}

fn check_frame(body: &[u8], width: u32, height: u32) -> Result<(), EncodedError> {
    match body {
        [8, h1, h0, w1, w0, 3, ..] => {
            let h = u32::from(u16::from_be_bytes([*h1, *h0]));
            let w = u32::from(u16::from_be_bytes([*w1, *w0]));
            if (w, h) == (width, height) {
                Ok(())
            } else {
                Err(EncodedError::WrongFrame)
            }
        }
        _ => Err(EncodedError::WrongFrame),
    }
}

/// The size [`encode`] sends an encode job's input at, if it is one.
pub fn sent_size(input: &[u8], max_width: u32, max_height: u32) -> Option<(u32, u32)> {
    let pixels = parse(input, max_width, max_height).ok()?;
    Some(target_size(pixels.width, pixels.height))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient(w: u32, h: u32) -> Vec<u8> {
        let mut px = Vec::new();
        for y in 0..h {
            for x in 0..w {
                px.extend_from_slice(&[
                    (x * 255 / w.max(2).saturating_sub(1).max(1)) as u8,
                    (y % 256) as u8,
                    128,
                    255,
                ]);
            }
        }
        px
    }

    fn encode_image(w: u32, h: u32, px: &[u8]) -> Vec<u8> {
        match encode(&input(w, h, px).unwrap(), 8192, 8192, 1 << 26).unwrap() {
            Output::Bytes(jpeg) => jpeg,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn sizes_keep_the_aspect_and_cap_the_longest_side() {
        assert_eq!(target_size(640, 480), (640, 480));
        assert_eq!(target_size(2048, 10), (2048, 10));
        assert_eq!(target_size(4096, 3072), (2048, 1536));
        assert_eq!(target_size(3000, 4000), (1536, 2048));
        assert_eq!(target_size(8192, 1), (2048, 1));
        assert_eq!(target_size(1, 8192), (1, 2048));
    }

    #[test]
    fn area_averaging_is_exact() {
        // Two-to-one across: pairs average; three-to-two weighs by overlap.
        let rgb = [0, 0, 0, 255, 255, 255, 10, 20, 30, 30, 40, 50];
        assert_eq!(
            resize(&rgb, (4, 1), (2, 1)).unwrap(),
            [128, 128, 128, 20, 30, 40]
        );
        let rgb = [0, 0, 0, 90, 90, 90, 180, 180, 180];
        // Output 0 = (2·0 + 1·90) / 3, output 1 = (1·90 + 2·180) / 3.
        assert_eq!(
            resize(&rgb, (3, 1), (2, 1)).unwrap(),
            [30, 30, 30, 150, 150, 150]
        );
        // A flat image stays flat at any ratio.
        let flat = vec![77u8; 7 * 5 * 3];
        assert!(
            resize(&flat, (7, 5), (3, 2))
                .unwrap()
                .iter()
                .all(|&v| v == 77)
        );
    }

    #[test]
    fn transparency_is_flattened_onto_white() {
        assert_eq!(
            flatten(&[0, 0, 0, 0, 0, 0, 0, 255, 200, 100, 0, 128]),
            [255, 255, 255, 0, 0, 0, 227, 177, 127]
        );
    }

    #[test]
    fn a_large_photo_is_sent_at_2048_with_nothing_but_the_image() {
        let (w, h) = (3000, 2000);
        let jpeg = encode_image(w, h, &gradient(w, h));
        assert_eq!(check_encoded(&jpeg, 2048, 1365), Ok(()));
        for needle in [&b"Exif"[..], b"ICC_PROFILE", b"Adobe"] {
            assert!(!jpeg.windows(needle.len()).any(|win| win == needle));
        }
    }

    #[test]
    fn the_receiver_decodes_what_the_sender_encodes() {
        let (w, h) = (300, 200);
        let px = gradient(w, h);
        let jpeg = encode_image(w, h, &px);
        match crate::jpeg::decode(&jpeg, 8192, 8192, 1 << 26).unwrap() {
            Output::Image {
                width,
                height,
                pixels,
            } => {
                assert_eq!((width, height), (300, 200));
                let err: u64 = pixels
                    .chunks_exact(4)
                    .zip(px.chunks_exact(4))
                    .map(|(a, b)| (0..3).map(|c| u64::from(a[c].abs_diff(b[c]))).sum::<u64>())
                    .sum();
                let mean = err as f64 / (300.0 * 200.0 * 3.0);
                assert!(mean < 4.0, "mean error {mean}");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn bad_inputs_are_refused() {
        assert!(input(2, 2, &[0; 15]).is_none());
        let cap = |i: &[u8], m: u32| encode(i, m, m, 1 << 26);
        assert_eq!(cap(&[0; 7], 8192), Err(JobError::Corrupt));
        assert_eq!(
            cap(&input(0, 0, &[]).unwrap(), 8192),
            Err(JobError::Corrupt)
        );
        let mut short = input(2, 2, &[0; 16]).unwrap();
        short.pop();
        assert_eq!(cap(&short, 8192), Err(JobError::Corrupt));
        assert_eq!(
            cap(&input(9, 1, &[0; 36]).unwrap(), 8),
            Err(JobError::TooLarge)
        );
        assert_eq!(
            encode(&input(64, 64, &gradient(64, 64)).unwrap(), 8192, 8192, 100),
            Err(JobError::TooLarge)
        );
    }

    #[test]
    fn the_check_refuses_metadata_and_other_sizes() {
        let jpeg = encode_image(16, 8, &gradient(16, 8));
        assert_eq!(check_encoded(&jpeg, 16, 8), Ok(()));
        assert_eq!(check_encoded(&jpeg, 8, 16), Err(EncodedError::WrongFrame));

        // An EXIF, ICC or comment segment after the JFIF header.
        for marker in [0xE1, 0xE2, 0xFE, 0xED] {
            let mut tagged = jpeg[..20].to_vec();
            tagged.extend_from_slice(&[0xFF, marker, 0, 6, b'x', b'y', b'z', b'w']);
            tagged.extend_from_slice(&jpeg[20..]);
            assert_eq!(
                check_encoded(&tagged, 16, 8),
                Err(EncodedError::UnexpectedSegment(marker))
            );
        }
        // A progressive frame, a missing end, a cut and junk.
        let progressive: Vec<u8> = {
            let sof = jpeg.windows(2).position(|w| w == [0xFF, 0xC0]).unwrap();
            let mut p = jpeg.clone();
            p[sof + 1] = 0xC2;
            p
        };
        assert_eq!(
            check_encoded(&progressive, 16, 8),
            Err(EncodedError::UnexpectedSegment(0xC2))
        );
        assert_eq!(
            check_encoded(&jpeg[..jpeg.len() - 2], 16, 8),
            Err(EncodedError::Malformed)
        );
        assert_eq!(
            check_encoded(&jpeg[..30], 16, 8),
            Err(EncodedError::Malformed)
        );
        assert_eq!(
            check_encoded(b"\xFF\xD8\xFF", 16, 8),
            Err(EncodedError::Malformed)
        );
        assert_eq!(check_encoded(b"", 16, 8), Err(EncodedError::Malformed));
    }
}
