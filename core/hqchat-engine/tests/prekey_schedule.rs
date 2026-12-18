//! Protocol v3's prekey schedule end to end: the initiator checks what it
//! claims against the root the friend's id commits to and against its own
//! clock, the responder opens inits to the current period and, for a day,
//! to the previous one, and an init nobody can open any more is rebuilt.

mod forge;
mod support;

use forge::{ForgedInit, conn_of, publish_bytes};
use hqchat_engine::{CloseReason, Delivery, Effect};
use hqchat_protocol::prekey_schedule::{self, PREKEY_GRACE_SECONDS};
use support::{Client, EPOCH, FakeServer, NOW, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

/// When period `index` of an identity created at `NOW` starts, in ms.
fn start_ms(index: u32) -> i64 {
    i64::try_from(prekey_schedule::start(EPOCH, index).unwrap()).unwrap() * 1000
}

const HOUR_MS: i64 = 3_600_000;

fn pair() -> (Server, Client, Client) {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    settle(&mut [&mut a, &mut b]);
    (server, a, b)
}

fn send(c: &mut Client, to: &Client, text: &str) -> String {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
    let msg_id = e
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded(m) => Some(m.msg_id.clone()),
            _ => None,
        })
        .unwrap();
    c.pump(e);
    msg_id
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

fn status(c: &Client, to: &Client, msg_id: &str) -> Option<Delivery> {
    c.engine
        .history(to.id(), None, 100)
        .unwrap()
        .into_iter()
        .find(|m| m.msg_id == msg_id)
        .and_then(|m| m.delivery)
}

fn dropped(c: &Client, what: &str) -> usize {
    c.seen
        .iter()
        .filter(|e| matches!(e, Effect::Dropped { reason } if reason.contains(what)))
        .count()
}

/// The periods the server holds for `c`.
fn published(server: &Server, c: &Client) -> Vec<u32> {
    server.borrow().users[&c.id()]
        .medium
        .keys()
        .copied()
        .collect()
}

fn go_offline(server: &Server, c: &mut Client) {
    let conn = conn_of(c);
    server.borrow_mut().mqtt_closed(&c.profile, conn);
    let e = c
        .engine
        .on_closed(conn, CloseReason::Failed("offline".into()), c.now);
    c.pump(e);
}

/// Back after a while away: the socket the OS closed meanwhile is gone,
/// and the shell starts the engine again at `at`.
fn resume(server: &Server, c: &mut Client, at: i64) {
    go_offline(server, c);
    c.start(at);
}

#[test]
fn sign_in_publishes_four_periods_and_each_new_period_one_more() {
    let (server, mut a, mut b) = pair();
    assert_eq!(published(&server, &a), [0, 1, 2, 3]);

    // Back just before period 1, then a timer across its start: the link
    // stays up and the tick alone publishes period 4.
    let before = start_ms(1) - 30_000;
    resume(&server, &mut a, before);
    resume(&server, &mut b, before);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(published(&server, &a), [0, 1, 2, 3]);
    let after = start_ms(1) + 30_000;
    a.tick(after);
    b.tick(after);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(published(&server, &a), [0, 1, 2, 3, 4]);

    // A session started in the new period uses its key.
    send(&mut a, &b, "in period one");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["in period one"]);
}

#[test]
fn an_init_to_the_previous_period_still_opens_during_its_grace() {
    let (server, mut a, mut b) = pair();
    // b's clock is in period 1 and its schedule moved on; a's, a few minutes
    // behind, claims period 0, which the server still serves at a's time.
    resume(&server, &mut b, start_ms(1) + HOUR_MS);
    resume(&server, &mut a, start_ms(1) - 10 * 60_000);
    settle(&mut [&mut a, &mut b]);
    send(&mut a, &b, "made to period zero");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["made to period zero"]);
}

#[test]
fn an_init_past_its_grace_is_dropped_and_rebuilt_on_a_current_prekey() {
    let (server, mut a, mut b) = pair();
    go_offline(&server, &mut b);
    let id = send(&mut a, &b, "while you were away");
    settle(&mut [&mut a, &mut b]);
    assert_ne!(status(&a, &b, &id), Some(Delivery::Delivered));

    // Both come back after period 0's grace: b can no longer open the init,
    // and a gives it up and starts again on period 1.
    let back = start_ms(1) + i64::try_from(PREKEY_GRACE_SECONDS).unwrap() * 1000 + 2 * HOUR_MS;
    b.start(back);
    resume(&server, &mut a, back);
    settle(&mut [&mut a, &mut b]);
    for _ in 0..3 {
        a.tick(a.now + 61_000);
        b.tick(a.now);
        settle(&mut [&mut a, &mut b]);
    }
    assert_eq!(texts(&b, &a), ["while you were away"]);
    assert_eq!(status(&a, &b, &id), Some(Delivery::Delivered));
    let claims = server
        .borrow()
        .log
        .iter()
        .filter(|(_, path)| path == "/prekeys/claim")
        .count();
    assert_eq!(
        claims, 2,
        "the init to period 0 was given up and made again"
    );
}

#[test]
fn a_prekey_off_the_friends_schedule_is_refused() {
    let (server, mut a, b) = pair();
    {
        let mut s = server.borrow_mut();
        let user = s.users.get_mut(&b.id()).unwrap();
        // The server swaps period 0's key for one of its own, keeping the path.
        let (_, path) = user.medium[&0].clone();
        let swapped = hex::encode(hqc::generate_keypair().unwrap().public.as_bytes());
        user.medium.insert(0, (swapped, path));
    }
    let id = send(&mut a, &b, "to a swapped key");
    assert_eq!(dropped(&a, "not on its schedule"), 1);
    assert_eq!(status(&a, &b, &id), Some(Delivery::Failed));
}

#[test]
fn a_period_not_live_on_this_clock_fails_with_a_clock_warning() {
    let (server, mut a, b) = pair();
    // The server is three days ahead: it serves period 1 while a's clock is
    // well inside period 0.
    server.borrow_mut().skew_sec = 3 * 86_400;
    assert!(
        prekey_schedule::period(EPOCH, u64::try_from(NOW / 1000).unwrap()) == Some(0)
            && NOW / 1000 + 3 * 86_400 >= start_ms(1) / 1000
    );
    let id = send(&mut a, &b, "check your clock");
    assert!(
        a.seen
            .iter()
            .any(|e| matches!(e, Effect::ClockSkew { peer } if *peer == b.id())),
        "the user is told to check the clock"
    );
    assert_eq!(status(&a, &b, &id), Some(Delivery::Failed));
}

#[test]
fn an_init_to_a_period_the_responder_cannot_open_gets_no_challenge() {
    let (server, mut a, mut b) = pair();
    let (a_rec, b_rec) = {
        let s = server.borrow();
        (s.record(&a.id()), s.record(&b.id()))
    };
    let mut forged = ForgedInit::new(&a_rec, &b_rec);
    // Weeks ahead: no key for it is derivable yet.
    forged.mt_index = 9;
    let before = server.borrow().broker.routed.len();
    let inbox = format!("u/{}/inbox", b.id());
    let conn = conn_of(&b);
    let e = b.engine.on_bytes(
        conn,
        publish_bytes(&inbox, 7, &forged.frame("m-1", 32)),
        NOW,
    );
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(dropped(&b, "prekey period this client does not open"), 1);
    let challenges = server.borrow().broker.routed[before..]
        .iter()
        .filter(|(t, _)| t.starts_with("hs/"))
        .count();
    assert_eq!(challenges, 0, "no challenge, so no key derived");
}
