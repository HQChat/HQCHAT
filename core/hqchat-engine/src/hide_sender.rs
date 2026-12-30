//! The sending rule of hide mode: when a request leaves, how large it is and
//! how large its answer is. It knows nothing of what a request carries. The
//! link (`hide_link.rs`) asks it for the next request and fills the size it
//! is given with what is waiting, then with filler.
//!
//! The rule is definite, and nothing in it is a guess:
//!
//! - A next burst is always scheduled. Its moment and its kind come from the
//!   profile (`hide_profile.rs`): scrolls at a person's pace while the
//!   person is there, far-apart fetches once they have left.
//! - What the person writes leaves in the first request after it. If that
//!   one is further than the deadline, it is brought to a moment drawn
//!   inside the deadline, as a tap would.
//! - What a burst could not carry goes in the next, which follows at once
//!   as "load more"; an upload too large for a scroll asks for a post.
//!
//! And no two sessions look alike: every size, count and pause is drawn
//! afresh, and each session draws a pace and a weight of its own, as two
//! people differ. The size of a request is drawn before anyone looks at
//! what is waiting.
//!
//! The sender is driven by the clock and the entropy it is handed, so a
//! test that hands it both knows every request it will make.

use std::collections::VecDeque;

use hqchat_protocol::Entropy;

use crate::hide_profile::{Kind, Profile, REQUESTS};
use crate::jitter::between;

/// The smallest request, and the smallest answer asked for: a text fits.
pub(crate) const LEAST_BYTES: usize = 1024;
const LEAST_ANSWER: u32 = 1024;
/// The smallest opening: the handshake's first message is about 14.7 kB.
pub(crate) const OPENING_BYTES: usize = 16 * 1024;
/// A moment further ahead than any pause the bounds allow is a device clock
/// that stepped back: it is taken as reached.
const FURTHEST_MS: i64 = 300_000;
/// The bytes one minute may cost, both ways together. Past it, requests are
/// the smallest there are until the minute is over: whatever the profile
/// says, a phone cannot be made to flood.
pub(crate) const MINUTE_BYTES: u64 = 32 * 1024 * 1024;
const MINUTE_MS: i64 = 60_000;

/// The kinds of burst.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Burst {
    /// The first of a session.
    Open,
    /// A person scrolling.
    Scroll,
    /// An app nobody touches.
    Fetch,
    /// A person posting.
    Post,
}

/// One request the rule decided on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shot {
    /// When it leaves, in milliseconds.
    pub at: i64,
    /// The size of its body.
    pub up: usize,
    /// The size of the answer it asks for.
    pub down: u32,
}

/// The rule, for one session.
#[derive(Debug)]
pub(crate) struct Sender {
    profile: Profile,
    /// The largest body, either way.
    body: usize,
    /// This session's person and feed, per cent of the profile's.
    pace: u32,
    weight: u32,
    /// The requests of the burst under way that have not left, by time.
    plan: VecDeque<Shot>,
    /// When the burst after it starts.
    next_at: i64,
    /// The kind that burst must be, when something asked for one.
    asked: Option<Burst>,
    /// The person is there until then.
    there_until: i64,
    /// The minute being counted, and what it has cost.
    minute: i64,
    spent: u64,
}

fn per_cent(value: u64, per_cent: u32) -> u64 {
    value
        .saturating_mul(u64::from(per_cent))
        .checked_div(100)
        .unwrap_or(value)
}

/// `total` cut into `n` parts of unequal size.
fn parts(total: u64, n: usize, entropy: &mut impl Entropy) -> Vec<u64> {
    let mut raw = vec![0u8; n];
    if entropy.fill(&mut raw).is_err() {
        raw.fill(0);
    }
    let weights: Vec<u64> = raw
        .iter()
        .map(|b| u64::from(b % 16).saturating_add(1))
        .collect();
    let sum: u64 = weights.iter().sum();
    weights
        .iter()
        .map(|w| total.saturating_mul(*w).checked_div(sum).unwrap_or(0))
        .collect()
}

