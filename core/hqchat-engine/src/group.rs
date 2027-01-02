//! The groups this user is in, as the device holds them.
//!
//! A group has no key and no session of its own: every message is sealed
//! once per member on the session the two already share. What is kept is who
//! is in it and where to reach them:
//!
//! - the roster this client believes, with its version: the one its admin
//!   sealed for it. None between accepting an invitation and receiving it;
//! - each member's mailbox id, as the server last listed them. That list is
//!   for routing only, and never makes anyone a member;
//! - the friend whose invitation was accepted, the only one a first roster
//!   is taken from.
//!
//! A group's messages are kept under the group, whoever wrote them
//! ([`crate::persist::ChatRef`]). Someone reached only through a group, not a
//! friend, is a [`CoMember`]: a pinned identity and a session, and no
//! conversation. Nobody is held both as a friend and as a co-member.

use std::collections::BTreeMap;

use hqchat_protocol::PeerId;
use hqchat_protocol::group::{GroupId, Roster, roster_hash};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::topics::TopicId;

use crate::core::{Core, Peer};
use crate::persist::{StoredGroup, StoredMember, StoredRoster};
use crate::types::CoreError;

fn bad(what: &str, e: hqchat_protocol::Error) -> CoreError {
    CoreError::State(format!("{what}: {e:?}"))
}

/// A roster and the version it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HeldRoster {
    pub version: u32,
    pub roster: Roster,
}

/// A group, as this client holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Group {
    pub id: GroupId,
    /// The roster this client believes; none until the first one arrives.
    pub roster: Option<HeldRoster>,
    /// The friend whose invitation this user accepted; none for a group
    /// this user created.
    pub invited_by: Option<PeerId>,
    /// Each member's mailbox, as the server last listed them. Routing only.
    pub mailboxes: BTreeMap<PeerId, TopicId>,
    /// Received messages opened and not read yet.
    pub unread: u32,
    /// Received messages at or before this time are read.
    pub read_until: i64,
    /// When this user left or was removed: the history is kept, read-only.
    pub left_at: Option<i64>,
    /// The server's count of changes to its list of members and
    /// invitations: an admin's request says which one it has seen, and a
    /// stale one is refused. It is not the roster's version, which only the
    /// admin's sealed rosters advance.
    pub server_version: u64,
    /// The server says the admin's account is gone: nothing changes any more.
    pub frozen: bool,
    /// As admin: the friends this user invited whom no roster names yet,
    /// and whether the server has listed the invitation since. Only they are
    /// added when the server lists them as members: a member the server
    /// lists and this user never invited is not. An invitation the server
    /// listed and lists no more was declined or withdrawn.
    pub asked: BTreeMap<PeerId, bool>,
    /// The members who have not confirmed receiving the roster this user
    /// sealed last: `handed` when there is one, the roster held otherwise.
    /// It is sent again until they have. With each, when the broker last
    /// took it for them: 0 while it has not.
    pub owed: BTreeMap<PeerId, i64>,
    /// The roster by which this user handed the role over, while someone is
    /// still owed it: a member takes the new admin's rosters only once they
    /// hold this one, and only the former admin can give it to them.
    pub handed: Option<HeldRoster>,
    /// As admin: the invitations the server holds and nobody answered. Read
    /// again at every sync, not kept.
    pub pending: Vec<Invitee>,
    /// Members who said they leave, and the roster version held then:
    /// nothing is sealed for them, whatever the server lists, until a later
    /// roster of the admin names them.
    pub left: BTreeMap<PeerId, u32>,
    /// This user's count of the messages they sent to the group.
    pub seq: u32,
    /// The highest count seen from each member, to tell when one was skipped.
    pub seen: BTreeMap<PeerId, u32>,
    /// Frames for the group that came while locked, not opened yet. Not kept.
    pub waiting: u32,
    /// Messages from members no roster held names yet, until the roster
    /// that adds them arrives. Bounded, and not kept.
    pub early: Vec<Early>,
}

/// How many messages ahead of a roster a group holds.
pub(crate) const MAX_EARLY: usize = 64;
/// How many of them from one writer.
pub(crate) const MAX_EARLY_EACH: usize = 16;

/// A message of a group whose writer the roster held does not name yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Early {
    pub from: PeerId,
    /// The roster version its writer held.
    pub version: u32,
    /// The message, as it will be kept.
    pub record: crate::persist::StoredMessage,
}

/// Someone invited to a group who has not answered, as the server lists them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Invitee {
    pub id: PeerId,
    pub username: Option<String>,
    pub sent_at: i64,
}

/// Why a roster was not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RosterRefusal {
    /// It breaks a rule of the protocol.
    Invalid,
    /// This user left the group or was removed from it.
    Left,
    /// A first roster, and not from the friend whose invitation was accepted.
    NotFromInviter,
    /// Not from the admin the roster held names.
    NotFromAdmin,
    /// A first roster that does not name this user.
    NotNamed,
    /// Older than the one held.
    Stale,
    /// The same version as the one held with other contents, or the next
    /// version and not built on the one held.
    Forked,
}

/// What taking a roster changed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RosterChange {
    pub added: Vec<PeerId>,
    pub removed: Vec<PeerId>,
    /// The new admin, when the role was handed over.
    pub admin: Option<PeerId>,
    pub renamed: bool,
    /// The roster does not name this user any more.
    pub removed_me: bool,
}

impl RosterChange {
    /// The roster was the one already held.
    pub fn is_none(&self) -> bool {
        *self == RosterChange::default()
    }
}

impl Group {
    pub fn new(id: GroupId) -> Self {
        Self {
            id,
            roster: None,
            invited_by: None,
            mailboxes: BTreeMap::new(),
            unread: 0,
            read_until: 0,
            left_at: None,
            server_version: 0,
            frozen: false,
            asked: BTreeMap::new(),
            owed: BTreeMap::new(),
            handed: None,
            pending: Vec::new(),
            left: BTreeMap::new(),
            seq: 0,
            seen: BTreeMap::new(),
            waiting: 0,
            early: Vec::new(),
        }
    }

    /// Whether `id` is the admin the roster held names.
    pub fn is_admin(&self, id: &PeerId) -> bool {
        self.roster.as_ref().is_some_and(|r| r.roster.admin == *id)
    }

    /// The members a message is sealed for and taken from: those the roster
    /// held names and the server lists a mailbox for, less whoever said they
    /// leave. The roster alone says who is a member; the server's list and a
    /// member's own word can only take someone out.
    pub fn members(&self) -> Vec<PeerId> {
        self.roster.as_ref().map_or_else(Vec::new, |r| {
            r.roster
                .members
                .iter()
                .filter(|m| self.is_read_only() || self.mailboxes.contains_key(m))
                .filter(|m| self.is_read_only() || !self.left.contains_key(m))
                .cloned()
                .collect()
        })
    }

    /// Whether a message is sealed for `id` and taken from them.
    pub fn has_member(&self, id: &PeerId) -> bool {
        !self.is_read_only()
            && self.mailboxes.contains_key(id)
            && !self.left.contains_key(id)
            && self
                .roster
                .as_ref()
                .is_some_and(|r| r.roster.members.contains(id))
    }

    /// The roster a member in `owed` is owed: the handover while there is
    /// one, the roster held otherwise.
    pub fn roster_owed(&self) -> Option<&HeldRoster> {
        self.handed.as_ref().or(self.roster.as_ref())
    }

    /// `from` confirmed the roster of `version`: nothing is owed to them
    /// when that is the one owed. True when something changed.
    pub fn confirmed(&mut self, from: &PeerId, version: u32) -> bool {
        if self.roster_owed().map(|r| r.version) != Some(version) {
            return false;
        }
        let changed = self.owed.remove(from).is_some();
        if self.owed.is_empty() {
            self.handed = None;
        }
        changed
    }

    /// `from` says they leave. Nothing is sealed for them any more; as
    /// admin, the next roster is sealed without them. True when it changed
    /// something.
    pub fn take_leave(&mut self, me: &PeerId, from: &PeerId) -> bool {
        let Some(held) = self.roster.as_ref() else {
            return false;
        };
        if self.is_read_only() || !held.roster.members.contains(from) {
            return false;
        }
        if held.roster.admin == *from {
            // The admin hands the role over before leaving: the server
            // refuses otherwise, so this is not a leave to act on.
            return false;
        }
        if held.roster.admin == *me && !self.frozen {
            return self
                .seal_next(me, |r| r.members.retain(|m| m != from))
                .is_ok();
        }
        self.left.insert(from.clone(), held.version).is_none()
    }

    /// Holds a message from someone no roster held names yet. The room is
    /// bounded, and so is each writer's share of it: the writer's own oldest
    /// makes room first, then the oldest of whoever holds the most.
    pub fn hold_early(&mut self, early: Early) {
        let held_by = |who: &PeerId| self.early.iter().filter(|e| e.from == *who).count();
        let out = if held_by(&early.from) >= MAX_EARLY_EACH {
            self.early.iter().position(|e| e.from == early.from)
        } else if self.early.len() >= MAX_EARLY {
            let most = self.early.iter().map(|e| held_by(&e.from)).max();
            self.early
                .iter()
                .position(|e| Some(held_by(&e.from)) == most)
        } else {
            None
        };
        if let Some(i) = out {
            self.early.remove(i);
        }
        self.early.push(early);
    }

    /// Notes the count `seq` of a message from `from`, and says how many of
    /// their messages before it never came. Nothing is known to be missed
    /// before the first count seen from them.
    pub fn note_seq(&mut self, from: &PeerId, seq: u32) -> u32 {
        match self.seen.get(from).copied() {
            Some(last) if seq > last => {
                self.seen.insert(from.clone(), seq);
                seq.saturating_sub(last).saturating_sub(1)
            }
            Some(_) => 0,
            None => {
                self.seen.insert(from.clone(), seq);
                0
            }
        }
    }

