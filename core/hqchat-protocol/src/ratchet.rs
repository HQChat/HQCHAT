//! The KEM double ratchet with prekeys (docs/architecture/e2ee-protocol.md),
//! ported from `double-ratchet.ts` (the key schedule) and `ratchet.ts` (the
//! session).
//!
//! A KEM step differs from a DH step in that the encapsulator chooses the
//! secret, so a stepping header carries the sender's fresh public key and a
//! ciphertext encapsulated to the key the peer last advertised:
//!
//! ```text
//! sender:   (ct, ss) = Encap(peer_rk); (root', ck) = root_step(root, ss)
//!           header = { rk: my_new_rk, kem_ct: ct }
//! receiver: ss = Decap(my_rk_sk, ct);  (root', ck) = root_step(root, ss)
//!           adopt peer_rk = rk, and encapsulate to it on the next step
//! ```
//!
//! The step rides on more than the first frame of the new chain, until the
//! peer shows it arrived (its own step, or a receipt the engine reports
//! through [`confirm_step`]): a broker that loses one frame must not cost the
//! conversation, and a receiver may enter a chain at any index that carries
//! the step. It rides the first two frames and then every eighth
//! ([`carries_step`]), not every frame: a step is about 21.7 kB, and a peer
//! who is away for two hundred messages would otherwise be sent it two
//! hundred times. A frame that reaches the receiver ahead of any carrier
//! names a chain it cannot enter yet ([`awaits_step`]); the engine keeps it
//! until one arrives.
//!
//! HQC rejects implicitly: a forged step decapsulates to a pseudo-random
//! secret without error. So [`open`] computes everything into locals and
//! writes the session only after the caller's AEAD open verifies the key.

use hqc::{Ciphertext, KeyPair, PublicKey, SecretKey, SharedSecret};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::kdf::hkdf_sha256;
use crate::wire::{prefix, usize_from};
use crate::{Error, Kem};

/// Most message keys kept for out-of-order delivery, across all chains.
pub const MAX_SKIPPED: usize = 2000;
/// A sending chain steps once it has lived this long and been used.
pub const RATCHET_MIN_STEP_INTERVAL_MS: i64 = 900_000;
/// A sending chain steps after this many messages.
pub const RATCHET_MAX_MESSAGES_PER_CHAIN: u32 = 32;
/// Skipped keys are kept for the chains of the last this-many steps from the
/// peer, then dropped: a message that late is not worth a key that, stolen
/// later, would open it.
pub const MAX_SKIPPED_CHAINS: usize = 8;
/// While a step is unconfirmed it rides the first [`STEP_CARRY_FIRST`]
/// frames of its chain and then every frame whose index is a multiple of
/// this: at most this many frames, less one, ever wait for a carrier.
pub const STEP_CARRY_EVERY: u32 = 8;
/// The frames at the start of a chain that all carry its step: two, so one
/// lost frame costs its message and nothing else.
pub const STEP_CARRY_FIRST: u32 = 2;
/// Retired chains remembered for replay rejection. Older replays still
/// decapsulate (to a secret that no longer matches the root), so the AEAD
/// tag refuses them.
pub const MAX_SEEN_CHAINS: usize = 64;

/// A 32-byte symmetric key: a root, a chain key or a message key. Wiped on drop.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SymmetricKey(pub [u8; 32]);

impl core::fmt::Debug for SymmetricKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("SymmetricKey(…)")
    }
}

/// One direction's chain.
#[derive(Debug, Clone)]
pub struct Chain {
    /// The chain key.
    pub ck: SymmetricKey,
    /// Next index this chain produces or expects.
    pub n: u32,
}

/// A message key kept for a message that has not arrived yet.
#[derive(Debug, Clone)]
pub struct SkippedKey {
    /// [`chain_id`] of the ratchet key whose chain produced it.
    pub chain: [u8; 16],
    /// Its index.
    pub n: u32,
    /// The message key, boxed: the list shifts and grows, and a key moved
    /// inline would leave unwiped copies in its old slots.
    pub key: Box<SymmetricKey>,
}

