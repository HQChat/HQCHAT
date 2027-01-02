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
//! - no metadata box (`udta`, `meta`) in the movie, in a track or deeper:
//!   a place, a device name or a title has nowhere to be;
//! - tracks: exactly one video track and at most one sound track; a text,
//!   metadata or any other track is refused;
//! - the video: H.264 (Baseline, Main or High, which are 8-bit 4:2:0) or
//!   AV1 (Main, 8-bit 4:2:0), not protected, within the caps on its size,
//!   at most [`MAX_FRAMES`] frames and [`MAX_DURATION_US`]; for H.264 the
//!   caps also hold for what its parameter sets declare, in the sample
//!   entry and among the frames, which is what the decoder is set up from,
//!   and every frame is a run of whole units;
//! - the sound: AAC-LC, mono or stereo, at one of [`AUDIO_RATES`];
//! - every sample's bytes inside an `mdat`, the first frame a keyframe.
//!
//! No frame is decoded here: what a decoder does with the pictures and the
//! sound is the platform's. The file must be whole; a video is fetched in full before it
//! is checked and played.

use std::io::Cursor;

use mp4parse::unstable::{CheckedInteger, create_sample_table};
use mp4parse::{AudioCodecSpecific, CodecType, SampleEntry, Track, TrackType, VideoCodecSpecific};

use crate::frame::{JobError, Output};
use crate::sparse::Sparse;

/// The most frames a video may have: three minutes at 60 fps.
pub const MAX_FRAMES: u32 = 3 * 60 * 60;

/// The most AAC frames a sound track may have: three minutes at 48 kHz.
pub const MAX_AUDIO_FRAMES: u32 = 8_438;

/// The sample rates a sound track may have: AAC's own, up to 48 kHz.
pub const AUDIO_RATES: [u32; 9] = [
    48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
];

/// Bytes of a [`check`] answer.
pub const INFO_BYTES: usize = 25;

/// What [`check`] reports.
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
    /// The sound's sample rate, or 0 for a silent video.
    pub audio_rate: u32,
    /// The sound's channels, 1 or 2, or 0 for a silent video.
    pub audio_channels: u8,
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
            .chain(self.duration_us.to_be_bytes())
            .chain(self.audio_rate.to_be_bytes())
            .chain([self.audio_channels]);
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
        let (duration, rest) = rest.split_first_chunk::<8>()?;
        let (rate, rest) = rest.split_first_chunk::<4>()?;
        let [channels] = rest else { return None };
        Some(Self {
            width: u32::from_be_bytes(*width),
            height: u32::from_be_bytes(*height),
            frames: u32::from_be_bytes(*frames),
            duration_us: u64::from_be_bytes(*duration),
            audio_rate: u32::from_be_bytes(*rate),
            audio_channels: *channels,
        })
    }

    /// Whether the sound fields describe no sound or a sound HQChat plays.
    pub fn audio_is_valid(&self) -> bool {
        match (self.audio_rate, self.audio_channels) {
            (0, 0) => true,
            (rate, 1 | 2) => AUDIO_RATES.contains(&rate),
            _ => false,
        }
    }
}

/// The largest `moov` read: the sample tables of the longest video are a
/// fraction of this.
pub const MAX_MOOV_BYTES: usize = 1024 * 1024;

/// The longest video passed: three minutes, as [`MAX_FRAMES`] is.
pub const MAX_DURATION_US: u64 = 3 * 60 * 1_000_000;

/// The largest `ftyp`: a brand and a few compatible ones.
const MAX_FTYP_BYTES: usize = 4096;

/// The most boxes side by side, in the file or in a box that is walked. An
/// exporter writes a handful.
const MAX_BOXES: usize = 256;

/// H.264 level 5.2, the highest of the 8-bit profiles' levels phones decode.
const MAX_AVC_LEVEL: u8 = 52;

/// The longest H.264 parameter set read. Encoders write tens of bytes, a
/// few hundred with scaling lists.
const MAX_SET_BYTES: usize = 1024;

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

/// One box of a run of boxes: its type, and where its payload starts and
/// the box ends, as offsets into the bytes walked.
struct Boxed {
    name: [u8; 4],
    start: usize,
    payload: usize,
    end: usize,
}

