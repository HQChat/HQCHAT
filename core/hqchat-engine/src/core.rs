//! The engine's state between calls, and the operations every feature
//! shares: sealing state, sessions and messages.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, PoisonError};

use hqc::{KeyPair, PublicKey, SecretKey};
use hqchat_protocol::group::GroupId;
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::prekey_schedule::{ChainState, Hash, PrekeyTree, epoch_for};
use hqchat_protocol::ratchet::{PrekeySecrets, SessionState};
use hqchat_protocol::topics::{self, Lane, TopicId};
use hqchat_protocol::{HqcKem, PeerId};
use zeroize::Zeroizing;

use crate::effect::{Action, Effect};
use crate::group::{CoMember, Group};
use crate::persist::{
    self, ChatRef, StoredFormat, StoredMessage, StoredOutgoing, StoredPeer, StoredPrekeys,
    StoredSchedule, StoredSession, StoredState, StoredStateV1,
};
use crate::ports::{KeyVault, Store, Tier};
use crate::schedule::Schedule;
use crate::types::{Config, CoreError, FriendView, Message};

/// A friend, as the directory holds them. Public metadata: kept in memory
/// after the first unlock, through later locks.
#[derive(Debug, Clone)]
pub(crate) struct Peer {
    pub id: PeerId,
    pub username: Option<String>,
    pub convo: Option<TopicId>,
    pub handshake: Option<TopicId>,
    /// Their identity record, once fetched and checked against their id:
    /// their identity key and the root of their prekey schedule.
    pub pinned: Option<IdentityRecord>,
    pub online: bool,
    /// Received messages opened and not read yet.
    pub unread: u32,
    /// Received messages at or before this time are read.
    pub read_until: i64,
    /// Frames from them that arrived while locked, not opened yet.
    pub pending: u32,
    /// When this user blocked them: the conversation is kept, read-only.
    pub blocked_at: Option<i64>,
    /// When their identity was replaced by another under the same username:
    /// the conversation is kept, read-only, until the user forgets it.
    pub vanished_at: Option<i64>,
    /// The user compared the safety number with them.
    pub verified: bool,
    /// Whether the two write each on their own lane: the server's word,
    /// read with the list of friends. Not kept: until the list is read on a
    /// run the shared topic is written, which every client reads.
    pub split: bool,
}

impl Peer {
    pub fn new(id: PeerId) -> Self {
        Self {
            id,
            username: None,
            convo: None,
            handshake: None,
            pinned: None,
            online: false,
            unread: 0,
            read_until: 0,
            pending: 0,
            blocked_at: None,
            vanished_at: None,
            verified: false,
            split: false,
        }
    }

    /// The conversation topics this user reads for them: the shared one,
    /// and the lane they write on.
    pub fn convo_in(&self, me: &PeerId) -> Vec<String> {
        let theirs = Lane::of(&self.id, me);
        self.convo
            .iter()
            .flat_map(|c| {
                [
                    topics::conversation_topic(c),
                    topics::conversation_lane(c, theirs),
                ]
            })
            .collect()
    }

    /// The handshake topics this user reads for them, as for the conversation.
    pub fn handshake_in(&self, me: &PeerId) -> Vec<String> {
        let theirs = Lane::of(&self.id, me);
        self.handshake
            .iter()
            .flat_map(|h| {
                [
                    topics::handshake_topic(h),
                    topics::handshake_lane(h, theirs),
                ]
            })
            .collect()
    }

    /// Where this user writes to them: their own lane once both follow the
    /// lanes, the shared topic until then.
    pub fn convo_out(&self, me: &PeerId) -> Option<String> {
        self.convo.as_ref().map(|c| {
            if self.split {
                topics::conversation_lane(c, Lane::of(me, &self.id))
            } else {
                topics::conversation_topic(c)
            }
        })
    }

    /// Where this user writes their side of the handshake with them.
    pub fn handshake_out(&self, me: &PeerId) -> Option<String> {
        self.handshake.as_ref().map(|h| {
            if self.split {
                topics::handshake_lane(h, Lane::of(me, &self.id))
            } else {
                topics::handshake_topic(h)
            }
        })
    }

    /// Nothing can be sent to or received from them any more.
    pub fn is_read_only(&self) -> bool {
        self.blocked_at.is_some() || self.vanished_at.is_some()
    }
}

/// My one-time prekey secrets not yet consumed. The medium-term keys come
/// from the [`Schedule`].
pub(crate) struct Prekeys {
    pub one_time: BTreeMap<u32, SecretKey>,
    pub next_id: u32,
}

