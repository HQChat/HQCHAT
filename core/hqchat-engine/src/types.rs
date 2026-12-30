//! The records that cross the API.

use crate::ports::{StoreError, VaultError};

/// How the engine is set up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// The home server's origin, e.g. `https://hqchat.app`.
    pub server_url: String,
    /// The local profile this engine belongs to; namespaces its store keys.
    pub profile_id: String,
    /// What the engine runs on: names the push platform.
    pub device: Device,
    /// Whether the broker may be reached over hqn/1 when the server offers
    /// it: on raw TCP, or inside the gateway's WebSocket where a network lets
    /// no raw TCP through. The apps always allow it; a server-side client
    /// (the bot) that has a private path to the broker's WebSocket keeps to
    /// that one.
    pub allow_hqn: bool,
    /// How the broker is reached: the lightest link, or one that hides the
    /// app from whoever watches the network.
    pub mode: Mode,
    /// Fingerprints ([`hqn_key_fingerprint`](crate::hqn_key_fingerprint)) of
    /// the gateway keys this build trusts. Empty: the key `/auth/transport`
    /// serves is taken on TLS alone; otherwise a key not listed is refused,
    /// and the engine keeps to WSS.
    pub hqn_pins: Vec<String>,
    /// Where media blobs are read, `https://privatemedia.hqchat.app`: a host
    /// that serves nothing but blobs. `None` turns fetching off; a file is
    /// fetched from here by its id, never from a URL a friend sent.
    pub media_url: Option<String>,
    /// The operator's moderation key, which a reported file is sealed to.
    /// `None` lets this build report text only.
    pub moderation_key: Option<ModerationKey>,
}

/// The two ways to the broker. One setting per profile, the person's own
/// choice: the engine never changes it, and in hide mode it never opens a
/// connection of the other kind, whatever fails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    /// hqn/1 on raw TCP, with its WebSocket fallbacks: the lightest link,
    /// for a network that is slow or costly.
    #[default]
    Speed,
    /// hqh/1: the stream crosses the bodies of ordinary HTTPS requests to
    /// the home server. No connection is opened and the gateway is never
    /// named.
    Hide,
}

/// The operator's public moderation key, as the app ships it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModerationKey {
    /// Names the key, so a rotated one can be told apart.
    pub id: u32,
    /// Its HQC public key.
    pub public: Vec<u8>,
}

/// The kind of device, as the server's push registration names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    /// iPhone and iPad.
    Ios,
    /// macOS.
    Macos,
    /// Android.
    Android,
    /// A Linux desktop.
    Linux,
    /// A Windows desktop.
    Windows,
    /// A process with no UI (the bot, tests).
    Headless,
}

/// The network the device is on, for the transport choice (hqn/1 blocked on
/// some networks, WSS always last).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkInfo {
    /// A stable key for the network (hashed SSID, cellular carrier).
    pub key: String,
    /// Whether the OS says the network is metered.
    pub expensive: bool,
}

/// An outgoing message's progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Delivery {
    /// Sealing or waiting for the link.
    Sending,
    /// The broker queued it for an offline peer.
    Queued,
    /// The broker acknowledged it.
    Sent,
    /// The peer's receipt arrived.
    Delivered,
    /// It could not be sent; `Engine::retry` resends it under its id.
    Failed,
}

/// A message as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    /// Its id, shared by both sides.
    pub msg_id: String,
    /// The friend's id. For a message of a group, the member who wrote it:
    /// this user for an outgoing one.
    pub peer: String,
    /// The group the message belongs to; none for a one-to-one message.
    pub group: Option<String>,
    /// Sent by this user.
    pub outgoing: bool,
    /// The text; empty for media.
    pub text: String,
    /// Unix milliseconds.
    pub at: i64,
    /// For outgoing messages.
    pub delivery: Option<Delivery>,
    /// What the message carries besides text, if anything.
    pub attachment: Option<Attachment>,
    /// For a received message of a group: how many of its writer's messages
    /// before it never came.
    pub missed: u32,
    /// For an outgoing message of a group: how many members confirmed it.
    pub delivered: u32,
    /// For an outgoing message of a group: how many members it was sealed for.
    pub recipients: u32,
}

