//! The session, ported from ratchet-session.test.ts, on real HQC-256 (the
//! TS suite uses a stub KEM; HQC's implicit rejection is the real thing
//! here). The payload is sealed with the message key and opened in
//! `verify`, which is what makes a forged key fail.

use std::collections::HashMap;

use hqc::{KeyPair, SecretKey};
use hqchat_protocol::aead;
use hqchat_protocol::ratchet::{self, MessageHeader, PrekeyBundle, PrekeySecrets, SessionState};
use hqchat_protocol::{HqcKem, Kem, OsEntropy};

const KEM: HqcKem = HqcKem;
const NOW: i64 = 1_700_000_000_000;

const MEDIUM_INDEX: u32 = 30;

struct Peer {
    identity: KeyPair,
    medium: KeyPair,
    one_time: HashMap<u32, SecretKey>,
    bundle: PrekeyBundle,
}

impl PrekeySecrets for Peer {
    fn identity_sk(&self) -> &SecretKey {
        &self.identity.secret
    }
    fn medium_sk(&self, index: u32) -> Option<SecretKey> {
        (index == MEDIUM_INDEX).then(|| self.medium.secret.clone())
    }
    fn one_time_sk(&self, id: u32) -> Option<&SecretKey> {
        self.one_time.get(&id)
    }
}

fn peer(with_one_time: bool) -> Peer {
    let identity = KEM.generate_keypair().unwrap();
    let medium = KEM.generate_keypair().unwrap();
    let mut one_time = HashMap::new();
    let mut ot_bundle = None;
    if with_one_time {
        let ot = KEM.generate_keypair().unwrap();
        ot_bundle = Some((ot.public.clone(), 7));
        one_time.insert(7, ot.secret);
    }
    let bundle = PrekeyBundle {
        identity_pk: identity.public.clone(),
        medium_pk: medium.public.clone(),
        medium_index: MEDIUM_INDEX,
        one_time: ot_bundle,
    };
    Peer {
        identity,
        medium,
        one_time,
        bundle,
    }
}

/// Alice's session to Bob, Bob's from Alice's first message, and that message.
fn pair() -> (SessionState, SessionState) {
    let bob = peer(true);
    let (mut alice, init) = ratchet::start_as_initiator(&KEM, &bob.bundle).unwrap();
    let first = send(&mut alice, "hello", NOW);
    let mut bob_state = ratchet::start_as_responder(&KEM, &bob, &init, NOW).unwrap();
    assert_eq!(receive(&mut bob_state, &first).as_deref(), Some("hello"));
    (alice, bob_state)
}

struct Sent {
    header: MessageHeader,
    sealed: Vec<u8>,
}

fn send(state: &mut SessionState, text: &str, now: i64) -> Sent {
    let s = ratchet::seal(&KEM, state, now).unwrap();
    let sealed = aead::seal_payload(text.as_bytes(), &s.key.0, b"", &mut OsEntropy).unwrap();
    Sent {
        header: s.header,
        sealed,
    }
}

/// Whether a frame starts a new chain. The step's header then rides on some
/// of the chain's later frames too, until the peer confirms it.
fn is_step(sent: &Sent) -> bool {
    sent.header.rk.is_some() && sent.header.n == 0
}

fn receive(state: &mut SessionState, sent: &Sent) -> Option<String> {
    let mut text = None;
    ratchet::open(
        &KEM,
        state,
        &sent.header,
        &mut |k| match aead::open_payload(&sent.sealed, &k.0, b"") {
            Ok(p) => {
                text = Some(String::from_utf8(p).unwrap());
                true
            }
            Err(_) => false,
        },
    )?;
    text
}

#[test]
fn the_first_message_needs_no_round_trip_and_carries_the_init() {
    let bob = peer(true);
    let (mut alice, init) = ratchet::start_as_initiator(&KEM, &bob.bundle).unwrap();
    let sealed = ratchet::seal(&KEM, &mut alice, NOW).unwrap();
    assert_eq!(
        sealed.init.as_ref(),
        Some(&init),
        "seal reports the init until the peer answers"
    );
    assert_eq!(sealed.header.cid, init.cid);
    assert!(
        sealed.header.rk.is_none(),
        "the init carries rk; the first msg does not step"
    );
}

