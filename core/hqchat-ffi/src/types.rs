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
}

/// The operator's public moderation key, as the app ships it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ModerationKey {
    /// Names the key, so a rotated one can be told apart.
    pub id: u32,
    /// Its HQC public key.
    pub public: Vec<u8>,
}

impl From<Config> for core::Config {
    fn from(c: Config) -> Self {
        core::Config {
            server_url: c.server_url,
            profile_id: c.profile_id,
            // The apps take hqn/1 whenever the server offers it.
            allow_hqn: true,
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
}

/// A message as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Message {
    /// Shared by both sides.
    pub msg_id: String,
    /// The friend's id.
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
}

/// What a media file holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MediaKind {
    /// A JPEG picture.
    Image,
    /// AV1 and AAC in fragmented MP4.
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

/// A report about a friend's messages.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ReportInput {
    /// The reported friend.
    pub peer: String,
    /// The reason chosen.
    pub reason: String,
    /// The one message, sent by the friend, whose text is the excerpt.
    pub msg_id: Option<String>,
    /// What the user added.
    pub note: Option<String>,
    /// Block them too, once the report is filed.
    pub block: bool,
}

impl From<ReportInput> for core::ReportInput {
    fn from(r: ReportInput) -> Self {
        core::ReportInput {
            peer: r.peer,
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
    /// The server accepted an action.
    ActionDone {
        /// Which.
        action: Action,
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
    /// PUT `body` to `url` with exactly these headers, no cookie and no
    /// authorization; answer with `on_uploaded`.
    Upload {
        /// Correlates the answer.
        job: u64,
        /// A presigned `https://` URL.
        url: String,
        /// The headers to send, and no others.
        headers: Vec<Header>,
        /// The sealed blob.
        body: Vec<u8>,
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
    /// GET bytes `start..start + len` of `url` with a `Range` header, no
    /// cookie and no authorization; answer with `on_downloaded`: 206 and
    /// exactly those bytes, or 200 and the whole blob from a server that
    /// ignores ranges.
    DownloadRange {
        /// Correlates the answer.
        job: u64,
        /// An `https://` URL on the media domain.
        url: String,
        /// The first byte.
        start: u64,
        /// How many bytes.
        len: u64,
        /// The whole blob's length: status 0 for a 200 past it.
        max_bytes: u64,
    },
    /// The ranges asked for with `stream_media` under `ticket` are here and
    /// checked: read them with `media_parts`.
    MediaRangesReady {
        /// The friend.
        peer: String,
        /// The message carrying the video.
        msg_id: String,
        /// The app's ticket.
        ticket: u64,
    },
    /// A file is on this device and checked: read it with `media_content`.
    MediaReady {
        /// The friend.
        peer: String,
        /// The message.
        msg_id: String,
    },
    /// A file could not be fetched.
    MediaFailed {
        /// The friend.
        peer: String,
        /// The message.
        msg_id: String,
        /// Why.
        reason: MediaFailure,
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

impl From<core::Effect> for Effect {
    fn from(e: core::Effect) -> Self {
        match e {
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
            core::Effect::ActionDone { action } => Effect::ActionDone {
                action: action.into(),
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
            } => Effect::ActionFailed {
                action: action.into(),
                status,
                code,
            },
            core::Effect::AccountDeleted => Effect::AccountDeleted,
            core::Effect::Dropped { reason } => Effect::Dropped { reason },
            core::Effect::StorageFailed { reason } => Effect::StorageFailed { reason },
            core::Effect::Upload {
                job,
                url,
                headers,
                body,
            } => Effect::Upload {
                job,
                url,
                headers: headers
                    .into_iter()
                    .map(|(name, value)| Header { name, value })
                    .collect(),
                body,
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
            core::Effect::DownloadRange {
                job,
                url,
                start,
                len,
                max_bytes,
            } => Effect::DownloadRange {
                job,
                url,
                start,
                len,
                max_bytes,
            },
            core::Effect::MediaRangesReady {
                peer,
                msg_id,
                ticket,
            } => Effect::MediaRangesReady {
                peer,
                msg_id,
                ticket,
            },
            core::Effect::MediaReady { peer, msg_id } => Effect::MediaReady { peer, msg_id },
            core::Effect::MediaFailed {
                peer,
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
            },
        }
    }
}

impl From<core::Action> for Action {
    fn from(a: core::Action) -> Self {
        match a {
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
