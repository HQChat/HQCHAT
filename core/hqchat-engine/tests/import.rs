//! Importing another implementation's state (the TS bot's file, later the
//! Apple app's): the identity a seed derives, and sessions that keep working.

mod support;

use std::sync::Arc;

use hqc::{KeyPair, SecretKey};
use hqchat_engine::software::{MemoryStore, SoftwareVault};
use hqchat_engine::{
    CoreError, Delivery, Effect, Engine, Import, ImportIdentity, ImportMessage, ImportPeer,
    ImportPending, ImportSchedule,
};
use hqchat_protocol::HqcKem;
use hqchat_protocol::ratchet::{self, PrekeyBundle, PrekeySecrets};
use support::{Client, EPOCH, FakeServer, NOW, User, seeded, seeded_id, settle};

fn seed(fill: u8) -> [u8; 32] {
    [fill; 32]
}

fn identity(fill: u8) -> KeyPair {
    hqc::keypair_from_seed(&hqc::Seed::from_bytes(seed(fill))).unwrap()
}

fn seeded_schedule() -> ImportSchedule {
    ImportSchedule {
        chain: None,
        epoch: EPOCH,
    }
}

fn only_seed(fill: u8) -> Import {
    Import {
        identity: ImportIdentity::Seed(seed(fill)),
        schedule: seeded_schedule(),
        prekeys: None,
        peers: vec![],
        messages: vec![],
        pending: vec![],
        sent: vec![],
    }
}

#[test]
fn a_seed_imports_as_the_identity_it_derives_and_survives_a_restart() {
    let vault = Arc::new(SoftwareVault::default());
    let store = Arc::new(MemoryStore::default());
    let engine = Engine::new(support::config("p"), vault.clone(), store.clone()).unwrap();
    assert_eq!(
        engine.import(only_seed(9), 0).unwrap(),
        vec![Effect::TierChanged(hqchat_engine::Tier::Software)]
    );
    assert!(
        engine.create_identity(NOW).is_err(),
        "an imported profile has its identity"
    );
    assert!(engine.import(only_seed(9), 0).is_err(), "imports once");

    let restarted = Engine::new(support::config("p"), vault, store).unwrap();
    restarted.unlock(0).unwrap();
    assert_eq!(engine.my_id().unwrap(), seeded_id(seed(9)));
    assert_eq!(
        restarted.my_id().unwrap(),
        seeded_id(seed(9)),
        "the same id"
    );
    let peer = "a".repeat(64);
    assert_eq!(restarted.history(peer, None, 1), Ok(vec![]));
}

#[test]
fn a_record_that_does_not_hash_to_its_peer_is_refused_and_nothing_is_kept() {
    let store = Arc::new(MemoryStore::default());
    let engine = Engine::new(
        support::config("p"),
        Arc::new(SoftwareVault::default()),
        store.clone(),
    )
    .unwrap();
    let mut import = only_seed(9);
    import.peers.push(ImportPeer {
        id: seeded_id(seed(1)),
        username: None,
        convo_id: None,
        handshake_id: None,
        pinned_record: Some(seeded(seed(2)).encode()),
        session: None,
        blocked_at: None,
        vanished_at: None,
        verified: false,
    });
    assert!(matches!(engine.import(import, 0), Err(CoreError::State(_))));
    assert!(store.snapshot().is_empty(), "nothing was written");
    engine
        .import(only_seed(9), 0)
        .expect("a refused import can be redone");
}

#[test]
fn an_identity_whose_halves_do_not_match_is_refused() {
    let store = Arc::new(MemoryStore::default());
    let engine = Engine::new(
        support::config("p"),
        Arc::new(SoftwareVault::default()),
        store.clone(),
    )
    .unwrap();
    let pair = |public: &KeyPair, secret: &KeyPair| Import {
        identity: ImportIdentity::KeyPair {
            public: public.public.as_bytes().to_vec(),
            secret: zeroize::Zeroizing::new(secret.secret.as_bytes().to_vec()),
        },
        schedule: ImportSchedule {
            chain: Some(zeroize::Zeroizing::new([3; 32])),
            epoch: EPOCH,
        },
        ..only_seed(0)
    };
    assert!(matches!(
        engine.import(pair(&identity(1), &identity(2)), 0),
        Err(CoreError::State(_))
    ));
    assert!(store.snapshot().is_empty(), "nothing was written");
    engine
        .import(pair(&identity(1), &identity(1)), 0)
        .expect("a matching pair imports");
}

