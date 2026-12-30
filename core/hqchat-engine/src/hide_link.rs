//! The broker link in hide mode. The MQTT stream is the one every link
//! carries, but no connection is opened for it: it crosses the bodies of
//! ordinary HTTPS requests to the home server (hqh/1,
//! `docs/architecture/hide-transport.md`), which the shell makes with the
//! platform's own networking. The protocol crate reads and writes every
//! body; this module decides when one leaves.
//!
//! When, and how large, is the sending rule's to say (`hide_sender.rs`): it
//! draws every request of the session from the profile of the app that is
//! imitated, and this module fills each with what is waiting. No request is
//! held at the gateway: what the broker sends comes back in the answer of
//! the next request the rule was going to make anyway, so no moment on the
//! wire is set by someone else's message. After a request was lost, one
//! goes at a time until an answer comes.
//!
//! Hide never falls back. A link that cannot be opened is tried again, a
//! backoff step later, the same way in: this module never opens a connection
//! and never names the gateway.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hqchat_protocol::OsEntropy;
use hqchat_protocol::hide_ends::{ClientEnd, Opening};
use hqchat_protocol::hide_files::{ClientFiles, Done};
use hqchat_protocol::noise::ServerStaticPublic;
use serde_json::Value;

use crate::core::Core;
use crate::effect::{ConnState, Effect};
use crate::hide_profile::Profile;
use crate::hide_sender::{OPENING_BYTES, Sender};
use crate::http::Answer;
use crate::net::{Conn, KEEP_ALIVE_SECS, plain_path};

/// Requests under way at once: under the sixteen the carrier allows.
const MAX_REQUESTS: usize = 12;
/// Requests in a row that brought nothing back before the link is given up.
const MAX_FAILURES: u8 = 3;
/// How long the shell waits for an answer.
const ANSWER_WAIT_MS: u32 = 15_000;
/// An answer that brought this share of its size in stream bytes was full:
/// the gateway may hold more, and "load more" follows.
const FULL: (u64, u64) = (7, 8);
/// The bounds a served description is held to, whatever the server says.
const MAX_WINDOW: usize = 1024 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const MAX_IDLE_SECS: u16 = 3600;

/// What a body of the carrier under way is, for when its answer comes.
#[derive(Debug)]
pub(crate) enum Carried {
    /// The opening of the hide link `conn`.
    Opening { conn: u64 },
    /// The request `name` of the hide link `conn`.
    Request { conn: u64, name: u64 },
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
    /// The largest body, either way.
    body: usize,
    /// The gateway's key: the one it serves for hqn/1.
    pub server: ServerStaticPublic,
    /// What the session imitates: the served profile, or the built-in one.
    profile: Profile,
    /// Whether the gateway makes a file's requests for its clients.
    files: bool,
}

/// One hide link: the opening under way, then the session's client end.
pub(crate) struct Link {
    opening: Option<Opening>,
    end: Option<ClientEnd>,
    /// When each request leaves, and how large it is.
    sender: Sender,
    /// Requests whose answer has not come.
    in_flight: usize,
    /// Requests in a row that brought nothing back.
    failures: u8,
    /// Something the person wrote has not all left.
    pressing: bool,
    /// What the answers of the burst under way were asked to be, and the
    /// stream bytes they brought so far.
    asked_down: u64,
    brought_down: u64,
    /// The files crossing the session: slices still to write, and what is
    /// expected back.
    files: ClientFiles,
    /// The last moment the link was told of.
    seen: i64,
}

/// What a request's own bytes take of its body, at most: a file's slices
/// fill the rest.
const REQUEST_OVERHEAD: usize = 128;

/// Whether no request can leave whatever the rule says: too many are under
/// way, or one is and the last was lost. An answer ends it.
fn held_back(in_flight: usize, failures: u8) -> bool {
    in_flight >= MAX_REQUESTS || (failures > 0 && in_flight > 0)
}

