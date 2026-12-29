//! The broker link in hide mode. The MQTT stream is the one every link
//! carries, but no connection is opened for it: it crosses the bodies of
//! ordinary HTTPS requests to the home server (hqh/1,
//! `docs/architecture/hide-transport.md`), which the shell makes with the
//! platform's own networking. The protocol crate reads and writes every
//! body; this module decides when one leaves.
//!
//! That rule is the plain one a carrier needs to work at all, and nothing
//! about it imitates anything: one request waits at the gateway for what the
//! broker sends, and what the client has to say leaves at once in others,
//! one at a time after a request was lost. The sending rule that draws sizes
//! and moments from a profile takes its place; no build offers hide mode
//! before it does.
//!
//! Hide never falls back. A link that cannot be opened is tried again, a
//! backoff step later, the same way in: this module never opens a connection
//! and never names the gateway.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hqchat_protocol::OsEntropy;
use hqchat_protocol::hide_ends::{ClientEnd, Opening};
use hqchat_protocol::noise::ServerStaticPublic;
use serde_json::Value;

use crate::core::Core;
use crate::effect::{ConnState, Effect};
use crate::http::Answer;
use crate::net::{Conn, KEEP_ALIVE_SECS, plain_path};

/// The size of an opening's body: the first message is about 14.7 kB.
const OPENING_BYTES: usize = 16 * 1024;
/// The size every answer is asked to have.
const ANSWER_BYTES: u32 = 16 * 1024;
/// Request bodies are a multiple of this.
const REQUEST_STEP: usize = 1024;
/// What a request carries beside stream bytes: the session id, the chunk's
/// header and tag, the acknowledgement, the answer's size, reports of loss.
const REQUEST_OVERHEAD: usize = 256;
/// Each data record's header, and the most bytes one record holds.
const RECORD_OVERHEAD: usize = 16;
const RECORD_BYTES: usize = 0xffff;
/// Requests under way at once, the one that waits included.
const MAX_REQUESTS: usize = 4;
/// Requests in a row that brought nothing back before the link is given up.
const MAX_FAILURES: u8 = 3;
/// How long the shell waits for an answer that is not held.
const ANSWER_WAIT_MS: u32 = 15_000;
/// A waiting request that came back with nothing sooner than this after it
/// left is followed by the next one only this long after it left: a gateway
/// that holds nothing is asked once a second, not in a loop.
const WAIT_GAP_MS: i64 = 1_000;
/// The bounds a served description is held to, whatever the server says.
const MAX_WINDOW: usize = 1024 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const MAX_HOLD_SECS: u8 = 60;
const MAX_IDLE_SECS: u16 = 3600;

/// What a body of the carrier under way is, for when its answer comes.
#[derive(Debug)]
pub(crate) enum Carried {
    /// The opening of the hide link `conn`.
    Opening { conn: u64 },
    /// The request `name` of the hide link `conn`; `waits` when it is the
    /// one left at the gateway for what the broker sends.
    Request { conn: u64, name: u64, waits: bool },
    /// The request that told the gateway a link is over: its answer says
    /// nothing.
    Goodbye,
}

/// The hide carrier, as `/auth/transport` describes it.
#[derive(Debug, Clone)]
pub(crate) struct HideInfo {
    /// The one path every body is posted to, on the home server.
    path: String,
    /// The gateway forgets a session this long after its last request.
    idle_secs: u16,
    /// How far either side sends past the last acknowledgement.
    window: usize,
    /// The longest the gateway holds an answer.
    hold_secs: u8,
    /// The largest body, either way.
    body: usize,
    /// The gateway's key: the one it serves for hqn/1.
    pub server: ServerStaticPublic,
}

/// One hide link: the opening under way, then the session's client end.
pub(crate) struct Link {
    opening: Option<Opening>,
    end: Option<ClientEnd>,
    /// A request is waiting at the gateway for what the broker sends.
    waiting: bool,
    /// When that request left.
    waiting_since: i64,
    /// The earliest the next waiting request leaves.
    wait_from: i64,
    /// No request leaves before this: set a moment ahead when one brought
    /// nothing back, so a network that answers nothing is not asked in a
    /// loop.
    quiet_until: i64,
    /// Requests whose answer has not come.
    in_flight: usize,
    /// Requests in a row that brought nothing back.
    failures: u8,
    /// The client wrote something that does not wait for the next request.
    urgent: bool,
}

/// Whether a pause that ends at `until` still holds at `now`. A pause is
/// never longer than [`WAIT_GAP_MS`]: one that seems to be is a device clock
/// that stepped back, and the link does not wait for it to catch up.
fn paused(until: i64, now: i64) -> bool {
    (1..=WAIT_GAP_MS).contains(&until.saturating_sub(now))
}

