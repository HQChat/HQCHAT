//! Files through the hide carrier (docs/architecture/hide-transport.md,
//! "Files").
//!
//! In speed mode a file is one PUT to the upload host and one GET from the
//! media domain: a connection of its own, as large as the file. In hide mode
//! nothing leaves the carrier, so the gateway makes those two requests for
//! the client, and the file's bytes cross the session's stream in slices
//! that fill what room the requests of a burst have left.
//!
//! The slices are MQTT packets the broker never sees: QoS 0 publishes on
//! topics under `$hide/`, which the gateway takes out of the client's stream
//! ([`crate::hide_presence`]) and writes into the broker's between two of its
//! packets ([`Edge`]). They share the stream's order, its acknowledgements
//! and its resends, and add no record to the carrier.
//!
//! A job's first packet is a few lines of text. On the way up, `head` is
//! an upload's length, its URL and its headers (`name: value`), or the
//! piece of a download that is asked for (`from most`) and its URL; on the
//! way down it is the status, the length of the piece that follows and the
//! length of the whole file.
//!
//! No file is whole at a gateway. An upload's bytes go on to the upload
//! host as they come out of the stream, and a download is asked for in
//! pieces of [`PIECE_MOST`] bytes, each when the one before has arrived:
//! what a gateway holds does not grow with the size of a file.
//!
//! Both ends are here, with no I/O: [`ClientFiles`] for the engine and
//! [`GatewayFiles`] for a gateway, which is told what to do ([`Ask`]) and
//! says what came back.

use std::collections::{HashMap, VecDeque};

use crate::mqtt::{self, Decoder, Packet, QoS};

/// Where the topics of file packets start. No client may publish under `$`
/// on a broker, so none of its own topics starts so.
pub const PREFIX: &str = "$hide/";

/// The most file bytes in one packet.
pub const SLICE_MOST: usize = 32 * 1024;

/// The largest file packet, whole: a slice, its topic and its header.
pub const PACKET_MOST: usize = SLICE_MOST + 256;

/// The largest file carried, either way.
pub const FILE_MOST: u64 = 64 * 1024 * 1024;

/// The most a download asks of the media domain at once. A larger file
/// comes a piece at a time, so a gateway holds a piece of it and no more.
pub const PIECE_MOST: u64 = 1024 * 1024;

/// Uploads, and downloads, one session has under way at most.
pub const JOBS_MOST: usize = 4;

/// The headers an upload may carry: what the upload host checks and what
/// the media domain serves back.
pub const UPLOAD_HEADERS: [&str; 6] = [
    "cache-control",
    "content-disposition",
    "content-length",
    "content-type",
    "if-none-match",
    "x-amz-content-sha256",
];

/// A room smaller than this takes no slice: a packet's own bytes would be
/// most of it.
const ROOM_LEAST: usize = 96;

/// The longest URL a gateway is asked for.
const URL_MOST: usize = 2048;

/// The longest header value an upload carries.
const HEADER_MOST: usize = 512;

fn topic(way: &str, job: u64, what: &str) -> String {
    format!("{PREFIX}{way}/{job}/{what}")
}

/// A file packet: a QoS 0 publish. Empty when it cannot be encoded, which
/// no topic or slice made here is.
fn packet(topic: String, payload: Vec<u8>) -> Vec<u8> {
    mqtt::encode(&Packet::Publish {
        topic,
        payload,
        qos: QoS::AtMostOnce,
        retain: false,
        packet_id: None,
        dup: false,
    })
    .unwrap_or_default()
}

/// The bytes a slice's packet takes beyond the slice.
fn overhead(topic: &str) -> usize {
    // The first byte, up to three of length, two of topic length.
    topic.len().saturating_add(6)
}

/// `way`, job and `what` of a file topic.
fn parts(topic: &str) -> Option<(&str, u64, &str)> {
    let mut levels = topic.strip_prefix(PREFIX)?.split('/');
    let (way, job, what) = (levels.next()?, levels.next()?, levels.next()?);
    if levels.next().is_some() {
        return None;
    }
    Some((way, job.parse().ok()?, what))
}

/// The next slice of `body` from `at`, as a packet that fits `room`, and
/// how many bytes of the body it took. `None` when the room is too small.
fn slice(topic: String, body: &[u8], at: usize, room: usize) -> Option<(Vec<u8>, usize)> {
    let left = body.len().saturating_sub(at);
    let fits = room.checked_sub(overhead(&topic))?;
    let take = left.min(SLICE_MOST).min(fits);
    if take == 0 || (take < left && room < ROOM_LEAST) {
        return None;
    }
    let bytes = body.get(at..at.saturating_add(take))?;
    Some((packet(topic, bytes.to_vec()), take))
}

fn status_of(payload: &[u8]) -> u16 {
    std::str::from_utf8(payload)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// A head's lines.
fn lines(payload: &[u8]) -> std::str::Split<'_, char> {
    std::str::from_utf8(payload).unwrap_or_default().split('\n')
}

/// The head a gateway writes before a piece's bytes: the status, the
/// piece's length and the whole file's.
fn served_head(job: u64, status: u16, length: usize, total: u64) -> Vec<u8> {
    packet(
        topic("get", job, "head"),
        format!("{status} {length} {total}").into_bytes(),
    )
}

fn ok(status: u16) -> bool {
    (200..300).contains(&status)
}

// ── The client ──────────────────────────────────────────────────────────────

/// A job that ended, for the engine to hear as it would from its shell.
#[derive(Debug, PartialEq, Eq)]
pub enum Done {
    /// The upload host answered `status`; 0 when it was never reached.
    Uploaded {
        /// The engine's job.
        job: u64,
        /// The HTTP status, or 0.
        status: u16,
    },
    /// The media domain answered `status` with `body`; 0 when it was never
    /// reached or sent something other than what was asked.
    Downloaded {
        /// The engine's job.
        job: u64,
        /// The HTTP status, or 0.
        status: u16,
        /// The file, whole; empty unless the status is a success.
        body: Vec<u8>,
    },
}

struct Up {
    job: u64,
    /// The request, until it is written.
    head: Option<Vec<u8>>,
    body: Vec<u8>,
    at: usize,
}

struct Down {
    url: String,
    max: u64,
    /// The most the piece under way was asked to be.
    asked: u64,
    /// Where in the file the piece under way ends, once the gateway
    /// announced it.
    piece_end: Option<usize>,
    /// The file's length, once the gateway said it.
    total: Option<u64>,
    body: Vec<u8>,
}

