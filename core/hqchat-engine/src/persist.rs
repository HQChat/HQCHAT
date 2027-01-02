//! What the engine stores and how it is sealed.
//!
//! | Key | Sealed with | Holds |
//! |---|---|---|
//! | `state` | the device key (ECIES) and the vault's state secret | identity, prekey secrets, friend directory, `data_key` |
//! | `session/{peer tag}` | `data_key` | one ratchet session |
//! | `msg/{peer tag}/{at}/{id tag}` | `data_key` | one message |
//! | `pending/{seq}` | the device key | an inbound frame that arrived while locked |
//!
//! `state` joins the vault's 256-bit state secret to the ECDH secret in its
//! KDF, so it does not rest on P-256 alone; it is only ever written while
//! unlocked. Pending frames, sealed while locked, are ratchet ciphertext
//! already, and need no more than the device key.
//!
//! Device sealing is ECIES on P-256: a fresh ephemeral key, ECDH with the
//! device public key (no user needed, so it works while locked), HKDF-SHA256
//! over the secret and both public keys, AES-256-GCM. Opening needs one
//! [`KeyVault::agree`], the hardware ECDH; unlocking opens `state` alone, and
//! everything else is under the `data_key` it holds. Every blob is bound to
//! its key as AAD, so blobs cannot be swapped between slots.
//!
//! Plaintext is `postcard`, versioned by the first field of each record.
//!
//! Slot names never hold a friend's id or a message id: a copy of the store
//! would otherwise list who the user talks to, and the ids the server saw.
//! Both are tagged with a key derived from `data_key` ([`SlotNames`]). The
//! time of each message stays in its name, which orders the history.

use hqc::{Ciphertext, KeyPair, PublicKey, SecretKey};
use hqchat_protocol::body::{Body, GROUP};
use hqchat_protocol::group::{GroupId, GroupMessage};
use hqchat_protocol::kdf::hkdf_sha256;
use hqchat_protocol::media::MediaPointer;
use hqchat_protocol::ratchet::{
    Chain, InitHeader, PendingStep, SessionState, SkippedKey, SymmetricKey,
};
use hqchat_protocol::wire::Reader;
use hqchat_protocol::{OsEntropy, PeerId, aead};
use p256::elliptic_curve::sec1::ToSec1Point;
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::ports::{KeyVault, Store};
use crate::types::{Attachment, CoreError, Delivery, MediaSummary, Message};

/// The version of the `state` record. 3 adds groups: the groups this user
/// is in, the people they share one with and are not friends with, and the
/// group an outgoing message belongs to. A format-2 state (protocol v3: a
/// prekey schedule, and friends pinned by identity record) is read as it is
/// and written back as format 3. A format-1 state is protocol v2, moved to v3
/// at its first unlock, or older than HQC v5.1, which opens as
/// [`CoreError::LegacyIdentity`].
pub(crate) const FORMAT: u16 = 3;
/// The version of a session record. 3 is protocol v3, whose init names the
/// responder's prekey period. Sessions of earlier formats ran between v2 ids,
/// which no longer exist, and are not read.
pub(crate) const SESSION_FORMAT: u16 = 3;
/// The version of a message record. 3 added what a message carries besides
/// text (a media pointer, or a typed body this version cannot read); 4 adds
/// what a message of a group has besides: who wrote it, and their count.
/// Format-2 messages (text only) and format-3 ones are read as they are and
/// written back as format 4.
pub(crate) const MESSAGE_FORMAT: u16 = 4;
const SEAL_VERSION: u8 = 1;
const STATE_SEAL_VERSION: u8 = 2;
const P256_POINT: usize = 65;

pub(crate) const STATE: &str = "state";
/// The prekey tree's nodes, sealed with `data_key`: written once, with the
/// identity, and checked against the root `state` holds on every unlock.
pub(crate) const SCHEDULE: &str = "schedule";
/// What changes with every message, sealed with `data_key`
/// ([`StoredActivity`]).
pub(crate) const ACTIVITY: &str = "activity";
/// The version of the activity record.
pub(crate) const ACTIVITY_FORMAT: u16 = 1;

pub(crate) const SESSION_PREFIX: &str = "session/";
pub(crate) const MESSAGE_PREFIX: &str = "msg/";
/// Sealed blobs kept on the device, by friend and message.
pub(crate) const MEDIA_PREFIX: &str = "media/";
/// The files still to upload, sealed with `data_key`.
pub(crate) const UPLOADS: &str = "uploads";
/// The media types allowed per friend, sealed with `data_key`.
pub(crate) const OPT_IN: &str = "optin";

/// Where messages are kept: with one friend, or in one group.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChatRef<'a> {
    Peer(&'a PeerId),
    Group(&'a GroupId),
}

impl<'a> From<&'a PeerId> for ChatRef<'a> {
    fn from(peer: &'a PeerId) -> Self {
        ChatRef::Peer(peer)
    }
}

impl<'a> From<&'a GroupId> for ChatRef<'a> {
    fn from(group: &'a GroupId) -> Self {
        ChatRef::Group(group)
    }
}

impl ChatRef<'_> {
    pub(crate) fn to_chat(self) -> Chat {
        match self {
            ChatRef::Peer(peer) => Chat::Peer(peer.clone()),
            ChatRef::Group(group) => Chat::Group(*group),
        }
    }
}

/// A chat, owned: what a list or a request in flight remembers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Chat {
    Peer(PeerId),
    Group(GroupId),
}

impl Chat {
    pub(crate) fn as_ref(&self) -> ChatRef<'_> {
        match self {
            Chat::Peer(peer) => ChatRef::Peer(peer),
            Chat::Group(group) => ChatRef::Group(group),
        }
    }
}

/// Names slots by keyed tags of a friend's id, of a group's id and of
/// message ids. Derived from `data_key`, and kept after a lock: a friend can
/// be forgotten, and the list can tell who has a session, while locked.
pub(crate) struct SlotNames(Zeroizing<[u8; 32]>);

impl SlotNames {
    pub(crate) fn of(data_key: &[u8; 32]) -> Self {
        Self(hkdf_sha256::<32>(
            b"hqchat/v1/at-rest",
            data_key,
            b"hqchat/v1/slot-names",
        ))
    }

    fn tag(&self, what: &str, value: &str) -> String {
        hex::encode(*hkdf_sha256::<16>(
            self.0.as_ref(),
            value.as_bytes(),
            what.as_bytes(),
        ))
    }

    pub(crate) fn session(&self, peer: &PeerId) -> String {
        format!(
            "{SESSION_PREFIX}{}",
            self.tag("hqchat/v1/slot/peer", peer.as_str())
        )
    }

    /// The tag a chat's messages sit under. A friend and a group are tagged
    /// under labels of their own, so the two never share a tag, and both
    /// tags look alike: a slot's name does not say which kind it holds.
    fn chat_tag(&self, chat: ChatRef<'_>) -> String {
        match chat {
            ChatRef::Peer(peer) => self.tag("hqchat/v1/slot/peer", peer.as_str()),
            ChatRef::Group(group) => self.tag("hqchat/v1/slot/group", &group.to_string()),
        }
    }

    /// The prefix of every message slot of a chat: all the messages of a
    /// group sit under its one tag, whoever wrote them.
    pub(crate) fn messages_prefix<'a>(&self, chat: impl Into<ChatRef<'a>>) -> String {
        format!("{MESSAGE_PREFIX}{}/", self.chat_tag(chat.into()))
    }

    /// Sorted by time, then id: the store lists keys in order.
    pub(crate) fn message<'a>(
        &self,
        chat: impl Into<ChatRef<'a>>,
        at: i64,
        msg_id: &str,
    ) -> String {
        format!(
            "{}{:020}/{}",
            self.messages_prefix(chat),
            at.max(0),
            self.message_tag(msg_id)
        )
    }

    pub(crate) fn message_tag(&self, msg_id: &str) -> String {
        self.tag("hqchat/v1/slot/message", msg_id)
    }

    pub(crate) fn media_prefix<'a>(&self, chat: impl Into<ChatRef<'a>>) -> String {
        format!("{MEDIA_PREFIX}{}/", self.chat_tag(chat.into()))
    }

    /// The blob a message carries, kept sealed under its file secret.
    pub(crate) fn media<'a>(&self, chat: impl Into<ChatRef<'a>>, msg_id: &str) -> String {
        format!("{}{}", self.media_prefix(chat), self.message_tag(msg_id))
    }
}

