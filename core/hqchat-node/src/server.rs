//! What `src/server/auth.ts`, `api.ts`, `emqx.ts` and the gateway's key
//! loading call, replacing `src/protocol/{hqc,auth-proof,mqtt-proof,identity,topics}.ts`.

use hqc::{Ciphertext, PublicKey, SecretKey, Seed};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::topics::{self, TopicId};
use hqchat_protocol::{PeerId, auth_proof, mqtt_proof, prekey_schedule};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

use crate::err;

/// An HQC keypair: `{ pk, sk }`.
#[napi(object)]
pub struct HqcKeyPair {
    /// Public key, 7237 bytes.
    pub pk: Buffer,
    /// Secret key, 32 bytes (the seed the key pair comes from).
    pub sk: Buffer,
}

/// An encapsulation: `{ ct, ss }`.
#[napi(object)]
pub struct Encapsulation {
    /// Ciphertext, 14421 bytes.
    pub ct: Buffer,
    /// Shared secret, 32 bytes.
    pub ss: Buffer,
}

/// The deterministic keypair of a 32-byte seed (`HqcWrapper.keypairFromSeed`).
#[napi(catch_unwind)]
pub fn hqc_keypair_from_seed(seed: Buffer) -> napi::Result<HqcKeyPair> {
    let seed: [u8; 32] = seed
        .as_ref()
        .try_into()
        .map_err(|_| err("a seed is 32 bytes"))?;
    let pair = hqc::keypair_from_seed(&Seed::from_bytes(seed)).map_err(err)?;
    Ok(HqcKeyPair {
        pk: pair.public.as_bytes().to_vec().into(),
        sk: pair.secret.as_bytes().to_vec().into(),
    })
}

/// A fresh ciphertext for `pk` and its secret (`HqcWrapper.encapsulate`).
#[napi(catch_unwind)]
pub fn hqc_encapsulate(pk: Buffer) -> napi::Result<Encapsulation> {
    let pk = PublicKey::from_bytes(&pk).map_err(err)?;
    let (ct, ss) = hqc::encapsulate(&pk).map_err(err)?;
    Ok(Encapsulation {
        ct: ct.as_bytes().to_vec().into(),
        ss: ss.as_bytes().to_vec().into(),
    })
}

/// The secret `ct` carries for `sk`; implicit rejection (`HqcWrapper.decapsulate`).
#[napi(catch_unwind)]
pub fn hqc_decapsulate(sk: Buffer, ct: Buffer) -> napi::Result<Buffer> {
    let sk = SecretKey::from_bytes(&sk).map_err(err)?;
    let ct = Ciphertext::from_bytes(&ct).map_err(err)?;
    Ok(hqc::decapsulate(&sk, &ct)
        .map_err(err)?
        .as_bytes()
        .to_vec()
        .into())
}

/// What `/auth/init` returns, and the proof `/auth/verify` must present.
#[napi(object)]
pub struct AuthChallenge {
    /// The HQC ciphertext to the account's key.
    pub ct: Buffer,
    /// The proof that answers it, to keep until the verify.
    pub proof: Buffer,
}

/// A sign-in challenge to `pk` (raw bytes) for a sign-in at `origin`
/// (`scheme://host[:port]`). The shared secret never reaches JS: only the
/// proof that answers the challenge comes back.
#[napi(catch_unwind)]
pub fn auth_challenge(pk: Buffer, origin: String) -> napi::Result<AuthChallenge> {
    let pk = PublicKey::from_bytes(&pk).map_err(err)?;
    let (ct, proof) = auth_proof::challenge(&pk, &origin).map_err(err)?;
    Ok(AuthChallenge {
        ct: ct.as_bytes().to_vec().into(),
        proof: proof.to_vec().into(),
    })
}

/// `scheme://host[:port]` of `url`, as the sign-in proof binds it, or null.
#[napi(catch_unwind)]
pub fn origin_of(url: String) -> Option<String> {
    auth_proof::origin_of(&url)
}

/// Constant-time comparison of a presented proof with the expected one.
#[napi(catch_unwind)]
pub fn auth_proof_matches(expected: Buffer, offered: Buffer) -> bool {
    <[u8; 32]>::try_from(expected.as_ref()).is_ok_and(|e| auth_proof::proof_matches(&e, &offered))
}

/// A parsed CONNECT password.
#[napi(object)]
pub struct ConnectProof {
    /// The signing key's id, 32 hex.
    pub key_id: String,
    /// Unix seconds, server clock.
    pub ts: i64,
    /// The single-use nonce, 16 bytes.
    pub nonce: Buffer,
    /// The Ed25519 signature, 64 bytes.
    pub signature: Buffer,
}

