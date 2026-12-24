//! Files in a group: one sealed blob, uploaded once; its pointer goes to each
//! member like any message. Nobody deletes it: it lapses on the server.

mod support;

use hqchat_engine::{Attachment, Delivery, Effect, MediaKind, Message, Method, ReportInput};
use support::{Client, FakeServer, NOW, photo, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

fn sync(c: &mut Client) {
    c.start(c.now);
}

fn run(c: &mut Client, effects: Result<Vec<Effect>, hqchat_engine::CoreError>) {
    c.pump(effects.unwrap());
}

fn create(a: &mut Client, name: &str) -> String {
    let e = a.engine.create_group(name.into());
    run(a, e);
    a.engine.groups().last().unwrap().id.clone()
}

fn join(admin: &mut Client, friend: &mut Client, gid: &str) {
    let e = admin.engine.invite_to_group(gid.into(), friend.id());
    run(admin, e);
    sync(friend);
    let e = friend.engine.accept_group(gid.into());
    run(friend, e);
    sync(admin);
    settle(&mut [admin, friend]);
}

fn everyone(clients: &mut [&mut Client]) {
    for c in clients.iter_mut() {
        sync(c);
    }
    settle(clients);
}

/// Ana's group with Bo and Cy, who are each her friend and not each other's.
fn trio() -> (Server, Client, Client, Client, String) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let mut c = Client::signed_in(&server, "c");
    Client::befriend(&mut a, &mut b);
    Client::befriend(&mut a, &mut c);
    let gid = create(&mut a, "trip");
    join(&mut a, &mut b, &gid);
    join(&mut a, &mut c, &gid);
    everyone(&mut [&mut a, &mut b, &mut c]);
    (server, a, b, c, gid)
}

/// Lets `c` take photos from `from`, a friend or not.
fn allow_photos(c: &mut Client, from: &Client) {
    let e = c
        .engine
        .set_media_allowed(from.id(), MediaKind::Image, true, c.now)
        .unwrap();
    c.pump(e);
}

/// Sends the photo to the group; returns the message as it first showed.
fn send_photo(c: &mut Client, gid: &str) -> Message {
    let e = c
        .engine
        .send_group_file(gid.into(), photo(), c.now)
        .unwrap();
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

fn say(c: &mut Client, gid: &str, text: &str) {
    let e = c
        .engine
        .send_group_text(gid.into(), text.into(), c.now)
        .unwrap();
    c.pump(e);
}

fn history(c: &Client, gid: &str) -> Vec<Message> {
    c.engine.group_history(gid.into(), None, 200).unwrap()
}

fn message(c: &Client, gid: &str, msg_id: &str) -> Message {
    history(c, gid)
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .expect("the message is kept")
}

fn preview(m: &Message) -> Vec<u8> {
    match &m.attachment {
        Some(Attachment::Media(summary)) => summary.preview.clone(),
        other => panic!("no media: {other:?}"),
    }
}

fn content(c: &Client, gid: &str, msg_id: &str) -> Result<Vec<u8>, hqchat_engine::CoreError> {
    c.engine.group_media_content(gid.into(), msg_id.into())
}

fn ready(c: &Client, msg_id: &str) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::MediaReady { msg_id: m, .. } if m == msg_id))
        .count()
}

fn downloads(c: &Client) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::Download { .. }))
        .count()
}

fn requests(server: &Server, path: &str) -> usize {
    server
        .borrow()
        .log
        .iter()
        .filter(|(m, p)| *m == Method::Post && p == path)
        .count()
}

/// The sealed files `c` keeps.
fn files_kept(c: &Client) -> usize {
    c.store
        .snapshot()
        .keys()
        .filter(|k| k.starts_with("media/"))
        .count()
}

#[test]
fn a_photo_to_a_group_is_uploaded_once_and_every_member_opens_it() {
    let (server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut b, &a);
    allow_photos(&mut c, &a);

    let mine = send_photo(&mut a, &gid);
    assert_eq!(mine.group.as_deref(), Some(gid.as_str()));
    assert_eq!(mine.delivery, Some(Delivery::Sending));
    assert_eq!(
        content(&a, &gid, &mine.msg_id).unwrap(),
        photo().content,
        "the sender reads its own copy at once"
    );
    settle(&mut [&mut a, &mut b, &mut c]);

    assert_eq!(requests(&server, "/media/upload"), 1, "one blob for all");
    assert_eq!(server.borrow().media.len(), 1);
    for x in [&b, &c] {
        let got = message(x, &gid, &mine.msg_id);
        assert_eq!(got.peer, a.id());
        assert_eq!(preview(&got), photo().preview);
        assert_eq!(ready(x, &mine.msg_id), 1, "fetched as it arrived");
        assert_eq!(content(x, &gid, &mine.msg_id).unwrap(), photo().content);
        assert_eq!(files_kept(x), 1);
    }
    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (2, 2));

    // The first to fetch does not take it from the others: nobody deletes.
    assert_eq!(requests(&server, "/media/delete"), 0);
    let s = server.borrow();
    let blob = s.media.values().next().unwrap();
    assert!(blob.bytes.is_some() && !blob.deleted);
}

