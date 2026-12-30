//! What hide mode imitates, as numbers: for each kind of burst a media app
//! makes, how many requests it is, how many bytes go each way and how long
//! it lasts; and the pauses between bursts. Each number is a distribution,
//! given as its values at nine evenly spaced quantiles, and the sending rule
//! (`hide_sender.rs`) draws from them.
//!
//! The profile is fitted from recordings of the app that is imitated
//! (`services/server/test/shape/profile.ts`). The one built in is
//! `profiles/feed-site.json`; a server may serve another with its transport
//! description, so the behaviour can be retuned without a release.
//!
//! Whatever a server says, every value is held to this build's own bounds:
//! a wrong profile changes what hide mode looks like, never how much a
//! phone can be made to send.

use hqchat_protocol::Entropy;
use serde_json::Value;

/// Values per distribution: quantiles 0, 1/8, … 1, lowest first.
pub(crate) const POINTS: usize = 9;
/// The stretches between two neighbouring values.
const STRETCHES: u64 = 8;
/// The places a draw can fall inside a stretch.
const STEPS: u64 = 1024;

/// The deadline within which a message leaves, in milliseconds.
const DEADLINE_MS: (u32, u32) = (500, 10_000);
/// Requests in one burst.
pub(crate) const REQUESTS: (u32, u32) = (1, 12);
/// Bytes a burst sends, all its requests together.
const UP_BYTES: (u32, u32) = (1024, 4 * 1024 * 1024);
/// Bytes a burst asks for, all its answers together.
const DOWN_BYTES: (u32, u32) = (1024, 16 * 1024 * 1024);
/// How long a burst's requests are spread over, in milliseconds.
const LASTS_MS: (u32, u32) = (0, 10_000);
/// Between two bursts of a person who is there.
const PAUSE_MS: (u32, u32) = (500, 120_000);
/// Between two fetches of an app nobody touches: under a minute, so the
/// link never looks dead to either end.
const REST_MS: (u32, u32) = (3_000, 60_000);
/// Before the burst that carries what the last one could not.
const MORE_MS: (u32, u32) = (50, 5_000);
/// How long a person stays after the last thing they did.
const DWELL_MS: (u32, u32) = (5_000, 600_000);
/// How far one session's pace and weight stray from the profile, per cent.
const STYLE_PER_CENT: (u32, u32) = (50, 200);

/// A distribution: its values at evenly spaced quantiles, never falling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Dist([u32; POINTS]);

impl Dist {
    pub(crate) const fn of(points: [u32; POINTS]) -> Self {
        Self(points)
    }

    /// The same distribution inside `bounds`, and never falling.
    fn held(self, bounds: (u32, u32)) -> Self {
        let mut floor = bounds.0;
        Self(self.0.map(|p| {
            floor = p.max(floor).min(bounds.1.max(bounds.0));
            floor
        }))
    }

    fn parse(v: Option<&Value>) -> Option<Self> {
        let list = v?.as_array().filter(|l| l.len() == POINTS)?;
        let mut points = [0u32; POINTS];
        for (slot, value) in points.iter_mut().zip(list) {
            *slot = u32::try_from(value.as_u64()?).unwrap_or(u32::MAX);
        }
        Some(Self(points))
    }

    /// The value in the middle.
    pub(crate) fn middle(&self) -> u32 {
        self.0.get(STEPS_TO_MIDDLE).copied().unwrap_or(0)
    }

    /// The highest value.
    #[cfg(test)]
    pub(crate) fn highest(&self) -> u32 {
        self.0.last().copied().unwrap_or(0)
    }

