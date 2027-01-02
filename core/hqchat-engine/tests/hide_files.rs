//! Files in hide mode: nothing leaves the carrier. The gateway makes the
//! PUT and the GET, and a file's bytes cross the session's stream in the
//! room the requests of a burst have left, against the fake server's
//! gateway and its media domain.

mod support;

use hqchat_engine::{
    Attachment, Config, Delivery, Effect, MediaFailure, MediaKind, Message, Mode, OutgoingFile,
    ReportInput,
};
use support::{Client, FakeServer, config, photo, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

fn hidden(profile: &str) -> Config {
    Config {
        mode: Mode::Hide,
        ..config(profile)
    }
}

fn pass(clients: &mut [&mut Client], ms: i64) {
    for _ in 0..ms / 50 {
        for c in clients.iter_mut() {
            let now = c.now + 50;
            c.tick(now);
        }
        settle(clients);
    }
}

/// Lets time pass until `done`, `most` milliseconds at most; how long it took.
fn until(clients: &mut [&mut Client], most: i64, done: impl Fn(&[&mut Client]) -> bool) -> i64 {
    let mut waited = 0;
    while !done(clients) && waited < most {
        pass(clients, 250);
        waited += 250;
    }
    waited
}

/// The same with the second client's person in the app the whole time: a
/// file comes down in scrolls, and only fetches are left once they leave.
fn until_watching(
    clients: &mut [&mut Client],
    most: i64,
    done: impl Fn(&[&mut Client]) -> bool,
) -> i64 {
    let mut waited = 0;
    while !done(clients) && waited < most {
        let now = clients[1].now;
        let e = clients[1].engine.set_presence(true, now);
        clients[1].pump(e);
        pass(clients, 5_000);
        waited += 5_000;
    }
    waited
}

/// The same with both people in the app, as two who are talking are.
fn until_talking(
    clients: &mut [&mut Client],
    most: i64,
    done: impl Fn(&[&mut Client]) -> bool,
) -> i64 {
    let mut waited = 0;
    while !done(clients) && waited < most {
        for c in clients.iter_mut() {
            let e = c.engine.set_presence(true, c.now);
            c.pump(e);
        }
        pass(clients, 5_000);
        waited += 5_000;
    }
    waited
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

/// A hidden `a` and a hidden `b`, friends whose session is answered, each
/// taking photos from the other.
fn pair() -> (Server, Client, Client) {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in_with(&server, "b", hidden("b"));
    Client::befriend(&mut a, &mut b);
    for (from, to, word) in [(0, 1, "hi"), (1, 0, "hey")] {
        let mut both = [&mut a, &mut b];
        let e = both[from]
            .engine
            .send_text(both[to].id(), word.into(), both[from].now)
            .unwrap();
        both[from].pump(e);
        // A first message between two apps nobody touches takes minutes:
        // these two are in the app.
        let waited = until_talking(&mut both, 300_000, |c| !texts(c[to], c[from]).is_empty());
        assert!(waited < 300_000, "\"{word}\" never arrived");
    }
    for (c, from) in [(0, 1), (1, 0)] {
        let both = [&mut a, &mut b];
        let e = both[c]
            .engine
            .set_media_allowed(both[from].id(), MediaKind::Image, true, both[c].now)
            .unwrap();
        both[c].pump(e);
    }
    (server, a, b)
}

/// A file of `kind` and `bytes` bytes.
fn file(kind: MediaKind, bytes: u32) -> OutgoingFile {
    OutgoingFile {
        kind,
        content: (0..bytes).map(|i| (i % 251) as u8).collect(),
        ..photo()
    }
}

fn send_photo(a: &mut Client, b: &Client) -> Message {
    send_file(a, b, photo())
}

fn send_file(a: &mut Client, b: &Client, file: OutgoingFile) -> Message {
    let e = a.engine.send_file(b.id(), file, a.now).unwrap();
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

fn received(c: &Client) -> Option<Message> {
    c.seen.iter().rev().find_map(|e| match e {
        Effect::MessageAdded(m) if !m.outgoing && m.attachment.is_some() => Some(m.clone()),
        _ => None,
    })
}

fn ready(c: &Client, msg_id: &str) -> bool {
    c.seen
        .iter()
        .any(|e| matches!(e, Effect::MediaReady { msg_id: m, .. } if m == msg_id))
}

fn failure(c: &Client, msg_id: &str) -> Option<MediaFailure> {
    c.seen.iter().rev().find_map(|e| match e {
        Effect::MediaFailed {
            msg_id: m, reason, ..
        } if m == msg_id => Some(*reason),
        _ => None,
    })
}

fn status(c: &Client, peer: &Client, msg_id: &str) -> Option<Delivery> {
    c.engine
        .history(peer.id(), None, 100)
        .unwrap()
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .and_then(|m| m.delivery)
}

/// Whether the shell was ever asked for a transfer of its own.
fn asked_the_shell(c: &Client) -> bool {
    c.seen
        .iter()
        .any(|e| matches!(e, Effect::Upload { .. } | Effect::Download { .. }))
}

/// The bodies posted since `from`, in bytes.
fn posted(c: &Client, from: usize) -> Vec<usize> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::Carry { body, .. } => Some(body.len()),
            _ => None,
        })
        .skip(from)
        .collect()
}

