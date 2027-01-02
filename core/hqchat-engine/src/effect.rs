//! What a command asks the shell to do.

use crate::ports::Tier;
use crate::types::{Delivery, MediaFailure, Message};

/// An HTTP method.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// GET.
    Get,
    /// POST.
    Post,
}

/// Where to open a connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
    /// Raw TCP for hqn/1: the engine runs Noise and MQTT inside it.
    Tcp {
        /// Host: an address when the server gave the gateway's, else a name.
        host: String,
        /// Port.
        port: u16,
    },
    /// A WebSocket the shell opens with the platform TLS and its SPKI
    /// pinning; the engine runs MQTT inside it, sealed by Noise when the
    /// WebSocket is the gateway's.
    Wss {
        /// `wss://<domain>/mqtt`, or the gateway's path on the same domain.
        url: String,
    },
}

/// Why a connection closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseReason {
    /// The engine asked for it.
    Requested,
    /// The peer closed it.
    Remote,
    /// The network failed; the message is for logs.
    Failed(String),
}

/// A user action that goes to the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Sign-in or credential refresh.
    SignIn,
    /// Claiming a username.
    SetUsername,
    /// Sending a friend request.
    Invite,
    /// Accepting one.
    Accept,
    /// Withdrawing a request sent, or declining one received.
    Cancel,
    /// Removing a friend.
    Remove,
    /// Blocking a user.
    Block,
    /// Lifting a block.
    Unblock,
    /// Filing a report.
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
    /// Removing a member from a group.
    GroupRemove,
    /// Handing a group over to another member.
    GroupHandOver,
    /// Leaving a group.
    GroupLeave,
}

/// Why the engine needs the user to unlock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnlockReason {
    /// To sign in.
    SignIn,
    /// To send a message.
    Send,
    /// To read messages that arrived while locked.
    Read,
}

/// The link to the broker, for the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnState {
    /// No link.
    Offline,
    /// Signing in over REST.
    Authenticating,
    /// Dialling the broker.
    Connecting,
    /// CONNACK received; messages flow.
    Connected,
}

