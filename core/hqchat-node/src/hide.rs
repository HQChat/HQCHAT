//! The two ends of an hqh/1 session for Node: the gateway's, for
//! `src/gateway/`, and the client's, for the checks that talk to it. Each
//! call is one call of `hqchat_protocol::hide_ends`; nothing of the carrier
//! is decided here. With them, the filter that sorts a session's presence
//! out of its stream, and the sending rule run on paper for the shape
//! tests.

use hqc::PublicKey;
use hqchat_engine::shape;
use hqchat_protocol::hide_ends::{Accepting, ClientEnd, GatewayEnd, Limits, Opening, Request};
use hqchat_protocol::hide_files::{Ask, Edge, GatewayFiles};
use hqchat_protocol::hide_presence::PresenceSplit;
use hqchat_protocol::noise::ServerStaticPublic;
use hqchat_protocol::{HqcKem, OsEntropy, hide, wire};
use napi::bindgen_prelude::{BigInt, Buffer};
use napi_derive::napi;

use crate::err;
use crate::gateway::{GatewayKeyPair, GatewayPublicKey, HqnSecret};

/// The `hqh/1` version byte that opens every opening request.
#[napi]
pub const HQH_VERSION: u8 = hide::HQH_VERSION;

/// A request's name as Rust holds it. JS holds it as a `bigint`.
fn name_of(name: &BigInt) -> napi::Result<u64> {
    match (name.sign_bit, name.words.as_slice()) {
        (false, []) => Ok(0),
        (false, [word]) => Ok(*word),
        _ => Err(err("a request's name, or a seed, is a u64")),
    }
}

/// A count of bytes or requests as JS reads it.
fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// What an opening request's body opens with.
#[napi(object)]
pub struct HideOpeningRequest {
    /// Which gateway key pair it is for.
    pub key_id: u8,
    /// The handshake's first message.
    pub msg1: Buffer,
}

/// The key id and first message of an opening request. Throws, before any
/// cryptography, for a body that cannot hold one.
#[napi(catch_unwind)]
pub fn hide_read_opening_request(body: Buffer) -> napi::Result<HideOpeningRequest> {
    let (key_id, msg1) = hide::read_opening_request(&body).map_err(err)?;
    Ok(HideOpeningRequest {
        key_id,
        msg1: msg1.to_vec().into(),
    })
}

/// The session id a session request's body opens with; `null` for a body
/// too short to carry one.
#[napi(catch_unwind)]
pub fn hide_session_id_of(body: Buffer) -> Option<Buffer> {
    hide::read_session_request(&body).map(|(id, _)| id.to_vec().into())
}

/// What a gateway allows a session.
#[napi(object)]
pub struct HideLimits {
    /// The stream window, in bytes.
    pub window: u32,
    /// The largest answer a request may ask for, in bytes.
    pub max_want: u32,
}

/// The gateway's reading of an opening, around the decapsulation that
/// `GatewayKeyPair.decapsulate` runs off the event loop.
#[napi]
pub struct HideAccepting {
    accepting: Option<Accepting>,
    ciphertext: Option<Buffer>,
}

#[napi]
impl HideAccepting {
    /// Opens the first half of `msg1` under `key`. Throws if it does not
    /// open: random bytes cost one X25519 and never a decapsulation.
    #[napi(constructor, catch_unwind)]
    pub fn new(key: &GatewayKeyPair, msg1: Buffer) -> napi::Result<Self> {
        let (ct, accepting) = Accepting::start(key.server().clone(), &msg1).map_err(err)?;
        Ok(Self {
            accepting: Some(accepting),
            ciphertext: Some(ct.as_bytes().to_vec().into()),
        })
    }

    /// The KEM ciphertext to decapsulate, once.
    #[napi(catch_unwind)]
    pub fn ciphertext(&mut self) -> napi::Result<Buffer> {
        self.ciphertext
            .take()
            .ok_or_else(|| err("the opening is finished"))
    }

    /// The second half: the decapsulated secret in, the session out.
    #[napi(catch_unwind)]
    pub fn finish(&mut self, secret: &HqnSecret, limits: HideLimits) -> napi::Result<HideAccepted> {
        self.ciphertext = None;
        let accepting = self
            .accepting
            .take()
            .ok_or_else(|| err("the opening is finished"))?;
        let limits = Limits {
            window: wire::usize_from(limits.window),
            max_want: limits.max_want,
        };
        let accepted = accepting
            .finish(secret.shared(), limits, &mut OsEntropy)
            .map_err(err)?;
        Ok(HideAccepted {
            want: accepted.want,
            connect: Some(accepted.connect.into()),
            end: Some(HideGatewayEnd { end: accepted.end }),
        })
    }
}

