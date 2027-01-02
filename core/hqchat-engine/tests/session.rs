//! The broker connection against the fake server's broker and gateway.

mod support;

use hqchat_engine::{ConnState, Effect, Endpoint, NetworkInfo};
use support::{Client, FakeServer, NOW, settle};

fn opens(c: &Client) -> Vec<bool> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::Open { endpoint, .. } => Some(matches!(endpoint, Endpoint::Tcp { .. })),
            _ => None,
        })
        .collect()
}

fn connected(c: &Client) -> bool {
    c.seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Connection(s) => Some(*s == ConnState::Connected),
            _ => None,
        })
        .unwrap_or(false)
}

#[test]
fn without_a_gateway_the_engine_connects_over_wss_and_subscribes() {
    let server = FakeServer::shared();
    let a = Client::signed_in(&server, "a");
    assert_eq!(opens(&a), [false]);
    assert!(connected(&a));
    let routed = &server.borrow().broker.routed;
    assert!(
        routed
            .iter()
            .any(|(t, p)| *t == format!("u/{}/presence", a.id()) && p == br#"{"s":"online"}"#)
    );
}

#[test]
fn with_a_gateway_the_engine_connects_over_hqn() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    let a = Client::signed_in(&server, "a");
    assert_eq!(opens(&a), [true]);
    assert!(connected(&a));
}

#[test]
fn an_engine_that_does_not_allow_hqn_keeps_to_wss_even_when_offered() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    let config = hqchat_engine::Config {
        allow_hqn: false,
        ..support::config("a")
    };
    let a = Client::signed_in_with(&server, "a", config);
    assert_eq!(opens(&a), [false]);
    assert!(connected(&a));
}

#[test]
fn a_network_that_blocks_hqn_falls_back_to_wss_at_once_and_stays_there() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    server.borrow_mut().broker.block_hqn = true;
    let mut a = Client::signed_in(&server, "a");
    assert_eq!(opens(&a), [true, false]);
    assert!(connected(&a));

    // The broker drops the link; the reconnect skips hqn/1 on this network.
    let conn = 2;
    server.borrow_mut().mqtt_closed("a", conn);
    let e = a
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    a.pump(e);
    a.tick(NOW + 2_000);
    assert_eq!(opens(&a), [true, false, false]);
    assert!(connected(&a));
}

/// Where each connection was dialled: the gateway's host for raw TCP, the
/// path for a WebSocket.
fn dials(c: &Client) -> Vec<String> {
    c.seen
        .iter()
        .filter_map(|e| match e {
            Effect::Open { endpoint, .. } => Some(match endpoint {
                Endpoint::Tcp { host, .. } => host.clone(),
                Endpoint::Wss { url } => support::ws_path(url).to_owned(),
            }),
            _ => None,
        })
        .collect()
}

fn gateway_at(addrs: &[serde_json::Value]) -> std::rc::Rc<std::cell::RefCell<FakeServer>> {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    server.borrow_mut().broker.gateway_addrs = addrs.to_vec();
    server
}

#[test]
fn a_gateway_that_gives_no_address_is_dialled_by_name() {
    let a = Client::signed_in(&gateway_at(&[]), "a");
    assert_eq!(dials(&a), ["gw.hqchat.test"]);
    assert!(connected(&a));
}

#[test]
fn a_gateway_that_gives_its_address_is_dialled_there_and_its_name_is_never_asked_for() {
    let a = Client::signed_in(&gateway_at(&["203.0.113.7".into()]), "a");
    assert_eq!(dials(&a), ["203.0.113.7"]);
    assert!(connected(&a));
}

#[test]
fn an_address_where_nothing_answers_gives_way_to_the_next_one() {
    let server = gateway_at(&["2001:db8::7".into(), "203.0.113.7".into()]);
    server.borrow_mut().broker.silent_hosts = vec!["2001:db8::7".into()];
    let mut a = Client::signed_in(&server, "a");
    assert_eq!(dials(&a), ["2001:db8::7", "203.0.113.7"]);
    assert!(connected(&a));

    // A later reconnect goes straight to the address that answered.
    let conn = 2;
    server.borrow_mut().mqtt_closed("a", conn);
    let e = a
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    a.pump(e);
    a.tick(NOW + 2_000);
    assert_eq!(dials(&a), ["2001:db8::7", "203.0.113.7", "203.0.113.7"]);
    assert!(connected(&a));
}

