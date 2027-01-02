//! The engine: one per profile.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::core::Core;
use crate::effect::{Action, CloseReason, Effect};
use crate::import::Import;
use crate::ports::{FileSource, KeyVault, Store, VaultError};
use crate::types::{
    Config, CoreError, FriendView, Message, NetworkInfo, OutgoingFile, PushToken, ReportInput,
};

/// The client. `Send + Sync`: every call takes an internal lock and returns
/// without blocking on I/O, so a shell may call from any thread (Swift wraps
/// it in an actor, Kotlin in a single-thread dispatcher). `now` is Unix
/// milliseconds on the device clock; the engine applies the server offset.
pub struct Engine {
    core: Mutex<Core>,
}

impl Engine {
    /// An engine for one profile, loading what the store holds for it.
    pub fn new(
        config: Config,
        vault: Arc<dyn KeyVault>,
        store: Arc<dyn Store>,
    ) -> Result<Engine, CoreError> {
        Ok(Engine {
            core: Mutex::new(Core::new(config, vault, store)),
        })
    }

    /// The core, even after a panic in another call: every call leaves it
    /// consistent before it can fail.
    fn core(&self) -> MutexGuard<'_, Core> {
        self.core
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Runs `f` and returns the effects it emitted, or its error. A panic
    /// (none should be reachable: the lints forbid every construct that could
    /// raise one) is caught here and becomes an error: across the bindings it
    /// would trap the Swift app (`try!`) or abort the Node process.
    fn run(
        &self,
        f: impl FnOnce(&mut Core) -> Result<(), CoreError>,
    ) -> Result<Vec<Effect>, CoreError> {
        let mut core = self.core();
        core.out.clear();
        // Nothing the app called is being served until a command says so.
        core.ask = 0;
        let result = catch_unwind(AssertUnwindSafe(|| {
            let done = f(&mut core);
            // Whatever the call wrote to a hide link leaves in one go.
            core.hide_flush();
            done
        }));
        let effects = std::mem::take(&mut core.out);
        match result {
            Ok(r) => r.map(|()| effects),
            Err(_) => Err(panicked()),
        }
    }

    /// Runs a command that takes up a user action: it is numbered first
    /// (`Effect::ActionStarted`), and its answer carries the number.
    fn act(
        &self,
        action: Action,
        f: impl FnOnce(&mut Core) -> Result<(), CoreError>,
    ) -> Result<Vec<Effect>, CoreError> {
        self.run(|c| {
            c.started(action);
            f(c)
        })
    }

    /// Runs a read under the same guard as [`Engine::run`].
    fn read<T>(&self, f: impl FnOnce(&mut Core) -> T) -> Result<T, CoreError> {
        let mut core = self.core();
        catch_unwind(AssertUnwindSafe(|| f(&mut core))).map_err(|_| panicked())
    }

    // ── Lifecycle ────────────────────────────────────────────────────────

    /// Creates the device key and a new HQC identity with its prekey
    /// schedule, sealed at rest. Takes seconds (512 HQC key pairs, over
    /// worker threads): call it off the UI thread.
    pub fn create_identity(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        self.run(|c| c.create_identity(now))
    }

    /// Brings another implementation's identity, prekeys and sessions into
    /// this profile, which must have none yet (see [`Import`]).
    pub fn import(&self, import: Import, now: i64) -> Result<Vec<Effect>, CoreError> {
        self.run(|c| c.import(import, now))
    }

    /// Starts working: signs in when unlocked, otherwise asks for an unlock.
    pub fn start(&self, now: i64, network: NetworkInfo) -> Vec<Effect> {
        self.run(|c| {
            c.started = true;
            c.network = Some(network);
            if c.has_identity {
                if c.auth.fresh(now) {
                    // A resume: re-read what may have changed meanwhile.
                    c.sync_directory();
                } else {
                    c.ensure_signed_in(now);
                }
            }
            Ok(())
        })
        .unwrap_or_default()
    }

