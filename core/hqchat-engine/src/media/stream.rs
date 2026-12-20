//! Streaming a video: its blob fetched in ranges, every segment
//! authenticated as it arrives, so playback starts before the whole file is
//! here.
//!
//! The app names byte ranges of the file, which the sandbox read from the
//! file's index; the engine fetches the sealed segments that cover them:
//! the header and first segments first, then what the app waits for, then
//! the rest in order. Each segment is opened under the file's secret before
//! the app can read a byte of it ([`Core::media_parts`]). Once all are
//! here, the whole blob is checked as a download is (length, hash, padding),
//! kept, and deleted from the server, as if it had been fetched at once.
//!
//! Only sealed segments and the opener are held in memory, at most
//! [`MAX_STREAMS`] videos; locking drops them.

use core::fmt;

use hqchat_protocol::PeerId;
use hqchat_protocol::media::{HEADER_BYTES, MediaKind, Opener, SEGMENT_BYTES, TAG_BYTES};
use zeroize::Zeroizing;

use super::ceiling;
use crate::core::Core;
use crate::effect::Effect;
use crate::types::{CoreError, MediaFailure};

/// Segments one request fetches: 1 MiB.
const SEGMENTS_PER_REQUEST: u32 = 16;
/// Videos streamed at once; another one drops the oldest.
pub(crate) const MAX_STREAMS: usize = 2;
/// The content length at the front of a blob's stream.
const LENGTH_BYTES: u64 = 8;

/// A video's length and its parts at their offsets, opened.
pub(crate) type Parts = (u64, Vec<(u64, Zeroizing<Vec<u8>>)>);

/// A video on its way in.
pub(crate) struct Stream {
    peer: PeerId,
    msg_id: String,
    url: String,
    blob_len: u64,
    opener: Option<Opener>,
    header: Vec<u8>,
    content_len: Option<u64>,
    /// Each segment once it authenticated, still sealed.
    sealed: Vec<Option<Vec<u8>>>,
    /// The app's tickets and the content ranges each waits for.
    waiting: Vec<(u64, Vec<(u64, u64)>)>,
    in_flight: bool,
}

impl fmt::Debug for Stream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Stream")
            .field("msg_id", &self.msg_id)
            .field("segments", &self.sealed.len())
            .field("in_flight", &self.in_flight)
            .finish_non_exhaustive()
    }
}

/// One ranged request: which stream, which segments, whether it carries
/// the header.
#[derive(Debug)]
pub(crate) struct RangeJob {
    peer: PeerId,
    msg_id: String,
    start: u64,
    len: u64,
    first: u32,
    count: u32,
    header: bool,
}

/// The segments holding content bytes `start..start + len` of a file of
/// `content_len` bytes.
fn segments_of(
    content_len: u64,
    (start, len): (u64, u64),
) -> Option<core::ops::RangeInclusive<u32>> {
    let end = start.saturating_add(len).min(content_len);
    if start >= end {
        return None;
    }
    let segment = u64::try_from(SEGMENT_BYTES).ok()?;
    let first = LENGTH_BYTES.checked_add(start)?.checked_div(segment)?;
    let last = LENGTH_BYTES
        .checked_add(end)?
        .checked_sub(1)?
        .checked_div(segment)?;
    Some(u32::try_from(first).ok()?..=u32::try_from(last).ok()?)
}

/// `ranges` clipped to the file, sorted, and merged where they touch.
fn merged(content_len: u64, ranges: &[(u64, u64)]) -> Vec<(u64, u64)> {
    let mut spans: Vec<(u64, u64)> = ranges
        .iter()
        .map(|&(start, len)| (start, start.saturating_add(len).min(content_len)))
        .filter(|(start, end)| start < end)
        .collect();
    spans.sort_unstable();
    let mut out: Vec<(u64, u64)> = Vec::with_capacity(spans.len());
    for (start, end) in spans {
        match out.last_mut() {
            Some((_, last)) if start <= *last => *last = (*last).max(end),
            _ => out.push((start, end)),
        }
    }
    out
}

