//! The HQChat Engine for Swift and Kotlin, through uniffi. The apps
//! implement [`KeyVault`] (Secure Enclave, Android Keystore, TPM) and
//! [`Store`] (their own storage), create one [`Engine`] per profile, send it
//! commands and carry out the [`Effect`]s it returns.
//!
//! The types mirror `hqchat-engine`'s one for one, so this crate is the only
//! one that knows about bindings. In normal use no secret key, ratchet state
//! or root key crosses this API; the exceptions are an import (the old app's
//! secrets come in, once) and the vault's ECDH result, which the shell
//! computes for the engine.

use std::sync::Arc;

use hqchat_engine as core;

mod import;
mod media;
mod safety;
mod types;
mod video;

pub use import::{
    ImportChain, ImportData, ImportInit, ImportMessageData, ImportOneTimeKey, ImportPeerData,
    ImportPendingData, ImportPrekeysData, ImportScheduleData, ImportSentData, ImportSessionData,
    ImportSkippedKey,
};

pub use media::*;
pub use safety::*;
pub use types::*;

uniffi::setup_scaffolding!();

/// The version of this API; shells check it against the bindings they ship.
#[uniffi::export]
pub fn core_api_version() -> u32 {
    core::CORE_API_VERSION
}

/// What to tell the person when `action` failed with `status` and `code`
/// (`Effect::ActionFailed`): the same words on every app, and never the
/// code or the status as they came.
#[uniffi::export]
pub fn failure_words(action: Action, status: u16, code: String) -> String {
    core::words::failure_words(action.into(), status, &code).to_owned()
}

/// What to tell the person when no answer to an action came in time.
#[uniffi::export]
pub fn no_answer_words() -> String {
    core::words::NO_ANSWER.to_owned()
}

/// One thing a report can be about.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ReportCategory {
    /// What goes in `ReportInput::reason`.
    pub id: String,
    /// What the person reads.
    pub label: String,
}

/// What a report can be about, in the order a screen lists it: the
/// categories the server takes.
#[uniffi::export]
pub fn report_categories() -> Vec<ReportCategory> {
    core::words::REPORT_CATEGORIES
        .iter()
        .map(|c| ReportCategory {
            id: c.id.to_owned(),
            label: c.label.to_owned(),
        })
        .collect()
}

/// The device key: a P-256 key that never leaves the chip. Sealing needs
/// only the public key; opening needs one `agree`.
#[uniffi::export(with_foreign)]
pub trait KeyVault: Send + Sync {
    /// Creates the device key if there is none; returns the tier it got.
    fn create(&self) -> Result<Tier, VaultError>;
    /// The device public key, 65-byte uncompressed P-256.
    fn device_public_key(&self) -> Result<Vec<u8>, VaultError>;
    /// One ECDH with `ephemeral_public` (65 bytes), under the context the
    /// shell authenticated before `Engine::unlock`. Returns 32 bytes.
    fn agree(&self, ephemeral_public: Vec<u8>) -> Result<Vec<u8>, VaultError>;
    /// A 32-byte secret kept beside the device key, bound to this device. It
    /// joins the ECDH secret in sealing `state`, so the identity does not
    /// rest on P-256 alone; the user's gate stays on the device key.
    fn state_secret(&self) -> Result<Vec<u8>, VaultError>;
    /// The device key's tier.
    fn tier(&self) -> Tier;
}

/// Opaque blobs by key; everything is already sealed.
#[uniffi::export(with_foreign)]
pub trait Store: Send + Sync {
    /// The blob under `key`.
    fn get(&self, key: String) -> Option<Vec<u8>>;
    /// Stores `value` under `key`, durably.
    fn put(&self, key: String, value: Vec<u8>) -> Result<(), StoreError>;
    /// Adds `value` to the end of the blob under `key`, making the blob when
    /// there is none, durably: how a sealed video is written a run at a time.
    fn append(&self, key: String, value: Vec<u8>) -> Result<(), StoreError>;
    /// Removes the blob under `key`.
    fn delete(&self, key: String);
    /// Every key starting with `prefix`, sorted.
    fn list(&self, prefix: String) -> Vec<String>;
}

