//! The broker connection: one MQTT 3.1.1 session with a persistent session
//! (the broker's queue is the offline inbox), over hqn/1 when the server
//! advertises a gateway and this network has not been seen to block it,
//! else over WSS. The shell only moves bytes: the engine runs Noise and MQTT.
//!
//! Subscriptions follow MQTTService.swift: the client's own inbox and graph
//! nudge, and per friend the conversation and handshake topics (QoS 1) and
//! their presence (QoS 0). Presence is published retained, with a last will
//! saying offline. The broker is told a keep-alive of 60 s; a silent link
//! sends its PINGREQ after a silence drawn from 25 to 55 s, drawn afresh
//! for each one, so the keep-alives show a viewer of the network no beat.
//! Reconnect with backoff (2 s doubling to 30 s), and a failed hqn/1 attempt
//! falls back to WSS at once and is not retried on that network.
//!
//! The directory is not read on a clock. It is read at sign-in and on every
//! resume, when the server nudges, and once the subscriptions are confirmed
//! on a link the broker kept no session for (nothing was queued while away,
//! and the sign-in's read came before the subscriptions). A live link reads
//! it once more at a random moment 15 to 30 minutes on, drawn afresh each
//! time: the net under a nudge that was lost.

use std::collections::{HashMap, HashSet};

use hqchat_protocol::group::GroupId;
use hqchat_protocol::mqtt::{self, Decoder, Packet, QoS, Will};
use hqchat_protocol::noise::{self, FrameReader, HqnInitiator, ServerStaticPublic, Transport};
use hqchat_protocol::topics::{self, Route};
use hqchat_protocol::{OsEntropy, PeerId};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::core::Core;
use crate::effect::{CloseReason, ConnState, Effect, Endpoint, Method};
use crate::hide_link::{Carried, HideInfo, Link, parse_hide, parse_key};
use crate::http::{Answer, Pending};
use crate::types::Mode;

/// The keep-alive the broker is told: it drops a client silent for one and a
/// half times this, publishes its last will, and a push follows.
pub(crate) const KEEP_ALIVE_SECS: u16 = 60;
/// [`KEEP_ALIVE_SECS`] in milliseconds; a test keeps the two equal.
const KEEP_ALIVE_MS: i64 = 60_000;
/// A link that has written nothing sends a PINGREQ after a silence drawn
/// from this window, afresh for each one. A fixed 60 s is a beat that names
/// the app and says it is idle. The window ends before the declared
/// keep-alive, so the broker's view of a dead client is not slowed.
const PING_AFTER_MIN_MS: i64 = 25_000;
const PING_AFTER_MAX_MS: i64 = 55_000;
// Checked when the crate is built: a window that reached the declared
// keep-alive would let the broker drop a live client.
const _: () = assert!(PING_AFTER_MIN_MS < PING_AFTER_MAX_MS && PING_AFTER_MAX_MS < KEEP_ALIVE_MS);
const CONNACK_TIMEOUT_MS: i64 = 15_000;
/// No byte for this long on a live connection means it is dead.
const READ_TIMEOUT_MS: i64 = 2 * KEEP_ALIVE_MS;
const BACKOFF_START_MS: i64 = 2_000;
const BACKOFF_MAX_MS: i64 = 30_000;
/// A live link reads the directory again at a moment drawn from this window:
/// the net under a nudge that was lost (the server's publish failed, the
/// broker restarted). Drawn afresh each time, so it shows a viewer of the
/// network no beat.
const DIRECTORY_REREAD_MIN_MS: i64 = 15 * 60_000;
const DIRECTORY_REREAD_MAX_MS: i64 = 30 * 60_000;
/// QoS 1 publishes awaiting a PUBACK at once. Past it, messages wait in the
/// outbox for the next PUBACK, so a broker that stops acknowledging (or a
/// flood of challenges to answer) cannot exhaust the 16-bit packet ids.
const MAX_IN_FLIGHT: usize = 128;

/// What a QoS 1 publish of ours stands for, settled by its PUBACK.
#[derive(Debug, Clone)]
pub(crate) enum InFlight {
    /// A message frame (or receipt) for `peer`.
    Message {
        peer: PeerId,
        msg_id: String,
    },
    /// A group's roster, sealed for `peer`.
    Roster {
        group: GroupId,
        peer: PeerId,
    },
    Other,
}

/// The most gateway addresses taken from one answer: two of each family.
const HQN_ADDRS_MAX: usize = 4;

/// The gateway, as `/auth/transport` advertises it.
#[derive(Debug, Clone)]
pub(crate) struct HqnInfo {
    host: String,
    /// The gateway's addresses in the server's order; empty when it gave
    /// none. Dialling one of them keeps the gateway's name off the network:
    /// the Noise handshake proves the gateway by its key, not by its name.
    addrs: Vec<String>,
    port: u16,
    /// The path of the gateway's own WebSocket on the server, when it has
    /// one: hqn/1 inside a WebSocket, for a network that lets no raw TCP
    /// through. Whoever ends that WebSocket's TLS then sees sealed frames
    /// where the broker's WebSocket would show it topics and the CONNECT.
    ws: Option<String>,
    server: ServerStaticPublic,
}