#[test]
fn when_no_address_answers_the_engine_goes_to_wss_and_leaves_the_name_alone() {
    let server = gateway_at(&["2001:db8::7".into(), "203.0.113.7".into()]);
    server.borrow_mut().broker.silent_hosts = vec!["2001:db8::7".into(), "203.0.113.7".into()];
    let a = Client::signed_in(&server, "a");
    assert_eq!(dials(&a), ["2001:db8::7", "203.0.113.7", "/mqtt"]);
    assert!(connected(&a));
}

#[test]
fn what_is_not_an_address_is_left_out_of_the_book() {
    let served = [
        "evil.example".into(),
        serde_json::json!(7),
        "203.0.113.7:443".into(),
        "fe80::1%en0".into(),
        "203.0.113.7".into(),
    ];
    let a = Client::signed_in(&gateway_at(&served), "a");
    assert_eq!(dials(&a), ["203.0.113.7"]);

    let nothing_usable = ["evil.example".into(), serde_json::Value::Null];
    let b = Client::signed_in(&gateway_at(&nothing_usable), "b");
    assert_eq!(
        dials(&b),
        ["gw.hqchat.test"],
        "no address: the name, as before"
    );
}

#[test]
fn addresses_of_the_users_own_machine_or_network_are_not_dialled() {
    let served: Vec<serde_json::Value> = [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.4.4",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "::1",
        "::",
        "fe80::1",
        "fd00::1",
        "::ffff:10.0.0.1",
        "203.0.113.7",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    let a = Client::signed_in(&gateway_at(&served), "a");
    assert_eq!(dials(&a), ["203.0.113.7"]);
    assert!(connected(&a));

    // A book with nothing else is dialled by name.
    let b = Client::signed_in(&gateway_at(&["192.168.1.1".into()]), "b");
    assert_eq!(dials(&b), ["gw.hqchat.test"]);
}

#[test]
fn a_gateway_named_by_an_address_of_the_users_own_network_is_not_used() {
    for name in ["192.168.1.1", "127.0.0.1", "::1"] {
        let server = gateway_at(&["203.0.113.7".into()]);
        server.borrow_mut().broker.gateway_host = Some(name.into());
        let a = Client::signed_in(&server, "a");
        assert_eq!(
            dials(&a),
            ["/mqtt"],
            "{name}: the broker, as with no gateway"
        );
        assert!(connected(&a));
    }
    // An address anyone can reach is a name like another.
    let server = gateway_at(&[]);
    server.borrow_mut().broker.gateway_host = Some("203.0.113.9".into());
    let a = Client::signed_in(&server, "a");
    assert_eq!(dials(&a), ["203.0.113.9"]);
}

#[test]
fn a_build_made_for_a_server_on_this_machine_dials_what_that_server_names() {
    for url in [
        "http://localhost:3000",
        "http://127.0.0.1:3000/",
        "http://[::1]:3000",
        "http://10.0.2.2:3000",
    ] {
        let server = gateway_at(&["127.0.0.1".into()]);
        server.borrow_mut().origin = Some(url.trim_end_matches('/').into());
        let mut config = support::config("a");
        config.server_url = url.into();
        let a = Client::signed_in_with(&server, "a", config);
        assert_eq!(dials(&a), ["127.0.0.1"], "{url}");
    }
}

#[test]
fn a_long_book_is_cut_to_four_addresses() {
    let served: Vec<serde_json::Value> = (1..=9).map(|n| format!("203.0.113.{n}").into()).collect();
    let server = gateway_at(&served);
    server.borrow_mut().broker.silent_hosts = (1..=9).map(|n| format!("203.0.113.{n}")).collect();
    let a = Client::signed_in(&server, "a");
    assert_eq!(
        dials(&a),
        [
            "203.0.113.1",
            "203.0.113.2",
            "203.0.113.3",
            "203.0.113.4",
            "/mqtt"
        ]
    );
}

/// A gateway that also answers inside a WebSocket at `path`, on a network
/// that lets no raw TCP through.
fn sealed_websocket_at(path: serde_json::Value) -> std::rc::Rc<std::cell::RefCell<FakeServer>> {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    server.borrow_mut().broker.block_hqn = true;
    server.borrow_mut().broker.sealed_ws = path;
    server
}

#[test]
fn where_raw_tcp_is_blocked_the_gateways_own_websocket_carries_the_sealed_link() {
    let server = sealed_websocket_at("/hqn".into());
    let mut a = Client::signed_in(&server, "a");
    assert_eq!(dials(&a), ["gw.hqchat.test", "/hqn"]);
    assert!(
        connected(&a),
        "the gateway took the handshake inside the WebSocket"
    );

    // The link drops: the reconnect skips raw TCP on this network and is sealed again.
    let conn = 2;
    server.borrow_mut().mqtt_closed("a", conn);
    let e = a
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    a.pump(e);
    a.tick(NOW + 2_000);
    assert_eq!(dials(&a), ["gw.hqchat.test", "/hqn", "/hqn"]);
    assert!(connected(&a));
}

#[test]
fn friends_reach_each_other_over_the_sealed_websocket_as_over_any_link() {
    let server = sealed_websocket_at("/hqn".into());
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    settle(&mut [&mut a, &mut b]);
    assert!(a.engine.friends()[0].online && b.engine.friends()[0].online);
    assert!(dials(&a).ends_with(&["/hqn".to_owned()]) && dials(&b).ends_with(&["/hqn".to_owned()]));
}

#[test]
fn a_sealed_websocket_that_does_not_answer_is_tried_again_and_never_swapped_for_the_open_one() {
    let server = sealed_websocket_at("/hqn".into());
    server.borrow_mut().broker.silent_paths = vec!["/hqn".into()];
    let mut a = Client::signed_in(&server, "a");
    assert!(!connected(&a));
    a.tick(NOW + 2_000);
    a.tick(NOW + 6_000);
    let tried = dials(&a);
    assert!(tried.len() >= 3, "it keeps trying: {tried:?}");
    assert_eq!(tried[0], "gw.hqchat.test");
    assert!(tried.iter().skip(1).all(|d| d == "/hqn"), "{tried:?}");
}

#[test]
fn a_server_with_no_sealed_websocket_is_reached_over_the_open_one() {
    let a = Client::signed_in(&sealed_websocket_at(serde_json::Value::Null), "a");
    assert_eq!(dials(&a), ["gw.hqchat.test", "/mqtt"]);
    assert!(connected(&a));
}

#[test]
fn what_is_not_a_plain_path_is_not_taken_for_the_sealed_websocket() {
    for served in [
        serde_json::json!("//evil.example/hqn"),
        serde_json::json!("https://evil.example/hqn"),
        serde_json::json!("hqn"),
        serde_json::json!("/hqn?to=elsewhere"),
        serde_json::json!("/hqn/../mqtt"),
        serde_json::json!("/mqtt"),
        serde_json::json!("/"),
        serde_json::json!(""),
        serde_json::json!(7),
        serde_json::json!(format!("/{}", "a".repeat(80))),
    ] {
        let a = Client::signed_in(&sealed_websocket_at(served.clone()), "a");
        assert_eq!(dials(&a), ["gw.hqchat.test", "/mqtt"], "{served}");
    }
}

#[test]
fn an_engine_kept_off_hqn_does_not_use_the_sealed_websocket_either() {
    let server = sealed_websocket_at("/hqn".into());
    let config = hqchat_engine::Config {
        allow_hqn: false,
        ..support::config("a")
    };
    let a = Client::signed_in_with(&server, "a", config);
    assert_eq!(dials(&a), ["/mqtt"]);
    assert!(connected(&a));
}

#[test]
fn a_gateway_key_this_build_does_not_pin_is_not_trusted_inside_a_websocket_either() {
    let server = sealed_websocket_at("/hqn".into());
    let config = hqchat_engine::Config {
        hqn_pins: vec!["00".repeat(32)],
        ..support::config("a")
    };
    let a = Client::signed_in_with(&server, "a", config);
    assert_eq!(dials(&a), ["/mqtt"]);
    assert!(connected(&a));
}

#[test]
fn friends_see_each_other_come_online_and_the_will_says_when_one_vanishes() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    settle(&mut [&mut a, &mut b]);
    assert!(
        a.engine.friends()[0].online,
        "b's retained presence reached a"
    );
    assert!(b.engine.friends()[0].online);

    // b's network dies without a DISCONNECT: the broker publishes b's will.
    let b_conn = b
        .seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Open { conn, .. } => Some(*conn),
            _ => None,
        })
        .unwrap();
    server.borrow_mut().mqtt_closed("b", b_conn);
    settle(&mut [&mut a, &mut b]);
    assert!(a.seen.contains(&Effect::PresenceChanged {
        peer: b.id(),
        online: false
    }));
    assert!(!a.engine.friends()[0].online);
}

