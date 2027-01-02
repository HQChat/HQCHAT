//! The records, enums and errors that cross the boundary, mirroring
//! `hqchat-engine`'s, with conversions both ways.

use hqchat_engine as core;

/// How strongly the device key is protected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Tier {
    /// In hardware behind biometrics.
    Hardware,
    /// In hardware behind the device passcode only.
    HardwarePasscode,
    /// No hardware: sealed under a passphrase. Warned, not penalised.
    Software,
}

impl From<core::Tier> for Tier {
    fn from(t: core::Tier) -> Self {
        match t {
            core::Tier::Hardware => Tier::Hardware,
            core::Tier::HardwarePasscode => Tier::HardwarePasscode,
            core::Tier::Software => Tier::Software,
        }
    }
}

impl From<Tier> for core::Tier {
    fn from(t: Tier) -> Self {
        match t {
            Tier::Hardware => core::Tier::Hardware,
            Tier::HardwarePasscode => core::Tier::HardwarePasscode,
            Tier::Software => core::Tier::Software,
        }
    }
}

/// Why a vault call failed (thrown by the shell's `KeyVault`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum VaultError {
    /// The user has not unlocked, or dismissed the prompt.
    #[error("locked")]
    Locked,
    /// There is no device key yet.
    #[error("no device key")]
    Missing,
    /// The platform refused the key.
    #[error("unavailable: {reason}")]
    Unavailable {
        /// Why, for logs.
        reason: String,
    },
}

impl From<uniffi::UnexpectedUniFFICallbackError> for VaultError {
    fn from(e: uniffi::UnexpectedUniFFICallbackError) -> Self {
        VaultError::Unavailable { reason: e.reason }
    }
}

impl From<VaultError> for core::VaultError {
    fn from(e: VaultError) -> Self {
        match e {
            VaultError::Locked => core::VaultError::Locked,
            VaultError::Missing => core::VaultError::Missing,
            VaultError::Unavailable { reason } => core::VaultError::Unavailable(reason),
        }
    }
}

/// Why a store call failed (thrown by the shell's `Store`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum StoreError {
    /// The write did not happen.
    #[error("write failed: {reason}")]
    Write {
        /// Why.
        reason: String,
    },
}

impl From<uniffi::UnexpectedUniFFICallbackError> for StoreError {
    fn from(e: uniffi::UnexpectedUniFFICallbackError) -> Self {
        StoreError::Write { reason: e.reason }
    }
}

/// Why a command failed: stable cases the UI maps to words.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    /// There is no identity on this profile yet.
    #[error("no identity")]
    NoIdentity,
    /// The peer is not a synced friend.
    #[error("not a friend")]
    NotAFriend,
    /// The peer has published no prekeys yet.
    #[error("no prekeys")]
    NoPrekeys,
    /// Locked: prompt, then `unlock`, then try again.
    #[error("locked")]
    Locked,
    /// The vault refused for another reason.
    #[error("vault: {reason}")]
    Vault {
        /// Why.
        reason: String,
    },
    /// The store refused.
    #[error("store: {reason}")]
    Store {
        /// Why.
        reason: String,
    },
    /// The profile's identity predates HQC v5.1: explain, then `rekey_legacy`.
    #[error("legacy identity")]
    LegacyIdentity,
    /// Stored state could not be read.
    #[error("state: {reason}")]
    State {
        /// Why.
        reason: String,
    },
    /// A protocol operation failed.
    #[error("protocol: {reason}")]
    Protocol {
        /// Why.
        reason: String,
    },
}

impl From<core::CoreError> for CoreError {
    fn from(e: core::CoreError) -> Self {
        match e {
            core::CoreError::NoIdentity => CoreError::NoIdentity,
            core::CoreError::NotAFriend => CoreError::NotAFriend,
            core::CoreError::NoPrekeys => CoreError::NoPrekeys,
            core::CoreError::LegacyIdentity => CoreError::LegacyIdentity,
            core::CoreError::Vault(core::VaultError::Locked) => CoreError::Locked,
            core::CoreError::Vault(v) => CoreError::Vault {
                reason: format!("{v:?}"),
            },
            core::CoreError::Store(core::StoreError::Write(reason)) => CoreError::Store { reason },
            core::CoreError::State(reason) => CoreError::State { reason },
            core::CoreError::Protocol(reason) => CoreError::Protocol { reason },
        }
    }
}

/// The kind of device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Device {
    /// iPhone and iPad.
    Ios,
    /// macOS.
    Macos,
    /// Android.
    Android,
    /// Linux desktop.
    Linux,
    /// Windows desktop.
    Windows,
    /// No UI.
    Headless,
}

/// How the engine is set up.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Config {
    /// The home server's origin.
    pub server_url: String,
    /// The local profile.
    pub profile_id: String,
    /// What the engine runs on.
    pub device: Device,
    /// Fingerprints of the gateway keys this build trusts (`hqnKeyFingerprint`
    /// in the core's docs); empty takes the served key on TLS alone.
    pub hqn_pins: Vec<String>,
    /// Where media blobs are read, `https://privatemedia.hqchat.app`; none
    /// turns fetching off.
    #[uniffi(default)]
    pub media_url: Option<String>,
    /// The operator's moderation key, which a reported file is sealed to;
    /// none lets this build report text only.
    #[uniffi(default)]
    pub moderation_key: Option<ModerationKey>,
    /// The mode the person chose: hide (the broker is reached through the
    /// bodies of HTTPS requests, `Effect::Carry`) or, by default, speed. A
    /// shell that carries no such body leaves it off.
    #[uniffi(default = false)]
    pub hide: bool,
}

