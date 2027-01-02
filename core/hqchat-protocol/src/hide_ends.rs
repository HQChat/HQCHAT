//! The two ends of an hqh/1 session (docs/architecture/hide-transport.md):
//! what the app's engine and the gateway drive. Each end is the session's
//! keys ([`hide::Session`]) and its byte stream ([`Stream`]) behind the few
//! calls a body needs: open, ask, answer.
//!
//! - The client makes an [`Opening`], and from its answer a [`ClientEnd`].
//!   Every body it sends is exactly the size the sending rule gives it.
//! - The gateway reads the opening in two steps, around the decapsulation
//!   it runs elsewhere ([`Accepting`]), and gets a [`GatewayEnd`]. Every
//!   answer it writes is exactly the size the request asked for.
//!
//! Pure: no clock, no I/O. An error from a call that reads the peer's bytes
//! is a peer that broke the protocol, and the session ends; a body in which
//! nothing opens is not an error, since anyone can send one.

use hqc::{Ciphertext, SharedSecret};

use crate::hide::{
    self, HQH, MIN_CHUNK_LEN, OPENING_ANSWER_HEAD, Record, SESSION_ID_LEN, Session, SessionId,
};
use crate::hide_stream::{Heard, MAX_DATA_RECORDS, MAX_IN_FLIGHT, Role, Stream};
use crate::noise::{HqnInitiator, HqnResponder, ServerStatic, ServerStaticPublic};
use crate::wire::usize_from;
use crate::{Entropy, Error, Kem};

/// The smallest area: one chunk that holds an acknowledgement.
const MIN_AREA: usize = MIN_CHUNK_LEN + 9;
/// What a request's area says besides: the size of its answer.
const ANSWER_LEN: usize = 6;
/// What a `close` adds to an area.
const CLOSE_LEN: usize = 2;

/// The `close` to say in an area of `room` bytes that already says `fixed`:
/// none while the room is too small for it, so that a body of a size the
/// sending rule chose is never refused. It is said in a later one.
fn close_that_fits(close: Option<u8>, room: usize, fixed: usize) -> Option<u8> {
    close.filter(|_| room >= fixed.saturating_add(CLOSE_LEN))
}

/// What a gateway allows a session.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// The stream window, in bytes.
    pub window: usize,
    /// The largest answer a request may ask for.
    pub max_want: u32,
}

/// Reads what a body's chunks say into the stream; whether any opened.
fn take_in(
    session: &mut Session,
    stream: &mut Stream,
    area: &[u8],
    mut each: impl FnMut(u64, Heard) -> Result<(), Error>,
) -> Result<bool, Error> {
    let chunks = session.open(area);
    let mut data = 0usize;
    for chunk in &chunks {
        let records = chunk.records()?;
        let carries = |r: &&Record<'_>| matches!(r, Record::Data { .. });
        data = data.saturating_add(records.iter().filter(carries).count());
        if data > MAX_DATA_RECORDS {
            return Err(Error::Malformed("too many data records in one body"));
        }
        let heard = stream.read(session, chunk.n, &records)?;
        each(chunk.n, heard)?;
    }
    Ok(!chunks.is_empty())
}

// ── The client ──────────────────────────────────────────────────────────────

/// A client's opening, between its request and the answer.
#[derive(Debug)]
pub struct Opening {
    initiator: HqnInitiator,
    window: usize,
}

impl Opening {
    /// The opening request's body, exactly `size` bytes: the handshake's
    /// first message, carrying the size of the answer and the CONNECT.
    pub fn start(
        server: ServerStaticPublic,
        kem: &dyn Kem,
        want: u32,
        connect: &[u8],
        size: usize,
        window: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<(Vec<u8>, Self), Error> {
        let key_id = server.key_id;
        let mut initiator = HqnInitiator::for_carrier(HQH, server, entropy)?;
        let msg1 = initiator.write_message1(kem, &hide::opening_payload(want, connect)?)?;
        let body = hide::opening_request(key_id, &msg1, size, entropy)?;
        Ok((body, Self { initiator, window }))
    }

    /// The session, from the opening's answer. Stream bytes the answer
    /// already carried (the CONNACK) are there to [`ClientEnd::take`].
    pub fn finish(self, body: &[u8]) -> Result<ClientEnd, Error> {
        let (msg2, area) = hide::read_opening_answer(body)?;
        let (payload, transport) = self.initiator.read_message2(msg2)?;
        let mut end = ClientEnd {
            session: Session::new(transport, hide::read_session_id(&payload)?),
            stream: Stream::new(Role::Client, self.window),
            close: None,
            closed: None,
        };
        end.read(area)?;
        Ok(end)
    }
}

/// The app's end of a session.
#[derive(Debug)]
pub struct ClientEnd {
    session: Session,
    stream: Stream,
    /// To say in the next request.
    close: Option<u8>,
    /// What the gateway said.
    closed: Option<u8>,
}

impl ClientEnd {
    /// The session's id.
    pub fn id(&self) -> &SessionId {
        self.session.id()
    }

