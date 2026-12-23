//! A ratchet step rides only some frames of its chain (the first two, then
//! every eighth) until the friend confirms it, so a friend who is away does
//! not cost a KEM key and ciphertext on every message. What that asks of the
//! receiver: a frame that arrives ahead of its step is kept, bounded, and
//! opened once a carrier lets the chain in.

mod support;

use std::cell::RefCell;
use std::rc::Rc;

use hqchat_engine::{CloseReason, ConnState, Delivery, Effect};
use hqchat_protocol::envelope::{self, Frame};
use support::{Client, FakeServer, NOW, settle};

type Server = Rc<RefCell<FakeServer>>;

const MINUTE: i64 = 60_000;

/// Two friends who have each written, so both hold a chain of the other's.
fn talking() -> (Server, Client, Client) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    for (i, text) in ["one", "two", "three", "four"].iter().enumerate() {
        if i % 2 == 0 {
            send(&mut a, &b, text);
        } else {
            send(&mut b, &a, text);
        }
        settle(&mut [&mut a, &mut b]);
    }
    (server, a, b)
}

fn send(c: &mut Client, to: &Client, text: &str) -> String {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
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

fn texts(c: &Client, from: &Client) -> Vec<String> {
    c.engine
        .history(from.id(), None, 100)
        .unwrap()
        .into_iter()
        .filter(|m| !m.outgoing)
        .map(|m| m.text)
        .collect()
}

fn status(c: &Client, peer: &Client, msg_id: &str) -> Option<Delivery> {
    c.engine
        .history(peer.id(), None, 100)
        .unwrap()
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .and_then(|m| m.delivery)
}

fn dropped(c: &Client, what: &str) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::Dropped { reason } if reason.contains(what)))
        .count()
}

/// Takes `c` offline as a closed app does.
fn go_offline(server: &Server, c: &mut Client) {
    let conn = c
        .seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Open { conn, .. } => Some(*conn),
            _ => None,
        })
        .unwrap();
    server.borrow_mut().mqtt_closed(&c.profile, conn);
    let e = c
        .engine
        .on_closed(conn, CloseReason::Failed("offline".into()), c.now);
    c.pump(e);
}

/// Brings `c` back at `at`; `other` answers if it is online.
fn come_back(c: &mut Client, other: &mut Client, at: i64) {
    c.tick(at);
    settle(&mut [&mut *c, &mut *other]);
    c.tick(at + 2_000);
    settle(&mut [&mut *c, &mut *other]);
    let connected = c
        .seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Connection(s) => Some(*s == ConnState::Connected),
            _ => None,
        })
        .unwrap_or(false);
    assert!(connected, "{} is back online", c.profile);
}

/// The conversation frames the broker routed from index `from` on.
fn frames_since(server: &Server, from: usize) -> Vec<Frame> {
    server.borrow().broker.routed[from..]
        .iter()
        .filter(|(topic, _)| topic.starts_with("cv/"))
        .filter_map(|(_, raw)| envelope::decode(raw).ok().map(|(f, _)| f))
        .collect()
}

/// `a` closes the app, hours pass, and `b` writes `count` messages, the
/// first of which steps b's ratchet. Returns their ids and b's clock.
fn b_writes_while_a_is_away(
    server: &Server,
    a: &mut Client,
    b: &mut Client,
    count: usize,
) -> (Vec<String>, i64) {
    go_offline(server, a);
    settle(&mut [&mut *a, &mut *b]);
    let later = NOW + 4 * 60 * MINUTE;
    b.tick(later);
    settle(&mut [&mut *a, &mut *b]);
    b.tick(later + 2_000);
    settle(&mut [&mut *a, &mut *b]);
    let ids = (0..count)
        .map(|i| {
            let id = send(b, a, &format!("m{i}"));
            settle(&mut [&mut *a, &mut *b]);
            id
        })
        .collect();
    (ids, later + 2_000)
}

/// Rewrites the conversation frames the broker holds for `client`, oldest
/// first, leaving everything else it queued in place before them.
fn edit_queued_frames(server: &Server, client: &Client, edit: impl FnOnce(&mut Vec<Vec<u8>>)) {
    let id = client.id();
    server.borrow_mut().edit_queue(&id, |queue| {
        let mut frames = Vec::new();
        queue.retain(|(topic, payload)| {
            let conversation = topic.starts_with("cv/");
            if conversation {
                frames.push((topic.clone(), payload.clone()));
            }
            !conversation
        });
        let topic = frames.first().map(|(t, _)| t.clone()).unwrap_or_default();
        let mut payloads: Vec<Vec<u8>> = frames.into_iter().map(|(_, p)| p).collect();
        edit(&mut payloads);
        queue.extend(payloads.into_iter().map(|p| (topic.clone(), p)));
    });
}

fn expected(range: std::ops::Range<usize>) -> Vec<String> {
    let mut all = vec!["two".to_owned(), "four".to_owned()];
    all.extend(range.map(|i| format!("m{i}")));
    all
}

