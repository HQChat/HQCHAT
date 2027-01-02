//! Hide mode: the broker is reached through the bodies of HTTPS requests
//! and no other way, against the fake server's gateway. When a request
//! leaves is the sending rule's to say, so these tests let time pass.

mod support;

use hqchat_engine::{Config, ConnState, Effect, Mode, NetworkInfo};
use support::{Client, FakeServer, NOW, config, settle};

fn hidden(profile: &str) -> Config {
    Config {
        mode: Mode::Hide,
        ..config(profile)
    }
}

/// A server whose gateway offers both carriers.
fn offering_hide() -> std::rc::Rc<std::cell::RefCell<FakeServer>> {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hide();
    server
}

fn state(c: &Client) -> Option<ConnState> {
    c.seen.iter().rev().find_map(|e| match e {
        Effect::Connection(s) => Some(*s),
        _ => None,
    })
}

fn connected(c: &Client) -> bool {
    state(c) == Some(ConnState::Connected)
}

/// The bodies this client posted to the carrier: path, size, how long the
/// shell was told to wait.
fn carried(c: &Client) -> Vec<(String, usize, u32)> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::Carry {
                path,
                body,
                wait_ms,
                ..
            } => Some((path.clone(), body.len(), *wait_ms)),
            _ => None,
        })
        .collect()
}

/// Whether this client's shell was ever asked for a connection.
fn opened_a_connection(c: &Client) -> bool {
    c.seen
        .iter()
        .any(|e| matches!(e, Effect::Open { .. } | Effect::Close { .. }))
}

fn dropped(c: &Client) -> Vec<String> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::Dropped { reason } => Some(reason.clone()),
            _ => None,
        })
        .collect()
}

fn send(c: &mut Client, to: &Client, text: &str) {
    let e = c.engine.send_text(to.id(), text.into(), c.now).unwrap();
    c.pump(e);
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

/// Lets `ms` pass for these clients, a twentieth of a second at a time.
fn pass(clients: &mut [&mut Client], ms: i64) {
    for _ in 0..ms / 50 {
        for c in clients.iter_mut() {
            let now = c.now + 50;
            c.tick(now);
        }
        settle(clients);
    }
}

/// Lets time pass until `done`, a minute at most; how long it took.
fn until(clients: &mut [&mut Client], done: impl Fn(&[&mut Client]) -> bool) -> i64 {
    let mut waited = 0;
    while !done(clients) && waited < 60_000 {
        pass(clients, 50);
        waited += 50;
    }
    waited
}

/// A profile whose every request is `bytes` each way, one to a burst, a
/// burst every half second.
fn flat(bytes: u64) -> serde_json::Value {
    let all = |v: u64| serde_json::Value::from(vec![v; 9]);
    let kind = serde_json::json!({ "requests": all(1), "up": all(bytes), "down": all(bytes),
        "lasts": all(0) });
    serde_json::json!({ "v": 1, "deadline": 3000, "open": kind, "scroll": kind, "fetch": kind,
        "post": kind, "pause": all(500), "rest": all(3000), "more": all(50),
        "dwell": all(5000), "pace": all(100), "weight": all(100) })
}

#[test]
fn in_hide_mode_the_broker_is_reached_through_request_bodies_only() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(connected(&a));
    pass(&mut [&mut a], 5_000);
    assert!(!opened_a_connection(&a));
    let bodies = carried(&a);
    assert!(
        bodies.len() >= 3,
        "a page is three requests at least: {bodies:?}"
    );
    // Every body goes to the one path, the opening first with room for
    // the handshake, none larger than the carrier's largest body.
    assert!(bodies.iter().all(|(path, _, _)| path == "/sync"));
    assert!(bodies[0].1 >= 16 * 1024);
    assert!(
        bodies
            .iter()
            .all(|(_, size, _)| (1024..=256 * 1024).contains(size))
    );
    assert_eq!(server.borrow_mut().gate().opened, 1);
    // No request is left at the gateway: every answer comes at once.
    assert_eq!(server.borrow_mut().gate().held(), 0);
    assert!(bodies.iter().all(|(_, _, wait)| *wait == 15_000));
    let routed = &server.borrow().broker.routed;
    assert!(
        routed
            .iter()
            .any(|(t, p)| *t == format!("u/{}/presence", a.id()) && p == br#"{"s":"online"}"#)
    );
}

#[test]
fn a_person_in_hide_and_a_person_in_speed_talk_both_ways() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "from the hidden side");
    // The first message to a friend is a handshake: the friend asks for a
    // proof, and the proof is nothing the person wrote, so it rides the
    // requests that come. A few bursts.
    let waited = until(&mut [&mut a, &mut b], |c| !texts(c[1], c[0]).is_empty());
    assert_eq!(texts(&b, &a), ["from the hidden side"], "after {waited} ms");
    assert!(waited <= 40_000, "{waited} ms");
    // From then on a message is one frame. A page opens for it within the
    // deadline, and a page's requests are all out three seconds later.
    send(&mut a, &b, "and again");
    pass(&mut [&mut a, &mut b], 3_050 + 3_120);
    assert_eq!(texts(&b, &a), ["from the hidden side", "and again"]);
    send(&mut b, &a, "and back");
    // What a friend wrote comes in the answer of a request the rule was
    // going to make anyway: the next burst.
    let waited = until(&mut [&mut a, &mut b], |c| !texts(c[0], c[1]).is_empty());
    assert_eq!(texts(&a, &b), ["and back"], "after {waited} ms");
    assert!(!opened_a_connection(&a));
    assert_eq!(server.borrow_mut().gate().held(), 0);
}