impl Core {
    /// Asks for content bytes of a video, as `(start, len)` ranges: the
    /// segments covering them are fetched, then `MediaRangesReady` with
    /// `ticket` says [`Core::media_parts`] can read them. A file already on
    /// this device is ready at once. `MediaFailed` ends the stream.
    pub fn stream_media(
        &mut self,
        peer: &PeerId,
        msg_id: &str,
        ticket: u64,
        ranges: &[(u64, u64)],
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(peer, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        if pointer.kind != MediaKind::Video {
            return Err(CoreError::State("only a video streams".into()));
        }
        if !self.may_take(peer, &m, pointer.kind) {
            return Err(CoreError::State(
                "this type of media is not allowed from them".into(),
            ));
        }
        let most_segments = ceiling(pointer.kind)
            .checked_div(u64::try_from(SEGMENT_BYTES).unwrap_or(u64::MAX))
            .unwrap_or(0)
            .saturating_add(1);
        if pointer.blob.blob_len > ceiling(pointer.kind)
            || u64::from(pointer.blob.segments) > most_segments
        {
            return Err(CoreError::State(
                "the file is larger than this type allows".into(),
            ));
        }
        let ready = Effect::MediaRangesReady {
            peer: peer.to_string(),
            msg_id: msg_id.to_owned(),
            ticket,
        };
        if self.store.get(self.media_slot(peer, msg_id)?).is_some() {
            self.emit(ready);
            return Ok(());
        }
        if pointer.blob_id == [0; 32] {
            return Err(CoreError::State("a file not uploaded yet".into()));
        }
        let url = format!("{}/{}", self.media_base()?, hex::encode(pointer.blob_id));
        let index = match self.stream_index(peer, msg_id) {
            Some(index) => index,
            None => {
                if self.media.streams.len() >= MAX_STREAMS {
                    self.drop_stream(0, MediaFailure::Network);
                }
                let segments = usize::try_from(pointer.blob.segments)
                    .map_err(|_| CoreError::State("too many segments".into()))?;
                self.media.streams.push(Stream {
                    peer: peer.clone(),
                    msg_id: msg_id.to_owned(),
                    url,
                    blob_len: pointer.blob.blob_len,
                    opener: None,
                    header: Vec::new(),
                    content_len: None,
                    sealed: vec![None; segments],
                    waiting: Vec::new(),
                    in_flight: false,
                });
                self.media.streams.len().saturating_sub(1)
            }
        };
        if let Some(stream) = self.media.streams.get_mut(index) {
            stream.waiting.push((ticket, ranges.to_vec()));
        }
        self.settle(index);
        Ok(())
    }

    /// Content bytes of a video, for the sandbox: the file's length and the
    /// parts covering `ranges`, merged where they touch, each opened from a
    /// segment that authenticated. From the blob kept on this device, or
    /// from what its stream has fetched so far; an error if a range is not
    /// here yet.
    pub fn media_parts(
        &self,
        peer: &PeerId,
        msg_id: &str,
        ranges: &[(u64, u64)],
    ) -> Result<Parts, CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(peer, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        if !self.may_open(peer, &m, pointer.kind) {
            return Err(CoreError::State(
                "this type of media is not allowed from them".into(),
            ));
        }
        let not_here = || CoreError::State("that part of the file is not here yet".into());
        let kept = self.store.get(self.media_slot(peer, msg_id)?);
        let stream = self
            .stream_index(peer, msg_id)
            .and_then(|i| self.media.streams.get(i));
        let opener = match (&kept, stream) {
            (Some(blob), _) => Opener::new(blob, &pointer.secret).map_err(super::protocol)?,
            (None, Some(s)) => Opener::new(&s.header, &pointer.secret).map_err(super::protocol)?,
            (None, None) => return Err(not_here()),
        };
        let segment = |index: u32| -> Result<Zeroizing<Vec<u8>>, CoreError> {
            let sealed: &[u8] = match (&kept, stream) {
                (Some(blob), _) => {
                    let (start, len) = opener
                        .sealed_segment_range(index)
                        .map_err(super::protocol)?;
                    let start = usize::try_from(start).map_err(|_| not_here())?;
                    let end = start.checked_add(len).ok_or_else(not_here)?;
                    blob.get(start..end).ok_or_else(not_here)?
                }
                (None, Some(s)) => s
                    .sealed
                    .get(usize::try_from(index).map_err(|_| not_here())?)
                    .and_then(Option::as_deref)
                    .ok_or_else(not_here)?,
                (None, None) => return Err(not_here()),
            };
            opener.open_segment(index, sealed).map_err(super::protocol)
        };
        let first = segment(0)?;
        let length: &[u8; 8] = first
            .get(..8)
            .and_then(|b| b.try_into().ok())
            .ok_or_else(not_here)?;
        let content_len = u64::from_be_bytes(*length);
        let segment_bytes = u64::try_from(SEGMENT_BYTES).map_err(|_| not_here())?;
        let mut parts = Vec::new();
        for (start, end) in merged(content_len, ranges) {
            let mut bytes = Zeroizing::new(Vec::new());
            let span = segments_of(content_len, (start, end.saturating_sub(start)))
                .ok_or_else(not_here)?;
            for index in span {
                let plain = if index == 0 {
                    first.clone()
                } else {
                    segment(index)?
                };
                // Stream offsets of this segment, and of the range.
                let at = u64::from(index).saturating_mul(segment_bytes);
                let from = LENGTH_BYTES
                    .saturating_add(start)
                    .max(at)
                    .saturating_sub(at);
                let to = LENGTH_BYTES
                    .saturating_add(end)
                    .min(at.saturating_add(u64::try_from(plain.len()).unwrap_or(0)))
                    .saturating_sub(at);
                let from = usize::try_from(from).map_err(|_| not_here())?;
                let to = usize::try_from(to).map_err(|_| not_here())?;
                bytes.extend_from_slice(plain.get(from..to).ok_or_else(not_here)?);
            }
            if u64::try_from(bytes.len()).ok() != Some(end.saturating_sub(start)) {
                return Err(not_here());
            }
            parts.push((start, bytes));
        }
        Ok((content_len, parts))
    }

    /// Drops every stream, as the profile locks: the openers hold keys.
    pub(crate) fn drop_streams(&mut self) {
        self.media.streams.clear();
        self.media.ranged.clear();
    }

    fn stream_index(&self, peer: &PeerId, msg_id: &str) -> Option<usize> {
        self.media
            .streams
            .iter()
            .position(|s| &s.peer == peer && s.msg_id == msg_id)
    }

    /// Ends a stream with `MediaFailed`.
    fn drop_stream(&mut self, index: usize, reason: MediaFailure) {
        if index >= self.media.streams.len() {
            return;
        }
        let stream = self.media.streams.remove(index);
        self.media
            .ranged
            .retain(|_, job| !(job.peer == stream.peer && job.msg_id == stream.msg_id));
        self.emit(Effect::MediaFailed {
            peer: stream.peer.to_string(),
            msg_id: stream.msg_id,
            reason,
        });
    }

    /// Answers the tickets whose segments are all here, keeps the file
    /// once every segment is, or fetches the next segments.
    fn settle(&mut self, index: usize) {
        let Some(stream) = self.media.streams.get_mut(index) else {
            return;
        };
        if stream.opener.is_some() && stream.sealed.iter().all(Option::is_some) {
            let stream = self.media.streams.remove(index);
            let mut blob = stream.header;
            for sealed in stream.sealed.into_iter().flatten() {
                blob.extend_from_slice(&sealed);
            }
            let (peer, msg_id) = (stream.peer, stream.msg_id);
            self.keep_download(peer.clone(), msg_id.clone(), &blob);
            let kept = self
                .media_slot(&peer, &msg_id)
                .is_ok_and(|slot| self.store.get(slot).is_some());
            if kept {
                for (ticket, _) in stream.waiting {
                    self.emit(Effect::MediaRangesReady {
                        peer: peer.to_string(),
                        msg_id: msg_id.clone(),
                        ticket,
                    });
                }
            }
            return;
        }
        if let Some(content_len) = stream.content_len {
            let sealed = &stream.sealed;
            let here = |ranges: &[(u64, u64)]| {
                ranges.iter().all(|&r| {
                    segments_of(content_len, r).is_none_or(|mut span| {
                        span.all(|i| {
                            usize::try_from(i)
                                .ok()
                                .and_then(|i| sealed.get(i))
                                .is_some_and(Option::is_some)
                        })
                    })
                })
            };
            let (done, waiting): (Vec<_>, Vec<_>) = stream
                .waiting
                .drain(..)
                .partition(|(_, ranges)| here(ranges));
            stream.waiting = waiting;
            let (peer, msg_id) = (stream.peer.to_string(), stream.msg_id.clone());
            for (ticket, _) in done {
                self.emit(Effect::MediaRangesReady {
                    peer: peer.clone(),
                    msg_id: msg_id.clone(),
                    ticket,
                });
            }
        }
        self.pump(index);
    }

    /// Fetches the next segments: the header and first segments, then the
    /// first missing one a ticket waits for, then the first missing one.
    fn pump(&mut self, index: usize) {
        let sealed_bytes = SEGMENT_BYTES.saturating_add(TAG_BYTES);
        let Some(stream) = self.media.streams.get_mut(index) else {
            return;
        };
        if stream.in_flight {
            return;
        }
        let segments = u32::try_from(stream.sealed.len()).unwrap_or(u32::MAX);
        let missing = |i: &u32| {
            usize::try_from(*i)
                .ok()
                .and_then(|i| stream.sealed.get(i))
                .is_some_and(Option::is_none)
        };
        let (start, len, first, count, header) = match &stream.opener {
            None => {
                let count = SEGMENTS_PER_REQUEST.min(segments);
                let len = if count == segments {
                    stream.blob_len
                } else {
                    let body = usize::try_from(count)
                        .ok()
                        .and_then(|n| n.checked_mul(sealed_bytes))
                        .and_then(|n| n.checked_add(HEADER_BYTES));
                    let Some(body) = body.and_then(|n| u64::try_from(n).ok()) else {
                        return;
                    };
                    body
                };
                (0, len, 0, count, true)
            }
            Some(opener) => {
                let wanted = stream.content_len.and_then(|content_len| {
                    stream
                        .waiting
                        .iter()
                        .flat_map(|(_, ranges)| ranges.iter())
                        .filter_map(|&r| segments_of(content_len, r))
                        .flatten()
                        .filter(missing)
                        .min()
                });
                let Some(first) = wanted.or_else(|| (0..segments).find(missing)) else {
                    return;
                };
                let count = (first..segments)
                    .take(usize::try_from(SEGMENTS_PER_REQUEST).unwrap_or(1))
                    .take_while(missing)
                    .count();
                let count = u32::try_from(count).unwrap_or(1);
                let last = first.saturating_add(count).saturating_sub(1);
                let (Ok((start, _)), Ok((last_start, last_len))) = (
                    opener.sealed_segment_range(first),
                    opener.sealed_segment_range(last),
                ) else {
                    return;
                };
                let end = last_start.saturating_add(u64::try_from(last_len).unwrap_or(0));
                (start, end.saturating_sub(start), first, count, false)
            }
        };
        stream.in_flight = true;
        let url = stream.url.clone();
        let max_bytes = stream.blob_len;
        let job = RangeJob {
            peer: stream.peer.clone(),
            msg_id: stream.msg_id.clone(),
            start,
            len,
            first,
            count,
            header,
        };
        let id = self.next_media_job();
        self.media.ranged.insert(id, job);
        self.emit(Effect::DownloadRange {
            job: id,
            url,
            start,
            len,
            max_bytes,
        });
    }

    /// A ranged answer: 206 with exactly the bytes asked for, each segment
    /// opened before it is kept; or 200 with the whole blob, from a server
    /// that ignored the range, checked and kept as a download is.
    pub(super) fn on_range(&mut self, job: u64, status: u16, body: &[u8]) {
        let Some(job) = self.media.ranged.remove(&job) else {
            return;
        };
        let Some(index) = self.stream_index(&job.peer, &job.msg_id) else {
            return;
        };
        if let Some(stream) = self.media.streams.get_mut(index) {
            stream.in_flight = false;
        }
        let Ok((_, m)) = self.media_message(&job.peer, &job.msg_id) else {
            return self.drop_stream(index, MediaFailure::Gone);
        };
        let Some(pointer) = m.pointer() else {
            return self.drop_stream(index, MediaFailure::Gone);
        };
        // Revoked, blocked or vanished while it streamed: not kept.
        if !self.may_take(&job.peer, &m, pointer.kind) {
            if index < self.media.streams.len() {
                self.media.streams.remove(index);
            }
            return;
        }
        let blob_len = pointer.blob.blob_len;
        match status {
            206 => {}
            200 if u64::try_from(body.len()).ok() == Some(blob_len) => {
                let stream = self.media.streams.remove(index);
                self.media
                    .ranged
                    .retain(|_, j| !(j.peer == stream.peer && j.msg_id == stream.msg_id));
                let (peer, msg_id) = (stream.peer, stream.msg_id);
                self.keep_download(peer.clone(), msg_id.clone(), body);
                let kept = self
                    .media_slot(&peer, &msg_id)
                    .is_ok_and(|slot| self.store.get(slot).is_some());
                if kept {
                    for (ticket, _) in stream.waiting {
                        self.emit(Effect::MediaRangesReady {
                            peer: peer.to_string(),
                            msg_id: msg_id.clone(),
                            ticket,
                        });
                    }
                }
                return;
            }
            404 => return self.drop_stream(index, MediaFailure::Gone),
            _ => return self.drop_stream(index, MediaFailure::Network),
        }
        if u64::try_from(body.len()).ok() != Some(job.len) {
            return self.drop_stream(index, MediaFailure::Corrupt);
        }
        if self
            .take_segments(index, &job, body, &pointer.secret, &pointer.blob)
            .is_err()
        {
            return self.drop_stream(index, MediaFailure::Corrupt);
        }
        self.settle(index);
    }

    /// Opens and keeps the segments of a ranged answer: refused whole if
    /// the header does not commit to the secret or match the pointer, or a
    /// segment does not authenticate.
    fn take_segments(
        &mut self,
        index: usize,
        job: &RangeJob,
        body: &[u8],
        secret: &hqchat_protocol::media::FileSecret,
        blob: &hqchat_protocol::media::BlobRef,
    ) -> Result<(), ()> {
        let stream = self.media.streams.get_mut(index).ok_or(())?;
        if job.header {
            let header = body.get(..HEADER_BYTES).ok_or(())?;
            let opener = Opener::new(header, secret).map_err(|_| ())?;
            if opener.blob_len().ok() != Some(blob.blob_len) || opener.segments() != blob.segments {
                return Err(());
            }
            stream.header = header.to_vec();
            stream.opener = Some(opener);
        }
        let opener = stream.opener.as_ref().ok_or(())?;
        for segment in job.first..job.first.saturating_add(job.count) {
            let (start, len) = opener.sealed_segment_range(segment).map_err(|_| ())?;
            let from = usize::try_from(start.checked_sub(job.start).ok_or(())?).map_err(|_| ())?;
            let to = from.checked_add(len).ok_or(())?;
            let sealed = body.get(from..to).ok_or(())?;
            let plain = opener.open_segment(segment, sealed).map_err(|_| ())?;
            if segment == 0 {
                let length: &[u8; 8] = plain.get(..8).and_then(|b| b.try_into().ok()).ok_or(())?;
                let content_len = u64::from_be_bytes(*length);
                if content_len > blob.blob_len {
                    return Err(());
                }
                stream.content_len = Some(content_len);
            }
            let slot = stream
                .sealed
                .get_mut(usize::try_from(segment).map_err(|_| ())?)
                .ok_or(())?;
            *slot = Some(sealed.to_vec());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_ranges_map_to_the_segments_that_hold_them() {
        let seg = SEGMENT_BYTES as u64;
        assert_eq!(segments_of(10 * seg, (0, 1)), Some(0..=0));
        assert_eq!(
            segments_of(10 * seg, (seg - 8, 1)),
            Some(1..=1),
            "past the length prefix"
        );
        assert_eq!(segments_of(10 * seg, (seg - 9, 2)), Some(0..=1));
        assert_eq!(
            segments_of(10 * seg, (0, 100 * seg)),
            Some(0..=10),
            "clipped to the file"
        );
        assert_eq!(segments_of(100, (100, 5)), None);
        assert_eq!(segments_of(100, (5, 0)), None);
    }

    #[test]
    fn ranges_are_clipped_sorted_and_merged() {
        assert_eq!(
            merged(100, &[(50, 10), (0, 10), (10, 5), (55, 100)]),
            [(0, 15), (50, 100)]
        );
        assert_eq!(merged(100, &[(200, 5), (3, 0)]), []);
    }
}