/// The boxes `bytes` is made of, end to end: at most [`MAX_BOXES`], each
/// inside `bytes`.
fn boxes(bytes: &[u8]) -> Result<Vec<Boxed>, JobError> {
    let mut found = Vec::new();
    let mut at = 0usize;
    while at < bytes.len() {
        if found.len() >= MAX_BOXES {
            return Err(JobError::Unsupported);
        }
        let header_end = at.checked_add(8).ok_or(JobError::Corrupt)?;
        let (size, name) = bytes
            .get(at..header_end)
            .and_then(|header| header.split_first_chunk::<4>())
            .ok_or(JobError::Corrupt)?;
        let name: [u8; 4] = name.try_into().map_err(|_| JobError::Corrupt)?;
        // A size of 1 is followed by the real one in 64 bits; 0 runs to the
        // end of the bytes.
        let (payload, end) = match u32::from_be_bytes(*size) {
            0 => (header_end, bytes.len()),
            1 => {
                let large_end = header_end.checked_add(8).ok_or(JobError::Corrupt)?;
                let large: [u8; 8] = bytes
                    .get(header_end..large_end)
                    .and_then(|large| large.try_into().ok())
                    .ok_or(JobError::Corrupt)?;
                let len =
                    usize::try_from(u64::from_be_bytes(large)).map_err(|_| JobError::Corrupt)?;
                (large_end, at.checked_add(len).ok_or(JobError::Corrupt)?)
            }
            size => {
                let len = usize::try_from(size).map_err(|_| JobError::Corrupt)?;
                (header_end, at.checked_add(len).ok_or(JobError::Corrupt)?)
            }
        };
        if end < payload || end > bytes.len() {
            return Err(JobError::Corrupt);
        }
        found.push(Boxed {
            name,
            start: at,
            payload,
            end,
        });
        at = end;
    }
    Ok(found)
}

/// Walks the top-level boxes of `file`.
fn layout(file: &[u8]) -> Result<Layout<'_>, JobError> {
    let (mut ftyp, mut moov, mut tracks, mut media) = (None, None, None, Vec::new());
    for b in boxes(file)? {
        let whole = file.get(b.start..b.end).ok_or(JobError::Corrupt)?;
        match (&b.name, b.start) {
            (b"ftyp", 0) if whole.len() <= MAX_FTYP_BYTES => ftyp = Some(whole),
            (b"ftyp", _) | (_, 0) => return Err(JobError::Unsupported),
            (b"moov", _) if moov.is_some() => return Err(JobError::Unsupported),
            (b"moov", _) if whole.len() > MAX_MOOV_BYTES => return Err(JobError::TooLarge),
            (b"moov", _) => {
                moov = Some(whole);
                tracks = Some(file.get(b.payload..b.end).ok_or(JobError::Corrupt)?);
            }
            (b"mdat", _) => media.push((
                u64::try_from(b.payload).map_err(|_| JobError::Corrupt)?,
                u64::try_from(b.end).map_err(|_| JobError::Corrupt)?,
            )),
            (b"free" | b"skip" | b"wide", _) => {}
            _ => return Err(JobError::Unsupported),
        }
    }
    match (ftyp, moov, tracks) {
        (Some(ftyp), Some(moov), Some(tracks)) if !media.is_empty() => {
            no_metadata(tracks)?;
            Ok(Layout { ftyp, moov, media })
        }
        _ => Err(JobError::Unsupported),
    }
}

/// The boxes of a `moov` that only hold other boxes: a track, its edits,
/// its media, the media's information, where the data is and the sample
/// table.
const HOLDERS: [&[u8; 4]; 6] = [b"trak", b"edts", b"mdia", b"minf", b"dinf", b"stbl"];