/// What a message carries besides text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Attachment {
    /// A file, shown by its summary until it is fetched.
    Media(MediaSummary),
    /// Content of a kind this version cannot show; a later one may.
    Unsupported,
}

/// What a media message shows before its file is fetched. Never the secret
/// or the delete token: those stay in the store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaSummary {
    /// What the file holds.
    pub kind: hqchat_protocol::media::MediaKind,
    /// Width in pixels, as the sender states it (0 if none).
    pub width: u32,
    /// Height in pixels, as the sender states it (0 if none).
    pub height: u32,
    /// Length of a video or voice note in milliseconds (0 if none).
    pub duration_ms: u32,
    /// The sealed blob's size, for a download estimate.
    pub blob_len: u64,
    /// A small, blurred JPEG; untrusted until the decoder has read it.
    pub preview: Vec<u8>,
    /// A file name to show, if any.
    pub name: String,
}

/// A file to send, already converted in the sandbox: the engine seals it,
/// uploads it and sends the pointer.
#[derive(Clone, PartialEq, Eq)]
pub struct OutgoingFile {
    /// What it holds.
    pub kind: hqchat_protocol::media::MediaKind,
    /// The converted file.
    pub content: Vec<u8>,
    /// A small, blurred JPEG shown before the download.
    pub preview: Vec<u8>,
    /// Width in pixels (0 if none).
    pub width: u32,
    /// Height in pixels (0 if none).
    pub height: u32,
    /// Length of a video or voice note in milliseconds (0 if none).
    pub duration_ms: u32,
    /// A file name to show, if any.
    pub name: String,
}

impl std::fmt::Debug for OutgoingFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutgoingFile")
            .field("kind", &self.kind)
            .field("content_len", &self.content.len())
            .finish_non_exhaustive()
    }
}

/// Why a file could not be fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaFailure {
    /// The blob is gone: already fetched and deleted, or past 14 days.
    Gone,
    /// The media domain could not be reached, or answered an error.
    Network,
    /// The bytes do not match the pointer: refused before decryption.
    Corrupt,
}

/// A friend as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FriendView {
    /// The friend's id.
    pub id: String,
    /// Their username, once claimed.
    pub username: Option<String>,
    /// Online now.
    pub online: bool,
    /// A session is open.
    pub has_session: bool,
    /// Unread messages, including those waiting for an unlock.
    pub unread: u32,
    /// When this user blocked them (Unix milliseconds): read-only until
    /// `Engine::unblock`.
    pub blocked_at: Option<i64>,
    /// When their identity was replaced by a new one under the same
    /// username: read-only until `Engine::forget`. Also what an
    /// impersonation looks like.
    pub vanished_at: Option<i64>,
    /// Their identity key is pinned (checked against their id).
    pub has_key: bool,
    /// The user compared the safety number with them.
    pub verified: bool,
    /// The media types this user accepts from them; none until allowed.
    pub media_allowed: Vec<hqchat_protocol::media::MediaKind>,
}

/// A friend request this user sent, not answered yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentInviteView {
    /// The username or id it was sent to, as typed.
    pub to: String,
    /// When, in Unix milliseconds.
    pub at: i64,
}

/// A friend request waiting for this user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteView {
    /// Who sent it.
    pub id: String,
    /// Their username.
    pub username: String,
}