/// An opening the gateway accepted.
#[napi]
pub struct HideAccepted {
    want: u32,
    connect: Option<Buffer>,
    end: Option<HideGatewayEnd>,
}

#[napi]
impl HideAccepted {
    /// The size of the opening's answer, in bytes.
    #[napi(getter, catch_unwind)]
    pub fn want(&self) -> u32 {
        self.want
    }

    /// The MQTT CONNECT, for the broker, once.
    #[napi(catch_unwind)]
    pub fn take_connect(&mut self) -> napi::Result<Buffer> {
        self.connect.take().ok_or_else(|| err("taken"))
    }

    /// The session, once.
    #[napi(catch_unwind)]
    pub fn take_end(&mut self) -> napi::Result<HideGatewayEnd> {
        self.end.take().ok_or_else(|| err("taken"))
    }
}

/// A request the gateway read and owes an answer.
#[napi(object)]
pub struct HideRequest {
    /// The request's name.
    pub name: BigInt,
    /// The size of its answer, in bytes.
    pub want: u32,
    /// How long the answer may wait for stream bytes, in seconds.
    pub hold: u8,
}

/// The gateway's end of a session. A call that throws is a client that
/// broke the protocol: the session ends.
#[napi]
pub struct HideGatewayEnd {
    end: GatewayEnd,
}

#[napi]
impl HideGatewayEnd {
    /// The session's id, 16 bytes.
    #[napi(getter, catch_unwind)]
    pub fn id(&self) -> Buffer {
        self.end.id().to_vec().into()
    }

    /// Queues stream bytes from the broker.
    #[napi(catch_unwind)]
    pub fn send(&mut self, bytes: Buffer) {
        self.end.send(&bytes);
    }

    /// The stream bytes that arrived in order since the last call, for the
    /// broker.
    #[napi(catch_unwind)]
    pub fn take(&mut self) -> Buffer {
        self.end.take().into()
    }

    /// Ends the session: the next answer with room for it says so.
    #[napi(catch_unwind)]
    pub fn close(&mut self, reason: u8) {
        self.end.close(reason);
    }

    /// The reason the client gave for ending the session, once it has.
    #[napi(getter, catch_unwind)]
    pub fn closed(&self) -> Option<u8> {
        self.end.closed()
    }

    /// Requests read and not answered; 16 at most.
    #[napi(getter, catch_unwind)]
    pub fn in_flight(&self) -> u32 {
        count(self.end.in_flight())
    }

    /// Stream bytes the client has not acknowledged: stop reading the
    /// broker while this is a window or more.
    #[napi(getter, catch_unwind)]
    pub fn backlog(&self) -> u32 {
        count(self.end.backlog())
    }

    /// Stream bytes waiting for an answer to carry them.
    #[napi(getter, catch_unwind)]
    pub fn unsent(&self) -> u32 {
        count(self.end.unsent())
    }

    /// The opening's answer, exactly `want` bytes, once.
    #[napi(catch_unwind)]
    pub fn opening_answer(&mut self, want: u32) -> napi::Result<Buffer> {
        Ok(self
            .end
            .opening_answer(want, &mut OsEntropy)
            .map_err(err)?
            .into())
    }

    /// Reads a session request's body. `null`: it is not this session's to
    /// read (another id, nothing in it opens, or 16 answers are owed
    /// already); answer it as an unknown path and leave the session alone.
    #[napi(catch_unwind)]
    pub fn request(&mut self, body: Buffer) -> napi::Result<Option<HideRequest>> {
        let Some((id, area)) = hide::read_session_request(&body) else {
            return Ok(None);
        };
        if id != self.end.id() {
            return Ok(None);
        }
        Ok(self.end.request(area).map_err(err)?.map(|r| HideRequest {
            name: r.name.into(),
            want: r.want,
            hold: r.hold,
        }))
    }

    /// The answer to `request`, exactly the size it asked for.
    #[napi(catch_unwind)]
    pub fn answer(&mut self, request: HideRequest) -> napi::Result<Buffer> {
        let request = Request {
            name: name_of(&request.name)?,
            want: request.want,
            hold: request.hold,
        };
        Ok(self
            .end
            .answer(&request, &mut OsEntropy)
            .map_err(err)?
            .into())
    }

    /// The request named `name` went away before its answer was written.
    #[napi(catch_unwind)]
    pub fn dropped(&mut self, name: BigInt) -> napi::Result<()> {
        self.end.dropped(name_of(&name)?);
        Ok(())
    }
}

