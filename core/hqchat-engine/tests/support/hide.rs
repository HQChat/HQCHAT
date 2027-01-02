//! The gateway's side of the hide carrier, for the fake server: what
//! `services/server/src/gateway/hide.ts` does. A session is one MQTT stream
//! to the fake broker; a request that asks to be held waits here until the
//! broker writes, or until a test says its hold is over.

use std::collections::HashMap;

use hqchat_protocol::hide::{self, SessionId};
use hqchat_protocol::hide_ends::{Accepting, GatewayEnd, Limits, Request};
use hqchat_protocol::hide_files::{Ask, Edge, GatewayFiles};
use hqchat_protocol::hide_presence::PresenceSplit;
use hqchat_protocol::{HqcKem, Kem, OsEntropy};

use super::FakeServer;
use super::broker::{Dial, Out};

/// The answer every refusal gets: the API's to a path it does not serve.
const UNKNOWN_PATH: (u16, &[u8]) = (404, br#"{"error":"not found"}"#);
/// The connections the gateway opens to the broker are numbered from here,
/// apart from the ones a client's shell opens.
const FIRST_CONN: u64 = 1_000_000;

/// An upload passing through the fake gateway: where it goes, its headers,
/// and what came so far, for the fake upload host to check when it is whole.
struct Put {
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

struct Session {
    profile: String,
    conn: u64,
    end: GatewayEnd,
    /// The broker closed the stream: the next answer says so.
    closing: bool,
    /// That answer left: the session is over.
    told: bool,
    /// Requests waiting for stream bytes: the engine's request id and the
    /// request as the carrier names it.
    held: Vec<(u64, Request)>,
    /// Takes the file packets out of the client's stream.
    split: PresenceSplit,
    /// The files the gateway fetches and sends for this client.
    files: GatewayFiles,
    /// Uploads under way: where each goes, its headers, what came so far.
    puts: HashMap<u64, Put>,
    /// Whether the broker's stream stands between two packets.
    edge: Edge,
    /// Acknowledgements of the client's presence, still to write.
    acks: Vec<u8>,
    /// The presence taken out of the stream, until the stream stands
    /// between two packets.
    word: Option<Vec<u8>>,
}

/// The media domain the fake gateway fetches under, and the room it has.
const MEDIA_BASE: &str = "https://media.test";
const FILES_FREE: u64 = 1 << 30;
/// What an answer's own bytes take of its body, at most.
const ANSWER_OVERHEAD: usize = 128;

/// The carrier, as the fake server runs it.
pub struct HideGate {
    /// What `/auth/transport` says of it.
    pub path: String,
    pub idle: u64,
    pub window: u64,
    pub hold: u64,
    pub body: u64,
    sessions: HashMap<SessionId, Session>,
    next_conn: u64,
    /// Every body is answered as an unknown path.
    pub refuse: bool,
    /// No body is answered at all.
    pub silent: bool,
    /// How many of the next session requests are lost on their way.
    pub lose: u32,
    /// A request that asks to be held is answered at once instead.
    pub hold_nothing: bool,
    /// Answers wait in `delayed` until a test hands them over.
    pub slow: bool,
    delayed: Vec<Carried>,
    /// Openings that went through, and session requests answered.
    pub opened: usize,
    pub answered: usize,
    /// The profile served with the description, when a test sets one.
    pub profile: Option<serde_json::Value>,
    /// The bytes of every answer given, openings included.
    pub down_bytes: usize,
    /// Whether the gateway makes a file's requests for its clients.
    pub files: bool,
    /// The presence publishes the filter handed over to keep back, and how
    /// many it acknowledged in the broker's place.
    pub presence: Vec<Vec<u8>>,
    pub acked: usize,
}

impl HideGate {
    fn new() -> Self {
        Self {
            path: "/sync".into(),
            idle: 300,
            window: 256 * 1024,
            hold: 60,
            body: 256 * 1024,
            sessions: HashMap::new(),
            next_conn: FIRST_CONN,
            refuse: false,
            silent: false,
            lose: 0,
            hold_nothing: false,
            slow: false,
            delayed: Vec::new(),
            opened: 0,
            answered: 0,
            profile: None,
            down_bytes: 0,
            files: true,
            presence: Vec::new(),
            acked: 0,
        }
    }

    /// Live sessions.
    pub fn sessions(&self) -> usize {
        self.sessions.len()
    }

    /// Requests being held.
    pub fn held(&self) -> usize {
        self.sessions.values().map(|s| s.held.len()).sum()
    }
}

/// An answer for the request the engine numbered `.0`.
pub type Carried = (u64, u16, Vec<u8>);

impl FakeServer {
    /// Turns the hide carrier on, on the gateway's keys.
    pub fn enable_hide(&mut self) {
        if self.broker.gateway.is_none() {
            self.enable_hqn();
        }
        self.hide = Some(HideGate::new());
    }

    /// The carrier, to set how it behaves.
    pub fn gate(&mut self) -> &mut HideGate {
        self.hide.as_mut().expect("the carrier is on")
    }

    /// One body posted to `path`. `None` when the answer is being held.
    pub fn carry(
        &mut self,
        profile: &str,
        req: u64,
        path: &str,
        body: &[u8],
    ) -> Option<(u16, Vec<u8>)> {
        let unknown = Some((UNKNOWN_PATH.0, UNKNOWN_PATH.1.to_vec()));
        let Some(gate) = self.hide.as_mut() else {
            return unknown;
        };
        if gate.silent {
            return Some((0, Vec::new()));
        }
        if gate.refuse || path != gate.path {
            return unknown;
        }
        let session =
            hide::read_session_request(body).filter(|(id, _)| gate.sessions.contains_key(*id));
        let Some((id, area)) = session else {
            let answer = self.hide_opening(profile, body).or(unknown);
            let gate = self.hide.as_mut()?;
            gate.down_bytes += answer.as_ref().map_or(0, |(_, body)| body.len());
            if gate.slow {
                gate.delayed
                    .extend(answer.map(|(status, body)| (req, status, body)));
                return None;
            }
            return answer;
        };
        if gate.lose > 0 {
            gate.lose -= 1;
            return Some((0, Vec::new()));
        }
        let id = *id;
        let s = gate.sessions.get_mut(&id)?;
        let request = match s.end.request(area) {
            Ok(Some(request)) => request,
            Ok(None) => return unknown,
            Err(_) => {
                let s = gate.sessions.remove(&id)?;
                self.mqtt_closed(&s.profile, s.conn);
                return unknown;
            }
        };
        let (owner, conn, up) = (s.profile.clone(), s.conn, s.end.take());
        // File packets are the gateway's.
        let sorted = s.split.push(&up);
        let asks: Vec<Ask> = sorted
            .aside
            .iter()
            .filter_map(|packet| s.files.take(packet, FILES_FREE))
            .collect();
        let mut up = sorted.now;
        gate.acked += sorted.acks.len() / 4;
        s.acks.extend(sorted.acks);
        gate.presence.extend(sorted.presence.clone());
        // Presence is not delayed here, but it goes between two packets only.
        s.word = sorted.presence.or(s.word.take());
        if s.split.between() {
            up.extend(s.word.take().unwrap_or_default());
        }
        self.mqtt_bytes(&owner, conn, &up);
        for ask in asks {
            self.hide_fetch(&id, ask);
        }
        self.hide_fill(&id);
        let gate = self.hide.as_mut()?;
        let s = gate.sessions.get_mut(&id)?;
        // Broker bytes first; a file's slices fill what the answer has left.
        if s.edge.whole() {
            // What the gateway acknowledged itself goes first.
            let acks = std::mem::take(&mut s.acks);
            s.end.send(&acks);
            let room = usize::try_from(request.want)
                .unwrap_or(0)
                .saturating_sub(s.end.unsent())
                .saturating_sub(ANSWER_OVERHEAD);
            let slices = s.files.fill(room);
            s.end.send(&slices);
        }
        let wait = request.hold > 0 && !gate.hold_nothing && s.end.unsent() == 0 && !s.closing;
        if wait {
            s.held.push((req, request));
            return None;
        }
        let answer = s.end.answer(&request, &mut OsEntropy).ok()?;
        s.told = s.closing;
        gate.answered += 1;
        gate.down_bytes += answer.len();
        if gate.slow {
            gate.delayed.push((req, 200, answer));
            return None;
        }
        self.hide_reap(&id);
        Some((200, answer))
    }

    fn hide_opening(&mut self, profile: &str, body: &[u8]) -> Option<(u16, Vec<u8>)> {
        let keys = self.broker.gateway.clone()?;
        let (key_id, msg1) = hide::read_opening_request(body).ok()?;
        if key_id != keys.key_id {
            return None;
        }
        let (ct, accepting) = Accepting::start(keys.clone(), msg1).ok()?;
        let secret = HqcKem.decapsulate(&keys.hqc.secret, &ct).ok()?;
        let gate = self.hide.as_mut()?;
        // What it advertises may be more than it gives.
        let limits = Limits {
            window: usize::try_from(gate.window)
                .unwrap_or(usize::MAX)
                .min(1 << 20),
            max_want: u32::try_from(gate.body).unwrap_or(u32::MAX).min(1 << 20),
        };
        let accepted = accepting.finish(&secret, limits, &mut OsEntropy).ok()?;
        let conn = gate.next_conn;
        gate.next_conn += 1;
        let id = *accepted.end.id();
        gate.sessions.insert(
            id,
            Session {
                profile: profile.to_owned(),
                conn,
                end: accepted.end,
                closing: false,
                told: false,
                held: Vec::new(),
                split: PresenceSplit::new(),
                files: GatewayFiles::new(if gate.files { MEDIA_BASE } else { "" }),
                puts: HashMap::new(),
                edge: Edge::new(),
                acks: Vec::new(),
                word: None,
            },
        );
        gate.opened += 1;
        self.mqtt_open(profile, conn, &Dial::Ws("/mqtt".into()));
        self.mqtt_bytes(profile, conn, &accepted.connect);
        self.hide_fill(&id);
        let s = self.hide.as_mut()?.sessions.get_mut(&id)?;
        let answer = s.end.opening_answer(accepted.want, &mut OsEntropy).ok()?;
        s.told = s.closing;
        self.hide_reap(&id);
        Some((200, answer))
    }

    /// Takes the step a client's file needs, against the fake media
    /// domain, and tells the session's files what came back. An upload's
    /// bytes go on as they come; the fake upload host checks the body when
    /// it is whole.
    fn hide_fetch(&mut self, id: &SessionId, ask: Ask) {
        match ask {
            Ask::PutOpen {
                job,
                url,
                headers,
                length,
            } => {
                let empty = length == 0;
                if let Some((_, puts)) = self.hide_files_of(id) {
                    let put = Put {
                        url: url.clone(),
                        headers: headers.clone(),
                        body: Vec::new(),
                    };
                    puts.insert(job, put);
                }
                if empty {
                    let status = self.media_put(&url, &headers, &[]);
                    if let Some((files, puts)) = self.hide_files_of(id) {
                        puts.remove(&job);
                        files.put_done(job, status);
                    }
                }
            }
            Ask::PutData { job, bytes, last } => {
                let Some((_, puts)) = self.hide_files_of(id) else {
                    return;
                };
                let Some(put) = puts.get_mut(&job) else {
                    return;
                };
                put.body.extend(bytes);
                if !last {
                    return;
                }
                let Some(put) = puts.remove(&job) else {
                    return;
                };
                let status = self.media_put(&put.url, &put.headers, &put.body);
                if let Some((files, _)) = self.hide_files_of(id) {
                    files.put_done(job, status);
                }
            }
            Ask::PutStop { job } => {
                if let Some((_, puts)) = self.hide_files_of(id) {
                    puts.remove(&job);
                }
            }
            Ask::Get {
                job,
                url,
                from,
                most,
            } => {
                // As a media domain answers a range: the piece, and the
                // length of the whole.
                let (status, body) = self.media_get(&url);
                let total = u64::try_from(body.len()).unwrap_or(u64::MAX);
                let from = usize::try_from(from).unwrap_or(usize::MAX).min(body.len());
                let most = usize::try_from(most).unwrap_or(usize::MAX);
                let end = from.saturating_add(most).min(body.len());
                let piece = body.get(from..end).unwrap_or_default().to_vec();
                let status = if status == 200 { 206 } else { status };
                if let Some((files, _)) = self.hide_files_of(id) {
                    files.got(job, status, total, piece);
                }
            }
        }
    }

    /// A session's files, and its uploads under way.
    fn hide_files_of(
        &mut self,
        id: &SessionId,
    ) -> Option<(&mut GatewayFiles, &mut HashMap<u64, Put>)> {
        self.hide
            .as_mut()
            .and_then(|g| g.sessions.get_mut(id))
            .map(|s| (&mut s.files, &mut s.puts))
    }

    /// Moves what the broker wrote for a session's connection into its end.
    fn hide_fill(&mut self, id: &SessionId) {
        let Some(s) = self.hide.as_mut().and_then(|g| g.sessions.get_mut(id)) else {
            return;
        };
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.broker.outbox)
            .into_iter()
            .partition(|(p, c, _)| *p == s.profile && *c == s.conn);
        self.broker.outbox = rest;
        for (_, _, out) in mine {
            match out {
                Out::Bytes(bytes) => {
                    s.edge.push(&bytes);
                    s.end.send(&bytes);
                }
                Out::Close => {
                    s.closing = true;
                    s.end.close(1);
                }
            }
        }
    }

    /// Forgets a session that said or heard `close`, with its broker stream;
    /// what it still held gets the unknown path's answer.
    fn hide_reap(&mut self, id: &SessionId) {
        let Some(gate) = self.hide.as_mut() else {
            return;
        };
        if gate
            .sessions
            .get(id)
            .is_none_or(|s| s.end.closed().is_none() && !s.told)
        {
            return;
        }
        if let Some(s) = gate.sessions.remove(id) {
            self.mqtt_closed(&s.profile, s.conn);
        }
    }

    /// Whether `conn` of `profile` is one the gateway opened.
    pub fn hide_conn(&self, profile: &str, conn: u64) -> bool {
        self.hide.as_ref().is_some_and(|g| {
            g.sessions
                .values()
                .any(|s| s.profile == profile && s.conn == conn)
        })
    }

    /// The broker wrote to (or closed) a connection the gateway opened: the
    /// requests held for it that this answers.
    pub fn hide_down(&mut self, profile: &str, conn: u64, out: Out) -> Vec<Carried> {
        let Some(gate) = self.hide.as_mut() else {
            return Vec::new();
        };
        let Some((id, s)) = gate
            .sessions
            .iter_mut()
            .find(|(_, s)| s.profile == profile && s.conn == conn)
        else {
            return Vec::new();
        };
        let id = *id;
        match out {
            Out::Bytes(bytes) => s.end.send(&bytes),
            Out::Close => {
                s.closing = true;
                s.end.close(1);
            }
        }
        let mut answers = Vec::new();
        while !s.held.is_empty() && (s.end.unsent() > 0 || s.closing) {
            let (req, request) = s.held.remove(0);
            let Ok(answer) = s.end.answer(&request, &mut OsEntropy) else {
                break;
            };
            gate.answered += 1;
            answers.push((req, 200, answer));
            if s.closing {
                s.told = true;
                break;
            }
        }
        for (req, _) in std::mem::take(&mut s.held).into_iter().filter(|_| s.told) {
            answers.push((req, UNKNOWN_PATH.0, UNKNOWN_PATH.1.to_vec()));
        }
        self.hide_reap(&id);
        answers
    }

    /// The answers a slow gateway kept back.
    pub fn hide_delayed(&mut self) -> Vec<Carried> {
        self.hide
            .as_mut()
            .map(|g| std::mem::take(&mut g.delayed))
            .unwrap_or_default()
    }

    /// The holds of `profile`'s requests run out: each is answered with
    /// what there is.
    pub fn hide_release(&mut self, profile: &str) -> Vec<Carried> {
        let Some(gate) = self.hide.as_mut() else {
            return Vec::new();
        };
        let mut answers = Vec::new();
        for s in gate.sessions.values_mut().filter(|s| s.profile == profile) {
            for (req, request) in std::mem::take(&mut s.held) {
                if let Ok(answer) = s.end.answer(&request, &mut OsEntropy) {
                    gate.answered += 1;
                    answers.push((req, 200, answer));
                }
            }
        }
        answers
    }

    /// The gateway forgets every session, as after `idle` or a restart; the
    /// requests it held get the unknown path's answer.
    pub fn hide_forget(&mut self) -> Vec<Carried> {
        let Some(gate) = self.hide.as_mut() else {
            return Vec::new();
        };
        let mut answers = Vec::new();
        for (_, s) in std::mem::take(&mut gate.sessions) {
            for (req, _) in s.held {
                answers.push((req, UNKNOWN_PATH.0, UNKNOWN_PATH.1.to_vec()));
            }
            self.mqtt_closed(&s.profile, s.conn);
        }
        answers
    }
}
