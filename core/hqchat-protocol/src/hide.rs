//! hqh/1 framing, the hide carrier (docs/architecture/hide-transport.md),
//! ported from `hide.ts` and checked against the same vectors.
//!
//! Here: the opening's two payloads and its two bodies, sealed chunks with
//! explicit numbers, the replay window, records, and filling a body to an
//! exact size. Not here: the byte stream with its acknowledgements, the
//! session table, and when or how large a body is.
//!
//! ```text
//! opening request   version (1) | key id (1) | u16 length | msg1 | tail
//! opening answer    u16 length | msg2 | area
//! session request   session id (16) | area
//! session answer    area
//!
//! area              chunks | tail
//! chunk             n (u64) | length (u24) | ciphertext (tag included)
//! ```
//!
//! The handshake is hqn/1's under another prologue label. Its two transport
//! keys seal chunks under numbers the chunks carry, because requests arrive
//! in any order. A number is never used twice, and the receiver opens each
//! number once.
//!
//! A body's size is chosen before its content. [`Session::seal`] takes the
//! room and fills it: the records, then filler inside the sealed chunk.
//! Nothing a viewer can measure depends on what the records are.

use crate::noise::{self, Carrier, CipherState, DH_LEN, TAG_LEN, Transport, msg1_length};
use crate::wire::{Reader, len_u16, len_u32, usize_from};
use crate::{Entropy, Error};

/// The wire version.
pub const HQH_VERSION: u8 = 1;
/// The prologue label.
pub const HQH_PROLOGUE_LABEL: &str = "hqchat-hide/1";
/// What the hide carrier's handshake is bound to.
pub const HQH: Carrier = Carrier {
    label: HQH_PROLOGUE_LABEL,
    version: HQH_VERSION,
};

/// A session id's length.
pub const SESSION_ID_LEN: usize = 16;
/// A chunk's header: its number and the length of its ciphertext.
pub const CHUNK_HEADER_LEN: usize = 11;
/// The smallest chunk: a header and the tag of an empty plaintext.
pub const MIN_CHUNK_LEN: usize = CHUNK_HEADER_LEN + TAG_LEN;
/// The largest ciphertext a `u24` length describes.
pub const MAX_CHUNK_CIPHERTEXT: usize = 0xff_ffff;
/// The largest chunk.
pub const MAX_CHUNK_LEN: usize = CHUNK_HEADER_LEN + MAX_CHUNK_CIPHERTEXT;
/// How many chunk numbers, ending at the highest opened, are remembered.
pub const REPLAY_WINDOW: u64 = 4096;
/// The largest MQTT CONNECT an opening carries.
pub const MAX_CONNECT: usize = 4096;
/// The most stream bytes one data record carries.
pub const MAX_DATA: usize = 0xffff;
/// What a data record adds to its bytes: type, offset, length.
pub const DATA_HEADER_LEN: usize = 11;
/// msg2 with the session id as its payload.
pub const MSG2_LEN: usize = DH_LEN + SESSION_ID_LEN + TAG_LEN;
/// What comes before the area in an opening's answer.
pub const OPENING_ANSWER_HEAD: usize = 2 + MSG2_LEN;

/// What names a session to the gateway. Random, and the name of nothing else.
pub type SessionId = [u8; SESSION_ID_LEN];

// ── The opening ─────────────────────────────────────────────────────────────

/// msg1's payload: the size of the answer the client wants, then the CONNECT.
pub fn opening_payload(want: u32, connect: &[u8]) -> Result<Vec<u8>, Error> {
    if connect.len() > MAX_CONNECT {
        return Err(Error::Invalid("CONNECT too large"));
    }
    Ok([want.to_be_bytes().as_slice(), connect].concat())
}

/// The answer's size and the CONNECT, from msg1's payload.
pub fn read_opening_payload(payload: &[u8]) -> Result<(u32, &[u8]), Error> {
    if payload.len() > 4 + MAX_CONNECT {
        return Err(Error::Malformed("CONNECT too large"));
    }
    let mut r = Reader::new(payload, "opening payload too short");
    let want = r.u32()?;
    Ok((want, r.rest()))
}