/// A request for the piece of `url` that starts at `from`.
fn ask(job: u64, url: &str, from: u64, most: u64) -> Vec<u8> {
    packet(
        topic("get", job, "head"),
        format!("{from} {most}\n{url}").into_bytes(),
    )
}

/// The client's files on a hide session: what is still to write into the
/// stream, and what is expected back.
#[derive(Default)]
pub struct ClientFiles {
    /// Download requests still to write.
    asks: VecDeque<Vec<u8>>,
    /// Uploads still to write, one after the other.
    ups: VecDeque<Up>,
    /// Uploads written whole, waiting for the upload host's word.
    sent: Vec<u64>,
    downs: HashMap<u64, Down>,
}

impl ClientFiles {
    /// No file.
    pub fn new() -> Self {
        Self::default()
    }

    /// Queues `body` for a PUT to `url` with `headers`.
    pub fn upload(&mut self, job: u64, url: &str, headers: &[(String, String)], body: Vec<u8>) {
        let mut head = format!("{}\n{url}", body.len());
        for (name, value) in headers {
            head.push_str(&format!("\n{name}: {value}"));
        }
        self.ups.push_back(Up {
            job,
            head: Some(packet(topic("put", job, "head"), head.into_bytes())),
            body,
            at: 0,
        });
    }

    /// Asks for `url`, of `max` bytes at most. It comes a piece at a time,
    /// each asked for when the one before is whole.
    pub fn download(&mut self, job: u64, url: &str, max: u64) {
        let asked = max.min(PIECE_MOST);
        self.asks.push_back(ask(job, url, 0, asked));
        self.downs.insert(
            job,
            Down {
                url: url.to_owned(),
                max,
                asked,
                piece_end: None,
                total: None,
                body: Vec::new(),
            },
        );
    }

    /// Whether bytes are still to be written into the stream.
    pub fn pending(&self) -> bool {
        !self.asks.is_empty() || !self.ups.is_empty()
    }

    /// Whether a download is under way: more of it is to come, or to be
    /// asked for.
    pub fn expecting(&self) -> bool {
        !self.downs.is_empty()
    }

    /// Packets for the stream, `room` bytes of them at most: requests
    /// first, then the upload under way.
    pub fn fill(&mut self, room: usize) -> Vec<u8> {
        let mut out = Vec::new();
        let left = |out: &Vec<u8>| room.saturating_sub(out.len());
        while let Some(ask) = self.asks.front() {
            if ask.len() > left(&out) {
                return out;
            }
            out.extend(self.asks.pop_front().unwrap_or_default());
        }
        while let Some(up) = self.ups.front_mut() {
            if let Some(head) = &up.head {
                if head.len() > left(&out) {
                    return out;
                }
                out.extend(up.head.take().unwrap_or_default());
            }
            while up.at < up.body.len() {
                let name = topic("put", up.job, "data");
                let Some((bytes, took)) = slice(name, &up.body, up.at, left(&out)) else {
                    return out;
                };
                out.extend(bytes);
                up.at = up.at.saturating_add(took);
            }
            if let Some(up) = self.ups.pop_front() {
                self.sent.push(up.job);
            }
        }
        out
    }

    /// Ends a download as one the media domain did not serve.
    fn failed(&mut self, job: u64, status: u16) -> Option<Done> {
        self.downs.remove(&job)?;
        Some(Done::Downloaded {
            job,
            status,
            body: Vec::new(),
        })
    }

    /// A file packet the gateway wrote; the job it ended, when it ended one.
    pub fn take(&mut self, topic: &str, payload: &[u8]) -> Option<Done> {
        let (way, job, what) = parts(topic)?;
        match (way, what) {
            ("put", "done") => {
                let waiting = self.sent.contains(&job) || self.ups.iter().any(|u| u.job == job);
                self.sent.retain(|j| *j != job);
                self.ups.retain(|u| u.job != job);
                waiting.then(|| Done::Uploaded {
                    job,
                    status: status_of(payload),
                })
            }
            ("get", "head") => {
                let down = self.downs.get_mut(&job)?;
                let mut words = std::str::from_utf8(payload).unwrap_or_default().split(' ');
                let mut word = || words.next().and_then(|w| w.parse::<u64>().ok());
                let status = word().and_then(|s| u16::try_from(s).ok()).unwrap_or(0);
                let (length, total) = (word().unwrap_or(0), word().unwrap_or(0));
                let have = count(down.body.len());
                let end = have.saturating_add(length);
                // A piece is what was asked, of the file the first piece
                // announced, and of one no larger than the engine allows.
                let fits = down.piece_end.is_none()
                    && length > 0
                    && length <= down.asked
                    && total <= down.max
                    && end <= total
                    && down.total.is_none_or(|t| t == total);
                match usize::try_from(end) {
                    Ok(end) if ok(status) && fits => {
                        down.piece_end = Some(end);
                        down.total = Some(total);
                        None
                    }
                    // A success that is not what was asked is none.
                    _ => self.failed(job, if ok(status) { 0 } else { status }),
                }
            }
            ("get", "data") => {
                let down = self.downs.get_mut(&job)?;
                let end = down.piece_end?;
                down.body.extend_from_slice(payload);
                if down.body.len() < end {
                    return None;
                }
                if down.body.len() > end {
                    return self.failed(job, 0);
                }
                down.piece_end = None;
                let have = count(down.body.len());
                let total = down.total.unwrap_or(have);
                if have < total {
                    down.asked = total.saturating_sub(have).min(PIECE_MOST);
                    let next = ask(job, &down.url, have, down.asked);
                    self.asks.push_back(next);
                    return None;
                }
                let down = self.downs.remove(&job)?;
                Some(Done::Downloaded {
                    job,
                    status: 200,
                    body: down.body,
                })
            }
            _ => None,
        }
    }

    /// Ends every job under way as one that never reached its host: the
    /// session they crossed is gone.
    pub fn fail(&mut self) -> Vec<Done> {
        let mut jobs: Vec<Done> = self
            .ups
            .drain(..)
            .map(|u| u.job)
            .chain(self.sent.drain(..))
            .map(|job| Done::Uploaded { job, status: 0 })
            .collect();
        let mut downs: Vec<u64> = self.downs.drain().map(|(job, _)| job).collect();
        downs.sort_unstable();
        jobs.extend(downs.into_iter().map(|job| Done::Downloaded {
            job,
            status: 0,
            body: Vec::new(),
        }));
        self.asks.clear();
        jobs
    }
}

// ── The gateway ─────────────────────────────────────────────────────────────

