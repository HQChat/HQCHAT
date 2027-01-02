//! Files: sealed, uploaded, sent as a pointer; fetched, checked, deleted.
//!
//! - **Sending.** The file arrives already converted in the sandbox. It is
//!   sealed under a fresh secret and kept on this device as the sealed blob,
//!   and the message is stored before anything leaves, with a pointer whose
//!   blob id is still zero. The server then gives an upload slot (an id, a
//!   delete token and a signed PUT); once the PUT is through, the pointer
//!   gets its id and joins the outbox like any message. Files waiting for a
//!   slot or a PUT are listed in `uploads`, so a restart takes them up again.
//! - **Fetching.** A file is read from the media domain in the config, by
//!   its id alone: never from a URL a friend sent. The blob must have the
//!   length and hash the pointer states and open under its secret before it
//!   is kept; then the receiver deletes it from the server with the token,
//!   and wipes the token.
//! - **Opt-in.** Media from a friend is off until this user allows its type
//!   for that friend's id; a new id starts with nothing allowed. Before it,
//!   the message shows without its preview, and nothing is fetched, opened
//!   or decoded. After it, photos, pages, text and voice notes are fetched
//!   as they arrive, within a daily budget per friend; video waits for a tap.
//!   Each type has a size ceiling, tap or not. A vanished or blocked friend
//!   gets nothing fetched, kept or uploaded.
//! - **In a group.** One blob is uploaded and its pointer goes to each
//!   member. The pointer carries no delete token and nobody deletes the
//!   blob: the first member to fetch it would take it from the others. It
//!   lapses on the server's schedule. What is allowed is said of a person,
//!   friend or not, and holds in every chat they write in.
//! - **At rest.** A file is kept as its sealed blob, whose secret lives only
//!   in the message record (itself sealed with `data_key`), and opened again
//!   on every read. Forgetting a friend deletes their files with their
//!   messages.

use std::collections::{BTreeSet, HashMap};

use hqchat_protocol::OsEntropy;
use hqchat_protocol::PeerId;
use hqchat_protocol::evidence;
use hqchat_protocol::group::{GroupId, GroupMessage};
use hqchat_protocol::media::{self, BlobRef, MediaKind, MediaPointer, Sealer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::core::Core;
use crate::effect::{Action, Effect, Method};
use crate::http::{Answer, Pending};
use crate::persist::{self, Chat, ChatRef, StoredAttachment, StoredMessage};
use crate::ports::FileSource;
use crate::types::{CoreError, Delivery, MediaFailure, Message, Mode, OutgoingFile};

/// Bytes fetched on their own from one friend per day; past it a file waits
/// for a tap. A friend cannot make this device download gigabytes.
const AUTO_BUDGET_BYTES: u64 = 100 * 1024 * 1024;
const DAY_MS: i64 = 86_400_000;
/// About how much of a sealed blob is handed to the store at a time.
const RUN_BYTES: usize = 1024 * 1024;

/// A file held in memory, read as one from the disk is.
struct Held<'a>(&'a [u8]);

impl FileSource for Held<'_> {
    fn total(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        let (now, later) = self.0.split_at(buf.len().min(self.0.len()));
        for (slot, byte) in buf.iter_mut().zip(now) {
            *slot = *byte;
        }
        self.0 = later;
        Ok(now.len())
    }
}
/// Received messages looked at for files to fetch when a type is allowed.
const BACKLOG_ON_ALLOW: usize = 50;

/// The largest blob fetched for each kind, tap or not: well above what the
/// sender's conversion makes, far below what a hostile pointer could ask.
fn ceiling(kind: MediaKind) -> u64 {
    const MIB: u64 = 1024 * 1024;
    match kind {
        MediaKind::Image => 16 * MIB,
        MediaKind::Text => 4 * MIB,
        MediaKind::Audio => 16 * MIB,
        MediaKind::Document | MediaKind::Video => 64 * MIB,
    }
}

/// The kinds fetched as they arrive once allowed; video waits for a tap.
fn fetched_on_arrival(kind: MediaKind) -> bool {
    !matches!(kind, MediaKind::Video)
}

fn bit(kind: MediaKind) -> u8 {
    match kind {
        MediaKind::Image => 1,
        MediaKind::Video => 2,
        MediaKind::Audio => 4,
        MediaKind::Document => 8,
        MediaKind::Text => 16,
    }
}

const KINDS: [MediaKind; 5] = [
    MediaKind::Image,
    MediaKind::Video,
    MediaKind::Audio,
    MediaKind::Document,
    MediaKind::Text,
];

// The headers an upload slot may ask for: what the upload host checks and
// what the media domain serves back. Anything else in a slot is refused.
use hqchat_protocol::hide_files::UPLOAD_HEADERS;

/// The types allowed from one person, as `optin` keeps them.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct StoredOptIn {
    peer: String,
    kinds: u8,
}

/// A file still to upload, as `uploads` keeps it. `peer` is the friend's
/// id, or `g:` and the group's id for a file sent to a group.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct StoredUpload {
    peer: String,
    msg_id: String,
}

const GROUP_UPLOAD: &str = "g:";

fn stored_chat(chat: &Chat) -> String {
    match chat {
        Chat::Peer(peer) => peer.to_string(),
        Chat::Group(gid) => format!("{GROUP_UPLOAD}{gid}"),
    }
}

fn chat_of(stored: &str) -> Option<Chat> {
    match stored.strip_prefix(GROUP_UPLOAD) {
        Some(gid) => crate::roster::group_id(gid).map(Chat::Group),
        None => PeerId::parse(stored).ok().map(Chat::Peer),
    }
}

/// What an upload in progress waits for.
#[derive(Debug)]
enum Stage {
    /// The server's answer to `/media/upload`.
    Slot,
    /// The answer to the PUT: then the pointer gets this id and token.
    Put {
        job: u64,
        blob_id: [u8; 32],
        delete_token: Zeroizing<[u8; 32]>,
    },
}

/// Where the sealed files of reports under way are kept in the store.
const REPORT_FILES: &str = "report/";

/// A report whose file is on its way to the storage: what the report says,
/// who to block once it is filed, and the sealed file as the store keeps it.
#[derive(Debug)]
pub(crate) struct Filing {
    body: serde_json::Map<String, Value>,
    block: Option<PeerId>,
    /// The store's key of the sealed file.
    key: String,
    len: u64,
    hash: [u8; 32],
    /// The command that reported (`Core::ask`).
    ask: u64,
}