impl Sender {
    /// The rule for a session that opens at `now`, and its opening: the
    /// first request of an open burst, with room for the handshake.
    pub(crate) fn new(
        profile: Profile,
        body: usize,
        now: i64,
        entropy: &mut impl Entropy,
    ) -> (Self, Shot) {
        let mut sender = Self {
            pace: profile.pace.draw(entropy),
            weight: profile.weight.draw(entropy),
            profile,
            body: body.max(OPENING_BYTES),
            plan: VecDeque::new(),
            next_at: now,
            asked: None,
            there_until: now,
            minute: now,
            spent: 0,
        };
        // Opening the app is something the person did.
        sender.act(now, entropy);
        sender.start(Burst::Open, now, entropy);
        let first = sender.plan.pop_front().unwrap_or(Shot {
            at: now,
            up: OPENING_BYTES,
            down: LEAST_ANSWER,
        });
        let opening = Shot {
            up: first.up.max(OPENING_BYTES),
            ..first
        };
        (sender, opening)
    }

    fn kind(&self, burst: Burst) -> Kind {
        match burst {
            Burst::Open => self.profile.open,
            Burst::Scroll => self.profile.scroll,
            Burst::Fetch => self.profile.fetch,
            Burst::Post => self.profile.post,
        }
    }

    /// The deadline within which what the person writes leaves.
    pub(crate) fn deadline_ms(&self) -> i64 {
        i64::from(self.profile.deadline_ms)
    }

    /// Whether `bytes` waiting are more than a scroll is for.
    pub(crate) fn large(&self, bytes: usize) -> bool {
        u64::try_from(bytes).unwrap_or(u64::MAX) > u64::from(self.profile.scroll.up.middle())
    }

    /// Whether `at` has come. A moment too far ahead to be one this rule set
    /// is a clock that stepped back, and has come too.
    fn reached(at: i64, now: i64) -> bool {
        at <= now || at.saturating_sub(now) > FURTHEST_MS
    }

    /// Counts the `bytes` of a burst against the minute. Whether the minute
    /// is spent: the burst is then made of the smallest requests.
    fn spend(&mut self, at: i64, bytes: u64) -> bool {
        if !(0..MINUTE_MS).contains(&at.saturating_sub(self.minute)) {
            self.minute = at;
            self.spent = 0;
        }
        let lean = self.spent.saturating_add(bytes) > MINUTE_BYTES;
        if !lean {
            self.spent = self.spent.saturating_add(bytes);
        }
        lean
    }

    /// Draws the burst that starts at `at`, and the moment of the one after.
    fn start(&mut self, burst: Burst, at: i64, entropy: &mut impl Entropy) {
        let kind = self.kind(burst);
        let body = u64::try_from(self.body).unwrap_or(u64::MAX);
        let lasts = i64::from(kind.lasts.draw(entropy));
        let up = u64::from(kind.up.draw(entropy));
        let down = per_cent(u64::from(kind.down.draw(entropy)), self.weight);
        // Enough requests for what is asked, each answer within a body.
        let needed = down.div_ceil(body);
        let requests = u64::from(kind.requests.draw(entropy))
            .max(needed)
            .clamp(u64::from(REQUESTS.0), u64::from(REQUESTS.1));
        let n = usize::try_from(requests).unwrap_or(1);
        let ups = parts(up, n, entropy);
        let downs = parts(down, n, entropy);
        let mut times: Vec<i64> = (1..n)
            .map(|_| at.saturating_add(between(0, lasts, entropy)))
            .collect();
        times.push(at);
        times.sort_unstable();
        let size = |bytes: u64| {
            usize::try_from(bytes.min(body))
                .unwrap_or(0)
                .max(LEAST_BYTES)
        };
        let mut plan: VecDeque<Shot> = times
            .into_iter()
            .zip(ups)
            .zip(downs)
            .map(|((at, up), down)| Shot {
                at,
                up: size(up),
                down: u32::try_from(size(down)).unwrap_or(u32::MAX),
            })
            .collect();
        let cost: u64 = plan
            .iter()
            .map(|s| {
                u64::try_from(s.up)
                    .unwrap_or(u64::MAX)
                    .saturating_add(u64::from(s.down))
            })
            .sum();
        if self.spend(at, cost) {
            for shot in &mut plan {
                shot.up = LEAST_BYTES;
                shot.down = LEAST_ANSWER;
            }
        }
        self.plan = plan;
        let pause = if at < self.there_until {
            self.profile.pause.draw(entropy)
        } else {
            self.profile.rest.draw(entropy)
        };
        let pause = i64::try_from(per_cent(u64::from(pause), self.pace)).unwrap_or(FURTHEST_MS);
        self.next_at = at.saturating_add(lasts).saturating_add(pause);
        self.asked = None;
    }