pub(crate) const PENDING_PREFIX: &str = "pending/";

/// Sorted by arrival: the device clock, then a per-process counter. A
/// counter in `state` would not do: `state` cannot be rewritten while locked.
pub(crate) fn pending_slot(at: i64, seq: u64) -> String {
    format!("pending/{:020}/{seq:010}", at.max(0))
}

// ── Sealing ────────────────────────────────────────────────────────────────

fn device_kdf(shared: &[u8], ephemeral: &[u8], device: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut info = b"hqchat/at-rest/v1".to_vec();
    info.extend_from_slice(ephemeral);
    info.extend_from_slice(device);
    hkdf_sha256::<32>(b"salt", shared, &info)
}

fn protocol(e: hqchat_protocol::Error) -> CoreError {
    CoreError::from(e)
}

/// Seals `plaintext` to the device public key, bound to `slot`. Needs no user.
pub(crate) fn seal_device(
    device_public: &[u8],
    slot: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let device = p256::PublicKey::from_sec1_bytes(device_public)
        .map_err(|_| CoreError::State("the device public key is not a P-256 point".into()))?;
    let ephemeral = loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        getrandom::fill(bytes.as_mut()).map_err(|_| CoreError::State("no entropy".into()))?;
        if let Ok(key) = p256::SecretKey::from_slice(bytes.as_ref()) {
            break key;
        }
    };
    let ephemeral_public = ephemeral
        .public_key()
        .to_sec1_point(false)
        .as_bytes()
        .to_vec();
    let shared = p256::ecdh::diffie_hellman(ephemeral.to_nonzero_scalar(), device.as_affine());
    let key = device_kdf(shared.raw_secret_bytes(), &ephemeral_public, device_public);
    let sealed =
        aead::seal_payload(plaintext, &key, slot.as_bytes(), &mut OsEntropy).map_err(protocol)?;
    let mut out = Vec::with_capacity((1 + P256_POINT).saturating_add(sealed.len()));
    out.push(SEAL_VERSION);
    out.extend_from_slice(&ephemeral_public);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// `state`'s key: the ECDH secret and the vault's state secret together, so
/// breaking P-256 alone opens nothing (SP 800-56C: one KDF over both).
fn state_kdf(
    shared: &[u8],
    state_secret: &[u8],
    ephemeral: &[u8],
    device: &[u8],
) -> Result<Zeroizing<[u8; 32]>, CoreError> {
    if state_secret.len() != 32 {
        return Err(CoreError::State(
            "the vault's state secret is not 32 bytes".into(),
        ));
    }
    let mut ikm = Zeroizing::new(Vec::with_capacity(64));
    ikm.extend_from_slice(shared);
    ikm.extend_from_slice(state_secret);
    let mut info = b"hqchat/at-rest/v2/state".to_vec();
    info.extend_from_slice(ephemeral);
    info.extend_from_slice(device);
    Ok(hkdf_sha256::<32>(b"hqchat/at-rest/v2", &ikm, &info))
}

/// Seals `state` to the device key and the vault's state secret: needs the
/// unlock, which every write of `state` has.
pub(crate) fn seal_state(vault: &dyn KeyVault, plaintext: &[u8]) -> Result<Vec<u8>, CoreError> {
    let device_public = vault.device_public_key()?;
    let device = p256::PublicKey::from_sec1_bytes(&device_public)
        .map_err(|_| CoreError::State("the device public key is not a P-256 point".into()))?;
    let state_secret = Zeroizing::new(vault.state_secret()?);
    let ephemeral = loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        getrandom::fill(bytes.as_mut()).map_err(|_| CoreError::State("no entropy".into()))?;
        if let Ok(key) = p256::SecretKey::from_slice(bytes.as_ref()) {
            break key;
        }
    };
    let ephemeral_public = ephemeral
        .public_key()
        .to_sec1_point(false)
        .as_bytes()
        .to_vec();
    let shared = p256::ecdh::diffie_hellman(ephemeral.to_nonzero_scalar(), device.as_affine());
    let key = state_kdf(
        shared.raw_secret_bytes(),
        &state_secret,
        &ephemeral_public,
        &device_public,
    )?;
    let sealed =
        aead::seal_payload(plaintext, &key, STATE.as_bytes(), &mut OsEntropy).map_err(protocol)?;
    let mut out = Vec::with_capacity((1 + P256_POINT).saturating_add(sealed.len()));
    out.push(STATE_SEAL_VERSION);
    out.extend_from_slice(&ephemeral_public);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Opens a [`seal_state`] blob: one ECDH and the state secret, both under
/// the unlock. A blob sealed to the device key alone is refused: `state` is
/// never read from a weaker seal.
pub(crate) fn open_state(
    vault: &dyn KeyVault,
    blob: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    let not_sealed = || CoreError::State("state: not a sealed blob of this version".into());
    let mut r = Reader::new(blob, "sealed blob too short");
    if r.u8().map_err(|_| not_sealed())? != STATE_SEAL_VERSION {
        return Err(not_sealed());
    }
    let ephemeral = r.take(P256_POINT).map_err(|_| not_sealed())?;
    let device = vault.device_public_key()?;
    let shared = Zeroizing::new(vault.agree(ephemeral.to_vec())?);
    let state_secret = Zeroizing::new(vault.state_secret()?);
    let key = state_kdf(&shared, &state_secret, ephemeral, &device)?;
    aead::open_payload(r.rest(), &key, STATE.as_bytes())
        .map(Zeroizing::new)
        .map_err(|_| CoreError::State("state: does not open".into()))
}

/// Opens a [`seal_device`] blob: one hardware ECDH through the vault.
pub(crate) fn open_device(
    vault: &dyn KeyVault,
    slot: &str,
    blob: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    let not_sealed = || CoreError::State(format!("{slot}: not a sealed blob of this version"));
    let mut r = Reader::new(blob, "sealed blob too short");
    if r.u8().map_err(|_| not_sealed())? != SEAL_VERSION {
        return Err(not_sealed());
    }
    let ephemeral = r.take(P256_POINT).map_err(|_| not_sealed())?;
    let device = vault.device_public_key()?;
    let shared = Zeroizing::new(vault.agree(ephemeral.to_vec())?);
    let key = device_kdf(&shared, ephemeral, &device);
    aead::open_payload(r.rest(), &key, slot.as_bytes())
        .map(Zeroizing::new)
        .map_err(|_| CoreError::State(format!("{slot}: does not open")))
}

/// Seals under the symmetric `data_key`, bound to `slot`.
pub(crate) fn seal_data(
    data_key: &[u8; 32],
    slot: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, CoreError> {
    aead::seal_payload(plaintext, data_key, slot.as_bytes(), &mut OsEntropy).map_err(protocol)
}

/// Opens a [`seal_data`] blob.
pub(crate) fn open_data(
    data_key: &[u8; 32],
    slot: &str,
    blob: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    aead::open_payload(blob, data_key, slot.as_bytes())
        .map(Zeroizing::new)
        .map_err(|_| CoreError::State(format!("{slot}: does not open")))
}

pub(crate) fn encode<T: Serialize>(value: &T) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    postcard::to_allocvec(value)
        .map(Zeroizing::new)
        .map_err(|e| CoreError::State(e.to_string()))
}

pub(crate) fn decode<'a, T: Deserialize<'a>>(slot: &str, bytes: &'a [u8]) -> Result<T, CoreError> {
    postcard::from_bytes(bytes).map_err(|e| CoreError::State(format!("{slot}: {e}")))
}

/// Writes `value` to `slot` under the data key.
pub(crate) fn put_data<T: Serialize>(
    store: &dyn Store,
    data_key: &[u8; 32],
    slot: &str,
    value: &T,
) -> Result<(), CoreError> {
    let plain = encode(value)?;
    store.put(slot.to_owned(), seal_data(data_key, slot, &plain)?)?;
    Ok(())
}

