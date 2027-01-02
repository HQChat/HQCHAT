//! Conversations: `services/server/test/reference/client/conversation.ts` on the
//! protocol crate, with what the Apple app adds around it.
//!
//! - **Sending.** A message is stored, sealed, before anything leaves, and
//!   waits in the outbox until the broker acknowledges it. The first send to
//!   a friend fetches and checks their identity key, claims their prekeys and
//!   starts a session; the init header rides on every frame until they
//!   answer. A link that drops before the PUBACK sends again under the same
//!   id (the receiver keeps the first copy).
//! - **Receiving.** A frame must come from a friend, be addressed to us and
//!   arrive on the topic its kind belongs to. An unproven init is held and
//!   its sender challenged on the friendship's handshake topic; the proof
//!   releases the frames of that one init. Messages are stored and
//!   acknowledged with a receipt; a receipt marks ours delivered.
//! - **Locked.** Frames that arrive while locked are sealed to the device
//!   key as they came and opened, in order, by the next unlock; the shell
//!   gets a notification without content meanwhile.
//! - **Both sides at once.** When an init crosses ours, the lower id keeps
//!   its session and the higher one yields, adopts the other's and sends
//!   its unconfirmed messages again (`InitCollision` in the Apple app).

use std::collections::{HashMap, HashSet};

use hqc::{Ciphertext, PublicKey, SecretKey};
use hqchat_protocol::body::Body;
use hqchat_protocol::envelope::{self, Frame, Header, InitFields, Kind, OneTime};
use hqchat_protocol::group::GroupId;
use hqchat_protocol::handshake::{self, HandshakeFrame};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::media::MediaPointer;
use hqchat_protocol::prekey_schedule;
use hqchat_protocol::ratchet::{self, InitHeader, MessageHeader, PrekeyBundle, SessionState};
use hqchat_protocol::topics;
use hqchat_protocol::{Kem, OsEntropy, PeerId, aead, padding};
use serde_json::json;
use zeroize::Zeroizing;

use crate::core::{Core, Peer, Secrets, secs};
use crate::directory::record_of;
use crate::effect::{Effect, Method};
use crate::fanout::Taken;
use crate::http::{Answer, Pending};
use crate::net::InFlight;
use crate::pending::{Counted, Full};
use crate::persist::{self, StoredMessage, StoredPending};
use crate::schedule::Schedule;
use crate::types::{CoreError, Delivery};

/// How long an issued challenge stands.
const CHALLENGE_TTL_MS: i64 = 60_000;
/// Open challenges per peer: bounds what forged inits can cost. A full set
/// refuses the next init rather than evict one: anyone may publish an init
/// naming any friend, so eviction would let a stranger push out the real one.
const MAX_CHALLENGES_PER_PEER: usize = 4;
/// Frames of one init held until its proof. An initiator repeats its init on
/// every frame until answered, so a first burst is a handful of frames; what
/// is refused here comes again with `UNANSWERED_RESEND`.
const MAX_HELD_FRAMES: usize = 8;
/// Bytes held across every open challenge, for unproven frames, and how
/// many of them under one name: anyone who may publish an init can name any
/// friend, so one name never takes the room of the others.
const MAX_HELD_BYTES: usize = 4 * 1024 * 1024;
const MAX_HELD_BYTES_EACH: usize = 512 * 1024;
/// First contacts kept from someone who is not a friend yet, and their bytes
/// in all: a friend's app greets the moment it accepts a request, which can
/// come before this client has read its list of friends again. Anyone can
/// publish a first contact naming anyone, so the room is small, nothing in
/// it makes way for a newcomer, and what is refused comes again with
/// `UNANSWERED_RESEND`.
const MAX_EARLY_INITS: usize = 8;
const MAX_EARLY_BYTES: usize = 1024 * 1024;
/// How long such a frame waits for the list of friends to name its sender.
const EARLY_INIT_TTL_MS: i64 = 120_000;
/// While the friend is online and our first messages go unanswered (a lost
/// or refused challenge), they go again: after a minute, then doubling.
const UNANSWERED_RESEND_MS: i64 = 60_000;
const UNANSWERED_RESEND_MAX: u32 = 6;
/// Messages remembered per friend as carriers of our unconfirmed step: a
/// receipt for one retires the step. Past it the oldest are forgotten, which
/// only leaves the retiring to the friend's next step.
const MAX_STEP_CARRIERS: usize = 64;
/// Frames kept per friend for a step that has not arrived: twice what can
/// sit between two carriers of one chain (`ratchet::STEP_CARRY_EVERY`).
const MAX_AWAITING_STEP: usize = 16;
/// Bytes of such frames kept per friend, and for everyone together. Nothing
/// about them is authenticated yet, so both are small.
const MAX_AWAITING_STEP_BYTES: usize = 256 * 1024;
const MAX_AWAITING_STEP_BYTES_TOTAL: usize = 4 * 1024 * 1024;

/// An outgoing message the broker has not acknowledged yet.
#[derive(Debug, Clone)]
pub(crate) struct Outgoing {
    /// Who this copy is sealed for.
    pub peer: PeerId,
    pub msg_id: String,
    /// The group the message belongs to: it is kept once, under the group,
    /// and has one entry per member. None for a one-to-one message.
    pub group: Option<GroupId>,
    /// Published on the current link, waiting for its PUBACK.
    pub in_flight: bool,
}

/// A challenge about one init, keyed by that init's transcript.
struct Challenge {
    peer: PeerId,
    nonce: [u8; 32],
    expected: [u8; 32],
    /// The prekey period the init was made to.
    mt_index: u32,
    /// The frames of that init, held until the proof, in arrival order.
    held: Vec<(Frame, Vec<u8>)>,
    expires_at: i64,
}

/// A first contact that arrived ahead of the friendship: its sender was not
/// in the list of friends yet.
struct EarlyInit {
    sender: PeerId,
    /// The frame as it came.
    payload: Vec<u8>,
    expires_at: i64,
}

/// A frame that arrived ahead of its ratchet step, kept until a frame that
/// carries the step lets its chain in.
struct AwaitingStep {
    frame: Frame,
    aad: Vec<u8>,
    /// The message time taken when it arrived, so it keeps its place in the
    /// history once opened.
    at: i64,
}

impl AwaitingStep {
    fn bytes(&self) -> usize {
        self.aad.len().saturating_add(self.frame.payload.len())
    }
}

/// A medium-term secret derived for an outstanding challenge just before the
/// schedule moved past its period, so the proof can still open the init.
pub(crate) struct HeldKey {
    peer: PeerId,
    index: u32,
    secret: SecretKey,
    expires_at: i64,
}

#[derive(Default)]
pub(crate) struct Convo {
    pub outbox: Vec<Outgoing>,
    /// Friends whose key or prekeys are being fetched.
    starting: HashSet<PeerId>,
    challenges: HashMap<[u8; 32], Challenge>,
    /// Transcripts of inits whose sender proved its key, and who that was:
    /// forgotten with the peer's session, so an old init cannot reopen one.
    pub(crate) proven: HashMap<[u8; 32], PeerId>,
    /// Friends whose simultaneous init we yielded to: resend once theirs opens.
    yielded: HashSet<PeerId>,
    pending_seq: u64,
    /// The room for frames kept for the unlock, and who uses it.
    pub(crate) pending: crate::pending::Pending,
    /// Friends our init has not been answered by: when to send it again, and
    /// how many times it went.
    pub(crate) unanswered: HashMap<PeerId, (i64, u32)>,
    /// Per friend, our unconfirmed step's chain and the messages sealed on it
    /// (in memory: after a restart the friend's own step retires it).
    step_carriers: HashMap<PeerId, ([u8; 16], Vec<String>)>,
    /// Per friend, frames of a chain we cannot enter yet, in arrival order:
    /// a step rides only some frames, and one of the others came first (in
    /// memory: lost with the process, as a frame the broker lost would be).
    awaiting_step: HashMap<PeerId, Vec<AwaitingStep>>,
    /// Per friend, a proven init that would replace the session we hold,
    /// waiting for the user to accept it (`accept_reset`): its transcript and
    /// frames. In memory: the friend sends its init again while unanswered.
    reset_offers: HashMap<PeerId, ResetOffer>,
    /// Transcripts of resets the user declined: not offered again.
    declined_resets: HashSet<[u8; 32]>,
    /// Keys kept past a schedule advance for outstanding challenges.
    held_keys: Vec<HeldKey>,
    /// First contacts from people the list of friends does not name yet, in
    /// arrival order (in memory: the friend sends again while unanswered).
    early_inits: Vec<EarlyInit>,
}

/// A friend's request to start the conversation's session again.
struct ResetOffer {
    transcript: [u8; 32],
    held: Vec<(Frame, Vec<u8>)>,
}