/// Refuses a `moov` (given its payload) that carries a metadata box, of the
/// movie, of a track or deeper: where a place, a device or a title would be.
/// HQChat sends none, and the sender's app runs this same check before it
/// sends.
fn no_metadata(moov: &[u8]) -> Result<(), JobError> {
    for b in boxes(moov)? {
        match &b.name {
            b"udta" | b"meta" => return Err(JobError::Unsupported),
            name if HOLDERS.contains(&name) => {
                no_metadata(moov.get(b.payload..b.end).ok_or(JobError::Corrupt)?)?;
            }
            _ => {}
        }
    }
    Ok(())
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

/// The bits of a parameter set, most significant first, without the escape
/// bytes a stream carries.
struct Bits {
    bytes: Vec<u8>,
    byte: usize,
    mask: u8,
}

impl Bits {
    /// Takes the escapes out: a 3 after two zero bytes stands for nothing.
    fn of(unit: &[u8]) -> Self {
        let mut bytes = Vec::with_capacity(unit.len());
        let mut zeros = 0u8;
        for &byte in unit {
            if zeros >= 2 && byte == 3 {
                zeros = 0;
                continue;
            }
            zeros = if byte == 0 {
                zeros.saturating_add(1)
            } else {
                0
            };
            bytes.push(byte);
        }
        Bits {
            bytes,
            byte: 0,
            mask: 0x80,
        }
    }

    fn bit(&mut self) -> Result<u32, JobError> {
        let byte = self.bytes.get(self.byte).ok_or(JobError::Corrupt)?;
        let bit = u32::from(byte & self.mask != 0);
        self.mask = self.mask.rotate_right(1);
        if self.mask == 0x80 {
            self.byte = self.byte.saturating_add(1);
        }
        Ok(bit)
    }

    /// An unsigned Exp-Golomb number. Nothing read here goes past 16 bits.
    fn ue(&mut self) -> Result<u32, JobError> {
        let mut zeros = 0u32;
        while self.bit()? == 0 {
            zeros = zeros.saturating_add(1);
            if zeros > 16 {
                return Err(JobError::Corrupt);
            }
        }
        let mut rest = 0u32;
        for _ in 0..zeros {
            rest = rest.wrapping_shl(1) | self.bit()?;
        }
        Ok(1u32.wrapping_shl(zeros).wrapping_sub(1).wrapping_add(rest))
    }

    /// A signed Exp-Golomb number: 1, -1, 2, -2 and so on.
    fn se(&mut self) -> Result<i32, JobError> {
        let coded = self.ue()?;
        let half = i32::try_from(coded.saturating_add(1).wrapping_shr(1))
            .map_err(|_| JobError::Corrupt)?;
        Ok(if coded & 1 == 1 {
            half
        } else {
            half.saturating_neg()
        })
    }

    /// Reads past a scaling list of `size` entries: it ends where its
    /// running value reaches zero.
    fn scaling_list(&mut self, size: u32) -> Result<(), JobError> {
        let (mut last, mut next) = (8i32, 8i32);
        for _ in 0..size {
            if next != 0 {
                next = last
                    .saturating_add(self.se()?)
                    .saturating_add(256)
                    .rem_euclid(256);
            }
            if next != 0 {
                last = next;
            }
        }
        Ok(())
    }
}

/// The size of the picture an H.264 sequence parameter set declares. The
/// decoder is set up from the set, not from the sample entry, so the set is
/// held to the same rules: one of the profiles passed, in 8 bits and 4:2:0,
/// at a level passed.
fn set_size(unit: &[u8]) -> Result<(u32, u32), JobError> {
    if unit.len() > MAX_SET_BYTES {
        return Err(JobError::Unsupported);
    }
    let mut bits = Bits::of(unit);
    let &[kind, profile, _flags, level, ..] = bits.bytes.as_slice() else {
        return Err(JobError::Corrupt);
    };
    // The unit's type is in the low five bits: 7 is a parameter set.
    if kind & 0x1f != 7 {
        return Err(JobError::Corrupt);
    }
    if !AVC_PROFILES.contains(&profile) {
        return Err(JobError::Unsupported);
    }
    if level > MAX_AVC_LEVEL {
        return Err(JobError::TooLarge);
    }
    bits.byte = 4;
    bits.ue()?;
    if profile == 100 {
        // High says its format: 4:2:0 in 8 bits is the one passed.
        let (chroma, luma_depth, chroma_depth) = (bits.ue()?, bits.ue()?, bits.ue()?);
        if chroma != 1 || luma_depth != 0 || chroma_depth != 0 {
            return Err(JobError::Unsupported);
        }
        bits.bit()?;
        if bits.bit()? == 1 {
            for list in 0..8u32 {
                if bits.bit()? == 1 {
                    bits.scaling_list(if list < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    bits.ue()?;
    // How the order of pictures is counted: three ways, each with its own
    // fields.
    match bits.ue()? {
        0 => {
            bits.ue()?;
        }
        1 => {
            bits.bit()?;
            bits.se()?;
            bits.se()?;
            let cycle = bits.ue()?;
            if cycle > 255 {
                return Err(JobError::Corrupt);
            }
            for _ in 0..cycle {
                bits.se()?;
            }
        }
        2 => {}
        _ => return Err(JobError::Corrupt),
    }
    bits.ue()?;
    bits.bit()?;
    // The size in macroblocks of 16 pixels; a picture made of two fields
    // gives the height of one.
    let across = bits.ue()?.saturating_add(1);
    let down = bits.ue()?.saturating_add(1);
    let fields = if bits.bit()? == 1 {
        1u32
    } else {
        bits.bit()?;
        2u32
    };
    bits.bit()?;
    // What is cut off the edges, in steps of two pixels.
    let (mut cut_x, mut cut_y) = (0u32, 0u32);
    if bits.bit()? == 1 {
        let (left, right, top, bottom) = (bits.ue()?, bits.ue()?, bits.ue()?, bits.ue()?);
        cut_x = left.saturating_add(right).saturating_mul(2);
        cut_y = top
            .saturating_add(bottom)
            .saturating_mul(2)
            .saturating_mul(fields);
    }
    let width = across.saturating_mul(16).checked_sub(cut_x);
    let height = down
        .saturating_mul(16)
        .saturating_mul(fields)
        .checked_sub(cut_y);
    match (width, height) {
        (Some(width), Some(height)) if width > 0 && height > 0 => Ok((width, height)),
        _ => Err(JobError::Corrupt),
    }
}

/// What an `avcC` says of the frames: how many bytes give each unit's
/// length, and the picture its first parameter set declares.
struct Avc {
    prefix: usize,
    width: u32,
    height: u32,
}

/// A parameter set's picture, held to the caps.
fn capped(set: &[u8], max_width: u32, max_height: u32) -> Result<(u32, u32), JobError> {
    let (width, height) = set_size(set)?;
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    Ok((width, height))
}

/// Checks an `avcC`: its version, profile and level, and every sequence
/// parameter set it holds, whose picture is within the caps as well.
fn avc(config: &[u8], max_width: u32, max_height: u32) -> Result<Avc, JobError> {
    let [
        version,
        profile,
        _compatibility,
        level,
        lengths,
        count,
        sets @ ..,
    ] = config
    else {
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
    let mut first = None;
    let mut rest = sets;
    for _ in 0..count & 0x1f {
        let (len, after) = rest.split_first_chunk::<2>().ok_or(JobError::Corrupt)?;
        let (set, after) = after
            .split_at_checked(usize::from(u16::from_be_bytes(*len)))
            .ok_or(JobError::Corrupt)?;
        let size = capped(set, max_width, max_height)?;
        first.get_or_insert(size);
        rest = after;
    }
    let (width, height) = first.ok_or(JobError::Corrupt)?;
    Ok(Avc {
        // The low two bits: one less than the bytes of a length.
        prefix: usize::from(lengths & 3).saturating_add(1),
        width,
        height,
    })
}

/// Walks the units every H.264 frame is made of, each behind its length of
/// `prefix` bytes. A parameter set among the frames is one the decoder takes
/// as it takes those of the `avcC`, so it is held to the same rules; the
/// sets of the scalable and multi-view extensions are refused. The frames
/// are known to lie inside the file.
fn units(
    track: &Track,
    file: &[u8],
    prefix: usize,
    max_width: u32,
    max_height: u32,
) -> Result<(), JobError> {
    let samples = create_sample_table(track, CheckedInteger(0)).ok_or(JobError::Corrupt)?;
    for sample in samples.iter() {
        let start = usize::try_from(sample.start_offset.0).map_err(|_| JobError::Corrupt)?;
        let end = usize::try_from(sample.end_offset.0).map_err(|_| JobError::Corrupt)?;
        let mut rest = file.get(start..end).ok_or(JobError::Corrupt)?;
        while !rest.is_empty() {
            let (len, after) = rest.split_at_checked(prefix).ok_or(JobError::Corrupt)?;
            let len = len
                .iter()
                .fold(0usize, |len, byte| len.wrapping_shl(8) | usize::from(*byte));
            let (unit, after) = after.split_at_checked(len).ok_or(JobError::Corrupt)?;
            // A unit's type is in the low five bits of its first byte.
            match unit.first().map(|byte| byte & 0x1f) {
                Some(7) => {
                    capped(unit, max_width, max_height)?;
                }
                Some(13 | 15) => return Err(JobError::Unsupported),
                _ => {}
            }
            rest = after;
        }
    }
    Ok(())
}

/// Checks the video track's one sample entry; returns the picture's size
/// and, for H.264, how many bytes give the length of each unit of a frame.
fn picture(
    track: &Track,
    max_width: u32,
    max_height: u32,
) -> Result<(u32, u32, Option<usize>), JobError> {
    let stsd = track.stsd.as_ref().ok_or(JobError::Corrupt)?;
    let [SampleEntry::Video(entry)] = stsd.descriptions.as_slice() else {
        return Err(JobError::Unsupported);
    };
    if !entry.protection_info.is_empty() {
        return Err(JobError::Unsupported);
    }
    let (width, height) = (u32::from(entry.width), u32::from(entry.height));
    let prefix = match (entry.codec_type, &entry.codec_specific) {
        (CodecType::H264, VideoCodecSpecific::AVCConfig(config)) => {
            let avc = avc(config, max_width, max_height)?;
            // The entry names the picture its first parameter set declares,
            // give or take what pads a picture to whole macroblocks.
            if avc.width.abs_diff(width) >= 16 || avc.height.abs_diff(height) >= 16 {
                return Err(JobError::Corrupt);
            }
            Some(avc.prefix)
        }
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
            None
        }
        _ => return Err(JobError::Unsupported),
    };
    if width == 0 || height == 0 {
        return Err(JobError::Corrupt);
    }
    if width > max_width || height > max_height {
        return Err(JobError::TooLarge);
    }
    Ok((width, height, prefix))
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
    let (width, height, prefix) = picture(video, max_width, max_height)?;
    let frames = table(video, MAX_FRAMES, &media)?;
    if let Some(prefix) = prefix {
        units(video, file, prefix, max_width, max_height)?;
    }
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
    //! Fixtures: `tests/fixtures/h264*.mp4` and `av1*.mp4` (see `VIDEO.md`
    //! there).

    use super::*;
    use crate::sparse::{encode, whole};

    const H264: &[u8] = include_bytes!("../tests/fixtures/h264.mp4");
    const MOOV_LAST: &[u8] = include_bytes!("../tests/fixtures/h264-moov-last.mp4");
    const H264_444: &[u8] = include_bytes!("../tests/fixtures/h264-444.mp4");
    const TEXT_TRACK: &[u8] = include_bytes!("../tests/fixtures/h264-text-track.mp4");
    const AV1: &[u8] = include_bytes!("../tests/fixtures/av1.mp4");
    const AV1_444: &[u8] = include_bytes!("../tests/fixtures/av1-444.mp4");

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

    /// `file` with the box at the end of `path` (a box, then a box inside
    /// it, and so on) given the name `to`: nothing else changes.
    fn renamed(file: &[u8], path: &[&[u8; 4]], to: &[u8; 4]) -> Vec<u8> {
        let (mut from, mut until) = (0, file.len());
        let mut found = 0;
        for kind in path {
            let mut at = from;
            loop {
                assert!(at < until, "no {kind:?}");
                let size = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
                if &file[at + 4..at + 8] == *kind {
                    break;
                }
                at += size;
            }
            let size = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
            (found, from, until) = (at, at + 8, at + size);
        }
        let mut out = file.to_vec();
        out[found + 4..found + 8].copy_from_slice(to);
        out
    }

    #[test]
    fn a_metadata_box_in_the_movie_or_a_track_is_refused() {
        // The fixture's `moov` ends with a padding box, and its first track
        // holds an edit list the file plays without: under another name
        // that is not a metadata box, both still pass.
        assert_eq!(
            info(&renamed(H264, &[b"moov", b"free"], b"skip")).frames,
            10
        );
        assert_eq!(
            info(&renamed(H264, &[b"moov", b"trak", b"edts"], b"free")).frames,
            10
        );
        for kind in [b"udta", b"meta"] {
            let movie = renamed(H264, &[b"moov", b"free"], kind);
            assert_eq!(refusal(&movie), JobError::Unsupported);
            let track = renamed(H264, &[b"moov", b"trak", b"edts"], kind);
            assert_eq!(refusal(&track), JobError::Unsupported);
        }
    }

    #[test]
    fn a_metadata_box_deeper_in_a_track_is_refused_as_well() {
        // The same rule however deep the box sits: in the media, in its
        // information, in the sample table.
        let deep: [&[&[u8; 4]]; 4] = [
            &[b"moov", b"trak", b"edts", b"elst"],
            &[b"moov", b"trak", b"mdia", b"hdlr"],
            &[b"moov", b"trak", b"mdia", b"minf", b"dinf"],
            &[b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stts"],
        ];
        for path in deep {
            for kind in [b"udta", b"meta"] {
                let file = renamed(H264, path, kind);
                assert_eq!(refusal(&file), JobError::Unsupported, "{path:?}");
            }
        }
    }

    /// Writes a parameter set bit by bit.
    #[derive(Default)]
    struct Written {
        bits: Vec<bool>,
    }

    impl Written {
        fn u(mut self, width: u32, value: u32) -> Self {
            for i in (0..width).rev() {
                self.bits.push(value >> i & 1 == 1);
            }
            self
        }

        fn ue(self, value: u32) -> Self {
            let coded = value + 1;
            let width = 32 - coded.leading_zeros();
            self.u(width - 1, 0).u(width, coded)
        }

        fn se(self, value: i32) -> Self {
            let coded = if value > 0 {
                value as u32 * 2 - 1
            } else {
                value.unsigned_abs() * 2
            };
            self.ue(coded)
        }

        /// The bytes, with the stop bit and the escapes a stream carries.
        fn bytes(mut self) -> Vec<u8> {
            self.bits.push(true);
            while !self.bits.len().is_multiple_of(8) {
                self.bits.push(false);
            }
            let mut out: Vec<u8> = Vec::new();
            for byte in self.bits.chunks(8) {
                let byte = byte.iter().fold(0u8, |b, bit| b << 1 | u8::from(*bit));
                if out.ends_with(&[0, 0]) && byte <= 3 {
                    out.push(3);
                }
                out.push(byte);
            }
            out
        }
    }

    /// A parameter set's first bytes: the unit's type, the profile, the
    /// level and its id.
    fn set(profile: u32, level: u32) -> Written {
        Written::default()
            .u(8, 0x67)
            .u(8, profile)
            .u(8, 0)
            .u(8, level)
            .ue(0)
    }

    /// The rest of a progressive picture of `w` by `h` macroblocks, cut by
    /// `crop` (left, right, top, bottom), after the order-count fields.
    fn frame(set: Written, w: u32, h: u32, crop: Option<[u32; 4]>) -> Vec<u8> {
        let set = set.ue(1).u(1, 0).ue(w - 1).ue(h - 1).u(1, 1).u(1, 1);
        match crop {
            None => set.u(1, 0),
            Some(c) => c.into_iter().fold(set.u(1, 1), Written::ue),
        }
        .bytes()
    }

    /// An `avcC` holding these parameter sets.
    fn config(profile: u8, level: u8, sets: &[Vec<u8>]) -> Vec<u8> {
        let mut out = vec![1, profile, 0, level, 0xff, 0xe0 | sets.len() as u8];
        for set in sets {
            out.extend(u16::try_from(set.len()).unwrap().to_be_bytes());
            out.extend(set);
        }
        out
    }

    #[test]
    fn the_size_a_parameter_set_declares_is_read_in_every_form_it_takes() {
        // The fixture's own: High profile, 96 by 64, with escapes in it.
        let fixture = [
            0x67, 0x64, 0x00, 0x0a, 0xac, 0xd9, 0x46, 0x26, 0xc0, 0x44, 0x00, 0x00, 0x03, 0x00,
            0x04, 0x00, 0x00, 0x03, 0x00, 0x50, 0x3c, 0x48, 0x96, 0x58,
        ];
        assert_eq!(set_size(&fixture).unwrap(), (96, 64));

        // Two zero bytes and a small one: the writer here escapes them as
        // an encoder does, and the set reads the same.
        let zeros = Written::default().u(8, 0x67).u(8, 66).u(16, 0).ue(126);
        let zeros = frame(zeros.ue(0).ue(2), 40, 30, None);
        assert_eq!(zeros[2..6], [0, 0, 3, 3]);
        assert_eq!(set_size(&zeros).unwrap(), (640, 480));

        // Baseline, order count of type 0: 1920 by 1088, cut to 1080.
        let full = frame(set(66, 40).ue(0).ue(0).ue(2), 120, 68, Some([0, 0, 0, 4]));
        assert_eq!(set_size(&full).unwrap(), (1920, 1080));

        // Main, order count of type 1 with two offsets in its cycle.
        let cycle = set(77, 31)
            .ue(0)
            .ue(1)
            .u(1, 0)
            .se(-3)
            .se(2)
            .ue(2)
            .se(1)
            .se(-1);
        assert_eq!(set_size(&frame(cycle, 80, 45, None)).unwrap(), (1280, 720));

        // Order count of type 2 has no fields; fields (interlaced) double
        // the height and its cut.
        let fields = set(77, 30)
            .ue(0)
            .ue(2)
            .ue(1)
            .u(1, 0)
            .ue(44)
            .ue(17)
            .u(1, 0)
            .u(1, 0)
            .u(1, 1)
            .u(1, 1)
            .ue(0)
            .ue(0)
            .ue(0)
            .ue(1)
            .bytes();
        assert_eq!(set_size(&fields).unwrap(), (720, 572));

        // High, with scaling lists: one as it is written, one that stops
        // early, the rest absent.
        let mut high = set(100, 40).ue(1).ue(0).ue(0).u(1, 0).u(1, 1).u(1, 1);
        for _ in 0..16 {
            high = high.se(1);
        }
        high = high.u(1, 1).se(-8);
        for _ in 2..8 {
            high = high.u(1, 0);
        }
        let high = frame(high.ue(0).ue(2), 120, 68, Some([0, 0, 0, 4]));
        assert_eq!(set_size(&high).unwrap(), (1920, 1080));
    }

    #[test]
    fn a_parameter_set_that_is_not_one_or_not_8_bit_420_is_refused() {
        let plain = frame(set(66, 30).ue(0).ue(2), 40, 30, None);
        assert_eq!(set_size(&plain).unwrap(), (640, 480));
        // Another kind of unit.
        let mut other = plain.clone();
        other[0] = 0x68;
        assert_eq!(set_size(&other).unwrap_err(), JobError::Corrupt);
        // Cut short anywhere.
        for len in 0..plain.len() - 1 {
            assert_eq!(
                set_size(&plain[..len]).unwrap_err(),
                JobError::Corrupt,
                "{len}"
            );
        }
        // Longer than any set is.
        let long = [plain.clone(), vec![0xff; MAX_SET_BYTES]].concat();
        assert_eq!(set_size(&long).unwrap_err(), JobError::Unsupported);
        // A number no field holds.
        let huge = set(66, 30).u(20, 0).u(1, 1).bytes();
        assert_eq!(set_size(&huge).unwrap_err(), JobError::Corrupt);
        // An order count of a type there is not, and a cycle too long.
        let typed = frame(set(66, 30).ue(0).ue(3), 40, 30, None);
        assert_eq!(set_size(&typed).unwrap_err(), JobError::Corrupt);
        let cycle = set(66, 30).ue(0).ue(1).u(1, 0).se(0).se(0).ue(256);
        assert_eq!(
            set_size(&frame(cycle, 40, 30, None)).unwrap_err(),
            JobError::Corrupt
        );
        // A cut larger than the picture.
        let cut = frame(set(66, 30).ue(0).ue(2), 1, 1, Some([8, 8, 0, 0]));
        assert_eq!(set_size(&cut).unwrap_err(), JobError::Corrupt);
        // High profile in 4:4:4, in 10 bits, with its own chroma depth.
        for (chroma, luma_depth, chroma_depth) in [(3, 0, 0), (1, 2, 0), (1, 0, 2)] {
            let high = set(100, 30)
                .ue(chroma)
                .ue(luma_depth)
                .ue(chroma_depth)
                .u(1, 0)
                .u(1, 0);
            let high = frame(high.ue(0).ue(2), 40, 30, None);
            assert_eq!(set_size(&high).unwrap_err(), JobError::Unsupported);
        }
    }

    /// What `avc` makes of these sets: the length size and the first
    /// set's picture, or the refusal.
    fn read(
        sets: &[Vec<u8>],
        max_width: u32,
        max_height: u32,
    ) -> Result<(usize, u32, u32), JobError> {
        avc(&config(66, 30, sets), max_width, max_height).map(|a| (a.prefix, a.width, a.height))
    }

    #[test]
    fn the_caps_hold_for_what_the_parameter_sets_declare() {
        let small = frame(set(66, 30).ue(0).ue(2), 40, 30, None);
        let large = frame(set(66, 30).ue(0).ue(2), 240, 135, None);
        let one = std::slice::from_ref(&small);
        assert_eq!(read(one, 1920, 1920), Ok((4, 640, 480)));
        // The first set is the one the picture is read from.
        let two = [small.clone(), frame(set(66, 30).ue(0).ue(2), 20, 15, None)];
        assert_eq!(read(&two, 1920, 1920), Ok((4, 640, 480)));
        // One set over the caps is enough, wherever it stands.
        for sets in [vec![large.clone()], vec![small.clone(), large.clone()]] {
            assert_eq!(read(&sets, 1920, 1920), Err(JobError::TooLarge));
        }
        assert_eq!(read(one, 320, 1920), Err(JobError::TooLarge));
        assert_eq!(read(one, 1920, 240), Err(JobError::TooLarge));
        // No set at all, a set cut short.
        assert_eq!(read(&[], 1920, 1920), Err(JobError::Corrupt));
        let mut short = config(66, 30, one);
        short.truncate(short.len() - 2);
        for cut in [short.len(), 7, 5] {
            assert_eq!(
                avc(&short[..cut], 1920, 1920).err(),
                Some(JobError::Corrupt)
            );
        }
        // A set of a profile or a level the box itself would not pass with.
        let ten_bit = frame(set(110, 30).ue(0).ue(2), 40, 30, None);
        assert_eq!(read(&[ten_bit], 1920, 1920), Err(JobError::Unsupported));
        let level_6 = frame(set(66, 60).ue(0).ue(2), 40, 30, None);
        assert_eq!(read(&[level_6], 1920, 1920), Err(JobError::TooLarge));
        // Lengths of two bytes.
        let mut narrow = config(66, 30, one);
        narrow[4] = 0xfd;
        assert_eq!(avc(&narrow, 1920, 1920).map(|a| a.prefix), Ok(2));
    }

    /// Where the `avc1` sample entry of `file` keeps its width: the height
    /// follows it.
    fn entry_width(file: &[u8]) -> usize {
        // The brands of the `ftyp` hold the same four letters.
        let table = file.windows(4).position(|w| w == b"stsd").unwrap();
        let entry = file[table..].windows(4).position(|w| w == b"avc1").unwrap();
        table + entry + 4 + 24
    }

    #[test]
    fn the_sample_entry_names_the_picture_its_parameter_set_declares() {
        let at = entry_width(H264);
        assert_eq!(&H264[at..at + 4], &[0, 96, 0, 64]);
        // Within the padding of a macroblock the file passes as it says.
        let mut padded = H264.to_vec();
        padded[at..at + 4].copy_from_slice(&[0, 111, 0, 49]);
        assert_eq!((info(&padded).width, info(&padded).height), (111, 49));
        // Further off, the file contradicts itself.
        for (width, height) in [(112, 64), (80, 64), (96, 80), (96, 48), (1280, 720)] {
            let mut other = H264.to_vec();
            other[at..at + 2].copy_from_slice(&u16::to_be_bytes(width));
            other[at + 2..at + 4].copy_from_slice(&u16::to_be_bytes(height));
            assert_eq!(refusal(&other), JobError::Corrupt, "{width}x{height}");
        }
    }

    /// Where the first frame of `file` starts. The fixtures' first frame
    /// opens with a unit of the encoder's own notes, which a test may
    /// write over: its four bytes of length, then the unit.
    fn first_frame(file: &[u8]) -> (usize, usize) {
        let context = mp4parse::read_mp4(&mut Cursor::new(file)).unwrap();
        let video = context
            .tracks
            .iter()
            .find(|t| t.track_type == TrackType::Video)
            .unwrap();
        let samples = create_sample_table(video, CheckedInteger(0)).unwrap();
        let at = usize::try_from(samples[0].start_offset.0).unwrap();
        let len = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
        assert_eq!(file[at + 4] & 0x1f, 6, "not the encoder's notes");
        (at, len)
    }

    /// `file` with `unit` written over the start of its first frame's first
    /// unit, the rest of which becomes a unit of filler: every length still
    /// adds up.
    fn with_unit(file: &[u8], unit: &[u8]) -> Vec<u8> {
        let (at, len) = first_frame(file);
        let filler = len - unit.len() - 4;
        let mut out = file.to_vec();
        out[at..at + 4].copy_from_slice(&u32::try_from(unit.len()).unwrap().to_be_bytes());
        out[at + 4..at + 4 + unit.len()].copy_from_slice(unit);
        let next = at + 4 + unit.len();
        out[next..next + 4].copy_from_slice(&u32::try_from(filler).unwrap().to_be_bytes());
        out[next + 4] = 12;
        out
    }

    #[test]
    fn a_parameter_set_among_the_frames_is_held_to_the_same_rules() {
        for file in [H264, MOOV_LAST] {
            // One that says what the file says passes, and an empty unit
            // is nothing.
            let same = frame(
                set(100, 10).ue(1).ue(0).ue(0).u(1, 0).u(1, 0).ue(0).ue(2),
                6,
                4,
                None,
            );
            assert_eq!(info(&with_unit(file, &same)).frames, 10);
            assert_eq!(info(&with_unit(file, &[])).frames, 10);
            // One over the caps, of another format, or that is no set.
            let large = frame(set(66, 30).ue(0).ue(2), 240, 135, None);
            assert_eq!(refusal(&with_unit(file, &large)), JobError::TooLarge);
            let ten_bit = frame(set(110, 30).ue(0).ue(2), 6, 4, None);
            assert_eq!(refusal(&with_unit(file, &ten_bit)), JobError::Unsupported);
            assert_eq!(refusal(&with_unit(file, &[0x67, 100])), JobError::Corrupt);
            // The sets of the extensions.
            for kind in [13, 15] {
                assert_eq!(
                    refusal(&with_unit(file, &[kind, 0, 0])),
                    JobError::Unsupported
                );
            }
        }
    }

    #[test]
    fn a_frame_is_a_run_of_whole_units() {
        let (at, len) = first_frame(H264);
        // A unit said to be longer than its frame.
        let mut long = H264.to_vec();
        long[at..at + 4].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(refusal(&long), JobError::Corrupt);
        // Units that stop short of the frame's end: what is left is too
        // short to be one.
        let mut short = H264.to_vec();
        short[at..at + 4].copy_from_slice(&u32::try_from(len + 2).unwrap().to_be_bytes());
        assert_eq!(refusal(&short), JobError::Corrupt);
    }

    #[test]
    fn a_file_whose_parameter_set_is_damaged_is_refused() {
        // The set's first byte, right after its length in the `avcC`.
        let at = H264.windows(4).position(|w| w == b"avcC").unwrap() + 4 + 8;
        assert_eq!(H264[at], 0x67);
        let mut file = H264.to_vec();
        file[at] = 0x68;
        assert_eq!(refusal(&file), JobError::Corrupt);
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
        file.resize(file.len() + MAX_MOOV_BYTES + 1, 0);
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
