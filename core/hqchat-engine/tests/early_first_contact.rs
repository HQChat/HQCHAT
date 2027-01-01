//! A friend's app greets the moment it accepts a request, so its first
//! message can reach a client before that client's list of friends names the
//! sender. It is kept until the list does, in a room a stranger cannot grow:
//! anyone can publish a first contact into an inbox.

mod forge;
mod support;

use forge::{ForgedInit, conn_of, forged_msg, publish_bytes};
use hqchat_engine::Effect;
use support::{Client, FakeServer, NOW, Rec, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

fn two() -> (Server, Client, Client) {
    let server = FakeServer::shared();
    let a = Client::signed_in(&server, "a");
    let b = Client::signed_in(&server, "b");
    (server, a, b)
}

/// `b` accepts `a`'s request. The server's nudge waits at the broker: `a`
/// has not read its list of friends again.
fn accept(a: &mut Client, b: &mut Client) {
    let e = a.engine.invite(b.id());
    a.pump(e);
    b.start(b.now);
    let e = b.engine.accept(a.id());
    b.pump(e);
}

fn send(c: &mut Client, to: &Client, text: &str) {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
    c.pump(e);
}

fn texts(c: &Client, from: &Client) -> Vec<String> {
    c.engine
        .history(from.id(), None, 100)
        .unwrap()
        .into_iter()
        .filter(|m| !m.outgoing)
        .map(|m| m.text)
        .collect()
}

fn records(server: &Server, from: &Client, to: &Client) -> (Rec, Rec) {
    let s = server.borrow();
    (s.record(&from.id()), s.record(&to.id()))
}

fn inject(victim: &mut Client, pid: u16, frame: &[u8], now: i64) {
    let inbox = format!("u/{}/inbox", victim.id());
    let conn = conn_of(victim);
    let e = victim
        .engine
        .on_bytes(conn, publish_bytes(&inbox, pid, frame), now);
    victim.pump(e);
}

fn dropped(c: &Client, what: &str) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::Dropped { reason } if reason.contains(what)))
        .count()
}

#[test]
fn a_greeting_ahead_of_the_list_of_friends_is_opened_once_the_list_names_its_sender() {
    let (_s, mut a, mut b) = two();
    accept(&mut a, &mut b);
    send(&mut b, &a, "hello");
    send(&mut b, &a, "are you there");
    // The nudge and the two frames reach `a` together: it reads its friends
    // only after it was handed all three.
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&a, &b), ["hello", "are you there"]);
    assert_eq!(dropped(&a, "not a friend"), 0);
}

#[test]
fn a_greeting_that_came_ahead_while_locked_is_opened_by_the_unlock() {
    let (_s, mut a, mut b) = two();
    accept(&mut a, &mut b);
    a.engine.lock();
    send(&mut b, &a, "hello");
    settle(&mut [&mut a, &mut b]);
    assert!(
        a.seen
            .iter()
            .any(|e| matches!(e, Effect::Notify { peer: None })),
        "a first contact notifies, naming no one"
    );
    // What was read while locked is not written down: the unlock opens the
    // list as it was, and the resume that follows reads it again.
    let e = a.engine.unlock(NOW).unwrap();
    a.pump(e);
    a.start(NOW);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&a, &b), ["hello"]);
}

#[test]
fn only_a_first_contact_in_its_place_is_kept() {
    let (server, mut a, b) = two();
    let (b_rec, a_rec) = records(&server, &b, &a);
    // A message, not a first contact.
    let msg = forged_msg(&b_rec.peer_id(), &a_rec.peer_id(), "m1");
    inject(&mut a, 10, &msg, NOW);
    // A first contact for someone else.
    let elsewhere = ForgedInit::new(&b_rec, &b_rec).frame("m2", 32);
    inject(&mut a, 11, &elsewhere, NOW);
    assert_eq!(dropped(&a, "not a friend"), 2);
    // The same while locked.
    let e = a.engine.lock();
    a.pump(e);
    inject(&mut a, 12, &msg, NOW);
    inject(&mut a, 13, &elsewhere, NOW);
    assert_eq!(dropped(&a, "not a friend"), 4);
}

#[test]
fn someone_blocked_is_not_waited_for() {
    let (server, mut a, mut b) = two();
    Client::befriend(&mut a, &mut b);
    let e = a.engine.block(b.id());
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    let (b_rec, a_rec) = records(&server, &b, &a);
    inject(
        &mut a,
        10,
        &ForgedInit::new(&b_rec, &a_rec).frame("m1", 32),
        NOW,
    );
    assert_eq!(dropped(&a, "not a friend"), 1);
}

#[test]
fn what_is_kept_for_strangers_is_bounded_in_count_and_in_bytes() {
    let (server, mut a, b) = two();
    let (b_rec, a_rec) = records(&server, &b, &a);
    for i in 0..12u16 {
        let frame = ForgedInit::new(&b_rec, &a_rec).frame(&format!("m{i}"), 32);
        inject(&mut a, 10 + i, &frame, NOW);
    }
    assert_eq!(dropped(&a, "no room to keep it"), 4, "eight are kept");
    assert_eq!(dropped(&a, "not a friend"), 4, "and the reason says why");

    let (server, mut a, b) = two();
    let (b_rec, a_rec) = records(&server, &b, &a);
    for i in 0..6u16 {
        let frame = ForgedInit::new(&b_rec, &a_rec).frame(&format!("m{i}"), 200_000);
        inject(&mut a, 10 + i, &frame, NOW);
    }
    assert_eq!(dropped(&a, "no room to keep it"), 2, "a mebibyte in all");
}

#[test]
fn what_a_stranger_left_is_forgotten_after_two_minutes_and_never_opened() {
    let (server, mut a, mut b) = two();
    let (b_rec, a_rec) = records(&server, &b, &a);
    for i in 0..8u16 {
        let frame = ForgedInit::new(&b_rec, &a_rec).frame(&format!("m{i}"), 32);
        inject(&mut a, 10 + i, &frame, NOW);
    }
    // A read of the friends that does not name the sender keeps them.
    a.start(NOW + 60_000);
    assert_eq!(dropped(&a, "in time"), 0);
    // Past two minutes the room is free again: a newcomer finds a place.
    let late = ForgedInit::new(&b_rec, &a_rec).frame("late", 32);
    inject(&mut a, 30, &late, NOW + 121_000);
    assert_eq!(dropped(&a, "did not become a friend in time"), 8);
    assert_eq!(dropped(&a, "no room to keep it"), 0);
    // The newcomer's own two minutes pass before the sender is a friend.
    a.now = NOW + 300_000;
    b.now = NOW + 300_000;
    Client::befriend(&mut a, &mut b);
    assert_eq!(dropped(&a, "did not become a friend in time"), 9);
    assert!(texts(&a, &b).is_empty());
}

#[test]
fn a_forged_first_contact_kept_for_a_new_friend_is_challenged_not_opened() {
    let (server, mut a, mut b) = two();
    let (b_rec, a_rec) = records(&server, &b, &a);
    let forged = ForgedInit::new(&b_rec, &a_rec).frame("forged", 32);
    inject(&mut a, 10, &forged, NOW);
    Client::befriend(&mut a, &mut b);
    assert!(texts(&a, &b).is_empty(), "the sender never proves its key");
    send(&mut b, &a, "the real one");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&a, &b), ["the real one"]);
}