#[test]
fn two_people_in_hide_talk() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in_with(&server, "b", hidden("b"));
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    // One opens the conversation, then both write at once.
    send(&mut a, &b, "hello");
    pass(&mut [&mut a, &mut b], 40_000);
    for n in 0..5 {
        send(&mut a, &b, &format!("a{n}"));
        send(&mut b, &a, &format!("b{n}"));
    }
    pass(&mut [&mut a, &mut b], 60_000);
    assert_eq!(texts(&b, &a), ["hello", "a0", "a1", "a2", "a3", "a4"]);
    assert_eq!(texts(&a, &b), ["b0", "b1", "b2", "b3", "b4"]);
    assert!(!opened_a_connection(&a) && !opened_a_connection(&b));
}

#[test]
fn a_message_leaves_within_the_deadline_however_long_the_app_sat_untouched() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "first");
    pass(&mut [&mut a, &mut b], 40_000);
    // Untouched for a few seconds, then for minutes: the person is gone and
    // the app only fetches, far apart. A page still opens for a message
    // within 3 s, and its requests are all out 3.1 s after that.
    for (n, idle) in [7_000, 31_000, 150_000, 240_000].into_iter().enumerate() {
        pass(&mut [&mut a, &mut b], idle);
        let before = carried(&a).len();
        send(&mut a, &b, &format!("after {idle}"));
        pass(&mut [&mut a, &mut b], 3_050);
        assert!(
            carried(&a).len() > before,
            "after {idle} ms: a request left"
        );
        pass(&mut [&mut a, &mut b], 3_120);
        assert_eq!(texts(&b, &a).len(), n + 2, "after {idle} ms untouched");
    }
}

#[test]
fn a_handshake_a_friend_starts_is_answered_in_a_page_and_what_follows_opens_none() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    // Long enough for the person to be gone: fetches only from here on,
    // none with a body over 3 kB.
    pass(&mut [&mut a, &mut b], 200_000);
    // The friend writes first: a handshake the hidden side has to answer
    // within a minute of reading it. It comes with the fetches, and the
    // answer leaves as something the person wrote would.
    let before = carried(&a).len();
    send(&mut b, &a, "are you there");
    let mut waited = 0;
    while texts(&a, &b).is_empty() && waited < 600_000 {
        pass(&mut [&mut a, &mut b], 1_000);
        waited += 1_000;
    }
    assert_eq!(texts(&a, &b), ["are you there"], "after {waited} ms");
    assert!(
        largest_since(&a, before) > 3_037,
        "a page opened for the answer"
    );
    // Once the two know each other, what the friend writes is read and
    // acknowledged in the requests of an app nobody touches.
    pass(&mut [&mut a, &mut b], 200_000);
    let before = carried(&a).len();
    send(&mut b, &a, "and now");
    let mut waited = 0;
    while texts(&a, &b).len() < 2 && waited < 600_000 {
        pass(&mut [&mut a, &mut b], 1_000);
        waited += 1_000;
    }
    assert_eq!(texts(&a, &b).len(), 2, "after {waited} ms");
    pass(&mut [&mut a, &mut b], 60_000);
    assert!(
        largest_since(&a, before) <= 3_037,
        "{}",
        largest_since(&a, before)
    );
    assert!(!opened_a_connection(&a));
}

/// The largest body this client posted since `from`: a fetch of an app
/// nobody touches is 3 kB at the most, and a page that opens is more.
fn largest_since(c: &Client, from: usize) -> usize {
    carried(c)[from..]
        .iter()
        .map(|(_, size, _)| *size)
        .max()
        .unwrap_or(0)
}

#[test]
fn what_a_friends_answer_to_an_invitation_leads_to_opens_no_page() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut c = Client::signed_in(&server, "c");
    let e = a.engine.invite(c.id());
    a.pump(e);
    c.start(c.now);
    // Long enough for the person to be gone: fetches only from here on.
    pass(&mut [&mut a, &mut c], 200_000);
    let topics = server.borrow().subscriptions(&a.id()).len();
    let before = carried(&a).len();

    // The friend accepts. The hidden app hears of it in a fetch, reads the
    // friends and has topics to subscribe to: nothing its person did.
    let e = c.engine.accept(a.id());
    c.pump(e);
    let mut waited = 0;
    while server.borrow().subscriptions(&a.id()).len() == topics && waited < 600_000 {
        pass(&mut [&mut a, &mut c], 1_000);
        waited += 1_000;
    }
    assert!(
        server.borrow().subscriptions(&a.id()).len() > topics,
        "subscribed with the fetches, after {waited} ms"
    );
    assert_eq!(a.engine.friends().len(), 1);
    pass(&mut [&mut a, &mut c], 30_000);
    assert!(
        largest_since(&a, before) <= 3_037,
        "a request of {} bytes",
        largest_since(&a, before)
    );
}

