//! Groups against the server: creating one, invitations, what its admin
//! asks, and what the server's list can and cannot change.
//!
//! The roster the admin seals reaches a member on the session the two
//! share; what is written to a group is in `group_messages.rs`.

mod support;

use hqchat_engine::{Action, Effect, GroupView};
use support::groups::FakeGroup;
use support::{Client, FakeServer, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

/// Reads the directory again, as a nudge does.
fn sync(c: &mut Client) {
    c.start(c.now);
}

fn run(c: &mut Client, effects: Result<Vec<Effect>, hqchat_engine::CoreError>) {
    c.pump(effects.unwrap());
}

/// `a` creates a group and returns its id.
fn create(a: &mut Client, name: &str) -> String {
    let e = a.engine.create_group(name.into());
    run(a, e);
    a.engine.groups().last().unwrap().id.clone()
}

/// `admin` invites `friend`, who accepts.
fn join(admin: &mut Client, friend: &mut Client, gid: &str) {
    let e = admin.engine.invite_to_group(gid.into(), friend.id());
    run(admin, e);
    sync(friend);
    let e = friend.engine.accept_group(gid.into());
    run(friend, e);
    sync(admin);
    settle(&mut [admin, friend]);
}

fn group(c: &Client, gid: &str) -> GroupView {
    c.engine
        .groups()
        .into_iter()
        .find(|g| g.id == gid)
        .expect("the group is held")
}

fn member_ids(c: &Client, gid: &str) -> Vec<String> {
    let mut ids: Vec<String> = group(c, gid).members.into_iter().map(|m| m.id).collect();
    ids.sort();
    ids
}

fn sorted(mut ids: Vec<String>) -> Vec<String> {
    ids.sort();
    ids
}

fn mailbox(server: &Server, gid: &str, who: &Client) -> String {
    let id = server.borrow().groups[gid].mailbox_of(&who.id()).unwrap();
    format!("gm/{id}")
}

fn failed(c: &Client, action: Action, code: &str) -> bool {
    c.seen.iter().any(|e| {
        matches!(e, Effect::ActionFailed { action: a, code: k, .. } if *a == action && k == code)
    })
}

#[test]
fn creating_a_group_makes_its_creator_the_admin_and_only_member() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "Famille / Amis");

    let g = group(&a, &gid);
    assert_eq!(g.name.as_deref(), Some("Famille / Amis"));
    assert_eq!(g.admin, Some(a.id()));
    assert_eq!(member_ids(&a, &gid), vec![a.id()]);
    assert!(g.members[0].me && !g.members[0].friend);
    assert!(!g.left && !g.frozen && g.invited.is_empty());
    assert!(a.seen.contains(&Effect::GroupsChanged));
    assert!(a.seen.contains(&Effect::ActionDone {
        action: Action::GroupCreate
    }));
    assert!(
        server
            .borrow()
            .subscriptions(&a.id())
            .contains(&mailbox(&server, &gid, &a)),
        "the creator listens on their mailbox for the group"
    );

    let restarted =
        hqchat_engine::Engine::new(support::config("a"), a.vault.clone(), a.store.clone()).unwrap();
    restarted.unlock(support::NOW).unwrap();
    assert_eq!(restarted.groups(), vec![g]);
}

#[test]
fn a_name_unsafe_to_display_is_refused_before_the_server_is_asked() {
    let server = FakeServer::shared();
    let a = Client::signed_in(&server, "a");
    for name in ["evil\u{202e}txt", "bell\u{7}", &"x".repeat(65)] {
        assert!(a.engine.create_group(name.into()).is_err(), "{name:?}");
    }
    assert!(server.borrow().groups.is_empty());
    assert!(a.engine.groups().is_empty());
}

