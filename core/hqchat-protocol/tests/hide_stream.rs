//! The byte stream of hqh/1 (docs/architecture/hide-transport.md, "The
//! stream"): bytes cross in order whatever order bodies arrive in, a sender
//! keeps every byte until it is acknowledged, and a loss is something the
//! client reports, never something either side guesses.

use hqchat_protocol::hide::{self, Record, Sealed, Session};
use hqchat_protocol::hide_stream::{
    Heard, MAX_CARRIERS, MAX_HELD_PIECES, MAX_IN_FLIGHT, Role, Stream,
};
use hqchat_protocol::noise::{SymmetricState, Transport};
use hqchat_protocol::{Entropy, Error, OsEntropy};

const WINDOW: usize = 4096;
/// A chunk number for records the tests hand to a stream directly.
const NOW: u64 = 1 << 40;

/// The two ends of one session and their streams.
struct Ends {
    client: Session,
    gateway: Session,
    up: Stream,
    down: Stream,
}

fn ends_with(window: usize) -> Ends {
    let state = SymmetricState::new("hide stream tests");
    let (a, b) = state.split();
    let (a2, b2) = state.split();
    let id = [5u8; hide::SESSION_ID_LEN];
    let transport = |send, recv| Transport {
        send,
        recv,
        handshake_hash: state.h,
    };
    Ends {
        client: Session::new(transport(a, b), id),
        gateway: Session::new(transport(b2, a2), id),
        up: Stream::new(Role::Client, window),
        down: Stream::new(Role::Gateway, window),
    }
}

fn ends() -> Ends {
    ends_with(WINDOW)
}

fn bytes(n: usize) -> Vec<u8> {
    (0..n).map(|i| (i % 251) as u8).collect()
}

impl Ends {
    /// A request of `room` bytes, sealed by the client.
    fn request(&mut self, room: usize) -> Sealed {
        self.up
            .request(&mut self.client, 512, 0, None, room, &mut OsEntropy)
            .unwrap()
    }

    /// The gateway reads a request's area; returns what it heard.
    fn arrive(&mut self, area: &[u8]) -> Heard {
        let mut heard = Heard::default();
        for chunk in self.gateway.open(area) {
            let h = self
                .down
                .read(&mut self.gateway, chunk.n, &chunk.records().unwrap())
                .unwrap();
            heard.answer = heard.answer.or(h.answer);
            heard.close = heard.close.or(h.close);
        }
        heard
    }

    /// An answer of `room` bytes to `request`, sealed by the gateway.
    fn answer(&mut self, request: u64, room: usize) -> Sealed {
        self.down
            .answer(&mut self.gateway, Some(request), None, room, &mut OsEntropy)
            .unwrap()
    }

    /// The client reads an answer's area.
    fn return_(&mut self, area: &[u8]) -> Heard {
        let mut heard = Heard::default();
        for chunk in self.client.open(area) {
            let h = self
                .up
                .read(&mut self.client, chunk.n, &chunk.records().unwrap())
                .unwrap();
            heard.close = heard.close.or(h.close);
        }
        heard
    }

    /// One whole exchange that arrives both ways.
    fn exchange(&mut self, room: usize, answer_room: usize) {
        let request = self.request(room);
        self.arrive(&request.bytes);
        let answer = self.answer(request.n, answer_room);
        self.return_(&answer.bytes);
        self.up.arrived(request.n);
    }
}

#[test]
fn bytes_cross_both_ways_and_are_acknowledged() {
    let mut e = ends();
    e.up.send(b"CONNECT");
    e.down.send(b"CONNACK");
    assert_eq!(e.up.backlog(), 7);

    let request = e.request(200);
    assert_eq!(request.bytes.len(), 200);
    let heard = e.arrive(&request.bytes);
    assert_eq!(heard.answer, Some((512, 0)));
    assert_eq!(e.down.take(), b"CONNECT");
    assert_eq!(e.down.take(), b"", "taken once");
    assert_eq!(e.down.received(), 7);

    let answer = e.answer(request.n, 512);
    assert_eq!(answer.bytes.len(), 512);
    e.return_(&answer.bytes);
    assert_eq!(e.up.take(), b"CONNACK");
    assert_eq!(e.up.backlog(), 0, "the answer's ack covers the CONNECT");
    assert_eq!(e.down.backlog(), 7, "the gateway has not been told yet");

    e.exchange(100, 100);
    assert_eq!(e.down.backlog(), 0);
}