#[test]
fn a_photo_reported_from_a_group_reaches_the_operator_sealed() {
    use base64::Engine as _;
    let (server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut b, &a);
    let mine = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);

    let e = b.engine.report(ReportInput {
        peer: a.id(),
        group: Some(gid.clone()),
        reason: "sexual".into(),
        msg_id: Some(mine.msg_id.clone()),
        note: None,
        block: false,
    });
    b.pump(e);
    let s = server.borrow();
    let filed = s.reports.last().expect("filed");
    assert_eq!(filed["group"], gid.as_str());
    assert_eq!(filed["messageId"], mine.msg_id.as_str());
    assert!(filed.get("excerpt").is_none(), "a file is never quoted");
    let sealed = base64::engine::general_purpose::STANDARD
        .decode(filed["evidence"].as_str().unwrap())
        .unwrap();
    let key = support::moderator();
    let opened = hqchat_protocol::evidence::open(&sealed, &key.public, &key.secret).unwrap();
    assert_eq!(*opened.file, photo().content);
}

#[test]
fn a_members_file_waits_until_this_user_allows_their_media() {
    let (_server, mut a, mut b, mut c, gid) = trio();

    // Bo and Cy are not friends; nobody allowed anything.
    let from_bo = send_photo(&mut b, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    for x in [&a, &c] {
        let got = message(x, &gid, &from_bo.msg_id);
        assert!(
            preview(&got).is_empty(),
            "a preview is untrusted until allowed"
        );
        assert_eq!(downloads(x), 0, "and nothing is fetched");
        assert!(content(x, &gid, &from_bo.msg_id).is_err());
    }
    assert!(
        c.engine
            .fetch_group_media(gid.clone(), from_bo.msg_id.clone())
            .is_err(),
        "not on a tap either"
    );

    // Cy allows photos from Bo, who is no friend: what came is fetched.
    allow_photos(&mut c, &b);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(ready(&c, &from_bo.msg_id), 1);
    assert_eq!(
        preview(&message(&c, &gid, &from_bo.msg_id)),
        photo().preview
    );
    assert_eq!(content(&c, &gid, &from_bo.msg_id).unwrap(), photo().content);
    // Ana said nothing about Bo's photos.
    assert!(preview(&message(&a, &gid, &from_bo.msg_id)).is_empty());

    // It is said of one person, not of the group: Ana's photo still waits.
    let from_ana = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert!(preview(&message(&c, &gid, &from_ana.msg_id)).is_empty());
    assert_eq!(ready(&c, &from_ana.msg_id), 0);
    // And it holds wherever Bo writes: someone unknown gets no say.
    assert!(
        c.engine
            .set_media_allowed("ab".repeat(32), MediaKind::Image, true, NOW)
            .is_err()
    );
}

#[test]
fn an_upload_that_failed_goes_again_and_words_written_meanwhile_are_not_missed() {
    let (server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut b, &a);
    allow_photos(&mut c, &a);

    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Failed));
    assert_eq!((sent.delivered, sent.recipients), (0, 2));
    assert!(history(&b, &gid).is_empty(), "no pointer without its blob");

    say(&mut a, &gid, "a photo is coming");
    settle(&mut [&mut a, &mut b, &mut c]);

    server.borrow_mut().fail_put = None;
    let e = a.engine.retry(mine.msg_id.clone(), a.now);
    a.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!((sent.delivered, sent.recipients), (2, 2));
    say(&mut a, &gid, "there it is");
    settle(&mut [&mut a, &mut b, &mut c]);
    for x in [&b, &c] {
        let got = history(x, &gid);
        assert_eq!(got.len(), 3);
        assert!(
            got.iter().all(|m| m.missed == 0),
            "the file is counted when it goes, not when it was chosen"
        );
        assert_eq!(content(x, &gid, &mine.msg_id).unwrap(), photo().content);
    }
}