#[test]
fn an_invitation_reaches_a_friend_and_accepting_puts_them_in_the_next_roster() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");

    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut a);
    assert_eq!(
        group(&a, &gid)
            .invited
            .iter()
            .map(|i| i.id.clone())
            .collect::<Vec<_>>(),
        vec![b.id()],
        "the admin sees who has not answered"
    );
    assert_eq!(
        member_ids(&a, &gid),
        vec![a.id()],
        "invited is not a member"
    );

    settle(&mut [&mut a, &mut b]);
    let invites = b.engine.group_invites();
    assert_eq!(invites.len(), 1);
    assert_eq!(
        (invites[0].group.as_str(), &invites[0].from),
        (gid.as_str(), &a.id())
    );
    assert_eq!(invites[0].members, 1);
    assert!(b.seen.contains(&Effect::GroupInvitesChanged));
    assert!(
        b.engine.groups().is_empty(),
        "nothing is held before the answer"
    );

    let e = b.engine.accept_group(gid.clone());
    run(&mut b, e);
    settle(&mut [&mut a, &mut b]);

    assert!(b.engine.group_invites().is_empty());
    // Who is in it and what it is called come from the admin's roster,
    // sealed once the server lists the newcomer.
    sync(&mut a);
    settle(&mut [&mut a, &mut b]);
    let joined = group(&b, &gid);
    assert_eq!(joined.name.as_deref(), Some("trip"));
    assert_eq!(joined.admin, Some(a.id()));
    assert_eq!(member_ids(&b, &gid), sorted(vec![a.id(), b.id()]));
    assert!(
        server
            .borrow()
            .subscriptions(&b.id())
            .contains(&mailbox(&server, &gid, &b))
    );

    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id()]));
    let g = group(&a, &gid);
    assert!(g.invited.is_empty());
    let bo = g.members.iter().find(|m| m.id == b.id()).unwrap();
    assert!(bo.friend && !bo.me);
}

#[test]
fn only_the_admin_invites_and_only_a_friend_who_is_not_in_the_group() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut b, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);

    assert!(
        a.engine.invite_to_group(gid.clone(), c.id()).is_err(),
        "no friend of the admin"
    );
    assert!(
        a.engine.invite_to_group(gid.clone(), b.id()).is_err(),
        "already a member"
    );
    assert!(a.engine.invite_to_group(gid.clone(), a.id()).is_err());
    assert!(
        b.engine.invite_to_group(gid.clone(), c.id()).is_err(),
        "not the admin"
    );
    assert!(b.engine.remove_from_group(gid.clone(), a.id()).is_err());
    assert!(
        b.engine
            .rename_group(gid.clone(), "mine".into(), support::NOW)
            .is_err()
    );
    assert!(
        a.engine.remove_from_group(gid.clone(), c.id()).is_err(),
        "not a member"
    );
    assert!(a.engine.accept_group(gid.clone()).is_err(), "no invitation");
    assert!(a.engine.invite_to_group("zz".into(), b.id()).is_err());
    assert!(server.borrow().groups[&gid].invites.is_empty());
}

#[test]
fn a_member_the_server_lists_whom_the_admin_never_invited_is_not_added() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);

    // The server puts Cy in, a friend of the admin even, unasked.
    {
        let mut s = server.borrow_mut();
        let mailbox = s.topic_id();
        let g = s.groups.get_mut(&gid).unwrap();
        g.members.push((c.id(), mailbox));
        g.version += 1;
    }
    sync(&mut a);
    sync(&mut b);

    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id()]));
    assert!(group(&a, &gid).invited.is_empty());
}

#[test]
fn an_invitation_declined_cannot_be_turned_into_a_membership() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut a);
    sync(&mut b);

    let e = b.engine.decline_group(gid.clone());
    run(&mut b, e);
    assert!(b.engine.group_invites().is_empty());
    assert!(b.engine.groups().is_empty());
    settle(&mut [&mut a, &mut b]);
    sync(&mut a);
    assert!(group(&a, &gid).invited.is_empty());

    {
        let mut s = server.borrow_mut();
        let mailbox = s.topic_id();
        s.groups
            .get_mut(&gid)
            .unwrap()
            .members
            .push((b.id(), mailbox));
    }
    sync(&mut a);
    assert_eq!(member_ids(&a, &gid), vec![a.id()], "Bo said no");
}

