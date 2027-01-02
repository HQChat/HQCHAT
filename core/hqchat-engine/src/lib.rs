//! The HQChat client as a sans-IO engine (docs/architecture/core-wiring.md).
//!
//! A shell (Swift, Kotlin, the TS bot) owns one [`Engine`] per profile. It
//! sends commands — user actions and I/O results — and carries out the
//! [`Effect`]s each returns: HTTP requests, socket opens and writes, timers,
//! UI updates. The engine never touches a socket, a file or the clock; it
//! reaches the hardware key and storage through two synchronous callbacks,
//! [`KeyVault`] and [`Store`]. In normal use no secret key, ratchet state or
//! root key crosses this API; the exceptions are an import (the old app's
//! secrets come in, once), the vault's ECDH result, and the Node software
//! vault's `deviceKey`, which the bot must keep somewhere.

mod auth;
mod convo;
mod core;
mod directory;
mod effect;
mod engine;
mod fanout;
mod group;
mod hide_link;
mod hide_profile;
mod hide_sender;
mod http;
mod import;
mod jitter;
mod media;
mod net;
mod pending;
mod persist;
mod ports;
mod roster;
mod schedule;
mod slots;
pub mod software;
mod types;
pub mod words;

pub use directory::safety_number;
pub use effect::{Action, CloseReason, ConnState, Effect, Endpoint, Method, UnlockReason};
pub use engine::Engine;
pub use hqchat_protocol::media::MediaKind;
pub use import::{
    Import, ImportIdentity, ImportMessage, ImportPeer, ImportPending, ImportPrekeys, ImportSchedule,
};
pub use net::hqn_key_fingerprint;
pub use ports::{FileSource, KeyVault, Store, StoreError, Tier, VaultError};
pub use schedule::{build_tree, seeded_record};
pub use types::{
    Attachment, Config, CoreError, Delivery, Device, FriendView, GroupInviteView, GroupInviteeView,
    GroupMemberView, GroupView, InviteView, MediaFailure, MediaSummary, Message, Mode,
    ModerationKey, NetworkInfo, OutgoingFile, PushToken, ReportInput, SentInviteView,
};

/// Hide mode's sending rule on paper: the requests a session would make,
/// with no network, for studying their shape.
pub mod shape {
    pub use crate::hide_sender::{Seeded, Shot, Write, simulate};
}

/// The version of this API; shells check it at startup against the bindings
/// they were generated with.
pub const CORE_API_VERSION: u32 = 1;