struct VaultAdapter(Arc<dyn KeyVault>);

impl core::KeyVault for VaultAdapter {
    fn create(&self) -> Result<core::Tier, core::VaultError> {
        self.0.create().map(Into::into).map_err(Into::into)
    }
    fn device_public_key(&self) -> Result<Vec<u8>, core::VaultError> {
        self.0.device_public_key().map_err(Into::into)
    }
    fn agree(&self, ephemeral_public: Vec<u8>) -> Result<Vec<u8>, core::VaultError> {
        self.0.agree(ephemeral_public).map_err(Into::into)
    }
    fn state_secret(&self) -> Result<Vec<u8>, core::VaultError> {
        self.0.state_secret().map_err(Into::into)
    }
    fn tier(&self) -> core::Tier {
        self.0.tier().into()
    }
}

struct StoreAdapter(Arc<dyn Store>);

impl core::Store for StoreAdapter {
    fn get(&self, key: String) -> Option<Vec<u8>> {
        self.0.get(key)
    }
    fn put(&self, key: String, value: Vec<u8>) -> Result<(), core::StoreError> {
        self.0
            .put(key, value)
            .map_err(|StoreError::Write { reason }| core::StoreError::Write(reason))
    }
    fn append(&self, key: String, value: Vec<u8>) -> Result<(), core::StoreError> {
        self.0
            .append(key, value)
            .map_err(|StoreError::Write { reason }| core::StoreError::Write(reason))
    }
    fn delete(&self, key: String) {
        self.0.delete(key)
    }
    fn list(&self, prefix: String) -> Vec<String> {
        self.0.list(prefix)
    }
}

/// A file on the disk, read a piece at a time for the engine to seal.
struct FileAt {
    file: std::fs::File,
    total: u64,
}

impl FileAt {
    fn open(path: &str) -> Result<Self, core::CoreError> {
        let unreadable =
            |e: std::io::Error| core::CoreError::State(format!("the file could not be read: {e}"));
        let file = std::fs::File::open(path).map_err(unreadable)?;
        let total = file.metadata().map_err(unreadable)?.len();
        Ok(FileAt { file, total })
    }
}

impl core::FileSource for FileAt {
    fn total(&self) -> u64 {
        self.total
    }
    fn read(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        std::io::Read::read(&mut self.file, buf).map_err(|e| e.to_string())
    }
}

/// The client, one per profile. Every call returns without blocking on I/O;
/// `now` is Unix milliseconds on the device clock.
#[derive(uniffi::Object)]
pub struct Engine {
    inner: core::Engine,
}

fn effects(e: Vec<core::Effect>) -> Vec<Effect> {
    e.into_iter().map(Effect::of).collect()
}

#[uniffi::export]
impl Engine {
    /// An engine for one profile over the shell's vault and store.
    #[uniffi::constructor]
    pub fn new(
        config: Config,
        vault: Arc<dyn KeyVault>,
        store: Arc<dyn Store>,
    ) -> Result<Arc<Self>, CoreError> {
        let inner = core::Engine::new(
            config.into(),
            Arc::new(VaultAdapter(vault)),
            Arc::new(StoreAdapter(store)),
        )?;
        Ok(Arc::new(Self { inner }))
    }