/// A client's opening, between its request and the answer.
#[napi]
pub struct HideOpening {
    opening: Option<Opening>,
    body: Option<Buffer>,
}

#[napi]
impl HideOpening {
    /// An opening to the gateway whose public key is `server`: its request
    /// is exactly `size` bytes and asks for an answer of `want`.
    #[napi(factory, catch_unwind)]
    pub fn start(
        server: GatewayPublicKey,
        want: u32,
        connect: Buffer,
        size: u32,
        window: u32,
    ) -> napi::Result<Self> {
        let server = ServerStaticPublic {
            key_id: server.key_id,
            x25519: server
                .x25519
                .as_ref()
                .try_into()
                .map_err(|_| err("x25519 is 32 bytes"))?,
            hqc: PublicKey::from_bytes(&server.hqc).map_err(err)?,
        };
        let (body, opening) = Opening::start(
            server,
            &HqcKem,
            want,
            &connect,
            wire::usize_from(size),
            wire::usize_from(window),
            &mut OsEntropy,
        )
        .map_err(err)?;
        Ok(Self {
            opening: Some(opening),
            body: Some(body.into()),
        })
    }

    /// The opening request's body, once.
    #[napi(catch_unwind)]
    pub fn take_body(&mut self) -> napi::Result<Buffer> {
        self.body.take().ok_or_else(|| err("taken"))
    }

    /// The session, from the opening's answer.
    #[napi(catch_unwind)]
    pub fn finish(&mut self, answer: Buffer) -> napi::Result<HideClientEnd> {
        let opening = self
            .opening
            .take()
            .ok_or_else(|| err("the opening is finished"))?;
        Ok(HideClientEnd {
            end: opening.finish(&answer).map_err(err)?,
        })
    }
}

/// A request a client made.
#[napi(object)]
pub struct HideSent {
    /// The request's name.
    pub name: BigInt,
    /// Its body.
    pub body: Buffer,
}

/// A client's end of a session.
#[napi]
pub struct HideClientEnd {
    end: ClientEnd,
}

#[napi]
impl HideClientEnd {
    /// The session's id, 16 bytes.
    #[napi(getter, catch_unwind)]
    pub fn id(&self) -> Buffer {
        self.end.id().to_vec().into()
    }

    /// Queues stream bytes for the gateway.
    #[napi(catch_unwind)]
    pub fn send(&mut self, bytes: Buffer) {
        self.end.send(&bytes);
    }

    /// The stream bytes that arrived in order since the last call.
    #[napi(catch_unwind)]
    pub fn take(&mut self) -> Buffer {
        self.end.take().into()
    }

    /// Ends the session: the next request with room for it says so.
    #[napi(catch_unwind)]
    pub fn close(&mut self, reason: u8) {
        self.end.close(reason);
    }

    /// The reason the gateway gave for ending the session, once it has.
    #[napi(getter, catch_unwind)]
    pub fn closed(&self) -> Option<u8> {
        self.end.closed()
    }

    /// Requests made and neither answered nor failed; 16 at most.
    #[napi(getter, catch_unwind)]
    pub fn in_flight(&self) -> u32 {
        count(self.end.in_flight())
    }

    /// Stream bytes the gateway has not acknowledged.
    #[napi(getter, catch_unwind)]
    pub fn backlog(&self) -> u32 {
        count(self.end.backlog())
    }

    /// Stream bytes waiting for a request to carry them.
    #[napi(getter, catch_unwind)]
    pub fn unsent(&self) -> u32 {
        count(self.end.unsent())
    }

    /// A request of exactly `size` bytes, whose answer will be `want` bytes
    /// and may be held for `hold` seconds.
    #[napi(catch_unwind)]
    pub fn request(&mut self, want: u32, hold: u8, size: u32) -> napi::Result<HideSent> {
        let (name, body) = self
            .end
            .request(want, hold, wire::usize_from(size), &mut OsEntropy)
            .map_err(err)?;
        Ok(HideSent {
            name: name.into(),
            body: body.into(),
        })
    }

    /// The body that answered the request named `name` with a 200. `false`:
    /// nothing in it opens, and the request counts as failed.
    #[napi(catch_unwind)]
    pub fn answered(&mut self, name: BigInt, body: Buffer) -> napi::Result<bool> {
        self.end.answered(name_of(&name)?, &body).map_err(err)
    }

    /// The request named `name` failed.
    #[napi(catch_unwind)]
    pub fn failed(&mut self, name: BigInt) -> napi::Result<()> {
        self.end.failed(name_of(&name)?);
        Ok(())
    }
}

