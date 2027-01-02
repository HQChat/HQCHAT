//! The binding layer itself: the foreign traits implemented here as the apps
//! will, driven through the FFI Engine.

use std::sync::Arc;

use hqchat_engine::KeyVault as _;
use hqchat_engine::Store as _;
use hqchat_engine::software::{MemoryStore, SoftwareVault};
use hqchat_ffi::*;

/// A week boundary, where the seeded schedules here start.
const EPOCH: u64 = 1_789_603_200;
/// A day into that schedule's first period, in milliseconds.
const NOW: i64 = 1_789_689_600_000;

struct Vault(SoftwareVault);

impl KeyVault for Vault {
    fn create(&self) -> Result<Tier, VaultError> {
        self.0
            .create()
            .map(Into::into)
            .map_err(|_| VaultError::Missing)
    }
    fn device_public_key(&self) -> Result<Vec<u8>, VaultError> {
        self.0.device_public_key().map_err(|_| VaultError::Missing)
    }
    fn agree(&self, ephemeral_public: Vec<u8>) -> Result<Vec<u8>, VaultError> {
        self.0
            .agree(ephemeral_public)
            .map_err(|_| VaultError::Locked)
    }
    fn state_secret(&self) -> Result<Vec<u8>, VaultError> {
        self.0.state_secret().map_err(|_| VaultError::Locked)
    }
    fn tier(&self) -> Tier {
        Tier::Software
    }
}

struct Blobs(MemoryStore);

impl Store for Blobs {
    fn get(&self, key: String) -> Option<Vec<u8>> {
        self.0.get(key)
    }
    fn put(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        self.0.put(key, value).map_err(|_| StoreError::Write {
            reason: "full".into(),
        })
    }
    fn append(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        self.0.append(key, value).map_err(|_| StoreError::Write {
            reason: "full".into(),
        })
    }
    fn delete(&self, key: String) {
        self.0.delete(key)
    }
    fn list(&self, prefix: String) -> Vec<String> {
        self.0.list(prefix)
    }
}

fn config() -> Config {
    Config {
        server_url: "https://hqchat.test".into(),
        profile_id: "p".into(),
        device: Device::Ios,
        hqn_pins: vec![],
        media_url: Some("https://media.test".into()),
        moderation_key: None,
        hide: false,
    }
}

#[test]
fn the_mode_a_shell_kept_is_the_engines_and_choosing_it_again_does_nothing() {
    use hqchat_engine::{Config as CoreConfig, Mode};
    assert_eq!(CoreConfig::from(config()).mode, Mode::Speed);
    let kept = Config {
        hide: true,
        ..config()
    };
    assert_eq!(CoreConfig::from(kept.clone()).mode, Mode::Hide);

    let vault: Arc<dyn KeyVault> = Arc::new(Vault(SoftwareVault::default()));
    let store: Arc<dyn Store> = Arc::new(Blobs(MemoryStore::default()));
    let engine = Engine::new(kept, vault, store).unwrap();
    engine.create_identity(NOW).unwrap();
    // Already in hide: nothing to close, nothing to open.
    assert!(engine.set_mode(true, NOW).is_empty());
    // Speed is another mode. With no link up there is none to close, and
    // choosing it a second time is choosing the mode in use.
    engine.set_mode(false, NOW);
    assert!(engine.set_mode(false, NOW).is_empty());
}

#[test]
fn files_go_only_to_friends_and_come_only_from_messages() {
    let vault: Arc<dyn KeyVault> = Arc::new(Vault(SoftwareVault::default()));
    let store: Arc<dyn Store> = Arc::new(Blobs(MemoryStore::default()));
    let engine = Engine::new(config(), vault, store).unwrap();
    engine.create_identity(NOW).unwrap();
    let stranger = "a".repeat(64);
    let file = OutgoingFile {
        kind: MediaKind::Image,
        content: vec![1; 1000],
        preview: vec![],
        width: 10,
        height: 10,
        duration_ms: 0,
        name: String::new(),
        path: None,
    };
    assert!(engine.send_file(stranger.clone(), file, 0).is_err());
    let clip = OnDisk::holding("stranger", &[1; 1000]);
    assert!(
        engine
            .send_file(stranger.clone(), clip.file(Vec::new()), 0)
            .is_err(),
        "nor one left on the disk"
    );
    assert!(engine.fetch_media(stranger.clone(), "m".into()).is_err());
    assert!(engine.media_content(stranger, "m".into()).is_err());
    assert!(
        engine.on_uploaded(7, 200, 0).is_empty(),
        "an unknown job is ignored"
    );
    assert!(engine.on_downloaded(7, 200, vec![1, 2]).is_empty());
}