#[test]
fn an_invitation_withdrawn_is_gone_on_both_sides() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut b);
    assert_eq!(b.engine.group_invites().len(), 1);

    let e = a.engine.cancel_group_invite(gid.clone(), b.id());
    run(&mut a, e);
    settle(&mut [&mut a, &mut b]);
    sync(&mut b);
    assert!(b.engine.group_invites().is_empty());
    assert!(group(&a, &gid).invited.is_empty());
    assert!(b.engine.accept_group(gid.clone()).is_err());
}

#[test]
fn an_invitation_from_someone_who_is_no_friend_is_not_shown() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let gid = create(&mut a, "trip");
    server
        .borrow_mut()
        .groups
        .get_mut(&gid)
        .unwrap()
        .invites
        .push((b.id(), a.id(), 1));
    sync(&mut b);
    assert!(b.engine.group_invites().is_empty());
    assert!(b.engine.accept_group(gid).is_err());
}

#[test]
fn removing_a_member_takes_them_out_and_moves_everyone_to_a_new_mailbox() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    join(&mut a, &mut c, &gid);
    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id(), c.id()]));
    let old = [
        mailbox(&server, &gid, &a),
        mailbox(&server, &gid, &b),
        mailbox(&server, &gid, &c),
    ];

    let e = a.engine.remove_from_group(gid.clone(), c.id());
    run(&mut a, e);
    settle(&mut [&mut a, &mut b, &mut c]);
    sync(&mut b);
    sync(&mut c);

    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id()]));
    assert!(a.seen.contains(&Effect::ActionDone {
        action: Action::GroupRemove
    }));
    assert!(
        group(&c, &gid).left,
        "the one removed keeps what was said, read-only"
    );
    let s = server.borrow();
    for (who, was) in [(&a, &old[0]), (&b, &old[1])] {
        let subs = s.subscriptions(&who.id());
        assert!(!subs.contains(was), "the mailbox Cy knew is left");
        assert!(subs.contains(&format!(
            "gm/{}",
            s.groups[&gid].mailbox_of(&who.id()).unwrap()
        )));
    }
    assert!(
        !s.subscriptions(&c.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );
}

#[test]
fn a_member_who_leaves_is_dropped_from_the_admins_roster() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);

    let e = b.engine.leave_group(gid.clone(), support::NOW);
    run(&mut b, e);
    settle(&mut [&mut a, &mut b]);

    assert!(group(&b, &gid).left, "what was said stays, read-only");
    assert!(b.seen.contains(&Effect::ActionDone {
        action: Action::GroupLeave
    }));
    assert_eq!(member_ids(&a, &gid), vec![a.id()]);

    // The roster itself dropped Bo: a server that lists him again does not
    // bring him back.
    {
        let mut s = server.borrow_mut();
        let mailbox = s.topic_id();
        let g = s.groups.get_mut(&gid).unwrap();
        g.members.push((b.id(), mailbox));
        g.version += 1;
    }
    sync(&mut a);
    assert_eq!(member_ids(&a, &gid), vec![a.id()]);
}

#[test]
fn an_admin_who_leaves_without_handing_over_leaves_the_group_with_no_admin() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    sync(&mut b);
    settle(&mut [&mut a, &mut b]);
    assert!(!group(&b, &gid).frozen);

    let e = a.engine.leave_group(gid.clone(), support::NOW);
    run(&mut a, e);
    settle(&mut [&mut a, &mut b]);
    assert!(!a.seen.iter().any(|e| matches!(
        e,
        Effect::ActionFailed {
            action: Action::GroupLeave,
            ..
        }
    )));
    assert!(group(&a, &gid).left, "kept on the device, read-only");
    assert_eq!(server.borrow().groups[&gid].admin, None);

    // The one who stays has a group nobody can change, and is not made its
    // admin.
    sync(&mut b);
    settle(&mut [&mut a, &mut b]);
    let g = group(&b, &gid);
    assert!(g.frozen && !g.left);
    assert_ne!(g.admin, Some(b.id()));
}