#[test]
fn a_first_message_sent_again_by_a_timer_opens_no_page() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    let inbox = format!("u/{}/inbox", b.id());
    let sent = |server: &std::rc::Rc<std::cell::RefCell<FakeServer>>| {
        server
            .borrow()
            .broker
            .routed
            .iter()
            .filter(|(t, _)| *t == inbox)
            .count()
    };

    // The person writes, and a page opens for the first message. Then they
    // leave the app: fetches only from here on. The friend is online and
    // answers nothing, so a minute later the message is sent again.
    let e = a.engine.send_text(b.id(), "hi".into(), a.now).unwrap();
    a.pump(e);
    pass(&mut [&mut a], 5_000);
    let first = sent(&server);
    assert!(first > 0, "the first message left");
    let e = a.engine.set_presence(false, a.now);
    a.pump(e);
    pass(&mut [&mut a], 10_000);
    let before = carried(&a).len();
    // It is as large as a first message is, and leaves a fetch at a time.
    let mut waited = 0;
    while sent(&server) == first && waited < 3_600_000 {
        pass(&mut [&mut a], 1_000);
        waited += 1_000;
    }
    assert!(sent(&server) > first, "sent again, after {waited} ms");
    assert!(
        largest_since(&a, before) <= 3_037,
        "a request of {} bytes",
        largest_since(&a, before)
    );
}

#[test]
fn a_first_message_between_two_idle_apps_arrives_at_the_pace_of_their_fetches() {
    // Both apps are open and untouched: each only fetches, a rest apart, and
    // an app that only fetches shows nothing of what waits for it. A first
    // message carries keys, far more than a fetch brings: it comes down over
    // several, the handshake's steps follow, and the message is read minutes
    // later, not never.
    for round in 0..3 {
        let server = FakeServer::shared();
        server.borrow_mut().enable_hide();
        let mut a = Client::signed_in_with(&server, "a", hidden("a"));
        let mut b = Client::signed_in_with(&server, "b", hidden("b"));
        Client::befriend(&mut a, &mut b);
        pass(&mut [&mut a, &mut b], 200_000);
        let before = b.seen.len();
        let e = a.engine.send_text(b.id(), "hi".into(), a.now).unwrap();
        a.pump(e);
        let read = |b: &Client, a: &Client| {
            b.engine
                .history(a.id(), None, 10)
                .unwrap()
                .iter()
                .any(|m| !m.outgoing && m.text == "hi")
        };
        // The first fetches after it are fetches still: no larger for what
        // waits at the gateway.
        pass(&mut [&mut a, &mut b], 30_000);
        let most = b.seen[before..]
            .iter()
            .filter_map(|e| match e {
                Effect::Carry { body, .. } => Some(body.len()),
                _ => None,
            })
            .max()
            .unwrap_or(0);
        assert!(most <= 3037, "round {round}: a request of {most} bytes");
        let mut waited = 30_000;
        while waited < 900_000 && !read(&b, &a) {
            pass(&mut [&mut a, &mut b], 1000);
            waited += 1000;
        }
        assert!(
            read(&b, &a),
            "round {round}: not read in a quarter of an hour"
        );
    }
}

#[test]
fn coming_back_to_the_app_opens_a_page_and_staying_in_it_does_not() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 200_000);
    let up = |a: &Client, from: usize| -> usize {
        carried(a)[from..].iter().map(|(_, size, _)| *size).sum()
    };
    // Gone: three seconds bring a fetch at most.
    let before = carried(&a).len();
    pass(&mut [&mut a], 3_050);
    assert!(up(&a, before) <= 2 * 3_037, "{}", up(&a, before));
    // Back: a page opens within the deadline, as it would for a message.
    let before = carried(&a).len();
    let e = a.engine.set_presence(true, a.now);
    a.pump(e);
    pass(&mut [&mut a], 3_050 + 3_120);
    let page = up(&a, before);
    assert!(page >= 100_000, "{page}");
    // Still there, and said so again: scrolls go on, no second page.
    let before = carried(&a).len();
    let e = a.engine.set_presence(true, a.now);
    a.pump(e);
    pass(&mut [&mut a], 3_050 + 3_120);
    assert!(up(&a, before) < 100_000, "{}", up(&a, before));
}