/// Reads the session record at `slot` under the data key; `None` when absent.
pub(crate) fn get_session(
    store: &dyn Store,
    data_key: &[u8; 32],
    slot: &str,
) -> Result<Option<StoredSession>, CoreError> {
    let Some(blob) = store.get(slot.to_owned()) else {
        return Ok(None);
    };
    let plain = open_data(data_key, slot, &blob)?;
    StoredSession::decode(slot, &plain).map(Some)
}

/// Reads `slot` under the data key; `None` when absent.
pub(crate) fn get_data<T: for<'a> Deserialize<'a>>(
    store: &dyn Store,
    data_key: &[u8; 32],
    slot: &str,
) -> Result<Option<T>, CoreError> {
    let Some(blob) = store.get(slot.to_owned()) else {
        return Ok(None);
    };
    let plain = open_data(data_key, slot, &blob)?;
    decode(slot, &plain).map(Some)
}

// ── Records ────────────────────────────────────────────────────────────────

/// The `state` blob.
#[derive(Serialize, Deserialize)]
pub(crate) struct StoredState {
    pub format: u16,
    pub identity_pk: Vec<u8>,
    pub identity_sk: Vec<u8>,
    pub data_key: [u8; 32],
    pub schedule: StoredSchedule,
    pub prekeys: Option<StoredPrekeys>,
    pub peers: Vec<StoredPeer>,
    /// Outgoing messages not yet acknowledged by the broker.
    pub outbox: Vec<StoredOutgoing>,
    /// Friend requests sent and not answered: (to, at).
    pub sent: Vec<(String, i64)>,
    /// The groups this user is in, or was and still keeps the history of.
    pub groups: Vec<StoredGroup>,
    /// The people this user shares a group with and is not friends with.
    pub members: Vec<StoredMember>,
    /// Everyone this user blocked, as the server last listed them.
    pub blocked: Vec<String>,
}

/// The part of the state that changes with every message: what is unread,
/// what waits for the broker, the counts of a group's messages. The state
/// holds every friend's key and is sealed by the device's key, so it is
/// written only when the rest of it changes; this record is the one a
/// message writes. Where both hold a value, this record is the later one.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredActivity {
    pub format: u16,
    /// For each friend: (id, unread, read until).
    pub peers: Vec<(String, u32, i64)>,
    pub outbox: Vec<StoredOutgoing>,
    pub groups: Vec<StoredGroupActivity>,
}

/// A group's part of [`StoredActivity`]: the fields of the same names in
/// [`StoredGroup`].
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredGroupActivity {
    pub id: [u8; 32],
    pub unread: u32,
    pub read_until: i64,
    pub seq: u32,
    pub seen: Vec<(String, u32)>,
}

impl StoredState {
    /// Takes out what changes with every message, and leaves this state
    /// with none of it: what is left changes only with keys, friends and
    /// groups.
    pub(crate) fn take_activity(&mut self) -> StoredActivity {
        StoredActivity {
            format: ACTIVITY_FORMAT,
            peers: self
                .peers
                .iter_mut()
                .map(|p| {
                    (
                        p.id.clone(),
                        std::mem::take(&mut p.unread),
                        std::mem::take(&mut p.read_until),
                    )
                })
                .collect(),
            outbox: std::mem::take(&mut self.outbox),
            groups: self
                .groups
                .iter_mut()
                .map(|g| StoredGroupActivity {
                    id: g.id,
                    unread: std::mem::take(&mut g.unread),
                    read_until: std::mem::take(&mut g.read_until),
                    seq: std::mem::take(&mut g.seq),
                    seen: std::mem::take(&mut g.seen),
                })
                .collect(),
        }
    }

    /// Puts an activity record's values in this state. A friend or a group
    /// the record does not name keeps what the state says; one the state
    /// does not name is not added.
    pub(crate) fn put_activity(&mut self, activity: StoredActivity) {
        for (id, unread, read_until) in activity.peers {
            if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                p.unread = unread;
                p.read_until = read_until;
            }
        }
        self.outbox = activity.outbox;
        for a in activity.groups {
            if let Some(g) = self.groups.iter_mut().find(|g| g.id == a.id) {
                g.unread = a.unread;
                g.read_until = a.read_until;
                g.seq = a.seq;
                g.seen = a.seen;
            }
        }
    }
}

/// One copy of an outgoing message the broker has not acknowledged: who it
/// is sealed for, and the group it belongs to when it is a group's. A group
/// message is kept once and has one of these per member.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredOutgoing {
    pub peer: String,
    pub msg_id: String,
    pub group: Option<[u8; 32]>,
}

/// A group, as this client holds it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredGroup {
    pub id: [u8; 32],
    /// The roster this client believes; none until the first one arrives.
    pub roster: Option<StoredRoster>,
    /// The roster by which this user handed the role over, while it is
    /// still owed to someone.
    pub handed: Option<StoredRoster>,
    /// The friend whose invitation this user accepted.
    pub invited_by: Option<String>,
    /// Each member's mailbox id, as the server last listed them: (member, id).
    pub mailboxes: Vec<(String, String)>,
    pub unread: u32,
    pub read_until: i64,
    /// When this user left or was removed: the history is kept, read-only.
    pub left_at: Option<i64>,
    /// The server's count of changes to its list: what an admin's request
    /// says it has seen. Not the roster's version.
    pub server_version: u64,
    /// The server says the admin's account is gone.
    pub frozen: bool,
    /// As admin: who this user invited and no roster names yet, and
    /// whether the server has listed the invitation since.
    pub asked: Vec<(String, bool)>,
    /// Who has not confirmed the roster this user sealed last, and when
    /// the broker last took it for them (0: not yet).
    pub owed: Vec<(String, i64)>,
    /// Members who said they leave, and the roster version held then.
    pub left: Vec<(String, u32)>,
    /// This user's count of the messages they sent to the group.
    pub seq: u32,
    /// The highest count seen from each member.
    pub seen: Vec<(String, u32)>,
}

/// A roster and the version it is, as its admin sealed it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredRoster {
    pub version: u32,
    pub admin: String,
    pub members: Vec<String>,
    pub name: String,
    pub prev_hash: [u8; 32],
}

/// Someone this user shares a group with and is not friends with: what a
/// session with them needs, and no conversation.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredMember {
    pub id: String,
    pub username: Option<String>,
    /// Their identity record, once fetched and checked.
    pub pinned_record: Option<Vec<u8>>,
    pub verified: bool,
}

/// The format-2 `state`: before groups. Postcard reads fields by position, so
/// this is the current record without what format 3 added.
#[derive(Deserialize)]
struct StoredStateV2 {
    _format: u16,
    identity_pk: Vec<u8>,
    identity_sk: Vec<u8>,
    data_key: [u8; 32],
    schedule: StoredSchedule,
    prekeys: Option<StoredPrekeys>,
    peers: Vec<StoredPeer>,
    outbox: Vec<(String, String)>,
    sent: Vec<(String, i64)>,
}

/// Reads a `state` record of format 2 or 3. A format-2 state has no groups:
/// everyone in it is a friend and every outgoing message is one-to-one.
pub(crate) fn decode_state(plain: &[u8]) -> Result<StoredState, CoreError> {
    let (StoredFormat { format }, _) =
        postcard::take_from_bytes(plain).map_err(|e| CoreError::State(format!("{STATE}: {e}")))?;
    match format {
        2 => {
            let mut old: StoredStateV2 = decode(STATE, plain)?;
            let state = StoredState {
                format: FORMAT,
                identity_pk: core::mem::take(&mut old.identity_pk),
                identity_sk: core::mem::take(&mut old.identity_sk),
                data_key: old.data_key,
                schedule: old.schedule,
                prekeys: old.prekeys,
                peers: old.peers,
                outbox: old
                    .outbox
                    .into_iter()
                    .map(|(peer, msg_id)| StoredOutgoing {
                        peer,
                        msg_id,
                        group: None,
                    })
                    .collect(),
                sent: old.sent,
                groups: Vec::new(),
                members: Vec::new(),
                // Every block of a format-2 state is a friend's, and on their row.
                blocked: Vec::new(),
            };
            old.data_key.zeroize();
            Ok(state)
        }
        FORMAT => decode(STATE, plain),
        other => Err(CoreError::State(format!("state format {other}"))),
    }
}

