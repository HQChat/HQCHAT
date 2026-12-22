//! A video file's structure, checked before the platform's player reads it.
//!
//! A video is played by the platform (AVPlayer, ExoPlayer), which decodes it
//! in hardware. This is the one look HQChat takes at someone else's file
//! first, in the sandbox: the container is read by mp4parse (no `unsafe`,
//! fallible allocation) and must be a plain MP4 as the platforms' exporters
//! write it, and nothing else:
//!
//! - top-level boxes: an `ftyp` first, exactly one `moov` of at most
//!   [`MAX_MOOV_BYTES`], `mdat`, and padding (`free`, `skip`, `wide`), in
//!   any order after the `ftyp`; any other box is refused;
//! - tracks: exactly one video track and at most one sound track; a text,
//!   metadata or any other track is refused;
//! - the video: H.264 (Baseline, Main or High, which are 8-bit 4:2:0) or
//!   AV1 (Main, 8-bit 4:2:0), not protected, within the caps on its size,
//!   at most [`MAX_FRAMES`] frames and [`MAX_DURATION_US`];
//! - the sound: AAC-LC, mono or stereo, at one of [`AUDIO_RATES`];
//! - every sample's bytes inside an `mdat`, the first frame a keyframe.
//!
//! No frame is decoded here: what a decoder does with the samples is the
//! platform's. The file must be whole; a video is fetched in full before it
//! is checked and played.

use std::io::Cursor;

use mp4parse::unstable::{CheckedInteger, create_sample_table};
use mp4parse::{AudioCodecSpecific, CodecType, SampleEntry, Track, TrackType, VideoCodecSpecific};

use crate::frame::{JobError, Output};
use crate::sparse::Sparse;
use crate::video::{AUDIO_RATES, MAX_AUDIO_FRAMES, MAX_FRAMES, VideoInfo};

/// The largest `moov` read: the sample tables of the longest video are a
/// fraction of this.
pub const MAX_MOOV_BYTES: u64 = 1024 * 1024;

/// The longest video passed: three minutes, as [`MAX_FRAMES`] is.
pub const MAX_DURATION_US: u64 = 3 * 60 * 1_000_000;

/// The largest `ftyp`: a brand and a few compatible ones.
const MAX_FTYP_BYTES: u64 = 4096;

/// The most top-level boxes a file may have. An exporter writes a handful.
const MAX_BOXES: u32 = 256;

/// H.264 level 5.2, the highest of the 8-bit profiles' levels phones decode.
const MAX_AVC_LEVEL: u8 = 52;

/// AV1 level 4.1 (`seq_level_idx` 9).
const MAX_AV1_LEVEL: u8 = 9;

/// The H.264 profiles passed: Baseline, Main and High. All three are 8-bit
/// 4:2:0 by definition; the 10-bit, 4:2:2 and 4:4:4 profiles have other ids.
const AVC_PROFILES: [u8; 3] = [66, 77, 100];

/// Where a checked file keeps what: its `ftyp` and `moov`, and the byte
/// ranges of its `mdat` payloads.
struct Layout<'a> {
    ftyp: &'a [u8],
    moov: &'a [u8],
    media: Vec<(u64, u64)>,
}

/// Bytes `start..end` of `file`.
fn slice(file: &[u8], start: u64, end: u64) -> Result<&[u8], JobError> {
    let from = usize::try_from(start).map_err(|_| JobError::Corrupt)?;
    let to = usize::try_from(end).map_err(|_| JobError::Corrupt)?;
    file.get(from..to).ok_or(JobError::Corrupt)
}

