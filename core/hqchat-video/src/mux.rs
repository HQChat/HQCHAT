//! A metadata-free MP4 holding one AV1 track and, when the video has sound,
//! one AAC-LC track: the `ftyp` and `moov` first, within [`HEAD_BYTES`], so
//! the receiver reads both sample tables before any media, then one `mdat`
//! with the two tracks interleaved a second at a time, so a span of the
//! video and its sound sit side by side for a ranged download.
//!
//! Every time is zero, there is no name, no `udta`, no edit list, nothing but
//! what plays the video.

use crate::VideoError;

/// Ticks per second of the video's times, and of the movie's.
pub const TIMESCALE: u32 = 90_000;
/// The largest file written: the engine's ceiling for a video blob.
pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
/// The most bytes before the `moov` ends: the head a receiver fetches first.
pub const HEAD_BYTES: usize = 256 * 1024;
/// PCM frames in one AAC-LC frame.
pub const AAC_FRAME: u32 = 1024;

const OBU_SEQUENCE_HEADER: u8 = 1;
const OBU_TEMPORAL_DELIMITER: u8 = 2;

/// One temporal unit as the encoder gave it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sample {
    /// The temporal unit's OBUs.
    pub data: Vec<u8>,
    /// Whether it is a keyframe.
    pub key: bool,
    /// How long it shows, in [`TIMESCALE`] ticks.
    pub duration: u32,
}

/// The video track.
#[derive(Debug, Clone, Copy)]
pub struct Video<'a> {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// The AV1 level written into `av1C`.
    pub level: u8,
    /// The encoder's 4-byte `av1C` record; its level is replaced by `level`
    /// and the sequence header OBU from the first sample is appended.
    pub config: &'a [u8],
    /// The temporal units, the first a keyframe.
    pub samples: &'a [Sample],
}

/// The sound track: AAC-LC frames of [`AAC_FRAME`] PCM frames each, one
/// after the other from the video's start.
#[derive(Debug, Clone, Copy)]
pub struct Sound<'a> {
    /// Sample rate.
    pub rate: u32,
    /// Channels, 1 or 2.
    pub channels: u8,
    /// The two-byte AudioSpecificConfig.
    pub config: [u8; 2],
    /// The raw AAC frames.
    pub frames: &'a [Vec<u8>],
}

/// Where one track's chunks are: first sample, sample count, offset.
type Chunks = Vec<(usize, u32, u32)>;

