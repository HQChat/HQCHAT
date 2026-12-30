//! What a gateway takes out of a hide session's stream: the client's own
//! presence, which it holds back, and the packets that carry files, which
//! are for the gateway itself (docs/architecture/hide-transport.md,
//! "Presence" and "Files").
//!
//! A friend is told at once when presence is published, so a friend's
//! network shows a small frame a moment after the hide client's request
//! left. The gateway therefore keeps a presence publish for a time it draws
//! and lets everything else through as it came. This module is the part
//! that reads the stream: it takes the bytes a session's requests brought,
//! in order, and sorts them into what goes to the broker now, the presence
//! publish to keep, and the file packets ([`crate::hide_files`]).
//!
//! It is a filter, not a decoder. Bytes that are not a small QoS 0 publish
//! on a presence topic or under `$hide/` pass unread and unbuffered, a
//! stream that is not MQTT included: the broker is the one that judges it.
//! That holds for a file packet larger than any the client makes, too: a
//! broker lets no client publish under `$`.

/// The largest presence publish kept. A larger one passes as it came: the
/// client's own is under a hundred bytes.
pub const HELD_MOST: usize = 512;

use crate::hide_files::{PACKET_MOST, PREFIX};

/// The longest topic read. A presence topic is 75 bytes.
const TOPIC_MOST: usize = 128;

/// The type of a PUBLISH, in the high half of a packet's first byte.
const PUBLISH: u8 = 3;
/// The QoS bits of a PUBLISH's first byte.
const QOS_BITS: u8 = 0x06;

/// What one run of stream bytes sorts into.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Sorted {
    /// For the broker, now.
    pub now: Vec<u8>,
    /// The last presence publish that ended in these bytes, whole: the one
    /// to keep, in place of any kept before it. Presence is retained state,
    /// so only the last word counts.
    pub presence: Option<Vec<u8>>,
    /// The file packets that ended in these bytes, whole and in order: for
    /// the gateway, never for the broker.
    pub aside: Vec<Vec<u8>>,
}

/// What a packet taken out of the stream is.
#[derive(Clone, Copy)]
enum Kept {
    Presence,
    File,
}

enum State {
    /// Reading a packet's first bytes, until it is known what it is.
    Head(Vec<u8>),
    /// The rest of a packet that passes.
    Pass(usize),
    /// A packet taken out, and how much of it is still to come.
    Hold(Vec<u8>, usize, Kept),
    /// A stream whose packet lengths cannot be read: all of it passes.
    Lost,
}

enum Verdict {
    More,
    Pass(usize),
    Hold(usize, Kept),
    Lost,
}

/// Sorts a session's stream. One per session, fed every byte in order.
pub struct PresenceSplit {
    state: State,
}

impl Default for PresenceSplit {
    fn default() -> Self {
        Self::new()
    }
}

/// `u/{id}/presence`, with an id that is one topic level.
fn is_presence(topic: &[u8]) -> bool {
    topic
        .strip_prefix(b"u/")
        .and_then(|rest| rest.strip_suffix(b"/presence"))
        .is_some_and(|id| !id.is_empty() && !id.contains(&b'/'))
}

/// A packet's remaining length and the bytes its fixed header takes, once
/// enough of `head` is there. `Err` for a length no packet has.
pub(crate) fn remaining(head: &[u8]) -> Result<Option<(usize, usize)>, ()> {
    let mut value = 0usize;
    for (n, byte) in head.iter().skip(1).take(4).enumerate() {
        let shift = u32::try_from(n.saturating_mul(7)).map_err(|_| ())?;
        value |= usize::from(byte & 0x7f).checked_shl(shift).ok_or(())?;
        if byte & 0x80 == 0 {
            return Ok(Some((value, n.saturating_add(2))));
        }
    }
    if head.len() >= 5 { Err(()) } else { Ok(None) }
}

/// What the packet that starts with `head` is, once enough of it is there.
fn judge(head: &[u8]) -> Verdict {
    let Some(first) = head.first() else {
        return Verdict::More;
    };
    let (length, header) = match remaining(head) {
        Ok(Some(found)) => found,
        Ok(None) => return Verdict::More,
        Err(()) => return Verdict::Lost,
    };
    // How much of the packet follows what is in `head`.
    let after = |read: usize| header.saturating_add(length).saturating_sub(read);
    let whole = header.saturating_add(length);
    if first >> 4 != PUBLISH || first & QOS_BITS != 0 || whole > PACKET_MOST || length < 2 {
        return Verdict::Pass(after(head.len()));
    }
    let Some(size) = head.get(header..header.saturating_add(2)) else {
        return Verdict::More;
    };
    let topic_len = size.iter().fold(0usize, |n, b| (n << 8) | usize::from(*b));
    if topic_len > TOPIC_MOST || topic_len.saturating_add(2) > length {
        return Verdict::Pass(after(head.len()));
    }
    let starts = header.saturating_add(2);
    let Some(topic) = head.get(starts..starts.saturating_add(topic_len)) else {
        return Verdict::More;
    };
    if is_presence(topic) && whole <= HELD_MOST {
        Verdict::Hold(after(head.len()), Kept::Presence)
    } else if topic.starts_with(PREFIX.as_bytes()) {
        Verdict::Hold(after(head.len()), Kept::File)
    } else {
        Verdict::Pass(after(head.len()))
    }
}

