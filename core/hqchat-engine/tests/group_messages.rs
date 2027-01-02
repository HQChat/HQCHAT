//! Writing to a group: one message, sealed once per member on the session
//! the two share, through a fake broker.
//!
//! The clock of these tests stands still unless a test moves it, and the
//! pace allows thirty copies a second: a test that sends more moves it.

mod support;

use hqchat_engine::{Action, Delivery, Effect, GroupView, MediaKind, Message, ReportInput};
use support::{Client, FakeServer, NOW, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

const SECOND: i64 = 1000;
const SIX_HOURS: i64 = 6 * 60 * 60 * 1000;

fn sync(c: &mut Client) {
    c.start(c.now);
}

fn run(c: &mut Client, effects: Result<Vec<Effect>, hqchat_engine::CoreError>) {
    c.pump(effects.unwrap());
}

fn create(a: &mut Client, name: &str) -> String {
    let e = a.engine.create_group(name.into());
    run(a, e);
    a.engine.groups().last().unwrap().id.clone()
}

/// `admin` invites `friend`, who accepts; the roster that names them goes
/// out when the admin next reads the server's list.
fn join(admin: &mut Client, friend: &mut Client, gid: &str) {
    let e = admin.engine.invite_to_group(gid.into(), friend.id());
    run(admin, e);
    sync(friend);
    let e = friend.engine.accept_group(gid.into());
    run(friend, e);
    sync(admin);
    settle(&mut [admin, friend]);
}

/// Ana's group with Bo and Cy, who are each her friend and not each other's.
fn trio() -> (Server, Client, Client, Client, String) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    join(&mut a, &mut c, &gid);
    everyone(&mut [&mut a, &mut b, &mut c]);
    (server, a, b, c, gid)
}

/// Everyone reads the server's list and takes what waits for them.
fn everyone(clients: &mut [&mut Client]) {
    for c in clients.iter_mut() {
        sync(c);
    }
    settle(clients);
}

fn say(c: &mut Client, gid: &str, text: &str) -> String {
    let e = c
        .engine
        .send_group_text(gid.into(), text.into(), c.now)
        .unwrap();
    let msg_id = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.msg_id.clone()),
            _ => None,
        })
        .unwrap();
    c.pump(e);
    msg_id
}

fn history(c: &Client, gid: &str) -> Vec<Message> {
    c.engine.group_history(gid.into(), None, 200).unwrap()
}

/// What `c` holds of the group: who wrote, and what.
fn heard(c: &Client, gid: &str) -> Vec<(String, String)> {
    history(c, gid)
        .into_iter()
        .map(|m| (m.peer, m.text))
        .collect()
}

fn message(c: &Client, gid: &str, msg_id: &str) -> Message {
    history(c, gid)
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .expect("the message is kept")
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

fn conn_of(c: &Client) -> u64 {
    c.seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Open { conn, .. } => Some(*conn),
            _ => None,
        })
        .unwrap()
}

/// Takes `c` offline as a closed app does.
fn go_offline(server: &Server, c: &mut Client) {
    let conn = conn_of(c);
    server.borrow_mut().mqtt_closed(&c.profile, conn);
    let e = c.engine.on_closed(
        conn,
        hqchat_engine::CloseReason::Failed("offline".into()),
        c.now,
    );
    c.pump(e);
}

/// Back a few seconds later: the link is opened again once its wait is over.
fn come_back(c: &mut Client) {
    c.now += 3 * SECOND;
    c.tick(c.now);
}

fn mailbox(server: &Server, gid: &str, who: &Client) -> String {
    let id = server.borrow().groups[gid].mailbox_of(&who.id()).unwrap();
    format!("gm/{id}")
}