/// The operator's public moderation key, as the app ships it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ModerationKey {
    /// Names the key, so a rotated one can be told apart.
    pub id: u32,
    /// Its HQC public key.
    pub public: Vec<u8>,
}

/// The engine's mode for a shell's choice.
pub(crate) fn mode(hide: bool) -> core::Mode {
    if hide {
        core::Mode::Hide
    } else {
        core::Mode::Speed
    }
}

impl From<Config> for core::Config {
    fn from(c: Config) -> Self {
        core::Config {
            server_url: c.server_url,
            profile_id: c.profile_id,
            // The apps take hqn/1 whenever the server offers it.
            allow_hqn: true,
            mode: mode(c.hide),
            hqn_pins: c.hqn_pins,
            media_url: c.media_url,
            moderation_key: c.moderation_key.map(|k| core::ModerationKey {
                id: k.id,
                public: k.public,
            }),
            device: match c.device {
                Device::Ios => core::Device::Ios,
                Device::Macos => core::Device::Macos,
                Device::Android => core::Device::Android,
                Device::Linux => core::Device::Linux,
                Device::Windows => core::Device::Windows,
                Device::Headless => core::Device::Headless,
            },
        }
    }
}

/// The network the device is on.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct NetworkInfo {
    /// A stable key for the network.
    pub key: String,
    /// Metered.
    pub expensive: bool,
}

impl From<NetworkInfo> for core::NetworkInfo {
    fn from(n: NetworkInfo) -> Self {
        core::NetworkInfo {
            key: n.key,
            expensive: n.expensive,
        }
    }
}

/// An HTTP method.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Method {
    /// GET.
    Get,
    /// POST.
    Post,
}

/// Where to open a connection.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Endpoint {
    /// Raw TCP for hqn/1.
    Tcp {
        /// Host.
        host: String,
        /// Port.
        port: u16,
    },
    /// A WebSocket opened with the platform TLS and SPKI pinning.
    Wss {
        /// URL.
        url: String,
    },
}

/// Why a connection closed.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum CloseReason {
    /// The engine asked for it.
    Requested,
    /// The peer closed it.
    Remote,
    /// The network failed.
    Failed {
        /// For logs.
        message: String,
    },
}

impl From<CloseReason> for core::CloseReason {
    fn from(r: CloseReason) -> Self {
        match r {
            CloseReason::Requested => core::CloseReason::Requested,
            CloseReason::Remote => core::CloseReason::Remote,
            CloseReason::Failed { message } => core::CloseReason::Failed(message),
        }
    }
}

/// Why the engine needs an unlock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum UnlockReason {
    /// To sign in.
    SignIn,
    /// To send.
    Send,
    /// To read.
    Read,
}

/// The link to the broker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum ConnState {
    /// No link.
    Offline,
    /// Signing in.
    Authenticating,
    /// Dialling.
    Connecting,
    /// Messages flow.
    Connected,
}

/// An outgoing message's progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Delivery {
    /// Sealing or waiting for the link.
    Sending,
    /// The broker queued it for an offline friend.
    Queued,
    /// The broker acknowledged it.
    Sent,
    /// The friend's receipt arrived.
    Delivered,
    /// It could not be sent; `retry` sends it again.
    Failed,
}

/// A user action that goes to the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Action {
    /// Sign-in or refresh.
    SignIn,
    /// Claiming a username.
    SetUsername,
    /// A friend request.
    Invite,
    /// Accepting one.
    Accept,
    /// Withdrawing or declining one.
    Cancel,
    /// Removing a friend.
    Remove,
    /// Blocking.
    Block,
    /// Lifting a block.
    Unblock,
    /// A report.
    Report,
    /// Deleting the account.
    DeleteAccount,
    /// Registering for push.
    RegisterPush,
    /// Publishing prekeys.
    PublishPrekeys,
    /// Creating a group.
    GroupCreate,
    /// Inviting a friend to a group.
    GroupInvite,
    /// Withdrawing an invitation to a group.
    GroupCancel,
    /// Accepting an invitation to a group.
    GroupAccept,
    /// Declining one.
    GroupDecline,
    /// Removing a member.
    GroupRemove,
    /// Handing the admin role over.
    GroupHandOver,
    /// Leaving a group.
    GroupLeave,
}

/// A message as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Message {
    /// Shared by both sides.
    pub msg_id: String,
    /// The friend's id. For a message of a group, the member who wrote it:
    /// this user for an outgoing one.
    pub peer: String,
    /// Sent by this user.
    pub outgoing: bool,
    /// The text.
    pub text: String,
    /// Unix milliseconds.
    pub at: i64,
    /// For outgoing messages.
    pub delivery: Option<Delivery>,
    /// A file, or content this version cannot show.
    #[uniffi(default)]
    pub attachment: Option<Attachment>,
    /// The group the message belongs to; none for a one-to-one message.
    #[uniffi(default)]
    pub group: Option<String>,
    /// For a received message of a group: how many of its writer's messages
    /// before it never came.
    #[uniffi(default = 0)]
    pub missed: u32,
    /// For an outgoing message of a group: how many members confirmed it.
    #[uniffi(default = 0)]
    pub delivered: u32,
    /// For an outgoing message of a group: how many members it was sealed for.
    #[uniffi(default = 0)]
    pub recipients: u32,
}