/// The MP4 for `video` and its `sound`.
pub fn write(video: &Video<'_>, sound: Option<&Sound<'_>>) -> Result<Vec<u8>, VideoError> {
    let samples = video.samples;
    let first = samples.first().ok_or(VideoError::Empty)?;
    if !first.key || samples.iter().any(|s| s.duration == 0) {
        return Err(VideoError::Encoder);
    }
    if sound.is_some_and(|s| s.rate == 0 || s.frames.iter().any(Vec::is_empty)) {
        return Err(VideoError::Encoder);
    }
    let sequence = obus(&first.data)?
        .into_iter()
        .find(|(kind, _)| *kind == OBU_SEQUENCE_HEADER)
        .map(|(_, obu)| obu)
        .ok_or(VideoError::Encoder)?;
    let mut av1c = video.config.get(..4).ok_or(VideoError::Encoder)?.to_vec();
    if let Some(byte) = av1c.get_mut(1) {
        *byte = (*byte & 0xE0) | (video.level & 0x1F);
    }
    av1c.extend_from_slice(sequence);

    // Each temporal unit without its temporal delimiters.
    let mut units = Vec::with_capacity(samples.len());
    let mut total = 0usize;
    for sample in samples {
        let mut unit = Vec::with_capacity(sample.data.len());
        for (kind, obu) in obus(&sample.data)? {
            if kind != OBU_TEMPORAL_DELIMITER {
                unit.extend_from_slice(obu);
            }
        }
        total = total.saturating_add(unit.len());
        if total > MAX_FILE_BYTES {
            return Err(VideoError::TooLarge);
        }
        units.push(unit);
    }
    let frames: &[Vec<u8>] = sound.map_or(&[], |s| s.frames);

    // The second each sample starts in, for interleaving.
    let mut video_seconds = Vec::with_capacity(units.len());
    let mut at = 0u64;
    for sample in samples {
        video_seconds.push(at.checked_div(u64::from(TIMESCALE)).unwrap_or(0));
        at = at.saturating_add(u64::from(sample.duration));
    }
    let sound_seconds: Vec<u64> = (0u64..)
        .take(frames.len())
        .map(|i| {
            let rate = u64::from(sound.map_or(1, |s| s.rate)).max(1);
            i.saturating_mul(u64::from(AAC_FRAME))
                .checked_div(rate)
                .unwrap_or(0)
        })
        .collect();

    let ftyp = boxed(
        b"ftyp",
        &[
            b"isom",
            &0x200u32.to_be_bytes(),
            b"isom",
            b"iso6",
            b"av01",
            b"mp41",
        ],
    )?;
    // Chunk offsets fill fixed-size fields, so the moov's length is known
    // before the offsets are.
    let (video_chunks, sound_chunks, data) =
        interleave(&units, &video_seconds, frames, &sound_seconds, 0)?;
    let probe = moov(video, &av1c, &units, &video_chunks, sound, &sound_chunks)?;
    let base = ftyp.len().saturating_add(probe.len()).saturating_add(8);
    if ftyp.len().saturating_add(probe.len()) > HEAD_BYTES {
        return Err(VideoError::TooLarge);
    }
    let base = u32::try_from(base).map_err(|_| VideoError::TooLarge)?;
    let (video_chunks, sound_chunks, _) =
        interleave(&units, &video_seconds, frames, &sound_seconds, base)?;
    let moov = moov(video, &av1c, &units, &video_chunks, sound, &sound_chunks)?;
    if moov.len() != probe.len() {
        return Err(VideoError::Encoder);
    }
    let mdat = boxed(b"mdat", &[&data])?;
    let mut file = Vec::with_capacity(
        ftyp.len()
            .saturating_add(moov.len())
            .saturating_add(mdat.len()),
    );
    for part in [&ftyp, &moov, &mdat] {
        file.extend_from_slice(part);
    }
    if file.len() > MAX_FILE_BYTES {
        return Err(VideoError::TooLarge);
    }
    Ok(file)
}

/// The mdat's data, a second of video then the same second of sound, and
/// each track's chunks, their offsets counted from `base`.
fn interleave(
    units: &[Vec<u8>],
    video_seconds: &[u64],
    frames: &[Vec<u8>],
    sound_seconds: &[u64],
    base: u32,
) -> Result<(Chunks, Chunks, Vec<u8>), VideoError> {
    let mut data = Vec::new();
    let (mut video_chunks, mut sound_chunks) = (Chunks::new(), Chunks::new());
    let (mut v, mut a) = (0usize, 0usize);
    let last = video_seconds
        .last()
        .copied()
        .unwrap_or(0)
        .max(sound_seconds.last().copied().unwrap_or(0));
    for second in 0..=last {
        for (items, seconds, next, chunks) in [
            (units, video_seconds, &mut v, &mut video_chunks),
            (frames, sound_seconds, &mut a, &mut sound_chunks),
        ] {
            let from = *next;
            while seconds.get(*next).is_some_and(|s| *s == second) {
                let item = items.get(*next).ok_or(VideoError::Encoder)?;
                data.extend_from_slice(item);
                *next = next.saturating_add(1);
            }
            if *next > from {
                let count =
                    u32::try_from(next.saturating_sub(from)).map_err(|_| VideoError::TooLarge)?;
                let size = items
                    .get(from..*next)
                    .ok_or(VideoError::Encoder)?
                    .iter()
                    .fold(0usize, |n, item| n.saturating_add(item.len()));
                let start = data.len().saturating_sub(size);
                let offset = u32::try_from(start)
                    .ok()
                    .and_then(|n| n.checked_add(base))
                    .ok_or(VideoError::TooLarge)?;
                chunks.push((from, count, offset));
            }
        }
    }
    if v != units.len() || a != frames.len() || data.len() > MAX_FILE_BYTES {
        return Err(VideoError::TooLarge);
    }
    Ok((video_chunks, sound_chunks, data))
}

