//! AV1 video and AAC sound in an MP4 container, to RGBA8 frames and PCM.
//!
//! The container is read by mp4parse (no `unsafe`, fallible allocation) and
//! held to what HQChat sends: one AV1 track, Main profile, 8-bit 4:2:0, at
//! most level 4.1, and at most one AAC-LC track, mono or stereo; the
//! `ftyp` and `moov` first, ending within [`HEAD_BYTES`]; every sample
//! after them and inside the file; presentation times rising. Everything
//! else in the file (other boxes, metadata) is ignored and never leaves the
//! worker. The checks run before any decoder is opened, so a file that
//! claims to be huge or endless is refused first.
//!
//! Every job takes its file as a [`Sparse`] input, so a video can play
//! while it downloads: the app fetches the head, asks [`ranges`] which
//! bytes a job needs, fetches those, and runs the job on what it has.
//!
//! [`probe`] answers what the app needs to play a video in parts: its size,
//! frame count, duration and sound. [`decode`] returns a run of frames,
//! starting from the keyframe at or before the first one asked for.
//! [`decode_audio`] returns the sound of a span as 16-bit PCM. Video goes
//! through [`hqchat_av1`] (rav1d without its assembly), sound through
//! Symphonia's AAC decoder (no `unsafe`).

use std::io::Cursor;

use hqchat_av1::{Av1Error, Decoder, Frame};
use mp4parse::unstable::{CheckedInteger, create_sample_table};
use mp4parse::{AudioCodecSpecific, CodecType, SampleEntry, TrackType, VideoCodecSpecific};
use symphonia_codec_aac::AacDecoder;
use symphonia_core::codecs::audio::well_known::CODEC_ID_AAC;
use symphonia_core::codecs::audio::{AudioCodecParameters, AudioDecoder, AudioDecoderOptions};
use symphonia_core::packet::PacketRef;
use symphonia_core::units::{Duration, Timestamp};

use crate::frame::{JobError, Output};
use crate::sparse::Sparse;

/// The most frames a video may have: three minutes at 60 fps.
pub const MAX_FRAMES: u32 = 3 * 60 * 60;

/// The most AAC frames a sound track may have: three minutes at 48 kHz.
pub const MAX_AUDIO_FRAMES: u32 = 8_438;

/// PCM frames in one AAC-LC frame.
pub const AAC_FRAME: u32 = 1024;

/// The sample rates a sound track may have: AAC's own, up to 48 kHz.
pub const AUDIO_RATES: [u32; 9] = [
    48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
];

/// The most bytes of a file before its `moov` ends: the head the app
/// fetches before anything else. HQChat's muxer stays far below it.
pub const HEAD_BYTES: u64 = 256 * 1024;

/// The highest AV1 level accepted, 4.1 (`seq_level_idx` 9): 1080p at up to
/// 60 fps, beyond anything HQChat sends.
const MAX_LEVEL: u8 = 9;

/// The longest side of a frame [`keyframes`] returns: the safety engine's
/// tiling threshold, enough for it to rate the frame as it rates a photo.
pub const SCAN_SIDE: u32 = 448;

/// Bytes of a [`probe`] answer.
pub const INFO_BYTES: usize = 25;

/// Bytes of the run a [`decode`] input starts with: first frame, frame
/// count.
pub const RUN_BYTES: usize = 8;

/// Bytes of the request a [`ranges`] input starts with.
pub const WANT_BYTES: usize = 17;

/// Bytes of the span a [`decode_audio`] input starts with: from, until.
pub const SPAN_BYTES: usize = 16;

/// Bytes of a [`decode_audio`] answer before its PCM.
pub const PCM_HEADER_BYTES: usize = 13;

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

/// The input of a [`decode`] job: the run of frames, then the
/// [`crate::sparse`] file.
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

/// What a [`ranges`] job is asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Want {
    /// Every keyframe, for the safety scan.
    Keyframes,
    /// A run of frames, as [`decode`] reads it.
    Run {
        /// The first frame.
        first: u32,
        /// How many.
        count: u32,
    },
    /// The sound of a span, as [`decode_audio`] reads it.
    Audio {
        /// Start, in microseconds.
        from_us: u64,
        /// End, in microseconds.
        until_us: u64,
    },
}

