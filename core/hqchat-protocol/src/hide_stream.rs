//! The byte stream of hqh/1 (docs/architecture/hide-transport.md, "The
//! stream"): what turns bodies that arrive in any order, or not at all,
//! back into the one ordered MQTT connection.
//!
//! Each direction is a byte stream numbered from 0. A [`Stream`] is one end
//! of both: what it sends and what it receives.
//!
//! - **Receiving.** Bytes are delivered in order. Bytes ahead of the ones
//!   before them are held, a window past what has been delivered at most.
//! - **Sending.** Every byte is kept until an acknowledgement covers it,
//!   and none is sent further than a window past the last acknowledgement.
//! - **Loss.** Neither side resends on a timer. The client knows when a
//!   request failed: it puts that request's bytes back at the front of its
//!   queue and reports the request, and the gateway does the same with the
//!   bytes of that request's answer. A report rides a request, so it is
//!   repeated until a request that carries it arrives.
//! - **A report can outrun its request.** The request the client gave up
//!   on may reach the gateway after the report, or be waiting for its
//!   answer when the report comes. Stream bytes in that answer would be
//!   lost with nobody left to say so. So a reported request is never
//!   opened afterwards, and an answer still owed to one carries no stream
//!   bytes.
//!
//! A body's size is given, never chosen here: [`Stream::request`] and
//! [`Stream::answer`] fill the room with what there is to say, in a fixed
//! order, and [`hide::Session::seal`] fills the rest.
//!
//! Pure: no clock, no I/O. Which requests failed, how many are in flight
//! and how large a body is are the caller's to know.

use std::collections::{BTreeMap, VecDeque};
use std::ops::Bound;

use crate::hide::{DATA_HEADER_LEN, MAX_DATA, MIN_CHUNK_LEN, Record, Sealed, Session};
use crate::{Entropy, Error};

/// The window to begin with: how far ahead of the last acknowledgement a
/// sender goes, and how far ahead of what it delivered a receiver holds.
pub const WINDOW: usize = 256 * 1024;
/// How many pieces a receiver holds out of order. An honest sender leaves
/// one piece a body, and at most 16 requests are in flight.
pub const MAX_HELD_PIECES: usize = 64;
/// How many requests or answers a sender remembers the bytes of. One more
/// and the oldest is sent again, as if reported lost: bytes that arrive
/// twice are dropped by their offset, bytes forgotten would never arrive.
pub const MAX_CARRIERS: usize = 64;

/// How many `data` records one body carries. A sender writes no more, and
/// a body with more is a peer that breaks the protocol: each record is work
/// for the receiver, and an honest body has a few.
pub const MAX_DATA_RECORDS: usize = 64;

/// How many requests a session holds in flight. The client makes none past
/// it. The gateway answers a further one as an unknown path, before it
/// opens it: see [`Stream::in_flight`].
pub const MAX_IN_FLIGHT: usize = 16;

const ACK_LEN: usize = 9;
const ANSWER_LEN: usize = 6;
const CLOSE_LEN: usize = 2;
const LOST_LEN: usize = 9;

/// Which end of the session a stream is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// The app: makes requests, knows which failed.
    Client,
    /// The gateway: answers.
    Gateway,
}

/// What a body said besides stream bytes and acknowledgements.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Heard {
    /// Gateway only: the size of the answer the request wants, and how many
    /// seconds the answer may be held.
    pub answer: Option<(u32, u8)>,
    /// The peer ended the session, and why.
    pub close: Option<u8>,
}

/// A count of bytes as a stream offset.
fn offset_of(n: usize) -> u64 {
    u64::try_from(n).unwrap_or(u64::MAX)
}

/// A difference of stream offsets as a count of bytes.
fn count_of(n: u64) -> usize {
    usize::try_from(n).unwrap_or(usize::MAX)
}

/// Stream bytes `[start, end)`.
type Span = (u64, u64);

// ── Receiving ───────────────────────────────────────────────────────────────

struct Inbox {
    /// Every byte below this has been delivered.
    delivered: u64,
    window: u64,
    /// Pieces ahead of `delivered`, by offset: apart, and not touching.
    held: BTreeMap<u64, Vec<u8>>,
    /// Delivered and not taken yet.
    ready: Vec<u8>,
}