/// A step of a request the gateway makes for a client. A file is never
/// whole at the gateway: an upload's bytes go on as they come, and a
/// download is fetched a piece at a time.
#[derive(Debug, PartialEq, Eq)]
pub enum Ask {
    /// Open a PUT to `url` with exactly these headers, for a body of
    /// `length` bytes that follows in [`Ask::PutData`]; a body of no byte
    /// ends here. Answer with [`GatewayFiles::put_done`], as soon as the
    /// upload host answers or cannot be reached.
    PutOpen {
        /// The client's job.
        job: u64,
        /// A URL under the gateway's media base.
        url: String,
        /// Names from [`UPLOAD_HEADERS`], and their values.
        headers: Vec<(String, String)>,
        /// The body's length.
        length: u64,
    },
    /// The next bytes of a PUT's body.
    PutData {
        /// The client's job.
        job: u64,
        /// The bytes, in order.
        bytes: Vec<u8>,
        /// The body ends with them.
        last: bool,
    },
    /// Give a PUT up: its client wrote more than it said. It was told so,
    /// and no answer is owed.
    PutStop {
        /// The client's job.
        job: u64,
    },
    /// GET the bytes of `url` from `from`, `most` of them at most; answer
    /// with [`GatewayFiles::got`].
    Get {
        /// The client's job.
        job: u64,
        /// A URL under the gateway's media base.
        url: String,
        /// The first byte asked for.
        from: u64,
        /// The most to read.
        most: u64,
    },
}

struct Served {
    job: u64,
    body: Vec<u8>,
    at: usize,
}

/// One session's files at the gateway: uploads passing through, pieces
/// asked of the media domain, and pieces still to write into the stream.
pub struct GatewayFiles {
    /// Where every URL must start: the media domain's origin and a slash.
    under: String,
    /// Uploads under way, and the bytes of each still to come.
    puts: HashMap<u64, u64>,
    /// Pieces asked for, and the bytes each may bring.
    getting: HashMap<u64, u64>,
    /// Small packets to write: an upload's result, a piece's head.
    words: VecDeque<Vec<u8>>,
    served: VecDeque<Served>,
    /// Bytes of pieces in memory, and reserved for those asked for.
    held: u64,
}

fn count(bytes: usize) -> u64 {
    u64::try_from(bytes).unwrap_or(u64::MAX)
}

impl GatewayFiles {
    /// A session's files. `base` is the media domain's origin, such as
    /// `https://media.example`; a gateway with none carries no file.
    pub fn new(base: &str) -> Self {
        let base = base.trim_end_matches('/');
        Self {
            under: if base.is_empty() {
                String::new()
            } else {
                format!("{base}/")
            },
            puts: HashMap::new(),
            getting: HashMap::new(),
            words: VecDeque::new(),
            served: VecDeque::new(),
            held: 0,
        }
    }

    /// Bytes of files this session keeps in memory or may come to.
    pub fn held(&self) -> u64 {
        self.held
    }

    /// Whether something waits to be written into the stream.
    pub fn pending(&self) -> bool {
        !self.words.is_empty() || !self.served.is_empty()
    }

    /// A URL this gateway fetches: under its base, with nothing that could
    /// end the request line or name another host.
    fn allowed(&self, url: &str) -> bool {
        !self.under.is_empty()
            && url.len() <= URL_MOST
            && url.starts_with(&self.under)
            && url.bytes().all(|b| b.is_ascii_graphic())
            && !url.contains("/../")
            && !url.contains('\\')
    }

    fn refuse_put(&mut self, job: u64) {
        self.words
            .push_back(packet(topic("put", job, "done"), b"0".to_vec()));
    }

    fn refuse_get(&mut self, job: u64, status: u16) {
        self.words.push_back(served_head(job, status, 0, 0));
    }

    /// One file packet out of the client's stream. `free` is how many bytes
    /// the gateway can still hold across all its sessions. Returns the
    /// step to take, when there is one.
    pub fn take(&mut self, packet: &[u8], free: u64) -> Option<Ask> {
        let mut decoder = Decoder::default();
        decoder.push(packet);
        let Ok(Some(Packet::Publish { topic, payload, .. })) = decoder.next_packet() else {
            return None;
        };
        let (way, job, what) = parts(&topic)?;
        match (way, what) {
            ("put", "head") => self.put_head(job, &payload),
            ("put", "data") => self.put_data(job, payload),
            ("get", "head") => self.get_head(job, &payload, free),
            _ => None,
        }
    }

    fn put_head(&mut self, job: u64, payload: &[u8]) -> Option<Ask> {
        let read = || {
            let mut head = lines(payload);
            let length: u64 = head.next()?.parse().ok()?;
            let url = head.next()?;
            let mut headers = Vec::new();
            for line in head {
                let (name, value) = line.split_once(": ")?;
                let plain = value.len() <= HEADER_MOST
                    && value.bytes().all(|b| b == b' ' || b.is_ascii_graphic());
                if !UPLOAD_HEADERS.contains(&name) || !plain {
                    return None;
                }
                if name == "content-length" && value != length.to_string() {
                    return None;
                }
                headers.push((name.to_owned(), value.to_owned()));
            }
            Some((url.to_owned(), headers, length))
        };
        if self.puts.contains_key(&job) {
            return None;
        }
        let busy = self.puts.len() >= JOBS_MOST;
        let parsed =
            read().filter(|(url, _, length)| !busy && self.allowed(url) && *length <= FILE_MOST);
        let Some((url, headers, length)) = parsed else {
            self.refuse_put(job);
            return None;
        };
        self.puts.insert(job, length);
        Some(Ask::PutOpen {
            job,
            url,
            headers,
            length,
        })
    }

    fn put_data(&mut self, job: u64, payload: Vec<u8>) -> Option<Ask> {
        let left = self.puts.get_mut(&job)?;
        let came = count(payload.len());
        if came == 0 {
            return None;
        }
        if came > *left {
            self.puts.remove(&job);
            self.refuse_put(job);
            return Some(Ask::PutStop { job });
        }
        *left = left.saturating_sub(came);
        Some(Ask::PutData {
            job,
            bytes: payload,
            last: *left == 0,
        })
    }

    fn get_head(&mut self, job: u64, payload: &[u8], free: u64) -> Option<Ask> {
        let mut head = lines(payload);
        let mut range = head.next().unwrap_or_default().split(' ');
        let mut number = || range.next().and_then(|w| w.parse::<u64>().ok());
        let (from, most) = (number(), number().unwrap_or(0));
        let url = head.next().unwrap_or_default();
        let known = self.getting.contains_key(&job) || self.served.iter().any(|s| s.job == job);
        if known {
            return None;
        }
        let busy = self.getting.len().saturating_add(self.served.len()) >= JOBS_MOST;
        let asked =
            from.filter(|from| *from < FILE_MOST && most > 0 && most <= PIECE_MOST && most <= free);
        let Some(from) = asked.filter(|_| !busy && self.allowed(url)) else {
            self.refuse_get(job, 0);
            return None;
        };
        self.getting.insert(job, most);
        self.held = self.held.saturating_add(most);
        Some(Ask::Get {
            job,
            url: url.to_owned(),
            from,
            most,
        })
    }