/// The input of a [`ranges`] job: what is wanted, then the
/// [`crate::sparse`] file (its head is enough).
pub fn ranges_input(want: Want, file: &[u8]) -> Vec<u8> {
    let (tag, a, b) = match want {
        Want::Keyframes => (0, 0, 0),
        Want::Run { first, count } => (1, u64::from(first), u64::from(count)),
        Want::Audio { from_us, until_us } => (2, from_us, until_us),
    };
    let mut input = Vec::with_capacity(file.len().saturating_add(WANT_BYTES));
    input.push(tag);
    input.extend_from_slice(&a.to_be_bytes());
    input.extend_from_slice(&b.to_be_bytes());
    input.extend_from_slice(file);
    input
}

/// Splits a [`ranges`] input into what is wanted and its file.
pub fn split_ranges_input(input: &[u8]) -> Option<(Want, &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (a, rest) = rest.split_first_chunk::<8>()?;
    let (b, file) = rest.split_first_chunk::<8>()?;
    let (a, b) = (u64::from_be_bytes(*a), u64::from_be_bytes(*b));
    let want = match tag {
        0 if a == 0 && b == 0 => Want::Keyframes,
        1 => Want::Run {
            first: u32::try_from(a).ok()?,
            count: u32::try_from(b).ok()?,
        },
        2 => Want::Audio {
            from_us: a,
            until_us: b,
        },
        _ => return None,
    };
    Some((want, file))
}

/// The input of a [`decode_audio`] job: the span, then the
/// [`crate::sparse`] file.
pub fn audio_input(from_us: u64, until_us: u64, file: &[u8]) -> Vec<u8> {
    let mut input = Vec::with_capacity(file.len().saturating_add(SPAN_BYTES));
    input.extend_from_slice(&from_us.to_be_bytes());
    input.extend_from_slice(&until_us.to_be_bytes());
    input.extend_from_slice(file);
    input
}

/// Splits a [`decode_audio`] input into its span and its file.
pub fn split_audio_input(input: &[u8]) -> Option<(u64, u64, &[u8])> {
    let (from, rest) = input.split_first_chunk::<8>()?;
    let (until, file) = rest.split_first_chunk::<8>()?;
    Some((u64::from_be_bytes(*from), u64::from_be_bytes(*until), file))
}

/// Byte ranges as a [`ranges`] answer carries them: start and length, each
/// a u64, in order and apart.
pub fn ranges_from_bytes(bytes: &[u8]) -> Option<Vec<(u64, u64)>> {
    if !bytes.len().is_multiple_of(16) {
        return None;
    }
    bytes
        .chunks_exact(16)
        .map(|pair| {
            let (start, len) = pair.split_first_chunk::<8>()?;
            let len: &[u8; 8] = len.try_into().ok()?;
            Some((u64::from_be_bytes(*start), u64::from_be_bytes(*len)))
        })
        .collect()
}

/// A [`decode_audio`] answer: where its sound starts and the PCM.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pcm<'a> {
    /// Sample rate.
    pub rate: u32,
    /// Channels, 1 or 2.
    pub channels: u8,
    /// When the first PCM frame plays, in microseconds.
    pub start_us: u64,
    /// Interleaved signed 16-bit little-endian samples.
    pub samples: &'a [u8],
}

impl<'a> Pcm<'a> {
    /// The answer's bytes.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.samples.len().saturating_add(PCM_HEADER_BYTES));
        out.extend_from_slice(&self.rate.to_be_bytes());
        out.push(self.channels);
        out.extend_from_slice(&self.start_us.to_be_bytes());
        out.extend_from_slice(self.samples);
        out
    }

    /// Reads [`Self::to_bytes`] back.
    pub fn from_bytes(bytes: &'a [u8]) -> Option<Self> {
        let (rate, rest) = bytes.split_first_chunk::<4>()?;
        let (&channels, rest) = rest.split_first()?;
        let (start, samples) = rest.split_first_chunk::<8>()?;
        Some(Self {
            rate: u32::from_be_bytes(*rate),
            channels,
            start_us: u64::from_be_bytes(*start),
            samples,
        })
    }
}

/// One sample of a track: where its bytes are and when it plays.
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

/// A sound track that passed the checks.
struct Audio {
    rate: u32,
    channels: u8,
    config: Vec<u8>,
    timescale: u64,
    samples: Vec<Sample>,
}

/// A file's checked tracks, and the file.
struct Movie<'a> {
    file: Sparse<'a>,
    video: Track,
    audio: Option<Audio>,
}

