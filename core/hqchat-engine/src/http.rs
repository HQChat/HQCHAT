//! Requests to the home server: each [`Effect::Http`] is remembered by its
//! id with what its answer is for, and `Engine::on_http` routes the answer.

use serde_json::Value;

use crate::core::Core;
use crate::effect::{Action, Effect, Method};

/// What an outstanding request is for.
#[derive(Debug)]
pub(crate) enum Pending {
    AuthInit,
    AuthVerify {
        signing: hqchat_protocol::mqtt_proof::SigningKey,
    },
    AuthRefresh {
        signing: hqchat_protocol::mqtt_proof::SigningKey,
    },
    /// A user action whose only answer is success or failure.
    Action(Action),
    /// A friendship action: on success, re-read the directory.
    ThenSync(Action),
    /// A friend request to `to`: kept as sent once the server takes it.
    Invite(String),
    /// Withdrawing (or declining) the request with `peer`.
    Cancel(String),
    /// A report; on success the reported friend is blocked when asked
    /// (a block ends the membership the server checks a report against).
    Report {
        block: Option<hqchat_protocol::PeerId>,
    },
    /// A friend's key, fetched to pin it.
    PinKey(hqchat_protocol::PeerId),
    /// The directory, read in this order: the block list, invites, then
    /// friends. Removals are applied only when the first two were read: a
    /// blocked friend is absent from `/friends` by construction, and a new
    /// identity under an old username often arrives as an invite. `read`
    /// says which read of the directory an answer belongs to: one that has
    /// been overtaken is dropped where it stands.
    Blocked {
        read: u64,
    },
    Invites {
        can_remove: bool,
        read: u64,
    },
    Friends {
        can_remove: bool,
        read: u64,
    },
    /// The groups and the invitations to groups, read after the friends:
    /// who is a friend decides how a member is held.
    Groups {
        read: u64,
    },
    /// Creating a group that will be named `name`.
    GroupCreate {
        name: String,
    },
    /// An admin's request about `peer` in `group`.
    GroupAdmin {
        action: Action,
        group: hqchat_protocol::group::GroupId,
        peer: hqchat_protocol::PeerId,
    },
    /// Accepting the invitation `from` sent to `group`.
    GroupAccept {
        group: hqchat_protocol::group::GroupId,
        from: hqchat_protocol::PeerId,
    },
    GroupDecline {
        group: hqchat_protocol::group::GroupId,
    },
    GroupLeave {
        group: hqchat_protocol::group::GroupId,
    },
    PrekeyCount,
    /// Prekeys published, with every period below this one.
    PublishedPrekeys(u32),
    Transport,
    /// Telling the server whether this client follows the lanes.
    Lanes,
    PeerKey(hqchat_protocol::PeerId),
    Claim(hqchat_protocol::PeerId),
    DeleteAccount,
    /// An upload slot for the file of `msg_id`.
    MediaSlot {
        chat: crate::persist::Chat,
        msg_id: String,
    },
    /// An upload slot for the file a report hands in.
    ReportSlot(Box<crate::media::Filing>),
    /// Deleting a fetched file's blob from the server.
    MediaDelete {
        peer: hqchat_protocol::PeerId,
        msg_id: String,
    },
}

/// The largest body kept to send a request again. An account action is a few
/// hundred bytes; a report that hands in a file is not held twice in memory,
/// so on a lapsed session it fails once and goes on the user's next try.
const REPLAY_BODY_MAX: usize = 64 * 1024;

/// A request under way: what its answer is for and, when it carried a
/// session, what it takes to send it once more should that session have
/// lapsed.
#[derive(Debug)]
pub(crate) struct Sent {
    pub pending: Pending,
    pub replay: Option<Replay>,
    /// Whether something the person did led to the request. What its
    /// answer makes the engine write is theirs, or the app's own, with it.
    pub asked: bool,
    /// The command it serves (`Core::ask`).
    pub ask: u64,
}

