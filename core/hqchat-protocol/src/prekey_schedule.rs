//! The hash-committed medium-term prekey schedule (protocol v3).
//!
//! A client id commits to its HQC identity key, to the root of a Merkle tree
//! over 512 weekly prekeys, and to the week the schedule starts (see
//! [`crate::identity::IdentityRecord`]). Whoever holds the id checks any of
//! those prekeys with ten hashes, so the server can no longer substitute one.
//!
//! ```text
//! c_0     = 32 random bytes, never derived from the identity key
//! k_i     = KDF(c_i, "hqchat/v3/prekey/key")      (mtPk_i, mtSk_i) = keypair_from_seed(k_i)
//! c_(i+1) = KDF(c_i, "hqchat/v3/prekey/next")
//! leaf_i  = H("hqchat/v3/prekey/leaf" ‖ u32(i) ‖ mtPk_i)
//! node    = H("hqchat/v3/prekey/node" ‖ left ‖ right)
//! ```
//!
//! KDF is the core's `hkdf_sha256(b"salt", ikm, info)`, H is SHA-256. The two
//! labels have the same length and their inputs do not (7,262 and 85 bytes),
//! so a node is never read as a leaf. The chain only moves forward: a device
//! that keeps `c_j` alone cannot recompute any earlier prekey secret.
//!
//! Pure: no clock, no I/O. Times are Unix seconds.

use hqc::{KeyPair, PublicKey, Seed};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::Error;
use crate::kdf::hkdf_sha256;

/// One medium-term prekey per week.
pub const PREKEY_PERIOD_SECONDS: u64 = 604_800;
/// Depth of the tree: 512 leaves.
pub const PREKEY_TREE_DEPTH: usize = 9;
/// Prekeys in one schedule, and so the periods an identity can receive new
/// sessions in.
pub const PREKEY_COUNT: u32 = 512;
/// How long a period's key still opens an init after the period ends.
pub const PREKEY_GRACE_SECONDS: u64 = 86_400;
/// Clock tolerance between two devices.
pub const PREKEY_SKEW_SECONDS: u64 = 3_600;
/// Periods kept published: the current one and the next three.
pub const PREKEY_PUBLISH_AHEAD: u32 = 4;
/// The protocol revision a client declares at sign-in.
pub const PROTOCOL_REVISION: &str = "hqchat-3";
/// Nodes in the tree, leaves first, root last.
pub const PREKEY_TREE_NODES: usize = 1023;
/// A Merkle path: one sibling per level, leaf level first.
pub const PREKEY_PATH_BYTES: usize = 32 * PREKEY_TREE_DEPTH;

const LABEL_KEY: &[u8] = b"hqchat/v3/prekey/key";
const LABEL_NEXT: &[u8] = b"hqchat/v3/prekey/next";
const LABEL_LEAF: &[u8] = b"hqchat/v3/prekey/leaf";
const LABEL_NODE: &[u8] = b"hqchat/v3/prekey/node";
const LEAVES: usize = 512;

/// A 32-byte hash: a leaf, a node or the root.
pub type Hash = [u8; 32];
/// A Merkle path.
pub type Path = [Hash; PREKEY_TREE_DEPTH];

/// One state of the forward seed chain, `c_i`. Wiped on drop.
#[derive(Clone)]
pub struct ChainState(Zeroizing<[u8; 32]>);

impl ChainState {
    /// A chain state from known bytes: a fresh random `c_0`, a stored state, a
    /// test vector.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// The chain state for a seeded identity (the bot, the sims). Their
    /// prekeys have no forward secrecy, like the rest of a seeded identity.
    pub fn seeded(seed: &[u8; 32]) -> Self {
        Self(hkdf_sha256::<32>(b"salt", seed, b"hqchat/v3/prekey/chain"))
    }

    /// The raw state, to seal at rest.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// The seed of this period's key pair, `k_i`.
    pub fn key_seed(&self) -> Seed {
        Seed::from_bytes(*hkdf_sha256::<32>(b"salt", self.0.as_ref(), LABEL_KEY))
    }

    /// This period's key pair.
    pub fn key_pair(&self) -> Result<KeyPair, Error> {
        Ok(hqc::keypair_from_seed(&self.key_seed())?)
    }

    /// The next period's state, `c_(i+1)`.
    pub fn next(&self) -> ChainState {
        Self(hkdf_sha256::<32>(b"salt", self.0.as_ref(), LABEL_NEXT))
    }
}