/// Where the `moov` ends: the file must open with an `ftyp` box and then
/// the `moov`, both inside [`HEAD_BYTES`] and inside `head`.
fn head_end(head: &[u8]) -> Result<usize, JobError> {
    let mut at = 0usize;
    for kind in [b"ftyp", b"moov"] {
        let end = at.checked_add(8).ok_or(JobError::Corrupt)?;
        let header = head.get(at..end).ok_or(JobError::Corrupt)?;
        let (size, name) = header.split_first_chunk::<4>().ok_or(JobError::Corrupt)?;
        let size = usize::try_from(u32::from_be_bytes(*size)).map_err(|_| JobError::Corrupt)?;
        if name != kind {
            return Err(JobError::Unsupported);
        }
        if size < 8 {
            return Err(JobError::Corrupt);
        }
        at = at.checked_add(size).ok_or(JobError::Corrupt)?;
    }
    if u64::try_from(at).map_or(true, |n| n > HEAD_BYTES) {
        return Err(JobError::TooLarge);
    }
    if at > head.len() {
        return Err(JobError::Corrupt);
    }
    Ok(at)
}

/// Reads and checks `input`'s tracks.
fn movie(input: &[u8], max_width: u32, max_height: u32) -> Result<Movie<'_>, JobError> {
    let file = Sparse::read(input)?;
    let head = file.head();
    let end = head_end(head)?;
    let moov = head.get(..end).ok_or(JobError::Corrupt)?;
    let context = mp4parse::read_mp4(&mut Cursor::new(moov)).map_err(|_| JobError::Corrupt)?;
    let bounds = (
        u64::try_from(end).map_err(|_| JobError::Corrupt)?,
        file.total(),
    );
    let mut videos = context
        .tracks
        .iter()
        .filter(|t| t.track_type == TrackType::Video);
    let video = videos.next().ok_or(JobError::Unsupported)?;
    if videos.next().is_some() {
        return Err(JobError::Unsupported);
    }
    let mut audios = context
        .tracks
        .iter()
        .filter(|t| t.track_type == TrackType::Audio);
    let audio = audios.next();
    if audios.next().is_some() {
        return Err(JobError::Unsupported);
    }
    let video = video_track(video, max_width, max_height, bounds)?;
    let audio = audio.map(|a| audio_track(a, bounds)).transpose()?;
    Ok(Movie { file, video, audio })
}