#[test]
fn a_conversation_steps_on_direction_flips_and_stays_in_step() {
    let (mut alice, mut bob) = pair();
    let reply = send(&mut bob, "hi alice", NOW);
    assert!(
        reply.header.rk.is_some(),
        "Bob's first send steps against Alice's key"
    );
    assert_eq!(receive(&mut alice, &reply).as_deref(), Some("hi alice"));
    assert!(
        alice.pending_init.is_none(),
        "the reply retires the pending init"
    );
    for turn in 0..4 {
        let a = send(&mut alice, &format!("a{turn}"), NOW);
        assert_eq!(
            receive(&mut bob, &a).as_deref(),
            Some(format!("a{turn}").as_str())
        );
        let b = send(&mut bob, &format!("b{turn}"), NOW);
        assert_eq!(
            receive(&mut alice, &b).as_deref(),
            Some(format!("b{turn}").as_str())
        );
    }
}

#[test]
fn a_rapid_exchange_does_not_step_every_turn_and_a_run_steps_once_per_turn() {
    let (mut alice, mut bob) = pair();
    let first = send(&mut bob, "r0", NOW);
    assert!(
        first.header.rk.is_some(),
        "Bob's first reply steps: he has no sending chain"
    );
    receive(&mut alice, &first).unwrap();

    // Bob's step was his turn: however long his run, he does not step again
    // until a step of Alice's arrives, so the two can never cross.
    let run = ratchet::RATCHET_MAX_MESSAGES_PER_CHAIN * 3;
    for i in 0..run {
        let f = send(&mut bob, &format!("bulk{i}"), NOW + 1000);
        assert!(!is_step(&f), "bulk {i} does not step");
        assert_eq!(receive(&mut alice, &f), Some(format!("bulk{i}")));
    }

    // Alice holds the turn. Her first message retires the init chain, which
    // only the init secrets protect; then her run does not step again.
    let mut steps = 0;
    for i in 0..run {
        let f = send(&mut alice, &format!("a{i}"), NOW + 1000);
        if is_step(&f) {
            steps += 1;
            assert_eq!(i, 0, "the init chain goes on the first turn");
        }
        assert_eq!(receive(&mut bob, &f), Some(format!("a{i}")));
    }
    assert_eq!(steps, 1, "one step per turn");

    // The turn is Bob's again, and his chain is long past the cap.
    let f = send(&mut bob, "back", NOW + 1000);
    assert!(is_step(&f), "Bob steps on his turn");
    assert_eq!(receive(&mut alice, &f).as_deref(), Some("back"));
}

#[test]
fn steps_due_on_both_sides_at_once_never_cross() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "hi", NOW)).unwrap();
    receive(&mut bob, &send(&mut alice, "hi back", NOW)).unwrap();
    for _ in 0..3 {
        // Both chains are due (the cap, or "rotate keys now" on each side),
        // and each side sends before the other's message arrives.
        for s in [&mut alice, &mut bob] {
            s.sent_on_chain = ratchet::RATCHET_MAX_MESSAGES_PER_CHAIN;
            s.chain_started_at = i64::MIN;
        }
        let a = send(&mut alice, "from alice", NOW);
        let b = send(&mut bob, "from bob", NOW);
        assert!(!is_step(&a) || !is_step(&b), "at most one side steps");
        assert_eq!(receive(&mut bob, &a).as_deref(), Some("from alice"));
        assert_eq!(receive(&mut alice, &b).as_deref(), Some("from bob"));
    }
    // And the session goes on both ways.
    assert_eq!(
        receive(&mut bob, &send(&mut alice, "still here", NOW)).as_deref(),
        Some("still here")
    );
    assert_eq!(
        receive(&mut alice, &send(&mut bob, "me too", NOW)).as_deref(),
        Some("me too")
    );
}

#[test]
fn the_step_policy_is_count_first_with_time_as_the_backstop() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "hello", NOW)).unwrap();
    let interval = ratchet::RATCHET_MIN_STEP_INTERVAL_MS;

    let fresh = SessionState {
        sent_on_chain: 0,
        ..alice.clone()
    };
    assert!(
        !ratchet::should_step(&fresh, NOW + interval * 10),
        "an unused chain never steps"
    );

    let busy = SessionState {
        sent_on_chain: ratchet::RATCHET_MAX_MESSAGES_PER_CHAIN,
        chain_started_at: NOW,
        ..alice.clone()
    };
    assert!(
        ratchet::should_step(&busy, NOW + 1),
        "a chain at the cap steps immediately"
    );

    let slow = SessionState {
        sent_on_chain: 1,
        chain_started_at: NOW,
        ..alice
    };
    assert!(
        !ratchet::should_step(&slow, NOW + 5 * 60_000),
        "a reply 5 minutes later is cheap"
    );
    assert!(
        !ratchet::should_step(&slow, NOW + 10 * 60_000),
        "and one at 10 minutes"
    );
    assert!(
        ratchet::should_step(&slow, NOW + interval),
        "the backstop fires"
    );
}