impl HqnInfo {
    /// Where the `nth` attempt on a network goes: that address of the book,
    /// or the name when the server gave no address.
    fn dial(&self, nth: usize) -> &str {
        self.addrs.get(nth).map_or(&self.host, String::as_str)
    }
}

enum Noise {
    /// Over WSS: no Noise layer.
    None,
    /// msg1 sent, waiting for msg2.
    Waiting(Box<HqnInitiator>),
    Open(Box<Transport>),
}

pub(crate) struct Conn {
    pub id: u64,
    /// hqn/1 runs on this link: Noise, then MQTT inside it.
    hqn: bool,
    /// The link is raw TCP to the gateway, not a WebSocket.
    raw: bool,
    noise: Noise,
    frames: FrameReader,
    pub(crate) mqtt: Decoder,
    pub(crate) opened: bool,
    pub up: bool,
    opened_at: i64,
    pub(crate) last_write: i64,
    pub(crate) last_read: i64,
    /// The silence after `last_write` that the next keep-alive ends.
    ping_after: i64,
    next_packet_id: u16,
    pub inflight: HashMap<u16, InFlight>,
    /// The link is a hide one: no connection of the shell's, the stream
    /// crosses request bodies (`hide_link.rs`).
    pub(crate) hide: Option<Box<Link>>,
}

impl Conn {
    /// A link not opened yet, over the broker's WebSocket until said otherwise.
    pub(crate) fn new(id: u64, now: i64) -> Self {
        Self {
            id,
            hqn: false,
            raw: false,
            noise: Noise::None,
            frames: FrameReader::default(),
            mqtt: Decoder::default(),
            opened: false,
            up: false,
            opened_at: now,
            last_write: now,
            last_read: now,
            ping_after: ping_after(),
            next_packet_id: 0,
            inflight: HashMap::new(),
            hide: None,
        }
    }
}

#[derive(Default)]
pub(crate) struct Net {
    pub conn: Option<Conn>,
    next_conn: u64,
    hqn: Option<HqnInfo>,
    /// The hide carrier, as the server describes it.
    pub(crate) hide: Option<HideInfo>,
    /// Bodies of the hide carrier whose answer has not come, by request id.
    pub(crate) carried: HashMap<u64, Carried>,
    /// The hide link has requests to make when this call into the engine
    /// ends, as of this moment.
    pub(crate) hide_flush: Option<i64>,
    pub(crate) transport_fetched: bool,
    hqn_failed: HashSet<String>,
    /// Per network, which address of the gateway's book is dialled.
    hqn_addr: HashMap<String, usize>,
    backoff_ms: i64,
    retry_at: Option<i64>,
    /// When a live link next reads the directory unasked.
    next_reread: Option<i64>,
    /// The SUBSCRIBE whose confirmation is followed by a read of the
    /// directory: the one sent on a link the broker kept no session for.
    reread_on_suback: Option<u16>,
    /// The SUBSCRIBEs under way that ask for a lane, and at which places.
    lane_subscribes: Vec<(u16, Vec<bool>)>,
    /// The broker refused a lane on this run: its rules are from before
    /// the lanes, and a friend who wrote on theirs would not be heard.
    lanes_refused: bool,
    /// A word about the lanes is on its way to the server.
    telling_lanes: bool,
    scheduled: Option<i64>,
    /// The app went to the background: presence says offline, so the push
    /// bridge wakes this device for what arrives.
    away: bool,
    /// What is being written is nothing the person waits for (a receipt,
    /// presence): in hide mode it rides the next request and causes none.
    pub(crate) slow: bool,
}

/// The silence that the next keep-alive of a link ends.
fn ping_after() -> i64 {
    crate::jitter::between(PING_AFTER_MIN_MS, PING_AFTER_MAX_MS, &mut OsEntropy)
}

/// When a link that is up at `now` next reads the directory unasked.
fn reread_at(now: i64) -> i64 {
    now.saturating_add(crate::jitter::between(
        DIRECTORY_REREAD_MIN_MS,
        DIRECTORY_REREAD_MAX_MS,
        &mut OsEntropy,
    ))
}

fn presence_payload(online: bool) -> Vec<u8> {
    serde_json::json!({ "s": if online { "online" } else { "offline" } })
        .to_string()
        .into_bytes()
}

/// The WebSocket at `path` of the server.
fn ws_url(server_url: &str, path: &str) -> String {
    let base = server_url.trim_end_matches('/');
    let base = base.strip_prefix("https://").map_or_else(
        || base.replacen("http://", "ws://", 1),
        |r| format!("wss://{r}"),
    );
    format!("{base}{path}")
}

/// The longest path taken for the gateway's WebSocket.
const HQN_WS_PATH_MAX: usize = 64;

/// A path of the server and nothing else: one or more segments of letters,
/// digits, `-` and `_`. No host, no query, no way up, and not the broker's
/// own path, which takes no handshake.
pub(crate) fn plain_path(path: &str) -> bool {
    let segment = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    path.len() <= HQN_WS_PATH_MAX
        && path != "/mqtt"
        && path
            .strip_prefix('/')
            .is_some_and(|rest| rest.split('/').all(segment))
}

impl Core {
    pub fn network_key(&self) -> String {
        self.network
            .as_ref()
            .map(|n| n.key.clone())
            .unwrap_or_default()
    }

