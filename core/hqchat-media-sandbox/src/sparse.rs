//! A file the app holds only parts of.
//!
//! A video streams: the app downloads its head (`ftyp` and `moov`) first,
//! then only the byte ranges a job needs. Every video job takes its file in
//! this form:
//!
//! ```text
//! sparse = total u64 ‖ count u32 ‖ count × (offset u64 ‖ len u32 ‖ bytes)
//! ```
//!
//! Integers are big-endian. Parts are in order, non-empty, inside `total`,
//! with a gap between each two: adjacent ranges travel as one part. A job
//! that needs bytes no part holds fails as corrupt, since the app asked for
//! the wrong ranges; it never reads the hole as zeros.

use crate::frame::JobError;

/// The longest file a video job accepts: the engine's ceiling for a video
/// blob.
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// The most parts one input may carry: a keyframe range for every keyframe
/// of the longest video, and room to spare.
pub const MAX_PARTS: u32 = 16_384;

/// The parts of a file, borrowed from the job's input.
pub struct Sparse<'a> {
    total: u64,
    parts: Vec<(u64, &'a [u8])>,
}

impl<'a> Sparse<'a> {
    /// Reads `input`; refused unless every part is in order, inside the
    /// file, apart from the next, and the input ends with the last one.
    pub fn read(input: &'a [u8]) -> Result<Self, JobError> {
        let (total, rest) = input.split_first_chunk::<8>().ok_or(JobError::BadRequest)?;
        let total = u64::from_be_bytes(*total);
        if total > MAX_FILE_BYTES {
            return Err(JobError::TooLarge);
        }
        let (count, mut rest) = rest.split_first_chunk::<4>().ok_or(JobError::BadRequest)?;
        let count = u32::from_be_bytes(*count);
        if count > MAX_PARTS {
            return Err(JobError::TooLarge);
        }
        let mut parts = Vec::new();
        parts
            .try_reserve_exact(usize::try_from(count).map_err(|_| JobError::TooLarge)?)
            .map_err(|_| JobError::TooLarge)?;
        let mut previous_end = None;
        for _ in 0..count {
            let (offset, after) = rest.split_first_chunk::<8>().ok_or(JobError::BadRequest)?;
            let (len, after) = after.split_first_chunk::<4>().ok_or(JobError::BadRequest)?;
            let offset = u64::from_be_bytes(*offset);
            let len = u32::from_be_bytes(*len);
            let (bytes, after) = after
                .split_at_checked(usize::try_from(len).map_err(|_| JobError::BadRequest)?)
                .ok_or(JobError::BadRequest)?;
            let end = offset
                .checked_add(u64::from(len))
                .ok_or(JobError::BadRequest)?;
            let apart = previous_end.is_none_or(|previous| offset > previous);
            if len == 0 || end > total || !apart {
                return Err(JobError::BadRequest);
            }
            previous_end = Some(end);
            parts.push((offset, bytes));
            rest = after;
        }
        if !rest.is_empty() {
            return Err(JobError::BadRequest);
        }
        Ok(Self { total, parts })
    }

    /// The whole file's length.
    pub fn total(&self) -> u64 {
        self.total
    }

    /// Bytes `start..end` of the file, if one part holds all of them.
    pub fn get(&self, start: u64, end: u64) -> Option<&'a [u8]> {
        if start >= end {
            return None;
        }
        let index = self
            .parts
            .partition_point(|(offset, _)| *offset <= start)
            .checked_sub(1)?;
        let (offset, bytes) = self.parts.get(index)?;
        let from = usize::try_from(start.checked_sub(*offset)?).ok()?;
        let to = usize::try_from(end.checked_sub(*offset)?).ok()?;
        bytes.get(from..to)
    }

    /// The part the file starts with, or nothing.
    pub fn head(&self) -> &'a [u8] {
        match self.parts.first() {
            Some((0, bytes)) => bytes,
            _ => &[],
        }
    }
}

/// `parts` of a `total`-byte file as a job input. The parts are written as
/// given: [`Sparse::read`] is what checks them.
pub fn encode(total: u64, parts: &[(u64, &[u8])]) -> Vec<u8> {
    let len = parts.iter().fold(12usize, |n, (_, bytes)| {
        n.saturating_add(12).saturating_add(bytes.len())
    });
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(&total.to_be_bytes());
    let count = u32::try_from(parts.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&count.to_be_bytes());
    for (offset, bytes) in parts {
        out.extend_from_slice(&offset.to_be_bytes());
        let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(bytes);
    }
    out
}

/// A whole file as a job input: one part, from its first byte to its last.
pub fn whole(file: &[u8]) -> Vec<u8> {
    let total = u64::try_from(file.len()).unwrap_or(u64::MAX);
    if file.is_empty() {
        return encode(0, &[]);
    }
    encode(total, &[(0, file)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parts_are_read_back_where_they_sit_in_the_file() {
        let input = encode(100, &[(0, b"head"), (40, b"middle"), (98, b"!!")]);
        let file = Sparse::read(&input).unwrap();
        assert_eq!(file.total(), 100);
        assert_eq!(file.head(), b"head");
        assert_eq!(file.get(0, 4), Some(&b"head"[..]));
        assert_eq!(file.get(42, 45), Some(&b"ddl"[..]));
        assert_eq!(file.get(98, 100), Some(&b"!!"[..]));
        assert_eq!(file.get(3, 5), None, "runs off a part into a hole");
        assert_eq!(file.get(10, 20), None, "a hole");
        assert_eq!(file.get(44, 44), None, "empty");
        assert_eq!(file.get(100, 101), None, "past the end");
    }

    #[test]
    fn a_file_without_its_start_has_no_head() {
        let input = encode(10, &[(4, b"xy")]);
        assert_eq!(Sparse::read(&input).unwrap().head(), b"");
        assert_eq!(Sparse::read(&whole(b"")).unwrap().total(), 0);
    }

    #[test]
    fn badly_formed_inputs_are_refused() {
        let bad = |input: Vec<u8>| Sparse::read(&input).err();
        assert_eq!(
            bad(encode(10, &[(4, b"xy"), (2, b"ab")])),
            Some(JobError::BadRequest)
        );
        assert_eq!(
            bad(encode(10, &[(2, b"ab"), (4, b"xy")])),
            Some(JobError::BadRequest),
            "adjacent"
        );
        assert_eq!(
            bad(encode(10, &[(2, b"ab"), (3, b"xy")])),
            Some(JobError::BadRequest),
            "overlapping"
        );
        assert_eq!(
            bad(encode(10, &[(9, b"ab")])),
            Some(JobError::BadRequest),
            "past the end"
        );
        assert_eq!(
            bad(encode(10, &[(2, b"")])),
            Some(JobError::BadRequest),
            "empty"
        );
        assert_eq!(
            bad(encode(MAX_FILE_BYTES + 1, &[])),
            Some(JobError::TooLarge)
        );
        let mut trailing = whole(b"abc");
        trailing.push(0);
        assert_eq!(bad(trailing), Some(JobError::BadRequest));
        let mut short = whole(b"abc");
        short.pop();
        assert_eq!(bad(short), Some(JobError::BadRequest));
        let mut many = 10u64.to_be_bytes().to_vec();
        many.extend_from_slice(&(MAX_PARTS + 1).to_be_bytes());
        assert_eq!(bad(many), Some(JobError::TooLarge));
    }
}