#[test]
fn a_receipt_rides_the_next_request_and_causes_none() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "first");
    pass(&mut [&mut a, &mut b], 40_000);
    send(&mut b, &a, "and back");
    // Long enough for the person to be gone: fetches only, 5.6 s apart at
    // the least.
    pass(&mut [&mut a, &mut b], 200_000);
    for n in 0..4 {
        let routed = server.borrow().broker.routed.len();
        send(&mut b, &a, &format!("read this {n}"));
        until(&mut [&mut a, &mut b], |c| texts(c[0], c[1]).len() == n + 2);
        // It came in the answers of a burst, and a receipt for it is
        // written. Once that burst is over nothing leaves for the receipt:
        // the next request is the next fetch, 5.6 s later at the least.
        pass(&mut [&mut a, &mut b], 1_000);
        let bodies = carried(&a).len();
        pass(&mut [&mut a, &mut b], 3_500);
        assert_eq!(carried(&a).len(), bodies, "nothing left for the receipt");
        // It rides the fetches that come, however many it takes.
        for _ in 0..5 {
            until(&mut [&mut a, &mut b], |c| {
                c[0].server.borrow().broker.routed.len() >= routed + 2
            });
        }
        assert!(
            server.borrow().broker.routed.len() >= routed + 2,
            "the receipt left"
        );
    }
}

#[test]
fn a_person_who_leaves_the_app_gets_far_apart_fetches_and_scrolls_on_return() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    let e = a.engine.set_presence(false, a.now);
    a.pump(e);
    // The burst that was coming may still be a scroll.
    pass(&mut [&mut a], 40_000);
    let down = |server: &std::rc::Rc<std::cell::RefCell<FakeServer>>| {
        server.borrow_mut().gate().down_bytes
    };
    let before = down(&server);
    pass(&mut [&mut a], 120_000);
    let gone = down(&server) - before;
    // A fetch is 18.6 kB at most, 5.6 s after the last at the least.
    assert!(
        (1024..450_000).contains(&gone),
        "two minutes of fetches: {gone}"
    );
    // Back in the app: a scroll within the longest pause.
    let e = a.engine.set_presence(true, a.now);
    a.pump(e);
    let before = down(&server);
    pass(&mut [&mut a], 40_000);
    let back = down(&server) - before;
    assert!(back > 300_000, "a scroll: {back}");
    assert!(connected(&a));
}

#[test]
fn a_served_profile_takes_the_place_of_the_built_in_one() {
    let server = offering_hide();
    server.borrow_mut().gate().profile = Some(flat(2048));
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 20_000);
    let bodies = carried(&a);
    // The opening has room for the handshake whatever the profile says;
    // every other request is the size served.
    assert_eq!(bodies[0].1, 16 * 1024);
    assert!(bodies.len() > 10, "{}", bodies.len());
    assert!(
        bodies[1..].iter().all(|(_, size, _)| *size == 2048),
        "{bodies:?}"
    );
    assert!(connected(&a));

    // What is not a profile is not read: the built-in one is used.
    let server = offering_hide();
    server.borrow_mut().gate().profile = Some(serde_json::json!({ "v": 1, "deadline": 1 }));
    let mut b = Client::signed_in_with(&server, "b", hidden("b"));
    pass(&mut [&mut b], 5_000);
    assert!(connected(&b));
    assert!(
        carried(&b)
            .iter()
            .any(|(_, size, _)| *size != 2048 && *size != 16 * 1024)
    );
}

#[test]
fn a_served_profile_cannot_make_a_phone_flood() {
    // Every request as large and as often as a profile can say.
    let server = offering_hide();
    let mut wild = flat(u64::from(u32::MAX));
    let all = |v: u64| serde_json::Value::from(vec![v; 9]);
    for kind in ["open", "scroll", "fetch", "post"] {
        wild[kind]["requests"] = all(u64::from(u32::MAX));
    }
    wild["pause"] = all(0);
    wild["rest"] = all(0);
    wild["pace"] = all(0);
    wild["dwell"] = all(u64::from(u32::MAX));
    server.borrow_mut().gate().profile = Some(wild);
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 59_000);
    let up: usize = carried(&a).iter().map(|(_, size, _)| size).sum();
    let down = server.borrow_mut().gate().down_bytes;
    // The minute's 32 MiB, and the smallest requests once it is spent.
    assert!(
        up + down <= 32 * 1024 * 1024 + 6 * 1024 * 1024,
        "{up} up, {down} down"
    );
    assert!(up + down > 16 * 1024 * 1024, "{up} up, {down} down");
    assert!(connected(&a));
}