    /// The request that leaves now, if one does. When the burst under way
    /// is over and the moment of the next has come, that one starts.
    pub(crate) fn due(&mut self, now: i64, entropy: &mut impl Entropy) -> Option<Shot> {
        if self.plan.is_empty() && Self::reached(self.next_at, now) {
            let burst = self.asked.unwrap_or(if now < self.there_until {
                Burst::Scroll
            } else {
                Burst::Fetch
            });
            self.start(burst, now, entropy);
        }
        let first = self.plan.front()?;
        if Self::reached(first.at, now) {
            self.plan.pop_front()
        } else {
            None
        }
    }

    /// When the next request leaves.
    pub(crate) fn wake(&self) -> i64 {
        self.plan.front().map_or(self.next_at, |shot| shot.at)
    }

    /// Whether every request of the burst under way has left.
    pub(crate) fn between_bursts(&self) -> bool {
        self.plan.is_empty()
    }

    /// The person did something: they are there for a while yet.
    pub(crate) fn act(&mut self, now: i64, entropy: &mut impl Entropy) {
        let dwell = i64::from(self.profile.dwell.draw(entropy));
        self.there_until = self.there_until.max(now.saturating_add(dwell));
    }

    /// The person left: the app went to the background.
    pub(crate) fn left(&mut self, now: i64) {
        self.there_until = now;
    }

    /// The person wrote something. It leaves in the next request; one
    /// further than the deadline is brought to a moment inside it. When
    /// what waits is `large`, too much for a scroll, the next burst is a
    /// post.
    pub(crate) fn hurry(&mut self, now: i64, large: bool, entropy: &mut impl Entropy) {
        self.act(now, entropy);
        if large && self.plan.is_empty() {
            self.asked = Some(Burst::Post);
        }
        let deadline = self.deadline_ms();
        if self.wake().saturating_sub(now) <= deadline {
            return;
        }
        let soon = now.saturating_add(between(0, deadline, entropy));
        match self.plan.front_mut() {
            Some(shot) => shot.at = soon,
            None => self.next_at = soon,
        }
    }

    /// Something is left that the burst could not carry, one way or the
    /// other: the next burst follows as "load more", a post when what is
    /// left is `large`. Nothing changes while a burst is under way: its
    /// own requests come first.
    pub(crate) fn more(&mut self, now: i64, large: bool, entropy: &mut impl Entropy) {
        if !self.plan.is_empty() {
            return;
        }
        let first = self.asked.is_none();
        if large {
            self.asked = Some(Burst::Post);
        } else if first {
            self.asked = Some(Burst::Scroll);
        }
        if !first {
            // Asked for before: the moment is set.
            return;
        }
        let soon = now.saturating_add(i64::from(self.profile.more.draw(entropy)));
        self.next_at = self.next_at.min(soon);
    }

