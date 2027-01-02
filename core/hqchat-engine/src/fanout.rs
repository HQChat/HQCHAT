//! Sending to a group and receiving from one.
//!
//! A group has no key: a message is kept once, under the group, and sealed
//! once per member on the session the two share ([`crate::convo`]). What
//! this module adds to a one-to-one exchange:
//!
//! - **Who a copy is for.** The members the roster held names and the server
//!   lists, decided again when each copy is sealed: nothing goes to a member
//!   who left or was removed since the message was written, nor to someone
//!   this user blocked.
//! - **Where it goes.** To the mailbox the member has in that group. Someone
//!   reached only through a group has no conversation with this user: a body
//!   that is not for a group is taken from friends only.
//! - **Who it is taken from.** A member the server lists in the group and
//!   the roster held names. A message from someone the roster does not name
//!   yet waits, bounded, for the roster that adds them.
//! - **The roster.** Its admin seals it for every member and sends it again
//!   until each confirms; it is taken by [`Group::take_roster`]'s rules.
//! - **One status.** Each member's receipt is kept with the message, and
//!   folded: "delivered to 7 of 9".
//! - **A pace.** One message is as many publishes as there are members, and
//!   the broker bounds what a connection sends each second.

use std::collections::{HashMap, HashSet};

use hqchat_protocol::PeerId;
use hqchat_protocol::body::Body;
use hqchat_protocol::envelope::Kind;
use hqchat_protocol::group::{GroupBody, GroupContent, GroupId, GroupMessage, roster_hash};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::topics;
use zeroize::Zeroizing;

use crate::convo::{Outgoing, new_msg_id};
use crate::core::Core;
use crate::effect::Effect;
use crate::group::{Early, RosterRefusal};
use crate::net::InFlight;
use crate::persist::{self, StoredMessage};
use crate::types::{CoreError, Delivery};

/// A roster the broker took and its member never confirmed goes again after
/// this long: the queue the broker holds for a member away is bounded, and
/// sending more often would fill it.
pub(crate) const ROSTER_RESEND_MS: i64 = 6 * 60 * 60 * 1000;
/// A roster the broker first took on this run goes again after each of
/// these waits while its member confirms nothing. The broker keeps nothing
/// for a topic nobody reads, and someone who just accepted reads their
/// mailbox only once the server's answer reached them: the admin can learn
/// of them sooner. Three more copies at most, so the queue of a member who
/// is away stays small; after them, and after a restart, the long wait
/// applies.
pub(crate) const ROSTER_EARLY_MS: [i64; 3] = [10_000, 60_000, 600_000];
/// The pace of copies for groups: the broker allows a connection 50
/// messages and 1 MB a second, and receipts and everything else share it.
const PACE_WINDOW_MS: i64 = 1000;
const PACE_FRAMES: u32 = 30;
const PACE_BYTES: usize = 600 * 1024;
/// Messages kept, per group, from members no roster held names yet.
const MAX_EARLY: usize = 64;
/// Roster frames whose confirmation is awaited, and messages of groups sent
/// lately, remembered by id.
const MAX_REMEMBERED: usize = 1024;
/// How far back a group's history is searched for copies to send again.
const REQUEUE_DEPTH: usize = 200;

/// What does not outlive the process.
#[derive(Default)]
pub(crate) struct Fanout {
    /// Roster frames sent and not confirmed: their id, and whose roster of
    /// which version they carried.
    roster_frames: HashMap<String, (GroupId, PeerId, u32)>,
    /// Rosters published on this link the broker has not acknowledged.
    rosters_in_flight: HashSet<(GroupId, PeerId)>,
    /// Rosters the broker first took on this run and nobody confirmed: how
    /// many early copies followed, and when the next one goes. Not kept.
    early: HashMap<(GroupId, PeerId), (usize, i64)>,
    /// Messages sent to groups lately: where a receipt for one belongs.
    sent: HashMap<String, GroupId>,
    /// The second being counted: when it began, and the copies and bytes
    /// published in it.
    window: (i64, u32, usize),
    /// When what the pace held back goes on.
    pub wake: Option<i64>,
}

impl Fanout {
    pub fn link_down(&mut self) {
        self.rosters_in_flight.clear();
    }
}

/// What taking an opened frame's body came to.
#[derive(Default)]
pub(crate) struct Taken {
    /// A message newly kept, and the group it is for when it is for one.
    pub added: Option<(Option<GroupId>, StoredMessage)>,
    /// Whether its sender is sent a receipt, and for which group: none
    /// within the conversation.
    pub receipt: Option<Option<GroupId>>,
    /// The group whose roster or members changed: what waited for that goes
    /// on once the session is saved.
    pub moved: Option<GroupId>,
}

