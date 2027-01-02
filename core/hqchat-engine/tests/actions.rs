//! A command that takes up a user action is numbered, and the answer to the
//! action carries the number: an app that has two of one kind under way
//! gives each its own answer, in whatever order the server replies.

mod support;

use hqchat_engine::{Action, Effect, MediaKind, ReportInput};
use support::{Client, FakeServer, ask_of, photo, settle};

/// The answers to actions in `effects`: (action, number, status), status 200
/// for one the server accepted.
fn answers(effects: &[Effect]) -> Vec<(Action, u64, u16)> {
    effects
        .iter()
        .filter_map(|e| match e {
            Effect::ActionDone { action, ask } => Some((*action, *ask, 200)),
            Effect::ActionFailed {
                action,
                ask,
                status,
                ..
            } => Some((*action, *ask, *status)),
            _ => None,
        })
        .collect()
}

fn named(
    server: &std::rc::Rc<std::cell::RefCell<FakeServer>>,
    profile: &str,
    name: &str,
) -> Client {
    let mut c = Client::signed_in(server, profile);
    let e = c.engine.set_username(name.into());
    c.pump(e);
    c
}

#[test]
fn two_actions_of_one_kind_get_their_own_answer_when_the_answers_cross() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let _bob = named(&server, "b", "bob");

    let mut first = a.engine.invite("bob".into());
    let mut second = a.engine.invite("nobody".into());
    let (one, two) = (
        ask_of(&first, Action::Invite),
        ask_of(&second, Action::Invite),
    );
    assert!(one != 0 && two != 0 && one != two, "{one} {two}");

    // The server answers the second before the first.
    let to_first = a.ask(&mut first).unwrap();
    let to_second = a.ask(&mut second).unwrap();
    let e = a.hear(to_second);
    assert_eq!(answers(&e), [(Action::Invite, two, 404)]);
    let e = a.hear(to_first);
    assert_eq!(answers(&e), [(Action::Invite, one, 200)]);
}

#[test]
fn an_action_sent_again_under_a_new_session_keeps_its_number() {
    let server = FakeServer::shared();
    let mut c = Client::signed_in(&server, "a");
    server.borrow_mut().lapse_sessions();
    c.now += 2 * 3600 * 1000;
    c.seen.clear();

    let e = c.engine.set_username("alice".into());
    let ask = ask_of(&e, Action::SetUsername);
    c.pump(e);
    assert_eq!(
        answers(&c.seen)
            .into_iter()
            .filter(|(a, ..)| *a == Action::SetUsername)
            .collect::<Vec<_>>(),
        [(Action::SetUsername, ask, 200)],
        "refused once, sent again, and answered under the number it began with"
    );
}

#[test]
fn an_action_that_waited_for_a_sign_in_that_failed_fails_under_its_number() {
    let server = FakeServer::shared();
    let mut c = Client::signed_in(&server, "a");
    server.borrow_mut().lapse_sessions();
    server.borrow_mut().origin = Some("https://elsewhere.test".into());
    c.now += 2 * 3600 * 1000;
    c.seen.clear();

    let e = c.engine.set_username("alice".into());
    let ask = ask_of(&e, Action::SetUsername);
    c.pump(e);
    assert!(
        answers(&c.seen).contains(&(Action::SetUsername, ask, 401)),
        "{:?}",
        answers(&c.seen)
    );
}

#[test]
fn what_the_core_does_on_its_own_carries_no_number() {
    let server = FakeServer::shared();
    let c = Client::signed_in(&server, "a");
    let own: Vec<_> = answers(&c.seen);
    assert!(
        own.contains(&(Action::PublishPrekeys, 0, 200)),
        "the prekeys go up at sign-in, for no command: {own:?}"
    );
    assert!(own.iter().all(|(_, ask, _)| *ask == 0), "{own:?}");

    // Nor does what a later call leads to once its own command is served.
    let mut c = c;
    let e = c.engine.set_username("alice".into());
    c.pump(e);
    let e = c.engine.tick(c.now + 1);
    assert!(answers(&e).is_empty());
}

fn report(peer: &Client, msg_id: Option<&str>, block: bool) -> ReportInput {
    ReportInput {
        peer: peer.id(),
        group: None,
        reason: "spam".into(),
        msg_id: msg_id.map(Into::into),
        note: None,
        block,
    }
}

#[test]
fn a_report_the_core_refuses_fails_under_the_number_it_was_given() {
    let server = FakeServer::shared();
    let a = Client::signed_in(&server, "a");
    let b = Client::signed_in(&server, "b");

    // Not a friend: nothing goes to the server.
    let e = a.engine.report(report(&b, None, false));
    let ask = ask_of(&e, Action::Report);
    assert!(ask != 0);
    assert_eq!(answers(&e), [(Action::Report, ask, 0)]);
    assert!(!e.iter().any(|e| matches!(e, Effect::Http { .. })));
}

#[test]
fn a_report_that_blocks_answers_both_under_the_reports_number() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    a.seen.clear();

    let e = a.engine.report(report(&b, None, true));
    let ask = ask_of(&e, Action::Report);
    a.pump(e);
    assert_eq!(
        answers(&a.seen),
        [(Action::Report, ask, 200), (Action::Block, ask, 200)]
    );
}

#[test]
fn a_report_with_a_file_is_answered_under_its_number_once_the_file_is_up() {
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
        .set_media_allowed(a.id(), MediaKind::Image, true, b.now)
        .unwrap();
    b.pump(e);
    let e = a.engine.send_file(b.id(), photo(), a.now).unwrap();
    a.pump(e);
    settle(&mut [&mut a, &mut b]);
    let msg = b
        .engine
        .history(a.id(), None, 10)
        .unwrap()
        .into_iter()
        .find(|m| !m.outgoing && m.attachment.is_some())
        .unwrap()
        .msg_id;

    // Another command is served between the report and its file's upload.
    b.seen.clear();
    let e = b.engine.report(report(&a, Some(&msg), false));
    let ask = ask_of(&e, Action::Report);
    let other = b.engine.set_username("bea".into());
    assert!(ask_of(&other, Action::SetUsername) != ask);
    b.pump(other);
    b.pump(e);
    let of_report: Vec<_> = answers(&b.seen)
        .into_iter()
        .filter(|(a, ..)| *a == Action::Report)
        .collect();
    assert_eq!(of_report, [(Action::Report, ask, 200)]);

    // And a storage that refuses the file fails the report under its own.
    b.seen.clear();
    server.borrow_mut().fail_put = Some(503);
    let e = b.engine.report(report(&a, Some(&msg), false));
    let ask = ask_of(&e, Action::Report);
    b.pump(e);
    assert_eq!(answers(&b.seen), [(Action::Report, ask, 503)]);
}

#[test]
fn a_group_action_is_numbered_like_any_other() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    a.seen.clear();
    let e = a.engine.create_group("family".into()).unwrap();
    let ask = ask_of(&e, Action::GroupCreate);
    assert!(ask != 0);
    a.pump(e);
    assert!(answers(&a.seen).contains(&(Action::GroupCreate, ask, 200)));

    // A command the core refuses outright starts nothing.
    assert!(a.engine.leave_group("not-a-group".into(), a.now).is_err());
}