impl Convo {
    /// Drops what is kept in memory about the session with `peer`.
    pub(crate) fn forget_session_state(&mut self, peer: &PeerId) {
        self.step_carriers.remove(peer);
        self.awaiting_step.remove(peer);
        self.reset_offers.remove(peer);
    }

    /// The keys an advance of `schedule` at `now` would wipe while a
    /// challenge about an init made to them is still open.
    pub(crate) fn hold_keys_before_advance(&self, schedule: &Schedule, now: i64) -> Vec<HeldKey> {
        let t = secs(now);
        let after = schedule.after_advance(t);
        if after == schedule.view() {
            return Vec::new();
        }
        self.challenges
            .values()
            .filter(|c| c.expires_at > now)
            .filter(|c| {
                schedule.can_answer(c.mt_index, t) && !schedule.can_answer_in(after, c.mt_index, t)
            })
            .filter_map(|c| {
                Some(HeldKey {
                    peer: c.peer.clone(),
                    index: c.mt_index,
                    secret: schedule.medium_sk(c.mt_index, t)?,
                    expires_at: c.expires_at,
                })
            })
            .collect()
    }

    pub(crate) fn adopt_held_keys(&mut self, keys: Vec<HeldKey>, now: i64) {
        self.held_keys.retain(|k| k.expires_at > now);
        self.held_keys.extend(keys);
    }

    /// The key held for `peer`'s init to period `index`, if any.
    fn held_key(&self, peer: &PeerId, index: u32, now: i64) -> Option<(u32, SecretKey)> {
        self.held_keys
            .iter()
            .find(|k| k.peer == *peer && k.index == index && k.expires_at > now)
            .map(|k| (k.index, k.secret.clone()))
    }
}

/// Whether `init` started the session we hold, rather than a new one: the
/// responder remembers the init's chain, and the initiator holds its key.
fn init_of_session(session: &SessionState, init: &InitHeader) -> bool {
    session.seen_chains.contains(&init.cid)
        || ratchet::chain_id(session.rk.public.as_bytes()) == init.cid
}

/// A random UUID v4, as the other clients make message ids. Fails rather
/// than hand out a predictable id when the OS generator does.
pub(crate) fn new_msg_id() -> Result<String, CoreError> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b)
        .map_err(|_| CoreError::Protocol("the OS random generator failed".into()))?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let mut groups = Vec::with_capacity(5);
    let mut rest = b.as_slice();
    for len in [4, 2, 2, 2, 6] {
        let (group, tail) = rest.split_at_checked(len).unwrap_or((rest, &[]));
        groups.push(hex::encode(group));
        rest = tail;
    }
    Ok(groups.join("-"))
}

fn message_header(h: &Header) -> Option<MessageHeader> {
    Some(MessageHeader {
        cid: h.cid,
        rk: h
            .rk
            .as_deref()
            .map(PublicKey::from_bytes)
            .transpose()
            .ok()?,
        kem_ct: h
            .kem_ct
            .as_deref()
            .map(Ciphertext::from_bytes)
            .transpose()
            .ok()?,
        n: h.n,
        pn: h.pn,
    })
}

fn init_header(h: &Header) -> Option<InitHeader> {
    let init = h.init.as_ref()?;
    Some(InitHeader {
        ct_id: Ciphertext::from_bytes(&init.ct_id).ok()?,
        ct_mt: Ciphertext::from_bytes(&init.ct_mt).ok()?,
        one_time: match &h.one_time {
            Some(o) => Some((Ciphertext::from_bytes(&o.ct_ot).ok()?, o.ot_id)),
            None => None,
        },
        rk: PublicKey::from_bytes(h.rk.as_deref()?).ok()?,
        cid: h.cid,
        mt_index: init.mt_index,
    })
}

/// The identity record an init carries for its sender. The decoder already
/// checked that it hashes to the sender's id.
fn sender_record(h: &Header) -> Option<IdentityRecord> {
    let init = h.init.as_ref()?;
    let record = IdentityRecord::new(
        PublicKey::from_bytes(&init.sender_pk).ok()?,
        init.sender_prekey_root,
        init.sender_epoch,
    )
    .ok()?;
    h.sender.matches_record(&record).then_some(record)
}

/// An `init` addressed to `me` on `me`'s inbox: the one frame that can come
/// from someone who is not a friend yet.
fn is_first_contact(header: &Header, topic: &str, me: &PeerId) -> bool {
    header.kind == Kind::Init && header.to == *me && topic == topics::inbox_topic(me)
}

impl Core {
    fn drop_frame(&mut self, reason: impl Into<String>) {
        self.emit(Effect::Dropped {
            reason: reason.into(),
        });
    }

    /// Keeps a first contact whose sender is not a friend yet, for
    /// `open_early_inits`.
    fn keep_early_init(&mut self, sender: PeerId, payload: Vec<u8>, now: i64) {
        self.expire_early_inits(now);
        let kept: usize = self.convo.early_inits.iter().map(|e| e.payload.len()).sum();
        if self.convo.early_inits.len() >= MAX_EARLY_INITS
            || kept.saturating_add(payload.len()) > MAX_EARLY_BYTES
        {
            return self.drop_frame(format!(
                "first contact from {}, not a friend, and no room to keep it",
                topics::short(&sender)
            ));
        }
        self.convo.early_inits.push(EarlyInit {
            sender,
            payload,
            expires_at: now.saturating_add(EARLY_INIT_TTL_MS),
        });
    }

    fn expire_early_inits(&mut self, now: i64) {
        let before = self.convo.early_inits.len();
        self.convo.early_inits.retain(|e| e.expires_at > now);
        for _ in self.convo.early_inits.len()..before {
            self.drop_frame("first contact from someone who did not become a friend in time");
        }
    }

    /// The list of friends was read: a first contact kept from someone it
    /// now names is handled as if it had just come, on this user's `inbox`.
    /// The others wait on, each for what is left of its time.
    pub(crate) fn open_early_inits(&mut self, inbox: &str, now: i64) {
        self.expire_early_inits(now);
        let (named, waiting): (Vec<EarlyInit>, Vec<EarlyInit>) =
            std::mem::take(&mut self.convo.early_inits)
                .into_iter()
                .partition(|e| self.peers.contains_key(&e.sender));
        self.convo.early_inits = waiting;
        for early in named {
            self.on_frame(inbox, early.payload, now);
        }
    }

    fn me_or_err(&self) -> Result<PeerId, CoreError> {
        self.me.clone().ok_or(CoreError::NoIdentity)
    }

    // ── Sending ────────────────────────────────────────────────────────────

    /// Makes the next message to `peer` step the ratchet (a new KEM key
    /// pair), whatever the message count or the chain's age would wait for.
    /// It never lifts the turn: when the last step was ours, the step comes
    /// with the first message after the peer's next one, since stepping twice
    /// in a row could cross theirs and fork the session. A chain nothing was
    /// sent on yet has nothing to step away from.
    pub fn rotate_keys(&mut self, peer: &PeerId) -> Result<(), CoreError> {
        let Some(session) = self.session(peer)? else {
            return Err(CoreError::State("no session to rotate".into()));
        };
        session.chain_started_at = i64::MIN;
        let session = session.clone();
        self.put_session(peer, session)
    }

    pub fn send_text(&mut self, peer: &PeerId, text: &str, now: i64) -> Result<(), CoreError> {
        self.send_body(peer, Body::Text(text.to_owned()), now)
    }

    /// Sends a media pointer. It never rides an unanswered init (protocol v3:
    /// a first message without a one-time prekey stays open to whoever later
    /// copies the friend's device state), so it waits for the friend's answer.
    pub fn send_media(
        &mut self,
        peer: &PeerId,
        pointer: MediaPointer,
        now: i64,
    ) -> Result<(), CoreError> {
        self.send_body(peer, Body::Media(pointer), now)
    }

    fn send_body(&mut self, peer: &PeerId, body: Body, now: i64) -> Result<(), CoreError> {
        self.unlocked()?;
        if !self
            .peers
            .get(peer)
            .is_some_and(|p| p.convo.is_some() && !p.is_read_only())
        {
            return Err(CoreError::NotAFriend);
        }
        let msg_id = new_msg_id()?;
        let at = self.stamp(now);
        let record = StoredMessage::of_body(
            msg_id.clone(),
            true,
            body,
            at,
            Some(persist::delivery_byte(Delivery::Sending)),
        )?;
        self.put_message(peer, &record)?;
        self.convo.outbox.push(Outgoing {
            peer: peer.clone(),
            msg_id,
            group: None,
            in_flight: false,
        });
        self.save_state()?;
        self.emit(Effect::MessageAdded(record.view(peer)));
        self.flush(peer, now);
        Ok(())
    }