impl Inbox {
    /// Takes in the bytes of one `data` record. What it costs follows the
    /// record and the pieces it joins, never the size of a piece it only
    /// lands in or adds to.
    fn on_data(&mut self, offset: u64, bytes: &[u8]) -> Result<(), Error> {
        let end = offset
            .checked_add(offset_of(bytes.len()))
            .ok_or(Error::Malformed("stream bytes past the end of the stream"))?;
        // Only what is not delivered yet and inside the window is kept.
        let start = offset.max(self.delivered);
        let end = end.min(self.delivered.saturating_add(self.window));
        if start >= end {
            return Ok(());
        }
        // The record's bytes from stream offset `from` on, up to `end`.
        let from = |from: u64| {
            let skip = count_of(from.saturating_sub(offset));
            let take = count_of(end.saturating_sub(from));
            bytes
                .get(skip..skip.saturating_add(take))
                .unwrap_or_default()
        };

        // A held piece that begins at or before this record and reaches it:
        // its bytes stay, and the record adds what lies past its end.
        let mut at = start;
        let mut joined = false;
        if let Some((&before, held)) = self.held.range_mut(..=start).next_back() {
            let before_end = before.saturating_add(offset_of(held.len()));
            if before_end >= end {
                // Every byte of the record is held already.
                return Ok(());
            }
            if before_end >= start {
                held.extend_from_slice(from(before_end));
                at = before;
                joined = true;
            }
        }
        if !joined {
            self.held.insert(start, from(start).to_vec());
        }
        // Held pieces that begin inside the piece the record is now part
        // of, or right at its end, become part of it too.
        loop {
            let piece_end = self
                .held
                .get(&at)
                .map_or(at, |piece| at.saturating_add(offset_of(piece.len())));
            let later = (Bound::Excluded(at), Bound::Included(piece_end));
            let Some((&inside, _)) = self.held.range(later).next() else {
                break;
            };
            let next = self.held.remove(&inside).unwrap_or_default();
            if let Some(piece) = self.held.get_mut(&at) {
                // Held bytes stay where the two overlap; the rest is appended.
                let begins = count_of(inside.saturating_sub(at));
                for (slot, byte) in piece.iter_mut().skip(begins).zip(&next) {
                    *slot = *byte;
                }
                let covered = piece.len().saturating_sub(begins);
                piece.extend(next.iter().skip(covered));
            }
        }
        // Pieces neither overlap nor touch, so at most one begins here.
        if let Some(next) = self.held.remove(&self.delivered) {
            self.delivered = self.delivered.saturating_add(offset_of(next.len()));
            self.ready.extend(next);
        }
        if self.held.len() > MAX_HELD_PIECES {
            return Err(Error::Malformed("too many stream pieces out of order"));
        }
        Ok(())
    }
}

// ── Sending ─────────────────────────────────────────────────────────────────

struct Outbox {
    /// The peer has every byte below this.
    acked: u64,
    /// The stream from `acked` on.
    buffer: VecDeque<u8>,
    /// The first byte never handed out.
    next: u64,
    /// Handed out and to be handed out again, the front first.
    again: VecDeque<Span>,
    window: u64,
}

impl Outbox {
    fn end(&self) -> u64 {
        self.acked.saturating_add(offset_of(self.buffer.len()))
    }

    fn copy(&self, (start, end): Span) -> Vec<u8> {
        self.buffer
            .iter()
            .skip(count_of(start.saturating_sub(self.acked)))
            .take(count_of(end.saturating_sub(start)))
            .copied()
            .collect()
    }

    /// Bytes waiting to be handed out: never sent, or to be sent again.
    fn unsent(&self) -> usize {
        let again: u64 = self
            .again
            .iter()
            .map(|(start, end)| end.saturating_sub((*start).max(self.acked)))
            .fold(0, u64::saturating_add);
        count_of(self.end().saturating_sub(self.next).saturating_add(again))
    }

    /// The next piece to send, `max` bytes at most and `max` at least 1:
    /// what is to be sent again first, then what never was, a window past
    /// the last acknowledgement at most.
    fn take(&mut self, max: usize) -> Option<Span> {
        let max = offset_of(max);
        while let Some((start, end)) = self.again.pop_front() {
            let start = start.max(self.acked);
            if start >= end {
                continue;
            }
            let stop = end.min(start.saturating_add(max));
            if stop < end {
                self.again.push_front((stop, end));
            }
            return Some((start, stop));
        }
        let limit = self.acked.saturating_add(self.window);
        let stop = self.end().min(limit).min(self.next.saturating_add(max));
        if stop <= self.next {
            return None;
        }
        let start = self.next;
        self.next = stop;
        Some((start, stop))
    }