/// What an `init` carries besides the message header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitHeader {
    /// Encapsulated to the responder's identity key.
    pub ct_id: Ciphertext,
    /// Encapsulated to the responder's medium-term prekey.
    pub ct_mt: Ciphertext,
    /// The period of that prekey in the responder's schedule (below 512).
    pub mt_index: u32,
    /// Encapsulated to a one-time prekey, with its id.
    pub one_time: Option<(Ciphertext, u32)>,
    /// The initiator's first ratchet key.
    pub rk: PublicKey,
    /// [`chain_id`] of `rk`, so an init carries the same selector as a msg.
    pub cid: [u8; 16],
}

/// The per-message header; every field is bound as AAD.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageHeader {
    /// [`chain_id`] of the sender's current ratchet key, on every message, so
    /// `n` is always read against the chain that produced it.
    pub cid: [u8; 16],
    /// While a step is unconfirmed: the sender's new ratchet key.
    pub rk: Option<PublicKey>,
    /// While a step is unconfirmed: encapsulated to the receiver's previous
    /// ratchet key.
    pub kem_ct: Option<Ciphertext>,
    /// Index in the sending chain.
    pub n: u32,
    /// Length of the previous sending chain.
    pub pn: u32,
}

/// A conversation's ratchet state. Serialized by the engine, sealed at rest.
#[derive(Debug, Clone)]
pub struct SessionState {
    /// The root key.
    pub root: SymmetricKey,
    /// My ratchet keypair: peers encapsulate to its public half.
    pub rk: KeyPair,
    /// The peer's advertised ratchet key; `None` until the initiator hears back.
    pub peer_rk: Option<PublicKey>,
    /// The sending chain.
    pub send: Option<Chain>,
    /// The receiving chain.
    pub recv: Option<Chain>,
    /// Length of the previous sending chain (the `pn` field).
    pub prev_send_n: u32,
    /// Keys for messages that have not arrived yet, oldest first.
    pub skipped: Vec<SkippedKey>,
    /// Repeated on every outbound frame until the first successful open, so
    /// a failed or retried first send still reaches a peer that has never
    /// seen the session.
    pub pending_init: Option<InitHeader>,
    /// Chains already stepped into, newest last: a replayed step still
    /// decapsulates, so without this it would re-derive the root.
    pub seen_chains: Vec<[u8; 16]>,
    /// Messages sent on the current sending chain, for the step policy.
    pub sent_on_chain: u32,
    /// When the current sending chain started, in milliseconds.
    pub chain_started_at: i64,
    /// Whether the peer's current key arrived after my last step. Only then
    /// may I step: two steps that cross each derive the next root from the
    /// same one, so the sides fork for good. Set when a step from the peer
    /// commits, cleared when I step: the right to step passes back and forth
    /// with the steps themselves.
    pub peer_key_fresh: bool,
    /// My last step, repeated on the frames [`carries_step`] names until the
    /// peer shows it arrived ([`confirm_step`], or a step of theirs against
    /// my new key).
    pub pending_step: Option<PendingStep>,
}

/// A step's header fields, held until the peer confirms them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingStep {
    /// My new ratchet key.
    pub rk: PublicKey,
    /// Encapsulated to the peer's key as it was when I stepped.
    pub kem_ct: Ciphertext,
}

/// The peer's published bundle, as claimed from `/prekeys/claim`.
#[derive(Debug, Clone)]
pub struct PrekeyBundle {
    /// The peer's pinned identity key.
    pub identity_pk: PublicKey,
    /// The peer's medium-term prekey.
    pub medium_pk: PublicKey,
    /// Its period in the peer's schedule, already verified against the
    /// pinned prekey root.
    pub medium_index: u32,
    /// One one-time prekey and its id, while the pool lasted.
    pub one_time: Option<(PublicKey, u32)>,
}

/// My prekey secrets, to answer an `init`.
pub trait PrekeySecrets {
    /// My identity secret key.
    fn identity_sk(&self) -> &SecretKey;
    /// My medium-term prekey secret for a period, owned because it may be
    /// derived on the spot from the seed chain; `None` once it is gone.
    fn medium_sk(&self, index: u32) -> Option<SecretKey>;
    /// The one-time secret for the id the initiator echoed, if not consumed.
    fn one_time_sk(&self, id: u32) -> Option<&SecretKey>;
}

/// What [`seal`] returns.
#[derive(Debug)]
pub struct Sealed {
    /// The message key: seal the payload with it.
    pub key: SymmetricKey,
    /// The header to frame and bind as AAD.
    pub header: MessageHeader,
    /// Present until the peer answers; see [`SessionState::pending_init`].
    pub init: Option<InitHeader>,
}