#[test]
fn a_message_to_a_group_reaches_every_member_and_is_kept_once() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    for x in [&a, &b, &c] {
        assert_eq!(group(x, &gid).name.as_deref(), Some("trip"));
        assert_eq!(member_ids(x, &gid), sorted(vec![a.id(), b.id(), c.id()]));
    }

    let id = say(&mut a, &gid, "who is in?");
    settle(&mut [&mut a, &mut b, &mut c]);

    for x in [&a, &b, &c] {
        assert_eq!(
            heard(x, &gid),
            vec![(a.id(), "who is in?".to_string())],
            "kept under the group, with its writer"
        );
    }
    assert!(
        b.engine.history(a.id(), None, 10).unwrap().is_empty(),
        "and not in the conversation with its writer"
    );
    let sent = message(&a, &gid, &id);
    assert!(sent.outgoing);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (2, 2));
    let got = message(&b, &gid, &id);
    assert!(!got.outgoing && got.group.as_deref() == Some(gid.as_str()));
    assert_eq!(group(&b, &gid).unread, 1);
    assert!(b.seen.contains(&Effect::NotifyGroup { group: gid.clone() }));

    let e = b.engine.mark_group_read(gid.clone());
    run(&mut b, e);
    assert_eq!(group(&b, &gid).unread, 0);
}

#[test]
fn members_who_are_not_friends_write_to_each_other_and_stay_strangers() {
    let (server, mut a, mut b, mut c, gid) = trio();

    say(&mut b, &gid, "hi, I am Bo");
    settle(&mut [&mut a, &mut b, &mut c]);
    say(&mut c, &gid, "and I am Cy");
    settle(&mut [&mut a, &mut b, &mut c]);

    let all = vec![
        (b.id(), "hi, I am Bo".to_string()),
        (c.id(), "and I am Cy".to_string()),
    ];
    for x in [&a, &b, &c] {
        assert_eq!(heard(x, &gid), all);
    }
    // No friendship came of it, and no conversation.
    assert!(c.engine.friends().iter().all(|f| f.id != b.id()));
    assert!(b.engine.send_text(c.id(), "psst".into(), NOW).is_err());
    assert!(c.engine.history(b.id(), None, 10).unwrap().is_empty());
    let bo = group(&c, &gid)
        .members
        .into_iter()
        .find(|m| m.id == b.id())
        .unwrap();
    assert!(!bo.friend && !bo.me);
    // What they wrote went to each other's mailbox for the group, never to
    // a conversation topic: they have none.
    assert!(server.borrow().friends_of(&b.id()).len() == 1);
}

#[test]
fn members_who_are_not_friends_compare_safety_numbers_and_show_what_they_may_send() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    say(&mut b, &gid, "hi, I am Bo");
    settle(&mut [&mut a, &mut b, &mut c]);
    say(&mut c, &gid, "and I am Cy");
    settle(&mut [&mut a, &mut b, &mut c]);
    let bo_id = b.id();
    let bo = |c: &Client| {
        group(c, &gid)
            .members
            .into_iter()
            .find(|m| m.id == bo_id)
            .unwrap()
    };

    // One number on both sides, though the two are not friends.
    let number = c.engine.fingerprint(b.id());
    assert!(number.is_some(), "a member's key is pinned once they wrote");
    assert_eq!(number, b.engine.fingerprint(c.id()));
    assert!(!bo(&c).verified);

    let e = c.engine.set_verified(b.id(), true);
    run(&mut c, e);
    assert!(bo(&c).verified && !bo(&c).friend);
    assert!(
        c.engine.friends().iter().all(|f| f.id != bo_id),
        "comparing numbers makes no friendship"
    );
    let e = c.engine.set_verified(b.id(), false);
    run(&mut c, e);
    assert!(!bo(&c).verified);

    // What they may send shows on the member, as it does on a friend.
    assert!(bo(&c).media_allowed.is_empty());
    let e = c
        .engine
        .set_media_allowed(b.id(), MediaKind::Image, true, c.now);
    run(&mut c, e);
    assert_eq!(bo(&c).media_allowed, vec![MediaKind::Image]);

    // Someone in no group of this user's is still refused.
    assert!(c.engine.fingerprint("ab".repeat(32)).is_none());
    assert!(c.engine.set_verified("ab".repeat(32), true).is_err());
}

