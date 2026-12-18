//! Building a prekey tree: 512 HQC key generations, one per weekly period, from
//! the chain seed `c_0` (see `hqchat_protocol::prekey_schedule`).
//!
//! A key generation takes about 5 ms in a release build, so the whole tree is
//! about 3 s on one core. The chain states are stepped first, one after the
//! other, which is cheap, and the key generations are then shared out over
//! at most [`MAX_WORKERS`] scoped threads. Each worker derives its keys, keeps
//! only their leaves and drops every secret before it returns; nothing but
//! the leaves leaves a worker.
//!
//! Identity creation calls this once, off the shell's main thread. If the OS
//! refuses a thread, its share is built on the calling thread instead.
//!
//! With the `fixed-test-schedules` feature, finished trees are cached on disk
//! by a digest of `c_0`, so a test suite that reuses a few chain seeds pays
//! for each tree once. The feature is for tests only: the engine otherwise
//! never touches a file.

use std::num::NonZeroUsize;
use std::thread;

use hqchat_protocol::prekey_schedule::{ChainState, Hash, PREKEY_COUNT, PrekeyTree, leaf};

use crate::types::CoreError;

/// The most threads one build uses. Past eight, phones gain little and lose
/// battery to the slower cores.
pub const MAX_WORKERS: usize = 8;

/// A worker's stack: HQC key generation keeps its polynomials on the heap,
/// so Rust's usual 2 MiB is ample, and stated here so a platform default
/// cannot shrink it.
const WORKER_STACK_BYTES: usize = 2 << 20;

/// [`PREKEY_COUNT`] as a length.
const LEAVES: usize = 512;
const _: () = assert!(LEAVES == 512 && PREKEY_COUNT == 512);

/// The tree whose leaf `i` commits to the key pair of chain state `c_i`,
/// `c_0` being `chain_seed`.
pub fn build_tree(chain_seed: &ChainState) -> Result<PrekeyTree, CoreError> {
    #[cfg(feature = "fixed-test-schedules")]
    if let Some(tree) = cache::load(chain_seed) {
        return Ok(tree);
    }
    let tree = PrekeyTree::from_leaves(&leaves(chain_seed, workers())?)?;
    #[cfg(feature = "fixed-test-schedules")]
    cache::save(chain_seed, &tree);
    Ok(tree)
}

/// How many workers to use: the machine's parallelism, at most
/// [`MAX_WORKERS`], at least one.
fn workers() -> usize {
    thread::available_parallelism()
        .map_or(1, NonZeroUsize::get)
        .clamp(1, MAX_WORKERS)
}

/// The 512 leaves in index order, over `workers` threads.
fn leaves(chain_seed: &ChainState, workers: usize) -> Result<Vec<Hash>, CoreError> {
    let mut states = Vec::with_capacity(LEAVES);
    let mut c = chain_seed.clone();
    for index in 0..PREKEY_COUNT {
        let next = c.next();
        states.push((index, c));
        c = next;
    }
    let share = states.len().div_ceil(workers.max(1));
    let chunks: Vec<&[(u32, ChainState)]> = states.chunks(share.max(1)).collect();

    let built: Vec<Result<Vec<Hash>, CoreError>> = thread::scope(|scope| {
        let handles: Vec<_> = chunks
            .iter()
            .map(|chunk| {
                let chunk: &[(u32, ChainState)] = chunk;
                thread::Builder::new()
                    .name("hqchat-prekeys".into())
                    .stack_size(WORKER_STACK_BYTES)
                    .spawn_scoped(scope, move || leaves_of(chunk))
                    .map_err(|_| chunk)
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| match handle {
                Ok(h) => h
                    .join()
                    .unwrap_or_else(|_| Err(CoreError::Protocol("a prekey worker failed".into()))),
                // The OS refused a thread: build that share here.
                Err(chunk) => leaves_of(chunk),
            })
            .collect()
    });

    let mut out = Vec::with_capacity(LEAVES);
    for share in built {
        out.extend(share?);
    }
    Ok(out)
}

/// The leaves of one share, each key pair dropped (and wiped) once hashed.
fn leaves_of(chunk: &[(u32, ChainState)]) -> Result<Vec<Hash>, CoreError> {
    chunk
        .iter()
        .map(|(index, c)| {
            let pair = c.key_pair()?;
            leaf(*index, &pair.public).ok_or(CoreError::Protocol("prekey index".into()))
        })
        .collect()
}

#[cfg(feature = "fixed-test-schedules")]
mod cache {
    //! Finished trees on disk, by `sha256(c_0)`, under `HQCHAT_SCHEDULE_CACHE`
    //! or the OS temporary directory. A file that fails to read or to rebuild
    //! is ignored, and a failed write only costs the next run a rebuild.

    use std::path::PathBuf;

    use hqchat_protocol::prekey_schedule::{ChainState, Hash, PrekeyTree};
    use sha2::{Digest, Sha256};

    fn file(chain_seed: &ChainState) -> PathBuf {
        let dir = std::env::var_os("HQCHAT_SCHEDULE_CACHE").map_or_else(
            || std::env::temp_dir().join("hqchat-schedule-cache"),
            PathBuf::from,
        );
        let digest = Sha256::new()
            .chain_update(b"hqchat/test-schedule-cache/v1")
            .chain_update(chain_seed.as_bytes())
            .finalize();
        dir.join(hex::encode(digest))
    }

    pub(super) fn load(chain_seed: &ChainState) -> Option<PrekeyTree> {
        let bytes = std::fs::read(file(chain_seed)).ok()?;
        let nodes: Option<Vec<Hash>> = bytes.chunks(32).map(|c| Hash::try_from(c).ok()).collect();
        PrekeyTree::from_nodes(nodes?).ok()
    }

    pub(super) fn save(chain_seed: &ChainState, tree: &PrekeyTree) {
        let path = file(chain_seed);
        let Some(dir) = path.parent() else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        // Written aside and renamed, so a parallel test never reads half a file.
        let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
        if std::fs::write(&tmp, tree.nodes().concat()).is_ok() {
            let _ignored = std::fs::rename(&tmp, &path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c0() -> ChainState {
        let mut b = [0u8; 32];
        for (i, x) in b.iter_mut().enumerate() {
            *x = u8::try_from(i).unwrap();
        }
        ChainState::from_bytes(b)
    }

    #[test]
    fn the_tree_matches_the_known_answer_whatever_the_worker_count() {
        // The root of prekey-schedule-vectors.json for c_0 = 00..1f.
        const ROOT: &str = "e5509f56253d3cec422e8a5a7f33f4cb877e46bb6d4ca3789d4d175395e67500";
        let one = PrekeyTree::from_leaves(&leaves(&c0(), 1).unwrap()).unwrap();
        assert_eq!(hex::encode(one.root()), ROOT);
        for workers in [3, MAX_WORKERS, 700] {
            let tree = PrekeyTree::from_leaves(&leaves(&c0(), workers).unwrap()).unwrap();
            assert_eq!(tree.root(), one.root(), "{workers} workers");
        }
        assert_eq!(hex::encode(build_tree(&c0()).unwrap().root()), ROOT);
    }

    #[cfg(feature = "fixed-test-schedules")]
    #[test]
    fn a_built_tree_is_cached_and_read_back() {
        let seed = ChainState::from_bytes([0xa5; 32]);
        let built = build_tree(&seed).unwrap();
        assert_eq!(cache::load(&seed).unwrap().root(), built.root());
    }
}