#[test]
fn the_admin_hands_the_group_over_before_leaving_it() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);

    let e = a.engine.hand_over_group(gid.clone(), b.id());
    run(&mut a, e);
    assert_eq!(group(&a, &gid).admin, Some(b.id()));
    assert_eq!(server.borrow().groups[&gid].admin, Some(b.id()));
    assert!(
        a.engine.invite_to_group(gid.clone(), b.id()).is_err(),
        "no longer the admin"
    );
    assert!(
        a.engine
            .rename_group(gid.clone(), "mine".into(), support::NOW)
            .is_err()
    );

    let e = a.engine.leave_group(gid.clone(), support::NOW);
    run(&mut a, e);
    let g = group(&a, &gid);
    assert!(g.left, "what was said stays on the device, read-only");
    assert_eq!(g.name.as_deref(), Some("trip"));
    assert!(
        !server
            .borrow()
            .subscriptions(&a.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );

    assert!(
        a.engine.leave_group(gid.clone(), support::NOW).is_err(),
        "already left"
    );
    let e = a.engine.forget_group(gid.clone());
    run(&mut a, e);
    assert!(a.engine.groups().is_empty());
}

#[test]
fn a_group_is_removed_from_the_device_only_once_left() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "solo");
    assert!(a.engine.forget_group(gid.clone()).is_err());
    let e = a.engine.leave_group(gid.clone(), support::NOW);
    run(&mut a, e);
    assert!(
        server.borrow().groups.is_empty(),
        "the last member out deletes it"
    );
    assert!(group(&a, &gid).left);
}

#[test]
fn the_admin_renames_the_group_without_asking_the_server() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "trip");
    let asked = server.borrow().log.len();
    let e = a
        .engine
        .rename_group(gid.clone(), "Lisbon".into(), support::NOW);
    run(&mut a, e);
    assert_eq!(group(&a, &gid).name.as_deref(), Some("Lisbon"));
    assert_eq!(server.borrow().log.len(), asked, "the server holds no name");
    assert!(
        a.engine
            .rename_group(gid.clone(), "bad\u{202e}".into(), support::NOW)
            .is_err()
    );
    assert_eq!(group(&a, &gid).name.as_deref(), Some("Lisbon"));
}

#[test]
fn a_request_made_on_an_old_view_is_refused_and_the_next_one_goes_through() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    server.borrow_mut().groups.get_mut(&gid).unwrap().version += 3;

    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    assert!(failed(&a, Action::GroupInvite, "STALE_VERSION"));
    assert!(server.borrow().groups[&gid].invites.is_empty());

    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    assert_eq!(server.borrow().groups[&gid].invites.len(), 1);
}

#[test]
fn someone_reached_only_through_a_group_is_pinned_and_is_no_friend() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    let key_of_c = format!("/peer/{}/key", c.id());
    let fetched = |server: &Server| {
        server
            .borrow()
            .log
            .iter()
            .filter(|(_, path)| *path == key_of_c)
            .count()
    };
    let before = fetched(&server);

    join(&mut a, &mut c, &gid);
    sync(&mut b);

    assert_eq!(fetched(&server), before + 1, "Bo pins Cy's identity once");
    sync(&mut b);
    assert_eq!(fetched(&server), before + 1);
    assert_eq!(
        b.engine.friends().len(),
        1,
        "sharing a group makes nobody a friend"
    );
    assert!(b.engine.history(c.id(), None, 10).unwrap().is_empty());
}