    /// A value drawn from the distribution: a stretch between two of its
    /// values, then a place inside it. Without entropy it is the middle.
    pub(crate) fn draw(&self, entropy: &mut impl Entropy) -> u32 {
        let mut raw = [0u8; 8];
        if entropy.fill(&mut raw).is_err() {
            return self.middle();
        }
        let r = u64::from_le_bytes(raw);
        let stretch = r
            .checked_rem(STRETCHES)
            .and_then(|s| usize::try_from(s).ok())
            .unwrap_or(0);
        let place = r
            .checked_div(STRETCHES)
            .and_then(|rest| rest.checked_rem(STEPS.saturating_add(1)))
            .unwrap_or(0);
        let (Some(low), Some(high)) = (self.0.get(stretch), self.0.get(stretch.saturating_add(1)))
        else {
            return self.middle();
        };
        let rise = u64::from(high.saturating_sub(*low))
            .saturating_mul(place)
            .checked_div(STEPS)
            .unwrap_or(0);
        low.saturating_add(u32::try_from(rise).unwrap_or(u32::MAX))
    }
}

/// Where the middle value sits.
const STEPS_TO_MIDDLE: usize = 4;
const _: () = assert!(POINTS == 2 * STEPS_TO_MIDDLE + 1);

/// One kind of burst.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Kind {
    /// How many requests it is.
    pub requests: Dist,
    /// Bytes sent, all requests together.
    pub up: Dist,
    /// Bytes asked for, all answers together.
    pub down: Dist,
    /// Milliseconds from its first request to its last.
    pub lasts: Dist,
}

impl Kind {
    fn parse(v: Option<&Value>) -> Option<Self> {
        let k = v?;
        Some(Self {
            requests: Dist::parse(k.get("requests"))?,
            up: Dist::parse(k.get("up"))?,
            down: Dist::parse(k.get("down"))?,
            lasts: Dist::parse(k.get("lasts"))?,
        })
    }

    fn held(self) -> Self {
        Self {
            requests: self.requests.held(REQUESTS),
            up: self.up.held(UP_BYTES),
            down: self.down.held(DOWN_BYTES),
            lasts: self.lasts.held(LASTS_MS),
        }
    }
}

/// The behaviour hide mode imitates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Profile {
    /// A message leaves within this many milliseconds of being written.
    pub deadline_ms: u32,
    /// Opening the app: the first burst of a session.
    pub open: Kind,
    /// A person scrolling.
    pub scroll: Kind,
    /// An app nobody touches, fetching behind the person's back.
    pub fetch: Kind,
    /// A person posting: the burst with room for a large upload.
    pub post: Kind,
    /// Milliseconds between two bursts of a person who is there.
    pub pause: Dist,
    /// Milliseconds between two fetches of an app nobody touches.
    pub rest: Dist,
    /// Milliseconds before the burst that carries what the last could not.
    pub more: Dist,
    /// Milliseconds a person stays after the last thing they did.
    pub dwell: Dist,
    /// Per cent: how fast one session's person is.
    pub pace: Dist,
    /// Per cent: how heavy one session's feed is.
    pub weight: Dist,
}

impl Profile {
    /// The profile of `profiles/feed-site.json`; a test keeps the two equal.
    pub(crate) fn built_in() -> Self {
        let page = Kind {
            requests: Dist::of([3, 4, 4, 4, 4, 5, 5, 5, 6]),
            up: Dist::of([
                135_654, 154_770, 173_128, 190_347, 215_639, 239_291, 248_318, 273_230, 308_732,
            ]),
            down: Dist::of([
                323_910, 401_708, 451_972, 460_936, 532_138, 606_423, 630_801, 712_614, 832_718,
            ]),
            lasts: Dist::of([630, 799, 968, 1136, 1425, 1770, 2220, 2670, 3120]),
        };
        Self {
            deadline_ms: 3000,
            open: page,
            scroll: Kind {
                requests: Dist::of([4, 4, 5, 5, 5, 6, 7, 9, 10]),
                up: Dist::of([
                    5428, 7323, 8394, 9342, 10_870, 16_093, 20_580, 23_334, 23_359,
                ]),
                down: Dist::of([
                    438_733, 522_340, 591_420, 671_063, 786_358, 790_395, 1_085_946, 1_451_251,
                    1_664_551,
                ]),
                lasts: Dist::of([100, 100, 100, 100, 100, 175, 500, 825, 900]),
            },
            fetch: Kind {
                requests: Dist::of([2, 2, 2, 2, 2, 2, 2, 2, 2]),
                up: Dist::of([1635, 1810, 1986, 2161, 2336, 2511, 2686, 2862, 3037]),
                down: Dist::of([
                    7689, 8513, 9336, 10_160, 10_984, 11_808, 12_632, 13_455, 14_279,
                ]),
                lasts: Dist::of([210, 233, 255, 278, 300, 323, 345, 368, 390]),
            },
            post: page,
            pause: Dist::of([1300, 3400, 4500, 5000, 6500, 6800, 8900, 9500, 16_000]),
            rest: Dist::of([
                8000, 10_125, 12_250, 14_375, 16_500, 18_625, 20_750, 22_875, 25_000,
            ]),
            more: Dist::of([150, 244, 338, 431, 525, 619, 713, 806, 900]),
            dwell: Dist::of([
                20_000, 28_750, 37_500, 46_250, 55_000, 63_750, 72_500, 81_250, 90_000,
            ]),
            pace: Dist::of([70, 79, 88, 96, 105, 114, 123, 131, 140]),
            weight: Dist::of([75, 82, 89, 96, 103, 109, 116, 123, 130]),
        }
        .held()
    }