    /// Queues stream bytes: MQTT, as the engine writes it.
    pub fn send(&mut self, bytes: &[u8]) {
        self.stream.send(bytes);
    }

    /// The stream bytes that arrived in order since the last call.
    pub fn take(&mut self) -> Vec<u8> {
        self.stream.take()
    }

    /// Ends the session: the next request with room for it says so.
    pub fn close(&mut self, reason: u8) {
        self.close = Some(reason);
    }

    /// The reason the gateway gave for ending the session, once it has.
    pub fn closed(&self) -> Option<u8> {
        self.closed
    }

    /// Requests made and neither answered nor failed; 16 at most.
    pub fn in_flight(&self) -> usize {
        self.stream.in_flight()
    }

    /// Stream bytes the gateway has not acknowledged.
    pub fn backlog(&self) -> usize {
        self.stream.backlog()
    }

    /// Stream bytes waiting for a request to carry them.
    pub fn unsent(&self) -> usize {
        self.stream.unsent()
    }

    /// A request's body, exactly `size` bytes, and the request's name. Its
    /// answer will be exactly `want` bytes, held by the gateway for up to
    /// `hold` seconds.
    pub fn request(
        &mut self,
        want: u32,
        hold: u8,
        size: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<(u64, Vec<u8>), Error> {
        let room = size
            .checked_sub(SESSION_ID_LEN)
            .ok_or(Error::Invalid("the records do not fit the body"))?;
        let close = close_that_fits(self.close, room, MIN_AREA.saturating_add(ANSWER_LEN));
        let sealed = self
            .stream
            .request(&mut self.session, want, hold, close, room, entropy)?;
        if close.is_some() {
            self.close = None;
        }
        Ok((
            sealed.n,
            hide::session_request(self.session.id(), &sealed.bytes),
        ))
    }

    /// The body that answered `request` with a 200. Returns whether it is
    /// the gateway's answer: a body in which nothing opens is a request
    /// that failed, as [`ClientEnd::failed`] counts it.
    pub fn answered(&mut self, request: u64, body: &[u8]) -> Result<bool, Error> {
        if self.read(body)? {
            self.stream.arrived(request);
            Ok(true)
        } else {
            self.stream.lost(request);
            Ok(false)
        }
    }

    /// `request` failed: the platform reported an error, the answer was not
    /// a 200, or none came by its deadline. What it carried goes out again
    /// and the gateway is told.
    pub fn failed(&mut self, request: u64) {
        self.stream.lost(request);
    }

    fn read(&mut self, area: &[u8]) -> Result<bool, Error> {
        let closed = &mut self.closed;
        take_in(&mut self.session, &mut self.stream, area, |_, heard| {
            *closed = closed.or(heard.close);
            Ok(())
        })
    }
}

// ── The gateway ─────────────────────────────────────────────────────────────

/// A gateway's reading of an opening, between the first message's two
/// halves: the KEM ciphertext opened, and its decapsulation runs elsewhere.
#[derive(Debug)]
pub struct Accepting {
    responder: HqnResponder,
}

/// An opening the gateway accepted.
#[derive(Debug)]
pub struct Accepted {
    /// The size of the opening's answer.
    pub want: u32,
    /// The MQTT CONNECT, for the broker.
    pub connect: Vec<u8>,
    /// The session.
    pub end: GatewayEnd,
}

impl Accepting {
    /// Opens the first half of `msg1` (from [`hide::read_opening_request`])
    /// under `server`'s keys: returns the ciphertext to decapsulate.
    pub fn start(server: ServerStatic, msg1: &[u8]) -> Result<(Ciphertext, Self), Error> {
        let mut responder = HqnResponder::for_carrier(HQH, server);
        let ct = responder.open_message1(msg1)?;
        Ok((ct, Self { responder }))
    }