/// A new root and the chain key that comes with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootAndChain {
    /// The next root.
    pub root: SymmetricKey,
    /// The chain key for the stepping direction.
    pub chain: SymmetricKey,
}

/// What walking a chain to a target index yields.
#[derive(Debug)]
pub struct ChainWalk {
    /// Keys for the indexes passed on the way, to keep as skipped.
    pub skipped: Vec<(u32, SymmetricKey)>,
    /// The target's message key.
    pub key: SymmetricKey,
    /// The chain key after the target.
    pub next_ck: SymmetricKey,
    /// The index after the target.
    pub next_n: u32,
}

// ── Key schedule ────────────────────────────────────────────────────────────

fn kdf(ikm: &[u8], info: &str) -> SymmetricKey {
    SymmetricKey(*hkdf_sha256::<32>(b"salt", ikm, info.as_bytes()))
}

/// The initial root and the initiator's first sending chain. `ss_id` was
/// encapsulated to the peer's pinned identity key and authenticates them;
/// `ss_mt` and the optional `ss_ot` come from prekeys and give forward
/// secrecy. Without a one-time prekey the session is a different one, not
/// the same with a shorter window.
pub fn init_root(
    ss_id: &SharedSecret,
    ss_mt: &SharedSecret,
    ss_ot: Option<&SharedSecret>,
) -> RootAndChain {
    let mut ikm = Zeroizing::new(Vec::with_capacity(96));
    ikm.extend_from_slice(ss_id.as_bytes());
    ikm.extend_from_slice(ss_mt.as_bytes());
    if let Some(ot) = ss_ot {
        ikm.extend_from_slice(ot.as_bytes());
    }
    RootAndChain {
        root: kdf(&ikm, "hqchat/v2/init/root"),
        chain: kdf(&ikm, "hqchat/v2/init/chain"),
    }
}

/// One asymmetric step: the next root and the chain key for the stepping
/// direction. The new root depends on the old one.
pub fn root_step(root: &SymmetricKey, ss: &SharedSecret) -> RootAndChain {
    let mut ikm = Zeroizing::new(Vec::with_capacity(64));
    ikm.extend_from_slice(&root.0);
    ikm.extend_from_slice(ss.as_bytes());
    RootAndChain {
        root: kdf(&ikm, "hqchat/v2/root"),
        chain: kdf(&ikm, "hqchat/v2/chain"),
    }
}

/// The message key at a chain key.
pub fn message_key(ck: &SymmetricKey) -> SymmetricKey {
    kdf(&ck.0, "hqchat/v2/msg")
}

/// The next chain key.
pub fn chain_next(ck: &SymmetricKey) -> SymmetricKey {
    kdf(&ck.0, "hqchat/v2/ck")
}

/// Walks a receiving chain from `from_n` to `target_n` inclusive. Refuses a
/// gap past [`MAX_SKIPPED`] before doing any work: `target_n` comes from an
/// unauthenticated header.
pub fn walk_chain(ck: &SymmetricKey, from_n: u32, target_n: u32) -> Result<ChainWalk, Error> {
    let gap = usize_from(
        target_n
            .checked_sub(from_n)
            .ok_or(Error::Invalid("walk_chain: target before start"))?,
    );
    if gap > MAX_SKIPPED {
        return Err(Error::Invalid("walk_chain: gap exceeds MAX_SKIPPED"));
    }
    let next_n = target_n
        .checked_add(1)
        .ok_or(Error::Invalid("walk_chain: chain exhausted"))?;
    let mut skipped = Vec::with_capacity(gap);
    let mut cur = ck.clone();
    for n in from_n..target_n {
        skipped.push((n, message_key(&cur)));
        cur = chain_next(&cur);
    }
    Ok(ChainWalk {
        skipped,
        key: message_key(&cur),
        next_ck: chain_next(&cur),
        next_n,
    })
}

/// The 16-byte selector naming a ratchet public key, and so the chain it
/// produced: the first half of its SHA-256.
pub fn chain_id(rk: &[u8]) -> [u8; 16] {
    prefix(&Sha256::digest(rk).into())
}

// ── Session ─────────────────────────────────────────────────────────────────

