//! A video streamed: its blob fetched in ranges, each segment checked as it
//! arrives, what the app asks for first, then the rest, then kept and
//! deleted as a download is.

mod support;

use hqchat_engine::{Effect, MediaFailure, MediaKind};
use hqchat_protocol::media::{HEADER_BYTES, SEGMENT_BYTES, TAG_BYTES};
use support::{Client, FakeServer, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

const SEALED: u64 = (SEGMENT_BYTES + TAG_BYTES) as u64;

/// 1.5 MB of "video": 23 segments, more than one request's worth.
fn video() -> hqchat_engine::OutgoingFile {
    hqchat_engine::OutgoingFile {
        kind: MediaKind::Video,
        content: (0..1_500_000u32)
            .map(|i| (i % 253) as u8 ^ (i >> 12) as u8)
            .collect(),
        preview: vec![0xd8; 200],
        width: 1280,
        height: 720,
        duration_ms: 12_000,
        name: String::new(),
    }
}

/// `b` takes videos from `a`, and `a` sent one; returns its id.
fn sent() -> (Server, Client, Client, String) {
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
    let e = b
        .engine
        .set_media_allowed(a.id(), MediaKind::Video, true, b.now)
        .unwrap();
    b.pump(e);
    let e = a.engine.send_file(b.id(), video(), a.now).unwrap();
    let msg_id = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.msg_id.clone()),
            _ => None,
        })
        .unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    (server, a, b, msg_id)
}

fn fetches(c: &Client) -> Vec<(u64, u64)> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::DownloadRange { start, len, .. } => Some((*start, *len)),
            _ => None,
        })
        .collect()
}

fn position(c: &Client, f: impl Fn(&Effect) -> bool) -> Option<usize> {
    c.seen.iter().position(f)
}

fn ticket_ready(ticket: u64) -> impl Fn(&Effect) -> bool {
    move |e| matches!(e, Effect::MediaRangesReady { ticket: t, .. } if *t == ticket)
}

/// The parts the FFI would hand the sandbox.
fn parts(c: &Client, a: &Client, msg_id: &str, list: &[(u64, u64)]) -> (u64, Vec<(u64, Vec<u8>)>) {
    c.engine
        .media_parts(a.id(), msg_id.into(), list.to_vec())
        .unwrap()
}

#[test]
fn a_video_streams_what_is_asked_first_then_the_rest_then_is_kept() {
    let (server, a, mut b, msg_id) = sent();
    assert!(fetches(&b).is_empty(), "a video waits for a tap");
    let content = video().content;
    let late = 1_400_000u64;
    let e = b
        .engine
        .stream_media(a.id(), msg_id.clone(), 7, vec![(0, 1000), (late, 1000)])
        .unwrap();
    b.pump(e);

    let got = fetches(&b);
    // The header and the first 16 segments, then the segment holding the
    // late range, then the rest in order.
    assert_eq!(got[0], (0, HEADER_BYTES as u64 + 16 * SEALED));
    let late_segment = (8 + late) / SEGMENT_BYTES as u64;
    assert_eq!(
        got[1].0,
        HEADER_BYTES as u64 + late_segment * SEALED,
        "what the app waits for comes next"
    );
    let total: u64 = got.iter().map(|(_, len)| len).sum();
    let blob_len = server.borrow().media.values().next().unwrap().size;
    assert_eq!(total, blob_len, "every byte fetched once");

    let ready = position(&b, ticket_ready(7)).expect("the ticket is answered");
    let kept = position(
        &b,
        |e| matches!(e, Effect::MediaReady { msg_id: m, .. } if *m == msg_id),
    )
    .unwrap();
    assert!(ready < kept, "the ranges were ready before the whole file");
    assert!(
        server.borrow().media.values().all(|blob| blob.deleted),
        "deleted once all here"
    );
    assert_eq!(
        b.engine.media_content(a.id(), msg_id.clone()).unwrap(),
        content
    );

    let (len, read) = parts(
        &b,
        &a,
        &msg_id,
        &[(late, 1000), (0, 10), (5, 20), (late + 1000, 10)],
    );
    assert_eq!(len, content.len() as u64);
    assert_eq!(read.len(), 2, "merged where they touch");
    assert_eq!(read[0], (0, content[..25].to_vec()));
    assert_eq!(
        read[1],
        (late, content[late as usize..late as usize + 1010].to_vec())
    );

    // Kept: a new stream is ready at once, with no download.
    let before = fetches(&b).len();
    let e = b
        .engine
        .stream_media(a.id(), msg_id.clone(), 8, vec![(0, 1)])
        .unwrap();
    b.pump(e);
    assert!(position(&b, ticket_ready(8)).is_some());
    assert_eq!(fetches(&b).len(), before);
}