    /// The second half: the decapsulated secret in, the session out, with a
    /// fresh id.
    pub fn finish(
        mut self,
        shared_secret: &SharedSecret,
        limits: Limits,
        entropy: &mut dyn Entropy,
    ) -> Result<Accepted, Error> {
        let payload = self.responder.finish_message1(shared_secret)?;
        let (want, connect) = hide::read_opening_payload(&payload)?;
        let least = OPENING_ANSWER_HEAD.saturating_add(MIN_AREA);
        if usize_from(want) < least || want > limits.max_want {
            return Err(Error::Malformed(
                "an answer of a size the gateway does not give",
            ));
        }
        let id = hide::new_session_id(entropy)?;
        let (msg2, transport) = self.responder.write_message2(&id, entropy)?;
        Ok(Accepted {
            want,
            connect: connect.to_vec(),
            end: GatewayEnd {
                session: Session::new(transport, id),
                stream: Stream::new(Role::Gateway, limits.window),
                limits,
                msg2: Some(msg2),
                close: None,
                closed: None,
            },
        })
    }
}

/// A request the gateway read and owes an answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Request {
    /// The request's name.
    pub name: u64,
    /// The size of its answer, in bytes.
    pub want: u32,
    /// How long the answer may wait for stream bytes, in seconds.
    pub hold: u8,
}

/// The gateway's end of a session.
#[derive(Debug)]
pub struct GatewayEnd {
    session: Session,
    stream: Stream,
    limits: Limits,
    /// Until the opening is answered.
    msg2: Option<Vec<u8>>,
    /// To say in the next answer.
    close: Option<u8>,
    /// What the client said.
    closed: Option<u8>,
}

impl GatewayEnd {
    /// The session's id.
    pub fn id(&self) -> &SessionId {
        self.session.id()
    }

    /// Queues stream bytes: MQTT, as the broker writes it.
    pub fn send(&mut self, bytes: &[u8]) {
        self.stream.send(bytes);
    }

    /// The stream bytes that arrived in order since the last call, for the
    /// broker.
    pub fn take(&mut self) -> Vec<u8> {
        self.stream.take()
    }

    /// Ends the session: the next answer with room for it says so.
    pub fn close(&mut self, reason: u8) {
        self.close = Some(reason);
    }

    /// The reason the client gave for ending the session, once it has.
    pub fn closed(&self) -> Option<u8> {
        self.closed
    }

    /// Requests read and not answered; 16 at most.
    pub fn in_flight(&self) -> usize {
        self.stream.in_flight()
    }

    /// Stream bytes the client has not acknowledged. The gateway stops
    /// reading the broker while this is a window or more.
    pub fn backlog(&self) -> usize {
        self.stream.backlog()
    }

    /// Stream bytes waiting for an answer to carry them.
    pub fn unsent(&self) -> usize {
        self.stream.unsent()
    }

    /// The opening's answer, exactly `want` bytes: the handshake's second
    /// message, then what the stream has so far.
    pub fn opening_answer(
        &mut self,
        want: u32,
        entropy: &mut dyn Entropy,
    ) -> Result<Vec<u8>, Error> {
        let msg2 = self
            .msg2
            .take()
            .ok_or(Error::Invalid("the opening is answered once"))?;
        let room = usize_from(want).saturating_sub(OPENING_ANSWER_HEAD);
        let sealed = self.write(None, room, entropy)?;
        hide::opening_answer(&msg2, &sealed)
    }

    /// Reads a session request's area (what follows the id). `None`: it is
    /// not this session's to read, and it is answered as an unknown path
    /// with the session untouched. Either nothing in it opens, or the
    /// session already owes 16 answers and the body is left unopened.
    pub fn request(&mut self, area: &[u8]) -> Result<Option<Request>, Error> {
        if self.stream.in_flight() >= MAX_IN_FLIGHT {
            return Ok(None);
        }
        let mut request = None;
        let (closed, max_want) = (&mut self.closed, self.limits.max_want);
        let opened = take_in(&mut self.session, &mut self.stream, area, |name, heard| {
            *closed = closed.or(heard.close);
            let Some((want, hold)) = heard.answer else {
                return Ok(());
            };
            if usize_from(want) < MIN_AREA || want > max_want {
                return Err(Error::Malformed(
                    "an answer of a size the gateway does not give",
                ));
            }
            if request.replace(Request { name, want, hold }).is_some() {
                return Err(Error::Malformed(
                    "a request says the size of its answer once",
                ));
            }
            Ok(())
        })?;
        match (opened, request) {
            (false, _) => Ok(None),
            (true, Some(request)) => Ok(Some(request)),
            (true, None) => Err(Error::Malformed("a request without the size of its answer")),
        }
    }

    /// The answer to `request`, exactly the size it asked for: what the
    /// stream has, then filler.
    pub fn answer(
        &mut self,
        request: &Request,
        entropy: &mut dyn Entropy,
    ) -> Result<Vec<u8>, Error> {
        self.write(Some(request.name), usize_from(request.want), entropy)
    }

    fn write(
        &mut self,
        request: Option<u64>,
        room: usize,
        entropy: &mut dyn Entropy,
    ) -> Result<Vec<u8>, Error> {
        let close = close_that_fits(self.close, room, MIN_AREA);
        let sealed = self
            .stream
            .answer(&mut self.session, request, close, room, entropy)?;
        if close.is_some() {
            self.close = None;
        }
        Ok(sealed.bytes)
    }

    /// `request` went away before its answer was written: nothing is owed.
    pub fn dropped(&mut self, request: u64) {
        self.stream.dropped(request);
    }
}
