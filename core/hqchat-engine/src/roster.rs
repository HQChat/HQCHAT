//! Groups against the server: its list, invitations, and what an admin asks.
//!
//! The server holds, per group, who is in it and each member's mailbox. That
//! list is for routing. What this client believes is the roster its admin
//! sealed ([`crate::group::Group::take_roster`]); the list is read here for:
//!
//! - the mailboxes, this user's own being the one topic subscribed per group;
//! - who is gone: a member the list drops gets nothing more, whatever the
//!   roster says, and a group that drops this user becomes read-only;
//! - as admin, who accepted: a friend this user invited and the list now
//!   names is put in the next roster. Anyone else the list names is not.
//!
//! A change of members is asked of the server first, which orders changes
//! and refuses a stale one, then sealed in a roster for the members. Sending
//! that roster to them is the fan-out's work; here it is recorded as owed.

use std::collections::{BTreeMap, BTreeSet};

use hqchat_protocol::PeerId;
use hqchat_protocol::group::{GroupId, Roster, roster_hash};
use hqchat_protocol::mqtt::QoS;
use hqchat_protocol::topics::{self, TopicId};
use serde_json::{Value, json};

use crate::core::Core;
use crate::effect::{Action, Effect, Method};
use crate::group::{CoMember, Group, HeldRoster, Invitee};
use crate::http::{Answer, Pending};
use crate::types::{CoreError, GroupInviteView, GroupInviteeView, GroupMemberView, GroupView};

/// The hash a version-1 roster carries as the one before it.
const NO_PREVIOUS: [u8; 32] = [0; 32];

/// A member, as the server lists them.
struct ListedMember {
    id: PeerId,
    username: Option<String>,
    mailbox: TopicId,
}

/// A row of `/groups`: a group the server says this user is in.
struct Listed {
    id: GroupId,
    version: u64,
    /// None once the admin's account is gone.
    admin: Option<PeerId>,
    members: Vec<ListedMember>,
    invited: Vec<Invitee>,
}

fn text(row: &Value, key: &str) -> Option<String> {
    row.get(key).and_then(Value::as_str).map(str::to_lowercase)
}

fn name_of(row: &Value) -> Option<String> {
    row.get("username")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
}

/// A group id as the server writes it: 64 hex characters.
pub(crate) fn group_id(hex: &str) -> Option<GroupId> {
    let bytes: [u8; 32] = hex::decode(hex.to_lowercase()).ok()?.try_into().ok()?;
    Some(GroupId::from_bytes(bytes))
}