#[test]
fn out_of_order_delivery_resolves_across_a_step() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    // Alice's first turn retires the init chain; what follows is on her new one.
    receive(&mut bob, &send(&mut alice, "turn", NOW)).unwrap();
    let m: Vec<Sent> = (0..3)
        .map(|i| send(&mut alice, &format!("m{i}"), NOW))
        .collect();
    assert_eq!(receive(&mut bob, &m[2]).as_deref(), Some("m2"));
    assert_eq!(receive(&mut bob, &m[0]).as_deref(), Some("m0"));
    assert_eq!(receive(&mut bob, &m[1]).as_deref(), Some("m1"));
}

#[test]
fn a_replayed_frame_yields_nothing_the_second_time() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    let m = send(&mut alice, "once", NOW);
    assert_eq!(receive(&mut bob, &m).as_deref(), Some("once"));
    assert_eq!(receive(&mut bob, &m), None);
}

#[test]
fn a_hostile_n_is_refused_without_walking() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    let mut m = send(&mut alice, "far", NOW);
    let before = bob.recv.as_ref().unwrap().n;
    m.header.n = u32::MAX;
    assert_eq!(receive(&mut bob, &m), None);
    assert_eq!(
        bob.recv.as_ref().unwrap().n,
        before,
        "nothing walked or committed"
    );
}

#[test]
fn a_forged_step_cannot_destroy_a_live_session() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    // An attacker encapsulates to Bob's public ratchet key and announces a key
    // of their own: the step decapsulates, but the attacker cannot know the
    // root, so no payload they seal verifies.
    let mallory = KEM.generate_keypair().unwrap();
    let (ct, _) = KEM.encapsulate(&bob.rk.public).unwrap();
    let forged = Sent {
        header: MessageHeader {
            cid: ratchet::chain_id(mallory.public.as_bytes()),
            rk: Some(mallory.public),
            kem_ct: Some(ct),
            n: 0,
            pn: 0,
        },
        sealed: aead::seal_payload(b"evil", &[7; 32], b"", &mut OsEntropy).unwrap(),
    };
    let root_before = bob.root.clone();
    assert_eq!(receive(&mut bob, &forged), None);
    assert_eq!(bob.root, root_before, "the root is untouched");
    let m = send(&mut alice, "still here", NOW);
    assert_eq!(receive(&mut bob, &m).as_deref(), Some("still here"));
}

#[test]
fn a_cached_key_is_not_burned_by_a_frame_that_fails_to_authenticate() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    // Alice's first turn retires the init chain; what follows is on her new one.
    receive(&mut bob, &send(&mut alice, "turn", NOW)).unwrap();
    let m0 = send(&mut alice, "m0", NOW);
    let m1 = send(&mut alice, "m1", NOW);
    receive(&mut bob, &m1).unwrap();
    let tampered = Sent {
        header: m0.header.clone(),
        sealed: vec![0; m0.sealed.len()],
    };
    assert_eq!(receive(&mut bob, &tampered), None);
    assert_eq!(
        receive(&mut bob, &m0).as_deref(),
        Some("m0"),
        "the genuine late frame still opens"
    );
}

#[test]
fn a_gap_past_max_skipped_is_refused_rather_than_bridged() {
    assert!(
        ratchet::walk_chain(
            &ratchet::SymmetricKey([1; 32]),
            0,
            ratchet::MAX_SKIPPED as u32 + 1
        )
        .is_err()
    );
    assert!(ratchet::walk_chain(&ratchet::SymmetricKey([1; 32]), 5, 4).is_err());
}

#[test]
fn an_exhausted_pool_still_starts_a_session_and_a_consumed_one_time_key_is_refused() {
    let bob = peer(false);
    let (mut alice, init) = ratchet::start_as_initiator(&KEM, &bob.bundle).unwrap();
    assert!(init.one_time.is_none());
    let first = send(&mut alice, "no pool", NOW);
    let mut bob_state = ratchet::start_as_responder(&KEM, &bob, &init, NOW).unwrap();
    assert_eq!(receive(&mut bob_state, &first).as_deref(), Some("no pool"));

    let mut bob2 = peer(true);
    let (_, init2) = ratchet::start_as_initiator(&KEM, &bob2.bundle).unwrap();
    bob2.one_time.clear();
    assert!(ratchet::start_as_responder(&KEM, &bob2, &init2, NOW).is_none());
}