/// Checks a video track.
fn video_track(
    track: &mp4parse::Track,
    max_width: u32,
    max_height: u32,
    bounds: (u64, u64),
) -> Result<Track, JobError> {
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
    let (timescale, samples) = samples(track, MAX_FRAMES, bounds)?;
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

/// Checks a sound track: AAC-LC, mono or stereo, at one of
/// [`AUDIO_RATES`].
fn audio_track(track: &mp4parse::Track, bounds: (u64, u64)) -> Result<Audio, JobError> {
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
    let channels = esds.audio_channel_count.ok_or(JobError::Corrupt)?;
    if !AUDIO_RATES.contains(&rate) {
        return Err(JobError::Unsupported);
    }
    let channels = match channels {
        1 => 1,
        2 => 2,
        _ => return Err(JobError::Unsupported),
    };
    let config = esds.decoder_specific_data.to_vec();
    let (timescale, samples) = samples(track, MAX_AUDIO_FRAMES, bounds)?;
    Ok(Audio {
        rate,
        channels,
        config,
        timescale,
        samples,
    })
}

/// A track's timescale and sample table: at most `max` samples, each after
/// the head (`bounds.0`) and inside the file (`bounds.1`), times rising.
fn samples(
    track: &mp4parse::Track,
    max: u32,
    (head, total): (u64, u64),
) -> Result<(u64, Vec<Sample>), JobError> {
    let timescale = track.timescale.ok_or(JobError::Corrupt)?.0;
    if timescale == 0 {
        return Err(JobError::Corrupt);
    }
    // The sample table's size is bounded by the boxes' own sizes, which the
    // head's length bounds; the count cap is checked before any decoding.
    let table = create_sample_table(track, CheckedInteger(0)).ok_or(JobError::Corrupt)?;
    let count = u32::try_from(table.len()).map_err(|_| JobError::TooLarge)?;
    if count == 0 {
        return Err(JobError::Corrupt);
    }
    if count > max {
        return Err(JobError::TooLarge);
    }
    let samples: Vec<Sample> = table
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
        if !(head <= sample.start && sample.start < sample.end && sample.end <= total) {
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
    Ok((timescale, samples))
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

/// The size, frame count, duration and sound of the video in `input`.
pub fn probe(input: &[u8], max_width: u32, max_height: u32) -> Result<Output, JobError> {
    let Movie { video, audio, .. } = movie(input, max_width, max_height)?;
    let first = video.samples.first().ok_or(JobError::Corrupt)?;
    let last = video.samples.last().ok_or(JobError::Corrupt)?;
    let span = last.until.checked_sub(first.at).ok_or(JobError::Corrupt)?;
    let info = VideoInfo {
        width: video.width,
        height: video.height,
        frames: u32::try_from(video.samples.len()).map_err(|_| JobError::TooLarge)?,
        duration_us: micros(span, video.timescale)?,
        audio_rate: audio.as_ref().map_or(0, |a| a.rate),
        audio_channels: audio.as_ref().map_or(0, |a| a.channels),
    };
    Ok(Output::Bytes(info.to_bytes().to_vec()))
}

/// The samples a run of frames needs: from the keyframe at or before
/// `first` to `first + count`, as indices into the track.
fn run_span(track: &Track, first: u32, count: u32) -> Result<(usize, usize, usize), JobError> {
    let total = u32::try_from(track.samples.len()).map_err(|_| JobError::TooLarge)?;
    let end = first.checked_add(count).ok_or(JobError::BadRequest)?;
    if count == 0 || end > total {
        return Err(JobError::BadRequest);
    }
    let first = usize::try_from(first).map_err(|_| JobError::TooLarge)?;
    let end = usize::try_from(end).map_err(|_| JobError::TooLarge)?;
    let start = track
        .samples
        .get(..=first)
        .and_then(|s| s.iter().rposition(|s| s.sync))
        .ok_or(JobError::Corrupt)?;
    Ok((start, first, end))
}

/// The sound samples a span needs: those playing in `from_us..until_us`,
/// and the one before them, which primes the decoder.
fn audio_span(
    audio: &Audio,
    from_us: u64,
    until_us: u64,
) -> Result<(usize, usize, usize), JobError> {
    if until_us <= from_us {
        return Err(JobError::BadRequest);
    }
    let mut first = None;
    let mut end = 0;
    for (index, sample) in audio.samples.iter().enumerate() {
        let at = micros(sample.at, audio.timescale)?;
        let until = micros(sample.until, audio.timescale)?;
        if at >= until_us {
            break;
        }
        if until > from_us {
            first.get_or_insert(index);
            end = index.saturating_add(1);
        }
    }
    let Some(first) = first else {
        return Ok((0, 0, 0));
    };
    Ok((first.saturating_sub(1), first, end))
}

/// The byte ranges of `input`'s file that a job needs (see [`Want`]),
/// start and length, merged where they touch.
pub fn ranges(input: &[u8], max_width: u32, max_height: u32) -> Result<Output, JobError> {
    let (want, file) = split_ranges_input(input).ok_or(JobError::BadRequest)?;
    let movie = movie(file, max_width, max_height)?;
    let picked: Vec<&Sample> = match want {
        Want::Keyframes => movie.video.samples.iter().filter(|s| s.sync).collect(),
        Want::Run { first, count } => {
            let (start, _, end) = run_span(&movie.video, first, count)?;
            movie
                .video
                .samples
                .get(start..end)
                .ok_or(JobError::Corrupt)?
                .iter()
                .collect()
        }
        Want::Audio { from_us, until_us } => match &movie.audio {
            Some(audio) => {
                let (start, _, end) = audio_span(audio, from_us, until_us)?;
                audio
                    .samples
                    .get(start..end)
                    .ok_or(JobError::Corrupt)?
                    .iter()
                    .collect()
            }
            None => Vec::new(),
        },
    };
    let mut spans: Vec<(u64, u64)> = picked.iter().map(|s| (s.start, s.end)).collect();
    spans.sort_unstable();
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(spans.len());
    for (start, end) in spans {
        match merged.last_mut() {
            Some((_, last_end)) if start <= *last_end => *last_end = (*last_end).max(end),
            _ => merged.push((start, end)),
        }
    }
    let mut out = Vec::with_capacity(merged.len().saturating_mul(16));
    for (start, end) in merged {
        out.extend_from_slice(&start.to_be_bytes());
        let len = end.checked_sub(start).ok_or(JobError::Corrupt)?;
        out.extend_from_slice(&len.to_be_bytes());
    }
    Ok(Output::Bytes(out))
}

/// The sound of `from_us..until_us` in `input`'s file (see
/// [`audio_input`]), as 16-bit PCM in a [`Pcm`] answer: every AAC frame
/// that plays in the span, whole, so the sound may start a little before
/// `from_us` and end a little after `until_us`.
pub fn decode_audio(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let (from_us, until_us, file) = split_audio_input(input).ok_or(JobError::BadRequest)?;
    let movie = movie(file, max_width, max_height)?;
    let audio = movie.audio.as_ref().ok_or(JobError::Unsupported)?;
    let (prime, first, end) = audio_span(audio, from_us, until_us)?;
    let channels = usize::from(audio.channels);
    let frame_bytes = usize::try_from(AAC_FRAME)
        .ok()
        .and_then(|n| n.checked_mul(channels))
        .and_then(|n| n.checked_mul(2))
        .ok_or(JobError::TooLarge)?;
    let pcm_bytes = end
        .checked_sub(first)
        .and_then(|n| n.checked_mul(frame_bytes))
        .ok_or(JobError::Corrupt)?;
    let output_bytes = pcm_bytes
        .checked_add(PCM_HEADER_BYTES)
        .ok_or(JobError::TooLarge)?;
    if u32::try_from(output_bytes).map_or(true, |n| n > max_output_bytes) {
        return Err(JobError::TooLarge);
    }
    let start_us = match audio.samples.get(first) {
        Some(sample) if first < end => micros(sample.at, audio.timescale)?,
        _ => from_us,
    };
    let mut samples = Vec::new();
    samples
        .try_reserve_exact(pcm_bytes)
        .map_err(|_| JobError::TooLarge)?;
    if first < end {
        let mut params = AudioCodecParameters::new();
        params
            .for_codec(CODEC_ID_AAC)
            .with_extra_data(audio.config.clone().into_boxed_slice());
        let mut decoder = AacDecoder::try_new(&params, &AudioDecoderOptions::default())
            .map_err(|_| JobError::Unsupported)?;
        let mut pcm: Vec<i16> = Vec::new();
        for (index, sample) in audio.samples.iter().enumerate().take(end).skip(prime) {
            let bytes = movie
                .file
                .get(sample.start, sample.end)
                .ok_or(JobError::Corrupt)?;
            let packet = PacketRef::new(
                0,
                Timestamp::new(sample.at),
                Duration::new(u64::from(AAC_FRAME)),
                bytes,
            );
            let decoded = decoder.decode_ref(&packet).map_err(|_| JobError::Corrupt)?;
            if index < first {
                continue;
            }
            let whole = decoded.frames() == usize::try_from(AAC_FRAME).unwrap_or(0)
                && decoded.spec().channels().count() == channels;
            if !whole {
                return Err(JobError::Corrupt);
            }
            pcm.clear();
            decoded.copy_to_vec_interleaved(&mut pcm);
            for value in &pcm {
                samples.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
    if samples.len() != pcm_bytes {
        return Err(JobError::Corrupt);
    }
    let answer = Pcm {
        rate: audio.rate,
        channels: audio.channels,
        start_us,
        samples: &samples,
    };
    Ok(Output::Bytes(answer.to_bytes()))
}

/// Every keyframe of the video in `input`, scaled down to fit [`SCAN_SIDE`],
/// for the app's safety engine to rate before the video plays. Keyframes
/// decode on their own, so this costs one frame per keyframe, not the
/// video, and needs only the keyframes' bytes (see [`Want::Keyframes`]).
pub fn keyframes(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let Movie {
        file, video: track, ..
    } = movie(input, max_width, max_height)?;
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
        let bytes = file
            .get(sample.start, sample.end)
            .ok_or(JobError::Corrupt)?;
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
/// [`decode_input`]), as RGBA8. The file needs the run's bytes, from the
/// keyframe before it (see [`Want::Run`]).
pub fn decode(
    input: &[u8],
    max_width: u32,
    max_height: u32,
    max_output_bytes: u32,
) -> Result<Output, JobError> {
    let (first, count, file) = split_decode_input(input).ok_or(JobError::BadRequest)?;
    let Movie {
        file, video: track, ..
    } = movie(file, max_width, max_height)?;
    let (start, first, end) = run_span(&track, first, count)?;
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
    let wanted = track.samples.get(first..end).ok_or(JobError::BadRequest)?;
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
        let bytes = file
            .get(sample.start, sample.end)
            .ok_or(JobError::Corrupt)?;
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
    use crate::sparse::{encode, whole};

    const CLIP: &[u8] = include_bytes!("../tests/fixtures/clip.mp4");
    const CLIP_444: &[u8] = include_bytes!("../tests/fixtures/clip444.mp4");
    const SOUND: &[u8] = include_bytes!("../tests/fixtures/clip-sound.mp4");

    fn info(output: Output) -> VideoInfo {
        let Output::Bytes(bytes) = output else {
            panic!("not bytes")
        };
        VideoInfo::from_bytes(&bytes).unwrap()
    }

    fn bytes(output: Output) -> Vec<u8> {
        let Output::Bytes(bytes) = output else {
            panic!("not bytes")
        };
        bytes
    }

    /// The file's head and the ranges a job wants, as the app would fetch
    /// them.
    fn fetched(file: &[u8], want: Want) -> Vec<u8> {
        let head = &file[..head_end(file).unwrap()];
        let total = file.len() as u64;
        let head_only = encode(total, &[(0, head)]);
        let wanted = ranges_from_bytes(&bytes(
            ranges(&ranges_input(want, &head_only), 1920, 1920).unwrap(),
        ))
        .unwrap();
        let mut parts: Vec<(u64, &[u8])> = vec![(0, head)];
        for (start, len) in wanted {
            parts.push((start, &file[start as usize..(start + len) as usize]));
        }
        // The head and the first sample may touch: they travel as one part.
        if parts.len() > 1 && parts[1].0 == head.len() as u64 {
            let end = parts[1].0 + parts[1].1.len() as u64;
            parts.splice(0..2, [(0, &file[..end as usize])]);
        }
        encode(total, &parts)
    }

    fn pcm(output: Output) -> (u32, u8, u64, Vec<i16>) {
        let bytes = bytes(output);
        let pcm = Pcm::from_bytes(&bytes).unwrap();
        let samples = pcm
            .samples
            .chunks_exact(2)
            .map(|p| i16::from_le_bytes([p[0], p[1]]))
            .collect();
        (pcm.rate, pcm.channels, pcm.start_us, samples)
    }

    #[test]
    fn a_clip_is_probed_for_its_size_frames_duration_and_sound() {
        let silent = info(probe(&whole(CLIP), 1920, 1920).unwrap());
        assert_eq!(
            silent,
            VideoInfo {
                width: 96,
                height: 64,
                frames: 10,
                duration_us: 1_000_000,
                audio_rate: 0,
                audio_channels: 0,
            }
        );
        assert_eq!(VideoInfo::from_bytes(&silent.to_bytes()), Some(silent));
        assert_eq!(VideoInfo::from_bytes(&[0; INFO_BYTES - 1]), None);
        let sound = info(probe(&whole(SOUND), 1920, 1920).unwrap());
        assert_eq!(
            (sound.frames, sound.audio_rate, sound.audio_channels),
            (10, 48_000, 1)
        );
        assert!(silent.audio_is_valid() && sound.audio_is_valid());
        assert!(
            !VideoInfo {
                audio_rate: 96_000,
                ..sound
            }
            .audio_is_valid()
        );
        assert!(
            !VideoInfo {
                audio_channels: 6,
                ..sound
            }
            .audio_is_valid()
        );
        assert!(
            !VideoInfo {
                audio_channels: 0,
                ..sound
            }
            .audio_is_valid()
        );
    }

    #[test]
    fn the_head_alone_is_enough_to_probe() {
        let head = &CLIP[..head_end(CLIP).unwrap()];
        let input = encode(CLIP.len() as u64, &[(0, head)]);
        assert_eq!(info(probe(&input, 1920, 1920).unwrap()).frames, 10);
        let short = encode(CLIP.len() as u64, &[(0, &head[..head.len() - 1])]);
        assert_eq!(probe(&short, 1920, 1920), Err(JobError::Corrupt));
        let headless = encode(CLIP.len() as u64, &[(1, &CLIP[1..])]);
        assert_eq!(probe(&headless, 1920, 1920), Err(JobError::Corrupt));
    }

    #[test]
    fn a_file_must_open_with_its_index_within_the_head() {
        let mdat_first = [&[0, 0, 0, 8][..], b"mdat", CLIP].concat();
        assert_eq!(
            probe(&whole(&mdat_first), 1920, 1920),
            Err(JobError::Unsupported)
        );
        let mut huge = vec![0, 0, 0, 8];
        huge.extend_from_slice(b"ftyp");
        huge.extend_from_slice(&(300u32 * 1024).to_be_bytes());
        huge.extend_from_slice(b"moov");
        assert_eq!(probe(&whole(&huge), 1920, 1920), Err(JobError::TooLarge));
    }

    #[test]
    fn a_run_of_frames_is_decoded_from_the_keyframe_before_it() {
        let Output::Video {
            width,
            height,
            times_us,
            pixels,
        } = decode(&decode_input(6, 3, &whole(CLIP)), 1920, 1920, u32::MAX).unwrap()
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
    fn a_run_decodes_from_only_the_ranges_it_asked_for() {
        let whole_file = decode(&decode_input(6, 3, &whole(CLIP)), 1920, 1920, u32::MAX).unwrap();
        let input = fetched(CLIP, Want::Run { first: 6, count: 3 });
        assert!(input.len() < CLIP.len(), "not the whole file");
        assert_eq!(
            decode(&decode_input(6, 3, &input), 1920, 1920, u32::MAX).unwrap(),
            whole_file
        );
        assert_eq!(
            decode(&decode_input(1, 3, &input), 1920, 1920, u32::MAX),
            Err(JobError::Corrupt),
            "frames whose bytes it does not hold"
        );
    }

    #[test]
    fn the_same_frame_decodes_alike_whatever_run_it_is_in() {
        let frame = 96 * 64 * 4;
        let Output::Video { pixels: alone, .. } =
            decode(&decode_input(7, 1, &whole(CLIP)), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        let Output::Video { pixels: all, .. } =
            decode(&decode_input(0, 10, &whole(CLIP)), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        assert_eq!(alone, all[7 * frame..8 * frame]);
    }

    #[test]
    fn runs_outside_the_video_or_over_the_caps_are_refused() {
        let file = whole(CLIP);
        let all = |first, count, max| decode(&decode_input(first, count, &file), 1920, 1920, max);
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
        assert_eq!(probe(&whole(CLIP), 95, 1920), Err(JobError::TooLarge));
        assert_eq!(probe(&whole(CLIP), 1920, 63), Err(JobError::TooLarge));
    }

    #[test]
    fn what_hqchat_does_not_send_is_refused() {
        assert_eq!(
            probe(&whole(CLIP_444), 1920, 1920),
            Err(JobError::Unsupported)
        );
        assert!(probe(&whole(b"not an mp4 at all"), 1920, 1920).is_err());
        assert!(probe(&whole(&[]), 1920, 1920).is_err());
        assert!(probe(b"not even a sparse file", 1920, 1920).is_err());
    }

    #[test]
    fn a_cut_short_file_is_refused_not_half_shown() {
        for len in [16, CLIP.len() / 2, CLIP.len() - 1] {
            let cut = whole(&CLIP[..len]);
            assert!(
                probe(&cut, 1920, 1920).is_err()
                    || decode(&decode_input(0, 10, &cut), 1920, 1920, u32::MAX).is_err()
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
        } = keyframes(&whole(CLIP), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!("not video")
        };
        assert_eq!((width, height), (96, 64), "already under the scan size");
        assert_eq!(times_us, [0, 500_000], "a keyframe every 5 frames");
        assert_eq!(pixels.len(), 96 * 64 * 4 * 2);
        let Output::Video { pixels: first, .. } =
            decode(&decode_input(5, 1, &whole(CLIP)), 1920, 1920, u32::MAX).unwrap()
        else {
            panic!()
        };
        assert_eq!(first, pixels[96 * 64 * 4..], "the same pixels as playback");
        assert_eq!(
            keyframes(&whole(CLIP), 1920, 1920, 96 * 64 * 4),
            Err(JobError::TooLarge)
        );
    }

    #[test]
    fn the_keyframes_alone_are_enough_for_the_safety_scan() {
        let input = fetched(CLIP, Want::Keyframes);
        assert!(input.len() < CLIP.len(), "not the whole file");
        assert_eq!(
            keyframes(&input, 1920, 1920, u32::MAX).unwrap(),
            keyframes(&whole(CLIP), 1920, 1920, u32::MAX).unwrap()
        );
    }

    #[test]
    fn ranges_come_merged_in_order_and_inside_the_file() {
        let file = whole(SOUND);
        for want in [
            Want::Keyframes,
            Want::Run {
                first: 0,
                count: 10,
            },
            Want::Audio {
                from_us: 0,
                until_us: 2_000_000,
            },
        ] {
            let list = ranges_from_bytes(&bytes(
                ranges(&ranges_input(want, &file), 1920, 1920).unwrap(),
            ))
            .unwrap();
            assert!(!list.is_empty());
            assert!(
                list.windows(2).all(|w| w[0].0 + w[0].1 < w[1].0),
                "apart: {list:?}"
            );
            assert!(
                list.iter()
                    .all(|(start, len)| *len > 0 && start + len <= SOUND.len() as u64)
            );
        }
        let silent = ranges(
            &ranges_input(
                Want::Audio {
                    from_us: 0,
                    until_us: 1,
                },
                &whole(CLIP),
            ),
            1920,
            1920,
        );
        assert_eq!(
            bytes(silent.unwrap()),
            b"",
            "a silent video has no sound to fetch"
        );
        assert_eq!(
            ranges(&[9; WANT_BYTES], 1920, 1920),
            Err(JobError::BadRequest)
        );
        assert_eq!(
            split_ranges_input(&ranges_input(Want::Run { first: 3, count: 4 }, b"f")),
            Some((Want::Run { first: 3, count: 4 }, &b"f"[..]))
        );
    }

    #[test]
    fn the_sound_decodes_to_the_tone_it_was_made_from() {
        let (rate, channels, start_us, samples) = pcm(decode_audio(
            &audio_input(0, 1_000_000, &whole(SOUND)),
            1920,
            1920,
            u32::MAX,
        )
        .unwrap());
        assert_eq!((rate, channels, start_us), (48_000, 1, 0));
        assert_eq!(samples.len() % 1024, 0);
        assert!(samples.len() >= 48_000, "{} samples", samples.len());
        // A 440 Hz tone crosses zero 880 times a second; skip the priming.
        let tone = &samples[4096..4096 + 48_000 / 2];
        let crossings = tone.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
        assert!(
            (420..=460).contains(&crossings),
            "{crossings} crossings in half a second"
        );
        assert!(tone.iter().any(|s| s.unsigned_abs() > 3000), "not silence");
    }

    #[test]
    fn a_span_of_sound_decodes_from_only_its_ranges() {
        let span = |file: &[u8]| {
            pcm(decode_audio(&audio_input(400_000, 600_000, file), 1920, 1920, u32::MAX).unwrap())
        };
        let input = fetched(
            SOUND,
            Want::Audio {
                from_us: 400_000,
                until_us: 600_000,
            },
        );
        assert!(input.len() < SOUND.len(), "not the whole file");
        let (_, _, start_us, samples) = span(&input);
        assert_eq!(span(&whole(SOUND)), (48_000, 1, start_us, samples.clone()));
        assert!(
            start_us <= 400_000 && 400_000 - start_us < 21_334,
            "starts within a frame: {start_us}"
        );
        assert!(samples.len() >= 48_000 / 5);
        assert_eq!(
            decode_audio(&audio_input(0, 1_000_000, &input), 1920, 1920, u32::MAX),
            Err(JobError::Corrupt)
        );
    }

    #[test]
    fn sound_requests_that_make_no_sense_are_refused() {
        let file = whole(SOUND);
        let audio =
            |from, until, max| decode_audio(&audio_input(from, until, &file), 1920, 1920, max);
        assert_eq!(audio(5, 5, u32::MAX), Err(JobError::BadRequest));
        assert_eq!(audio(0, 1_000_000, 1000), Err(JobError::TooLarge));
        assert_eq!(
            decode_audio(&audio_input(0, 1, &whole(CLIP)), 1920, 1920, u32::MAX),
            Err(JobError::Unsupported)
        );
        let (_, _, start_us, samples) = pcm(audio(60_000_000, 61_000_000, u32::MAX).unwrap());
        assert_eq!(
            (start_us, samples.len()),
            (60_000_000, 0),
            "past the end: nothing"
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