#[test]
fn a_graph_nudge_syncs_the_directory_without_polling() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    let e = a.engine.invite(b.id());
    a.pump(e);
    b.start(NOW);
    let e = b.engine.accept(a.id());
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(
        a.engine.friends().len(),
        1,
        "the nudge on u/{{a}}/graph made a re-read /friends"
    );
}

#[test]
fn refused_credentials_are_renewed_before_the_next_attempt() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    // The server forgets a's signing keys; a reconnect is refused once.
    server
        .borrow_mut()
        .users
        .get_mut(&a.id())
        .unwrap()
        .signing_keys
        .clear();
    let conn = a
        .seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Open { conn, .. } => Some(*conn),
            _ => None,
        })
        .unwrap();
    server.borrow_mut().mqtt_closed("a", conn);
    let e = a
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    a.pump(e);
    a.tick(NOW + 2_000);
    assert!(a.seen.iter().any(
        |e| matches!(e, Effect::Dropped { reason } if reason.contains("refused the connection"))
    ));
    a.tick(NOW + 6_000);
    assert!(
        server
            .borrow()
            .log
            .iter()
            .any(|(_, p)| p == "/auth/refresh")
    );
    assert!(connected(&a));
}

#[test]
fn a_dropped_link_reconnects_with_backoff() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let conn = 1;
    server.borrow_mut().mqtt_closed("a", conn);
    let e = a
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    a.pump(e);
    assert!(!connected(&a));
    assert!(a.seen.contains(&Effect::Timer { at: NOW + 2_000 }));
    a.tick(NOW + 1_000);
    assert!(!connected(&a), "not before the backoff");
    a.tick(NOW + 2_000);
    assert!(connected(&a));
}

