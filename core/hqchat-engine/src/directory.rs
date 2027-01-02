//! Friends and prekeys: the directory synced from `/friends/blocked`,
//! `/friends` and `/friends/invites`, the friendship actions, read state,
//! the safety number, and the prekeys kept published: the coming periods of
//! the identity's schedule, each with its path to the root its id commits
//! to, and a pool of one-time keys topped up to 8 when it falls to 4.

use std::collections::{BTreeMap, BTreeSet};

use hqc::KeyPair;
use hqchat_protocol::PeerId;
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::mqtt::QoS;
use hqchat_protocol::topics::{self, TopicId};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::core::{Core, Peer, Prekeys, secs};
use crate::effect::{Action, Effect, Method};
use crate::http::{Answer, Pending};
use crate::media::HandedIn;
use crate::persist::ChatRef;
use crate::types::{CoreError, InviteView, ReportInput, SentInviteView};

/// One-time prekeys kept published.
pub(crate) const PREKEY_POOL: u32 = 8;
/// Replenish once the published pool falls to this.
pub(crate) const PREKEY_REPLENISH_AT: u32 = 4;
/// One-time secrets kept at most, eight pools: far more than can be on
/// their way at once, since a pool is refilled only while this client is
/// online and taking what comes.
pub(crate) const PREKEY_SECRETS_KEPT: usize = 64;

/// The safety number of two ids: SHA-256 of the two raw ids sorted and
/// concatenated, as 12 groups of 5 digits in 3 rows. Both sides compute the
/// same. A v3 id commits to the identity key and the whole prekey schedule,
/// so comparing it covers both.
pub fn safety_number(mine: &[u8], theirs: &[u8]) -> String {
    let (first, second) = if mine < theirs {
        (mine, theirs)
    } else {
        (theirs, mine)
    };
    let mut h = Sha256::new();
    h.update(first);
    h.update(second);
    let hash = h.finalize();
    let groups: Vec<String> = hash
        .chunks_exact(2)
        .take(12)
        .filter_map(|p| match *p {
            [a, b] => Some(format!("{:05}", u16::from_be_bytes([a, b]))),
            _ => None,
        })
        .collect();
    groups
        .chunks(4)
        .map(|row| row.join(" "))
        .collect::<Vec<_>>()
        .join("\n")
}

impl Core {
    // ── Directory ──────────────────────────────────────────────────────────

    /// Re-reads the block list, then invites, then friends. A read still
    /// under way is overtaken: its remaining answers are dropped.
    pub fn sync_directory(&mut self) {
        self.directory_read = self.directory_read.wrapping_add(1);
        let read = self.directory_read;
        self.request(
            Method::Get,
            "/friends/blocked",
            None,
            true,
            Pending::Blocked { read },
        );
    }

    /// Adopts the block list, in both directions (the user may have blocked
    /// or unblocked from another device), then reads invites. A blocked
    /// peer is absent from `/friends` by construction, so this has to land
    /// first or their conversation would be removed with them.
    pub fn on_blocked(&mut self, a: Answer, read: u64, now: i64) {
        let blocked: Option<BTreeSet<PeerId>> = a
            .body
            .get("blocked")
            .and_then(Value::as_array)
            .filter(|_| a.ok())
            .map(|ids| {
                ids.iter()
                    .filter_map(|v| PeerId::parse(&v.as_str()?.to_lowercase()).ok())
                    .collect()
            });
        let Some(me) = self.me.clone() else { return };
        if let Some(blocked) = &blocked {
            let mut unsubscribe = Vec::new();
            let mut changed = false;
            let ids: Vec<PeerId> = self.peers.keys().cloned().collect();
            for id in ids {
                let Some(peer) = self.peers.get_mut(&id) else {
                    continue;
                };
                match (blocked.contains(&id), peer.blocked_at.is_some()) {
                    (true, false) => {
                        if !peer.is_read_only() {
                            unsubscribe.extend(peer_topics(peer, &me));
                        }
                        peer.blocked_at = Some(now);
                        self.forget_session(&id);
                        changed = true;
                    }
                    // Unblocked: an ordinary row again, which `/friends` no
                    // longer lists, so the next pass removes it.
                    (false, true) => {
                        peer.blocked_at = None;
                        changed = true;
                    }
                    _ => {}
                }
            }
            // The whole list is kept: someone blocked may be no friend, only
            // a member of a group, now or later.
            let strangers = self.blocked != *blocked;
            if strangers {
                self.blocked.clone_from(blocked);
            }
            if changed || strangers {
                self.persist_state();
            }
            if changed {
                self.emit(Effect::FriendsChanged);
                self.on_topics_changed(Vec::new(), unsubscribe);
            }
            if strangers {
                self.emit(Effect::GroupsChanged);
            }
        }
        self.request(
            Method::Get,
            "/friends/invites",
            None,
            true,
            Pending::Invites {
                can_remove: blocked.is_some(),
                read,
            },
        );
    }

