//! Opt-in, budgets and ceilings: nothing of a friend's is fetched, opened or
//! previewed before its type is allowed; a friend cannot make this device
//! download without bound; a blocked friend's pointers are never fetched.

mod support;

use hqchat_engine::{Attachment, Effect, MediaKind, Message, OutgoingFile};
use hqchat_protocol::media::{self, BlobRef, FileSecret, MediaPointer};
use support::{Client, FakeServer, photo, settle};

/// Two friends whose session is answered; nothing allowed yet.
fn pair() -> (Client, Client) {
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
    (a, b)
}

fn allow(c: &mut Client, from: &Client, kind: MediaKind, allowed: bool) {
    let e = c
        .engine
        .set_media_allowed(from.id(), kind, allowed, c.now)
        .unwrap();
    c.pump(e);
}

fn send(a: &mut Client, b: &mut Client, file: OutgoingFile) -> String {
    let e = a.engine.send_file(b.id(), file, a.now).unwrap();
    a.pump(e);
    settle(&mut [a, b]);
    last_received(b).msg_id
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

fn downloads(c: &Client) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::Download { .. }))
        .count()
}

fn preview(c: &Client, peer: &Client, msg_id: &str) -> Vec<u8> {
    let m = c
        .engine
        .history(peer.id(), None, 100)
        .unwrap()
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .unwrap();
    match m.attachment {
        Some(Attachment::Media(s)) => s.preview,
        other => panic!("no media: {other:?}"),
    }
}

fn allowed(c: &Client, peer: &Client) -> Vec<MediaKind> {
    c.engine
        .friends()
        .into_iter()
        .find(|f| f.id == peer.id())
        .unwrap()
        .media_allowed
}

/// A pointer that claims a blob of `content_len` bytes the server never had:
/// a hostile friend's, or one whose blob expired.
fn claimed(kind: MediaKind, content_len: usize, seed: u8) -> MediaPointer {
    let stream = media::padme(8 + content_len).unwrap();
    let segments = stream.div_ceil(media::SEGMENT_BYTES);
    MediaPointer {
        kind,
        blob_id: [seed; 32],
        secret: FileSecret::from_bytes([seed; 32]),
        blob: BlobRef {
            hash: [seed; 32],
            blob_len: (media::HEADER_BYTES + stream + segments * media::TAG_BYTES) as u64,
            segments: segments as u32,
        },
        delete_token: [seed; 32].into(),
        width: 10,
        height: 10,
        duration_ms: 0,
        preview: vec![],
        name: String::new(),
    }
}

fn send_pointer(a: &mut Client, b: &mut Client, pointer: MediaPointer) -> String {
    let e = a.engine.send_media(b.id(), pointer, a.now).unwrap();
    a.pump(e);
    settle(&mut [a, b]);
    last_received(b).msg_id
}

#[test]
fn before_opt_in_nothing_is_fetched_opened_or_previewed() {
    let (mut a, mut b) = pair();
    assert!(allowed(&b, &a).is_empty(), "a friend starts with media off");
    let msg = send(&mut a, &mut b, photo());

    let Some(Attachment::Media(s)) = last_received(&b).attachment else {
        panic!("no media");
    };
    assert!(s.preview.is_empty(), "no preview before opt-in");
    assert_eq!(
        s.kind,
        MediaKind::Image,
        "the card can still say what it is"
    );
    assert!(preview(&b, &a, &msg).is_empty());
    assert_eq!(downloads(&b), 0);
    assert!(b.engine.fetch_media(a.id(), msg.clone()).is_err());
    assert!(b.engine.media_content(a.id(), msg).is_err());
}