#[test]
fn a_key_pair_from_before_v3_gets_a_fresh_schedule_and_a_new_id() {
    let pair = identity(4);
    let import = |chain: Option<[u8; 32]>| Import {
        identity: ImportIdentity::KeyPair {
            public: pair.public.as_bytes().to_vec(),
            secret: zeroize::Zeroizing::new(pair.secret.as_bytes().to_vec()),
        },
        schedule: ImportSchedule {
            chain: chain.map(zeroize::Zeroizing::new),
            epoch: EPOCH,
        },
        ..only_seed(0)
    };
    // The id the server registers when the imported profile signs in.
    let id_of = |chain: Option<[u8; 32]>| {
        let server = FakeServer::shared();
        let mut c = Client::new(&server, "p");
        c.engine.import(import(chain), NOW).unwrap();
        c.start(NOW);
        let ids: Vec<String> = server.borrow().users.keys().cloned().collect();
        assert_eq!(ids.len(), 1, "signed in");
        ids.into_iter().next().unwrap()
    };
    let fresh = id_of(None);
    assert_ne!(
        fresh,
        hqchat_protocol::PeerId::of(&pair.public).to_string(),
        "not the v2 id"
    );
    assert_ne!(fresh, id_of(None), "each import draws its own chain");
    assert_eq!(
        id_of(Some([3; 32])),
        id_of(Some([3; 32])),
        "a given chain keeps its id"
    );
}

/// Bob's prekey secrets, as `start_as_responder` reads them.
struct Secrets {
    identity: SecretKey,
    medium: SecretKey,
}

impl PrekeySecrets for Secrets {
    fn identity_sk(&self) -> &SecretKey {
        &self.identity
    }
    fn medium_sk(&self, _index: u32) -> Option<SecretKey> {
        Some(self.medium.clone())
    }
    fn one_time_sk(&self, _id: u32) -> Option<&SecretKey> {
        None
    }
}

#[test]
fn imported_sessions_keep_the_conversation_going_both_ways() {
    // A session two other clients opened before moving to the core: alice
    // started it, bob answered.
    let bob_id = identity(2);
    let medium = hqc::generate_keypair().unwrap();
    let bundle = PrekeyBundle {
        identity_pk: bob_id.public.clone(),
        medium_pk: medium.public.clone(),
        medium_index: 0,
        one_time: None,
    };
    let (alice_session, init) = ratchet::start_as_initiator(&HqcKem, &bundle).unwrap();
    let secrets = Secrets {
        identity: bob_id.secret.clone(),
        medium: medium.secret.clone(),
    };
    let bob_session = ratchet::start_as_responder(&HqcKem, &secrets, &init, NOW).unwrap();

    // The server already knows both accounts and their friendship.
    let server = FakeServer::shared();
    let (alice_rec, bob_rec) = (seeded(seed(1)), seeded(seed(2)));
    let (a, b) = (seeded_id(seed(1)), seeded_id(seed(2)));
    let (convo, handshake) = {
        let mut s = server.borrow_mut();
        for (id, r) in [(&a, &alice_rec), (&b, &bob_rec)] {
            s.users.insert(
                id.clone(),
                User {
                    pk_hex: hex::encode(r.public_key().as_bytes()),
                    root_hex: hex::encode(r.prekey_root()),
                    epoch: r.epoch(),
                    ..Default::default()
                },
            );
        }
        let f = support::Friendship {
            convo: "c".repeat(64),
            handshake: "d".repeat(64),
        };
        s.friendships.insert(FakeServer::pair_of(&a, &b), f.clone());
        (f.convo, f.handshake)
    };
    let peer = |id: &str, record: &hqchat_protocol::identity::IdentityRecord, session| ImportPeer {
        id: id.into(),
        username: None,
        convo_id: Some(convo.clone()),
        handshake_id: Some(handshake.clone()),
        pinned_record: Some(record.encode()),
        session: Some(session),
        blocked_at: None,
        vanished_at: None,
        verified: false,
    };
    let start = |profile: &str, fill: u8, peers: Vec<ImportPeer>| {
        let mut c = Client::new(&server, profile);
        let e = c
            .engine
            .import(
                Import {
                    identity: ImportIdentity::Seed(seed(fill)),
                    schedule: seeded_schedule(),
                    prekeys: None,
                    peers,
                    messages: vec![],
                    pending: vec![],
                    sent: vec![],
                },
                NOW,
            )
            .unwrap();
        c.pump(e);
        c.engine_id = seeded_id(seed(fill));
        c.start(NOW);
        c
    };
    let alice_copy = alice_session.clone();
    let mut alice = start("a", 1, vec![peer(&b, &bob_rec, alice_session)]);
    let mut bob = start("b", 2, vec![peer(&a, &alice_rec, bob_session)]);

    let e = bob
        .engine
        .send_text(alice.id(), "from bob".into(), NOW)
        .unwrap();
    bob.pump(e);
    let from_bob = server
        .borrow()
        .broker
        .routed
        .iter()
        .find(|(topic, _)| topic.starts_with("cv/"))
        .cloned()
        .expect("bob's frame went through the broker");
    settle(&mut [&mut alice, &mut bob]);
    let e = alice
        .engine
        .send_text(bob.id(), "from alice".into(), NOW)
        .unwrap();
    alice.pump(e);
    settle(&mut [&mut alice, &mut bob]);

    let received = |c: &Client, from: &Client| -> Vec<String> {
        c.engine
            .history(from.id(), None, 10)
            .unwrap()
            .into_iter()
            .filter(|m| !m.outgoing)
            .map(|m| m.text)
            .collect()
    };
    assert_eq!(received(&alice, &bob), ["from bob"]);
    assert_eq!(received(&bob, &alice), ["from alice"]);
    assert!(
        !server
            .borrow()
            .log
            .iter()
            .any(|(_, path)| path == "/prekeys/claim"),
        "no new session was opened: the imported ones carried both messages"
    );

    // The same message, as a frame the old implementation had kept unopened
    // while locked: the import's drain opens it into the new profile's history.
    let mut later = Client::new(&server, "a-later");
    let e = later
        .engine
        .import(
            Import {
                identity: ImportIdentity::Seed(seed(1)),
                schedule: seeded_schedule(),
                prekeys: None,
                peers: vec![peer(&b, &bob_rec, alice_copy)],
                messages: vec![],
                pending: vec![ImportPending {
                    topic: from_bob.0,
                    payload: from_bob.1,
                    at: NOW,
                }],
                sent: vec![],
            },
            NOW,
        )
        .unwrap();
    later.pump(e);
    later.engine_id = a.clone();
    assert_eq!(received(&later, &bob), ["from bob"]);
}