#[test]
fn parts_are_read_while_the_stream_is_under_way() {
    let (_server, a, b, msg_id) = sent();
    // Answer the header request by hand, and nothing after it.
    let e = b
        .engine
        .stream_media(a.id(), msg_id.clone(), 1, vec![(0, 5000)])
        .unwrap();
    let (job, url, start, len) = e
        .iter()
        .find_map(|e| match e {
            Effect::DownloadRange {
                job,
                url,
                start,
                len,
                ..
            } => Some((*job, url.clone(), *start, *len)),
            _ => None,
        })
        .unwrap();
    let (status, body) = b.server.borrow().media_get_range(&url, start, len);
    let e = b.engine.on_downloaded(job, status, body);
    assert!(e.iter().any(ticket_ready(1)));
    let next = e.iter().find(|e| matches!(e, Effect::DownloadRange { .. }));
    assert!(next.is_some(), "the rest follows in the background");
    let content = video().content;
    let (len, read) = parts(&b, &a, &msg_id, &[(100, 5000)]);
    assert_eq!(len, content.len() as u64);
    assert_eq!(read[0], (100, content[100..5100].to_vec()));
    let beyond = b
        .engine
        .media_parts(a.id(), msg_id.clone(), vec![(1_200_000, 10)]);
    assert!(beyond.is_err(), "not fetched yet");
    assert!(
        b.engine.media_content(a.id(), msg_id.clone()).is_err(),
        "not kept yet"
    );

    // Locking drops the stream: its keys go, and a late answer is ignored.
    b.engine.lock();
    let Some(Effect::DownloadRange {
        job,
        url,
        start,
        len,
        ..
    }) = next.cloned()
    else {
        panic!()
    };
    let (status, body) = b.server.borrow().media_get_range(&url, start, len);
    assert!(b.engine.on_downloaded(job, status, body).is_empty());
}

#[test]
fn a_server_that_ignores_ranges_still_gets_the_video_kept() {
    let (server, a, mut b, msg_id) = sent();
    server.borrow_mut().ignore_ranges = true;
    let e = b
        .engine
        .stream_media(a.id(), msg_id.clone(), 3, vec![(0, 10)])
        .unwrap();
    b.pump(e);
    assert_eq!(fetches(&b).len(), 1);
    assert!(position(&b, ticket_ready(3)).is_some());
    assert_eq!(
        b.engine.media_content(a.id(), msg_id).unwrap(),
        video().content
    );
}

#[test]
fn a_tampered_segment_ends_the_stream_and_nothing_is_kept() {
    let (server, a, mut b, msg_id) = sent();
    {
        let mut s = server.borrow_mut();
        let blob = s.media.values_mut().next().unwrap();
        let bytes = blob.bytes.as_mut().unwrap();
        let at = HEADER_BYTES + 20 * SEALED as usize + 5;
        bytes[at] ^= 1;
    }
    let e = b
        .engine
        .stream_media(a.id(), msg_id.clone(), 4, vec![(0, 10)])
        .unwrap();
    b.pump(e);
    assert!(
        position(&b, ticket_ready(4)).is_some(),
        "the first segments were fine"
    );
    let failed = b.seen.iter().find_map(|e| match e {
        Effect::MediaFailed {
            msg_id: m, reason, ..
        } if *m == msg_id => Some(*reason),
        _ => None,
    });
    assert_eq!(failed, Some(MediaFailure::Corrupt));
    assert!(b.engine.media_content(a.id(), msg_id.clone()).is_err());
    assert!(
        server.borrow().media.values().all(|blob| !blob.deleted),
        "kept on the server"
    );
    assert!(
        b.engine.media_parts(a.id(), msg_id, vec![(0, 10)]).is_err(),
        "the stream is gone"
    );
}

#[test]
fn only_an_allowed_video_streams() {
    let (_server, a, b, msg_id) = sent();
    let e = b
        .engine
        .set_media_allowed(a.id(), MediaKind::Video, false, b.now)
        .unwrap();
    drop(e);
    assert!(
        b.engine
            .stream_media(a.id(), msg_id, 1, vec![(0, 10)])
            .is_err()
    );
}
