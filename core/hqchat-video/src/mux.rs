//! A metadata-free MP4 holding one AV1 track: the `moov` first, so the
//! receiver reads the sample table before any media, then one `mdat`.
//!
//! Every time is zero, there is no name, no `udta`, no edit list, nothing but
//! what plays the video.

use crate::VideoError;

/// Ticks per second of the track's times.
pub const TIMESCALE: u32 = 90_000;
/// The largest file written: the engine's ceiling for a video blob.
pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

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

/// The MP4 for `samples` of a `width × height` video at AV1 `level`.
/// `config` is the encoder's 4-byte `av1C` record; its level is replaced by
/// `level` and the sequence header OBU from the first sample is appended.
pub fn write(
    width: u32,
    height: u32,
    level: u8,
    config: &[u8],
    samples: &[Sample],
) -> Result<Vec<u8>, VideoError> {
    let first = samples.first().ok_or(VideoError::Empty)?;
    if !first.key || samples.iter().any(|s| s.duration == 0) {
        return Err(VideoError::Encoder);
    }
    let sequence = obus(&first.data)?
        .into_iter()
        .find(|(kind, _)| *kind == OBU_SEQUENCE_HEADER)
        .map(|(_, obu)| obu)
        .ok_or(VideoError::Encoder)?;
    let mut av1c = config.get(..4).ok_or(VideoError::Encoder)?.to_vec();
    if let Some(byte) = av1c.get_mut(1) {
        *byte = (*byte & 0xE0) | (level & 0x1F);
    }
    av1c.extend_from_slice(sequence);

    let mut data = Vec::new();
    let mut sizes = Vec::with_capacity(samples.len());
    for sample in samples {
        let before = data.len();
        for (kind, obu) in obus(&sample.data)? {
            if kind != OBU_TEMPORAL_DELIMITER {
                data.extend_from_slice(obu);
            }
        }
        sizes.push(
            u32::try_from(data.len().saturating_sub(before)).map_err(|_| VideoError::TooLarge)?,
        );
        if data.len() > MAX_FILE_BYTES {
            return Err(VideoError::TooLarge);
        }
    }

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
    // The chunk offset only fills a fixed-size field, so the moov's length is
    // known before the offset is.
    let probe = moov(width, height, &av1c, samples, &sizes, 0)?;
    let offset = ftyp.len().saturating_add(probe.len()).saturating_add(8);
    let moov = moov(
        width,
        height,
        &av1c,
        samples,
        &sizes,
        u32::try_from(offset).map_err(|_| VideoError::TooLarge)?,
    )?;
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
    width: u32,
    height: u32,
    av1c: &[u8],
    samples: &[Sample],
    sizes: &[u32],
    offset: u32,
) -> Result<Vec<u8>, VideoError> {
    let count = u32::try_from(samples.len()).map_err(|_| VideoError::TooLarge)?;
    let duration = samples
        .iter()
        .try_fold(0u32, |sum, s| sum.checked_add(s.duration))
        .ok_or(VideoError::TooLarge)?;
    let w16 = u16::try_from(width).map_err(|_| VideoError::Unsupported)?;
    let h16 = u16::try_from(height).map_err(|_| VideoError::Unsupported)?;
    let matrix: Vec<u8> = [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000]
        .iter()
        .flat_map(|v| v.to_be_bytes())
        .collect();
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
            &matrix,
            &zeros(24),
            &2u32.to_be_bytes(),
        ],
    )?;
    let tkhd = full(
        b"tkhd",
        3,
        &[
            &zeros(8),
            &1u32.to_be_bytes(),
            &zeros(4),
            &duration.to_be_bytes(),
            &zeros(16),
            &matrix,
            &(width << 16).to_be_bytes(),
            &(height << 16).to_be_bytes(),
        ],
    )?;
    let mdhd = full(
        b"mdhd",
        0,
        &[
            &zeros(8),
            &TIMESCALE.to_be_bytes(),
            &duration.to_be_bytes(),
            &0x55C4u16.to_be_bytes(),
            &zeros(2),
        ],
    )?;
    let hdlr = full(b"hdlr", 0, &[&zeros(4), b"vide", &zeros(12), &[0]])?;
    let vmhd = full(b"vmhd", 1, &[&zeros(8)])?;
    let dinf = boxed(
        b"dinf",
        &[&full(
            b"dref",
            0,
            &[&1u32.to_be_bytes(), &full(b"url ", 1, &[])?],
        )?],
    )?;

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
    // Durations, run-length coded.
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for s in samples {
        match runs.last_mut() {
            Some((n, d)) if *d == s.duration => *n = n.saturating_add(1),
            _ => runs.push((1, s.duration)),
        }
    }
    let stts_body: Vec<u8> = runs
        .iter()
        .flat_map(|(n, d)| [n.to_be_bytes(), d.to_be_bytes()])
        .flatten()
        .collect();
    let stts = full(
        b"stts",
        0,
        &[
            &u32::try_from(runs.len())
                .map_err(|_| VideoError::TooLarge)?
                .to_be_bytes(),
            &stts_body,
        ],
    )?;
    let keys: Vec<u32> = (1u32..)
        .zip(samples)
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
    let stsc = full(
        b"stsc",
        0,
        &[
            &1u32.to_be_bytes(),
            &1u32.to_be_bytes(),
            &count.to_be_bytes(),
            &1u32.to_be_bytes(),
        ],
    )?;
    let size_body: Vec<u8> = sizes.iter().flat_map(|n| n.to_be_bytes()).collect();
    let stsz = full(b"stsz", 0, &[&zeros(4), &count.to_be_bytes(), &size_body])?;
    let stco = full(b"stco", 0, &[&1u32.to_be_bytes(), &offset.to_be_bytes()])?;
    let stbl = boxed(b"stbl", &[&stsd, &stts, &stss, &stsc, &stsz, &stco])?;

    let minf = boxed(b"minf", &[&vmhd, &dinf, &stbl])?;
    let mdia = boxed(b"mdia", &[&mdhd, &hdlr, &minf])?;
    let trak = boxed(b"trak", &[&tkhd, &mdia])?;
    boxed(b"moov", &[&mvhd, &trak])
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
        let file = write(64, 48, 5, &[0x81, 0x1F, 0x0C, 0x00], &samples).unwrap();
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
            write(64, 48, 5, &[0x81, 0, 0x0C, 0], std::slice::from_ref(&unit)),
            Err(VideoError::Encoder)
        );
        let bare = Sample {
            data: vec![0x32, 0x01, 0x09],
            key: true,
            duration: 3000,
        };
        assert_eq!(
            write(64, 48, 5, &[0x81, 0, 0x0C, 0], &[bare]),
            Err(VideoError::Encoder)
        );
        assert_eq!(
            write(64, 48, 5, &[0x81, 0, 0x0C, 0], &[]),
            Err(VideoError::Empty)
        );
    }
}
