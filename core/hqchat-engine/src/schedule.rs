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
//! [`Schedule`] is what an identity keeps of it: the tree, the chain state of
//! the current period, the previous period's state during its grace, and
//! how far ahead its prekeys are published.
//!
//! With the `fixed-test-schedules` feature, chain seeds come from a counter
//! rather than the OS generator and finished trees are cached on disk by a
//! digest of `c_0`, so a test suite pays for each tree once across runs. The
//! feature is for tests only: the engine otherwise never touches a file.

use std::num::NonZeroUsize;
use std::thread;

use hqc::{PublicKey, SecretKey};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::prekey_schedule::{
    self as ps, ChainState, Hash, PREKEY_COUNT, PREKEY_GRACE_SECONDS, PREKEY_PUBLISH_AHEAD,
    PREKEY_SKEW_SECONDS, Path, PrekeyTree, leaf,
};

use crate::types::CoreError;

/// Which periods a schedule can open: the chain's period and the one held
/// for its grace. [`Schedule::after_advance`] gives it ahead of the move, so
/// keys about to be wiped can be kept for an outstanding challenge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct View {
    pub index: u32,
    pub grace: Option<u32>,
}

/// An identity's prekey schedule, as the engine holds it while unlocked.
pub(crate) struct Schedule {
    /// When period 0 starts, in Unix seconds.
    pub epoch: u64,
    pub tree: PrekeyTree,
    /// `c_index`: every state before it is gone.
    pub chain: ChainState,
    pub index: u32,
    /// The previous period's state while inits made to it may still arrive.
    pub grace: Option<(u32, ChainState)>,
    /// Periods below this are published.
    pub published_until: u32,
    /// Periods below this are in an upload not answered yet. In memory only.
    pub in_flight_until: Option<u32>,
}

impl Schedule {
    /// A new schedule from a fresh chain seed, built over worker threads.
    pub fn create(chain_seed: ChainState, epoch: u64) -> Result<Self, CoreError> {
        if !ps::epoch_is_aligned(epoch) {
            return Err(CoreError::State("an epoch starts a period".into()));
        }
        let tree = build_tree(&chain_seed)?;
        Ok(Self {
            epoch,
            tree,
            chain: chain_seed,
            index: 0,
            grace: None,
            published_until: 0,
            in_flight_until: None,
        })
    }

    /// The identity record of `public_key` under this schedule.
    pub fn record(&self, public_key: &PublicKey) -> Result<IdentityRecord, CoreError> {
        Ok(IdentityRecord::new(
            public_key.clone(),
            self.tree.root(),
            self.epoch,
        )?)
    }

    /// The period `now` falls in, or `None` before the epoch.
    pub fn period(&self, now: u64) -> Option<u32> {
        ps::period(self.epoch, now).map(|p| u32::try_from(p).unwrap_or(u32::MAX))
    }

    /// What this schedule opens now.
    pub fn view(&self) -> View {
        View {
            index: self.index,
            grace: self.grace.as_ref().map(|(g, _)| *g),
        }
    }

    /// What [`Self::advance`] at `now` would leave it opening.
    pub fn after_advance(&self, now: u64) -> View {
        let mut view = self.view();
        if let Some(cur) = self.period(now).map(|p| p.min(PREKEY_COUNT))
            && cur > self.index
        {
            let previous = cur.saturating_sub(1);
            let in_grace = ps::start(self.epoch, cur)
                .and_then(|s| s.checked_add(PREKEY_GRACE_SECONDS))
                .is_some_and(|end| now < end);
            // The previous period is still derivable when the chain has not
            // passed it, or when it is the one already held for its grace.
            let derivable = previous >= self.index || view.grace == Some(previous);
            view.grace = (in_grace && derivable).then_some(previous);
            view.index = cur;
        }
        if view
            .grace
            .is_some_and(|g| ps::grace_end(self.epoch, g).is_none_or(|end| now >= end))
        {
            view.grace = None;
        }
        view
    }

    /// Moves the chain to the current period, keeping the previous period's
    /// state through its grace and wiping every earlier one. Returns whether
    /// anything changed, so the caller saves.
    pub fn advance(&mut self, now: u64) -> bool {
        let to = self.after_advance(now);
        if to == self.view() {
            return false;
        }
        let grace = match to.grace {
            Some(g) if self.grace.as_ref().is_some_and(|(held, _)| *held == g) => self.grace.take(),
            Some(g) => self.chain_at(g).map(|c| (g, c)),
            None => None,
        };
        if to.index > self.index
            && let Some(c) = self.chain_at(to.index)
        {
            self.chain = c;
        }
        self.index = to.index;
        self.grace = grace;
        true
    }