#[test]
fn history_imports_in_order_and_new_messages_sort_after_it() {
    let engine = Engine::new(
        support::config("p"),
        Arc::new(SoftwareVault::default()),
        Arc::new(MemoryStore::default()),
    )
    .unwrap();
    let friend = "a".repeat(64);
    let message = |id: &str, outgoing, at| ImportMessage {
        peer: friend.clone(),
        msg_id: id.into(),
        outgoing,
        text: format!("text {id}"),
        at,
        delivery: outgoing.then_some(Delivery::Delivered),
        read: true,
    };
    let mut import = only_seed(9);
    import.messages = vec![message("b", false, NOW + 5), message("a", true, NOW)];
    engine.import(import, NOW).unwrap();
    let history = engine.history(friend.clone(), None, 10).unwrap();
    assert_eq!(
        history
            .iter()
            .map(|m| (m.msg_id.as_str(), m.outgoing))
            .collect::<Vec<_>>(),
        [("a", true), ("b", false)]
    );
    assert_eq!(history[0].delivery, Some(Delivery::Delivered));

    let mut bad = only_seed(8);
    bad.messages = vec![ImportMessage {
        peer: "not an id".into(),
        ..message("c", false, NOW)
    }];
    let other = Engine::new(
        support::config("q"),
        Arc::new(SoftwareVault::default()),
        Arc::new(MemoryStore::default()),
    )
    .unwrap();
    assert!(
        other.import(bad, NOW).is_err(),
        "a message for no valid peer refuses the import"
    );
}

#[test]
fn read_flags_and_friend_states_come_across() {
    let engine = Engine::new(
        support::config("p"),
        Arc::new(SoftwareVault::default()),
        Arc::new(MemoryStore::default()),
    )
    .unwrap();
    let id = |fill: u8| format!("{fill:02x}").repeat(32);
    let friend = |fill, blocked_at, vanished_at| ImportPeer {
        id: id(fill),
        username: None,
        convo_id: Some("c".repeat(64)),
        handshake_id: Some("d".repeat(64)),
        pinned_record: None,
        session: None,
        blocked_at,
        vanished_at,
        verified: false,
    };
    let message = |msg_id: &str, outgoing, at, read| ImportMessage {
        peer: id(1),
        msg_id: msg_id.into(),
        outgoing,
        text: msg_id.into(),
        at,
        delivery: None,
        read,
    };
    let mut import = only_seed(9);
    import.messages = vec![
        message("seen", false, NOW, true),
        message("mine", true, NOW + 1, false),
        message("new 1", false, NOW + 2, false),
        message("new 2", false, NOW + 3, false),
    ];
    import.peers = vec![
        friend(1, None, None),
        friend(2, Some(NOW), None),
        friend(3, None, Some(NOW)),
    ];
    engine.import(import, NOW).unwrap();
    let friends = engine.friends();
    let by = |fill| friends.iter().find(|f| f.id == id(fill)).unwrap();
    assert_eq!(by(1).unread, 2, "unread after the newest message seen");
    assert_eq!(by(2).blocked_at, Some(NOW));
    assert_eq!(by(3).vanished_at, Some(NOW));
    assert!(
        engine.send_text(id(2), "hi".into(), NOW).is_err(),
        "a blocked friend stays read-only"
    );
}