    /// Connects when started, signed in and not connected yet.
    pub fn connect(&mut self, now: i64) {
        if !self.started || self.net.conn.is_some() || self.me.is_none() {
            return;
        }
        if !self.auth.fresh(now) {
            return self.ensure_signed_in(now);
        }
        if !self.net.transport_fetched {
            self.net.transport_fetched = true;
            return self.request(
                Method::Get,
                "/auth/transport",
                None,
                false,
                Pending::Transport,
            );
        }
        self.open(now);
    }

    pub fn on_transport(&mut self, a: Answer, now: i64) {
        self.net.hqn = parse_hqn(&a, local_server(&self.config.server_url));
        self.net.hide = parse_hide(&a);
        // One key serves both carriers, and the pins hold it on both.
        let served = parse_key(&a);
        if let Some(key) = &served
            && !self.config.hqn_pins.is_empty()
            && !self.config.hqn_pins.contains(&hqn_key_fingerprint(key))
        {
            self.net.hqn = None;
            self.net.hide = None;
            self.emit(Effect::Dropped {
                reason: "the gateway key served is not one this build trusts".into(),
            });
        }
        self.open(now);
    }

    fn open(&mut self, now: i64) {
        if self.net.conn.is_some() {
            return;
        }
        self.net.retry_at = None;
        self.net.next_conn = self.net.next_conn.wrapping_add(1);
        let id = self.net.next_conn;
        if self.config.mode == Mode::Hide {
            // Nothing below is reached: no connection, and no fallback.
            return self.hide_open(id, now);
        }
        let raw = self.config.allow_hqn
            && self.net.hqn.is_some()
            && !self.net.hqn_failed.contains(&self.network_key());
        let nth = self
            .net
            .hqn_addr
            .get(&self.network_key())
            .copied()
            .unwrap_or(0);
        // Raw TCP first. Where a network lets none through, the gateway's
        // own WebSocket when the server has one, and only without one the
        // broker's WebSocket, which carries MQTT as it is.
        let sealed_ws = self
            .net
            .hqn
            .as_ref()
            .filter(|_| self.config.allow_hqn)
            .and_then(|h| h.ws.as_deref());
        let (endpoint, hqn) = match (&self.net.hqn, raw, sealed_ws) {
            (Some(h), true, _) => (
                Endpoint::Tcp {
                    host: h.dial(nth).to_owned(),
                    port: h.port,
                },
                true,
            ),
            (_, _, Some(path)) => (
                Endpoint::Wss {
                    url: ws_url(&self.config.server_url, path),
                },
                true,
            ),
            _ => (
                Endpoint::Wss {
                    url: ws_url(&self.config.server_url, "/mqtt"),
                },
                false,
            ),
        };
        self.net.conn = Some(Conn {
            hqn,
            raw,
            ..Conn::new(id, now)
        });
        self.emit(Effect::Connection(ConnState::Connecting));
        self.emit(Effect::Open { conn: id, endpoint });
        self.schedule(now);
    }

    fn current(&mut self, conn: u64) -> Option<&mut Conn> {
        self.net.conn.as_mut().filter(|c| c.id == conn)
    }

    /// The connection is up: send the CONNECT (inside msg1 over hqn/1).
    pub fn on_opened(&mut self, conn: u64, now: i64) {
        let Some(connect) = self.connect_bytes(KEEP_ALIVE_SECS, now) else {
            return self.drop_conn(conn, now, true);
        };
        let server = self.net.hqn.as_ref().map(|h| h.server.clone());
        let kem = self.kem;
        let Some(c) = self.current(conn) else { return };
        c.opened = true;
        c.last_write = now;
        let bytes = if c.hqn {
            let Some(server) = server else { return };
            let Ok(mut initiator) = HqnInitiator::new(server, &mut OsEntropy) else {
                return;
            };
            let Ok(msg1) = initiator.write_message1(&kem, &connect) else {
                return;
            };
            let Ok(framed) = noise::frame(&msg1) else {
                return;
            };
            let mut out = initiator.opening().to_vec();
            out.extend_from_slice(&framed);
            c.noise = Noise::Waiting(Box::new(initiator));
            out
        } else {
            connect
        };
        self.emit(Effect::Write { conn, bytes });
    }

    /// The MQTT CONNECT of this client, with a proof made now and the last
    /// will that says offline. `None` when no proof can be made.
    pub(crate) fn connect_bytes(&mut self, keep_alive: u16, now: i64) -> Option<Vec<u8>> {
        let password = self.connect_password(now)?;
        let me = self.me.clone()?;
        mqtt::encode(&Packet::Connect {
            client_id: me.to_string(),
            username: Some(me.to_string()),
            password: Some(password.into_bytes()),
            keep_alive,
            clean_session: false,
            will: Some(Will {
                topic: topics::presence_topic(&me),
                payload: presence_payload(false),
                qos: QoS::AtLeastOnce,
                retain: true,
            }),
        })
        .ok()
    }

