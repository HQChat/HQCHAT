//! Files end to end: sealed, uploaded, sent, fetched from the media domain,
//! checked, deleted from the server and kept sealed on the device.

mod support;

use hqchat_engine::Store as _;
use hqchat_engine::{Attachment, Delivery, Effect, MediaFailure, MediaKind, Message, Method};
use support::{Client, FakeServer, NOW, photo, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

/// Lets `c` take photos from `from`.
fn allow_photos(c: &mut Client, from: &Client) {
    let e = c
        .engine
        .set_media_allowed(from.id(), MediaKind::Image, true, c.now)
        .unwrap();
    c.pump(e);
}

/// Two friends whose session is answered, so media can ride it; `b` takes
/// photos from `a`.
fn pair() -> (Server, Client, Client) {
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
    allow_photos(&mut b, &a);
    (server, a, b)
}

/// Sends the photo; returns the message as it first showed.
fn send_photo(a: &mut Client, b: &Client) -> Message {
    let e = a.engine.send_file(b.id(), photo(), a.now).unwrap();
    let added = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.clone()),
            _ => None,
        })
        .unwrap();
    a.pump(e);
    added
}

fn last_received(c: &Client) -> Message {
    c.seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::MessageAdded(m) if !m.outgoing => Some(m.clone()),
            _ => None,
        })
        .unwrap()
}

fn fetch(c: &mut Client, peer: &Client, msg_id: &str) {
    let e = c.engine.fetch_media(peer.id(), msg_id.into()).unwrap();
    c.pump(e);
}

fn ready(c: &Client, msg_id: &str) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::MediaReady { msg_id: m, .. } if m == msg_id))
        .count()
}

fn failure(c: &Client, msg_id: &str) -> Option<MediaFailure> {
    c.seen.iter().rev().find_map(|e| match e {
        Effect::MediaFailed {
            msg_id: m, reason, ..
        } if m == msg_id => Some(*reason),
        _ => None,
    })
}

fn requests(server: &Server, path: &str) -> usize {
    server
        .borrow()
        .log
        .iter()
        .filter(|(m, p)| *m == Method::Post && p == path)
        .count()
}

fn status(c: &Client, peer: &Client, msg_id: &str) -> Option<Delivery> {
    c.engine
        .history(peer.id(), None, 100)
        .unwrap()
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .and_then(|m| m.delivery)
}

#[test]
fn a_photo_is_uploaded_sent_fetched_checked_and_deleted() {
    let (server, mut a, mut b) = pair();
    let mine = send_photo(&mut a, &b);
    let Some(Attachment::Media(summary)) = &mine.attachment else {
        panic!("no media: {mine:?}");
    };
    assert_eq!((summary.width, summary.height), (2048, 1536));
    // The sender reads its own copy at once, before any upload.
    assert_eq!(
        a.engine.media_content(b.id(), mine.msg_id.clone()).unwrap(),
        photo().content
    );

    // The PUT carried the slot's headers and nothing else.
    let put = a
        .seen
        .iter()
        .find_map(|e| match e {
            Effect::Upload { url, headers, .. } => Some((url.clone(), headers.clone())),
            _ => None,
        })
        .unwrap();
    assert!(put.0.starts_with("https://r2.test/media/"));
    assert!(
        put.1
            .iter()
            .all(|(k, _)| k != "authorization" && k != "cookie")
    );
    let stored: Vec<String> = server.borrow().media.keys().cloned().collect();
    assert_eq!(stored.len(), 1);
    let blob_id = stored[0].clone();
    let uploaded = server.borrow().media[&blob_id].bytes.clone().unwrap();
    assert_ne!(uploaded.len(), photo().content.len(), "sealed and padded");

    settle(&mut [&mut a, &mut b]);
    let got = last_received(&b);
    assert_eq!(got.msg_id, mine.msg_id);
    let Some(Attachment::Media(summary)) = &got.attachment else {
        panic!("no media: {got:?}");
    };
    assert_eq!(summary.preview, vec![0xd8; 200]);
    assert_eq!(summary.blob_len, uploaded.len() as u64);

    // Photos are allowed: it was fetched as it arrived.
    let url = b
        .seen
        .iter()
        .find_map(|e| match e {
            Effect::Download { url, .. } => Some(url.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        url,
        format!("https://media.test/{blob_id}"),
        "by id, on the configured domain"
    );
    assert_eq!(ready(&b, &got.msg_id), 1);
    assert_eq!(
        b.engine.media_content(a.id(), got.msg_id.clone()).unwrap(),
        photo().content
    );
    assert!(
        server.borrow().media[&blob_id].deleted,
        "the receiver deleted it"
    );
    assert_eq!(requests(&server, "/media/delete"), 1);

    // Kept on the device: no second download, and no second delete.
    let downloads = |c: &Client| {
        c.seen
            .iter()
            .filter(|e| matches!(e, Effect::Download { .. }))
            .count()
    };
    fetch(&mut b, &a, &got.msg_id);
    assert_eq!(ready(&b, &got.msg_id), 2);
    assert_eq!(downloads(&b), 1);
    assert_eq!(requests(&server, "/media/delete"), 1);

    // It survives a restart, and nothing in the store is the photo in the clear.
    let restarted =
        hqchat_engine::Engine::new(support::config("b"), b.vault.clone(), b.store.clone()).unwrap();
    restarted.unlock(NOW).unwrap();
    assert_eq!(
        restarted.media_content(a.id(), got.msg_id.clone()).unwrap(),
        photo().content
    );
    let needle = &photo().content[1000..1032];
    for key in b.store.list(String::new()) {
        let blob = b.store.get(key.clone()).unwrap();
        assert!(
            !blob.windows(needle.len()).any(|w| w == needle),
            "{key} holds the photo"
        );
    }
}

#[test]
fn a_failed_upload_shows_failed_sends_nothing_and_retry_sends_it() {
    let (server, mut a, mut b) = pair();
    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut a, &b);
    assert_eq!(status(&a, &b, &mine.msg_id), Some(Delivery::Failed));
    settle(&mut [&mut a, &mut b]);
    assert_ne!(
        last_received(&b).msg_id,
        mine.msg_id,
        "no pointer without a blob"
    );

    server.borrow_mut().fail_put = None;
    let e = a.engine.retry(mine.msg_id.clone(), a.now);
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_received(&b).msg_id, mine.msg_id);
    fetch(&mut b, &a, &mine.msg_id);
    assert_eq!(
        b.engine.media_content(a.id(), mine.msg_id.clone()).unwrap(),
        photo().content
    );
}