/// The OBUs of a temporal unit: each one's type and whole bytes.
fn obus(mut data: &[u8]) -> Result<Vec<(u8, &[u8])>, VideoError> {
    let mut out = Vec::new();
    while let Some(&header) = data.first() {
        let kind = (header >> 3) & 0x0F;
        let extension = header & 0x04 != 0;
        let sized = header & 0x02 != 0;
        let mut at = if extension { 2 } else { 1 };
        let len = if sized {
            let (len, read) = leb128(data.get(at..).ok_or(VideoError::Encoder)?)?;
            at = at.saturating_add(read);
            len
        } else {
            data.len().saturating_sub(at)
        };
        let end = at.checked_add(len).ok_or(VideoError::Encoder)?;
        let (obu, rest) = (data.get(..end), data.get(end..));
        let (Some(obu), Some(rest)) = (obu, rest) else {
            return Err(VideoError::Encoder);
        };
        out.push((kind, obu));
        data = rest;
    }
    Ok(out)
}

/// A LEB128 length of at most 8 bytes: the value and the bytes read.
fn leb128(bytes: &[u8]) -> Result<(usize, usize), VideoError> {
    let mut value: u64 = 0;
    for (i, &byte) in bytes.iter().take(8).enumerate() {
        let shift = u32::try_from(i).unwrap_or(0).saturating_mul(7);
        value |= u64::from(byte & 0x7F).checked_shl(shift).unwrap_or(0);
        if byte & 0x80 == 0 {
            return Ok((
                usize::try_from(value).map_err(|_| VideoError::Encoder)?,
                i.saturating_add(1),
            ));
        }
    }
    Err(VideoError::Encoder)
}

fn moov(
    video: &Video<'_>,
    av1c: &[u8],
    units: &[Vec<u8>],
    video_chunks: &[(usize, u32, u32)],
    sound: Option<&Sound<'_>>,
    sound_chunks: &[(usize, u32, u32)],
) -> Result<Vec<u8>, VideoError> {
    let video_duration = video
        .samples
        .iter()
        .try_fold(0u32, |sum, s| sum.checked_add(s.duration))
        .ok_or(VideoError::TooLarge)?;
    // The sound's length in its own ticks, then in the movie's.
    let sound_ticks = match sound {
        Some(s) => u32::try_from(s.frames.len())
            .ok()
            .and_then(|n| n.checked_mul(AAC_FRAME))
            .ok_or(VideoError::TooLarge)?,
        None => 0,
    };
    let sound_duration = match sound {
        Some(s) => u32::try_from(
            u64::from(sound_ticks)
                .saturating_mul(u64::from(TIMESCALE))
                .checked_div(u64::from(s.rate))
                .ok_or(VideoError::Encoder)?,
        )
        .map_err(|_| VideoError::TooLarge)?,
        None => 0,
    };
    let duration = video_duration.max(sound_duration);
    let next_track: u32 = if sound.is_some() { 3 } else { 2 };
    let zeros = |n: usize| vec![0u8; n];
    let mvhd = full(
        b"mvhd",
        0,
        &[
            &zeros(8),
            &TIMESCALE.to_be_bytes(),
            &duration.to_be_bytes(),
            &0x0001_0000u32.to_be_bytes(),
            &0x0100u16.to_be_bytes(),
            &zeros(10),
            &matrix(),
            &zeros(24),
            &next_track.to_be_bytes(),
        ],
    )?;
    let video_trak = video_trak(video, av1c, units, video_chunks, video_duration)?;
    match sound {
        Some(sound) => {
            let sound_trak = sound_trak(sound, sound_chunks, sound_ticks, sound_duration)?;
            boxed(b"moov", &[&mvhd, &video_trak, &sound_trak])
        }
        None => boxed(b"moov", &[&mvhd, &video_trak]),
    }
}

/// The identity matrix of `mvhd` and `tkhd`.
fn matrix() -> Vec<u8> {
    [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000]
        .iter()
        .flat_map(|v| v.to_be_bytes())
        .collect()
}