#[test]
fn a_frame_naming_a_retired_chain_is_refused() {
    let (mut alice, mut bob) = pair();
    let b0 = send(&mut bob, "b0", NOW);
    receive(&mut alice, &b0).unwrap();
    receive(&mut bob, &send(&mut alice, "a0", NOW)).unwrap();
    receive(&mut alice, &send(&mut bob, "b1", NOW)).unwrap();
    // b0's chain is retired on Alice's side: replaying its step is refused.
    assert_eq!(receive(&mut alice, &b0), None);
    let m = send(&mut bob, "after", NOW);
    assert_eq!(receive(&mut alice, &m).as_deref(), Some("after"));
}

#[test]
fn stragglers_from_the_previous_chain_resolve_after_the_receiver_moved_on() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "x", NOW)).unwrap();
    // Alice's first turn retires the init chain; what follows is on her new one.
    receive(&mut bob, &send(&mut alice, "turn", NOW)).unwrap();
    let old: Vec<Sent> = (0..2)
        .map(|i| send(&mut alice, &format!("old{i}"), NOW))
        .collect();
    // Bob's step gives Alice the turn back.
    receive(
        &mut alice,
        &send(&mut bob, "y", NOW + ratchet::RATCHET_MIN_STEP_INTERVAL_MS),
    )
    .unwrap();
    let late_step = send(
        &mut alice,
        "new",
        NOW + ratchet::RATCHET_MIN_STEP_INTERVAL_MS,
    );
    assert!(late_step.header.rk.is_some());
    assert_eq!(receive(&mut bob, &late_step).as_deref(), Some("new"));
    assert_eq!(receive(&mut bob, &old[1]).as_deref(), Some("old1"));
    assert_eq!(receive(&mut bob, &old[0]).as_deref(), Some("old0"));
}

#[test]
fn a_step_frame_with_a_forged_index_is_refused_untouched() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "hi", NOW)).unwrap();
    let mut step = send(&mut alice, "step", NOW);
    assert!(step.header.rk.is_some());
    step.header.n = 5;
    let root = bob.root.clone();
    assert_eq!(receive(&mut bob, &step), None);
    assert_eq!(bob.root, root, "nothing committed");
}

#[test]
fn skipped_keys_expire_with_their_chain_after_enough_steps() {
    let (mut alice, mut bob) = pair();
    receive(&mut alice, &send(&mut bob, "hi", NOW)).unwrap();
    // Alice's first turn steps; one of its messages goes missing.
    let first = send(&mut alice, "a0", NOW);
    let late = send(&mut alice, "late", NOW);
    let after = send(&mut alice, "a2", NOW);
    receive(&mut bob, &first).unwrap();
    receive(&mut bob, &after).unwrap();
    assert!(!bob.skipped.is_empty(), "the missing one's key is kept");
    // Enough turns for that chain to be MAX_SKIPPED_CHAINS steps behind.
    for i in 0..ratchet::MAX_SKIPPED_CHAINS {
        let t = NOW + (i as i64 + 1) * ratchet::RATCHET_MIN_STEP_INTERVAL_MS;
        receive(&mut alice, &send(&mut bob, "b", t)).unwrap();
        receive(&mut bob, &send(&mut alice, "a", t)).unwrap();
    }
    assert!(bob.skipped.is_empty(), "the key went with its chain");
    assert_eq!(receive(&mut bob, &late), None);
}

const MINUTE: i64 = 60_000;

/// A few turns, ending with Bob holding a fresh key from Alice: Bob's next
/// send after a quiet spell steps.
fn settled_pair() -> (SessionState, SessionState) {
    let (mut alice, mut bob) = pair();
    for t in 0..3 {
        let b = send(&mut bob, &format!("b{t}"), NOW + t * MINUTE);
        assert!(receive(&mut alice, &b).is_some());
        let a = send(&mut alice, &format!("a{t}"), NOW + t * MINUTE);
        assert!(receive(&mut bob, &a).is_some());
    }
    assert!(bob.peer_key_fresh && !alice.peer_key_fresh);
    (alice, bob)
}

