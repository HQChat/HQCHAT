//! The two ends of an hqh/1 session (docs/architecture/hide-transport.md):
//! the opening, then requests and answers of exactly the sizes asked for,
//! with the MQTT stream inside.

use hqc::{Ciphertext, KeyPair, PublicKey, SecretKey, SharedSecret};
use hqchat_protocol::hide::{self, Record, Session};
use hqchat_protocol::hide_ends::{Accepting, ClientEnd, GatewayEnd, Limits, Opening, Request};
use hqchat_protocol::hide_stream::{MAX_DATA_RECORDS, MAX_IN_FLIGHT};
use hqchat_protocol::noise::{HqnInitiator, HqnResponder, ServerStatic, X25519Secret};
use hqchat_protocol::{Error, Kem, OsEntropy};

const SECRET: [u8; 32] = [3; 32];
const LIMITS: Limits = Limits {
    window: 4096,
    max_want: 20_000,
};

/// A KEM that costs nothing: the handshake around it is the real one.
struct StandIn;

impl Kem for StandIn {
    fn generate_keypair(&self) -> Result<KeyPair, Error> {
        Err(Error::Invalid("not used"))
    }
    fn encapsulate(&self, _pk: &PublicKey) -> Result<(Ciphertext, SharedSecret), Error> {
        Ok((
            Ciphertext::from_bytes(&[9; hqc::CIPHERTEXT_BYTES])?,
            SharedSecret::from_bytes(SECRET),
        ))
    }
    fn decapsulate(&self, _sk: &SecretKey, _ct: &Ciphertext) -> Result<SharedSecret, Error> {
        Ok(SharedSecret::from_bytes(SECRET))
    }
}

fn server() -> ServerStatic {
    ServerStatic {
        key_id: 4,
        x25519: X25519Secret([0x51; 32]),
        hqc: KeyPair {
            public: PublicKey::from_bytes(&[7; hqc::PUBLIC_KEY_BYTES]).unwrap(),
            secret: SecretKey::from_bytes(&[0; hqc::SECRET_KEY_BYTES]).unwrap(),
        },
    }
}

fn secret() -> SharedSecret {
    SharedSecret::from_bytes(SECRET)
}

/// The gateway's side of an opening request, up to the answer.
fn accept(body: &[u8]) -> (u32, Vec<u8>, GatewayEnd) {
    let (key_id, msg1) = hide::read_opening_request(body).unwrap();
    assert_eq!(key_id, 4);
    let (ct, accepting) = Accepting::start(server(), msg1).unwrap();
    assert_eq!(ct.as_bytes(), &[9; hqc::CIPHERTEXT_BYTES]);
    let accepted = accepting.finish(&secret(), LIMITS, &mut OsEntropy).unwrap();
    (accepted.want, accepted.connect, accepted.end)
}

/// Both ends of a session whose opening went through.
fn opened() -> (ClientEnd, GatewayEnd) {
    let (body, opening) = Opening::start(
        server().public(),
        &StandIn,
        600,
        b"CONNECT",
        15_000,
        LIMITS.window,
        &mut OsEntropy,
    )
    .unwrap();
    let (want, _, mut gateway) = accept(&body);
    let answer = gateway.opening_answer(want, &mut OsEntropy).unwrap();
    (opening.finish(&answer).unwrap(), gateway)
}

/// A client made of the framing's pieces, to say what an honest one never does.
fn rogue() -> (Session, GatewayEnd) {
    let mut initiator =
        HqnInitiator::for_carrier(hide::HQH, server().public(), &mut OsEntropy).unwrap();
    let payload = hide::opening_payload(600, b"CONNECT").unwrap();
    let msg1 = initiator.write_message1(&StandIn, &payload).unwrap();
    let body = hide::opening_request(4, &msg1, 15_000, &mut OsEntropy).unwrap();
    let (want, _, mut gateway) = accept(&body);
    let answer = gateway.opening_answer(want, &mut OsEntropy).unwrap();
    let (msg2, _) = hide::read_opening_answer(&answer).unwrap();
    let (payload2, transport) = initiator.read_message2(msg2).unwrap();
    let id = hide::read_session_id(&payload2).unwrap();
    (Session::new(transport, id), gateway)
}