impl Link {
    /// When the link next has a request to make unasked: the end of the
    /// pause it is in, if it is in one.
    pub(crate) fn next_request(&self, now: i64) -> Option<i64> {
        self.end.as_ref()?;
        let waits = (!self.waiting).then_some(self.wait_from);
        let quiet = (!self.waiting || self.urgent).then_some(self.quiet_until);
        [waits, quiet]
            .into_iter()
            .flatten()
            .filter(|until| paused(*until, now))
            .max()
    }
}

/// The gateway key of a transport description.
pub(crate) fn parse_key(a: &Answer) -> Option<ServerStaticPublic> {
    let key = a.body.get("hqn")?.get("keys")?.as_array()?.first()?;
    let x25519: [u8; 32] = STANDARD
        .decode(key.get("x25519")?.as_str()?)
        .ok()?
        .try_into()
        .ok()?;
    let hqc = hqc::PublicKey::from_bytes(&STANDARD.decode(key.get("hqc")?.as_str()?).ok()?).ok()?;
    let key_id = u8::try_from(key.get("keyId")?.as_u64()?).ok()?;
    Some(ServerStaticPublic {
        key_id,
        x25519,
        hqc,
    })
}

/// The hide carrier of a transport description, held to this build's
/// bounds; `None` when the server describes none, or one no opening fits.
pub(crate) fn parse_hide(a: &Answer) -> Option<HideInfo> {
    // Only an answer that is the server's own describes anything.
    let h = a.body.get("hide").filter(|_| a.ok())?;
    let number = |field: &str| h.get(field).and_then(Value::as_u64);
    let size = |field: &str, most: usize| {
        number(field)
            .and_then(|n| usize::try_from(n).ok())
            .map(|n| n.min(most))
    };
    let path = h
        .get("path")?
        .as_str()
        .filter(|p| plain_path(p))?
        .to_owned();
    let body = size("body", MAX_BODY).filter(|b| *b >= OPENING_BYTES)?;
    let window = size("window", MAX_WINDOW).filter(|w| *w > 0)?;
    let idle_secs = u16::try_from(number("idle")?.min(u64::from(MAX_IDLE_SECS))).ok()?;
    let hold_secs = u8::try_from(number("hold")?.min(u64::from(MAX_HOLD_SECS))).ok()?;
    Some(HideInfo {
        path,
        idle_secs,
        window,
        hold_secs,
        body,
        server: parse_key(a)?,
    })
}

/// How many stream bytes the next request can take: what is unsent, as
/// far as the window lets it go past what is sent and not acknowledged.
fn room(end: &ClientEnd, window: usize) -> usize {
    let unsent = end.unsent();
    let in_flight = end.backlog().saturating_sub(unsent);
    unsent.min(window.saturating_sub(in_flight))
}

/// The size of a request's body that carries `bytes` stream bytes: room
/// for them and their framing, in whole steps, within the largest body.
fn request_size(bytes: usize, most: usize) -> usize {
    let records = (bytes / RECORD_BYTES).saturating_add(1);
    let needed = bytes
        .saturating_add(REQUEST_OVERHEAD)
        .saturating_add(records.saturating_mul(RECORD_OVERHEAD));
    needed
        .div_ceil(REQUEST_STEP)
        .saturating_mul(REQUEST_STEP)
        .clamp(REQUEST_STEP, most)
}

/// How an answer to a session request leaves the link.
enum Heard {
    /// The session is over: the gateway forgot it, or too many requests in
    /// a row brought nothing back.
    Ended,
    /// The request is lost; what it carried goes again.
    Lost,
    /// The answer was the gateway's.
    Answered,
}

impl Core {
    /// Opens a hide link: the CONNECT leaves inside the opening's body.
    pub(crate) fn hide_open(&mut self, id: u64, now: i64) {
        let Some(info) = self.net.hide.clone() else {
            // Nothing to open, and no other way in is tried: the description
            // is read again a backoff step later.
            self.emit(Effect::Dropped {
                reason: "the server describes no hide connection".into(),
            });
            self.net.transport_fetched = false;
            return self.retry_later(now);
        };
        let keep_alive = info.idle_secs.max(KEEP_ALIVE_SECS);
        let kem = self.kem;
        let opening = self.connect_bytes(keep_alive, now).and_then(|connect| {
            Opening::start(
                info.server,
                &kem,
                ANSWER_BYTES,
                &connect,
                OPENING_BYTES,
                info.window,
                &mut OsEntropy,
            )
            .ok()
        });
        let Some((body, opening)) = opening else {
            // No CONNECT can be signed with what the sign-in gave.
            return self.retry_later(now);
        };
        let mut conn = Conn::new(id, now);
        conn.opened = true;
        conn.hide = Some(Box::new(Link {
            opening: Some(opening),
            end: None,
            waiting: false,
            waiting_since: now,
            wait_from: now,
            quiet_until: now,
            in_flight: 0,
            failures: 0,
            urgent: false,
        }));
        self.net.conn = Some(conn);
        self.emit(Effect::Connection(ConnState::Connecting));
        self.carry(
            info.path,
            Carried::Opening { conn: id },
            body,
            ANSWER_WAIT_MS,
        );
        self.schedule(now);
    }

