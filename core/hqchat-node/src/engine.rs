//! The `Engine` for the bot and the reference client: commands in, effects
//! out, exactly as the apps use it, with a software vault (the bot has no
//! hardware key) and a directory store. Effects are plain objects with a
//! `kind` and the fields that kind carries.

use std::sync::Arc;

use hqchat_engine::software::SoftwareVault;
use hqchat_engine::{
    CloseReason, Config, Delivery, Device, Effect, Endpoint, Engine, Message, Method, Mode,
    NetworkInfo, PushToken, ReportInput,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

use crate::err;
use crate::store::DirStore;

/// The device key a headless owner derives from its 32-byte identity seed
/// (the bot): nothing stored beside its data then opens that data.
#[napi(catch_unwind)]
pub fn device_key_from_seed(seed: Buffer) -> napi::Result<Buffer> {
    let seed: [u8; 32] = seed
        .as_ref()
        .try_into()
        .map_err(|_| napi::Error::from_reason("a seed is 32 bytes"))?;
    SoftwareVault::key_from_seed(&seed)
        .map(|k| k.to_vec().into())
        .ok_or_else(|| napi::Error::from_reason("no device key derives from this seed"))
}

/// How a Node engine is set up.
#[napi(object)]
pub struct EngineOptions {
    /// The home server's origin.
    pub server_url: String,
    /// The profile; names nothing on disk but namespaces nothing either.
    pub profile_id: String,
    /// Directory the engine's sealed blobs live in.
    pub dir: String,
    /// The device key from a previous run (`deviceKey`), if any.
    pub device_key: Option<Buffer>,
    /// Whether to reach the broker over hqn/1 when the server offers it
    /// (default true); false keeps to WSS.
    pub hqn: Option<bool>,
    /// Hide mode: the broker is reached through `carry` effects only
    /// (default false).
    pub hide: Option<bool>,
}

/// A message as the UI shows it.
#[napi(object)]
pub struct JsMessage {
    /// Shared by both sides.
    pub msg_id: String,
    /// The friend's id. For a message of a group, the member who wrote it:
    /// this client for an outgoing one.
    pub peer: String,
    /// The group the message belongs to; none for a one-to-one message.
    pub group: Option<String>,
    /// Sent by this client.
    pub outgoing: bool,
    /// The text.
    pub text: String,
    /// Unix milliseconds.
    pub at: i64,
    /// `sending`, `queued`, `sent`, `delivered`, `failed`; outgoing only.
    pub delivery: Option<String>,
    /// Received in a group: how many of its writer's messages before it
    /// never came.
    pub missed: u32,
    /// Outgoing in a group: how many members confirmed it.
    pub delivered: u32,
    /// Outgoing in a group: how many members it was sealed for.
    pub recipients: u32,
}

/// One effect. `kind` names it; the other fields are set when it has them.
#[napi(object)]
#[derive(Default)]
pub struct JsEffect {
    /// `http`, `carry`, `open`, `write`, `close`, `timer`, `needUnlock`, `messageAdded`,
    /// `messageStatus`, `friendsChanged`, `invitesChanged`, `presenceChanged`,
    /// `connection`, `tierChanged`, `notify`, `actionStarted`, `actionDone`,
    /// `actionFailed`, `accountDeleted`,
    /// `dropped`, `groupsChanged`, `groupInvitesChanged`, `messageReceipts`,
    /// `notifyGroup`.
    pub kind: String,
    /// http, carry: correlates `onHttp`.
    pub req: Option<i64>,
    /// http: `GET` or `POST`.
    pub method: Option<String>,
    /// http, carry: the path on the home server.
    pub path: Option<String>,
    /// carry: how long to wait for the answer, in milliseconds.
    pub wait_ms: Option<u32>,
    /// http: the bearer token.
    pub authorization: Option<String>,
    /// http: the JSON body; carry: the body, sent as it is; write: the bytes.
    pub body: Option<Buffer>,
    /// open, write, close: the connection.
    pub conn: Option<i64>,
    /// open: `tcp` (hqn/1) or `wss`.
    pub transport: Option<String>,
    /// open tcp: host.
    pub host: Option<String>,
    /// open tcp: port.
    pub port: Option<u32>,
    /// open wss: URL.
    pub url: Option<String>,
    /// timer: when to call `tick`.
    pub at: Option<i64>,
    /// needUnlock, dropped: why.
    pub reason: Option<String>,
    /// messageAdded.
    pub message: Option<JsMessage>,
    /// messageStatus.
    pub msg_id: Option<String>,
    /// messageStatus: the new status; connection: the state; tierChanged: the tier.
    pub state: Option<String>,
    /// presenceChanged, notify: the friend.
    pub peer: Option<String>,
    /// presenceChanged.
    pub online: Option<bool>,
    /// actionFailed: which action.
    pub action: Option<String>,
    /// actionFailed: HTTP status.
    pub status: Option<u32>,
    /// actionFailed: the server's code.
    pub code: Option<String>,
    /// actionStarted: the command's number; actionDone, actionFailed: the
    /// number of the command that led to it, 0 when none did.
    pub ask: Option<i64>,
    /// notifyGroup, mediaReady, mediaFailed: the group.
    pub group: Option<String>,
    /// messageReceipts: how many members confirmed the message.
    pub delivered: Option<u32>,
    /// messageReceipts: how many members it was sealed for.
    pub recipients: Option<u32>,
}

fn delivery(d: Delivery) -> String {
    format!("{d:?}").to_lowercase()
}

// The reference client is text only: an attachment shows as an empty message.
fn message(m: Message) -> JsMessage {
    JsMessage {
        msg_id: m.msg_id,
        peer: m.peer,
        group: m.group,
        outgoing: m.outgoing,
        text: m.text,
        at: m.at,
        delivery: m.delivery.map(delivery),
        missed: m.missed,
        delivered: m.delivered,
        recipients: m.recipients,
    }
}

fn camel(s: impl std::fmt::Debug) -> String {
    let s = format!("{s:?}");
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_lowercase().collect::<String>() + c.as_str())
        .unwrap_or_default()
}