fn video_trak(
    video: &Video<'_>,
    av1c: &[u8],
    units: &[Vec<u8>],
    chunks: &[(usize, u32, u32)],
    duration: u32,
) -> Result<Vec<u8>, VideoError> {
    let (width, height) = (video.width, video.height);
    let w16 = u16::try_from(width).map_err(|_| VideoError::Unsupported)?;
    let h16 = u16::try_from(height).map_err(|_| VideoError::Unsupported)?;
    let zeros = |n: usize| vec![0u8; n];
    let tkhd = full(
        b"tkhd",
        3,
        &[
            &zeros(8),
            &1u32.to_be_bytes(),
            &zeros(4),
            &duration.to_be_bytes(),
            &zeros(16),
            &matrix(),
            &width
                .checked_shl(16)
                .ok_or(VideoError::Unsupported)?
                .to_be_bytes(),
            &height
                .checked_shl(16)
                .ok_or(VideoError::Unsupported)?
                .to_be_bytes(),
        ],
    )?;
    let mdhd = mdhd(TIMESCALE, duration)?;
    let hdlr = full(b"hdlr", 0, &[&zeros(4), b"vide", &zeros(12), &[0]])?;
    let vmhd = full(b"vmhd", 1, &[&zeros(8)])?;
    let av01 = boxed(
        b"av01",
        &[
            &zeros(6),
            &1u16.to_be_bytes(),
            &zeros(16),
            &w16.to_be_bytes(),
            &h16.to_be_bytes(),
            &0x0048_0000u32.to_be_bytes(),
            &0x0048_0000u32.to_be_bytes(),
            &zeros(4),
            &1u16.to_be_bytes(),
            &zeros(32),
            &0x0018u16.to_be_bytes(),
            &0xFFFFu16.to_be_bytes(),
            &boxed(b"av1C", &[av1c])?,
        ],
    )?;
    let stsd = full(b"stsd", 0, &[&1u32.to_be_bytes(), &av01])?;
    let durations: Vec<u32> = video.samples.iter().map(|s| s.duration).collect();
    let keys: Vec<u32> = (1u32..)
        .zip(video.samples)
        .filter(|(_, s)| s.key)
        .map(|(n, _)| n)
        .collect();
    let stss_body: Vec<u8> = keys.iter().flat_map(|n| n.to_be_bytes()).collect();
    let stss = full(
        b"stss",
        0,
        &[
            &u32::try_from(keys.len())
                .map_err(|_| VideoError::TooLarge)?
                .to_be_bytes(),
            &stss_body,
        ],
    )?;
    let sizes: Vec<usize> = units.iter().map(Vec::len).collect();
    let stbl = boxed(
        b"stbl",
        &[
            &stsd,
            &stts(&durations)?,
            &stss,
            &stsc(chunks)?,
            &stsz(&sizes)?,
            &stco(chunks)?,
        ],
    )?;
    let minf = boxed(b"minf", &[&vmhd, &dinf()?, &stbl])?;
    let mdia = boxed(b"mdia", &[&mdhd, &hdlr, &minf])?;
    boxed(b"trak", &[&tkhd, &mdia])
}

fn sound_trak(
    sound: &Sound<'_>,
    chunks: &[(usize, u32, u32)],
    ticks: u32,
    duration: u32,
) -> Result<Vec<u8>, VideoError> {
    let zeros = |n: usize| vec![0u8; n];
    let tkhd = full(
        b"tkhd",
        3,
        &[
            &zeros(8),
            &2u32.to_be_bytes(),
            &zeros(4),
            &duration.to_be_bytes(),
            &zeros(12),
            &0x0100u16.to_be_bytes(),
            &zeros(2),
            &matrix(),
            &zeros(8),
        ],
    )?;
    let mdhd = mdhd(sound.rate, ticks)?;
    let hdlr = full(b"hdlr", 0, &[&zeros(4), b"soun", &zeros(12), &[0]])?;
    let smhd = full(b"smhd", 0, &[&zeros(4)])?;
    let sizes: Vec<usize> = sound.frames.iter().map(Vec::len).collect();
    let largest = sizes.iter().copied().max().unwrap_or(0);
    let bytes = sizes.iter().fold(0u64, |n, s| {
        n.saturating_add(u64::try_from(*s).unwrap_or(u64::MAX))
    });
    let seconds_x_rate = u64::from(ticks);
    let average = bytes
        .saturating_mul(8)
        .saturating_mul(u64::from(sound.rate))
        .checked_div(seconds_x_rate)
        .unwrap_or(0);
    let peak = u64::try_from(largest)
        .unwrap_or(u64::MAX)
        .saturating_mul(8)
        .saturating_mul(u64::from(sound.rate))
        .checked_div(u64::from(AAC_FRAME))
        .unwrap_or(0);
    let u32_of = |n: u64| u32::try_from(n).unwrap_or(u32::MAX);
    let buffer = u32_of(u64::try_from(largest).unwrap_or(u64::MAX)).min(0x00FF_FFFF);
    let specific = descriptor(0x05, &sound.config)?;
    let decoder_config = descriptor(
        0x04,
        &[
            &[0x40, 0x15][..],
            &buffer.to_be_bytes()[1..],
            &u32_of(peak).to_be_bytes(),
            &u32_of(average).to_be_bytes(),
            &specific,
        ]
        .concat(),
    )?;
    let sl_config = descriptor(0x06, &[0x02])?;
    let es = descriptor(
        0x03,
        &[&[0, 0, 0][..], &decoder_config, &sl_config].concat(),
    )?;
    let esds = full(b"esds", 0, &[&es])?;
    let rate16 = u16::try_from(sound.rate).map_err(|_| VideoError::Unsupported)?;
    let mp4a = boxed(
        b"mp4a",
        &[
            &zeros(6),
            &1u16.to_be_bytes(),
            &zeros(8),
            &u16::from(sound.channels).to_be_bytes(),
            &16u16.to_be_bytes(),
            &zeros(4),
            &rate16.to_be_bytes(),
            &zeros(2),
            &esds,
        ],
    )?;
    let stsd = full(b"stsd", 0, &[&1u32.to_be_bytes(), &mp4a])?;
    let durations = vec![AAC_FRAME; sound.frames.len()];
    let stbl = boxed(
        b"stbl",
        &[
            &stsd,
            &stts(&durations)?,
            &stsc(chunks)?,
            &stsz(&sizes)?,
            &stco(chunks)?,
        ],
    )?;
    let minf = boxed(b"minf", &[&smhd, &dinf()?, &stbl])?;
    let mdia = boxed(b"mdia", &[&mdhd, &hdlr, &minf])?;
    boxed(b"trak", &[&tkhd, &mdia])
}