#[test]
fn a_group_the_list_drops_is_kept_read_only_and_returns_when_listed_again() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "trip");
    let kept: FakeGroup = server.borrow_mut().groups.remove(&gid).unwrap();
    sync(&mut a);
    let g = group(&a, &gid);
    assert!(g.left);
    assert_eq!(g.name.as_deref(), Some("trip"));
    assert!(
        !server
            .borrow()
            .subscriptions(&a.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );

    server.borrow_mut().groups.insert(gid.clone(), kept);
    sync(&mut a);
    assert!(!group(&a, &gid).left, "the roster still names this user");
    assert!(
        server
            .borrow()
            .subscriptions(&a.id())
            .contains(&mailbox(&server, &gid, &a))
    );
}

#[test]
fn a_group_whose_admin_deleted_their_account_is_frozen() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    assert!(!group(&b, &gid).frozen);

    let e = a.engine.delete_account();
    a.pump(e);
    sync(&mut b);
    assert!(group(&b, &gid).frozen);
    assert_eq!(server.borrow().groups[&gid].admin, None);
}

#[test]
fn a_group_created_whose_answer_never_came_is_given_back() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    {
        let mut s = server.borrow_mut();
        let (gid, mailbox) = (s.topic_id(), s.topic_id());
        s.groups.insert(
            gid,
            FakeGroup {
                admin: Some(a.id()),
                version: 1,
                members: vec![(a.id(), mailbox)],
                invites: Vec::new(),
            },
        );
    }
    sync(&mut a);
    assert!(a.engine.groups().is_empty());
    assert!(
        server.borrow().groups.is_empty(),
        "it only took one of the user's places"
    );
}

/// Starts a read of the directory and stops where the list of groups is
/// asked for: the server has answered, and the answer is on its way.
fn list_on_its_way(c: &mut Client) -> (support::OnItsWay, Vec<Effect>) {
    let mut reading = c.engine.start(
        c.now,
        hqchat_engine::NetworkInfo {
            key: "test".into(),
            expensive: false,
        },
    );
    // The block list, the invites, the friends: then the groups.
    for _ in 0..3 {
        c.pump_one_http(&mut reading);
    }
    let list = c.ask(&mut reading).expect("the groups are asked for");
    (list, reading)
}

#[test]
fn a_list_read_before_an_invitation_was_accepted_does_not_undo_it() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut b);

    let (list, reading) = list_on_its_way(&mut b);
    let e = b.engine.accept_group(gid.clone());
    run(&mut b, e);
    let late = b.hear(list);
    b.pump(late);
    b.pump(reading);

    assert!(!group(&b, &gid).left, "joined, and still held");
    assert!(server.borrow().groups[&gid].has(&b.id()));
    assert!(
        server
            .borrow()
            .subscriptions(&b.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );
}

#[test]
fn a_list_read_while_a_group_is_being_created_leaves_the_new_group_alone() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");

    // The server has made the group; its answer is on its way when a list
    // that names the group arrives.
    let mut creating = a.engine.create_group("trip".into()).unwrap();
    let created = a.ask(&mut creating).unwrap();
    sync(&mut a);
    assert_eq!(server.borrow().groups.len(), 1, "not given back");
    let made = a.hear(created);
    a.pump(made);
    a.pump(creating);

    let held = a.engine.groups();
    assert_eq!(held.len(), 1);
    assert!(!held[0].left && held[0].name.as_deref() == Some("trip"));
    assert!(server.borrow().groups.contains_key(&held[0].id));
}

#[test]
fn a_list_read_before_a_group_was_created_does_not_show_it_as_left() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");

    let (list, reading) = list_on_its_way(&mut a);
    let gid = create(&mut a, "trip");
    let late = a.hear(list);
    a.pump(late);
    a.pump(reading);

    assert!(!group(&a, &gid).left);
    assert!(
        server
            .borrow()
            .subscriptions(&a.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );
}