fn js(effect: Effect) -> JsEffect {
    let k = |kind: &str| JsEffect {
        kind: kind.into(),
        ..Default::default()
    };
    match effect {
        Effect::Http {
            req,
            method,
            path,
            authorization,
            body,
        } => JsEffect {
            req: Some(to_js(req)),
            method: Some(if method == Method::Get { "GET" } else { "POST" }.into()),
            path: Some(path),
            authorization,
            body: Some(body.into()),
            ..k("http")
        },
        Effect::Carry {
            req,
            path,
            body,
            wait_ms,
        } => JsEffect {
            req: Some(to_js(req)),
            path: Some(path),
            body: Some(body.into()),
            wait_ms: Some(wait_ms),
            ..k("carry")
        },
        Effect::Open { conn, endpoint } => {
            let base = JsEffect {
                conn: Some(to_js(conn)),
                ..k("open")
            };
            match endpoint {
                Endpoint::Tcp { host, port } => JsEffect {
                    transport: Some("tcp".into()),
                    host: Some(host),
                    port: Some(port.into()),
                    ..base
                },
                Endpoint::Wss { url } => JsEffect {
                    transport: Some("wss".into()),
                    url: Some(url),
                    ..base
                },
            }
        }
        Effect::Write { conn, bytes } => JsEffect {
            conn: Some(to_js(conn)),
            body: Some(bytes.into()),
            ..k("write")
        },
        Effect::Close { conn } => JsEffect {
            conn: Some(to_js(conn)),
            ..k("close")
        },
        Effect::Timer { at } => JsEffect {
            at: Some(at),
            ..k("timer")
        },
        Effect::NeedUnlock { reason } => JsEffect {
            reason: Some(camel(reason)),
            ..k("needUnlock")
        },
        Effect::MessageAdded(m) => JsEffect {
            message: Some(message(m)),
            ..k("messageAdded")
        },
        Effect::MessageStatus { msg_id, status } => JsEffect {
            msg_id: Some(msg_id),
            state: Some(delivery(status)),
            ..k("messageStatus")
        },
        Effect::FriendsChanged => k("friendsChanged"),
        Effect::InvitesChanged => k("invitesChanged"),
        Effect::GroupsChanged => k("groupsChanged"),
        Effect::GroupInvitesChanged => k("groupInvitesChanged"),
        Effect::MessageReceipts {
            msg_id,
            delivered,
            of,
        } => JsEffect {
            msg_id: Some(msg_id),
            delivered: Some(delivered),
            recipients: Some(of),
            ..k("messageReceipts")
        },
        Effect::NotifyGroup { group } => JsEffect {
            group: Some(group),
            ..k("notifyGroup")
        },
        Effect::ActionStarted { action, ask } => JsEffect {
            action: Some(camel(action)),
            ask: Some(to_js(ask)),
            ..k("actionStarted")
        },
        Effect::ActionDone { action, ask } => JsEffect {
            action: Some(camel(action)),
            ask: Some(to_js(ask)),
            ..k("actionDone")
        },
        Effect::PresenceChanged { peer, online } => JsEffect {
            peer: Some(peer),
            online: Some(online),
            ..k("presenceChanged")
        },
        Effect::Connection(s) => JsEffect {
            state: Some(camel(s)),
            ..k("connection")
        },
        Effect::TierChanged(t) => JsEffect {
            state: Some(camel(t)),
            ..k("tierChanged")
        },
        Effect::Notify { peer } => JsEffect {
            peer,
            ..k("notify")
        },
        Effect::ResetRequested { peer } => JsEffect {
            peer: Some(peer),
            ..k("resetRequested")
        },
        Effect::ClockSkew { peer } => JsEffect {
            peer: Some(peer),
            ..k("clockSkew")
        },
        Effect::ActionFailed {
            action,
            status,
            code,
            ask,
        } => JsEffect {
            action: Some(camel(action)),
            status: Some(status.into()),
            code: Some(code),
            ask: Some(to_js(ask)),
            ..k("actionFailed")
        },
        Effect::AccountDeleted => k("accountDeleted"),
        Effect::Dropped { reason } => JsEffect {
            reason: Some(reason),
            ..k("dropped")
        },
        Effect::StorageFailed { reason } => JsEffect {
            reason: Some(reason),
            ..k("storageFailed")
        },
        // Files: this binding neither sends nor fetches them, so these never
        // come; named for completeness.
        Effect::Upload { url, .. } => JsEffect {
            url: Some(url),
            ..k("upload")
        },
        Effect::Download { url, .. } => JsEffect {
            url: Some(url),
            ..k("download")
        },
        Effect::MediaReady {
            peer,
            group,
            msg_id,
        } => JsEffect {
            peer: Some(peer),
            group,
            msg_id: Some(msg_id),
            ..k("mediaReady")
        },
        Effect::MediaFailed {
            peer,
            group,
            msg_id,
            reason,
        } => JsEffect {
            peer: Some(peer),
            group,
            msg_id: Some(msg_id),
            reason: Some(format!("{reason:?}").to_lowercase()),
            ..k("mediaFailed")
        },
    }
}