#[test]
fn someone_who_joins_later_gets_the_roster_and_nothing_written_before() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    say(&mut a, &gid, "before Cy");
    settle(&mut [&mut a, &mut b]);

    join(&mut a, &mut c, &gid);
    everyone(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(group(&c, &gid).name.as_deref(), Some("trip"));
    assert_eq!(group(&c, &gid).admin, Some(a.id()));
    assert_eq!(member_ids(&c, &gid), sorted(vec![a.id(), b.id(), c.id()]));
    assert_eq!(
        member_ids(&b, &gid),
        sorted(vec![a.id(), b.id(), c.id()]),
        "the members already there are told too"
    );

    say(&mut b, &gid, "welcome");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(heard(&c, &gid), vec![(b.id(), "welcome".to_string())]);
    assert_eq!(heard(&a, &gid).len(), 2);
}

#[test]
fn a_member_who_was_removed_is_sealed_nothing_more() {
    let (server, mut a, mut b, mut c, gid) = trio();
    say(&mut b, &gid, "all three");
    settle(&mut [&mut a, &mut b, &mut c]);
    let old_mailbox = mailbox(&server, &gid, &b);

    let e = a.engine.remove_from_group(gid.clone(), c.id());
    run(&mut a, e);
    everyone(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(member_ids(&b, &gid), sorted(vec![a.id(), b.id()]));
    assert!(
        group(&c, &gid).left,
        "the one removed keeps a read-only copy"
    );
    assert_ne!(
        mailbox(&server, &gid, &b),
        old_mailbox,
        "and no longer knows where the others listen"
    );

    say(&mut b, &gid, "just us two");
    say(&mut a, &gid, "yes");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(heard(&c, &gid), vec![(b.id(), "all three".to_string())]);
    assert_eq!(heard(&a, &gid).len(), 3);
    let last = history(&b, &gid).into_iter().nth(1).unwrap();
    assert_eq!(
        (last.delivered, last.recipients),
        (1, 1),
        "sealed for the admin alone"
    );
    assert!(
        c.engine
            .send_group_text(gid.clone(), "wait".into(), NOW)
            .is_err(),
        "and the one removed cannot write"
    );
}

#[test]
fn a_member_who_leaves_tells_the_others_and_gets_nothing_more() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    // Everyone has written, so every pair has a session to say it on.
    for x in [&mut a, &mut b, &mut c] {
        let e = x
            .engine
            .send_group_text(gid.clone(), "hello".into(), NOW)
            .unwrap();
        x.pump(e);
    }
    settle(&mut [&mut a, &mut b, &mut c]);

    let e = c.engine.leave_group(gid.clone(), NOW);
    run(&mut c, e);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(group(&c, &gid).left);
    assert_eq!(member_ids(&a, &gid), sorted(vec![a.id(), b.id()]));
    assert_eq!(member_ids(&b, &gid), sorted(vec![a.id(), b.id()]));

    say(&mut b, &gid, "Cy left");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(heard(&c, &gid).len(), 3);
    assert_eq!(heard(&a, &gid).len(), 4);
}

#[test]
fn what_is_written_while_a_member_is_away_from_a_replaced_mailbox_is_counted_as_missed() {
    let (server, mut a, mut b, mut c, gid) = trio();
    for x in [&mut a, &mut b, &mut c] {
        let e = x
            .engine
            .send_group_text(gid.clone(), "hello".into(), NOW)
            .unwrap();
        x.pump(e);
    }
    settle(&mut [&mut a, &mut b, &mut c]);

    // Bo is away when Cy leaves: every mailbox is replaced, and Bo's app
    // has not read the new list, so nobody reads Bo's new mailbox yet. The
    // broker keeps nothing for a topic nobody reads.
    go_offline(&server, &mut b);
    let before = mailbox(&server, &gid, &b);
    let e = c.engine.leave_group(gid.clone(), NOW);
    run(&mut c, e);
    settle(&mut [&mut a, &mut c]);
    assert_ne!(mailbox(&server, &gid, &b), before);
    say(&mut a, &gid, "while Bo was away");
    settle(&mut [&mut a, &mut c]);

    come_back(&mut b);
    sync(&mut b);
    settle(&mut [&mut a, &mut b, &mut c]);
    say(&mut a, &gid, "Bo is back");
    settle(&mut [&mut a, &mut b, &mut c]);
    let last = history(&b, &gid).pop().unwrap();
    assert_eq!((last.text.as_str(), last.missed), ("Bo is back", 1));
}