    /// A served profile, held to this build's bounds. `None` when it is not
    /// a whole profile of the version this build reads: the built-in one is
    /// used then.
    pub(crate) fn parse(v: &Value) -> Option<Self> {
        if v.get("v").and_then(Value::as_u64) != Some(1) {
            return None;
        }
        let deadline = v.get("deadline").and_then(Value::as_u64)?;
        Some(
            Self {
                deadline_ms: u32::try_from(deadline).unwrap_or(u32::MAX),
                open: Kind::parse(v.get("open"))?,
                scroll: Kind::parse(v.get("scroll"))?,
                fetch: Kind::parse(v.get("fetch"))?,
                post: Kind::parse(v.get("post"))?,
                pause: Dist::parse(v.get("pause"))?,
                rest: Dist::parse(v.get("rest"))?,
                more: Dist::parse(v.get("more"))?,
                dwell: Dist::parse(v.get("dwell"))?,
                pace: Dist::parse(v.get("pace"))?,
                weight: Dist::parse(v.get("weight"))?,
            }
            .held(),
        )
    }

    fn held(self) -> Self {
        Self {
            deadline_ms: self.deadline_ms.clamp(DEADLINE_MS.0, DEADLINE_MS.1),
            open: self.open.held(),
            scroll: self.scroll.held(),
            fetch: self.fetch.held(),
            post: self.post.held(),
            pause: self.pause.held(PAUSE_MS),
            rest: self.rest.held(REST_MS),
            more: self.more.held(MORE_MS),
            dwell: self.dwell.held(DWELL_MS),
            pace: self.pace.held(STYLE_PER_CENT),
            weight: self.weight.held(STYLE_PER_CENT),
        }
    }
}

#[cfg(test)]
mod tests {
    use hqchat_protocol::{Entropy, Error};
    use serde_json::{Value, json};

    use super::{Dist, POINTS, Profile};

    /// Hands out one chosen number.
    struct Fixed(u64);

    impl Entropy for Fixed {
        fn fill(&mut self, buf: &mut [u8]) -> Result<(), Error> {
            buf.copy_from_slice(&self.0.to_le_bytes());
            Ok(())
        }
    }

    struct Broken;

    impl Entropy for Broken {
        fn fill(&mut self, _buf: &mut [u8]) -> Result<(), Error> {
            Err(Error::Entropy)
        }
    }

    fn kept() -> Value {
        serde_json::from_str(include_str!("../profiles/feed-site.json")).unwrap()
    }

    #[test]
    fn the_built_in_profile_is_the_one_kept_beside_the_code() {
        assert_eq!(Profile::parse(&kept()), Some(Profile::built_in()));
    }