#[test]
fn an_area_is_the_room_given_whether_or_not_there_is_anything_to_say() {
    let mut e = ends();
    // A request says its ack and its answer's size: 9 + 6 bytes of records.
    let least = hide::MIN_CHUNK_LEN + 15;
    for room in [least, least + 1, 64, 300, 70_000] {
        assert_eq!(e.request(room).bytes.len(), room, "nothing to send");
    }
    e.up.send(&bytes(1000));
    for room in [least, least + 11, least + 12, 300, 70_000] {
        assert_eq!(e.request(room).bytes.len(), room, "bytes to send");
    }
    assert_eq!(
        e.up.request(&mut e.client, 1, 0, None, least - 1, &mut OsEntropy)
            .unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
    let answer_least = hide::MIN_CHUNK_LEN + 9;
    assert_eq!(e.answer(0, answer_least).bytes.len(), answer_least);
    assert_eq!(
        e.down
            .answer(
                &mut e.gateway,
                Some(0),
                None,
                answer_least - 1,
                &mut OsEntropy
            )
            .unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
}

#[test]
fn small_rooms_split_the_stream_and_any_arrival_order_puts_it_back() {
    let mut e = ends();
    let sent = bytes(700);
    e.up.send(&sent);
    let mut requests = vec![];
    while e.up.unsent() > 0 {
        requests.push(e.request(150));
    }
    assert!(requests.len() >= 6, "{} requests", requests.len());
    assert_eq!(
        e.request(150).bytes.len(),
        150,
        "and one with no bytes left"
    );

    // The last arrives first, the first arrives last.
    let mut got = vec![];
    for request in requests.iter().rev() {
        e.arrive(&request.bytes);
        got.extend(e.down.take());
        if request.n != 0 {
            assert!(got.is_empty(), "nothing is delivered ahead of the start");
        }
    }
    assert_eq!(got, sent);
    assert_eq!(e.down.received(), 700);
}

#[test]
fn a_large_room_carries_the_stream_in_data_records_of_at_most_65535_bytes() {
    let mut e = ends_with(1 << 20);
    let sent = bytes(150_000);
    e.up.send(&sent);
    let request = e.request(200_000);
    assert_eq!(e.up.unsent(), 0);
    let chunks = e.gateway.open(&request.bytes);
    let records = chunks[0].records().unwrap();
    let sizes: Vec<usize> = records
        .iter()
        .filter_map(|r| match r {
            Record::Data { bytes, .. } => Some(bytes.len()),
            _ => None,
        })
        .collect();
    assert_eq!(sizes, [65_535, 65_535, 150_000 - 2 * 65_535]);
    e.down.read(&mut e.gateway, chunks[0].n, &records).unwrap();
    assert_eq!(e.down.take(), sent);
}

#[test]
fn a_sender_stops_a_window_past_the_last_acknowledgement() {
    let mut e = ends();
    let sent = bytes(3 * WINDOW);
    e.up.send(&sent);
    assert_eq!(e.up.backlog(), 3 * WINDOW);
    let first = e.request(3 * WINDOW);
    assert_eq!(e.up.unsent(), 2 * WINDOW, "one window went out");
    let held = e.request(1000);
    assert_eq!(e.up.unsent(), 2 * WINDOW, "and nothing more until an ack");

    e.arrive(&first.bytes);
    e.arrive(&held.bytes);
    let answer = e.answer(first.n, 100);
    e.return_(&answer.bytes);
    assert_eq!(e.up.backlog(), 2 * WINDOW);
    let second = e.request(3 * WINDOW);
    assert_eq!(e.up.unsent(), WINDOW);
    e.arrive(&second.bytes);
    assert_eq!(e.down.take(), sent[..2 * WINDOW]);
}

#[test]
fn a_failed_request_puts_its_bytes_back_at_the_front_and_is_reported() {
    let mut e = ends();
    e.up.send(b"first second third");
    let room = hide::MIN_CHUNK_LEN + 15 + hide::DATA_HEADER_LEN + 6;
    let first = e.request(room);
    let second = e.request(room + 1);
    assert_eq!(e.up.unsent(), 5);

    // The first request fails; the second arrives.
    e.up.lost(first.n);
    e.arrive(&second.bytes);
    assert_eq!(e.down.take(), b"", "held: the start is missing");

    // The next request says so, and carries the lost bytes before new ones.
    let third = e.request(200);
    let chunks = e.gateway.open(&third.bytes);
    let records = chunks[0].records().unwrap();
    assert!(records.contains(&Record::Lost { request: first.n }));
    let data: Vec<(u64, &[u8])> = records
        .iter()
        .filter_map(|r| match r {
            Record::Data { offset, bytes } => Some((*offset, *bytes)),
            _ => None,
        })
        .collect();
    assert_eq!(data, [(0, &b"first "[..]), (13, &b"third"[..])]);
    e.down.read(&mut e.gateway, chunks[0].n, &records).unwrap();
    assert_eq!(e.down.take(), b"first second third");

    // The first request arrives after all: its bytes are dropped by offset.
    e.arrive(&first.bytes);
    assert_eq!(e.down.take(), b"");
    assert_eq!(e.down.received(), 18);
}

#[test]
fn the_gateway_sends_an_answers_bytes_again_when_told_the_answer_was_lost() {
    let mut e = ends();
    e.down.send(b"one two three");
    let r1 = e.request(100);
    e.arrive(&r1.bytes);
    let lost_answer = e.answer(r1.n, hide::MIN_CHUNK_LEN + 9 + hide::DATA_HEADER_LEN + 4);
    assert_eq!(e.down.unsent(), 9);

    // The answer never arrives. The client says so in its next request.
    e.up.lost(r1.n);
    let r2 = e.request(100);
    e.arrive(&r2.bytes);
    let answer = e.answer(r2.n, 200);
    e.return_(&answer.bytes);
    assert_eq!(e.up.take(), b"one two three", "the lost bytes came first");
    e.up.arrived(r2.n);

    // The lost answer arrives late: nothing is delivered twice.
    e.return_(&lost_answer.bytes);
    assert_eq!(e.up.take(), b"");

    // A report for an answer that carried no bytes changes nothing.
    let r3 = e.request(100);
    e.arrive(&r3.bytes);
    e.answer(r3.n, 100);
    e.up.lost(r3.n);
    let r4 = e.request(100);
    e.arrive(&r4.bytes);
    assert_eq!(e.down.unsent(), 0);
}

#[test]
fn a_loss_report_is_repeated_until_a_request_that_carries_it_arrives() {
    let mut e = ends();
    e.down.send(b"answer bytes");
    let r1 = e.request(100);
    e.arrive(&r1.bytes);
    e.answer(r1.n, 200);

    e.up.lost(r1.n);
    let r2 = e.request(100);
    // The request that carried the report fails too.
    e.up.lost(r2.n);
    let r3 = e.request(100);
    let chunks = e.gateway.open(&r3.bytes);
    let records = chunks[0].records().unwrap();
    let reported: Vec<u64> = records
        .iter()
        .filter_map(|r| match r {
            Record::Lost { request } => Some(*request),
            _ => None,
        })
        .collect();
    assert_eq!(reported, [r1.n, r2.n], "the older report first");
    e.down.read(&mut e.gateway, chunks[0].n, &records).unwrap();
    assert_eq!(e.down.unsent(), 12, "the answer's bytes are queued again");

    // Once a request with the reports arrived, they are said no more.
    e.up.arrived(r3.n);
    let r4 = e.request(100);
    let chunks = e.gateway.open(&r4.bytes);
    assert!(
        !chunks[0]
            .records()
            .unwrap()
            .iter()
            .any(|r| matches!(r, Record::Lost { .. }))
    );
}

#[test]
fn reports_that_do_not_fit_a_small_request_wait_for_the_next() {
    let mut e = ends();
    // Chunks 0, 1 and 2 are requests that fail.
    for _ in 0..3 {
        let failed = e.request(100);
        e.up.lost(failed.n);
    }
    let room = hide::MIN_CHUNK_LEN + 15 + 9 + 8;
    let small = e.request(room);
    let chunks = e.gateway.open(&small.bytes);
    let lost = |records: &[Record<'_>]| -> Vec<u64> {
        records
            .iter()
            .filter_map(|r| match r {
                Record::Lost { request } => Some(*request),
                _ => None,
            })
            .collect()
    };
    assert_eq!(lost(&chunks[0].records().unwrap()), [0]);
    let next = e.request(200);
    let chunks = e.gateway.open(&next.bytes);
    assert_eq!(lost(&chunks[0].records().unwrap()), [1, 2]);
}

#[test]
fn the_gateway_remembers_a_bounded_number_of_answers_and_resends_the_oldest() {
    let mut e = ends_with(1 << 20);
    e.down.send(&bytes(MAX_CARRIERS + 1));
    let room = hide::MIN_CHUNK_LEN + 9 + hide::DATA_HEADER_LEN + 1;
    // One byte an answer, never acknowledged: one more answer than is remembered.
    for request in 0..=MAX_CARRIERS as u64 {
        e.answer(request, room);
    }
    assert_eq!(
        e.down.unsent(),
        1,
        "the oldest answer's byte is queued again"
    );
    let again = e.answer(1000, room);
    let chunks = e.client.open(&again.bytes);
    assert!(chunks[0].records().unwrap().contains(&Record::Data {
        offset: 0,
        bytes: &[0]
    }));
}

#[test]
fn an_acknowledgement_forgets_what_it_covers() {
    let mut e = ends();
    e.down.send(b"abcdef");
    let r1 = e.request(100);
    e.arrive(&r1.bytes);
    let answer = e.answer(r1.n, 100);
    e.return_(&answer.bytes);
    e.up.arrived(r1.n);
    // The client's next request acknowledges the six bytes.
    let r2 = e.request(100);
    e.arrive(&r2.bytes);
    assert_eq!(e.down.backlog(), 0);
    // A late report for the first request finds nothing to send again.
    e.down
        .read(&mut e.gateway, NOW, &[Record::Lost { request: r1.n }])
        .unwrap();
    assert_eq!(e.down.unsent(), 0);

    // An older ack, arriving late, changes nothing.
    e.down
        .read(&mut e.gateway, NOW, &[Record::Ack { received: 0 }])
        .unwrap();
    assert_eq!(e.down.backlog(), 0);
    e.down.send(b"gh");
    assert_eq!(e.down.unsent(), 2);
}

#[test]
fn an_acknowledgement_for_bytes_never_sent_is_refused() {
    let mut e = ends();
    e.up.send(b"abc");
    assert_eq!(
        e.up.read(&mut e.client, NOW, &[Record::Ack { received: 1 }])
            .unwrap_err(),
        Error::Malformed("an acknowledgement for bytes never sent"),
        "queued, not sent"
    );
    e.request(100);
    assert!(
        e.up.read(&mut e.client, NOW, &[Record::Ack { received: 3 }])
            .is_ok()
    );
    assert_eq!(
        e.up.read(&mut e.client, NOW, &[Record::Ack { received: 4 }])
            .unwrap_err(),
        Error::Malformed("an acknowledgement for bytes never sent")
    );
}

#[test]
fn each_side_refuses_the_records_only_the_other_sends() {
    let mut e = ends();
    assert_eq!(
        e.up.read(&mut e.client, NOW, &[Record::Answer { want: 100, hold: 0 }])
            .unwrap_err(),
        Error::Malformed("a record only the client sends")
    );
    assert_eq!(
        e.up.read(&mut e.client, NOW, &[Record::Lost { request: 0 }])
            .unwrap_err(),
        Error::Malformed("a record only the client sends")
    );
    assert_eq!(
        e.down
            .read(
                &mut e.gateway,
                NOW,
                &[
                    Record::Answer { want: 1, hold: 0 },
                    Record::Answer { want: 2, hold: 0 }
                ]
            )
            .unwrap_err(),
        Error::Malformed("a request says the size of its answer once")
    );
    assert_eq!(
        e.down
            .request(&mut e.gateway, 1, 0, None, 100, &mut OsEntropy)
            .unwrap_err(),
        Error::Invalid("only the client makes requests")
    );
    assert_eq!(
        e.up.answer(&mut e.client, Some(0), None, 100, &mut OsEntropy)
            .unwrap_err(),
        Error::Invalid("only the gateway answers")
    );
}

#[test]
fn close_crosses_in_either_direction() {
    let mut e = ends();
    let request =
        e.up.request(&mut e.client, 100, 0, Some(2), 100, &mut OsEntropy)
            .unwrap();
    assert_eq!(e.arrive(&request.bytes).close, Some(2));
    let answer = e
        .down
        .answer(
            &mut e.gateway,
            Some(request.n),
            Some(7),
            100,
            &mut OsEntropy,
        )
        .unwrap();
    assert_eq!(e.return_(&answer.bytes).close, Some(7));
}

#[test]
fn the_openings_answer_carries_bytes_under_no_name() {
    let mut e = ends();
    e.down.send(b"CONNACK");
    let answer = e
        .down
        .answer(&mut e.gateway, None, None, 100, &mut OsEntropy)
        .unwrap();
    e.return_(&answer.bytes);
    assert_eq!(e.up.take(), b"CONNACK");
    // Nothing names that answer, so no report can bring its bytes back.
    e.down
        .read(&mut e.gateway, NOW, &[Record::Lost { request: 0 }])
        .unwrap();
    assert_eq!(e.down.unsent(), 0);
}

#[test]
fn received_bytes_overlap_repeat_and_run_past_the_window_without_harm() {
    let mut e = ends_with(16);
    let data = |offset: u64, bytes: &'static [u8]| [Record::Data { offset, bytes }];
    // Ahead of the start: held.
    e.down.read(&mut e.gateway, NOW, &data(4, b"efgh")).unwrap();
    e.down.read(&mut e.gateway, NOW, &data(10, b"kl")).unwrap();
    assert_eq!(e.down.take(), b"");
    // Overlapping what is held, on both sides, and touching the next piece.
    e.down
        .read(&mut e.gateway, NOW, &data(2, b"cdEFGHij"))
        .unwrap();
    assert_eq!(e.down.take(), b"");
    // The start arrives, overlapping too.
    e.down.read(&mut e.gateway, NOW, &data(0, b"abC")).unwrap();
    assert_eq!(
        e.down.take(),
        b"abcdefghijkl",
        "what was held first is kept"
    );
    assert_eq!(e.down.received(), 12);
    // Already delivered, wholly and in part.
    e.down
        .read(&mut e.gateway, NOW, &data(0, b"abcdefghijkl"))
        .unwrap();
    e.down
        .read(&mut e.gateway, NOW, &data(10, b"klmn"))
        .unwrap();
    assert_eq!(e.down.take(), b"mn");
    // Past the window: the part inside is kept, the rest is dropped.
    e.down
        .read(&mut e.gateway, NOW, &data(28, b"CDEF"))
        .unwrap();
    e.down.read(&mut e.gateway, NOW, &data(31, b"xyz")).unwrap();
    e.down
        .read(&mut e.gateway, NOW, &data(14, b"opqrstuvwxyzAB"))
        .unwrap();
    assert_eq!(e.down.take(), b"opqrstuvwxyzABCD");
    assert_eq!(e.down.received(), 30);
    // A piece inside one that is held changes nothing.
    e.down
        .read(&mut e.gateway, NOW, &data(34, b"4567"))
        .unwrap();
    e.down.read(&mut e.gateway, NOW, &data(35, b"..")).unwrap();
    e.down
        .read(&mut e.gateway, NOW, &data(30, b"0123"))
        .unwrap();
    assert_eq!(e.down.take(), b"01234567");
    // An empty piece, and one whose end does not fit a u64.
    e.down.read(&mut e.gateway, NOW, &data(100, b"")).unwrap();
    assert_eq!(
        e.down
            .read(&mut e.gateway, NOW, &data(u64::MAX, b"ab"))
            .unwrap_err(),
        Error::Malformed("stream bytes past the end of the stream")
    );
}

#[test]
fn too_many_pieces_held_out_of_order_end_the_session() {
    let mut e = ends_with(1 << 16);
    for i in 0..MAX_HELD_PIECES as u64 {
        e.down
            .read(
                &mut e.gateway,
                NOW,
                &[Record::Data {
                    offset: 1 + 2 * i,
                    bytes: b"x",
                }],
            )
            .unwrap();
    }
    // The piece in order is taken even with that many held.
    e.down
        .read(
            &mut e.gateway,
            NOW,
            &[Record::Data {
                offset: 0,
                bytes: b"s",
            }],
        )
        .unwrap();
    assert_eq!(e.down.take(), b"sx");
    e.down
        .read(
            &mut e.gateway,
            NOW,
            &[Record::Data {
                offset: 200,
                bytes: b"x",
            }],
        )
        .unwrap();
    assert_eq!(
        e.down
            .read(
                &mut e.gateway,
                NOW,
                &[Record::Data {
                    offset: 1 + 2 * MAX_HELD_PIECES as u64,
                    bytes: b"x",
                }]
            )
            .unwrap_err(),
        Error::Malformed("too many stream pieces out of order")
    );
}

/// Fails every draw that asks for bytes.
struct NoEntropy;

impl Entropy for NoEntropy {
    fn fill(&mut self, buf: &mut [u8]) -> Result<(), Error> {
        if buf.is_empty() {
            Ok(())
        } else {
            Err(Error::Entropy)
        }
    }
}

#[test]
fn a_seal_that_fails_takes_nothing_from_the_stream() {
    let mut e = ends_with(1 << 20);
    e.up.send(b"kept");
    let failed = e.request(42);
    e.up.lost(failed.n);
    // Room past the largest chunk needs a random tail, which this entropy refuses.
    let room = hide::MAX_CHUNK_LEN + 1;
    assert_eq!(
        e.up.request(&mut e.client, 1, 0, None, room, &mut NoEntropy)
            .unwrap_err(),
        Error::Entropy
    );
    assert_eq!(e.up.unsent(), 4);
    let request = e.request(100);
    assert_eq!(request.n, 1, "the failed seal used no number");
    let chunks = e.gateway.open(&request.bytes);
    let records = chunks[0].records().unwrap();
    assert!(records.contains(&Record::Lost { request: 0 }));
    assert!(records.contains(&Record::Data {
        offset: 0,
        bytes: b"kept"
    }));
}

#[test]
fn a_stream_prints_its_counters_and_none_of_its_bytes() {
    let mut e = ends();
    e.up.send(&[0xab; 40]);
    e.down.send(&[0xcd; 40]);
    let request = e.request(100);
    e.arrive(&request.bytes);
    // Held out of order on one side, delivered and not taken on the other.
    e.down
        .read(
            &mut e.gateway,
            NOW,
            &[Record::Data {
                offset: 90,
                bytes: &[0xef; 8],
            }],
        )
        .unwrap();
    for stream in [&e.up, &e.down] {
        let printed = format!("{stream:?}");
        assert!(printed.contains("Stream"), "{printed}");
        assert!(printed.contains("backlog: 40"), "{printed}");
        for byte in ["171", "205", "239"] {
            assert!(!printed.contains(byte), "{printed}");
        }
    }
    assert_eq!(
        Heard::default(),
        Heard {
            answer: None,
            close: None
        }
    );
    let role = Role::Client;
    let copy = role;
    assert_eq!(role, copy);
    assert!(format!("{:?}", Role::Gateway).contains("Gateway"));
}

/// A small deterministic generator (xorshift64*), so a failure reproduces.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

/// A request on its way: its area, and whether the client already gave up on it.
struct InFlight {
    request: Sealed,
    given_up: bool,
}

/// A request the gateway has read and not answered yet.
struct Waiting {
    request: u64,
    want: usize,
    given_up: bool,
}

/// The network and the two ends of one randomized run.
struct Run {
    e: Ends,
    rng: Rng,
    sent_up: Vec<u8>,
    sent_down: Vec<u8>,
    got_up: Vec<u8>,
    got_down: Vec<u8>,
    flying: Vec<InFlight>,
    waiting: Vec<Waiting>,
    late_answers: Vec<Sealed>,
}

impl Run {
    /// The gateway answers a request it read; the answer arrives, is lost,
    /// or comes too late for a client that gave up.
    fn answer(&mut self, waiting: Waiting, arrives: bool) {
        let answer = self.e.answer(waiting.request, waiting.want);
        assert_eq!(answer.bytes.len(), waiting.want);
        if waiting.given_up {
            self.late_answers.push(answer);
        } else if arrives {
            self.e.return_(&answer.bytes);
            self.got_down.extend(self.e.up.take());
            self.e.up.arrived(waiting.request);
        } else {
            self.e.up.lost(waiting.request);
        }
    }

    fn step(&mut self) {
        match self.rng.below(10) {
            0 => {
                let more = bytes(self.rng.below(300));
                self.e.up.send(&more);
                self.sent_up.extend(more);
            }
            1 => {
                let more = bytes(self.rng.below(300));
                self.e.down.send(&more);
                self.sent_down.extend(more);
            }
            2 | 3 if self.flying.len() + self.waiting.len() < 16 => {
                let room = 42 + self.rng.below(400);
                let want = 36 + self.rng.below(400) as u32;
                let request = self
                    .e
                    .up
                    .request(&mut self.e.client, want, 0, None, room, &mut OsEntropy)
                    .unwrap();
                assert_eq!(request.bytes.len(), room);
                self.flying.push(InFlight {
                    request,
                    given_up: false,
                });
            }
            // The client gives up on a request that is still on its way,
            4 if !self.flying.is_empty() => {
                let i = self.rng.below(self.flying.len());
                if !self.flying[i].given_up {
                    self.flying[i].given_up = true;
                    self.e.up.lost(self.flying[i].request.n);
                }
            }
            // or on one whose answer the gateway is holding.
            5 if !self.waiting.is_empty() => {
                let i = self.rng.below(self.waiting.len());
                if !self.waiting[i].given_up {
                    self.waiting[i].given_up = true;
                    self.e.up.lost(self.waiting[i].request);
                }
            }
            // A request is dropped by the network.
            6 if !self.flying.is_empty() => {
                let i = self.rng.below(self.flying.len());
                let lost = self.flying.swap_remove(i);
                if !lost.given_up {
                    self.e.up.lost(lost.request.n);
                }
            }
            // A late answer turns up after the client gave up on it.
            7 if !self.late_answers.is_empty() => {
                let i = self.rng.below(self.late_answers.len());
                let answer = self.late_answers.swap_remove(i);
                self.e.return_(&answer.bytes);
                self.got_down.extend(self.e.up.take());
            }
            // The gateway answers a request it was holding.
            8 if !self.waiting.is_empty() => {
                let i = self.rng.below(self.waiting.len());
                let waiting = self.waiting.swap_remove(i);
                let arrives = self.rng.below(4) != 0;
                self.answer(waiting, arrives);
            }
            // A request arrives, in any order; it is answered now or held.
            _ if !self.flying.is_empty() => {
                let i = self.rng.below(self.flying.len());
                let arrived = self.flying.swap_remove(i);
                let heard = self.e.arrive(&arrived.request.bytes);
                self.got_up.extend(self.e.down.take());
                let Some((want, _)) = heard.answer else {
                    // Refused: the gateway had the report of its loss first.
                    assert!(arrived.given_up);
                    return;
                };
                let waiting = Waiting {
                    request: arrived.request.n,
                    want: want as usize,
                    given_up: arrived.given_up,
                };
                if self.rng.below(3) == 0 {
                    self.waiting.push(waiting);
                } else {
                    let arrives = self.rng.below(4) != 0;
                    self.answer(waiting, arrives);
                }
            }
            _ => {}
        }
    }

    /// The network heals: what is on its way is lost, what is held is
    /// answered, then clean exchanges run until both ends are at rest.
    fn heal(&mut self) {
        for lost in core::mem::take(&mut self.flying) {
            if !lost.given_up {
                self.e.up.lost(lost.request.n);
            }
        }
        for waiting in core::mem::take(&mut self.waiting) {
            self.answer(waiting, true);
        }
        let mut exchanges = 0;
        while self.e.up.backlog() > 0
            || self.e.down.backlog() > 0
            || self.e.up.unsent() > 0
            || self.e.down.unsent() > 0
        {
            exchanges += 1;
            assert!(
                exchanges < 500,
                "the streams never come to rest\n{:?}\n{:?}",
                self.e.up,
                self.e.down
            );
            self.e.exchange(300, 300);
            self.got_up.extend(self.e.down.take());
            self.got_down.extend(self.e.up.take());
        }
    }
}

/// Whatever is lost, late, held or out of order, every byte arrives once,
/// in order, and the two ends come to rest with nothing left to send. No
/// timer resends anything, so a missing rule here would be a stream that
/// stalls for ever.
#[test]
fn any_run_of_losses_and_reorderings_delivers_every_byte_once_in_order() {
    for seed in 1..=60u64 {
        println!("seed {seed}");
        let mut run = Run {
            e: ends_with(512),
            rng: Rng(0x5eed_0000 + seed),
            sent_up: vec![],
            sent_down: vec![],
            got_up: vec![],
            got_down: vec![],
            flying: vec![],
            waiting: vec![],
            late_answers: vec![],
        };
        for _ in 0..600 {
            run.step();
        }
        run.heal();
        assert_eq!(run.got_up, run.sent_up, "client to gateway");
        assert_eq!(run.got_down, run.sent_down, "gateway to client");
    }
}

#[test]
fn a_request_reported_lost_never_opens_afterwards() {
    let mut e = ends();
    e.up.send(b"hello");
    e.down.send(b"world");
    let slow = e.request(100);
    // The client gives up on it, and the report gets there first.
    e.up.lost(slow.n);
    let next = e.request(100);
    e.arrive(&next.bytes);
    assert_eq!(e.down.take(), b"hello", "sent again in the next request");

    // The slow request turns up: nothing in it is read, nothing is owed.
    let heard = e.arrive(&slow.bytes);
    assert_eq!(heard, Heard::default());
    assert_eq!(e.gateway.open(&slow.bytes).len(), 0);

    // So no stream bytes went into an answer nobody is waiting for.
    assert_eq!(e.down.unsent(), 5);
    let answer = e.answer(next.n, 100);
    e.return_(&answer.bytes);
    assert_eq!(e.up.take(), b"world");
}

#[test]
fn an_answer_still_owed_to_a_reported_request_carries_no_stream_bytes() {
    let mut e = ends();
    e.down.send(b"world");
    // The gateway holds the answer to the first request.
    let held = e.request(100);
    assert_eq!(e.arrive(&held.bytes).answer, Some((512, 0)));
    // The client gives up on it meanwhile and says so.
    e.up.lost(held.n);
    let next = e.request(100);
    e.arrive(&next.bytes);

    let late = e.answer(held.n, 100);
    assert_eq!(late.bytes.len(), 100);
    assert_eq!(e.down.unsent(), 5, "nothing left with the late answer");
    let chunks = e.client.open(&late.bytes);
    assert_eq!(
        chunks[0].records().unwrap(),
        [Record::Ack { received: 0 }],
        "it still acknowledges"
    );

    let answer = e.answer(next.n, 100);
    e.return_(&answer.bytes);
    assert_eq!(e.up.take(), b"world");
    // The mark went with the answer: the number means nothing afterwards.
    e.down.send(b"!");
    e.answer(held.n, 100);
    assert_eq!(e.down.unsent(), 0);
}

#[test]
fn a_report_names_a_request_older_than_the_one_that_carries_it() {
    let mut e = ends();
    for request in [7, 8] {
        assert_eq!(
            e.down
                .read(&mut e.gateway, 7, &[Record::Lost { request }])
                .unwrap_err(),
            Error::Malformed("a report of a request not made yet")
        );
    }
    assert!(
        e.down
            .read(&mut e.gateway, 7, &[Record::Lost { request: 6 }])
            .is_ok()
    );
}

#[test]
fn a_gateway_owes_a_bounded_number_of_answers() {
    let mut e = ends();
    let wants = [Record::Answer { want: 64, hold: 9 }];
    for n in 0..MAX_IN_FLIGHT as u64 {
        e.down.read(&mut e.gateway, n, &wants).unwrap();
    }
    assert_eq!(
        e.down
            .read(&mut e.gateway, MAX_IN_FLIGHT as u64, &wants)
            .unwrap_err(),
        Error::Malformed("too many requests in flight")
    );
    // A request that went away, or one that is answered, makes room.
    e.down.dropped(3);
    e.down.read(&mut e.gateway, 100, &wants).unwrap();
    e.answer(4, 100);
    e.down.read(&mut e.gateway, 101, &wants).unwrap();
    // An answer that could not be sealed is still owed.
    assert!(
        e.down
            .answer(&mut e.gateway, Some(5), None, 10, &mut OsEntropy)
            .is_err()
    );
    assert_eq!(
        e.down.read(&mut e.gateway, 102, &wants).unwrap_err(),
        Error::Malformed("too many requests in flight")
    );
}

#[test]
fn a_client_keeps_sixteen_requests_in_flight_and_no_more() {
    let mut e = ends();
    let requests: Vec<Sealed> = (0..MAX_IN_FLIGHT).map(|_| e.request(100)).collect();
    assert_eq!(e.up.in_flight(), 16);
    assert_eq!(
        e.up.request(&mut e.client, 1, 0, None, 100, &mut OsEntropy)
            .unwrap_err(),
        Error::Invalid("too many requests in flight")
    );
    // An answer, or a failure, makes room for one more each.
    e.up.arrived(requests[0].n);
    e.up.lost(requests[1].n);
    assert_eq!(e.up.in_flight(), 14);
    assert_eq!(e.request(100).n, 16, "the refused request used no number");
    e.request(100);
    assert!(
        e.up.request(&mut e.client, 1, 0, None, 100, &mut OsEntropy)
            .is_err()
    );
    // A request that could not be sealed is not in flight.
    e.up.arrived(requests[2].n);
    assert!(
        e.up.request(&mut e.client, 1, 0, None, 10, &mut OsEntropy)
            .is_err()
    );
    assert_eq!(e.up.in_flight(), 15);

    // The gateway counts the answers it owes.
    assert_eq!(e.down.in_flight(), 0);
    e.arrive(&requests[3].bytes);
    assert_eq!(e.down.in_flight(), 1);
    e.answer(requests[3].n, 100);
    assert_eq!(e.down.in_flight(), 0);
}

#[test]
fn only_a_request_in_flight_is_ever_reported() {
    let mut e = ends();
    let answered = e.request(100);
    e.up.arrived(answered.n);
    let failed = e.request(100);
    e.up.lost(failed.n);
    // Never made, already answered, already counted as failed.
    for request in [77, answered.n, failed.n] {
        e.up.lost(request);
    }
    let next = e.request(200);
    let chunks = e.gateway.open(&next.bytes);
    let reported: Vec<u64> = chunks[0]
        .records()
        .unwrap()
        .iter()
        .filter_map(|r| match r {
            Record::Lost { request } => Some(*request),
            _ => None,
        })
        .collect();
    assert_eq!(reported, [failed.n]);
}
