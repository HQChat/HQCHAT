//! A reported file reaches the operator sealed: the server stores bytes it
//! cannot read, and the operator, opening them offline, can show that the
//! reported friend uploaded exactly that file.
//!
//! The sealed file goes to the storage as an upload of the reporter's, and
//! the report names it: the API never takes the file in a request.

mod support;

use hqchat_engine::{Action, Effect, MediaKind, ReportInput, Store};
use hqchat_protocol::evidence;
use support::{Client, FakeServer, photo, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

/// Two friends whose session is answered; `b` has a photo from `a`.
fn pair_with_photo(allow: bool) -> (Server, Client, Client, String) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let e = a.engine.send_text(b.id(), "hi".into(), a.now).unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    let e = b.engine.send_text(a.id(), "hey".into(), b.now).unwrap();
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    if allow {
        let e = b
            .engine
            .set_media_allowed(a.id(), MediaKind::Image, true, b.now)
            .unwrap();
        b.pump(e);
    }
    let e = a.engine.send_file(b.id(), photo(), a.now).unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    let msg = b
        .engine
        .history(a.id(), None, 10)
        .unwrap()
        .into_iter()
        .rev()
        .find(|m| !m.outgoing && m.attachment.is_some())
        .unwrap()
        .msg_id;
    (server, a, b, msg)
}

fn report(peer: &Client, msg_id: &str) -> ReportInput {
    ReportInput {
        peer: peer.id(),
        group: None,
        reason: "sexual".into(),
        msg_id: Some(msg_id.into()),
        note: None,
        block: false,
    }
}

#[test]
fn a_reported_photo_reaches_the_operator_sealed_and_attributable() {
    let (server, a, mut b, msg) = pair_with_photo(true);
    let e = b.engine.report(report(&a, &msg));
    b.pump(e);

    let s = server.borrow();
    let filed = s.reports.last().expect("filed");
    assert_eq!(filed["messageId"], msg.as_str());
    assert!(filed.get("excerpt").is_none(), "a file is never quoted");
    assert!(filed.get("evidence").is_none(), "nor sent to the API");
    let sealed = handed_in(&s, filed);
    assert!(kept(&b).is_empty(), "the reporter keeps no copy");
    // Its upload is no message's: an app shows no progress on any bubble.
    assert!(b.seen.iter().any(|e| matches!(
        e,
        Effect::Upload { key, msg_id: None, .. } if key.starts_with("report/")
    )));
    let content = photo().content;
    let needle = &content[1000..1064];
    assert!(
        !sealed.windows(64).any(|w| w == needle),
        "the server cannot see the file"
    );

    let key = support::moderator();
    assert_eq!(evidence::key_id(&sealed).unwrap(), 7);
    let e = evidence::open(&sealed, &key.public, &key.secret).unwrap();
    assert_eq!(*e.file, photo().content);
    // The upload log: what the server recorded when `a` uploaded the blob.
    let logged = &s.media[&hex(&e.pointer.blob_id)].sha256;
    let logged: [u8; 32] = (0..32)
        .map(|i| u8::from_str_radix(&logged[i * 2..i * 2 + 2], 16).unwrap())
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    assert!(
        e.is_upload(&logged).unwrap(),
        "a uploaded exactly this file"
    );
}

#[test]
fn a_file_not_allowed_or_not_kept_is_not_handed_in() {
    let (server, a, b, msg) = pair_with_photo(false);
    let filed = server.borrow().reports.len();
    let e = b.engine.report(report(&a, &msg));
    assert!(
        e.iter().any(|e| matches!(e, Effect::ActionFailed { .. })),
        "{e:?}"
    );
    assert_eq!(server.borrow().reports.len(), filed, "nothing was filed");
}

/// The sealed file a report names, as the storage holds it.
fn handed_in(s: &FakeServer, filed: &serde_json::Value) -> Vec<u8> {
    let blob = filed["evidenceBlob"].as_str().expect("names a blob");
    s.media[blob].bytes.clone().expect("uploaded")
}