#[test]
fn a_handover_reaches_every_member_and_the_new_admin_is_heard_after_it() {
    let (_server, mut a, mut b, mut c, gid) = trio();

    let e = a.engine.hand_over_group(gid.clone(), b.id());
    run(&mut a, e);
    everyone(&mut [&mut a, &mut b, &mut c]);
    for x in [&a, &b, &c] {
        assert_eq!(group(x, &gid).admin, Some(b.id()));
    }

    let e = b.engine.rename_group(gid.clone(), "Lisbon".into(), NOW);
    run(&mut b, e);
    settle(&mut [&mut a, &mut b, &mut c]);
    for x in [&a, &b, &c] {
        assert_eq!(group(x, &gid).name.as_deref(), Some("Lisbon"));
    }
    assert!(
        a.engine
            .rename_group(gid.clone(), "mine again".into(), NOW)
            .is_err()
    );
}

#[test]
fn each_members_receipt_counts_and_the_status_is_one() {
    let (server, mut a, mut b, mut c, gid) = trio();
    go_offline(&server, &mut c);

    let id = say(&mut a, &gid, "anyone?");
    settle(&mut [&mut a, &mut b]);
    let sent = message(&a, &gid, &id);
    assert_eq!(sent.delivery, Some(Delivery::Sent));
    assert_eq!((sent.delivered, sent.recipients), (1, 2));
    assert!(a.seen.contains(&Effect::MessageReceipts {
        msg_id: id.clone(),
        delivered: 1,
        of: 2
    }));

    come_back(&mut c);
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&a, &gid, &id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (2, 2));
    assert!(a.seen.contains(&Effect::MessageStatus {
        msg_id: id,
        status: Delivery::Delivered
    }));
    assert_eq!(heard(&c, &gid), vec![(a.id(), "anyone?".to_string())]);
}

#[test]
fn two_members_who_write_at_once_both_get_through() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    // Bo and Cy have no session yet: each starts one with the other at the
    // same moment, and one of the two gives way.
    let from_b = b
        .engine
        .send_group_text(gid.clone(), "me first".into(), NOW)
        .unwrap();
    let from_c = c
        .engine
        .send_group_text(gid.clone(), "no, me".into(), NOW)
        .unwrap();
    b.pump(from_b);
    c.pump(from_c);
    settle(&mut [&mut a, &mut b, &mut c]);
    // What an unanswered start carried goes again once it is due.
    for x in [&mut a, &mut b, &mut c] {
        x.tick(NOW + 60 * SECOND);
    }
    settle(&mut [&mut a, &mut b, &mut c]);

    for x in [&a, &b, &c] {
        assert_eq!(
            sorted(heard(x, &gid).into_iter().map(|(_, t)| t).collect()),
            vec!["me first".to_string(), "no, me".to_string()],
            "{}",
            x.profile
        );
    }
    say(&mut b, &gid, "settled");
    let id = say(&mut c, &gid, "agreed");
    settle(&mut [&mut a, &mut b, &mut c]);
    for x in [&a, &b, &c] {
        assert_eq!(heard(x, &gid).len(), 4);
    }
    let last = message(&c, &gid, &id);
    assert_eq!((last.delivered, last.recipients), (2, 2));
}