#[test]
fn allowing_fetches_what_arrived_and_revoking_closes_it_again() {
    let (mut a, mut b) = pair();
    let msg = send(&mut a, &mut b, photo());

    allow(&mut b, &a, MediaKind::Image, true);
    assert_eq!(allowed(&b, &a), [MediaKind::Image]);
    assert!(b.seen.iter().any(|e| matches!(e, Effect::FriendsChanged)));
    assert_eq!(downloads(&b), 1, "the photo that waited is fetched");
    assert_eq!(
        b.engine.media_content(a.id(), msg.clone()).unwrap(),
        photo().content
    );
    assert_eq!(preview(&b, &a, &msg), vec![0xd8; 200]);

    // Opt-in survives a restart.
    let restarted =
        hqchat_engine::Engine::new(support::config("b"), b.vault.clone(), b.store.clone()).unwrap();
    restarted.unlock(support::NOW).unwrap();
    assert_eq!(restarted.friends()[0].media_allowed, [MediaKind::Image]);

    allow(&mut b, &a, MediaKind::Image, false);
    assert!(allowed(&b, &a).is_empty());
    assert!(preview(&b, &a, &msg).is_empty());
    assert!(b.engine.media_content(a.id(), msg).is_err());
    send(&mut a, &mut b, photo());
    assert_eq!(downloads(&b), 1, "nothing new is fetched once revoked");
}

#[test]
fn one_type_allowed_is_not_another() {
    let (mut a, mut b) = pair();
    allow(&mut b, &a, MediaKind::Document, true);
    let msg = send(&mut a, &mut b, photo());
    assert_eq!(downloads(&b), 0);
    assert!(b.engine.fetch_media(a.id(), msg).is_err());
}

#[test]
fn video_waits_for_a_tap() {
    let (mut a, mut b) = pair();
    allow(&mut b, &a, MediaKind::Video, true);
    let clip = OutgoingFile {
        kind: MediaKind::Video,
        duration_ms: 4000,
        ..photo()
    };
    let msg = send(&mut a, &mut b, clip);
    assert_eq!(downloads(&b), 0, "not fetched on arrival");

    let e = b.engine.fetch_media(a.id(), msg.clone()).unwrap();
    b.pump(e);
    assert_eq!(downloads(&b), 1);
    assert_eq!(
        b.engine.media_content(a.id(), msg).unwrap(),
        photo().content
    );
}

#[test]
fn a_friend_cannot_make_this_device_download_past_its_daily_budget() {
    let (mut a, mut b) = pair();
    allow(&mut b, &a, MediaKind::Image, true);
    // About 15.5 MiB each, under the photo ceiling: six fit in 100 MiB.
    let mut last = String::new();
    for seed in 1..=7 {
        last = send_pointer(&mut a, &mut b, claimed(MediaKind::Image, 15 << 20, seed));
    }
    assert_eq!(downloads(&b), 6, "the seventh waits");
    // A tap is the user's own choice, past the budget.
    let e = b.engine.fetch_media(a.id(), last).unwrap();
    b.pump(e);
    assert_eq!(downloads(&b), 7);
}

#[test]
fn a_file_over_its_type_ceiling_is_never_fetched() {
    let (mut a, mut b) = pair();
    allow(&mut b, &a, MediaKind::Image, true);
    let msg = send_pointer(&mut a, &mut b, claimed(MediaKind::Image, 17 << 20, 1));
    assert_eq!(downloads(&b), 0);
    assert!(
        b.engine.fetch_media(a.id(), msg).is_err(),
        "not on a tap either"
    );
}

#[test]
fn a_blocked_friends_pending_files_are_never_fetched() {
    let (mut a, mut b) = pair();
    allow(&mut b, &a, MediaKind::Image, true);
    allow(&mut b, &a, MediaKind::Video, true);
    let kept = send(&mut a, &mut b, photo());
    let clip = OutgoingFile {
        kind: MediaKind::Video,
        ..photo()
    };
    let pending = send(&mut a, &mut b, clip);

    let e = b.engine.block(a.id());
    b.pump(e);
    assert!(b.engine.friends()[0].blocked_at.is_some());
    assert!(b.engine.fetch_media(a.id(), pending).is_err());
    assert_eq!(
        b.engine.media_content(a.id(), kept).unwrap(),
        photo().content,
        "what was kept stays readable"
    );
}
