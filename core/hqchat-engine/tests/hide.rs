//! Hide mode: the broker is reached through the bodies of HTTPS requests
//! and no other way, against the fake server's gateway.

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

#[test]
fn in_hide_mode_the_broker_is_reached_through_request_bodies_only() {
    let server = offering_hide();
    let a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(connected(&a));
    assert!(!opened_a_connection(&a));
    let bodies = carried(&a);
    assert!(bodies.len() >= 2, "{bodies:?}");
    // Every body goes to the one path, in whole steps, the opening first.
    assert!(bodies.iter().all(|(path, _, _)| path == "/sync"));
    assert_eq!(bodies[0].1, 16 * 1024);
    assert!(bodies.iter().all(|(_, size, _)| size % 1024 == 0));
    assert_eq!(server.borrow_mut().gate().opened, 1);
    // One request is left at the gateway for what the broker sends, and
    // the shell is told to wait past its hold.
    assert_eq!(server.borrow_mut().gate().held(), 1);
    assert_eq!(bodies.last().unwrap().2, 75_000);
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
    send(&mut a, &b, "from the hidden side");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["from the hidden side"]);
    send(&mut b, &a, "and back");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&a, &b), ["and back"]);
    assert!(!opened_a_connection(&a));
    // What the friend wrote came in the answer of the request that waited.
    assert_eq!(server.borrow_mut().gate().held(), 1);
}

#[test]
fn two_people_in_hide_talk() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in_with(&server, "b", hidden("b"));
    Client::befriend(&mut a, &mut b);
    // One opens the conversation, then both write at once.
    send(&mut a, &b, "hello");
    settle(&mut [&mut a, &mut b]);
    for n in 0..5 {
        send(&mut a, &b, &format!("a{n}"));
        send(&mut b, &a, &format!("b{n}"));
    }
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["hello", "a0", "a1", "a2", "a3", "a4"]);
    assert_eq!(texts(&a, &b), ["b0", "b1", "b2", "b3", "b4"]);
    assert!(!opened_a_connection(&a) && !opened_a_connection(&b));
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
            .all(|(path, size, _)| path == "/sync" && *size == 16 * 1024)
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
    }
    let a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(connected(&a));
    // Held for a minute at most, whatever the server offers.
    assert_eq!(carried(&a).last().unwrap().2, 75_000);

    // A carrier no opening fits, a path that leaves the server, no window.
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
fn a_keep_alive_rides_the_next_request_and_never_causes_one() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let before = carried(&a).len();
    // Silent for a minute: the keep-alive is written, and nothing leaves.
    a.tick(NOW + 60_000);
    assert_eq!(carried(&a).len(), before);
    assert_eq!(server.borrow().pings, 0);
    // The request that waited comes back; the next one carries it.
    a.release_held();
    assert_eq!(server.borrow().pings, 1);
    // That one came back at once with the broker's answer, and another waits.
    assert_eq!(carried(&a).len(), before + 2);
    assert_eq!(server.borrow_mut().gate().held(), 1);
    assert!(connected(&a));
}

#[test]
fn a_request_that_is_lost_is_reported_and_its_bytes_go_again() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    server.borrow_mut().gate().lose = 1;
    send(&mut a, &b, "lost once");
    settle(&mut [&mut a, &mut b]);
    assert!(texts(&b, &a).is_empty());
    // Nothing is sent again by a timer: the next request says what was
    // lost, and the bytes ride it.
    a.tick(a.now + 1_000);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["lost once"]);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 1);
}

#[test]
fn a_network_that_answers_nothing_ends_the_link_after_three_requests() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let before = carried(&a).len();
    server.borrow_mut().gate().silent = true;
    // The request that waited is given up by the shell, and so are the two
    // that follow it, a second apart.
    let waiting = a.waiting_request();
    let e = a.engine.on_http(waiting, 0, Vec::new(), NOW + 75_000);
    a.now = NOW + 75_000;
    a.pump(e);
    assert!(connected(&a));
    a.tick(NOW + 76_000);
    assert!(connected(&a));
    a.tick(NOW + 77_000);
    assert!(!connected(&a));
    assert_eq!(carried(&a).len(), before + 2);
    // Then an opening, a backoff step later.
    a.tick(NOW + 79_000);
    assert_eq!(carried(&a).len(), before + 3);
    assert_eq!(carried(&a).last().unwrap().1, 16 * 1024);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_session_the_gateway_forgot_is_opened_again_and_nothing_is_lost() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    // The gateway forgets every session; what it held is answered as an
    // unknown path.
    let answers = server.borrow_mut().hide_forget();
    a.answer_carried(answers);
    assert!(!connected(&a));
    send(&mut b, &a, "while the session was gone");
    send(&mut a, &b, "queued on the phone");
    a.tick(a.now + 2_000);
    settle(&mut [&mut a, &mut b]);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert_eq!(texts(&a, &b), ["while the session was gone"]);
    assert_eq!(texts(&b, &a), ["queued on the phone"]);
    assert!(!opened_a_connection(&a));
}