/// Initiator side: derives the root from the peer's bundle and opens a
/// sending chain, so the first message can be sent while the peer is offline.
pub fn start_as_initiator(
    kem: &dyn Kem,
    bundle: &PrekeyBundle,
) -> Result<(SessionState, InitHeader), Error> {
    let (ct_id, ss_id) = kem.encapsulate(&bundle.identity_pk)?;
    let (ct_mt, ss_mt) = kem.encapsulate(&bundle.medium_pk)?;
    let one_time = match &bundle.one_time {
        Some((pk, id)) => Some((kem.encapsulate(pk)?, *id)),
        None => None,
    };
    let start = init_root(&ss_id, &ss_mt, one_time.as_ref().map(|((_, ss), _)| ss));
    let mine = kem.generate_keypair()?;
    let header = InitHeader {
        ct_id,
        ct_mt,
        mt_index: bundle.medium_index,
        one_time: one_time.map(|((ct, _), id)| (ct, id)),
        cid: chain_id(mine.public.as_bytes()),
        rk: mine.public.clone(),
    };
    let state = SessionState {
        root: start.root,
        rk: mine,
        peer_rk: None,
        send: Some(Chain {
            ck: start.chain,
            n: 0,
        }),
        recv: None,
        prev_send_n: 0,
        skipped: Vec::new(),
        pending_init: Some(header.clone()),
        seen_chains: Vec::new(),
        sent_on_chain: 0,
        // The init chain comes from the init secrets alone, so it is retired
        // on the initiator's first turn: as old as a chain can be.
        chain_started_at: i64::MIN,
        // The responder steps first, when it answers.
        peer_key_fresh: false,
        pending_step: None,
    };
    Ok((state, header))
}

/// Responder side: rebuilds the root from an `init` and opens the matching
/// receiving chain. `None` when the medium-term or one-time secret is gone or
/// the KEM fails; callers keep any existing session then, so a replayed init
/// cannot reset a conversation.
pub fn start_as_responder(
    kem: &dyn Kem,
    secrets: &dyn PrekeySecrets,
    init: &InitHeader,
    now: i64,
) -> Option<SessionState> {
    let ss_id = kem.decapsulate(secrets.identity_sk(), &init.ct_id).ok()?;
    let ss_mt = kem
        .decapsulate(&secrets.medium_sk(init.mt_index)?, &init.ct_mt)
        .ok()?;
    let ss_ot = match &init.one_time {
        Some((ct, id)) => Some(kem.decapsulate(secrets.one_time_sk(*id)?, ct).ok()?),
        None => None,
    };
    let start = init_root(&ss_id, &ss_mt, ss_ot.as_ref());
    let mine = kem.generate_keypair().ok()?;
    Some(SessionState {
        root: start.root,
        rk: mine,
        peer_rk: Some(init.rk.clone()),
        send: None,
        recv: Some(Chain {
            ck: start.chain,
            n: 0,
        }),
        prev_send_n: 0,
        skipped: Vec::new(),
        pending_init: None,
        seen_chains: vec![chain_id(init.rk.as_bytes())],
        sent_on_chain: 0,
        chain_started_at: now,
        peer_key_fresh: true,
        pending_step: None,
    })
}

/// Whether the next send steps: always when there is no sending chain yet,
/// never before the peer has advertised a key, never twice without a step
/// from the peer in between ([`SessionState::peer_key_fresh`]), never on an
/// unused chain, otherwise once the chain is full or old (the post-compromise
/// window).
pub fn should_step(state: &SessionState, now: i64) -> bool {
    if state.peer_rk.is_none() {
        return false;
    }
    // A first sending chain: the peer cannot be stepping, since it has no key
    // of ours to step against before this message.
    if state.send.is_none() {
        return true;
    }
    if !state.peer_key_fresh {
        return false;
    }
    if state.sent_on_chain == 0 {
        return false;
    }
    if state.sent_on_chain >= RATCHET_MAX_MESSAGES_PER_CHAIN {
        return true;
    }
    now.saturating_sub(state.chain_started_at) >= RATCHET_MIN_STEP_INTERVAL_MS
}

/// Whether the frame at index `n` of a chain carries the chain's step while
/// it is unconfirmed: the first [`STEP_CARRY_FIRST`], then every
/// [`STEP_CARRY_EVERY`]th.
pub fn carries_step(n: u32) -> bool {
    n < STEP_CARRY_FIRST || n.is_multiple_of(STEP_CARRY_EVERY)
}