#[test]
fn an_engine_runs_on_foreign_vault_and_store() {
    let vault: Arc<dyn KeyVault> = Arc::new(Vault(SoftwareVault::default()));
    let store: Arc<dyn Store> = Arc::new(Blobs(MemoryStore::default()));
    let engine = Engine::new(config(), vault.clone(), store.clone()).unwrap();
    assert_eq!(
        engine.create_identity(NOW).unwrap(),
        vec![Effect::TierChanged {
            tier: Tier::Software
        }]
    );
    let started = engine.start(
        0,
        NetworkInfo {
            key: "wifi".into(),
            expensive: false,
        },
    );
    assert!(started.iter().any(
        |e| matches!(e, Effect::Http { path, method: Method::Post, .. } if path == "/auth/init")
    ));

    let again = Engine::new(config(), vault, store).unwrap();
    assert_eq!(again.unlock(0).unwrap(), vec![Effect::FriendsChanged]);
    assert_eq!(again.history("a".repeat(64), None, 5).unwrap(), vec![]);
    assert_eq!(
        again.send_text("b".repeat(64), "hi".into(), 0),
        Err(CoreError::NotAFriend)
    );
    again.lock();
    assert_eq!(
        again.history("a".repeat(64), None, 5),
        Err(CoreError::Locked)
    );
    assert_eq!(core_api_version(), hqchat_engine::CORE_API_VERSION);
}

/// What the Apple importer hands over, built here from a real session.
fn import_data() -> (ImportData, String) {
    use hqchat_protocol::HqcKem;
    use hqchat_protocol::ratchet::{self, PrekeyBundle};
    let me = hqc::keypair_from_seed(&hqc::Seed::from_bytes([1; 32])).unwrap();
    let friend = hqc::keypair_from_seed(&hqc::Seed::from_bytes([2; 32])).unwrap();
    let medium = hqc::generate_keypair().unwrap();
    let (s, _) = ratchet::start_as_initiator(
        &HqcKem,
        &PrekeyBundle {
            identity_pk: friend.public.clone(),
            medium_pk: medium.public.clone(),
            medium_index: 0,
            one_time: None,
        },
    )
    .unwrap();
    let init = s.pending_init.as_ref().unwrap();
    let friend_record = hqchat_engine::seeded_record(&[2; 32], EPOCH).unwrap();
    assert_eq!(friend_record.public_key(), &friend.public);
    let friend_id = hqchat_protocol::PeerId::of_record(&friend_record).to_string();
    let session = ImportSessionData {
        root: s.root.0.to_vec(),
        ratchet_public_key: s.rk.public.as_bytes().to_vec(),
        ratchet_secret_key: s.rk.secret.as_bytes().to_vec(),
        peer_ratchet_public_key: None,
        send: s.send.as_ref().map(|c| ImportChain {
            key: c.ck.0.to_vec(),
            n: c.n,
        }),
        recv: None,
        previous_send_count: s.prev_send_n,
        skipped: vec![],
        pending_init: Some(ImportInit {
            ct_id: init.ct_id.as_bytes().to_vec(),
            ct_mt: init.ct_mt.as_bytes().to_vec(),
            medium_index: init.mt_index,
            ct_ot: None,
            one_time_id: None,
            ratchet_public_key: init.rk.as_bytes().to_vec(),
            chain: init.cid.to_vec(),
        }),
        seen_chains: s.seen_chains.iter().map(|c| c.to_vec()).collect(),
        sent_on_chain: s.sent_on_chain,
        chain_started_at: s.chain_started_at,
    };
    let data = ImportData {
        identity_public_key: me.public.as_bytes().to_vec(),
        identity_secret_key: me.secret.as_bytes().to_vec(),
        schedule: Some(ImportScheduleData {
            chain: vec![7; 32],
            epoch: EPOCH,
        }),
        prekeys: None,
        peers: vec![ImportPeerData {
            id: friend_id.clone(),
            username: Some("friend".into()),
            convo_id: Some("c".repeat(64)),
            handshake_id: Some("d".repeat(64)),
            pinned_record: Some(friend_record.encode()),
            session: Some(session),
            blocked_at: None,
            vanished_at: None,
            verified: true,
        }],
        messages: vec![ImportMessageData {
            peer: friend_id.clone(),
            msg_id: "m1".into(),
            outgoing: true,
            text: "before the move".into(),
            at: 1_000,
            delivery: Some(Delivery::Delivered),
            read: true,
        }],
        pending: vec![],
        sent: vec![ImportSentData {
            to: "carol".into(),
            at: 1_000,
        }],
    };
    (data, friend_id)
}