/// What a run of a session's stream sorts into.
#[napi(object)]
pub struct HideSorted {
    /// For the broker, now.
    pub now: Buffer,
    /// The last presence publish that ended in these bytes, whole: the one
    /// to keep back, in place of any kept before it.
    pub presence: Option<Buffer>,
    /// The file packets that ended in these bytes, whole and in order: for
    /// the gateway's own [`HideFiles`], never for the broker.
    pub aside: Vec<Buffer>,
    /// The acknowledgements of the presence publishes that ended in these
    /// bytes and asked for one: for the client's stream, between two of
    /// the broker's packets.
    pub acks: Buffer,
}

/// Sorts the stream a hide session's requests bring into what the broker
/// gets now, the client's own presence, which the gateway keeps back a
/// while, and the packets that carry files, which are the gateway's. One
/// per session, fed every byte in order.
#[napi]
#[derive(Default)]
pub struct HidePresenceSplit {
    split: PresenceSplit,
}

#[napi]
impl HidePresenceSplit {
    /// A stream at its first byte after the CONNECT.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sorts the stream's next bytes.
    #[napi(catch_unwind)]
    pub fn push(&mut self, bytes: Buffer) -> HideSorted {
        let sorted = self.split.push(&bytes);
        HideSorted {
            now: sorted.now.into(),
            presence: sorted.presence.map(Into::into),
            aside: sorted.aside.into_iter().map(Into::into).collect(),
            acks: sorted.acks.into(),
        }
    }

    /// Whether what went to the broker so far ends between two packets.
    #[napi(getter)]
    pub fn between(&self) -> bool {
        self.split.between()
    }
}

/// A step of a request the gateway makes for a client's file.
#[napi(object)]
pub struct HideAsk {
    /// `putOpen`: open a PUT to `url` with exactly `headers`, for a body of
    /// `length` bytes; `putData`: write `bytes` into it, and end it when
    /// `last`; `putStop`: give it up, no answer is owed; `get`: read `most`
    /// bytes of `url` from `from`.
    pub kind: String,
    /// The client's job: echo it in the answer.
    pub job: BigInt,
    /// For `putOpen` and `get`: a URL under the gateway's media base.
    pub url: Option<String>,
    /// For `putOpen`: header names and values, as pairs.
    pub headers: Option<Vec<Vec<String>>>,
    /// For `putOpen`: the body's length.
    pub length: Option<u32>,
    /// For `putData`: the body's next bytes.
    pub bytes: Option<Buffer>,
    /// For `putData`: the body ends with them.
    pub last: Option<bool>,
    /// For `get`: the first byte asked for.
    pub from: Option<u32>,
    /// For `get`: the most to read.
    pub most: Option<u32>,
}

impl HideAsk {
    fn of(kind: &str, job: u64) -> Self {
        Self {
            kind: kind.to_owned(),
            job: BigInt::from(job),
            url: None,
            headers: None,
            length: None,
            bytes: None,
            last: None,
            from: None,
            most: None,
        }
    }
}

/// One hide session's files at the gateway: uploads being gathered,
/// passing through, pieces asked of the media domain, pieces still to
/// write into the client's stream (docs/architecture/hide-transport.md,
/// "Files"). It does no I/O: the gateway takes the step each [`HideAsk`]
/// names and says what came back.
#[napi]
pub struct HideFiles {
    files: GatewayFiles,
}

/// A count of file bytes as JS reads it: a session holds far less than
/// four gigabytes.
fn bytes_of(n: u64) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

#[napi]
impl HideFiles {
    /// A session's files. `base` is the media domain's origin; a gateway
    /// with none (an empty string) carries no file.
    #[napi(constructor)]
    pub fn new(base: String) -> Self {
        Self {
            files: GatewayFiles::new(&base),
        }
    }

    /// One file packet out of the client's stream. `free` is how many
    /// bytes the gateway can still hold across all its sessions. Returns
    /// the step to take, when there is one.
    #[napi(catch_unwind)]
    pub fn take(&mut self, packet: Buffer, free: u32) -> Option<HideAsk> {
        Some(match self.files.take(&packet, u64::from(free))? {
            Ask::PutOpen {
                job,
                url,
                headers,
                length,
            } => HideAsk {
                url: Some(url),
                headers: Some(headers.into_iter().map(|(k, v)| vec![k, v]).collect()),
                length: Some(bytes_of(length)),
                ..HideAsk::of("putOpen", job)
            },
            Ask::PutData { job, bytes, last } => HideAsk {
                bytes: Some(bytes.into()),
                last: Some(last),
                ..HideAsk::of("putData", job)
            },
            Ask::PutStop { job } => HideAsk::of("putStop", job),
            Ask::Get {
                job,
                url,
                from,
                most,
            } => HideAsk {
                url: Some(url),
                from: Some(bytes_of(from)),
                most: Some(bytes_of(most)),
                ..HideAsk::of("get", job)
            },
        })
    }