/// An engine id (a counter from 1) as a JS number. Ids never get near
/// 2^53, past which JS numbers lose precision anyway.
fn to_js(id: u64) -> i64 {
    i64::try_from(id).unwrap_or(i64::MAX)
}

/// An id JS hands back; a negative one was never issued, so it is refused
/// rather than reinterpreted as a huge unsigned one.
fn from_js(id: i64) -> napi::Result<u64> {
    u64::try_from(id).map_err(|_| napi::Error::from_reason(format!("{id} is not an engine id")))
}

fn all(effects: Vec<Effect>) -> Vec<JsEffect> {
    effects.into_iter().map(js).collect()
}

fn net(key: String) -> NetworkInfo {
    NetworkInfo {
        key,
        expensive: false,
    }
}

/// A friend as the UI shows it.
#[napi(object)]
pub struct JsFriend {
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
    /// When this user blocked them (Unix milliseconds).
    pub blocked_at: Option<i64>,
    /// When their identity was replaced under the same username.
    pub vanished_at: Option<i64>,
    /// Their identity key is pinned.
    pub has_key: bool,
    /// The safety number was compared.
    pub verified: bool,
}

/// A friend request sent and not answered yet.
#[napi(object)]
pub struct JsSentInvite {
    /// The username or id, as typed.
    pub to: String,
    /// When, in Unix milliseconds.
    pub at: i64,
}