/// The secret half of the prekey schedule; the tree is in [`SCHEDULE`].
#[derive(Serialize, Deserialize)]
pub(crate) struct StoredSchedule {
    pub epoch: u64,
    pub root: [u8; 32],
    pub chain: [u8; 32],
    pub index: u32,
    pub grace: Option<(u32, [u8; 32])>,
    pub published_until: u32,
}

/// Just the first field, to tell a format-1 state from a current one before
/// decoding the rest.
#[derive(Deserialize)]
pub(crate) struct StoredFormat {
    pub format: u16,
}

/// The format-1 `state`, read only to move it to protocol v3, or to give a
/// profile from before HQC v5.1 a new identity.
#[derive(Deserialize)]
#[expect(
    dead_code,
    reason = "postcard reads fields in order: every one is decoded to reach the next"
)]
pub(crate) struct StoredStateV1 {
    pub format: u16,
    pub identity_pk: Vec<u8>,
    pub identity_sk: Vec<u8>,
    pub data_key: [u8; 32],
    pub prekeys: Option<StoredPrekeysV1>,
    pub peers: Vec<StoredPeerV1>,
    pub outbox: Vec<(String, String)>,
    pub sent: Vec<(String, i64)>,
}

#[derive(Deserialize)]
#[expect(
    dead_code,
    reason = "postcard reads fields in order: every one is decoded to reach the next"
)]
pub(crate) struct StoredPrekeysV1 {
    pub medium_pk: Vec<u8>,
    pub medium_sk: Vec<u8>,
    pub rotated_at: i64,
    pub one_time: Vec<(u32, Vec<u8>)>,
    pub next_id: u32,
}

#[derive(Deserialize)]
#[expect(
    dead_code,
    reason = "postcard reads fields in order: every one is decoded to reach the next"
)]
pub(crate) struct StoredPeerV1 {
    pub id: String,
    pub username: Option<String>,
    pub convo_id: Option<String>,
    pub handshake_id: Option<String>,
    pub pinned_pk: Option<Vec<u8>>,
    pub unread: u32,
    pub read_until: i64,
    pub blocked_at: Option<i64>,
    pub vanished_at: Option<i64>,
    pub verified: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct StoredPrekeys {
    pub one_time: Vec<(u32, Vec<u8>)>,
    pub next_id: u32,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct StoredPeer {
    pub id: String,
    pub username: Option<String>,
    pub convo_id: Option<String>,
    pub handshake_id: Option<String>,
    /// Their identity record, 7,277 bytes, once fetched and checked.
    pub pinned_record: Option<Vec<u8>>,
    pub unread: u32,
    pub read_until: i64,
    pub blocked_at: Option<i64>,
    pub vanished_at: Option<i64>,
    pub verified: bool,
}

/// A message, as the UI shows it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredMessage {
    pub format: u16,
    pub msg_id: String,
    pub outgoing: bool,
    pub text: String,
    pub at: i64,
    pub delivery: Option<u8>,
    pub attachment: Option<StoredAttachment>,
    /// What a message of a group has besides; none for a one-to-one message.
    pub group: Option<GroupPart>,
}

/// What a message of a group has besides its text or file.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct GroupPart {
    /// The member who wrote it: this user for an outgoing one.
    pub sender: String,
    /// The writer's count of the messages they sent to the group.
    pub seq: u32,
    /// For a received one: how many of the writer's messages before it never
    /// came (their counts were skipped).
    pub missed: u32,
    /// For an outgoing one: each member it was sealed for, and how far that
    /// copy got ([`delivery_byte`]).
    pub recipients: Vec<(String, u8)>,
}

/// What a message carries besides text, as the store keeps it. A pointer's
/// bytes hold its secret and delete token, so they are wiped when dropped.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub(crate) enum StoredAttachment {
    /// A media pointer's bytes ([`MediaPointer::encode`]).
    Media(Vec<u8>),
    /// A typed body this version cannot read, kept for a later one.
    Unsupported { kind: u8, bytes: Vec<u8> },
    /// A file of this user's that is not uploaded yet: a pointer's bytes
    /// whose blob id and delete token are still zero.
    Unsent(Vec<u8>),
}

/// A format-2 message: text only. Postcard reads fields by position, so the
/// format is read here too, but [`decode_message`] has already looked at it.
#[derive(Deserialize)]
struct StoredMessageV2 {
    _format: u16,
    msg_id: String,
    outgoing: bool,
    text: String,
    at: i64,
    delivery: Option<u8>,
}

/// A format-3 message: before groups.
#[derive(Deserialize)]
struct StoredMessageV3 {
    _format: u16,
    msg_id: String,
    outgoing: bool,
    text: String,
    at: i64,
    delivery: Option<u8>,
    attachment: Option<StoredAttachment>,
}

impl StoredMessage {
    /// A message holding `body`, as received or about to be sent.
    pub fn of_body(
        msg_id: String,
        outgoing: bool,
        body: Body,
        at: i64,
        delivery: Option<u8>,
    ) -> Result<Self, CoreError> {
        let (text, attachment) = match body {
            Body::Text(text) => (text, None),
            Body::Media(p) => (
                String::new(),
                Some(StoredAttachment::Media(p.encode().map_err(protocol)?)),
            ),
            Body::Unsupported { kind, bytes } => (
                String::new(),
                Some(StoredAttachment::Unsupported { kind, bytes }),
            ),
            // This is a one-to-one message: what a group body says is
            // kept by [`StoredMessage::of_group`], under its group. One that
            // comes here is kept as the typed bytes it came as, which is how
            // it was kept before the protocol could read one.
            Body::Group(group) => (
                String::new(),
                Some(StoredAttachment::Unsupported {
                    kind: GROUP,
                    bytes: group.encode().map_err(protocol)?,
                }),
            ),
            Body::Open => {
                return Err(CoreError::State("an open body is never kept".into()));
            }
        };
        Ok(StoredMessage {
            format: MESSAGE_FORMAT,
            msg_id,
            outgoing,
            text,
            at,
            delivery,
            attachment,
            group: None,
        })
    }

    /// A message of a group, as received or about to be sent: words or a
    /// file, written by `sender` (this user when `outgoing`) as their
    /// `seq`th to the group.
    pub fn of_group(
        msg_id: String,
        outgoing: bool,
        sender: &PeerId,
        message: GroupMessage,
        seq: u32,
        at: i64,
        delivery: Option<u8>,
    ) -> Result<Self, CoreError> {
        let (text, attachment) = match message {
            GroupMessage::Text(text) => (text, None),
            GroupMessage::Media(p) => (
                String::new(),
                Some(StoredAttachment::Media(p.encode().map_err(protocol)?)),
            ),
        };
        Ok(StoredMessage {
            format: MESSAGE_FORMAT,
            msg_id,
            outgoing,
            text,
            at,
            delivery,
            attachment,
            group: Some(GroupPart {
                sender: sender.to_string(),
                seq,
                missed: 0,
                recipients: Vec::new(),
            }),
        })
    }

    /// What a message of a group says, to seal in a group body.
    pub fn group_message(&self) -> Result<GroupMessage, CoreError> {
        match &self.attachment {
            None => Ok(GroupMessage::Text(self.text.clone())),
            Some(StoredAttachment::Media(bytes)) => Ok(GroupMessage::Media(
                MediaPointer::decode(bytes).map_err(protocol)?,
            )),
            Some(StoredAttachment::Unsupported { .. }) => Err(CoreError::State(
                "a message this version cannot read".into(),
            )),
            Some(StoredAttachment::Unsent(_)) => {
                Err(CoreError::State("a file not uploaded yet".into()))
            }
        }
    }

    /// How far an outgoing message of a group got, over every member it was
    /// sealed for: sending while a copy still is; failed when one failed, so
    /// that it can be sent again; delivered when every member confirmed it;
    /// sent otherwise.
    pub fn fold_recipients(&mut self) {
        let Some(part) = self.group.as_ref() else {
            return;
        };
        let of = |d: Delivery| {
            part.recipients
                .iter()
                .filter(|(_, b)| delivery_of(*b) == d)
                .count()
        };
        let all = part.recipients.len();
        let folded = if of(Delivery::Sending) > 0 {
            Delivery::Sending
        } else if of(Delivery::Failed) > 0 {
            Delivery::Failed
        } else if all > 0 && of(Delivery::Delivered) == all {
            Delivery::Delivered
        } else {
            Delivery::Sent
        };
        self.delivery = Some(delivery_byte(folded));
    }