impl Taken {
    /// Nothing to show, and a receipt for its sender.
    pub fn answered(via: Option<GroupId>) -> Self {
        Taken {
            receipt: Some(via),
            ..Taken::default()
        }
    }
}

fn protocol(e: hqchat_protocol::Error) -> CoreError {
    CoreError::State(format!("group body: {e:?}"))
}

impl Core {
    // ── Who and where ──────────────────────────────────────────────────────

    /// The identity record pinned for `id`, friend or co-member.
    pub(crate) fn pinned_of(&self, id: &PeerId) -> Option<&IdentityRecord> {
        match self.peers.get(id) {
            Some(p) => p.pinned.as_ref(),
            None => self.members.get(id).and_then(|m| m.pinned.as_ref()),
        }
    }

    /// Pins `record` for `id` when nothing is pinned yet: a record once
    /// pinned is never replaced.
    pub(crate) fn pin(&mut self, id: &PeerId, record: IdentityRecord) {
        if let Some(p) = self.peers.get_mut(id) {
            if p.pinned.is_none() {
                p.pinned = Some(record);
            }
        } else if let Some(m) = self.members.get_mut(id)
            && m.pinned.is_none()
        {
            m.pinned = Some(record);
        }
    }

    /// Someone this user blocked, friend or not, or whose identity was
    /// replaced: nothing is sealed for them and nothing taken from them, in a
    /// group or not.
    pub(crate) fn shut_out(&self, id: &PeerId) -> bool {
        self.blocked.contains(id)
            || self
                .peers
                .get(id)
                .is_some_and(crate::core::Peer::is_read_only)
    }

    /// The group whose mailbox for this user `topic` is.
    pub(crate) fn group_of_mailbox(&self, topic: &str) -> Option<GroupId> {
        let me = self.me.as_ref()?;
        self.groups
            .values()
            .filter(|g| !g.is_read_only())
            .find(|g| g.mailboxes.get(me).map(topics::mailbox_topic).as_deref() == Some(topic))
            .map(|g| g.id)
    }

    /// Whether `topic` is this user's mailbox in a group the server lists
    /// `sender` in.
    pub(crate) fn mailbox_lists(&self, topic: &str, sender: &PeerId) -> bool {
        self.group_of_mailbox(topic)
            .and_then(|gid| self.groups.get(&gid))
            .is_some_and(|g| g.mailboxes.contains_key(sender))
    }

    /// A mailbox `peer` has in a group shared with this user.
    pub(crate) fn reach_topic(&self, peer: &PeerId) -> Option<String> {
        self.groups
            .values()
            .filter(|g| !g.is_read_only())
            .find_map(|g| g.mailboxes.get(peer))
            .map(topics::mailbox_topic)
    }

    /// Where a frame for `peer` goes: the mailbox they have in `via`; with
    /// no group, the conversation, or for someone who is no friend a mailbox
    /// they have in a shared group.
    pub(crate) fn frame_topic(&self, peer: &PeerId, via: Option<&GroupId>) -> Option<String> {
        match via {
            Some(gid) => self
                .groups
                .get(gid)
                .filter(|g| !g.is_read_only())
                .and_then(|g| g.mailboxes.get(peer))
                .map(topics::mailbox_topic),
            None => self
                .peers
                .get(peer)
                .zip(self.me.as_ref())
                .and_then(|(p, me)| p.convo_out(me))
                .or_else(|| self.reach_topic(peer)),
        }
    }

    // ── The pace ───────────────────────────────────────────────────────────

    /// Whether one more copy may go in this second. When not, a tick is
    /// asked for at the next one.
    pub(crate) fn pace(&mut self, now: i64) -> bool {
        let (began, frames, bytes) = self.fanout.window;
        if now.saturating_sub(began) >= PACE_WINDOW_MS || now < began {
            self.fanout.window = (now, 0, 0);
            return true;
        }
        if frames < PACE_FRAMES && bytes < PACE_BYTES {
            return true;
        }
        self.fanout.wake = Some(began.saturating_add(PACE_WINDOW_MS));
        // Asked for here: nothing else may bring a tick that soon.
        self.schedule(now);
        false
    }

    /// Counts a copy of `bytes` published in this second.
    pub(crate) fn paced(&mut self, bytes: usize) {
        let w = &mut self.fanout.window;
        w.1 = w.1.saturating_add(1);
        w.2 = w.2.saturating_add(bytes);
    }