/// What a media file holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MediaKind {
    /// A JPEG picture.
    Image,
    /// H.264 and AAC in an MP4, or AV1 from an HQChat that encoded it itself.
    Video,
    /// An AAC-LC voice note.
    Audio,
    /// A document's pages, as JPEG pictures.
    Document,
    /// Cleaned UTF-8 text.
    Text,
}

impl From<core::MediaKind> for MediaKind {
    fn from(k: core::MediaKind) -> Self {
        match k {
            core::MediaKind::Image => MediaKind::Image,
            core::MediaKind::Video => MediaKind::Video,
            core::MediaKind::Audio => MediaKind::Audio,
            core::MediaKind::Document => MediaKind::Document,
            core::MediaKind::Text => MediaKind::Text,
        }
    }
}

impl From<MediaKind> for core::MediaKind {
    fn from(k: MediaKind) -> Self {
        match k {
            MediaKind::Image => core::MediaKind::Image,
            MediaKind::Video => core::MediaKind::Video,
            MediaKind::Audio => core::MediaKind::Audio,
            MediaKind::Document => core::MediaKind::Document,
            MediaKind::Text => core::MediaKind::Text,
        }
    }
}

/// What a media message shows before its file is fetched. Never the secret
/// or the delete token.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MediaSummary {
    /// What the file holds.
    pub kind: MediaKind,
    /// Width in pixels, as the sender states it (0 if none).
    pub width: u32,
    /// Height in pixels, as the sender states it (0 if none).
    pub height: u32,
    /// Length of a video or voice note in milliseconds (0 if none).
    pub duration_ms: u32,
    /// The sealed blob's size, for a download estimate.
    pub blob_len: u64,
    /// A small, blurred JPEG: decode it in the sandbox like the file.
    pub preview: Vec<u8>,
    /// A file name to show, if any.
    pub name: String,
}

/// What a message carries besides text.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Attachment {
    /// A file, shown by its summary until it is fetched.
    Media {
        /// What it shows meanwhile.
        summary: MediaSummary,
    },
    /// Content of a kind this version cannot show.
    Unsupported,
}

impl From<core::Attachment> for Attachment {
    fn from(a: core::Attachment) -> Self {
        match a {
            core::Attachment::Media(s) => Attachment::Media {
                summary: MediaSummary {
                    kind: s.kind.into(),
                    width: s.width,
                    height: s.height,
                    duration_ms: s.duration_ms,
                    blob_len: s.blob_len,
                    preview: s.preview,
                    name: s.name,
                },
            },
            core::Attachment::Unsupported => Attachment::Unsupported,
        }
    }
}

/// A file to send, already converted in the sandbox.
#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct OutgoingFile {
    /// What it holds.
    pub kind: MediaKind,
    /// The converted file.
    pub content: Vec<u8>,
    /// A small, blurred JPEG shown before the download.
    pub preview: Vec<u8>,
    /// Width in pixels (0 if none).
    pub width: u32,
    /// Height in pixels (0 if none).
    pub height: u32,
    /// Length in milliseconds (0 if none).
    pub duration_ms: u32,
    /// A file name to show, if any.
    pub name: String,
    /// Where the converted file is on the disk, when `content` is left
    /// empty: the engine reads and seals it a piece at a time, so a long
    /// video is never held whole. The caller removes the file afterwards.
    #[uniffi(default = None)]
    pub path: Option<String>,
}

impl std::fmt::Debug for OutgoingFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutgoingFile")
            .field("kind", &self.kind)
            .field("content_len", &self.content.len())
            .finish_non_exhaustive()
    }
}

impl From<OutgoingFile> for core::OutgoingFile {
    fn from(f: OutgoingFile) -> Self {
        core::OutgoingFile {
            kind: f.kind.into(),
            content: f.content,
            preview: f.preview,
            width: f.width,
            height: f.height,
            duration_ms: f.duration_ms,
            name: f.name,
        }
    }
}

/// Why a file could not be fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MediaFailure {
    /// Already fetched and deleted, or past 14 days.
    Gone,
    /// The media domain could not be reached, or answered an error.
    Network,
    /// The bytes do not match the pointer: refused before decryption.
    Corrupt,
}

/// One HTTP header, sent as given.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Header {
    /// Its name, in lower case.
    pub name: String,
    /// Its value.
    pub value: String,
}

/// A friend as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FriendView {
    /// Their id.
    pub id: String,
    /// Their username.
    pub username: Option<String>,
    /// Online now.
    pub online: bool,
    /// A session is open.
    pub has_session: bool,
    /// Unread, including those waiting for an unlock.
    pub unread: u32,
    /// When this user blocked them (Unix milliseconds): read-only.
    pub blocked_at: Option<i64>,
    /// When their identity was replaced under the same username: read-only.
    pub vanished_at: Option<i64>,
    /// Their identity key is pinned.
    pub has_key: bool,
    /// The safety number was compared.
    pub verified: bool,
    /// The media types this user accepts from them; none until allowed.
    #[uniffi(default)]
    pub media_allowed: Vec<MediaKind>,
}

