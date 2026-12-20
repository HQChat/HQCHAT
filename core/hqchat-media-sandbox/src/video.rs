//! AV1 video in an MP4 container, to RGBA8 frames.
//!
//! The container is read by mp4parse (no `unsafe`, fallible allocation) and
//! held to what HQChat sends: one AV1 track, Main profile, 8-bit 4:2:0, at
//! most level 4.1, its sample table inside the input, presentation times
//! rising. Everything else in the file (audio, other boxes, metadata) is
//! ignored and never leaves the worker. The checks run before the decoder
//! is opened, so a file that claims to be huge or endless is refused first.
//!
//! [`probe`] answers what the app needs to play a video in parts: its size,
//! frame count and duration. [`decode`] returns a run of frames, starting
//! from the keyframe at or before the first one asked for. Decoding goes
//! through [`hqchat_av1`], rav1d without its assembly.

use std::io::Cursor;

use hqchat_av1::{Av1Error, Decoder, Frame};
use mp4parse::unstable::{CheckedInteger, create_sample_table};
use mp4parse::{CodecType, SampleEntry, TrackType, VideoCodecSpecific};

use crate::frame::{JobError, Output};

/// The most frames a video may have: three minutes at 60 fps.
pub const MAX_FRAMES: u32 = 3 * 60 * 60;

/// The highest AV1 level accepted, 4.1 (`seq_level_idx` 9): 1080p at up to
/// 60 fps, beyond anything HQChat sends.
const MAX_LEVEL: u8 = 9;

/// The longest side of a frame [`keyframes`] returns: the safety engine's
/// tiling threshold, enough for it to rate the frame as it rates a photo.
pub const SCAN_SIDE: u32 = 448;

/// Bytes of a [`probe`] answer.
pub const INFO_BYTES: usize = 20;

/// Bytes of the run a [`decode`] input starts with: first frame, frame
/// count.
pub const RUN_BYTES: usize = 8;

/// What [`probe`] reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VideoInfo {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Number of frames.
    pub frames: u32,
    /// Duration in microseconds, from the first frame's start to the last
    /// one's end.
    pub duration_us: u64,
}

impl VideoInfo {
    /// The [`INFO_BYTES`] it travels as.
    pub fn to_bytes(self) -> [u8; INFO_BYTES] {
        let mut out = [0; INFO_BYTES];
        let parts = self
            .width
            .to_be_bytes()
            .into_iter()
            .chain(self.height.to_be_bytes())
            .chain(self.frames.to_be_bytes())
            .chain(self.duration_us.to_be_bytes());
        for (slot, byte) in out.iter_mut().zip(parts) {
            *slot = byte;
        }
        out
    }

    /// Reads [`Self::to_bytes`] back; `None` unless exactly that long.
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let bytes: &[u8; INFO_BYTES] = bytes.try_into().ok()?;
        let (width, rest) = bytes.split_first_chunk::<4>()?;
        let (height, rest) = rest.split_first_chunk::<4>()?;
        let (frames, rest) = rest.split_first_chunk::<4>()?;
        let duration: &[u8; 8] = rest.try_into().ok()?;
        Some(Self {
            width: u32::from_be_bytes(*width),
            height: u32::from_be_bytes(*height),
            frames: u32::from_be_bytes(*frames),
            duration_us: u64::from_be_bytes(*duration),
        })
    }
}

/// The input of a [`decode`] job: the run of frames, then the file.
pub fn decode_input(first: u32, count: u32, file: &[u8]) -> Vec<u8> {
    let mut input = Vec::with_capacity(file.len().saturating_add(RUN_BYTES));
    input.extend_from_slice(&first.to_be_bytes());
    input.extend_from_slice(&count.to_be_bytes());
    input.extend_from_slice(file);
    input
}

/// Splits a [`decode`] input into its run and its file.
pub fn split_decode_input(input: &[u8]) -> Option<(u32, u32, &[u8])> {
    let (first, rest) = input.split_first_chunk::<4>()?;
    let (count, file) = rest.split_first_chunk::<4>()?;
    Some((u32::from_be_bytes(*first), u32::from_be_bytes(*count), file))
}

/// One sample of the track: where its bytes are and when it shows.
struct Sample {
    start: u64,
    end: u64,
    at: i64,
    until: i64,
    sync: bool,
}