    #[test]
    fn a_draw_falls_between_two_neighbouring_values() {
        let d = Dist::of([0, 100, 200, 300, 400, 500, 600, 700, 800]);
        // The number picks the stretch (its remainder by 8), then the place.
        assert_eq!(d.draw(&mut Fixed(0)), 0);
        assert_eq!(d.draw(&mut Fixed(7)), 700);
        assert_eq!(
            d.draw(&mut Fixed(7 + 8 * 1024)),
            800,
            "the top of the last stretch"
        );
        assert_eq!(
            d.draw(&mut Fixed(3 + 8 * 512)),
            350,
            "half-way up the fourth"
        );
        assert_eq!(d.middle(), 400);
        assert_eq!(d.highest(), 800);
    }

    #[test]
    fn without_entropy_a_draw_is_the_middle() {
        let d = Dist::of([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert_eq!(d.draw(&mut Broken), 5);
    }

    #[test]
    fn every_value_is_held_to_this_builds_bounds() {
        let mut wild = kept();
        let flood = Value::from(vec![u64::MAX; POINTS]);
        let nothing = Value::from(vec![0u64; POINTS]);
        wild["deadline"] = json!(0);
        wild["scroll"]["requests"] = flood.clone();
        wild["scroll"]["up"] = flood.clone();
        wild["scroll"]["down"] = flood.clone();
        wild["scroll"]["lasts"] = flood.clone();
        wild["fetch"]["requests"] = nothing.clone();
        wild["fetch"]["up"] = nothing.clone();
        wild["fetch"]["down"] = nothing.clone();
        wild["pause"] = nothing.clone();
        wild["rest"] = flood.clone();
        wild["more"] = nothing.clone();
        wild["dwell"] = flood.clone();
        wild["pace"] = nothing;
        wild["weight"] = flood;
        let p = Profile::parse(&wild).unwrap();
        assert_eq!(p.deadline_ms, 500);
        assert_eq!(p.scroll.requests.highest(), 12);
        assert_eq!(p.scroll.up.highest(), 4 * 1024 * 1024);
        assert_eq!(p.scroll.down.highest(), 16 * 1024 * 1024);
        assert_eq!(p.scroll.lasts.highest(), 10_000);
        assert_eq!(p.fetch.requests.middle(), 1);
        assert_eq!(p.fetch.up.middle(), 1024);
        assert_eq!(p.fetch.down.middle(), 1024);
        assert_eq!(p.pause.middle(), 500);
        assert_eq!(p.rest.middle(), 60_000);
        assert_eq!(p.more.middle(), 50);
        assert_eq!(p.dwell.middle(), 600_000);
        assert_eq!(p.pace.middle(), 50);
        assert_eq!(p.weight.middle(), 200);
        let mut slow = kept();
        slow["deadline"] = json!(u64::MAX);
        assert_eq!(Profile::parse(&slow).unwrap().deadline_ms, 10_000);
    }

    #[test]
    fn values_that_fall_are_raised_to_the_one_before() {
        let mut odd = kept();
        odd["pause"] = json!([9000, 1000, 8000, 2000, 7000, 3000, 6000, 4000, 5000]);
        let p = Profile::parse(&odd).unwrap();
        assert_eq!(p.pause, Dist::of([9000; POINTS]));
    }

    #[test]
    fn what_is_not_a_whole_profile_of_this_version_is_not_read() {
        for field in [
            "deadline", "open", "scroll", "fetch", "post", "pause", "rest", "more", "dwell",
            "pace", "weight",
        ] {
            let mut cut = kept();
            cut.as_object_mut().unwrap().remove(field);
            assert_eq!(Profile::parse(&cut), None, "without {field}");
        }
        for part in ["requests", "up", "down", "lasts"] {
            let mut cut = kept();
            cut["scroll"].as_object_mut().unwrap().remove(part);
            assert_eq!(Profile::parse(&cut), None, "a scroll without {part}");
        }
        let mut later = kept();
        later["v"] = json!(2);
        assert_eq!(Profile::parse(&later), None);
        let mut short = kept();
        short["pause"] = json!([1, 2, 3]);
        assert_eq!(Profile::parse(&short), None);
        let mut words = kept();
        words["pause"] = Value::from(vec!["a"; POINTS]);
        assert_eq!(Profile::parse(&words), None);
        assert_eq!(Profile::parse(&json!("profile")), None);
    }
}