/// A new session's id: msg2's payload.
pub fn new_session_id(entropy: &mut dyn Entropy) -> Result<SessionId, Error> {
    let mut id = [0u8; SESSION_ID_LEN];
    entropy.fill(&mut id)?;
    Ok(id)
}

/// The session id, from msg2's payload.
pub fn read_session_id(payload: &[u8]) -> Result<SessionId, Error> {
    SessionId::try_from(payload).map_err(|_| Error::Malformed("a session id is 16 bytes"))
}

/// The opening request's body, exactly `size` bytes: what follows msg1 is
/// tail, drawn from `entropy`.
pub fn opening_request(
    key_id: u8,
    msg1: &[u8],
    size: usize,
    entropy: &mut dyn Entropy,
) -> Result<Vec<u8>, Error> {
    let framed = noise::frame(msg1)?;
    let tail = size
        .checked_sub(framed.len().saturating_add(2))
        .ok_or(Error::Invalid("the body is smaller than the first message"))?;
    let mut tail = vec![0u8; tail];
    entropy.fill(&mut tail)?;
    Ok([&[HQH_VERSION, key_id], framed.as_slice(), &tail].concat())
}

/// The key id and msg1 of an opening request. Refuses, before any
/// cryptography, a body that cannot hold a first message.
pub fn read_opening_request(body: &[u8]) -> Result<(u8, &[u8]), Error> {
    let mut r = Reader::new(body, "opening too short");
    if r.u8()? != HQH_VERSION {
        return Err(Error::Malformed("unknown version"));
    }
    let key_id = r.u8()?;
    let length = usize::from(r.u16()?);
    if !(msg1_length(4)..=msg1_length(4 + MAX_CONNECT)).contains(&length) {
        return Err(Error::Malformed("not the length of a first message"));
    }
    Ok((key_id, r.take(length)?))
}

/// The opening answer's body: msg2, then an area sealed by the new session.
pub fn opening_answer(msg2: &[u8], area: &[u8]) -> Result<Vec<u8>, Error> {
    Ok([noise::frame(msg2)?.as_slice(), area].concat())
}

/// msg2 and the area after it, from an opening answer.
pub fn read_opening_answer(body: &[u8]) -> Result<(&[u8], &[u8]), Error> {
    let mut r = Reader::new(body, "opening answer too short");
    let length = usize::from(r.u16()?);
    let msg2 = r.take(length)?;
    Ok((msg2, r.rest()))
}

/// A session request's body: the id, then an area.
pub fn session_request(id: &SessionId, area: &[u8]) -> Vec<u8> {
    [id.as_slice(), area].concat()
}

/// The id a body opens with and the area after it; `None` for a body too
/// short to carry an id. Whether the id names a live session is the
/// gateway's to say.
pub fn read_session_request(body: &[u8]) -> Option<(&SessionId, &[u8])> {
    body.split_first_chunk::<SESSION_ID_LEN>()
}

// ── Records ─────────────────────────────────────────────────────────────────

const FILLER: u8 = 0x00;
const ACK: u8 = 0x01;
const DATA: u8 = 0x02;
const ANSWER: u8 = 0x03;
const LOST: u8 = 0x04;
const CLOSE: u8 = 0x05;

/// One record of a chunk's plaintext. Filler is not one: it is what
/// [`Session::seal`] adds and [`read_records`] stops at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Record<'a> {
    /// The peer's stream bytes received in order so far.
    Ack {
        /// How many.
        received: u64,
    },
    /// Stream bytes.
    Data {
        /// Where in the stream they start.
        offset: u64,
        /// At most [`MAX_DATA`] of them.
        bytes: &'a [u8],
    },
    /// Client only: the size of this request's answer, and how long the
    /// gateway may wait before sending it.
    Answer {
        /// The answer's body, in bytes.
        want: u32,
        /// Seconds.
        hold: u8,
    },
    /// Client only: the answer to a request never arrived.
    Lost {
        /// The number of the chunk that carried that request.
        request: u64,
    },
    /// The session ends.
    Close {
        /// Why.
        reason: u8,
    },
}