#[test]
fn when_the_broker_closes_the_stream_the_gateway_says_so_and_the_link_is_opened_again() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let id = a.id();
    server.borrow_mut().kick(&id);
    a.pump(Vec::new());
    assert!(!connected(&a));
    assert_eq!(server.borrow_mut().gate().sessions(), 0);
    a.tick(a.now + 2_000);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_change_of_network_says_goodbye_and_opens_a_new_session() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    let before = carried(&a).len();
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "another".into(),
            expensive: false,
        },
        NOW + 5_000,
    );
    a.pump(e);
    // One body told the gateway the session is over, the next opened another.
    let bodies = carried(&a);
    assert_eq!(bodies[before].1, 1024);
    assert_eq!(bodies[before + 1].1, 16 * 1024);
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert_eq!(server.borrow_mut().gate().sessions(), 1);
    assert!(!opened_a_connection(&a));
}

#[test]
fn a_gateway_that_holds_nothing_is_asked_once_a_second_not_in_a_loop() {
    let server = offering_hide();
    server.borrow_mut().gate().hold_nothing = true;
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    assert!(connected(&a));
    let before = carried(&a).len();
    a.tick(NOW + 500);
    assert_eq!(carried(&a).len(), before);
    a.tick(NOW + 1_000);
    assert_eq!(carried(&a).len(), before + 1);
    a.tick(NOW + 1_999);
    assert_eq!(carried(&a).len(), before + 1);
    a.tick(NOW + 2_000);
    assert_eq!(carried(&a).len(), before + 2);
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
    // Past the first exchange, where the other side holds a few frames only.
    send(&mut a, &b, "first");
    send(&mut b, &a, "and back");
    settle(&mut [&mut a, &mut b]);
    let before = carried(&a).len();
    // The network is slow: answers come after everything was written.
    server.borrow_mut().gate().slow = true;
    for n in 0..20 {
        send(&mut a, &b, &format!("{n} {}", "x".repeat(900)));
    }
    let at_once = |c: &Client| {
        carried(c)[before..]
            .iter()
            .filter(|(_, _, wait)| *wait == 15_000)
            .map(|(_, size, _)| *size)
            .collect::<Vec<_>>()
    };
    // A few requests are under way, within the window and the number
    // allowed at once; the rest of what was written waits for their answers.
    let under_way = at_once(&a);
    assert!((1..=3).contains(&under_way.len()), "{under_way:?}");
    assert!(under_way.iter().sum::<usize>() <= 9 * 1024, "{under_way:?}");
    loop {
        let answers = server.borrow_mut().hide_delayed();
        if answers.is_empty() {
            break;
        }
        a.answer_carried(answers);
    }
    server.borrow_mut().gate().slow = false;
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a).len(), 21);
    // What waited left a window at a time, in bodies no larger than that.
    let sizes = at_once(&a);
    assert!(sizes.len() > 3, "{sizes:?}");
    assert!(sizes.iter().all(|size| *size <= 9 * 1024), "{sizes:?}");
    // Several messages shared a body once there was room for them.
    assert!(sizes.iter().any(|size| *size > 4 * 1024), "{sizes:?}");
    assert!(connected(&a));
}

#[test]
fn an_answer_nothing_opens_counts_as_a_lost_request_and_three_end_the_link() {
    let server = offering_hide();
    let mut a = Client::signed_in_with(&server, "a", hidden("a"));
    // The request that waits is answered 200 with bytes nothing opens, as a
    // middlebox's page would be. Each time the next one leaves a second on.
    for n in 0..3 {
        assert!(connected(&a), "{n}");
        let waiting = a.waiting_request();
        a.now += 1_000;
        let e = a.engine.on_http(waiting, 200, vec![7; 4096], a.now);
        a.pump(e);
        a.tick(a.now + 1_000);
    }
    assert!(!connected(&a));
    assert!(!opened_a_connection(&a));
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
    assert!(connected(&a));
    assert_eq!(server.borrow_mut().gate().opened, 2);
    assert!(carried(&a).len() > 2);

    // The same for session requests: some are under way when the link goes.
    let mut b = Client::signed_in(&server, "b");
    server.borrow_mut().gate().slow = false;
    Client::befriend(&mut a, &mut b);
    server.borrow_mut().gate().slow = true;
    let before = carried(&a).len();
    send(&mut a, &b, "under way");
    assert_eq!(carried(&a).len(), before + 1);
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
    settle(&mut [&mut a, &mut b]);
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
    // A request is lost: the next one is due a second later.
    server.borrow_mut().gate().lose = 1;
    send(&mut a, &b, "lost once");
    settle(&mut [&mut a, &mut b]);
    assert!(texts(&b, &a).is_empty());
    // The clock is set back an hour. The link does not wait an hour.
    a.tick(a.now - 3_600_000);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(texts(&b, &a), ["lost once"]);

    // The same for the request that waits, with a gateway that holds nothing.
    server.borrow_mut().gate().hold_nothing = true;
    a.release_held();
    let before = carried(&a).len();
    a.tick(a.now - 3_600_000);
    assert_eq!(carried(&a).len(), before + 1);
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
    send(&mut a, &b, "from hide now");
    send(&mut b, &a, "to hide now");
    settle(&mut [&mut a, &mut b]);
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
    assert_eq!(connections(&a), (0, 0));
    let before = carried(&a).len();

    let e = a.engine.set_mode(Mode::Speed, a.now);
    a.pump(e);
    // One last body tells the gateway the session is over.
    assert_eq!(carried(&a).len(), before + 1);
    assert_eq!(carried(&a)[before].1, 1024);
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