/// A friend request sent and not answered yet.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SentInviteView {
    /// The username or id, as typed.
    pub to: String,
    /// When, in Unix milliseconds.
    pub at: i64,
}

impl From<core::SentInviteView> for SentInviteView {
    fn from(s: core::SentInviteView) -> Self {
        SentInviteView { to: s.to, at: s.at }
    }
}

/// A friend request waiting for an answer.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct InviteView {
    /// Who sent it.
    pub id: String,
    /// Their username.
    pub username: String,
}

/// A group as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct GroupView {
    /// The group's id.
    pub id: String,
    /// Its name; none until its admin's roster arrives, which is where the
    /// name is.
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
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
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
    #[uniffi(default = false)]
    pub blocked: bool,
    /// The media types this user accepts from them; none until allowed.
    #[uniffi(default = [])]
    pub media_allowed: Vec<MediaKind>,
}

/// Someone the admin invited who has not answered.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct GroupInviteeView {
    /// Their id.
    pub id: String,
    /// Their username.
    pub username: Option<String>,
    /// When, in Unix milliseconds.
    pub sent_at: i64,
}

/// An invitation to a group waiting for this user's answer.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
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

impl From<core::GroupView> for GroupView {
    fn from(g: core::GroupView) -> Self {
        GroupView {
            id: g.id,
            name: g.name,
            admin: g.admin,
            members: g
                .members
                .into_iter()
                .map(|m| GroupMemberView {
                    id: m.id,
                    username: m.username,
                    me: m.me,
                    friend: m.friend,
                    verified: m.verified,
                    blocked: m.blocked,
                    media_allowed: m.media_allowed.into_iter().map(MediaKind::from).collect(),
                })
                .collect(),
            invited: g
                .invited
                .into_iter()
                .map(|i| GroupInviteeView {
                    id: i.id,
                    username: i.username,
                    sent_at: i.sent_at,
                })
                .collect(),
            unread: g.unread,
            left: g.left,
            frozen: g.frozen,
        }
    }
}

impl From<core::GroupInviteView> for GroupInviteView {
    fn from(i: core::GroupInviteView) -> Self {
        GroupInviteView {
            group: i.group,
            from: i.from,
            from_username: i.from_username,
            members: i.members,
            sent_at: i.sent_at,
        }
    }
}

/// A report about a friend, or about a member of a group.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ReportInput {
    /// Who is reported: a friend, or a member of `group`.
    pub peer: String,
    /// The reason chosen.
    pub reason: String,
    /// The one message, sent by them, that the report hands in.
    pub msg_id: Option<String>,
    /// What the user added.
    pub note: Option<String>,
    /// Block them too, once the report is filed.
    pub block: bool,
    /// The group it happened in, which this user is in or left; unset for a
    /// conversation with a friend.
    #[uniffi(default = None)]
    pub group: Option<String>,
}

impl From<ReportInput> for core::ReportInput {
    fn from(r: ReportInput) -> Self {
        core::ReportInput {
            peer: r.peer,
            group: r.group,
            reason: r.reason,
            msg_id: r.msg_id,
            note: r.note,
            block: r.block,
        }
    }
}

/// A push registration.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum PushToken {
    /// APNs.
    Apns {
        /// Device token, hex.
        token: String,
        /// Sandbox or production.
        sandbox: bool,
    },
    /// FCM.
    Fcm {
        /// Registration token.
        token: String,
    },
    /// UnifiedPush.
    UnifiedPush {
        /// Endpoint URL.
        endpoint: String,
    },
}

impl From<PushToken> for core::PushToken {
    fn from(p: PushToken) -> Self {
        match p {
            PushToken::Apns { token, sandbox } => core::PushToken::Apns { token, sandbox },
            PushToken::Fcm { token } => core::PushToken::Fcm { token },
            PushToken::UnifiedPush { endpoint } => core::PushToken::UnifiedPush { endpoint },
        }
    }
}