    pub fn retry(&mut self, msg_id: &str, now: i64) -> Result<(), CoreError> {
        self.unlocked()?;
        // Only a message this user wrote: retrying a received one would seal
        // the friend's text and send it back to them.
        let peers: Vec<PeerId> = self.peers.keys().cloned().collect();
        let peer = peers.into_iter().find(|p| {
            self.message_slot_of(p, msg_id)
                .and_then(|s| self.get_message(&s).ok().flatten())
                .is_some_and(|m| m.outgoing)
        });
        let Some(peer) = peer else {
            return self.retry_group(msg_id, now);
        };
        if self.retry_upload((&peer).into(), msg_id) {
            return Ok(());
        }
        if !self.queued(&peer, msg_id) {
            self.convo.outbox.push(Outgoing {
                peer: peer.clone(),
                msg_id: msg_id.to_owned(),
                group: None,
                in_flight: false,
            });
            self.save_state()?;
        }
        self.set_status(&peer, msg_id, Delivery::Sending);
        self.flush(&peer, now);
        Ok(())
    }

    /// Sends what waits for `peer`, starting a session first if needed.
    pub fn flush(&mut self, peer: &PeerId, now: i64) {
        if self.unlocked.is_none() || !self.link_up() {
            return;
        }
        let rosters = self.rosters_due(peer, now);
        if rosters.is_empty()
            && !self
                .convo
                .outbox
                .iter()
                .any(|o| o.peer == *peer && !o.in_flight)
        {
            return;
        }
        let stale = match self.session(peer) {
            Ok(Some(s)) => s.pending_init.as_ref().map(|i| i.mt_index),
            Ok(None) => return self.start_session(peer),
            Err(_) => return,
        };
        let initiating = stale.is_some();
        // An init the friend has not answered by the end of its period's
        // grace can no longer be opened: it is rebuilt on a current prekey.
        if let Some(index) = stale
            && let Some(record) = self.pinned_of(peer)
            && prekey_schedule::init_expired(record.epoch(), index, secs(now))
        {
            self.forget_session(peer);
            return self.start_session(peer);
        }
        let mut sent = false;
        // A roster first: what follows it is read under it.
        for gid in rosters {
            if !self.pace(now) {
                return;
            }
            match self.send_roster(&gid, peer, now) {
                Ok(true) => sent = true,
                Ok(false) => return,
                Err(e) => {
                    self.drop_frame(format!("could not seal for {}: {e:?}", topics::short(peer)));
                    return;
                }
            }
        }
        let waiting: Vec<(String, Option<GroupId>)> = self
            .convo
            .outbox
            .iter()
            .filter(|o| o.peer == *peer && !o.in_flight)
            .map(|o| (o.msg_id.clone(), o.group))
            .collect();
        let mut held_media = false;
        for (msg_id, group) in waiting {
            let unqueue = |core: &mut Core| {
                core.convo
                    .outbox
                    .retain(|o| !(o.peer == *peer && o.msg_id == msg_id));
            };
            let slot = match &group {
                Some(gid) => self.message_slot_of(gid, &msg_id),
                None => self.message_slot_of(peer, &msg_id),
            };
            let Some(record) = slot.and_then(|s| self.get_message(&s).ok().flatten()) else {
                unqueue(self);
                continue;
            };
            // Media waits for the friend's answer: never in an init.
            if initiating && record.attachment.is_some() {
                held_media = true;
                continue;
            }
            let plain = match &group {
                // Sealed now, under the roster held now: nothing goes to a
                // member who left it since the message was written.
                Some(gid) => self.group_plain(gid, peer, &record),
                None => record.wire_body().ok(),
            };
            let Some(plain) = plain else {
                unqueue(self);
                if let Some(gid) = &group {
                    self.set_recipient(gid, peer, &msg_id, None);
                }
                continue;
            };
            if group.is_some() && !self.pace(now) {
                return;
            }
            match self.seal_frame(peer, Kind::Msg, &msg_id, &plain, group.as_ref(), now) {
                Ok((topic, bytes)) => {
                    let what = InFlight::Message {
                        peer: peer.clone(),
                        msg_id: msg_id.clone(),
                    };
                    if group.is_some() {
                        self.paced(bytes.len());
                    }
                    if !self.publish(topic, bytes, false, what, now) {
                        return;
                    }
                    sent = true;
                    if let Some(o) = self
                        .convo
                        .outbox
                        .iter_mut()
                        .find(|o| o.peer == *peer && o.msg_id == msg_id)
                    {
                        o.in_flight = true;
                    }
                }
                Err(e) => {
                    self.drop_frame(format!("could not seal for {}: {e:?}", topics::short(peer)));
                    return;
                }
            }
        }
        // Only media waits, so nothing carried the init: an empty opener
        // does, and the friend's answer lets the media go.
        if held_media && !sent {
            self.send_opener(peer, now);
        }
    }

    /// Sends an [`Body::Open`]: an init that says nothing, so the friend
    /// answers and the session can carry media.
    fn send_opener(&mut self, peer: &PeerId, now: i64) {
        let sealed = new_msg_id().and_then(|msg_id| {
            let plain = Body::Open.encode().map_err(CoreError::from)?;
            self.seal_frame(peer, Kind::Msg, &msg_id, &plain, None, now)
        });
        match sealed {
            Ok((topic, bytes)) => {
                self.publish(topic, bytes, false, InFlight::Other, now);
            }
            Err(e) => {
                self.drop_frame(format!("could not seal for {}: {e:?}", topics::short(peer)));
            }
        }
    }

    pub fn flush_all(&mut self, now: i64) {
        let mut peers: HashSet<PeerId> = self.convo.outbox.iter().map(|o| o.peer.clone()).collect();
        peers.extend(self.owed_peers());
        for peer in peers {
            self.flush(&peer, now);
        }
    }

    /// Seals one frame for `peer` on the session, which advances and is
    /// saved. `via` names the group the frame is for: it goes to the mailbox
    /// `peer` has there. Without one it goes to the conversation, or, for
    /// someone who is no friend, to a mailbox they have in a shared group.
    pub(crate) fn seal_frame(
        &mut self,
        peer: &PeerId,
        kind: Kind,
        msg_id: &str,
        plain: &[u8],
        via: Option<&GroupId>,
        now: i64,
    ) -> Result<(String, Vec<u8>), CoreError> {
        let me = self.me_or_err()?;
        let u = self.unlocked()?;
        let my_pk = u.identity.public.as_bytes().to_vec();
        let my_root = u.schedule.tree.root();
        let my_epoch = u.schedule.epoch;
        let route = self.frame_topic(peer, via).ok_or(CoreError::NotAFriend)?;
        let kem = self.kem;
        let session = self
            .session(peer)?
            .ok_or(CoreError::State("no session".into()))?;
        let sealed = ratchet::seal(&kem, session, now)?;
        let step_unconfirmed = session.pending_step.is_some();
        let init = sealed.init;
        let header = Header {
            kind: if init.is_some() { Kind::Init } else { kind },
            sender: me,
            to: peer.clone(),
            msg_id: msg_id.to_owned(),
            cid: sealed.header.cid,
            n: sealed.header.n,
            pn: sealed.header.pn,
            rk: match &init {
                Some(i) => Some(i.rk.as_bytes().to_vec()),
                None => sealed.header.rk.as_ref().map(|k| k.as_bytes().to_vec()),
            },
            kem_ct: if init.is_some() {
                None
            } else {
                sealed.header.kem_ct.as_ref().map(|c| c.as_bytes().to_vec())
            },
            init: init.as_ref().map(|i| InitFields {
                sender_pk: my_pk.clone(),
                sender_prekey_root: my_root,
                sender_epoch: my_epoch,
                ct_id: i.ct_id.as_bytes().to_vec(),
                ct_mt: i.ct_mt.as_bytes().to_vec(),
                mt_index: i.mt_index,
            }),
            one_time: init
                .as_ref()
                .and_then(|i| i.one_time.as_ref())
                .map(|(ct, id)| OneTime {
                    ct_ot: ct.as_bytes().to_vec(),
                    ot_id: *id,
                }),
            padded: true,
        };
        let aad = envelope::header_bytes(&header)?;
        // Padded, so what the server sees is a size class, not a length.
        let plain = Zeroizing::new(padding::pad(plain));
        let payload = aead::seal_payload(&plain, &sealed.key.0, &aad, &mut OsEntropy)?;
        let bytes = envelope::encode(&Frame { header, payload })?;
        self.save_session(peer)?;
        // Every message of the chain, not only those that carry the step: a
        // receipt for any of them shows the friend holds the chain.
        if kind == Kind::Msg && init.is_none() && step_unconfirmed {
            self.note_step_carrier(peer, sealed.header.cid, msg_id);
        }
        if init.is_some() {
            self.convo
                .unanswered
                .entry(peer.clone())
                .or_insert((now.saturating_add(UNANSWERED_RESEND_MS), 0));
        }
        let topic = if init.is_some() {
            topics::inbox_topic(peer)
        } else {
            route
        };
        Ok((topic, bytes))
    }