/// A session request, as it is sent again under a new session.
#[derive(Debug)]
pub(crate) struct Replay {
    pub method: Method,
    pub path: String,
    pub body: Vec<u8>,
    /// Which session it carried (`Auth::session`).
    pub session: u64,
    /// Sent again already: one more refusal is the server's answer.
    pub again: bool,
    /// As [`Sent::asked`], kept for when it is sent again.
    pub asked: bool,
    /// As [`Sent::ask`].
    pub ask: u64,
}

/// An answer: the status and the body parsed as JSON (`Null` when not JSON).
pub(crate) struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The server's `error` code.
    pub fn code(&self) -> String {
        self.body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    }

    pub fn str(&self, field: &str) -> Option<&str> {
        self.body.get(field).and_then(Value::as_str)
    }
}

impl Core {
    /// Emits a request and remembers what it is for. A session request made
    /// while a sign-in is under way waits for the session instead of going
    /// out without one.
    pub fn request(
        &mut self,
        method: Method,
        path: &str,
        body: Option<Value>,
        with_session: bool,
        pending: Pending,
    ) {
        let authorization = if with_session {
            self.auth.token.clone()
        } else {
            None
        };
        let body = body.map(|b| b.to_string().into_bytes()).unwrap_or_default();
        // `/auth/refresh` answers a lapsed session itself (`on_auth_refresh`).
        let replayable = with_session
            && !matches!(pending, Pending::AuthRefresh { .. })
            && body.len() <= REPLAY_BODY_MAX;
        if !replayable {
            return self.send(pending, None, method, path, authorization, body);
        }
        let replay = Replay {
            method,
            path: path.to_owned(),
            body,
            session: self.auth.session,
            again: false,
            asked: !self.net.slow,
            ask: self.ask,
        };
        if authorization.is_none() {
            if self.auth.in_flight && self.auth.can_wait() {
                return self.auth.waiting.push((pending, replay));
            }
            // No session and none on its way: sent as it is, and the
            // server's refusal goes to the request's own handler.
            return self.send(pending, None, method, path, None, replay.body);
        }
        let body = replay.body.clone();
        self.send(pending, Some(replay), method, path, authorization, body);
    }

    /// Sends a kept request again, under the session held now.
    pub(crate) fn send_again(&mut self, pending: Pending, replay: Replay) {
        let (method, path, body) = (replay.method, replay.path.clone(), replay.body.clone());
        let replay = Replay {
            session: self.auth.session,
            again: true,
            ..replay
        };
        let authorization = self.auth.token.clone();
        self.send(pending, Some(replay), method, &path, authorization, body);
    }

    fn send(
        &mut self,
        pending: Pending,
        replay: Option<Replay>,
        method: Method,
        path: &str,
        authorization: Option<String>,
        body: Vec<u8>,
    ) {
        self.http_next = self.http_next.wrapping_add(1);
        let req = self.http_next;
        // One sent again is as it was when first asked for.
        let asked = replay.as_ref().map_or(!self.net.slow, |r| r.asked);
        let ask = replay.as_ref().map_or(self.ask, |r| r.ask);
        self.http_pending.insert(
            req,
            Sent {
                pending,
                replay,
                asked,
                ask,
            },
        );
        self.emit(Effect::Http {
            req,
            method,
            path: path.to_owned(),
            authorization,
            body,
        });
    }