/// Takes the next sending key, stepping first when [`should_step`] says so.
/// The header must be bound as the payload's AAD; while the step is
/// unconfirmed, the frames [`carries_step`] names carry it.
pub fn seal(kem: &dyn Kem, state: &mut SessionState, now: i64) -> Result<Sealed, Error> {
    if should_step(state, now) {
        let peer_rk = state
            .peer_rk
            .as_ref()
            .ok_or(Error::Invalid("seal: a step needs the peer's key"))?;
        let (ct, ss) = kem.encapsulate(peer_rk)?;
        let next = root_step(&state.root, &ss);
        let mine = kem.generate_keypair()?;
        state.root = next.root;
        state.prev_send_n = state.send.as_ref().map_or(0, |c| c.n);
        state.send = Some(Chain {
            ck: next.chain,
            n: 0,
        });
        state.pending_step = Some(PendingStep {
            rk: mine.public.clone(),
            kem_ct: ct,
        });
        state.rk = mine;
        state.sent_on_chain = 0;
        state.chain_started_at = now;
        state.peer_key_fresh = false;
    }
    let cid = chain_id(state.rk.public.as_bytes());
    let send = state.send.as_mut().ok_or(Error::Invalid(
        "seal: no sending chain and no peer key to step against",
    ))?;
    let n = send.n;
    send.n = n
        .checked_add(1)
        .ok_or(Error::Invalid("seal: chain exhausted"))?;
    let key = message_key(&send.ck);
    send.ck = chain_next(&send.ck);
    state.sent_on_chain = state.sent_on_chain.saturating_add(1);
    let (rk, kem_ct) = match &state.pending_step {
        Some(step) if carries_step(n) => (Some(step.rk.clone()), Some(step.kem_ct.clone())),
        _ => (None, None),
    };
    Ok(Sealed {
        key,
        header: MessageHeader {
            cid,
            rk,
            kem_ct,
            n,
            pn: state.prev_send_n,
        },
        init: state.pending_init.clone(),
    })
}

/// Retires the repeated step once the peer shows it holds the chain `cid`
/// (a receipt for a frame sealed on it). True when a pending step was
/// retired; a receipt for an older chain changes nothing.
pub fn confirm_step(state: &mut SessionState, cid: &[u8; 16]) -> bool {
    if state.pending_step.is_none() || chain_id(state.rk.public.as_bytes()) != *cid {
        return false;
    }
    state.pending_step = None;
    true
}

/// Whether `header` is a frame that arrived ahead of its step: it carries
/// none, and names a chain this session has neither entered nor left and
/// holds no key for. Such a frame cannot be opened or refused yet: the next
/// carrier of that chain ([`carries_step`]) lets it in, and the walk to the
/// carrier leaves this frame's key among the skipped ones. Nothing here is
/// authenticated, so the caller bounds what it keeps on this answer.
pub fn awaits_step(state: &SessionState, header: &MessageHeader) -> bool {
    if header.rk.is_some() || header.kem_ct.is_some() {
        return false;
    }
    let current = state.peer_rk.as_ref().map(|rk| chain_id(rk.as_bytes()));
    Some(header.cid) != current
        && !state.seen_chains.contains(&header.cid)
        && !state
            .skipped
            .iter()
            .any(|s| s.chain == header.cid && s.n == header.n)
}

/// Keys left on a retiring chain: its id and the (index, key) pairs.
type ChainTail = ([u8; 16], Vec<(u32, SymmetricKey)>);

/// A receiving step computed from a header, not yet committed.
struct ReceivingStep {
    root: SymmetricKey,
    peer_rk: PublicKey,
    recv: Chain,
    entered: [u8; 16],
}

/// The step a header asks for into a new chain, or `None` unless it is a
/// well-formed step to an unseen chain whose ciphertext decapsulates.
fn compute_step(
    kem: &dyn Kem,
    state: &SessionState,
    header: &MessageHeader,
) -> Option<ReceivingStep> {
    let (rk, kem_ct) = (header.rk.as_ref()?, header.kem_ct.as_ref()?);
    // A step rides several frames of its chain until confirmed, so any
    // index that carries it may enter; `open` bounds the walk by MAX_SKIPPED. A key that does
    // not name its chain, or a chain already entered, is refused before the
    // decapsulation it would cost.
    if chain_id(rk.as_bytes()) != header.cid || state.seen_chains.contains(&header.cid) {
        return None;
    }
    let ss = kem.decapsulate(&state.rk.secret, kem_ct).ok()?;
    let next = root_step(&state.root, &ss);
    Some(ReceivingStep {
        root: next.root,
        peer_rk: rk.clone(),
        recv: Chain {
            ck: next.chain,
            n: 0,
        },
        entered: header.cid,
    })
}