    /// The pace's second is over: what it held back goes on.
    pub(crate) fn pace_tick(&mut self, now: i64) {
        if self.fanout.wake.is_some_and(|t| now >= t) {
            self.fanout.wake = None;
            self.flush_all(now);
        }
    }

    // ── Sending ────────────────────────────────────────────────────────────

    /// Sends `text` to a group: kept once, then sealed for each member.
    pub fn send_group_text(
        &mut self,
        gid: &GroupId,
        text: &str,
        now: i64,
    ) -> Result<(), CoreError> {
        self.send_group_message(gid, GroupMessage::Text(text.to_owned()), now)
    }

    fn send_group_message(
        &mut self,
        gid: &GroupId,
        message: GroupMessage,
        now: i64,
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        let me = self.me.clone().ok_or(CoreError::NoIdentity)?;
        let to = self
            .group_recipients(gid)
            .ok_or_else(|| CoreError::State("not a group this user is in".into()))?;
        let seq = self.groups.get(gid).map_or(0, |g| g.seq).saturating_add(1);
        let msg_id = new_msg_id()?;
        let at = self.stamp(now);
        let sending = persist::delivery_byte(Delivery::Sending);
        let mut record =
            StoredMessage::of_group(msg_id.clone(), true, &me, message, seq, at, Some(sending))?;
        if let Some(part) = record.group.as_mut() {
            part.recipients = to.iter().map(|m| (m.to_string(), sending)).collect();
        }
        record.fold_recipients();
        self.put_message(gid, &record)?;
        if let Some(g) = self.groups.get_mut(gid) {
            g.seq = seq;
        }
        for peer in &to {
            self.convo.outbox.push(Outgoing {
                peer: peer.clone(),
                msg_id: msg_id.clone(),
                group: Some(*gid),
                in_flight: false,
            });
        }
        self.remember_sent(&msg_id, gid);
        self.save_state()?;
        if let Some(view) = self.group_view_of(gid, &record) {
            self.emit(Effect::MessageAdded(view));
        }
        for peer in &to {
            self.flush(peer, now);
        }
        Ok(())
    }

    /// Whom a message written to `gid` now is sealed for: every member the
    /// roster names but this user and anyone they blocked. None when this
    /// user cannot write to the group: it is not held, they left it, or no
    /// roster of it came yet.
    pub(crate) fn group_recipients(&self, gid: &GroupId) -> Option<Vec<PeerId>> {
        let me = self.me.as_ref()?;
        let g = self
            .groups
            .get(gid)
            .filter(|g| !g.is_read_only() && g.roster.is_some())?;
        Some(
            g.members()
                .into_iter()
                .filter(|m| m != me && !self.shut_out(m))
                .collect(),
        )
    }