/// A video track that passed the checks.
struct Track {
    width: u32,
    height: u32,
    timescale: u64,
    samples: Vec<Sample>,
}

/// Reads and checks `file`'s video track.
fn track(file: &[u8], max_width: u32, max_height: u32) -> Result<Track, JobError> {
    let context = mp4parse::read_mp4(&mut Cursor::new(file)).map_err(|_| JobError::Corrupt)?;
    let mut videos = context
        .tracks
        .iter()
        .filter(|t| t.track_type == TrackType::Video);
    let track = videos.next().ok_or(JobError::Unsupported)?;
    if videos.next().is_some() {
        return Err(JobError::Unsupported);
    }
    let stsd = track.stsd.as_ref().ok_or(JobError::Corrupt)?;
    let [SampleEntry::Video(entry)] = stsd.descriptions.as_slice() else {
        return Err(JobError::Unsupported);
    };
    if entry.codec_type != CodecType::AV1 || !entry.protection_info.is_empty() {
        return Err(JobError::Unsupported);
    }
    let VideoCodecSpecific::AV1Config(config) = &entry.codec_specific else {
        return Err(JobError::Unsupported);
    };
    let main_8bit_420 = config.profile == 0
        && config.bit_depth == 8
        && !config.monochrome
        && config.chroma_subsampling_x == 1
        && config.chroma_subsampling_y == 1;
    if !main_8bit_420 {
        return Err(JobError::Unsupported);
    }
    if config.level > MAX_LEVEL {
        return Err(JobError::TooLarge);
    }
    let (width, height) = (u32::from(entry.width), u32::from(entry.height));
    if width == 0 || height == 0 {
        return Err(JobError::Corrupt);
    }
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    let timescale = track.timescale.ok_or(JobError::Corrupt)?.0;
    if timescale == 0 {
        return Err(JobError::Corrupt);
    }
    // The sample table's size is bounded by the boxes' own sizes, which the
    // input's length bounds; the frame cap is checked before any decoding.
    let samples = create_sample_table(track, CheckedInteger(0)).ok_or(JobError::Corrupt)?;
    let count = u32::try_from(samples.len()).map_err(|_| JobError::TooLarge)?;
    if count == 0 {
        return Err(JobError::Corrupt);
    }
    if count > MAX_FRAMES {
        return Err(JobError::TooLarge);
    }
    let len = u64::try_from(file.len()).map_err(|_| JobError::TooLarge)?;
    let samples: Vec<Sample> = samples
        .iter()
        .map(|s| Sample {
            start: s.start_offset.0,
            end: s.end_offset.0,
            at: s.start_composition.0,
            until: s.end_composition.0,
            sync: s.sync,
        })
        .collect();
    let mut last = None;
    for sample in &samples {
        if !(sample.start < sample.end && sample.end <= len) {
            return Err(JobError::Corrupt);
        }
        let at = sample.at;
        if at < 0 || sample.until <= at {
            return Err(JobError::Corrupt);
        }
        if last.is_some_and(|previous| at <= previous) {
            // Presentation order is decode order: HQChat sends no B-frames,
            // and a reordered stream is refused rather than reordered.
            return Err(JobError::Unsupported);
        }
        last = Some(at);
    }
    if !samples.first().is_some_and(|s| s.sync) {
        return Err(JobError::Corrupt);
    }
    Ok(Track {
        width,
        height,
        timescale,
        samples,
    })
}

/// Ticks of `timescale` to microseconds.
fn micros(ticks: i64, timescale: u64) -> Result<u64, JobError> {
    let ticks = u128::try_from(ticks).map_err(|_| JobError::Corrupt)?;
    let us = ticks
        .checked_mul(1_000_000)
        .and_then(|n| n.checked_div(u128::from(timescale)))
        .ok_or(JobError::Corrupt)?;
    u64::try_from(us).map_err(|_| JobError::TooLarge)
}