/// An MPEG-4 descriptor with a one-byte length.
fn descriptor(tag: u8, body: &[u8]) -> Result<Vec<u8>, VideoError> {
    let len = u8::try_from(body.len())
        .ok()
        .filter(|n| *n < 0x80)
        .ok_or(VideoError::Encoder)?;
    Ok([&[tag, len][..], body].concat())
}

fn mdhd(timescale: u32, duration: u32) -> Result<Vec<u8>, VideoError> {
    full(
        b"mdhd",
        0,
        &[
            &[0; 8],
            &timescale.to_be_bytes(),
            &duration.to_be_bytes(),
            &0x55C4u16.to_be_bytes(),
            &[0; 2],
        ],
    )
}

fn dinf() -> Result<Vec<u8>, VideoError> {
    boxed(
        b"dinf",
        &[&full(
            b"dref",
            0,
            &[&1u32.to_be_bytes(), &full(b"url ", 1, &[])?],
        )?],
    )
}

/// Durations, run-length coded.
fn stts(durations: &[u32]) -> Result<Vec<u8>, VideoError> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for &d in durations {
        match runs.last_mut() {
            Some((n, last)) if *last == d => *n = n.saturating_add(1),
            _ => runs.push((1, d)),
        }
    }
    let body: Vec<u8> = runs
        .iter()
        .flat_map(|(n, d)| [n.to_be_bytes(), d.to_be_bytes()])
        .flatten()
        .collect();
    let count = u32::try_from(runs.len()).map_err(|_| VideoError::TooLarge)?;
    full(b"stts", 0, &[&count.to_be_bytes(), &body])
}

/// Samples per chunk, an entry wherever the count changes.
fn stsc(chunks: &[(usize, u32, u32)]) -> Result<Vec<u8>, VideoError> {
    let mut entries: Vec<(u32, u32)> = Vec::new();
    for (index, (_, count, _)) in (1u32..).zip(chunks) {
        if entries.last().is_none_or(|(_, last)| last != count) {
            entries.push((index, *count));
        }
    }
    let body: Vec<u8> = entries
        .iter()
        .flat_map(|(first, count)| [first.to_be_bytes(), count.to_be_bytes(), 1u32.to_be_bytes()])
        .flatten()
        .collect();
    let count = u32::try_from(entries.len()).map_err(|_| VideoError::TooLarge)?;
    full(b"stsc", 0, &[&count.to_be_bytes(), &body])
}