/// One thing for the shell to do, in order.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Effect {
    /// One HTTPS request; answer with `on_http`.
    Http {
        /// Correlates the answer.
        req: u64,
        /// Method.
        method: Method,
        /// Path on the home server.
        path: String,
        /// Bearer token.
        authorization: Option<String>,
        /// JSON body.
        body: Vec<u8>,
    },
    /// Post one body of the hide carrier to the home server: `POST` to
    /// `path` as `application/octet-stream`, with no authorization and no
    /// cookie; answer with `on_http`, the status 0 when no answer came
    /// within `wait_ms`.
    Carry {
        /// Correlates the answer.
        req: u64,
        /// Path on the home server.
        path: String,
        /// The body, sent as it is.
        body: Vec<u8>,
        /// How long to wait for the answer, in milliseconds.
        wait_ms: u32,
    },
    /// Open a connection; answer with `on_opened` or `on_closed`.
    Open {
        /// The connection.
        conn: u64,
        /// Where.
        endpoint: Endpoint,
    },
    /// Write bytes.
    Write {
        /// The connection.
        conn: u64,
        /// Already framed and encrypted.
        bytes: Vec<u8>,
    },
    /// Close a connection.
    Close {
        /// The connection.
        conn: u64,
    },
    /// Call `tick` at or after this time.
    Timer {
        /// Unix milliseconds.
        at: i64,
    },
    /// Prompt the user, then `unlock`.
    NeedUnlock {
        /// What for.
        reason: UnlockReason,
    },
    /// A message to show.
    MessageAdded {
        /// The message.
        message: Message,
    },
    /// An outgoing message moved forward.
    MessageStatus {
        /// Which.
        msg_id: String,
        /// Its new status.
        status: Delivery,
    },
    /// Read `friends`.
    FriendsChanged,
    /// Read `invites` and `sent_invites`.
    InvitesChanged,
    /// A command took up an action; its answer carries the same `ask`.
    ActionStarted {
        /// Which.
        action: Action,
        /// This command's number, never 0.
        ask: u64,
    },
    /// The server accepted an action.
    ActionDone {
        /// Which.
        action: Action,
        /// The number of the command that led to it; 0 when none did.
        ask: u64,
    },
    /// A friend came online or left.
    PresenceChanged {
        /// The friend.
        peer: String,
        /// Online.
        online: bool,
    },
    /// The link's state.
    Connection {
        /// The state.
        state: ConnState,
    },
    /// The device key's tier changed.
    TierChanged {
        /// The tier.
        tier: Tier,
    },
    /// A friend asks to reset the secure session: call `accept_reset` or
    /// `decline_reset`.
    ResetRequested {
        /// The friend.
        peer: String,
    },
    /// The friend's current prekey period is not live on this device's
    /// clock, likely wrong by more than an hour: ask the user to check it.
    /// What waits for the friend is retried later.
    ClockSkew {
        /// The friend.
        peer: String,
    },
    /// Show a notification; never content.
    Notify {
        /// The friend, or none for a first contact not yet proven.
        peer: Option<String>,
    },
    /// The server refused an action.
    ActionFailed {
        /// Which.
        action: Action,
        /// HTTP status; 0 when unreachable.
        status: u16,
        /// The server's code.
        code: String,
        /// The number of the command that led to it; 0 when none did.
        ask: u64,
    },
    /// The account and this profile's data are gone.
    AccountDeleted,
    /// An inbound frame was dropped, for the protocol log.
    Dropped {
        /// Why.
        reason: String,
    },
    /// The store refused a write; warn the user.
    StorageFailed {
        /// What, and why.
        reason: String,
    },
    /// PUT the blob the store holds under `key` to `url` with exactly these
    /// headers, no cookie and no authorization, sent from where the store
    /// keeps it and not read whole; answer with `on_uploaded`.
    Upload {
        /// Correlates the answer.
        job: u64,
        /// A presigned `https://` URL.
        url: String,
        /// The headers to send, and no others.
        headers: Vec<Header>,
        /// The store's key of the sealed blob.
        key: String,
        /// The message whose file this is, for the upload's progress; none
        /// for a file that is no message's.
        msg_id: Option<String>,
    },
    /// GET `url` with no cookie and no authorization, reading at most
    /// `max_bytes` (status 0 past it); answer with `on_downloaded`.
    Download {
        /// Correlates the answer.
        job: u64,
        /// An `https://` URL on the media domain.
        url: String,
        /// The most to read.
        max_bytes: u64,
    },
    /// A file is on this device and checked: read it with `media_content`,
    /// or `group_media_content` when `group` is set.
    MediaReady {
        /// The friend; for a file of a group, the member who sent it.
        peer: String,
        /// The message.
        msg_id: String,
        /// The group, for a file of one.
        #[uniffi(default = None)]
        group: Option<String>,
    },
    /// A file could not be fetched.
    MediaFailed {
        /// The friend; for a file of a group, the member who sent it.
        peer: String,
        /// The message.
        msg_id: String,
        /// Why.
        reason: MediaFailure,
        /// The group, for a file of one.
        #[uniffi(default = None)]
        group: Option<String>,
    },
    /// A group changed, or the list of them: read `groups`.
    GroupsChanged,
    /// The invitations to groups changed: read `group_invites`.
    GroupInvitesChanged,
    /// One more member confirmed an outgoing message of a group, or one
    /// fewer is counted.
    MessageReceipts {
        /// The message.
        msg_id: String,
        /// How many members confirmed it.
        delivered: u32,
        /// How many members it was sealed for.
        recipients: u32,
    },
    /// Show a notification for a group; never content, and nobody's name.
    NotifyGroup {
        /// The group.
        group: String,
    },
}

impl From<Delivery> for core::Delivery {
    fn from(d: Delivery) -> Self {
        match d {
            Delivery::Sending => core::Delivery::Sending,
            Delivery::Queued => core::Delivery::Queued,
            Delivery::Sent => core::Delivery::Sent,
            Delivery::Delivered => core::Delivery::Delivered,
            Delivery::Failed => core::Delivery::Failed,
        }
    }
}

fn delivery(d: core::Delivery) -> Delivery {
    match d {
        core::Delivery::Sending => Delivery::Sending,
        core::Delivery::Queued => Delivery::Queued,
        core::Delivery::Sent => Delivery::Sent,
        core::Delivery::Delivered => Delivery::Delivered,
        core::Delivery::Failed => Delivery::Failed,
    }
}