#[test]
fn a_photo_goes_up_and_comes_down_inside_the_carrier() {
    let (server, mut a, mut b) = pair();
    let before = posted(&a, 0).len();
    let mine = send_photo(&mut a, &b);
    let waited = until(&mut [&mut a, &mut b], 300_000, |c| {
        received(c[1]).is_some_and(|m| ready(c[1], &m.msg_id))
    });
    assert!(waited < 300_000, "the photo never arrived");
    let theirs = received(&b).unwrap();
    assert_eq!(
        b.engine
            .media_content(a.id(), theirs.msg_id.clone())
            .unwrap(),
        photo().content
    );
    assert!(matches!(
        status(&a, &b, &mine.msg_id),
        Some(Delivery::Sent | Delivery::Delivered)
    ));
    // Neither shell made a request of its own for it: no connection to the
    // upload host or the media domain, as large as the file.
    assert!(!asked_the_shell(&a) && !asked_the_shell(&b));
    // What went up went in requests the size the rule drew: none over the
    // largest a page's request can be.
    let sizes = posted(&a, before);
    let up: usize = sizes.iter().sum();
    assert!(up > photo().content.len(), "{up} bytes for the file");
    assert!(sizes.iter().all(|s| *s <= 256 * 1024), "{sizes:?}");
    drop(server);
}

#[test]
fn a_reported_file_goes_up_inside_the_carrier_too() {
    let (server, mut a, mut b) = pair();
    send_photo(&mut a, &b);
    let waited = until(&mut [&mut a, &mut b], 300_000, |c| {
        received(c[1]).is_some_and(|m| ready(c[1], &m.msg_id))
    });
    assert!(waited < 300_000, "the photo never arrived");
    let theirs = received(&b).unwrap();

    let e = b.engine.report(ReportInput {
        peer: a.id(),
        group: None,
        reason: "sexual".into(),
        msg_id: Some(theirs.msg_id.clone()),
        note: None,
        block: false,
    });
    b.pump(e);
    let waited = until_talking(&mut [&mut a, &mut b], 300_000, |_| {
        !server.borrow().reports.is_empty()
    });
    assert!(waited < 300_000, "the report was never filed");

    let s = server.borrow();
    let filed = s.reports.last().unwrap();
    assert_eq!(filed["messageId"], theirs.msg_id.as_str());
    let blob = filed["evidenceBlob"].as_str().expect("names a blob");
    let sealed = s.media[blob].bytes.clone().expect("uploaded");
    let key = support::moderator();
    let opened = hqchat_protocol::evidence::open(&sealed, &key.public, &key.secret).unwrap();
    assert_eq!(*opened.file, photo().content);
    // The shell made no request of its own for it, and keeps no copy.
    assert!(!asked_the_shell(&b));
    assert!(
        hqchat_engine::Store::list(&*b.store, "report/".into()).is_empty(),
        "the reporter keeps no copy"
    );
}

#[test]
fn a_message_written_while_a_file_goes_up_does_not_wait_behind_it() {
    let (_server, mut a, mut b) = pair();
    // Three megabytes: a dozen posts, each the size of a page.
    let mine = send_file(&mut a, &b, file(MediaKind::Image, 3_000_000));
    // One burst in: the upload is under way.
    pass(&mut [&mut a, &mut b], 1_000);
    assert_ne!(status(&a, &b, &mine.msg_id), Some(Delivery::Sent));
    let e = a
        .engine
        .send_text(b.id(), "meanwhile".into(), a.now)
        .unwrap();
    a.pump(e);
    let waited = until(&mut [&mut a, &mut b], 60_000, |c| {
        texts(c[1], c[0]).contains(&"meanwhile".to_owned())
    });
    // A burst or two: the deadline, and the next request the friend makes.
    assert!(waited < 60_000);
    assert!(
        received(&b).is_none(),
        "the text arrived before the file's message"
    );
    // And the file follows, whole.
    let waited = until_watching(&mut [&mut a, &mut b], 600_000, |c| {
        received(c[1]).is_some_and(|m| ready(c[1], &m.msg_id))
    });
    assert!(waited < 600_000, "the file never arrived");
    let theirs = received(&b).unwrap();
    assert_eq!(
        b.engine.media_content(a.id(), theirs.msg_id).unwrap().len(),
        3_000_000
    );
}