/// Files on the move. Holds ids, and the reports whose file is on its way:
/// secrets stay in the store.
#[derive(Default, Debug)]
pub(crate) struct Media {
    /// Files still to upload, in order; read from the store on first use.
    uploads: Vec<(Chat, String)>,
    loaded: bool,
    /// Uploads in progress, by message id.
    active: HashMap<String, Stage>,
    /// Uploads that failed on this link: tried again on the next link, an
    /// unlock or the user's retry, not on every send.
    failed: BTreeSet<String>,
    /// Downloads in progress: job → (chat, message).
    downloads: HashMap<u64, (Chat, String)>,
    /// Upload jobs: job → message id.
    puts: HashMap<u64, String>,
    /// Reports whose file is going up: job → the report and its blob's id.
    filings: HashMap<u64, (Filing, [u8; 32])>,
    /// The store's keys of the files of reports under way.
    filing: BTreeSet<String>,
    next_job: u64,
    /// Types allowed per person, as bits; read at the unlock.
    allowed: HashMap<PeerId, u8>,
    /// Bytes fetched on arrival per person today: (day, bytes).
    spent: HashMap<PeerId, (i64, u64)>,
}

fn protocol(e: hqchat_protocol::Error) -> CoreError {
    CoreError::Protocol(e.to_string())
}

/// 32 bytes from 64 hex digits.
fn hex32(s: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    hex::decode_to_slice(s, &mut out).ok()?;
    Some(out)
}

/// The PUT a slot describes, checked against the blob it is for: an
/// `https://` URL, only known headers, and the exact length and hash.
fn upload_of(
    slot: &Value,
    blob_len: u64,
    hash: &[u8; 32],
) -> Option<(String, Vec<(String, String)>)> {
    if slot.get("method").and_then(Value::as_str) != Some("PUT") {
        return None;
    }
    let url = slot.get("url").and_then(Value::as_str)?;
    if !url.starts_with("https://") {
        return None;
    }
    let mut headers = Vec::new();
    for (name, value) in slot.get("headers").and_then(Value::as_object)? {
        let name = name.to_ascii_lowercase();
        if !UPLOAD_HEADERS.contains(&name.as_str()) {
            return None;
        }
        headers.push((name, value.as_str()?.to_owned()));
    }
    let header = |n: &str| {
        headers
            .iter()
            .find(|(k, _)| k == n)
            .map(|(_, v)| v.as_str())
    };
    if header("content-length") != Some(blob_len.to_string().as_str())
        || header("x-amz-content-sha256") != Some(hex::encode(hash).as_str())
    {
        return None;
    }
    Some((url.to_owned(), headers))
}

/// Who wrote `m` in `chat`: the friend, or in a group the member its record
/// names (this user for one they sent).
fn author(chat: ChatRef<'_>, m: &StoredMessage) -> Option<PeerId> {
    match chat {
        ChatRef::Peer(peer) => Some(peer.clone()),
        ChatRef::Group(_) => m
            .group
            .as_ref()
            .and_then(|part| PeerId::parse(&part.sender).ok()),
    }
}

/// How an effect names a file's chat: the friend; in a group, the member who
/// sent it and the group.
fn named(chat: ChatRef<'_>, m: Option<&StoredMessage>) -> (String, Option<String>) {
    match chat {
        ChatRef::Peer(peer) => (peer.to_string(), None),
        ChatRef::Group(gid) => (
            m.and_then(|m| m.group.as_ref())
                .map(|part| part.sender.clone())
                .unwrap_or_default(),
            Some(gid.to_string()),
        ),
    }
}