#[test]
fn hide_never_falls_back_whatever_fails() {
    // The gateway offers hqn/1 too, by name, by address and inside a
    // WebSocket; the carrier answers every body as an unknown path.
    let server = offering_hide();
    {
        let mut s = server.borrow_mut();
        s.broker.gateway_addrs = vec!["203.0.113.7".into()];
        s.broker.sealed_ws = "/hqn".into();
        s.gate().refuse = true;
    }
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut now = NOW;
    for _ in 0..12 {
        now += 31_000;
        a.tick(now);
    }
    // A change of network, then a carrier that answers nothing at all.
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "another".into(),
            expensive: false,
        },
        now,
    );
    a.pump(e);
    server.borrow_mut().gate().silent = true;
    for _ in 0..12 {
        now += 31_000;
        a.tick(now);
    }
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
    // It kept trying the same door, and nothing it asked of the shell names
    // the gateway.
    let bodies = carried(&a);
    assert!(bodies.len() >= 20, "{}", bodies.len());
    assert!(
        bodies
            .iter()
            .all(|(path, size, _)| path == "/sync" && *size >= 16 * 1024)
    );
    for e in &a.seen {
        let said = format!("{e:?}");
        assert!(
            !said.contains("gw.hqchat.test")
                && !said.contains("203.0.113.7")
                && !said.contains("/hqn"),
            "{said}"
        );
    }
    assert_eq!(server.borrow_mut().gate().opened, 0);

    // The door opens: the link comes up, still without a connection.
    {
        let mut s = server.borrow_mut();
        s.gate().refuse = false;
        s.gate().silent = false;
    }
    a.tick(now + 31_000);
    assert!(connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn openings_that_fail_are_spaced_by_the_backoff() {
    let server = offering_hide();
    server.borrow_mut().gate().refuse = true;
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert_eq!(carried(&a).len(), 1);
    a.tick(NOW + 1_999);
    assert_eq!(carried(&a).len(), 1);
    a.tick(NOW + 2_000);
    assert_eq!(carried(&a).len(), 2);
    a.tick(NOW + 5_999);
    assert_eq!(carried(&a).len(), 2);
    a.tick(NOW + 6_000);
    assert_eq!(carried(&a).len(), 3);
}

#[test]
fn a_server_that_describes_no_carrier_leaves_a_hide_engine_offline() {
    // hqn/1 is on offer; hide is not.
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
    assert!(carried(&a).is_empty());
    assert_eq!(dropped(&a), ["the server describes no hide connection"]);
    let asked = |s: &FakeServer| s.log.iter().filter(|(_, p)| p == "/auth/transport").count();
    assert_eq!(asked(&server.borrow()), 1);

    // The description is read again a backoff step later, and the carrier
    // is taken once the server has one.
    server.borrow_mut().enable_hide();
    a.tick(NOW + 2_000);
    assert_eq!(asked(&server.borrow()), 2);
    assert!(connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_description_outside_this_builds_bounds_is_cut_to_them_or_refused() {
    // Larger than the bounds: taken, held to them.
    let server = offering_hide();
    {
        let mut s = server.borrow_mut();
        let gate = s.gate();
        gate.hold = 100_000;
        gate.idle = 1_000_000;
        gate.window = 1 << 40;
        gate.body = 1 << 40;
        gate.profile = Some(flat(u64::from(u32::MAX)));
    }
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(connected(&a));
    pass(&mut [&mut a], 3_000);
    // A body is a mebibyte at most, whatever the server offers.
    let bodies = carried(&a);
    assert!(bodies.len() > 2);
    assert!(
        bodies.iter().all(|(_, size, _)| *size <= 1024 * 1024),
        "{bodies:?}"
    );
    // And more than the body a gateway offers by default.
    assert!(
        bodies.iter().any(|(_, size, _)| *size > 256 * 1024),
        "{bodies:?}"
    );

    // A carrier no opening fits, a path that leaves the server, no window,
    // no word of how long an answer may be held.
    type Spoil = fn(&mut support::hide::HideGate);
    let spoils: [Spoil; 4] = [
        |g| g.body = 4096,
        |g| g.path = "https://evil.example/sync".into(),
        |g| g.window = 0,
        |g| g.path = "//evil.example/sync".into(),
    ];
    for (n, spoil) in spoils.iter().enumerate() {
        let server = offering_hide();
        spoil(server.borrow_mut().gate());
        let profile = format!("s{n}");
        let a = Client::signed_in_with(&server, &profile, hidden(&profile));
        assert!(!connected(&a), "{n}");
        assert!(carried(&a).is_empty(), "{n}");
        assert!(!opened_a_connection(&a), "{n}");
    }
}

#[test]
fn a_gateway_key_this_build_does_not_trust_opens_nothing() {
    let server = offering_hide();
    let a = Client::signed_in_with(
        &server,
        "a",
        Config {
            hqn_pins: vec!["00".repeat(32)],
            ..hidden("a")
        },
    );
    assert!(!connected(&a));
    assert!(carried(&a).is_empty());
    assert!(!opened_a_connection(&a));
    assert_eq!(
        dropped(&a),
        [
            "the gateway key served is not one this build trusts",
            "the server describes no hide connection"
        ]
    );
}

#[test]
fn the_keep_alive_declared_is_no_shorter_than_the_carriers_idle_time() {
    let server = offering_hide();
    let a = Client::signed_in_with(&server, "a", hidden("a"));
    assert_eq!(server.borrow().broker.keep_alive(&a.id()), Some(300));
    // A short idle time never brings it under the one every link declares.
    let server = offering_hide();
    server.borrow_mut().gate().idle = 20;
    let b = Client::signed_in_with(&server, "b", hidden("b"));
    assert_eq!(server.borrow().broker.keep_alive(&b.id()), Some(60));
}

#[test]
fn a_keep_alive_rides_the_requests_the_rule_makes() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert_eq!(server.borrow().pings, 0);
    // Silent for three minutes: keep-alives were written and left with the
    // fetches, and the link never looked dead to either end.
    pass(&mut [&mut a], 180_000);
    assert!(server.borrow().pings >= 2, "{}", server.borrow().pings);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 1);
}

#[test]
fn a_request_that_is_lost_is_reported_and_its_bytes_go_again() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "first");
    pass(&mut [&mut a, &mut b], 40_000);
    server.borrow_mut().gate().lose = 1;
    send(&mut a, &b, "lost once");
    // The request that carried it is lost within the deadline; the next one
    // says so and carries it again, within the deadline too.
    pass(&mut [&mut a, &mut b], 6_100);
    assert_eq!(server.borrow_mut().gate().lose, 0);
    assert_eq!(texts(&b, &a), ["first", "lost once"]);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 1);
}