    /// Routes the answer to request `req`; an unknown id is ignored. A 401
    /// to a request that carried a session is first read as a lapsed session
    /// (`session_refused`).
    pub fn on_http(&mut self, req: u64, status: u16, body: &[u8], now: i64) {
        if let Some(carried) = self.net.carried.remove(&req) {
            // A body of the hide carrier: sealed bytes, not JSON.
            return self.on_carried(carried, status, body, now);
        }
        let Some(Sent {
            pending,
            replay,
            asked,
            ask,
        }) = self.http_pending.remove(&req)
        else {
            return;
        };
        let answer = Answer {
            status,
            body: serde_json::from_slice(body).unwrap_or(Value::Null),
        };
        // An answer is nothing the person did. What it leads the engine to
        // write is theirs only when the request was: a list read because a
        // nudge came, or on a timer, changes no timing on a hide link.
        let slow = std::mem::replace(&mut self.net.slow, !asked);
        // The answer serves the command its request served.
        self.ask = ask;
        match replay {
            Some(replay) if answer.status == 401 => {
                self.session_refused(pending, replay, answer, now);
            }
            _ => self.route(pending, answer, now),
        }
        self.net.slow = slow;
    }

    /// Hands an answer to what its request was for.
    pub(crate) fn route(&mut self, pending: Pending, answer: Answer, now: i64) {
        match pending {
            Pending::AuthInit => self.on_auth_init(answer, now),
            Pending::AuthVerify { signing } => self.on_auth_verify(answer, signing, now),
            Pending::AuthRefresh { signing } => self.on_auth_refresh(answer, signing, now),
            Pending::Action(action) => {
                if answer.ok() {
                    self.done(action);
                } else {
                    self.fail(action, &answer);
                }
            }
            Pending::Invite(to) => self.on_invite_sent(to, answer, now),
            Pending::Cancel(peer) => self.on_cancelled(&peer, answer),
            Pending::PinKey(peer) => self.on_pin_key(peer, answer),
            Pending::Report { block } => self.on_reported(block, answer),
            Pending::ReportSlot(filing) => self.on_report_slot(*filing, answer),
            Pending::DeleteAccount => self.on_account_deleted(answer),
            Pending::Lanes => self.on_lanes(&answer),
            Pending::ThenSync(action) => self.on_then_sync(action, answer),
            // A read overtaken by a later one, or by a friendship action
            // (which is followed by a read of its own), stops here.
            Pending::Blocked { read }
            | Pending::Invites { read, .. }
            | Pending::Friends { read, .. }
                if read != self.directory_read => {}
            Pending::Blocked { read } => self.on_blocked(answer, read, now),
            Pending::Invites { can_remove, read } => self.on_invites(answer, can_remove, read),
            Pending::Friends { can_remove, .. } => self.on_friends(answer, can_remove, now),
            // A list of groups overtaken by a later read stops here as well.
            Pending::Groups { read } if read != self.groups_read => {}
            Pending::Groups { .. } => self.on_groups(&answer, now),
            Pending::GroupCreate { name } => self.on_group_created(name, &answer),
            Pending::GroupAdmin {
                action,
                group,
                peer,
            } => self.on_group_admin(action, &group, &peer, &answer, now),
            Pending::GroupAccept { group, from } => self.on_group_accepted(group, from, &answer),
            Pending::GroupDecline { group } => self.on_group_declined(&group, &answer),
            Pending::GroupLeave { group } => self.on_group_left(&group, &answer, now),
            Pending::PrekeyCount => self.on_prekey_count(answer, now),
            Pending::PublishedPrekeys(until) => {
                let ok = answer.ok();
                self.on_prekeys_published(until, &answer);
                if ok {
                    self.done(Action::PublishPrekeys);
                } else {
                    self.fail(Action::PublishPrekeys, &answer);
                }
            }
            Pending::Transport => self.on_transport(answer, now),
            Pending::PeerKey(peer) => self.on_peer_key(peer, answer),
            Pending::Claim(peer) => self.on_claim(peer, answer, now),
            Pending::MediaSlot { chat, msg_id } => self.on_media_slot(chat, msg_id, answer),
            Pending::MediaDelete { peer, msg_id } => self.on_media_deleted(peer, msg_id, answer),
        }
    }

    pub fn fail(&mut self, action: Action, answer: &Answer) {
        self.emit(Effect::ActionFailed {
            action,
            status: answer.status,
            code: answer.code(),
            ask: self.ask,
        });
    }
}