    /// Puts spans back at the front of the queue, in their order.
    fn requeue(&mut self, spans: &[Span]) {
        for span in spans.iter().rev() {
            self.again.push_front(*span);
        }
    }

    fn on_ack(&mut self, received: u64) -> Result<(), Error> {
        if received > self.next {
            return Err(Error::Malformed("an acknowledgement for bytes never sent"));
        }
        let covered = count_of(received.saturating_sub(self.acked)).min(self.buffer.len());
        self.buffer.drain(..covered);
        self.acked = self.acked.max(received);
        Ok(())
    }
}

/// What one request, or one answer, took from the stream.
#[derive(Debug)]
struct Carried {
    /// The request's number: its own for the client, the one it answered
    /// for the gateway.
    request: u64,
    spans: Vec<Span>,
    /// Client only: the loss reports the request carried.
    reports: Vec<u64>,
}

/// What one body says besides stream bytes.
struct Body {
    /// The request it is, or answers; nothing names the opening's answer.
    request: Option<u64>,
    /// A request's: the size and hold of its answer.
    answer: Option<(u32, u8)>,
    close: Option<u8>,
    /// Whether it may take bytes from the stream.
    stream: bool,
}

/// One end of a session's two byte streams.
pub struct Stream {
    role: Role,
    inbox: Inbox,
    outbox: Outbox,
    /// The oldest first.
    carried: VecDeque<Carried>,
    /// Client only: requests whose answer never arrived, to report.
    reports: VecDeque<u64>,
    /// The requests in flight: made and not answered or failed for the
    /// client, read and not answered for the gateway, which also keeps
    /// whether the client has reported each lost since.
    owed: VecDeque<(u64, bool)>,
}

/// Counters only: the bytes of the stream are the person's traffic.
impl core::fmt::Debug for Stream {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Stream")
            .field("role", &self.role)
            .field("delivered", &self.inbox.delivered)
            .field("held_pieces", &self.inbox.held.len())
            .field("ready", &self.inbox.ready.len())
            .field("acked", &self.outbox.acked)
            .field("next", &self.outbox.next)
            .field("backlog", &self.outbox.buffer.len())
            .field("again", &self.outbox.again)
            .field("carried", &self.carried)
            .field("reports", &self.reports)
            .field("in_flight", &self.owed)
            .finish()
    }
}

impl Stream {
    /// A stream with nothing sent or received, for one end of a session.
    /// `window` is the transport description's.
    pub fn new(role: Role, window: usize) -> Self {
        let window = offset_of(window);
        Self {
            role,
            inbox: Inbox {
                delivered: 0,
                window,
                held: BTreeMap::new(),
                ready: Vec::new(),
            },
            outbox: Outbox {
                acked: 0,
                buffer: VecDeque::new(),
                next: 0,
                again: VecDeque::new(),
                window,
            },
            carried: VecDeque::new(),
            reports: VecDeque::new(),
            owed: VecDeque::new(),
        }
    }

    /// Queues stream bytes to send.
    pub fn send(&mut self, bytes: &[u8]) {
        self.outbox.buffer.extend(bytes);
    }

    /// Bytes the peer has not acknowledged, sent or not. The gateway stops
    /// reading the broker while this is a window or more.
    pub fn backlog(&self) -> usize {
        self.outbox.buffer.len()
    }

    /// Bytes waiting for a body: never sent, or to be sent again.
    pub fn unsent(&self) -> usize {
        self.outbox.unsent()
    }

    /// How many of the peer's bytes have arrived in order: what an ack says.
    pub fn received(&self) -> u64 {
        self.inbox.delivered
    }

    /// How many requests are in flight: for the client, made and neither
    /// answered nor failed; for the gateway, read and not answered.
    pub fn in_flight(&self) -> usize {
        self.owed.len()
    }

    /// The bytes that arrived in order since the last call.
    pub fn take(&mut self) -> Vec<u8> {
        core::mem::take(&mut self.inbox.ready)
    }