impl Record<'_> {
    /// How many bytes the record takes in a chunk.
    pub fn encoded_len(&self) -> usize {
        match self {
            Record::Ack { .. } | Record::Lost { .. } => 9,
            Record::Data { bytes, .. } => DATA_HEADER_LEN.saturating_add(bytes.len()),
            Record::Answer { .. } => 6,
            Record::Close { .. } => 2,
        }
    }

    fn write(&self, out: &mut Vec<u8>) -> Result<(), Error> {
        match *self {
            Record::Ack { received } => {
                out.push(ACK);
                out.extend_from_slice(&received.to_be_bytes());
            }
            Record::Data { offset, bytes } => {
                let length = len_u16(bytes.len(), "a data record carries at most 65535 bytes")?;
                out.push(DATA);
                out.extend_from_slice(&offset.to_be_bytes());
                out.extend_from_slice(&length.to_be_bytes());
                out.extend_from_slice(bytes);
            }
            Record::Answer { want, hold } => {
                out.push(ANSWER);
                out.extend_from_slice(&want.to_be_bytes());
                out.push(hold);
            }
            Record::Lost { request } => {
                out.push(LOST);
                out.extend_from_slice(&request.to_be_bytes());
            }
            Record::Close { reason } => out.extend_from_slice(&[CLOSE, reason]),
        }
        Ok(())
    }
}

/// The records one after the other, with no filler.
pub fn encode_records(records: &[Record<'_>]) -> Result<Vec<u8>, Error> {
    let mut out = Vec::new();
    for record in records {
        record.write(&mut out)?;
    }
    Ok(out)
}

/// The records of a chunk's plaintext. Filler, or a type this version does
/// not know, ends the chunk. A known record cut short by the end of the
/// chunk is an error: the chunk was sealed by the peer, so the peer is
/// broken, and the session ends.
pub fn read_records(plaintext: &[u8]) -> Result<Vec<Record<'_>>, Error> {
    let mut r = Reader::new(plaintext, "a record runs past its chunk");
    let mut out = Vec::new();
    while !r.is_empty() {
        let record = match r.u8()? {
            ACK => Record::Ack { received: r.u64()? },
            DATA => {
                let offset = r.u64()?;
                let length = usize::from(r.u16()?);
                Record::Data {
                    offset,
                    bytes: r.take(length)?,
                }
            }
            ANSWER => Record::Answer {
                want: r.u32()?,
                hold: r.u8()?,
            },
            LOST => Record::Lost { request: r.u64()? },
            CLOSE => Record::Close { reason: r.u8()? },
            _ => break,
        };
        out.push(record);
    }
    Ok(out)
}

// ── The replay window ───────────────────────────────────────────────────────

/// One bit for each number of the window.
const WINDOW_WORDS: usize = 64;
const _: () = assert!(REPLAY_WINDOW == 64 * 64);

/// Which chunk numbers have been opened: the highest, and the 4095 below
/// it. A number below those is refused, whether or not it was ever seen.
///
/// A number's bit is the one at its value modulo the window, so the bit of
/// a number that falls out of the window is the bit of the one that takes
/// its place: [`ReplayWindow::mark`] clears it on the way up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayWindow {
    highest: Option<u64>,
    seen: [u64; WINDOW_WORDS],
}

impl Default for ReplayWindow {
    fn default() -> Self {
        Self {
            highest: None,
            seen: [0; WINDOW_WORDS],
        }
    }
}

impl ReplayWindow {
    /// The word and the bit of `n`: its low 12 bits, the top six of them
    /// choosing the word.
    fn place(n: u64) -> (usize, u64) {
        let [low, high, ..] = n.to_le_bytes();
        let position = u16::from_le_bytes([low, high & 0x0f]);
        (usize::from(position >> 6), 1u64 << (position & 63))
    }

    fn is_marked(&self, n: u64) -> bool {
        let (word, bit) = Self::place(n);
        self.seen.get(word).is_some_and(|w| w & bit != 0)
    }

    /// Whether `n` has not been opened and is not below the window.
    pub fn fresh(&self, n: u64) -> bool {
        match self.highest {
            Some(highest) if n <= highest => {
                highest.abs_diff(n) < REPLAY_WINDOW && !self.is_marked(n)
            }
            _ => true,
        }
    }