impl Core {
    fn media_slot(&self, chat: ChatRef<'_>, msg_id: &str) -> Result<String, CoreError> {
        self.names
            .as_ref()
            .map(|n| n.media(chat, msg_id))
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    /// The message `msg_id` of `chat` and its slot.
    fn media_message(
        &self,
        chat: ChatRef<'_>,
        msg_id: &str,
    ) -> Result<(String, StoredMessage), CoreError> {
        let missing = || CoreError::State("no such message".into());
        let slot = self.message_slot_of(chat, msg_id).ok_or_else(missing)?;
        let m = self.get_message(&slot)?.ok_or_else(missing)?;
        Ok((slot, m))
    }

    fn next_media_job(&mut self) -> u64 {
        self.media.next_job = self.media.next_job.wrapping_add(1);
        self.media.next_job
    }

    // ── The upload list ────────────────────────────────────────────────────

    fn load_uploads(&mut self) -> Result<(), CoreError> {
        if self.media.loaded {
            return Ok(());
        }
        let u = self.unlocked()?;
        let stored: Vec<StoredUpload> =
            persist::get_data(self.store.as_ref(), &u.data_key, persist::UPLOADS)?
                .unwrap_or_default();
        self.media.uploads = stored
            .into_iter()
            .filter_map(|s| Some((chat_of(&s.peer)?, s.msg_id)))
            .collect();
        self.media.loaded = true;
        Ok(())
    }

    fn save_uploads(&self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        let stored: Vec<StoredUpload> = self
            .media
            .uploads
            .iter()
            .map(|(chat, m)| StoredUpload {
                peer: stored_chat(chat),
                msg_id: m.clone(),
            })
            .collect();
        persist::put_data(self.store.as_ref(), &u.data_key, persist::UPLOADS, &stored)
    }

    /// Takes `msg_id` off the upload list.
    fn drop_upload(&mut self, msg_id: &str) {
        self.media.active.remove(msg_id);
        self.media.failed.remove(msg_id);
        let before = self.media.uploads.len();
        self.media.uploads.retain(|(_, m)| m != msg_id);
        if self.media.uploads.len() != before
            && let Err(e) = self.save_uploads()
        {
            self.storage_failed("uploads", &e);
        }
    }

    // ── Opt-in ─────────────────────────────────────────────────────────────

    /// Reads the opt-ins and the uploads at the unlock; a failure is told,
    /// and media stays off rather than the unlock failing.
    pub fn load_media_or_warn(&mut self) {
        if let Err(e) = self.load_media() {
            self.storage_failed("media state", &e);
        }
    }

    /// Reads what the store keeps about files: the opt-ins and the uploads.
    pub fn load_media(&mut self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        let stored: Vec<StoredOptIn> =
            persist::get_data(self.store.as_ref(), &u.data_key, persist::OPT_IN)?
                .unwrap_or_default();
        self.media.allowed = stored
            .into_iter()
            .filter_map(|s| Some((PeerId::parse(&s.peer).ok()?, s.kinds)))
            .filter(|(_, k)| *k != 0)
            .collect();
        self.media.loaded = false;
        self.load_uploads()
    }

    fn save_opt_in(&self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        let mut stored: Vec<StoredOptIn> = self
            .media
            .allowed
            .iter()
            .filter(|(_, k)| **k != 0)
            .map(|(p, k)| StoredOptIn {
                peer: p.to_string(),
                kinds: *k,
            })
            .collect();
        stored.sort_by(|a, b| a.peer.cmp(&b.peer));
        persist::put_data(self.store.as_ref(), &u.data_key, persist::OPT_IN, &stored)
    }

    fn allows(&self, peer: &PeerId, kind: MediaKind) -> bool {
        self.media
            .allowed
            .get(peer)
            .is_some_and(|k| k & bit(kind) != 0)
    }

    /// The types allowed from `peer`.
    pub fn allowed_kinds(&self, peer: &PeerId) -> Vec<MediaKind> {
        KINDS
            .into_iter()
            .filter(|k| self.allows(peer, *k))
            .collect()
    }

    /// Whether a file in `m` may be opened and decoded: always this user's
    /// own, someone else's only once its type is allowed from them. It is
    /// said of a person, and holds in every chat they write in.
    fn may_open(&self, chat: ChatRef<'_>, m: &StoredMessage, kind: MediaKind) -> bool {
        m.outgoing || author(chat, m).is_some_and(|from| self.allows(&from, kind))
    }

    /// Whether it may also be fetched: not from a vanished or blocked friend,
    /// whose pending pointers are dropped, and in a group not from a member
    /// this user blocked.
    fn may_take(&self, chat: ChatRef<'_>, m: &StoredMessage, kind: MediaKind) -> bool {
        self.may_open(chat, m, kind)
            && match chat {
                ChatRef::Peer(peer) => self.peers.get(peer).is_some_and(|p| !p.is_read_only()),
                ChatRef::Group(gid) => {
                    self.groups.contains_key(gid)
                        && (m.outgoing || author(chat, m).is_some_and(|from| !self.shut_out(&from)))
                }
            }
    }

    /// A message as the UI shows it: a friend's file whose type is not
    /// allowed shows without its preview, which is untrusted until decoded.
    pub fn view_of(&self, peer: &PeerId, m: &StoredMessage) -> Message {
        let mut view = m.view(peer);
        if let (Some(crate::types::Attachment::Media(summary)), Some(pointer)) =
            (view.attachment.as_mut(), m.pointer())
            && !self.may_open(peer.into(), m, pointer.kind)
        {
            summary.preview.clear();
        }
        view
    }

    /// A message of a group as the UI shows it, under the same rule: a
    /// member's file shows without its preview until its type is allowed
    /// from that member.
    pub fn group_view_of(&self, gid: &GroupId, m: &StoredMessage) -> Option<Message> {
        let mut view = m.group_view(gid)?;
        if let Some(crate::types::Attachment::Media(summary)) = view.attachment.as_mut()
            && !m
                .pointer()
                .is_some_and(|pointer| self.may_open(gid.into(), m, pointer.kind))
        {
            summary.preview.clear();
        }
        Some(view)
    }

    /// Allows or revokes one type of media from `peer`, a friend or a member
    /// of a group this user is in. Allowing fetches what recently arrived of
    /// that type from them, in their chat and in each group, within the
    /// budget.
    pub fn set_media_allowed(
        &mut self,
        peer: &PeerId,
        kind: MediaKind,
        allowed: bool,
        now: i64,
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        let friend = self.peers.contains_key(peer);
        if !friend && !self.members.contains_key(peer) {
            return Err(CoreError::NotAFriend);
        }
        let kinds = self.media.allowed.entry(peer.clone()).or_insert(0);
        if allowed {
            *kinds |= bit(kind);
        } else {
            *kinds &= !bit(kind);
        }
        self.save_opt_in()?;
        self.emit(Effect::FriendsChanged);
        let shared: Vec<GroupId> = self
            .groups
            .values()
            .filter(|g| g.reaches(peer))
            .map(|g| g.id)
            .collect();
        if !shared.is_empty() {
            self.emit(Effect::GroupsChanged);
        }
        if !allowed {
            return Ok(());
        }
        let mut chats: Vec<Chat> = shared.into_iter().map(Chat::Group).collect();
        if friend {
            chats.push(Chat::Peer(peer.clone()));
        }
        for chat in chats {
            let chat = chat.as_ref();
            let slots = self.message_slots(chat);
            for slot in slots.iter().rev().take(BACKLOG_ON_ALLOW) {
                if let Ok(Some(m)) = self.get_message(slot)
                    && !m.outgoing
                    && m.pointer().is_some_and(|p| p.kind == kind)
                    && author(chat, &m).as_ref() == Some(peer)
                {
                    self.auto_fetch(chat, &m, now);
                }
            }
        }
        Ok(())
    }

    /// Fetches a file that just arrived, if its type is allowed, it is not a
    /// video, it is under its ceiling and its sender's budget for today
    /// holds.
    pub(crate) fn auto_fetch(&mut self, chat: ChatRef<'_>, m: &StoredMessage, now: i64) {
        let (Some(pointer), Some(from)) = (m.pointer(), author(chat, m)) else {
            return;
        };
        let size = pointer.blob.blob_len;
        if m.outgoing
            || !fetched_on_arrival(pointer.kind)
            || !self.may_take(chat, m, pointer.kind)
            || size > ceiling(pointer.kind)
            || self.has_media(chat, &m.msg_id)
        {
            return;
        }
        let day = now.div_euclid(DAY_MS);
        let spent = match self.media.spent.get(&from) {
            Some((d, bytes)) if *d == day => *bytes,
            _ => 0,
        };
        let Some(total) = spent.checked_add(size).filter(|t| *t <= AUTO_BUDGET_BYTES) else {
            return;
        };
        if self.fetch_media(chat, &m.msg_id).is_ok() {
            self.media.spent.insert(from, (day, total));
        }
    }

    fn has_media(&self, chat: ChatRef<'_>, msg_id: &str) -> bool {
        self.media_slot(chat, msg_id)
            .is_ok_and(|slot| self.store.get(slot).is_some())
    }

    /// Forgets every file of `chat`: the blobs kept here, the downloads
    /// under way and the uploads.
    fn forget_files(&mut self, chat: ChatRef<'_>) {
        if let Some(prefix) = self.names.as_ref().map(|n| n.media_prefix(chat)) {
            for slot in self.store.list(prefix) {
                self.store.delete(slot);
            }
        }
        self.media.downloads.retain(|_, (c, _)| c.as_ref() != chat);
        let gone: Vec<String> = self
            .media
            .uploads
            .iter()
            .filter(|(c, _)| c.as_ref() == chat)
            .map(|(_, m)| m.clone())
            .collect();
        for msg_id in gone {
            self.drop_upload(&msg_id);
        }
        self.media
            .puts
            .retain(|_, m| self.media.active.contains_key(m));
    }

    /// Forgets every file with `peer`, and what was allowed from them.
    pub fn forget_media(&mut self, peer: &PeerId) {
        self.forget_files(peer.into());
        self.media.spent.remove(peer);
        if self.media.allowed.remove(peer).is_some()
            && let Err(e) = self.save_opt_in()
        {
            self.storage_failed("opt-in", &e);
        }
    }

    /// Forgets every file of a group.
    pub(crate) fn forget_group_media(&mut self, gid: &GroupId) {
        self.forget_files(gid.into());
    }

    // ── Sending ────────────────────────────────────────────────────────────

    /// Seals the file `source` gives and keeps the blob: the pointer, still
    /// without its blob id, and where the blob sits. The file is read and
    /// sealed a segment at a time and the blob written in runs of
    /// [`RUN_BYTES`], so neither is held whole; `file.content` is not read.
    fn seal_file(
        &mut self,
        chat: ChatRef<'_>,
        msg_id: &str,
        file: OutgoingFile,
        source: &mut dyn FileSource,
    ) -> Result<(Vec<u8>, String), CoreError> {
        let mut sealed = Vec::new();
        let (secret, sealer) =
            Sealer::fresh(source.total(), &mut OsEntropy, &mut sealed).map_err(protocol)?;
        let mut pointer = MediaPointer {
            kind: file.kind,
            blob_id: [0; 32],
            secret,
            blob: BlobRef {
                hash: [0; 32],
                blob_len: sealer.blob_len(),
                segments: sealer.segments(),
            },
            delete_token: Zeroizing::new([0; 32]),
            width: file.width,
            height: file.height,
            duration_ms: file.duration_ms,
            preview: file.preview,
            name: file.name,
        };
        // Refuses a preview, name or size out of bounds before anything is
        // read or kept.
        pointer.encode().map_err(protocol)?;
        let blob_slot = self.media_slot(chat, msg_id)?;
        match self.seal_into(&blob_slot, sealer, sealed, source) {
            Ok(blob) => {
                pointer.blob = blob;
                Ok((pointer.encode().map_err(protocol)?, blob_slot))
            }
            Err(e) => {
                // Nothing of a blob that is not whole stays.
                self.store.delete(blob_slot);
                Err(e)
            }
        }
    }

    /// Reads `source` to its end through `sealer` and appends what is
    /// sealed to the store under `slot`.
    fn seal_into(
        &self,
        slot: &str,
        mut sealer: Sealer,
        mut sealed: Vec<u8>,
        source: &mut dyn FileSource,
    ) -> Result<BlobRef, CoreError> {
        let mut piece = Zeroizing::new(vec![0u8; media::SEGMENT_BYTES]);
        loop {
            let read = source
                .read(&mut piece)
                .map_err(|e| CoreError::State(format!("the file could not be read: {e}")))?;
            // A count past the buffer is no read at all: the file then ends
            // short of its length, which the sealer refuses.
            let Some(bytes) = piece.get(..read).filter(|bytes| !bytes.is_empty()) else {
                break;
            };
            sealer.push(bytes, &mut sealed).map_err(protocol)?;
            if sealed.len() >= RUN_BYTES {
                self.store
                    .append(slot.to_owned(), std::mem::take(&mut sealed))?;
            }
        }
        let blob = sealer.finish(&mut sealed).map_err(protocol)?;
        self.store.append(slot.to_owned(), sealed)?;
        Ok(blob)
    }

    /// Stores the message of a sealed file and lists it for upload. A write
    /// that fails part way undoes the ones before it: no blob without its
    /// message, and no message left "sending" that is not on the saved
    /// upload list, which nothing would ever upload.
    fn keep_file(
        &mut self,
        chat: ChatRef<'_>,
        record: &StoredMessage,
        blob_slot: String,
        upload: bool,
    ) -> Result<(), CoreError> {
        if let Err(e) = self.put_message(chat, record) {
            self.store.delete(blob_slot);
            return Err(e);
        }
        if !upload {
            return Ok(());
        }
        self.media
            .uploads
            .push((chat.to_chat(), record.msg_id.clone()));
        if let Err(e) = self.save_uploads() {
            self.media.uploads.pop();
            if let Some(names) = self.names.as_ref() {
                self.delete_message(chat, names.message(chat, record.at, &record.msg_id));
            }
            self.store.delete(blob_slot);
            return Err(e);
        }
        Ok(())
    }

    /// Seals `file`, keeps the blob, stores the message and starts the upload.
    pub fn send_file(
        &mut self,
        peer: &PeerId,
        mut file: OutgoingFile,
        now: i64,
    ) -> Result<(), CoreError> {
        let content = std::mem::take(&mut file.content);
        self.send_file_from(peer, file, &mut Held(&content), now)
    }

    /// As `send_file`, for a file read from `source`: what `file` says of
    /// it is sent, and its `content` is not read.
    pub fn send_file_from(
        &mut self,
        peer: &PeerId,
        file: OutgoingFile,
        source: &mut dyn FileSource,
        now: i64,
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        if !self
            .peers
            .get(peer)
            .is_some_and(|p| p.convo.is_some() && !p.is_read_only())
        {
            return Err(CoreError::NotAFriend);
        }
        self.load_uploads()?;
        let msg_id = crate::convo::new_msg_id()?;
        let (bytes, blob_slot) = self.seal_file(peer.into(), &msg_id, file, source)?;
        let record = StoredMessage {
            format: persist::MESSAGE_FORMAT,
            msg_id: msg_id.clone(),
            outgoing: true,
            text: String::new(),
            at: self.stamp(now),
            delivery: Some(persist::delivery_byte(Delivery::Sending)),
            attachment: Some(StoredAttachment::Unsent(bytes)),
            group: None,
        };
        self.keep_file(peer.into(), &record, blob_slot, true)?;
        self.emit(Effect::MessageAdded(record.view(peer)));
        self.start_upload(peer.into(), &msg_id);
        Ok(())
    }

    /// Sends `file` to a group: sealed and uploaded once, then its pointer
    /// goes to each member as a message of the group does. With nobody else
    /// in the group it stays on this device.
    pub fn send_group_file(
        &mut self,
        gid: &GroupId,
        mut file: OutgoingFile,
        now: i64,
    ) -> Result<(), CoreError> {
        let content = std::mem::take(&mut file.content);
        self.send_group_file_from(gid, file, &mut Held(&content), now)
    }

    /// As `send_group_file`, for a file read from `source`.
    pub fn send_group_file_from(
        &mut self,
        gid: &GroupId,
        file: OutgoingFile,
        source: &mut dyn FileSource,
        now: i64,
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        let me = self.me.clone().ok_or(CoreError::NoIdentity)?;
        let to = self
            .group_recipients(gid)
            .ok_or_else(|| CoreError::State("not a group this user is in".into()))?;
        self.load_uploads()?;
        let msg_id = crate::convo::new_msg_id()?;
        let (bytes, blob_slot) = self.seal_file(gid.into(), &msg_id, file, source)?;
        let sending = persist::delivery_byte(Delivery::Sending);
        // Its place in this user's count is given when it goes, not now:
        // words written while it uploads go before it.
        let mut record = StoredMessage::of_group(
            msg_id.clone(),
            true,
            &me,
            GroupMessage::Text(String::new()),
            0,
            self.stamp(now),
            Some(sending),
        )?;
        record.attachment = Some(StoredAttachment::Unsent(bytes));
        if let Some(part) = record.group.as_mut() {
            part.recipients = to.iter().map(|m| (m.to_string(), sending)).collect();
        }
        record.fold_recipients();
        self.keep_file(gid.into(), &record, blob_slot, !to.is_empty())?;
        if let Some(view) = self.group_view_of(gid, &record) {
            self.emit(Effect::MessageAdded(view));
        }
        self.start_upload(gid.into(), &msg_id);
        Ok(())
    }

    /// Starts every upload on the list that is not under way and did not fail
    /// on this link. Needs a session with the server.
    pub fn pump_uploads(&mut self) {
        if self.unlocked.is_none() || self.auth.token.is_none() {
            return;
        }
        if let Err(e) = self.load_uploads() {
            self.storage_failed("uploads", &e);
            return;
        }
        let waiting: Vec<(Chat, String)> = self
            .media
            .uploads
            .iter()
            .filter(|(_, m)| !self.media.active.contains_key(m) && !self.media.failed.contains(m))
            .cloned()
            .collect();
        for (chat, msg_id) in waiting {
            self.start_upload(chat.as_ref(), &msg_id);
        }
    }

    /// A new link or an unlock: uploads that failed before are tried again.
    /// Each shows as going out again: a status leaves Failed only through
    /// Sending, and one left at Failed would stay there once the file is
    /// with the friend.
    pub fn retry_uploads(&mut self) {
        let failed = std::mem::take(&mut self.media.failed);
        if self.unlocked.is_some() && self.load_uploads().is_ok() {
            let again: Vec<(Chat, String)> = self
                .media
                .uploads
                .iter()
                .filter(|(_, m)| failed.contains(m))
                .cloned()
                .collect();
            for (chat, msg_id) in again {
                self.set_file_status(chat.as_ref(), &msg_id, Delivery::Sending);
            }
        }
        self.pump_uploads();
    }

    /// Whether `msg_id` is a file still to upload; if so, starts it again.
    pub(crate) fn retry_upload(&mut self, chat: ChatRef<'_>, msg_id: &str) -> bool {
        if self.load_uploads().is_err() || !self.media.uploads.iter().any(|(_, m)| m == msg_id) {
            return false;
        }
        self.media.failed.remove(msg_id);
        self.set_file_status(chat, msg_id, Delivery::Sending);
        self.start_upload(chat, msg_id);
        true
    }

    /// How far a file still uploading got: the message's status with a
    /// friend, every member's copy in a group.
    fn set_file_status(&mut self, chat: ChatRef<'_>, msg_id: &str, status: Delivery) {
        match chat {
            ChatRef::Peer(peer) => self.set_status(peer, msg_id, status),
            ChatRef::Group(gid) => self.set_group_copies(gid, msg_id, status),
        }
    }

    /// Whether a file may still go to `chat`: not to a vanished or blocked
    /// friend, not to a group this user left or was removed from.
    fn takes_files(&self, chat: ChatRef<'_>) -> bool {
        match chat {
            ChatRef::Peer(peer) => self.peers.get(peer).is_some_and(|p| !p.is_read_only()),
            ChatRef::Group(gid) => self.group_recipients(gid).is_some(),
        }
    }

    /// Asks the server for a slot for the blob of `msg_id`.
    fn start_upload(&mut self, chat: ChatRef<'_>, msg_id: &str) {
        if self.auth.token.is_none() || self.media.active.contains_key(msg_id) {
            return;
        }
        if !self.media.uploads.iter().any(|(_, m)| m == msg_id) {
            return;
        }
        if !self.takes_files(chat) {
            self.drop_upload(msg_id);
            return self.set_file_status(chat, msg_id, Delivery::Failed);
        }
        let Some(blob) = self
            .media_message(chat, msg_id)
            .ok()
            .and_then(|(_, m)| m.pointer())
            .map(|p| p.blob)
        else {
            return self.drop_upload(msg_id);
        };
        self.media.active.insert(msg_id.to_owned(), Stage::Slot);
        self.request(
            Method::Post,
            "/media/upload",
            Some(json!({ "size": blob.blob_len, "sha256": hex::encode(blob.hash) })),
            true,
            Pending::MediaSlot {
                chat: chat.to_chat(),
                msg_id: msg_id.to_owned(),
            },
        );
    }

    /// An upload could not go on. A refusal of the file itself ends it; any
    /// other failure leaves it on the list for the next link or a retry.
    fn upload_failed(&mut self, chat: ChatRef<'_>, msg_id: &str, lasting: bool) {
        self.media.active.remove(msg_id);
        if lasting {
            self.drop_upload(msg_id);
        } else {
            self.media.failed.insert(msg_id.to_owned());
        }
        self.set_file_status(chat, msg_id, Delivery::Failed);
    }

    pub(crate) fn on_media_slot(&mut self, chat: Chat, msg_id: String, a: Answer) {
        let chat = chat.as_ref();
        if !matches!(self.media.active.get(&msg_id), Some(Stage::Slot)) {
            return;
        }
        if !a.ok() {
            // 400 and 413 refuse this file for good; a quota, a lapsed
            // session or an outage pass.
            let lasting = matches!(a.status, 400 | 413);
            return self.upload_failed(chat, &msg_id, lasting);
        }
        let blob = match self.media_message(chat, &msg_id) {
            Ok((_, m)) => m.pointer().map(|p| p.blob),
            Err(_) => None,
        };
        let parsed = blob.and_then(|blob| {
            let blob_id = hex32(a.str("blobId")?)?;
            let token = Zeroizing::new(hex32(a.str("deleteToken")?)?);
            let (url, headers) = upload_of(a.body.get("upload")?, blob.blob_len, &blob.hash)?;
            Some((blob_id, token, url, headers))
        });
        // The blob must be there to send. Asked of the store's listing: a
        // read would bring the whole blob into memory.
        let key = self
            .media_slot(chat, &msg_id)
            .ok()
            .filter(|slot| self.store.list(slot.clone()).contains(slot));
        let (Some((blob_id, delete_token, url, headers)), Some(key)) = (parsed, key) else {
            return self.upload_failed(chat, &msg_id, false);
        };
        let job = self.next_media_job();
        self.media.puts.insert(job, msg_id.clone());
        self.media.active.insert(
            msg_id.clone(),
            Stage::Put {
                job,
                blob_id,
                delete_token,
            },
        );
        if self.config.mode == Mode::Hide {
            // Nothing leaves the carrier: the gateway makes the PUT, of
            // bytes the session carries, so here the blob is read whole.
            let body = self.store.get(key).unwrap_or_default();
            return self.hide_upload(job, &url, &headers, body);
        }
        self.emit(Effect::Upload {
            job,
            url,
            headers,
            key,
            msg_id: Some(msg_id),
        });
    }

    /// Files a report that hands in a file. The sealed file goes to the
    /// storage as an upload of this account, and the report then names it:
    /// no request carries the file itself to the API.
    pub(crate) fn file_report(
        &mut self,
        body: serde_json::Map<String, Value>,
        block: Option<PeerId>,
        sealed: Vec<u8>,
    ) -> Result<(), CoreError> {
        // What a report that never ended left behind.
        for left in self.store.list(REPORT_FILES.to_owned()) {
            if !self.media.filing.contains(&left) {
                self.store.delete(left);
            }
        }
        let hash: [u8; 32] = Sha256::digest(&sealed).into();
        let len = u64::try_from(sealed.len()).unwrap_or(u64::MAX);
        let key = format!("{REPORT_FILES}{}", hex::encode(hash));
        self.store.put(key.clone(), sealed)?;
        self.media.filing.insert(key.clone());
        self.request(
            Method::Post,
            "/media/upload",
            Some(json!({ "size": len, "sha256": hex::encode(hash) })),
            true,
            Pending::ReportSlot(Box::new(Filing {
                body,
                block,
                key,
                len,
                hash,
                ask: self.ask,
            })),
        );
        Ok(())
    }

    /// The slot for a report's file: the file goes up, by the shell or, in
    /// hide mode, inside the carrier.
    pub(crate) fn on_report_slot(&mut self, filing: Filing, a: Answer) {
        if !a.ok() {
            self.end_filing(&filing.key);
            return self.fail(Action::Report, &a);
        }
        let slot = a.str("blobId").and_then(hex32).zip(
            a.body
                .get("upload")
                .and_then(|slot| upload_of(slot, filing.len, &filing.hash)),
        );
        // The sealed file must be there to send.
        let kept = self.store.list(filing.key.clone()).contains(&filing.key);
        let (Some((blob_id, (url, headers))), true) = (slot, kept) else {
            self.end_filing(&filing.key);
            return self.report_not_filed(0);
        };
        let job = self.next_media_job();
        let key = filing.key.clone();
        self.media.filings.insert(job, (filing, blob_id));
        if self.config.mode == Mode::Hide {
            let body = self.store.get(key).unwrap_or_default();
            return self.hide_upload(job, &url, &headers, body);
        }
        self.emit(Effect::Upload {
            job,
            url,
            headers,
            key,
            msg_id: None,
        });
    }

    /// A report's file is in the storage, or could not be put there: the
    /// report goes out naming it, or fails.
    fn on_report_uploaded(&mut self, filing: Filing, blob_id: [u8; 32], status: u16) {
        self.end_filing(&filing.key);
        if !(200..300).contains(&status) {
            return self.report_not_filed(status);
        }
        let mut body = filing.body;
        body.insert("evidenceBlob".into(), json!(hex::encode(blob_id)));
        self.request(
            Method::Post,
            "/report",
            Some(Value::Object(body)),
            true,
            Pending::Report {
                block: filing.block,
            },
        );
    }

    /// The sealed file of a report is kept only while it goes up.
    fn end_filing(&mut self, key: &str) {
        self.media.filing.remove(key);
        self.store.delete(key.to_owned());
    }

    fn report_not_filed(&mut self, status: u16) {
        self.emit(Effect::ActionFailed {
            action: Action::Report,
            status,
            code: String::new(),
            ask: self.ask,
        });
    }

    /// The PUT is through: the pointer gets its id and goes out.
    pub fn on_uploaded(&mut self, job: u64, status: u16, now: i64) {
        if let Some((filing, blob_id)) = self.media.filings.remove(&job) {
            // The file went up for the command that reported.
            self.ask = filing.ask;
            return self.on_report_uploaded(filing, blob_id, status);
        }
        let Some(msg_id) = self.media.puts.remove(&job) else {
            return;
        };
        // Locked meanwhile: nothing can be written; the next unlock uploads
        // again under a new slot.
        if self.unlocked.is_none() {
            self.media.active.remove(&msg_id);
            self.media.failed.insert(msg_id);
            return;
        }
        let Some(chat) = self
            .media
            .uploads
            .iter()
            .find(|(_, m)| *m == msg_id)
            .map(|(c, _)| c.clone())
        else {
            return;
        };
        let chat = chat.as_ref();
        let Some(Stage::Put {
            job: expected,
            blob_id,
            delete_token,
        }) = self.media.active.remove(&msg_id)
        else {
            return;
        };
        // 412: an earlier PUT of this slot went through and its answer was
        // lost; the slot is write-once, so the blob there is this one.
        if expected != job || !((200..300).contains(&status) || status == 412) {
            return self.upload_failed(chat, &msg_id, false);
        }
        let sent = match chat {
            ChatRef::Peer(peer) => self
                .finish_upload(peer, &msg_id, blob_id, &delete_token)
                .map(|()| vec![peer.clone()]),
            ChatRef::Group(gid) => self.finish_group_upload(gid, &msg_id, blob_id),
        };
        match sent {
            Ok(to) => {
                self.drop_upload(&msg_id);
                for peer in to {
                    self.flush(&peer, now);
                }
            }
            // The group was left while it uploaded: it goes nowhere.
            Err(CoreError::State(_)) if !self.takes_files(chat) => {
                self.upload_failed(chat, &msg_id, true);
            }
            Err(e) => {
                self.storage_failed("message", &e);
                self.upload_failed(chat, &msg_id, false);
            }
        }
    }

    /// Writes the uploaded pointer into the message and queues it.
    fn finish_upload(
        &mut self,
        peer: &PeerId,
        msg_id: &str,
        blob_id: [u8; 32],
        delete_token: &[u8; 32],
    ) -> Result<(), CoreError> {
        let (_, mut m) = self.media_message(peer.into(), msg_id)?;
        let mut pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("a file without a pointer".into()))?;
        pointer.blob_id = blob_id;
        pointer.delete_token = Zeroizing::new(*delete_token);
        m.attachment = Some(StoredAttachment::Media(pointer.encode().map_err(protocol)?));
        self.put_message(peer, &m)?;
        self.convo.outbox.push(crate::convo::Outgoing {
            peer: peer.clone(),
            msg_id: msg_id.to_owned(),
            group: None,
            in_flight: false,
        });
        self.save_state()
    }