    /// One request outside any burst, the size of a fetch: the goodbye.
    pub(crate) fn single(&self, entropy: &mut impl Entropy) -> (usize, u32) {
        let size = |bytes: u32| {
            usize::try_from(bytes)
                .unwrap_or(LEAST_BYTES)
                .clamp(LEAST_BYTES, self.body)
        };
        let fetch = self.profile.fetch;
        let down = size(fetch.down.draw(entropy));
        (
            size(fetch.up.draw(entropy)),
            u32::try_from(down).unwrap_or(u32::MAX),
        )
    }
}

// ── A session on paper ──────────────────────────────────────────────────────

/// A generator that gives the same numbers for the same seed (SplitMix64):
/// for sessions on paper and for tests, never for a real one.
#[derive(Debug, Clone)]
pub struct Seeded(
    /// The seed, and then the generator's state.
    pub u64,
);

impl Entropy for Seeded {
    fn fill(&mut self, buf: &mut [u8]) -> Result<(), hqchat_protocol::Error> {
        for chunk in buf.chunks_mut(8) {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ z.wrapping_shr(30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ z.wrapping_shr(27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^= z.wrapping_shr(31);
            for (byte, drawn) in chunk.iter_mut().zip(z.to_le_bytes()) {
                *byte = drawn;
            }
        }
        Ok(())
    }
}

/// Something the app writes during a session on paper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Write {
    /// When, in milliseconds from the opening.
    pub at: i64,
    /// How many stream bytes.
    pub bytes: usize,
    /// The person wrote it: it does not wait for the next burst.
    pub urgent: bool,
}

/// What a request carries beside stream bytes, as the link counts it.
const CARRIED_BESIDE: usize = 256;
/// The largest body of a session on paper: the gateway's.
const PAPER_BODY: usize = 256 * 1024;

/// The requests of one session on paper: the rule run against a clock and
/// a generator it is handed, with no network. `profile` is a served
/// profile's JSON, or `None` for the built-in one; `writes` must be in the
/// order of their time. The opening is the first request, at 0.
///
/// This is how the shape of hide mode is studied without waiting for a
/// person's pauses: a thousand sessions take a moment.
pub fn simulate(profile: Option<&str>, seed: u64, millis: i64, writes: &[Write]) -> Vec<Shot> {
    let profile = profile
        .and_then(|json| serde_json::from_str(json).ok())
        .and_then(|value| Profile::parse(&value))
        .unwrap_or_else(Profile::built_in);
    let mut entropy = Seeded(seed);
    let (mut sender, opening) = Sender::new(profile, PAPER_BODY, 0, &mut entropy);
    let mut shots = vec![opening];
    let mut waiting = 0usize;
    // Something the person wrote has not all left.
    let mut pressing = false;
    let mut writes = writes.iter().peekable();
    let mut now = 0i64;
    while now <= millis {
        while let Some(write) = writes.next_if(|w| w.at <= now) {
            waiting = waiting.saturating_add(write.bytes);
            if write.urgent {
                sender.hurry(now, sender.large(waiting), &mut entropy);
                pressing = true;
            }
        }
        let mut left = false;
        while let Some(shot) = sender.due(now, &mut entropy) {
            waiting = waiting.saturating_sub(shot.up.saturating_sub(CARRIED_BESIDE));
            shots.push(shot);
            left = true;
        }
        pressing = pressing && waiting > 0;
        if left && pressing {
            sender.more(now, sender.large(waiting), &mut entropy);
        }
        let next = writes.peek().map_or(i64::MAX, |w| w.at).min(sender.wake());
        // The clock only goes forward: a moment already past is the next
        // millisecond.
        now = next.max(now.saturating_add(1));
    }
    shots
}

#[cfg(test)]
mod tests {
    use hqchat_protocol::{Entropy, Error};

    use super::{
        Burst, FURTHEST_MS, LEAST_BYTES, MINUTE_BYTES, OPENING_BYTES, Seeded, Sender, Shot, Write,
        simulate,
    };
    use crate::hide_profile::{POINTS, Profile};