#[test]
fn an_import_through_the_binding_brings_friends_sessions_and_history() {
    let engine = Engine::new(
        config(),
        Arc::new(Vault(SoftwareVault::default())),
        Arc::new(Blobs(MemoryStore::default())),
    )
    .unwrap();
    let (data, friend) = import_data();
    assert_eq!(
        engine.import_state(data, NOW).unwrap(),
        vec![Effect::TierChanged {
            tier: Tier::Software
        }]
    );
    let friends = engine.friends();
    assert_eq!(friends.len(), 1);
    assert!(friends[0].has_session, "the session came across");
    assert!(
        friends[0].has_key && friends[0].verified,
        "the verification came across"
    );
    assert_eq!(engine.sent_invites()[0].to, "carol");
    let history = engine.history(friend, None, 10).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].text, "before the move");
    assert_eq!(history[0].delivery, Some(Delivery::Delivered));
}

#[test]
fn a_wrong_size_refuses_the_import_and_leaves_the_profile_empty() {
    let engine = Engine::new(
        config(),
        Arc::new(Vault(SoftwareVault::default())),
        Arc::new(Blobs(MemoryStore::default())),
    )
    .unwrap();
    let (mut data, _) = import_data();
    if let Some(s) = data.peers[0].session.as_mut() {
        s.root.truncate(31);
    }
    assert!(matches!(
        engine.import_state(data, NOW),
        Err(CoreError::State { .. })
    ));
    let (good, _) = import_data();
    assert!(
        engine.import_state(good, NOW).is_ok(),
        "nothing was kept; the import can be redone"
    );
}

#[test]
fn the_safety_engine_loads_only_its_model_and_blurs_in_the_core() {
    assert!(matches!(
        SafetyEngine::new(b"not the model".to_vec()),
        Err(SafetyError::WrongModel)
    ));
    let model = std::fs::read(
        std::env::var("HQCHAT_SAFETY_MODEL")
            .expect("run inside `nix develop`, which sets HQCHAT_SAFETY_MODEL"),
    )
    .unwrap();
    let engine = SafetyEngine::new(model).unwrap();
    let grey = vec![128u8; 300 * 200 * 4];
    let v = engine.review(300, 200, grey.clone()).unwrap();
    assert_eq!(v.tier, SafetyTier::Clear);
    assert_eq!(v.views, 1);
    assert!(engine.review(300, 200, vec![0; 10]).is_err());
    assert_eq!(safety_blur(300, 200, grey).unwrap().len(), 300 * 200 * 4);
}