    /// Writes the uploaded pointer into a group's message and queues a copy
    /// for each member there is now. The pointer carries no delete token:
    /// one member fetching must not take the file from the others, so the
    /// token the server gave is dropped here and the blob lapses there.
    fn finish_group_upload(
        &mut self,
        gid: &GroupId,
        msg_id: &str,
        blob_id: [u8; 32],
    ) -> Result<Vec<PeerId>, CoreError> {
        let to = self
            .group_recipients(gid)
            .ok_or_else(|| CoreError::State("not a group this user is in".into()))?;
        let (_, mut m) = self.media_message(gid.into(), msg_id)?;
        let mut pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("a file without a pointer".into()))?;
        pointer.blob_id = blob_id;
        pointer.delete_token = Zeroizing::new([0; 32]);
        m.attachment = Some(StoredAttachment::Media(pointer.encode().map_err(protocol)?));
        let seq = self.groups.get(gid).map_or(0, |g| g.seq).saturating_add(1);
        let sending = persist::delivery_byte(Delivery::Sending);
        if let Some(part) = m.group.as_mut() {
            part.seq = seq;
            part.recipients = to.iter().map(|p| (p.to_string(), sending)).collect();
        }
        let before = m.delivery;
        m.fold_recipients();
        self.put_message(gid, &m)?;
        if let Some(g) = self.groups.get_mut(gid) {
            g.seq = seq;
        }
        for peer in &to {
            self.convo.outbox.push(crate::convo::Outgoing {
                peer: peer.clone(),
                msg_id: msg_id.to_owned(),
                group: Some(*gid),
                in_flight: false,
            });
        }
        self.remember_sent(msg_id, gid);
        self.save_state()?;
        if m.delivery != before
            && let Some(status) = m.delivery.map(persist::delivery_of)
        {
            self.emit(Effect::MessageStatus {
                msg_id: msg_id.to_owned(),
                status,
            });
        }
        Ok(to)
    }

    // ── Fetching ───────────────────────────────────────────────────────────

    /// Brings the file of `msg_id` to this device, or says it is here.
    pub(crate) fn fetch_media(&mut self, chat: ChatRef<'_>, msg_id: &str) -> Result<(), CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(chat, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        if !self.may_take(chat, &m, pointer.kind) {
            return Err(CoreError::State(
                "this type of media is not allowed from them".into(),
            ));
        }
        if pointer.blob.blob_len > ceiling(pointer.kind) {
            return Err(CoreError::State(
                "the file is larger than this type allows".into(),
            ));
        }
        let slot = self.media_slot(chat, msg_id)?;
        if self.store.get(slot).is_some() {
            let (peer, group) = named(chat, Some(&m));
            self.emit(Effect::MediaReady {
                peer,
                group,
                msg_id: msg_id.to_owned(),
            });
            return Ok(());
        }
        if pointer.blob_id == [0; 32] {
            return Err(CoreError::State("a file not uploaded yet".into()));
        }
        let base = self.media_base()?;
        if self
            .media
            .downloads
            .values()
            .any(|(c, m)| c.as_ref() == chat && m == msg_id)
        {
            return Ok(());
        }
        let job = self.next_media_job();
        self.media
            .downloads
            .insert(job, (chat.to_chat(), msg_id.to_owned()));
        let url = format!("{base}/{}", hex::encode(pointer.blob_id));
        let max_bytes = pointer.blob.blob_len;
        if self.config.mode == Mode::Hide {
            // Nothing leaves the carrier: the gateway makes the GET.
            self.hide_download(job, &url, max_bytes);
            return Ok(());
        }
        self.emit(Effect::Download {
            job,
            url,
            max_bytes,
        });
        Ok(())
    }

    /// The media domain, from which blobs are fetched by id.
    fn media_base(&self) -> Result<String, CoreError> {
        Ok(self
            .config
            .media_url
            .as_deref()
            .filter(|u| u.starts_with("https://"))
            .ok_or_else(|| CoreError::State("no media domain configured".into()))?
            .trim_end_matches('/')
            .to_owned())
    }

    pub fn on_downloaded(&mut self, job: u64, status: u16, body: &[u8]) {
        let Some((chat, msg_id)) = self.media.downloads.remove(&job) else {
            return;
        };
        let reason = match status {
            404 => MediaFailure::Gone,
            200..=299 => return self.keep_download(chat.as_ref(), msg_id, body),
            _ => MediaFailure::Network,
        };
        let m = self.media_message(chat.as_ref(), &msg_id).ok();
        let (peer, group) = named(chat.as_ref(), m.as_ref().map(|(_, m)| m));
        self.emit(Effect::MediaFailed {
            peer,
            group,
            msg_id,
            reason,
        });
    }

    /// Checks a whole downloaded blob and keeps it: `MediaReady`, or
    /// `MediaFailed` when it does not open.
    fn keep_download(&mut self, chat: ChatRef<'_>, msg_id: String, body: &[u8]) {
        let Ok((_, m)) = self.media_message(chat, &msg_id) else {
            return;
        };
        let (peer, group) = named(chat, Some(&m));
        let failed = |c: &mut Core, reason| {
            c.emit(Effect::MediaFailed {
                peer: peer.clone(),
                group: group.clone(),
                msg_id: msg_id.clone(),
                reason,
            });
        };
        let Some(pointer) = m.pointer() else {
            return;
        };
        // Revoked, blocked or vanished while it downloaded: not kept.
        if !self.may_take(chat, &m, pointer.kind) {
            return;
        }
        // Length, hash, commitment and every tag, before anything is kept.
        if media::open(body, &pointer.secret, &pointer.blob).is_err() {
            return failed(self, MediaFailure::Corrupt);
        }
        let kept = self
            .media_slot(chat, &msg_id)
            .and_then(|slot| Ok(self.store.put(slot, body.to_vec())?));
        if let Err(e) = kept {
            self.storage_failed("file", &e);
            return failed(self, MediaFailure::Network);
        }
        self.emit(Effect::MediaReady {
            peer: peer.clone(),
            group: group.clone(),
            msg_id: msg_id.clone(),
        });
        // With a friend, the receiver ends the blob's life on the server. No
        // session: the token is the capability, and an account would say who
        // received it. In a group nobody does: the others have yet to fetch
        // it, whatever token its pointer carries.
        if let ChatRef::Peer(peer) = chat
            && !m.outgoing
            && *pointer.delete_token != [0; 32]
        {
            self.request(
                Method::Post,
                "/media/delete",
                Some(json!({
                    "blobId": hex::encode(pointer.blob_id),
                    "deleteToken": hex::encode(*pointer.delete_token),
                })),
                false,
                Pending::MediaDelete {
                    peer: peer.clone(),
                    msg_id,
                },
            );
        }
    }

    /// The blob is deleted (or was already): its token is wiped.
    pub fn on_media_deleted(&mut self, peer: PeerId, msg_id: String, a: Answer) {
        if !(a.ok() || a.status == 404) {
            return;
        }
        let wiped = self
            .media_message((&peer).into(), &msg_id)
            .and_then(|(_, mut m)| {
                let Some(mut pointer) = m.pointer() else {
                    return Ok(());
                };
                pointer.delete_token = Zeroizing::new([0; 32]);
                m.attachment = Some(StoredAttachment::Media(pointer.encode().map_err(protocol)?));
                self.put_message(&peer, &m)
            });
        if let Err(e) = wiped {
            self.storage_failed("message", &e);
        }
    }

    /// The file of `msg_id`, opened from the blob kept on this device.
    pub(crate) fn media_content(
        &self,
        chat: ChatRef<'_>,
        msg_id: &str,
    ) -> Result<Zeroizing<Vec<u8>>, CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(chat, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        if !self.may_open(chat, &m, pointer.kind) {
            return Err(CoreError::State(
                "this type of media is not allowed from them".into(),
            ));
        }
        let blob = self
            .store
            .get(self.media_slot(chat, msg_id)?)
            .ok_or_else(|| CoreError::State("the file is not on this device".into()))?;
        media::open(&blob, &pointer.secret, &pointer.blob).map_err(protocol)
    }

    /// The message a report hands in, which `peer` sent in `chat`: its text,
    /// or its file and pointer sealed to the operator's moderation key. A
    /// file must be on this device and its type allowed; the server only
    /// stores the sealed bytes. In a group, a message another member wrote
    /// is not theirs to answer for and is refused.
    pub(crate) fn handed_in(
        &self,
        chat: ChatRef<'_>,
        peer: &PeerId,
        msg_id: &str,
    ) -> Result<HandedIn, CoreError> {
        // Its text and file are only readable unlocked.
        self.unlocked()?;
        let m = self
            .message_slot_of(chat, msg_id)
            .map(|s| self.get_message(&s))
            .transpose()?
            .flatten()
            .filter(|m| !m.outgoing && author(chat, m).as_ref() == Some(peer))
            .ok_or_else(|| {
                CoreError::State("a report hands in one message the person reported sent".into())
            })?;
        if m.attachment.is_none() {
            return Ok(HandedIn::Text {
                msg_id: m.msg_id,
                text: m.text,
            });
        }
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("this file cannot be reported".into()))?;
        let key = self
            .config
            .moderation_key
            .as_ref()
            .ok_or_else(|| CoreError::State("this build cannot report files".into()))?;
        let key = evidence::ModerationKey {
            id: key.id,
            public: hqc::PublicKey::from_bytes(&key.public)
                .map_err(|_| CoreError::State("the moderation key is malformed".into()))?,
        };
        let file = self.media_content(chat, msg_id)?;
        if file.len() > evidence::MAX_FILE_BYTES {
            return Err(CoreError::State("this file is too large to report".into()));
        }
        let sealed = evidence::seal(&key, &pointer, &file, &mut OsEntropy).map_err(protocol)?;
        Ok(HandedIn::File {
            msg_id: m.msg_id,
            sealed,
        })
    }
}