    /// The shell authenticated the user: open the secrets, drain what
    /// arrived while locked, finish any send that waited.
    pub fn unlock(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        self.run(|c| {
            c.open_state(now)?;
            c.load_media_or_warn();
            c.emit(Effect::FriendsChanged);
            c.drain_pending(now);
            if c.started {
                c.ensure_signed_in(now);
            }
            c.flush_all(now);
            c.retry_uploads();
            Ok(())
        })
    }

    /// After `unlock` failed with `CoreError::LegacyIdentity`, and the user
    /// agreed: a new identity for this profile (see `Core::rekey_legacy`),
    /// then everything `unlock` does. Signing in as it publishes new prekeys.
    pub fn rekey_legacy(&self, now: i64) -> Result<Vec<Effect>, CoreError> {
        self.run(|c| {
            c.rekey_legacy(now)?;
            c.load_media_or_warn();
            c.emit(Effect::FriendsChanged);
            c.drain_pending(now);
            if c.started {
                c.ensure_signed_in(now);
            }
            c.flush_all(now);
            c.retry_uploads();
            Ok(())
        })
    }

    /// Forget the opened secrets; inbound frames queue as ciphertext.
    pub fn lock(&self) -> Vec<Effect> {
        let mut core = self.core();
        core.unlocked = None;
        Vec::new()
    }

    /// Announces presence: offline as the app goes to the background (the
    /// push bridge then wakes the device), online on its return.
    pub fn set_presence(&self, online: bool, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.set_presence(online, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// This profile's client id, known from the first unlock on.
    pub fn my_id(&self) -> Option<String> {
        self.read(|c| c.me.as_ref().map(ToString::to_string))
            .ok()
            .flatten()
    }

    /// A timer fired, or the shell resumed: keep-alive, refresh, retries.
    pub fn tick(&self, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.tick(now);
            Ok(())
        })
        .unwrap_or_default()
    }

    // ── User actions ─────────────────────────────────────────────────────