    const BODY: usize = 256 * 1024;

    struct Broken;

    impl Entropy for Broken {
        fn fill(&mut self, _buf: &mut [u8]) -> Result<(), Error> {
            Err(Error::Entropy)
        }
    }

    fn session(seed: u64) -> (Sender, Seeded) {
        let mut entropy = Seeded(seed);
        let (sender, _) = Sender::new(Profile::built_in(), BODY, 0, &mut entropy);
        (sender, entropy)
    }

    /// Runs the rule to `until`, with nothing written.
    fn run(sender: &mut Sender, entropy: &mut Seeded, from: i64, until: i64) -> Vec<Shot> {
        let mut shots = Vec::new();
        let mut now = from;
        while now <= until {
            while let Some(shot) = sender.due(now, entropy) {
                shots.push(shot);
            }
            now = sender.wake().max(now + 1);
        }
        shots
    }

    /// Runs the rule from `from` until no burst is under way; that moment.
    fn idle(sender: &mut Sender, entropy: &mut Seeded, from: i64) -> i64 {
        let mut now = from;
        loop {
            while sender.due(now, entropy).is_some() {}
            if sender.between_bursts() {
                return now;
            }
            now = sender.wake().max(now + 1);
        }
    }

    fn silent(seed: u64, millis: i64) -> Vec<Shot> {
        simulate(None, seed, millis, &[])
    }

    #[test]
    fn a_session_opens_with_a_body_the_handshake_fits_and_the_rest_of_a_page() {
        for seed in 0..50 {
            let mut entropy = Seeded(seed);
            let (mut sender, opening) = Sender::new(Profile::built_in(), BODY, 1000, &mut entropy);
            assert_eq!(opening.at, 1000);
            assert!((OPENING_BYTES..=BODY).contains(&opening.up), "{opening:?}");
            let rest = run(&mut sender, &mut entropy, 1000, 1000 + 3120);
            // A page is three requests at least, all inside its 3.1 s.
            assert!(rest.len() >= 2, "seed {seed}: {rest:?}");
        }
    }

    #[test]
    fn a_next_request_is_always_scheduled_and_never_far() {
        for seed in 0..50 {
            let (mut sender, mut entropy) = session(seed);
            let mut now = 0;
            for _ in 0..500 {
                while sender.due(now, &mut entropy).is_some() {}
                let wake = sender.wake();
                assert!(
                    wake > now,
                    "seed {seed}: nothing is due and nothing is ahead"
                );
                // The longest rest, at the slowest pace.
                assert!(wake - now <= 25_000 * 140 / 100 + 3120, "seed {seed}");
                now = wake;
            }
        }
    }

    #[test]
    fn every_size_is_within_a_body_and_never_under_the_smallest() {
        for seed in 0..200 {
            for shot in silent(seed, 120_000) {
                assert!((LEAST_BYTES..=BODY).contains(&shot.up), "{shot:?}");
                let down = usize::try_from(shot.down).unwrap();
                assert!((LEAST_BYTES..=BODY).contains(&down), "{shot:?}");
            }
        }
    }

    #[test]
    fn what_the_person_writes_leaves_within_the_deadline_whenever_it_is_written() {
        for seed in 0..300 {
            let mut entropy = Seeded(seed);
            let (mut sender, _) = Sender::new(Profile::built_in(), BODY, 0, &mut entropy);
            // Written at a moment of its own in the first ten minutes.
            let mut pick = [0u8; 8];
            entropy.fill(&mut pick).unwrap();
            let at = i64::try_from(u64::from_le_bytes(pick) % 600_000).unwrap();
            run(&mut sender, &mut entropy, 0, at);
            sender.hurry(at, false, &mut entropy);
            let left = sender.wake();
            assert!(
                (at..=at + 3000).contains(&left),
                "seed {seed}: written at {at}, leaves at {left}"
            );
            // And it does leave: the request is due at that moment.
            assert!(sender.due(left, &mut entropy).is_some());
        }
    }