    /// The upload host's answer to a PUT, whenever it comes; 0 when it gave
    /// none. Bytes of the body that arrive after it go nowhere.
    pub fn put_done(&mut self, job: u64, status: u16) {
        if self.puts.remove(&job).is_none() {
            return;
        }
        self.words.push_back(packet(
            topic("put", job, "done"),
            status.to_string().into_bytes(),
        ));
    }

    /// The media domain's answer to an [`Ask::Get`]: its status, the whole
    /// file's length, and the bytes asked for. Status 0 when it gave no
    /// answer, or more than `most`.
    pub fn got(&mut self, job: u64, status: u16, total: u64, body: Vec<u8>) {
        let Some(most) = self.getting.remove(&job) else {
            return;
        };
        self.held = self.held.saturating_sub(most);
        let length = count(body.len());
        if !ok(status) {
            return self.refuse_get(job, status);
        }
        // A success with nothing in it, or with more than it was asked or
        // than the file it names holds, is not a piece of a file.
        if length == 0 || length > most || length > total || total > FILE_MOST {
            return self.refuse_get(job, 0);
        }
        self.words
            .push_back(served_head(job, status, body.len(), total));
        self.held = self.held.saturating_add(length);
        self.served.push_back(Served { job, body, at: 0 });
    }

    /// Bytes of pieces that came from the media domain and are not written
    /// into the stream yet.
    pub fn fetched(&self) -> u64 {
        let left = |served: &Served| count(served.body.len().saturating_sub(served.at));
        self.served.iter().map(left).fold(0, u64::saturating_add)
    }

    /// Lets go of every piece that came and is not written yet, and tells
    /// the client each of those downloads failed: nobody was taking them.
    /// Pieces still asked of the media domain are not touched.
    pub fn let_go(&mut self) {
        for served in std::mem::take(&mut self.served) {
            self.held = self.held.saturating_sub(count(served.body.len()));
            self.refuse_get(served.job, 0);
        }
    }

    /// Packets for the client's stream, `room` bytes of them at most: words
    /// first, then the piece being served.
    pub fn fill(&mut self, room: usize) -> Vec<u8> {
        let mut out = Vec::new();
        let left = |out: &Vec<u8>| room.saturating_sub(out.len());
        while let Some(word) = self.words.front() {
            if word.len() > left(&out) {
                return out;
            }
            out.extend(self.words.pop_front().unwrap_or_default());
        }
        while let Some(served) = self.served.front_mut() {
            while served.at < served.body.len() {
                let name = topic("get", served.job, "data");
                let Some((bytes, took)) = slice(name, &served.body, served.at, left(&out)) else {
                    return out;
                };
                out.extend(bytes);
                served.at = served.at.saturating_add(took);
            }
            if let Some(done) = self.served.pop_front() {
                self.held = self.held.saturating_sub(count(done.body.len()));
            }
        }
        out
    }
}

// ── Between two packets ─────────────────────────────────────────────────────

/// Follows a stream of MQTT packets to know when it stands between two: the
/// only place where a packet of another source may be written into it.
#[derive(Default)]
pub struct Edge {
    /// The first bytes of a packet whose length is not read yet.
    head: Vec<u8>,
    /// Bytes of the packet under way still to come.
    left: usize,
    /// A stream whose lengths cannot be read: it never stands between two.
    lost: bool,
    /// The stream's first bytes, as many as a broker's answer to a CONNECT
    /// has.
    first: Vec<u8>,
}

/// A CONNACK that accepts: its type, its length, and a return code of 0
/// after the flags (MQTT 3.1.1, the one version the apps speak).
const ACCEPTED: [u8; 4] = [0x20, 2, 0, 0];

impl Edge {
    /// A stream at its first byte.
    pub fn new() -> Self {
        Self::default()
    }

    /// The stream's next bytes.
    pub fn push(&mut self, bytes: &[u8]) {
        let wanted = ACCEPTED.len().saturating_sub(self.first.len());
        self.first.extend(bytes.iter().take(wanted));
        let mut rest = bytes;
        while !self.lost {
            if self.left > 0 {
                let skip = self.left.min(rest.len());
                self.left = self.left.saturating_sub(skip);
                rest = rest.get(skip..).unwrap_or_default();
            }
            let Some((byte, tail)) = rest.split_first() else {
                return;
            };
            if self.left > 0 {
                continue;
            }
            self.head.push(*byte);
            rest = tail;
            match crate::hide_presence::remaining(&self.head) {
                Ok(Some((length, _))) => {
                    self.left = length;
                    self.head.clear();
                }
                Ok(None) => {}
                Err(()) => self.lost = true,
            }
        }
    }

    /// Whether the stream stands between two packets.
    pub fn whole(&self) -> bool {
        !self.lost && self.left == 0 && self.head.is_empty()
    }

    /// Whether the broker accepted the session this stream answers: its
    /// first packet is a CONNACK with return code 0. `None` until that
    /// packet is whole; `Some(false)` for a refusal or anything else.
    pub fn accepted(&self) -> Option<bool> {
        // The flags say whether a session was kept: either is an acceptance.
        let same = |(at, (byte, want)): (usize, (&u8, &u8))| at == 2 || byte == want;
        let so_far = self.first.iter().zip(&ACCEPTED).enumerate().all(same);
        if !so_far {
            return Some(false);
        }
        (self.first.len() == ACCEPTED.len()).then_some(true)
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::as_conversions,
    clippy::cast_possible_truncation
)]
mod tests {
    use super::*;
    use crate::hide_presence::PresenceSplit;

    const BASE: &str = "https://media.example";
    const FREE: u64 = 1 << 30;

    fn headers(length: usize) -> Vec<(String, String)> {
        vec![
            ("content-length".to_owned(), length.to_string()),
            (
                "content-type".to_owned(),
                "application/octet-stream".to_owned(),
            ),
        ]
    }

    fn file(length: usize) -> Vec<u8> {
        (0..length).map(|i| (i * 31 % 251) as u8).collect()
    }