    /// Sends a media pointer to a friend: the file is already converted,
    /// sealed and uploaded. It waits for the friend's answer, never riding a
    /// first message; an empty opener starts the session when it is first.
    pub fn send_media(
        &self,
        peer: String,
        pointer: hqchat_protocol::media::MediaPointer,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.send_media(&peer, pointer, now))
    }

    /// Sends `text` to a friend, opening a session first if needed. The
    /// message is stored before anything leaves, so a failure stays visible.
    pub fn send_text(
        &self,
        peer: String,
        text: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.send_text(&peer, &text, now))
    }

    /// Sends a file to a friend: it is sealed, kept on this device, uploaded,
    /// and its pointer sent once the upload is through. The message shows at
    /// once; a failed upload shows as failed, and `retry` takes it up again.
    pub fn send_file(
        &self,
        peer: String,
        file: OutgoingFile,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.send_file(&peer, file, now))
    }

    /// As [`Engine::send_file`], for a file read from `source` a piece at a
    /// time, so a long video is never held whole: what `file` says of it is
    /// sent, and `file.content` is not read.
    pub fn send_file_from(
        &self,
        peer: String,
        file: OutgoingFile,
        source: &mut dyn FileSource,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.send_file_from(&peer, file, source, now))
    }

    /// Brings the file of a message to this device. `MediaReady` follows
    /// once it is here and checked, at once when it already was;
    /// `MediaFailed` when it cannot be had.
    pub fn fetch_media(&self, peer: String, msg_id: String) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.fetch_media((&peer).into(), &msg_id))
    }

    /// The file of a message, opened from the sealed copy on this device:
    /// hand it to the sandbox to decode, never to a platform decoder.
    pub fn media_content(&self, peer: String, msg_id: String) -> Result<Vec<u8>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.read(|c| c.media_content((&peer).into(), &msg_id).map(|b| b.to_vec()))?
    }

    /// Allows or revokes one type of media from a friend, or from a member
    /// of a group this user is in. Nothing of theirs is fetched, opened or
    /// shown with a preview before, in their chat or in a group; allowing
    /// fetches what recently arrived of that type, video excepted.
    pub fn set_media_allowed(
        &self,
        peer: String,
        kind: hqchat_protocol::media::MediaKind,
        allowed: bool,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.set_media_allowed(&peer, kind, allowed, now))
    }

    /// The answer to an `Effect::Upload`: its HTTP status, 0 when it failed.
    pub fn on_uploaded(&self, job: u64, status: u16, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_uploaded(job, status, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// The answer to an `Effect::Download`: its status, 0 when it failed or
    /// ran past `max_bytes`, and the body.
    pub fn on_downloaded(&self, job: u64, status: u16, body: Vec<u8>) -> Vec<Effect> {
        self.run(|c| {
            c.on_downloaded(job, status, &body);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Resends a failed message under its id.
    pub fn retry(&self, msg_id: String, now: i64) -> Vec<Effect> {
        self.run(|c| c.retry(&msg_id, now)).unwrap_or_default()
    }

    /// Sends a friend request to a username.
    pub fn invite(&self, username: String) -> Vec<Effect> {
        self.act(Action::Invite, |c| {
            c.invite(&username);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Withdraws a friend request sent to `peer` (a username or id), or
    /// declines one received from them.
    pub fn cancel(&self, peer: String) -> Vec<Effect> {
        self.act(Action::Cancel, |c| {
            c.cancel(&peer);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Records whether the user compared the safety number with `peer`.
    pub fn set_verified(&self, peer: String, verified: bool) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.set_verified(&peer, verified))
    }

    /// Accepts a friend request.
    pub fn accept(&self, peer: String) -> Vec<Effect> {
        self.act(Action::Accept, |c| {
            c.friendship(
                Action::Accept,
                "/friends/accept",
                serde_json::json!({ "from": peer }),
            );
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Removes a friend and forgets the session.
    pub fn remove(&self, peer: String) -> Vec<Effect> {
        self.act(Action::Remove, |c| {
            c.friendship(
                Action::Remove,
                "/friends/remove",
                serde_json::json!({ "peer": peer }),
            );
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Blocks a user.
    pub fn block(&self, peer: String) -> Vec<Effect> {
        self.act(Action::Block, |c| {
            c.friendship(
                Action::Block,
                "/friends/block",
                serde_json::json!({ "peer": peer }),
            );
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Lifts a block. The friendship is not restored on either side: the
    /// two invite each other again, and the kept conversation is removed
    /// with the next directory sync, as after any unfriend.
    pub fn unblock(&self, peer: String) -> Vec<Effect> {
        self.act(Action::Unblock, |c| {
            c.friendship(
                Action::Unblock,
                "/friends/unblock",
                serde_json::json!({ "peer": peer }),
            );
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Forgets a vanished identity and its conversation, on this device.
    pub fn forget(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.forget_vanished(&peer))
    }

    /// Steps the ratchet with `peer` on the next message sent.
    pub fn rotate_keys(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.rotate_keys(&peer))
    }

    /// Starts the session with `peer` again ("reset secure session"), for a
    /// conversation that stopped delivering. The friend is asked to accept;
    /// if they had asked first, this accepts theirs.
    pub fn reset_session(&self, peer: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.reset_session(&peer, now))
    }

    /// Accepts the reset `peer` asked for (`Effect::ResetRequested`).
    pub fn accept_reset(&self, peer: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.accept_reset(&peer, now))
    }

    /// Declines the reset `peer` asked for; the session stands.
    pub fn decline_reset(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.decline_reset(&peer))
    }

    /// Marks the conversation with `peer` read.
    pub fn mark_read(&self, peer: String) -> Result<Vec<Effect>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.run(|c| c.mark_read(&peer))
    }

    /// Reports a friend, quoting at most one message they sent. A report the
    /// core refuses before sending fails like one the server refused, with
    /// status 0 and a code naming why, so no screen waits for an answer.
    pub fn report(&self, report: ReportInput) -> Vec<Effect> {
        self.act(Action::Report, |c| {
            let Err(e) = c.report(&report) else {
                return Ok(());
            };
            let code = match e {
                CoreError::NotAFriend => "NOT_FRIENDS",
                CoreError::Vault(VaultError::Locked) => "LOCKED",
                _ => "NOT_REPORTABLE",
            };
            c.emit(Effect::ActionFailed {
                action: Action::Report,
                status: 0,
                code: code.into(),
                ask: c.ask,
            });
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Claims a username.
    pub fn set_username(&self, username: String) -> Vec<Effect> {
        self.act(Action::SetUsername, |c| {
            c.set_username(&username);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Deletes the account on the server, then this profile's data.
    pub fn delete_account(&self) -> Vec<Effect> {
        self.act(Action::DeleteAccount, |c| {
            c.delete_account();
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Registers this device for push wake-ups.
    pub fn register_push(&self, token: PushToken) -> Vec<Effect> {
        self.act(Action::RegisterPush, |c| {
            c.register_push(&token);
            Ok(())
        })
        .unwrap_or_default()
    }

    // ── Groups ───────────────────────────────────────────────────────────

    /// Creates a group named `name` with this user as its admin.
    pub fn create_group(&self, name: String) -> Result<Vec<Effect>, CoreError> {
        self.act(Action::GroupCreate, |c| c.create_group(&name))
    }

    /// Renames a group this user is the admin of.
    pub fn rename_group(
        &self,
        group: String,
        name: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.rename_group(&group, &name, now))
    }

    /// Invites a friend to a group this user is the admin of.
    pub fn invite_to_group(&self, group: String, peer: String) -> Result<Vec<Effect>, CoreError> {
        self.group_admin(Action::GroupInvite, &group, &peer)
    }

    /// Withdraws an invitation to a group.
    pub fn cancel_group_invite(
        &self,
        group: String,
        peer: String,
    ) -> Result<Vec<Effect>, CoreError> {
        self.group_admin(Action::GroupCancel, &group, &peer)
    }

    /// Removes a member from a group this user is the admin of.
    pub fn remove_from_group(
        &self,
        group: String,
        member: String,
    ) -> Result<Vec<Effect>, CoreError> {
        self.group_admin(Action::GroupRemove, &group, &member)
    }

    /// Makes another member the admin of a group.
    pub fn hand_over_group(&self, group: String, to: String) -> Result<Vec<Effect>, CoreError> {
        self.group_admin(Action::GroupHandOver, &group, &to)
    }

    fn group_admin(
        &self,
        action: Action,
        group: &str,
        peer: &str,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(group)?;
        let peer = hqchat_protocol::PeerId::parse(peer)?;
        self.act(action, |c| c.group_admin(action, &group, &peer))
    }

    /// Accepts an invitation to a group.
    pub fn accept_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.act(Action::GroupAccept, |c| c.accept_group(&group))
    }

    /// Declines an invitation to a group.
    pub fn decline_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.act(Action::GroupDecline, |c| {
            c.decline_group(&group);
            Ok(())
        })
    }

    /// Leaves a group. Its history stays on this device, read-only.
    pub fn leave_group(&self, group: String, now: i64) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.act(Action::GroupLeave, |c| c.leave_group(&group, now))
    }

    /// Sends `text` to a group: it is kept once and sealed for each member
    /// on the session this user has with them, opened first where there is
    /// none. Its status is every member's folded into one.
    pub fn send_group_text(
        &self,
        group: String,
        text: String,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.send_group_text(&group, &text, now))
    }

    /// Sends a converted file to a group: uploaded once, then its pointer
    /// goes to each member. Nobody deletes it from the server.
    pub fn send_group_file(
        &self,
        group: String,
        file: OutgoingFile,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.send_group_file(&group, file, now))
    }

    /// As [`Engine::send_group_file`], for a file read from `source`.
    pub fn send_group_file_from(
        &self,
        group: String,
        file: OutgoingFile,
        source: &mut dyn FileSource,
        now: i64,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.send_group_file_from(&group, file, source, now))
    }

    /// Brings the file of a group's message to this device, as
    /// [`Engine::fetch_media`] does for a friend's.
    pub fn fetch_group_media(
        &self,
        group: String,
        msg_id: String,
    ) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.fetch_media((&group).into(), &msg_id))
    }

    /// The file of a group's message, opened from the sealed copy on this
    /// device: hand it to the sandbox to decode.
    pub fn group_media_content(&self, group: String, msg_id: String) -> Result<Vec<u8>, CoreError> {
        let group = group_id(&group)?;
        self.read(|c| {
            c.media_content((&group).into(), &msg_id)
                .map(|b| b.to_vec())
        })?
    }

    /// A page of a group's messages, newest last, opened under the unlock.
    pub fn group_history(
        &self,
        group: String,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<Message>, CoreError> {
        let group = group_id(&group)?;
        self.read(|c| c.history(&group, before, limit))?
    }

    /// Marks a group's messages read.
    pub fn mark_group_read(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.mark_group_read(&group))
    }

    /// Removes from this device a group this user left or was removed from.
    pub fn forget_group(&self, group: String) -> Result<Vec<Effect>, CoreError> {
        let group = group_id(&group)?;
        self.run(|c| c.remove_group(&group))
    }

    /// The groups this user is in, or left and still keeps.
    pub fn groups(&self) -> Vec<crate::GroupView> {
        self.read(|c| c.group_views()).unwrap_or_default()
    }

    /// Invitations to groups waiting for this user's answer.
    pub fn group_invites(&self) -> Vec<crate::GroupInviteView> {
        self.read(|c| c.group_invites.clone()).unwrap_or_default()
    }

    // ── Reads for the UI ─────────────────────────────────────────────────

    /// A page of a conversation, newest last, opened under the unlock.
    pub fn history(
        &self,
        peer: String,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<Message>, CoreError> {
        let peer = hqchat_protocol::PeerId::parse(&peer)?;
        self.read(|c| c.history(&peer, before, limit))?
    }

    /// The friends, sorted for display.
    pub fn friends(&self) -> Vec<FriendView> {
        self.read(|c| c.friends()).unwrap_or_default()
    }

    /// Friend requests this user sent, not answered yet.
    pub fn sent_invites(&self) -> Vec<crate::SentInviteView> {
        self.read(|c| c.sent.clone()).unwrap_or_default()
    }

    /// Friend requests waiting for this user's answer.
    pub fn invites(&self) -> Vec<crate::InviteView> {
        self.read(|c| c.invites.clone()).unwrap_or_default()
    }

    /// The safety number for a friend's pinned key, to compare in person.
    pub fn fingerprint(&self, peer: String) -> Option<String> {
        let peer = hqchat_protocol::PeerId::parse(&peer).ok()?;
        self.read(|c| c.fingerprint(&peer)).ok().flatten()
    }

    // ── I/O results ──────────────────────────────────────────────────────

    /// The answer to an [`Effect::Http`].
    pub fn on_http(&self, req: u64, status: u16, body: Vec<u8>, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_http(req, status, &body, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// A connection from [`Effect::Open`] is up.
    pub fn on_opened(&self, conn: u64, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_opened(conn, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// Bytes arrived on a connection.
    pub fn on_bytes(&self, conn: u64, bytes: Vec<u8>, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_bytes(conn, &bytes, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// A connection closed or failed to open.
    pub fn on_closed(&self, conn: u64, reason: CloseReason, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_closed(conn, &reason, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// The person chose speed or hide. The link is closed and opened again in
    /// the mode chosen; choosing the mode in use does nothing. The shell
    /// keeps the choice and gives it back in `Config` at the next start.
    pub fn set_mode(&self, mode: crate::types::Mode, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.set_mode(mode, now);
            Ok(())
        })
        .unwrap_or_default()
    }

    /// The device moved to another network.
    pub fn on_network_changed(&self, network: NetworkInfo, now: i64) -> Vec<Effect> {
        self.run(|c| {
            c.on_network_changed(network, now);
            Ok(())
        })
        .unwrap_or_default()
    }
}

fn panicked() -> CoreError {
    CoreError::State("the core hit an internal error; nothing was changed".into())
}

fn group_id(group: &str) -> Result<hqchat_protocol::group::GroupId, CoreError> {
    crate::roster::group_id(group).ok_or_else(|| CoreError::State("not a group id".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_send_sync<T: Send + Sync>() {}

    #[test]
    fn the_engine_can_be_shared_across_threads() {
        assert_send_sync::<Engine>();
    }

    use crate::persist::{self, StoredState};
    use crate::software::{MemoryStore, SoftwareVault};
    use crate::types::Device;
    use hqc::PublicKey;
    use hqchat_protocol::PeerId;
    use hqchat_protocol::identity::IdentityRecord;

    fn stored(vault: &dyn KeyVault, store: &dyn Store) -> StoredState {
        let blob = store.get(persist::STATE.into()).unwrap();
        let plain = persist::open_state(vault, &blob).unwrap();
        persist::decode(persist::STATE, &plain).unwrap()
    }

    /// The format-1 `state` as protocol v2 builds wrote it.
    #[derive(serde::Serialize)]
    struct StateV1 {
        format: u16,
        identity_pk: Vec<u8>,
        identity_sk: Vec<u8>,
        data_key: [u8; 32],
        prekeys: Option<()>,
        peers: Vec<PeerV1>,
        outbox: Vec<(String, String)>,
        sent: Vec<(String, i64)>,
    }

    #[derive(serde::Serialize)]
    struct PeerV1 {
        id: String,
        username: Option<String>,
        convo_id: Option<String>,
        handshake_id: Option<String>,
        pinned_pk: Option<Vec<u8>>,
        unread: u32,
        read_until: i64,
        blocked_at: Option<i64>,
        vanished_at: Option<i64>,
        verified: bool,
    }

    /// A profile as a protocol v2 build left it: a format-1 state with one
    /// friend, an outbox entry and a sent request. `pre_v5_1` gives it a
    /// secret key of the size HQC had before v5.1.
    fn legacy_profile(
        pre_v5_1: bool,
    ) -> (
        Engine,
        Arc<SoftwareVault>,
        Arc<MemoryStore>,
        String,
        [u8; 32],
    ) {
        let vault = Arc::new(SoftwareVault::default());
        let store = Arc::new(MemoryStore::default());
        let config = Config {
            server_url: "https://hqchat.test".into(),
            profile_id: "legacy".into(),
            device: Device::Headless,
            allow_hqn: true,
            mode: crate::types::Mode::Speed,
            hqn_pins: vec![],
            media_url: None,
            moderation_key: None,
        };
        vault.create().unwrap();
        let identity = hqc::keypair_from_seed(&hqc::Seed::from_bytes([4; 32])).unwrap();
        let friend = "ab".repeat(32);
        let data_key = [7u8; 32];
        let state = StateV1 {
            format: 1,
            identity_pk: identity.public.as_bytes().to_vec(),
            identity_sk: if pre_v5_1 {
                vec![9; 7333]
            } else {
                identity.secret.as_bytes().to_vec()
            },
            data_key,
            prekeys: None,
            peers: vec![PeerV1 {
                id: friend.clone(),
                username: Some("bob".into()),
                convo_id: Some("cd".repeat(32)),
                handshake_id: Some("ef".repeat(32)),
                pinned_pk: Some(vec![1; hqc::PUBLIC_KEY_BYTES]),
                unread: 2,
                read_until: 5,
                blocked_at: None,
                vanished_at: None,
                verified: true,
            }],
            outbox: vec![(friend.clone(), "m1".into())],
            sent: vec![("carol".into(), 3)],
        };
        let plain = postcard::to_allocvec(&state).unwrap();
        let blob = persist::seal_state(vault.as_ref(), &plain).unwrap();
        store.put(persist::STATE.into(), blob).unwrap();
        // An engine as at the first launch of a v3 build.
        let engine = Engine::new(config, vault.clone(), store.clone()).unwrap();
        (engine, vault, store, friend, data_key)
    }

    #[test]
    fn a_protocol_v2_identity_keeps_its_key_and_moves_to_v3_at_unlock() {
        let (engine, vault, store, friend, data_key) = legacy_profile(false);
        let now = 1_778_112_000_000 + 3 * 86_400_000;
        engine.unlock(now).unwrap();

        let state = stored(vault.as_ref(), store.as_ref());
        let key = hqc::keypair_from_seed(&hqc::Seed::from_bytes([4; 32])).unwrap();
        assert_eq!(state.format, persist::FORMAT);
        assert_eq!(
            state.identity_pk,
            key.public.as_bytes().to_vec(),
            "the same key"
        );
        assert_eq!(state.data_key, data_key, "the history stays readable");
        assert_eq!(state.schedule.epoch, 1_778_112_000, "the week of the move");
        assert!(state.prekeys.is_none() && state.outbox.is_empty());
        assert_eq!(
            state.sent,
            vec![("carol".to_string(), 3)],
            "requests wait on"
        );
        let me = engine.my_id().unwrap();
        let record =
            IdentityRecord::new(key.public, state.schedule.root, state.schedule.epoch).unwrap();
        assert_eq!(
            me,
            PeerId::of_record(&record).to_string(),
            "the id its record names"
        );

        let friends = engine.friends();
        let bob = friends.iter().find(|f| f.id == friend).unwrap();
        assert_eq!(bob.vanished_at, None, "a friend stays until they move too");
        assert!(!bob.verified && !bob.has_key && !bob.has_session);
        assert_eq!(bob.unread, 2);

        let _ = engine.lock();
        engine.unlock(now + 1).unwrap();
        assert_eq!(engine.my_id().unwrap(), me, "moved once");
        assert!(matches!(engine.rekey_legacy(now), Err(CoreError::State(_))));
    }

    #[test]
    fn a_pre_hqc_5_1_identity_is_refused_and_rekeyed_with_its_history_kept() {
        let (engine, vault, store, friend, data_key) = legacy_profile(true);
        assert_eq!(engine.unlock(10), Err(CoreError::LegacyIdentity));

        let now = 1_778_112_000_000 + 3 * 86_400_000;
        engine.rekey_legacy(now).unwrap();
        let state = stored(vault.as_ref(), store.as_ref());
        assert_eq!(state.format, persist::FORMAT);
        assert_ne!(
            state.identity_pk,
            hqc::keypair_from_seed(&hqc::Seed::from_bytes([4; 32]))
                .unwrap()
                .public
                .as_bytes()
                .to_vec(),
            "a new identity key"
        );
        assert_eq!(state.data_key, data_key, "the history stays readable");
        assert!(state.prekeys.is_none() && state.outbox.is_empty() && state.sent.is_empty());
        assert_eq!(
            state.schedule.epoch, 1_778_112_000,
            "the week the rekey falls in"
        );
        let me = engine.my_id().unwrap();
        let record = IdentityRecord::new(
            PublicKey::from_bytes(&state.identity_pk).unwrap(),
            state.schedule.root,
            state.schedule.epoch,
        )
        .unwrap();
        assert_eq!(me, PeerId::of_record(&record).to_string());

        let friends = engine.friends();
        let bob = friends.iter().find(|f| f.id == friend).unwrap();
        assert_eq!(
            bob.vanished_at,
            Some(now),
            "a protocol v2 friend is read-only"
        );
        assert!(!bob.verified && !bob.has_key);
        assert_eq!(bob.unread, 2);

        // The next launch opens it as any current profile.
        let _ = engine.lock();
        engine.unlock(now).unwrap();
        assert_eq!(engine.my_id().unwrap(), me);
        // And there is nothing left to re-key.
        assert!(matches!(engine.rekey_legacy(now), Err(CoreError::State(_))));
    }
}
