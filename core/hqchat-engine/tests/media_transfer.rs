//! Files end to end: sealed, uploaded, sent, fetched from the media domain,
//! checked, deleted from the server and kept sealed on the device.

mod support;

use hqchat_engine::Store as _;
use hqchat_engine::{
    Attachment, CoreError, Delivery, Effect, FileSource, MediaFailure, MediaKind, Message, Method,
    OutgoingFile,
};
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
    assert!(put.0.starts_with("https://media.test/up/"));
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

// ---- A file read a piece at a time -------------------------------------------

/// A file on the disk as a shell gives it: `total` bytes are promised, the
/// bytes come in reads of at most `most`, and a read can fail or the file
/// end early.
struct Disk {
    bytes: Vec<u8>,
    at: usize,
    total: u64,
    most: usize,
    fails_at: Option<usize>,
    reads: usize,
}

impl Disk {
    fn of(bytes: Vec<u8>, most: usize) -> Self {
        Disk {
            total: bytes.len() as u64,
            bytes,
            at: 0,
            most,
            fails_at: None,
            reads: 0,
        }
    }
}

impl FileSource for Disk {
    fn total(&self) -> u64 {
        self.total
    }

    fn read(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        self.reads += 1;
        if self.fails_at.is_some_and(|at| self.at >= at) {
            return Err("the card was pulled".into());
        }
        let n = buf.len().min(self.most).min(self.bytes.len() - self.at);
        buf[..n].copy_from_slice(&self.bytes[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

/// A film of `len` bytes that no two runs of share: what `photo` says of a
/// picture, with these bytes to read.
fn film(len: usize) -> (OutgoingFile, Vec<u8>) {
    let bytes: Vec<u8> = (0..len).map(|i| (i * 31 % 251) as u8).collect();
    let file = OutgoingFile {
        content: Vec::new(),
        ..photo()
    };
    (file, bytes)
}

/// The keys of the sealed files `c` keeps.
fn kept_files(c: &Client) -> Vec<String> {
    c.store
        .snapshot()
        .into_keys()
        .filter(|k| k.contains("/media/") || k.starts_with("media/"))
        .filter(|k| !k.ends_with("uploads") && !k.ends_with("allowed"))
        .collect()
}

#[test]
fn a_long_file_is_read_sealed_and_kept_a_run_at_a_time() {
    let (server, mut a, mut b) = pair();
    let before = kept_files(&a);
    // Over two runs of the store, in reads that line up with nothing.
    let (file, bytes) = film(2 * 1024 * 1024 + 300_000);
    let mut disk = Disk::of(bytes.clone(), 50_001);
    let e = a
        .engine
        .send_file_from(b.id(), file, &mut disk, a.now)
        .unwrap();
    let mine = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.clone()),
            _ => None,
        })
        .unwrap();
    assert!(disk.reads > 40, "read in pieces: {}", disk.reads);
    // The blob went to the store in three writes, none of them the whole.
    let kept: Vec<String> = kept_files(&a)
        .into_iter()
        .filter(|k| !before.contains(k))
        .collect();
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(a.store.writes_to(&kept[0]), 3);
    // The sender reads its own copy, and the upload names the store's key.
    assert_eq!(
        a.engine.media_content(b.id(), mine.msg_id.clone()).unwrap(),
        bytes
    );
    a.pump(e);
    let named = a.seen.iter().find_map(|e| match e {
        Effect::Upload { key, msg_id, .. } => Some((key.clone(), msg_id.clone())),
        _ => None,
    });
    // The upload names the blob and the message it is the file of.
    assert_eq!(named, Some((kept[0].clone(), Some(mine.msg_id.clone()))));
    assert_eq!(requests(&server, "/media/upload"), 1);

    // The friend, who takes pictures from this one on arrival, gets the
    // same bytes.
    settle(&mut [&mut a, &mut b]);
    let got = last_received(&b);
    assert_eq!(ready(&b, &got.msg_id), 1);
    assert_eq!(b.engine.media_content(a.id(), got.msg_id).unwrap(), bytes);
}

/// What `a` holds once a send was refused: no new file, no new message.
fn nothing_kept(a: &Client, b: &Client, files: &[String], messages: usize) {
    assert_eq!(kept_files(a), files);
    assert_eq!(a.engine.history(b.id(), None, 100).unwrap().len(), messages);
}

#[test]
fn a_file_that_cannot_be_read_to_its_end_leaves_nothing() {
    let (server, mut a, b) = pair();
    let files = kept_files(&a);
    let messages = a.engine.history(b.id(), None, 100).unwrap().len();
    let (file, bytes) = film(1_500_000);

    // A read fails past the first run, which the store already holds.
    let mut disk = Disk::of(bytes.clone(), 65_536);
    disk.fails_at = Some(1_200_000);
    let refused = a
        .engine
        .send_file_from(b.id(), file.clone(), &mut disk, a.now)
        .unwrap_err();
    assert!(
        matches!(&refused, CoreError::State(why) if why.contains("the card was pulled")),
        "{refused:?}"
    );
    nothing_kept(&a, &b, &files, messages);

    // The file is shorter, then longer, than it was said to be.
    for said in [bytes.len() as u64 + 1, bytes.len() as u64 - 1] {
        let mut disk = Disk::of(bytes.clone(), 65_536);
        disk.total = said;
        let refused = a
            .engine
            .send_file_from(b.id(), file.clone(), &mut disk, a.now)
            .unwrap_err();
        assert!(matches!(refused, CoreError::Protocol(_)), "{refused:?}");
        nothing_kept(&a, &b, &files, messages);
    }

    // The disk fills while the blob is written: after its first run, then
    // at its last.
    for writes in [1, 0] {
        a.store.fill_after(writes);
        let mut disk = Disk::of(bytes.clone(), 65_536);
        let refused = a
            .engine
            .send_file_from(b.id(), file.clone(), &mut disk, a.now)
            .unwrap_err();
        assert!(matches!(refused, CoreError::Store(_)), "{refused:?}");
        a.store.set_full(false);
        nothing_kept(&a, &b, &files, messages);
    }
    assert_eq!(requests(&server, "/media/upload"), 0);

    // The same file then goes.
    let mut disk = Disk::of(bytes, 65_536);
    let e = a
        .engine
        .send_file_from(b.id(), file, &mut disk, a.now)
        .unwrap();
    a.pump(e);
    assert_eq!(requests(&server, "/media/upload"), 1);
}

#[test]
fn what_a_file_says_of_itself_is_checked_before_a_byte_is_read() {
    let (_server, a, b) = pair();
    let files = kept_files(&a);
    let messages = a.engine.history(b.id(), None, 100).unwrap().len();
    let (mut file, bytes) = film(100_000);
    file.name = "n".repeat(300);
    let mut disk = Disk::of(bytes.clone(), 65_536);
    let refused = a
        .engine
        .send_file_from(b.id(), file, &mut disk, a.now)
        .unwrap_err();
    assert!(matches!(refused, CoreError::Protocol(_)), "{refused:?}");
    assert_eq!(disk.reads, 0);
    nothing_kept(&a, &b, &files, messages);

    // A file over the largest one is refused from its length alone.
    let (file, _) = film(0);
    let mut disk = Disk::of(bytes, 65_536);
    disk.total = 300 * 1024 * 1024;
    let refused = a
        .engine
        .send_file_from(b.id(), file, &mut disk, a.now)
        .unwrap_err();
    assert!(matches!(refused, CoreError::Protocol(_)), "{refused:?}");
    assert_eq!(disk.reads, 0);
}

#[test]
fn a_read_that_claims_more_than_it_was_given_room_for_is_no_read() {
    /// Says it filled more than the buffer holds.
    struct Liar;
    impl FileSource for Liar {
        fn total(&self) -> u64 {
            10
        }
        fn read(&mut self, buf: &mut [u8]) -> Result<usize, String> {
            Ok(buf.len() + 1)
        }
    }
    let (_server, a, b) = pair();
    let files = kept_files(&a);
    let messages = a.engine.history(b.id(), None, 100).unwrap().len();
    let (file, _) = film(0);
    let refused = a
        .engine
        .send_file_from(b.id(), file, &mut Liar, a.now)
        .unwrap_err();
    assert!(matches!(refused, CoreError::Protocol(_)), "{refused:?}");
    nothing_kept(&a, &b, &files, messages);
}

#[test]
fn an_upload_whose_blob_is_gone_from_the_store_fails_and_waits() {
    let (server, mut a, b) = pair();
    let before = kept_files(&a);
    let (file, bytes) = film(10_000);
    // The slot is asked for, and the blob is gone before the answer.
    let e = a
        .engine
        .send_file_from(b.id(), file, &mut Disk::of(bytes, 4096), a.now)
        .unwrap();
    let kept: Vec<String> = kept_files(&a)
        .into_iter()
        .filter(|k| !before.contains(k))
        .collect();
    a.store.delete(kept[0].clone());
    a.pump(e);
    assert_eq!(requests(&server, "/media/upload"), 1);
    assert!(
        !a.seen
            .iter()
            .any(|e| matches!(e, Effect::Upload { key, .. } if *key == kept[0]))
    );
    assert!(server.borrow().media.values().all(|m| m.bytes.is_none()));
}