#[test]
fn moving_to_another_network_reconnects() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let e = a.engine.on_network_changed(
        NetworkInfo {
            key: "cellular".into(),
            expensive: true,
        },
        NOW,
    );
    a.pump(e);
    assert_eq!(
        opens(&a).len(),
        2,
        "the old link closed and a new one opened"
    );
    assert!(connected(&a));
}

/// How many times the server was asked for the friends list.
fn friends_reads(server: &std::rc::Rc<std::cell::RefCell<FakeServer>>) -> usize {
    server
        .borrow()
        .log
        .iter()
        .filter(|(_, p)| p == "/friends")
        .count()
}

/// A tick a minute from `from` to `to` minutes after the start, as the
/// shell's timer gives a live link.
fn minutes(c: &mut Client, from: i64, to: i64) {
    for m in from..=to {
        c.tick(NOW + m * 60_000);
    }
}

/// The broker closes `c`'s link and the shell says so.
fn lose_link(server: &std::rc::Rc<std::cell::RefCell<FakeServer>>, c: &mut Client) {
    let conn = c
        .seen
        .iter()
        .rev()
        .find_map(|e| match e {
            Effect::Open { conn, .. } => Some(*conn),
            _ => None,
        })
        .unwrap();
    let profile = c.profile.clone();
    server.borrow_mut().mqtt_closed(&profile, conn);
    let e = c
        .engine
        .on_closed(conn, hqchat_engine::CloseReason::Remote, NOW);
    c.pump(e);
}