/// What a report hands in.
pub(crate) enum HandedIn {
    /// A text message, quoted.
    Text { msg_id: String, text: String },
    /// A file and its pointer, sealed to the operator.
    File { msg_id: String, sealed: Vec<u8> },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(headers: Value) -> Value {
        json!({ "method": "PUT", "url": "https://r2.test/b/k?sig", "headers": headers })
    }

    fn good(hash: &[u8; 32]) -> Value {
        json!({
            "content-length": "100",
            "content-type": "application/octet-stream",
            "if-none-match": "*",
            "x-amz-content-sha256": hex::encode(hash),
        })
    }

    #[test]
    fn a_slot_must_match_the_blob_exactly() {
        let hash = [7u8; 32];
        let (url, headers) = upload_of(&slot(good(&hash)), 100, &hash).unwrap();
        assert_eq!(url, "https://r2.test/b/k?sig");
        assert_eq!(headers.len(), 4);

        assert!(
            upload_of(&slot(good(&hash)), 101, &hash).is_none(),
            "length"
        );
        assert!(
            upload_of(&slot(good(&hash)), 100, &[8; 32]).is_none(),
            "hash"
        );
        let mut extra = good(&hash);
        extra["cookie"] = json!("a=b");
        assert!(
            upload_of(&slot(extra), 100, &hash).is_none(),
            "unknown header"
        );
        let mut plain = slot(good(&hash));
        plain["url"] = json!("http://r2.test/b/k");
        assert!(upload_of(&plain, 100, &hash).is_none(), "not https");
        let mut post = slot(good(&hash));
        post["method"] = json!("POST");
        assert!(upload_of(&post, 100, &hash).is_none(), "not a PUT");
        let mut number = good(&hash);
        number["content-length"] = json!(100);
        assert!(
            upload_of(&slot(number), 100, &hash).is_none(),
            "not a string"
        );
    }

    #[test]
    fn hex32_takes_exactly_32_bytes() {
        assert_eq!(hex32(&"ab".repeat(32)), Some([0xab; 32]));
        assert!(hex32(&"ab".repeat(31)).is_none());
        assert!(hex32(&"zz".repeat(32)).is_none());
    }
}