    /// The upload host's answer to a PUT, whenever it comes; status 0 when
    /// it gave none.
    #[napi(catch_unwind)]
    pub fn put_done(&mut self, job: BigInt, status: u32) -> napi::Result<()> {
        self.files
            .put_done(name_of(&job)?, u16::try_from(status).unwrap_or(0));
        Ok(())
    }

    /// The media domain's answer to a `get`: its status, the whole file's
    /// length and the bytes asked for; status 0 when it gave none.
    #[napi(catch_unwind)]
    pub fn got(&mut self, job: BigInt, status: u32, total: u32, body: Buffer) -> napi::Result<()> {
        self.files.got(
            name_of(&job)?,
            u16::try_from(status).unwrap_or(0),
            u64::from(total),
            body.to_vec(),
        );
        Ok(())
    }

    /// Packets for the client's stream, `room` bytes of them at most.
    #[napi(catch_unwind)]
    pub fn fill(&mut self, room: u32) -> Buffer {
        self.files.fill(usize::try_from(room).unwrap_or(0)).into()
    }

    /// Bytes of files this session keeps in memory or may come to.
    #[napi(getter)]
    pub fn held(&self) -> u32 {
        bytes_of(self.files.held())
    }

    /// Whether something waits to be written into the client's stream.
    #[napi(getter)]
    pub fn pending(&self) -> bool {
        self.files.pending()
    }

    /// Bytes of pieces that came from the media domain and are not written
    /// into the client's stream yet.
    #[napi(getter)]
    pub fn fetched(&self) -> u32 {
        bytes_of(self.files.fetched())
    }

    /// Lets go of every piece that came and is not written yet, and tells
    /// the client each of those downloads failed.
    #[napi(catch_unwind)]
    pub fn let_go(&mut self) {
        self.files.let_go();
    }
}

/// Follows the broker's stream of a hide session to know when it stands
/// between two packets: the only place where a file's packet may be
/// written into it.
#[napi]
#[derive(Default)]
pub struct HideEdge {
    edge: Edge,
}

#[napi]
impl HideEdge {
    /// A stream at its first byte.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// The stream's next bytes.
    #[napi(catch_unwind)]
    pub fn push(&mut self, bytes: Buffer) {
        self.edge.push(&bytes);
    }

    /// Whether the stream stands between two packets.
    #[napi(getter)]
    pub fn whole(&self) -> bool {
        self.edge.whole()
    }

    /// Whether the broker accepted the session: `null` until its answer to
    /// the CONNECT is whole, `false` for a refusal or anything else.
    #[napi(getter)]
    pub fn accepted(&self) -> Option<bool> {
        self.edge.accepted()
    }
}

/// Stream bytes written during a session on paper.
#[napi(object)]
pub struct ShapeWrite {
    /// When, in milliseconds from the opening.
    pub at: i64,
    /// How many stream bytes.
    pub bytes: u32,
    /// The person wrote it: it does not wait for the next burst.
    pub urgent: bool,
}

/// One request of a session on paper.
#[napi(object)]
pub struct ShapeShot {
    /// When it leaves, in milliseconds from the opening.
    pub at: i64,
    /// The size of its body.
    pub up: u32,
    /// The size of the answer it asks for.
    pub down: u32,
}

/// The requests of one hide session on paper: the apps' sending rule run
/// against a generator seeded with `seed`, for `millis` milliseconds, with
/// no network. `profile` is a profile's JSON, or nothing for the one built
/// into the apps; one that is not a whole profile counts as nothing.
/// `writes` are in the order of their time.
#[napi(catch_unwind)]
pub fn shape_simulate(
    profile: Option<String>,
    seed: BigInt,
    millis: i64,
    writes: Vec<ShapeWrite>,
) -> napi::Result<Vec<ShapeShot>> {
    let writes: Vec<shape::Write> = writes
        .iter()
        .map(|w| shape::Write {
            at: w.at,
            bytes: usize::try_from(w.bytes).unwrap_or(usize::MAX),
            urgent: w.urgent,
        })
        .collect();
    let shots = shape::simulate(profile.as_deref(), name_of(&seed)?, millis, &writes);
    Ok(shots
        .iter()
        .map(|s| ShapeShot {
            at: s.at,
            up: count(s.up),
            down: s.down,
        })
        .collect())
}