    /// Every packet of `stream`, as the gateway's splitter hands them over.
    fn aside(stream: &[u8]) -> Vec<Vec<u8>> {
        let sorted = PresenceSplit::new().push(stream);
        assert!(
            sorted.now.is_empty(),
            "nothing of a file reaches the broker"
        );
        sorted.aside
    }

    /// Every packet of `stream`, as the client's decoder reads them.
    fn publishes(stream: &[u8]) -> Vec<(String, Vec<u8>)> {
        let mut decoder = Decoder::default();
        decoder.push(stream);
        let mut out = Vec::new();
        while let Ok(Some(Packet::Publish { topic, payload, .. })) = decoder.next_packet() {
            out.push((topic, payload));
        }
        assert_eq!(decoder.pending(), 0);
        out
    }

    /// Moves everything the client has to write to the gateway, `room` bytes
    /// at a time, and returns what the gateway is asked to do.
    fn cross(client: &mut ClientFiles, gateway: &mut GatewayFiles, room: usize) -> Vec<Ask> {
        let mut asks = Vec::new();
        while client.pending() {
            let bytes = client.fill(room);
            assert!(bytes.len() <= room, "{} in a room of {room}", bytes.len());
            assert!(!bytes.is_empty(), "a room of {room} takes something");
            for packet in aside(&bytes) {
                asks.extend(gateway.take(&packet, FREE));
            }
        }
        asks
    }

    /// Moves everything the gateway has to write back to the client.
    fn back(client: &mut ClientFiles, gateway: &mut GatewayFiles, room: usize) -> Vec<Done> {
        let mut done = Vec::new();
        while gateway.pending() {
            let bytes = gateway.fill(room);
            assert!(bytes.len() <= room);
            assert!(!bytes.is_empty(), "a room of {room} takes something");
            for (topic, payload) in publishes(&bytes) {
                done.extend(client.take(&topic, &payload));
            }
        }
        done
    }

    /// A media domain on paper: what was put there, and what it was asked.
    #[derive(Default)]
    struct Host {
        stored: HashMap<String, Vec<u8>>,
        /// Where each upload under way goes.
        opened: HashMap<u64, String>,
        gets: Vec<(u64, u64)>,
        /// What it answers a PUT whose body is whole.
        answer: Option<u16>,
    }

    impl Host {
        /// Does what the gateway is asked, and tells it what came back.
        fn serve(&mut self, gateway: &mut GatewayFiles, asks: Vec<Ask>) {
            let status = self.answer.unwrap_or(200);
            for ask in asks {
                match ask {
                    Ask::PutOpen {
                        job,
                        url,
                        headers,
                        length,
                    } => {
                        let _ = headers;
                        self.stored.insert(url.clone(), Vec::new());
                        self.opened.insert(job, url);
                        if length == 0 {
                            gateway.put_done(job, status);
                        }
                    }
                    Ask::PutData { job, bytes, last } => {
                        let url = &self.opened[&job];
                        self.stored.get_mut(url).unwrap().extend(bytes);
                        if last {
                            gateway.put_done(job, status);
                        }
                    }
                    Ask::PutStop { job } => {
                        let url = self.opened.remove(&job).unwrap();
                        self.stored.remove(&url);
                    }
                    Ask::Get {
                        job,
                        url,
                        from,
                        most,
                    } => {
                        self.gets.push((from, most));
                        match self.stored.get(&url) {
                            Some(file) => {
                                let from = (from as usize).min(file.len());
                                let end = (from + most as usize).min(file.len());
                                gateway.got(job, 206, file.len() as u64, file[from..end].to_vec());
                            }
                            None => gateway.got(job, 404, 0, Vec::new()),
                        }
                    }
                }
            }
        }
    }

    /// What the gateway has to say, as topics and text.
    fn said(gateway: &mut GatewayFiles) -> Vec<(String, String)> {
        publishes(&gateway.fill(1 << 20))
            .into_iter()
            .map(|(topic, payload)| (topic, String::from_utf8(payload).unwrap()))
            .collect()
    }

    fn word(way: &str, job: u64, what: &str, text: &str) -> (String, String) {
        (topic(way, job, what), text.to_owned())
    }

    #[test]
    fn an_upload_crosses_in_slices_and_goes_on_to_the_host_as_it_comes() {
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        let url = format!("{BASE}/up/ab?sig=1");
        let body = file(100_000);
        client.upload(7, &url, &headers(body.len()), body.clone());
        assert!(client.pending());

        let asks = cross(&mut client, &mut gateway, 9000);
        assert_eq!(
            asks[0],
            Ask::PutOpen {
                job: 7,
                url: url.clone(),
                headers: headers(body.len()),
                length: 100_000,
            }
        );
        // The body goes on in the order it came, and only the last piece
        // ends it.
        let mut went = Vec::new();
        for (i, ask) in asks[1..].iter().enumerate() {
            let Ask::PutData {
                job: 7,
                bytes,
                last,
            } = ask
            else {
                panic!("{ask:?}");
            };
            assert!(bytes.len() < 9000);
            assert_eq!(*last, i + 2 == asks.len());
            went.extend_from_slice(bytes);
        }
        assert_eq!(went, body);
        // Nothing of an upload stays with the gateway.
        assert_eq!(gateway.held(), 0);
        assert!(
            !gateway.pending(),
            "nothing is said before the host answers"
        );

        gateway.put_done(7, 200);
        assert_eq!(
            back(&mut client, &mut gateway, 500),
            [Done::Uploaded {
                job: 7,
                status: 200
            }]
        );
        // Said once.
        gateway.put_done(7, 200);
        assert!(!gateway.pending());
    }

    #[test]
    fn a_download_comes_a_piece_at_a_time_and_the_gateway_holds_one() {
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        let url = format!("{BASE}/ff00");
        let body = file(2_500_000);
        let mut host = Host::default();
        host.stored.insert(url.clone(), body.clone());

        client.download(8, &url, 3_000_000);
        assert!(client.expecting());
        let mut done = Vec::new();
        for _ in 0..10 {
            let asks = cross(&mut client, &mut gateway, 4096);
            host.serve(&mut gateway, asks);
            assert!(gateway.held() <= PIECE_MOST, "{}", gateway.held());
            done.extend(back(&mut client, &mut gateway, 20_000));
            if !done.is_empty() {
                break;
            }
        }
        assert_eq!(
            done,
            [Done::Downloaded {
                job: 8,
                status: 200,
                body
            }]
        );
        // Each piece was asked for where the one before ended.
        assert_eq!(
            host.gets,
            [
                (0, PIECE_MOST),
                (PIECE_MOST, PIECE_MOST),
                (2 * PIECE_MOST, 2_500_000 - 2 * PIECE_MOST)
            ]
        );
        assert_eq!(gateway.held(), 0);
        assert!(!client.expecting() && !client.pending() && !gateway.pending());
    }