/// The area a rogue client seals, as the gateway receives it.
fn area(session: &mut Session, records: &[Record<'_>]) -> Vec<u8> {
    session.seal(records, 200, &mut OsEntropy).unwrap().bytes
}

#[test]
fn a_session_opens_and_carries_the_stream_in_bodies_of_the_sizes_asked() {
    let (body, opening) = Opening::start(
        server().public(),
        &StandIn,
        600,
        b"CONNECT",
        15_000,
        LIMITS.window,
        &mut OsEntropy,
    )
    .unwrap();
    assert_eq!(body.len(), 15_000);

    let (want, connect, mut gateway) = accept(&body);
    assert_eq!((want, connect.as_slice()), (600, &b"CONNECT"[..]));
    // The broker's CONNACK is there before the answer leaves.
    gateway.send(b"CONNACK");
    let answer = gateway.opening_answer(want, &mut OsEntropy).unwrap();
    assert_eq!(answer.len(), 600);

    let mut client = opening.finish(&answer).unwrap();
    assert_eq!(client.id(), gateway.id());
    assert_eq!(client.take(), b"CONNACK");

    client.send(b"SUBSCRIBE");
    let (name, body) = client.request(900, 0, 700, &mut OsEntropy).unwrap();
    assert_eq!(body.len(), 700);
    assert_eq!(client.in_flight(), 1);
    let (id, area) = hide::read_session_request(&body).unwrap();
    assert_eq!(id, gateway.id());
    let request = gateway.request(area).unwrap().unwrap();
    assert_eq!(
        request,
        Request {
            name,
            want: 900,
            hold: 0
        }
    );
    assert_eq!(gateway.take(), b"SUBSCRIBE");
    assert_eq!(gateway.in_flight(), 1);

    gateway.send(b"SUBACK");
    let answer = gateway.answer(&request, &mut OsEntropy).unwrap();
    assert_eq!(answer.len(), 900);
    assert_eq!(gateway.in_flight(), 0);
    assert!(client.answered(name, &answer).unwrap());
    assert_eq!(client.take(), b"SUBACK");
    assert_eq!(client.in_flight(), 0);
    assert_eq!((client.backlog(), client.unsent()), (0, 0));
    assert_eq!(gateway.backlog(), 6, "acknowledged by the next request");

    let (name, body) = client.request(100, 5, 100, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();
    let request = gateway.request(area).unwrap().unwrap();
    assert_eq!((request.name, request.hold), (name, 5));
    assert_eq!((gateway.backlog(), gateway.unsent()), (0, 0));
    assert_eq!((client.closed(), gateway.closed()), (None, None));
}

#[test]
fn the_opening_is_refused_when_its_sizes_or_its_bytes_are_wrong() {
    let start = |want: u32, size: usize| {
        Opening::start(
            server().public(),
            &StandIn,
            want,
            b"CONNECT",
            size,
            LIMITS.window,
            &mut OsEntropy,
        )
    };
    // The body must hold the first message.
    assert_eq!(
        start(600, 14_000).unwrap_err(),
        Error::Invalid("the body is smaller than the first message")
    );

    // The gateway refuses an answer too small for msg2 and an ack, or too large.
    let finish = |want: u32| {
        let (body, _) = start(want, 15_000).unwrap();
        let (_, msg1) = hide::read_opening_request(&body).unwrap();
        let (_, accepting) = Accepting::start(server(), msg1).unwrap();
        accepting.finish(&secret(), LIMITS, &mut OsEntropy)
    };
    let least = u32::try_from(hide::OPENING_ANSWER_HEAD + hide::MIN_CHUNK_LEN + 9).unwrap();
    assert!(finish(least).is_ok());
    assert!(finish(LIMITS.max_want).is_ok());
    assert_eq!(
        finish(least - 1).unwrap_err(),
        Error::Malformed("an answer of a size the gateway does not give")
    );
    assert_eq!(
        finish(LIMITS.max_want + 1).unwrap_err(),
        Error::Malformed("an answer of a size the gateway does not give")
    );

    // A first message that does not open, and one decapsulated to another secret.
    let (body, _) = start(600, 15_000).unwrap();
    let (_, msg1) = hide::read_opening_request(&body).unwrap();
    let mut bent = msg1.to_vec();
    bent[40] ^= 1;
    assert_eq!(
        Accepting::start(server(), &bent).unwrap_err(),
        Error::Authentication
    );
    let (_, accepting) = Accepting::start(server(), msg1).unwrap();
    assert_eq!(
        accepting
            .finish(&SharedSecret::from_bytes([4; 32]), LIMITS, &mut OsEntropy)
            .unwrap_err(),
        Error::Authentication
    );
    // A first message for hqn/1 is not one for hqh/1.
    let mut hqn = HqnInitiator::new(server().public(), &mut OsEntropy).unwrap();
    let msg1 = hqn
        .write_message1(&StandIn, &hide::opening_payload(600, b"").unwrap())
        .unwrap();
    assert_eq!(
        Accepting::start(server(), &msg1).unwrap_err(),
        Error::Authentication
    );
}

#[test]
fn the_openings_answer_is_written_once_and_read_whole() {
    let (body, opening) = Opening::start(
        server().public(),
        &StandIn,
        600,
        b"",
        15_000,
        LIMITS.window,
        &mut OsEntropy,
    )
    .unwrap();
    let (want, connect, mut gateway) = accept(&body);
    assert_eq!(connect, b"");
    let answer = gateway.opening_answer(want, &mut OsEntropy).unwrap();
    assert_eq!(
        gateway.opening_answer(want, &mut OsEntropy).unwrap_err(),
        Error::Invalid("the opening is answered once")
    );

    // Cut short, bent, or for another opening: no session.
    let finish = |answer: &[u8]| {
        let (_, opening) = Opening::start(
            server().public(),
            &StandIn,
            600,
            b"",
            15_000,
            LIMITS.window,
            &mut OsEntropy,
        )
        .unwrap();
        opening.finish(answer).map(|_| ())
    };
    assert_eq!(
        finish(&answer).unwrap_err(),
        Error::Authentication,
        "another opening's answer"
    );
    assert_eq!(
        finish(&answer[..40]).unwrap_err(),
        Error::Malformed("opening answer too short")
    );
    let mut bent = answer.clone();
    bent[10] ^= 1;
    assert!(opening.finish(&bent).is_err());
}

#[test]
fn an_opening_answer_that_says_close_ends_the_session_as_it_starts() {
    let (body, opening) = Opening::start(
        server().public(),
        &StandIn,
        600,
        b"CONNECT",
        15_000,
        LIMITS.window,
        &mut OsEntropy,
    )
    .unwrap();
    let (want, _, mut gateway) = accept(&body);
    // The broker refused the CONNECT.
    gateway.close(3);
    let answer = gateway.opening_answer(want, &mut OsEntropy).unwrap();
    assert_eq!(answer.len(), 600);
    let client = opening.finish(&answer).unwrap();
    assert_eq!(client.closed(), Some(3));
}

#[test]
fn close_crosses_in_a_request_and_in_an_answer() {
    let (mut client, mut gateway) = opened();
    client.close(1);
    let (name, body) = client.request(100, 0, 100, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();
    let request = gateway.request(area).unwrap().unwrap();
    assert_eq!(gateway.closed(), Some(1));

    gateway.close(2);
    let answer = gateway.answer(&request, &mut OsEntropy).unwrap();
    assert!(client.answered(name, &answer).unwrap());
    assert_eq!(client.closed(), Some(2));
}

/// The `close` reasons an area says, read by the raw session at the other end.
fn closes(session: &mut Session, area: &[u8]) -> Vec<u8> {
    let chunks = session.open(area);
    assert_eq!(chunks.len(), 1);
    chunks[0]
        .records()
        .unwrap()
        .iter()
        .filter_map(|r| match r {
            Record::Close { reason } => Some(*reason),
            _ => None,
        })
        .collect()
}

#[test]
fn a_close_waits_for_a_body_with_room_for_it_and_is_said_once() {
    // The client's, in requests of the smallest size and then two bytes more.
    let (mut session, msg2, opening) = rogue_gateway();
    let ack = area(&mut session, &[Record::Ack { received: 0 }]);
    let mut client = opening
        .finish(&hide::opening_answer(&msg2, &ack).unwrap())
        .unwrap();
    let least = hide::SESSION_ID_LEN + hide::MIN_CHUNK_LEN + 15;
    let mut said = |client: &mut ClientEnd, size: usize| {
        let (_, body) = client.request(100, 0, size, &mut OsEntropy).unwrap();
        assert_eq!(body.len(), size);
        let (_, area) = hide::read_session_request(&body).unwrap();
        closes(&mut session, area)
    };
    client.close(1);
    assert_eq!(said(&mut client, least), [], "no room");
    assert_eq!(said(&mut client, least + 1), [], "no room");
    assert_eq!(said(&mut client, least + 2), [1]);
    assert_eq!(said(&mut client, least + 2), [], "said once");

    // The gateway's, in the opening's answer and in answers.
    let least = u32::try_from(hide::MIN_CHUNK_LEN + 9).unwrap();
    let (mut session, mut gateway) = rogue();
    let mut said = |gateway: &mut GatewayEnd, want: u32| {
        let wants = [
            Record::Ack { received: 0 },
            Record::Answer { want, hold: 0 },
        ];
        let request = gateway
            .request(&area(&mut session, &wants))
            .unwrap()
            .unwrap();
        let answer = gateway.answer(&request, &mut OsEntropy).unwrap();
        assert_eq!(answer.len(), usize::try_from(want).unwrap());
        closes(&mut session, &answer)
    };
    gateway.close(2);
    assert_eq!(said(&mut gateway, least), [], "no room");
    assert_eq!(said(&mut gateway, least + 2), [2]);
    assert_eq!(said(&mut gateway, least + 2), [], "said once");
}

#[test]
fn a_request_in_which_nothing_opens_leaves_the_session_untouched() {
    let (mut client, mut gateway) = opened();
    client.send(b"hello");
    let (_, body) = client.request(100, 0, 300, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();

    let mut bent = area.to_vec();
    bent[20] ^= 1;
    assert!(gateway.request(&bent).unwrap().is_none());
    assert!(gateway.request(&[]).unwrap().is_none());
    assert!(gateway.request(&[0; 300]).unwrap().is_none());
    assert_eq!(gateway.in_flight(), 0);

    // The request itself still opens, once.
    assert!(gateway.request(area).unwrap().is_some());
    assert_eq!(gateway.take(), b"hello");
    assert!(gateway.request(area).unwrap().is_none(), "a replay");
}

#[test]
fn a_seventeenth_request_is_not_opened() {
    let (mut client, mut gateway) = opened();
    let mut requests = vec![];
    for _ in 0..MAX_IN_FLIGHT {
        let (_, body) = client.request(100, 9, 100, &mut OsEntropy).unwrap();
        let (_, area) = hide::read_session_request(&body).unwrap();
        requests.push(gateway.request(area).unwrap().unwrap());
    }
    assert_eq!(
        client.request(100, 0, 100, &mut OsEntropy).unwrap_err(),
        Error::Invalid("too many requests in flight")
    );
    // The client counts one as failed and makes another; the gateway still
    // owes sixteen answers.
    client.failed(requests[0].name);
    let (_, body) = client.request(100, 0, 200, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();
    assert!(gateway.request(area).unwrap().is_none());
    // It was not opened: once an answer has left, the same body goes through.
    gateway.answer(&requests[1], &mut OsEntropy).unwrap();
    assert!(gateway.request(area).unwrap().is_some());
    // A request whose connection went away is owed nothing.
    gateway.dropped(requests[2].name);
    assert_eq!(gateway.in_flight(), 15);
}

#[test]
fn an_answer_in_which_nothing_opens_counts_as_a_failed_request() {
    let (mut client, mut gateway) = opened();
    client.send(b"hello");
    gateway.send(b"world");
    let (name, body) = client.request(200, 0, 200, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();
    let request = gateway.request(area).unwrap().unwrap();
    assert_eq!(gateway.take(), b"hello");
    let answer = gateway.answer(&request, &mut OsEntropy).unwrap();

    // What comes back is an error page of the right size.
    assert!(!client.answered(name, &vec![0x3c; answer.len()]).unwrap());
    assert_eq!(client.in_flight(), 0);
    assert_eq!(client.unsent(), 5, "its bytes wait for the next request");

    // The next request reports it, and the gateway sends its bytes again.
    let (name, body) = client.request(200, 0, 200, &mut OsEntropy).unwrap();
    let (_, area) = hide::read_session_request(&body).unwrap();
    let request = gateway.request(area).unwrap().unwrap();
    assert_eq!(gateway.take(), b"", "already delivered");
    let answer = gateway.answer(&request, &mut OsEntropy).unwrap();
    assert!(client.answered(name, &answer).unwrap());
    assert_eq!(client.take(), b"world");

    // The first answer, arriving after all, changes nothing.
    assert!(client.answered(99, &answer).is_ok_and(|opened| !opened));
}

#[test]
fn bodies_too_small_for_what_they_must_say_are_refused_before_a_number_is_used() {
    let (mut client, mut gateway) = opened();
    // A request holds the session id, an ack and the size of its answer.
    let least = hide::SESSION_ID_LEN + hide::MIN_CHUNK_LEN + 15;
    assert_eq!(
        client
            .request(100, 0, least - 1, &mut OsEntropy)
            .unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
    assert_eq!(
        client.request(100, 0, 3, &mut OsEntropy).unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
    let (name, body) = client.request(100, 0, least, &mut OsEntropy).unwrap();
    assert_eq!((name, body.len()), (0, least));
    let (_, area) = hide::read_session_request(&body).unwrap();
    assert!(gateway.request(area).unwrap().is_some());
}

#[test]
fn a_gateway_ends_the_session_of_a_client_that_breaks_the_rules() {
    let ask = |records: &[Record<'_>]| {
        let (mut session, mut gateway) = rogue();
        let area = area(&mut session, records);
        gateway.request(&area).unwrap_err()
    };
    let ack = Record::Ack { received: 0 };
    assert_eq!(
        ask(&[ack]),
        Error::Malformed("a request without the size of its answer")
    );
    let least = u32::try_from(hide::MIN_CHUNK_LEN + 9).unwrap();
    for want in [least - 1, LIMITS.max_want + 1] {
        assert_eq!(
            ask(&[ack, Record::Answer { want, hold: 0 }]),
            Error::Malformed("an answer of a size the gateway does not give")
        );
    }
    assert_eq!(
        ask(&[
            ack,
            Record::Answer { want: 100, hold: 0 },
            Record::Ack { received: 1 }
        ]),
        Error::Malformed("an acknowledgement for bytes never sent")
    );

    // Two chunks in one body, each asking for an answer.
    let (mut session, mut gateway) = rogue();
    let wants = [ack, Record::Answer { want: 100, hold: 0 }];
    let two = [area(&mut session, &wants), area(&mut session, &wants)].concat();
    assert_eq!(
        gateway.request(&two).unwrap_err(),
        Error::Malformed("a request says the size of its answer once")
    );

    // Sizes at the bounds are answered.
    for want in [least, LIMITS.max_want] {
        let (mut session, mut gateway) = rogue();
        let area = area(&mut session, &[ack, Record::Answer { want, hold: 0 }]);
        let request = gateway.request(&area).unwrap().unwrap();
        let answer = gateway.answer(&request, &mut OsEntropy).unwrap();
        assert_eq!(answer.len(), usize::try_from(want).unwrap());
    }
}

#[test]
fn a_body_with_more_data_records_than_an_honest_one_carries_ends_the_session() {
    let bytes = vec![b'x'; 2 * MAX_DATA_RECORDS];
    // One byte a record, in order: nothing is held out of order.
    let data = |from: usize, to: usize| -> Vec<Record<'_>> {
        (from..to)
            .map(|at| Record::Data {
                offset: u64::try_from(at).unwrap(),
                bytes: &bytes[at..=at],
            })
            .collect()
    };
    let asks = [
        Record::Ack { received: 0 },
        Record::Answer { want: 100, hold: 0 },
    ];
    let sealed = |session: &mut Session, records: &[Record<'_>]| {
        session.seal(records, 1024, &mut OsEntropy).unwrap().bytes
    };

    // As many as a body may carry, and in the next body as many again.
    let (mut session, mut gateway) = rogue();
    for from in [0, MAX_DATA_RECORDS] {
        let records = [&asks[..], &data(from, from + MAX_DATA_RECORDS)].concat();
        let request = gateway
            .request(&sealed(&mut session, &records))
            .unwrap()
            .unwrap();
        gateway.answer(&request, &mut OsEntropy).unwrap();
        assert_eq!(gateway.take().len(), MAX_DATA_RECORDS);
    }

    // One more, in one chunk or over two.
    let (mut session, mut gateway) = rogue();
    let records = [&asks[..], &data(0, MAX_DATA_RECORDS + 1)].concat();
    assert_eq!(
        gateway
            .request(&sealed(&mut session, &records))
            .unwrap_err(),
        Error::Malformed("too many data records in one body")
    );
    let (mut session, mut gateway) = rogue();
    let first = [&asks[..], &data(0, 40)].concat();
    let body = [
        sealed(&mut session, &first),
        sealed(&mut session, &data(40, MAX_DATA_RECORDS + 1)),
    ]
    .concat();
    assert_eq!(
        gateway.request(&body).unwrap_err(),
        Error::Malformed("too many data records in one body")
    );
}

/// A gateway made of the framing's pieces, to say what an honest one never
/// does: its session, the opening's answer without an area, and the client.
fn rogue_gateway() -> (Session, Vec<u8>, Opening) {
    let (body, opening) = Opening::start(
        server().public(),
        &StandIn,
        600,
        b"CONNECT",
        15_000,
        LIMITS.window,
        &mut OsEntropy,
    )
    .unwrap();
    let (_, msg1) = hide::read_opening_request(&body).unwrap();
    let mut responder = HqnResponder::for_carrier(hide::HQH, server());
    responder.read_message1(&StandIn, msg1).unwrap();
    let id = hide::new_session_id(&mut OsEntropy).unwrap();
    let (msg2, transport) = responder.write_message2(&id, &mut OsEntropy).unwrap();
    (Session::new(transport, id), msg2, opening)
}

#[test]
fn a_client_ends_the_session_of_a_gateway_that_breaks_the_rules() {
    // In the opening's answer.
    let (mut session, msg2, opening) = rogue_gateway();
    let bad = area(&mut session, &[Record::Ack { received: 5 }]);
    assert_eq!(
        opening
            .finish(&hide::opening_answer(&msg2, &bad).unwrap())
            .unwrap_err(),
        Error::Malformed("an acknowledgement for bytes never sent")
    );

    // In the answer to a request.
    let (mut session, msg2, opening) = rogue_gateway();
    let good = area(&mut session, &[Record::Ack { received: 0 }]);
    let mut client = opening
        .finish(&hide::opening_answer(&msg2, &good).unwrap())
        .unwrap();
    let (name, _) = client.request(200, 0, 200, &mut OsEntropy).unwrap();
    let bad = area(&mut session, &[Record::Lost { request: 0 }]);
    assert_eq!(
        client.answered(name, &bad).unwrap_err(),
        Error::Malformed("a record only the client sends")
    );
}

#[test]
fn the_ends_print_no_stream_bytes() {
    let (mut client, mut gateway) = opened();
    client.send(&[0xab; 20]);
    gateway.send(&[0xcd; 20]);
    for printed in [format!("{client:?}"), format!("{gateway:?}")] {
        assert!(printed.contains("Stream"), "{printed}");
        assert!(
            !printed.contains("171") && !printed.contains("205"),
            "{printed}"
        );
    }
    let limits = LIMITS;
    assert_eq!(format!("{limits:?}"), format!("{:?}", LIMITS.clone()));
}