/// The size, frame count and duration of the video in `file`.
pub fn probe(file: &[u8], max_width: u32, max_height: u32) -> Result<Output, JobError> {
    let track = track(file, max_width, max_height)?;
    let first = track.samples.first().ok_or(JobError::Corrupt)?;
    let last = track.samples.last().ok_or(JobError::Corrupt)?;
    let span = last.until.checked_sub(first.at).ok_or(JobError::Corrupt)?;
    let info = VideoInfo {
        width: track.width,
        height: track.height,
        frames: u32::try_from(track.samples.len()).map_err(|_| JobError::TooLarge)?,
        duration_us: micros(span, track.timescale)?,
    };
    Ok(Output::Bytes(info.to_bytes().to_vec()))
}

/// Every keyframe of the video in `file`, scaled down to fit [`SCAN_SIDE`],
/// for the app's safety engine to rate before the video plays. Keyframes
/// decode on their own, so this costs one frame per keyframe, not the
/// video.
pub fn keyframes(
    file: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let track = track(file, max_width, max_height)?;
    let (width, height) = scan_size(track.width, track.height);
    let keys: Vec<&Sample> = track.samples.iter().filter(|s| s.sync).collect();
    let frame_bytes = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|n| n.checked_mul(4))
        .ok_or(JobError::TooLarge)?;
    let count = u64::try_from(keys.len()).map_err(|_| JobError::TooLarge)?;
    let output_bytes = frame_bytes.checked_mul(count).ok_or(JobError::TooLarge)?;
    if output_bytes > u64::from(max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    let pixels_limit = track
        .width
        .checked_mul(track.height)
        .ok_or(JobError::TooLarge)?;
    let mut decoder = Decoder::new(pixels_limit).map_err(error)?;
    let mut pixels = Vec::new();
    pixels
        .try_reserve_exact(usize::try_from(output_bytes).map_err(|_| JobError::TooLarge)?)
        .map_err(|_| JobError::TooLarge)?;
    let mut times = Vec::with_capacity(keys.len());
    let mut full = Vec::new();
    let mut keep = |frame: Frame, pixels: &mut Vec<u8>| -> Result<(), JobError> {
        if frame.width != track.width || frame.height != track.height {
            return Err(JobError::Corrupt);
        }
        times.push(micros(frame.timestamp, track.timescale)?);
        full.clear();
        to_rgba(&frame, &mut full)?;
        shrink(&full, track.width, track.height, width, height, pixels)
    };
    for sample in keys.iter().copied() {
        let from = usize::try_from(sample.start).map_err(|_| JobError::Corrupt)?;
        let to = usize::try_from(sample.end).map_err(|_| JobError::Corrupt)?;
        let bytes = file.get(from..to).ok_or(JobError::Corrupt)?;
        for frame in decoder.decode(bytes, sample.at).map_err(error)? {
            keep(frame, &mut pixels)?;
        }
    }
    for frame in decoder.finish().map_err(error)? {
        keep(frame, &mut pixels)?;
    }
    if times.len() != keys.len() {
        return Err(JobError::Corrupt);
    }
    Ok(Output::Video {
        width,
        height,
        times_us: times,
        pixels,
    })
}

/// The size a `width × height` frame is scanned at: the same, or scaled
/// down so its longest side is [`SCAN_SIDE`], never under one pixel.
pub fn scan_size(width: u32, height: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= SCAN_SIDE {
        return (width, height);
    }
    let scale = |side: u32| {
        let scaled = u64::from(side)
            .saturating_mul(u64::from(SCAN_SIDE))
            .checked_div(u64::from(longest))
            .unwrap_or(1);
        u32::try_from(scaled).unwrap_or(SCAN_SIDE).max(1)
    };
    (scale(width), scale(height))
}