#[test]
fn a_lost_step_frame_does_not_break_the_conversation() {
    let (mut alice, mut bob) = settled_pair();
    let later = NOW + 4 * 60 * MINUTE;
    let lost = send(&mut bob, "lost", later);
    assert!(lost.header.rk.is_some(), "the quiet spell makes Bob step");
    // The broker drops it. Both sides carry on.
    for t in 1..=3 {
        let now = later + t * 20 * MINUTE;
        let b = send(&mut bob, &format!("B{t}"), now);
        assert_eq!(
            receive(&mut alice, &b).as_deref(),
            Some(format!("B{t}").as_str()),
            "Bob's frame {t} after the lost step still opens"
        );
        let a = send(&mut alice, &format!("A{t}"), now);
        assert_eq!(
            receive(&mut bob, &a).as_deref(),
            Some(format!("A{t}").as_str())
        );
    }
    // The lost frame itself still opens if the broker finds it late.
    assert_eq!(receive(&mut alice, &lost).as_deref(), Some("lost"));
}

#[test]
fn a_step_rides_its_first_frames_until_the_peer_steps_back() {
    let (mut alice, mut bob) = settled_pair();
    let later = NOW + 4 * 60 * MINUTE;
    let first = send(&mut bob, "one", later);
    let second = send(&mut bob, "two", later);
    assert_eq!(second.header.rk, first.header.rk, "the same step again");
    assert_eq!(second.header.kem_ct, first.header.kem_ct);
    assert_eq!((first.header.n, second.header.n), (0, 1));
    assert!(receive(&mut alice, &second).is_some());
    assert!(receive(&mut alice, &first).is_some());
    // Alice steps back against Bob's new key: proof that it arrived.
    let back = send(&mut alice, "back", later + 2 * MINUTE);
    assert!(is_step(&back));
    assert!(receive(&mut bob, &back).is_some());
    // Bob's chain is young: no step of his own is due.
    let after = send(&mut bob, "three", later + 3 * MINUTE);
    assert!(
        after.header.rk.is_none() && after.header.kem_ct.is_none(),
        "the peer's step retires the repeated header"
    );
    assert!(receive(&mut alice, &after).is_some());
}

#[test]
fn a_confirmed_step_stops_riding() {
    let (mut alice, mut bob) = settled_pair();
    let later = NOW + 4 * 60 * MINUTE;
    let first = send(&mut bob, "one", later);
    assert!(receive(&mut alice, &first).is_some());
    // A receipt for "one" proves Alice holds the chain, before any step of hers.
    assert!(
        !ratchet::confirm_step(&mut bob, &[0; 16]),
        "another chain confirms nothing"
    );
    assert!(bob.pending_step.is_some());
    assert!(ratchet::confirm_step(&mut bob, &first.header.cid));
    let next = send(&mut bob, "two", later);
    assert!(next.header.rk.is_none() && next.header.kem_ct.is_none());
    assert!(receive(&mut alice, &next).is_some());
}

#[test]
fn a_repeated_step_is_not_entered_twice() {
    let (mut alice, mut bob) = settled_pair();
    let later = NOW + 4 * 60 * MINUTE;
    let first = send(&mut bob, "one", later);
    let second = send(&mut bob, "two", later);
    assert!(receive(&mut alice, &first).is_some());
    let root = alice.root.clone();
    assert!(receive(&mut alice, &second).is_some());
    assert_eq!(alice.root, root, "the second carrier reads the same chain");
    assert_eq!(receive(&mut alice, &second), None, "and is not replayable");
}

/// Bob steps after a quiet spell and sends `count` frames nobody answers.
fn unanswered_run(bob: &mut SessionState, count: u32) -> Vec<Sent> {
    let later = NOW + 4 * 60 * MINUTE;
    (0..count)
        .map(|i| send(bob, &format!("m{i}"), later))
        .collect()
}