/// Strict parse of a v1 password; `null` for anything off the shape (`parseProofPassword`).
#[napi(catch_unwind)]
pub fn parse_connect_proof(password: String) -> Option<ConnectProof> {
    let p = mqtt_proof::parse_password(&password)?;
    Some(ConnectProof {
        key_id: p.key_id,
        ts: p.ts,
        nonce: p.nonce.to_vec().into(),
        signature: p.signature.to_vec().into(),
    })
}

/// Whether `ts` is within ±60 s of `nowSec`, inclusive (`isFreshTimestamp`).
#[napi(catch_unwind)]
pub fn is_fresh_timestamp(ts: i64, now_sec: i64) -> bool {
    mqtt_proof::is_fresh_timestamp(ts, now_sec)
}

/// How long a spent CONNECT nonce must be remembered, in seconds: past it,
/// no timestamp that could accept the nonce is still fresh.
#[napi]
pub const MQTT_PROOF_NONCE_TTL_SECONDS: i64 = mqtt_proof::MQTT_PROOF_NONCE_TTL_SECONDS;

/// An id's length in hex characters.
#[napi]
pub const PEER_ID_LENGTH: u32 = u32_of(hqchat_protocol::identity::PEER_ID_LENGTH);

/// An HQC-256 public key's length in bytes.
#[napi]
pub const HQC_PUBLIC_KEY_BYTES: u32 = u32_of(hqc::PUBLIC_KEY_BYTES);

/// The HQC revision clients must declare at `/auth/init`.
#[napi]
pub const HQC_REVISION: &str = hqc::REVISION;

/// A core size as a JS number, at compile time: one that did not fit would
/// fail the build rather than wrap.
const fn u32_of(n: usize) -> u32 {
    assert!(n <= 0xffff_ffff, "does not fit a u32");
    #[expect(
        clippy::as_conversions,
        clippy::cast_possible_truncation,
        reason = "the assertion above proves the value fits; const fns cannot call try_from"
    )]
    let n = n as u32;
    n
}

/// Whether `raw` is an Ed25519 public key worth registering for CONNECT
/// proofs: 32 bytes, a canonical point, not of small order (`ed25519PublicKey`).
#[napi(catch_unwind)]
pub fn is_signing_key(raw: Buffer) -> bool {
    <[u8; 32]>::try_from(raw.as_ref()).is_ok_and(|key| mqtt_proof::is_valid_public_key(&key))
}

/// Whether the proof's signature verifies for `clientid` under the raw
/// 32-byte Ed25519 key (`verifyProofSignature` over `proofMessage`).
#[napi(catch_unwind)]
pub fn verify_connect_proof(public_key: Buffer, clientid: String, proof: ConnectProof) -> bool {
    let (Ok(key), Ok(id), Ok(nonce), Ok(sig)) = (
        <[u8; 32]>::try_from(public_key.as_ref()),
        PeerId::parse(&clientid),
        <[u8; 16]>::try_from(proof.nonce.as_ref()),
        <[u8; 64]>::try_from(proof.signature.as_ref()),
    ) else {
        return false;
    };
    mqtt_proof::verify_signature(
        &key,
        &mqtt_proof::proof_message(&id, &proof.key_id, proof.ts, &nonce),
        &sig,
    )
}

/// The id of a public key given as hex in either case (`peerId`).
#[napi(catch_unwind)]
pub fn peer_id(public_key_hex: String) -> String {
    PeerId::of_hex(&public_key_hex).to_string()
}

/// Whether `value` is an id: 64 lowercase hex (`isPeerId`).
#[napi(catch_unwind)]
pub fn is_peer_id(value: String) -> bool {
    PeerId::parse(&value).is_ok()
}

/// A protocol v3 identity record from its JSON fields, or `None` when a field
/// has the wrong size or the epoch does not start a period.
fn record_of(public_key_hex: &str, prekey_root_hex: &str, epoch: i64) -> Option<IdentityRecord> {
    let pk = PublicKey::from_bytes(&hex::decode(public_key_hex).ok()?).ok()?;
    let root: [u8; 32] = hex::decode(prekey_root_hex).ok()?.try_into().ok()?;
    IdentityRecord::new(pk, root, u64::try_from(epoch).ok()?).ok()
}

/// The v3 id of an identity record, or null for an invalid record (`peerIdOfRecord`).
#[napi(catch_unwind)]
pub fn peer_id_of_record(
    public_key_hex: String,
    prekey_root_hex: String,
    epoch: i64,
) -> Option<String> {
    record_of(&public_key_hex, &prekey_root_hex, epoch).map(|r| PeerId::of_record(&r).to_string())
}