    pub fn on_bytes(&mut self, conn: u64, bytes: &[u8], now: i64) {
        let mut broken = false;
        {
            let Some(c) = self.current(conn) else { return };
            c.last_read = now;
            if c.hqn {
                c.frames.push(bytes);
                while let Some(frame) = c.frames.next_frame() {
                    match std::mem::replace(&mut c.noise, Noise::None) {
                        Noise::Waiting(initiator) => match initiator.read_message2(&frame) {
                            Ok((_, transport)) => c.noise = Noise::Open(Box::new(transport)),
                            Err(_) => broken = true,
                        },
                        Noise::Open(mut transport) => {
                            match transport.recv.decrypt(&frame) {
                                Ok(plain) => c.mqtt.push(&plain),
                                Err(_) => broken = true,
                            }
                            c.noise = Noise::Open(transport);
                        }
                        Noise::None => broken = true,
                    }
                    if broken {
                        break;
                    }
                }
            } else {
                c.mqtt.push(bytes);
            }
        }
        self.on_stream(conn, broken, now);
    }

    /// Handles the packets the link's decoder holds. A stream that does not
    /// parse, or a carrier already found `broken`, ends the link.
    pub(crate) fn on_stream(&mut self, conn: u64, mut broken: bool, now: i64) {
        let mut packets = Vec::new();
        if let Some(c) = self.current(conn) {
            while !broken {
                match c.mqtt.next_packet() {
                    Ok(Some(p)) => packets.push(p),
                    Ok(None) => break,
                    Err(_) => broken = true,
                }
            }
        }
        for p in packets {
            self.on_packet(conn, p, now);
        }
        if broken {
            self.emit(Effect::Dropped {
                reason: "the broker stream is malformed".into(),
            });
            self.drop_conn(conn, now, true);
        }
        self.schedule(now);
    }

    /// One packet from the broker. What the engine writes in answer to it
    /// (an acknowledgement, a receipt, what was queued while offline) is
    /// nothing the person did: on a hide link it rides the requests that
    /// come. A handshake's next step is the exception (`publish_now`).
    fn on_packet(&mut self, conn: u64, packet: Packet, now: i64) {
        let slow = std::mem::replace(&mut self.net.slow, true);
        self.answer_packet(conn, packet, now);
        self.net.slow = slow;
    }

    fn answer_packet(&mut self, conn: u64, packet: Packet, now: i64) {
        match packet {
            Packet::Connack {
                code: 0,
                session_present,
            } => self.on_connected(conn, session_present, now),
            Packet::Connack { code, .. } => {
                if code == 4 || code == 5 {
                    // Refused credentials: the next attempt gets fresh ones.
                    self.auth.key_expires_at = 0;
                }
                self.emit(Effect::Dropped {
                    reason: format!("the broker refused the connection ({code})"),
                });
                self.drop_conn(conn, now, true);
            }
            Packet::Publish {
                topic,
                payload,
                qos,
                packet_id,
                ..
            } => {
                // Acknowledged once handled: a frame whose message or session
                // could not be written comes again on the next connection.
                self.write_failed = false;
                self.on_publish(&topic, payload, now);
                if let (QoS::AtLeastOnce, Some(packet_id), false) =
                    (qos, packet_id, self.write_failed)
                {
                    self.send_packet(&Packet::Puback { packet_id }, now);
                }
            }
            Packet::Oversized { qos, packet_id } => {
                if let (QoS::AtLeastOnce, Some(packet_id)) = (qos, packet_id) {
                    self.send_packet(&Packet::Puback { packet_id }, now);
                }
                self.emit(Effect::Dropped {
                    reason: "a publish over the packet size limit".into(),
                });
            }
            Packet::Puback { packet_id } => {
                let settled = self
                    .net
                    .conn
                    .as_mut()
                    .and_then(|c| c.inflight.remove(&packet_id));
                match settled {
                    Some(InFlight::Message { peer, msg_id }) => self.on_puback(&peer, &msg_id, now),
                    Some(InFlight::Roster { group, peer }) => {
                        self.on_roster_puback(&group, &peer, now);
                    }
                    Some(InFlight::Other) | None => {}
                }
            }
            Packet::Suback { packet_id, codes } => {
                if codes.contains(&0x80) {
                    self.emit(Effect::Dropped {
                        reason: "the broker refused a subscription".into(),
                    });
                }
                if let Some(at) = self
                    .net
                    .lane_subscribes
                    .iter()
                    .position(|(id, _)| *id == packet_id)
                {
                    let (_, lanes) = self.net.lane_subscribes.swap_remove(at);
                    if lanes
                        .iter()
                        .zip(&codes)
                        .any(|(lane, code)| *lane && *code == 0x80)
                    {
                        self.net.lanes_refused = true;
                    }
                }
                self.tell_lanes();
                if self.net.reread_on_suback == Some(packet_id) {
                    self.net.reread_on_suback = None;
                    self.sync_directory();
                }
            }
            _ => {}
        }
    }

    fn on_connected(&mut self, conn: u64, session_present: bool, now: i64) {
        let Some(me) = self.me.clone() else { return };
        let Some(c) = self.current(conn) else { return };
        c.up = true;
        self.net.backoff_ms = 0;
        self.net.next_reread = Some(reread_at(now));
        self.emit(Effect::Connection(ConnState::Connected));
        let mut filters = vec![
            (topics::inbox_topic(&me), QoS::AtLeastOnce),
            (topics::graph_topic(&me), QoS::AtLeastOnce),
        ];
        for p in self.peers.values() {
            filters.extend(crate::directory::peer_filters(p, &me));
        }
        filters.extend(self.group_filters());
        let subscribed = self.subscribe(filters, now);
        // A session the broker kept holds the nudges sent while this client
        // was away, and they arrive now. Without one nothing was queued, and
        // the read at sign-in came before these subscriptions: read again
        // once they are confirmed, so no change falls between the two.
        self.net.reread_on_suback = if session_present { None } else { subscribed };
        let online = !self.net.away;
        self.publish_slow(
            topics::presence_topic(&me),
            presence_payload(online),
            true,
            now,
        );
        self.on_link_up(now);
    }

