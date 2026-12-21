//! A write that fails while a frame is handled loses nothing: the frame is
//! not acknowledged, the session does not advance, the shell is told, and the
//! frame opens when it comes again.

mod support;

use hqchat_engine::Effect;
use support::{Client, FakeServer, settle};

fn send(c: &mut Client, to: &Client, text: &str) {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
    c.pump(e);
}

fn texts(c: &Client, from: &Client) -> Vec<String> {
    let mut t: Vec<String> = c
        .engine
        .history(from.id(), None, 100)
        .unwrap()
        .into_iter()
        .filter(|m| !m.outgoing)
        .map(|m| m.text)
        .collect();
    t.sort();
    t
}

#[test]
fn a_message_that_could_not_be_written_opens_when_it_comes_again() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    send(&mut a, &b, "one");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "ack");
    settle(&mut [&mut a, &mut b]);

    b.store.set_full(true);
    let before = b.seen.len();
    let routed = server.borrow().broker.routed.len();
    send(&mut a, &b, "two");
    settle(&mut [&mut a, &mut b]);
    assert!(
        b.seen[before..]
            .iter()
            .any(|e| matches!(e, Effect::StorageFailed { .. })),
        "the shell is told"
    );
    let (topic, frame) = server.borrow().broker.routed[routed..]
        .iter()
        .find(|(t, _)| t.starts_with("cv/"))
        .cloned()
        .expect("a's frame");
    b.store.set_full(false);

    send(&mut a, &b, "three");
    settle(&mut [&mut a, &mut b]);
    // The broker delivers the unacknowledged frame again.
    server.borrow_mut().route(&topic, frame, false);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["one", "three", "two"]);
}

#[test]
fn a_file_whose_writes_fail_part_way_leaves_nothing_behind() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    send(&mut a, &b, "hi");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "hey");
    settle(&mut [&mut a, &mut b]);

    let before = a.store.snapshot();
    let shown = a.engine.history(b.id(), None, 100).unwrap().len();
    // The blob, then the message, then the upload list.
    for writes in [0, 1, 2] {
        a.store.fill_after(writes);
        assert!(
            a.engine.send_file(b.id(), support::photo(), a.now).is_err(),
            "after {writes} writes"
        );
        a.store.set_full(false);
        assert_eq!(a.store.snapshot(), before, "after {writes} writes");
        assert_eq!(a.engine.history(b.id(), None, 100).unwrap().len(), shown);
    }
    let e = a.engine.send_file(b.id(), support::photo(), a.now).unwrap();
    a.pump(e);
    assert_eq!(
        a.engine.history(b.id(), None, 100).unwrap().len(),
        shown + 1
    );
}