/// The seconds after the start at which a silent link sent its keep-alives,
/// ticking once a second for `secs` seconds.
fn ping_moments(
    server: &std::rc::Rc<std::cell::RefCell<FakeServer>>,
    c: &mut Client,
    secs: i64,
) -> Vec<i64> {
    let mut moments = Vec::new();
    let mut seen = server.borrow().pings;
    for s in 1..=secs {
        c.tick(NOW + s * 1000);
        let now = server.borrow().pings;
        if now != seen {
            seen = now;
            moments.push(s);
        }
    }
    moments
}

#[test]
fn a_silent_link_sends_its_keep_alives_25_to_55_seconds_apart() {
    // The broker is told 60 seconds and drops a client silent for one and a
    // half times that: every keep-alive has to leave well inside it.
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let moments = ping_moments(&server, &mut a, 30 * 60);
    assert!(
        moments.len() >= 30,
        "half an hour holds at least 30: {moments:?}"
    );
    let first = moments[0];
    assert!(
        (25..=55).contains(&first),
        "the first, after the connect: {first}"
    );
    for pair in moments.windows(2) {
        let gap = pair[1] - pair[0];
        assert!((25..=55).contains(&gap), "a gap of {gap} s in {moments:?}");
    }
    assert!(connected(&a), "and each was answered");
}

#[test]
fn keep_alives_do_not_come_at_a_fixed_beat() {
    // A viewer of the network who sees the same small packet every 60
    // seconds knows the app and knows it is idle. Each silence is drawn
    // afresh, so the gaps have no period to count.
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let moments = ping_moments(&server, &mut a, 30 * 60);
    let mut gaps: Vec<i64> = moments.windows(2).map(|p| p[1] - p[0]).collect();
    gaps.sort_unstable();
    gaps.dedup();
    assert!(
        gaps.len() >= 8,
        "30 draws over 31 values give many distinct gaps: {gaps:?}"
    );
    let spread = gaps[gaps.len() - 1] - gaps[0];
    assert!(
        spread >= 15,
        "and they cover at least half of the range: {gaps:?}"
    );
}

#[test]
fn a_write_puts_the_next_keep_alive_off() {
    // Anything sent proves the link alive: the keep-alive counts from it.
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let before = server.borrow().pings;
    for s in 1..=120 {
        if s % 20 == 0 {
            // Presence flips each time, so each call publishes.
            let e = a.engine.set_presence(s % 40 == 0, NOW + s * 1000);
            a.pump(e);
        }
        a.tick(NOW + s * 1000);
    }
    assert_eq!(
        server.borrow().pings,
        before,
        "a link that writes every 20 s needs none"
    );
}

#[test]
fn a_live_link_pings_and_leaves_the_directory_alone() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let before = friends_reads(&server);
    minutes(&mut a, 1, 14);
    assert!(connected(&a), "the pings were answered");
    assert_eq!(
        friends_reads(&server),
        before,
        "nothing is read on a clock: a viewer sees no second beat beside the keep-alive"
    );
}

#[test]
fn a_live_link_reads_the_directory_again_at_some_point_between_15_and_30_minutes() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    minutes(&mut a, 1, 14);
    let before = friends_reads(&server);
    minutes(&mut a, 15, 30);
    assert!(connected(&a));
    assert_eq!(
        friends_reads(&server),
        before + 1,
        "one read in the window: the net under a nudge that was lost"
    );
    // And the next one is drawn afresh, 15 to 30 minutes after that one.
    minutes(&mut a, 31, 60);
    let more = friends_reads(&server) - before - 1;
    assert!(
        (1..=2).contains(&more),
        "between one and two more by the hour, saw {more}"
    );
}