// The attachment reaches the apps with the media UI; until then a media
// message shows as an empty one. `feature/media` merges whole, so no release
// ships in between.
impl From<core::Message> for Message {
    fn from(m: core::Message) -> Self {
        Message {
            msg_id: m.msg_id,
            peer: m.peer,
            outgoing: m.outgoing,
            text: m.text,
            at: m.at,
            delivery: m.delivery.map(delivery),
            attachment: m.attachment.map(Attachment::from),
            group: m.group,
            missed: m.missed,
            delivered: m.delivered,
            recipients: m.recipients,
        }
    }
}

impl From<core::FriendView> for FriendView {
    fn from(f: core::FriendView) -> Self {
        FriendView {
            id: f.id,
            username: f.username,
            online: f.online,
            has_session: f.has_session,
            unread: f.unread,
            blocked_at: f.blocked_at,
            vanished_at: f.vanished_at,
            has_key: f.has_key,
            verified: f.verified,
            media_allowed: f.media_allowed.into_iter().map(MediaKind::from).collect(),
        }
    }
}

impl From<core::InviteView> for InviteView {
    fn from(i: core::InviteView) -> Self {
        InviteView {
            id: i.id,
            username: i.username,
        }
    }
}

impl Effect {
    /// The effect as the apps take it.
    pub(crate) fn of(e: core::Effect) -> Self {
        match e {
            core::Effect::GroupsChanged => Effect::GroupsChanged,
            core::Effect::GroupInvitesChanged => Effect::GroupInvitesChanged,
            core::Effect::MessageReceipts {
                msg_id,
                delivered,
                of,
            } => Effect::MessageReceipts {
                msg_id,
                delivered,
                recipients: of,
            },
            core::Effect::NotifyGroup { group } => Effect::NotifyGroup { group },
            core::Effect::Http {
                req,
                method,
                path,
                authorization,
                body,
            } => Effect::Http {
                req,
                method: match method {
                    core::Method::Get => Method::Get,
                    core::Method::Post => Method::Post,
                },
                path,
                authorization,
                body,
            },
            core::Effect::Carry {
                req,
                path,
                body,
                wait_ms,
            } => Effect::Carry {
                req,
                path,
                body,
                wait_ms,
            },
            core::Effect::Open { conn, endpoint } => Effect::Open {
                conn,
                endpoint: match endpoint {
                    core::Endpoint::Tcp { host, port } => Endpoint::Tcp { host, port },
                    core::Endpoint::Wss { url } => Endpoint::Wss { url },
                },
            },
            core::Effect::Write { conn, bytes } => Effect::Write { conn, bytes },
            core::Effect::Close { conn } => Effect::Close { conn },
            core::Effect::Timer { at } => Effect::Timer { at },
            core::Effect::NeedUnlock { reason } => Effect::NeedUnlock {
                reason: match reason {
                    core::UnlockReason::SignIn => UnlockReason::SignIn,
                    core::UnlockReason::Send => UnlockReason::Send,
                    core::UnlockReason::Read => UnlockReason::Read,
                },
            },
            core::Effect::MessageAdded(m) => Effect::MessageAdded { message: m.into() },
            core::Effect::MessageStatus { msg_id, status } => Effect::MessageStatus {
                msg_id,
                status: delivery(status),
            },
            core::Effect::FriendsChanged => Effect::FriendsChanged,
            core::Effect::InvitesChanged => Effect::InvitesChanged,
            core::Effect::ActionStarted { action, ask } => Effect::ActionStarted {
                action: Action::of(action),
                ask,
            },
            core::Effect::ActionDone { action, ask } => Effect::ActionDone {
                action: Action::of(action),
                ask,
            },
            core::Effect::PresenceChanged { peer, online } => {
                Effect::PresenceChanged { peer, online }
            }
            core::Effect::Connection(s) => Effect::Connection {
                state: match s {
                    core::ConnState::Offline => ConnState::Offline,
                    core::ConnState::Authenticating => ConnState::Authenticating,
                    core::ConnState::Connecting => ConnState::Connecting,
                    core::ConnState::Connected => ConnState::Connected,
                },
            },
            core::Effect::TierChanged(t) => Effect::TierChanged { tier: t.into() },
            core::Effect::Notify { peer } => Effect::Notify { peer },
            core::Effect::ResetRequested { peer } => Effect::ResetRequested { peer },
            core::Effect::ClockSkew { peer } => Effect::ClockSkew { peer },
            core::Effect::ActionFailed {
                action,
                status,
                code,
                ask,
            } => Effect::ActionFailed {
                action: Action::of(action),
                status,
                code,
                ask,
            },
            core::Effect::AccountDeleted => Effect::AccountDeleted,
            core::Effect::Dropped { reason } => Effect::Dropped { reason },
            core::Effect::StorageFailed { reason } => Effect::StorageFailed { reason },
            core::Effect::Upload {
                job,
                url,
                headers,
                key,
                msg_id,
            } => Effect::Upload {
                job,
                url,
                headers: headers
                    .into_iter()
                    .map(|(name, value)| Header { name, value })
                    .collect(),
                key,
                msg_id,
            },
            core::Effect::Download {
                job,
                url,
                max_bytes,
            } => Effect::Download {
                job,
                url,
                max_bytes,
            },
            core::Effect::MediaReady {
                peer,
                group,
                msg_id,
            } => Effect::MediaReady {
                peer,
                msg_id,
                group,
            },
            core::Effect::MediaFailed {
                peer,
                group,
                msg_id,
                reason,
            } => Effect::MediaFailed {
                peer,
                msg_id,
                reason: match reason {
                    core::MediaFailure::Gone => MediaFailure::Gone,
                    core::MediaFailure::Network => MediaFailure::Network,
                    core::MediaFailure::Corrupt => MediaFailure::Corrupt,
                },
                group,
            },
        }
    }
}