impl PresenceSplit {
    /// A stream at its first byte.
    pub fn new() -> Self {
        Self {
            state: State::Head(Vec::new()),
        }
    }

    /// Sorts the stream's next bytes.
    pub fn push(&mut self, bytes: &[u8]) -> Sorted {
        let mut sorted = Sorted::default();
        let mut rest = bytes;
        while let Some((byte, tail)) = rest.split_first() {
            match &mut self.state {
                State::Lost => {
                    sorted.now.extend_from_slice(rest);
                    break;
                }
                State::Pass(left) => {
                    let (through, tail) = rest.split_at((*left).min(rest.len()));
                    sorted.now.extend_from_slice(through);
                    *left = left.saturating_sub(through.len());
                    rest = tail;
                }
                State::Hold(kept, left, _) => {
                    let (more, tail) = rest.split_at((*left).min(rest.len()));
                    kept.extend_from_slice(more);
                    *left = left.saturating_sub(more.len());
                    rest = tail;
                }
                State::Head(head) => {
                    head.push(*byte);
                    rest = tail;
                    match judge(head) {
                        Verdict::More => {}
                        Verdict::Pass(left) => {
                            sorted.now.append(head);
                            self.state = State::Pass(left);
                        }
                        Verdict::Hold(left, what) => {
                            self.state = State::Hold(std::mem::take(head), left, what);
                        }
                        Verdict::Lost => {
                            sorted.now.append(head);
                            self.state = State::Lost;
                        }
                    }
                }
            }
            // A packet that ended: the next byte starts another.
            match &mut self.state {
                State::Pass(0) => self.state = State::Head(Vec::new()),
                State::Hold(kept, 0, what) => {
                    let whole = std::mem::take(kept);
                    match what {
                        Kept::Presence => sorted.presence = Some(whole),
                        Kept::File => sorted.aside.push(whole),
                    }
                    self.state = State::Head(Vec::new());
                }
                _ => {}
            }
        }
        sorted
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::as_conversions,
    clippy::cast_possible_truncation
)]
mod tests {
    use super::*;
    use crate::mqtt::{self, Packet, QoS};

    const ME: &str = "5dee4dd60ff8d0ba9900fe91e90e0dcf65f0570d42c431f727d0300dd70dc431";

    fn publish(topic: &str, payload: &[u8], qos: QoS, retain: bool) -> Vec<u8> {
        mqtt::encode(&Packet::Publish {
            dup: false,
            qos,
            retain,
            topic: topic.to_string(),
            packet_id: (qos == QoS::AtLeastOnce).then_some(7),
            payload: payload.to_vec(),
        })
        .unwrap()
    }

    fn presence(word: &[u8]) -> Vec<u8> {
        publish(&format!("u/{ME}/presence"), word, QoS::AtMostOnce, true)
    }

    fn ping() -> Vec<u8> {
        mqtt::encode(&Packet::Pingreq).unwrap()
    }

    /// Feeds `stream` in runs of `size` bytes: what passed, and each
    /// presence publish kept, in order.
    fn fed(stream: &[u8], size: usize) -> (Vec<u8>, Vec<Vec<u8>>) {
        let mut split = PresenceSplit::default();
        let (mut now, mut kept) = (Vec::new(), Vec::new());
        for run in stream.chunks(size) {
            let sorted = split.push(run);
            now.extend(sorted.now);
            kept.extend(sorted.presence);
        }
        (now, kept)
    }

    #[test]
    fn a_presence_publish_is_kept_whole_and_the_rest_passes_however_the_bytes_arrive() {
        let message = publish("cv/abc/1", &[9u8; 300], QoS::AtLeastOnce, false);
        let large = publish("cv/abc/0", &[3u8; 70_000], QoS::AtLeastOnce, false);
        let online = presence(b"{\"online\":true}");
        let offline = presence(b"{\"online\":false}");
        let stream = [
            ping(),
            message.clone(),
            online.clone(),
            large.clone(),
            ping(),
            offline.clone(),
            message.clone(),
        ]
        .concat();
        let passes = [ping(), message.clone(), large, ping(), message].concat();
        for size in [1, 2, 3, 5, 7, 64, 1000] {
            let (now, kept) = fed(&stream, size);
            assert_eq!(now, passes, "in runs of {size}");
            assert_eq!(kept, [online.clone(), offline.clone()], "in runs of {size}");
        }
        // All at once, the last word is the one given.
        let (now, kept) = fed(&stream, stream.len());
        assert_eq!(now, passes);
        assert_eq!(kept, [offline]);
    }