    #[test]
    fn a_write_while_a_request_is_near_changes_no_moment() {
        let (mut sender, mut entropy) = session(7);
        let near = sender.wake();
        assert!(near <= 3000, "the page is still loading");
        sender.hurry(0, false, &mut entropy);
        assert_eq!(sender.wake(), near);
    }

    #[test]
    fn a_far_request_of_the_burst_under_way_is_brought_inside_the_deadline() {
        let (mut sender, mut entropy) = session(7);
        if let Some(shot) = sender.plan.front_mut() {
            shot.at = 9000;
        }
        sender.hurry(0, false, &mut entropy);
        assert!((0..=3000).contains(&sender.wake()));
    }

    #[test]
    fn the_sizes_of_a_session_do_not_depend_on_what_it_carries() {
        // The same person at the same moments, saying little or a lot that
        // a scroll still carries: every request is the same.
        let taps = |bytes: usize| -> Vec<Write> {
            [20_000, 47_000, 51_500, 140_000]
                .into_iter()
                .map(|at| Write {
                    at,
                    bytes,
                    urgent: true,
                })
                .collect()
        };
        for seed in 0..50 {
            assert_eq!(
                simulate(None, seed, 200_000, &taps(1)),
                simulate(None, seed, 200_000, &taps(700)),
                "seed {seed}"
            );
        }
    }

    #[test]
    fn no_two_sessions_make_the_same_requests() {
        let sessions: Vec<Vec<Shot>> = (0..200).map(|seed| silent(seed, 60_000)).collect();
        for (i, a) in sessions.iter().enumerate() {
            for b in sessions.iter().skip(i + 1) {
                assert_ne!(a, b);
                // Not even their first three requests.
                assert_ne!(a[..3], b[..3]);
            }
        }
    }

    #[test]
    fn the_same_seed_gives_the_same_session() {
        assert_eq!(silent(42, 300_000), silent(42, 300_000));
    }

    #[test]
    fn while_the_person_is_there_bursts_are_scrolls_and_then_far_apart_fetches() {
        for seed in 0..50 {
            let shots = silent(seed, 600_000);
            // The longest stay after opening is 90 s, the longest pause 22.4 s.
            let there: u64 = shots
                .iter()
                .filter(|s| s.at < 20_000)
                .map(|s| u64::from(s.down))
                .sum();
            let gone: Vec<&Shot> = shots.iter().filter(|s| s.at > 120_000).collect();
            assert!(there > 200_000, "seed {seed}: a page was loaded");
            assert!(!gone.is_empty(), "seed {seed}: the fetches never stop");
            // A fetch asks for 14 kB at most, 18.6 kB on the heaviest feed.
            assert!(gone.iter().all(|s| s.down <= 18_563), "seed {seed}");
            let down: u64 = gone.iter().map(|s| u64::from(s.down)).sum();
            assert!(down < 8 * 1024 * 1024, "eight minutes of fetches: {down}");
        }
    }

    #[test]
    fn something_the_person_does_brings_the_scrolls_back() {
        let (mut sender, mut entropy) = session(3);
        run(&mut sender, &mut entropy, 0, 300_000);
        sender.hurry(300_000, false, &mut entropy);
        let shots = run(&mut sender, &mut entropy, 300_000, 320_000);
        let down: u64 = shots.iter().map(|s| u64::from(s.down)).sum();
        assert!(down > 300_000, "a scroll, not a fetch: {down}");
    }

    #[test]
    fn a_person_who_left_gets_fetches_at_once() {
        let (mut sender, mut entropy) = session(3);
        run(&mut sender, &mut entropy, 0, 4000);
        sender.left(4000);
        let shots = run(&mut sender, &mut entropy, 4001, 200_000);
        // The burst that was coming may still be drawn as the person's.
        let later: Vec<&Shot> = shots.iter().filter(|s| s.at > 40_000).collect();
        assert!(!later.is_empty());
        assert!(later.iter().all(|s| s.down <= 18_563));
    }

