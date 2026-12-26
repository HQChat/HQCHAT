//! Moments drawn at random, so that what the engine does unasked does not
//! recur on a clock that someone watching the network could read.

use hqchat_protocol::Entropy;

/// A value drawn uniformly from `min..=max`. Without entropy, or when the
/// range is empty, it is `min`: early, never late.
pub(crate) fn between(min: i64, max: i64, entropy: &mut impl Entropy) -> i64 {
    let Some(span) = max
        .checked_sub(min)
        .and_then(|d| u64::try_from(d).ok())
        .and_then(|d| d.checked_add(1))
    else {
        return min;
    };
    let mut raw = [0u8; 8];
    if entropy.fill(&mut raw).is_err() {
        return min;
    }
    // The modulo favours low values by less than span / 2^64: nothing, for
    // spans counted in minutes.
    let offset = u64::from_le_bytes(raw).checked_rem(span).unwrap_or(0);
    i64::try_from(offset).map_or(min, |o| min.saturating_add(o))
}

#[cfg(test)]
mod tests {
    use hqchat_protocol::{Entropy, Error, OsEntropy};

    use super::between;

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

    #[test]
    fn both_ends_of_the_range_can_be_drawn_and_nothing_outside_it() {
        assert_eq!(between(10, 20, &mut Fixed(0)), 10);
        assert_eq!(between(10, 20, &mut Fixed(10)), 20);
        assert_eq!(between(10, 20, &mut Fixed(11)), 10, "past the end wraps");
        // 2^64 - 1 leaves 4 when divided by the 11 values of the range.
        assert_eq!(between(10, 20, &mut Fixed(u64::MAX)), 14);
    }

    #[test]
    fn the_os_generator_spreads_draws_over_the_range() {
        let draws: Vec<i64> = (0..200)
            .map(|_| between(900_000, 1_800_000, &mut OsEntropy))
            .collect();
        assert!(draws.iter().all(|d| (900_000..=1_800_000).contains(d)));
        let (low, high) = (draws.iter().min().unwrap(), draws.iter().max().unwrap());
        assert!(high - low > 450_000, "200 draws cover more than half of it");
    }

    #[test]
    fn without_entropy_or_without_a_range_it_is_the_minimum() {
        assert_eq!(between(10, 20, &mut Broken), 10);
        assert_eq!(between(10, 10, &mut Fixed(7)), 10);
        assert_eq!(between(20, 10, &mut Fixed(7)), 20, "an inverted range");
        assert_eq!(
            between(i64::MIN, i64::MAX, &mut Fixed(7)),
            i64::MIN,
            "too wide to count"
        );
    }
}