/// A friend request waiting for an answer.
#[napi(object)]
pub struct JsInvite {
    /// Who sent it.
    pub id: String,
    /// Their username.
    pub username: String,
}

/// A group as the UI shows it.
#[napi(object)]
pub struct JsGroup {
    /// The group's id.
    pub id: String,
    /// Its name; none until its admin's roster arrives.
    pub name: Option<String>,
    /// The admin; none until the roster arrives.
    pub admin: Option<String>,
    /// Who is in it, this client included; empty until the roster arrives.
    pub members: Vec<JsGroupMember>,
    /// For the admin: the invitations nobody answered yet.
    pub invited: Vec<JsGroupInvitee>,
    /// Received messages not read yet.
    pub unread: u32,
    /// This client left it or was removed: the history is kept, read-only.
    pub left: bool,
    /// Its admin's account is gone: nobody can be added or removed.
    pub frozen: bool,
}

/// A member of a group.
#[napi(object)]
pub struct JsGroupMember {
    /// Their id.
    pub id: String,
    /// Their username, as the server gives it.
    pub username: Option<String>,
    /// This client.
    pub me: bool,
    /// A friend of this client; anyone else is reached through the group only.
    pub friend: bool,
    /// The safety number was compared with them.
    pub verified: bool,
    /// This client blocked them.
    pub blocked: bool,
}

/// Someone the admin invited who has not answered.
#[napi(object)]
pub struct JsGroupInvitee {
    /// Their id.
    pub id: String,
    /// Their username.
    pub username: Option<String>,
    /// When, in Unix milliseconds.
    pub sent_at: i64,
}

/// An invitation to a group waiting for this client's answer.
#[napi(object)]
pub struct JsGroupInvite {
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

/// What `importLegacy` did.
#[napi(object)]
pub struct JsImport {
    /// The effects of the import (the tier).
    pub effects: Vec<JsEffect>,
    /// Friends whose session could not be read: imported without one.
    pub unreadable: Vec<String>,
}

/// The engine, headless.
#[napi(js_name = "Engine")]
pub struct JsEngine {
    engine: Engine,
    vault: Arc<SoftwareVault>,
}

#[napi]
#[allow(missing_docs)]
impl JsEngine {
    /// An engine over `dir`, with the device key of a previous run if given.
    #[napi(constructor, catch_unwind)]
    pub fn new(o: EngineOptions) -> napi::Result<Self> {
        let vault = Arc::new(match &o.device_key {
            Some(k) => SoftwareVault::with_key(
                k.as_ref()
                    .try_into()
                    .map_err(|_| err("a device key is 32 bytes"))?,
            ),
            None => SoftwareVault::default(),
        });
        let store = Arc::new(DirStore::new(&o.dir).map_err(err)?);
        let config = Config {
            server_url: o.server_url,
            profile_id: o.profile_id,
            device: Device::Headless,
            allow_hqn: o.hqn.unwrap_or(true),
            mode: if o.hide.unwrap_or(false) {
                Mode::Hide
            } else {
                Mode::Speed
            },
            hqn_pins: vec![],
            media_url: None,
            moderation_key: None,
        };
        Ok(Self {
            engine: Engine::new(config, vault.clone(), store).map_err(err)?,
            vault,
        })
    }

    /// The device key, to keep for the next run; null before `createIdentity`.
    #[napi(getter, catch_unwind)]
    pub fn device_key(&self) -> Option<Buffer> {
        self.vault.export_key().map(|k| k.to_vec().into())
    }

    #[napi(catch_unwind)]
    pub fn create_identity(&self, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.create_identity(now).map(all).map_err(err)
    }