    #[test]
    fn what_a_burst_could_not_carry_goes_in_one_that_follows_at_once() {
        let (mut sender, mut entropy) = session(11);
        let now = idle(&mut sender, &mut entropy, 200_000);
        let before = sender.wake();
        sender.more(now, false, &mut entropy);
        let soon = sender.wake();
        assert!(
            (now + 150..=now + 900).contains(&soon),
            "{before} then {soon}"
        );
        // Asked twice, the moment stays.
        sender.more(now + 100, false, &mut entropy);
        assert_eq!(sender.wake(), soon);
        // It is a scroll, though the person left long ago.
        let shots = run(&mut sender, &mut entropy, soon, soon + 900);
        let down: u64 = shots.iter().map(|s| u64::from(s.down)).sum();
        assert!(down > 300_000, "{down}");
    }

    #[test]
    fn a_burst_under_way_carries_what_is_left_before_another_is_asked() {
        let (mut sender, mut entropy) = session(11);
        assert!(!sender.between_bursts());
        let (next, asked) = (sender.next_at, sender.asked);
        sender.more(0, true, &mut entropy);
        assert_eq!((sender.next_at, sender.asked), (next, asked));
    }

    #[test]
    fn an_upload_too_large_for_a_scroll_gets_a_post() {
        let (mut sender, mut entropy) = session(5);
        assert!(!sender.large(10_870));
        assert!(sender.large(10_871));
        let now = idle(&mut sender, &mut entropy, 200_000);
        sender.more(now, true, &mut entropy);
        assert_eq!(sender.asked, Some(Burst::Post));
        let soon = sender.wake();
        let shots = run(&mut sender, &mut entropy, soon, soon + 3120);
        let up: usize = shots.iter().map(|s| s.up).sum();
        assert!(up >= 100_000, "room for an upload: {up}");
        // A post asked for after a scroll was takes its place.
        let now = idle(&mut sender, &mut entropy, 400_000);
        sender.more(now, false, &mut entropy);
        assert_eq!(sender.asked, Some(Burst::Scroll));
        let set = sender.wake();
        sender.more(now, true, &mut entropy);
        assert_eq!((sender.asked, sender.wake()), (Some(Burst::Post), set));
    }

    #[test]
    fn something_large_the_person_writes_leaves_in_a_post_within_the_deadline() {
        let (mut sender, mut entropy) = session(5);
        let now = idle(&mut sender, &mut entropy, 200_000);
        sender.hurry(now, true, &mut entropy);
        assert_eq!(sender.asked, Some(Burst::Post));
        let starts = sender.wake();
        assert!((now..=now + 3000).contains(&starts));
        let first = sender.due(starts, &mut entropy).unwrap();
        // While a burst is under way its requests come first.
        sender.hurry(starts, true, &mut entropy);
        assert_eq!(sender.asked, None);
        let rest = run(&mut sender, &mut entropy, starts, starts + 3120);
        let up: usize = first.up + rest.iter().map(|s| s.up).sum::<usize>();
        assert!(up >= 100_000, "{up}");
    }

    #[test]
    fn a_clock_that_steps_back_does_not_stall_the_session() {
        let (mut sender, mut entropy) = session(9);
        idle(&mut sender, &mut entropy, 1_000_000);
        // The clock goes back a quarter of an hour: every moment set is
        // further ahead than any pause.
        let now = 100_000;
        assert!(sender.wake() - now > FURTHEST_MS);
        assert!(sender.due(now, &mut entropy).is_some());
        assert!(sender.wake() - now <= FURTHEST_MS);
    }