/// Every secret an init may need, as `start_as_responder` reads them.
pub(crate) struct Secrets<'a> {
    pub identity_sk: &'a SecretKey,
    pub prekeys: Option<&'a Prekeys>,
    pub schedule: &'a Schedule,
    /// A medium-term secret derived for an outstanding challenge before the
    /// chain moved past its period.
    pub held: Option<&'a (u32, SecretKey)>,
    /// Unix seconds.
    pub now: u64,
}

impl PrekeySecrets for Secrets<'_> {
    fn identity_sk(&self) -> &SecretKey {
        self.identity_sk
    }
    /// The grace key first, then a key held for a challenge, then the chain.
    fn medium_sk(&self, index: u32) -> Option<SecretKey> {
        let in_grace = self
            .schedule
            .grace
            .as_ref()
            .is_some_and(|(g, _)| *g == index);
        if !in_grace
            && let Some((i, sk)) = self.held
            && *i == index
        {
            return Some(sk.clone());
        }
        self.schedule.medium_sk(index, self.now)
    }
    fn one_time_sk(&self, id: u32) -> Option<&SecretKey> {
        self.prekeys?.one_time.get(&id)
    }
}

/// Unix seconds from the engine's milliseconds; 0 before 1970.
pub(crate) fn secs(now_ms: i64) -> u64 {
    u64::try_from(now_ms / 1000).unwrap_or(0)
}

/// What only an unlock opens. Dropped, and so wiped, on lock.
pub(crate) struct Unlocked {
    pub identity: KeyPair,
    pub data_key: Zeroizing<[u8; 32]>,
    pub schedule: Schedule,
    pub prekeys: Option<Prekeys>,
    /// Sessions read so far; the rest stay sealed in the store.
    pub sessions: HashMap<PeerId, SessionState>,
    /// What the store holds of the state, so that only what changed is
    /// written. It goes with the rest at a lock.
    pub saved: Mutex<Saved>,
}

/// What the store is known to hold of the state: nothing is known until a
/// write succeeds or the state is read.
#[derive(Default)]
pub(crate) struct Saved {
    /// The state as encoded, with none of its activity.
    state: Option<Zeroizing<Vec<u8>>>,
    activity: Option<persist::StoredActivity>,
}

pub(crate) struct Core {
    pub config: Config,
    pub vault: Arc<dyn KeyVault>,
    pub store: Arc<dyn Store>,
    pub kem: HqcKem,
    pub has_identity: bool,
    pub tier: Tier,
    /// This client's id, known from the first unlock on.
    pub me: Option<PeerId>,
    pub unlocked: Option<Unlocked>,
    pub peers: BTreeMap<PeerId, Peer>,
    /// The groups this user is in, or left and still keeps the history of.
    pub groups: BTreeMap<GroupId, Group>,
    /// The people this user shares a group with and is not friends with.
    /// Nobody is both here and in `peers`.
    pub members: BTreeMap<PeerId, CoMember>,
    /// Everyone this user blocked, as the server last listed them: friends
    /// (whose row says so too) and people reached only through a group.
    pub blocked: std::collections::BTreeSet<PeerId>,
    pub convo: crate::convo::Convo,
    /// What sending to groups keeps while the process runs.
    pub fanout: crate::fanout::Fanout,
    /// The last message time handed out: stamps are strictly increasing, so
    /// two messages in one millisecond keep their order at rest.
    pub last_stamp: i64,
    pub auth: crate::auth::Auth,
    pub http_next: u64,
    pub http_pending: HashMap<u64, crate::http::Sent>,
    /// The number of the command being served: the one running, or the one
    /// whose request is being answered. 0 when the core acts on its own.
    pub ask: u64,
    /// The last number given to a command.
    pub asks: u64,
    /// The read of the directory whose answers still count: the latest one
    /// started, unless a friendship action was sent since. The lists are
    /// read one after another, so an older read can hold a block list from
    /// before a block and a friends list from after it, which reads as a
    /// friend who is gone.
    pub directory_read: u64,
    /// `start` was called: sign in and connect whenever possible.
    pub started: bool,
    pub network: Option<crate::types::NetworkInfo>,
    pub invites: Vec<crate::types::InviteView>,
    /// The invitations to groups waiting for an answer, from friends only.
    pub group_invites: Vec<crate::types::GroupInviteView>,
    /// The groups whose invitation is being accepted: the server's list may
    /// not name them yet.
    pub joining: std::collections::BTreeSet<GroupId>,
    /// The read of the groups whose answer still counts: the latest one
    /// started. The answer to a request that changes what the list names
    /// starts one, so a list from before the change is not applied after it.
    pub groups_read: u64,
    /// Groups being created, whose answer has not come: the server's list
    /// may name one that is not held here yet.
    pub creating: u32,
    /// Requests this user sent that are not answered yet.
    pub sent: Vec<crate::types::SentInviteView>,
    /// Friends whose key is being fetched for pinning.
    pub key_fetches: std::collections::BTreeSet<PeerId>,
    pub net: crate::net::Net,
    /// Effects of the call in progress, in order.
    pub out: Vec<Effect>,
    /// A write failed while handling the current inbound frame: it is not
    /// acknowledged, so the broker delivers it again.
    pub write_failed: bool,
    /// How slots are named, known from the first unlock on.
    pub names: Option<persist::SlotNames>,
    /// Where each chat's messages are, for the chats asked about so far.
    pub slots: Mutex<crate::slots::Slots>,
    /// Files on the move.
    pub media: crate::media::Media,
}