    /// For an outgoing message of a group: how many members confirmed it,
    /// and how many it was sealed for.
    pub fn receipts(&self) -> (u32, u32) {
        let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        self.group.as_ref().map_or((0, 0), |part| {
            (
                count(
                    part.recipients
                        .iter()
                        .filter(|(_, b)| delivery_of(*b) == Delivery::Delivered)
                        .count(),
                ),
                count(part.recipients.len()),
            )
        })
    }

    /// The plaintext to seal for this message, before padding. A message of
    /// a group has none: it is sealed once per member, inside a group body
    /// that names the roster its sender holds then.
    pub fn wire_body(&self) -> Result<Zeroizing<Vec<u8>>, CoreError> {
        if self.group.is_some() {
            return Err(CoreError::State(
                "a group message is sealed in a group body".into(),
            ));
        }
        let body = match &self.attachment {
            None => Body::Text(self.text.clone()),
            Some(StoredAttachment::Media(bytes)) => {
                Body::Media(MediaPointer::decode(bytes).map_err(protocol)?)
            }
            Some(StoredAttachment::Unsupported { .. }) => {
                return Err(CoreError::State(
                    "a message this version cannot read".into(),
                ));
            }
            Some(StoredAttachment::Unsent(_)) => {
                return Err(CoreError::State("a file not uploaded yet".into()));
            }
        };
        body.encode().map(Zeroizing::new).map_err(protocol)
    }

    /// The pointer this message carries, uploaded or not.
    pub fn pointer(&self) -> Option<MediaPointer> {
        match self.attachment.as_ref()? {
            StoredAttachment::Media(b) | StoredAttachment::Unsent(b) => {
                MediaPointer::decode(b).ok()
            }
            StoredAttachment::Unsupported { .. } => None,
        }
    }

    /// What the UI shows besides the text.
    pub fn attachment_view(&self) -> Option<Attachment> {
        match self.attachment.as_ref()? {
            StoredAttachment::Media(bytes) | StoredAttachment::Unsent(bytes) => {
                Some(match MediaPointer::decode(bytes) {
                    Ok(p) => Attachment::Media(MediaSummary {
                        kind: p.kind,
                        width: p.width,
                        height: p.height,
                        duration_ms: p.duration_ms,
                        blob_len: p.blob.blob_len,
                        preview: p.preview.clone(),
                        name: p.name.clone(),
                    }),
                    Err(_) => Attachment::Unsupported,
                })
            }
            StoredAttachment::Unsupported { .. } => Some(Attachment::Unsupported),
        }
    }

    /// A one-to-one message as the UI shows it.
    pub fn view(&self, peer: &PeerId) -> Message {
        Message {
            msg_id: self.msg_id.clone(),
            peer: peer.to_string(),
            group: None,
            outgoing: self.outgoing,
            text: self.text.clone(),
            at: self.at,
            delivery: self.delivery.map(delivery_of),
            attachment: self.attachment_view(),
            missed: 0,
            delivered: 0,
            recipients: 0,
        }
    }

    /// A message of `group` as the UI shows it; none for a record that does
    /// not say who wrote it, which is no group message.
    pub fn group_view(&self, group: &GroupId) -> Option<Message> {
        let part = self.group.as_ref()?;
        let attachment = self.attachment_view();
        Some(Message {
            msg_id: self.msg_id.clone(),
            peer: part.sender.clone(),
            group: Some(group.to_string()),
            outgoing: self.outgoing,
            text: self.text.clone(),
            at: self.at,
            delivery: self.delivery.map(delivery_of),
            attachment,
            missed: part.missed,
            delivered: self.receipts().0,
            recipients: self.receipts().1,
        })
    }
}

/// Reads a message record of format 2, 3 or 4.
pub(crate) fn decode_message(slot: &str, plain: &[u8]) -> Result<StoredMessage, CoreError> {
    let StoredFormat { format } = decode(slot, plain)?;
    match format {
        2 => {
            let StoredMessageV2 {
                _format: _,
                msg_id,
                outgoing,
                text,
                at,
                delivery,
            } = decode(slot, plain)?;
            Ok(StoredMessage {
                format: MESSAGE_FORMAT,
                msg_id,
                outgoing,
                text,
                at,
                delivery,
                attachment: None,
                group: None,
            })
        }
        3 => {
            let StoredMessageV3 {
                _format: _,
                msg_id,
                outgoing,
                text,
                at,
                delivery,
                attachment,
            } = decode(slot, plain)?;
            Ok(StoredMessage {
                format: MESSAGE_FORMAT,
                msg_id,
                outgoing,
                text,
                at,
                delivery,
                attachment,
                group: None,
            })
        }
        MESSAGE_FORMAT => decode(slot, plain),
        other => Err(CoreError::State(format!("{slot}: message format {other}"))),
    }
}

/// Reads the message at `slot` under the data key; `None` when absent.
pub(crate) fn get_message(
    store: &dyn Store,
    data_key: &[u8; 32],
    slot: &str,
) -> Result<Option<StoredMessage>, CoreError> {
    let Some(blob) = store.get(slot.to_owned()) else {
        return Ok(None);
    };
    let plain = open_data(data_key, slot, &blob)?;
    decode_message(slot, &plain).map(Some)
}

pub(crate) fn delivery_byte(d: Delivery) -> u8 {
    match d {
        Delivery::Sending => 0,
        Delivery::Queued => 1,
        Delivery::Sent => 2,
        Delivery::Delivered => 3,
        Delivery::Failed => 4,
    }
}

pub(crate) fn delivery_of(b: u8) -> Delivery {
    match b {
        1 => Delivery::Queued,
        2 => Delivery::Sent,
        3 => Delivery::Delivered,
        4 => Delivery::Failed,
        _ => Delivery::Sending,
    }
}

/// An inbound publish that arrived while locked, kept as it came.
#[derive(Serialize, Deserialize)]
pub(crate) struct StoredPending {
    pub format: u16,
    pub topic: String,
    pub payload: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct StoredChain {
    ck: [u8; 32],
    n: u32,
}

#[derive(Serialize, Deserialize)]
struct StoredInit {
    ct_id: Vec<u8>,
    ct_mt: Vec<u8>,
    mt_index: u32,
    one_time: Option<(Vec<u8>, u32)>,
    rk: Vec<u8>,
    cid: [u8; 16],
}

/// A ratchet session.
#[derive(Serialize, Deserialize)]
pub(crate) struct StoredSession {
    format: u16,
    root: [u8; 32],
    rk_pk: Vec<u8>,
    rk_sk: Vec<u8>,
    peer_rk: Option<Vec<u8>>,
    send: Option<StoredChain>,
    recv: Option<StoredChain>,
    prev_send_n: u32,
    skipped: Vec<([u8; 16], u32, [u8; 32])>,
    pending_init: Option<StoredInit>,
    seen_chains: Vec<[u8; 16]>,
    sent_on_chain: u32,
    chain_started_at: i64,
    peer_key_fresh: bool,
    /// The unconfirmed step: (rk, kem_ct). Format 2 on.
    pending_step: Option<(Vec<u8>, Vec<u8>)>,
}

fn state_err(e: hqc::Error) -> CoreError {
    CoreError::State(e.to_string())
}

impl StoredSession {
    pub(crate) fn from_session(s: &SessionState) -> Self {
        let chain = |c: &Option<Chain>| c.as_ref().map(|c| StoredChain { ck: c.ck.0, n: c.n });
        Self {
            format: SESSION_FORMAT,
            root: s.root.0,
            rk_pk: s.rk.public.as_bytes().to_vec(),
            rk_sk: s.rk.secret.as_bytes().to_vec(),
            peer_rk: s.peer_rk.as_ref().map(|k| k.as_bytes().to_vec()),
            send: chain(&s.send),
            recv: chain(&s.recv),
            prev_send_n: s.prev_send_n,
            skipped: s.skipped.iter().map(|k| (k.chain, k.n, k.key.0)).collect(),
            pending_init: s.pending_init.as_ref().map(|i| StoredInit {
                ct_id: i.ct_id.as_bytes().to_vec(),
                ct_mt: i.ct_mt.as_bytes().to_vec(),
                mt_index: i.mt_index,
                one_time: i
                    .one_time
                    .as_ref()
                    .map(|(ct, id)| (ct.as_bytes().to_vec(), *id)),
                rk: i.rk.as_bytes().to_vec(),
                cid: i.cid,
            }),
            seen_chains: s.seen_chains.clone(),
            sent_on_chain: s.sent_on_chain,
            chain_started_at: s.chain_started_at,
            peer_key_fresh: s.peer_key_fresh,
            pending_step: s
                .pending_step
                .as_ref()
                .map(|p| (p.rk.as_bytes().to_vec(), p.kem_ct.as_bytes().to_vec())),
        }
    }