/// The bodies this client posted before its link first went down after
/// `from` bodies.
fn carried_until_down(c: &Client, from: usize) -> usize {
    let mut bodies = 0;
    for e in &c.seen {
        match e {
            Effect::Carry { .. } => bodies += 1,
            Effect::Connection(s) if *s != ConnState::Connected && bodies > from => break,
            _ => {}
        }
    }
    bodies - from
}

#[test]
fn a_network_that_answers_nothing_ends_the_link_after_three_requests() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    let before = carried(&a).len();
    server.borrow_mut().gate().silent = true;
    // Three requests in a row bring nothing back, one at a time, each
    // within the deadline of the one before.
    let waited = until(&mut [&mut a], |c| !connected(c[0]));
    assert!(waited <= 22_400 + 2 * 3_000, "{waited}");
    assert_eq!(carried_until_down(&a, before), 3);
    // Then openings, a backoff step apart.
    pass(&mut [&mut a], 2_000);
    assert!(carried(&a).last().unwrap().1 >= 16 * 1024);
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_session_the_gateway_forgot_is_opened_again_and_nothing_is_lost() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "first");
    pass(&mut [&mut a, &mut b], 40_000);
    // The gateway forgets every session. The phone learns it from the
    // answer to its next request: the unknown path's.
    assert!(server.borrow_mut().hide_forget().is_empty());
    send(&mut b, &a, "while the session was gone");
    send(&mut a, &b, "queued on the phone");
    pass(&mut [&mut a, &mut b], 60_000);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert_eq!(texts(&a, &b), ["while the session was gone"]);
    assert_eq!(texts(&b, &a), ["first", "queued on the phone"]);
    assert!(!opened_a_connection(&a));
}

#[test]
fn when_the_broker_closes_the_stream_the_gateway_says_so_and_the_link_is_opened_again() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    let id = a.id();
    server.borrow_mut().kick(&id);
    // The answer to the next request says `close`.
    let waited = until(&mut [&mut a], |c| !connected(c[0]));
    assert!(waited < 60_000);
    assert_eq!(server.borrow_mut().gate().sessions(), 0);
    pass(&mut [&mut a], 2_050);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_change_of_network_says_goodbye_and_opens_a_new_session() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    let before = carried(&a).len();
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "another".into(),
            expensive: false,
        },
        a.now,
    );
    a.pump(e);
    // One body told the gateway the session is over, the size of a fetch's
    // request; the next opened another.
    let bodies = carried(&a);
    assert!(
        (1635..=3037).contains(&bodies[before].1),
        "{}",
        bodies[before].1
    );
    assert!(bodies[before + 1].1 >= 16 * 1024);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert_eq!(server.borrow_mut().gate().sessions(), 1);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_long_write_crosses_in_several_requests_within_the_window() {
    let server = offering_hide();
    {
        let mut s = server.borrow_mut();
        s.gate().window = 8 * 1024;
        s.gate().body = 16 * 1024;
    }
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    // Past the first exchange, where the other side holds a few frames only.
    send(&mut a, &b, "first");
    send(&mut b, &a, "and back");
    pass(&mut [&mut a, &mut b], 40_000);
    let before = carried(&a).len();
    for n in 0..20 {
        send(&mut a, &b, &format!("{n} {}", "x".repeat(900)));
    }
    // More than a window is written: it crosses a window at a time, in
    // bursts that follow one another, each body within the largest.
    pass(&mut [&mut a, &mut b], 30_000);
    assert_eq!(texts(&b, &a).len(), 21);
    let bodies = carried(&a);
    assert!(bodies.len() - before > 3, "{}", bodies.len() - before);
    assert!(
        bodies.iter().all(|(_, size, _)| *size <= 16 * 1024),
        "{bodies:?}"
    );
    assert!(connected(&a));
}