    /// Client: the area of one request, exactly `room` bytes. It says the
    /// acknowledgement, the size and hold of its answer, `close` if the
    /// session ends, the loss reports that fit, then the stream bytes that
    /// fit. The request is named by the number of the sealed chunk.
    pub fn request(
        &mut self,
        session: &mut Session,
        want: u32,
        hold: u8,
        close: Option<u8>,
        room: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<Sealed, Error> {
        if self.role != Role::Client {
            return Err(Error::Invalid("only the client makes requests"));
        }
        if self.owed.len() >= MAX_IN_FLIGHT {
            return Err(Error::Invalid("too many requests in flight"));
        }
        let name = session.next_number();
        let body = Body {
            request: Some(name),
            answer: Some((want, hold)),
            close,
            stream: true,
        };
        let sealed = self.compose(session, body, room, entropy)?;
        self.owed.push_back((sealed.n, false));
        Ok(sealed)
    }

    /// Gateway: the area of the answer to `request`, exactly `room` bytes:
    /// the acknowledgement, `close` if the session ends, then the stream
    /// bytes that fit. `None` is the opening's answer, which nothing names:
    /// if it is lost the client opens another session. The answer to a
    /// request the client already reported lost carries no stream bytes.
    pub fn answer(
        &mut self,
        session: &mut Session,
        request: Option<u64>,
        close: Option<u8>,
        room: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<Sealed, Error> {
        if self.role != Role::Gateway {
            return Err(Error::Invalid("only the gateway answers"));
        }
        // Nobody would report the loss of an answer to a request already
        // given up on, so it takes nothing from the stream.
        let reported = request
            .and_then(|r| self.owed.iter().find(|(n, _)| *n == r))
            .is_some_and(|(_, reported)| *reported);
        let body = Body {
            request,
            answer: None,
            close,
            stream: !reported,
        };
        let sealed = self.compose(session, body, room, entropy)?;
        self.owed.retain(|(n, _)| Some(*n) != request);
        Ok(sealed)
    }

    fn compose(
        &mut self,
        session: &mut Session,
        body: Body,
        room: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<Sealed, Error> {
        let Body {
            request,
            answer,
            close,
            stream,
        } = body;
        let fixed = MIN_CHUNK_LEN
            .saturating_add(ACK_LEN)
            .saturating_add(answer.map_or(0, |_| ANSWER_LEN))
            .saturating_add(close.map_or(0, |_| CLOSE_LEN));
        let mut left = room
            .checked_sub(fixed)
            .ok_or(Error::Invalid("the records do not fit the body"))?;

        let mut reports = Vec::new();
        while left >= LOST_LEN {
            let Some(report) = self.reports.pop_front() else {
                break;
            };
            reports.push(report);
            left = left.saturating_sub(LOST_LEN);
        }
        let mut spans = Vec::new();
        let mut pieces = Vec::new();
        while stream && left > DATA_HEADER_LEN && spans.len() < MAX_DATA_RECORDS {
            let max = left.saturating_sub(DATA_HEADER_LEN).min(MAX_DATA);
            let Some(span) = self.outbox.take(max) else {
                break;
            };
            let piece = self.outbox.copy(span);
            left = left.saturating_sub(DATA_HEADER_LEN.saturating_add(piece.len()));
            spans.push(span);
            pieces.push(piece);
        }

        let mut records = vec![Record::Ack {
            received: self.inbox.delivered,
        }];
        records.extend(answer.map(|(want, hold)| Record::Answer { want, hold }));
        records.extend(close.map(|reason| Record::Close { reason }));
        records.extend(
            reports
                .iter()
                .map(|request| Record::Lost { request: *request }),
        );
        records.extend(
            spans
                .iter()
                .zip(&pieces)
                .map(|((offset, _), bytes)| Record::Data {
                    offset: *offset,
                    bytes,
                }),
        );

        match session.seal(&records, room, entropy) {
            Ok(sealed) => {
                if let Some(request) = request.filter(|_| !(spans.is_empty() && reports.is_empty()))
                {
                    self.remember(Carried {
                        request,
                        spans,
                        reports,
                    });
                }
                Ok(sealed)
            }
            Err(e) => {
                // Nothing left: what was taken goes back where it was.
                self.outbox.requeue(&spans);
                for report in reports.into_iter().rev() {
                    self.reports.push_front(report);
                }
                Err(e)
            }
        }
    }

    fn remember(&mut self, carried: Carried) {
        if self.carried.len() >= MAX_CARRIERS
            && let Some(oldest) = self.carried.pop_front()
        {
            self.put_back(oldest);
        }
        self.carried.push_back(carried);
    }

    /// What a request or an answer took goes to the front of the queues.
    fn put_back(&mut self, carried: Carried) {
        self.outbox.requeue(&carried.spans);
        for report in carried.reports.into_iter().rev() {
            self.reports.push_front(report);
        }
    }

    fn forget(&mut self, request: u64) -> Option<Carried> {
        let at = self.carried.iter().position(|c| c.request == request)?;
        self.carried.remove(at)
    }

    /// Client: `request` failed. The platform reported an error, the answer
    /// was not a 200, none of its chunks opened, or it did not come by its
    /// deadline. The bytes and reports the request carried go back to the
    /// front, and the request is reported, so the gateway sends again what
    /// its answer carried. A request that is not in flight, because it
    /// was never made or its end is already known, changes nothing: only a
    /// request this stream made is ever reported.
    pub fn lost(&mut self, request: u64) {
        if !self.owed.iter().any(|(n, _)| *n == request) {
            return;
        }
        self.dropped(request);
        if let Some(carried) = self.forget(request) {
            self.put_back(carried);
        }
        self.reports.push_back(request);
    }

    /// Client: `request` was answered, so the gateway has what it carried.
    pub fn arrived(&mut self, request: u64) {
        self.dropped(request);
        self.forget(request);
    }

    /// `request` is in flight no more. For the gateway: it went away before
    /// its answer was written, so none is owed. The client says
    /// [`Stream::lost`] or [`Stream::arrived`] instead.
    pub fn dropped(&mut self, request: u64) {
        self.owed.retain(|(n, _)| *n != request);
    }

    /// Takes in the records of chunk `n`, which `session` opened: stream
    /// bytes, acknowledgements and, for the gateway, loss reports and the
    /// answer the request wants. Returns what is left for the caller to act
    /// on. An error is a peer that breaks the protocol: the session ends.
    pub fn read(
        &mut self,
        session: &mut Session,
        n: u64,
        records: &[Record<'_>],
    ) -> Result<Heard, Error> {
        let mut heard = Heard::default();
        for record in records {
            match *record {
                Record::Ack { received } => {
                    self.outbox.on_ack(received)?;
                    // The gateway hears of an answer again only if it was
                    // lost: once its bytes are acknowledged, it is done.
                    let acked = self.outbox.acked;
                    self.carried
                        .retain(|c| !c.reports.is_empty() || c.spans.iter().any(|s| s.1 > acked));
                }
                Record::Data { offset, bytes } => self.inbox.on_data(offset, bytes)?,
                Record::Answer { want, hold } => {
                    if self.role != Role::Gateway {
                        return Err(Error::Malformed("a record only the client sends"));
                    }
                    if heard.answer.replace((want, hold)).is_some() {
                        return Err(Error::Malformed(
                            "a request says the size of its answer once",
                        ));
                    }
                    if self.owed.len() >= MAX_IN_FLIGHT {
                        return Err(Error::Malformed("too many requests in flight"));
                    }
                    self.owed.push_back((n, false));
                }
                Record::Lost { request } => {
                    if self.role != Role::Gateway {
                        return Err(Error::Malformed("a record only the client sends"));
                    }
                    // A report rides a later request than the one it names.
                    if request >= n {
                        return Err(Error::Malformed("a report of a request not made yet"));
                    }
                    // The request never opens from here on. If its answer
                    // went out, its bytes go again; if it is still owed, it
                    // will carry none.
                    session.refuse(request);
                    if let Some(carried) = self.forget(request) {
                        self.put_back(carried);
                    }
                    for owed in self.owed.iter_mut().filter(|(n, _)| *n == request) {
                        owed.1 = true;
                    }
                }
                Record::Close { reason } => heard.close = Some(reason),
            }
        }
        Ok(heard)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::OsEntropy;
    use crate::noise::{SymmetricState, Transport};

    /// The two ends of one session, on keys split from a fixed state.
    fn pair() -> (Session, Session) {
        let state = SymmetricState::new("hide stream unit tests");
        let (up, down) = state.split();
        let (up_again, down_again) = state.split();
        let id = [5u8; crate::hide::SESSION_ID_LEN];
        let transport = |send, recv| Transport {
            send,
            recv,
            handshake_hash: state.h,
        };
        (
            Session::new(transport(up, down), id),
            Session::new(transport(down_again, up_again), id),
        )
    }

    #[test]
    fn a_body_is_written_with_a_bounded_number_of_data_records() {
        let (mut client, mut gateway) = pair();
        let mut sender = Stream::new(Role::Gateway, WINDOW);
        let sent: Vec<u8> = (0..200).collect();
        sender.send(&sent);
        // Every byte left once, two to a body, and all of it is to go again.
        sender.outbox.next = 200;
        sender.outbox.again = (0..100).map(|i| (2 * i, 2 * i + 2)).collect();
        let mut receiver = Stream::new(Role::Client, WINDOW);
        let mut counts = Vec::new();
        for _ in 0..2 {
            let sealed = sender
                .answer(&mut gateway, None, None, 8192, &mut OsEntropy)
                .unwrap();
            let chunks = client.open(&sealed.bytes);
            let records = chunks[0].records().unwrap();
            let data = |r: &&Record<'_>| matches!(r, Record::Data { .. });
            counts.push(records.iter().filter(data).count());
            receiver.read(&mut client, chunks[0].n, &records).unwrap();
        }
        assert_eq!(counts, [MAX_DATA_RECORDS, 100 - MAX_DATA_RECORDS]);
        assert_eq!(receiver.take(), sent);
    }

    fn inbox(window: usize) -> Inbox {
        Inbox {
            delivered: 0,
            window: offset_of(window),
            held: BTreeMap::new(),
            ready: Vec::new(),
        }
    }

    /// Where the piece held at `offset` keeps its bytes.
    fn place(inbox: &Inbox, offset: u64) -> *const u8 {
        inbox.held.get(&offset).unwrap().as_ptr()
    }

    #[test]
    fn a_record_inside_a_held_piece_leaves_the_piece_where_it_is() {
        let mut inbox = inbox(WINDOW);
        let piece = vec![7u8; WINDOW - 1];
        inbox.on_data(1, &piece).unwrap();
        let before = place(&inbox, 1);
        // Small records anywhere inside it, its first and last byte included:
        // the piece is neither copied nor changed, however large it is.
        for at in (1..WINDOW as u64).step_by(97).chain([WINDOW as u64 - 1]) {
            inbox.on_data(at, b"x").unwrap();
            assert_eq!(place(&inbox, 1), before, "a record at {at}");
        }
        inbox.on_data(1, &piece).unwrap();
        assert_eq!(place(&inbox, 1), before, "the whole piece again");
        assert_eq!(inbox.held.len(), 1);
        inbox.on_data(0, b"s").unwrap();
        assert_eq!(inbox.ready.len(), WINDOW);
        assert_eq!(inbox.ready[0], b's');
        assert!(inbox.ready[1..].iter().all(|b| *b == 7));
    }

    #[test]
    fn a_record_that_adds_to_a_held_piece_extends_it_without_copying_it_each_time() {
        let mut inbox = inbox(WINDOW);
        let held = 200 * 1024;
        inbox.on_data(1, &vec![7u8; held]).unwrap();
        // A byte at a time, each record overlapping the piece's last byte:
        // the piece moves when it outgrows its room, not once a record.
        let (mut moves, mut at) = (0, place(&inbox, 1));
        for n in 0..2000u64 {
            let end = 1 + held as u64 + n;
            inbox.on_data(end - 1, &[7, 9]).unwrap();
            let now = place(&inbox, 1);
            moves += usize::from(now != at);
            at = now;
        }
        assert!(moves <= 4, "{moves} copies of the piece for 2000 records");
        let piece = inbox.held.get(&1).unwrap();
        assert_eq!(piece.len(), held + 2000);
        assert!(piece[..held].iter().all(|b| *b == 7));
        assert!(
            piece[held..].iter().all(|b| *b == 9),
            "held bytes stay, new ones follow"
        );
    }

    #[test]
    fn a_record_joins_the_pieces_it_reaches_and_what_was_held_first_stays() {
        let mut inbox = inbox(64);
        inbox.on_data(4, b"ef").unwrap();
        inbox.on_data(8, b"ij").unwrap();
        inbox.on_data(12, b"mnop").unwrap();
        // From inside the first piece to inside the last, over the middle one.
        inbox.on_data(5, b"FghIJklM").unwrap();
        assert_eq!(inbox.held.len(), 1);
        assert_eq!(inbox.held.get(&4).unwrap(), b"efghijklmnop");
        // A record that begins before every piece and ends inside one.
        inbox.on_data(2, b"cdEF").unwrap();
        assert_eq!(inbox.held.get(&2).unwrap(), b"cdefghijklmnop");
        // One that touches a piece's end, and one that ends where the next begins.
        inbox.on_data(20, b"uv").unwrap();
        inbox.on_data(16, b"qr").unwrap();
        inbox.on_data(18, b"st").unwrap();
        assert_eq!(inbox.held.len(), 1);
        inbox.on_data(0, b"ab").unwrap();
        assert_eq!(inbox.ready, b"abcdefghijklmnopqrstuv");
        assert!(inbox.held.is_empty());
    }
}