    #[test]
    fn a_slice_fills_the_room_it_is_given_and_no_more() {
        let mut client = ClientFiles::new();
        client.upload(1, &format!("{BASE}/up/a"), &headers(50_000), file(50_000));
        // The head does not fit: nothing is written, and nothing is lost.
        assert!(client.fill(40).is_empty());
        let first = client.fill(1000);
        assert!(first.len() > 900 && first.len() <= 1000, "{}", first.len());
        // A room too small for a slice worth its packet takes none.
        assert!(client.fill(60).is_empty());
        // A slice is 32 KiB at most, and a large room takes several.
        let rest = client.fill(1 << 20);
        let sizes: Vec<usize> = publishes(&rest).iter().map(|(_, p)| p.len()).collect();
        assert!(sizes.iter().all(|s| *s <= SLICE_MOST), "{sizes:?}");
        assert!(sizes.len() >= 2);
        assert!(!client.pending());
    }

    #[test]
    fn requests_go_before_the_upload_under_way() {
        let mut client = ClientFiles::new();
        client.upload(1, &format!("{BASE}/up/a"), &headers(5000), file(5000));
        let _ = client.fill(1000);
        client.download(2, &format!("{BASE}/ff"), 100);
        let next = publishes(&client.fill(1000));
        assert_eq!(next[0].0, "$hide/get/2/head");
        assert_eq!(next[0].1, format!("0 100\n{BASE}/ff").into_bytes());
        assert_eq!(next[1].0, "$hide/put/1/data");
    }

    #[test]
    fn what_does_not_fit_the_room_waits_for_the_next() {
        let mut client = ClientFiles::new();
        client.download(2, &format!("{BASE}/ff"), 100);
        assert!(client.fill(10).is_empty());
        assert_eq!(publishes(&client.fill(1000)).len(), 1);

        // The gateway's refusal of a request is a word of its own.
        let mut gateway = GatewayFiles::new(BASE);
        let asked = ask(1, "https://elsewhere.example/ff", 0, 100);
        assert_eq!(gateway.take(&asked, FREE), None);
        assert!(gateway.fill(5).is_empty());
        assert_eq!(said(&mut gateway), [word("get", 1, "head", "0 0 0")]);
    }

    #[test]
    fn a_gateway_asks_only_under_its_base() {
        let mut gateway = GatewayFiles::new(BASE);
        let long = format!("{BASE}/{}", "a".repeat(URL_MOST));
        let away = [
            "https://elsewhere.example/ff",
            "https://media.example.elsewhere.example/ff",
            "http://media.example/ff",
            "https://media.example/../ff",
            "https://media.example/a\\b",
            "https://media.example/a b",
            "https://media.example",
            long.as_str(),
        ];
        for (job, url) in (1..).zip(away) {
            let get = ask(job, url, 0, 10);
            assert_eq!(gateway.take(&get, FREE), None, "{url}");
            let put = packet(topic("put", job, "head"), format!("3\n{url}").into_bytes());
            assert_eq!(gateway.take(&put, FREE), None, "{url}");
            assert_eq!(
                said(&mut gateway),
                [
                    word("get", job, "head", "0 0 0"),
                    word("put", job, "done", "0")
                ],
                "{url}"
            );
        }
        assert_eq!(gateway.held(), 0);
        // A gateway told no base carries no file.
        let mut none = GatewayFiles::new("");
        assert_eq!(none.take(&ask(1, &format!("{BASE}/ff"), 0, 10), FREE), None);
        assert_eq!(said(&mut none), [word("get", 1, "head", "0 0 0")]);
    }