    /// Takes a roster that arrived sealed from `from`, if the rules allow:
    ///
    /// - a first roster only from the friend whose invitation this user
    ///   accepted, naming that friend as admin and this user as a member;
    /// - a later one only from the admin the roster held names, and newer
    ///   than it. The next version must be built on the one held.
    ///
    /// A roster that names another admin is a handover; one that does not
    /// name this user is their removal, and the group becomes read-only.
    pub fn take_roster(
        &mut self,
        me: &PeerId,
        from: &PeerId,
        version: u32,
        roster: Roster,
        now: i64,
    ) -> Result<RosterChange, RosterRefusal> {
        if self.is_read_only() {
            return Err(RosterRefusal::Left);
        }
        let hash = roster_hash(&self.id, version, &roster).map_err(|_| RosterRefusal::Invalid)?;
        let mut change = RosterChange::default();
        match &self.roster {
            None => {
                if self.invited_by.as_ref() != Some(from) {
                    return Err(RosterRefusal::NotFromInviter);
                }
                if roster.admin != *from {
                    return Err(RosterRefusal::NotFromAdmin);
                }
                if !roster.members.contains(me) {
                    return Err(RosterRefusal::NotNamed);
                }
                change.added = roster.members.clone();
                change.renamed = true;
            }
            Some(held) => {
                if held.roster.admin != *from {
                    return Err(RosterRefusal::NotFromAdmin);
                }
                if version < held.version {
                    return Err(RosterRefusal::Stale);
                }
                let held_hash = roster_hash(&self.id, held.version, &held.roster)
                    .map_err(|_| RosterRefusal::Invalid)?;
                if version == held.version {
                    return if hash == held_hash {
                        Ok(change)
                    } else {
                        Err(RosterRefusal::Forked)
                    };
                }
                if held.version.checked_add(1) == Some(version) && roster.prev_hash != held_hash {
                    return Err(RosterRefusal::Forked);
                }
                let was = &held.roster;
                change.added = roster
                    .members
                    .iter()
                    .filter(|m| !was.members.contains(m))
                    .cloned()
                    .collect();
                change.removed = was
                    .members
                    .iter()
                    .filter(|m| !roster.members.contains(m))
                    .cloned()
                    .collect();
                change.admin = (roster.admin != was.admin).then(|| roster.admin.clone());
                change.renamed = roster.name != was.name;
            }
        }
        if !roster.members.contains(me) {
            change.removed_me = true;
            self.left_at = Some(now);
        }
        // What a member said before this roster was sealed, its admin has
        // answered: the roster names them or it does not.
        self.left.retain(|_, heard_at| *heard_at >= version);
        self.seen.retain(|m, _| roster.members.contains(m));
        self.roster = Some(HeldRoster { version, roster });
        Ok(change)
    }

    /// As admin, seals the next roster: the one held with `change` applied,
    /// built on it. Every other member is owed it. Nothing changes when the
    /// result breaks a rule (too many members, a name unsafe to display).
    pub fn seal_next(
        &mut self,
        me: &PeerId,
        change: impl FnOnce(&mut Roster),
    ) -> Result<(), CoreError> {
        let Some(held) = self.roster.as_ref().filter(|r| r.roster.admin == *me) else {
            return Err(CoreError::State("only the admin changes a group".into()));
        };
        if self.is_read_only() {
            return Err(CoreError::State("this group was left".into()));
        }
        let prev_hash = roster_hash(&self.id, held.version, &held.roster)
            .map_err(|e| bad("group roster", e))?;
        let version = held
            .version
            .checked_add(1)
            .ok_or_else(|| CoreError::State("group roster: no version left".into()))?;
        let mut roster = held.roster.clone();
        change(&mut roster);
        roster.members.sort();
        roster.members.dedup();
        roster.prev_hash = prev_hash;
        roster_hash(&self.id, version, &roster).map_err(|e| bad("group roster", e))?;
        self.owed = roster
            .members
            .iter()
            .filter(|m| *m != me)
            .map(|m| (m.clone(), 0))
            .collect();
        self.left.clear();
        let sealed = HeldRoster { version, roster };
        // A handover is the last roster this user seals: it is kept apart,
        // to send again, whatever the new admin seals after it.
        self.handed = (sealed.roster.admin != *me).then(|| sealed.clone());
        if self.handed.is_some() {
            // The server withdrew the invitations this user had sent.
            self.asked.clear();
        }
        self.roster = Some(sealed);
        Ok(())
    }

    /// Nothing can be sent to or received from it any more.
    pub fn is_read_only(&self) -> bool {
        self.left_at.is_some()
    }

    /// Whether the group reaches `id`: the roster held names them, or the
    /// server lists a mailbox for them.
    pub fn reaches(&self, id: &PeerId) -> bool {
        self.mailboxes.contains_key(id)
            || self
                .roster
                .as_ref()
                .is_some_and(|r| r.roster.members.contains(id))
    }

    pub fn stored(&self) -> StoredGroup {
        let roster = |r: &HeldRoster| StoredRoster {
            version: r.version,
            admin: r.roster.admin.to_string(),
            members: r.roster.members.iter().map(PeerId::to_string).collect(),
            name: r.roster.name.clone(),
            prev_hash: r.roster.prev_hash,
        };
        StoredGroup {
            id: *self.id.as_bytes(),
            roster: self.roster.as_ref().map(roster),
            handed: self.handed.as_ref().map(roster),
            invited_by: self.invited_by.as_ref().map(PeerId::to_string),
            mailboxes: self
                .mailboxes
                .iter()
                .map(|(member, mailbox)| (member.to_string(), mailbox.as_str().to_owned()))
                .collect(),
            unread: self.unread,
            read_until: self.read_until,
            left_at: self.left_at,
            server_version: self.server_version,
            frozen: self.frozen,
            asked: self
                .asked
                .iter()
                .map(|(id, listed)| (id.to_string(), *listed))
                .collect(),
            owed: self
                .owed
                .iter()
                .map(|(id, at)| (id.to_string(), *at))
                .collect(),
            left: self
                .left
                .iter()
                .map(|(id, version)| (id.to_string(), *version))
                .collect(),
            seq: self.seq,
            seen: self
                .seen
                .iter()
                .map(|(id, seq)| (id.to_string(), *seq))
                .collect(),
        }
    }

    /// The group a record holds. A roster that breaks a rule of the protocol
    /// was never accepted, so a record holding one is not read.
    pub fn from_stored(s: &StoredGroup) -> Result<Self, CoreError> {
        let id = GroupId::from_bytes(s.id);
        let peer = |hex: &String| PeerId::parse(hex).map_err(|e| bad("group member", e));
        let held = |r: &StoredRoster| -> Result<HeldRoster, CoreError> {
            let roster = Roster {
                admin: peer(&r.admin)?,
                members: r.members.iter().map(peer).collect::<Result<_, _>>()?,
                name: r.name.clone(),
                prev_hash: r.prev_hash,
            };
            roster_hash(&id, r.version, &roster).map_err(|e| bad("group roster", e))?;
            Ok(HeldRoster {
                version: r.version,
                roster,
            })
        };
        let roster = s.roster.as_ref().map(held).transpose()?;
        let handed = s.handed.as_ref().map(held).transpose()?;
        let mut mailboxes = BTreeMap::new();
        for (member, mailbox) in &s.mailboxes {
            mailboxes.insert(
                peer(member)?,
                TopicId::parse(mailbox).map_err(|e| bad("group mailbox", e))?,
            );
        }
        Ok(Group {
            id,
            roster,
            invited_by: s.invited_by.as_ref().map(peer).transpose()?,
            mailboxes,
            unread: s.unread,
            read_until: s.read_until,
            left_at: s.left_at,
            server_version: s.server_version,
            frozen: s.frozen,
            asked: s
                .asked
                .iter()
                .map(|(id, listed)| Ok((peer(id)?, *listed)))
                .collect::<Result<_, CoreError>>()?,
            owed: s
                .owed
                .iter()
                .map(|(id, at)| Ok((peer(id)?, *at)))
                .collect::<Result<_, CoreError>>()?,
            handed,
            pending: Vec::new(),
            left: s
                .left
                .iter()
                .map(|(id, version)| Ok((peer(id)?, *version)))
                .collect::<Result<_, CoreError>>()?,
            seq: s.seq,
            seen: s
                .seen
                .iter()
                .map(|(id, seq)| Ok((peer(id)?, *seq)))
                .collect::<Result<_, CoreError>>()?,
            waiting: 0,
            early: Vec::new(),
        })
    }
}

/// Someone this user shares a group with and is not friends with: what a
/// session with them needs, and no conversation.
#[derive(Debug, Clone)]
pub(crate) struct CoMember {
    pub id: PeerId,
    pub username: Option<String>,
    /// Their identity record, once fetched and checked against their id.
    pub pinned: Option<IdentityRecord>,
    /// The user compared the safety number with them.
    pub verified: bool,
}

impl CoMember {
    pub fn stored(&self) -> StoredMember {
        StoredMember {
            id: self.id.to_string(),
            username: self.username.clone(),
            pinned_record: self.pinned.as_ref().map(IdentityRecord::encode),
            verified: self.verified,
        }
    }

    pub fn from_stored(s: &StoredMember) -> Result<Self, CoreError> {
        Ok(CoMember {
            id: PeerId::parse(&s.id).map_err(|e| bad("co-member", e))?,
            username: s.username.clone(),
            pinned: s
                .pinned_record
                .as_deref()
                .map(IdentityRecord::decode)
                .transpose()
                .map_err(|e| bad("co-member record", e))?,
            verified: s.verified,
        })
    }
}

impl Core {
    /// Whether this user is in a group with `id` now. A group that was left
    /// reaches nobody.
    pub fn shares_group(&self, id: &PeerId) -> bool {
        self.groups
            .values()
            .any(|g| !g.is_read_only() && g.reaches(id))
    }

    /// A friend who stops being one while still in a group with this user
    /// stays as a co-member: the session is the one group messages ride, and
    /// what was pinned and verified is about their key, not the friendship.
    pub(crate) fn keep_as_member(&mut self, friend: Peer) {
        self.members.insert(
            friend.id.clone(),
            CoMember {
                id: friend.id,
                username: friend.username,
                pinned: friend.pinned,
                verified: friend.verified,
            },
        );
    }

    /// Removes a group from this device: its record, every message kept
    /// under it, and the copies still waiting to go out. Whoever was reached
    /// only through it goes too, with their session.
    pub fn forget_group(&mut self, gid: &GroupId) {
        if self.groups.remove(gid).is_none() {
            return;
        }
        self.delete_messages(gid);
        self.forget_group_media(gid);
        self.convo.outbox.retain(|o| o.group.as_ref() != Some(gid));
        self.drop_unshared_members();
    }

