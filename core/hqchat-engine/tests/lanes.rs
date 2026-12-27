//! A friendship's two lanes: each member writes on their own and reads the
//! other's, so the broker hands nobody back what they published. The shared
//! topic stays read by both, and written until both follow the lanes.

mod support;

use hqchat_engine::{Effect, Method};
use hqchat_protocol::PeerId;
use hqchat_protocol::topics::{self, Lane, TopicId};
use support::{Client, FakeServer, settle};

type Server = std::rc::Rc<std::cell::RefCell<FakeServer>>;

/// The topics of the friendship of `a` and `b`: shared, then `a`'s lane.
struct Topics {
    shared: String,
    lane: String,
    handshake: String,
    handshake_lane: String,
}

fn topics_of(server: &Server, a: &Client, b: &Client) -> Topics {
    let (_, f) = server
        .borrow()
        .friends_of(&a.id())
        .into_iter()
        .find(|(id, _)| *id == b.id())
        .expect("the two are friends");
    let lane = Lane::of(
        &PeerId::parse(&a.id()).unwrap(),
        &PeerId::parse(&b.id()).unwrap(),
    );
    let (convo, handshake) = (
        TopicId::parse(&f.convo).unwrap(),
        TopicId::parse(&f.handshake).unwrap(),
    );
    Topics {
        shared: topics::conversation_topic(&convo),
        lane: topics::conversation_lane(&convo, lane),
        handshake: topics::handshake_topic(&handshake),
        handshake_lane: topics::handshake_lane(&handshake, lane),
    }
}

/// How many frames the broker routed to `topic` so far.
fn routed(server: &Server, topic: &str) -> usize {
    let server = server.borrow();
    server
        .broker
        .routed
        .iter()
        .filter(|(t, _)| t == topic)
        .count()
}

/// To the server and to their friends, `c` runs an app from before the lanes.
fn knows_no_lanes(server: &Server, c: &Client) {
    server.borrow_mut().deaf_to_lanes.insert(c.id());
    server.borrow_mut().set_lanes(&c.id(), false);
}

fn send(from: &mut Client, to: &Client, text: &str) {
    let e = from
        .engine
        .send_text(to.id(), text.into(), from.now)
        .unwrap();
    from.pump(e);
}

fn last_text(c: &Client, friend: &Client) -> Option<String> {
    c.engine
        .history(friend.id(), None, 10)
        .unwrap()
        .last()
        .map(|m| m.text.clone())
}

fn told(server: &Server) -> usize {
    server
        .borrow()
        .log
        .iter()
        .filter(|(m, p)| *m == Method::Post && p == "/lanes")
        .count()
}

fn got_own_frame_back(c: &Client) -> bool {
    c.seen
        .iter()
        .any(|e| matches!(e, Effect::Dropped { reason } if reason.contains("own ")))
}

#[test]
fn two_friends_who_follow_the_lanes_each_write_on_their_own_and_get_nothing_back() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let (ta, tb) = (topics_of(&server, &a, &b), topics_of(&server, &b, &a));
    assert_ne!(ta.lane, tb.lane);

    // Each reads the shared topic and the other's lane, never their own.
    for (me, mine, theirs) in [(&a, &ta, &tb), (&b, &tb, &ta)] {
        let subs = server.borrow().subscriptions(&me.id());
        for read in [
            &mine.shared,
            &mine.handshake,
            &theirs.lane,
            &theirs.handshake_lane,
        ] {
            assert!(subs.contains(read), "reads {read}");
        }
        for own in [&mine.lane, &mine.handshake_lane] {
            assert!(!subs.contains(own), "does not read {own}");
        }
    }

    send(&mut a, &b, "one way");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "and back");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_text(&b, &a).as_deref(), Some("and back"));
    assert_eq!(last_text(&a, &b).as_deref(), Some("and back"));

    // The handshake and everything after it went on the lanes.
    assert!(routed(&server, &ta.lane) > 0 && routed(&server, &tb.lane) > 0);
    assert!(routed(&server, &ta.handshake_lane) + routed(&server, &tb.handshake_lane) > 0);
    assert_eq!(
        routed(&server, &ta.shared),
        0,
        "nothing on the shared topic"
    );
    assert_eq!(routed(&server, &ta.handshake), 0);
    assert!(!got_own_frame_back(&a) && !got_own_frame_back(&b));
}

#[test]
fn with_a_friend_who_knows_no_lanes_the_shared_topic_carries_everything() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    knows_no_lanes(&server, &b);
    Client::befriend(&mut a, &mut b);
    let ta = topics_of(&server, &a, &b);
    let tb = topics_of(&server, &b, &a);

    send(&mut a, &b, "one way");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "and back");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_text(&a, &b).as_deref(), Some("and back"));
    assert_eq!(last_text(&b, &a).as_deref(), Some("and back"));
    assert!(routed(&server, &ta.shared) > 0);
    assert_eq!(routed(&server, &ta.lane) + routed(&server, &tb.lane), 0);
    assert_eq!(
        routed(&server, &ta.handshake_lane) + routed(&server, &tb.handshake_lane),
        0
    );
    // On the shared topic the broker hands each their own frames back.
    assert!(got_own_frame_back(&a));
}