    /// Reads a session record of the current format.
    pub(crate) fn decode(slot: &str, plain: &[u8]) -> Result<Self, CoreError> {
        let (format, _) = postcard::take_from_bytes::<u16>(plain)
            .map_err(|e| CoreError::State(format!("{slot}: {e}")))?;
        match format {
            SESSION_FORMAT => decode(slot, plain),
            other => Err(CoreError::State(format!("{slot}: session format {other}"))),
        }
    }

    pub(crate) fn to_session(&self) -> Result<SessionState, CoreError> {
        if self.format != SESSION_FORMAT {
            return Err(CoreError::State(format!("session format {}", self.format)));
        }
        let chain = |c: &Option<StoredChain>| {
            c.as_ref().map(|c| Chain {
                ck: SymmetricKey(c.ck),
                n: c.n,
            })
        };
        let pending_init = match &self.pending_init {
            Some(i) => Some(InitHeader {
                ct_id: Ciphertext::from_bytes(&i.ct_id).map_err(state_err)?,
                ct_mt: Ciphertext::from_bytes(&i.ct_mt).map_err(state_err)?,
                mt_index: i.mt_index,
                one_time: match &i.one_time {
                    Some((ct, id)) => Some((Ciphertext::from_bytes(ct).map_err(state_err)?, *id)),
                    None => None,
                },
                rk: PublicKey::from_bytes(&i.rk).map_err(state_err)?,
                cid: i.cid,
            }),
            None => None,
        };
        Ok(SessionState {
            root: SymmetricKey(self.root),
            rk: KeyPair {
                public: PublicKey::from_bytes(&self.rk_pk).map_err(state_err)?,
                secret: SecretKey::from_bytes(&self.rk_sk).map_err(state_err)?,
            },
            peer_rk: self
                .peer_rk
                .as_deref()
                .map(PublicKey::from_bytes)
                .transpose()
                .map_err(state_err)?,
            send: chain(&self.send),
            recv: chain(&self.recv),
            prev_send_n: self.prev_send_n,
            skipped: self
                .skipped
                .iter()
                .map(|(chain, n, key)| SkippedKey {
                    chain: *chain,
                    n: *n,
                    key: Box::new(SymmetricKey(*key)),
                })
                .collect(),
            pending_init,
            seen_chains: self.seen_chains.clone(),
            sent_on_chain: self.sent_on_chain,
            chain_started_at: self.chain_started_at,
            peer_key_fresh: self.peer_key_fresh,
            pending_step: match &self.pending_step {
                Some((rk, ct)) => Some(PendingStep {
                    rk: PublicKey::from_bytes(rk).map_err(state_err)?,
                    kem_ct: Ciphertext::from_bytes(ct).map_err(state_err)?,
                }),
                None => None,
            },
        })
    }
}

impl Drop for StoredSession {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.root.zeroize();
        self.rk_sk.zeroize();
        for (_, _, k) in &mut self.skipped {
            k.zeroize();
        }
    }
}

impl Drop for StoredState {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.identity_sk.zeroize();
        self.data_key.zeroize();
    }
}

impl Drop for StoredSchedule {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.chain.zeroize();
        if let Some((_, c)) = &mut self.grace {
            c.zeroize();
        }
    }
}

impl Drop for StoredStateV1 {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.identity_sk.zeroize();
        self.data_key.zeroize();
    }
}

impl Drop for StoredPrekeysV1 {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.medium_sk.zeroize();
        for (_, sk) in &mut self.one_time {
            sk.zeroize();
        }
    }
}

impl Drop for StoredPrekeys {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for (_, sk) in &mut self.one_time {
            sk.zeroize();
        }
    }
}

impl Drop for StoredChain {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.ck.zeroize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::software::SoftwareVault;

    /// The format-2 record as clients before media wrote it.
    #[derive(Serialize)]
    struct WrittenV2 {
        format: u16,
        msg_id: String,
        outgoing: bool,
        text: String,
        at: i64,
        delivery: Option<u8>,
    }

    #[test]
    fn a_format_2_message_reads_as_text_and_writes_back_as_the_current_format() {
        let old = encode(&WrittenV2 {
            format: 2,
            msg_id: "m1".into(),
            outgoing: true,
            text: "from before media".into(),
            at: 42,
            delivery: Some(3),
        })
        .unwrap();
        let m = decode_message("slot", &old).unwrap();
        assert_eq!(m.format, MESSAGE_FORMAT);
        assert_eq!(
            (
                m.msg_id.as_str(),
                m.outgoing,
                m.text.as_str(),
                m.at,
                m.delivery
            ),
            ("m1", true, "from before media", 42, Some(3))
        );
        assert!(m.attachment.is_none() && m.group.is_none());
        let again = decode_message("slot", &encode(&m).unwrap()).unwrap();
        assert_eq!(again, m);
    }

    /// The format-3 record as clients before groups wrote it.
    #[derive(Serialize)]
    struct WrittenV3 {
        format: u16,
        msg_id: String,
        outgoing: bool,
        text: String,
        at: i64,
        delivery: Option<u8>,
        attachment: Option<StoredAttachment>,
    }

    #[test]
    fn a_format_3_message_keeps_its_attachment_and_is_one_to_one() {
        let attachment = || {
            Some(StoredAttachment::Unsupported {
                kind: 9,
                bytes: vec![1, 2, 3],
            })
        };
        let old = encode(&WrittenV3 {
            format: 3,
            msg_id: "m2".into(),
            outgoing: false,
            text: String::new(),
            at: 7,
            delivery: None,
            attachment: attachment(),
        })
        .unwrap();
        let m = decode_message("slot", &old).unwrap();
        assert_eq!(m.format, MESSAGE_FORMAT);
        assert_eq!((m.msg_id.as_str(), m.at), ("m2", 7));
        assert_eq!(m.attachment, attachment());
        assert_eq!(m.group, None, "nothing before groups is a group's");
        assert_eq!(decode_message("slot", &encode(&m).unwrap()).unwrap(), m);
        assert_eq!(m.attachment_view(), Some(Attachment::Unsupported));
        assert!(m.wire_body().is_err(), "never sent back out");
    }

    fn peer(byte: &str) -> PeerId {
        PeerId::parse(&byte.repeat(32)).unwrap()
    }

    #[test]
    fn a_group_message_keeps_who_wrote_it_and_their_count() {
        let (gid, writer) = (GroupId::from_bytes([7; 32]), peer("ab"));
        let m = StoredMessage::of_group(
            "m4".into(),
            false,
            &writer,
            GroupMessage::Text("hello all".into()),
            12,
            99,
            None,
        )
        .unwrap();
        let again = decode_message("slot", &encode(&m).unwrap()).unwrap();
        assert_eq!(again, m);
        assert_eq!(
            again.group,
            Some(GroupPart {
                sender: writer.to_string(),
                seq: 12,
                missed: 0,
                recipients: Vec::new(),
            })
        );

        let shown = again.group_view(&gid).unwrap();
        assert_eq!(shown.group, Some(gid.to_string()));
        assert_eq!(shown.peer, writer.to_string(), "the member who wrote it");
        assert_eq!(
            (shown.text.as_str(), shown.at, shown.outgoing),
            ("hello all", 99, false)
        );
    }