    /// Asks the shell to post one body to the carrier's path.
    fn carry(&mut self, path: String, carried: Carried, body: Vec<u8>, wait_ms: u32) {
        // One counter names every request the shell makes, of either kind.
        self.http_next = self.http_next.wrapping_add(1);
        let req = self.http_next;
        self.net.carried.insert(req, carried);
        self.emit(Effect::Carry {
            req,
            path,
            body,
            wait_ms,
        });
    }

    /// The link's hide state, when `conn` is the link and a hide one.
    fn hide_link(&mut self, conn: u64) -> Option<&mut Link> {
        self.net
            .conn
            .as_mut()
            .filter(|c| c.id == conn)
            .and_then(|c| c.hide.as_deref_mut())
    }

    /// The answer to a body of the carrier.
    pub(crate) fn on_carried(&mut self, carried: Carried, status: u16, body: &[u8], now: i64) {
        match carried {
            Carried::Opening { conn } => self.hide_opened(conn, status, body, now),
            Carried::Request { conn, name, waits } => {
                self.hide_answered(conn, name, waits, status, body, now);
            }
            Carried::Goodbye => {}
        }
    }

    fn hide_opened(&mut self, conn: u64, status: u16, body: &[u8], now: i64) {
        let Some(link) = self.hide_link(conn) else {
            // The link it was for is gone.
            return;
        };
        let end = link
            .opening
            .take()
            .filter(|_| status == 200)
            .and_then(|opening| opening.finish(body).ok());
        if end.is_none() {
            // Refused, unanswered, or answered by something that is not the
            // gateway: the same door again, a backoff step later.
            return self.closed(conn, now, true);
        }
        link.end = end;
        self.hide_read(conn, now);
    }

    fn hide_answered(
        &mut self,
        conn: u64,
        name: u64,
        waits: bool,
        status: u16,
        body: &[u8],
        now: i64,
    ) {
        let heard = self.hide_link(conn).and_then(|link| {
            link.in_flight = link.in_flight.saturating_sub(1);
            if waits {
                link.waiting = false;
            }
            let end = link.end.as_mut()?;
            let answered = match status {
                200 => end.answered(name, body).ok(),
                // No answer came: the request is lost, the session may live.
                0 => Some(false),
                // The answer of an unknown path: the gateway holds no such
                // session.
                _ => None,
            };
            Some(match answered {
                None => Heard::Ended,
                Some(true) => {
                    link.failures = 0;
                    Heard::Answered
                }
                Some(false) => {
                    end.failed(name);
                    link.failures = link.failures.saturating_add(1);
                    if link.failures >= MAX_FAILURES {
                        Heard::Ended
                    } else {
                        // What it carried goes again, and not at once.
                        link.urgent = true;
                        link.quiet_until = now.saturating_add(WAIT_GAP_MS);
                        Heard::Lost
                    }
                }
            })
        });
        match heard {
            // The link it was for is gone.
            None => return,
            Some(Heard::Ended) => return self.closed(conn, now, true),
            Some(Heard::Lost) => {}
            Some(Heard::Answered) => {
                let brought = self.hide_read(conn, now);
                if let Some(link) = self.hide_link(conn)
                    && waits
                    && !brought
                {
                    link.wait_from = link.waiting_since.saturating_add(WAIT_GAP_MS);
                }
            }
        }
        self.net.hide_flush = Some(now);
        self.schedule(now);
    }