impl Listed {
    /// None for a row that is not a group: a field missing or malformed.
    fn parse(row: &Value) -> Option<Listed> {
        let members = row
            .get("members")?
            .as_array()?
            .iter()
            .map(|m| {
                Some(ListedMember {
                    id: PeerId::parse(&text(m, "id")?).ok()?,
                    username: name_of(m),
                    mailbox: TopicId::parse(&text(m, "mailbox_id")?).ok()?,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        let invited = row
            .get("invited")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(|i| {
                        Some(Invitee {
                            id: PeerId::parse(&text(i, "id")?).ok()?,
                            username: name_of(i),
                            sent_at: i.get("sent_at").and_then(Value::as_i64).unwrap_or(0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Listed {
            id: group_id(&text(row, "id")?)?,
            version: row.get("version")?.as_u64()?,
            admin: match row.get("admin") {
                Some(Value::String(id)) => Some(PeerId::parse(&id.to_lowercase()).ok()?),
                _ => None,
            },
            members,
            invited,
        })
    }

    fn mailboxes(&self) -> BTreeMap<PeerId, TopicId> {
        self.members
            .iter()
            .map(|m| (m.id.clone(), m.mailbox.clone()))
            .collect()
    }
}

fn mailbox_filter(mailbox: &TopicId) -> (String, QoS) {
    (topics::mailbox_topic(mailbox), QoS::AtLeastOnce)
}

impl Core {
    /// This user's mailbox in each group they are in: one topic per group,
    /// where the other members publish what they seal for this user.
    pub(crate) fn group_filters(&self) -> Vec<(String, QoS)> {
        let Some(me) = self.me.as_ref() else {
            return Vec::new();
        };
        self.groups
            .values()
            .filter(|g| !g.is_read_only())
            .filter_map(|g| g.mailboxes.get(me))
            .map(mailbox_filter)
            .collect()
    }

    /// Reads the groups and the invitations to groups. A read still under
    /// way is overtaken: its answer is dropped.
    pub(crate) fn sync_groups(&mut self) {
        self.groups_read = self.groups_read.wrapping_add(1);
        let read = self.groups_read;
        self.request(Method::Get, "/groups", None, true, Pending::Groups { read });
    }

    /// Adopts the server's list of groups and invitations.
    pub fn on_groups(&mut self, a: &Answer, now: i64) {
        let (Some(rows), Some(me), true) = (
            a.body.get("groups").and_then(Value::as_array),
            self.me.clone(),
            a.ok(),
        ) else {
            return;
        };
        // A row that does not list this user is not a group of theirs.
        let listed: Vec<Listed> = rows
            .iter()
            .filter_map(Listed::parse)
            .filter(|l| l.members.iter().any(|m| m.id == me))
            .collect();
        let mut changed = false;
        let mut subscribe = Vec::new();
        let mut unsubscribe = Vec::new();
        let mut names: BTreeMap<PeerId, Option<String>> = BTreeMap::new();
        let mut orphans = Vec::new();

        for l in &listed {
            let Some(g) = self.groups.get_mut(&l.id) else {
                // A group this user created whose answer never arrived: it
                // has no name and nobody else in it. It only takes a place.
                // While a group is being created, its answer is still due.
                if l.members.len() == 1 && l.admin.as_ref() == Some(&me) && self.creating == 0 {
                    orphans.push(l.id);
                }
                continue;
            };
            let mut was = g.mailboxes.get(&me).cloned();
            if g.is_read_only() {
                // Listed again though the roster held still names this user:
                // the list that dropped the group was wrong.
                let named = g
                    .roster
                    .as_ref()
                    .is_some_and(|r| r.roster.members.contains(&me));
                if !named {
                    continue;
                }
                g.left_at = None;
                was = None;
                changed = true;
            }
            let mailboxes = l.mailboxes();
            if g.mailboxes != mailboxes {
                g.mailboxes = mailboxes;
                changed = true;
            }
            let is = g.mailboxes.get(&me).cloned();
            if was != is {
                unsubscribe.extend(was.as_ref().map(topics::mailbox_topic));
                subscribe.extend(is.as_ref().map(mailbox_filter));
            }
            let frozen = l.admin.is_none();
            if g.frozen != frozen || g.pending != l.invited {
                g.frozen = frozen;
                g.pending.clone_from(&l.invited);
                changed = true;
            }
            // An answer older than what an admin request already returned
            // changes nothing about who was asked.
            if l.version >= g.server_version {
                if g.server_version != l.version {
                    g.server_version = l.version;
                    changed = true;
                }
                changed |= as_admin(g, &me, l);
            }
            for m in &l.members {
                names.insert(m.id.clone(), m.username.clone());
            }
        }

        // What the list no longer names. A group never joined (no roster
        // came) goes whole; one with a history is kept, read-only.
        let live: BTreeSet<GroupId> = listed.iter().map(|l| l.id).collect();
        let gone: Vec<GroupId> = self
            .groups
            .values()
            .filter(|g| !g.is_read_only() && !live.contains(&g.id))
            .filter(|g| !self.joining.contains(&g.id))
            .map(|g| g.id)
            .collect();
        for id in gone {
            let joined = match self.groups.get_mut(&id) {
                Some(g) => {
                    unsubscribe.extend(g.mailboxes.get(&me).map(topics::mailbox_topic));
                    if g.roster.is_some() {
                        g.left_at = Some(now);
                    }
                    g.roster.is_some()
                }
                None => continue,
            };
            if !joined {
                self.forget_group(&id);
            }
            changed = true;
        }
        for id in orphans {
            self.request(
                Method::Post,
                "/groups/leave",
                Some(json!({ "group": id.to_string() })),
                true,
                Pending::GroupLeave { group: id },
            );
        }

        changed |= self.hold_members(&me, &names);
        self.adopt_group_invites(a);
        if changed {
            self.persist_state();
            self.emit(Effect::GroupsChanged);
            self.on_topics_changed(subscribe, unsubscribe);
        }
        self.fetch_missing_keys();
        // A roster sealed above goes to its members, and one that was never
        // confirmed goes again when it is due.
        self.flush_all(now);
    }

    /// Holds as a co-member everyone a group reaches who is neither this
    /// user nor a friend, under the name the server gives them, and forgets
    /// those no group reaches any more.
    fn hold_members(&mut self, me: &PeerId, names: &BTreeMap<PeerId, Option<String>>) -> bool {
        let mut changed = false;
        for (id, username) in names {
            if id == me || self.peers.contains_key(id) || !self.shares_group(id) {
                continue;
            }
            match self.members.get_mut(id) {
                Some(m) if m.username == *username => {}
                Some(m) => {
                    m.username.clone_from(username);
                    changed = true;
                }
                None => {
                    self.members.insert(
                        id.clone(),
                        CoMember {
                            id: id.clone(),
                            username: username.clone(),
                            pinned: None,
                            verified: false,
                        },
                    );
                    changed = true;
                }
            }
        }
        let before = self.members.len();
        self.drop_unshared_members();
        changed || self.members.len() != before
    }

    /// The invitations waiting for an answer. Only a friend's is shown: a
    /// first roster is taken from the friend who invited, and from nobody
    /// else.
    fn adopt_group_invites(&mut self, a: &Answer) {
        let Some(rows) = a.body.get("invites").and_then(Value::as_array) else {
            return;
        };
        let invites: Vec<GroupInviteView> = rows
            .iter()
            .filter_map(|r| {
                let group = group_id(&text(r, "group")?)?;
                let from = PeerId::parse(&text(r, "from")?).ok()?;
                let friend = self.peers.get(&from).filter(|p| !p.is_read_only())?;
                if self.groups.contains_key(&group) {
                    return None;
                }
                Some(GroupInviteView {
                    group: group.to_string(),
                    from: from.to_string(),
                    from_username: friend.username.clone(),
                    members: r
                        .get("members")
                        .and_then(Value::as_u64)
                        .and_then(|n| u32::try_from(n).ok())
                        .unwrap_or(0),
                    sent_at: r.get("sent_at").and_then(Value::as_i64).unwrap_or(0),
                })
            })
            .collect();
        if invites != self.group_invites {
            self.group_invites = invites;
            self.emit(Effect::GroupInvitesChanged);
        }
    }

    // ── What the user asks ─────────────────────────────────────────────────

    /// The group `gid` when this user is its admin and it can still change.
    fn administered(&self, gid: &GroupId) -> Result<&Group, CoreError> {
        let me = self.me.as_ref();
        self.groups
            .get(gid)
            .filter(|g| !g.is_read_only() && !g.frozen)
            .filter(|g| me.is_some_and(|me| g.is_admin(me)))
            .ok_or_else(|| CoreError::State("not a group this user is the admin of".into()))
    }

    /// Creates a group named `name`, with this user as its admin and only
    /// member. The name is checked before anything is asked of the server.
    pub fn create_group(&mut self, name: &str) -> Result<(), CoreError> {
        let me = self.me.clone().ok_or(CoreError::NoIdentity)?;
        first_roster(&me, name)?;
        self.creating = self.creating.saturating_add(1);
        self.request(
            Method::Post,
            "/groups/create",
            Some(json!({})),
            true,
            Pending::GroupCreate {
                name: name.to_owned(),
            },
        );
        Ok(())
    }

    pub fn on_group_created(&mut self, name: String, a: &Answer) {
        self.creating = self.creating.saturating_sub(1);
        let created = a
            .body
            .get("group")
            .filter(|_| a.ok())
            .and_then(Listed::parse)
            .zip(self.me.clone())
            .and_then(|(l, me)| Some((first_roster(&me, &name).ok()?, l, me)));
        let Some((roster, l, me)) = created else {
            self.fail(Action::GroupCreate, a);
            // The server may have made the group all the same: the list
            // says, and a group that only takes a place is given back.
            return self.sync_groups();
        };
        let mut group = Group::new(l.id);
        group.roster = Some(HeldRoster { version: 1, roster });
        group.mailboxes = l.mailboxes();
        group.server_version = l.version;
        let filters: Vec<_> = group
            .mailboxes
            .get(&me)
            .map(mailbox_filter)
            .into_iter()
            .collect();
        self.groups.insert(l.id, group);
        self.persist_state();
        self.emit(Effect::GroupsChanged);
        self.emit(Effect::ActionDone {
            action: Action::GroupCreate,
        });
        self.on_topics_changed(filters, Vec::new());
        // A list read before the group was made does not name it.
        self.sync_groups();
    }

    /// An admin's request about one person: inviting a friend, withdrawing
    /// an invitation, removing a member, or handing the group over to one.
    /// The server is asked first; the roster changes when it agrees.
    pub fn group_admin(
        &mut self,
        action: Action,
        gid: &GroupId,
        peer: &PeerId,
    ) -> Result<(), CoreError> {
        let g = self.administered(gid)?;
        let member = g.members().contains(peer);
        let (path, field, allowed) = match action {
            Action::GroupInvite => (
                "/groups/invite",
                "to",
                !member && self.peers.get(peer).is_some_and(|p| !p.is_read_only()),
            ),
            Action::GroupCancel => ("/groups/cancel", "to", !member),
            Action::GroupRemove => ("/groups/remove", "member", member),
            Action::GroupHandOver => ("/groups/handover", "to", member),
            _ => return Err(CoreError::State("not an admin's request".into())),
        };
        if !allowed || Some(peer) == self.me.as_ref() {
            return Err(CoreError::State(
                "an invitation goes to a friend who is not in the group; a removal or a handover names another member".into(),
            ));
        }
        let body = json!({ "group": gid.to_string(), "version": g.server_version, field: peer.to_string() });
        self.request(
            Method::Post,
            path,
            Some(body),
            true,
            Pending::GroupAdmin {
                action,
                group: *gid,
                peer: peer.clone(),
            },
        );
        Ok(())
    }

    pub fn on_group_admin(
        &mut self,
        action: Action,
        gid: &GroupId,
        peer: &PeerId,
        a: &Answer,
        now: i64,
    ) {
        if !a.ok() {
            self.fail(action, a);
            // The list moved on: read it, so the next try carries its version.
            if a.code() == "STALE_VERSION" {
                self.sync_groups();
            }
            return;
        }
        let me = self.me.clone();
        let (Some(g), Some(me)) = (self.groups.get_mut(gid), me) else {
            return;
        };
        if let Some(v) = a.body.get("version").and_then(Value::as_u64) {
            g.server_version = g.server_version.max(v);
        }
        let sealed = match action {
            Action::GroupInvite => {
                g.asked.entry(peer.clone()).or_insert(false);
                Ok(())
            }
            Action::GroupCancel => {
                g.asked.remove(peer);
                Ok(())
            }
            Action::GroupRemove => g.seal_next(&me, |r| r.members.retain(|m| m != peer)),
            Action::GroupHandOver => g.seal_next(&me, |r| r.admin = peer.clone()),
            _ => Ok(()),
        };
        if let Err(e) = sealed {
            self.emit(Effect::Dropped {
                reason: format!("group roster: {e:?}"),
            });
        }
        self.persist_state();
        self.emit(Effect::GroupsChanged);
        self.emit(Effect::ActionDone { action });
        // The roster just sealed goes to those it names.
        self.flush_group(gid, now);
        self.sync_groups();
    }

    /// Renames a group: the admin seals a roster with the new name and
    /// sends it to every member. The server holds no name and is not asked.
    pub fn rename_group(&mut self, gid: &GroupId, name: &str, now: i64) -> Result<(), CoreError> {
        self.unlocked()?;
        self.administered(gid)?;
        let me = self.me.clone().ok_or(CoreError::NoIdentity)?;
        if let Some(g) = self.groups.get_mut(gid) {
            g.seal_next(&me, |r| name.clone_into(&mut r.name))?;
        }
        self.save_state()?;
        self.emit(Effect::GroupsChanged);
        self.flush_group(gid, now);
        Ok(())
    }

    /// Accepts the invitation to `gid`. The friend who sent it is kept: the
    /// first roster is taken from them only.
    pub fn accept_group(&mut self, gid: &GroupId) -> Result<(), CoreError> {
        self.unlocked()?;
        let from = self
            .group_invites
            .iter()
            .find(|i| i.group == gid.to_string())
            .and_then(|i| PeerId::parse(&i.from).ok())
            .ok_or_else(|| CoreError::State("no invitation to this group".into()))?;
        // Held before the server is asked, so that an answer that never
        // arrives still leaves who invited.
        let mut group = Group::new(*gid);
        group.invited_by = Some(from.clone());
        self.groups.insert(*gid, group);
        self.joining.insert(*gid);
        self.save_state()?;
        self.request(
            Method::Post,
            "/groups/accept",
            Some(json!({ "group": gid.to_string() })),
            true,
            Pending::GroupAccept { group: *gid, from },
        );
        Ok(())
    }

    pub fn on_group_accepted(&mut self, gid: GroupId, from: PeerId, a: &Answer) {
        self.joining.remove(&gid);
        let joined = a
            .body
            .get("group")
            .filter(|_| a.ok())
            .and_then(Listed::parse)
            .filter(|l| l.id == gid)
            .zip(self.me.clone());
        let Some((l, me)) = joined else {
            // Not joined: nothing is kept of a group no roster came for.
            if self.groups.get(&gid).is_some_and(|g| g.roster.is_none()) {
                self.forget_group(&gid);
                self.persist_state();
            }
            self.fail(Action::GroupAccept, a);
            return self.sync_groups();
        };
        let g = self.groups.entry(gid).or_insert_with(|| Group::new(gid));
        g.invited_by.get_or_insert(from);
        g.mailboxes = l.mailboxes();
        g.server_version = l.version;
        g.frozen = l.admin.is_none();
        let filters: Vec<_> = g
            .mailboxes
            .get(&me)
            .map(mailbox_filter)
            .into_iter()
            .collect();
        self.group_invites.retain(|i| i.group != gid.to_string());
        self.persist_state();
        self.emit(Effect::GroupInvitesChanged);
        self.emit(Effect::GroupsChanged);
        self.emit(Effect::ActionDone {
            action: Action::GroupAccept,
        });
        self.on_topics_changed(filters, Vec::new());
        self.sync_groups();
    }

    /// Declines the invitation to `gid`.
    pub fn decline_group(&mut self, gid: &GroupId) {
        self.request(
            Method::Post,
            "/groups/decline",
            Some(json!({ "group": gid.to_string() })),
            true,
            Pending::GroupDecline { group: *gid },
        );
    }

    pub fn on_group_declined(&mut self, gid: &GroupId, a: &Answer) {
        if !a.ok() {
            return self.fail(Action::GroupDecline, a);
        }
        self.group_invites.retain(|i| i.group != gid.to_string());
        self.emit(Effect::GroupInvitesChanged);
        self.emit(Effect::ActionDone {
            action: Action::GroupDecline,
        });
        // A list read before the answer still names the invitation.
        self.sync_groups();
    }

    /// Leaves a group. An admin who leaves without handing the group over
    /// leaves it with no admin: it stays as it is for those who remain, and
    /// nobody is made its admin.
    pub fn leave_group(&mut self, gid: &GroupId, now: i64) -> Result<(), CoreError> {
        if self.groups.get(gid).is_none_or(Group::is_read_only) {
            return Err(CoreError::State("not a group this user is in".into()));
        }
        // The members hear it from this user first, while their mailboxes
        // are still the ones held here.
        if self.unlocked.is_some() && self.link_up() {
            self.say_leave(gid, now);
        }
        self.request(
            Method::Post,
            "/groups/leave",
            Some(json!({ "group": gid.to_string() })),
            true,
            Pending::GroupLeave { group: *gid },
        );
        Ok(())
    }

    pub fn on_group_left(&mut self, gid: &GroupId, a: &Answer, now: i64) {
        let Some(g) = self.groups.get_mut(gid) else {
            // A group that was never held here: nothing to show for it.
            return;
        };
        if !a.ok() {
            return self.fail(Action::GroupLeave, a);
        }
        let unsubscribe: Vec<String> = self
            .me
            .as_ref()
            .and_then(|me| g.mailboxes.get(me))
            .map(topics::mailbox_topic)
            .into_iter()
            .collect();
        // A group no roster came for has nothing to keep.
        let joined = g.roster.is_some();
        g.left_at = Some(now);
        if !joined {
            self.forget_group(gid);
        }
        self.drop_unshared_members();
        self.persist_state();
        self.emit(Effect::GroupsChanged);
        self.emit(Effect::ActionDone {
            action: Action::GroupLeave,
        });
        self.on_topics_changed(Vec::new(), unsubscribe);
        // A list read before the answer still names the group.
        self.sync_groups();
    }

    /// Removes from this device a group this user is no longer in.
    pub fn remove_group(&mut self, gid: &GroupId) -> Result<(), CoreError> {
        self.unlocked()?;
        self.groups
            .get(gid)
            .filter(|g| g.is_read_only())
            .ok_or_else(|| CoreError::State("leave the group before removing it".into()))?;
        self.forget_group(gid);
        self.save_state()?;
        self.emit(Effect::GroupsChanged);
        Ok(())
    }

    // ── What the UI reads ──────────────────────────────────────────────────

    pub fn group_views(&self) -> Vec<GroupView> {
        let me = self.me.as_ref();
        let member = |id: &PeerId| {
            let friend = self.peers.get(id);
            let known = self.members.get(id);
            GroupMemberView {
                id: id.to_string(),
                username: friend
                    .map(|p| p.username.clone())
                    .or_else(|| known.map(|m| m.username.clone()))
                    .flatten(),
                me: Some(id) == me,
                friend: friend.is_some_and(|p| !p.is_read_only()),
                verified: friend.map_or_else(|| known.is_some_and(|m| m.verified), |p| p.verified),
                blocked: self.blocked.contains(id)
                    || friend.is_some_and(|p| p.blocked_at.is_some()),
                media_allowed: self.allowed_kinds(id),
            }
        };
        self.groups
            .values()
            .map(|g| GroupView {
                id: g.id.to_string(),
                name: g.roster.as_ref().map(|r| r.roster.name.clone()),
                admin: g.roster.as_ref().map(|r| r.roster.admin.to_string()),
                members: g.members().iter().map(member).collect(),
                invited: g
                    .pending
                    .iter()
                    .filter(|_| me.is_some_and(|me| g.is_admin(me)))
                    .map(|i| GroupInviteeView {
                        id: i.id.to_string(),
                        username: i.username.clone(),
                        sent_at: i.sent_at,
                    })
                    .collect(),
                unread: g.unread.saturating_add(g.waiting),
                left: g.is_read_only(),
                frozen: g.frozen,
            })
            .collect()
    }
}

/// The roster of a group as it is created: its creator alone, as admin.
fn first_roster(me: &PeerId, name: &str) -> Result<Roster, CoreError> {
    let roster = Roster {
        admin: me.clone(),
        members: vec![me.clone()],
        name: name.to_owned(),
        prev_hash: NO_PREVIOUS,
    };
    roster_hash(&GroupId::from_bytes([0; 32]), 1, &roster)
        .map_err(|e| CoreError::State(format!("group name: {e:?}")))?;
    Ok(roster)
}

/// What the admin does with the server's list: whoever they invited and the
/// list now names joins the roster, and whoever the list dropped leaves it.
/// A member the list names whom this user did not invite is not added.
fn as_admin(g: &mut Group, me: &PeerId, l: &Listed) -> bool {
    if !g.is_admin(me) || g.frozen {
        return false;
    }
    let mut changed = false;
    for (id, listed) in &mut g.asked {
        if !*listed && l.invited.iter().any(|i| i.id == *id) {
            *listed = true;
            changed = true;
        }
    }
    let Some(held) = g.roster.as_ref() else {
        return changed;
    };
    let joined: Vec<PeerId> = g
        .asked
        .keys()
        .filter(|id| g.mailboxes.contains_key(id) && !held.roster.members.contains(id))
        .cloned()
        .collect();
    let gone: Vec<PeerId> = held
        .roster
        .members
        .iter()
        .filter(|m| !g.mailboxes.contains_key(m))
        .cloned()
        .collect();
    if (!joined.is_empty() || !gone.is_empty())
        && g.seal_next(me, |r| {
            r.members.retain(|m| !gone.contains(m));
            r.members.extend(joined.iter().cloned());
        })
        .is_ok()
    {
        changed = true;
    }
    // Answered: in the roster now, or listed once and no more (declined or
    // withdrawn).
    let before = g.asked.len();
    g.asked.retain(|id, listed| {
        !joined.contains(id) && (!*listed || l.invited.iter().any(|i| i.id == *id))
    });
    changed || g.asked.len() != before
}