#[test]
fn a_message_the_broker_lost_is_counted_as_missed() {
    let (server, mut a, mut b, mut c, gid) = trio();
    say(&mut a, &gid, "zero");
    settle(&mut [&mut a, &mut b, &mut c]);
    go_offline(&server, &mut c);
    for text in ["one", "two", "three", "four"] {
        say(&mut a, &gid, text);
        settle(&mut [&mut a, &mut b]);
    }
    // The queue the broker holds for Cy overflows: two of them are lost.
    let topic = mailbox(&server, &gid, &c);
    server.borrow_mut().edit_queue(&c.id(), |queue| {
        let mine: Vec<usize> = queue
            .iter()
            .enumerate()
            .filter(|(_, (t, _))| *t == topic)
            .map(|(i, _)| i)
            .collect();
        assert_eq!(mine.len(), 4);
        queue.remove(mine[2]);
        queue.remove(mine[1]);
    });

    come_back(&mut c);
    settle(&mut [&mut a, &mut b, &mut c]);
    let got: Vec<(String, u32)> = history(&c, &gid)
        .into_iter()
        .map(|m| (m.text, m.missed))
        .collect();
    assert_eq!(
        got,
        vec![
            ("zero".to_string(), 0),
            ("one".to_string(), 0),
            ("four".to_string(), 2)
        ]
    );
}

#[test]
fn someone_blocked_is_sealed_nothing_and_is_not_heard() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    let e = a.engine.block(b.id());
    a.pump(e);
    everyone(&mut [&mut a, &mut b, &mut c]);

    let id = say(&mut a, &gid, "not for Bo");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(heard(&c, &gid), vec![(a.id(), "not for Bo".to_string())]);
    assert!(heard(&b, &gid).is_empty());
    let sent = message(&a, &gid, &id);
    assert_eq!((sent.delivered, sent.recipients), (1, 1));

    say(&mut b, &gid, "Ana?");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(heard(&c, &gid).len(), 2, "Cy did not block anyone");
    assert_eq!(heard(&a, &gid).len(), 1);
}

fn blocked_in(c: &Client, gid: &str, who: &Client) -> bool {
    group(c, gid)
        .members
        .iter()
        .find(|m| m.id == who.id())
        .expect("a member")
        .blocked
}

#[test]
fn a_member_who_is_not_a_friend_is_blocked_and_unblocked() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    say(&mut c, &gid, "hello");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(!blocked_in(&b, &gid, &c));
    let e = b.engine.block(c.id());
    b.pump(e);
    everyone(&mut [&mut a, &mut b, &mut c]);
    assert!(blocked_in(&b, &gid, &c));
    assert!(!blocked_in(&a, &gid, &c), "a block is its user's own");
    assert!(!blocked_in(&c, &gid, &b), "and is not told to the other");

    let id = say(&mut b, &gid, "not for Cy");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(heard(&a, &gid).contains(&(b.id(), "not for Cy".to_string())));
    assert!(!heard(&c, &gid).contains(&(b.id(), "not for Cy".to_string())));
    let sent = message(&b, &gid, &id);
    assert_eq!((sent.delivered, sent.recipients), (1, 1));

    let unheard = say(&mut c, &gid, "Bo?");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(
        heard(&a, &gid).contains(&(c.id(), "Bo?".to_string())),
        "Ana blocked nobody"
    );
    assert!(!heard(&b, &gid).contains(&(c.id(), "Bo?".to_string())));
    let copy = message(&c, &gid, &unheard);
    assert_eq!(
        (copy.delivered, copy.recipients),
        (1, 2),
        "Bo confirms nothing"
    );

    // Shut out at the next launch too, before the server's list is read again.
    let again =
        hqchat_engine::Engine::new(support::config("b"), b.vault.clone(), b.store.clone()).unwrap();
    again.unlock(NOW).unwrap();
    let kept = again.groups().into_iter().find(|g| g.id == gid).unwrap();
    assert!(
        kept.members
            .iter()
            .find(|m| m.id == c.id())
            .unwrap()
            .blocked
    );

    let e = b.engine.unblock(c.id());
    b.pump(e);
    everyone(&mut [&mut a, &mut b, &mut c]);
    assert!(!blocked_in(&b, &gid, &c));
    say(&mut b, &gid, "back");
    say(&mut c, &gid, "at last");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(heard(&c, &gid).contains(&(b.id(), "back".to_string())));
    let last = history(&b, &gid)
        .into_iter()
        .find(|m| m.text == "at last")
        .expect("Cy is heard again");
    assert_eq!(last.peer, c.id());
    assert_eq!(
        last.missed, 1,
        "what Cy wrote meanwhile is counted, not shown"
    );
}