    #[test]
    fn an_upload_carries_only_the_headers_an_upload_may() {
        let mut gateway = GatewayFiles::new(BASE);
        let head = |lines: &str| {
            packet(
                topic("put", 1, "head"),
                format!("3\n{BASE}/up/a\n{lines}").into_bytes(),
            )
        };
        for lines in [
            "authorization: Bearer x",
            "host: elsewhere.example",
            "content-length: 4",
            "content-type",
            "content-type: a\tb",
            "Content-Type: text/plain",
        ] {
            assert_eq!(gateway.take(&head(lines), FREE), None, "{lines}");
            assert_eq!(said(&mut gateway), [word("put", 1, "done", "0")], "{lines}");
        }
        let all = "cache-control: private, max-age=0\ncontent-disposition: attachment\n\
                   content-length: 3\ncontent-type: application/octet-stream\n\
                   if-none-match: *\nx-amz-content-sha256: UNSIGNED-PAYLOAD";
        let Some(Ask::PutOpen { headers, .. }) = gateway.take(&head(all), FREE) else {
            panic!("refused");
        };
        let names: Vec<&str> = headers.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, UPLOAD_HEADERS);
    }

    #[test]
    fn what_a_gateway_holds_and_has_under_way_is_bounded() {
        let mut gateway = GatewayFiles::new(BASE);
        let url = format!("{BASE}/ff");
        // More than a piece, more than there is room for, nothing, or from
        // past the largest file: never asked.
        for (job, from, most, free) in [
            (1, 0, PIECE_MOST + 1, FREE),
            (2, 0, 5000, 4999),
            (3, 0, 0, FREE),
            (4, FILE_MOST, 10, FREE),
        ] {
            assert_eq!(gateway.take(&ask(job, &url, from, most), free), None);
            assert_eq!(said(&mut gateway), [word("get", job, "head", "0 0 0")]);
        }
        // A fifth piece under way is refused, and what was asked for counts
        // as held until it is written.
        for job in 1..=4 {
            assert!(gateway.take(&ask(job, &url, 0, 1000), FREE).is_some());
        }
        assert_eq!(gateway.held(), 4000);
        assert_eq!(gateway.take(&ask(5, &url, 0, 1000), FREE), None);
        assert_eq!(said(&mut gateway), [word("get", 5, "head", "0 0 0")]);
        // The same job asked again while it is under way changes nothing.
        assert_eq!(gateway.take(&ask(1, &url, 0, 1000), FREE), None);
        assert!(!gateway.pending());
        gateway.got(1, 206, 600, file(600));
        assert_eq!(gateway.held(), 3600);
        assert_eq!(
            gateway.take(&ask(5, &url, 0, 1000), FREE),
            None,
            "still served"
        );
        let _ = gateway.fill(1 << 20);
        assert_eq!(gateway.held(), 3000);
        for job in 2..=4 {
            gateway.got(job, 404, 0, Vec::new());
        }
        let _ = gateway.fill(1 << 20);
        assert_eq!(gateway.held(), 0);

        // A fifth upload, and one larger than any file.
        let put = |job: u64, length: u64| {
            packet(
                topic("put", job, "head"),
                format!("{length}\n{BASE}/up/{job}").into_bytes(),
            )
        };
        assert_eq!(gateway.take(&put(9, FILE_MOST + 1), FREE), None);
        for job in 1..=4 {
            assert!(gateway.take(&put(job, 10), FREE).is_some());
        }
        assert_eq!(gateway.take(&put(5, 10), FREE), None);
        // The same job opened twice is one upload.
        assert_eq!(gateway.take(&put(1, 10), FREE), None);
        assert_eq!(
            said(&mut gateway),
            [word("put", 9, "done", "0"), word("put", 5, "done", "0")]
        );
        gateway.put_done(1, 200);
        assert!(gateway.take(&put(5, 10), FREE).is_some());
        assert_eq!(gateway.held(), 0);
    }

    #[test]
    fn a_client_that_writes_more_than_it_said_is_stopped() {
        let mut gateway = GatewayFiles::new(BASE);
        let head = packet(
            topic("put", 1, "head"),
            format!("10\n{BASE}/up/a").into_bytes(),
        );
        let data = |bytes: usize| packet(topic("put", 1, "data"), file(bytes));
        assert!(gateway.take(&head, FREE).is_some());
        assert_eq!(gateway.take(&data(0), FREE), None, "no byte is no step");
        assert_eq!(
            gateway.take(&data(6), FREE),
            Some(Ask::PutData {
                job: 1,
                bytes: file(6),
                last: false
            })
        );
        assert_eq!(gateway.take(&data(5), FREE), Some(Ask::PutStop { job: 1 }));
        assert_eq!(said(&mut gateway), [word("put", 1, "done", "0")]);
        // What follows goes nowhere, and the host's word is not passed on.
        assert_eq!(gateway.take(&data(4), FREE), None);
        gateway.put_done(1, 200);
        assert!(!gateway.pending());
        // Bytes for an upload nobody opened.
        assert_eq!(
            gateway.take(&packet(topic("put", 2, "data"), file(3)), FREE),
            None
        );
    }

    #[test]
    fn a_host_that_fails_or_says_too_much_is_a_failure_at_the_client() {
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        let url = format!("{BASE}/ff");
        let failed = |job, status| Done::Downloaded {
            job,
            status,
            body: Vec::new(),
        };
        for (job, status, total, bytes, heard) in [
            (1, 404, 0, 0, 404),
            (2, 0, 0, 0, 0),
            // More than was asked, nothing at all, more than the file it
            // names, a file larger than any.
            (3, 206, 5000, 101, 0),
            (4, 200, 0, 0, 0),
            (5, 206, 50, 60, 0),
            (6, 206, FILE_MOST + 1, 100, 0),
        ] {
            client.download(job, &url, 100);
            let asks = cross(&mut client, &mut gateway, 4096);
            assert_eq!(asks.len(), 1);
            gateway.got(job, status, total, file(bytes));
            assert_eq!(back(&mut client, &mut gateway, 4096), [failed(job, heard)]);
            assert_eq!(gateway.held(), 0);
        }
        // An answer to a piece nobody asked for.
        gateway.got(9, 206, 10, file(10));
        assert!(!gateway.pending());

        // The upload host's word is passed on as it is, even before the
        // body is whole; the bytes still in the stream then go nowhere.
        client.upload(7, &format!("{BASE}/up/a"), &headers(20_000), file(20_000));
        let first = client.fill(5000);
        let asks: Vec<Ask> = aside(&first)
            .iter()
            .filter_map(|p| gateway.take(p, FREE))
            .collect();
        assert!(matches!(asks[0], Ask::PutOpen { job: 7, .. }));
        gateway.put_done(7, 403);
        assert_eq!(cross(&mut client, &mut gateway, 5000), []);
        assert_eq!(
            back(&mut client, &mut gateway, 4096),
            [Done::Uploaded {
                job: 7,
                status: 403
            }]
        );
    }

    #[test]
    fn a_client_believes_no_more_than_it_asked_for() {
        let url = format!("{BASE}/ff");
        let failed = |job| {
            Some(Done::Downloaded {
                job,
                status: 0,
                body: Vec::new(),
            })
        };
        let mut client = ClientFiles::new();
        // A piece longer than asked, a file larger than allowed, a piece
        // that ends past the file, a piece of nothing.
        for (job, head) in [
            (1, "206 101 101"),
            (2, "206 50 500"),
            (3, "206 60 50"),
            (4, "200 0 0"),
        ] {
            client.download(job, &url, 100);
            assert_eq!(
                client.take(&topic("get", job, "head"), head.as_bytes()),
                failed(job)
            );
        }
        // Bytes before any head, then more bytes than the head said.
        client.download(5, &url, 100);
        assert_eq!(client.take(&topic("get", 5, "data"), &file(10)), None);
        assert_eq!(client.take(&topic("get", 5, "head"), b"206 10 10"), None);
        // A second head while a piece is under way ends the download.
        assert_eq!(
            client.take(&topic("get", 5, "head"), b"206 10 10"),
            failed(5)
        );
        client.download(6, &url, 100);
        assert_eq!(client.take(&topic("get", 6, "head"), b"206 10 10"), None);
        assert_eq!(client.take(&topic("get", 6, "data"), &file(11)), failed(6));

        // A file that changes length between two pieces.
        client.download(7, &url, 3_000_000);
        let _ = client.fill(4096);
        assert_eq!(
            client.take(&topic("get", 7, "head"), b"206 1048576 2000000"),
            None
        );
        assert_eq!(
            client.take(&topic("get", 7, "data"), &file(1_048_576)),
            None
        );
        let next = publishes(&client.fill(4096));
        assert_eq!(next[0].1, format!("1048576 951424\n{url}").into_bytes());
        assert_eq!(
            client.take(&topic("get", 7, "head"), b"206 951424 2000001"),
            failed(7)
        );

        // A job that is not the client's, a word that is none, an upload's
        // result nobody waits for.
        assert_eq!(client.take(&topic("get", 99, "head"), b"200 1 1"), None);
        assert_eq!(client.take("$hide/get/1/what", b""), None);
        assert_eq!(client.take("$hide/get/1/head/more", b""), None);
        assert_eq!(client.take("cv/abc/1", b""), None);
        assert_eq!(client.take(&topic("put", 99, "done"), b"200"), None);
        assert!(!client.expecting());

        // A result that is no number is no success.
        client.upload(8, &url, &headers(1), file(1));
        assert_eq!(
            client.take(&topic("put", 8, "done"), b"fine"),
            Some(Done::Uploaded { job: 8, status: 0 })
        );
    }

    #[test]
    fn a_session_that_ends_fails_every_job_under_way() {
        let mut client = ClientFiles::new();
        let url = format!("{BASE}/up/a");
        // One written whole, one half written, one not started, and two
        // downloads.
        client.upload(1, &url, &headers(100), file(100));
        let _ = client.fill(1 << 20);
        client.upload(2, &url, &headers(50_000), file(50_000));
        let _ = client.fill(10_000);
        client.upload(3, &url, &headers(100), file(100));
        client.download(5, &url, 100);
        client.download(4, &url, 100);
        let failed = client.fail();
        let up = |job| Done::Uploaded { job, status: 0 };
        let down = |job| Done::Downloaded {
            job,
            status: 0,
            body: Vec::new(),
        };
        assert_eq!(failed, [up(2), up(3), up(1), down(4), down(5)]);
        assert!(!client.pending() && !client.expecting());
        assert!(client.fail().is_empty());
    }

    #[test]
    fn a_gateway_ignores_what_is_no_file_packet() {
        let mut gateway = GatewayFiles::new(BASE);
        for bytes in [
            vec![0xc0, 0x00],
            packet("cv/abc/1".to_owned(), b"sealed".to_vec()),
            packet("$hide/put/1".to_owned(), Vec::new()),
            packet("$hide/put/x/head".to_owned(), Vec::new()),
            packet("$hide/put/1/done".to_owned(), b"200".to_vec()),
            packet("$hide/get/1/data".to_owned(), b"abc".to_vec()),
            packet("$hide/get/1/head/more".to_owned(), Vec::new()),
            b"not a packet".to_vec(),
        ] {
            assert_eq!(gateway.take(&bytes, FREE), None);
        }
        assert!(!gateway.pending());
        // A head that says nothing readable is refused, not ignored: its
        // client waits for a word.
        assert_eq!(
            gateway.take(&packet(topic("get", 1, "head"), vec![0xff]), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet(topic("put", 1, "head"), vec![0xff]), FREE),
            None
        );
        assert_eq!(
            said(&mut gateway),
            [word("get", 1, "head", "0 0 0"), word("put", 1, "done", "0")]
        );
    }

    #[test]
    fn pieces_nobody_takes_are_let_go_and_their_downloads_end_as_failed() {
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        let url = format!("{BASE}/ff");
        for job in 1..=3 {
            client.download(job, &url, 5000);
        }
        let asks = cross(&mut client, &mut gateway, 4096);
        assert_eq!(asks.len(), 3);
        assert_eq!((gateway.held(), gateway.fetched()), (15_000, 0));
        // Two pieces came; the third is still asked for.
        gateway.got(1, 206, 3000, file(3000));
        gateway.got(2, 206, 800, file(800));
        assert_eq!((gateway.held(), gateway.fetched()), (8800, 3800));
        // The client takes the heads and the start of the first piece.
        let first = gateway.fill(1000);
        assert!(gateway.fetched() < 3800 && gateway.fetched() > 2800);
        for (topic, payload) in publishes(&first) {
            assert_eq!(client.take(&topic, &payload), None);
        }
        // Nobody takes the rest: both pieces go, what is asked for stays.
        gateway.let_go();
        assert_eq!((gateway.held(), gateway.fetched()), (5000, 0));
        let failed = |job| Done::Downloaded {
            job,
            status: 0,
            body: Vec::new(),
        };
        assert_eq!(
            back(&mut client, &mut gateway, 4096),
            [failed(1), failed(2)]
        );
        // The piece still asked for comes as any does, and nothing is let
        // go where nothing is held.
        gateway.let_go();
        gateway.got(3, 206, 700, file(700));
        assert_eq!(
            back(&mut client, &mut gateway, 4096),
            [Done::Downloaded {
                job: 3,
                status: 200,
                body: file(700)
            }]
        );
        assert_eq!((gateway.held(), gateway.fetched()), (0, 0));
    }

    #[test]
    fn an_edge_knows_whether_the_broker_accepted_the_session() {
        let connack = |code: u8| {
            mqtt::encode(&Packet::Connack {
                session_present: code == 0,
                code,
            })
            .unwrap()
        };
        let ping = mqtt::encode(&Packet::Pingresp).unwrap();
        // Accepted once the broker's first packet is whole and says so,
        // however its bytes come, and from then on.
        for cut in 1..=5 {
            let mut edge = Edge::new();
            assert_eq!(edge.accepted(), None);
            let stream = [connack(0), ping.clone()].concat();
            let mut fed = 0;
            for chunk in stream.chunks(cut) {
                edge.push(chunk);
                fed += chunk.len();
                assert_eq!(edge.accepted(), (fed >= 4).then_some(true), "cut {cut}");
            }
        }
        // A refusal, a first packet that is no answer to a CONNECT, and an
        // answer of another length: none is an acceptance, ever.
        let not = [
            connack(5),
            ping.clone(),
            vec![0x20, 3, 0, 0, 0],
            vec![0x20, 0x82, 0, 0, 0],
        ];
        for first in not {
            let mut edge = Edge::new();
            edge.push(&first);
            edge.push(&connack(0));
            assert_eq!(edge.accepted(), Some(false), "{first:?}");
        }
    }

    #[test]
    fn an_edge_is_between_two_packets_and_nowhere_else() {
        let ping = mqtt::encode(&Packet::Pingresp).unwrap();
        let big = packet("cv/abc/0".to_owned(), vec![7; 300]);
        let stream = [ping.clone(), big.clone(), ping.clone()].concat();
        // Whole at the start and after each packet, whatever the cut.
        let ends = [ping.len(), ping.len() + big.len(), stream.len()];
        for cut in 1..=7 {
            let mut edge = Edge::new();
            assert!(edge.whole());
            let mut fed = 0;
            for chunk in stream.chunks(cut) {
                edge.push(chunk);
                fed += chunk.len();
                assert_eq!(edge.whole(), ends.contains(&fed), "cut {cut} at {fed}");
            }
        }
        // A stream whose lengths cannot be read is never between two.
        let mut edge = Edge::new();
        edge.push(&[0x30, 0xff, 0xff, 0xff, 0xff, 0x00]);
        assert!(!edge.whole());
        edge.push(&ping);
        assert!(!edge.whole());
    }
}