    #[test]
    fn of_two_that_end_in_the_same_bytes_the_last_is_the_one_to_keep() {
        let (online, offline) = (presence(b"1"), presence(b"0"));
        let mut split = PresenceSplit::new();
        let sorted = split.push(&[online, ping(), offline.clone()].concat());
        assert_eq!(sorted.now, ping());
        assert_eq!(sorted.presence, Some(offline));
        // An empty payload, which clears what the broker retains, is kept too.
        let cleared = presence(b"");
        assert_eq!(split.push(&cleared).presence, Some(cleared));
        assert_eq!(split.push(&[]), Sorted::default());
    }

    #[test]
    fn what_is_not_a_small_plain_presence_publish_passes() {
        let topic = format!("u/{ME}/presence");
        let through = [
            // Acknowledged: keeping it would keep its acknowledgement.
            publish(&topic, b"1", QoS::AtLeastOnce, true),
            // Larger than any presence.
            publish(&topic, &[1u8; HELD_MOST], QoS::AtMostOnce, true),
            // Other topics, near and far.
            publish(&format!("u/{ME}/graph"), b"1", QoS::AtMostOnce, false),
            publish(&format!("u/{ME}/x/presence"), b"1", QoS::AtMostOnce, false),
            publish("u//presence", b"1", QoS::AtMostOnce, false),
            publish(&format!("x/{ME}/presence"), b"1", QoS::AtMostOnce, false),
            publish(&format!("u/{ME}/presence/"), b"1", QoS::AtMostOnce, false),
            publish(
                &format!("u/{}/presence", "a".repeat(200)),
                b"1",
                QoS::AtMostOnce,
                false,
            ),
            publish("a", b"", QoS::AtMostOnce, false),
            mqtt::encode(&Packet::Subscribe {
                packet_id: 2,
                filters: vec![(topic.clone(), QoS::AtLeastOnce)],
            })
            .unwrap(),
        ];
        for packet in through {
            for size in [1, 4, packet.len()] {
                let (now, kept) = fed(&packet, size);
                assert_eq!(now, packet);
                assert!(kept.is_empty());
            }
        }
    }

    #[test]
    fn file_packets_are_taken_aside_in_order_and_never_reach_the_broker() {
        let head = publish("$hide/put/1/head", b"{}", QoS::AtMostOnce, false);
        let data = publish("$hide/put/1/data", &[7; 30_000], QoS::AtMostOnce, false);
        let stream = [ping(), head.clone(), presence(b"1"), data.clone(), ping()].concat();
        for size in [1, 7, 4096, stream.len()] {
            let mut split = PresenceSplit::new();
            let (mut now, mut aside, mut kept) = (Vec::new(), Vec::new(), None);
            for chunk in stream.chunks(size) {
                let sorted = split.push(chunk);
                now.extend(sorted.now);
                aside.extend(sorted.aside);
                kept = sorted.presence.or(kept);
            }
            assert_eq!(now, [ping(), ping()].concat(), "in chunks of {size}");
            assert_eq!(aside, [head.clone(), data.clone()]);
            assert_eq!(kept, Some(presence(b"1")));
        }
        // Larger than any the client makes, or asking for an acknowledgement:
        // the broker is the one that refuses it.
        let huge = publish("$hide/put/1/data", &[7; 40_000], QoS::AtMostOnce, false);
        let acked = publish("$hide/put/1/data", &[7; 10], QoS::AtLeastOnce, false);
        for packet in [huge, acked] {
            let sorted = PresenceSplit::new().push(&packet);
            assert_eq!(sorted.now, packet);
            assert!(sorted.aside.is_empty());
        }
    }

    #[test]
    fn a_publish_that_is_not_one_passes_as_it_came() {
        // Shorter than a topic's length, and a topic longer than the packet.
        for packet in [vec![0x30, 0], vec![0x30, 1, 0], vec![0x30, 3, 0, 9, b'u']] {
            let stream = [packet.clone(), ping()].concat();
            assert_eq!(fed(&stream, 1), (stream.clone(), vec![]));
            assert_eq!(fed(&stream, stream.len()), (stream, vec![]));
        }
    }

    #[test]
    fn a_stream_whose_lengths_cannot_be_read_passes_whole_from_there_on() {
        let stream = [
            ping(),
            vec![0x30, 0x80, 0x80, 0x80, 0x80, 1],
            presence(b"1"),
            ping(),
        ]
        .concat();
        for size in [1, 3, stream.len()] {
            assert_eq!(
                fed(&stream, size),
                (stream.clone(), vec![]),
                "in runs of {size}"
            );
        }
    }

    #[test]
    fn a_presence_publish_cut_short_is_not_given() {
        let online = presence(b"1");
        let mut split = PresenceSplit::new();
        let sorted = split.push(&online[..online.len() - 1]);
        assert_eq!(sorted, Sorted::default());
        let sorted = split.push(&online[online.len() - 1..]);
        assert_eq!(sorted.presence, Some(online));
    }
}