/// Appends `rgba` (`width × height`) scaled down to `to_width × to_height`
/// by averaging the source pixels each target pixel covers.
fn shrink(
    rgba: &[u8],
    width: u32,
    height: u32,
    to_width: u32,
    to_height: u32,
    out: &mut Vec<u8>,
) -> Result<(), JobError> {
    let span = |i: u32, to: u32, from: u32| -> Result<(usize, usize), JobError> {
        let start = u64::from(i)
            .checked_mul(u64::from(from))
            .and_then(|n| n.checked_div(u64::from(to)))
            .ok_or(JobError::Corrupt)?;
        let end = u64::from(i)
            .checked_add(1)
            .and_then(|n| n.checked_mul(u64::from(from)))
            .and_then(|n| n.checked_div(u64::from(to)))
            .ok_or(JobError::Corrupt)?
            .max(start.saturating_add(1));
        Ok((
            usize::try_from(start).map_err(|_| JobError::Corrupt)?,
            usize::try_from(end).map_err(|_| JobError::Corrupt)?,
        ))
    };
    let row_bytes = usize::try_from(width)
        .ok()
        .and_then(|w| w.checked_mul(4))
        .ok_or(JobError::Corrupt)?;
    for y in 0..to_height {
        let (top, bottom) = span(y, to_height, height)?;
        for x in 0..to_width {
            let (left, right) = span(x, to_width, width)?;
            let mut sum = [0u64; 4];
            let mut n = 0u64;
            for row in top..bottom {
                let start = row.checked_mul(row_bytes).ok_or(JobError::Corrupt)?;
                let line = rgba.get(start..).ok_or(JobError::Corrupt)?;
                let from = left.checked_mul(4).ok_or(JobError::Corrupt)?;
                let to = right.checked_mul(4).ok_or(JobError::Corrupt)?;
                for pixel in line.get(from..to).ok_or(JobError::Corrupt)?.chunks_exact(4) {
                    for (total, &channel) in sum.iter_mut().zip(pixel) {
                        *total = total.saturating_add(u64::from(channel));
                    }
                    n = n.saturating_add(1);
                }
            }
            for total in sum {
                let mean = total.checked_div(n).ok_or(JobError::Corrupt)?;
                out.push(u8::try_from(mean).unwrap_or(u8::MAX));
            }
        }
    }
    Ok(())
}