    /// Fetches the friend's key (if not pinned yet), then claims their prekeys.
    fn start_session(&mut self, peer: &PeerId) {
        if !self.convo.starting.insert(peer.clone()) {
            return;
        }
        if self.pinned_of(peer).is_some() {
            self.claim(peer);
        } else {
            self.request(
                Method::Get,
                &format!("/peer/{peer}/key"),
                None,
                false,
                Pending::PeerKey(peer.clone()),
            );
        }
    }

    fn claim(&mut self, peer: &PeerId) {
        let body = json!({ "peer": peer.as_str() });
        self.request(
            Method::Post,
            "/prekeys/claim",
            Some(body),
            true,
            Pending::Claim(peer.clone()),
        );
    }

    /// V1: the record served must hash to the id asked for. V6: a record
    /// once pinned is never replaced; there is only one per id.
    pub fn on_peer_key(&mut self, peer: PeerId, a: Answer) {
        let record = record_of(&a).filter(|r| a.ok() && peer.matches_record(r));
        match record {
            Some(record) => {
                self.pin(&peer, record);
                self.persist_state();
                self.claim(&peer);
            }
            None => {
                self.convo.starting.remove(&peer);
                self.drop_frame(format!(
                    "the record served for {} does not hash to that id",
                    topics::short(&peer)
                ));
                self.fail_outbox(&peer);
            }
        }
    }

    /// V2: the medium-term prekey claimed must sit at its period's leaf
    /// under the root the friend's id commits to. V3: that period must be
    /// live on this device's clock; when it is not, the clock is the likely
    /// fault, and the user is told so.
    pub fn on_claim(&mut self, peer: PeerId, a: Answer, now: i64) {
        self.convo.starting.remove(&peer);
        let Some(record) = self.pinned_of(&peer).cloned() else {
            return self.fail_outbox(&peer);
        };
        if !a.ok() {
            // A 429 here is the claimant's hourly claims used up.
            self.drop_frame(format!(
                "the prekey claim for {} was refused ({})",
                topics::short(&peer),
                a.status
            ));
            return self.fail_outbox(&peer);
        }
        let medium = a.body.get("medium").and_then(|m| {
            let index = u32::try_from(m.get("index")?.as_u64()?).ok()?;
            let pk = hex::decode(m.get("prekey")?.as_str()?).ok()?;
            let path = m
                .get("path")?
                .as_array()?
                .iter()
                .map(|h| {
                    let b = hex::decode(h.as_str()?).ok()?;
                    <[u8; 32]>::try_from(b).ok()
                })
                .collect::<Option<Vec<[u8; 32]>>>()?;
            Some((index, pk, path))
        });
        let Some((index, pk, path)) = medium else {
            return self.fail_outbox(&peer);
        };
        if !prekey_schedule::verify(index, &pk, &path, record.prekey_root()) {
            self.drop_frame(format!(
                "the prekey served for {} is not on its schedule",
                topics::short(&peer)
            ));
            return self.fail_outbox(&peer);
        }
        if !prekey_schedule::live(record.epoch(), index, secs(now)) {
            self.emit(Effect::ClockSkew {
                peer: peer.as_str().to_owned(),
            });
            return self.fail_outbox(&peer);
        }
        let Ok(medium) = PublicKey::from_bytes(&pk) else {
            return self.fail_outbox(&peer);
        };
        let one_time = a
            .body
            .get("oneTime")
            .filter(|v| !v.is_null())
            .and_then(|o| {
                let id = u32::try_from(o.get("id")?.as_u64()?).ok()?;
                let pk =
                    PublicKey::from_bytes(&hex::decode(o.get("prekey")?.as_str()?).ok()?).ok()?;
                Some((pk, id))
            });
        let bundle = PrekeyBundle {
            identity_pk: record.public_key().clone(),
            medium_pk: medium,
            medium_index: index,
            one_time,
        };
        let kem = self.kem;
        match ratchet::start_as_initiator(&kem, &bundle) {
            Ok((session, _)) => {
                if self.put_session(&peer, session).is_ok() {
                    self.flush(&peer, now);
                }
            }
            Err(_) => self.fail_outbox(&peer),
        }
    }

    /// The friend cannot be reached (no prekeys, a bad key): what waits for
    /// them fails, and `retry` sends it again later.
    fn fail_outbox(&mut self, peer: &PeerId) {
        let failed: Vec<(String, Option<GroupId>)> = self
            .convo
            .outbox
            .iter()
            .filter(|o| o.peer == *peer)
            .map(|o| (o.msg_id.clone(), o.group))
            .collect();
        self.convo.outbox.retain(|o| o.peer != *peer);
        self.persist_state();
        for (msg_id, group) in failed {
            match group {
                Some(gid) => self.set_recipient(&gid, peer, &msg_id, Some(Delivery::Failed)),
                None => self.set_status(peer, &msg_id, Delivery::Failed),
            }
        }
    }

    pub(crate) fn set_status(&mut self, peer: &PeerId, msg_id: &str, status: Delivery) {
        let Some(slot) = self.message_slot_of(peer, msg_id) else {
            return;
        };
        let Ok(Some(mut m)) = self.get_message(&slot) else {
            return;
        };
        let current = m.delivery.map(persist::delivery_of);
        // Delivery only moves forward, except a retry out of Failed.
        let allowed = match (current, status) {
            (Some(Delivery::Failed), Delivery::Sending) => true,
            (Some(c), s) => s > c,
            (None, _) => false,
        };
        if !allowed {
            return;
        }
        m.delivery = Some(persist::delivery_byte(status));
        if self.put_message(peer, &m).is_ok() {
            self.emit(Effect::MessageStatus {
                msg_id: msg_id.to_owned(),
                status,
            });
        }
    }

    // ── Link events (hooks of net.rs) ──────────────────────────────────────

    pub fn on_puback(&mut self, peer: &PeerId, msg_id: &str, now: i64) {
        let group = self
            .convo
            .outbox
            .iter()
            .find(|o| o.peer == *peer && o.msg_id == msg_id)
            .and_then(|o| o.group);
        let before = self.convo.outbox.len();
        self.convo
            .outbox
            .retain(|o| !(o.peer == *peer && o.msg_id == msg_id));
        if self.convo.outbox.len() != before {
            self.persist_state();
        }
        // A slot freed: what waited for one goes now.
        if self.convo.outbox.iter().any(|o| !o.in_flight) {
            self.flush_all(now);
        }
        if let Some(gid) = group {
            return self.set_recipient(&gid, peer, msg_id, Some(Delivery::Sent));
        }
        let online = self.peers.get(peer).is_some_and(|p| p.online);
        self.set_status(
            peer,
            msg_id,
            if online {
                Delivery::Sent
            } else {
                Delivery::Queued
            },
        );
    }

    pub fn on_link_up(&mut self, now: i64) {
        self.flush_all(now);
        self.retry_uploads();
    }

    pub fn on_link_down(&mut self, _unacked: HashMap<u16, InFlight>, _now: i64) {
        for o in &mut self.convo.outbox {
            o.in_flight = false;
        }
        self.fanout.link_down();
    }

    // ── Receiving ──────────────────────────────────────────────────────────

    /// An inbound frame: opened now, or kept for the unlock.
    pub fn on_frame(&mut self, topic: &str, payload: Vec<u8>, now: i64) {
        if self.unlocked.is_none() {
            return self.keep_for_unlock(topic, payload, now);
        }
        // A member's mailbox carries both kinds of frame, told apart by
        // their magic.
        if topic.starts_with("hs/") || (topic.starts_with("gm/") && handshake::is_frame(&payload)) {
            return self.on_handshake(topic, &payload, now);
        }
        let (frame, aad) = match envelope::decode(&payload) {
            Ok(d) => d,
            Err(_) => {
                return self.drop_frame(format!("not a frame on {}", topics::redacted(topic)));
            }
        };
        let Some(me) = self.me.clone() else { return };
        let sender = frame.header.sender.clone();
        if sender == me {
            return self.drop_frame("own frame");
        }
        // A friend, or someone a group reaches. Someone blocked is neither,
        // whatever group they are in.
        let friend = self.peers.get(&sender);
        let shut = friend.is_some_and(Peer::is_read_only);
        // The shared topic or the friend's lane: a friend whose list of
        // friends is stale writes on the one this user has left.
        let convo = friend.map(|p| p.convo_in(&me)).unwrap_or_default();
        if shut || (friend.is_none() && !self.shares_group(&sender)) {
            if !shut && is_first_contact(&frame.header, topic, &me) {
                return self.keep_early_init(sender, payload, now);
            }
            return self.drop_frame(format!(
                "frame from {}, not a friend",
                topics::short(&sender)
            ));
        }
        if frame.header.to != me {
            return self.drop_frame("frame addressed to someone else");
        }
        let expected = if frame.header.kind == Kind::Init {
            Some(topics::inbox_topic(&me))
        } else if self.mailbox_lists(topic, &sender) {
            // This user's mailbox in a group the server lists the sender in.
            Some(topic.to_owned())
        } else if convo.iter().any(|t| t == topic) {
            Some(topic.to_owned())
        } else {
            convo.into_iter().next()
        };
        if expected.as_deref() != Some(topic) {
            return self.drop_frame(format!(
                "{:?} on {}, expected {}",
                frame.header.kind,
                topics::redacted(topic),
                expected
                    .as_deref()
                    .map_or("no topic".into(), topics::redacted)
            ));
        }
        if frame.header.kind == Kind::Init {
            return self.on_init(&sender, frame, aad, now);
        }
        self.open_message(&sender, &frame, &aad, now);
    }