/// Walks the top-level boxes of `file`.
fn layout(file: &[u8]) -> Result<Layout<'_>, JobError> {
    let total = u64::try_from(file.len()).map_err(|_| JobError::TooLarge)?;
    let (mut ftyp, mut moov, mut media) = (None, None, Vec::new());
    let (mut at, mut boxes) = (0u64, 0u32);
    while at < total {
        boxes = boxes.checked_add(1).ok_or(JobError::Unsupported)?;
        if boxes > MAX_BOXES {
            return Err(JobError::Unsupported);
        }
        let header_end = at.checked_add(8).ok_or(JobError::Corrupt)?;
        let (size, name) = slice(file, at, header_end)?
            .split_first_chunk::<4>()
            .ok_or(JobError::Corrupt)?;
        // A size of 1 is followed by the real one in 64 bits; 0 runs to the
        // end of the file.
        let (payload, end) = match u32::from_be_bytes(*size) {
            0 => (header_end, total),
            1 => {
                let large_end = header_end.checked_add(8).ok_or(JobError::Corrupt)?;
                let large: [u8; 8] = slice(file, header_end, large_end)?
                    .try_into()
                    .map_err(|_| JobError::Corrupt)?;
                let end = at
                    .checked_add(u64::from_be_bytes(large))
                    .ok_or(JobError::Corrupt)?;
                (large_end, end)
            }
            size => (
                header_end,
                at.checked_add(u64::from(size)).ok_or(JobError::Corrupt)?,
            ),
        };
        if end < payload || end > total {
            return Err(JobError::Corrupt);
        }
        let len = end.checked_sub(at).ok_or(JobError::Corrupt)?;
        match (name, at) {
            (b"ftyp", 0) if len <= MAX_FTYP_BYTES => ftyp = Some(slice(file, at, end)?),
            (b"ftyp", _) | (_, 0) => return Err(JobError::Unsupported),
            (b"moov", _) if moov.is_some() => return Err(JobError::Unsupported),
            (b"moov", _) if len > MAX_MOOV_BYTES => return Err(JobError::TooLarge),
            (b"moov", _) => moov = Some(slice(file, at, end)?),
            (b"mdat", _) => media.push((payload, end)),
            (b"free" | b"skip" | b"wide", _) => {}
            _ => return Err(JobError::Unsupported),
        }
        at = end;
    }
    match (ftyp, moov) {
        (Some(ftyp), Some(moov)) if !media.is_empty() => Ok(Layout { ftyp, moov, media }),
        _ => Err(JobError::Unsupported),
    }
}

/// What a track's sample table says: how many samples, and the span of
/// time they cover in ticks of the track's timescale.
struct Table {
    timescale: u64,
    count: u32,
    span: i64,
    starts_on_a_keyframe: bool,
}

