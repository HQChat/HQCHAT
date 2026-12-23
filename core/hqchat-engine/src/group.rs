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

use std::collections::{BTreeMap, BTreeSet};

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
    /// It is sent again until they have.
    pub owed: BTreeSet<PeerId>,
    /// The roster by which this user handed the role over, while someone is
    /// still owed it: a member takes the new admin's rosters only once they
    /// hold this one, and only the former admin can give it to them.
    pub handed: Option<HeldRoster>,
    /// As admin: the invitations the server holds and nobody answered. Read
    /// again at every sync, not kept.
    pub pending: Vec<Invitee>,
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
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "a sealed roster is received in the fan-out step")
    )]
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
            owed: BTreeSet::new(),
            handed: None,
            pending: Vec::new(),
        }
    }

    /// Whether `id` is the admin the roster held names.
    pub fn is_admin(&self, id: &PeerId) -> bool {
        self.roster.as_ref().is_some_and(|r| r.roster.admin == *id)
    }

    /// The members a message is sealed for and taken from: those the roster
    /// held names and the server lists a mailbox for. The roster alone says
    /// who is a member; the server's list can only take someone out.
    pub fn members(&self) -> Vec<PeerId> {
        self.roster.as_ref().map_or_else(Vec::new, |r| {
            r.roster
                .members
                .iter()
                .filter(|m| self.is_read_only() || self.mailboxes.contains_key(m))
                .cloned()
                .collect()
        })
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
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "a sealed roster is received in the fan-out step")
    )]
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
            .cloned()
            .collect();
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
            owed: self.owed.iter().map(PeerId::to_string).collect(),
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
            owed: s.owed.iter().map(peer).collect::<Result<_, _>>()?,
            handed,
            pending: Vec::new(),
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
        for slot in self.message_slots(gid) {
            self.store.delete(slot);
        }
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
        family.owed.insert(bo.clone());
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
        let direct = StoredMessage::of_body(
            "d1".into(),
            false,
            hqchat_protocol::body::Body::Text("just us".into()),
            12,
            None,
        )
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
    fn a_message_is_kept_only_where_its_kind_belongs() {
        let (core, _, store) = core();
        let ana = peer("a1");
        let before = store.list(String::new()).len();
        let direct = StoredMessage::of_body(
            "d".into(),
            false,
            hqchat_protocol::body::Body::Text("hi".into()),
            1,
            None,
        )
        .unwrap();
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
        let direct = StoredMessage::of_body(
            "d1".into(),
            false,
            hqchat_protocol::body::Body::Text("just us".into()),
            12,
            None,
        )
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
        assert_eq!(g.owed, BTreeSet::from([bo.clone(), cy.clone()]));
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
        assert_eq!(g.owed, BTreeSet::from([bo.clone(), cy.clone()]));
        assert!(g.asked.is_empty(), "the invitations went with the role");

        // Bo renames the group before Cy has the handover.
        let mut bos = g.clone();
        bos.seal_next(&bo, |r| r.name = "Lisbon".into()).unwrap();
        let v3 = bos.roster.clone().unwrap();
        g.take_roster(&me, &bo, v3.version, v3.roster, NOW).unwrap();
        assert_eq!(g.handed, handover, "Cy can only get it from this user");
        assert!(g.owed.contains(&cy));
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
}