    /// Seals the frame to the device key as it came: opened by the unlock.
    /// Nothing can be authenticated while locked, so only what the topic
    /// vouches for is counted: a frame on a friend's conversation topic (an
    /// id only the two of them hold) names that friend, while an inbox init,
    /// which anyone can publish naming anyone, gets a notification that names
    /// no one. Junk and frames out of place are dropped, and a quota bounds
    /// what a stranger can make this client store.
    fn keep_for_unlock(&mut self, topic: &str, payload: Vec<u8>, now: i64) {
        let Some(me) = self.me.clone() else { return };
        let mut group = None;
        // Whose frame the topic says it is, and whether it is a first contact.
        let mut from = None;
        let notify = if topic.starts_with("hs/")
            || (topic.starts_with("gm/") && handshake::is_frame(&payload))
        {
            None
        } else {
            let Ok((f, _)) = envelope::decode(&payload) else {
                return self.drop_frame(format!("not a frame on {}", topics::redacted(topic)));
            };
            let friend = self.peers.get(&f.header.sender);
            let shut = friend.is_some_and(Peer::is_read_only);
            if shut || (friend.is_none() && !self.shares_group(&f.header.sender)) {
                if !shut && is_first_contact(&f.header, topic, &me) {
                    return self.keep_early_init(f.header.sender, payload, now);
                }
                return self.drop_frame("frame from someone who is not a friend");
            }
            // A mailbox vouches as a conversation topic does: only the
            // members the server lists hold its id.
            let in_group = self.mailbox_lists(topic, &f.header.sender);
            let vouched = match f.header.kind {
                Kind::Init => topic == topics::inbox_topic(&me),
                _ => in_group || friend.is_some_and(|p| p.convo_in(&me).iter().any(|t| t == topic)),
            };
            if f.header.to != me || !vouched {
                return self.drop_frame(format!(
                    "{:?} out of place on {}",
                    f.header.kind,
                    topics::redacted(topic)
                ));
            }
            if in_group {
                group = self.group_of_mailbox(topic);
            }
            from = Some((f.header.sender.clone(), matches!(f.header.kind, Kind::Init)));
            match f.header.kind {
                Kind::Receipt => None,
                Kind::Init => Some(None),
                _ => Some(Some(f.header.sender)),
            }
        };
        let counted = match &from {
            Some((name, true)) => Counted::Init(name),
            Some((sender, false)) => Counted::From(sender),
            None => Counted::Unnamed,
        };
        if !self.convo.pending.counted() {
            let kept = self.store.list(persist::PENDING_PREFIX.into()).len();
            self.convo.pending.count(kept);
        }
        match self.convo.pending.room(&counted) {
            Ok(()) => {}
            Err(Full::Inits) => {
                return self.drop_frame("too many first contacts while locked");
            }
            Err(Full::Frames) => {
                // Not acknowledged: the broker keeps it, and sends it again
                // on the connection opened after the unlock.
                self.convo.pending.leave();
                self.write_failed = true;
                return self.drop_frame("no room for a frame until the unlock");
            }
        }
        match self.store_pending(topic, payload, now) {
            Ok(()) => self.convo.pending.add(&counted),
            Err(e @ CoreError::Store(_)) => self.storage_failed("a frame for the unlock", &e),
            Err(e) => {
                return self.drop_frame(format!("could not keep a frame for the unlock: {e:?}"));
            }
        }
        match notify {
            // What comes on a group's mailbox is for the group: the user is
            // told of the group, and nobody is named.
            Some(Some(_)) if group.is_some() => {
                if let Some(gid) = group {
                    if let Some(g) = self.groups.get_mut(&gid) {
                        g.waiting = g.waiting.saturating_add(1);
                    }
                    self.emit(Effect::NotifyGroup {
                        group: gid.to_string(),
                    });
                }
            }
            Some(Some(sender)) => {
                if let Some(p) = self.peers.get_mut(&sender) {
                    p.pending = p.pending.saturating_add(1);
                }
                self.emit(Effect::Notify {
                    peer: Some(sender.to_string()),
                });
            }
            Some(None) => self.emit(Effect::Notify { peer: None }),
            None => {}
        }
    }

    /// Writes a frame, sealed to the device key, for `drain_pending` to open:
    /// what arrived while locked, or what an import brought.
    pub(crate) fn store_pending(
        &mut self,
        topic: &str,
        payload: Vec<u8>,
        at: i64,
    ) -> Result<(), CoreError> {
        self.convo.pending_seq = self.convo.pending_seq.wrapping_add(1);
        let slot = persist::pending_slot(at, self.convo.pending_seq);
        let record = StoredPending {
            format: persist::FORMAT,
            topic: topic.to_owned(),
            payload,
        };
        let plain = persist::encode(&record)?;
        let blob = persist::seal_device(&self.vault.device_public_key()?, &slot, &plain)?;
        self.store.put(slot, blob)?;
        Ok(())
    }

    /// Opens, in arrival order, the frames that came while locked.
    pub fn drain_pending(&mut self, now: i64) {
        let slots = self.store.list(persist::PENDING_PREFIX.into());
        let mut locked_again = false;
        for slot in slots {
            let opened = self
                .store
                .get(slot.clone())
                .ok_or(CoreError::State("gone".into()))
                .and_then(|blob| persist::open_device(self.vault.as_ref(), &slot, &blob))
                .and_then(|plain| persist::decode::<StoredPending>(&slot, &plain));
            match opened {
                Ok(p) => {
                    self.store.delete(slot);
                    self.on_frame(&p.topic, p.payload, now);
                }
                // Locked again mid-drain: the rest waits for the next unlock.
                Err(CoreError::Vault(_)) => {
                    locked_again = true;
                    break;
                }
                Err(_) => self.store.delete(slot),
            }
        }
        let left = self.convo.pending.drained();
        // What was opened is now counted as unread messages.
        let mut changed = false;
        for p in self.peers.values_mut() {
            changed |= p.pending != 0;
            p.pending = 0;
        }
        if changed {
            self.emit(Effect::FriendsChanged);
        }
        let mut waited = false;
        for g in self.groups.values_mut() {
            waited |= g.waiting != 0;
            g.waiting = 0;
        }
        if waited {
            self.emit(Effect::GroupsChanged);
        }
        // What had no room stayed with the broker: now that there is room,
        // a new connection has it sent again.
        match (left, locked_again) {
            (true, false) => self.connect_anew(now),
            (true, true) => self.convo.pending.leave(),
            (false, _) => {}
        }
    }

    fn on_init(&mut self, sender: &PeerId, frame: Frame, aad: Vec<u8>, now: i64) {
        let Some(init) = init_header(&frame.header) else {
            return self.drop_frame("init missing handshake fields or of the wrong sizes");
        };
        let Some(me) = self.me.clone() else {
            return self.drop_frame("init before an identity exists");
        };
        match self.session(sender) {
            // An initiator repeats its init until answered: the payload is a
            // message, and the session key authenticates it.
            Ok(Some(s)) if s.pending_init.is_none() && init_of_session(s, &init) => {
                return self.open_message(sender, &frame, &aad, now);
            }
            // A new init while a session stands: the friend reset it. Only
            // after the proof is it offered to the user (`accept_init`).
            Ok(Some(s)) if s.pending_init.is_none() => {}
            Ok(Some(_)) if me < *sender => {
                return self.drop_frame("simultaneous init: keeping ours (lower id)");
            }
            // Ours would yield, but only to an init its sender proves: anyone
            // can publish an init naming any friend (see `accept_init`).
            _ => {}
        }
        let transcript = handshake::init_transcript(sender, &me, &init);
        if self.convo.proven.contains_key(&transcript) {
            self.accept_init(sender, &frame, &aad, now);
        } else {
            self.challenge(sender, frame, aad, transcript, &init, now);
        }
    }