    /// Routes an inbound publish by its topic.
    fn on_publish(&mut self, topic: &str, payload: Vec<u8>, now: i64) {
        if topic.starts_with(hqchat_protocol::hide_files::PREFIX) {
            // A file's slice, written into the stream by the gateway of a
            // hide session. No broker delivers under this prefix.
            return self.hide_file_packet(topic, &payload, now);
        }
        match topics::route(topic) {
            Some(Route::Presence(id)) => {
                let online = serde_json::from_slice::<Value>(&payload)
                    .ok()
                    .and_then(|v| v.get("s").and_then(Value::as_str).map(|s| s == "online"))
                    .unwrap_or(false);
                if let Some(p) = self.peers.get_mut(&id)
                    && p.online != online
                {
                    p.online = online;
                    self.emit(Effect::PresenceChanged {
                        peer: id.to_string(),
                        online,
                    });
                }
            }
            Some(Route::Graph(_)) => self.sync_directory(),
            Some(
                Route::Inbox(_)
                | Route::Conversation(_)
                | Route::Handshake(_)
                | Route::ConversationLane(..)
                | Route::HandshakeLane(..)
                | Route::Mailbox(_),
            ) => {
                self.on_frame(topic, payload, now);
            }
            None => self.emit(Effect::Dropped {
                reason: format!("publish on {}", topics::redacted(topic)),
            }),
        }
    }

    // ── Sending ────────────────────────────────────────────────────────────

    fn send_packet(&mut self, packet: &Packet, now: i64) -> bool {
        let Ok(bytes) = mqtt::encode(packet) else {
            return false;
        };
        let Some(c) = self.net.conn.as_mut().filter(|c| c.opened) else {
            return false;
        };
        if c.hide.is_some() {
            // Only what the person does is a tap: a message, an invitation.
            // A keep-alive, an acknowledgement, a receipt, presence and
            // every answer to a packet that arrived ride the next request.
            let urgent = !self.net.slow
                && matches!(
                    packet,
                    Packet::Publish { .. } | Packet::Subscribe { .. } | Packet::Unsubscribe { .. }
                );
            return self.hide_send(&bytes, urgent, now);
        }
        let bytes = match &mut c.noise {
            Noise::None if !c.hqn => bytes,
            Noise::Open(t) => match noise::seal_frames(&mut t.send, &bytes) {
                Ok(b) => b,
                Err(_) => return false,
            },
            _ => return false,
        };
        c.last_write = now;
        let conn = c.id;
        self.emit(Effect::Write { conn, bytes });
        true
    }

    /// A packet id not in flight, or `None` when `MAX_IN_FLIGHT` publishes
    /// already wait for their PUBACK: the caller keeps the message queued.
    fn packet_id(&mut self) -> Option<u16> {
        let c = self.net.conn.as_mut()?;
        if c.inflight.len() >= MAX_IN_FLIGHT {
            return None;
        }
        // Fewer than MAX_IN_FLIGHT ids are taken, so a free one is near.
        for _ in 0..=MAX_IN_FLIGHT {
            c.next_packet_id = c.next_packet_id.wrapping_add(1);
            if c.next_packet_id != 0 && !c.inflight.contains_key(&c.next_packet_id) {
                return Some(c.next_packet_id);
            }
        }
        None
    }

    /// Publishes at QoS 1 on a live link; false when there is none.
    pub fn publish(
        &mut self,
        topic: String,
        payload: Vec<u8>,
        retain: bool,
        what: InFlight,
        now: i64,
    ) -> bool {
        if !self.net.conn.as_ref().is_some_and(|c| c.up) {
            return false;
        }
        let Some(packet_id) = self.packet_id() else {
            return false;
        };
        let packet = Packet::Publish {
            topic,
            payload,
            qos: QoS::AtLeastOnce,
            retain,
            packet_id: Some(packet_id),
            dup: false,
        };
        if !self.send_packet(&packet, now) {
            return false;
        }
        if let Some(c) = self.net.conn.as_mut() {
            c.inflight.insert(packet_id, what);
        }
        true
    }

    /// Publishes something nobody waits for: on a hide link it rides the
    /// next request, whenever that is.
    pub(crate) fn publish_slow(
        &mut self,
        topic: String,
        payload: Vec<u8>,
        retain: bool,
        now: i64,
    ) -> bool {
        let slow = std::mem::replace(&mut self.net.slow, true);
        let sent = self.publish(topic, payload, retain, InFlight::Other, now);
        self.net.slow = slow;
        sent
    }

    /// Publishes a handshake's next step. It answers a packet that arrived,
    /// yet it cannot ride whatever comes: the other side waits a minute for
    /// it and no longer. On a hide link it leaves as what the person writes
    /// does, in a page that opens.
    pub(crate) fn publish_now(&mut self, topic: String, payload: Vec<u8>, now: i64) -> bool {
        let slow = std::mem::replace(&mut self.net.slow, false);
        let sent = self.publish(topic, payload, false, InFlight::Other, now);
        self.net.slow = slow;
        sent
    }