    /// Hands the stream bytes the session holds to the MQTT decoder, and
    /// ends the link the gateway closed. Whether bytes came.
    fn hide_read(&mut self, conn: u64, now: i64) -> bool {
        let link = self.net.conn.as_mut().filter(|c| c.id == conn);
        let read = link.and_then(|c| {
            let end = c.hide.as_mut()?.end.as_mut()?;
            let bytes = end.take();
            let closed = end.closed().is_some();
            c.last_read = now;
            c.mqtt.push(&bytes);
            Some((!bytes.is_empty(), closed))
        });
        let (brought, closed) = read.unwrap_or_default();
        self.on_stream(conn, false, now);
        if closed {
            // The broker closed the stream behind the gateway.
            self.closed(conn, now, true);
        }
        self.net.hide_flush = Some(now);
        brought
    }

    /// Writes stream bytes to the hide link; `urgent` ones do not wait for
    /// the next request. False when the link has no session yet.
    pub(crate) fn hide_send(&mut self, bytes: &[u8], urgent: bool, now: i64) -> bool {
        let sent = self.net.conn.as_mut().and_then(|c| {
            let link = c.hide.as_mut()?;
            link.end.as_mut()?.send(bytes);
            link.urgent |= urgent;
            c.last_write = now;
            Some(())
        });
        if sent.is_some() && urgent {
            self.net.hide_flush = Some(now);
        }
        sent.is_some()
    }

    /// Makes the requests the link owes, once at the end of a call into the
    /// engine: however many packets the call wrote, they leave together.
    pub(crate) fn hide_flush(&mut self) {
        let Some(now) = self.net.hide_flush.take() else {
            return;
        };
        let link = self
            .net
            .conn
            .as_mut()
            .and_then(|c| Some((c.id, c.hide.as_mut()?)));
        let (Some(info), Some((conn, link))) = (self.net.hide.as_ref(), link) else {
            // The link ended in this very call.
            return;
        };
        let Some(end) = link.end.as_mut() else {
            // The opening is under way.
            return;
        };
        if paused(link.quiet_until, now) {
            return self.schedule(now);
        }
        let mut out = Vec::new();
        // After a lost request, one at a time until an answer comes, beside
        // the one that waits: a network that answers nothing is not asked
        // several times over.
        let probing = link.failures > 0;
        let mut alone = link.in_flight == if link.waiting { 1 } else { 0 };
        // What is urgent leaves at once, in requests answered at once: each
        // answer brings the acknowledgement that lets more through. A shut
        // window means such a request is under way.
        while link.urgent && link.in_flight < MAX_REQUESTS && (!probing || alone) {
            let bytes = room(end, info.window);
            let made = (bytes > 0)
                .then(|| {
                    let size = request_size(bytes, info.body);
                    end.request(ANSWER_BYTES, 0, size, &mut OsEntropy).ok()
                })
                .flatten();
            let Some((name, body)) = made else {
                break;
            };
            link.in_flight = link.in_flight.saturating_add(1);
            alone = false;
            out.push((name, body, false, ANSWER_WAIT_MS));
        }
        // What stays unsent waits for an acknowledgement, and is still urgent.
        link.urgent = link.urgent && end.unsent() > 0;
        // One request waits at the gateway for what the broker sends. It
        // takes with it what was not urgent: a keep-alive rides it.
        if !link.waiting
            && !paused(link.wait_from, now)
            && (!probing || alone)
            && let Ok((name, body)) = end.request(
                ANSWER_BYTES,
                info.hold_secs,
                request_size(room(end, info.window), info.body),
                &mut OsEntropy,
            )
        {
            link.waiting = true;
            link.waiting_since = now;
            link.in_flight = link.in_flight.saturating_add(1);
            let wait = u32::from(info.hold_secs)
                .saturating_mul(1000)
                .saturating_add(ANSWER_WAIT_MS);
            out.push((name, body, true, wait));
        }
        let path = info.path.clone();
        for (name, body, waits, wait_ms) in out {
            let carried = Carried::Request { conn, name, waits };
            self.carry(path.clone(), carried, body, wait_ms);
        }
        self.schedule(now);
    }

    /// Says `close` to the gateway when `conn` is a hide link with a session,
    /// so the broker learns at once that this client left. Whether `conn` is
    /// a hide link: there is no connection for the shell to close.
    pub(crate) fn hide_goodbye(&mut self, conn: u64) -> bool {
        let Some(link) = self.hide_link(conn) else {
            return false;
        };
        let body = link
            .end
            .as_mut()
            .filter(|end| end.closed().is_none())
            .and_then(|end| {
                end.close(0);
                end.request(ANSWER_BYTES, 0, REQUEST_STEP, &mut OsEntropy)
                    .ok()
            });
        let path = self.net.hide.as_ref().map(|h| h.path.clone());
        if let (Some((_, body)), Some(path)) = (body, path) {
            self.carry(path, Carried::Goodbye, body, ANSWER_WAIT_MS);
        }
        true
    }
}