/// Keys left on the retiring chain, up to `pn`. Walked only after the
/// stepping message authenticated: `pn` is the sender's word, and a forged
/// frame must not buy a walk of up to `MAX_SKIPPED` keys.
fn chain_tail(state: &SessionState, pn: u32, current: Option<[u8; 16]>) -> Option<ChainTail> {
    let (recv, current) = (state.recv.as_ref()?, current?);
    if pn <= recv.n || usize_from(pn.saturating_sub(recv.n)) > MAX_SKIPPED {
        return None;
    }
    let last = pn.checked_sub(1)?;
    let walked = walk_chain(&recv.ck, recv.n, last).ok()?;
    let mut keys = walked.skipped;
    keys.push((last, walked.key));
    Some((current, keys))
}

fn cache_skipped(state: &mut SessionState, chain: [u8; 16], keys: Vec<(u32, SymmetricKey)>) {
    state
        .skipped
        .extend(keys.into_iter().map(|(n, key)| SkippedKey {
            chain,
            n,
            key: Box::new(key),
        }));
    if state.skipped.len() > MAX_SKIPPED {
        let excess = state.skipped.len().saturating_sub(MAX_SKIPPED);
        state.skipped.drain(..excess);
    }
}

fn remember_chain(state: &mut SessionState, cid: [u8; 16]) {
    state.seen_chains.push(cid);
    if state.seen_chains.len() > MAX_SEEN_CHAINS {
        let excess = state.seen_chains.len().saturating_sub(MAX_SEEN_CHAINS);
        state.seen_chains.drain(..excess);
    }
    // Skipped keys go with the chains they belong to, MAX_SKIPPED_CHAINS
    // steps on.
    let keep_from = state.seen_chains.len().saturating_sub(MAX_SKIPPED_CHAINS);
    let recent = state.seen_chains.get(keep_from..).unwrap_or_default();
    state.skipped.retain(|k| recent.contains(&k.chain));
}

/// The message key for an inbound header, or `None`: a replay, a retired
/// chain, a gap too large, or a payload that does not authenticate (none is
/// an error). `verify` is the AEAD open and the only authenticator; `state`
/// is written only after it returns true.
pub fn open(
    kem: &dyn Kem,
    state: &mut SessionState,
    header: &MessageHeader,
    verify: &mut dyn FnMut(&SymmetricKey) -> bool,
) -> Option<SymmetricKey> {
    // Skipped keys first, so a late message resolves without touching live state.
    if let Some(i) = state
        .skipped
        .iter()
        .position(|s| s.chain == header.cid && s.n == header.n)
    {
        if !state.skipped.get(i).is_some_and(|s| verify(&s.key)) {
            return None;
        }
        let used = state.skipped.remove(i);
        return Some(SymmetricKey(used.key.0));
    }

    let current = state.peer_rk.as_ref().map(|rk| chain_id(rk.as_bytes()));
    let step = if Some(header.cid) == current {
        None
    } else {
        Some(compute_step(kem, state, header)?)
    };
    let recv = match &step {
        Some(step) => &step.recv,
        None => state.recv.as_ref()?,
    };
    if header.n < recv.n {
        return None;
    }
    let walk = walk_chain(&recv.ck, recv.n, header.n).ok()?;
    if !verify(&walk.key) {
        return None;
    }

    if let Some(step) = step {
        if let Some((cid, keys)) = chain_tail(state, header.pn, current) {
            cache_skipped(state, cid, keys);
        }
        state.root = step.root;
        state.peer_rk = Some(step.peer_rk);
        state.peer_key_fresh = true;
        // Their step encapsulated to my current key: mine arrived.
        state.pending_step = None;
        remember_chain(state, step.entered);
    }
    cache_skipped(state, header.cid, walk.skipped);
    state.recv = Some(Chain {
        ck: walk.next_ck,
        n: walk.next_n,
    });
    state.pending_init = None;
    Some(walk.key)
}