/// `leaf_i` for a public key given as raw bytes, `None` for an index past the
/// schedule or bytes that are not an HQC public key.
pub fn leaf_of(index: u32, public_key: &[u8]) -> Option<Hash> {
    if index >= PREKEY_COUNT || public_key.len() != hqc::PUBLIC_KEY_BYTES {
        return None;
    }
    let mut h = Sha256::new();
    h.update(LABEL_LEAF);
    h.update(index.to_be_bytes());
    h.update(public_key);
    Some(h.finalize().into())
}

/// `leaf_i` for a typed public key, `None` for an index past the schedule.
pub fn leaf(index: u32, public_key: &PublicKey) -> Option<Hash> {
    leaf_of(index, public_key.as_bytes())
}

/// The parent of two nodes.
pub fn node(left: &Hash, right: &Hash) -> Hash {
    let mut h = Sha256::new();
    h.update(LABEL_NODE);
    h.update(left);
    h.update(right);
    h.finalize().into()
}

/// Where level `depth` starts among the nodes: the levels hold 512, 256, …, 1.
fn level_offset(depth: usize) -> usize {
    const ALL: usize = 2 * LEAVES;
    u32::try_from(depth)
        .ok()
        .and_then(|d| ALL.checked_shr(d))
        .and_then(|width| ALL.checked_sub(width))
        .unwrap_or(PREKEY_TREE_NODES)
}

/// The whole tree: every node, leaves first, so any path is read without a
/// key generation.
#[derive(Clone, PartialEq, Eq)]
pub struct PrekeyTree {
    nodes: Vec<Hash>,
}

impl core::fmt::Debug for PrekeyTree {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "PrekeyTree({})", hex::encode(self.root()))
    }
}

impl PrekeyTree {
    /// Builds the tree over exactly 512 leaves, in index order.
    pub fn from_leaves(leaves: &[Hash]) -> Result<PrekeyTree, Error> {
        if leaves.len() != LEAVES {
            return Err(Error::Invalid("a prekey tree has 512 leaves"));
        }
        let mut nodes = Vec::with_capacity(PREKEY_TREE_NODES);
        nodes.extend_from_slice(leaves);
        let mut start = 0usize;
        let mut width = LEAVES;
        while width > 1 {
            let level = nodes
                .get(start..start.saturating_add(width))
                .ok_or(Error::Invalid("prekey tree level"))?;
            let parents: Vec<Hash> = level
                .chunks_exact(2)
                .filter_map(|pair| match pair {
                    [l, r] => Some(node(l, r)),
                    _ => None,
                })
                .collect();
            start = start.saturating_add(width);
            width /= 2;
            nodes.extend(parents);
        }
        if nodes.len() != PREKEY_TREE_NODES {
            return Err(Error::Invalid("prekey tree size"));
        }
        Ok(PrekeyTree { nodes })
    }

    /// Reads stored nodes back, checking every parent against its children, so
    /// a damaged store is refused rather than serving paths that never verify.
    pub fn from_nodes(nodes: Vec<Hash>) -> Result<PrekeyTree, Error> {
        let leaves = nodes
            .get(..LEAVES)
            .ok_or(Error::Malformed("a prekey tree has 1023 nodes"))?;
        let tree = PrekeyTree::from_leaves(leaves)?;
        if tree.nodes != nodes {
            return Err(Error::Malformed(
                "a stored prekey tree does not hash to its nodes",
            ));
        }
        Ok(tree)
    }

    /// Every node, leaves first, root last: 32,736 bytes.
    pub fn nodes(&self) -> &[Hash] {
        &self.nodes
    }

    /// The root the id commits to.
    pub fn root(&self) -> Hash {
        self.nodes.last().copied().unwrap_or([0; 32])
    }

    /// The nine siblings of `leaf_index`, leaf level first; `None` past the
    /// schedule.
    pub fn path(&self, leaf_index: u32) -> Option<Path> {
        if leaf_index >= PREKEY_COUNT {
            return None;
        }
        let mut path = [[0u8; 32]; PREKEY_TREE_DEPTH];
        let index = usize::try_from(leaf_index).ok()?;
        for (depth, slot) in path.iter_mut().enumerate() {
            let sibling = index.checked_shr(u32::try_from(depth).ok()?)? ^ 1;
            *slot = *self.nodes.get(level_offset(depth).checked_add(sibling)?)?;
        }
        Some(path)
    }
}