    /// An init whose sender proved its key. On a simultaneous start the
    /// higher id yields here, never before the proof.
    fn accept_init(&mut self, sender: &PeerId, frame: &Frame, aad: &[u8], now: i64) {
        let Some(me) = self.me.clone() else {
            return self.drop_frame("init before an identity exists");
        };
        let Some(init) = init_header(&frame.header) else {
            return;
        };
        match self.session(sender) {
            Ok(Some(s)) if s.pending_init.is_none() && init_of_session(s, &init) => {
                return self.open_message(sender, frame, aad, now);
            }
            Ok(Some(s)) if s.pending_init.is_none() => {
                let transcript = handshake::init_transcript(sender, &me, &init);
                return self.offer_reset(sender, transcript, frame, aad);
            }
            Ok(Some(_)) if me < *sender => {
                return self.drop_frame("simultaneous init: keeping ours (lower id)");
            }
            Ok(Some(_)) => {
                // Yield: theirs wins; ours was never answered.
                self.forget_session(sender);
                self.convo.yielded.insert(sender.clone());
            }
            _ => {}
        }
        self.open_init(sender, frame, aad, now);
    }

    /// Holds a proven init that would replace the session with `sender`, and
    /// asks the user once per init. The session stands until they accept: a
    /// stolen identity key alone must not take over a conversation.
    fn offer_reset(&mut self, sender: &PeerId, transcript: [u8; 32], frame: &Frame, aad: &[u8]) {
        if self.convo.declined_resets.contains(&transcript) {
            return self.drop_frame("init the user declined to reset to");
        }
        let fresh = self
            .convo
            .reset_offers
            .get(sender)
            .is_none_or(|o| o.transcript != transcript);
        if fresh {
            self.convo.reset_offers.insert(
                sender.clone(),
                ResetOffer {
                    transcript,
                    held: Vec::new(),
                },
            );
        }
        let Some(offer) = self.convo.reset_offers.get_mut(sender) else {
            return;
        };
        if offer
            .held
            .iter()
            .any(|(f, _)| f.header.msg_id == frame.header.msg_id)
        {
            return;
        }
        if offer.held.len() >= MAX_HELD_FRAMES {
            return self.drop_frame("too many frames held for one reset");
        }
        offer.held.push((frame.clone(), aad.to_vec()));
        if fresh {
            self.emit(Effect::ResetRequested {
                peer: sender.to_string(),
            });
        }
    }

    /// Starts the session with `peer` again, for a conversation that stopped
    /// delivering. Accepts the friend's own pending reset when there is one;
    /// otherwise drops the session, and what the friend has not confirmed
    /// goes again under a new init, which the friend is asked to accept.
    pub fn reset_session(&mut self, peer: &PeerId, now: i64) -> Result<(), CoreError> {
        self.unlocked()?;
        if self.peers.get(peer).is_none_or(|p| p.convo.is_none()) {
            return Err(CoreError::NotAFriend);
        }
        if self.convo.reset_offers.contains_key(peer) {
            return self.accept_reset(peer, now);
        }
        self.forget_session(peer);
        self.resend_unconfirmed(peer, now);
        Ok(())
    }

    /// Replaces the session with `peer` by the one their proven init starts.
    pub fn accept_reset(&mut self, peer: &PeerId, now: i64) -> Result<(), CoreError> {
        self.unlocked()?;
        let Some(offer) = self.convo.reset_offers.remove(peer) else {
            return Err(CoreError::State("no reset to accept".into()));
        };
        self.forget_session(peer);
        // forget_session forgets the proofs with the session; this one stands.
        self.convo.proven.insert(offer.transcript, peer.clone());
        for (frame, aad) in offer.held {
            self.accept_init(peer, &frame, &aad, now);
        }
        // What the old session never got confirmed goes again on the new one.
        self.resend_unconfirmed(peer, now);
        Ok(())
    }

    /// Keeps the session with `peer` and drops their reset.
    pub fn decline_reset(&mut self, peer: &PeerId) -> Result<(), CoreError> {
        let Some(offer) = self.convo.reset_offers.remove(peer) else {
            return Err(CoreError::State("no reset to decline".into()));
        };
        self.convo.declined_resets.insert(offer.transcript);
        Ok(())
    }

    fn challenge(
        &mut self,
        peer: &PeerId,
        frame: Frame,
        aad: Vec<u8>,
        transcript: [u8; 32],
        init: &InitHeader,
        now: i64,
    ) {
        self.convo.challenges.retain(|_, c| c.expires_at > now);
        // V5: no challenge, and no key derived, for an init to a period this
        // client can no longer open, or not yet.
        let answerable = self
            .unlocked
            .as_ref()
            .is_some_and(|u| u.schedule.can_answer(init.mt_index, secs(now)));
        if !answerable {
            return self.drop_frame("init to a prekey period this client does not open");
        }
        let (mut held, mut held_for_peer) = (0_usize, 0_usize);
        for c in self.convo.challenges.values() {
            let bytes: usize = c
                .held
                .iter()
                .map(|(f, a)| f.payload.len().saturating_add(a.len()))
                .sum();
            held = held.saturating_add(bytes);
            if c.peer == *peer {
                held_for_peer = held_for_peer.saturating_add(bytes);
            }
        }
        let size = frame.payload.len();
        if held_for_peer.saturating_add(size) > MAX_HELD_BYTES_EACH
            || held.saturating_add(size) > MAX_HELD_BYTES
        {
            return self.drop_frame("too much held for unproven inits");
        }
        if let Some(open) = self.convo.challenges.get_mut(&transcript) {
            if open.held.len() >= MAX_HELD_FRAMES {
                return self.drop_frame("too many frames held for one unproven init");
            }
            open.held.push((frame, aad));
            return;
        }
        // Between friends the handshake has its own topic; someone reached
        // only through a group is challenged on a mailbox they have there.
        let Some(handshake_topic) = self
            .peers
            .get(peer)
            .zip(self.me.as_ref())
            .and_then(|(p, me)| p.handshake_out(me))
            .or_else(|| self.reach_topic(peer))
        else {
            return self.drop_frame("init without a handshake topic");
        };
        let Some(sender) = sender_record(&frame.header) else {
            return self.drop_frame("init without a sender record");
        };
        let sender_pk = sender.public_key().clone();
        let open_for_peer = self
            .convo
            .challenges
            .values()
            .filter(|c| c.peer == *peer)
            .count();
        if open_for_peer >= MAX_CHALLENGES_PER_PEER {
            // Refused, never evicted: the real initiator sends again.
            return self.drop_frame("too many open challenges for this friend");
        }
        let Ok(nonce) = handshake::handshake_nonce(&mut OsEntropy) else {
            return;
        };
        let kem = self.kem;
        let Ok((ct, ss)) = kem.encapsulate(&sender_pk) else {
            return;
        };
        let Some(me) = self.me.clone() else {
            return self.drop_frame("init before an identity exists");
        };
        let expected = handshake::handshake_proof(&ss, &nonce, &me, peer, &transcript);
        self.convo.challenges.insert(
            transcript,
            Challenge {
                peer: peer.clone(),
                nonce,
                expected,
                mt_index: init.mt_index,
                held: vec![(frame, aad)],
                expires_at: now.saturating_add(CHALLENGE_TTL_MS),
            },
        );
        let chal = HandshakeFrame::Challenge {
            from: me,
            to: peer.clone(),
            nonce,
            ct: ct.as_bytes().to_vec(),
        };
        if let Ok(bytes) = handshake::encode(&chal) {
            self.publish_now(handshake_topic, bytes, now);
        }
    }