impl Link {
    /// When the link next has a request to make: the rule's next moment,
    /// unless only an answer can let one leave.
    pub(crate) fn next_request(&self) -> Option<i64> {
        self.end.as_ref()?;
        (!held_back(self.in_flight, self.failures)).then(|| self.sender.wake())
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
    // No answer is held, but a description says how long one could be.
    number("hold")?;
    let files = h.get("files").and_then(Value::as_bool).unwrap_or(false);
    let profile = h
        .get("profile")
        .and_then(Profile::parse)
        .unwrap_or_else(Profile::built_in);
    Some(HideInfo {
        path,
        idle_secs,
        window,
        body,
        server: parse_key(a)?,
        profile,
        files,
    })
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
        // The session's rule, and its first request: the opening.
        let (sender, first) = Sender::new(info.profile, info.body, now, &mut OsEntropy);
        let opening = self.connect_bytes(keep_alive, now).and_then(|connect| {
            Opening::start(
                info.server,
                &kem,
                first.down,
                &connect,
                first.up,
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
            sender,
            in_flight: 0,
            failures: 0,
            pressing: false,
            asked_down: 0,
            brought_down: 0,
            files: ClientFiles::new(),
            seen: now,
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
            Carried::Request { conn, name } => {
                self.hide_answered(conn, name, status, body, now);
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

    fn hide_answered(&mut self, conn: u64, name: u64, status: u16, body: &[u8], now: i64) {
        let heard = self.hide_link(conn).and_then(|link| {
            link.seen = now;
            link.in_flight = link.in_flight.saturating_sub(1);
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
                        // What it carried goes again soon, and is followed
                        // up as what the person wrote is.
                        link.sender.retry(now, &mut OsEntropy);
                        link.pressing = true;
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
                let brought = u64::try_from(self.hide_read(conn, now)).unwrap_or(u64::MAX);
                if let Some(link) = self.hide_link(conn) {
                    link.brought_down = link.brought_down.saturating_add(brought);
                    // Every answer of the burst is in: when together they
                    // came back nearly full, or a file is still on its way
                    // down, there is more to bring.
                    let over = link.in_flight == 0 && link.sender.between_bursts();
                    let full = link.asked_down > 0
                        && link.brought_down.saturating_mul(FULL.1)
                            >= link.asked_down.saturating_mul(FULL.0);
                    if over && (full || link.files.expecting()) {
                        link.asked_down = 0;
                        link.sender.more_down(now, &mut OsEntropy);
                    }
                }
            }
        }
        self.net.hide_flush = Some(now);
        self.schedule(now);
    }

    /// Hands the stream bytes the session holds to the MQTT decoder, and
    /// ends the link the gateway closed. How many bytes came.
    fn hide_read(&mut self, conn: u64, now: i64) -> usize {
        let link = self.net.conn.as_mut().filter(|c| c.id == conn);
        let read = link.and_then(|c| {
            let end = c.hide.as_mut()?.end.as_mut()?;
            let bytes = end.take();
            let closed = end.closed().is_some();
            c.last_read = now;
            c.mqtt.push(&bytes);
            Some((bytes.len(), closed))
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

    /// Writes stream bytes to the hide link. What the person wrote
    /// (`urgent`) is a tap: a page opens within the deadline and carries
    /// it. The rest rides the next request, whenever that is. False when
    /// the link has no session yet.
    pub(crate) fn hide_send(&mut self, bytes: &[u8], urgent: bool, now: i64) -> bool {
        let sent = self.net.conn.as_mut().and_then(|c| {
            let link = c.hide.as_mut()?;
            let end = link.end.as_mut()?;
            end.send(bytes);
            link.seen = now;
            if urgent {
                link.sender.tap(now, &mut OsEntropy);
                link.pressing = true;
            }
            c.last_write = now;
            Some(())
        });
        if sent.is_some() {
            self.net.hide_flush = Some(now);
        }
        sent.is_some()
    }

    /// The person came back to the app, or left it: the rule scrolls for
    /// someone who is there and only fetches for someone who is not. Coming
    /// back is a tap, as writing is; for someone who never left it only
    /// makes the stay longer.
    pub(crate) fn hide_there(&mut self, there: bool, now: i64) {
        let link = self.net.conn.as_mut().and_then(|c| c.hide.as_mut());
        if let Some(link) = link {
            link.seen = now;
            if there && link.sender.is_there(now) {
                link.sender.act(now, &mut OsEntropy);
            } else if there {
                link.sender.tap(now, &mut OsEntropy);
            } else {
                link.sender.left(now);
            }
            self.net.hide_flush = Some(now);
        }
    }

    /// Makes the requests whose moment has come, once at the end of a call
    /// into the engine: each is the size the rule drew, filled with what is
    /// waiting and then with filler.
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
        let mut out = Vec::new();
        while !held_back(link.in_flight, link.failures) {
            let fresh = link.sender.between_bursts();
            let Some(shot) = link.sender.due(now, &mut OsEntropy) else {
                break;
            };
            if fresh {
                // The first request of a burst: its answers are counted
                // from here.
                link.asked_down = 0;
                link.brought_down = 0;
            }
            link.asked_down = link.asked_down.saturating_add(u64::from(shot.down));
            // What the stream has waiting goes first; a file's slices fill
            // the room that is left, so a message never waits behind a file.
            let room = shot
                .up
                .saturating_sub(end.unsent())
                .saturating_sub(REQUEST_OVERHEAD);
            if link.files.pending() {
                end.send(&link.files.fill(room));
            }
            // A request the carrier cannot make is one the burst goes
            // without.
            if let Ok((name, body)) = end.request(shot.down, 0, shot.up, &mut OsEntropy) {
                link.in_flight = link.in_flight.saturating_add(1);
                out.push((name, body));
            }
        }
        // What the person wrote and the burst could not take follows in a
        // post, at once. What nobody waits for causes no burst: it rides the
        // ones that come.
        link.seen = now;
        link.pressing = link.pressing && (end.unsent() > 0 || link.files.pending());
        if !out.is_empty() && link.pressing && link.sender.between_bursts() {
            link.sender.more_up(now, &mut OsEntropy);
        }
        let path = info.path.clone();
        for (name, body) in out {
            let carried = Carried::Request { conn, name };
            self.carry(path.clone(), carried, body, ANSWER_WAIT_MS);
        }
        self.schedule(now);
    }

    /// The hide link when it has a session and a gateway that carries files.
    fn hide_files(&mut self) -> Option<&mut Link> {
        let carries = self.net.hide.as_ref().is_some_and(|h| h.files);
        self.net
            .conn
            .as_mut()
            .and_then(|c| c.hide.as_deref_mut())
            .filter(|link| carries && link.end.is_some())
    }

    /// Sends a file to the upload host through the gateway: in hide mode
    /// nothing leaves the carrier. Sending a file is something the person
    /// did, so a page opens for it, and posts follow until it has left.
    /// With no session, or a gateway that carries no file, the upload fails
    /// as on a network that is down: the next link takes it up again.
    pub(crate) fn hide_upload(
        &mut self,
        job: u64,
        url: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
    ) {
        let Some(link) = self.hide_files() else {
            return self.on_uploaded(job, 0, 0);
        };
        let now = link.seen;
        link.files.upload(job, url, headers, body);
        link.sender.tap(now, &mut OsEntropy);
        link.pressing = true;
        self.net.hide_flush = Some(now);
    }

    /// Asks the gateway for a file of the media domain. A file the person
    /// asked for is a tap; one fetched because a message arrived rides the
    /// requests that come. Either way its bytes come in the answers of
    /// requests that were leaving anyway.
    pub(crate) fn hide_download(&mut self, job: u64, url: &str, max: u64) {
        let asked = !self.net.slow;
        let Some(link) = self.hide_files() else {
            return self.on_downloaded(job, 0, &[]);
        };
        let now = link.seen;
        link.files.download(job, url, max);
        if asked {
            link.sender.tap(now, &mut OsEntropy);
        }
        self.net.hide_flush = Some(now);
    }

    /// A file packet the gateway wrote into the stream.
    pub(crate) fn hide_file_packet(&mut self, topic: &str, payload: &[u8], now: i64) {
        let done = self
            .net
            .conn
            .as_mut()
            .and_then(|c| c.hide.as_mut())
            .and_then(|link| link.files.take(topic, payload));
        if let Some(done) = done {
            self.hide_file_done(done, now);
        }
    }

    fn hide_file_done(&mut self, done: Done, now: i64) {
        match done {
            Done::Uploaded { job, status } => self.on_uploaded(job, status, now),
            Done::Downloaded { job, status, body } => self.on_downloaded(job, status, &body),
        }
    }

    /// The session a link's files were crossing is gone: each ends as it
    /// would on a network that went down.
    pub(crate) fn hide_files_lost(&mut self, link: &mut Link, now: i64) {
        for done in link.files.fail() {
            self.hide_file_done(done, now);
        }
    }

    /// Says `close` to the gateway when `conn` is a hide link with a session,
    /// so the broker learns at once that this client left. Whether `conn` is
    /// a hide link: there is no connection for the shell to close.
    pub(crate) fn hide_goodbye(&mut self, conn: u64) -> bool {
        let Some(link) = self.hide_link(conn) else {
            return false;
        };
        // One last request, the size of a fetch.
        let (up, down) = link.sender.single(&mut OsEntropy);
        let body = link
            .end
            .as_mut()
            .filter(|end| end.closed().is_none())
            .and_then(|end| {
                end.close(0);
                end.request(down, 0, up, &mut OsEntropy).ok()
            });
        let path = self.net.hide.as_ref().map(|h| h.path.clone());
        if let (Some((_, body)), Some(path)) = (body, path) {
            self.carry(path, Carried::Goodbye, body, ANSWER_WAIT_MS);
        }
        true
    }
}