    /// Creates the device key and a new identity, whose prekey schedule
    /// starts in the week of `now` (milliseconds).
    pub fn create_identity(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.create_identity(now)?))
    }
    /// Brings another implementation's identity, prekeys, friends, sessions,
    /// history and unopened frames into this profile, which must have no
    /// identity yet; then opens those frames. All or nothing.
    pub fn import_state(&self, data: ImportData, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.import(data.into_import(now)?, now)?))
    }
    /// Starts (and resumes): signs in, connects, re-reads what changed.
    pub fn start(&self, now: i64, network: NetworkInfo) -> Vec<Effect> {
        effects(self.inner.start(now, network.into()))
    }
    /// The shell authenticated the user.
    pub fn unlock(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.unlock(now)?))
    }
    /// After `unlock` failed with `LegacyIdentity` and the user agreed: a
    /// new identity, the history kept read-only, then what `unlock` does.
    pub fn rekey_legacy(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.rekey_legacy(now)?))
    }
    /// Forget the opened secrets.
    pub fn lock(&self) -> Vec<Effect> {
        effects(self.inner.lock())
    }
    /// A timer fired, or the app resumed.
    pub fn tick(&self, now: i64) -> Vec<Effect> {
        effects(self.inner.tick(now))
    }
    /// Sends `text` to a friend.
    pub fn send_text(
        &self,
        peer: String,
        text: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.send_text(peer, text, now)?))
    }
    /// Sends a file, already converted in the sandbox: sealed, kept here,
    /// uploaded, then its pointer sent. `retry` takes a failed upload up again.
    /// A file that names its `path` is read from the disk a piece at a time.
    pub fn send_file(
        &self,
        peer: String,
        file: OutgoingFile,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let Some(path) = file.path.clone() else {
            return Ok(effects(self.inner.send_file(peer, file.into(), now)?));
        };
        let mut source = FileAt::open(&path)?;
        Ok(effects(self.inner.send_file_from(
            peer,
            file.into(),
            &mut source,
            now,
        )?))
    }
    /// Brings a message's file to this device: `MediaReady` or `MediaFailed`
    /// follows.
    pub fn fetch_media(&self, peer: String, msg_id: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.fetch_media(peer, msg_id)?))
    }
    /// A message's file, opened from the sealed copy on this device. Decode
    /// it in the media sandbox, never with a platform decoder.
    pub fn media_content(&self, peer: String, msg_id: String) -> Result<Vec<u8>, CoreError> {
        Ok(self.inner.media_content(peer, msg_id)?)
    }
    /// Allows or revokes one type of media from a friend. Before, nothing of
    /// theirs is fetched, opened or previewed; allowing fetches what recently
    /// arrived of that type, video excepted.
    pub fn set_media_allowed(
        &self,
        peer: String,
        kind: MediaKind,
        allowed: bool,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.set_media_allowed(
            peer,
            kind.into(),
            allowed,
            now,
        )?))
    }
    /// The answer to `Effect::Upload`: its status, 0 when it failed.
    pub fn on_uploaded(&self, job: u64, status: u16, now: i64) -> Vec<Effect> {
        effects(self.inner.on_uploaded(job, status, now))
    }
    /// The answer to `Effect::Download`: its status (0 when it failed or ran
    /// past `max_bytes`) and the body.
    pub fn on_downloaded(&self, job: u64, status: u16, body: Vec<u8>) -> Vec<Effect> {
        effects(self.inner.on_downloaded(job, status, body))
    }
    /// Resends a failed message under its id.
    pub fn retry(&self, msg_id: String, now: i64) -> Vec<Effect> {
        effects(self.inner.retry(msg_id, now))
    }
    /// Sends a friend request.
    pub fn invite(&self, username: String) -> Vec<Effect> {
        effects(self.inner.invite(username))
    }
    /// Accepts a friend request.
    pub fn accept(&self, peer: String) -> Vec<Effect> {
        effects(self.inner.accept(peer))
    }
    /// Removes a friend.
    pub fn remove(&self, peer: String) -> Vec<Effect> {
        effects(self.inner.remove(peer))
    }
    /// Blocks a user.
    pub fn block(&self, peer: String) -> Vec<Effect> {
        effects(self.inner.block(peer))
    }
    /// Lifts a block; the friendship is not restored.
    pub fn unblock(&self, peer: String) -> Vec<Effect> {
        effects(self.inner.unblock(peer))
    }
    /// Forgets a vanished identity and its conversation, on this device.
    pub fn forget(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.forget(peer)?))
    }
    /// Steps the ratchet with `peer` on the next message sent.
    pub fn rotate_keys(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.rotate_keys(peer)?))
    }
    /// Starts the session with `peer` again; the friend is asked to accept.
    pub fn reset_session(&self, peer: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.reset_session(peer, now)?))
    }
    /// Accepts the reset `peer` asked for.
    pub fn accept_reset(&self, peer: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.accept_reset(peer, now)?))
    }
    /// Declines the reset `peer` asked for; the session stands.
    pub fn decline_reset(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.decline_reset(peer)?))
    }
    /// Marks the conversation with `peer` read.
    pub fn mark_read(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.mark_read(peer)?))
    }
    /// Reports a friend's messages.
    pub fn report(&self, report: ReportInput) -> Vec<Effect> {
        effects(self.inner.report(report.into()))
    }
    /// Claims a username.
    pub fn set_username(&self, username: String) -> Vec<Effect> {
        effects(self.inner.set_username(username))
    }
    /// Deletes the account, then this profile's data.
    pub fn delete_account(&self) -> Vec<Effect> {
        effects(self.inner.delete_account())
    }
    /// Registers for push wake-ups.
    pub fn register_push(&self, token: PushToken) -> Vec<Effect> {
        effects(self.inner.register_push(token.into()))
    }
    /// A page of a conversation, newest last.
    pub fn history(
        &self,
        peer: String,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<Message>, CoreError> {
        Ok(self
            .inner
            .history(peer, before, limit)?
            .into_iter()
            .map(Into::into)
            .collect())
    }
    /// Creates a group with this user as its admin and only member; the
    /// name is sealed for its members and never reaches the server.
    pub fn create_group(&self, name: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.create_group(name)?))
    }
    /// Renames a group; for its admin.
    pub fn rename_group(
        &self,
        group: String,
        name: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.rename_group(group, name, now)?))
    }
    /// Invites a friend to a group; for its admin.
    pub fn invite_to_group(&self, group: String, peer: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.invite_to_group(group, peer)?))
    }
    /// Withdraws an invitation nobody answered; for the admin.
    pub fn cancel_group_invite(
        &self,
        group: String,
        peer: String,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.cancel_group_invite(group, peer)?))
    }
    /// Removes a member; for the admin.
    pub fn remove_from_group(
        &self,
        group: String,
        member: String,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.remove_from_group(group, member)?))
    }
    /// Hands the admin role to a member; for the admin.
    pub fn hand_over_group(&self, group: String, to: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.hand_over_group(group, to)?))
    }
    /// Accepts an invitation to a group.
    pub fn accept_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.accept_group(group)?))
    }
    /// Declines an invitation to a group.
    pub fn decline_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.decline_group(group)?))
    }
    /// Leaves a group. Its history stays, read-only, until `forget_group`.
    pub fn leave_group(&self, group: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.leave_group(group, now)?))
    }
    /// Sends a text to a group: sealed once for each member.
    pub fn send_group_text(
        &self,
        group: String,
        text: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.send_group_text(group, text, now)?))
    }
    /// Sends a converted file to a group: uploaded once, then its pointer
    /// goes to each member. Nobody deletes it from the server.
    pub fn send_group_file(
        &self,
        group: String,
        file: OutgoingFile,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let Some(path) = file.path.clone() else {
            return Ok(effects(self.inner.send_group_file(
                group,
                file.into(),
                now,
            )?));
        };
        let mut source = FileAt::open(&path)?;
        Ok(effects(self.inner.send_group_file_from(
            group,
            file.into(),
            &mut source,
            now,
        )?))
    }
    /// Brings the file of a group's message to this device, as `fetch_media`
    /// does for a friend's.
    pub fn fetch_group_media(
        &self,
        group: String,
        msg_id: String,
    ) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.fetch_group_media(group, msg_id)?))
    }
    /// The file of a group's message, opened from the sealed copy on this
    /// device. Decode it in the media sandbox, never with a platform decoder.
    pub fn group_media_content(&self, group: String, msg_id: String) -> Result<Vec<u8>, CoreError> {
        Ok(self.inner.group_media_content(group, msg_id)?)
    }
    /// A page of a group's messages, newest last.
    pub fn group_history(
        &self,
        group: String,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<Message>, CoreError> {
        Ok(self
            .inner
            .group_history(group, before, limit)?
            .into_iter()
            .map(Into::into)
            .collect())
    }
    /// Marks a group's messages read.
    pub fn mark_group_read(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.mark_group_read(group)?))
    }
    /// Deletes what this device keeps of a group this user is no longer in.
    pub fn forget_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.forget_group(group)?))
    }
    /// The groups, as the UI shows them.
    pub fn groups(&self) -> Vec<GroupView> {
        self.inner.groups().into_iter().map(Into::into).collect()
    }
    /// The invitations to groups waiting for this user's answer.
    pub fn group_invites(&self) -> Vec<GroupInviteView> {
        self.inner
            .group_invites()
            .into_iter()
            .map(Into::into)
            .collect()
    }
    /// The friends, sorted for display.
    pub fn friends(&self) -> Vec<FriendView> {
        self.inner.friends().into_iter().map(Into::into).collect()
    }
    /// Announces presence: offline on going to the background, online back.
    pub fn set_presence(&self, online: bool, now: i64) -> Vec<Effect> {
        effects(self.inner.set_presence(online, now))
    }
    /// This profile's client id, once unlocked.
    pub fn my_id(&self) -> Option<String> {
        self.inner.my_id()
    }
    /// Friend requests sent and not answered yet.
    pub fn sent_invites(&self) -> Vec<SentInviteView> {
        self.inner
            .sent_invites()
            .into_iter()
            .map(Into::into)
            .collect()
    }
    /// Withdraws a request sent, or declines one received.
    pub fn cancel(&self, peer: String) -> Vec<Effect> {
        effects(self.inner.cancel(peer))
    }
    /// Records whether the safety number was compared with `peer`.
    pub fn set_verified(&self, peer: String, verified: bool) -> Result<Vec<Effect>, CoreError> {
        Ok(effects(self.inner.set_verified(peer, verified)?))
    }
    /// Friend requests waiting for an answer.
    pub fn invites(&self) -> Vec<InviteView> {
        self.inner.invites().into_iter().map(Into::into).collect()
    }
    /// The safety number for a friend.
    pub fn fingerprint(&self, peer: String) -> Option<String> {
        self.inner.fingerprint(peer)
    }
    /// The answer to an `Effect::Http`.
    pub fn on_http(&self, req: u64, status: u16, body: Vec<u8>, now: i64) -> Vec<Effect> {
        effects(self.inner.on_http(req, status, body, now))
    }
    /// A connection from `Effect::Open` is up.
    pub fn on_opened(&self, conn: u64, now: i64) -> Vec<Effect> {
        effects(self.inner.on_opened(conn, now))
    }
    /// Bytes arrived on a connection.
    pub fn on_bytes(&self, conn: u64, bytes: Vec<u8>, now: i64) -> Vec<Effect> {
        effects(self.inner.on_bytes(conn, bytes, now))
    }
    /// A connection closed or failed to open.
    pub fn on_closed(&self, conn: u64, reason: CloseReason, now: i64) -> Vec<Effect> {
        effects(self.inner.on_closed(conn, reason.into(), now))
    }
    /// The person chose hide mode, or speed. The link is closed and opened
    /// again in the mode chosen; choosing the mode in use does nothing. The
    /// shell keeps the choice and gives it back in `Config.hide` at the next
    /// start.
    pub fn set_mode(&self, hide: bool, now: i64) -> Vec<Effect> {
        effects(self.inner.set_mode(mode(hide), now))
    }
    /// The device moved to another network.
    pub fn on_network_changed(&self, network: NetworkInfo, now: i64) -> Vec<Effect> {
        effects(self.inner.on_network_changed(network.into(), now))
    }
}