    fn on_handshake(&mut self, topic: &str, raw: &[u8], now: i64) {
        let Ok(h) = handshake::decode(raw) else {
            return self.drop_frame("not a handshake frame");
        };
        let Some(me) = self.me.clone() else { return };
        let (from, to) = match &h {
            HandshakeFrame::Challenge { from, to, .. } | HandshakeFrame::Proof { from, to, .. } => {
                (from.clone(), to.clone())
            }
        };
        if from == me {
            return self.drop_frame("own handshake frame");
        }
        if to != me {
            return self.drop_frame("handshake frame for someone else");
        }
        if self.peers.get(&from).is_some_and(Peer::is_read_only) {
            return self.drop_frame("handshake frame from someone blocked");
        }
        let friend = self.peers.get(&from);
        let between_friends =
            friend.is_some_and(|p| p.handshake_in(&me).iter().any(|t| t == topic));
        // The answer goes back where the sender reads: where this user
        // writes their side of the handshake, or the mailbox the sender has
        // in the same group.
        let answer_on = if between_friends {
            friend.and_then(|p| p.handshake_out(&me))
        } else if self.mailbox_lists(topic, &from) {
            self.group_of_mailbox(topic)
                .and_then(|gid| self.frame_topic(&from, Some(&gid)))
        } else {
            None
        };
        let Some(answer_on) = answer_on else {
            return self.drop_frame(format!("handshake frame on {}", topics::redacted(topic)));
        };
        match h {
            HandshakeFrame::Challenge { nonce, ct, .. } => {
                let pending = match self.session(&from) {
                    Ok(Some(s)) => s.pending_init.clone(),
                    _ => None,
                };
                let Some(pending) = pending else {
                    return self.drop_frame("challenge for a handshake this client did not start");
                };
                let Ok(ct) = Ciphertext::from_bytes(&ct) else {
                    return self.drop_frame("challenge of the wrong size");
                };
                let Ok(u) = self.unlocked() else { return };
                let Ok(ss) = hqc::decapsulate(&u.identity.secret, &ct) else {
                    return;
                };
                // Bound to the init WE sent: a challenge about a forged init gets a proof that does not match it.
                let transcript = handshake::init_transcript(&me, &from, &pending);
                let proof = handshake::handshake_proof(&ss, &nonce, &from, &me, &transcript);
                let frame = HandshakeFrame::Proof {
                    from: me,
                    to: from,
                    nonce,
                    proof,
                };
                if let Ok(bytes) = handshake::encode(&frame) {
                    self.publish_now(answer_on, bytes, now);
                }
            }
            HandshakeFrame::Proof { nonce, proof, .. } => {
                self.convo.challenges.retain(|_, c| c.expires_at > now);
                let Some(transcript) = self
                    .convo
                    .challenges
                    .iter()
                    .find(|(_, c)| c.peer == from && c.nonce == nonce)
                    .map(|(t, _)| *t)
                else {
                    return self.drop_frame("proof for no open challenge");
                };
                let Some(challenge) = self.convo.challenges.remove(&transcript) else {
                    return self.drop_frame("proof for no open challenge");
                };
                if !handshake::proof_matches(&challenge.expected, &proof) {
                    return self.drop_frame("handshake proof did not match");
                }
                // The peer proved THIS init; its other open challenges are about inits it did not build.
                self.convo.proven.insert(transcript, from.clone());
                self.convo.challenges.retain(|_, c| c.peer != from);
                for (frame, aad) in challenge.held {
                    self.accept_init(&from, &frame, &aad, now);
                }
            }
        }
    }

    fn open_init(&mut self, sender: &PeerId, frame: &Frame, aad: &[u8], now: i64) {
        let Some(init) = init_header(&frame.header) else {
            return;
        };
        let kem = self.kem;
        let held = self.convo.held_key(sender, init.mt_index, now);
        let Some(session) = self.unlocked.as_ref().and_then(|u| {
            let secrets = Secrets {
                identity_sk: &u.identity.secret,
                prekeys: u.prekeys.as_ref(),
                schedule: &u.schedule,
                held: held.as_ref(),
                now: secs(now),
            };
            ratchet::start_as_responder(&kem, &secrets, &init, now)
        }) else {
            return self.drop_frame(
                "init did not open a session (a period past its grace, or a consumed one-time key)",
            );
        };
        let mut session = session;
        let Some(text) = open_with(&kem, &mut session, frame, aad) else {
            return self.drop_frame("init payload did not authenticate");
        };
        if self.pinned_of(sender).is_none()
            && let Some(record) = sender_record(&frame.header)
        {
            self.pin(sender, record);
        }
        // The message before the session: kept once by id, so if a later
        // write fails, the frame that comes again is not lost as a replay.
        let taken = match self.take_body(sender, &frame.header.msg_id, text, None, now) {
            Ok(taken) => taken,
            Err(e) => return self.storage_failed("a received message", &e),
        };
        if let Err(e) = self.put_session(sender, session) {
            return self.storage_failed("a session", &e);
        }
        if let Some(o) = &frame.header.one_time
            && let Some(prekeys) = self.unlocked.as_mut().and_then(|u| u.prekeys.as_mut())
        {
            prekeys.one_time.remove(&o.ot_id);
        }
        self.persist_state();
        self.after_taken(sender, &frame.header.msg_id, taken, now);
        if self.convo.yielded.remove(sender) {
            self.resend_unconfirmed(sender, now);
        }
        self.flush(sender, now);
    }

    /// Opens a message or receipt, then whatever waited for the step it
    /// brought.
    fn open_message(&mut self, sender: &PeerId, frame: &Frame, aad: &[u8], now: i64) {
        if self.open_one(sender, frame, aad, None, now) && frame.header.rk.is_some() {
            self.open_awaiting_step(sender, now);
        }
    }

    /// Opens one frame on the session; true when it authenticated. `kept_at`
    /// is the message time of a frame that waited for its step.
    fn open_one(
        &mut self,
        sender: &PeerId,
        frame: &Frame,
        aad: &[u8],
        kept_at: Option<i64>,
        now: i64,
    ) -> bool {
        let kem = self.kem;
        let opened = match self.session(sender) {
            Ok(Some(session)) => open_with(&kem, session, frame, aad),
            _ => {
                self.drop_frame(format!(
                    "{:?} from {} with no session",
                    frame.header.kind,
                    topics::short(sender)
                ));
                return false;
            }
        };
        let Some(text) = opened else {
            if kept_at.is_none() && self.awaits_step(sender, frame) {
                self.keep_for_step(sender, frame, aad, now);
            } else {
                self.drop_frame(format!(
                    "{:?} n={} did not authenticate",
                    frame.header.kind, frame.header.n
                ));
            }
            return false;
        };
        // The message before the session (see open_init); a failed write
        // undoes the advance, and the frame is not acknowledged.
        let taken = if frame.header.kind == Kind::Receipt {
            None
        } else {
            match self.take_body(sender, &frame.header.msg_id, text, kept_at, now) {
                Ok(taken) => Some(taken),
                Err(e) => {
                    self.drop_cached_session(sender);
                    self.storage_failed("a received message", &e);
                    return false;
                }
            }
        };
        if let Err(e) = self.save_session(sender) {
            self.drop_cached_session(sender);
            self.storage_failed("a session", &e);
            return false;
        }
        match taken {
            None => {
                self.confirm_step_by_receipt(sender, &frame.header.msg_id);
                self.on_receipt(sender, &frame.header.msg_id, now);
            }
            Some(taken) => self.after_taken(sender, &frame.header.msg_id, taken, now),
        }
        // Their answer may have opened our session for what waits.
        self.flush(sender, now);
        true
    }

    /// Whether `frame` names a chain of `sender`'s that no step has let us
    /// into yet (`ratchet::awaits_step`).
    fn awaits_step(&mut self, sender: &PeerId, frame: &Frame) -> bool {
        let Some(header) = message_header(&frame.header) else {
            return false;
        };
        matches!(self.session(sender), Ok(Some(s)) if ratchet::awaits_step(s, &header))
    }

    /// Keeps a frame that came ahead of its step. Nothing vouches for it
    /// yet, so the oldest give way past a count and a size per friend, and a
    /// total refuses the newcomer.
    fn keep_for_step(&mut self, sender: &PeerId, frame: &Frame, aad: &[u8], now: i64) {
        let kept = AwaitingStep {
            frame: frame.clone(),
            aad: aad.to_vec(),
            at: self.stamp(now),
        };
        let total = self
            .convo
            .awaiting_step
            .values()
            .flatten()
            .fold(0_usize, |sum, k| sum.saturating_add(k.bytes()));
        let mut gave_way = 0_usize;
        if total.saturating_add(kept.bytes()) > MAX_AWAITING_STEP_BYTES_TOTAL {
            gave_way = 1;
        } else {
            let held = self.convo.awaiting_step.entry(sender.clone()).or_default();
            held.push(kept);
            let bytes = |held: &[AwaitingStep]| {
                held.iter()
                    .fold(0_usize, |sum, k| sum.saturating_add(k.bytes()))
            };
            while held.len() > MAX_AWAITING_STEP || bytes(held) > MAX_AWAITING_STEP_BYTES {
                held.remove(0);
                gave_way = gave_way.saturating_add(1);
            }
        }
        for _ in 0..gave_way {
            self.drop_frame(format!(
                "too many frames waiting for a step from {}",
                topics::short(sender)
            ));
        }
    }