    /// Forgets the co-members no group reaches any more, and their sessions.
    pub(crate) fn drop_unshared_members(&mut self) {
        let gone: Vec<PeerId> = self
            .members
            .keys()
            .filter(|id| !self.shares_group(id))
            .cloned()
            .collect();
        for id in gone {
            self.members.remove(&id);
            self.forget_session(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use hqchat_protocol::group::GroupMessage;
    use serde_json::json;

    use super::*;
    use crate::convo::Outgoing;
    use crate::http::Answer;
    use crate::persist::StoredMessage;
    use crate::ports::Store;
    use crate::software::{MemoryStore, SoftwareVault};
    use crate::types::{Config, Device};

    const NOW: i64 = 1_778_112_000_000;

    fn config() -> Config {
        Config {
            server_url: "https://hqchat.test".into(),
            profile_id: "groups".into(),
            device: Device::Headless,
            allow_hqn: true,
            mode: crate::types::Mode::Speed,
            hqn_pins: vec![],
            media_url: None,
            moderation_key: None,
        }
    }

    /// A core with an identity, unlocked, over a store the test can read.
    fn core() -> (Core, Arc<SoftwareVault>, Arc<MemoryStore>) {
        let vault = Arc::new(SoftwareVault::default());
        let store = Arc::new(MemoryStore::default());
        let mut core = Core::new(config(), vault.clone(), store.clone());
        core.create_identity(NOW).unwrap();
        (core, vault, store)
    }

    /// The same profile as another launch finds it.
    fn relaunched(vault: &Arc<SoftwareVault>, store: &Arc<MemoryStore>) -> Core {
        let mut core = Core::new(config(), vault.clone(), store.clone());
        core.has_identity = true;
        core.open_state(NOW).unwrap();
        core
    }

    fn peer(byte: &str) -> PeerId {
        PeerId::parse(&byte.repeat(32)).unwrap()
    }

    fn sorted(mut ids: Vec<PeerId>) -> Vec<PeerId> {
        ids.sort();
        ids
    }

    fn gid(byte: u8) -> GroupId {
        GroupId::from_bytes([byte; 32])
    }

    fn mailbox(byte: &str) -> TopicId {
        TopicId::parse(&byte.repeat(32)).unwrap()
    }

    /// A group whose roster names `members` (the first is its admin), each
    /// with a mailbox.
    fn group_of(id: GroupId, name: &str, members: &[&PeerId]) -> Group {
        let mut sorted: Vec<PeerId> = members.iter().map(|m| (*m).clone()).collect();
        sorted.sort_by_key(PeerId::to_bytes);
        let mut group = Group::new(id);
        group.roster = Some(HeldRoster {
            version: 1,
            roster: Roster {
                admin: members[0].clone(),
                members: sorted,
                name: name.into(),
                prev_hash: [0; 32],
            },
        });
        for (i, m) in members.iter().enumerate() {
            let tag = format!("{:02x}", i.saturating_add(0x10));
            group.mailboxes.insert((*m).clone(), mailbox(&tag));
        }
        group
    }

    fn co_member(id: &PeerId, name: &str) -> CoMember {
        CoMember {
            id: id.clone(),
            username: Some(name.into()),
            pinned: None,
            verified: true,
        }
    }

    fn said(core: &Core, group: &GroupId, id: &str, by: &PeerId, text: &str, at: i64) {
        let m = StoredMessage::of_group(
            id.into(),
            false,
            by,
            GroupMessage::Text(text.into()),
            1,
            at,
            None,
        )
        .unwrap();
        core.put_message(group, &m).unwrap();
    }

    fn texts(core: &Core, group: &GroupId) -> Vec<(String, String)> {
        core.history(group, None, 50)
            .unwrap()
            .into_iter()
            .map(|m| (m.peer, m.text))
            .collect()
    }

    /// Stands in for the session with `id`: a blob in its slot.
    fn fake_session(core: &Core, store: &MemoryStore, id: &PeerId) -> String {
        let slot = core.session_slot(id).unwrap();
        store.put(slot.clone(), vec![1, 2, 3]).unwrap();
        slot
    }

    #[test]
    fn groups_and_co_members_are_there_again_at_the_next_launch() {
        let (mut core, vault, store) = core();
        let (ana, bo) = (peer("a1"), peer("b2"));
        let me = core.me.clone().unwrap();
        let mut family = group_of(gid(7), "Famille / Amis", &[&ana, &bo, &me]);
        family.invited_by = Some(ana.clone());
        family.unread = 3;
        family.read_until = 40;
        let mut waiting = Group::new(gid(8));
        waiting.invited_by = Some(ana.clone());
        family.server_version = 12;
        family.asked.insert(peer("c3"), true);
        family.asked.insert(peer("d4"), false);
        family.owed.insert(bo.clone(), 7);
        let mut left = group_of(gid(9), "old", &[&bo, &me]);
        left.left_at = Some(77);
        left.frozen = true;
        left.handed = left.roster.clone();
        for g in [&family, &waiting, &left] {
            core.groups.insert(g.id, g.clone());
        }
        core.members.insert(bo.clone(), co_member(&bo, "bo"));
        core.convo.outbox.push(Outgoing {
            peer: bo.clone(),
            msg_id: "g1".into(),
            group: Some(gid(7)),
            in_flight: true,
        });
        core.save_state().unwrap();

        let again = relaunched(&vault, &store);
        assert_eq!(
            again.groups.values().cloned().collect::<Vec<_>>(),
            vec![family, waiting, left]
        );
        let kept = &again.members[&bo];
        assert_eq!(
            (kept.username.as_deref(), kept.verified),
            (Some("bo"), true)
        );
        let queued = &again.convo.outbox[0];
        assert_eq!(
            (
                &queued.peer,
                queued.msg_id.as_str(),
                queued.group,
                queued.in_flight
            ),
            (&bo, "g1", Some(gid(7)), false),
            "the copy for bo still belongs to the group, and goes out again"
        );
    }

    #[test]
    fn a_groups_messages_are_kept_together_in_the_order_they_came() {
        let (mut core, _, _) = core();
        let (ana, bo) = (peer("a1"), peer("b2"));
        let me = core.me.clone().unwrap();
        core.peers.insert(ana.clone(), Peer::new(ana.clone()));
        said(&core, &gid(7), "m2", &bo, "second", 20);
        said(&core, &gid(7), "m1", &ana, "first", 10);
        let mine = StoredMessage::of_group(
            "m3".into(),
            true,
            &me,
            GroupMessage::Text("third".into()),
            1,
            30,
            Some(0),
        )
        .unwrap();
        core.put_message(&gid(7), &mine).unwrap();
        said(&core, &gid(8), "x1", &ana, "another group", 15);
        // Ana is also a friend: what she says to this user alone is apart.
        let direct =
            StoredMessage::of_body("d1".into(), false, Body::Text("just us".into()), 12, None)
                .unwrap();
        core.put_message(&ana, &direct).unwrap();

        assert_eq!(
            texts(&core, &gid(7)),
            vec![
                (ana.to_string(), "first".to_string()),
                (bo.to_string(), "second".to_string()),
                (me.to_string(), "third".to_string()),
            ]
        );
        let page = core.history(&gid(7), Some(30), 1).unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].text, "second", "the latest before the cut");
        assert_eq!(page[0].group, Some(gid(7).to_string()));
        assert!(core.history(&gid(7), None, 50).unwrap()[2].outgoing);

        let with_ana = core.history(&ana, None, 50).unwrap();
        assert_eq!(with_ana.len(), 1);
        assert_eq!(
            (with_ana[0].text.as_str(), &with_ana[0].group),
            ("just us", &None)
        );

        assert!(core.message_slot_of(&gid(7), "m2").is_some());
        assert!(core.message_slot_of(&gid(8), "m2").is_none());
        assert!(core.message_slot_of(&ana, "m1").is_none());
    }

    #[test]
    fn a_chat_is_listed_from_the_store_once_however_often_it_is_searched() {
        let (mut core, _, store) = core();
        let (ana, bo) = (peer("a1"), peer("b2"));
        core.groups
            .insert(gid(7), group_of(gid(7), "seven", &[&ana, &bo]));
        for (n, id) in ["m1", "m2", "m3"].iter().enumerate() {
            said(&core, &gid(7), id, &ana, "text", 10 + n as i64);
        }
        let before = store.listings();
        for id in ["m1", "m3", "nobody wrote this", "m2"] {
            assert_eq!(core.message_slot_of(&gid(7), id).is_some(), id.len() == 2);
        }
        assert_eq!(core.history(&gid(7), None, 50).unwrap().len(), 3);
        assert_eq!(core.history(&gid(7), Some(12), 1).unwrap().len(), 1);
        assert_eq!(core.message_slots(&gid(7)).len(), 3);
        assert_eq!(store.listings() - before, 1, "one listing for all of it");

        // What is kept afterwards is found, in its place, with no new listing.
        said(&core, &gid(7), "m0", &bo, "earlier", 5);
        said(&core, &gid(7), "m4", &bo, "later", 40);
        assert!(core.message_slot_of(&gid(7), "m4").is_some());
        let slots = core.message_slots(&gid(7));
        assert_eq!(slots, store.list(core.messages_prefix(&gid(7)).unwrap()));
        assert_eq!(core.message_slot_of(&gid(7), "m0").as_ref(), slots.first());
        let before = store.listings();
        assert_eq!(core.history(&gid(7), None, 2).unwrap().len(), 2);
        assert_eq!(store.listings(), before);

        // Another chat is another listing, and knows nothing of this one.
        assert!(core.message_slot_of(&gid(8), "m1").is_none());
        assert_eq!(store.listings() - before, 1);
    }

    #[test]
    fn a_chat_that_is_forgotten_is_forgotten_by_the_search_too() {
        let (mut core, _, store) = core();
        let (ana, bo) = (peer("a1"), peer("b2"));
        core.groups
            .insert(gid(7), group_of(gid(7), "seven", &[&ana, &bo]));
        core.peers.insert(ana.clone(), Peer::new(ana.clone()));
        said(&core, &gid(7), "m1", &ana, "text", 10);
        let direct =
            StoredMessage::of_body("d1".into(), false, Body::Text("just us".into()), 12, None)
                .unwrap();
        core.put_message(&ana, &direct).unwrap();
        assert!(core.message_slot_of(&gid(7), "m1").is_some());
        assert!(core.message_slot_of(&ana, "d1").is_some());

        core.forget_group(&gid(7));
        core.forget_peer(&ana);
        assert!(core.message_slot_of(&gid(7), "m1").is_none());
        assert!(core.message_slot_of(&ana, "d1").is_none());
        assert!(store.list(crate::persist::MESSAGE_PREFIX.into()).is_empty());

        // The same chat again starts empty and finds what it is given.
        core.groups
            .insert(gid(7), group_of(gid(7), "seven", &[&ana, &bo]));
        said(&core, &gid(7), "m9", &bo, "again", 50);
        assert!(core.message_slot_of(&gid(7), "m9").is_some());
        assert!(core.message_slot_of(&gid(7), "m1").is_none());
    }

    #[test]
    fn a_message_kept_twice_under_two_times_is_found_at_the_earlier_one() {
        let (mut core, _, _) = core();
        let (ana, bo) = (peer("a1"), peer("b2"));
        core.groups
            .insert(gid(7), group_of(gid(7), "seven", &[&ana, &bo]));
        said(&core, &gid(7), "m1", &ana, "late copy", 30);
        assert!(core.message_slot_of(&gid(7), "m1").is_some());
        said(&core, &gid(7), "m1", &ana, "early copy", 10);
        let slots = core.message_slots(&gid(7));
        assert_eq!(slots.len(), 2);
        assert_eq!(core.message_slot_of(&gid(7), "m1").as_ref(), slots.first());
    }

    #[test]
    fn a_message_is_kept_only_where_its_kind_belongs() {
        let (core, _, store) = core();
        let ana = peer("a1");
        let before = store.list(String::new()).len();
        let direct =
            StoredMessage::of_body("d".into(), false, Body::Text("hi".into()), 1, None).unwrap();
        let grouped = StoredMessage::of_group(
            "g".into(),
            false,
            &ana,
            GroupMessage::Text("hi".into()),
            1,
            1,
            None,
        )
        .unwrap();
        assert!(core.put_message(&gid(7), &direct).is_err());
        assert!(core.put_message(&ana, &grouped).is_err());
        assert_eq!(
            store.list(String::new()).len(),
            before,
            "nothing was written"
        );
    }

    #[test]
    fn forgetting_a_group_removes_what_was_kept_for_it_and_nothing_else() {
        let (mut core, vault, store) = core();
        let (ana, bo, cy) = (peer("a1"), peer("b2"), peer("c3"));
        let me = core.me.clone().unwrap();
        // Ana is a friend; Bo is only in the first group; Cy is in both.
        core.peers.insert(ana.clone(), Peer::new(ana.clone()));
        core.groups
            .insert(gid(7), group_of(gid(7), "one", &[&ana, &bo, &cy, &me]));
        core.groups
            .insert(gid(8), group_of(gid(8), "two", &[&cy, &me]));
        core.members.insert(bo.clone(), co_member(&bo, "bo"));
        core.members.insert(cy.clone(), co_member(&cy, "cy"));
        let slots = [&ana, &bo, &cy].map(|id| fake_session(&core, &store, id));
        said(&core, &gid(7), "m1", &bo, "in one", 10);
        said(&core, &gid(7), "m2", &cy, "in one too", 11);
        said(&core, &gid(8), "m3", &cy, "in two", 12);
        for (to, id, group) in [
            (&bo, "q1", gid(7)),
            (&cy, "q1", gid(7)),
            (&cy, "q2", gid(8)),
        ] {
            core.convo.outbox.push(Outgoing {
                peer: to.clone(),
                msg_id: id.into(),
                group: Some(group),
                in_flight: false,
            });
        }

        core.forget_group(&gid(7));
        core.save_state().unwrap();

        assert!(texts(&core, &gid(7)).is_empty());
        assert_eq!(
            texts(&core, &gid(8)),
            vec![(cy.to_string(), "in two".to_string())]
        );
        assert!(
            !core.members.contains_key(&bo),
            "nothing reaches Bo any more"
        );
        assert!(
            core.members.contains_key(&cy),
            "Cy is still in the other group"
        );
        assert!(core.peers.contains_key(&ana), "a friend stays a friend");
        let has = |slot: &String| store.get(slot.clone()).is_some();
        assert_eq!(
            slots.iter().map(has).collect::<Vec<_>>(),
            vec![true, false, true],
            "only Bo's session goes"
        );
        let queued: Vec<&str> = core
            .convo
            .outbox
            .iter()
            .map(|o| o.msg_id.as_str())
            .collect();
        assert_eq!(queued, vec!["q2"]);

        let again = relaunched(&vault, &store);
        assert_eq!(
            again.groups.keys().copied().collect::<Vec<_>>(),
            vec![gid(8)]
        );
    }

    #[test]
    fn a_friend_forgotten_while_in_a_group_with_this_user_stays_as_a_co_member() {
        let (mut core, _, store) = core();
        let (ana, dee) = (peer("a1"), peer("d4"));
        let me = core.me.clone().unwrap();
        for (id, name) in [(&ana, "ana"), (&dee, "dee")] {
            let mut friend = Peer::new(id.clone());
            friend.username = Some(name.into());
            friend.verified = true;
            core.peers.insert(id.clone(), friend);
        }
        core.groups
            .insert(gid(7), group_of(gid(7), "one", &[&ana, &me]));
        let (ana_session, dee_session) = (
            fake_session(&core, &store, &ana),
            fake_session(&core, &store, &dee),
        );
        let direct =
            StoredMessage::of_body("d1".into(), false, Body::Text("just us".into()), 12, None)
                .unwrap();
        core.put_message(&ana, &direct).unwrap();
        said(&core, &gid(7), "m1", &ana, "to all", 13);

        core.forget_peer(&ana);
        core.forget_peer(&dee);

        assert!(!core.peers.contains_key(&ana) && !core.peers.contains_key(&dee));
        let kept = core
            .members
            .get(&ana)
            .expect("still reached through the group");
        assert_eq!(
            (kept.username.as_deref(), kept.verified),
            (Some("ana"), true)
        );
        assert!(
            store.get(ana_session).is_some(),
            "group messages ride this session"
        );
        assert!(
            core.history(&ana, None, 50).unwrap().is_empty(),
            "the one-to-one chat goes"
        );
        assert_eq!(
            texts(&core, &gid(7)).len(),
            1,
            "what she said to the group stays"
        );

        assert!(!core.members.contains_key(&dee), "Dee shares no group");
        assert!(store.get(dee_session).is_none());
    }

    #[test]
    fn a_group_that_was_left_reaches_nobody() {
        let (mut core, _, store) = core();
        let ana = peer("a1");
        let me = core.me.clone().unwrap();
        core.peers.insert(ana.clone(), Peer::new(ana.clone()));
        let mut old = group_of(gid(7), "old", &[&ana, &me]);
        old.left_at = Some(5);
        core.groups.insert(gid(7), old);
        let session = fake_session(&core, &store, &ana);
        assert!(!core.shares_group(&ana));

        core.forget_peer(&ana);
        assert!(!core.members.contains_key(&ana));
        assert!(store.get(session).is_none());
    }

    #[test]
    fn a_co_member_who_becomes_a_friend_keeps_what_was_pinned_and_verified() {
        let (mut core, _, _) = core();
        let bo = peer("b2");
        let me = core.me.clone().unwrap();
        core.groups
            .insert(gid(7), group_of(gid(7), "one", &[&bo, &me]));
        let key = hqc::keypair_from_seed(&hqc::Seed::from_bytes([5; 32])).unwrap();
        let record = IdentityRecord::new(key.public, [7; 32], 1_778_112_000).unwrap();
        let mut member = co_member(&bo, "bo");
        member.pinned = Some(record.clone());
        core.members.insert(bo.clone(), member);

        core.on_friends(
            Answer {
                status: 200,
                body: json!({ "friends": [{
                    "id": bo.to_string(),
                    "username": "bo",
                    "convo_id": "cd".repeat(32),
                    "handshake_id": "ef".repeat(32),
                }] }),
            },
            true,
            NOW,
        );

        assert!(!core.members.contains_key(&bo), "held once, as a friend");
        let friend = &core.peers[&bo];
        assert!(friend.verified);
        assert_eq!(
            friend.pinned.as_ref().map(IdentityRecord::encode),
            Some(record.encode())
        );
    }

    /// The roster after `held`, with `change` applied, as its admin seals it.
    fn next(g: &Group, change: impl FnOnce(&mut Roster)) -> (u32, Roster) {
        let held = g.roster.as_ref().unwrap();
        let mut roster = held.roster.clone();
        change(&mut roster);
        roster.members.sort();
        roster.prev_hash = roster_hash(&g.id, held.version, &held.roster).unwrap();
        (held.version + 1, roster)
    }

    /// A group `me` was invited to by `ana`, before any roster.
    fn invited(me: &PeerId, ana: &PeerId) -> Group {
        let mut g = Group::new(gid(7));
        g.invited_by = Some(ana.clone());
        for (i, m) in [ana, me].iter().enumerate() {
            let tag = format!("{:02x}", i.saturating_add(0x10));
            g.mailboxes.insert((*m).clone(), mailbox(&tag));
        }
        g
    }

    fn first(admin: &PeerId, members: &[&PeerId]) -> Roster {
        let mut members: Vec<PeerId> = members.iter().map(|m| (*m).clone()).collect();
        members.sort();
        Roster {
            admin: admin.clone(),
            members,
            name: "trip".into(),
            prev_hash: [0; 32],
        }
    }

    #[test]
    fn a_first_roster_is_taken_only_from_the_friend_who_invited() {
        let (me, ana, eve) = (peer("11"), peer("a1"), peer("e5"));
        let good = first(&ana, &[&ana, &me]);

        let mut g = invited(&me, &ana);
        assert_eq!(
            g.take_roster(&me, &eve, 1, first(&eve, &[&eve, &me]), NOW),
            Err(RosterRefusal::NotFromInviter),
            "another member, or the server through one, cannot bring this user in"
        );
        assert_eq!(
            g.take_roster(&me, &eve, 1, good.clone(), NOW),
            Err(RosterRefusal::NotFromInviter)
        );
        assert_eq!(
            g.take_roster(&me, &ana, 1, first(&eve, &[&ana, &eve, &me]), NOW),
            Err(RosterRefusal::NotFromAdmin),
            "only the admin sends a roster"
        );
        assert_eq!(
            g.take_roster(&me, &ana, 1, first(&ana, &[&ana, &eve]), NOW),
            Err(RosterRefusal::NotNamed)
        );
        assert_eq!(g.roster, None);

        let change = g.take_roster(&me, &ana, 1, good.clone(), NOW).unwrap();
        assert_eq!(change.added.len(), 2);
        assert_eq!(
            g.roster.as_ref().map(|r| (r.version, &r.roster)),
            Some((1, &good))
        );
        assert_eq!(g.members().len(), 2);

        // A group this user created has no inviter: nobody sends its first.
        let mut own = Group::new(gid(8));
        assert_eq!(
            own.take_roster(&me, &ana, 1, good, NOW),
            Err(RosterRefusal::NotFromInviter)
        );
    }

    #[test]
    fn a_first_roster_may_be_a_later_version() {
        let (me, ana, bo) = (peer("11"), peer("a1"), peer("b2"));
        let mut theirs = group_of(gid(7), "trip", &[&ana, &bo]);
        theirs
            .seal_next(&ana, |r| r.members.push(me.clone()))
            .unwrap();
        let held = theirs.roster.clone().unwrap();
        let mut g = invited(&me, &ana);
        g.take_roster(&me, &ana, held.version, held.roster, NOW)
            .unwrap();
        assert_eq!(g.roster.as_ref().map(|r| r.version), Some(2));
    }

    #[test]
    fn a_later_roster_is_taken_only_from_the_admin_and_only_a_newer_one() {
        let (me, ana, bo, cy) = (peer("11"), peer("a1"), peer("b2"), peer("c3"));
        let mut g = group_of(gid(7), "trip", &[&ana, &bo, &me]);
        let (v2, with_cy) = next(&g, |r| r.members.push(cy.clone()));

        assert_eq!(
            g.take_roster(&me, &bo, v2, with_cy.clone(), NOW),
            Err(RosterRefusal::NotFromAdmin),
            "a member cannot add anyone"
        );
        let change = g.take_roster(&me, &ana, v2, with_cy.clone(), NOW).unwrap();
        assert_eq!((change.added, change.removed.len()), (vec![cy.clone()], 0));
        assert!(change.admin.is_none() && !change.renamed && !change.removed_me);

        // The same roster again changes nothing; another under its version
        // is a fork.
        let again = g.take_roster(&me, &ana, v2, with_cy.clone(), NOW).unwrap();
        assert!(again.is_none());
        let mut other = with_cy.clone();
        other.name = "other".into();
        assert_eq!(
            g.take_roster(&me, &ana, v2, other, NOW),
            Err(RosterRefusal::Forked)
        );

        let before = g.roster.clone();
        let old = group_of(gid(7), "trip", &[&ana, &bo, &me]).roster.unwrap();
        assert_eq!(
            g.take_roster(&me, &ana, old.version, old.roster, NOW),
            Err(RosterRefusal::Stale),
            "a removed member does not come back with an old roster"
        );
        assert_eq!(g.roster, before);
    }

    #[test]
    fn the_next_version_is_built_on_the_one_held_and_a_gap_is_allowed() {
        let (me, ana, bo, cy) = (peer("11"), peer("a1"), peer("b2"), peer("c3"));
        let mut g = group_of(gid(7), "trip", &[&ana, &bo, &me]);
        let (v2, mut forged) = next(&g, |r| r.members.push(cy.clone()));
        forged.prev_hash = [9; 32];
        assert_eq!(
            g.take_roster(&me, &ana, v2, forged, NOW),
            Err(RosterRefusal::Forked)
        );

        // Version 2 never arrived (only the latest is sent again): version 3
        // is taken from the admin all the same.
        let mut admins = g.clone();
        admins
            .seal_next(&ana, |r| r.members.push(cy.clone()))
            .unwrap();
        admins
            .seal_next(&ana, |r| r.name = "Lisbon".into())
            .unwrap();
        let v3 = admins.roster.clone().unwrap();
        let change = g
            .take_roster(&me, &ana, v3.version, v3.roster, NOW)
            .unwrap();
        assert_eq!(change.added, vec![cy]);
        assert!(change.renamed);
        assert_eq!(g.roster.as_ref().map(|r| r.version), Some(3));
    }

    #[test]
    fn a_handover_is_the_old_admins_word_and_the_new_admin_is_heard_after_it() {
        let (me, ana, bo) = (peer("11"), peer("a1"), peer("b2"));
        let mut g = group_of(gid(7), "trip", &[&ana, &bo, &me]);

        // Bo says he is the admin now: not his to say.
        let (v2, claimed) = next(&g, |r| r.admin = bo.clone());
        assert_eq!(
            g.take_roster(&me, &bo, v2, claimed.clone(), NOW),
            Err(RosterRefusal::NotFromAdmin)
        );
        // Bo's next roster, before Ana's handover arrived, is not taken.
        let mut bos = g.clone();
        bos.roster = Some(HeldRoster {
            version: v2,
            roster: claimed.clone(),
        });
        let (v3, renamed) = next(&bos, |r| r.name = "Bo's".into());
        assert_eq!(
            g.take_roster(&me, &bo, v3, renamed.clone(), NOW),
            Err(RosterRefusal::NotFromAdmin)
        );

        let change = g.take_roster(&me, &ana, v2, claimed, NOW).unwrap();
        assert_eq!(change.admin, Some(bo.clone()));
        assert!(g.is_admin(&bo));
        g.take_roster(&me, &bo, v3, renamed.clone(), NOW).unwrap();
        assert_eq!(
            g.take_roster(&me, &ana, v3.saturating_add(1), next(&g, |_| {}).1, NOW),
            Err(RosterRefusal::NotFromAdmin),
            "Ana gave the role away"
        );
    }

    #[test]
    fn a_roster_that_no_longer_names_this_user_ends_the_group_for_them() {
        let (me, ana, bo) = (peer("11"), peer("a1"), peer("b2"));
        let mut g = group_of(gid(7), "trip", &[&ana, &bo, &me]);
        let (v2, without_me) = next(&g, |r| r.members.retain(|m| *m != me));
        let change = g.take_roster(&me, &ana, v2, without_me, NOW).unwrap();
        assert!(change.removed_me);
        assert_eq!(g.left_at, Some(NOW));
        assert!(g.is_read_only());

        let (v3, back) = next(&g, |r| r.members.push(me.clone()));
        assert_eq!(
            g.take_roster(&me, &ana, v3, back, NOW),
            Err(RosterRefusal::Left),
            "coming back takes a new invitation"
        );
    }

    #[test]
    fn a_roster_that_breaks_a_rule_of_the_protocol_is_not_taken() {
        let (me, ana) = (peer("11"), peer("a1"));
        let mut g = group_of(gid(7), "trip", &[&ana, &me]);
        let (v2, mut unsorted) = next(&g, |r| r.members.push(peer("b2")));
        unsorted.members.reverse();
        let (_, unsafe_name) = next(&g, |r| r.name = "x\u{202e}".into());
        for roster in [unsorted, unsafe_name] {
            assert_eq!(
                g.take_roster(&me, &ana, v2, roster, NOW),
                Err(RosterRefusal::Invalid)
            );
        }
        assert_eq!(g.roster.as_ref().map(|r| r.version), Some(1));
    }

    #[test]
    fn the_admin_seals_each_roster_on_the_one_before_and_owes_it_to_everyone() {
        let (me, bo, cy) = (peer("11"), peer("b2"), peer("c3"));
        let mut g = group_of(gid(7), "trip", &[&me, &bo]);
        let first_hash = roster_hash(&g.id, 1, &g.roster.as_ref().unwrap().roster).unwrap();

        g.seal_next(&me, |r| r.members.push(cy.clone())).unwrap();
        let held = g.roster.clone().unwrap();
        assert_eq!(held.version, 2);
        assert_eq!(held.roster.prev_hash, first_hash);
        assert!(held.roster.members.is_sorted());
        assert_eq!(
            g.owed.keys().cloned().collect::<Vec<_>>(),
            sorted(vec![bo.clone(), cy.clone()])
        );
        assert_eq!(g.handed, None);

        // A member takes exactly what was sealed.
        let mut bos = group_of(gid(7), "trip", &[&me, &bo]);
        bos.take_roster(&bo, &me, held.version, held.roster, NOW)
            .unwrap();
        assert_eq!(bos.roster, g.roster);

        assert!(g.seal_next(&bo, |_| {}).is_err(), "not the admin");
    }

    #[test]
    fn a_roster_over_the_cap_is_not_sealed_and_nothing_changes() {
        let me = peer("11");
        let mut g = group_of(gid(7), "trip", &[&me]);
        let before = g.clone();
        let crowd: Vec<PeerId> = (0u8..32)
            .map(|i| PeerId::parse(&format!("{:02x}", i.saturating_add(0x40)).repeat(32)).unwrap())
            .collect();
        assert!(
            g.seal_next(&me, |r| r.members.extend(crowd.clone()))
                .is_err()
        );
        assert!(g.seal_next(&me, |r| r.name = "x\u{202e}".into()).is_err());
        assert_eq!(g, before);
        g.seal_next(&me, |r| r.members.extend(crowd.iter().take(31).cloned()))
            .unwrap();
        assert_eq!(g.members().len(), 1, "no mailbox is listed for them yet");
        assert_eq!(g.roster.as_ref().map(|r| r.roster.members.len()), Some(32));
    }

    #[test]
    fn a_handover_is_kept_to_send_again_whatever_the_new_admin_seals() {
        let (me, bo, cy) = (peer("11"), peer("b2"), peer("c3"));
        let mut g = group_of(gid(7), "trip", &[&me, &bo, &cy]);
        g.asked.insert(peer("d4"), true);
        g.seal_next(&me, |r| r.admin = bo.clone()).unwrap();
        let handover = g.roster.clone();
        assert_eq!(g.handed, handover);
        assert_eq!(
            g.owed.keys().cloned().collect::<Vec<_>>(),
            sorted(vec![bo.clone(), cy.clone()])
        );
        assert!(g.asked.is_empty(), "the invitations went with the role");

        // Bo renames the group before Cy has the handover.
        let mut bos = g.clone();
        bos.seal_next(&bo, |r| r.name = "Lisbon".into()).unwrap();
        let v3 = bos.roster.clone().unwrap();
        g.take_roster(&me, &bo, v3.version, v3.roster, NOW).unwrap();
        assert_eq!(g.handed, handover, "Cy can only get it from this user");
        assert!(g.owed.contains_key(&cy));
    }

    #[test]
    fn the_members_are_those_the_roster_names_and_the_server_lists() {
        let (me, bo, cy, ghost) = (peer("11"), peer("b2"), peer("c3"), peer("e5"));
        let mut g = group_of(gid(7), "trip", &[&me, &bo, &cy]);
        g.mailboxes.insert(ghost.clone(), mailbox("77"));
        g.mailboxes.remove(&cy);
        assert_eq!(g.members(), vec![me.clone(), bo.clone()]);
        assert!(
            g.reaches(&ghost),
            "held for a key at most, never written to"
        );

        g.left_at = Some(5);
        assert_eq!(
            g.members().len(),
            3,
            "a group that was left shows who was in it"
        );
    }

    #[test]
    fn a_record_whose_roster_breaks_a_rule_is_not_read() {
        let (ana, bo) = (peer("a1"), peer("b2"));
        let good = group_of(gid(7), "one", &[&ana, &bo]).stored();
        assert!(Group::from_stored(&good).is_ok());

        let mut no_admin = good.clone();
        if let Some(r) = no_admin.roster.as_mut() {
            r.admin = "ee".repeat(32);
        }
        let mut unsafe_name = good.clone();
        if let Some(r) = unsafe_name.roster.as_mut() {
            r.name = "evil\u{202e}txt".into();
        }
        let mut version_zero = good.clone();
        if let Some(r) = version_zero.roster.as_mut() {
            r.version = 0;
        }
        let mut bad_mailbox = good.clone();
        bad_mailbox
            .mailboxes
            .push(("a1".repeat(32), "not hex".into()));
        for (what, record) in [
            ("an admin who is no member", no_admin),
            ("a name unsafe to display", unsafe_name),
            ("version 0", version_zero),
            ("a mailbox that is no id", bad_mailbox),
        ] {
            assert!(Group::from_stored(&record).is_err(), "{what}");
        }
    }

    // ── What is taken from a member, and what is sealed for one ─────────────

    use hqchat_protocol::body::Body;
    use hqchat_protocol::group::{GroupBody, GroupContent};

    use crate::effect::Effect;
    use crate::types::Delivery;

    fn body_of(g: &Group, seq: u32, content: GroupContent) -> GroupBody {
        let held = g.roster.as_ref().unwrap();
        GroupBody {
            gid: g.id,
            version: held.version,
            roster_hash: roster_hash(&g.id, held.version, &held.roster).unwrap(),
            seq,
            content,
        }
    }

    fn words(text: &str) -> GroupContent {
        GroupContent::Message(GroupMessage::Text(text.into()))
    }

    /// A core in the group `gid(1)` with `others`, the first of whom is its
    /// admin. Each is held as a co-member.
    fn in_group(others: &[&PeerId]) -> (Core, PeerId) {
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        let mut all: Vec<&PeerId> = others.to_vec();
        all.push(&me);
        for o in others {
            core.members.insert((*o).clone(), co_member(o, "someone"));
        }
        core.groups.insert(gid(1), group_of(gid(1), "trip", &all));
        (core, me)
    }

    fn held(core: &Core) -> &Group {
        &core.groups[&gid(1)]
    }

    #[test]
    fn another_members_message_under_a_kept_id_is_not_taken_for_it() {
        let (ana, bo) = (peer("a1"), peer("b2"));
        let (mut core, me) = in_group(&[&ana, &bo]);
        let first = body_of(held(&core), 1, words("from ana"));
        let taken = core.take_group_body(&ana, "m1", first, None, NOW).unwrap();
        assert!(taken.added.is_some());

        // Bo writes under the id of Ana's message: it is neither kept nor
        // confirmed, and Ana's stays as it was.
        core.out.clear();
        let clash = body_of(held(&core), 1, words("from bo"));
        let taken = core.take_group_body(&bo, "m1", clash, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert!(matches!(core.out.as_slice(), [Effect::Dropped { .. }]));
        assert_eq!(
            texts(&core, &gid(1)),
            vec![(ana.to_string(), "from ana".to_string())]
        );

        // Ana's own copy is confirmed again, as before.
        let again = body_of(held(&core), 1, words("from ana"));
        let taken = core.take_group_body(&ana, "m1", again, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_some());

        // The same holds for a message this user wrote.
        let mine = StoredMessage::of_group(
            "m2".into(),
            true,
            &me,
            GroupMessage::Text("mine".into()),
            1,
            NOW,
            Some(0),
        )
        .unwrap();
        core.put_message(&gid(1), &mine).unwrap();
        let clash = body_of(held(&core), 2, words("not yours"));
        let taken = core.take_group_body(&bo, "m2", clash, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert_eq!(texts(&core, &gid(1)).len(), 2);
    }

    #[test]
    fn a_message_is_kept_from_a_member_and_from_nobody_else() {
        let (ana, bo, zed) = (peer("0a"), peer("0b"), peer("0f"));
        let (mut core, _me) = in_group(&[&ana, &bo]);

        let said = body_of(held(&core), 1, words("hello"));
        let taken = core.take_group_body(&bo, "m1", said, None, NOW).unwrap();
        assert!(taken.added.is_some());
        assert_eq!(taken.receipt, Some(Some(gid(1))), "confirmed to its group");
        assert_eq!(
            texts(&core, &gid(1)),
            vec![(bo.to_string(), "hello".into())]
        );

        // The same message again is confirmed and not kept twice.
        let again = body_of(held(&core), 1, words("hello"));
        let taken = core.take_group_body(&bo, "m1", again, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_some());
        assert_eq!(texts(&core, &gid(1)).len(), 1);

        // Someone the server does not list in the group.
        let stranger = body_of(held(&core), 1, words("let me in"));
        let taken = core
            .take_group_body(&zed, "m2", stranger, None, NOW)
            .unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());

        // Someone the server lists and the roster held does not name.
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .mailboxes
            .insert(zed.clone(), mailbox("77"));
        let ghost = body_of(held(&core), 1, words("the server added me"));
        let taken = core.take_group_body(&zed, "m3", ghost, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert!(held(&core).early_ids().is_empty(), "nothing waits for them");

        // A group this user is not in.
        let mut elsewhere = body_of(held(&core), 1, words("wrong group"));
        elsewhere.gid = gid(9);
        let taken = core
            .take_group_body(&bo, "m4", elsewhere, None, NOW)
            .unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert_eq!(texts(&core, &gid(1)).len(), 1);

        // A member the roster names whom the server lists no more (the
        // account is gone): the admin's next roster drops them.
        core.groups.get_mut(&gid(1)).unwrap().mailboxes.remove(&bo);
        let gone = body_of(held(&core), 2, words("still me"));
        let taken = core.take_group_body(&bo, "m5", gone, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert_eq!(texts(&core, &gid(1)).len(), 1);
    }

    #[test]
    fn a_message_from_someone_not_named_yet_waits_for_the_roster_that_names_them() {
        let (ana, bo, zed) = (peer("0a"), peer("0b"), peer("0f"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .mailboxes
            .insert(zed.clone(), mailbox("77"));
        let (version, roster) = next(held(&core), |r| r.members.push(zed.clone()));

        // Zed already holds the roster that adds them; this user does not.
        let early = GroupBody {
            gid: gid(1),
            version,
            roster_hash: roster_hash(&gid(1), version, &roster).unwrap(),
            seq: 1,
            content: words("first!"),
        };
        let taken = core.take_group_body(&zed, "m1", early, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert_eq!(held(&core).early_ids(), vec!["m1"]);
        assert!(texts(&core, &gid(1)).is_empty());

        // A roster from someone who is not the admin changes nothing.
        let forged = GroupBody::of_roster(gid(1), version, 0, roster.clone()).unwrap();
        let taken = core.take_group_body(&bo, "r0", forged, None, NOW).unwrap();
        assert!(taken.moved.is_none() && taken.receipt.is_none());
        assert_eq!(held(&core).early_ids(), vec!["m1"]);

        let sealed = GroupBody::of_roster(gid(1), version, 0, roster).unwrap();
        let taken = core.take_group_body(&ana, "r1", sealed, None, NOW).unwrap();
        assert_eq!(taken.moved, Some(gid(1)));
        assert_eq!(taken.receipt, Some(Some(gid(1))));
        core.group_moved(&gid(1), NOW);
        assert!(held(&core).early_ids().is_empty());
        assert_eq!(
            texts(&core, &gid(1)),
            vec![(zed.to_string(), "first!".into())]
        );
        assert_eq!(held(&core).unread, 1);
    }

    #[test]
    fn what_waits_for_a_roster_is_bounded_and_dropped_when_the_roster_names_someone_else() {
        let (ana, bo, zed, yan) = (peer("0a"), peer("0b"), peer("0f"), peer("0e"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        for (who, id) in [(&zed, "77"), (&yan, "78")] {
            core.groups
                .get_mut(&gid(1))
                .unwrap()
                .mailboxes
                .insert(who.clone(), mailbox(id));
        }
        // The server lists Zed and Yan; a roster this user never saw is said
        // to name them.
        let (version, with_zed) = next(held(&core), |r| r.members.push(zed.clone()));
        let hash = roster_hash(&gid(1), version, &with_zed).unwrap();
        for i in 0..70_u32 {
            let early = GroupBody {
                gid: gid(1),
                version,
                roster_hash: hash,
                seq: i + 1,
                content: words("flood"),
            };
            core.take_group_body(&zed, &format!("m{i}"), early, None, NOW)
                .unwrap();
        }
        let waiting = held(&core).early_ids();
        assert_eq!(waiting.len(), 16, "the oldest of one writer make room");
        assert_eq!((waiting[0], waiting[15]), ("m54", "m69"));

        // The admin's roster of that version names Yan, not Zed: what Zed
        // wrote under it is dropped, and nothing of it is kept.
        let (_, with_yan) = next(held(&core), |r| r.members.push(yan.clone()));
        let sealed = GroupBody::of_roster(gid(1), version, 0, with_yan).unwrap();
        let taken = core.take_group_body(&ana, "r1", sealed, None, NOW).unwrap();
        assert_eq!(taken.moved, Some(gid(1)));
        core.group_moved(&gid(1), NOW);
        assert!(held(&core).early_ids().is_empty());
        assert!(texts(&core, &gid(1)).is_empty());
    }

    #[test]
    fn one_writer_ahead_of_a_roster_does_not_push_out_what_another_wrote() {
        let me = peer("01");
        let early = |from: &PeerId, id: String| Early {
            from: from.clone(),
            version: 2,
            record: StoredMessage::of_group(
                id,
                false,
                from,
                GroupMessage::Text("early".into()),
                1,
                NOW,
                None,
            )
            .unwrap(),
        };
        let held_by = |g: &Group, who: &PeerId| g.early.iter().filter(|e| e.from == *who).count();
        let mut g = group_of(gid(1), "trip", &[&me]);
        let (yan, zed) = (peer("0e"), peer("0f"));

        // One message from Yan, then many from Zed: Yan's stays.
        g.hold_early(early(&yan, "y0".into()));
        for i in 0..70 {
            g.hold_early(early(&zed, format!("z{i}")));
        }
        assert_eq!(g.early.len(), 1 + MAX_EARLY_EACH);
        assert_eq!(g.early[0].record.msg_id, "y0");
        assert_eq!(g.early[1].record.msg_id, "z54", "Zed's own oldest went");

        // The room fills with several writers: whoever holds the most gives
        // way, and nobody who wrote is left with nothing.
        let more: Vec<PeerId> = ["1a", "1b", "1c", "1d"].iter().map(|b| peer(b)).collect();
        for who in &more {
            for i in 0..MAX_EARLY_EACH {
                g.hold_early(early(who, format!("{who}-{i}")));
            }
        }
        assert_eq!(g.early.len(), MAX_EARLY);
        assert_eq!(held_by(&g, &yan), 1);
        for who in more.iter().chain([&zed]) {
            assert!(held_by(&g, who) >= MAX_EARLY_EACH - 5, "{who}");
        }
    }

    #[test]
    fn what_waited_for_a_roster_is_not_kept_under_an_id_another_member_took() {
        let (ana, bo, zed) = (peer("0a"), peer("0b"), peer("0f"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .mailboxes
            .insert(zed.clone(), mailbox("77"));
        let (version, roster) = next(held(&core), |r| r.members.push(zed.clone()));
        let early = GroupBody {
            gid: gid(1),
            version,
            roster_hash: roster_hash(&gid(1), version, &roster).unwrap(),
            seq: 1,
            content: words("from zed"),
        };
        core.take_group_body(&zed, "m1", early, None, NOW).unwrap();
        // Ana's message takes the id while Zed's waits.
        let said = body_of(held(&core), 1, words("from ana"));
        core.take_group_body(&ana, "m1", said, None, NOW).unwrap();

        let sealed = GroupBody::of_roster(gid(1), version, 0, roster).unwrap();
        core.take_group_body(&ana, "r1", sealed, None, NOW).unwrap();
        core.group_moved(&gid(1), NOW);
        assert!(held(&core).early_ids().is_empty());
        assert_eq!(
            texts(&core, &gid(1)),
            vec![(ana.to_string(), "from ana".to_string())]
        );
    }

    #[test]
    fn a_kept_message_that_cannot_be_read_is_not_replaced() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        let said = body_of(held(&core), 1, words("hello"));
        core.take_group_body(&bo, "m1", said, None, NOW).unwrap();
        let slot = core.message_slot_of(&gid(1), "m1").unwrap();
        core.store.put(slot.clone(), vec![0; 40]).unwrap();

        for from in [&bo, &ana] {
            let again = body_of(held(&core), 1, words("hello"));
            let taken = core.take_group_body(from, "m1", again, None, NOW).unwrap();
            assert!(taken.added.is_none() && taken.receipt.is_some());
        }
        assert_eq!(core.message_slots(&gid(1)), vec![slot]);
    }

    #[test]
    fn one_message_is_removed_from_the_store_and_from_the_search() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        said(&core, &gid(1), "m1", &ana, "one", 10);
        said(&core, &gid(1), "m2", &bo, "two", 20);
        let slot = core.message_slot_of(&gid(1), "m1").unwrap();
        core.delete_message(&gid(1), slot.clone());
        assert!(core.message_slot_of(&gid(1), "m1").is_none());
        assert_eq!(core.message_slots(&gid(1)).len(), 1);
        assert!(core.store.get(slot).is_none());

        // Before a chat was ever listed, the store alone changes.
        core.groups.insert(gid(2), group_of(gid(2), "two", &[&ana]));
        said(&core, &gid(2), "x1", &ana, "elsewhere", 10);
        let names = core.names.as_ref().unwrap();
        let other = names.message(&gid(2), 10, "x1");
        core.delete_message(&gid(2), other);
        assert!(core.message_slots(&gid(2)).is_empty());

        // With no identity there are no names, and nothing to remove.
        let (vault, store) = (
            Arc::new(SoftwareVault::default()),
            Arc::new(MemoryStore::default()),
        );
        let blank = Core::new(config(), vault, store.clone());
        blank.delete_messages(&gid(1));
        blank.delete_message(&gid(1), "msg/none".into());
        assert_eq!(store.listings(), 0);
    }

    #[test]
    fn a_lock_while_kept_frames_are_opened_keeps_the_rest_for_the_next_unlock() {
        let (mut core, vault, store) = core();
        core.store_pending("hs/a/b", vec![1, 2, 3], NOW).unwrap();
        core.store_pending("hs/a/b", vec![4, 5, 6], NOW).unwrap();
        // One more had no room and stayed with the broker.
        core.convo.pending.leave();
        vault.lock();
        core.drain_pending(NOW);
        assert_eq!(store.list("pending/".into()).len(), 2, "they wait");

        // The next unlock opens them, and only then is the rest asked for.
        vault.unlock();
        core.drain_pending(NOW);
        assert!(store.list("pending/".into()).is_empty());
        assert!(!core.convo.pending.drained(), "asked for once");
    }

    #[test]
    fn a_roster_whose_hash_is_not_the_one_its_body_names_is_not_taken() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        let (version, roster) = next(held(&core), |r| r.name = "renamed".into());
        let mut sealed = GroupBody::of_roster(gid(1), version, 0, roster).unwrap();
        sealed.roster_hash = [7; 32];
        let taken = core.take_group_body(&ana, "r1", sealed, None, NOW).unwrap();
        assert!(taken.moved.is_none() && taken.receipt.is_none());
        assert_eq!(held(&core).roster.as_ref().unwrap().roster.name, "trip");
    }

    #[test]
    fn a_member_who_says_they_leave_is_sealed_nothing_more() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, me) = in_group(&[&ana, &bo]);
        let record = StoredMessage::of_group(
            "m1".into(),
            true,
            &me,
            GroupMessage::Text("for everyone".into()),
            1,
            NOW,
            None,
        )
        .unwrap();
        assert!(core.group_plain(&gid(1), &bo, &record).is_some());

        let leave = body_of(held(&core), 0, GroupContent::Leave);
        let taken = core.take_group_body(&bo, "l1", leave, None, NOW).unwrap();
        assert_eq!(taken.moved, Some(gid(1)));
        assert_eq!(held(&core).members(), sorted(vec![ana.clone(), me.clone()]));
        assert!(
            core.group_plain(&gid(1), &bo, &record).is_none(),
            "a copy written before they left is not sealed after"
        );
        let after = body_of(held(&core), 2, words("still here?"));
        let taken = core.take_group_body(&bo, "m2", after, None, NOW).unwrap();
        assert!(taken.added.is_none(), "and nothing is taken from them");

        // The admin's word comes after: a later roster that names them
        // counts, one that does not removes them for good.
        let (version, roster) = next(held(&core), |r| r.members.retain(|m| *m != bo));
        let sealed = GroupBody::of_roster(gid(1), version, 0, roster).unwrap();
        core.take_group_body(&ana, "r1", sealed, None, NOW).unwrap();
        assert!(held(&core).left.is_empty());
        assert_eq!(held(&core).members(), sorted(vec![ana.clone(), me]));

        // The admin does not leave this way: the role is handed over first.
        let leave = body_of(held(&core), 0, GroupContent::Leave);
        let taken = core.take_group_body(&ana, "l2", leave, None, NOW).unwrap();
        assert!(taken.moved.is_none());
        assert!(held(&core).members().contains(&ana));

        // Someone the server lists and the roster does not name has nothing
        // to leave: nothing is noted of it.
        let zed = peer("0f");
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .mailboxes
            .insert(zed.clone(), mailbox("77"));
        let leave = body_of(held(&core), 0, GroupContent::Leave);
        let taken = core.take_group_body(&zed, "l3", leave, None, NOW).unwrap();
        assert!(taken.moved.is_none());
        assert!(held(&core).left.is_empty());
    }

    #[test]
    fn the_admin_seals_the_next_roster_without_a_member_who_leaves() {
        let (bo, cy) = (peer("0b"), peer("0c"));
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        core.groups
            .insert(gid(1), group_of(gid(1), "trip", &[&me, &bo, &cy]));

        let leave = body_of(held(&core), 0, GroupContent::Leave);
        let taken = core.take_group_body(&cy, "l1", leave, None, NOW).unwrap();
        assert_eq!(taken.moved, Some(gid(1)));
        let g = held(&core);
        let roster = g.roster.as_ref().unwrap();
        assert_eq!(roster.version, 2);
        assert_eq!(roster.roster.members, sorted(vec![me, bo.clone()]));
        assert_eq!(g.owed.keys().collect::<Vec<_>>(), vec![&bo]);
    }

    #[test]
    fn a_message_written_under_another_roster_of_the_same_version_is_dropped() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        let mut other = body_of(held(&core), 1, words("to a group you cannot see"));
        other.roster_hash = [9; 32];
        let taken = core.take_group_body(&bo, "m1", other, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert!(texts(&core, &gid(1)).is_empty());
    }

    #[test]
    fn a_members_counts_tell_how_many_of_their_messages_never_came() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        for (id, seq) in [("m1", 3), ("m2", 6), ("m3", 4), ("m4", 7)] {
            let said = body_of(held(&core), seq, words(id));
            core.take_group_body(&bo, id, said, None, NOW).unwrap();
        }
        let from_ana = body_of(held(&core), 40, words("m5"));
        core.take_group_body(&ana, "m5", from_ana, None, NOW)
            .unwrap();
        let missed: Vec<(String, u32)> = core
            .history(&gid(1), None, 50)
            .unwrap()
            .into_iter()
            .map(|m| (m.text, m.missed))
            .collect();
        assert_eq!(
            missed,
            vec![
                // Nothing is known to be missed before the first count seen.
                ("m1".into(), 0),
                ("m2".into(), 2),
                // One that comes late is not a gap, and fills none.
                ("m3".into(), 0),
                ("m4".into(), 0),
                // Each member counts for themselves.
                ("m5".into(), 0),
            ]
        );
    }

    #[test]
    fn a_message_outside_any_group_is_taken_from_a_friend_only() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        let taken = core
            .take_body(&bo, "m1", Body::Text("psst".into()), None, NOW)
            .unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        assert!(core.message_slots(&bo).is_empty());
        assert!(core.out.iter().any(|e| matches!(e, Effect::Dropped { .. })));
    }

    #[test]
    fn nothing_is_sealed_for_or_taken_from_someone_this_user_blocked() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, me) = in_group(&[&ana, &bo]);
        core.members.remove(&bo);
        let mut blocked = Peer::new(bo.clone());
        blocked.blocked_at = Some(NOW);
        core.peers.insert(bo.clone(), blocked);

        let record = StoredMessage::of_group(
            "m1".into(),
            true,
            &me,
            GroupMessage::Text("not for bo".into()),
            1,
            NOW,
            None,
        )
        .unwrap();
        assert!(core.group_plain(&gid(1), &ana, &record).is_some());
        assert!(core.group_plain(&gid(1), &bo, &record).is_none());
        assert!(core.rosters_due(&bo, NOW).is_empty());

        let said = body_of(held(&core), 1, words("hello?"));
        let taken = core.take_group_body(&bo, "m2", said, None, NOW).unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());
        // Nor outside the group: they are held as a friend, blocked.
        let taken = core
            .take_body(&bo, "m3", Body::Text("psst".into()), None, NOW)
            .unwrap();
        assert!(taken.added.is_none() && taken.receipt.is_none());

        // A message written now never counts them among its recipients.
        core.out.clear();
        core.send_group_text(&gid(1), "for Ana", NOW).unwrap();
        let shown = core.out.iter().find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.recipients),
            _ => None,
        });
        assert_eq!(shown, Some(1));
    }

    /// A sealed photo as a member sends it: its pointer, here with a
    /// delete token, and its blob.
    fn sealed_photo() -> (hqchat_protocol::media::MediaPointer, Vec<u8>) {
        use hqchat_protocol::media::{self, MediaKind, MediaPointer};
        let (secret, sealed) = media::seal(&[7u8; 5000], &mut hqchat_protocol::OsEntropy).unwrap();
        let pointer = MediaPointer {
            kind: MediaKind::Image,
            blob_id: [9; 32],
            secret,
            blob: sealed.blob_ref(),
            delete_token: zeroize::Zeroizing::new([5; 32]),
            width: 4,
            height: 3,
            duration_ms: 0,
            preview: vec![1; 20],
            name: String::new(),
        };
        (pointer, sealed.blob)
    }

    #[test]
    fn nobody_deletes_a_groups_file_whatever_token_its_pointer_carries() {
        let (ana, bo) = (peer("0a"), peer("0b"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        core.config.media_url = Some("https://media.test".into());
        core.set_media_allowed(&bo, hqchat_protocol::media::MediaKind::Image, true, NOW)
            .unwrap();
        let (pointer, blob) = sealed_photo();
        // A pointer cannot be copied: it is read twice from its bytes.
        let bytes = pointer.encode().unwrap();
        let pointer = || hqchat_protocol::media::MediaPointer::decode(&bytes).unwrap();

        // As it arrives, the token is not kept.
        let file = GroupContent::Message(GroupMessage::Media(pointer()));
        let sent = body_of(held(&core), 1, file);
        let taken = core.take_group_body(&bo, "m1", sent, None, NOW).unwrap();
        let (_, record) = taken.added.unwrap();
        assert_eq!(*record.pointer().unwrap().delete_token, [0; 32]);

        // One kept with its token all the same is fetched and not deleted.
        let old = StoredMessage::of_group(
            "m2".into(),
            false,
            &bo,
            GroupMessage::Media(pointer()),
            2,
            NOW,
            None,
        )
        .unwrap();
        core.put_message(&gid(1), &old).unwrap();
        core.out.clear();
        core.fetch_media((&gid(1)).into(), "m2").unwrap();
        let job = core
            .out
            .iter()
            .find_map(|e| match e {
                Effect::Download { job, .. } => Some(*job),
                _ => None,
            })
            .unwrap();
        core.on_downloaded(job, 200, &blob);
        assert!(core.out.iter().any(|e| matches!(
            e,
            Effect::MediaReady { group: Some(_), msg_id, .. } if msg_id == "m2"
        )));
        assert!(
            !core
                .out
                .iter()
                .any(|e| matches!(e, Effect::Http { path, .. } if path == "/media/delete")),
            "the other members have yet to fetch it"
        );

        // Blocked since: nothing more is fetched from them.
        let mut blocked = Peer::new(bo.clone());
        blocked.blocked_at = Some(NOW);
        core.members.remove(&bo);
        core.peers.insert(bo.clone(), blocked);
        assert!(core.fetch_media((&gid(1)).into(), "m1").is_err());
    }

    #[test]
    fn every_members_copy_folds_into_one_status() {
        let me = peer("0e");
        let status = |copies: &[Delivery]| {
            let mut m = StoredMessage::of_group(
                "m1".into(),
                true,
                &me,
                GroupMessage::Text("x".into()),
                1,
                NOW,
                None,
            )
            .unwrap();
            m.group.as_mut().unwrap().recipients = copies
                .iter()
                .map(|d| ("ab".repeat(32), crate::persist::delivery_byte(*d)))
                .collect();
            m.fold_recipients();
            (m.delivery.map(crate::persist::delivery_of), m.receipts())
        };
        use Delivery::{Delivered, Failed, Sending, Sent};
        assert_eq!(status(&[]), (Some(Sent), (0, 0)), "a group of one");
        assert_eq!(status(&[Sending, Delivered]), (Some(Sending), (1, 2)));
        assert_eq!(status(&[Sent, Delivered]), (Some(Sent), (1, 2)));
        assert_eq!(status(&[Delivered, Delivered]), (Some(Delivered), (2, 2)));
        assert_eq!(
            status(&[Delivered, Failed]),
            (Some(Failed), (1, 2)),
            "one copy that failed can be sent again"
        );
        assert_eq!(status(&[Sending, Failed]), (Some(Sending), (0, 2)));
    }

    #[test]
    fn a_copy_confirmed_stays_confirmed_and_only_a_recipient_confirms() {
        let (ana, bo, zed) = (peer("0a"), peer("0b"), peer("0f"));
        let (mut core, _me) = in_group(&[&ana, &bo]);
        core.send_group_text(&gid(1), "hi", NOW).unwrap();
        let sent = |core: &Core| core.history(&gid(1), None, 5).unwrap().remove(0);
        let msg_id = sent(&core).msg_id;
        assert_eq!((sent(&core).delivered, sent(&core).recipients), (0, 2));

        core.on_receipt(&bo, &msg_id, NOW);
        assert_eq!((sent(&core).delivered, sent(&core).recipients), (1, 2));
        // What comes late about a copy already confirmed (an earlier frame
        // of it timing out) does not take the confirmation back.
        core.set_recipient(&gid(1), &bo, &msg_id, Some(Delivery::Failed));
        core.set_recipient(&gid(1), &bo, &msg_id, Some(Delivery::Sent));
        assert_eq!((sent(&core).delivered, sent(&core).recipients), (1, 2));
        assert_ne!(sent(&core).delivery, Some(Delivery::Failed));

        // Someone it was not sealed for confirms nothing.
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .mailboxes
            .insert(zed.clone(), mailbox("77"));
        core.on_receipt(&zed, &msg_id, NOW);
        assert_eq!((sent(&core).delivered, sent(&core).recipients), (1, 2));

        core.on_receipt(&ana, &msg_id, NOW);
        assert_eq!((sent(&core).delivered, sent(&core).recipients), (2, 2));
        assert_eq!(sent(&core).delivery, Some(Delivery::Delivered));
    }

    #[test]
    fn the_pace_lets_thirty_copies_or_six_hundred_kilobytes_go_each_second() {
        let (mut core, _vault, _store) = core();
        for _ in 0..30 {
            assert!(core.pace(NOW));
            core.paced(2_000);
        }
        assert!(!core.pace(NOW + 999), "the thirty-first waits");
        assert_eq!(core.fanout.wake, Some(NOW + 1000));
        assert!(
            core.out.contains(&Effect::Timer { at: NOW + 1000 }),
            "and a tick is asked for when the second is over"
        );
        assert!(core.pace(NOW + 1000), "a new second");
        // Large frames: the bytes run out before the count.
        for _ in 0..4 {
            assert!(core.pace(NOW + 1000));
            core.paced(160 * 1024);
        }
        assert!(!core.pace(NOW + 1500));
        assert_eq!(core.fanout.wake, Some(NOW + 2000));
        assert!(core.pace(NOW + 2000));
    }

    #[test]
    fn a_roster_first_taken_goes_three_more_times_soon_and_then_waits() {
        let bo = peer("0b");
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        let mut g = group_of(gid(1), "trip", &[&me, &bo]);
        g.seal_next(&me, |r| r.name = "Lisbon".into()).unwrap();
        core.groups.insert(gid(1), g);
        assert_eq!(core.next_early_roster(NOW), None);

        // Each time the broker takes it, the next copy is planned further
        // away; the fourth plans none.
        let mut at = NOW;
        for wait in crate::fanout::ROSTER_EARLY_MS {
            core.on_roster_puback(&gid(1), &bo, at);
            assert_eq!(core.next_early_roster(at), Some(at + wait));
            assert!(core.rosters_due(&bo, at + wait - 1).is_empty());
            assert_eq!(core.rosters_due(&bo, at + wait), vec![gid(1)]);
            // One already due is not a deadline to ask for.
            assert_eq!(core.next_early_roster(at + wait), None);
            at += wait;
        }
        core.on_roster_puback(&gid(1), &bo, at);
        assert_eq!(core.next_early_roster(at), None);
        assert!(core.rosters_due(&bo, at + 3_600_000).is_empty());
        assert_eq!(
            core.rosters_due(&bo, at + crate::fanout::ROSTER_RESEND_MS),
            vec![gid(1)]
        );
    }

    #[test]
    fn the_first_early_copy_is_asked_for_as_a_tick() {
        let bo = peer("0b");
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        let mut g = group_of(gid(1), "trip", &[&me, &bo]);
        g.seal_next(&me, |r| r.name = "Lisbon".into()).unwrap();
        core.groups.insert(gid(1), g);
        core.on_roster_puback(&gid(1), &bo, NOW);
        core.schedule(NOW);
        assert!(core.out.contains(&Effect::Timer { at: NOW + 10_000 }));
    }

    #[test]
    fn an_early_copy_planned_for_someone_owed_nothing_is_forgotten() {
        let (bo, cy) = (peer("0b"), peer("0c"));
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        let mut g = group_of(gid(1), "trip", &[&me, &bo, &cy]);
        g.seal_next(&me, |r| r.name = "Lisbon".into()).unwrap();
        core.groups.insert(gid(1), g);
        core.on_roster_puback(&gid(1), &bo, NOW);
        core.on_roster_puback(&gid(1), &cy, NOW);
        assert_eq!(core.next_early_roster(NOW), Some(NOW + 10_000));

        // Confirmed in between: the tick drops what was planned for them.
        assert!(core.groups.get_mut(&gid(1)).unwrap().confirmed(&bo, 2));
        core.early_roster_tick(NOW + 1);
        assert_eq!(core.next_early_roster(NOW), Some(NOW + 10_000), "cy's");
        // The broker's word about a roster nobody is owed plans nothing.
        assert!(core.groups.get_mut(&gid(1)).unwrap().confirmed(&cy, 2));
        core.on_roster_puback(&gid(1), &cy, NOW + 2);
        assert_eq!(core.next_early_roster(NOW), None);
        // Nor does one about a group that is gone.
        core.on_roster_puback(&gid(9), &bo, NOW + 3);
        assert_eq!(core.next_early_roster(NOW), None);
    }

    #[test]
    fn a_roster_is_owed_until_confirmed_and_due_again_only_after_a_while() {
        let (bo, cy) = (peer("0b"), peer("0c"));
        let (mut core, _vault, _store) = core();
        let me = core.me.clone().unwrap();
        let mut g = group_of(gid(1), "trip", &[&me, &bo, &cy]);
        g.seal_next(&me, |r| r.name = "Lisbon".into()).unwrap();
        core.groups.insert(gid(1), g);

        assert_eq!(core.rosters_due(&bo, NOW), vec![gid(1)]);
        // The broker took it on an earlier run: not again for a while, and
        // taken once more it plans no early copy.
        core.groups
            .get_mut(&gid(1))
            .unwrap()
            .owed
            .insert(bo.clone(), NOW);
        assert!(core.rosters_due(&bo, NOW + 60_000).is_empty());
        assert!(
            core.rosters_due(&bo, NOW + crate::fanout::ROSTER_RESEND_MS - 1)
                .is_empty()
        );
        assert_eq!(
            core.rosters_due(&bo, NOW + crate::fanout::ROSTER_RESEND_MS),
            vec![gid(1)]
        );
        core.on_roster_puback(&gid(1), &bo, NOW);
        assert_eq!(core.next_early_roster(NOW), None);
        assert!(core.rosters_due(&bo, NOW + 700_000).is_empty());
        assert_eq!(
            core.rosters_due(&bo, NOW + crate::fanout::ROSTER_RESEND_MS),
            vec![gid(1)]
        );
        // A confirmation of another version changes nothing.
        let g = core.groups.get_mut(&gid(1)).unwrap();
        assert!(!g.confirmed(&bo, 1));
        assert!(g.confirmed(&bo, 2));
        assert!(!g.confirmed(&bo, 2));
        assert!(
            core.rosters_due(&bo, NOW + crate::fanout::ROSTER_RESEND_MS)
                .is_empty()
        );
        assert_eq!(
            core.rosters_due(&cy, NOW),
            vec![gid(1)],
            "each member apart"
        );
    }
}