    /// Records `n` as opened. Call it for a chunk that opened; a number
    /// that is not [`ReplayWindow::fresh`] changes nothing.
    pub fn mark(&mut self, n: u64) {
        if !self.fresh(n) {
            return;
        }
        if let Some(highest) = self.highest.filter(|highest| n > *highest) {
            if n.abs_diff(highest) >= REPLAY_WINDOW {
                self.seen = [0; WINDOW_WORDS];
            } else {
                // The numbers passed over take the places of ones that just
                // fell out of the window.
                for passed in highest.saturating_add(1)..=n {
                    let (word, bit) = Self::place(passed);
                    if let Some(w) = self.seen.get_mut(word) {
                        *w &= !bit;
                    }
                }
            }
        }
        if self.highest.is_none_or(|highest| n > highest) {
            self.highest = Some(n);
        }
        let (word, bit) = Self::place(n);
        if let Some(w) = self.seen.get_mut(word) {
            *w |= bit;
        }
    }
}

// ── Chunks ──────────────────────────────────────────────────────────────────

/// What [`Session::seal`] made: the area, and the number of its chunk. A
/// request is named by that number.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sealed {
    /// The chunk's number.
    pub n: u64,
    /// The area: the chunk, then tail when the room is larger than a chunk.
    pub bytes: Vec<u8>,
}

/// One chunk that opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    /// Its number.
    pub n: u64,
    /// What was sealed: records, then filler.
    pub plaintext: Vec<u8>,
}

impl Chunk {
    /// The chunk's records.
    pub fn records(&self) -> Result<Vec<Record<'_>>, Error> {
        read_records(&self.plaintext)
    }
}

/// A chunk's header: its number, then the length of its ciphertext as a `u24`.
fn chunk_header(n: u64, ciphertext: usize) -> Result<[u8; CHUNK_HEADER_LEN], Error> {
    let [0, a, b, c] = len_u32(ciphertext, "chunk too large")?.to_be_bytes() else {
        return Err(Error::Invalid("chunk too large"));
    };
    let [n0, n1, n2, n3, n4, n5, n6, n7] = n.to_be_bytes();
    Ok([n0, n1, n2, n3, n4, n5, n6, n7, a, b, c])
}

/// What a chunk's tag covers besides its plaintext: the session and the header.
fn associated(id: &SessionId, header: &[u8; CHUNK_HEADER_LEN]) -> Vec<u8> {
    [id.as_slice(), header.as_slice()].concat()
}

/// One end of a session after the opening: seals what it sends, opens what
/// it receives.
pub struct Session {
    id: SessionId,
    send: CipherState,
    recv: CipherState,
    next: u64,
    window: ReplayWindow,
}

impl core::fmt::Debug for Session {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Session")
            .field("next", &self.next)
            .finish_non_exhaustive()
    }
}

impl Session {
    /// The session the handshake's two keys and the id from msg2 make.
    pub fn new(transport: Transport, id: SessionId) -> Self {
        Self {
            id,
            send: transport.send,
            recv: transport.recv,
            next: 0,
            window: ReplayWindow::default(),
        }
    }

    /// The session's id.
    pub fn id(&self) -> &SessionId {
        &self.id
    }

    /// The number the next sealed chunk gets.
    pub fn next_number(&self) -> u64 {
        self.next
    }