#[test]
fn a_group_whose_creation_failed_on_the_way_back_is_given_back_at_once() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");

    let mut creating = a.engine.create_group("trip".into()).unwrap();
    let mut created = a.ask(&mut creating).unwrap();
    // A list read meanwhile leaves the group alone: its answer is due.
    sync(&mut a);
    assert_eq!(server.borrow().groups.len(), 1);
    // The answer is lost: the request is reported as failed.
    created.status = 0;
    created.body = Vec::new();
    let failed = a.hear(created);
    a.pump(failed);

    assert!(a.engine.groups().is_empty());
    assert!(
        server.borrow().groups.is_empty(),
        "the list is read, and it is left"
    );
}

#[test]
fn a_list_read_before_a_group_was_left_does_not_bring_it_back() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    sync(&mut b);
    settle(&mut [&mut a, &mut b]);
    assert!(!group(&b, &gid).left);

    let (list, reading) = list_on_its_way(&mut b);
    let e = b.engine.leave_group(gid.clone(), support::NOW);
    run(&mut b, e);
    let late = b.hear(list);
    b.pump(late);
    b.pump(reading);

    assert!(group(&b, &gid).left);
    assert!(
        !server
            .borrow()
            .subscriptions(&b.id())
            .iter()
            .any(|t| t.starts_with("gm/"))
    );
}

#[test]
fn a_list_read_before_an_invitation_was_declined_does_not_show_it_again() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut b);
    assert_eq!(b.engine.group_invites().len(), 1);

    let (list, reading) = list_on_its_way(&mut b);
    let e = b.engine.decline_group(gid.clone());
    run(&mut b, e);
    let late = b.hear(list);
    b.pump(late);
    b.pump(reading);

    assert!(b.engine.group_invites().is_empty());
}

#[test]
fn what_is_written_at_once_is_refused_while_locked_and_nothing_is_half_done() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let gid = create(&mut a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(&mut a, e);
    sync(&mut b);

    a.engine.lock();
    b.engine.lock();
    assert!(
        a.engine
            .rename_group(gid.clone(), "Lisbon".into(), support::NOW)
            .is_err()
    );
    assert!(b.engine.accept_group(gid.clone()).is_err());
    assert_eq!(group(&a, &gid).name.as_deref(), Some("trip"));
    assert!(b.engine.groups().is_empty());
    assert_eq!(b.engine.group_invites().len(), 1, "still there to accept");

    b.engine.unlock(b.now).unwrap();
    let e = b.engine.accept_group(gid.clone());
    run(&mut b, e);
    assert_eq!(b.engine.groups().len(), 1);
}

/// How many frames the broker routed to `topic`.
fn routed_to(server: &Server, topic: &str) -> usize {
    let server = server.borrow();
    server
        .broker
        .routed
        .iter()
        .filter(|(t, _)| t == topic)
        .count()
}

/// Lets `ms` pass in steps short enough for the link to stay up.
fn pass(clients: &mut [&mut Client], ms: i64) {
    let end = clients[0].now + ms;
    while clients[0].now < end {
        let now = (clients[0].now + 5_000).min(end);
        for c in clients.iter_mut() {
            c.tick(now);
        }
        settle(clients);
    }
}

/// `a` and `b` are friends who wrote to each other, so a session stands and
/// a roster leaves the moment it is sealed. `a` invited `b` to a group, and
/// the server has taken `b`'s acceptance; its answer is returned, not yet
/// given to `b`, who therefore does not read their mailbox.
fn accepted_unanswered(
    server: &Server,
    a: &mut Client,
    b: &mut Client,
) -> (String, u64, u16, serde_json::Value) {
    Client::befriend(a, b);
    let e = a.engine.send_text(b.id(), "hello".into(), a.now);
    run(a, e);
    settle(&mut [a, b]);
    let gid = create(a, "trip");
    let e = a.engine.invite_to_group(gid.clone(), b.id());
    run(a, e);
    sync(b);

    let mut effects = b.engine.accept_group(gid.clone()).unwrap();
    let at = effects
        .iter()
        .position(|e| matches!(e, Effect::Http { path, .. } if path == "/groups/accept"))
        .expect("the acceptance is asked of the server");
    let Effect::Http {
        req,
        method,
        path,
        authorization,
        body,
    } = effects.remove(at)
    else {
        panic!("an Http effect stands at that place")
    };
    b.pump(effects);
    let (status, reply) = server
        .borrow_mut()
        .http(method, &path, &authorization, &body, b.now);
    (gid, req, status, reply)
}

