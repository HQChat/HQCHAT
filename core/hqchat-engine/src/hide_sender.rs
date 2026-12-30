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
//! - Something the person does (a message written, the app brought back to
//!   the front) is a tap: the next burst is a page that opens, at a moment
//!   drawn inside the deadline when it was further. A tap looks the same
//!   whatever was written, and when nothing was.
//! - What the app writes on its own (an acknowledgement, a receipt, an
//!   answer to something that arrived) changes nothing: it rides the
//!   requests that come.
//! - Only what is too much for all of that shows: when a burst is over and
//!   something the person wrote has not all left, a post follows at once;
//!   when a burst came back nearly full while the person is there, a scroll
//!   follows as "load more".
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
/// The furthest apart two requests of a burst are drawn, so that a burst
/// reads as one: a recording is cut where the wire is quiet for a second.
const STEP_MS: u64 = 600;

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

    /// When each of a burst's `n` requests leaves: the first at `at`, the
    /// last `lasts` later, the others near even steps between the two, each
    /// off its step by up to a quarter of one.
    fn times(at: i64, lasts: i64, n: usize, entropy: &mut impl Entropy) -> Vec<i64> {
        let steps = i64::try_from(n.saturating_sub(1)).unwrap_or(1).max(1);
        let step = lasts.checked_div(steps).unwrap_or(0);
        let quarter = step.checked_div(4).unwrap_or(0);
        let mut times: Vec<i64> = (0..n)
            .map(|i| {
                let i = i64::try_from(i).unwrap_or(0);
                if i == 0 {
                    return at;
                }
                if i == steps {
                    return at.saturating_add(lasts);
                }
                let off = between(0, quarter.saturating_mul(2), entropy).saturating_sub(quarter);
                at.saturating_add(step.saturating_mul(i))
                    .saturating_add(off)
            })
            .collect();
        times.sort_unstable();
        times
    }

    /// Draws the burst that starts at `at`, and the moment of the one after.
    fn start(&mut self, burst: Burst, at: i64, entropy: &mut impl Entropy) {
        let kind = self.kind(burst);
        let body = u64::try_from(self.body).unwrap_or(u64::MAX);
        let lasts = i64::from(kind.lasts.draw(entropy));
        let up = u64::from(kind.up.draw(entropy));
        let down = per_cent(u64::from(kind.down.draw(entropy)), self.weight);
        // Enough requests for what is asked, each answer within a body, and
        // for no quiet stretch inside the burst.
        let needed = down.div_ceil(body);
        let spaced = u64::try_from(lasts)
            .unwrap_or(0)
            .div_ceil(STEP_MS)
            .saturating_add(1);
        let requests = u64::from(kind.requests.draw(entropy))
            .max(needed)
            .max(spaced)
            .clamp(u64::from(REQUESTS.0), u64::from(REQUESTS.1));
        let n = usize::try_from(requests).unwrap_or(1);
        let ups = parts(up, n, entropy);
        let downs = parts(down, n, entropy);
        let times = Self::times(at, lasts, n, entropy);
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

    /// Whether the person is there.
    pub(crate) fn is_there(&self, now: i64) -> bool {
        now < self.there_until
    }

    /// A moment drawn inside the deadline.
    fn soon(&self, now: i64, entropy: &mut impl Entropy) -> i64 {
        now.saturating_add(between(0, self.deadline_ms(), entropy))
    }

    /// The person did something in the app: they wrote a message, or came
    /// back to it. They are there for a while yet, and the next burst is a
    /// page that opens, at a moment inside the deadline when it was further
    /// away. What was written, or whether anything was, changes nothing
    /// here: every tap is the same.
    pub(crate) fn tap(&mut self, now: i64, entropy: &mut impl Entropy) {
        self.act(now, entropy);
        self.asked = Some(Burst::Open);
        let deadline = self.deadline_ms();
        let soon = self.soon(now, entropy);
        // The page opens once the burst under way is over.
        let after = self.plan.back().map_or(soon, |last| last.at.max(soon));
        if let Some(shot) = self.plan.front_mut()
            && shot.at.saturating_sub(now) > deadline
        {
            shot.at = soon;
        }
        if self.next_at.saturating_sub(now) > deadline {
            self.next_at = self.next_at.min(after);
        }
    }

    /// A request was lost: what it carried goes again in the next one,
    /// brought inside the deadline when it was further away.
    pub(crate) fn retry(&mut self, now: i64, entropy: &mut impl Entropy) {
        if self.wake().saturating_sub(now) <= self.deadline_ms() {
            return;
        }
        let soon = self.soon(now, entropy);
        match self.plan.front_mut() {
            Some(shot) => shot.at = soon,
            None => self.next_at = soon,
        }
    }

    /// The burst after the one that just ended follows at once, as `burst`,
    /// unless a burst is under way or one was asked for already.
    fn follow(&mut self, burst: Burst, now: i64, entropy: &mut impl Entropy) {
        if !self.plan.is_empty() || self.asked.is_some() {
            return;
        }
        self.asked = Some(burst);
        let soon = now.saturating_add(i64::from(self.profile.more.draw(entropy)));
        self.next_at = self.next_at.min(soon);
    }

    /// The burst is over and something the person wrote has not all left:
    /// it was more than a page's requests carry. A post follows.
    pub(crate) fn more_up(&mut self, now: i64, entropy: &mut impl Entropy) {
        self.follow(Burst::Post, now, entropy);
    }

    /// The burst came back nearly full: there is more to bring. While the
    /// person is there a scroll follows, as "load more". For someone who
    /// left, nothing changes: what waits comes with the fetches.
    pub(crate) fn more_down(&mut self, now: i64, entropy: &mut impl Entropy) {
        if self.is_there(now) {
            self.follow(Burst::Scroll, now, entropy);
        }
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
    /// How many stream bytes; none for something the person did that
    /// writes nothing.
    pub bytes: usize,
    /// The person did it: a tap. Otherwise the app wrote it on its own.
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
                sender.tap(now, &mut entropy);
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
        if left && pressing && sender.between_bursts() {
            sender.more_up(now, &mut entropy);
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
    fn a_bursts_requests_span_what_it_lasts_with_no_quiet_second_between_them() {
        let mut entropy = Seeded(1);
        for lasts in [0, 1, 100, 900, 1425, 3120] {
            for n in [1, 2, 4, 7, 12] {
                let times = Sender::times(5000, lasts, n, &mut entropy);
                assert_eq!(times.len(), n);
                assert_eq!(times[0], 5000);
                assert!(times.windows(2).all(|w| w[0] <= w[1]), "{times:?}");
                if n > 1 {
                    assert_eq!(times[n - 1], 5000 + lasts, "{times:?}");
                }
            }
        }
        // A page as the profile draws it: cut where the wire is quiet for a
        // second, as a recording is, it does not come out in pieces.
        for seed in 0..200 {
            let (sender, _) = session(seed);
            let mut times = vec![0];
            times.extend(sender.plan.iter().map(|shot| shot.at));
            assert!(
                times.windows(2).all(|w| w[1] - w[0] <= 900),
                "seed {seed}: {times:?}"
            );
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
    fn a_tap_opens_a_page_within_the_deadline_whenever_it_comes() {
        for seed in 0..300 {
            let mut entropy = Seeded(seed);
            let (mut sender, _) = Sender::new(Profile::built_in(), BODY, 0, &mut entropy);
            // At a moment of its own in the first ten minutes.
            let mut pick = [0u8; 8];
            entropy.fill(&mut pick).unwrap();
            let at = i64::try_from(u64::from_le_bytes(pick) % 600_000).unwrap();
            run(&mut sender, &mut entropy, 0, at);
            sender.tap(at, &mut entropy);
            assert_eq!(sender.asked, Some(Burst::Open));
            let left = sender.wake();
            assert!(
                (at..=at + 3000).contains(&left),
                "seed {seed}: tapped at {at}, the next request leaves at {left}"
            );
            // The burst under way ends, and the page opens: within the
            // deadline, or as soon as that burst is over.
            let over = sender.plan.back().map_or(at, |last| last.at);
            assert!(
                sender.next_at <= (at + 3000).max(over),
                "seed {seed}: tapped at {at}, the page opens at {}",
                sender.next_at
            );
            let opens = sender.next_at;
            let shots = run(&mut sender, &mut entropy, at, opens + 3120);
            let up: usize = shots.iter().map(|s| s.up).sum();
            assert!(up >= 100_000, "seed {seed}: a page's requests, {up} bytes");
        }
    }

    #[test]
    fn a_tap_while_a_request_is_near_changes_no_moment() {
        let (mut sender, mut entropy) = session(7);
        let (near, next) = (sender.wake(), sender.next_at);
        assert!(near <= 3000, "the page is still loading");
        sender.tap(0, &mut entropy);
        assert_eq!(sender.wake(), near);
        // The page it asks for opens when this one is over, not after the
        // pause that was drawn.
        let over = sender.plan.back().unwrap().at;
        assert!(sender.next_at <= next);
        assert!(sender.next_at <= over.max(3000), "{}", sender.next_at);
    }

    #[test]
    fn a_far_request_of_the_burst_under_way_is_brought_inside_the_deadline() {
        for tap in [true, false] {
            let (mut sender, mut entropy) = session(7);
            if let Some(shot) = sender.plan.front_mut() {
                shot.at = 9000;
            }
            if tap {
                sender.tap(0, &mut entropy);
            } else {
                sender.retry(0, &mut entropy);
            }
            assert!((0..=3000).contains(&sender.wake()));
        }
    }

    #[test]
    fn a_lost_request_brings_the_next_one_near_and_asks_for_no_page() {
        let (mut sender, mut entropy) = session(4);
        let now = idle(&mut sender, &mut entropy, 300_000);
        // One that is near already stays where it is.
        sender.next_at = now + 2000;
        sender.retry(now, &mut entropy);
        assert_eq!((sender.wake(), sender.asked), (now + 2000, None));
        sender.next_at = now + 20_000;
        sender.retry(now, &mut entropy);
        assert!((now..=now + 3000).contains(&sender.wake()));
        assert_eq!(sender.asked, None);
        assert!(!sender.is_there(now), "nobody came back");
    }

    #[test]
    fn the_requests_of_a_session_do_not_depend_on_what_the_person_wrote() {
        // The same person at the same moments, who wrote nothing, a word, or
        // a first message with its keys: every request is the same.
        let taps = |bytes: usize| -> Vec<Write> {
            [20_000, 47_000, 51_500, 140_000, 400_000]
                .into_iter()
                .map(|at| Write {
                    at,
                    bytes,
                    urgent: true,
                })
                .collect()
        };
        for seed in 0..50 {
            let nothing = simulate(None, seed, 500_000, &taps(0));
            for bytes in [1, 700, 22_086, 60_000] {
                assert_eq!(
                    simulate(None, seed, 500_000, &taps(bytes)),
                    nothing,
                    "seed {seed}, {bytes} bytes"
                );
            }
        }
    }

    #[test]
    fn what_the_app_writes_on_its_own_changes_no_request() {
        // A receipt, an acknowledgement, an answer to something that came:
        // small or large, the session is the one of somebody who is silent.
        for seed in 0..50 {
            let quiet = silent(seed, 400_000);
            for bytes in [200, 22_086, 600_000] {
                let wrote: Vec<Write> = [30_000, 300_000]
                    .into_iter()
                    .map(|at| Write {
                        at,
                        bytes,
                        urgent: false,
                    })
                    .collect();
                assert_eq!(simulate(None, seed, 400_000, &wrote), quiet, "seed {seed}");
            }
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
    fn something_the_person_does_brings_a_page_and_the_scrolls_back() {
        let (mut sender, mut entropy) = session(3);
        run(&mut sender, &mut entropy, 0, 300_000);
        assert!(!sender.is_there(300_000));
        sender.tap(300_000, &mut entropy);
        assert!(sender.is_there(300_000));
        let shots = run(&mut sender, &mut entropy, 300_000, 320_000);
        let (up, down) = shots.iter().fold((0u64, 0u64), |(up, down), s| {
            (up + u64::try_from(s.up).unwrap(), down + u64::from(s.down))
        });
        assert!(up > 100_000, "a page: {up}");
        assert!(down > 600_000, "and scrolls after it: {down}");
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
    fn what_the_person_wrote_and_a_burst_could_not_carry_goes_in_a_post_that_follows() {
        let (mut sender, mut entropy) = session(11);
        let now = idle(&mut sender, &mut entropy, 200_000);
        let before = sender.wake();
        sender.more_up(now, &mut entropy);
        let soon = sender.wake();
        assert!(
            (now + 150..=now + 900).contains(&soon),
            "{before} then {soon}"
        );
        assert_eq!(sender.asked, Some(Burst::Post));
        // Asked twice, the moment and the kind stay.
        sender.more_up(now + 100, &mut entropy);
        sender.more_down(now + 100, &mut entropy);
        assert_eq!((sender.wake(), sender.asked), (soon, Some(Burst::Post)));
        let shots = run(&mut sender, &mut entropy, soon, soon + 3120);
        let up: usize = shots.iter().map(|s| s.up).sum();
        assert!(up >= 100_000, "room for an upload: {up}");
    }

    #[test]
    fn a_burst_that_came_back_full_is_followed_by_a_scroll_only_while_the_person_is_there() {
        let (mut sender, mut entropy) = session(11);
        // Long after the person left: fetches go on as they were.
        let now = idle(&mut sender, &mut entropy, 200_000);
        let (next, asked) = (sender.next_at, sender.asked);
        sender.more_down(now, &mut entropy);
        assert_eq!((sender.next_at, sender.asked), (next, asked));
        // Back in the app: the scroll follows at once.
        sender.act(now, &mut entropy);
        sender.more_down(now, &mut entropy);
        assert_eq!(sender.asked, Some(Burst::Scroll));
        let soon = sender.wake();
        assert!((now + 150..=now + 900).contains(&soon), "{soon}");
        let shots = run(&mut sender, &mut entropy, soon, soon + 900);
        let down: u64 = shots.iter().map(|s| u64::from(s.down)).sum();
        assert!(down > 300_000, "{down}");
    }

    #[test]
    fn a_burst_under_way_is_not_followed_before_it_is_over() {
        let (mut sender, mut entropy) = session(11);
        assert!(!sender.between_bursts());
        let (next, asked) = (sender.next_at, sender.asked);
        sender.more_up(0, &mut entropy);
        sender.more_down(0, &mut entropy);
        assert_eq!((sender.next_at, sender.asked), (next, asked));
    }

    #[test]
    fn a_page_asked_for_by_a_tap_is_not_turned_into_something_else() {
        let (mut sender, mut entropy) = session(5);
        let now = idle(&mut sender, &mut entropy, 200_000);
        sender.tap(now, &mut entropy);
        let opens = sender.wake();
        sender.more_up(now, &mut entropy);
        sender.more_down(now, &mut entropy);
        assert_eq!((sender.asked, sender.wake()), (Some(Burst::Open), opens));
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
    fn on_paper_what_a_page_cannot_carry_gets_posts_until_it_has_left() {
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
        // The same tap with a message a page carries asks for no post.
        let word = simulate(
            None,
            8,
            400_000,
            &[Write {
                at: 300_000,
                bytes: 22_086,
                urgent: true,
            }],
        );
        assert!(up(&word) < up(&wrote) / 2, "{}", up(&word));
    }

    #[test]
    fn without_entropy_the_rule_still_sends_at_the_profiles_middle() {
        let (mut sender, opening) = Sender::new(Profile::built_in(), BODY, 0, &mut Broken);
        assert!(opening.up >= OPENING_BYTES);
        assert_eq!((sender.pace, sender.weight), (105, 103));
        sender.tap(500_000, &mut Broken);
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