#[test]
fn a_new_broker_session_reads_the_directory_once_it_is_subscribed() {
    // The read at sign-in comes before the subscription to the nudge topic:
    // what changes in between would go unseen. The broker saying "no session
    // kept" is the sign that nothing was queued for this client either.
    let server = FakeServer::shared();
    let _a = Client::signed_in(&server, "a");
    assert_eq!(
        friends_reads(&server),
        2,
        "one at sign-in, one once the broker confirmed the subscriptions"
    );
}

#[test]
fn a_reconnect_into_a_kept_session_reads_nothing_and_hears_what_waited() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    lose_link(&server, &mut a);
    // b invites a meanwhile: the nudge waits in a's session at the broker.
    let e = b.engine.invite(a.id());
    b.pump(e);
    let before = friends_reads(&server);
    a.tick(NOW + 2_000);
    assert!(connected(&a));
    assert_eq!(a.engine.invites().len(), 1, "the queued nudge was heard");
    assert_eq!(
        friends_reads(&server),
        before + 1,
        "the nudge's read, and none for the reconnect itself"
    );
}

#[test]
fn a_reconnect_into_a_new_session_reads_the_directory() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    lose_link(&server, &mut a);
    // The broker lets a's session go, as it does after two hours away or a
    // restart: the nudge for b's invite has nowhere to wait.
    server.borrow_mut().expire_session(&a.id());
    let e = b.engine.invite(a.id());
    b.pump(e);
    a.tick(NOW + 2_000);
    assert!(connected(&a));
    assert_eq!(
        a.engine.invites().len(),
        1,
        "read once subscribed, with no nudge and no clock to say so"
    );
}

#[test]
fn going_to_the_background_announces_offline_and_returning_online() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    settle(&mut [&mut a, &mut b]);
    assert_eq!(a.engine.my_id(), Some(a.id()));

    let e = b.engine.set_presence(false, NOW);
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    assert!(
        !a.engine.friends()[0].online,
        "b is away: the bridge pushes"
    );

    // A reconnect while away keeps saying offline.
    b.start(NOW);
    settle(&mut [&mut a, &mut b]);
    assert!(!a.engine.friends()[0].online);

    let e = b.engine.set_presence(true, NOW);
    b.pump(e);
    settle(&mut [&mut a, &mut b]);
    assert!(a.engine.friends()[0].online);
}

#[test]
fn a_gateway_key_this_build_does_not_pin_is_refused_and_wss_is_used() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    let config = hqchat_engine::Config {
        hqn_pins: vec!["00".repeat(32)],
        media_url: None,
        moderation_key: None,
        ..support::config("a")
    };
    let a = Client::signed_in_with(&server, "a", config);
    assert_eq!(opens(&a), [false], "WSS, not the unpinned gateway");
    assert!(connected(&a));
}

#[test]
fn a_pinned_gateway_key_is_used() {
    let server = FakeServer::shared();
    server.borrow_mut().enable_hqn();
    let pin = {
        let s = server.borrow();
        hqchat_engine::hqn_key_fingerprint(&s.broker.gateway.as_ref().unwrap().public())
    };
    let config = hqchat_engine::Config {
        hqn_pins: vec![pin],
        media_url: None,
        moderation_key: None,
        ..support::config("a")
    };
    let a = Client::signed_in_with(&server, "a", config);
    assert_eq!(opens(&a), [true]);
    assert!(connected(&a));
}

#[test]
fn a_subscription_the_broker_refuses_is_said_and_the_link_is_kept() {
    let server = FakeServer::shared();
    server.borrow_mut().broker.refuse_subscriptions = true;
    let c = Client::signed_in(&server, "a");
    assert!(
        c.seen.iter().any(
            |e| matches!(e, Effect::Dropped { reason } if reason.contains("refused a subscription"))
        ),
        "the refusal is reported"
    );
    assert!(connected(&c), "and the link is not given up for it");
}