    /// An area of exactly `room` bytes: one chunk carrying `records`, filled
    /// to the room with a filler record. Room past the largest chunk is
    /// tail, drawn from `entropy`. A refused call uses no number.
    pub fn seal(
        &mut self,
        records: &[Record<'_>],
        room: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<Sealed, Error> {
        let mut plain = encode_records(records)?;
        let chunk_room = room.min(MAX_CHUNK_LEN);
        let space = chunk_room
            .checked_sub(MIN_CHUNK_LEN)
            .filter(|space| *space >= plain.len())
            .ok_or(Error::Invalid("the records do not fit the body"))?;
        // Filler is type 0x00 and then any bytes: zeros are both.
        plain.resize(space, FILLER);
        let mut tail = vec![0u8; room.saturating_sub(chunk_room)];
        entropy.fill(&mut tail)?;

        let n = self.next;
        let header = chunk_header(n, space.saturating_add(TAG_LEN))?;
        let ciphertext = self
            .send
            .seal_at(n, &associated(&self.id, &header), &plain)?;
        self.next = n.saturating_add(1);
        Ok(Sealed {
            n,
            bytes: [header.as_slice(), &ciphertext, &tail].concat(),
        })
    }

    /// Never opens chunk `n`, whether or not it has been seen: for a
    /// request the client reported lost, which must not be answered if it
    /// turns up late.
    pub fn refuse(&mut self, n: u64) {
        self.window.mark(n);
    }

    /// The chunks of an area that open, in the order they come. Reading
    /// stops at the first thing that is not a chunk of this session seen
    /// for the first time: what remains is tail.
    pub fn open(&mut self, area: &[u8]) -> Vec<Chunk> {
        let mut reader = Reader::new(area, "tail");
        let mut out = Vec::new();
        while let Ok(chunk) = self.next_chunk(&mut reader) {
            out.push(chunk);
        }
        out
    }

    fn next_chunk(&mut self, r: &mut Reader<'_>) -> Result<Chunk, Error> {
        let header = *r.array::<CHUNK_HEADER_LEN>()?;
        let [n0, n1, n2, n3, n4, n5, n6, n7, a, b, c] = header;
        let n = u64::from_be_bytes([n0, n1, n2, n3, n4, n5, n6, n7]);
        let ciphertext = r.take(usize_from(u32::from_be_bytes([0, a, b, c])))?;
        if !self.window.fresh(n) {
            return Err(Error::Malformed("a chunk number seen before"));
        }
        let plaintext = self
            .recv
            .open_at(n, &associated(&self.id, &header), ciphertext)?;
        self.window.mark(n);
        Ok(Chunk { n, plaintext })
    }

    #[cfg(test)]
    pub(crate) fn set_next_for_testing(&mut self, n: u64) {
        self.next = n;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::OsEntropy;
    use crate::noise::SymmetricState;

    /// A session on keys split from a fixed state: the two ends of one
    /// handshake, without running one.
    fn pair() -> (Session, Session) {
        let state = SymmetricState::new("hide framing tests");
        let (up, down) = state.split();
        let (up_again, down_again) = state.split();
        let id = [7u8; SESSION_ID_LEN];
        let client = Transport {
            send: up,
            recv: down,
            handshake_hash: state.h,
        };
        let gateway = Transport {
            send: down_again,
            recv: up_again,
            handshake_hash: state.h,
        };
        (Session::new(client, id), Session::new(gateway, id))
    }

    #[test]
    fn the_number_noise_reserves_is_never_used() {
        let (mut client, mut gateway) = pair();
        client.set_next_for_testing(u64::MAX - 1);
        let last = client.seal(&[], MIN_CHUNK_LEN, &mut OsEntropy).unwrap();
        assert_eq!(last.n, u64::MAX - 1);
        assert_eq!(gateway.open(&last.bytes).len(), 1);
        assert_eq!(
            client.seal(&[], MIN_CHUNK_LEN, &mut OsEntropy).unwrap_err(),
            Error::Invalid("nonce exhausted")
        );
        assert_eq!(client.next_number(), u64::MAX);
    }

    #[test]
    fn a_chunk_header_holds_a_number_and_a_u24_length() {
        assert_eq!(
            chunk_header(0x0102_0304_0506_0708, 0x0a_0b0c).unwrap(),
            [1, 2, 3, 4, 5, 6, 7, 8, 0x0a, 0x0b, 0x0c]
        );
        assert!(chunk_header(0, MAX_CHUNK_CIPHERTEXT).is_ok());
        assert_eq!(
            chunk_header(0, MAX_CHUNK_CIPHERTEXT + 1),
            Err(Error::Invalid("chunk too large"))
        );
        assert_eq!(
            chunk_header(0, usize::MAX),
            Err(Error::Invalid("chunk too large"))
        );
    }

    #[test]
    fn marking_a_number_twice_or_below_the_window_changes_nothing() {
        let mut w = ReplayWindow::default();
        w.mark(REPLAY_WINDOW + 5);
        let before = w.clone();
        w.mark(REPLAY_WINDOW + 5);
        w.mark(5);
        assert_eq!(w, before);
        assert!(w.fresh(6), "the place of 5 is still clean");
    }
}