#[test]
fn the_switch_comes_while_running_and_is_taken_back_when_the_friend_stops_following() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    knows_no_lanes(&server, &b);
    Client::befriend(&mut a, &mut b);
    let ta = topics_of(&server, &a, &b);
    send(&mut a, &b, "shared");
    settle(&mut [&mut a, &mut b]);
    send(&mut a, &b, "shared still");
    settle(&mut [&mut a, &mut b]);
    assert!(routed(&server, &ta.shared) > 0);
    assert_eq!(routed(&server, &ta.lane), 0);

    // The friend's client now follows the lanes: both are told to read.
    server.borrow_mut().deaf_to_lanes.clear();
    server.borrow_mut().set_lanes(&b.id(), true);
    settle(&mut [&mut a, &mut b]);
    let before = routed(&server, &ta.shared);
    send(&mut a, &b, "on the lane");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_text(&b, &a).as_deref(), Some("on the lane"));
    assert!(routed(&server, &ta.lane) > 0);
    assert_eq!(routed(&server, &ta.shared), before);

    // And no more (an older app installed over the newer one).
    server.borrow_mut().set_lanes(&b.id(), false);
    settle(&mut [&mut a, &mut b]);
    let on_lane = routed(&server, &ta.lane);
    send(&mut a, &b, "shared again");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_text(&b, &a).as_deref(), Some("shared again"));
    assert_eq!(routed(&server, &ta.lane), on_lane);
    assert!(routed(&server, &ta.shared) > before);
}

#[test]
fn a_friend_whose_list_is_stale_is_still_read_on_the_shared_topic() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let (ta, tb) = (topics_of(&server, &a, &b), topics_of(&server, &b, &a));
    send(&mut a, &b, "first");
    settle(&mut [&mut a, &mut b]);

    // `b` reads a list that says "shared"; `a` has not read since.
    server.borrow_mut().users.get_mut(&a.id()).unwrap().lanes = false;
    server.borrow_mut().nudge_one(&b.id());
    settle(&mut [&mut b]);
    let shared = routed(&server, &tb.shared);
    send(&mut b, &a, "from the shared topic");
    settle(&mut [&mut a, &mut b]);
    assert!(routed(&server, &tb.shared) > shared);
    assert_eq!(last_text(&a, &b).as_deref(), Some("from the shared topic"));
    // `a` still writes on its lane, which `b` reads whatever its list says.
    let lane = routed(&server, &ta.lane);
    send(&mut a, &b, "from the lane");
    settle(&mut [&mut a, &mut b]);
    assert!(routed(&server, &ta.lane) > lane);
    assert_eq!(last_text(&b, &a).as_deref(), Some("from the lane"));
}

#[test]
fn a_client_says_it_follows_the_lanes_once_the_broker_confirmed_its_subscriptions() {
    let server = FakeServer::shared();
    let mut a = Client::signed_in(&server, "a");
    assert_eq!(told(&server), 1);
    assert!(server.borrow().users[&a.id()].lanes);
    // Signed in again, the server already knows.
    server.borrow_mut().lapse_sessions();
    a.start(a.now + 1);
    settle(&mut [&mut a]);
    assert_eq!(told(&server), 1);
}

#[test]
fn a_client_the_broker_refuses_a_lane_takes_its_word_back() {
    // The broker's rules are from before the lanes. With no friend there is
    // no lane to ask for, and both say they follow them.
    let server = FakeServer::shared();
    server.borrow_mut().broker.refuse_lanes = true;
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    assert!(server.borrow().users[&a.id()].lanes && server.borrow().users[&b.id()].lanes);

    // Friends, they ask for each other's lanes and are refused: each takes
    // their word back, and the shared topic carries what they write.
    Client::befriend(&mut a, &mut b);
    assert!(!server.borrow().users[&a.id()].lanes && !server.borrow().users[&b.id()].lanes);
    assert_eq!(told(&server), 4);
    let ta = topics_of(&server, &a, &b);
    send(&mut a, &b, "still there");
    settle(&mut [&mut a, &mut b]);
    send(&mut b, &a, "and here");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(last_text(&b, &a).as_deref(), Some("and here"));
    assert_eq!(last_text(&a, &b).as_deref(), Some("and here"));
    assert!(routed(&server, &ta.shared) > 0);
    assert_eq!(routed(&server, &ta.lane), 0);
}

#[test]
fn a_server_from_before_the_lanes_is_never_asked_about_them() {
    // Its broker's rules are as old as it is: a lane asked for is refused.
    let server = FakeServer::shared();
    server.borrow_mut().lanes_unknown = true;
    server.borrow_mut().broker.refuse_lanes = true;
    let mut a = Client::signed_in(&server, "a");
    let mut b = Client::signed_in(&server, "b");
    Client::befriend(&mut a, &mut b);
    let ta = topics_of(&server, &a, &b);
    send(&mut a, &b, "as before");
    settle(&mut [&mut a, &mut b]);
    assert_eq!(told(&server), 0);
    assert_eq!(last_text(&b, &a).as_deref(), Some("as before"));
    assert!(routed(&server, &ta.shared) > 0);
    assert_eq!(routed(&server, &ta.lane), 0);
}

#[test]
fn a_word_about_the_lanes_the_server_did_not_take_is_said_again_at_the_next_connection() {
    let server = FakeServer::shared();
    server.borrow_mut().fail_lanes = 1;
    let mut a = Client::signed_in(&server, "a");
    assert_eq!(told(&server), 1);
    assert!(!server.borrow().users[&a.id()].lanes);

    server.borrow_mut().mqtt_closed("a", 1);
    let e = a
        .engine
        .on_closed(1, hqchat_engine::CloseReason::Remote, a.now);
    a.pump(e);
    a.tick(a.now + 2_000);
    settle(&mut [&mut a]);
    assert_eq!(told(&server), 2);
    assert!(server.borrow().users[&a.id()].lanes);
}