    /// Announces presence (retained). Offline when the app goes to the
    /// background, where the OS freezes the link and the broker would keep
    /// this client online until the keep-alive lapses; online on return.
    /// True when the announcement was written to a live link.
    pub fn set_presence(&mut self, online: bool, now: i64) -> bool {
        self.net.away = !online;
        // A hide link scrolls for a person who is there, and only fetches
        // for one who left.
        self.hide_there(online, now);
        let Some(me) = self.me.clone() else {
            return false;
        };
        self.publish_slow(
            topics::presence_topic(&me),
            presence_payload(online),
            true,
            now,
        )
    }

    pub fn link_up(&self) -> bool {
        self.net.conn.as_ref().is_some_and(|c| c.up)
    }

    /// Subscribes to `filters`; the packet id its SUBACK will carry, when
    /// one went out.
    fn subscribe(&mut self, filters: Vec<(String, QoS)>, now: i64) -> Option<u16> {
        if filters.is_empty() {
            return None;
        }
        let packet_id = self.packet_id()?;
        let lanes: Vec<bool> = filters
            .iter()
            .map(|(f, _)| {
                matches!(
                    topics::route(f),
                    Some(Route::ConversationLane(..) | Route::HandshakeLane(..))
                )
            })
            .collect();
        if lanes.contains(&true) {
            self.net.lane_subscribes.push((packet_id, lanes));
        }
        self.send_packet(&Packet::Subscribe { packet_id, filters }, now);
        Some(packet_id)
    }

    /// Tells the server whether this client follows the lanes, when the
    /// server holds otherwise: it does once the broker confirmed its
    /// subscriptions, unless the broker refused it a lane. Two friends write
    /// on their lanes only when both said so; a word the server did not take
    /// is said again after the next confirmation.
    fn tell_lanes(&mut self) {
        let follows = !self.net.lanes_refused;
        if self.net.telling_lanes || self.auth.lanes.is_none_or(|held| held == follows) {
            return;
        }
        self.net.telling_lanes = true;
        self.request(
            Method::Post,
            "/lanes",
            Some(json!({ "follows": follows })),
            true,
            Pending::Lanes,
        );
    }

    pub(crate) fn on_lanes(&mut self, a: &Answer) {
        self.net.telling_lanes = false;
        if let Some(held) = a
            .body
            .get("lanes")
            .and_then(Value::as_bool)
            .filter(|_| a.ok())
        {
            self.auth.lanes = Some(held);
        }
    }

    /// Friend topics changed: follow them on a live link (a reconnect
    /// subscribes to everything anyway).
    pub fn on_topics_changed(&mut self, subscribe: Vec<(String, QoS)>, unsubscribe: Vec<String>) {
        if !self.link_up() {
            return;
        }
        let now = self.net.conn.as_ref().map_or(0, |c| c.last_write);
        if !unsubscribe.is_empty()
            && let Some(packet_id) = self.packet_id()
        {
            self.send_packet(
                &Packet::Unsubscribe {
                    packet_id,
                    filters: unsubscribe,
                },
                now,
            );
        }
        self.subscribe(subscribe, now);
    }

    // ── Closing and reconnecting ───────────────────────────────────────────

    /// The engine gives up on `conn`: asks the shell to close it, then
    /// treats it as closed.
    fn drop_conn(&mut self, conn: u64, now: i64, retry: bool) {
        if self.current(conn).is_none() {
            return;
        }
        if !self.hide_goodbye(conn) {
            self.emit(Effect::Close { conn });
        }
        self.closed(conn, now, retry);
    }

    pub fn on_closed(&mut self, conn: u64, _reason: &CloseReason, now: i64) {
        self.closed(conn, now, true);
    }

    pub(crate) fn closed(&mut self, conn: u64, now: i64, retry: bool) {
        let Some(mut c) = self.net.conn.take_if(|c| c.id == conn) else {
            return;
        };
        if let Some(link) = c.hide.as_deref_mut() {
            self.hide_files_lost(link, now);
        }
        if c.raw && !c.up {
            // Nothing answered there: the next address of the book at once.
            // With none left this network blocks or breaks raw TCP, and it
            // is a WebSocket from now on. The gateway's name is not a
            // further try.
            let key = self.network_key();
            let next = self
                .net
                .hqn_addr
                .get(&key)
                .copied()
                .unwrap_or(0)
                .saturating_add(1);
            let more = self.net.hqn.as_ref().is_some_and(|h| next < h.addrs.len());
            if more {
                self.net.hqn_addr.insert(key, next);
            } else {
                self.net.hqn_failed.insert(key);
            }
            self.net.retry_at = Some(now);
        } else if retry {
            self.back_off(now);
        }
        self.net.next_reread = None;
        self.net.reread_on_suback = None;
        self.net.lane_subscribes.clear();
        self.emit(Effect::Connection(ConnState::Offline));
        let online: Vec<PeerId> = self
            .peers
            .values()
            .filter(|p| p.online)
            .map(|p| p.id.clone())
            .collect();
        for id in online {
            if let Some(p) = self.peers.get_mut(&id) {
                p.online = false;
            }
            self.emit(Effect::PresenceChanged {
                peer: id.to_string(),
                online: false,
            });
        }
        self.on_link_down(c.inflight, now);
        if self.net.retry_at == Some(now) {
            self.connect(now);
        }
        self.schedule(now);
    }