impl Core {
    pub fn new(config: Config, vault: Arc<dyn KeyVault>, store: Arc<dyn Store>) -> Self {
        let has_identity = store.get(persist::STATE.into()).is_some();
        let tier = vault.tier();
        Self {
            config,
            vault,
            store,
            kem: HqcKem,
            has_identity,
            tier,
            me: None,
            unlocked: None,
            peers: BTreeMap::new(),
            groups: BTreeMap::new(),
            members: BTreeMap::new(),
            blocked: std::collections::BTreeSet::new(),
            convo: Default::default(),
            fanout: crate::fanout::Fanout::default(),
            last_stamp: 0,
            auth: Default::default(),
            http_next: 0,
            http_pending: HashMap::new(),
            ask: 0,
            asks: 0,
            directory_read: 0,
            started: false,
            network: None,
            invites: Vec::new(),
            group_invites: Vec::new(),
            joining: std::collections::BTreeSet::new(),
            groups_read: 0,
            creating: 0,
            sent: Vec::new(),
            key_fetches: Default::default(),
            net: Default::default(),
            out: Vec::new(),
            write_failed: false,
            names: None,
            slots: Mutex::default(),
            media: Default::default(),
        }
    }

    pub fn emit(&mut self, effect: Effect) {
        self.out.push(effect);
    }

    /// Numbers the command that takes up `action` and says so. What the
    /// command sends, and what the answers to it lead to, carry the number.
    pub fn started(&mut self, action: Action) {
        self.asks = self.asks.wrapping_add(1).max(1);
        self.ask = self.asks;
        self.emit(Effect::ActionStarted {
            action,
            ask: self.ask,
        });
    }

    /// The server accepted `action`.
    pub fn done(&mut self, action: Action) {
        self.emit(Effect::ActionDone {
            action,
            ask: self.ask,
        });
    }