    /// The chain state of period `index`, walked forward from the current
    /// one in memory; `None` for a period already passed or past the schedule.
    fn chain_at(&self, index: u32) -> Option<ChainState> {
        if index < self.index || index >= PREKEY_COUNT {
            return None;
        }
        let mut c = self.chain.clone();
        for _ in self.index..index {
            c = c.next();
        }
        Some(c)
    }

    /// Whether an init made to period `index` can still be opened at `now`:
    /// arithmetic only, so it runs before a challenge is sent and no key is
    /// derived for an unproven init.
    pub fn can_answer(&self, index: u32, now: u64) -> bool {
        self.can_answer_in(self.view(), index, now)
    }

    /// [`Self::can_answer`] for the schedule as `view` has it.
    pub fn can_answer_in(&self, view: View, index: u32, now: u64) -> bool {
        if view.grace == Some(index) {
            return true;
        }
        index >= view.index
            && index < PREKEY_COUNT
            && ps::start(self.epoch, index)
                .is_some_and(|s| s.saturating_sub(PREKEY_SKEW_SECONDS) <= now)
    }

    /// The medium-term secret of period `index`, derived on the spot, when
    /// [`Self::can_answer`] allows it.
    pub fn medium_sk(&self, index: u32, now: u64) -> Option<SecretKey> {
        if !self.can_answer(index, now) {
            return None;
        }
        let c = match &self.grace {
            Some((g, c)) if *g == index => c.clone(),
            _ => self.chain_at(index)?,
        };
        c.key_pair().ok().map(|pair| pair.secret)
    }

    /// The periods to publish at `now`: from the first unpublished one up to
    /// [`PREKEY_PUBLISH_AHEAD`] periods from the current one.
    pub fn unpublished(&self, now: u64) -> std::ops::Range<u32> {
        let Some(cur) = self.period(now) else {
            return 0..0;
        };
        let until = cur.saturating_add(PREKEY_PUBLISH_AHEAD).min(PREKEY_COUNT);
        let done = self.published_until.max(self.in_flight_until.unwrap_or(0));
        cur.max(done).max(self.index)..until
    }

    /// When, in Unix seconds, the schedule next has something to do: the
    /// next period's start, or the end of the grace it holds.
    pub fn next_change(&self) -> Option<u64> {
        let next = ps::start(self.epoch, self.index.saturating_add(1))
            .filter(|_| self.index < PREKEY_COUNT);
        let grace = self
            .grace
            .as_ref()
            .and_then(|(g, _)| ps::grace_end(self.epoch, *g));
        match (next, grace) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// Whether `now` moves the schedule or leaves a period unpublished.
    pub fn due(&self, now: u64) -> bool {
        self.after_advance(now) != self.view() || !self.unpublished(now).is_empty()
    }

    /// The public key of period `index` and its path, to publish.
    pub fn published(&self, index: u32) -> Result<(PublicKey, Path), CoreError> {
        let c = self
            .chain_at(index)
            .ok_or_else(|| CoreError::State("a period already passed".into()))?;
        let path = self
            .tree
            .path(index)
            .ok_or_else(|| CoreError::State("a period past the schedule".into()))?;
        Ok((c.key_pair()?.public, path))
    }
}

/// The identity record of a seeded identity (the bot, the sims): its key
/// pair and its chain both derive from `seed`, its schedule starts at
/// `epoch`. Builds the tree, so it takes as long as creating the identity.
pub fn seeded_record(seed: &[u8; 32], epoch: u64) -> Result<IdentityRecord, CoreError> {
    let identity = hqc::keypair_from_seed(&hqc::Seed::from_bytes(*seed))?;
    Schedule::create(ChainState::seeded(seed), epoch)?.record(&identity.public)
}

/// A fresh chain seed `c_0`: from the OS generator, or under
/// `fixed-test-schedules` from a process-wide counter, so the same few seeds
/// (and their cached trees) come back on every test run.
pub fn chain_seed() -> Result<ChainState, CoreError> {
    #[cfg(feature = "fixed-test-schedules")]
    {
        use sha2::{Digest, Sha256};
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let seed: [u8; 32] = Sha256::new()
            .chain_update(b"hqchat/test-chain-seed")
            .chain_update(n.to_be_bytes())
            .finalize()
            .into();
        Ok(ChainState::from_bytes(seed))
    }
    #[cfg(not(feature = "fixed-test-schedules"))]
    {
        let mut seed = zeroize::Zeroizing::new([0u8; 32]);
        getrandom::fill(seed.as_mut()).map_err(|_| CoreError::State("no entropy".into()))?;
        Ok(ChainState::from_bytes(*seed))
    }
}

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

    const EPOCH: u64 = 1_778_112_000;
    const DAY: u64 = 86_400;
    const WEEK: u64 = 7 * DAY;

