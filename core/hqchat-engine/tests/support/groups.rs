//! The fake server's groups: who is in each, and each member's mailbox. It
//! follows `services/server/src/server/db/groups.ts` where the engine can
//! tell the difference.

use hqchat_engine::Method;
use serde_json::{Value, json};

use super::{FakeServer, Reply, err};

pub const MEMBER_CAP: usize = 32;
pub const GROUP_CAP: usize = 50;

/// A group as the server holds it. Tests reach in to play a server that
/// lists what nobody asked for.
#[derive(Clone, Debug, Default)]
pub struct FakeGroup {
    /// None once the admin's account is gone.
    pub admin: Option<String>,
    pub version: u64,
    /// (member, mailbox id).
    pub members: Vec<(String, String)>,
    /// (to, from, sent at).
    pub invites: Vec<(String, String, i64)>,
}

impl FakeGroup {
    pub fn has(&self, id: &str) -> bool {
        self.members.iter().any(|(m, _)| m == id)
    }

    pub fn mailbox_of(&self, id: &str) -> Option<String> {
        self.members
            .iter()
            .find(|(m, _)| m == id)
            .map(|(_, mailbox)| mailbox.clone())
    }
}

impl FakeServer {
    /// Whether `a` and `b` are members of one group.
    pub fn share_group(&self, a: &str, b: &str) -> bool {
        self.groups.values().any(|g| g.has(a) && g.has(b))
    }

    fn group_row(&self, gid: &str, caller: &str) -> Value {
        let g = &self.groups[gid];
        let name = |id: &str| self.users.get(id).and_then(|u| u.username.clone());
        let members: Vec<Value> = g
            .members
            .iter()
            .map(|(id, mailbox)| json!({ "id": id, "username": name(id), "mailbox_id": mailbox }))
            .collect();
        let mut row =
            json!({ "id": gid, "version": g.version, "admin": g.admin, "members": members });
        if g.admin.as_deref() == Some(caller) {
            row["invited"] = g
                .invites
                .iter()
                .map(|(to, _, at)| json!({ "id": to, "username": name(to), "sent_at": at }))
                .collect();
        }
        row
    }

    fn nudge_all(&mut self, ids: &[String]) {
        for id in ids {
            self.nudge(id, "");
        }
    }

    fn member_ids(&self, gid: &str) -> Vec<String> {
        self.groups[gid]
            .members
            .iter()
            .map(|(m, _)| m.clone())
            .collect()
    }

    /// Takes `who` out of a group, as the server does for a removal, a
    /// leave and a deleted account: every mailbox left is replaced, and the
    /// last member out deletes the group. Returns who to nudge.
    pub fn depart(&mut self, gid: &str, who: &str) -> Vec<String> {
        let mut notify = self.member_ids(gid);
        let fresh: Vec<String> = notify.iter().map(|_| self.topic_id()).collect();
        let g = self.groups.get_mut(gid).unwrap();
        notify.extend(g.invites.iter().map(|(to, _, _)| to.clone()));
        g.members.retain(|(m, _)| m != who);
        for ((_, mailbox), new) in g.members.iter_mut().zip(fresh) {
            *mailbox = new;
        }
        g.version += 1;
        if g.admin.as_deref() == Some(who) {
            g.admin = None;
            g.invites.clear();
        }
        if g.members.is_empty() {
            self.groups.remove(gid);
        }
        notify
    }

    /// What deleting an account does to the groups it was in.
    pub fn leave_all_groups(&mut self, who: &str) {
        let mine: Vec<String> = self
            .groups
            .iter()
            .filter(|(_, g)| g.has(who))
            .map(|(id, _)| id.clone())
            .collect();
        for gid in mine {
            let notify = self.depart(&gid, who);
            self.nudge_all(&notify);
        }
        for g in self.groups.values_mut() {
            g.invites.retain(|(to, from, _)| to != who && from != who);
        }
    }

    /// Why an admin's request is refused before its subject is looked at.
    fn refuse_admin(&self, gid: &str, caller: &str, body: &Value) -> Option<Reply> {
        let Some(g) = self.groups.get(gid).filter(|g| g.has(caller)) else {
            return Some(err(404, "NOT_FOUND"));
        };
        match &g.admin {
            None => Some(err(409, "GROUP_FROZEN")),
            Some(admin) if admin != caller => Some(err(403, "NOT_ADMIN")),
            Some(_) if body["version"].as_u64() != Some(g.version) => Some((
                409,
                json!({ "error": "STALE_VERSION", "version": g.version }),
            )),
            Some(_) => None,
        }
    }