    /// Makes the directory match `/friends`: new friends added, names and
    /// topic ids updated. A friend no longer listed is kept read-only when
    /// blocked, marked vanished when their username now belongs to another
    /// id (a friend's or an invite's) or a listed friend's account moved
    /// away from their id (`was`, protocol v2 to v3), and otherwise removed
    /// with their session and history.
    pub fn on_friends(&mut self, a: Answer, can_remove: bool, now: i64) {
        let Some(rows) = a
            .body
            .get("friends")
            .and_then(Value::as_array)
            .filter(|_| a.ok())
        else {
            return;
        };
        let Some(me) = self.me.clone() else { return };
        let mut live = BTreeMap::new();
        let mut moved_from = BTreeSet::new();
        for row in rows {
            let text = |k: &str| {
                row.get(k)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_lowercase()
            };
            let (Ok(id), Ok(convo), Ok(handshake)) = (
                PeerId::parse(&text("id")),
                TopicId::parse(&text("convo_id")),
                TopicId::parse(&text("handshake_id")),
            ) else {
                continue;
            };
            if id == me {
                continue;
            }
            if let Ok(was) = PeerId::parse(&text("was")) {
                moved_from.insert(was);
            }
            let username = listed_name(row);
            // Both follow the lanes, by the server's word. A server from
            // before the lanes says nothing, which reads as "shared".
            let split = row.get("split").and_then(Value::as_bool) == Some(true);
            live.insert(id, (username, convo, handshake, split));
        }
        // A name belongs to one account. Listed for two, it stays with the
        // one already called that here, and the other goes by its id.
        let mut holders: BTreeMap<String, PeerId> = BTreeMap::new();
        for (id, (username, _, _, _)) in &live {
            let Some(name) = username.as_deref().map(str::to_lowercase) else {
                continue;
            };
            let holds = self
                .peers
                .get(id)
                .and_then(|p| p.username.as_deref())
                .is_some_and(|held| held.eq_ignore_ascii_case(&name));
            if holds || !holders.contains_key(&name) {
                holders.insert(name, id.clone());
            }
        }
        for (id, (username, _, _, _)) in &mut live {
            let held = username
                .as_deref()
                .and_then(|name| holders.get(&name.to_lowercase()));
            if held.is_some_and(|holder| holder != id) {
                *username = None;
            }
        }

        let mut subscribe: Vec<(String, QoS)> = Vec::new();
        let mut unsubscribe: Vec<String> = Vec::new();
        let mut changed = false;
        let live_names: BTreeSet<String> = live
            .values()
            .filter_map(|(username, _, _, _)| username.clone())
            .chain(self.invites.iter().map(|i| i.username.clone()))
            .filter(|u| !u.is_empty())
            .collect();
        let gone: Vec<PeerId> = self
            .peers
            .iter()
            .filter(|(id, p)| !live.contains_key(*id) && !p.is_read_only())
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            let Some(peer) = self.peers.get_mut(&id) else {
                continue;
            };
            // Same handle, another id, and this one is no longer listed: the
            // person reset or moved device and this identity is gone. Kept,
            // never merged into the new one (that would carry over a
            // verification the new key never earned).
            if moved_from.contains(&id)
                || peer
                    .username
                    .as_deref()
                    .is_some_and(|u| live_names.contains(u))
            {
                unsubscribe.extend(peer_topics(peer, &me));
                peer.vanished_at = Some(now);
                self.forget_session(&id);
                changed = true;
            } else if can_remove {
                unsubscribe.extend(peer_topics(peer, &me));
                self.forget_peer(&id);
                changed = true;
            }
        }
        for (id, (username, convo, handshake, split)) in live {
            if !self.peers.contains_key(&id) {
                let mut friend = Peer::new(id.clone());
                // Known until now through a group: what was pinned and
                // verified is about their key, and comes along.
                if let Some(member) = self.members.remove(&id) {
                    friend.pinned = member.pinned;
                    friend.verified = member.verified;
                }
                self.peers.insert(id.clone(), friend);
            }
            let Some(peer) = self.peers.get_mut(&id) else {
                continue;
            };
            // Listed again: a sync that missed them, not a vanished identity.
            if peer.vanished_at.take().is_some() {
                peer.convo = None;
                changed = true;
            }
            if peer.username != username {
                peer.username = username;
                changed = true;
            }
            if peer.convo.as_ref() != Some(&convo) || peer.handshake.as_ref() != Some(&handshake) {
                unsubscribe.extend(peer_topics(peer, &me));
                peer.convo = Some(convo);
                peer.handshake = Some(handshake);
                subscribe.extend(peer_filters(peer, &me));
                changed = true;
            }
            // Only where this user writes changes: both topics are read
            // either way.
            peer.split = split;
        }
        // A request that was answered is no longer pending.
        let before = self.sent.len();
        let friends: Vec<(String, Option<String>)> = self
            .peers
            .values()
            .filter(|p| !p.is_read_only())
            .map(|p| (p.id.to_string(), p.username.clone()))
            .collect();
        self.sent.retain(|s| {
            !friends.iter().any(|(id, name)| {
                s.to.eq_ignore_ascii_case(id)
                    || name
                        .as_deref()
                        .is_some_and(|n| s.to.eq_ignore_ascii_case(n))
            })
        });
        if self.sent.len() != before {
            changed = true;
            self.emit(Effect::InvitesChanged);
        }
        if changed {
            self.persist_state();
            self.emit(Effect::FriendsChanged);
            self.on_topics_changed(subscribe, unsubscribe);
        }
        self.fetch_missing_keys();
        // A new friend's greeting may have come ahead of this list.
        self.open_early_inits(&topics::inbox_topic(&me), now);
        // Who is a friend is settled: the groups are read against it.
        self.sync_groups();
    }

    /// Adopts the invites waiting for an answer, then reads `/friends`.
    pub fn on_invites(&mut self, a: Answer, can_remove: bool, read: u64) {
        let rows = a
            .body
            .get("invites")
            .and_then(Value::as_array)
            .filter(|_| a.ok());
        self.request(
            Method::Get,
            "/friends",
            None,
            true,
            Pending::Friends {
                can_remove: can_remove && rows.is_some(),
                read,
            },
        );
        let Some(rows) = rows else {
            return;
        };
        let invites: Vec<InviteView> = rows
            .iter()
            .filter_map(|r| {
                let id = PeerId::parse(&r.get("id")?.as_str()?.to_lowercase()).ok()?;
                Some(InviteView {
                    id: id.to_string(),
                    username: listed_name(r).unwrap_or_default(),
                })
            })
            .collect();
        if invites != self.invites {
            self.invites = invites;
            self.emit(Effect::InvitesChanged);
        }
    }

    /// Removes a friend from this device: the peer and every message with
    /// them, and the session unless a group still reaches them. Then they
    /// stay as a co-member, with no conversation.
    pub fn forget_peer(&mut self, id: &PeerId) {
        let friend = self.peers.remove(id);
        match friend {
            Some(friend) if self.shares_group(id) => self.keep_as_member(friend),
            _ => self.forget_session(id),
        }
        self.delete_messages(id);
        self.forget_media(id);
    }

    /// Forgets a vanished identity and its history, which only the user
    /// decides: there is no friendship left on the server to end.
    pub fn forget_vanished(&mut self, id: &PeerId) -> Result<(), CoreError> {
        if self.peers.get(id).is_none_or(|p| p.vanished_at.is_none()) {
            return Err(CoreError::State(
                "only a vanished identity is forgotten".into(),
            ));
        }
        self.forget_peer(id);
        self.persist_state();
        self.emit(Effect::FriendsChanged);
        Ok(())
    }

    /// Marks every received message with `peer` read, up to now.
    pub fn mark_read(&mut self, id: &PeerId) -> Result<(), CoreError> {
        self.unlocked()?;
        let last = self.last_stamp;
        let peer = self.peers.get_mut(id).ok_or(CoreError::NotAFriend)?;
        if peer.unread == 0 && peer.read_until >= last {
            return Ok(());
        }
        peer.unread = 0;
        peer.read_until = last;
        self.persist_state();
        self.emit(Effect::FriendsChanged);
        Ok(())
    }

    /// Sends a friendship action. A read of the directory under way was
    /// started before the server knew of it: it is overtaken, and the answer
    /// to the action starts a new one.
    pub fn friendship(&mut self, action: Action, path: &str, body: Value) {
        self.directory_read = self.directory_read.wrapping_add(1);
        self.request(
            Method::Post,
            path,
            Some(body),
            true,
            Pending::ThenSync(action),
        );
    }

    pub fn on_then_sync(&mut self, action: Action, a: Answer) {
        if a.ok() {
            self.done(action);
        } else {
            self.fail(action, &a);
        }
        // Either way: the action overtook any read under way, so the
        // directory is read again from the start.
        self.sync_directory();
    }

    /// Sends a friend request to a username or id.
    pub fn invite(&mut self, to: &str) {
        self.request(
            Method::Post,
            "/friends/invite",
            Some(json!({ "to": to })),
            true,
            Pending::Invite(to.to_owned()),
        );
    }

    pub fn on_invite_sent(&mut self, to: String, a: Answer, now: i64) {
        if !a.ok() {
            return self.fail(Action::Invite, &a);
        }
        if !self.sent.iter().any(|s| s.to.eq_ignore_ascii_case(&to)) {
            self.sent.push(SentInviteView { to, at: now });
            self.persist_state();
        }
        self.emit(Effect::InvitesChanged);
        self.done(Action::Invite);
        self.sync_directory();
    }

    /// Withdraws a request sent to `peer`, or declines one from them.
    pub fn cancel(&mut self, peer: &str) {
        self.request(
            Method::Post,
            "/friends/cancel",
            Some(json!({ "peer": peer })),
            true,
            Pending::Cancel(peer.to_owned()),
        );
    }

    pub fn on_cancelled(&mut self, peer: &str, a: Answer) {
        if !a.ok() {
            return self.fail(Action::Cancel, &a);
        }
        self.sent.retain(|s| !s.to.eq_ignore_ascii_case(peer));
        self.persist_state();
        self.emit(Effect::InvitesChanged);
        self.done(Action::Cancel);
        self.sync_directory();
    }

    /// Records that the user compared the safety number with `peer`: a
    /// friend, or a member of a group of theirs who is not one.
    pub fn set_verified(&mut self, peer: &PeerId, verified: bool) -> Result<(), CoreError> {
        self.unlocked()?;
        let no_key = || CoreError::State("no pinned key to verify".into());
        if let Some(p) = self.peers.get_mut(peer) {
            if p.pinned.is_none() {
                return Err(no_key());
            }
            if p.verified != verified {
                p.verified = verified;
                self.persist_state();
                self.emit(Effect::FriendsChanged);
            }
            return Ok(());
        }
        let m = self.members.get_mut(peer).ok_or(CoreError::NotAFriend)?;
        if m.pinned.is_none() {
            return Err(no_key());
        }
        if m.verified != verified {
            m.verified = verified;
            self.persist_state();
            self.emit(Effect::GroupsChanged);
        }
        Ok(())
    }

    /// Fetches the key of every friend who has none pinned, so the safety
    /// number can be shown before the first message (a key never changes
    /// for an id, so this happens once per friend).
    pub(crate) fn fetch_missing_keys(&mut self) {
        let friends = self
            .peers
            .values()
            .filter(|p| p.pinned.is_none() && !p.is_read_only())
            .map(|p| p.id.clone());
        // Someone reached through a group is pinned the same way.
        let members = self
            .members
            .values()
            .filter(|m| m.pinned.is_none())
            .map(|m| m.id.clone());
        let missing: Vec<PeerId> = friends
            .chain(members)
            .filter(|id| !self.key_fetches.contains(id))
            .collect();
        for id in missing {
            self.key_fetches.insert(id.clone());
            self.request(
                Method::Get,
                &format!("/peer/{id}/key"),
                None,
                false,
                Pending::PinKey(id),
            );
        }
    }

    pub fn on_pin_key(&mut self, peer: PeerId, a: Answer) {
        self.key_fetches.remove(&peer);
        let record = record_of(&a).filter(|r| a.ok() && peer.matches_record(r));
        let Some(record) = record else {
            // Unknown (a deleted account) or not their record: nothing is pinned.
            return;
        };
        if let Some(p) = self.peers.get_mut(&peer) {
            if p.pinned.is_none() {
                p.pinned = Some(record);
                self.persist_state();
                self.emit(Effect::FriendsChanged);
            }
        } else if let Some(m) = self.members.get_mut(&peer)
            && m.pinned.is_none()
        {
            m.pinned = Some(record);
            self.persist_state();
            self.emit(Effect::GroupsChanged);
        }
    }

    /// Files a report about a friend, or about a member of a group this user
    /// is in or left, quoting at most one message they sent (the user's copy
    /// of it), then blocks them if asked. Nothing the user wrote, nothing
    /// anyone else wrote, and no other message, leaves the device with it.
    pub fn report(&mut self, r: &ReportInput) -> Result<(), CoreError> {
        let peer_id = PeerId::parse(&r.peer)?;
        let mut body = serde_json::Map::new();
        let quoted = if let Some(group) = &r.group {
            let gid = crate::roster::group_id(group)
                .filter(|gid| self.groups.contains_key(gid))
                .ok_or_else(|| CoreError::State("not a group of this user".into()))?;
            if Some(&peer_id) == self.me.as_ref() {
                return Err(CoreError::State("a report is about someone else".into()));
            }
            body.insert("group".into(), json!(gid.to_string()));
            match &r.msg_id {
                Some(id) => Some(self.handed_in(ChatRef::Group(&gid), &peer_id, id)?),
                None => None,
            }
        } else {
            let convo = self
                .peers
                .get(&peer_id)
                .and_then(|p| p.convo.clone())
                .ok_or(CoreError::NotAFriend)?;
            body.insert("conversation".into(), json!(convo.as_str()));
            match &r.msg_id {
                Some(id) => Some(self.handed_in(ChatRef::Peer(&peer_id), &peer_id, id)?),
                None => None,
            }
        };
        body.insert("peer".into(), json!(peer_id.as_str()));
        body.insert("category".into(), json!(r.reason));
        let mut file = None;
        match quoted {
            Some(HandedIn::Text { msg_id, text }) => {
                body.insert("excerpt".into(), json!(text));
                body.insert("messageId".into(), json!(msg_id));
            }
            Some(HandedIn::File { msg_id, sealed }) => {
                body.insert("messageId".into(), json!(msg_id));
                file = Some(sealed);
            }
            None => {}
        }
        if let Some(note) = r.note.as_deref().filter(|n| !n.is_empty()) {
            body.insert("note".into(), json!(note));
        }
        let block = r.block.then_some(peer_id);
        // A file goes to the storage first, and the report names it.
        if let Some(sealed) = file {
            return self.file_report(body, block, sealed);
        }
        self.request(
            Method::Post,
            "/report",
            Some(Value::Object(body)),
            true,
            Pending::Report { block },
        );
        Ok(())
    }

    pub fn on_reported(&mut self, block: Option<PeerId>, a: Answer) {
        if !a.ok() {
            return self.fail(Action::Report, &a);
        }
        self.done(Action::Report);
        if let Some(peer) = block {
            self.friendship(
                Action::Block,
                "/friends/block",
                json!({ "peer": peer.as_str() }),
            );
        }
    }

    /// The safety number with a friend, or with a member of a group of this
    /// user's, whose record is pinned.
    pub fn fingerprint(&self, peer: &PeerId) -> Option<String> {
        let mine = self.me.as_ref()?;
        let pinned = match self.peers.get(peer) {
            Some(p) => p.pinned.is_some(),
            None => self.members.get(peer).is_some_and(|m| m.pinned.is_some()),
        };
        pinned.then(|| safety_number(&mine.to_bytes(), &peer.to_bytes()))
    }

    // ── Prekeys ────────────────────────────────────────────────────────────

    /// Keeps a bundle published: moves the schedule to the current period,
    /// publishes the coming periods not published yet, and keeps the
    /// one-time pool topped up.
    pub fn ensure_prekeys(&mut self, now: i64) {
        self.advance_prekeys(now);
        let Some(u) = self.unlocked.as_ref() else {
            return;
        };
        let fresh = u.prekeys.is_none();
        let periods = u.schedule.unpublished(secs(now));
        if fresh || !periods.is_empty() {
            self.publish_prekeys(now, if fresh { PREKEY_POOL } else { 0 });
        }
        if !fresh {
            self.request(
                Method::Get,
                "/prekeys/count",
                None,
                true,
                Pending::PrekeyCount,
            );
        }
    }

    /// Moves the schedule to the current period. A challenge outstanding
    /// for an init to a period the move would wipe gets that period's key
    /// first, so its proof can still open it.
    pub fn advance_prekeys(&mut self, now: i64) {
        let Some(u) = self.unlocked.as_ref() else {
            return;
        };
        let held = self.convo.hold_keys_before_advance(&u.schedule, now);
        let Some(u) = self.unlocked.as_mut() else {
            return;
        };
        let changed = u.schedule.advance(secs(now));
        self.convo.adopt_held_keys(held, now);
        if changed {
            self.persist_state();
        }
    }

    pub fn on_prekey_count(&mut self, a: Answer, now: i64) {
        if !a.ok() {
            return;
        }
        // A count past u32 is absurd; read it as "plenty" rather than truncate it.
        let remaining = a
            .body
            .get("remaining")
            .and_then(Value::as_u64)
            .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX));
        if remaining <= PREKEY_REPLENISH_AT {
            self.publish_prekeys(now, PREKEY_POOL.saturating_sub(remaining));
        }
    }

    /// Mints `count` one-time keys and saves their secrets, then publishes
    /// them with every coming period not published yet, each with its path
    /// to the root this client's id commits to.
    fn publish_prekeys(&mut self, now: i64, count: u32) {
        let Some(u) = self.unlocked.as_mut() else {
            return;
        };
        let periods = u.schedule.unpublished(secs(now));
        let mut medium = Vec::new();
        for index in periods.clone() {
            let Ok((public, path)) = u.schedule.published(index) else {
                return;
            };
            medium.push(json!({
                "index": index,
                "prekey": hex::encode(public.as_bytes()),
                "path": path.iter().map(hex::encode).collect::<Vec<_>>(),
            }));
        }
        let p = u.prekeys.get_or_insert_with(|| Prekeys {
            one_time: BTreeMap::new(),
            next_id: 0,
        });
        let mut minted = Vec::new();
        for _ in 0..count {
            let Ok(KeyPair { public, secret }) = hqc::generate_keypair() else {
                return;
            };
            let id = p.next_id;
            p.next_id = p.next_id.wrapping_add(1);
            p.one_time.insert(id, secret);
            minted.push(json!({ "id": id, "prekey": hex::encode(public.as_bytes()) }));
        }
        // A key claimed and never used would be kept for ever: the oldest go.
        while p.one_time.len() > PREKEY_SECRETS_KEPT {
            p.one_time.pop_first();
        }
        if medium.is_empty() && minted.is_empty() {
            return;
        }
        if !medium.is_empty() {
            u.schedule.in_flight_until = Some(periods.end);
        }
        // Secrets are saved before the public halves leave.
        if self.save_state().is_err() {
            return;
        }
        let body = json!({ "medium": medium, "oneTime": minted });
        self.request(
            Method::Post,
            "/prekeys",
            Some(body),
            true,
            Pending::PublishedPrekeys(periods.end),
        );
    }

    /// The server took the periods below `until`, or refused them (then
    /// the next tick sends them again).
    pub fn on_prekeys_published(&mut self, until: u32, a: &Answer) {
        let Some(u) = self.unlocked.as_mut() else {
            return;
        };
        u.schedule.in_flight_until = None;
        if a.ok() && until > u.schedule.published_until {
            u.schedule.published_until = until;
            self.persist_state();
        }
    }

    /// On a timer: moves the schedule into a new period and publishes the
    /// period that comes into reach, while signed in.
    pub fn keep_schedule(&mut self, now: i64) {
        let due = self
            .unlocked
            .as_ref()
            .is_some_and(|u| u.schedule.due(secs(now)));
        if !due {
            return;
        }
        self.advance_prekeys(now);
        let unpublished = self
            .unlocked
            .as_ref()
            .is_some_and(|u| !u.schedule.unpublished(secs(now)).is_empty());
        if unpublished && self.auth.token.is_some() {
            self.publish_prekeys(now, 0);
        }
    }
}