/// Hands over what a slow gateway kept back, until nothing is left.
fn deliver(server: &std::rc::Rc<std::cell::RefCell<FakeServer>>, c: &mut Client) {
    loop {
        let answers = server.borrow_mut().hide_delayed();
        if answers.is_empty() {
            break;
        }
        c.answer_carried(answers);
    }
}

#[test]
fn an_answer_nothing_opens_counts_as_a_lost_request_and_three_end_the_link() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    // Answers are slow: requests are under way when each comes back as a
    // 200 with bytes nothing opens, as a middlebox's page would be.
    server.borrow_mut().gate().slow = true;
    pass(&mut [&mut a], 30_000);
    let under_way = server.borrow_mut().hide_delayed();
    assert!(under_way.len() >= 3, "{}", under_way.len());
    // No more than twelve are ever under way.
    assert!(under_way.len() <= 12, "{}", under_way.len());
    for (n, (req, _, _)) in under_way.into_iter().take(3).enumerate() {
        assert!(connected(&a), "{n}");
        let e = a.engine.on_http(req, 200, vec![7; 4096], a.now);
        a.pump(e);
    }
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn after_a_lost_request_one_goes_at_a_time_until_an_answer_comes() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    pass(&mut [&mut a], 5_000);
    // One request is lost, and the answers of those after it are slow.
    server.borrow_mut().gate().lose = 1;
    server.borrow_mut().gate().slow = true;
    let before = carried(&a).len();
    until(&mut [&mut a], |c| c[0].server.borrow_mut().gate().lose == 0);
    // What was lost goes again within the deadline, in one request.
    pass(&mut [&mut a], 3_100);
    let waiting = carried(&a).len();
    assert!(waiting > before + 1, "the lost one, and one after it");
    // While its answer is awaited nothing else leaves, whatever the rule
    // had planned.
    pass(&mut [&mut a], 30_000);
    assert_eq!(carried(&a).len(), waiting);
    // It comes: the bursts go on.
    deliver(&server, &mut a);
    server.borrow_mut().gate().slow = false;
    pass(&mut [&mut a], 30_000);
    assert!(carried(&a).len() > waiting + 3);
    assert!(connected(&a));
}

#[test]
fn an_opening_answered_by_something_else_is_tried_again() {
    let server = offering_hide();
    server.borrow_mut().gate().silent = true;
    let mut a = Client::with_config(&server, "a", hidden("a"));
    let e = a.engine.create_identity(NOW).unwrap();
    a.pump(e);
    a.start(NOW);
    assert_eq!(carried(&a).len(), 1);
    assert_eq!(state(&a), Some(ConnState::Offline));
    // A captive portal's page, with the status of a real answer.
    server.borrow_mut().gate().silent = false;
    server.borrow_mut().gate().refuse = true;
    a.tick(NOW + 2_000);
    assert_eq!(carried(&a).len(), 2);
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn an_answer_for_a_link_that_is_gone_changes_nothing() {
    let server = offering_hide();
    server.borrow_mut().gate().slow = true;
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    // The opening is under way: nothing else leaves, whatever the clock says.
    assert_eq!(state(&a), Some(ConnState::Connecting));
    a.tick(NOW + 1_000);
    assert_eq!(carried(&a).len(), 1);
    // The network changes: that link is dropped and another opening leaves.
    a.now = NOW + 2_000;
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "another".into(),
            expensive: false,
        },
        a.now,
    );
    a.pump(e);
    assert_eq!(carried(&a).len(), 2);
    // Both answers come, the old link's first: the new link is the one up,
    // and it subscribes.
    deliver(&server, &mut a);
    server.borrow_mut().gate().slow = false;
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    pass(&mut [&mut a], 5_000);
    assert!(carried(&a).len() > 2);

    // The same for session requests: some are under way when the link goes.
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    server.borrow_mut().gate().slow = true;
    let before = carried(&a).len();
    send(&mut a, &b, "under way");
    pass(&mut [&mut a, &mut b], 3_050);
    assert!(carried(&a).len() > before);
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "a third".into(),
            expensive: false,
        },
        a.now,
    );
    a.pump(e);
    deliver(&server, &mut a);
    server.borrow_mut().gate().slow = false;
    pass(&mut [&mut a, &mut b], 40_000);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 3);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_transport_answer_that_is_an_error_describes_no_carrier() {
    let server = offering_hide();
    server.borrow_mut().transport_status = Some(503);
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(!connected(&a));
    assert!(carried(&a).is_empty());
    assert_eq!(dropped(&a), ["the server describes no hide connection"]);
    // The server recovers: the description is read at the next step.
    server.borrow_mut().transport_status = None;
    a.tick(NOW + 2_000);
    assert!(connected(&a));
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_sign_in_that_gives_nothing_to_sign_a_connect_with_opens_nothing() {
    let server = offering_hide();
    server.borrow_mut().bad_key_id = true;
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    a.tick(NOW + 2_000);
    a.tick(NOW + 6_000);
    assert!(!connected(&a));
    assert!(carried(&a).is_empty());
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_device_clock_that_steps_back_does_not_stall_the_link() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "first");
    pass(&mut [&mut a, &mut b], 200_000);
    // The clock is set back an hour: every moment the rule set is an hour
    // ahead. The link does not wait an hour.
    a.tick(a.now - 3_600_000);
    let before = carried(&a).len();
    send(&mut a, &b, "after the step");
    // A page opens within 3 s, and its requests are all out 3.1 s after
    // that: a message to a friend who has not answered yet still carries
    // the keys, and takes more than the page's first request.
    pass(&mut [&mut a, &mut b], 3_050);
    assert!(carried(&a).len() > before);
    pass(&mut [&mut a, &mut b], 3_120);
    assert_eq!(texts(&b, &a), ["first", "after the step"]);
    assert!(connected(&a));
}