/// Whether a valid record names `id` (`recordMatchesId`).
#[napi(catch_unwind)]
pub fn record_matches_id(
    public_key_hex: String,
    prekey_root_hex: String,
    epoch: i64,
    id: String,
) -> bool {
    record_of(&public_key_hex, &prekey_root_hex, epoch)
        .is_some_and(|r| PeerId::of_record(&r).as_str() == id)
}

/// Whether `prekeyHex` is the prekey at `index` under `prekeyRootHex`, through
/// the nine siblings of `pathHex` (`prekeyProofMatches`). Bad hex or lengths
/// are refused.
#[napi(catch_unwind)]
pub fn prekey_proof_matches(
    index: u32,
    prekey_hex: String,
    path_hex: Vec<String>,
    prekey_root_hex: String,
) -> bool {
    let (Ok(prekey), Ok(root)) = (hex::decode(prekey_hex), hex::decode(prekey_root_hex)) else {
        return false;
    };
    let Ok(root) = <[u8; 32]>::try_from(root) else {
        return false;
    };
    let path: Option<Vec<[u8; 32]>> = path_hex
        .iter()
        .map(|h| hex::decode(h).ok().and_then(|b| b.try_into().ok()))
        .collect();
    path.is_some_and(|path| prekey_schedule::verify(index, &prekey, &path, &root))
}

/// The period `nowSeconds` falls in under `epoch`, or null before the epoch or
/// past the schedule (`prekeyPeriod`).
#[napi(catch_unwind)]
pub fn prekey_period(epoch: i64, now_seconds: i64) -> Option<u32> {
    let p = prekey_schedule::period(u64::try_from(epoch).ok()?, u64::try_from(now_seconds).ok()?)?;
    u32::try_from(p)
        .ok()
        .filter(|p| *p < prekey_schedule::PREKEY_COUNT)
}

/// The id of the identity a 32-byte seed derives, with its seeded prekey
/// schedule starting at `epoch` (`seededPeerId`): what the server's BOT_ID
/// and SIM_SEEDS name. Builds the whole tree, so it takes a moment.
#[napi(catch_unwind)]
pub fn seeded_peer_id(seed: Buffer, epoch: i64) -> napi::Result<String> {
    let seed: [u8; 32] = seed
        .as_ref()
        .try_into()
        .map_err(|_| err("a seed is 32 bytes"))?;
    let epoch = u64::try_from(epoch).map_err(|_| err("an epoch is not negative"))?;
    let record = hqchat_engine::seeded_record(&seed, epoch).map_err(err)?;
    Ok(PeerId::of_record(&record).to_string())
}

/// The 512 leaves of the prekey tree that chain state `c0` starts
/// (`prekeyLeaves`), 32 bytes each, leaf 0 first: the HQC key generations
/// the TS reference client would take seconds over, spread over threads.
#[napi(catch_unwind)]
pub fn prekey_leaves(c0: Buffer) -> napi::Result<Buffer> {
    let c0: [u8; 32] = c0
        .as_ref()
        .try_into()
        .map_err(|_| err("a chain state is 32 bytes"))?;
    let tree =
        hqchat_engine::build_tree(&prekey_schedule::ChainState::from_bytes(c0)).map_err(err)?;
    let leaves = tree
        .nodes()
        .get(..usize::try_from(prekey_schedule::PREKEY_COUNT).map_err(err)?)
        .ok_or_else(|| err("a prekey tree has 512 leaves"))?;
    Ok(leaves.concat().into())
}

/// The protocol revision clients must declare at `/auth/init`.
#[napi]
pub const PROTOCOL_REVISION: &str = prekey_schedule::PROTOCOL_REVISION;

/// Whether `publicKeyHex` is the key `id` names (`keyMatchesId`).
#[napi(catch_unwind)]
pub fn key_matches_id(public_key_hex: String, id: String) -> bool {
    PeerId::of_hex(&public_key_hex).as_str() == id.to_lowercase()
}

/// `cv/{convoId}` (`conversationTopic`).
#[napi(catch_unwind)]
pub fn conversation_topic(convo_id: String) -> napi::Result<String> {
    Ok(topics::conversation_topic(
        &TopicId::parse(&convo_id).map_err(err)?,
    ))
}

/// `hs/{handshakeId}` (`handshakeTopic`).
#[napi(catch_unwind)]
pub fn handshake_topic(handshake_id: String) -> napi::Result<String> {
    Ok(topics::handshake_topic(
        &TopicId::parse(&handshake_id).map_err(err)?,
    ))
}