    #[test]
    fn a_profile_at_the_top_of_every_bound_cannot_pass_the_minute() {
        let all = |v: u32| serde_json::Value::from(vec![v; POINTS]);
        let kind = serde_json::json!({ "requests": all(u32::MAX), "up": all(u32::MAX),
            "down": all(u32::MAX), "lasts": all(0) });
        let json = serde_json::json!({ "v": 1, "deadline": 3000,
            "open": kind, "scroll": kind, "fetch": kind, "post": kind,
            "pause": all(0), "rest": all(0), "more": all(0),
            "dwell": all(u32::MAX), "pace": all(0), "weight": all(u32::MAX) })
        .to_string();
        let shots = simulate(Some(&json), 1, 59_999, &[]);
        let cost: u64 = shots
            .iter()
            .map(|s| u64::try_from(s.up).unwrap() + u64::from(s.down))
            .sum();
        // Bursts no closer than 250 ms (the fastest pause at the fastest
        // pace), twelve requests each, the smallest both ways once the
        // minute is spent.
        let lean = 240 * 12 * 2 * 1024;
        assert!(cost > MINUTE_BYTES / 2, "the minute was used: {cost}");
        assert!(cost <= MINUTE_BYTES + lean, "{cost}");
        // The next minute starts afresh.
        let two = simulate(Some(&json), 1, 119_999, &[]);
        let second: u64 = two
            .iter()
            .filter(|s| s.at >= 60_000)
            .map(|s| u64::try_from(s.up).unwrap() + u64::from(s.down))
            .sum();
        assert!(second > MINUTE_BYTES / 2, "{second}");
    }

    #[test]
    fn a_profile_that_is_not_one_is_the_built_in_on_paper() {
        assert_eq!(simulate(Some("{}"), 4, 60_000, &[]), silent(4, 60_000));
        assert_eq!(
            simulate(Some("not json"), 4, 60_000, &[]),
            silent(4, 60_000)
        );
    }

    #[test]
    fn on_paper_a_large_write_gets_posts_until_it_has_left() {
        let quiet = silent(8, 400_000);
        let wrote = simulate(
            None,
            8,
            400_000,
            &[Write {
                at: 300_000,
                bytes: 600_000,
                urgent: true,
            }],
        );
        let up = |shots: &[Shot]| -> usize {
            shots
                .iter()
                .filter(|s| (300_000..330_000).contains(&s.at))
                .map(|s| s.up)
                .sum()
        };
        assert!(up(&quiet) < 20_000, "fetches only: {}", up(&quiet));
        assert!(
            up(&wrote) >= 600_000,
            "it left within the half minute: {}",
            up(&wrote)
        );
        // What is written without the person (a receipt) changes nothing,
        // however large it is: it rides the requests that were coming.
        for bytes in [200, 22_000] {
            let receipt = simulate(
                None,
                8,
                400_000,
                &[Write {
                    at: 300_000,
                    bytes,
                    urgent: false,
                }],
            );
            assert_eq!(receipt, quiet, "{bytes} bytes");
        }
    }

    #[test]
    fn without_entropy_the_rule_still_sends_at_the_profiles_middle() {
        let (mut sender, opening) = Sender::new(Profile::built_in(), BODY, 0, &mut Broken);
        assert!(opening.up >= OPENING_BYTES);
        assert_eq!((sender.pace, sender.weight), (105, 103));
        sender.hurry(500_000, false, &mut Broken);
        assert!(sender.due(500_000, &mut Broken).is_some());
        let (up, down) = sender.single(&mut Broken);
        assert_eq!((up, down), (2336, 10_984));
    }

    #[test]
    fn a_goodbye_is_the_size_of_a_fetch_within_a_body() {
        let (sender, mut entropy) = session(2);
        for _ in 0..50 {
            let (up, down) = sender.single(&mut entropy);
            assert!((1635..=3037).contains(&up));
            assert!((7689..=14_279).contains(&down));
        }
        let (small, _) = Sender::new(Profile::built_in(), 1, 0, &mut Seeded(2));
        assert_eq!(
            small.body, OPENING_BYTES,
            "a body no opening fits is not believed"
        );
    }
}