#[test]
fn an_upload_cut_by_a_restart_goes_on_after_the_unlock() {
    let (server, mut a, mut b) = pair();
    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut a, &b);
    server.borrow_mut().fail_put = None;

    let restarted =
        hqchat_engine::Engine::new(support::config("a"), a.vault.clone(), a.store.clone()).unwrap();
    a.engine = restarted;
    let e = a.engine.unlock(a.now).unwrap();
    a.pump(e);
    a.start(a.now);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_received(&b).msg_id, mine.msg_id);
}

#[test]
fn a_blob_that_does_not_match_its_pointer_is_refused_and_kept_on_the_server() {
    let (server, mut a, mut b) = pair();
    let mine = send_photo(&mut a, &b);
    let blob_id = server.borrow().media.keys().next().unwrap().clone();
    if let Some(bytes) = server
        .borrow_mut()
        .media
        .get_mut(&blob_id)
        .unwrap()
        .bytes
        .as_mut()
    {
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
    }

    settle(&mut [&mut a, &mut b]);
    assert_eq!(failure(&b, &mine.msg_id), Some(MediaFailure::Corrupt));
    fetch(&mut b, &a, &mine.msg_id);
    assert_eq!(failure(&b, &mine.msg_id), Some(MediaFailure::Corrupt));
    assert_eq!(ready(&b, &mine.msg_id), 0);
    assert!(b.engine.media_content(a.id(), mine.msg_id.clone()).is_err());
    assert_eq!(
        requests(&server, "/media/delete"),
        0,
        "only a checked blob is deleted"
    );
}

#[test]
fn a_blob_already_gone_says_so() {
    let (server, mut a, mut b) = pair();
    let mine = send_photo(&mut a, &b);
    for blob in server.borrow_mut().media.values_mut() {
        blob.bytes = None;
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(failure(&b, &mine.msg_id), Some(MediaFailure::Gone));
}

#[test]
fn fetching_needs_a_media_domain_and_a_file() {
    let server = FakeServer::shared();
    let config = hqchat_engine::Config {
        media_url: None,
        moderation_key: None,
        ..support::config("b")
    };
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in_with(&server, "b", config);
    Client::befriend(&mut a, &mut b);
    allow_photos(&mut b, &a);
    let e = b.engine.send_text(a.id(), "hey".into(), b.now).unwrap();
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    let e = a.engine.send_text(b.id(), "hi".into(), a.now).unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    let text = last_received(&b);
    assert!(
        b.engine.fetch_media(a.id(), text.msg_id).is_err(),
        "a text has no file"
    );

    let mine = send_photo(&mut a, &b);
    settle(&mut [&mut a, &mut b]);
    assert!(
        b.engine.fetch_media(a.id(), mine.msg_id).is_err(),
        "no media domain"
    );
}

// Production, 2026-12-22: after an hour of chatting only, the session the
// slot request carried had lapsed on the server, and every photo stayed
// "not sent" however often it was tried.
#[test]
fn a_photo_sent_on_a_lapsed_session_goes_after_a_new_sign_in() {
    let (server, mut a, mut b) = pair();
    server.borrow_mut().lapse_sessions();
    a.now += 2 * 3600 * 1000;
    b.now = a.now;

    let mine = send_photo(&mut a, &b);
    settle(&mut [&mut a, &mut b]);

    assert_eq!(requests(&server, "/media/upload"), 2);
    assert_eq!(requests(&server, "/auth/verify"), 3);
    assert_ne!(status(&a, &b, &mine.msg_id), Some(Delivery::Failed));
    assert!(!a.seen.iter().any(|e| matches!(
        e,
        Effect::MessageStatus {
            status: Delivery::Failed,
            ..
        }
    )));
    let theirs = last_received(&b);
    assert_eq!(theirs.msg_id, mine.msg_id);
    assert!(matches!(theirs.attachment, Some(Attachment::Media(_))));
}