    /// Opens the connection anew: the broker sends again, on the new one,
    /// every frame it was not acknowledged.
    pub(crate) fn connect_anew(&mut self, now: i64) {
        if let Some(conn) = self.net.conn.as_ref().map(|c| c.id) {
            self.drop_conn(conn, now, false);
            self.connect(now);
        }
    }

    /// The next attempt, one backoff step later (2 s doubling to 30 s).
    fn back_off(&mut self, now: i64) {
        self.net.backoff_ms = self
            .net
            .backoff_ms
            .saturating_mul(2)
            .clamp(BACKOFF_START_MS, BACKOFF_MAX_MS);
        self.net.retry_at = Some(now.saturating_add(self.net.backoff_ms));
    }

    /// A sign-in that failed on the way: [`Self::tick`] tries again once the
    /// backoff has passed.
    pub fn retry_later(&mut self, now: i64) {
        self.back_off(now);
        self.schedule(now);
    }

    pub fn on_network_changed(&mut self, network: crate::types::NetworkInfo, now: i64) {
        let changed = self.network.as_ref().is_none_or(|n| n.key != network.key);
        self.network = Some(network);
        if !changed {
            return;
        }
        self.net.backoff_ms = 0;
        if let Some(conn) = self.net.conn.as_ref().map(|c| c.id) {
            self.drop_conn(conn, now, false);
        }
        self.connect(now);
    }

    /// The person chose a mode. The link of the mode it leaves is closed and
    /// the other mode's is opened at once; nothing is left to a timer, and
    /// nothing changes when it is the mode in use.
    pub fn set_mode(&mut self, mode: Mode, now: i64) {
        if self.config.mode == mode {
            return;
        }
        self.config.mode = mode;
        self.net.backoff_ms = 0;
        if let Some(conn) = self.net.conn.as_ref().map(|c| c.id) {
            self.drop_conn(conn, now, false);
        }
        self.connect(now);
    }

    /// A timer fired or the shell resumed. What the engine writes then
    /// (what is sent again, a group's copies at their pace, a list read
    /// again) is nothing the person did: on a hide link it rides the
    /// requests that come.
    pub fn tick(&mut self, now: i64) {
        let slow = std::mem::replace(&mut self.net.slow, true);
        self.on_tick(now);
        self.net.slow = slow;
    }

    fn on_tick(&mut self, now: i64) {
        // Woken before the deadline asked for (Node's loop clock lags behind
        // after a long burst of crypto): that timer is spent, so the same
        // deadline is asked for again. Otherwise nothing is left armed, and a
        // headless shell with no connection open simply exits. A deadline
        // already reached keeps its dedup, so one still due is not re-armed
        // in a loop.
        if self.net.scheduled.is_some_and(|t| now < t) {
            self.net.scheduled = None;
        }
        if let Some(c) = self.net.conn.as_ref() {
            let id = c.id;
            let connack_late = !c.up && now.saturating_sub(c.opened_at) >= CONNACK_TIMEOUT_MS;
            let silent = c.up && now.saturating_sub(c.last_read) >= READ_TIMEOUT_MS;
            if connack_late || silent {
                self.drop_conn(id, now, true);
            } else if c.up && now.saturating_sub(c.last_write) >= c.ping_after {
                self.send_packet(&Packet::Pingreq, now);
                if let Some(c) = self.net.conn.as_mut() {
                    c.ping_after = ping_after();
                }
            }
        }
        if self.net.conn.as_ref().is_some_and(|c| c.hide.is_some()) {
            // The moment the hide link may ask again has perhaps come.
            self.net.hide_flush.get_or_insert(now);
        }
        if self.link_up() && self.net.next_reread.is_some_and(|t| now >= t) {
            self.net.next_reread = Some(reread_at(now));
            self.sync_directory();
        }
        if self.net.conn.is_none() && self.net.retry_at.is_some_and(|t| now >= t) {
            self.net.retry_at = None;
            self.connect(now);
        }
        self.resend_unanswered(now);
        self.pace_tick(now);
        self.early_roster_tick(now);
        self.keep_schedule(now);
        self.schedule(now);
    }

    /// Asks the shell for a tick at the next deadline, when it moved.
    pub fn schedule(&mut self, now: i64) {
        let mut next: Option<i64> = None;
        let mut at = |t: i64| next = Some(next.map_or(t, |n: i64| n.min(t)));
        if let Some(c) = self.net.conn.as_ref() {
            if c.up {
                at(c.last_write.saturating_add(c.ping_after));
                at(c.last_read.saturating_add(READ_TIMEOUT_MS));
            } else {
                at(c.opened_at.saturating_add(CONNACK_TIMEOUT_MS));
            }
            if let Some(t) = c.hide.as_ref().and_then(|l| l.next_request()) {
                at(t);
            }
        }
        if let Some(t) = self.net.retry_at {
            at(t);
        }
        if let Some(t) = self.net.next_reread {
            at(t);
        }
        for (t, _) in self.convo.unanswered.values() {
            at(*t);
        }
        if let Some(t) = self.fanout.wake {
            at(t);
        }
        // One already due goes at the next flush: asked for again, it would
        // hold every later deadline back.
        if let Some(t) = self.next_early_roster(now) {
            at(t);
        }
        // Only while linked: a shell with nothing else armed may stop, and
        // the next sign-in moves the schedule anyway.
        if let Some(t) = self
            .unlocked
            .as_ref()
            .filter(|_| self.link_up())
            .and_then(|u| u.schedule.next_change())
            .and_then(|s| i64::try_from(s).ok())
            .map(|s| s.saturating_mul(1000))
        {
            at(t);
        }
        if let Some(at) = next
            && next != self.net.scheduled
        {
            self.net.scheduled = next;
            self.emit(Effect::Timer { at });
        }
    }
}