impl Action {
    fn of(a: core::Action) -> Self {
        match a {
            core::Action::GroupCreate => Action::GroupCreate,
            core::Action::GroupInvite => Action::GroupInvite,
            core::Action::GroupCancel => Action::GroupCancel,
            core::Action::GroupAccept => Action::GroupAccept,
            core::Action::GroupDecline => Action::GroupDecline,
            core::Action::GroupRemove => Action::GroupRemove,
            core::Action::GroupHandOver => Action::GroupHandOver,
            core::Action::GroupLeave => Action::GroupLeave,
            core::Action::SignIn => Action::SignIn,
            core::Action::SetUsername => Action::SetUsername,
            core::Action::Invite => Action::Invite,
            core::Action::Accept => Action::Accept,
            core::Action::Cancel => Action::Cancel,
            core::Action::Remove => Action::Remove,
            core::Action::Block => Action::Block,
            core::Action::Unblock => Action::Unblock,
            core::Action::Report => Action::Report,
            core::Action::DeleteAccount => Action::DeleteAccount,
            core::Action::RegisterPush => Action::RegisterPush,
            core::Action::PublishPrekeys => Action::PublishPrekeys,
        }
    }
}

impl From<Action> for core::Action {
    fn from(a: Action) -> Self {
        match a {
            Action::GroupCreate => core::Action::GroupCreate,
            Action::GroupInvite => core::Action::GroupInvite,
            Action::GroupCancel => core::Action::GroupCancel,
            Action::GroupAccept => core::Action::GroupAccept,
            Action::GroupDecline => core::Action::GroupDecline,
            Action::GroupRemove => core::Action::GroupRemove,
            Action::GroupHandOver => core::Action::GroupHandOver,
            Action::GroupLeave => core::Action::GroupLeave,
            Action::SignIn => core::Action::SignIn,
            Action::SetUsername => core::Action::SetUsername,
            Action::Invite => core::Action::Invite,
            Action::Accept => core::Action::Accept,
            Action::Cancel => core::Action::Cancel,
            Action::Remove => core::Action::Remove,
            Action::Block => core::Action::Block,
            Action::Unblock => core::Action::Unblock,
            Action::Report => core::Action::Report,
            Action::DeleteAccount => core::Action::DeleteAccount,
            Action::RegisterPush => core::Action::RegisterPush,
            Action::PublishPrekeys => core::Action::PublishPrekeys,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group_message() -> core::Message {
        core::Message {
            msg_id: "m".into(),
            peer: "p".into(),
            group: Some("g".into()),
            outgoing: true,
            text: "hi".into(),
            at: 5,
            delivery: Some(core::Delivery::Sent),
            attachment: None,
            missed: 2,
            delivered: 1,
            recipients: 3,
        }
    }

    #[test]
    fn a_groups_message_reaches_the_apps_with_its_group_and_counts() {
        let Effect::MessageAdded { message } =
            Effect::of(core::Effect::MessageAdded(group_message()))
        else {
            panic!("not a message");
        };
        assert_eq!(message.group.as_deref(), Some("g"));
        assert_eq!(message.peer, "p");
        assert_eq!(
            (message.missed, message.delivered, message.recipients),
            (2, 1, 3)
        );
        assert_eq!(message.delivery, Some(Delivery::Sent));
    }

    #[test]
    fn a_body_for_the_hide_carrier_reaches_the_shell_whole() {
        let asked = core::Effect::Carry {
            req: 9,
            path: "/sync".into(),
            body: vec![7; 1024],
            wait_ms: 75_000,
        };
        assert_eq!(
            Effect::of(asked),
            Effect::Carry {
                req: 9,
                path: "/sync".into(),
                body: vec![7; 1024],
                wait_ms: 75_000,
            }
        );
    }

    #[test]
    fn an_upload_names_the_blob_the_store_holds() {
        let asked = core::Effect::Upload {
            job: 4,
            url: "https://media.example/up/1".into(),
            headers: vec![("content-length".into(), "3133".into())],
            key: "media/c/m".into(),
            msg_id: Some("m".into()),
        };
        assert_eq!(
            Effect::of(asked),
            Effect::Upload {
                job: 4,
                url: "https://media.example/up/1".into(),
                headers: vec![Header {
                    name: "content-length".into(),
                    value: "3133".into(),
                }],
                key: "media/c/m".into(),
                msg_id: Some("m".into()),
            }
        );
    }

    #[test]
    fn what_changes_in_a_group_is_told_to_the_apps() {
        assert_eq!(
            Effect::of(core::Effect::GroupsChanged),
            Effect::GroupsChanged
        );
        assert_eq!(
            Effect::of(core::Effect::GroupInvitesChanged),
            Effect::GroupInvitesChanged
        );
        assert_eq!(
            Effect::of(core::Effect::NotifyGroup { group: "g".into() }),
            Effect::NotifyGroup { group: "g".into() }
        );
        assert_eq!(
            Effect::of(core::Effect::MessageReceipts {
                msg_id: "m".into(),
                delivered: 1,
                of: 3,
            }),
            Effect::MessageReceipts {
                msg_id: "m".into(),
                delivered: 1,
                recipients: 3,
            }
        );
    }

    #[test]
    fn a_groups_file_says_which_group_it_is_in() {
        assert_eq!(
            Effect::of(core::Effect::MediaReady {
                peer: "p".into(),
                group: Some("g".into()),
                msg_id: "m".into(),
            }),
            Effect::MediaReady {
                peer: "p".into(),
                msg_id: "m".into(),
                group: Some("g".into()),
            }
        );
        assert_eq!(
            Effect::of(core::Effect::MediaFailed {
                peer: "p".into(),
                group: Some("g".into()),
                msg_id: "m".into(),
                reason: core::MediaFailure::Gone,
            }),
            Effect::MediaFailed {
                peer: "p".into(),
                msg_id: "m".into(),
                reason: MediaFailure::Gone,
                group: Some("g".into()),
            }
        );
        assert_eq!(
            Effect::of(core::Effect::MediaReady {
                peer: "p".into(),
                group: None,
                msg_id: "m".into(),
            }),
            Effect::MediaReady {
                peer: "p".into(),
                msg_id: "m".into(),
                group: None,
            }
        );
    }

    // An app names an action back to the core, to ask what to say of its
    // failure: each goes over as itself.
    #[test]
    fn every_action_is_named_back_to_the_core_as_itself() {
        let all = [
            core::Action::SignIn,
            core::Action::SetUsername,
            core::Action::Invite,
            core::Action::Accept,
            core::Action::Cancel,
            core::Action::Remove,
            core::Action::Block,
            core::Action::Unblock,
            core::Action::Report,
            core::Action::DeleteAccount,
            core::Action::RegisterPush,
            core::Action::PublishPrekeys,
            core::Action::GroupCreate,
            core::Action::GroupInvite,
            core::Action::GroupCancel,
            core::Action::GroupAccept,
            core::Action::GroupDecline,
            core::Action::GroupRemove,
            core::Action::GroupHandOver,
            core::Action::GroupLeave,
        ];
        for action in all {
            assert_eq!(core::Action::from(Action::of(action)), action);
        }
    }

    #[test]
    fn every_action_on_a_group_is_answered_by_name() {
        let pairs = [
            (core::Action::GroupCreate, Action::GroupCreate),
            (core::Action::GroupInvite, Action::GroupInvite),
            (core::Action::GroupCancel, Action::GroupCancel),
            (core::Action::GroupAccept, Action::GroupAccept),
            (core::Action::GroupDecline, Action::GroupDecline),
            (core::Action::GroupRemove, Action::GroupRemove),
            (core::Action::GroupHandOver, Action::GroupHandOver),
            (core::Action::GroupLeave, Action::GroupLeave),
        ];
        for (from, to) in pairs {
            assert_eq!(
                Effect::of(core::Effect::ActionStarted {
                    action: from,
                    ask: 7
                }),
                Effect::ActionStarted { action: to, ask: 7 }
            );
            assert_eq!(
                Effect::of(core::Effect::ActionDone {
                    action: from,
                    ask: 7
                }),
                Effect::ActionDone { action: to, ask: 7 }
            );
            assert_eq!(
                Effect::of(core::Effect::ActionFailed {
                    action: from,
                    status: 409,
                    code: "GROUP_FULL".into(),
                    ask: 7,
                }),
                Effect::ActionFailed {
                    action: to,
                    status: 409,
                    code: "GROUP_FULL".into(),
                    ask: 7,
                }
            );
        }
    }

    #[test]
    fn a_group_is_shown_with_its_members_and_its_invitations() {
        let view = GroupView::from(core::GroupView {
            id: "g".into(),
            name: Some("Friends".into()),
            admin: Some("a".into()),
            members: vec![core::GroupMemberView {
                id: "a".into(),
                username: Some("ana".into()),
                me: true,
                friend: false,
                verified: false,
                blocked: true,
                media_allowed: vec![core::MediaKind::Image],
            }],
            invited: vec![core::GroupInviteeView {
                id: "b".into(),
                username: None,
                sent_at: 7,
            }],
            unread: 4,
            left: false,
            frozen: true,
        });
        assert_eq!(view.name.as_deref(), Some("Friends"));
        assert_eq!(view.admin.as_deref(), Some("a"));
        assert_eq!(
            view.members,
            vec![GroupMemberView {
                id: "a".into(),
                username: Some("ana".into()),
                me: true,
                friend: false,
                verified: false,
                blocked: true,
                media_allowed: vec![MediaKind::Image],
            }]
        );
        assert_eq!(
            view.invited,
            vec![GroupInviteeView {
                id: "b".into(),
                username: None,
                sent_at: 7,
            }]
        );
        assert_eq!((view.unread, view.left, view.frozen), (4, false, true));

        let invite = GroupInviteView::from(core::GroupInviteView {
            group: "g".into(),
            from: "a".into(),
            from_username: Some("ana".into()),
            members: 3,
            sent_at: 9,
        });
        assert_eq!(
            invite,
            GroupInviteView {
                group: "g".into(),
                from: "a".into(),
                from_username: Some("ana".into()),
                members: 3,
                sent_at: 9,
            }
        );
    }
}