fn stsz(sizes: &[usize]) -> Result<Vec<u8>, VideoError> {
    let mut body = Vec::with_capacity(sizes.len().saturating_mul(4));
    for size in sizes {
        body.extend_from_slice(
            &u32::try_from(*size)
                .map_err(|_| VideoError::TooLarge)?
                .to_be_bytes(),
        );
    }
    let count = u32::try_from(sizes.len()).map_err(|_| VideoError::TooLarge)?;
    full(b"stsz", 0, &[&[0; 4], &count.to_be_bytes(), &body])
}

fn stco(chunks: &[(usize, u32, u32)]) -> Result<Vec<u8>, VideoError> {
    let body: Vec<u8> = chunks
        .iter()
        .flat_map(|(_, _, offset)| offset.to_be_bytes())
        .collect();
    let count = u32::try_from(chunks.len()).map_err(|_| VideoError::TooLarge)?;
    full(b"stco", 0, &[&count.to_be_bytes(), &body])
}

/// A box of `kind` holding `parts` in order.
fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Result<Vec<u8>, VideoError> {
    let len = parts
        .iter()
        .try_fold(8usize, |sum, p| sum.checked_add(p.len()))
        .ok_or(VideoError::TooLarge)?;
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(
        &u32::try_from(len)
            .map_err(|_| VideoError::TooLarge)?
            .to_be_bytes(),
    );
    out.extend_from_slice(kind);
    for part in parts {
        out.extend_from_slice(part);
    }
    Ok(out)
}

/// A full box: version 0, then `flags`, then `parts`.
fn full(kind: &[u8; 4], flags: u32, parts: &[&[u8]]) -> Result<Vec<u8>, VideoError> {
    let head = (flags & 0x00FF_FFFF).to_be_bytes();
    let mut all: Vec<&[u8]> = Vec::with_capacity(parts.len().saturating_add(1));
    all.push(&head);
    all.extend_from_slice(parts);
    boxed(kind, &all)
}

#[cfg(test)]
mod tests {
    use super::*;

    // A sized temporal delimiter, a sized sequence header of 2 bytes, and a
    // sized frame OBU of 3.
    const UNIT: [u8; 11] = [
        0x12, 0x00, 0x0A, 0x02, 0xAA, 0xBB, 0x32, 0x03, 0x01, 0x02, 0x03,
    ];

    fn video<'a>(config: &'a [u8], samples: &'a [Sample]) -> Video<'a> {
        Video {
            width: 64,
            height: 48,
            level: 5,
            config,
            samples,
        }
    }

    fn u32_at(file: &[u8], at: usize) -> u32 {
        u32::from_be_bytes(file[at..at + 4].try_into().unwrap())
    }

    #[test]
    fn sound_is_interleaved_with_the_video_a_second_at_a_time() {
        // Three seconds of video at 1 fps, and sound at 8 kHz: 7.8 frames a
        // second, so 24 frames end inside the fourth second.
        let samples: Vec<Sample> = (0..3)
            .map(|i| Sample {
                data: if i == 0 {
                    UNIT.to_vec()
                } else {
                    vec![0x32, 0x01, 0xA0 + i]
                },
                key: i == 0,
                duration: TIMESCALE,
            })
            .collect();
        let frames: Vec<Vec<u8>> = (0..24).map(|i| vec![0xC0 | i; 3]).collect();
        let sound = Sound {
            rate: 8_000,
            channels: 1,
            config: [0x15, 0x88],
            frames: &frames,
        };
        let file = write(&video(&[0x81, 0x1F, 0x0C, 0x00], &samples), Some(&sound)).unwrap();
        let find = |kind: &[u8]| file.windows(kind.len()).position(|w| w == kind);
        let all = |kind: &[u8]| -> Vec<usize> {
            file.windows(kind.len())
                .enumerate()
                .filter(|(_, w)| *w == kind)
                .map(|(i, _)| i)
                .collect()
        };
        assert_eq!(all(b"trak").len(), 2);
        assert!(find(b"soun").is_some() && find(b"smhd").is_some());
        assert!(find(b"mdat").unwrap() < HEAD_BYTES);
        // The AudioSpecificConfig, inside its descriptor.
        assert!(find(&[0x05, 0x02, 0x15, 0x88]).is_some());
        // Each track's chunks: video in seconds 0, 1, 2; sound in 0, 1, 2.
        let stcos = all(b"stco");
        let chunks = |at: usize| -> Vec<u32> {
            let n = u32_at(&file, at + 8) as usize;
            (0..n).map(|i| u32_at(&file, at + 12 + 4 * i)).collect()
        };
        let (video_chunks, sound_chunks) = (chunks(stcos[0]), chunks(stcos[1]));
        assert_eq!((video_chunks.len(), sound_chunks.len()), (3, 3));
        let mdat = find(b"mdat").unwrap() + 4;
        // The file runs video, sound, video, sound...: each sound chunk right
        // after its second's video, starting with that second's first frame.
        assert_eq!(video_chunks[0] as usize, mdat);
        assert_eq!(file[sound_chunks[0] as usize], 0xC0);
        assert_eq!(
            file[sound_chunks[1] as usize],
            0xC0 | 8,
            "8 frames start in second 0"
        );
        assert_eq!(file[sound_chunks[2] as usize], 0xC0 | 16);
        assert!(video_chunks[1] > sound_chunks[0] && sound_chunks[1] > video_chunks[1]);
        assert_eq!(
            file[video_chunks[2] as usize..video_chunks[2] as usize + 3],
            [0x32, 0x01, 0xA2]
        );
    }