    /// Brings the bot's identity into a profile that has none: the 32-byte
    /// seed it always derived from, the epoch its prekey schedule starts at
    /// (Unix seconds, on a period boundary: the id commits to it), and the TS
    /// reference client's state file (`stateJson`, null when there was none)
    /// with its friends' sessions and its one-time prekey secrets.
    #[napi(catch_unwind)]
    pub fn import_legacy(
        &self,
        seed: Buffer,
        epoch: i64,
        state_json: Option<String>,
        now: i64,
    ) -> napi::Result<JsImport> {
        let seed: [u8; 32] = seed
            .as_ref()
            .try_into()
            .map_err(|_| err("a seed is 32 bytes"))?;
        let epoch = u64::try_from(epoch).map_err(|_| err("an epoch is not negative"))?;
        let (import, unreadable) =
            crate::legacy::import_of(seed, epoch, state_json.as_deref()).map_err(err)?;
        Ok(JsImport {
            effects: all(self.engine.import(import, now).map_err(err)?),
            unreadable,
        })
    }

    #[napi(catch_unwind)]
    pub fn start(&self, now: i64, network: String) -> Vec<JsEffect> {
        all(self.engine.start(now, net(network)))
    }

    #[napi(catch_unwind)]
    pub fn unlock(&self, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.unlock(now).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn lock(&self) -> Vec<JsEffect> {
        all(self.engine.lock())
    }

    #[napi(catch_unwind)]
    pub fn tick(&self, now: i64) -> Vec<JsEffect> {
        all(self.engine.tick(now))
    }

    #[napi(catch_unwind)]
    pub fn send_text(&self, peer: String, text: String, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.send_text(peer, text, now).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn retry(&self, msg_id: String, now: i64) -> Vec<JsEffect> {
        all(self.engine.retry(msg_id, now))
    }

    #[napi(catch_unwind)]
    pub fn invite(&self, username: String) -> Vec<JsEffect> {
        all(self.engine.invite(username))
    }

    #[napi(catch_unwind)]
    pub fn accept(&self, peer: String) -> Vec<JsEffect> {
        all(self.engine.accept(peer))
    }

    #[napi(catch_unwind)]
    pub fn remove(&self, peer: String) -> Vec<JsEffect> {
        all(self.engine.remove(peer))
    }

    #[napi(catch_unwind)]
    pub fn block(&self, peer: String) -> Vec<JsEffect> {
        all(self.engine.block(peer))
    }

    #[napi(catch_unwind)]
    pub fn set_presence(&self, online: bool, now: i64) -> Vec<JsEffect> {
        all(self.engine.set_presence(online, now))
    }

    #[napi(catch_unwind)]
    pub fn my_id(&self) -> Option<String> {
        self.engine.my_id()
    }

    #[napi(catch_unwind)]
    pub fn cancel(&self, peer: String) -> Vec<JsEffect> {
        all(self.engine.cancel(peer))
    }

    #[napi(catch_unwind)]
    pub fn set_verified(&self, peer: String, verified: bool) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .set_verified(peer, verified)
            .map(all)
            .map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn sent_invites(&self) -> Vec<JsSentInvite> {
        self.engine
            .sent_invites()
            .into_iter()
            .map(|s| JsSentInvite { to: s.to, at: s.at })
            .collect()
    }

    #[napi(catch_unwind)]
    pub fn unblock(&self, peer: String) -> Vec<JsEffect> {
        all(self.engine.unblock(peer))
    }

    #[napi(catch_unwind)]
    pub fn forget(&self, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.forget(peer).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn rotate_keys(&self, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.rotate_keys(peer).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn reset_session(&self, peer: String, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.reset_session(peer, now).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn accept_reset(&self, peer: String, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.accept_reset(peer, now).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn decline_reset(&self, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.decline_reset(peer).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn mark_read(&self, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.mark_read(peer).map(all).map_err(err)
    }

    #[napi(catch_unwind)]
    pub fn report(
        &self,
        peer: String,
        reason: String,
        msg_id: Option<String>,
        block: bool,
        note: Option<String>,
        group: Option<String>,
    ) -> Vec<JsEffect> {
        all(self.engine.report(ReportInput {
            peer,
            group,
            reason,
            msg_id,
            note,
            block,
        }))
    }

    #[napi(catch_unwind)]
    pub fn set_username(&self, username: String) -> Vec<JsEffect> {
        all(self.engine.set_username(username))
    }

    #[napi(catch_unwind)]
    pub fn delete_account(&self) -> Vec<JsEffect> {
        all(self.engine.delete_account())
    }

    /// Registers an APNs token (the only push the server bridges today).
    #[napi(catch_unwind)]
    pub fn register_apns(&self, token: String, sandbox: bool) -> Vec<JsEffect> {
        all(self
            .engine
            .register_push(PushToken::Apns { token, sandbox }))
    }

    #[napi(catch_unwind)]
    pub fn history(
        &self,
        peer: String,
        before: Option<i64>,
        limit: u32,
    ) -> napi::Result<Vec<JsMessage>> {
        Ok(self
            .engine
            .history(peer, before, limit)
            .map_err(err)?
            .into_iter()
            .map(message)
            .collect())
    }

    /// Creates a group with this client as its admin and only member.
    #[napi(catch_unwind)]
    pub fn create_group(&self, name: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.create_group(name).map(all).map_err(err)
    }

    /// Renames a group; for its admin.
    #[napi(catch_unwind)]
    pub fn rename_group(
        &self,
        group: String,
        name: String,
        now: i64,
    ) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .rename_group(group, name, now)
            .map(all)
            .map_err(err)
    }

    /// Invites a friend to a group; for its admin.
    #[napi(catch_unwind)]
    pub fn invite_to_group(&self, group: String, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .invite_to_group(group, peer)
            .map(all)
            .map_err(err)
    }

    /// Withdraws an invitation nobody answered; for the admin.
    #[napi(catch_unwind)]
    pub fn cancel_group_invite(&self, group: String, peer: String) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .cancel_group_invite(group, peer)
            .map(all)
            .map_err(err)
    }

    /// Removes a member; for the admin.
    #[napi(catch_unwind)]
    pub fn remove_from_group(&self, group: String, member: String) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .remove_from_group(group, member)
            .map(all)
            .map_err(err)
    }

    /// Hands the admin role to a member; for the admin.
    #[napi(catch_unwind)]
    pub fn hand_over_group(&self, group: String, to: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.hand_over_group(group, to).map(all).map_err(err)
    }

    /// Accepts an invitation to a group.
    #[napi(catch_unwind)]
    pub fn accept_group(&self, group: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.accept_group(group).map(all).map_err(err)
    }

    /// Declines an invitation to a group.
    #[napi(catch_unwind)]
    pub fn decline_group(&self, group: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.decline_group(group).map(all).map_err(err)
    }

    /// Leaves a group; its history stays, read-only, until `forgetGroup`.
    #[napi(catch_unwind)]
    pub fn leave_group(&self, group: String, now: i64) -> napi::Result<Vec<JsEffect>> {
        self.engine.leave_group(group, now).map(all).map_err(err)
    }

    /// Sends a text to a group: sealed once for each member.
    #[napi(catch_unwind)]
    pub fn send_group_text(
        &self,
        group: String,
        text: String,
        now: i64,
    ) -> napi::Result<Vec<JsEffect>> {
        self.engine
            .send_group_text(group, text, now)
            .map(all)
            .map_err(err)
    }

    /// A page of a group's messages, newest last.
    #[napi(catch_unwind)]
    pub fn group_history(
        &self,
        group: String,
        before: Option<i64>,
        limit: u32,
    ) -> napi::Result<Vec<JsMessage>> {
        Ok(self
            .engine
            .group_history(group, before, limit)
            .map_err(err)?
            .into_iter()
            .map(message)
            .collect())
    }

    /// Marks a group's messages read.
    #[napi(catch_unwind)]
    pub fn mark_group_read(&self, group: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.mark_group_read(group).map(all).map_err(err)
    }

    /// Deletes what this client keeps of a group it is no longer in.
    #[napi(catch_unwind)]
    pub fn forget_group(&self, group: String) -> napi::Result<Vec<JsEffect>> {
        self.engine.forget_group(group).map(all).map_err(err)
    }

    /// The groups.
    #[napi(catch_unwind)]
    pub fn groups(&self) -> Vec<JsGroup> {
        self.engine
            .groups()
            .into_iter()
            .map(|g| JsGroup {
                id: g.id,
                name: g.name,
                admin: g.admin,
                members: g
                    .members
                    .into_iter()
                    .map(|m| JsGroupMember {
                        id: m.id,
                        username: m.username,
                        me: m.me,
                        friend: m.friend,
                        verified: m.verified,
                        blocked: m.blocked,
                    })
                    .collect(),
                invited: g
                    .invited
                    .into_iter()
                    .map(|i| JsGroupInvitee {
                        id: i.id,
                        username: i.username,
                        sent_at: i.sent_at,
                    })
                    .collect(),
                unread: g.unread,
                left: g.left,
                frozen: g.frozen,
            })
            .collect()
    }

    /// The invitations to groups waiting for this client's answer.
    #[napi(catch_unwind)]
    pub fn group_invites(&self) -> Vec<JsGroupInvite> {
        self.engine
            .group_invites()
            .into_iter()
            .map(|i| JsGroupInvite {
                group: i.group,
                from: i.from,
                from_username: i.from_username,
                members: i.members,
                sent_at: i.sent_at,
            })
            .collect()
    }

    #[napi(catch_unwind)]
    pub fn friends(&self) -> Vec<JsFriend> {
        self.engine
            .friends()
            .into_iter()
            .map(|f| JsFriend {
                id: f.id,
                username: f.username,
                online: f.online,
                has_session: f.has_session,
                unread: f.unread,
                blocked_at: f.blocked_at,
                vanished_at: f.vanished_at,
                has_key: f.has_key,
                verified: f.verified,
            })
            .collect()
    }

    #[napi(catch_unwind)]
    pub fn invites(&self) -> Vec<JsInvite> {
        self.engine
            .invites()
            .into_iter()
            .map(|i| JsInvite {
                id: i.id,
                username: i.username,
            })
            .collect()
    }

    #[napi(catch_unwind)]
    pub fn fingerprint(&self, peer: String) -> Option<String> {
        self.engine.fingerprint(peer)
    }

    #[napi(catch_unwind)]
    pub fn on_http(
        &self,
        req: i64,
        status: u32,
        body: Buffer,
        now: i64,
    ) -> napi::Result<Vec<JsEffect>> {
        let status = u16::try_from(status)
            .map_err(|_| napi::Error::from_reason(format!("{status} is not an HTTP status")))?;
        Ok(all(self.engine.on_http(
            from_js(req)?,
            status,
            body.to_vec(),
            now,
        )))
    }

    #[napi(catch_unwind)]
    pub fn on_opened(&self, conn: i64, now: i64) -> napi::Result<Vec<JsEffect>> {
        Ok(all(self.engine.on_opened(from_js(conn)?, now)))
    }

    #[napi(catch_unwind)]
    pub fn on_bytes(&self, conn: i64, bytes: Buffer, now: i64) -> napi::Result<Vec<JsEffect>> {
        Ok(all(self.engine.on_bytes(
            from_js(conn)?,
            bytes.to_vec(),
            now,
        )))
    }

    /// `reason`: `requested`, `remote`, or anything else for a failure.
    #[napi(catch_unwind)]
    pub fn on_closed(&self, conn: i64, reason: String, now: i64) -> napi::Result<Vec<JsEffect>> {
        let reason = match reason.as_str() {
            "requested" => CloseReason::Requested,
            "remote" => CloseReason::Remote,
            other => CloseReason::Failed(other.into()),
        };
        Ok(all(self.engine.on_closed(from_js(conn)?, reason, now)))
    }

    #[napi(catch_unwind)]
    pub fn on_network_changed(&self, network: String, now: i64) -> Vec<JsEffect> {
        all(self.engine.on_network_changed(net(network), now))
    }
}