/// A gateway key's fingerprint, as `Config::hqn_pins` lists them: hex of
/// SHA-256 over a label, the key id, the X25519 key and the HQC key.
pub fn hqn_key_fingerprint(key: &ServerStaticPublic) -> String {
    let mut h = Sha256::new();
    h.update(b"hqchat/hqn-key/v1");
    h.update([key.key_id]);
    h.update(key.x25519);
    h.update(key.hqc.as_bytes());
    hex::encode(h.finalize())
}

/// Whether anyone on the internet can reach `addr`: not loopback, private,
/// link-local, carrier NAT or unspecified, and not an IPv4 address written
/// as IPv6. The server keeps the same list for the addresses it looks up.
fn public_addr(addr: &std::net::IpAddr) -> bool {
    match addr {
        std::net::IpAddr::V4(v4) => {
            let [first, second, ..] = v4.octets();
            let carrier_nat = first == 100 && (64..128).contains(&second);
            !(first == 0
                || carrier_nat
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local())
        }
        std::net::IpAddr::V6(v6) => {
            let [first, ..] = v6.segments();
            let unique_local = first & 0xfe00 == 0xfc00;
            let link_local = first & 0xffc0 == 0xfe80;
            !(v6.is_loopback()
                || v6.is_unspecified()
                || unique_local
                || link_local
                || v6.to_ipv4_mapped().is_some())
        }
    }
}

/// The host a URL names, without its port or brackets.
fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => authority.split(':').next().unwrap_or_default(),
    }
}

/// Whether the server this build names is on this machine or this network:
/// a development stack, whose gateway is there too.
fn local_server(server_url: &str) -> bool {
    let host = host_of(server_url);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|addr| !public_addr(&addr))
}

/// The gateway from `/auth/transport`, when enabled and well-formed. The
/// server says where it is, and the shell dials what it says: an address on
/// the person's own machine or network is not taken from it, unless the
/// build's own server is there (`local`).
fn parse_hqn(a: &Answer, local: bool) -> Option<HqnInfo> {
    let usable = |addr: &str| {
        addr.parse::<std::net::IpAddr>()
            .is_ok_and(|addr| local || public_addr(&addr))
    };
    let h = a.body.get("hqn")?;
    if !a.ok() || h.get("enabled").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let host = h.get("host")?.as_str()?.to_owned();
    if host.parse::<std::net::IpAddr>().is_ok() && !usable(&host) {
        return None;
    }
    let port = u16::try_from(h.get("port")?.as_u64()?).ok()?;
    let server = parse_key(a)?;
    let addrs = h
        .get("addrs")
        .and_then(Value::as_array)
        .map(|served| {
            served
                .iter()
                .filter_map(Value::as_str)
                .filter(|a| usable(a))
                .take(HQN_ADDRS_MAX)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let ws = h
        .get("ws")
        .and_then(Value::as_str)
        .filter(|p| plain_path(p))
        .map(str::to_owned);
    Some(HqnInfo {
        host,
        addrs,
        port,
        ws,
        server,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_keep_alive_is_the_same_in_both_units() {
        assert_eq!(i64::from(KEEP_ALIVE_SECS) * 1000, KEEP_ALIVE_MS);
    }

    #[test]
    fn every_keep_alive_leaves_inside_its_window() {
        for _ in 0..200 {
            assert!((PING_AFTER_MIN_MS..=PING_AFTER_MAX_MS).contains(&ping_after()));
        }
    }

    #[test]
    fn a_url_names_its_host_whatever_surrounds_it() {
        for (url, host) in [
            ("https://hqchat.app", "hqchat.app"),
            ("https://hqchat.app/", "hqchat.app"),
            ("http://localhost:3000/x?y#z", "localhost"),
            ("http://[::1]:3000", "::1"),
            ("10.0.2.2:3000", "10.0.2.2"),
            ("", ""),
        ] {
            assert_eq!(host_of(url), host, "{url}");
        }
        assert!(local_server("http://LOCALHOST:3000"));
        assert!(local_server("http://192.168.1.20:3000"));
        assert!(!local_server("https://hqchat.app"));
        assert!(!local_server("https://203.0.113.7"));
    }

    #[test]
    fn the_wss_url_follows_the_server_url() {
        assert_eq!(
            ws_url("https://hqchat.app", "/mqtt"),
            "wss://hqchat.app/mqtt"
        );
        assert_eq!(
            ws_url("https://hqchat.app/", "/hqn"),
            "wss://hqchat.app/hqn"
        );
        assert_eq!(
            ws_url("http://127.0.0.1:8090", "/mqtt"),
            "ws://127.0.0.1:8090/mqtt"
        );
    }
}