    pub fn unlocked(&self) -> Result<&Unlocked, CoreError> {
        self.unlocked
            .as_ref()
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    pub fn unlocked_mut(&mut self) -> Result<&mut Unlocked, CoreError> {
        self.unlocked
            .as_mut()
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    // ── Identity and state ─────────────────────────────────────────────────

    /// A new identity: an HQC key pair and a prekey schedule whose period 0
    /// is the week `now` falls in. Building the schedule takes seconds, so
    /// shells call this off their main thread.
    pub fn create_identity(&mut self, now: i64) -> Result<(), CoreError> {
        if self.has_identity {
            return Err(CoreError::State(
                "this profile already has an identity".into(),
            ));
        }
        let identity = hqc::keypair_from_seed(&hqc::Seed::generate()?)?;
        let schedule = Schedule::create(crate::schedule::chain_seed()?, epoch_for(secs(now)))?;
        let tier = self.vault.create()?;
        let mut data_key = Zeroizing::new([0u8; 32]);
        getrandom::fill(data_key.as_mut()).map_err(|_| CoreError::State("no entropy".into()))?;
        self.me = Some(PeerId::of_record(&schedule.record(&identity.public)?));
        self.names = Some(persist::SlotNames::of(&data_key));
        self.unlocked = Some(Unlocked {
            identity,
            data_key,
            schedule,
            prekeys: None,
            sessions: HashMap::new(),
            saved: Mutex::default(),
        });
        self.has_identity = true;
        self.save_schedule()?;
        self.save_state()?;
        self.tier = tier;
        self.emit(Effect::TierChanged(tier));
        Ok(())
    }

    /// Writes the prekey tree, sealed with `data_key`: once per identity.
    pub fn save_schedule(&self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        persist::put_data(
            self.store.as_ref(),
            &u.data_key,
            persist::SCHEDULE,
            &u.schedule.tree.nodes().to_vec(),
        )
    }

    /// Writes the `state` blob, sealed to the device key.
    /// Saves the state: the activity record when what a message changes
    /// changed, and the state itself when anything else did. The activity
    /// goes first, so the store never holds a state later than it.
    pub fn save_state(&self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        let sch = &u.schedule;
        let mut state = StoredState {
            format: persist::FORMAT,
            identity_pk: u.identity.public.as_bytes().to_vec(),
            identity_sk: u.identity.secret.as_bytes().to_vec(),
            data_key: *u.data_key,
            schedule: StoredSchedule {
                epoch: sch.epoch,
                root: sch.tree.root(),
                chain: *sch.chain.as_bytes(),
                index: sch.index,
                grace: sch.grace.as_ref().map(|(i, c)| (*i, *c.as_bytes())),
                published_until: sch.published_until,
            },
            prekeys: u.prekeys.as_ref().map(|p| StoredPrekeys {
                one_time: p
                    .one_time
                    .iter()
                    .map(|(id, sk)| (*id, sk.as_bytes().to_vec()))
                    .collect(),
                next_id: p.next_id,
            }),
            peers: self
                .peers
                .values()
                .map(|p| StoredPeer {
                    id: p.id.to_string(),
                    username: p.username.clone(),
                    convo_id: p.convo.as_ref().map(|t| t.as_str().to_owned()),
                    handshake_id: p.handshake.as_ref().map(|t| t.as_str().to_owned()),
                    pinned_record: p.pinned.as_ref().map(IdentityRecord::encode),
                    unread: p.unread,
                    read_until: p.read_until,
                    blocked_at: p.blocked_at,
                    vanished_at: p.vanished_at,
                    verified: p.verified,
                })
                .collect(),
            sent: self.sent.iter().map(|s| (s.to.clone(), s.at)).collect(),
            outbox: self
                .convo
                .outbox
                .iter()
                .map(|o| StoredOutgoing {
                    peer: o.peer.to_string(),
                    msg_id: o.msg_id.clone(),
                    group: o.group.as_ref().map(|g| *g.as_bytes()),
                })
                .collect(),
            groups: self.groups.values().map(Group::stored).collect(),
            members: self.members.values().map(CoMember::stored).collect(),
            blocked: self.blocked.iter().map(ToString::to_string).collect(),
        };
        let whole = persist::encode(&state)?;
        let activity = state.take_activity();
        let rest = persist::encode(&state)?;
        let mut saved = u.saved.lock().unwrap_or_else(PoisonError::into_inner);
        if saved.activity.as_ref() != Some(&activity) {
            persist::put_data(
                self.store.as_ref(),
                &u.data_key,
                persist::ACTIVITY,
                &activity,
            )?;
            saved.activity = Some(activity);
        }
        if saved.state.as_ref() != Some(&rest) {
            let blob = persist::seal_state(self.vault.as_ref(), &whole)?;
            self.store.put(persist::STATE.into(), blob)?;
            saved.state = Some(rest);
        }
        Ok(())
    }

    /// Saves the state, or tells the app it could not: a write that fails
    /// quietly would lose ratchet, prekey or outbox state at the next launch.
    /// While locked there is nothing to save with; the unlock saves.
    pub fn persist_state(&mut self) {
        if self.unlocked.is_none() {
            return;
        }
        if let Err(e) = self.save_state() {
            self.storage_failed("state", &e);
        }
    }

    /// Reports a store write that failed.
    pub fn storage_failed(&mut self, what: &str, e: &CoreError) {
        self.write_failed = true;
        self.emit(Effect::StorageFailed {
            reason: format!("could not save {what}: {e:?}"),
        });
    }

    /// Opens `state` (one hardware ECDH) and adopts it. A protocol v2 state
    /// is moved to v3 first (`upgrade_v2`), which takes seconds, once.
    pub fn open_state(&mut self, now: i64) -> Result<(), CoreError> {
        if !self.has_identity {
            return Err(CoreError::NoIdentity);
        }
        let blob = self
            .store
            .get(persist::STATE.into())
            .ok_or(CoreError::NoIdentity)?;
        let plain = persist::open_state(self.vault.as_ref(), &blob)?;
        let (format, _) = postcard::take_from_bytes::<StoredFormat>(&plain)
            .map_err(|e| CoreError::State(format!("state: {e}")))?;
        // A format-1 state is a protocol v2 identity, or one from before HQC
        // v5.1.
        if format.format == 1 {
            return self.upgrade_v2(&plain, now);
        }
        let mut state: StoredState = persist::decode_state(&plain)?;
        // What a message changes is read from its own record, the later of
        // the two. Without one that can be read (a state written before the
        // record existed), the state's own values stand: counts and an
        // outbox that may be behind, which is better than no unlock.
        let in_state = state.take_activity();
        let rest = persist::encode(&state)?;
        let kept: Option<persist::StoredActivity> =
            persist::get_data(self.store.as_ref(), &state.data_key, persist::ACTIVITY)
                .ok()
                .flatten()
                .filter(|a: &persist::StoredActivity| a.format == persist::ACTIVITY_FORMAT);
        state.put_activity(kept.clone().unwrap_or(in_state));
        let bad = |e: hqc::Error| CoreError::State(e.to_string());
        let identity = KeyPair {
            public: PublicKey::from_bytes(&state.identity_pk).map_err(bad)?,
            secret: SecretKey::from_bytes(&state.identity_sk).map_err(bad)?,
        };
        let data_key = Zeroizing::new(state.data_key);
        let schedule = self.open_schedule(&data_key, &state.schedule)?;
        let prekeys = match &state.prekeys {
            Some(p) => Some(Prekeys {
                one_time: p
                    .one_time
                    .iter()
                    .map(|(id, sk)| Ok((*id, SecretKey::from_bytes(sk).map_err(bad)?)))
                    .collect::<Result<_, CoreError>>()?,
                next_id: p.next_id,
            }),
            None => None,
        };
        let mut peers = BTreeMap::new();
        for p in &state.peers {
            let id = PeerId::parse(&p.id)?;
            let previous = self.peers.get(&id);
            peers.insert(
                id.clone(),
                Peer {
                    id,
                    username: p.username.clone(),
                    convo: p.convo_id.as_deref().map(TopicId::parse).transpose()?,
                    handshake: p.handshake_id.as_deref().map(TopicId::parse).transpose()?,
                    pinned: p
                        .pinned_record
                        .as_deref()
                        .map(IdentityRecord::decode)
                        .transpose()?,
                    online: previous.is_some_and(|p| p.online),
                    unread: p.unread,
                    read_until: p.read_until,
                    pending: previous.map_or(0, |p| p.pending),
                    blocked_at: p.blocked_at,
                    vanished_at: p.vanished_at,
                    verified: p.verified,
                    split: false,
                },
            );
        }
        let mut groups = BTreeMap::new();
        for g in &state.groups {
            let group = Group::from_stored(g)?;
            groups.insert(group.id, group);
        }
        let mut members = BTreeMap::new();
        for m in &state.members {
            let member = CoMember::from_stored(m)?;
            // A friend is held as a friend, and nowhere else.
            if !peers.contains_key(&member.id) {
                members.insert(member.id.clone(), member);
            }
        }
        self.me = Some(PeerId::of_record(&schedule.record(&identity.public)?));
        self.peers = peers;
        self.groups = groups;
        self.members = members;
        self.blocked = state
            .blocked
            .iter()
            .map(|id| PeerId::parse(id))
            .collect::<Result<_, _>>()?;
        self.sent = state
            .sent
            .iter()
            .map(|(to, at)| crate::types::SentInviteView {
                to: to.clone(),
                at: *at,
            })
            .collect();
        self.convo.outbox = state
            .outbox
            .iter()
            .filter_map(|o| {
                Some(crate::convo::Outgoing {
                    peer: PeerId::parse(&o.peer).ok()?,
                    msg_id: o.msg_id.clone(),
                    group: o.group.map(GroupId::from_bytes),
                    in_flight: false,
                })
            })
            .collect();
        self.names = Some(persist::SlotNames::of(&data_key));
        self.unlocked = Some(Unlocked {
            identity,
            data_key,
            schedule,
            prekeys,
            sessions: HashMap::new(),
            saved: Mutex::new(Saved {
                state: Some(rest),
                activity: kept,
            }),
        });
        Ok(())
    }

    /// The schedule from its secret half in `state` and its tree in
    /// [`persist::SCHEDULE`], refused unless the tree hashes to the root
    /// `state` holds.
    fn open_schedule(
        &self,
        data_key: &[u8; 32],
        s: &StoredSchedule,
    ) -> Result<Schedule, CoreError> {
        let nodes: Vec<Hash> = persist::get_data(self.store.as_ref(), data_key, persist::SCHEDULE)?
            .ok_or_else(|| CoreError::State("the prekey tree is missing".into()))?;
        let tree = PrekeyTree::from_nodes(nodes)?;
        if tree.root() != s.root {
            return Err(CoreError::State(
                "the prekey tree is not this identity's".into(),
            ));
        }
        Ok(Schedule {
            epoch: s.epoch,
            tree,
            chain: ChainState::from_bytes(s.chain),
            index: s.index,
            grace: s.grace.map(|(i, c)| (i, ChainState::from_bytes(c))),
            published_until: s.published_until,
            in_flight_until: None,
        })
    }

    /// Moves a protocol v2 profile to v3 at its first unlock on a v3 build:
    /// the same HQC key with a new prekey schedule, so the id its record
    /// names. The server moves the account, its handle and friendships to
    /// that id at the next sign-in. Friends keep their ids until they move
    /// too, then come back under the new ones, the old contact kept
    /// read-only (`Directory::on_friends`). What only the v2 id could use
    /// goes: sessions, one-time prekeys and the outbox. Verification marks
    /// were earned by v2 ids, whose records nobody pinned, so they go too.
    ///
    /// A key from before HQC v5.1 can never sign in again: that is
    /// [`CoreError::LegacyIdentity`], for the user to renew.
    fn upgrade_v2(&mut self, plain: &[u8], now: i64) -> Result<(), CoreError> {
        let state: StoredStateV1 = persist::decode(persist::STATE, plain)?;
        if state.identity_sk.len() != hqc::SECRET_KEY_BYTES {
            return Err(CoreError::LegacyIdentity);
        }
        let bad = |e: hqc::Error| CoreError::State(e.to_string());
        let identity = KeyPair {
            public: PublicKey::from_bytes(&state.identity_pk).map_err(bad)?,
            secret: SecretKey::from_bytes(&state.identity_sk).map_err(bad)?,
        };
        let schedule = Schedule::create(crate::schedule::chain_seed()?, epoch_for(secs(now)))?;
        let mut peers = BTreeMap::new();
        for p in &state.peers {
            let id = PeerId::parse(&p.id)?;
            peers.insert(
                id.clone(),
                Peer {
                    id,
                    username: p.username.clone(),
                    convo: p.convo_id.as_deref().map(TopicId::parse).transpose()?,
                    handshake: p.handshake_id.as_deref().map(TopicId::parse).transpose()?,
                    pinned: None,
                    online: false,
                    unread: p.unread,
                    read_until: p.read_until,
                    pending: 0,
                    blocked_at: p.blocked_at,
                    vanished_at: p.vanished_at,
                    verified: false,
                    split: false,
                },
            );
        }
        self.me = Some(PeerId::of_record(&schedule.record(&identity.public)?));
        self.sent = state
            .sent
            .iter()
            .map(|(to, at)| crate::types::SentInviteView {
                to: to.clone(),
                at: *at,
            })
            .collect();
        self.convo.outbox.clear();
        self.groups.clear();
        self.members.clear();
        self.blocked.clear();
        self.names = Some(persist::SlotNames::of(&state.data_key));
        self.unlocked = Some(Unlocked {
            identity,
            data_key: Zeroizing::new(state.data_key),
            schedule,
            prekeys: None,
            sessions: HashMap::new(),
            saved: Mutex::default(),
        });
        // The tree first: a state that names a root with no tree beside it
        // would never open, while a tree with a v2 state beside it is
        // replaced by the next unlock's.
        self.save_schedule()?;
        let ids: Vec<PeerId> = peers.keys().cloned().collect();
        self.peers = peers;
        for id in &ids {
            self.forget_session(id);
        }
        self.save_state()
    }

    /// Gives a profile whose identity predates HQC v5.1 a new one: a fresh
    /// key pair and prekey schedule, so a new id, under the same data key,
    /// so the history stays readable.
    /// Every friend becomes read-only (vanished): their ids are of the old
    /// rule too and none of them can sign in again. Sessions, prekeys, the
    /// outbox and sent requests go, since none of them can be used.
    pub fn rekey_legacy(&mut self, now: i64) -> Result<(), CoreError> {
        if !self.has_identity {
            return Err(CoreError::NoIdentity);
        }
        let blob = self
            .store
            .get(persist::STATE.into())
            .ok_or(CoreError::NoIdentity)?;
        let plain = persist::open_state(self.vault.as_ref(), &blob)?;
        let state: StoredStateV1 = persist::decode(persist::STATE, &plain)?;
        if state.format != 1 || state.identity_sk.len() == hqc::SECRET_KEY_BYTES {
            return Err(CoreError::State(
                "this profile's key is HQC v5.1 or later: unlock keeps it".into(),
            ));
        }
        let identity = hqc::keypair_from_seed(&hqc::Seed::generate()?)?;
        let schedule = Schedule::create(crate::schedule::chain_seed()?, epoch_for(secs(now)))?;
        let mut peers = BTreeMap::new();
        for p in &state.peers {
            let id = PeerId::parse(&p.id)?;
            peers.insert(
                id.clone(),
                Peer {
                    id,
                    username: p.username.clone(),
                    convo: None,
                    handshake: None,
                    pinned: None,
                    online: false,
                    unread: p.unread,
                    read_until: p.read_until,
                    pending: 0,
                    blocked_at: p.blocked_at,
                    vanished_at: Some(p.vanished_at.unwrap_or(now)),
                    verified: false,
                    split: false,
                },
            );
        }
        self.me = Some(PeerId::of_record(&schedule.record(&identity.public)?));
        self.sent.clear();
        self.convo.outbox.clear();
        self.groups.clear();
        self.members.clear();
        self.blocked.clear();
        self.names = Some(persist::SlotNames::of(&state.data_key));
        self.unlocked = Some(Unlocked {
            identity,
            data_key: Zeroizing::new(state.data_key),
            schedule,
            prekeys: None,
            sessions: HashMap::new(),
            saved: Mutex::default(),
        });
        self.save_schedule()?;
        let ids: Vec<PeerId> = peers.keys().cloned().collect();
        self.peers = peers;
        for id in &ids {
            self.forget_session(id);
        }
        self.save_state()
    }

    // ── Sessions ───────────────────────────────────────────────────────────

    /// The slot of the session with `peer`.
    pub fn session_slot(&self, peer: &PeerId) -> Result<String, CoreError> {
        self.names
            .as_ref()
            .map(|n| n.session(peer))
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    /// The prefix of every message slot of a chat: a friend, or a group.
    pub fn messages_prefix<'a>(&self, chat: impl Into<ChatRef<'a>>) -> Result<String, CoreError> {
        self.names
            .as_ref()
            .map(|n| n.messages_prefix(chat))
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    /// Every message slot of a chat, oldest first; none before an unlock.
    pub fn message_slots<'a>(&self, chat: impl Into<ChatRef<'a>>) -> Vec<String> {
        self.messages_prefix(chat)
            .map(|p| self.chat_slots(&p, crate::slots::ChatSlots::all))
            .unwrap_or_default()
    }

    /// Asks about the slots under `prefix`. The store is listed the first
    /// time a chat is asked about, and never again for it (`slots`).
    fn chat_slots<R>(&self, prefix: &str, ask: impl FnOnce(&crate::slots::ChatSlots) -> R) -> R {
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        ask(slots.chat(prefix, || self.store.list(prefix.to_owned())))
    }

    /// Removes every message of a chat.
    pub fn delete_messages<'a>(&self, chat: impl Into<ChatRef<'a>>) {
        let Ok(prefix) = self.messages_prefix(chat) else {
            return;
        };
        for slot in self.chat_slots(&prefix, crate::slots::ChatSlots::all) {
            self.store.delete(slot);
        }
        self.forget_slots(Some(&prefix));
    }

    /// Removes one message by its slot.
    pub fn delete_message<'a>(&self, chat: impl Into<ChatRef<'a>>, slot: String) {
        if let Ok(prefix) = self.messages_prefix(chat) {
            let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(listed) = slots.listed(&prefix) {
                listed.remove(&slot);
            }
        }
        self.store.delete(slot);
    }