/// The username a row of the server's gives. One with a character no username
/// has is none at all: two names that differ must look different.
pub(crate) fn listed_name(row: &Value) -> Option<String> {
    row.get("username")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty() && u.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .map(str::to_owned)
}

/// An identity record as `GET /peer/{id}/key` returns it, checked for shape
/// (sizes, an epoch on a period boundary) but not yet against an id.
pub(crate) fn record_of(a: &Answer) -> Option<IdentityRecord> {
    let hex32 = |k: &str| a.str(k).and_then(|h| hex::decode(h.to_lowercase()).ok());
    let pk = hqc::PublicKey::from_bytes(&hex32("publicKey")?).ok()?;
    let root: [u8; 32] = hex32("prekeyRoot")?.try_into().ok()?;
    let epoch = a.body.get("epoch")?.as_u64()?;
    IdentityRecord::new(pk, root, epoch).ok()
}

/// A friend's topics: conversation and handshake at QoS 1, presence at
/// QoS 0. None for a read-only peer.
pub(crate) fn peer_filters(p: &Peer, me: &PeerId) -> Vec<(String, QoS)> {
    use hqchat_protocol::topics;
    let mut t = Vec::new();
    if p.is_read_only() {
        return t;
    }
    // The shared topic and the friend's lane, for each of the two: a friend
    // whose client knows no lanes, or whose list is stale, writes on the
    // shared one.
    for topic in p.convo_in(me).into_iter().chain(p.handshake_in(me)) {
        t.push((topic, QoS::AtLeastOnce));
    }
    t.push((topics::presence_topic(&p.id), QoS::AtMostOnce));
    t
}

fn peer_topics(p: &Peer, me: &PeerId) -> Vec<String> {
    peer_filters(p, me).into_iter().map(|(t, _)| t).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_safety_number_is_symmetric_and_covers_both_ids() {
        let a = [1u8; 32];
        let b = [2u8; 32];
        let n = safety_number(&a, &b);
        assert_eq!(safety_number(&b, &a), n);
        assert_eq!(n.lines().count(), 3);
        assert_eq!(n.split_whitespace().count(), 12);
        assert_ne!(safety_number(&a, &[3u8; 32]), n);
    }
}