#[test]
fn a_session_that_ends_fails_the_upload_and_the_next_link_takes_it_up_again() {
    let (server, mut a, mut b) = pair();
    let mine = send_file(&mut a, &b, file(MediaKind::Image, 3_000_000));
    pass(&mut [&mut a, &mut b], 1_000);
    // The gateway forgets every session: the upload under way is lost.
    let dropped = server.borrow_mut().hide_forget();
    for (req, status, body) in dropped {
        let now = a.now;
        let e = a.engine.on_http(req, status, body.clone(), now);
        a.pump(e);
    }
    let waited = until_watching(&mut [&mut a, &mut b], 600_000, |c| {
        received(c[1]).is_some_and(|m| ready(c[1], &m.msg_id))
    });
    assert!(waited < 600_000, "the photo never arrived on the new link");
    // The broker's acknowledgement rides the sender's next requests.
    pass(&mut [&mut a, &mut b], 40_000);
    let sent = status(&a, &b, &mine.msg_id);
    assert!(
        matches!(sent, Some(Delivery::Sent | Delivery::Delivered)),
        "{sent:?}"
    );
    assert!(!asked_the_shell(&a) && !asked_the_shell(&b));
}

#[test]
fn a_gateway_that_carries_no_file_gets_none_and_nothing_goes_around_it() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hide();
    server.borrow_mut().gate().files = false;
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let e = a.engine.send_text(b.id(), "hi".into(), a.now).unwrap();
    a.pump(e);
    until(&mut [&mut a, &mut b], 120_000, |c| {
        !texts(c[1], c[0]).is_empty()
    });
    let e = b.engine.send_text(a.id(), "hey".into(), b.now).unwrap();
    b.pump(e);
    until(&mut [&mut a, &mut b], 120_000, |c| {
        !texts(c[0], c[1]).is_empty()
    });
    let e = a
        .engine
        .set_media_allowed(b.id(), MediaKind::Image, true, a.now)
        .unwrap();
    a.pump(e);

    // Sending: the upload fails as on a network that is down.
    let mine = send_photo(&mut a, &b);
    pass(&mut [&mut a, &mut b], 10_000);
    assert_eq!(status(&a, &b, &mine.msg_id), Some(Delivery::Failed));
    // Fetching: the friend in speed mode sends one, and it cannot be had.
    let e = b.engine.send_file(a.id(), photo(), b.now).unwrap();
    b.pump(e);
    let waited = until(&mut [&mut a, &mut b], 120_000, |c| {
        received(c[0]).is_some_and(|m| failure(c[0], &m.msg_id).is_some())
    });
    assert!(waited < 120_000);
    let theirs = received(&a).unwrap();
    assert_eq!(failure(&a, &theirs.msg_id), Some(MediaFailure::Network));
    assert!(!asked_the_shell(&a), "never by a connection of its own");
}

#[test]
fn a_file_the_person_asks_for_opens_a_page_and_one_that_arrives_does_not() {
    let (_server, mut a, mut b) = pair();
    let e = b
        .engine
        .set_media_allowed(a.id(), MediaKind::Video, true, b.now)
        .unwrap();
    b.pump(e);
    // Long enough for both to have left the app: fetches only from here.
    pass(&mut [&mut a, &mut b], 200_000);

    // A photo is fetched because its message arrived: the receiver's
    // requests stay those of an app nobody touches.
    let before = posted(&b, 0).len();
    let _ = send_photo(&mut a, &b);
    let waited = until(&mut [&mut a, &mut b], 900_000, |c| {
        received(c[1]).is_some_and(|m| ready(c[1], &m.msg_id))
    });
    assert!(waited < 900_000, "the photo never arrived");
    let sizes = posted(&b, before);
    assert!(sizes.iter().all(|s| *s <= 3_037), "{sizes:?}");

    // A video waits for a tap, and the tap opens a page within the deadline.
    pass(&mut [&mut a, &mut b], 200_000);
    let _ = send_file(&mut a, &b, file(MediaKind::Video, 400_000));
    let video = |c: &Client| {
        received(c).filter(|m| {
            matches!(&m.attachment, Some(Attachment::Media(media)) if media.kind == MediaKind::Video)
        })
    };
    let waited = until(&mut [&mut a, &mut b], 900_000, |c| video(c[1]).is_some());
    assert!(waited < 900_000, "the video's message never arrived");
    pass(&mut [&mut a, &mut b], 200_000);
    let theirs = video(&b).unwrap();
    assert!(
        !ready(&b, &theirs.msg_id),
        "nothing is fetched before the tap"
    );
    let before = posted(&b, 0).len();
    let e = b.engine.fetch_media(a.id(), theirs.msg_id.clone()).unwrap();
    b.pump(e);
    pass(&mut [&mut a, &mut b], 3_050 + 3_120);
    let page: usize = posted(&b, before).iter().sum();
    assert!(page >= 100_000, "{page}");
    let waited = until(&mut [&mut a, &mut b], 300_000, |c| {
        ready(c[1], &theirs.msg_id)
    });
    assert!(waited < 300_000, "the video never arrived");
}