    /// Forgets where the messages of one chat are, or of every chat: what
    /// was removed from the store, or a store read under other names.
    pub fn forget_slots(&self, prefix: Option<&str>) {
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        match prefix {
            Some(prefix) => slots.forget(prefix),
            None => slots.clear(),
        }
    }

    /// The session with `peer`, read from the store on first use.
    pub fn session(&mut self, peer: &PeerId) -> Result<Option<&mut SessionState>, CoreError> {
        let store = self.store.clone();
        let slot = self.session_slot(peer)?;
        let u = self.unlocked_mut()?;
        if !u.sessions.contains_key(peer)
            && let Some(stored) = persist::get_session(store.as_ref(), &u.data_key, &slot)?
        {
            u.sessions.insert(peer.clone(), stored.to_session()?);
        }
        Ok(u.sessions.get_mut(peer))
    }

    /// Stores and keeps `session` as the session with `peer`.
    pub fn put_session(&mut self, peer: &PeerId, session: SessionState) -> Result<(), CoreError> {
        let store = self.store.clone();
        let slot = self.session_slot(peer)?;
        let u = self.unlocked_mut()?;
        persist::put_data(
            store.as_ref(),
            &u.data_key,
            &slot,
            &StoredSession::from_session(&session),
        )?;
        u.sessions.insert(peer.clone(), session);
        Ok(())
    }