    #[test]
    fn a_one_to_one_message_is_no_group_message_and_the_reverse() {
        let (gid, friend) = (GroupId::from_bytes([7; 32]), peer("ab"));
        let direct =
            StoredMessage::of_body("m".into(), true, Body::Text("hi".into()), 1, Some(0)).unwrap();
        assert_eq!(direct.group_view(&gid), None);
        assert_eq!(direct.view(&friend).group, None);
        assert!(direct.wire_body().is_ok());

        let grouped = StoredMessage::of_group(
            "g".into(),
            true,
            &friend,
            GroupMessage::Text("hi".into()),
            1,
            1,
            Some(0),
        )
        .unwrap();
        assert!(
            grouped.wire_body().is_err(),
            "sealed per member in a group body, never as a one-to-one body"
        );
    }

    #[test]
    fn a_message_of_an_unknown_format_is_refused() {
        let future = encode(&WrittenV2 {
            format: 5,
            msg_id: "m3".into(),
            outgoing: false,
            text: "?".into(),
            at: 1,
            delivery: None,
        })
        .unwrap();
        assert!(decode_message("slot", &future).is_err());
    }

    #[test]
    fn an_open_body_is_never_kept() {
        assert!(StoredMessage::of_body("m".into(), false, Body::Open, 1, None).is_err());
    }

    #[test]
    fn a_group_body_is_kept_as_the_typed_bytes_it_came_as() {
        use hqchat_protocol::group::{GroupBody, GroupContent, GroupId};
        let group = || GroupBody {
            gid: GroupId::from_bytes([7; 32]),
            version: 1,
            roster_hash: [8; 32],
            seq: 3,
            content: GroupContent::Leave,
        };
        let wire = Body::Group(group()).encode().unwrap();
        let m = StoredMessage::of_body("m".into(), false, Body::Group(group()), 1, None).unwrap();
        assert_eq!(
            m.attachment,
            Some(StoredAttachment::Unsupported {
                kind: GROUP,
                bytes: wire[2..].to_vec(),
            })
        );
        assert_eq!(m.attachment_view(), Some(Attachment::Unsupported));
    }

    fn vault() -> SoftwareVault {
        let v = SoftwareVault::default();
        v.create().unwrap();
        v
    }

    #[test]
    fn device_sealing_round_trips_and_is_bound_to_its_slot() {
        let v = vault();
        let blob = seal_device(&v.device_public_key().unwrap(), "state", b"secret").unwrap();
        assert_eq!(
            open_device(&v, "state", &blob).unwrap().as_slice(),
            b"secret"
        );
        assert!(
            open_device(&v, "pending/1", &blob).is_err(),
            "moved to another slot"
        );
        let mut tampered = blob.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(open_device(&v, "state", &tampered).is_err());
    }

    #[test]
    fn sealing_needs_no_user_but_opening_does() {
        let v = vault();
        v.lock();
        let blob = seal_device(&v.device_public_key().unwrap(), "pending/1", b"frame").unwrap();
        assert!(matches!(
            open_device(&v, "pending/1", &blob),
            Err(CoreError::Vault(_))
        ));
        v.unlock();
        assert_eq!(
            open_device(&v, "pending/1", &blob).unwrap().as_slice(),
            b"frame"
        );
    }

    /// A vault that answers the ECDH but whose state secret is another's:
    /// what a quantum attacker who broke P-256 would have.
    struct EcdhOnly(SoftwareVault);

    impl KeyVault for EcdhOnly {
        fn create(&self) -> Result<crate::ports::Tier, crate::ports::VaultError> {
            self.0.create()
        }
        fn device_public_key(&self) -> Result<Vec<u8>, crate::ports::VaultError> {
            self.0.device_public_key()
        }
        fn agree(&self, e: Vec<u8>) -> Result<Vec<u8>, crate::ports::VaultError> {
            self.0.agree(e)
        }
        fn state_secret(&self) -> Result<Vec<u8>, crate::ports::VaultError> {
            Ok(vec![0; 32])
        }
        fn tier(&self) -> crate::ports::Tier {
            self.0.tier()
        }
    }

    #[test]
    fn state_needs_the_state_secret_as_well_as_the_device_key() {
        let v = vault();
        let blob = seal_state(&v, b"identity").unwrap();
        assert_eq!(open_state(&v, &blob).unwrap().as_slice(), b"identity");
        let key = v.export_key().unwrap();
        let ecdh_only = EcdhOnly(SoftwareVault::with_key(key));
        assert!(open_state(&ecdh_only, &blob).is_err());
        // Nor is a state sealed to the device key alone accepted.
        let weak = seal_device(&v.device_public_key().unwrap(), STATE, b"identity").unwrap();
        assert!(open_state(&v, &weak).is_err());
    }

    #[test]
    fn another_device_cannot_open_it() {
        let blob = seal_device(&vault().device_public_key().unwrap(), "state", b"secret").unwrap();
        assert!(open_device(&vault(), "state", &blob).is_err());
    }

    #[test]
    fn data_sealing_is_bound_to_its_slot() {
        let key = [9u8; 32];
        let blob = seal_data(&key, "msg/a", b"hello").unwrap();
        assert_eq!(
            open_data(&key, "msg/a", &blob).unwrap().as_slice(),
            b"hello"
        );
        assert!(open_data(&key, "msg/b", &blob).is_err());
        assert!(open_data(&[8u8; 32], "msg/a", &blob).is_err());
    }

    #[test]
    fn a_session_survives_storage() {
        let kem = hqchat_protocol::HqcKem;
        let bob = hqc::generate_keypair().unwrap();
        let medium = hqc::generate_keypair().unwrap();
        let bundle = hqchat_protocol::ratchet::PrekeyBundle {
            identity_pk: bob.public,
            medium_pk: medium.public,
            medium_index: 3,
            one_time: None,
        };
        let (mut s, _) = hqchat_protocol::ratchet::start_as_initiator(&kem, &bundle).unwrap();
        hqchat_protocol::ratchet::seal(&kem, &mut s, 2).unwrap();
        let bytes = encode(&StoredSession::from_session(&s)).unwrap();
        let back = decode::<StoredSession>("session/x", &bytes)
            .unwrap()
            .to_session()
            .unwrap();
        assert_eq!(back.root, s.root);
        assert_eq!(back.send.as_ref().unwrap().n, 1);
        assert_eq!(back.pending_init, s.pending_init);
        assert_eq!(back.rk.public, s.rk.public);
    }

    fn stepped_session() -> SessionState {
        let kem = hqchat_protocol::HqcKem;
        let bob = hqc::generate_keypair().unwrap();
        let medium = hqc::generate_keypair().unwrap();
        let init = hqchat_protocol::ratchet::start_as_initiator(
            &kem,
            &hqchat_protocol::ratchet::PrekeyBundle {
                identity_pk: bob.public.clone(),
                medium_pk: medium.public.clone(),
                medium_index: 3,
                one_time: None,
            },
        )
        .unwrap()
        .1;
        struct Secrets(KeyPair, KeyPair);
        impl hqchat_protocol::ratchet::PrekeySecrets for Secrets {
            fn identity_sk(&self) -> &SecretKey {
                &self.0.secret
            }
            fn medium_sk(&self, index: u32) -> Option<SecretKey> {
                (index == 3).then(|| self.1.secret.clone())
            }
            fn one_time_sk(&self, _: u32) -> Option<&SecretKey> {
                None
            }
        }
        let mut s =
            hqchat_protocol::ratchet::start_as_responder(&kem, &Secrets(bob, medium), &init, 1)
                .unwrap();
        // The responder's first send steps: a pending step to store.
        hqchat_protocol::ratchet::seal(&kem, &mut s, 2).unwrap();
        s
    }

    #[test]
    fn a_pending_step_survives_storage() {
        let s = stepped_session();
        assert!(s.pending_step.is_some());
        let bytes = encode(&StoredSession::from_session(&s)).unwrap();
        let back = StoredSession::decode("session/x", &bytes)
            .unwrap()
            .to_session()
            .unwrap();
        assert_eq!(back.pending_step, s.pending_step);
    }

    #[test]
    fn a_session_of_an_earlier_format_is_not_read() {
        let s = stepped_session();
        let mut bytes = encode(&StoredSession::from_session(&s)).unwrap();
        assert!(StoredSession::decode("session/x", &bytes).is_ok());
        // The format is the first field, a one-byte varint for small values.
        bytes[0] = 2;
        assert!(
            StoredSession::decode("session/x", &bytes).is_err(),
            "format 2"
        );
        assert!(
            StoredSession::decode("session/x", &[9]).is_err(),
            "unknown format"
        );
    }

