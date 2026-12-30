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
//! an upload's length, its URL and its headers (`name: value`), or a
//! download's largest size and its URL; on the way down it is the status
//! and the length of what follows.
//!
//! Both ends are here, with no I/O: [`ClientFiles`] for the engine and
//! [`GatewayFiles`] for a gateway, which is told what to fetch ([`Ask`]) and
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

/// The head a gateway writes before a download's bytes.
fn served_head(job: u64, status: u16, length: usize) -> Vec<u8> {
    packet(
        topic("get", job, "head"),
        format!("{status} {length}").into_bytes(),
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
    /// reached or sent more than was asked.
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
    max: u64,
    /// The status and length the gateway announced.
    told: Option<(u16, usize)>,
    body: Vec<u8>,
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

    /// Asks for `url`, of `max` bytes at most.
    pub fn download(&mut self, job: u64, url: &str, max: u64) {
        self.asks.push_back(packet(
            topic("get", job, "head"),
            format!("{max}\n{url}").into_bytes(),
        ));
        self.downs.insert(
            job,
            Down {
                max,
                told: None,
                body: Vec::new(),
            },
        );
    }

    /// Whether bytes are still to be written into the stream.
    pub fn pending(&self) -> bool {
        !self.asks.is_empty() || !self.ups.is_empty()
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
                let status: u16 = words.next().and_then(|w| w.parse().ok()).unwrap_or(0);
                let length: u64 = words.next().and_then(|w| w.parse().ok()).unwrap_or(0);
                let fits = length <= down.max && down.told.is_none();
                match usize::try_from(length) {
                    Ok(length) if ok(status) && fits && length > 0 => {
                        down.told = Some((status, length));
                        None
                    }
                    _ => {
                        self.downs.remove(&job);
                        // A success that says more than was asked is none.
                        let status = if ok(status) && !fits { 0 } else { status };
                        Some(Done::Downloaded {
                            job,
                            status,
                            body: Vec::new(),
                        })
                    }
                }
            }
            ("get", "data") => {
                let down = self.downs.get_mut(&job)?;
                let (status, length) = down.told?;
                down.body.extend_from_slice(payload);
                if down.body.len() < length {
                    return None;
                }
                let down = self.downs.remove(&job)?;
                let whole = down.body.len() == length;
                Some(Done::Downloaded {
                    job,
                    status: if whole { status } else { 0 },
                    body: if whole { down.body } else { Vec::new() },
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

/// A request the gateway makes for a client.
#[derive(Debug, PartialEq, Eq)]
pub enum Ask {
    /// PUT `body` to `url` with exactly these headers; answer with
    /// [`GatewayFiles::put_done`].
    Put {
        /// The client's job.
        job: u64,
        /// A URL under the gateway's media base.
        url: String,
        /// Names from [`UPLOAD_HEADERS`], and their values.
        headers: Vec<(String, String)>,
        /// The file, whole.
        body: Vec<u8>,
    },
    /// GET `url`, reading `max` bytes at most; answer with
    /// [`GatewayFiles::got`].
    Get {
        /// The client's job.
        job: u64,
        /// A URL under the gateway's media base.
        url: String,
        /// The most to read.
        max: u64,
    },
}

struct Put {
    url: String,
    headers: Vec<(String, String)>,
    length: usize,
    body: Vec<u8>,
}

struct Served {
    job: u64,
    body: Vec<u8>,
    at: usize,
}

/// One session's files at the gateway: uploads being gathered, requests
/// under way, and downloads still to write into the stream.
pub struct GatewayFiles {
    /// Where every URL must start: the media domain's origin and a slash.
    under: String,
    puts: HashMap<u64, Put>,
    /// Uploads handed over, and the bytes each holds.
    putting: HashMap<u64, usize>,
    /// Downloads handed over, and the bytes each may bring.
    getting: HashMap<u64, u64>,
    /// Small packets to write: an upload's result, a download's head.
    words: VecDeque<Vec<u8>>,
    served: VecDeque<Served>,
    /// Bytes of files in memory, and reserved for downloads under way.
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
            putting: HashMap::new(),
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
        self.words.push_back(served_head(job, status, 0));
    }

    /// One file packet out of the client's stream. `free` is how many bytes
    /// the gateway can still hold across all its sessions. Returns the
    /// request to make, once there is one.
    pub fn take(&mut self, packet: &[u8], free: u64) -> Option<Ask> {
        let mut decoder = Decoder::default();
        decoder.push(packet);
        let Ok(Some(Packet::Publish { topic, payload, .. })) = decoder.next_packet() else {
            return None;
        };
        let (way, job, what) = parts(&topic)?;
        match (way, what) {
            ("put", "head") => self.put_head(job, &payload, free),
            ("put", "data") => self.put_data(job, &payload),
            ("get", "head") => self.get_head(job, &payload, free),
            _ => None,
        }
    }

    fn put_head(&mut self, job: u64, payload: &[u8], free: u64) -> Option<Ask> {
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
        let busy = self.puts.len().saturating_add(self.putting.len()) >= JOBS_MOST;
        let known = self.puts.contains_key(&job) || self.putting.contains_key(&job);
        let parsed = read().filter(|(url, _, length)| {
            !busy && !known && self.allowed(url) && *length <= FILE_MOST && *length <= free
        });
        let Some((url, headers, length)) = parsed else {
            if !known {
                self.refuse_put(job);
            }
            return None;
        };
        let Ok(length) = usize::try_from(length) else {
            self.refuse_put(job);
            return None;
        };
        self.held = self.held.saturating_add(count(length));
        if length == 0 {
            self.putting.insert(job, 0);
            return Some(Ask::Put {
                job,
                url,
                headers,
                body: Vec::new(),
            });
        }
        self.puts.insert(
            job,
            Put {
                url,
                headers,
                length,
                body: Vec::new(),
            },
        );
        None
    }

    fn put_data(&mut self, job: u64, payload: &[u8]) -> Option<Ask> {
        let put = self.puts.get_mut(&job)?;
        put.body.extend_from_slice(payload);
        if put.body.len() < put.length {
            return None;
        }
        let put = self.puts.remove(&job)?;
        if put.body.len() > put.length {
            self.held = self.held.saturating_sub(count(put.length));
            self.refuse_put(job);
            return None;
        }
        self.putting.insert(job, put.length);
        Some(Ask::Put {
            job,
            url: put.url,
            headers: put.headers,
            body: put.body,
        })
    }

    fn get_head(&mut self, job: u64, payload: &[u8], free: u64) -> Option<Ask> {
        let mut head = lines(payload);
        let max: u64 = head.next().and_then(|l| l.parse().ok()).unwrap_or(u64::MAX);
        let url = head.next().unwrap_or_default();
        let known = self.getting.contains_key(&job) || self.served.iter().any(|s| s.job == job);
        if known {
            return None;
        }
        let busy = self.getting.len().saturating_add(self.served.len()) >= JOBS_MOST;
        if busy || !self.allowed(url) || max > FILE_MOST || max > free {
            self.refuse_get(job, 0);
            return None;
        }
        self.getting.insert(job, max);
        self.held = self.held.saturating_add(max);
        Some(Ask::Get {
            job,
            url: url.to_owned(),
            max,
        })
    }

    /// The upload host's answer to an [`Ask::Put`]; 0 when it gave none.
    pub fn put_done(&mut self, job: u64, status: u16) {
        let Some(length) = self.putting.remove(&job) else {
            return;
        };
        self.held = self.held.saturating_sub(count(length));
        self.words.push_back(packet(
            topic("put", job, "done"),
            status.to_string().into_bytes(),
        ));
    }

    /// The media domain's answer to an [`Ask::Get`]; status 0 when it gave
    /// none or more than `max`.
    pub fn got(&mut self, job: u64, status: u16, body: Vec<u8>) {
        let Some(max) = self.getting.remove(&job) else {
            return;
        };
        self.held = self.held.saturating_sub(max);
        if count(body.len()) > max {
            return self.refuse_get(job, 0);
        }
        if !ok(status) || body.is_empty() {
            // A success with nothing in it is not a file.
            return self.refuse_get(job, if ok(status) { 0 } else { status });
        }
        self.words.push_back(served_head(job, status, body.len()));
        self.held = self.held.saturating_add(count(body.len()));
        self.served.push_back(Served { job, body, at: 0 });
    }

    /// Packets for the client's stream, `room` bytes of them at most: words
    /// first, then the download being served.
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
}

impl Edge {
    /// A stream at its first byte.
    pub fn new() -> Self {
        Self::default()
    }

    /// The stream's next bytes.
    pub fn push(&mut self, bytes: &[u8]) {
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

    #[test]
    fn an_upload_crosses_in_slices_and_is_one_put_at_the_gateway() {
        for room in [300, 1000, 22_000, 300_000] {
            let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
            let body = file(100_000);
            let url = format!("{BASE}/up/abc?sig=1");
            client.upload(7, &url, &headers(body.len()), body.clone());
            let asks = cross(&mut client, &mut gateway, room);
            assert_eq!(
                asks,
                [Ask::Put {
                    job: 7,
                    url,
                    headers: headers(body.len()),
                    body: body.clone(),
                }]
            );
            assert_eq!(gateway.held(), 100_000, "kept until the host answers");
            gateway.put_done(7, 200);
            assert_eq!(gateway.held(), 0);
            assert_eq!(
                back(&mut client, &mut gateway, room),
                [Done::Uploaded {
                    job: 7,
                    status: 200
                }]
            );
            assert!(!client.pending() && !gateway.pending());
        }
    }

    #[test]
    fn a_download_is_asked_for_fetched_once_and_comes_back_in_slices() {
        for room in [300, 1000, 14_000, 300_000] {
            let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
            let body = file(70_001);
            let url = format!("{BASE}/00ff");
            client.download(3, &url, 70_001);
            let asks = cross(&mut client, &mut gateway, room.max(200));
            assert_eq!(
                asks,
                [Ask::Get {
                    job: 3,
                    url,
                    max: 70_001
                }]
            );
            assert_eq!(gateway.held(), 70_001, "room is kept for what may come");
            gateway.got(3, 200, body.clone());
            assert_eq!(gateway.held(), 70_001);
            assert_eq!(
                back(&mut client, &mut gateway, room),
                [Done::Downloaded {
                    job: 3,
                    status: 200,
                    body: body.clone(),
                }]
            );
            assert_eq!(gateway.held(), 0);
        }
    }

    #[test]
    fn a_slice_fills_the_room_it_is_given_and_no_more() {
        let mut client = ClientFiles::new();
        client.upload(1, &format!("{BASE}/up/x"), &headers(200_000), file(200_000));
        let first = client.fill(50_000);
        // The head, then slices: within a packet's own bytes of the room.
        assert!(
            first.len() > 50_000 - 40 && first.len() <= 50_000,
            "{}",
            first.len()
        );
        // Too small a room takes nothing rather than a sliver.
        assert!(client.fill(60).is_empty());
        assert!(client.pending());
    }

    #[test]
    fn requests_go_before_the_upload_under_way() {
        let mut client = ClientFiles::new();
        client.upload(1, &format!("{BASE}/up/x"), &headers(50_000), file(50_000));
        let _ = client.fill(10_000);
        client.download(2, &format!("{BASE}/aa"), 10);
        let next = publishes(&client.fill(10_000));
        assert_eq!(next[0].0, "$hide/get/2/head");
        assert_eq!(next[1].0, "$hide/put/1/data");
    }

    #[test]
    fn a_gateway_fetches_only_under_its_base() {
        let mut gateway = GatewayFiles::new(BASE);
        let mut client = ClientFiles::new();
        for (job, url) in [
            "https://media.example.evil.test/aa",
            "https://media.example@evil.test/aa",
            "http://media.example/aa",
            "https://media.example/../aa",
            "https://media.example/a\\b",
            "https://media.example/a b",
            "https://media.example/a\r\nhost: x",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            let job = job as u64;
            client.download(job, url, 10);
            client.upload(100 + job, url, &headers(4), file(4));
        }
        assert!(cross(&mut client, &mut gateway, 4000).is_empty());
        let done = back(&mut client, &mut gateway, 4000);
        assert_eq!(done.len(), 16, "every one is refused: {done:?}");
        assert!(done.iter().all(|d| matches!(
            d,
            Done::Uploaded { status: 0, .. } | Done::Downloaded { status: 0, .. }
        )));
        assert_eq!(gateway.held(), 0);

        // A gateway with no base carries no file at all.
        let mut none = GatewayFiles::new("");
        client.download(1, "https://media.example/aa", 10);
        assert!(cross(&mut client, &mut none, 4000).is_empty());
        assert_eq!(back(&mut client, &mut none, 4000).len(), 1);
    }

    #[test]
    fn an_upload_carries_only_the_headers_an_upload_may() {
        let url = format!("{BASE}/up/x");
        for bad in [
            vec![("authorization".to_owned(), "x".to_owned())],
            vec![("Content-Type".to_owned(), "x".to_owned())],
            vec![("content-type".to_owned(), "a\r\nb".to_owned())],
            vec![("content-length".to_owned(), "5".to_owned())],
            vec![("content-type".to_owned(), "x".repeat(600))],
        ] {
            let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
            client.upload(1, &url, &bad, file(4));
            assert!(cross(&mut client, &mut gateway, 4000).is_empty(), "{bad:?}");
            assert_eq!(
                back(&mut client, &mut gateway, 4000),
                [Done::Uploaded { job: 1, status: 0 }]
            );
        }
    }

    #[test]
    fn what_a_gateway_holds_is_bounded() {
        let url = format!("{BASE}/aa");
        // No more than it has room for across its sessions.
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        client.download(1, &url, 5000);
        client.upload(2, &url, &headers(5000), file(5000));
        for packet in aside(&client.fill(1 << 20)) {
            assert_eq!(gateway.take(&packet, 4999), None);
        }
        assert_eq!(gateway.held(), 0);
        assert_eq!(back(&mut client, &mut gateway, 4000).len(), 2);

        // No file past the largest.
        client.download(3, &url, FILE_MOST + 1);
        assert!(cross(&mut client, &mut gateway, 4000).is_empty());
        assert_eq!(back(&mut client, &mut gateway, 4000).len(), 1);

        // No more than four of a kind at a time.
        for job in 10..16 {
            client.download(job, &url, 10);
        }
        assert_eq!(cross(&mut client, &mut gateway, 4000).len(), JOBS_MOST);
        assert_eq!(back(&mut client, &mut gateway, 4000).len(), 2);
        for job in 20..26 {
            client.upload(job, &url, &headers(100_000), file(100_000));
        }
        // Only the first is being written; the others wait their turn.
        let asks = cross(&mut client, &mut gateway, 1 << 20);
        assert_eq!(asks.len(), JOBS_MOST);
        assert_eq!(gateway.held(), 40 + 400_000);
        assert_eq!(back(&mut client, &mut gateway, 4000).len(), 2);

        // A body that says more than it announced is refused and dropped.
        let mut gateway = GatewayFiles::new(BASE);
        let head = format!("3\n{url}");
        assert_eq!(
            gateway.take(&packet(topic("put", 1, "head"), head.into_bytes()), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet(topic("put", 1, "data"), vec![0; 4]), FREE),
            None
        );
        assert_eq!(gateway.held(), 0);
        assert!(gateway.pending());
    }

    #[test]
    fn a_host_that_fails_or_says_too_much_is_a_failure_at_the_client() {
        let url = format!("{BASE}/aa");
        let (mut client, mut gateway) = (ClientFiles::new(), GatewayFiles::new(BASE));
        for job in 1..=4 {
            client.download(job, &url, 100);
        }
        assert_eq!(cross(&mut client, &mut gateway, 4000).len(), 4);
        gateway.got(1, 404, b"not found".to_vec());
        gateway.got(2, 200, file(101));
        gateway.got(3, 0, Vec::new());
        gateway.got(4, 200, Vec::new());
        // An answer nobody asked for changes nothing.
        gateway.got(9, 200, file(5));
        gateway.put_done(9, 200);
        assert_eq!(gateway.held(), 0);
        let empty = |job, status| Done::Downloaded {
            job,
            status,
            body: Vec::new(),
        };
        assert_eq!(
            back(&mut client, &mut gateway, 4000),
            [empty(1, 404), empty(2, 0), empty(3, 0), empty(4, 0)]
        );
    }

    #[test]
    fn a_client_believes_no_more_than_it_asked_for() {
        let mut client = ClientFiles::new();
        client.download(1, &format!("{BASE}/aa"), 10);
        let _ = client.fill(4000);
        // A head that announces more than was asked.
        let head = "200 11";
        assert_eq!(
            client.take("$hide/get/1/head", head.as_bytes()),
            Some(Done::Downloaded {
                job: 1,
                status: 0,
                body: Vec::new()
            })
        );
        // Data past the length announced.
        client.download(2, &format!("{BASE}/aa"), 10);
        let head = "200 4";
        assert_eq!(client.take("$hide/get/2/head", head.as_bytes()), None);
        // A second head changes nothing but ends the job.
        assert!(client.take("$hide/get/2/data", &[1, 2]).is_none());
        assert_eq!(
            client.take("$hide/get/2/data", &[3, 4, 5]),
            Some(Done::Downloaded {
                job: 2,
                status: 0,
                body: Vec::new()
            })
        );
        // Packets for jobs nobody started, and topics that are no file's.
        assert_eq!(client.take("$hide/get/5/data", &[1]), None);
        assert_eq!(client.take("$hide/put/5/done", b"200"), None);
        assert_eq!(client.take("$hide/put/x/done", b"200"), None);
        assert_eq!(client.take("$hide/put/5/done/more", b"200"), None);
        assert_eq!(client.take("$hide/other/5/done", b"200"), None);
        assert_eq!(client.take("u/abc/inbox", b"200"), None);
        // A result that is no number is a failure.
        client.upload(6, &format!("{BASE}/up"), &[], file(3));
        let _ = client.fill(4000);
        assert_eq!(
            client.take("$hide/put/6/done", b"fine"),
            Some(Done::Uploaded { job: 6, status: 0 })
        );
    }

    #[test]
    fn a_session_that_ends_fails_every_job_under_way() {
        let mut client = ClientFiles::new();
        // One written whole, one half written; one download asked for,
        // one still to ask.
        client.upload(1, &format!("{BASE}/up"), &[], file(10));
        client.upload(2, &format!("{BASE}/up"), &[], file(50_000));
        client.download(4, &format!("{BASE}/aa"), 10);
        let _ = client.fill(30_000);
        client.download(3, &format!("{BASE}/aa"), 10);
        let failed = client.fail();
        assert_eq!(
            failed,
            [
                Done::Uploaded { job: 2, status: 0 },
                Done::Uploaded { job: 1, status: 0 },
                Done::Downloaded {
                    job: 3,
                    status: 0,
                    body: Vec::new()
                },
                Done::Downloaded {
                    job: 4,
                    status: 0,
                    body: Vec::new()
                },
            ]
        );
        assert!(!client.pending());
        assert!(client.fail().is_empty());
        assert!(client.fill(4000).is_empty());
    }

    #[test]
    fn a_gateway_ignores_what_is_no_file_packet() {
        let mut gateway = GatewayFiles::new(BASE);
        assert_eq!(gateway.take(b"not a packet", FREE), None);
        assert_eq!(
            gateway.take(&mqtt::encode(&Packet::Pingreq).unwrap(), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet("u/abc/inbox".to_owned(), vec![1]), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet(topic("put", 1, "done"), vec![1]), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet(topic("put", 1, "data"), vec![1]), FREE),
            None
        );
        assert_eq!(
            gateway.take(&packet(topic("get", 1, "head"), b"{".to_vec()), FREE),
            None
        );
        // A head that is not one is refused; the same job asked twice is asked once.
        assert!(gateway.pending());
        let _ = gateway.fill(4000);
        let head = format!("5\n{BASE}/aa");
        let ask = packet(topic("get", 2, "head"), head.into_bytes());
        assert!(gateway.take(&ask, FREE).is_some());
        assert_eq!(gateway.take(&ask, FREE), None);
        assert!(!gateway.pending());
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