    /// After a step from `sender` came in: opens, in arrival order, the
    /// frames that waited for it. One that names yet another chain waits on.
    fn open_awaiting_step(&mut self, sender: &PeerId, now: i64) {
        let Some(waiting) = self.convo.awaiting_step.remove(sender) else {
            return;
        };
        let mut still = Vec::new();
        for kept in waiting {
            if self.awaits_step(sender, &kept.frame) {
                still.push(kept);
            } else {
                self.open_one(sender, &kept.frame, &kept.aad, Some(kept.at), now);
            }
        }
        if !still.is_empty() {
            self.convo.awaiting_step.insert(sender.clone(), still);
        }
    }

    /// Takes what an opened frame says. A one-to-one message is stored once
    /// (a redelivery is not kept twice), and only from a friend: someone
    /// reached through a group has no conversation with this user. What is
    /// for a group goes by that group's rules ([`Core::take_group_body`]).
    pub(crate) fn take_body(
        &mut self,
        sender: &PeerId,
        msg_id: &str,
        body: Body,
        kept_at: Option<i64>,
        now: i64,
    ) -> Result<Taken, CoreError> {
        let body = match body {
            // An opener says nothing: it is answered, never kept or shown.
            Body::Open => return Ok(Taken::answered(None)),
            Body::Group(group) => return self.take_group_body(sender, msg_id, group, kept_at, now),
            other => other,
        };
        if !self
            .peers
            .get(sender)
            .is_some_and(|p| p.convo.is_some() && !p.is_read_only())
        {
            self.drop_frame(format!(
                "a message outside any group from {}, not a friend",
                topics::short(sender)
            ));
            return Ok(Taken::default());
        }
        if self.message_slot_of(sender, msg_id).is_some() {
            return Ok(Taken::answered(None));
        }
        let at = match kept_at {
            Some(at) => at,
            None => self.stamp(now),
        };
        let record = StoredMessage::of_body(msg_id.to_owned(), false, body, at, None)?;
        self.put_message(sender, &record)?;
        Ok(Taken {
            added: Some((None, record)),
            ..Taken::answered(None)
        })
    }

    /// After the session is saved: shows what was kept, confirms it to its
    /// sender, and lets a group go on with what waited for it.
    fn after_taken(&mut self, sender: &PeerId, msg_id: &str, taken: Taken, now: i64) {
        match taken.added {
            Some((Some(gid), record)) => self.announce_group(&gid, &record, now),
            Some((None, record)) => self.announce_received(sender, record, now),
            None => {}
        }
        if let Some(via) = taken.receipt {
            self.send_receipt(sender, msg_id, via.as_ref(), now);
        }
        if let Some(gid) = taken.moved {
            self.group_moved(&gid, now);
        }
    }

    /// Counts a newly kept message as unread and tells the UI.
    fn announce_received(&mut self, sender: &PeerId, record: StoredMessage, now: i64) {
        if let Some(p) = self.peers.get_mut(sender) {
            p.unread = p.unread.saturating_add(1);
        }
        self.persist_state();
        self.emit(Effect::MessageAdded(self.view_of(sender, &record)));
        self.emit(Effect::Notify {
            peer: Some(sender.to_string()),
        });
        self.auto_fetch(sender.into(), &record, now);
    }

    /// Remembers `msg_id` as sealed on our unconfirmed step's chain `cid`.
    fn note_step_carrier(&mut self, peer: &PeerId, cid: [u8; 16], msg_id: &str) {
        let entry = self
            .convo
            .step_carriers
            .entry(peer.clone())
            .or_insert_with(|| (cid, Vec::new()));
        if entry.0 != cid {
            *entry = (cid, Vec::new());
        }
        if entry.1.len() >= MAX_STEP_CARRIERS {
            entry.1.remove(0);
        }
        entry.1.push(msg_id.to_owned());
    }

    /// A receipt for a message sealed on our unconfirmed step's chain shows
    /// the friend entered it: the step stops riding on our frames.
    fn confirm_step_by_receipt(&mut self, peer: &PeerId, msg_id: &str) {
        let Some((cid, carriers)) = self.convo.step_carriers.get(peer) else {
            return;
        };
        if !carriers.iter().any(|m| m == msg_id) {
            return;
        }
        let cid = *cid;
        self.convo.step_carriers.remove(peer);
        let confirmed = match self.session(peer) {
            Ok(Some(session)) => ratchet::confirm_step(session, &cid),
            _ => false,
        };
        if confirmed && let Err(e) = self.save_session(peer) {
            self.drop_cached_session(peer);
            self.storage_failed("a session", &e);
        }
    }

    /// A receipt never opens a session and is sent only inside an answered one.
    pub(crate) fn send_receipt(
        &mut self,
        peer: &PeerId,
        msg_id: &str,
        via: Option<&GroupId>,
        now: i64,
    ) {
        let answered = matches!(self.session(peer), Ok(Some(s)) if s.pending_init.is_none());
        if !answered {
            return;
        }
        if let Ok((topic, bytes)) = self.seal_frame(peer, Kind::Receipt, msg_id, b"", via, now) {
            self.publish_slow(topic, bytes, false, now);
        }
    }

    /// Sends again what an unanswered init carried, while the friend is
    /// online: the challenge may have been lost, or refused because forged
    /// inits filled the friend's slots. Stops once answered, or after
    /// `UNANSWERED_RESEND_MAX` tries; the receiver keeps each message once.
    pub(crate) fn resend_unanswered(&mut self, now: i64) {
        let due: Vec<(PeerId, u32)> = self
            .convo
            .unanswered
            .iter()
            .filter(|(_, (at, _))| now >= *at)
            .map(|(p, (_, n))| (p.clone(), *n))
            .collect();
        for (peer, tries) in due {
            let pending = matches!(self.session(&peer), Ok(Some(s)) if s.pending_init.is_some());
            if !pending || tries >= UNANSWERED_RESEND_MAX {
                self.convo.unanswered.remove(&peer);
                continue;
            }
            let online = self.peers.get(&peer).is_some_and(|p| p.online);
            if !online || !self.link_up() {
                self.convo
                    .unanswered
                    .insert(peer, (now.saturating_add(UNANSWERED_RESEND_MS), tries));
                continue;
            }
            let wait =
                UNANSWERED_RESEND_MS.saturating_mul(1_i64.checked_shl(tries).unwrap_or(i64::MAX));
            self.convo.unanswered.insert(
                peer.clone(),
                (now.saturating_add(wait), tries.saturating_add(1)),
            );
            self.resend_unconfirmed(&peer, now);
        }
    }

    /// After yielding a simultaneous start: every outgoing message to `peer`
    /// not yet delivered goes again, in order, under its id.
    fn resend_unconfirmed(&mut self, peer: &PeerId, now: i64) {
        let slots = self.message_slots(peer);
        for slot in slots {
            let Ok(Some(m)) = self.get_message(&slot) else {
                continue;
            };
            let delivered = m.delivery.map(persist::delivery_of) == Some(Delivery::Delivered);
            if m.outgoing && !delivered && !self.queued(peer, &m.msg_id) {
                self.convo.outbox.push(Outgoing {
                    peer: peer.clone(),
                    msg_id: m.msg_id,
                    group: None,
                    in_flight: false,
                });
            }
        }
        self.requeue_group_copies(peer);
        self.persist_state();
        self.flush(peer, now);
    }

    /// Whether a copy of `msg_id` for `peer` waits to go out.
    pub(crate) fn queued(&self, peer: &PeerId, msg_id: &str) -> bool {
        self.convo
            .outbox
            .iter()
            .any(|o| o.peer == *peer && o.msg_id == msg_id)
    }
}

/// Opens a frame's payload on `session`; the AEAD tag decides whether the
/// ratchet commits.
fn open_with(kem: &dyn Kem, session: &mut SessionState, frame: &Frame, aad: &[u8]) -> Option<Body> {
    let header = message_header(&frame.header)?;
    let mut text = None;
    ratchet::open(kem, session, &header, &mut |key| match aead::open_payload(
        &frame.payload,
        &key.0,
        aad,
    ) {
        Ok(plain) => {
            let plain = Zeroizing::new(plain);
            let body = if frame.header.padded {
                padding::unpad(&plain).ok()
            } else {
                Some(plain.as_slice())
            };
            text = body.and_then(|b| Body::decode(b).ok());
            text.is_some()
        }
        Err(_) => false,
    })?;
    text
}

#[cfg(test)]
mod tests {
    #[test]
    fn message_ids_are_random_uuid_v4() {
        let id = super::new_msg_id().unwrap();
        let groups: Vec<&str> = id.split('-').collect();
        assert_eq!(
            groups.iter().map(|g| g.len()).collect::<Vec<_>>(),
            [8, 4, 4, 4, 12]
        );
        assert!(groups[2].starts_with('4'), "version 4: {id}");
        assert!(
            matches!(&groups[3][..1], "8" | "9" | "a" | "b"),
            "RFC 4122 variant: {id}"
        );
        assert_ne!(id, super::new_msg_id().unwrap());
    }
}