/// The admin can learn of the newcomer before the newcomer has the server's
/// answer, and so before their mailbox has a reader: the roster sent then
/// reaches nobody, though the broker takes it. An early copy does.
#[test]
fn a_roster_sent_before_the_newcomer_reads_their_mailbox_still_reaches_them() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let (gid, req, status, reply) = accepted_unanswered(&server, &mut a, &mut b);
    let to_b = mailbox(&server, &gid, &b);

    // The admin reads the list first and sends the roster at once.
    sync(&mut a);
    settle(&mut [&mut a]);
    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id()]));
    assert!(
        !server.borrow().subscriptions(&b.id()).contains(&to_b),
        "nobody reads the mailbox yet"
    );
    assert_eq!(routed_to(&server, &to_b), 1);

    // The answer arrives: the newcomer reads their mailbox from here on.
    let now = b.now;
    let more = b
        .engine
        .on_http(req, status, reply.to_string().into_bytes(), now);
    b.pump(more);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(group(&b, &gid).name, None, "the first copy is lost");

    pass(&mut [&mut a, &mut b], 9_000);
    assert_eq!(routed_to(&server, &to_b), 1, "not before its time");
    pass(&mut [&mut a, &mut b], 1_000);
    assert_eq!(routed_to(&server, &to_b), 2);
    let joined = group(&b, &gid);
    assert_eq!(joined.name.as_deref(), Some("trip"));
    assert_eq!(member_ids(&b, &gid), sorted(vec![a.id(), b.id()]));

    // Confirmed: nothing more goes.
    pass(&mut [&mut a, &mut b], 700_000);
    assert_eq!(routed_to(&server, &to_b), 2);
}

/// A member who confirms nothing is sent three more copies, then one every
/// six hours: the broker's queue for someone away is not filled.
#[test]
fn a_roster_nobody_confirms_goes_three_more_times_and_then_waits() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let (gid, ..) = accepted_unanswered(&server, &mut a, &mut b);
    let to_b = mailbox(&server, &gid, &b);
    sync(&mut a);
    settle(&mut [&mut a]);
    assert_eq!(routed_to(&server, &to_b), 1);

    for (ms, copies) in [(10_000, 2), (60_000, 3), (600_000, 4), (3_600_000, 4)] {
        pass(&mut [&mut a], ms);
        assert_eq!(routed_to(&server, &to_b), copies, "after {ms} ms more");
    }
    pass(&mut [&mut a], 6 * 3_600_000);
    assert_eq!(routed_to(&server, &to_b), 5, "the long wait");
}

/// The usual order: the newcomer reads their mailbox before the admin
/// learns of them. One copy, confirmed, and no other.
#[test]
fn a_roster_confirmed_is_sent_once() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let (gid, req, status, reply) = accepted_unanswered(&server, &mut a, &mut b);
    let to_b = mailbox(&server, &gid, &b);
    let now = b.now;
    let more = b
        .engine
        .on_http(req, status, reply.to_string().into_bytes(), now);
    b.pump(more);
    sync(&mut a);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(group(&b, &gid).name.as_deref(), Some("trip"));
    assert_eq!(routed_to(&server, &to_b), 1);

    pass(&mut [&mut a, &mut b], 700_000);
    assert_eq!(routed_to(&server, &to_b), 1);
}