#[test]
fn an_unconfirmed_step_rides_the_first_two_frames_then_every_eighth() {
    let (_alice, mut bob) = settled_pair();
    let run = unanswered_run(&mut bob, 26);
    let carriers: Vec<u32> = run
        .iter()
        .filter(|f| f.header.rk.is_some())
        .map(|f| f.header.n)
        .collect();
    assert_eq!(carriers, [0, 1, 8, 16, 24]);
    for f in &run {
        assert_eq!(
            f.header.rk.is_some(),
            f.header.kem_ct.is_some(),
            "the key and the ciphertext travel together"
        );
        assert_eq!(f.header.cid, run[0].header.cid, "one chain throughout");
        if f.header.rk.is_some() {
            assert_eq!(f.header.rk, run[0].header.rk, "the same step each time");
            assert_eq!(f.header.kem_ct, run[0].header.kem_ct);
        }
    }
    for n in [0, 1, 8, 16, 4096] {
        assert!(ratchet::carries_step(n), "{n} carries");
    }
    for n in [2, 7, 9, 15, 4097, u32::MAX] {
        assert!(!ratchet::carries_step(n), "{n} does not carry");
    }
}

#[test]
fn frames_between_carriers_open_once_the_chain_is_entered() {
    let (mut alice, mut bob) = settled_pair();
    let run = unanswered_run(&mut bob, 8);
    for (i, f) in run.iter().enumerate() {
        assert_eq!(
            receive(&mut alice, f).as_deref(),
            Some(format!("m{i}").as_str())
        );
    }
}

#[test]
fn a_frame_ahead_of_its_step_waits_and_opens_after_the_next_carrier() {
    let (mut alice, mut bob) = settled_pair();
    let run = unanswered_run(&mut bob, 10);
    // The broker lost both first carriers: frames 2 to 7 name a chain Alice
    // cannot enter yet.
    for f in &run[2..8] {
        assert_eq!(receive(&mut alice, f), None);
        assert!(
            ratchet::awaits_step(&alice, &f.header),
            "frame {} is worth keeping",
            f.header.n
        );
    }
    let root = alice.root.clone();
    assert_eq!(receive(&mut alice, &run[8]).as_deref(), Some("m8"));
    assert_ne!(alice.root, root, "the carrier at 8 enters the chain");
    for (i, f) in run.iter().enumerate().take(8).skip(2) {
        assert!(!ratchet::awaits_step(&alice, &f.header));
        assert_eq!(
            receive(&mut alice, f).as_deref(),
            Some(format!("m{i}").as_str()),
            "frame {i} opens from the keys the walk to 8 left"
        );
    }
    assert_eq!(receive(&mut alice, &run[9]).as_deref(), Some("m9"));
    // The lost carriers still open if the broker finds them late.
    assert_eq!(receive(&mut alice, &run[0]).as_deref(), Some("m0"));
    assert_eq!(receive(&mut alice, &run[1]).as_deref(), Some("m1"));
}

#[test]
fn only_a_stepless_frame_of_an_unentered_chain_awaits_its_step() {
    let (mut alice, mut bob) = settled_pair();
    let before = send(&mut bob, "on the chain alice holds", NOW + 3 * MINUTE);
    assert!(
        !ratchet::awaits_step(&alice, &before.header),
        "the current chain"
    );
    let run = unanswered_run(&mut bob, 3);
    assert!(
        !ratchet::awaits_step(&alice, &run[0].header),
        "a carrier enters by itself"
    );
    assert!(ratchet::awaits_step(&alice, &run[2].header));
    assert!(receive(&mut alice, &run[0]).is_some());
    assert!(
        !ratchet::awaits_step(&alice, &run[2].header),
        "the chain is entered"
    );
    // Alice steps back, retiring Bob's chain; a straggler of it awaits nothing.
    let back = send(&mut alice, "back", NOW + 5 * 60 * MINUTE);
    assert!(receive(&mut bob, &back).is_some());
    let next = send(&mut bob, "next chain", NOW + 6 * 60 * MINUTE);
    assert!(receive(&mut alice, &next).is_some());
    assert!(
        !ratchet::awaits_step(&alice, &run[2].header),
        "a chain already left"
    );
}

#[test]
fn a_receipt_confirms_a_step_whichever_frame_it_names() {
    let (mut alice, mut bob) = settled_pair();
    let run = unanswered_run(&mut bob, 8);
    assert!(receive(&mut alice, &run[0]).is_some());
    // Alice's receipt names frame 5, which carried nothing: she holds the chain all the same.
    assert!(receive(&mut alice, &run[5]).is_some());
    assert!(ratchet::confirm_step(&mut bob, &run[5].header.cid));
    let eighth = send(&mut bob, "m8", NOW + 4 * 60 * MINUTE);
    assert_eq!(eighth.header.n, 8);
    assert!(eighth.header.rk.is_none() && eighth.header.kem_ct.is_none());
}