fn report_in(gid: &str, who: &Client, msg_id: Option<&str>, block: bool) -> ReportInput {
    ReportInput {
        peer: who.id(),
        group: Some(gid.into()),
        reason: "harassment".into(),
        msg_id: msg_id.map(Into::into),
        note: None,
        block,
    }
}

fn not_reportable(effects: &[Effect]) -> bool {
    effects.iter().any(|e| {
        matches!(e, Effect::ActionFailed { action: Action::Report, code, .. } if code == "NOT_REPORTABLE")
    })
}

#[test]
fn a_report_from_a_group_names_it_and_quotes_one_message_of_the_member_reported() {
    let (server, mut a, mut b, mut c, gid) = trio();
    say(&mut a, &gid, "Ana's own words");
    let vile = say(&mut c, &gid, "something vile");
    say(&mut c, &gid, "something else");
    settle(&mut [&mut a, &mut b, &mut c]);

    // Bo and Cy are not friends: the group is all they share.
    let e = b.engine.report(report_in(&gid, &c, Some(&vile), true));
    b.pump(e);
    {
        let s = server.borrow();
        let report = s.reports.last().expect("filed");
        assert_eq!(report["group"], gid.as_str());
        assert_eq!(report["peer"], c.id());
        assert_eq!(report["category"], "harassment");
        assert_eq!(report["excerpt"], "something vile");
        assert_eq!(report["messageId"], vile.as_str());
        assert!(report.get("conversation").is_none(), "{report}");
        let all = report.to_string();
        assert!(!all.contains("something else"), "one message, no other");
        assert!(!all.contains("Ana's own words"), "nobody else's words");
        let reported = s.log.iter().position(|(_, p)| p == "/report").unwrap();
        let blocked = s
            .log
            .iter()
            .position(|(_, p)| p == "/friends/block")
            .unwrap();
        assert!(reported < blocked, "the block waits for the report");
        assert!(s.users[&b.id()].blocked.contains(&c.id()));
    }
    assert!(blocked_in(&b, &gid, &c), "blocked, though never a friend");
}

#[test]
fn a_report_from_a_group_hands_in_nothing_the_member_reported_did_not_write() {
    let (server, mut a, mut b, mut c, gid) = trio();
    let anas = say(&mut a, &gid, "Ana's words");
    let own = say(&mut b, &gid, "Bo's own");
    settle(&mut [&mut a, &mut b, &mut c]);

    let e = b.engine.report(report_in(&gid, &c, Some(&anas), false));
    assert!(not_reportable(&e), "Ana's message under Cy's name: {e:?}");
    let e = b.engine.report(report_in(&gid, &c, Some(&own), false));
    assert!(not_reportable(&e), "what the user wrote: {e:?}");
    let e = b.engine.report(report_in(&gid, &b, None, false));
    assert!(not_reportable(&e), "oneself: {e:?}");
    let e = b
        .engine
        .report(report_in(&"ab".repeat(32), &c, None, false));
    assert!(not_reportable(&e), "a group this user does not hold: {e:?}");
    assert!(server.borrow().reports.is_empty());

    // With no message, the report names the member and the group, and no words.
    let e = b.engine.report(report_in(&gid, &c, None, false));
    b.pump(e);
    let s = server.borrow();
    let report = s.reports.last().expect("filed");
    assert_eq!(report["group"], gid.as_str());
    assert_eq!(report["peer"], c.id());
    assert!(report.get("excerpt").is_none() && report.get("messageId").is_none());
    assert!(!s.log.iter().any(|(_, p)| p == "/friends/block"));
}

