//! A reported file reaches the operator sealed: the server stores bytes it
//! cannot read, and the operator, opening them offline, can show that the
//! reported friend uploaded exactly that file.

mod support;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hqchat_engine::{Effect, MediaKind, ReportInput};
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
    let sealed = STANDARD
        .decode(filed["evidence"].as_str().unwrap())
        .unwrap();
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

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