/// Reads and checks a track's sample table: at most `max` samples, each
/// with its bytes inside one of the `media` ranges.
fn table(track: &Track, max: u32, media: &[(u64, u64)]) -> Result<Table, JobError> {
    let timescale = track.timescale.ok_or(JobError::Corrupt)?.0;
    if timescale == 0 {
        return Err(JobError::Corrupt);
    }
    // The table's size is bounded by the `moov`'s, which is capped.
    let samples = create_sample_table(track, CheckedInteger(0)).ok_or(JobError::Corrupt)?;
    let count = u32::try_from(samples.len()).map_err(|_| JobError::TooLarge)?;
    if count == 0 {
        return Err(JobError::Corrupt);
    }
    if count > max {
        return Err(JobError::TooLarge);
    }
    // Frames may be stored out of the order they show in (H.264 B-frames),
    // so the span is from the earliest start to the latest end.
    let (mut from, mut until) = (i64::MAX, i64::MIN);
    for sample in samples.iter() {
        let (start, end) = (sample.start_offset.0, sample.end_offset.0);
        let inside = media.iter().any(|(a, b)| *a <= start && end <= *b);
        if start >= end || !inside {
            return Err(JobError::Corrupt);
        }
        if sample.end_composition.0 < sample.start_composition.0 {
            return Err(JobError::Corrupt);
        }
        from = from.min(sample.start_composition.0);
        until = until.max(sample.end_composition.0);
    }
    let span = until.checked_sub(from).ok_or(JobError::Corrupt)?;
    if span <= 0 {
        return Err(JobError::Corrupt);
    }
    Ok(Table {
        timescale,
        count,
        span,
        starts_on_a_keyframe: samples.first().is_some_and(|s| s.sync),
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

/// Checks an `avcC`: its version, profile and level.
fn avc(config: &[u8]) -> Result<(), JobError> {
    let [version, profile, _compatibility, level, ..] = config else {
        return Err(JobError::Corrupt);
    };
    if *version != 1 {
        return Err(JobError::Corrupt);
    }
    if !AVC_PROFILES.contains(profile) {
        return Err(JobError::Unsupported);
    }
    if *level > MAX_AVC_LEVEL {
        return Err(JobError::TooLarge);
    }
    Ok(())
}

/// Checks the video track's one sample entry; returns the picture's size.
fn picture(track: &Track, max_width: u32, max_height: u32) -> Result<(u32, u32), JobError> {
    let stsd = track.stsd.as_ref().ok_or(JobError::Corrupt)?;
    let [SampleEntry::Video(entry)] = stsd.descriptions.as_slice() else {
        return Err(JobError::Unsupported);
    };
    if !entry.protection_info.is_empty() {
        return Err(JobError::Unsupported);
    }
    match (entry.codec_type, &entry.codec_specific) {
        (CodecType::H264, VideoCodecSpecific::AVCConfig(config)) => avc(config)?,
        (CodecType::AV1, VideoCodecSpecific::AV1Config(config)) => {
            let main_8bit_420 = config.profile == 0
                && config.bit_depth == 8
                && !config.monochrome
                && config.chroma_subsampling_x == 1
                && config.chroma_subsampling_y == 1;
            if !main_8bit_420 {
                return Err(JobError::Unsupported);
            }
            if config.level > MAX_AV1_LEVEL {
                return Err(JobError::TooLarge);
            }
        }
        _ => return Err(JobError::Unsupported),
    }
    let (width, height) = (u32::from(entry.width), u32::from(entry.height));
    if width == 0 || height == 0 {
        return Err(JobError::Corrupt);
    }
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    Ok((width, height))
}

/// Checks the sound track's one sample entry; returns its rate and channels.
fn sound(track: &Track) -> Result<(u32, u8), JobError> {
    let stsd = track.stsd.as_ref().ok_or(JobError::Corrupt)?;
    let [SampleEntry::Audio(entry)] = stsd.descriptions.as_slice() else {
        return Err(JobError::Unsupported);
    };
    if entry.codec_type != CodecType::AAC || !entry.protection_info.is_empty() {
        return Err(JobError::Unsupported);
    }
    let AudioCodecSpecific::ES_Descriptor(esds) = &entry.codec_specific else {
        return Err(JobError::Unsupported);
    };
    if esds.audio_object_type != Some(2) || esds.extended_audio_object_type.is_some() {
        return Err(JobError::Unsupported);
    }
    let rate = esds.audio_sample_rate.ok_or(JobError::Corrupt)?;
    if !AUDIO_RATES.contains(&rate) {
        return Err(JobError::Unsupported);
    }
    match esds.audio_channel_count.ok_or(JobError::Corrupt)? {
        1 => Ok((rate, 1)),
        2 => Ok((rate, 2)),
        _ => Err(JobError::Unsupported),
    }
}

/// Checks the whole video file in `input` (a [`crate::sparse`] file with
/// every byte present) and reports its size, frame count, duration and
/// sound as a [`VideoInfo`].
pub fn check(input: &[u8], max_width: u32, max_height: u32) -> Result<Output, JobError> {
    let sparse = Sparse::read(input)?;
    // Every byte, in one part: a file with a hole is not checked in parts.
    let file = sparse.get(0, sparse.total()).ok_or(JobError::Corrupt)?;
    let Layout { ftyp, moov, media } = layout(file)?;
    let mut head = Vec::new();
    head.try_reserve_exact(ftyp.len().saturating_add(moov.len()))
        .map_err(|_| JobError::TooLarge)?;
    head.extend_from_slice(ftyp);
    head.extend_from_slice(moov);
    let context = mp4parse::read_mp4(&mut Cursor::new(head)).map_err(|_| JobError::Corrupt)?;

    let (mut video, mut audio) = (None, None);
    for track in &context.tracks {
        let slot = match track.track_type {
            TrackType::Video => &mut video,
            TrackType::Audio => &mut audio,
            _ => return Err(JobError::Unsupported),
        };
        if slot.replace(track).is_some() {
            return Err(JobError::Unsupported);
        }
    }
    let video = video.ok_or(JobError::Unsupported)?;
    let (width, height) = picture(video, max_width, max_height)?;
    let frames = table(video, MAX_FRAMES, &media)?;
    if !frames.starts_on_a_keyframe {
        return Err(JobError::Corrupt);
    }
    let duration_us = micros(frames.span, frames.timescale)?;
    if duration_us > MAX_DURATION_US {
        return Err(JobError::TooLarge);
    }
    let (audio_rate, audio_channels) = match audio {
        Some(track) => {
            let (rate, channels) = sound(track)?;
            let heard = table(track, MAX_AUDIO_FRAMES, &media)?;
            if micros(heard.span, heard.timescale)? > MAX_DURATION_US {
                return Err(JobError::TooLarge);
            }
            (rate, channels)
        }
        None => (0, 0),
    };
    let info = VideoInfo {
        width,
        height,
        frames: frames.count,
        duration_us,
        audio_rate,
        audio_channels,
    };
    Ok(Output::Bytes(info.to_bytes().to_vec()))
}

#[cfg(test)]
mod tests {
    //! Fixtures: `tests/fixtures/h264*.mp4` and `clip*.mp4` (see `VIDEO.md`
    //! there).

    use super::*;
    use crate::sparse::{encode, whole};

    const H264: &[u8] = include_bytes!("../tests/fixtures/h264.mp4");
    const MOOV_LAST: &[u8] = include_bytes!("../tests/fixtures/h264-moov-last.mp4");
    const H264_444: &[u8] = include_bytes!("../tests/fixtures/h264-444.mp4");
    const TEXT_TRACK: &[u8] = include_bytes!("../tests/fixtures/h264-text-track.mp4");
    const AV1: &[u8] = include_bytes!("../tests/fixtures/clip.mp4");
    const AV1_444: &[u8] = include_bytes!("../tests/fixtures/clip444.mp4");

    fn info(file: &[u8]) -> VideoInfo {
        let Output::Bytes(bytes) = check(&whole(file), 1920, 1920).unwrap() else {
            panic!("not bytes")
        };
        VideoInfo::from_bytes(&bytes).unwrap()
    }

    fn refusal(file: &[u8]) -> JobError {
        check(&whole(file), 1920, 1920).unwrap_err()
    }

    /// A top-level box of `kind` holding `payload`.
    fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let size = u32::try_from(payload.len() + 8).unwrap();
        [&size.to_be_bytes()[..], kind, payload].concat()
    }

    /// Where the top-level box `kind` of `file` starts and ends.
    fn find(file: &[u8], kind: &[u8; 4]) -> (usize, usize) {
        let mut at = 0;
        while at < file.len() {
            let size = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
            if &file[at + 4..at + 8] == kind {
                return (at, at + size);
            }
            at += size;
        }
        panic!("no {kind:?}");
    }

    #[test]
    fn an_h264_file_with_sound_passes_and_is_described() {
        let expected = VideoInfo {
            width: 96,
            height: 64,
            frames: 10,
            duration_us: 1_000_000,
            audio_rate: 48_000,
            audio_channels: 1,
        };
        assert_eq!(info(H264), expected);
        // Android's muxer writes the `moov` after the media.
        assert_eq!(info(MOOV_LAST), expected);
    }

    #[test]
    fn an_av1_file_from_an_older_app_passes_too() {
        let got = info(AV1);
        assert_eq!((got.width, got.height, got.frames), (96, 64, 10));
        assert_eq!((got.audio_rate, got.audio_channels), (0, 0));
    }

    #[test]
    fn padding_boxes_are_skipped_and_every_form_of_box_size_is_read() {
        let mut padded = H264.to_vec();
        padded.extend(boxed(b"skip", b"padding"));
        padded.extend(boxed(b"wide", &[]));
        assert_eq!(info(&padded).frames, 10);
        // ffmpeg leaves an 8-byte `free` before the `mdat`, the room for a
        // 64-bit size: written there, the media stays where the tables say.
        let (free, _) = find(H264, b"free");
        let (start, end) = find(H264, b"mdat");
        assert_eq!(free + 8, start);
        let large = u64::try_from(end - free).unwrap();
        let mut file = H264[..free].to_vec();
        file.extend(1u32.to_be_bytes());
        file.extend(b"mdat");
        file.extend(large.to_be_bytes());
        file.extend(&H264[start + 8..]);
        assert_eq!(info(&file).frames, 10);
        // A 64-bit size that runs past the file.
        let mut long = file.clone();
        long[free + 8..free + 16].copy_from_slice(&(large + 1).to_be_bytes());
        assert_eq!(refusal(&long), JobError::Corrupt);
        // A size of 0: the box runs to the end of the file.
        let mut open = H264.to_vec();
        open[start..start + 4].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(info(&open).frames, 10);
    }

    #[test]
    fn samples_must_lie_inside_the_media() {
        // The same tables over an `mdat` that starts 8 bytes later: the
        // first sample now begins in the box before it.
        let (free, _) = find(H264, b"free");
        let (start, end) = find(H264, b"mdat");
        let mut file = H264[..free].to_vec();
        file.extend(boxed(b"free", &[0; 8]));
        file.extend(boxed(b"mdat", &H264[start + 16..end]));
        assert_eq!(file.len(), H264.len());
        assert_eq!(refusal(&file), JobError::Corrupt);
    }

    #[test]
    fn other_profiles_tracks_and_boxes_are_refused() {
        assert_eq!(refusal(H264_444), JobError::Unsupported);
        assert_eq!(refusal(AV1_444), JobError::Unsupported);
        assert_eq!(refusal(TEXT_TRACK), JobError::Unsupported);
        let mut unknown = H264.to_vec();
        unknown.extend(boxed(b"uuid", &[0; 16]));
        assert_eq!(refusal(&unknown), JobError::Unsupported);
        let mut meta = H264.to_vec();
        meta.extend(boxed(b"meta", &[0; 4]));
        assert_eq!(refusal(&meta), JobError::Unsupported);
    }

    #[test]
    fn a_file_must_open_with_one_ftyp_and_hold_one_moov_and_media() {
        let (_, ftyp_end) = find(H264, b"ftyp");
        let (moov_start, moov_end) = find(H264, b"moov");
        assert_eq!(refusal(&H264[ftyp_end..]), JobError::Unsupported);
        let mut two_moov = H264.to_vec();
        two_moov.extend(&H264[moov_start..moov_end]);
        assert_eq!(refusal(&two_moov), JobError::Unsupported);
        let mut two_ftyp = H264.to_vec();
        two_ftyp.extend(&H264[..ftyp_end]);
        assert_eq!(refusal(&two_ftyp), JobError::Unsupported);
        assert_eq!(refusal(&H264[..moov_end]), JobError::Unsupported);
        let mut no_moov = H264[..ftyp_end].to_vec();
        no_moov.extend(&H264[moov_end..]);
        assert_eq!(refusal(&no_moov), JobError::Unsupported);
    }

    #[test]
    fn a_picture_over_the_caps_is_refused() {
        assert_eq!(check(&whole(H264), 95, 1920), Err(JobError::TooLarge));
        assert_eq!(check(&whole(H264), 1920, 63), Err(JobError::TooLarge));
    }

    #[test]
    fn a_huge_moov_is_refused_before_it_is_read() {
        let (_, ftyp_end) = find(H264, b"ftyp");
        let mut file = H264[..ftyp_end].to_vec();
        let size = u32::try_from(MAX_MOOV_BYTES + 9).unwrap();
        file.extend([&size.to_be_bytes()[..], b"moov"].concat());
        file.resize(file.len() + usize::try_from(MAX_MOOV_BYTES).unwrap() + 1, 0);
        file.extend(boxed(b"mdat", &[0; 8]));
        assert_eq!(refusal(&file), JobError::TooLarge);
    }

    #[test]
    fn samples_outside_the_media_are_refused() {
        // The media cut short: the last samples point past the `mdat`.
        let (start, end) = find(MOOV_LAST, b"mdat");
        let mut file = MOOV_LAST[..start].to_vec();
        file.extend(boxed(b"mdat", &MOOV_LAST[start + 8..end - 64]));
        file.extend(boxed(b"free", &[0; 56]));
        file.extend(&MOOV_LAST[end..]);
        assert_eq!(file.len(), MOOV_LAST.len());
        assert_eq!(refusal(&file), JobError::Corrupt);
    }

    #[test]
    fn a_file_with_a_hole_or_cut_anywhere_is_refused() {
        let total = u64::try_from(H264.len()).unwrap();
        let head_only = encode(total, &[(0, &H264[..4096])]);
        assert_eq!(check(&head_only, 1920, 1920), Err(JobError::Corrupt));
        for len in (0..H264.len()).step_by(97) {
            assert!(
                check(&whole(&H264[..len]), 1920, 1920).is_err(),
                "cut at {len}"
            );
        }
        assert!(check(&whole(b"not an mp4 at all"), 1920, 1920).is_err());
        assert!(check(b"not even a sparse file", 1920, 1920).is_err());
    }

    #[test]
    fn flipped_bytes_in_the_moov_never_panic() {
        let (start, end) = find(H264, b"moov");
        for at in (start..end).step_by(3) {
            let mut file = H264.to_vec();
            file[at] ^= 0xff;
            let _ = check(&whole(&file), 1920, 1920);
        }
    }
}
