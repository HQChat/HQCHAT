//! Media pointers between two engines: what the friend sees, what is kept at
//! rest, and the protocol v3 rule that media never rides an unanswered init.

mod support;

use hqchat_engine::{Attachment, Effect, Message};
use hqchat_protocol::OsEntropy;
use hqchat_protocol::envelope::{self, Kind};
use hqchat_protocol::media::{self, MediaKind, MediaPointer};
use support::{Client, FakeServer, NOW, settle};

fn pair() -> (std::rc::Rc<std::cell::RefCell<FakeServer>>, Client, Client) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    // The receiver takes photos from the sender, so it sees the preview.
    let e = b
        .engine
        .set_media_allowed(a.id(), MediaKind::Image, true, b.now)
        .unwrap();
    b.pump(e);
    (server, a, b)
}

fn pointer() -> MediaPointer {
    let (secret, sealed) = media::seal(&[5u8; 40_000], &mut OsEntropy).unwrap();
    MediaPointer {
        kind: MediaKind::Image,
        blob_id: [8; 32],
        secret,
        blob: sealed.blob_ref(),
        delete_token: [6; 32].into(),
        width: 1280,
        height: 960,
        duration_ms: 0,
        preview: vec![0xd8; 300],
        name: "sunset.jpg".into(),
    }
}

fn send_text(c: &mut Client, to: &Client, text: &str) {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
    c.pump(e);
}

fn send_media(c: &mut Client, to: &Client) -> Message {
    let e = c.engine.send_media(to.id(), pointer(), c.now).unwrap();
    let added = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.clone()),
            _ => None,
        })
        .unwrap();
    c.pump(e);
    added
}

fn received(c: &Client) -> Vec<Message> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::MessageAdded(m) if !m.outgoing => Some(m.clone()),
            _ => None,
        })
        .collect()
}

fn assert_is_the_pointer(m: &Message) {
    assert_eq!(m.text, "");
    let Some(Attachment::Media(s)) = &m.attachment else {
        panic!("no media: {m:?}");
    };
    assert_eq!(s.kind, MediaKind::Image);
    assert_eq!((s.width, s.height, s.duration_ms), (1280, 960, 0));
    assert_eq!(s.preview, vec![0xd8; 300]);
    assert_eq!(s.name, "sunset.jpg");
    assert_eq!(s.blob_len, pointer().blob.blob_len);
}

/// The frames `from` published, decoded.
fn frames_from(
    server: &std::rc::Rc<std::cell::RefCell<FakeServer>>,
    from: &Client,
) -> Vec<envelope::Frame> {
    server
        .borrow()
        .broker
        .routed
        .iter()
        .filter_map(|(_, payload)| envelope::decode(payload).ok().map(|(f, _)| f))
        .filter(|f| f.header.sender.to_string() == from.id())
        .collect()
}

#[test]
fn a_pointer_reaches_a_friend_who_has_answered() {
    let (_s, mut a, mut b) = pair();
    send_text(&mut a, &b, "hi");
    settle(&mut [&mut a, &mut b]);

    let mine = send_media(&mut a, &b);
    assert_is_the_pointer(&mine);
    settle(&mut [&mut a, &mut b]);

    let got = received(&b);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].text, "hi");
    assert!(got[0].attachment.is_none());
    assert_is_the_pointer(&got[1]);
}

#[test]
fn media_first_opens_the_session_and_rides_only_after_the_answer() {
    let (server, mut a, mut b) = pair();
    send_media(&mut a, &b);
    settle(&mut [&mut a, &mut b]);

    // The friend sees the media once, and nothing for the opener.
    let got = received(&b);
    assert_eq!(got.len(), 1, "{got:?}");
    assert_is_the_pointer(&got[0]);

    // Every init `a` sent is the opener's size class: a pointer, its 300-byte
    // preview and its name pad to a larger one, so none rode an init.
    let frames = frames_from(&server, &a);
    let inits: Vec<_> = frames
        .iter()
        .filter(|f| f.header.kind == Kind::Init)
        .collect();
    assert!(!inits.is_empty());
    let opener_size = 12 + 16 + hqchat_protocol::padding::BLOCK;
    assert!(inits.iter().all(|f| f.payload.len() == opener_size));
    assert!(
        frames
            .iter()
            .any(|f| f.header.kind == Kind::Msg && f.payload.len() > opener_size),
        "the media went as a message after the answer"
    );
}

#[test]
fn text_still_rides_the_init_while_media_waits() {
    let (_s, mut a, mut b) = pair();
    send_media(&mut a, &b);
    send_text(&mut a, &b, "look at this");
    settle(&mut [&mut a, &mut b]);
    let got = received(&b);
    assert_eq!(got.len(), 2, "{got:?}");
    assert_eq!(got[0].text, "look at this");
    assert_is_the_pointer(&got[1]);
}

#[test]
fn a_pointer_survives_a_restart_and_its_secret_is_not_at_rest_in_the_clear() {
    let (_s, mut a, mut b) = pair();
    send_text(&mut a, &b, "hi");
    settle(&mut [&mut a, &mut b]);
    let p = pointer();
    let secret = *p.secret.as_bytes();
    let e = a.engine.send_media(b.id(), p, a.now).unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);

    for c in [&a, &b] {
        for blob in c.store.snapshot().values() {
            assert!(!blob.windows(32).any(|w| w == secret), "secret at rest");
        }
    }
    let restarted =
        hqchat_engine::Engine::new(support::config("b"), b.vault.clone(), b.store.clone()).unwrap();
    restarted.unlock(NOW).unwrap();
    let h = restarted.history(a.id(), None, 10).unwrap();
    assert_eq!(h.len(), 2);
    assert_is_the_pointer(&h[1]);
}

#[test]
fn media_goes_only_to_a_friend() {
    let server = FakeServer::shared();
    let a = Client::signed_in(&server, "a");
    let stranger = Client::signed_in(&server, "s");
    assert!(
        a.engine
            .send_media(stranger.id(), pointer(), a.now)
            .is_err()
    );
}