#[test]
fn what_was_written_in_a_group_is_still_reportable_once_the_user_left_it() {
    let (server, mut a, mut b, mut c, gid) = trio();
    let vile = say(&mut c, &gid, "something vile");
    say(&mut b, &gid, "enough");
    settle(&mut [&mut a, &mut b, &mut c]);
    let e = b.engine.leave_group(gid.clone(), NOW).unwrap();
    b.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(group(&b, &gid).left);

    let e = b.engine.report(report_in(&gid, &c, Some(&vile), false));
    b.pump(e);
    let s = server.borrow();
    let report = s.reports.last().expect("filed");
    assert_eq!(report["group"], gid.as_str());
    assert_eq!(report["excerpt"], "something vile");
}

#[test]
fn a_message_that_comes_while_locked_waits_for_the_unlock() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    say(&mut b, &gid, "before");
    settle(&mut [&mut a, &mut b, &mut c]);
    let e = c.engine.lock();
    c.pump(e);
    c.seen.clear();

    say(&mut b, &gid, "are you there?");
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(
        c.seen.contains(&Effect::NotifyGroup { group: gid.clone() }),
        "told of the group, and of nobody"
    );
    assert!(!c.seen.iter().any(|e| matches!(e, Effect::Notify { .. })));
    assert_eq!(group(&c, &gid).unread, 2);

    let e = c.engine.unlock(NOW).unwrap();
    c.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(
        heard(&c, &gid).pop(),
        Some((b.id(), "are you there?".to_string()))
    );
    assert_eq!(group(&c, &gid).unread, 2);
}

#[test]
fn a_roster_never_confirmed_goes_again_after_a_while() {
    let (server, mut a, mut b, mut c, gid) = trio();
    go_offline(&server, &mut c);
    let e = a.engine.rename_group(gid.clone(), "Lisbon".into(), NOW);
    run(&mut a, e);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(group(&b, &gid).name.as_deref(), Some("Lisbon"));
    // The broker forgets what it held for Cy.
    server.borrow_mut().expire_session(&c.id());

    come_back(&mut c);
    sync(&mut a);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(
        group(&c, &gid).name.as_deref(),
        Some("trip"),
        "the broker took it once: it is not sent every minute"
    );

    for x in [&mut a, &mut b, &mut c] {
        x.start(NOW + SIX_HOURS);
    }
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(group(&c, &gid).name.as_deref(), Some("Lisbon"));

    // Confirmed now: it does not go a third time.
    let before = server.borrow().broker.routed.len();
    for x in [&mut a, &mut b, &mut c] {
        x.start(NOW + 2 * SIX_HOURS);
    }
    settle(&mut [&mut a, &mut b, &mut c]);
    let topic = mailbox(&server, &gid, &c);
    assert!(
        server.borrow().broker.routed[before..]
            .iter()
            .all(|(t, _)| *t != topic)
    );
}

#[test]
fn a_copy_that_failed_for_one_member_goes_again_on_retry() {
    let (server, mut a, mut b, mut c, gid) = trio();
    // Cy has no prekey to claim: Bo cannot start a session with them.
    let kept = std::mem::take(&mut server.borrow_mut().users.get_mut(&c.id()).unwrap().medium);
    let id = say(&mut b, &gid, "can you read me?");
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&b, &gid, &id);
    assert_eq!(sent.delivery, Some(Delivery::Failed));
    assert_eq!((sent.delivered, sent.recipients), (1, 2));
    assert!(heard(&c, &gid).is_empty());
    assert_eq!(heard(&a, &gid).len(), 1);

    server.borrow_mut().users.get_mut(&c.id()).unwrap().medium = kept;
    let e = b.engine.retry(id.clone(), NOW);
    b.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&b, &gid, &id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (2, 2));
    assert_eq!(heard(&c, &gid).len(), 1);
    assert_eq!(heard(&a, &gid).len(), 1, "the one who had it keeps one");
}