/// What the reporter's store keeps of reports under way.
fn kept(c: &Client) -> Vec<String> {
    c.store.list("report/".into())
}

/// The status a report failed with, when it did.
fn failed(effects: &[Effect]) -> Option<u16> {
    effects.iter().find_map(|e| match e {
        Effect::ActionFailed {
            action: Action::Report,
            status,
            ..
        } => Some(*status),
        _ => None,
    })
}

#[test]
fn a_report_whose_file_cannot_go_up_is_not_filed_and_leaves_nothing() {
    let (server, a, mut b, msg) = pair_with_photo(true);
    let filed = server.borrow().reports.len();
    let seen = b.seen.len();

    // No slot: the server's own refusal is the report's.
    server.borrow_mut().fail_slot = Some(429);
    let e = b.engine.report(report(&a, &msg));
    b.pump(e);
    assert_eq!(failed(&b.seen[seen..]), Some(429));
    assert!(kept(&b).is_empty());
    server.borrow_mut().fail_slot = None;

    // A slot that is not one to send a file to.
    let seen = b.seen.len();
    server.borrow_mut().plain_slots = true;
    let e = b.engine.report(report(&a, &msg));
    b.pump(e);
    assert_eq!(failed(&b.seen[seen..]), Some(0));
    assert!(kept(&b).is_empty());
    server.borrow_mut().plain_slots = false;

    // A store that lost the sealed file before the slot came.
    let seen = b.seen.len();
    let e = b.engine.report(report(&a, &msg));
    for key in kept(&b) {
        b.store.delete(key);
    }
    b.pump(e);
    assert_eq!(failed(&b.seen[seen..]), Some(0));

    // A storage that refuses the file.
    let seen = b.seen.len();
    server.borrow_mut().fail_put = Some(503);
    let e = b.engine.report(report(&a, &msg));
    b.pump(e);
    assert_eq!(failed(&b.seen[seen..]), Some(503));
    assert!(kept(&b).is_empty());
    server.borrow_mut().fail_put = None;

    assert_eq!(server.borrow().reports.len(), filed, "nothing was filed");

    // The same report goes through once the storage takes the file.
    let e = b.engine.report(report(&a, &msg));
    b.pump(e);
    assert_eq!(server.borrow().reports.len(), filed + 1);
}

#[test]
fn a_file_left_by_a_report_that_never_ended_is_removed_by_the_next() {
    let (server, a, mut b, msg) = pair_with_photo(true);
    b.store.put("report/left".into(), vec![1, 2, 3]).unwrap();
    let e = b.engine.report(report(&a, &msg));
    // While the file is on its way, only this report's is kept.
    let under_way = kept(&b);
    assert_eq!(under_way.len(), 1);
    assert_ne!(under_way[0], "report/left");
    b.pump(e);
    assert!(kept(&b).is_empty());
    assert_eq!(server.borrow().reports.len(), 1);
}

#[test]
fn a_report_with_a_file_blocks_once_it_is_filed() {
    let (server, a, mut b, msg) = pair_with_photo(true);
    let e = b.engine.report(ReportInput {
        block: true,
        note: Some("unasked".into()),
        ..report(&a, &msg)
    });
    b.pump(e);
    let s = server.borrow();
    let filed = s.reports.last().expect("filed");
    assert_eq!(filed["note"], "unasked");
    assert_eq!(filed["peer"], a.id());
    let paths: Vec<&str> = s.log.iter().map(|(_, p)| p.as_str()).collect();
    let slot = paths.iter().rposition(|p| *p == "/media/upload").unwrap();
    let reported = paths.iter().position(|p| *p == "/report").unwrap();
    let blocked = paths.iter().position(|p| *p == "/friends/block").unwrap();
    assert!(slot < reported && reported < blocked, "{paths:?}");
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