    #[test]
    fn obus_are_split_and_lengths_read() {
        let parts = obus(&UNIT).unwrap();
        let kinds: Vec<u8> = parts.iter().map(|(k, _)| *k).collect();
        assert_eq!(kinds, vec![2, 1, 6]);
        assert_eq!(&parts[1].1, &[0x0A, 0x02, 0xAA, 0xBB]);
        assert_eq!(leb128(&[0xE5, 0x8E, 0x26]).unwrap(), (624_485, 3));
        assert!(
            obus(&[0x0A, 0x05, 0x01]).is_err(),
            "an OBU longer than its unit"
        );
        assert!(leb128(&[0x80; 9]).is_err());
    }

    #[test]
    fn the_file_is_moov_first_metadata_free_and_without_delimiters() {
        let samples = vec![
            Sample {
                data: UNIT.to_vec(),
                key: true,
                duration: 3000,
            },
            Sample {
                data: vec![0x12, 0x00, 0x32, 0x01, 0x09],
                key: false,
                duration: 3000,
            },
        ];
        let file = write(&video(&[0x81, 0x1F, 0x0C, 0x00], &samples), None).unwrap();
        let find = |kind: &[u8]| file.windows(4).position(|w| w == kind);
        assert_eq!(find(b"ftyp"), Some(4));
        assert!(find(b"moov").unwrap() < find(b"mdat").unwrap());
        assert!(find(b"udta").is_none() && find(b"meta").is_none());
        // The level in av1C is the one asked for, followed by the sequence header.
        let at = find(b"av1C").unwrap() + 4;
        assert_eq!(
            &file[at..at + 8],
            &[0x81, 0x05, 0x0C, 0x00, 0x0A, 0x02, 0xAA, 0xBB]
        );
        // The mdat holds the two units without their temporal delimiters.
        let mdat = find(b"mdat").unwrap() + 4;
        assert_eq!(
            &file[mdat..],
            &[
                0x0A, 0x02, 0xAA, 0xBB, 0x32, 0x03, 0x01, 0x02, 0x03, 0x32, 0x01, 0x09
            ]
        );
        // The chunk offset points at the mdat's data.
        let stco = find(b"stco").unwrap() + 12;
        let offset = u32::from_be_bytes(file[stco..stco + 4].try_into().unwrap());
        assert_eq!(offset as usize, mdat);
    }

    #[test]
    fn a_file_must_start_on_a_keyframe_with_a_sequence_header() {
        let unit = Sample {
            data: UNIT.to_vec(),
            key: false,
            duration: 3000,
        };
        assert_eq!(
            write(
                &video(&[0x81, 0, 0x0C, 0], std::slice::from_ref(&unit)),
                None
            ),
            Err(VideoError::Encoder)
        );
        let bare = Sample {
            data: vec![0x32, 0x01, 0x09],
            key: true,
            duration: 3000,
        };
        assert_eq!(
            write(&video(&[0x81, 0, 0x0C, 0], &[bare]), None),
            Err(VideoError::Encoder)
        );
        assert_eq!(
            write(&video(&[0x81, 0, 0x0C, 0], &[]), None),
            Err(VideoError::Empty)
        );
    }
}