#[test]
fn someone_removed_while_a_file_uploads_gets_no_pointer() {
    let (server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut b, &a);
    allow_photos(&mut c, &a);
    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);

    let e = a.engine.remove_from_group(gid.clone(), c.id());
    run(&mut a, e);
    everyone(&mut [&mut a, &mut b, &mut c]);

    server.borrow_mut().fail_put = None;
    let e = a.engine.retry(mine.msg_id.clone(), a.now);
    a.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!(
        (sent.delivered, sent.recipients),
        (1, 1),
        "sealed for those in the group when it went"
    );
    assert_eq!(history(&b, &gid).len(), 1);
    assert!(history(&c, &gid).is_empty());
}

#[test]
fn a_file_chosen_in_a_group_this_user_then_left_is_not_uploaded() {
    let (server, mut a, mut b, mut c, gid) = trio();
    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut b, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    let e = b.engine.leave_group(gid.clone(), NOW);
    run(&mut b, e);
    settle(&mut [&mut a, &mut b, &mut c]);

    server.borrow_mut().fail_put = None;
    let uploads = requests(&server, "/media/upload");
    let e = b.engine.retry(mine.msg_id.clone(), b.now);
    b.pump(e);
    sync(&mut b);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(requests(&server, "/media/upload"), uploads);
    assert_eq!(
        message(&b, &gid, &mine.msg_id).delivery,
        Some(Delivery::Failed)
    );
    // Asked again, it still has nowhere to go and does not show as sent.
    let e = b.engine.retry(mine.msg_id.clone(), b.now);
    assert!(
        !e.iter().any(|e| matches!(e, Effect::MessageStatus { .. })),
        "nothing is tried: there is no pointer to seal"
    );
    b.pump(e);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(requests(&server, "/media/upload"), uploads);
    assert_eq!(
        message(&b, &gid, &mine.msg_id).delivery,
        Some(Delivery::Failed)
    );
    assert!(history(&a, &gid).is_empty());
}

#[test]
fn a_file_to_a_group_of_one_stays_on_this_device() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let gid = create(&mut a, "notes");
    let mine = send_photo(&mut a, &gid);
    settle(&mut [&mut a]);
    assert_eq!(requests(&server, "/media/upload"), 0, "nobody to fetch it");
    assert_eq!(content(&a, &gid, &mine.msg_id).unwrap(), photo().content);
    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Sent));
    assert_eq!((sent.delivered, sent.recipients), (0, 0));
}

#[test]
fn forgetting_a_group_removes_its_files() {
    let (_server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut c, &a);
    let theirs = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    let mine = send_photo(&mut c, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(ready(&c, &theirs.msg_id), 1);
    assert_eq!(files_kept(&c), 2, "the one received and the one sent");

    let e = c.engine.leave_group(gid.clone(), NOW);
    run(&mut c, e);
    settle(&mut [&mut a, &mut b, &mut c]);
    assert_eq!(
        content(&c, &gid, &mine.msg_id).unwrap(),
        photo().content,
        "what was said stays readable after leaving"
    );
    let e = c.engine.forget_group(gid.clone());
    run(&mut c, e);
    assert_eq!(files_kept(&c), 0);
    assert!(content(&c, &gid, &mine.msg_id).is_err());
}

#[test]
fn a_file_is_there_again_at_the_next_launch_and_an_upload_goes_on() {
    let (server, mut a, mut b, mut c, gid) = trio();
    allow_photos(&mut b, &a);
    server.borrow_mut().fail_put = Some(503);
    let mine = send_photo(&mut a, &gid);
    settle(&mut [&mut a, &mut b, &mut c]);
    server.borrow_mut().fail_put = None;

    // The app is closed and opened: the file still to upload is taken up.
    a.engine =
        hqchat_engine::Engine::new(support::config("a"), a.vault.clone(), a.store.clone()).unwrap();
    let e = a.engine.unlock(NOW).unwrap();
    a.pump(e);
    sync(&mut a);
    settle(&mut [&mut a, &mut b, &mut c]);

    let sent = message(&a, &gid, &mine.msg_id);
    assert_eq!(sent.delivery, Some(Delivery::Delivered));
    assert_eq!(content(&b, &gid, &mine.msg_id).unwrap(), photo().content);
    assert_eq!(requests(&server, "/media/delete"), 0);
}