#[test]
fn a_group_is_created_written_to_and_read_through_the_binding() {
    let vault: Arc<dyn KeyVault> = Arc::new(Vault(SoftwareVault::default()));
    let store: Arc<dyn Store> = Arc::new(Blobs(MemoryStore::default()));
    let engine = Engine::new(config(), vault, store).unwrap();
    engine.create_identity(NOW).unwrap();
    let me = engine.my_id().unwrap();
    let gid = "c".repeat(64);
    let friend = "a".repeat(64);

    // Nothing of a group this user is not in, and nothing under a bad id.
    assert_eq!(engine.groups(), vec![]);
    assert_eq!(engine.group_invites(), vec![]);
    assert_eq!(engine.group_history(gid.clone(), None, 5), Ok(vec![]));
    assert!(
        engine
            .send_group_text(gid.clone(), "hi".into(), NOW)
            .is_err()
    );
    assert!(
        engine
            .send_group_text("nope".into(), "hi".into(), NOW)
            .is_err()
    );
    assert!(engine.fetch_group_media(gid.clone(), "m".into()).is_err());
    assert!(engine.group_media_content(gid.clone(), "m".into()).is_err());
    assert!(engine.leave_group(gid.clone(), NOW).is_err());
    assert!(engine.accept_group(gid.clone()).is_err());
    assert!(engine.invite_to_group(gid.clone(), friend.clone()).is_err());
    assert!(
        engine
            .cancel_group_invite(gid.clone(), friend.clone())
            .is_err()
    );
    assert!(
        engine
            .remove_from_group(gid.clone(), friend.clone())
            .is_err()
    );
    assert!(engine.hand_over_group(gid.clone(), friend.clone()).is_err());
    assert!(engine.rename_group(gid.clone(), "x".into(), NOW).is_err());
    assert!(engine.mark_group_read(gid.clone()).is_err());
    assert!(engine.forget_group(gid.clone()).is_err());

    // Creating asks the server, whose answer makes the group.
    let asked = engine.create_group("Friends".into()).unwrap();
    let req = asked
        .iter()
        .find_map(|e| match e {
            Effect::Http {
                req,
                path,
                method: Method::Post,
                ..
            } if path == "/groups/create" => Some(*req),
            _ => None,
        })
        .unwrap();
    let answer = format!(
        r#"{{"group":{{"id":"{gid}","version":1,"admin":"{me}","members":[{{"id":"{me}","mailbox_id":"{}"}}],"invited":[]}}}}"#,
        "d".repeat(64)
    );
    let created = engine.on_http(req, 200, answer.into_bytes(), NOW);
    assert!(created.contains(&Effect::GroupsChanged));
    assert!(created.iter().any(|e| matches!(
        e,
        Effect::ActionDone {
            action: Action::GroupCreate,
            ask
        } if *ask != 0
    )));

    let groups = engine.groups();
    assert_eq!(groups.len(), 1);
    let group = &groups[0];
    assert_eq!(group.id, gid);
    assert_eq!(group.name.as_deref(), Some("Friends"));
    assert_eq!(group.admin.as_deref(), Some(me.as_str()));
    assert_eq!(group.members.len(), 1);
    assert!(group.members[0].me && group.members[0].id == me);
    assert!(!group.left && !group.frozen && group.invited.is_empty());

    // A message to it comes back as a message of that group.
    let sent = engine
        .send_group_text(gid.clone(), "hello".into(), NOW)
        .unwrap();
    let message = sent
        .iter()
        .find_map(|e| match e {
            Effect::MessageAdded { message } => Some(message.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(message.group.as_deref(), Some(gid.as_str()));
    assert_eq!(message.peer, me);
    assert!(message.outgoing);
    assert_eq!(message.text, "hello");
    assert_eq!((message.delivered, message.recipients), (0, 0));
    let history = engine.group_history(gid.clone(), None, 5).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].msg_id, message.msg_id);
    assert_eq!(history[0].group.as_deref(), Some(gid.as_str()));
    assert_eq!(engine.history(me, None, 5).unwrap(), vec![]);
    // A file it is sent from the disk is one of its messages too.
    let clip = OnDisk::holding("group", &[5; 3000]);
    let sent = engine
        .send_group_file(gid.clone(), clip.file(Vec::new()), NOW)
        .unwrap();
    // Sealed: its length, the padding, a header and a tag.
    assert_eq!(attached(&sent), Some(3133));
    // Handed over whole, it is sealed to the same length.
    let whole = engine
        .send_group_file(gid.clone(), clip.file(vec![5; 3000]), NOW)
        .unwrap();
    assert_eq!(attached(&whole), Some(3133));
    assert!(
        engine
            .send_group_file("no such group".into(), clip.file(vec![5; 3000]), NOW)
            .is_err(),
        "nor is one for a group this user is not in"
    );
    assert!(
        engine
            .send_group_file(gid.clone(), clip.gone().file(Vec::new()), NOW)
            .is_err(),
        "a file that is not there is not sent"
    );
    assert_eq!(engine.group_history(gid.clone(), None, 5).unwrap().len(), 3);
    engine.mark_group_read(gid).unwrap();
}

/// A file under the temporary directory, removed when the test is done.
struct OnDisk(std::path::PathBuf);

impl OnDisk {
    fn holding(name: &str, content: &[u8]) -> Self {
        let at = std::env::temp_dir().join(format!("binding-{}-{name}", std::process::id()));
        std::fs::write(&at, content).unwrap();
        OnDisk(at)
    }
    /// The same place, with no file there.
    fn gone(&self) -> Self {
        OnDisk(self.0.with_extension("gone"))
    }
    /// A video to send: `content` given, or left on the disk.
    fn file(&self, content: Vec<u8>) -> OutgoingFile {
        OutgoingFile {
            kind: MediaKind::Video,
            path: content
                .is_empty()
                .then(|| self.0.to_str().unwrap().to_owned()),
            content,
            preview: vec![],
            width: 10,
            height: 10,
            duration_ms: 1000,
            name: String::new(),
        }
    }
}

impl Drop for OnDisk {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// How long the sealed file of the message these effects add is.
fn attached(effects: &[Effect]) -> Option<u64> {
    effects.iter().find_map(|e| match e {
        Effect::MessageAdded { message } => match &message.attachment {
            Some(Attachment::Media { summary }) => Some(summary.blob_len),
            _ => None,
        },
        _ => None,
    })
}

#[test]
fn a_file_that_names_its_place_on_the_disk_is_read_from_there() {
    let blobs = Arc::new(Blobs(MemoryStore::default()));
    let engine = Engine::new(
        config(),
        Arc::new(Vault(SoftwareVault::default())),
        blobs.clone(),
    )
    .unwrap();
    let (data, friend) = import_data();
    engine.import_state(data, NOW).unwrap();

    // The same video, handed over whole and left on the disk: two messages
    // whose sealed files are as long as each other, both kept.
    let content: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    let clip = OnDisk::holding("friend", &content);
    let whole = engine
        .send_file(friend.clone(), clip.file(content.clone()), NOW)
        .unwrap();
    let from_disk = engine
        .send_file(friend.clone(), clip.file(Vec::new()), NOW)
        .unwrap();
    let sealed = attached(&whole).unwrap();
    assert!(sealed > 200_000);
    assert_eq!(attached(&from_disk), Some(sealed));
    let kept: Vec<usize> = blobs
        .list("media/".into())
        .into_iter()
        .map(|key| blobs.get(key).unwrap().len())
        .collect();
    assert_eq!(kept, vec![sealed as usize; 2]);

    // A file that is not there is an error, and no message.
    assert!(
        engine
            .send_file(friend.clone(), clip.gone().file(Vec::new()), NOW)
            .is_err()
    );
    assert_eq!(engine.history(friend, None, 10).unwrap().len(), 3);
}

#[test]
fn a_failure_is_worded_and_a_report_is_sorted_by_the_core() {
    // One table for every app: a code reads by what the action was on, and
    // one nobody wrote words for is never shown as it came.
    assert_eq!(
        failure_words(Action::Invite, 404, "USER_NOT_FOUND".into()),
        "No account with that username."
    );
    assert_eq!(
        failure_words(Action::GroupAccept, 404, "NOT_FOUND".into()),
        "That group is no longer there."
    );
    assert_eq!(
        failure_words(Action::Report, 400, "INVALID_FIELD".into()),
        "That couldn't be done. Try again."
    );
    assert_eq!(no_answer_words(), "The server didn't answer. Try again.");

    let categories = report_categories();
    assert_eq!(
        categories.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["harassment", "spam", "sexual", "violence", "csae", "other"]
    );
    assert_eq!(categories[4].label, "child sexual abuse or exploitation");
}