    #[test]
    fn message_slots_sort_by_time() {
        let names = SlotNames::of(&[3; 32]);
        let peer = PeerId::parse(&"a".repeat(64)).unwrap();
        let early = names.message(&peer, 5, "z");
        let late = names.message(&peer, 40, "a");
        assert!(early < late);
        assert!(early.starts_with(&names.messages_prefix(&peer)));
    }

    #[test]
    fn the_messages_of_a_group_sit_under_one_tag_that_is_no_friends() {
        let names = SlotNames::of(&[3; 32]);
        let gid = GroupId::from_bytes([0xab; 32]);
        // A friend whose id has the same bytes as the group's: still apart.
        let friend = peer("ab");
        let prefix = names.messages_prefix(&gid);
        for (at, id) in [(5, "from-ana"), (6, "from-bo"), (7, "mine")] {
            assert!(names.message(&gid, at, id).starts_with(&prefix));
        }
        assert!(names.message(&gid, 5, "z") < names.message(&gid, 40, "a"));
        assert_ne!(prefix, names.messages_prefix(&friend));
        assert_ne!(
            prefix,
            names.messages_prefix(&GroupId::from_bytes([0xac; 32]))
        );
    }

    #[test]
    fn a_slot_name_does_not_say_whether_it_holds_a_friend_or_a_group() {
        let names = SlotNames::of(&[3; 32]);
        let shape = |slot: String| -> String {
            slot.chars()
                .map(|c| if c.is_ascii_hexdigit() { 'x' } else { c })
                .collect()
        };
        assert_eq!(
            shape(names.message(&GroupId::from_bytes([0xab; 32]), 7, "m")),
            shape(names.message(&peer("ab"), 7, "m"))
        );
    }

    /// The format-2 `state` as clients before groups wrote it.
    #[derive(Serialize)]
    struct StateV2 {
        format: u16,
        identity_pk: Vec<u8>,
        identity_sk: Vec<u8>,
        data_key: [u8; 32],
        schedule: StoredSchedule,
        prekeys: Option<StoredPrekeys>,
        peers: Vec<StoredPeer>,
        outbox: Vec<(String, String)>,
        sent: Vec<(String, i64)>,
    }

    fn schedule() -> StoredSchedule {
        StoredSchedule {
            epoch: 1_778_112_000,
            root: [1; 32],
            chain: [2; 32],
            index: 3,
            grace: Some((2, [4; 32])),
            published_until: 5,
        }
    }

    fn friend_row() -> StoredPeer {
        StoredPeer {
            id: "ab".repeat(32),
            username: Some("bo".into()),
            convo_id: Some("cd".repeat(32)),
            handshake_id: Some("ef".repeat(32)),
            pinned_record: None,
            unread: 2,
            read_until: 5,
            blocked_at: None,
            vanished_at: None,
            verified: true,
        }
    }

    #[test]
    fn a_format_2_state_opens_with_no_groups_and_a_one_to_one_outbox() {
        let old = encode(&StateV2 {
            format: 2,
            identity_pk: vec![1; 8],
            identity_sk: vec![2; 8],
            data_key: [3; 32],
            schedule: schedule(),
            prekeys: Some(StoredPrekeys {
                one_time: vec![(7, vec![9; 4])],
                next_id: 8,
            }),
            peers: vec![friend_row()],
            outbox: vec![("ab".repeat(32), "m1".into())],
            sent: vec![("carol".into(), 3)],
        })
        .unwrap();
        let state = decode_state(&old).unwrap();
        assert_eq!(state.format, FORMAT);
        assert_eq!(
            (&state.identity_pk, &state.identity_sk, state.data_key),
            (&vec![1; 8], &vec![2; 8], [3; 32])
        );
        assert_eq!(
            (state.schedule.index, state.schedule.grace),
            (3, Some((2, [4; 32])))
        );
        assert_eq!(state.prekeys.as_ref().map(|p| p.next_id), Some(8));
        assert_eq!(state.peers.len(), 1);
        assert_eq!(state.peers[0].username.as_deref(), Some("bo"));
        assert_eq!(
            state.outbox,
            vec![StoredOutgoing {
                peer: "ab".repeat(32),
                msg_id: "m1".into(),
                group: None
            }]
        );
        assert_eq!(state.sent, vec![("carol".to_string(), 3)]);
        assert!(state.groups.is_empty() && state.members.is_empty());

        let again = decode_state(&encode(&state).unwrap()).unwrap();
        assert_eq!(again.outbox, state.outbox);
        assert_eq!(again.format, FORMAT);
    }

    #[test]
    fn a_state_keeps_its_groups_their_rosters_and_mailboxes_and_who_is_no_friend() {
        let group = StoredGroup {
            id: [7; 32],
            roster: Some(StoredRoster {
                version: 4,
                admin: "ab".repeat(32),
                members: vec!["ab".repeat(32), "cd".repeat(32)],
                name: "Famille / Amis".into(),
                prev_hash: [6; 32],
            }),
            handed: None,
            invited_by: Some("ab".repeat(32)),
            mailboxes: vec![("cd".repeat(32), "12".repeat(32))],
            unread: 3,
            read_until: 40,
            left_at: None,
            server_version: 9,
            frozen: false,
            asked: vec![("ef".repeat(32), true)],
            owed: vec![("cd".repeat(32), 55)],
            left: vec![("cd".repeat(32), 4)],
            seq: 12,
            seen: vec![("ab".repeat(32), 30)],
        };
        let waiting = StoredGroup {
            id: [8; 32],
            roster: None,
            handed: None,
            invited_by: Some("ab".repeat(32)),
            mailboxes: Vec::new(),
            unread: 0,
            read_until: 0,
            left_at: Some(77),
            server_version: 0,
            frozen: true,
            asked: Vec::new(),
            owed: Vec::new(),
            left: Vec::new(),
            seq: 0,
            seen: Vec::new(),
        };
        let member = StoredMember {
            id: "cd".repeat(32),
            username: Some("cy".into()),
            pinned_record: Some(vec![5; 16]),
            verified: true,
        };
        let outgoing = StoredOutgoing {
            peer: "cd".repeat(32),
            msg_id: "g1".into(),
            group: Some([7; 32]),
        };
        let state = StoredState {
            format: FORMAT,
            identity_pk: vec![1; 8],
            identity_sk: vec![2; 8],
            data_key: [3; 32],
            schedule: schedule(),
            prekeys: None,
            peers: vec![friend_row()],
            outbox: vec![outgoing.clone()],
            sent: Vec::new(),
            groups: vec![group.clone(), waiting.clone()],
            members: vec![member.clone()],
            blocked: vec!["ef".repeat(32)],
        };
        let again = decode_state(&encode(&state).unwrap()).unwrap();
        assert_eq!(again.blocked, vec!["ef".repeat(32)]);
        assert_eq!(again.groups, vec![group, waiting]);
        assert_eq!(again.members, vec![member]);
        assert_eq!(again.outbox, vec![outgoing]);
    }

    #[test]
    fn a_state_of_a_format_this_version_does_not_know_is_refused() {
        for format in [0u16, 4, 9] {
            let mut bytes = encode(&format).unwrap().to_vec();
            bytes.extend_from_slice(&[0; 64]);
            assert!(decode_state(&bytes).is_err(), "format {format}");
        }
    }

    #[test]
    fn slot_names_carry_no_friend_group_or_message_id() {
        let names = SlotNames::of(&[3; 32]);
        let peer = PeerId::parse(&"ab".repeat(32)).unwrap();
        let gid = GroupId::from_bytes([0xab; 32]);
        for slot in [
            names.session(&peer),
            names.message(&peer, 7, "msg-1234"),
            names.message(&gid, 7, "msg-1234"),
        ] {
            assert!(!slot.contains("abab"), "{slot}");
            assert!(!slot.contains(&hex::encode("msg-1234")), "{slot}");
        }
        let other = SlotNames::of(&[4; 32]);
        assert_ne!(names.session(&peer), other.session(&peer), "keyed");
    }
}