#[test]
fn a_group_and_its_messages_are_there_again_at_the_next_launch() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    let id = say(&mut a, &gid, "remember");
    say(&mut b, &gid, "this");
    settle(&mut [&mut a, &mut b, &mut c]);
    for blob in c.store.snapshot().values() {
        assert!(
            !blob.windows(8).any(|w| w == b"remember"),
            "plaintext at rest"
        );
    }

    let again =
        hqchat_engine::Engine::new(support::config("a"), a.vault.clone(), a.store.clone()).unwrap();
    again.unlock(NOW).unwrap();
    let kept = again.group_history(gid.clone(), None, 10).unwrap();
    assert_eq!(kept, history(&a, &gid));
    let sent = kept.iter().find(|m| m.msg_id == id).unwrap();
    assert_eq!((sent.delivered, sent.recipients), (2, 2));
    assert_eq!(again.groups(), a.engine.groups());
}

/// Pumps `a` and everyone else until nothing moves.
fn settle_all(a: &mut Client, others: &mut [Client]) {
    let mut all: Vec<&mut Client> = others.iter_mut().collect();
    all.push(a);
    settle(&mut all);
}

#[test]
fn thirty_two_members_get_one_message_at_the_brokers_pace() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "everyone");
    let mut others: Vec<Client> = Vec::new();
    for i in 0..31 {
        let mut x = Client::signed_in(&server, &format!("m{i}"));
        Client::befriend(&mut a, &mut x);
        let e = a.engine.invite_to_group(gid.clone(), x.id());
        run(&mut a, e);
        sync(&mut x);
        let e = x.engine.accept_group(gid.clone());
        run(&mut x, e);
        others.push(x);
    }
    // The admin reads the server's list once: one roster names all of them.
    // To someone new it rides the frame that opens the session, which is
    // large: the pace lets a few go each second.
    sync(&mut a);
    settle_all(&mut a, &mut others);
    let named = |others: &[Client]| {
        others
            .iter()
            .filter(|x| group(x, &gid).name.is_some())
            .count()
    };
    let at_once = named(&others);
    assert!(
        (1..31).contains(&at_once),
        "{at_once} rosters in the first second"
    );
    let mut seconds = 1;
    while named(&others) < 31 && seconds < 40 {
        a.now += SECOND;
        a.tick(a.now);
        settle_all(&mut a, &mut others);
        seconds += 1;
    }
    assert_eq!(named(&others), 31, "after {seconds} seconds");
    assert_eq!(group(&a, &gid).members.len(), 32);
    // Each member learns where the others listen from the server's list.
    for x in &mut others {
        sync(x);
    }
    settle_all(&mut a, &mut others);
    for x in &others {
        assert_eq!(group(x, &gid).members.len(), 32, "{}", x.profile);
    }

    let mut late = Client::signed_in(&server, "late");
    Client::befriend(&mut a, &mut late);
    let e = a.engine.invite_to_group(gid.clone(), late.id());
    run(&mut a, e);
    assert!(
        a.seen.iter().any(|e| matches!(
            e,
            Effect::ActionFailed { code, .. } if code == "GROUP_FULL"
        )),
        "and no more than thirty-two"
    );

    a.now += 10 * SECOND;
    let id = say(&mut a, &gid, "hello, all of you");
    settle_all(&mut a, &mut others);
    let got = |others: &[Client]| others.iter().filter(|x| heard(x, &gid).len() == 1).count();
    let at_once = got(&others);
    assert!(
        (1..=30).contains(&at_once),
        "{at_once} copies in the first second: thirty at most"
    );
    assert_eq!(message(&a, &gid, &id).delivery, Some(Delivery::Sending));
    assert!(
        a.seen
            .iter()
            .any(|e| matches!(e, Effect::Timer { at } if *at == a.now + SECOND)),
        "a tick is asked for when the second is over"
    );

    let mut seconds = 1;
    while got(&others) < 31 && seconds < 10 {
        a.now += SECOND;
        a.tick(a.now);
        settle_all(&mut a, &mut others);
        seconds += 1;
    }
    assert_eq!(got(&others), 31, "after {seconds} seconds");
    let sent = message(&a, &gid, &id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (31, 31));
}