    /// Notes `status` on every copy of an outgoing message not confirmed
    /// yet: a file of a group has one upload behind all its copies.
    pub(crate) fn set_group_copies(&mut self, gid: &GroupId, msg_id: &str, status: Delivery) {
        let copies: Vec<PeerId> = self
            .message_slot_of(gid, msg_id)
            .and_then(|slot| self.get_message(&slot).ok().flatten())
            .and_then(|m| m.group)
            .map(|part| part.recipients)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(id, _)| PeerId::parse(&id).ok())
            .collect();
        for peer in copies {
            self.set_recipient(gid, &peer, msg_id, Some(status));
        }
    }

    pub(crate) fn remember_sent(&mut self, msg_id: &str, gid: &GroupId) {
        if self.fanout.sent.len() >= MAX_REMEMBERED {
            self.fanout.sent.clear();
        }
        self.fanout.sent.insert(msg_id.to_owned(), *gid);
    }

    /// The plaintext of `record`'s copy for `peer`, under the roster held
    /// now. None when nothing is sealed for them: they are not a member any
    /// more, or this user blocked them.
    pub(crate) fn group_plain(
        &self,
        gid: &GroupId,
        peer: &PeerId,
        record: &StoredMessage,
    ) -> Option<Zeroizing<Vec<u8>>> {
        let g = self.groups.get(gid).filter(|g| g.has_member(peer))?;
        if self.shut_out(peer) {
            return None;
        }
        let held = g.roster.as_ref()?;
        let body = GroupBody {
            gid: *gid,
            version: held.version,
            roster_hash: roster_hash(gid, held.version, &held.roster).ok()?,
            seq: record.group.as_ref()?.seq,
            content: GroupContent::Message(record.group_message().ok()?),
        };
        Body::Group(body).encode().ok().map(Zeroizing::new)
    }

    /// Notes how far `peer`'s copy of an outgoing message got, or with no
    /// status that there is no copy for them any more, and folds every
    /// member's into the message's one status.
    pub(crate) fn set_recipient(
        &mut self,
        gid: &GroupId,
        peer: &PeerId,
        msg_id: &str,
        status: Option<Delivery>,
    ) {
        let Some(slot) = self.message_slot_of(gid, msg_id) else {
            return;
        };
        let Ok(Some(mut m)) = self.get_message(&slot) else {
            return;
        };
        let before = (m.delivery, m.receipts());
        let Some(part) = m.group.as_mut().filter(|_| m.outgoing) else {
            return;
        };
        let id = peer.to_string();
        match status {
            None => part.recipients.retain(|(r, _)| *r != id),
            Some(status) => {
                let Some(entry) = part.recipients.iter_mut().find(|(r, _)| *r == id) else {
                    return;
                };
                let current = persist::delivery_of(entry.1);
                // A copy only moves forward, except a retry out of Failed;
                // one that was confirmed stays confirmed.
                let allowed = match (current, status) {
                    (Delivery::Failed, Delivery::Sending) => true,
                    (Delivery::Delivered, _) => false,
                    (c, s) => s > c,
                };
                if !allowed {
                    return;
                }
                entry.1 = persist::delivery_byte(status);
            }
        }
        m.fold_recipients();
        if self.put_message(gid, &m).is_err() {
            return;
        }
        if m.delivery != before.0
            && let Some(status) = m.delivery.map(persist::delivery_of)
        {
            self.emit(Effect::MessageStatus {
                msg_id: msg_id.to_owned(),
                status,
            });
        }
        let (delivered, of) = m.receipts();
        if (delivered, of) != before.1 {
            self.emit(Effect::MessageReceipts {
                msg_id: msg_id.to_owned(),
                delivered,
                of,
            });
        }
    }

    /// Sends again a message of a group to the members it has not reached.
    pub(crate) fn retry_group(&mut self, msg_id: &str, now: i64) -> Result<(), CoreError> {
        let gids: Vec<GroupId> = self.groups.keys().copied().collect();
        let found = gids.into_iter().find_map(|gid| {
            let slot = self.message_slot_of(&gid, msg_id)?;
            let m = self.get_message(&slot).ok().flatten()?;
            m.outgoing.then_some((gid, m))
        });
        let Some((gid, m)) = found else {
            return Err(CoreError::State("no such message".into()));
        };
        // A file still to upload goes through its upload again; one whose
        // upload was given up has no pointer to seal.
        if self.retry_upload((&gid).into(), msg_id)
            || matches!(m.attachment, Some(persist::StoredAttachment::Unsent(_)))
        {
            return Ok(());
        }
        let again: Vec<PeerId> = m
            .group
            .iter()
            .flat_map(|part| &part.recipients)
            .filter(|(_, d)| persist::delivery_of(*d) != Delivery::Delivered)
            .filter_map(|(id, _)| PeerId::parse(id).ok())
            .collect();
        for peer in &again {
            if !self.queued(peer, msg_id) {
                self.convo.outbox.push(Outgoing {
                    peer: peer.clone(),
                    msg_id: msg_id.to_owned(),
                    group: Some(gid),
                    in_flight: false,
                });
            }
            self.set_recipient(&gid, peer, msg_id, Some(Delivery::Sending));
        }
        self.remember_sent(msg_id, &gid);
        self.save_state()?;
        for peer in &again {
            self.flush(peer, now);
        }
        Ok(())
    }

    /// After a session with `peer` started over: every copy for them not
    /// confirmed goes again, and so does any roster they are owed. What was
    /// sealed on the session given up cannot be opened.
    pub(crate) fn requeue_group_copies(&mut self, peer: &PeerId) {
        let id = peer.to_string();
        let gids: Vec<GroupId> = self
            .groups
            .values()
            .filter(|g| g.has_member(peer))
            .map(|g| g.id)
            .collect();
        for gid in gids {
            if let Some(at) = self.groups.get_mut(&gid).and_then(|g| g.owed.get_mut(peer)) {
                *at = 0;
            }
            self.fanout.rosters_in_flight.remove(&(gid, peer.clone()));
            for slot in self.message_slots(&gid).iter().rev().take(REQUEUE_DEPTH) {
                let Ok(Some(m)) = self.get_message(slot) else {
                    continue;
                };
                let copy = m
                    .group
                    .as_ref()
                    .filter(|_| m.outgoing)
                    .and_then(|part| part.recipients.iter().find(|(r, _)| *r == id));
                match copy.map(|(_, d)| persist::delivery_of(*d)) {
                    // Everything before one they confirmed reached them.
                    Some(Delivery::Delivered) => break,
                    Some(_) if !self.queued(peer, &m.msg_id) => {
                        self.convo.outbox.push(Outgoing {
                            peer: peer.clone(),
                            msg_id: m.msg_id.clone(),
                            group: Some(gid),
                            in_flight: false,
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    // ── Rosters and leaving ────────────────────────────────────────────────

    /// The groups whose roster `peer` is owed and is due: never taken by
    /// the broker, or taken long ago and not confirmed.
    pub(crate) fn rosters_due(&self, peer: &PeerId, now: i64) -> Vec<GroupId> {
        if self.shut_out(peer) {
            return Vec::new();
        }
        self.groups
            .values()
            .filter(|g| !g.is_read_only() && g.mailboxes.contains_key(peer))
            .filter(|g| {
                g.owed.get(peer).is_some_and(|at| {
                    *at == 0
                        || now.saturating_sub(*at) >= ROSTER_RESEND_MS
                        || self
                            .fanout
                            .early
                            .get(&(g.id, peer.clone()))
                            .is_some_and(|(_, due)| now >= *due)
                })
            })
            .filter(|g| {
                !self
                    .fanout
                    .rosters_in_flight
                    .contains(&(g.id, peer.clone()))
            })
            .map(|g| g.id)
            .collect()
    }

    /// Everyone owed a roster, whenever it is due.
    pub(crate) fn owed_peers(&self) -> Vec<PeerId> {
        self.groups
            .values()
            .filter(|g| !g.is_read_only())
            .flat_map(|g| g.owed.keys().cloned())
            .collect()
    }

    /// Seals for `peer` the roster of `gid` they are owed. False when the
    /// link did not take it.
    pub(crate) fn send_roster(
        &mut self,
        gid: &GroupId,
        peer: &PeerId,
        now: i64,
    ) -> Result<bool, CoreError> {
        let g = self
            .groups
            .get(gid)
            .ok_or_else(|| CoreError::State("no such group".into()))?;
        let owed = g
            .roster_owed()
            .ok_or_else(|| CoreError::State("no roster to send".into()))?;
        let version = owed.version;
        let body =
            GroupBody::of_roster(*gid, version, g.seq, owed.roster.clone()).map_err(protocol)?;
        let plain = Zeroizing::new(Body::Group(body).encode().map_err(protocol)?);
        let msg_id = new_msg_id()?;
        let (topic, bytes) = self.seal_frame(peer, Kind::Msg, &msg_id, &plain, Some(gid), now)?;
        self.paced(bytes.len());
        let what = InFlight::Roster {
            group: *gid,
            peer: peer.clone(),
        };
        if !self.publish(topic, bytes, false, what, now) {
            return Ok(false);
        }
        if self.fanout.roster_frames.len() >= MAX_REMEMBERED {
            self.fanout.roster_frames.clear();
        }
        self.fanout
            .roster_frames
            .insert(msg_id, (*gid, peer.clone(), version));
        self.fanout.rosters_in_flight.insert((*gid, peer.clone()));
        Ok(true)
    }

    /// The broker took a roster for `peer`: it is not sent again for a
    /// while. The first time on this run, a few early copies are planned;
    /// one taken on an earlier run waits the long wait only.
    pub(crate) fn on_roster_puback(&mut self, gid: &GroupId, peer: &PeerId, now: i64) {
        let key = (*gid, peer.clone());
        self.fanout.rosters_in_flight.remove(&key);
        let Some(at) = self.groups.get_mut(gid).and_then(|g| g.owed.get_mut(peer)) else {
            self.fanout.early.remove(&key);
            return;
        };
        let first = *at == 0;
        *at = now.max(1);
        let copies = if first {
            Some(0)
        } else {
            self.fanout
                .early
                .get(&key)
                .map(|(n, _)| n.saturating_add(1))
        };
        match copies.and_then(|n| ROSTER_EARLY_MS.get(n).map(|wait| (n, *wait))) {
            Some((n, wait)) => {
                self.fanout.early.insert(key, (n, now.saturating_add(wait)));
            }
            None => {
                self.fanout.early.remove(&key);
            }
        }
        self.persist_state();
    }

    /// When the next early copy of a roster goes, if one is planned later
    /// than `now`.
    pub(crate) fn next_early_roster(&self, now: i64) -> Option<i64> {
        self.fanout
            .early
            .values()
            .map(|(_, due)| *due)
            .filter(|due| *due > now)
            .min()
    }

    /// Sends the early copies that are due, and forgets those planned for
    /// someone who is owed nothing any more.
    pub(crate) fn early_roster_tick(&mut self, now: i64) {
        let groups = &self.groups;
        self.fanout.early.retain(|(gid, peer), _| {
            groups
                .get(gid)
                .is_some_and(|g| !g.is_read_only() && g.owed.contains_key(peer))
        });
        let due: Vec<PeerId> = self
            .fanout
            .early
            .iter()
            .filter(|(_, (_, at))| now >= *at)
            .map(|((_, peer), _)| peer.clone())
            .collect();
        for peer in due {
            self.flush(&peer, now);
        }
    }

    /// Sends what every member of `gid` is owed now.
    pub(crate) fn flush_group(&mut self, gid: &GroupId, now: i64) {
        let Some(g) = self.groups.get(gid) else {
            return;
        };
        let peers: Vec<PeerId> = g.owed.keys().cloned().collect();
        for peer in peers {
            self.flush(&peer, now);
        }
    }

    /// Tells every member this user leaves, on the sessions that stand: the
    /// server takes this user off its list next, and their mailboxes change.
    /// A member it does not reach learns it from the server's list.
    pub(crate) fn say_leave(&mut self, gid: &GroupId, now: i64) {
        let Some(me) = self.me.clone() else { return };
        let Some(g) = self.groups.get(gid) else {
            return;
        };
        let Some(held) = g.roster.as_ref() else {
            return;
        };
        let Ok(hash) = roster_hash(gid, held.version, &held.roster) else {
            return;
        };
        let (version, seq) = (held.version, g.seq);
        let to: Vec<PeerId> = g
            .members()
            .into_iter()
            .filter(|m| *m != me && !self.shut_out(m))
            .collect();
        for peer in to {
            let answered = matches!(self.session(&peer), Ok(Some(s)) if s.pending_init.is_none());
            if !answered {
                continue;
            }
            let body = GroupBody {
                gid: *gid,
                version,
                roster_hash: hash,
                seq,
                content: GroupContent::Leave,
            };
            let sealed = new_msg_id().and_then(|msg_id| {
                let plain = Zeroizing::new(Body::Group(body).encode().map_err(protocol)?);
                self.seal_frame(&peer, Kind::Msg, &msg_id, &plain, Some(gid), now)
            });
            if let Ok((topic, bytes)) = sealed {
                self.publish(topic, bytes, false, InFlight::Other, now);
            }
        }
    }

    // ── Receiving ──────────────────────────────────────────────────────────

    /// Takes a body for a group that `sender` sealed for this user.
    ///
    /// The group must be one this user is in and the server lists the sender
    /// in. A roster goes by [`Group::take_roster`]. A message is kept when
    /// the roster held names its sender; from someone it does not name yet,
    /// it waits for the roster that does; from someone it named and names no
    /// more, it is dropped.
    pub(crate) fn take_group_body(
        &mut self,
        sender: &PeerId,
        msg_id: &str,
        body: GroupBody,
        kept_at: Option<i64>,
        now: i64,
    ) -> Result<Taken, CoreError> {
        let gid = body.gid;
        let Some(me) = self.me.clone() else {
            return Ok(Taken::default());
        };
        if self.shut_out(sender)
            || !self
                .groups
                .get(&gid)
                .is_some_and(|g| !g.is_read_only() && g.mailboxes.contains_key(sender))
        {
            self.emit(Effect::Dropped {
                reason: format!(
                    "a body for a group that does not list {}",
                    topics::short(sender)
                ),
            });
            return Ok(Taken::default());
        }
        let message = match body.content {
            GroupContent::Roster(roster) => {
                if roster_hash(&gid, body.version, &roster).ok() != Some(body.roster_hash) {
                    self.emit(Effect::Dropped {
                        reason: "a roster that is not the one its body names".into(),
                    });
                    return Ok(Taken::default());
                }
                let Some(g) = self.groups.get_mut(&gid) else {
                    return Ok(Taken::default());
                };
                return Ok(
                    match g.take_roster(&me, sender, body.version, roster, now) {
                        Ok(change) => {
                            // A roster carries its sender's count: what they
                            // sent before it is not counted as missed.
                            g.seen.entry(sender.clone()).or_insert(body.seq);
                            if !change.is_none() {
                                self.persist_state();
                                self.emit(Effect::GroupsChanged);
                            }
                            Taken {
                                moved: Some(gid),
                                ..Taken::answered(Some(gid))
                            }
                        }
                        // A newer one is held: its sender need not send this
                        // one again.
                        Err(RosterRefusal::Stale) => Taken::answered(Some(gid)),
                        Err(why) => {
                            self.emit(Effect::Dropped {
                                reason: format!("a roster not taken: {why:?}"),
                            });
                            Taken::default()
                        }
                    },
                );
            }
            GroupContent::Leave => {
                let left = self
                    .groups
                    .get_mut(&gid)
                    .is_some_and(|g| g.take_leave(&me, sender));
                if !left {
                    return Ok(Taken::default());
                }
                self.persist_state();
                self.emit(Effect::GroupsChanged);
                return Ok(Taken {
                    moved: Some(gid),
                    ..Taken::default()
                });
            }
            // Nobody deletes a group's file: whatever token came with its
            // pointer is not kept.
            GroupContent::Message(GroupMessage::Media(mut pointer)) => {
                pointer.delete_token = Zeroizing::new([0; 32]);
                GroupMessage::Media(pointer)
            }
            GroupContent::Message(message) => message,
        };
        let Some(g) = self.groups.get_mut(&gid) else {
            return Ok(Taken::default());
        };
        let held = g.roster.as_ref();
        if !held.is_some_and(|r| r.roster.members.contains(sender)) {
            // Its writer holds a roster this user has not received: the
            // message waits for it. One written under a roster no newer than
            // the one held is from someone that roster does not name.
            if held.is_some_and(|r| body.version <= r.version) {
                self.emit(Effect::Dropped {
                    reason: format!(
                        "a message for a group from {}, not a member",
                        topics::short(sender)
                    ),
                });
                return Ok(Taken::default());
            }
            if g.early.iter().any(|e| e.record.msg_id == msg_id) {
                return Ok(Taken::default());
            }
            let at = match kept_at {
                Some(at) => at,
                None => self.stamp(now),
            };
            let record = StoredMessage::of_group(
                msg_id.to_owned(),
                false,
                sender,
                message,
                body.seq,
                at,
                None,
            )?;
            if let Some(g) = self.groups.get_mut(&gid) {
                if g.early.len() >= MAX_EARLY {
                    g.early.remove(0);
                }
                g.early.push(Early {
                    from: sender.clone(),
                    version: body.version,
                    record,
                });
            }
            return Ok(Taken::default());
        }
        if g.left.contains_key(sender) {
            self.emit(Effect::Dropped {
                reason: "a message for a group from a member who left it".into(),
            });
            return Ok(Taken::default());
        }
        // The same version with other members is a roster this user's admin
        // did not give them: what was written under it is not for the group
        // this user sees.
        let forked = held.is_some_and(|r| {
            r.version == body.version
                && roster_hash(&gid, r.version, &r.roster).ok() != Some(body.roster_hash)
        });
        if forked {
            self.emit(Effect::Dropped {
                reason: "a message for a group written under another roster".into(),
            });
            return Ok(Taken::default());
        }
        if let Some(taken) = self.taken_before(&gid, sender, msg_id) {
            return Ok(taken);
        }
        let at = match kept_at {
            Some(at) => at,
            None => self.stamp(now),
        };
        let record = StoredMessage::of_group(
            msg_id.to_owned(),
            false,
            sender,
            message,
            body.seq,
            at,
            None,
        )?;
        self.keep_group_record(&gid, sender, record)
    }

    /// What a body comes to when the group already keeps a message under
    /// its id; `None` when it keeps none. A member's ids are seen by every
    /// other member, so an id alone does not say whose the message is: the
    /// copy of a message taken from the same sender is confirmed again, and
    /// a body that another member sends under that id is neither kept nor
    /// confirmed.
    fn taken_before(&mut self, gid: &GroupId, sender: &PeerId, msg_id: &str) -> Option<Taken> {
        let slot = self.message_slot_of(gid, msg_id)?;
        let author = match self.get_message(&slot) {
            Ok(Some(kept)) => kept
                .group
                .as_ref()
                .and_then(|part| PeerId::parse(&part.sender).ok()),
            // One that cannot be read is still one kept: nothing replaces it.
            _ => return Some(Taken::answered(Some(*gid))),
        };
        if author.as_ref() == Some(sender) {
            return Some(Taken::answered(Some(*gid)));
        }
        self.emit(Effect::Dropped {
            reason: "a message for a group under the id of another member's".into(),
        });
        Some(Taken::default())
    }

    /// Keeps a received message of a group once.
    fn keep_group_record(
        &mut self,
        gid: &GroupId,
        sender: &PeerId,
        mut record: StoredMessage,
    ) -> Result<Taken, CoreError> {
        if let Some(taken) = self.taken_before(gid, sender, &record.msg_id) {
            return Ok(taken);
        }
        let seq = record.group.as_ref().map_or(0, |part| part.seq);
        self.put_message(gid, &record)?;
        // Counted only once it is kept: one that could not be written comes
        // again, and is not a message missed.
        let missed = self
            .groups
            .get_mut(gid)
            .map_or(0, |g| g.note_seq(sender, seq));
        if missed != 0 {
            if let Some(part) = record.group.as_mut() {
                part.missed = missed;
            }
            self.put_message(gid, &record)?;
        }
        Ok(Taken {
            added: Some((Some(*gid), record)),
            ..Taken::answered(Some(*gid))
        })
    }

    /// Counts a newly kept message of a group as unread and tells the UI.
    pub(crate) fn announce_group(&mut self, gid: &GroupId, record: &StoredMessage, now: i64) {
        if let Some(g) = self.groups.get_mut(gid) {
            g.unread = g.unread.saturating_add(1);
        }
        self.persist_state();
        if let Some(view) = self.group_view_of(gid, record) {
            self.emit(Effect::MessageAdded(view));
        }
        self.emit(Effect::NotifyGroup {
            group: gid.to_string(),
        });
        self.auto_fetch(gid.into(), record, now);
    }

    /// A roster of `gid` was taken or a member left it: the messages that
    /// waited for their writer to be named are kept or dropped, and what
    /// this user owes its members goes out.
    pub(crate) fn group_moved(&mut self, gid: &GroupId, now: i64) {
        let Some(g) = self.groups.get_mut(gid) else {
            return;
        };
        let Some(held) = g.roster.as_ref() else {
            return;
        };
        let version = held.version;
        let members = held.roster.members.clone();
        let read_only = g.is_read_only();
        let (named, rest): (Vec<Early>, Vec<Early>) = std::mem::take(&mut g.early)
            .into_iter()
            .partition(|e| members.contains(&e.from));
        // Whoever the roster still does not name may be named by a later one.
        g.early = rest
            .into_iter()
            .filter(|e| !read_only && e.version > version)
            .collect();
        for e in named {
            if read_only {
                break;
            }
            let msg_id = e.record.msg_id.clone();
            match self.keep_group_record(gid, &e.from, e.record) {
                Ok(taken) => {
                    if let Some((_, record)) = &taken.added {
                        self.announce_group(gid, record, now);
                    }
                    self.send_receipt(&e.from, &msg_id, Some(gid), now);
                }
                Err(err) => self.storage_failed("a received message", &err),
            }
        }
        self.flush_group(gid, now);
    }

    /// A receipt from `sender` for `msg_id`: for a roster, a one-to-one
    /// message, or a copy of a group's message.
    pub(crate) fn on_receipt(&mut self, sender: &PeerId, msg_id: &str, _now: i64) {
        if let Some((gid, peer, version)) = self.fanout.roster_frames.get(msg_id).cloned() {
            if peer != *sender {
                return;
            }
            self.fanout.roster_frames.remove(msg_id);
            if self
                .groups
                .get_mut(&gid)
                .is_some_and(|g| g.confirmed(sender, version))
            {
                self.fanout.early.remove(&(gid, peer));
                self.persist_state();
            }
            return;
        }
        if let Some(gid) = self.fanout.sent.get(msg_id).copied() {
            return self.set_recipient(&gid, sender, msg_id, Some(Delivery::Delivered));
        }
        if self.peers.contains_key(sender) && self.message_slot_of(sender, msg_id).is_some() {
            return self.set_status(sender, msg_id, Delivery::Delivered);
        }
        let gids: Vec<GroupId> = self
            .groups
            .values()
            .filter(|g| g.reaches(sender))
            .map(|g| g.id)
            .collect();
        if let Some(gid) = gids
            .into_iter()
            .find(|gid| self.message_slot_of(gid, msg_id).is_some())
        {
            self.set_recipient(&gid, sender, msg_id, Some(Delivery::Delivered));
        }
    }

    // ── Reading ────────────────────────────────────────────────────────────

    /// Marks a group's messages read.
    pub fn mark_group_read(&mut self, gid: &GroupId) -> Result<(), CoreError> {
        self.unlocked()?;
        let last = self.last_stamp;
        let g = self
            .groups
            .get_mut(gid)
            .ok_or_else(|| CoreError::State("no such group".into()))?;
        if g.unread == 0 && g.read_until >= last {
            return Ok(());
        }
        g.unread = 0;
        g.read_until = last;
        self.persist_state();
        self.emit(Effect::GroupsChanged);
        Ok(())
    }
}

/// What a group's state looks like to the rules above, for tests.
#[cfg(test)]
impl crate::group::Group {
    pub(crate) fn early_ids(&self) -> Vec<&str> {
        self.early
            .iter()
            .map(|e| e.record.msg_id.as_str())
            .collect()
    }
}