    /// Forgets the in-memory copy of the session with `peer`, so the next use
    /// reads the stored one: an advance that could not be written is undone.
    pub fn drop_cached_session(&mut self, peer: &PeerId) {
        if let Some(u) = self.unlocked.as_mut() {
            u.sessions.remove(peer);
        }
    }

    /// Writes the in-memory session with `peer` back after it advanced.
    pub fn save_session(&mut self, peer: &PeerId) -> Result<(), CoreError> {
        let store = self.store.clone();
        let slot = self.session_slot(peer)?;
        let u = self.unlocked_mut()?;
        if let Some(s) = u.sessions.get(peer) {
            persist::put_data(
                store.as_ref(),
                &u.data_key,
                &slot,
                &StoredSession::from_session(s),
            )?;
        }
        Ok(())
    }

    pub fn forget_session(&mut self, peer: &PeerId) {
        self.convo.proven.retain(|_, p| p != peer);
        self.convo.unanswered.remove(peer);
        self.convo.forget_session_state(peer);
        if let Ok(slot) = self.session_slot(peer) {
            self.store.delete(slot);
        }
        if let Some(u) = self.unlocked.as_mut() {
            u.sessions.remove(peer);
        }
    }

    // ── Messages ───────────────────────────────────────────────────────────

    /// A message time at or after `now`, after every one handed out before.
    pub fn stamp(&mut self, now: i64) -> i64 {
        self.last_stamp = now.max(self.last_stamp.saturating_add(1));
        self.last_stamp
    }