    /// The bytes of period `index`'s secret key, walked from `c_0`.
    fn sk(index: u32) -> Vec<u8> {
        let mut c = c0();
        for _ in 0..index {
            c = c.next();
        }
        c.key_pair().unwrap().secret.as_bytes().to_vec()
    }

    /// What the schedule opens for period `index` at `t`, as bytes.
    fn opens(s: &Schedule, index: u32, t: u64) -> Option<Vec<u8>> {
        s.medium_sk(index, t).map(|k| k.as_bytes().to_vec())
    }

    #[test]
    fn the_chain_moves_with_the_week_and_keeps_one_day_of_grace() {
        let mut s = Schedule::create(c0(), EPOCH).unwrap();
        assert!(!s.advance(EPOCH + DAY), "still period 0");
        assert_eq!(opens(&s, 0, EPOCH + DAY), Some(sk(0)));
        // Period 1 opens from an hour before its start, on the initiator's clock.
        assert_eq!(opens(&s, 1, EPOCH + WEEK - 1800), Some(sk(1)));
        assert_eq!(opens(&s, 1, EPOCH + WEEK - 7200), None);

        let t = EPOCH + WEEK + 3600;
        let expected = s.after_advance(t);
        assert!(s.advance(t));
        assert_eq!(s.view(), expected);
        assert_eq!(
            s.view(),
            View {
                index: 1,
                grace: Some(0)
            }
        );
        assert_eq!(opens(&s, 0, t), Some(sk(0)), "the grace key");
        assert_eq!(opens(&s, 1, t), Some(sk(1)));

        let t = EPOCH + WEEK + DAY;
        assert_eq!(
            s.after_advance(t),
            View {
                index: 1,
                grace: None
            }
        );
        assert!(s.advance(t));
        assert_eq!(opens(&s, 0, t), None, "gone after its grace");
        assert_eq!(opens(&s, 1, t), Some(sk(1)));
    }

    #[test]
    fn a_device_away_for_weeks_keeps_no_grace_it_cannot_derive() {
        let mut s = Schedule::create(c0(), EPOCH).unwrap();
        // Back at the start of period 3: period 2's grace is held, and it is
        // still derivable since the chain stood at period 0.
        let t = EPOCH + 3 * WEEK + 60;
        assert!(s.advance(t));
        assert_eq!(
            s.view(),
            View {
                index: 3,
                grace: Some(2)
            }
        );
        assert_eq!(opens(&s, 2, t), Some(sk(2)));
        assert_eq!(opens(&s, 1, t), None);
        assert_eq!(opens(&s, 0, t), None);
        // Past its grace: nothing before period 3 opens.
        let t = EPOCH + 3 * WEEK + DAY;
        s.advance(t);
        assert_eq!(opens(&s, 2, t), None);
        assert_eq!(opens(&s, 3, t), Some(sk(3)));
    }

    #[test]
    fn unpublished_periods_reach_four_ahead_and_skip_what_is_in_flight() {
        let mut s = Schedule::create(c0(), EPOCH).unwrap();
        assert_eq!(s.unpublished(EPOCH + 60), 0..4);
        s.in_flight_until = Some(4);
        assert!(s.unpublished(EPOCH + 60).is_empty());
        s.in_flight_until = None;
        s.published_until = 4;
        assert!(!s.due(EPOCH + 60));
        assert!(s.due(EPOCH + WEEK + 60), "a new period");
        s.advance(EPOCH + WEEK + 60);
        assert_eq!(s.unpublished(EPOCH + WEEK + 60), 4..5);
        let (public, path) = s.published(4).unwrap();
        assert!(ps::verify(4, public.as_bytes(), &path, &s.tree.root()));
        assert!(s.published(0).is_err(), "a period already passed");
        assert_eq!(
            s.next_change(),
            Some(EPOCH + WEEK + DAY),
            "the grace ends first"
        );
    }

    #[test]
    fn before_its_epoch_a_schedule_publishes_and_opens_nothing_early() {
        let s = Schedule::create(c0(), EPOCH).unwrap();
        assert!(s.unpublished(EPOCH - 10).is_empty());
        assert_eq!(opens(&s, 0, EPOCH - 7200), None);
        assert!(
            Schedule::create(c0(), EPOCH + 1).is_err(),
            "an unaligned epoch"
        );
    }

    #[cfg(feature = "fixed-test-schedules")]
    #[test]
    fn a_built_tree_is_cached_and_read_back() {
        let seed = ChainState::from_bytes([0xa5; 32]);
        let built = build_tree(&seed).unwrap();
        assert_eq!(cache::load(&seed).unwrap().root(), built.root());
    }
}