/// Frames `first` to `first + count - 1` of the video in `input` (see
/// [`decode_input`]), as RGBA8.
pub fn decode(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let (first, count, file) = split_decode_input(input).ok_or(JobError::BadRequest)?;
    let track = track(file, max_width, max_height)?;
    let total = u32::try_from(track.samples.len()).map_err(|_| JobError::TooLarge)?;
    let end = first.checked_add(count).ok_or(JobError::BadRequest)?;
    if count == 0 || end > total {
        return Err(JobError::BadRequest);
    }
    let frame_bytes = u64::from(track.width)
        .checked_mul(u64::from(track.height))
        .and_then(|n| n.checked_mul(4))
        .ok_or(JobError::TooLarge)?;
    let output_bytes = frame_bytes
        .checked_mul(u64::from(count))
        .ok_or(JobError::TooLarge)?;
    if output_bytes > u64::from(max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    let first = usize::try_from(first).map_err(|_| JobError::TooLarge)?;
    let end = usize::try_from(end).map_err(|_| JobError::TooLarge)?;
    let wanted = track.samples.get(first..end).ok_or(JobError::BadRequest)?;
    let start = track
        .samples
        .get(..=first)
        .and_then(|s| s.iter().rposition(|s| s.sync))
        .ok_or(JobError::Corrupt)?;
    let from = wanted.first().ok_or(JobError::BadRequest)?.at;

    let pixels_limit = track
        .width
        .checked_mul(track.height)
        .ok_or(JobError::TooLarge)?;
    let mut decoder = Decoder::new(pixels_limit).map_err(error)?;
    let mut pixels = Vec::new();
    pixels
        .try_reserve_exact(usize::try_from(output_bytes).map_err(|_| JobError::TooLarge)?)
        .map_err(|_| JobError::TooLarge)?;
    let mut times = Vec::with_capacity(wanted.len());
    let mut keep = |frame: Frame, pixels: &mut Vec<u8>| -> Result<(), JobError> {
        if frame.timestamp < from || times.len() >= wanted.len() {
            return Ok(());
        }
        if frame.width != track.width || frame.height != track.height {
            return Err(JobError::Corrupt);
        }
        times.push(micros(frame.timestamp, track.timescale)?);
        to_rgba(&frame, pixels)
    };
    for sample in track.samples.get(start..end).ok_or(JobError::Corrupt)? {
        let from = usize::try_from(sample.start).map_err(|_| JobError::Corrupt)?;
        let to = usize::try_from(sample.end).map_err(|_| JobError::Corrupt)?;
        let bytes = file.get(from..to).ok_or(JobError::Corrupt)?;
        for frame in decoder.decode(bytes, sample.at).map_err(error)? {
            keep(frame, &mut pixels)?;
        }
    }
    for frame in decoder.finish().map_err(error)? {
        keep(frame, &mut pixels)?;
    }
    if times.len() != wanted.len() {
        return Err(JobError::Corrupt);
    }
    Ok(Output::Video {
        width: track.width,
        height: track.height,
        times_us: times,
        pixels,
    })
}

/// Appends `frame` as RGBA8, converting with the BT.709 limited-range
/// matrix that HQChat's encoder writes, in 8.8 fixed point.
fn to_rgba(frame: &Frame, out: &mut Vec<u8>) -> Result<(), JobError> {
    let width = usize::try_from(frame.width).map_err(|_| JobError::TooLarge)?;
    let chroma_width = width.div_ceil(2);
    for (row, luma) in frame.y.chunks_exact(width).enumerate() {
        let chroma_row = row.checked_div(2).ok_or(JobError::Corrupt)?;
        let start = chroma_row
            .checked_mul(chroma_width)
            .ok_or(JobError::Corrupt)?;
        let end = start.checked_add(chroma_width).ok_or(JobError::Corrupt)?;
        let us = frame.u.get(start..end).ok_or(JobError::Corrupt)?;
        let vs = frame.v.get(start..end).ok_or(JobError::Corrupt)?;
        for (column, &y) in luma.iter().enumerate() {
            let pair = column.checked_div(2).ok_or(JobError::Corrupt)?;
            let u = *us.get(pair).ok_or(JobError::Corrupt)?;
            let v = *vs.get(pair).ok_or(JobError::Corrupt)?;
            out.extend_from_slice(&bt709(y, u, v));
        }
    }
    Ok(())
}

/// One BT.709 limited-range pixel to RGBA8.
fn bt709(y: u8, u: u8, v: u8) -> [u8; 4] {
    // Every intermediate fits an i32 by far: |c·298| < 80 000, and each
    // coefficient times ±128 under 60 000.
    let c = i32::from(y).saturating_sub(16).saturating_mul(298);
    let d = i32::from(u).saturating_sub(128);
    let e = i32::from(v).saturating_sub(128);
    let channel = |sum: i32| -> u8 {
        let scaled = sum.saturating_add(128) >> 8;
        u8::try_from(scaled.clamp(0, 255)).unwrap_or(u8::MAX)
    };
    [
        channel(c.saturating_add(e.saturating_mul(459))),
        channel(
            c.saturating_sub(d.saturating_mul(55))
                .saturating_sub(e.saturating_mul(136)),
        ),
        channel(c.saturating_add(d.saturating_mul(541))),
        u8::MAX,
    ]
}

fn error(e: Av1Error) -> JobError {
    match e {
        Av1Error::Unsupported => JobError::Unsupported,
        Av1Error::TooLarge | Av1Error::OutOfMemory => JobError::TooLarge,
        _ => JobError::Corrupt,
    }
}

#[cfg(test)]
mod tests {
    //! Fixtures: `tests/fixtures/clip*.mp4` (see `VIDEO.md` there).

    use super::*;

    const CLIP: &[u8] = include_bytes!("../tests/fixtures/clip.mp4");
    const CLIP_444: &[u8] = include_bytes!("../tests/fixtures/clip444.mp4");

    fn info(output: Output) -> VideoInfo {
        let Output::Bytes(bytes) = output else {
            panic!("not bytes")
        };
        VideoInfo::from_bytes(&bytes).unwrap()
    }

    #[test]
    fn a_clip_is_probed_for_its_size_frames_and_duration() {
        let info = info(probe(CLIP, 1920, 1920).unwrap());
        assert_eq!(
            info,
            VideoInfo {
                width: 96,
                height: 64,
                frames: 10,
                duration_us: 1_000_000
            }
        );
        assert_eq!(VideoInfo::from_bytes(&info.to_bytes()), Some(info));
        assert_eq!(VideoInfo::from_bytes(&[0; 19]), None);
    }

    #[test]
    fn a_run_of_frames_is_decoded_from_the_keyframe_before_it() {
        let Output::Video {
            width,
            height,
            times_us,
            pixels,
        } = decode(&decode_input(6, 3, CLIP), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!("not video")
        };
        assert_eq!((width, height), (96, 64));
        assert_eq!(times_us, [600_000, 700_000, 800_000]);
        assert_eq!(pixels.len(), 96 * 64 * 4 * 3);
        assert!(pixels.chunks_exact(4).all(|p| p[3] == 255));
        assert!(
            pixels.chunks_exact(4).any(|p| p[0] > 200),
            "colour, not grey"
        );
    }

    #[test]
    fn the_same_frame_decodes_alike_whatever_run_it_is_in() {
        let frame = 96 * 64 * 4;
        let Output::Video { pixels: alone, .. } =
            decode(&decode_input(7, 1, CLIP), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        let Output::Video { pixels: all, .. } =
            decode(&decode_input(0, 10, CLIP), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        assert_eq!(alone, all[7 * frame..8 * frame]);
    }

    #[test]
    fn runs_outside_the_video_or_over_the_caps_are_refused() {
        let all = |first, count, max| decode(&decode_input(first, count, CLIP), 1920, 1920, max);
        assert_eq!(all(9, 2, u32::MAX), Err(JobError::BadRequest));
        assert_eq!(all(0, 0, u32::MAX), Err(JobError::BadRequest));
        assert_eq!(all(u32::MAX, 2, u32::MAX), Err(JobError::BadRequest));
        assert_eq!(all(0, 10, 96 * 64 * 4 * 9), Err(JobError::TooLarge));
        assert_eq!(
            decode(&[0; 7], 1920, 1920, u32::MAX),
            Err(JobError::BadRequest)
        );
    }

    #[test]
    fn a_video_over_the_size_caps_is_refused_before_decoding() {
        assert_eq!(probe(CLIP, 95, 1920), Err(JobError::TooLarge));
        assert_eq!(probe(CLIP, 1920, 63), Err(JobError::TooLarge));
    }

    #[test]
    fn what_hqchat_does_not_send_is_refused() {
        assert_eq!(probe(CLIP_444, 1920, 1920), Err(JobError::Unsupported));
        assert!(probe(b"not an mp4 at all", 1920, 1920).is_err());
        assert!(probe(&[], 1920, 1920).is_err());
    }

    #[test]
    fn a_cut_short_file_is_refused_not_half_shown() {
        for len in [16, CLIP.len() / 2, CLIP.len() - 1] {
            let cut = &CLIP[..len];
            assert!(
                probe(cut, 1920, 1920).is_err()
                    || decode(&decode_input(0, 10, cut), 1920, 1920, u32::MAX).is_err()
            );
        }
    }

    #[test]
    fn every_keyframe_is_returned_for_the_safety_scan() {
        let Output::Video {
            width,
            height,
            times_us,
            pixels,
        } = keyframes(CLIP, 1920, 1920, u32::MAX).unwrap()
        else {
            panic!("not video")
        };
        assert_eq!((width, height), (96, 64), "already under the scan size");
        assert_eq!(times_us, [0, 500_000], "a keyframe every 5 frames");
        assert_eq!(pixels.len(), 96 * 64 * 4 * 2);
        let Output::Video { pixels: first, .. } =
            decode(&decode_input(5, 1, CLIP), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        assert_eq!(first, pixels[96 * 64 * 4..], "the same pixels as playback");
        assert_eq!(
            keyframes(CLIP, 1920, 1920, 96 * 64 * 4),
            Err(JobError::TooLarge)
        );
    }

    #[test]
    fn scanned_frames_fit_the_scan_size() {
        assert_eq!(scan_size(1280, 720), (448, 252));
        assert_eq!(scan_size(720, 1280), (252, 448));
        assert_eq!(scan_size(448, 100), (448, 100));
        assert_eq!(scan_size(10_000, 1), (448, 1));
        let mut out = Vec::new();
        let rgba: Vec<u8> = [[0, 0, 0, 255], [200, 100, 50, 255]].repeat(2).concat();
        shrink(&rgba, 2, 2, 1, 1, &mut out).unwrap();
        assert_eq!(out, [100, 50, 25, 255]);
    }

    #[test]
    fn colours_convert_with_the_bt709_limited_matrix() {
        assert_eq!(bt709(16, 128, 128), [0, 0, 0, 255]);
        assert_eq!(bt709(235, 128, 128), [255, 255, 255, 255]);
        assert_eq!(bt709(0, 0, 0), [0, 77, 0, 255]);
        assert_eq!(bt709(255, 255, 255), [255, 183, 255, 255]);
    }
}