/// Whether `public_key` is the prekey at `index` under `root`: the check an
/// initiator makes before it encapsulates, and the server on upload. Refuses
/// rather than fails on bad lengths or an index past the schedule.
pub fn verify(index: u32, public_key: &[u8], path: &[Hash], root: &Hash) -> bool {
    if path.len() != PREKEY_TREE_DEPTH {
        return false;
    }
    let Some(mut h) = leaf_of(index, public_key) else {
        return false;
    };
    for (depth, sibling) in path.iter().enumerate() {
        let left = u32::try_from(depth)
            .ok()
            .and_then(|d| index.checked_shr(d))
            .is_some_and(|bits| bits & 1 == 0);
        h = if left {
            node(&h, sibling)
        } else {
            node(sibling, &h)
        };
    }
    h.ct_eq(root).into()
}

/// Reads a path from its wire form: nine 32-byte hashes.
pub fn path_from_bytes(bytes: &[u8]) -> Option<Path> {
    if bytes.len() != PREKEY_PATH_BYTES {
        return None;
    }
    let mut path = [[0u8; 32]; PREKEY_TREE_DEPTH];
    for (slot, chunk) in path.iter_mut().zip(bytes.chunks_exact(32)) {
        slot.copy_from_slice(chunk);
    }
    Some(path)
}

/// The epoch an identity created at `created_at` takes: the start of the
/// period it falls in.
pub fn epoch_for(created_at: u64) -> u64 {
    created_at.saturating_sub(created_at % PREKEY_PERIOD_SECONDS)
}

/// The largest epoch a record may carry: 2^53 − 1, the largest integer a JS
/// number holds exactly, so the TypeScript server and reference read every
/// accepted epoch as the core does.
pub const MAX_EPOCH: u64 = 9_007_199_254_740_991;

/// Whether `epoch` starts a period, as every identity record's must, and is at
/// most [`MAX_EPOCH`].
pub fn epoch_is_aligned(epoch: u64) -> bool {
    epoch <= MAX_EPOCH && epoch.is_multiple_of(PREKEY_PERIOD_SECONDS)
}

/// The period `t` falls in, counted from `epoch`; `None` before the epoch.
/// Not bounded by the schedule: a caller compares it with [`PREKEY_COUNT`].
pub fn period(epoch: u64, t: u64) -> Option<u64> {
    t.checked_sub(epoch)
        .map(|since| since / PREKEY_PERIOD_SECONDS)
}

/// When period `index` starts.
pub fn start(epoch: u64, index: u32) -> Option<u64> {
    PREKEY_PERIOD_SECONDS
        .checked_mul(u64::from(index))
        .and_then(|offset| epoch.checked_add(offset))
}

/// When the responder stops opening inits made to period `index`: one grace
/// period after the next period starts.
pub fn grace_end(epoch: u64, index: u32) -> Option<u64> {
    start(epoch, index.checked_add(1)?)?.checked_add(PREKEY_GRACE_SECONDS)
}

/// Whether an initiator may encapsulate to period `index` at `t` on its own
/// clock: from its start to the next period's, widened by the skew both ways.
pub fn live(epoch: u64, index: u32, t: u64) -> bool {
    if index >= PREKEY_COUNT {
        return false;
    }
    let (Some(from), Some(until)) = (start(epoch, index), start(epoch, index.saturating_add(1)))
    else {
        return false;
    };
    from.saturating_sub(PREKEY_SKEW_SECONDS) <= t && t < until.saturating_add(PREKEY_SKEW_SECONDS)
}