    /// Keeps a message with its chat: a one-to-one message with the friend,
    /// a group's message under the group, whoever wrote it. One kind is
    /// never kept as the other.
    pub fn put_message<'a>(
        &self,
        chat: impl Into<ChatRef<'a>>,
        m: &StoredMessage,
    ) -> Result<(), CoreError> {
        let chat = chat.into();
        if matches!(chat, ChatRef::Group(_)) != m.group.is_some() {
            return Err(CoreError::State(
                "a group's message is kept under its group, and nothing else is".into(),
            ));
        }
        let u = self.unlocked()?;
        let names = self
            .names
            .as_ref()
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))?;
        let slot = names.message(chat, m.at, &m.msg_id);
        persist::put_data(self.store.as_ref(), &u.data_key, &slot, m)?;
        // A chat nobody asked about yet is listed later, with this message in it.
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(listed) = slots.listed(&names.messages_prefix(chat)) {
            listed.add(slot);
        }
        Ok(())
    }

    /// The slot of the message `msg_id` in a chat, found by key alone.
    pub fn message_slot_of<'a>(
        &self,
        chat: impl Into<ChatRef<'a>>,
        msg_id: &str,
    ) -> Option<String> {
        let names = self.names.as_ref()?;
        let tag = names.message_tag(msg_id);
        self.chat_slots(&names.messages_prefix(chat), |slots| {
            slots.slot_of(&tag).cloned()
        })
    }

    pub fn get_message(&self, slot: &str) -> Result<Option<StoredMessage>, CoreError> {
        let u = self.unlocked()?;
        persist::get_message(self.store.as_ref(), &u.data_key, slot)
    }

    /// A page of a chat's messages, oldest first: the `limit` latest ones
    /// before `before`.
    pub fn history<'a>(
        &self,
        chat: impl Into<ChatRef<'a>>,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<Message>, CoreError> {
        self.unlocked()?;
        let chat = chat.into();
        let prefix = self.messages_prefix(chat)?;
        let cut = before.map(|before| format!("{prefix}{:020}", before.max(0)));
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let page = self.chat_slots(&prefix, |slots| slots.page(cut.as_deref(), limit));
        let mut out = Vec::new();
        for slot in &page {
            // One message that cannot be read does not hide the others; a
            // locked vault still fails the page.
            let m = match self.get_message(slot) {
                Ok(m) => m,
                Err(e @ CoreError::Vault(_)) => return Err(e),
                Err(_) => None,
            };
            let shown = match (chat, m) {
                (ChatRef::Peer(peer), Some(m)) => Some(self.view_of(peer, &m)),
                (ChatRef::Group(group), Some(m)) => self.group_view_of(group, &m),
                (_, None) => None,
            };
            out.extend(shown);
        }
        Ok(out)
    }

    // ── Directory ──────────────────────────────────────────────────────────

    pub fn friends(&self) -> Vec<FriendView> {
        let mut out: Vec<FriendView> = self
            .peers
            .values()
            .map(|p| FriendView {
                id: p.id.to_string(),
                username: p.username.clone(),
                online: p.online,
                has_session: self
                    .session_slot(&p.id)
                    .is_ok_and(|s| self.store.get(s).is_some()),
                unread: p.unread.saturating_add(p.pending),
                blocked_at: p.blocked_at,
                vanished_at: p.vanished_at,
                has_key: p.pinned.is_some(),
                verified: p.verified,
                media_allowed: self.allowed_kinds(&p.id),
            })
            .collect();
        out.sort_by(|a, b| {
            (a.username.as_deref().unwrap_or("~"), &a.id)
                .cmp(&(b.username.as_deref().unwrap_or("~"), &b.id))
        });
        out
    }
}