#[test]
fn a_step_rides_three_of_ten_frames_to_a_friend_who_is_away() {
    let (server, mut a, mut b) = talking();
    let before = server.borrow().broker.routed.len();
    let (ids, at) = b_writes_while_a_is_away(&server, &mut a, &mut b, 10);
    let frames = frames_since(&server, before);
    assert_eq!(frames.len(), 10);
    let carriers: Vec<u32> = frames
        .iter()
        .filter(|f| f.header.rk.is_some())
        .map(|f| f.header.n)
        .collect();
    assert_eq!(carriers, [0, 1, 8], "the first two frames, then the eighth");

    come_back(&mut a, &mut b, at + MINUTE);
    assert_eq!(texts(&a, &b), expected(0..10));
    for id in &ids {
        assert_eq!(status(&b, &a, id), Some(Delivery::Delivered));
    }
}

#[test]
fn frames_past_a_lost_step_open_when_the_next_carrier_arrives() {
    let (server, mut a, mut b) = talking();
    let (ids, at) = b_writes_while_a_is_away(&server, &mut a, &mut b, 10);
    // The broker loses both first carriers from a's queue.
    edit_queued_frames(&server, &a, |frames| {
        assert_eq!(frames.len(), 10);
        frames.drain(..2);
    });
    come_back(&mut a, &mut b, at + MINUTE);
    assert_eq!(
        texts(&a, &b),
        expected(2..10),
        "frames 2 to 7 waited for the carrier at 8 and keep their order"
    );
    for (i, id) in ids.iter().enumerate() {
        let want = if i < 2 {
            Delivery::Queued
        } else {
            Delivery::Delivered
        };
        assert_eq!(status(&b, &a, id), Some(want), "m{i}");
    }
    // The conversation goes on both ways.
    send(&mut a, &b, "reply");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "after");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["one", "three", "reply"]);
    assert_eq!(texts(&a, &b).last().map(String::as_str), Some("after"));
}

#[test]
fn a_frame_that_overtakes_its_step_is_kept_until_the_step_arrives() {
    let (server, mut a, mut b) = talking();
    let (_ids, at) = b_writes_while_a_is_away(&server, &mut a, &mut b, 4);
    // The broker hands a its queue with the stepless frames first.
    edit_queued_frames(&server, &a, |frames| {
        assert_eq!(frames.len(), 4);
        frames.rotate_left(2);
    });
    come_back(&mut a, &mut b, at + MINUTE);
    let mut got = texts(&a, &b);
    got.sort();
    let mut want = expected(0..4);
    want.sort();
    assert_eq!(got, want, "nothing was lost to the reordering");
    assert_eq!(dropped(&a, "did not authenticate"), 0);
}

#[test]
fn frames_kept_for_a_step_are_bounded_per_friend() {
    let (server, mut a, mut b) = talking();
    let (_ids, at) = b_writes_while_a_is_away(&server, &mut a, &mut b, 30);
    // Every carrier before the one at 24 is lost: 20 frames name a chain a
    // cannot enter, more than it keeps for one friend.
    edit_queued_frames(&server, &a, |frames| {
        assert_eq!(frames.len(), 30);
        for n in [16, 8, 1, 0] {
            frames.remove(n);
        }
    });
    come_back(&mut a, &mut b, at + MINUTE);
    let got = texts(&a, &b);
    // 16 kept (the latest: 6, 7, 9..=15, 17..=23), then 24 to 29.
    let mut want = vec!["two".to_owned(), "four".to_owned()];
    want.extend(
        (6..30)
            .filter(|n| ![8, 16].contains(n))
            .map(|n| format!("m{n}")),
    );
    assert_eq!(got, want);
    assert_eq!(
        dropped(&a, "too many frames waiting for a step"),
        4,
        "frames 2 to 5 gave way"
    );
}

#[test]
fn a_receipt_for_a_stepless_frame_confirms_the_step() {
    // a stepped last, a moment ago: its chain is young, so its receipts will
    // not step back, and the turn is b's.
    let (server, mut a, mut b) = talking();
    // b steps on its next message, with a away.
    go_offline(&server, &mut a);
    settle(&mut [&mut a, &mut b]);
    let e = b.engine.rotate_keys(a.id()).unwrap();
    b.pump(e);
    for i in 0..5 {
        send(&mut b, &a, &format!("m{i}"));
        settle(&mut [&mut a, &mut b]);
    }
    // b leaves, a returns and receipts all five; the broker loses the
    // receipts for the two carriers.
    go_offline(&server, &mut b);
    settle(&mut [&mut a, &mut b]);
    let at = NOW + MINUTE;
    come_back(&mut a, &mut b, at);
    assert_eq!(texts(&a, &b).len(), 2 + 5);
    edit_queued_frames(&server, &b, |receipts| {
        assert_eq!(receipts.len(), 5);
        receipts.drain(..2);
    });
    come_back(&mut b, &mut a, at + 2 * MINUTE);

    let before = server.borrow().broker.routed.len();
    for i in 5..9 {
        send(&mut b, &a, &format!("m{i}"));
        settle(&mut [&mut a, &mut b]);
    }
    let from_b: Vec<Frame> = frames_since(&server, before)
        .into_iter()
        .filter(|f| f.header.sender.to_string() == b.id())
        .collect();
    assert_eq!(
        from_b.iter().map(|f| f.header.n).collect::<Vec<_>>(),
        [5, 6, 7, 8]
    );
    assert!(
        from_b.iter().all(|f| f.header.rk.is_none()),
        "the receipts for frames 2 to 4 retired the step before frame 8"
    );
    assert_eq!(texts(&a, &b).len(), 2 + 9);
}