/// Whether an unanswered init to period `index` is past the responder's grace,
/// with the skew taken off so the initiator gives up first: it is then
/// rebuilt on a current prekey.
pub fn init_expired(epoch: u64, index: u32, t: u64) -> bool {
    grace_end(epoch, index).is_none_or(|end| t >= end.saturating_sub(PREKEY_SKEW_SECONDS))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 512 leaves over synthetic public keys: the tree's shape without HQC.
    fn synthetic_leaves() -> Vec<Hash> {
        (0..PREKEY_COUNT)
            .map(|i| {
                let mut pk = vec![0u8; hqc::PUBLIC_KEY_BYTES];
                pk[..4].copy_from_slice(&i.to_be_bytes());
                leaf_of(i, &pk).unwrap()
            })
            .collect()
    }

    fn synthetic_key(i: u32) -> Vec<u8> {
        let mut pk = vec![0u8; hqc::PUBLIC_KEY_BYTES];
        pk[..4].copy_from_slice(&i.to_be_bytes());
        pk
    }

    #[test]
    fn levels_start_where_the_widths_add_up() {
        assert_eq!(level_offset(0), 0);
        assert_eq!(level_offset(1), 512);
        assert_eq!(level_offset(8), 1020);
        assert_eq!(level_offset(9), 1022);
    }

    #[test]
    fn every_path_verifies_and_round_trips_through_bytes() {
        let tree = PrekeyTree::from_leaves(&synthetic_leaves()).unwrap();
        assert_eq!(tree.nodes().len(), PREKEY_TREE_NODES);
        for i in [0, 1, 5, 255, 256, 510, 511] {
            let path = tree.path(i).unwrap();
            assert!(verify(i, &synthetic_key(i), &path, &tree.root()), "{i}");
            let bytes: Vec<u8> = path.concat();
            assert_eq!(path_from_bytes(&bytes).unwrap(), path);
        }
    }

    #[test]
    fn a_tampered_path_key_or_index_is_refused() {
        let tree = PrekeyTree::from_leaves(&synthetic_leaves()).unwrap();
        let root = tree.root();
        let path = tree.path(5).unwrap();
        for d in 0..PREKEY_TREE_DEPTH {
            let mut bad = path;
            bad[d][0] ^= 1;
            assert!(!verify(5, &synthetic_key(5), &bad, &root), "sibling {d}");
        }
        assert!(!verify(4, &synthetic_key(5), &path, &root), "shifted index");
        assert!(
            !verify(5, &synthetic_key(6), &path, &root),
            "substituted key"
        );
        assert!(
            !verify(512, &synthetic_key(5), &path, &root),
            "index past the schedule"
        );
        assert!(!verify(u32::MAX, &synthetic_key(5), &path, &root));
        assert!(
            !verify(5, &synthetic_key(5)[1..], &path, &root),
            "short key"
        );
        assert!(
            !verify(5, &synthetic_key(5), &path[1..], &root),
            "short path"
        );
        assert!(tree.path(512).is_none());
        assert!(path_from_bytes(&[0u8; PREKEY_PATH_BYTES - 1]).is_none());
    }

    #[test]
    fn stored_nodes_are_checked_against_their_children() {
        let tree = PrekeyTree::from_leaves(&synthetic_leaves()).unwrap();
        assert_eq!(PrekeyTree::from_nodes(tree.nodes().to_vec()).unwrap(), tree);
        let mut bad = tree.nodes().to_vec();
        bad[700][3] ^= 1;
        assert!(PrekeyTree::from_nodes(bad).is_err());
        assert!(PrekeyTree::from_nodes(tree.nodes()[..1022].to_vec()).is_err());
        assert!(PrekeyTree::from_leaves(&synthetic_leaves()[..511]).is_err());
    }

    #[test]
    fn periods_count_weeks_from_the_epoch() {
        let epoch = 1_778_112_000;
        assert!(epoch_is_aligned(epoch));
        assert!(!epoch_is_aligned(epoch + 1));
        assert_eq!(
            epoch_for(epoch + 3 * PREKEY_PERIOD_SECONDS + 17),
            epoch + 3 * PREKEY_PERIOD_SECONDS
        );
        assert_eq!(period(epoch, epoch - 1), None);
        assert_eq!(period(epoch, epoch), Some(0));
        assert_eq!(period(epoch, epoch + PREKEY_PERIOD_SECONDS - 1), Some(0));
        assert_eq!(period(epoch, epoch + PREKEY_PERIOD_SECONDS), Some(1));
        assert_eq!(start(epoch, 2), Some(epoch + 2 * PREKEY_PERIOD_SECONDS));
        assert_eq!(start(u64::MAX, 1), None);
    }

    #[test]
    fn a_prekey_is_live_through_its_period_widened_by_the_skew() {
        let epoch = 1_778_112_000;
        let s1 = start(epoch, 1).unwrap();
        let s2 = start(epoch, 2).unwrap();
        assert!(!live(epoch, 1, s1 - PREKEY_SKEW_SECONDS - 1));
        assert!(live(epoch, 1, s1 - PREKEY_SKEW_SECONDS));
        assert!(
            live(epoch, 1, s2 + PREKEY_SKEW_SECONDS - 1),
            "one period old, within the skew"
        );
        assert!(
            !live(epoch, 1, s2 + PREKEY_SKEW_SECONDS),
            "one period old, past the skew"
        );
        assert!(!live(epoch, 512, start(epoch, 512).unwrap()));
    }

    #[test]
    fn the_initiator_gives_up_an_hour_before_the_responder_does() {
        let epoch = 1_778_112_000;
        let end = grace_end(epoch, 0).unwrap();
        assert_eq!(end, epoch + PREKEY_PERIOD_SECONDS + PREKEY_GRACE_SECONDS);
        assert!(!init_expired(epoch, 0, end - PREKEY_SKEW_SECONDS - 1));
        assert!(init_expired(epoch, 0, end - PREKEY_SKEW_SECONDS));
    }
}