/// How many of each this client's shell was asked for: connections opened,
/// connections closed.
fn connections(c: &Client) -> (usize, usize) {
    let count = |pick: fn(&Effect) -> bool| c.seen.iter().filter(|e| pick(e)).count();
    (
        count(|e| matches!(e, Effect::Open { .. })),
        count(|e| matches!(e, Effect::Close { .. })),
    )
}

#[test]
fn choosing_hide_closes_the_connection_and_opens_a_session() {
    let server = offering_hide();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    assert_eq!(connections(&a), (1, 0));
    assert!(carried(&a).is_empty());

    let e = a.engine.set_mode(Mode::Hide, a.now);
    a.pump(e);
    // The connection is closed by the engine and never asked for again.
    assert_eq!(connections(&a), (1, 1));
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().sessions(), 1);
    pass(&mut [&mut a, &mut b], 5_000);
    send(&mut a, &b, "from hide now");
    send(&mut b, &a, "to hide now");
    pass(&mut [&mut a, &mut b], 60_000);
    assert_eq!(texts(&b, &a), ["from hide now"]);
    assert_eq!(texts(&a, &b), ["to hide now"]);
    assert_eq!(connections(&a), (1, 1));
}

#[test]
fn choosing_speed_says_goodbye_and_opens_a_connection() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    pass(&mut [&mut a, &mut b], 5_000);
    assert_eq!(connections(&a), (0, 0));
    let before = carried(&a).len();

    let e = a.engine.set_mode(Mode::Speed, a.now);
    a.pump(e);
    // One last body tells the gateway the session is over.
    assert_eq!(carried(&a).len(), before + 1);
    assert!((1635..=3037).contains(&carried(&a)[before].1));
    assert_eq!(server.borrow_mut().gate().sessions(), 0);
    assert_eq!(connections(&a), (1, 0));
    assert!(connected(&a));
    send(&mut a, &b, "from speed now");
    send(&mut b, &a, "to speed now");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["from speed now"]);
    assert_eq!(texts(&a, &b), ["to speed now"]);
    // Nothing more is posted, whatever the clock says.
    a.tick(a.now + 120_000);
    assert_eq!(carried(&a).len(), before + 1);
}

#[test]
fn choosing_the_mode_it_is_in_changes_nothing() {
    let server = offering_hide();
    let a = Client::signed_in_with(&server, "a", hidden("a"));
    let b = Client::signed_in(&server, "b");
    assert!(a.engine.set_mode(Mode::Hide, a.now).is_empty());
    assert!(b.engine.set_mode(Mode::Speed, b.now).is_empty());
    assert_eq!(server.borrow_mut().gate().opened, 1);
    assert_eq!(connections(&b), (1, 0));
}

#[test]
fn choosing_hide_where_no_carrier_is_described_leaves_the_engine_offline_until_speed_is_chosen() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let e = a.engine.set_mode(Mode::Hide, a.now);
    a.pump(e);
    assert_eq!(state(&a), Some(ConnState::Offline));
    assert_eq!(dropped(&a), ["the server describes no hide connection"]);
    assert_eq!(connections(&a), (1, 1));
    // Hide never falls back by itself: the person chooses.
    a.tick(a.now + 60_000);
    assert_eq!(connections(&a), (1, 1));
    let e = a.engine.set_mode(Mode::Speed, a.now);
    a.pump(e);
    assert!(connected(&a));
    assert_eq!(connections(&a), (2, 1));
}

#[test]
fn a_mode_chosen_before_sign_in_is_the_one_the_first_link_uses() {
    let server = offering_hide();
    let mut a = Client::new(&server, "a");
    assert!(a.engine.set_mode(Mode::Hide, NOW).is_empty());
    let e = a.engine.create_identity(NOW).unwrap();
    a.pump(e);
    a.start(NOW);
    assert!(connected(&a));
    assert!(!opened_a_connection(&a));
}