/// A group, as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupView {
    /// The group's id.
    pub id: String,
    /// The group's name; none until its admin's roster arrives, which is
    /// where the name is.
    pub name: Option<String>,
    /// The admin; none until the roster arrives.
    pub admin: Option<String>,
    /// Who is in it, this user included; empty until the roster arrives.
    pub members: Vec<GroupMemberView>,
    /// For the admin: the invitations nobody answered yet.
    pub invited: Vec<GroupInviteeView>,
    /// Received messages not read yet.
    pub unread: u32,
    /// This user left it or was removed: the history is kept, read-only.
    pub left: bool,
    /// Its admin's account is gone: members can still write and leave, and
    /// nobody can be added or removed.
    pub frozen: bool,
}

/// A member of a group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupMemberView {
    /// Their id.
    pub id: String,
    /// Their username, as the server gives it.
    pub username: Option<String>,
    /// This user.
    pub me: bool,
    /// A friend of this user; anyone else is reached through the group only.
    pub friend: bool,
    /// The user compared the safety number with them.
    pub verified: bool,
    /// This user blocked them: nothing is sealed for them and nothing they
    /// write is taken, here or anywhere.
    pub blocked: bool,
    /// The media types this user accepts from them; none until allowed.
    pub media_allowed: Vec<hqchat_protocol::media::MediaKind>,
}

/// Someone the admin invited who has not answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupInviteeView {
    /// Their id.
    pub id: String,
    /// Their username.
    pub username: Option<String>,
    /// When, in Unix milliseconds.
    pub sent_at: i64,
}

/// An invitation to a group waiting for this user's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupInviteView {
    /// The group's id. Its name is not known before joining.
    pub group: String,
    /// The friend who sent it.
    pub from: String,
    /// Their username.
    pub from_username: Option<String>,
    /// How many members the group has, as the server says.
    pub members: u32,
    /// When, in Unix milliseconds.
    pub sent_at: i64,
}

/// A report about a friend's message (moderation, docs/runbooks/moderation.md).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportInput {
    /// Who is reported: a friend, or a member of `group`.
    pub peer: String,
    /// The group it happened in, which this user is in or left; None for a
    /// conversation with a friend.
    pub group: Option<String>,
    /// The reason chosen.
    pub reason: String,
    /// The one message they sent that the report hands in: its text as
    /// the excerpt, or its file sealed to the operator's moderation key.
    pub msg_id: Option<String>,
    /// What the user added, if anything.
    pub note: Option<String>,
    /// Block them too, once the report is filed.
    pub block: bool,
}

/// A push registration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushToken {
    /// Apple Push Notification service.
    Apns {
        /// Device token, hex.
        token: String,
        /// Sandbox or production.
        sandbox: bool,
    },
    /// Firebase Cloud Messaging.
    Fcm {
        /// Registration token.
        token: String,
    },
    /// A UnifiedPush distributor endpoint.
    UnifiedPush {
        /// The endpoint URL.
        endpoint: String,
    },
}

/// Why a command failed. Stable codes the UI maps to words; never a string
/// to parse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    /// There is no identity on this profile yet.
    NoIdentity,
    /// The peer is not a synced friend.
    NotAFriend,
    /// The peer has published no prekeys yet.
    NoPrekeys,
    /// The vault refused.
    Vault(VaultError),
    /// The store refused.
    Store(StoreError),
    /// The profile's identity predates HQC v5.1 and can never sign in again:
    /// `rekey_legacy` gives it a new one, keeping the history read-only.
    LegacyIdentity,
    /// Stored state could not be read (corrupt, or from a newer version).
    State(String),
    /// A protocol operation failed.
    Protocol(String),
}

impl From<VaultError> for CoreError {
    fn from(e: VaultError) -> Self {
        CoreError::Vault(e)
    }
}

impl From<StoreError> for CoreError {
    fn from(e: StoreError) -> Self {
        CoreError::Store(e)
    }
}

impl From<hqc::Error> for CoreError {
    fn from(e: hqc::Error) -> Self {
        CoreError::Protocol(e.to_string())
    }
}

impl From<hqchat_protocol::Error> for CoreError {
    fn from(e: hqchat_protocol::Error) -> Self {
        CoreError::Protocol(e.to_string())
    }
}