    pub fn groups_http(
        &mut self,
        method: Method,
        path: &str,
        authorization: &Option<String>,
        body: &Value,
    ) -> Reply {
        let Some(id) = self.session(authorization) else {
            return err(401, "");
        };
        let gid = body["group"].as_str().unwrap_or_default().to_owned();
        let subject = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
        match (method, path) {
            (Method::Get, "/groups") => {
                let rows: Vec<Value> = self
                    .groups
                    .iter()
                    .filter(|(_, g)| g.has(&id))
                    .map(|(gid, _)| self.group_row(gid, &id))
                    .collect();
                let invites: Vec<Value> = self
                    .groups
                    .iter()
                    .flat_map(|(gid, g)| {
                        g.invites
                            .iter()
                            .filter(|(to, _, _)| *to == id)
                            .map(move |(_, from, at)| {
                                json!({ "group": gid, "from": from, "members": g.members.len(), "sent_at": at })
                            })
                    })
                    .collect();
                (200, json!({ "groups": rows, "invites": invites }))
            }
            (Method::Post, "/groups/create") => {
                if self.groups.values().filter(|g| g.has(&id)).count() >= GROUP_CAP {
                    return (409, json!({ "error": "GROUP_LIMIT", "limit": GROUP_CAP }));
                }
                let (gid, mailbox) = (self.topic_id(), self.topic_id());
                self.groups.insert(
                    gid.clone(),
                    FakeGroup {
                        admin: Some(id.clone()),
                        version: 1,
                        members: vec![(id.clone(), mailbox)],
                        invites: Vec::new(),
                    },
                );
                self.nudge(&id, "");
                (
                    200,
                    json!({ "ok": true, "group": self.group_row(&gid, &id) }),
                )
            }
            (Method::Post, "/groups/invite") => {
                if let Some(refused) = self.refuse_admin(&gid, &id, body) {
                    return refused;
                }
                let to = subject("to");
                if !self.friendships.contains_key(&Self::pair(&id, &to)) {
                    return err(403, "NOT_FRIENDS");
                }
                let now = self.now_sec * 1000;
                let g = self.groups.get_mut(&gid).unwrap();
                if g.has(&to) {
                    return err(409, "ALREADY_MEMBER");
                }
                if !g.invites.iter().any(|(t, _, _)| *t == to) {
                    if g.members.len() + g.invites.len() >= MEMBER_CAP {
                        return (409, json!({ "error": "GROUP_FULL", "limit": MEMBER_CAP }));
                    }
                    g.invites.push((to.clone(), id.clone(), now));
                }
                let version = g.version;
                self.nudge(&to, &id);
                (200, json!({ "ok": true, "version": version }))
            }
            (Method::Post, "/groups/accept") => {
                let mailbox = self.topic_id();
                let Some(g) = self.groups.get_mut(&gid) else {
                    return err(404, "NOT_FOUND");
                };
                let Some(at) = g.invites.iter().position(|(to, _, _)| *to == id) else {
                    return err(404, "NOT_FOUND");
                };
                g.invites.remove(at);
                g.members.push((id.clone(), mailbox));
                g.version += 1;
                let notify = self.member_ids(&gid);
                self.nudge_all(&notify);
                (
                    200,
                    json!({ "ok": true, "group": self.group_row(&gid, &id) }),
                )
            }
            (Method::Post, "/groups/decline") => {
                let Some(g) = self.groups.get_mut(&gid) else {
                    return err(404, "NOT_FOUND");
                };
                let before = g.invites.len();
                g.invites.retain(|(to, _, _)| *to != id);
                if g.invites.len() == before {
                    return err(404, "NOT_FOUND");
                }
                let admin = g.admin.clone().unwrap_or_default();
                self.nudge(&admin, &id);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/groups/cancel") => {
                if let Some(refused) = self.refuse_admin(&gid, &id, body) {
                    return refused;
                }
                let to = subject("to");
                let g = self.groups.get_mut(&gid).unwrap();
                g.invites.retain(|(t, _, _)| *t != to);
                let version = g.version;
                self.nudge(&to, &id);
                (200, json!({ "ok": true, "version": version }))
            }
            (Method::Post, "/groups/remove") => {
                if let Some(refused) = self.refuse_admin(&gid, &id, body) {
                    return refused;
                }
                let member = subject("member");
                if member == id {
                    return err(400, "SELF_REMOVE");
                }
                if !self.groups[&gid].has(&member) {
                    return err(404, "NOT_FOUND");
                }
                let notify = self.depart(&gid, &member);
                self.nudge_all(&notify);
                (
                    200,
                    json!({ "ok": true, "version": self.groups[&gid].version }),
                )
            }
            (Method::Post, "/groups/leave") => {
                let Some(g) = self.groups.get(&gid).filter(|g| g.has(&id)) else {
                    return err(404, "NOT_FOUND");
                };
                if g.admin.as_deref() == Some(id.as_str()) && g.members.len() > 1 {
                    return err(409, "ADMIN_MUST_HAND_OVER");
                }
                let notify = self.depart(&gid, &id);
                self.nudge_all(&notify);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/groups/handover") => {
                if let Some(refused) = self.refuse_admin(&gid, &id, body) {
                    return refused;
                }
                let to = subject("to");
                if to == id {
                    return err(400, "SELF_HANDOVER");
                }
                let g = self.groups.get_mut(&gid).unwrap();
                if !g.has(&to) {
                    return err(404, "NOT_FOUND");
                }
                g.admin = Some(to);
                g.version += 1;
                // The invitations the former admin sent are withdrawn.
                let mut notify: Vec<String> = g.invites.drain(..).map(|(t, _, _)| t).collect();
                let version = g.version;
                notify.extend(self.member_ids(&gid));
                self.nudge_all(&notify);
                (200, json!({ "ok": true, "version": version }))
            }
            _ => err(404, "NOT_FOUND"),
        }
    }
}