/// One thing for the shell to do. Effects are returned in order and carried
/// out in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    /// Make one HTTPS request to the home server; answer with `Engine::on_http`.
    Http {
        /// Correlates the answer.
        req: u64,
        /// Method.
        method: Method,
        /// Path on the home server, e.g. `/auth/init`.
        path: String,
        /// The session bearer token to send as `Authorization: Bearer …`.
        authorization: Option<String>,
        /// JSON body, empty for GET.
        body: Vec<u8>,
    },
    /// Post one body of the hide carrier to the home server: `POST` to
    /// `path` with `content-type: application/octet-stream`, no
    /// authorization and no cookie. Answer with `Engine::on_http`, the
    /// status 0 when no answer came within `wait_ms`.
    Carry {
        /// Correlates the answer.
        req: u64,
        /// Path on the home server.
        path: String,
        /// The body: sealed bytes, sent as they are.
        body: Vec<u8>,
        /// How long to wait for the answer, in milliseconds: the gateway
        /// may hold one.
        wait_ms: u32,
    },
    /// Open a connection; answer with `Engine::on_opened` or `on_closed`.
    Open {
        /// Names the connection in later effects and commands.
        conn: u64,
        /// Where.
        endpoint: Endpoint,
    },
    /// Write bytes to an open connection.
    Write {
        /// Which connection.
        conn: u64,
        /// The bytes, already framed and encrypted.
        bytes: Vec<u8>,
    },
    /// Close a connection.
    Close {
        /// Which connection.
        conn: u64,
    },
    /// Call `Engine::tick` at (or after) this time, in milliseconds.
    Timer {
        /// Unix milliseconds.
        at: i64,
    },
    /// Prompt the user, then call `Engine::unlock`.
    NeedUnlock {
        /// What for, to word the prompt.
        reason: UnlockReason,
    },
    /// A message to show: sent by the user or received.
    MessageAdded(Message),
    /// An outgoing message's delivery moved forward.
    MessageStatus {
        /// The message.
        msg_id: String,
        /// Its new status.
        status: Delivery,
    },
    /// One more member confirmed an outgoing message of a group, or one
    /// fewer is counted.
    MessageReceipts {
        /// The message.
        msg_id: String,
        /// How many members confirmed it.
        delivered: u32,
        /// How many members it was sealed for.
        of: u32,
    },
    /// A message for a group arrived while locked: tell the user, naming the
    /// group and nobody.
    NotifyGroup {
        /// The group.
        group: String,
    },
    /// The friend list changed; read `Engine::friends`.
    FriendsChanged,
    /// The pending invites changed, either way; read `Engine::invites` and
    /// `Engine::sent_invites`.
    InvitesChanged,
    /// A group changed, or the list of them; read `Engine::groups`.
    GroupsChanged,
    /// The invitations to groups changed; read `Engine::group_invites`.
    GroupInvitesChanged,
    /// A command took up a user action. Its answer, `ActionDone` or
    /// `ActionFailed`, carries the same `ask`: two of one kind under way at
    /// once are told apart by it.
    ActionStarted {
        /// Which action.
        action: Action,
        /// This command's number, never 0.
        ask: u64,
    },
    /// A user action the server accepted.
    ActionDone {
        /// Which action.
        action: Action,
        /// The number of the command that led to it (`ActionStarted`); 0
        /// when the core did it on its own.
        ask: u64,
    },
    /// A friend came online or went offline.
    PresenceChanged {
        /// The friend's id.
        peer: String,
        /// Online.
        online: bool,
    },
    /// A friend proved a new session to replace the one held with them
    /// ("reset secure session"). The old one stands until the user calls
    /// `Engine::accept_reset` or `Engine::decline_reset`.
    ResetRequested {
        /// The friend's id.
        peer: String,
    },
    /// A friend's current prekey period is not live on this device's clock:
    /// the clock is likely wrong by more than an hour. Ask the user to check
    /// it; what waits for the friend failed and is retried later.
    ClockSkew {
        /// The friend's id.
        peer: String,
    },
    /// The link's state changed.
    Connection(ConnState),
    /// The device key's tier changed (a TPM appeared, biometrics removed).
    TierChanged(Tier),
    /// Show a notification. Never carries content.
    Notify {
        /// The friend it is from, or `None` for a first contact that arrived
        /// while locked: anyone can publish an init naming any friend, so it
        /// names no one until the friend proves its key.
        peer: Option<String>,
    },
    /// A user action the server refused or could not be reached for, or that
    /// the core refused before sending.
    ActionFailed {
        /// Which action.
        action: Action,
        /// The HTTP status; 0 when the server could not be reached or the core
        /// refused (then `code` says why).
        status: u16,
        /// The server's `error` code, or the core's; empty when there is none.
        code: String,
        /// The number of the command that led to it (`ActionStarted`); 0
        /// when the core did it on its own.
        ask: u64,
    },
    /// The account is deleted on the server and this profile's data is gone.
    AccountDeleted,
    /// An inbound frame was dropped, for the protocol log.
    Dropped {
        /// Why, as the TS and Swift clients word it.
        reason: String,
    },
    /// The store refused a write: warn the user, since what was not saved
    /// (a message, a session, the outbox) is lost if the app stops now.
    StorageFailed {
        /// What could not be saved, and why.
        reason: String,
    },
    /// PUT the blob the store holds under `key` to `url`, with exactly these
    /// headers and no others (no cookie, no authorization: the URL is
    /// presigned). The shell sends it from where its store keeps it, so a
    /// large blob is never held whole. Answer with `Engine::on_uploaded`.
    Upload {
        /// Correlates the answer.
        job: u64,
        /// A presigned `https://` URL on the storage endpoint.
        url: String,
        /// Header names and values, sent as given.
        headers: Vec<(String, String)>,
        /// The store's key of the sealed blob.
        key: String,
        /// The message whose file this is, so an app can show how far the
        /// upload is; none for a file that is no message's.
        msg_id: Option<String>,
    },
    /// GET `url`, with no cookie and no authorization, reading at most
    /// `max_bytes`: stop and answer status 0 past it. Answer with
    /// `Engine::on_downloaded`.
    Download {
        /// Correlates the answer.
        job: u64,
        /// An `https://` URL on the media domain.
        url: String,
        /// The blob's length as the pointer states it.
        max_bytes: u64,
    },
    /// A file is on this device and checked: read it with
    /// `Engine::media_content`.
    MediaReady {
        /// The friend; for a file of a group, the member who sent it.
        peer: String,
        /// The group, for a file of one.
        group: Option<String>,
        /// The message carrying it.
        msg_id: String,
    },
    /// A file could not be fetched.
    MediaFailed {
        /// The friend; for a file of a group, the member who sent it.
        peer: String,
        /// The group, for a file of one.
        group: Option<String>,
        /// The message carrying it.
        msg_id: String,
        /// Why.
        reason: MediaFailure,
    },
}
