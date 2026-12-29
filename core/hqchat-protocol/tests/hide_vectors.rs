//! hqh/1 framing against hide-vectors.json (shared with hide.test.ts), and
//! the rules docs/architecture/hide-transport.md states for the opening,
//! chunks, the replay window and records. The vector file is read in place.

use hqc::{Ciphertext, KeyPair, PublicKey, SecretKey, SharedSecret};
use hqchat_protocol::hide::{self, Record, ReplayWindow, Session};
use hqchat_protocol::noise::{self, HqnInitiator, HqnResponder, ServerStatic, X25519Secret};
use hqchat_protocol::{Entropy, Error, Kem};
use serde_json::Value;
use sha2::{Digest, Sha256};

const VECTORS: &str = include_str!("../../../services/server/test/helpers/hide-vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn h(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

/// A 64-bit field: the file writes those as decimal strings.
fn n(v: &Value) -> u64 {
    v.as_str().unwrap().parse().unwrap()
}

fn size(v: &Value) -> usize {
    usize::try_from(v.as_u64().unwrap()).unwrap()
}

/// Hands out pinned bytes in order: the draws the vectors fix.
struct Fixed(Vec<u8>);

impl Entropy for Fixed {
    fn fill(&mut self, buf: &mut [u8]) -> Result<(), Error> {
        if buf.len() > self.0.len() {
            return Err(Error::Entropy);
        }
        let rest = self.0.split_off(buf.len());
        buf.copy_from_slice(&self.0);
        self.0 = rest;
        Ok(())
    }
}

/// No draw at all: what a call that needs no randomness is given.
fn none() -> Fixed {
    Fixed(vec![])
}

/// The KEM with its one random draw pinned, as the vectors fix it.
struct PinnedKem {
    ct: Vec<u8>,
    ss: [u8; 32],
}

impl Kem for PinnedKem {
    fn generate_keypair(&self) -> Result<KeyPair, Error> {
        Err(Error::Invalid("not used"))
    }
    fn encapsulate(&self, _pk: &PublicKey) -> Result<(Ciphertext, SharedSecret), Error> {
        Ok((
            Ciphertext::from_bytes(&self.ct)?,
            SharedSecret::from_bytes(self.ss),
        ))
    }
    fn decapsulate(&self, _sk: &SecretKey, _ct: &Ciphertext) -> Result<SharedSecret, Error> {
        Ok(SharedSecret::from_bytes(self.ss))
    }
}

/// A record as the file writes it, owning its bytes.
#[derive(Debug)]
enum Written {
    Ack(u64),
    Data(u64, Vec<u8>),
    Answer(u32, u8),
    Lost(u64),
    Close(u8),
}

fn written(list: &Value) -> Vec<Written> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|r| match r["type"].as_str().unwrap() {
            "ack" => Written::Ack(n(&r["received"])),
            "data" => Written::Data(n(&r["offset"]), h(&r["bytesHex"])),
            "answer" => Written::Answer(
                u32::try_from(r["want"].as_u64().unwrap()).unwrap(),
                u8::try_from(r["hold"].as_u64().unwrap()).unwrap(),
            ),
            "lost" => Written::Lost(n(&r["request"])),
            "close" => Written::Close(u8::try_from(r["reason"].as_u64().unwrap()).unwrap()),
            other => panic!("a record type the test does not know: {other}"),
        })
        .collect()
}

fn records(list: &[Written]) -> Vec<Record<'_>> {
    list.iter()
        .map(|w| match w {
            Written::Ack(received) => Record::Ack {
                received: *received,
            },
            Written::Data(offset, bytes) => Record::Data {
                offset: *offset,
                bytes,
            },
            Written::Answer(want, hold) => Record::Answer {
                want: *want,
                hold: *hold,
            },
            Written::Lost(request) => Record::Lost { request: *request },
            Written::Close(reason) => Record::Close { reason: *reason },
        })
        .collect()
}

struct Opened {
    client: Session,
    gateway: Session,
    msg1: Vec<u8>,
    msg2: Vec<u8>,
    payload1: Vec<u8>,
}

fn server_of(c: &Value) -> ServerStatic {
    ServerStatic {
        key_id: u8::try_from(c["keyId"].as_u64().unwrap()).unwrap(),
        x25519: X25519Secret(h(&c["serverStaticPrivHex"]).try_into().unwrap()),
        hqc: KeyPair {
            public: PublicKey::from_bytes(&h(&c["serverHqcPublicHex"])).unwrap(),
            secret: SecretKey::from_bytes(&[0; hqc::SECRET_KEY_BYTES]).unwrap(),
        },
    }
}

fn kem_of(c: &Value) -> PinnedKem {
    PinnedKem {
        ct: h(&c["kemCiphertextHex"]),
        ss: h(&c["kemSharedSecretHex"]).try_into().unwrap(),
    }
}

/// Runs one pinned opening and returns both ends' sessions.
fn open(c: &Value) -> Opened {
    let kem = kem_of(c);
    let server = server_of(c);
    let mut initiator = HqnInitiator::for_carrier(
        hide::HQH,
        server.public(),
        &mut Fixed(h(&c["clientEphemeralPrivHex"])),
    )
    .unwrap();
    assert_eq!(initiator.opening(), [hide::HQH_VERSION, server.key_id]);
    let want = u32::try_from(c["want"].as_u64().unwrap()).unwrap();
    let payload1 = hide::opening_payload(want, &h(&c["connectHex"])).unwrap();
    let msg1 = initiator.write_message1(&kem, &payload1).unwrap();

    let mut responder = HqnResponder::for_carrier(hide::HQH, server);
    assert_eq!(responder.read_message1(&kem, &msg1).unwrap(), payload1);
    let id = hide::new_session_id(&mut Fixed(h(&c["sessionIdHex"]))).unwrap();
    let (msg2, down) = responder
        .write_message2(&id, &mut Fixed(h(&c["serverEphemeralPrivHex"])))
        .unwrap();
    let (payload2, up) = initiator.read_message2(&msg2).unwrap();
    assert_eq!(up.handshake_hash.to_vec(), h(&c["handshakeHashHex"]));
    let read = hide::read_session_id(&payload2).unwrap();
    assert_eq!(read, id);
    Opened {
        client: Session::new(up, read),
        gateway: Session::new(down, id),
        msg1,
        msg2,
        payload1,
    }
}

fn opened_numbers(session: &mut Session, area: &[u8]) -> Vec<u64> {
    session.open(area).iter().map(|k| k.n).collect()
}

#[test]
fn the_vector_file_is_for_this_version_of_the_carrier() {
    let v = vectors();
    assert_eq!(v["version"], 1);
    assert_eq!(v["protocolName"], noise::HQN_PROTOCOL_NAME);
    assert_eq!(v["prologueLabel"], hide::HQH_PROLOGUE_LABEL);
    assert_eq!(v["hqhVersion"], hide::HQH_VERSION);
    assert_eq!(v["opening"].as_array().unwrap().len(), 2);
    assert_eq!(hide::HQH.label, hide::HQH_PROLOGUE_LABEL);
    assert_eq!(noise::prologue(hide::HQH, 9), b"hqchat-hide/1\x01\x09");
    assert_eq!(noise::prologue(noise::HQN, 2), b"hqchat-noise/1\x01\x02");
    assert_eq!(hide::HQH.version, hide::HQH_VERSION);
}

#[test]
fn the_pinned_openings_reproduce_byte_for_byte() {
    for c in vectors()["opening"].as_array().unwrap() {
        let label = c["label"].as_str().unwrap();
        let mut o = open(c);
        assert_eq!(o.payload1, h(&c["payload1Hex"]), "{label}");
        let (want, connect) = hide::read_opening_payload(&o.payload1).unwrap();
        assert_eq!(u64::from(want), c["want"].as_u64().unwrap());
        assert_eq!(connect, h(&c["connectHex"]));
        assert_eq!(o.msg1.len(), size(&c["msg1Length"]), "{label}");
        assert_eq!(o.msg1.len(), noise::msg1_length(o.payload1.len()));

        let key_id = u8::try_from(c["keyId"].as_u64().unwrap()).unwrap();
        let request = hide::opening_request(
            key_id,
            &o.msg1,
            size(&c["requestSize"]),
            &mut Fixed(h(&c["requestTailHex"])),
        )
        .unwrap();
        assert_eq!(request.len(), size(&c["requestSize"]), "{label}");
        assert_eq!(
            hex::encode(Sha256::digest(&request)),
            c["requestSha256"],
            "{label}: the request"
        );
        assert_eq!(
            hide::read_opening_request(&request).unwrap(),
            (key_id, o.msg1.as_slice())
        );

        assert_eq!(o.msg2, h(&c["msg2Hex"]), "{label}: msg2");
        assert_eq!(o.msg2.len(), hide::MSG2_LEN);
        let answer_records = written(&c["answer"]["records"]);
        let room = size(&c["want"]) - hide::OPENING_ANSWER_HEAD;
        let sealed = o
            .gateway
            .seal(&records(&answer_records), room, &mut none())
            .unwrap();
        assert_eq!(sealed.n, 0);
        let answer = hide::opening_answer(&o.msg2, &sealed.bytes).unwrap();
        assert_eq!(answer, h(&c["answerHex"]), "{label}: the answer");
        assert_eq!(answer.len(), size(&c["want"]), "{label}: its size");
        let (msg2, area) = hide::read_opening_answer(&answer).unwrap();
        assert_eq!(msg2, o.msg2);
        let chunks = o.client.open(area);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].records().unwrap(), records(&answer_records));
    }
}

#[test]
fn the_pinned_chunks_reproduce_in_both_directions() {
    for c in vectors()["opening"].as_array().unwrap() {
        let label = c["label"].as_str().unwrap();
        let mut o = open(c);
        let answer_records = written(&c["answer"]["records"]);
        let room = size(&c["want"]) - hide::OPENING_ANSWER_HEAD;
        o.gateway
            .seal(&records(&answer_records), room, &mut none())
            .unwrap();
        for name in ["up", "down"] {
            let (from, to) = if name == "up" {
                (&mut o.client, &mut o.gateway)
            } else {
                (&mut o.gateway, &mut o.client)
            };
            for v in c[name].as_array().unwrap() {
                let list = written(&v["records"]);
                assert_eq!(from.next_number(), n(&v["n"]), "{label} {name}");
                let sealed = from
                    .seal(&records(&list), size(&v["room"]), &mut none())
                    .unwrap();
                assert_eq!(sealed.n, n(&v["n"]), "{label} {name}");
                assert_eq!(sealed.bytes, h(&v["areaHex"]), "{label} {name} {}", v["n"]);
                assert_eq!(sealed.bytes.len(), size(&v["room"]));
                let chunks = to.open(&sealed.bytes);
                assert_eq!(chunks.len(), 1, "{label} {name} {}", v["n"]);
                assert_eq!(chunks[0].n, sealed.n);
                assert_eq!(chunks[0].records().unwrap(), records(&list));
            }
        }
    }
}

#[test]
fn the_pinned_records_read_back_and_a_record_cut_short_is_refused() {
    for c in vectors()["records"].as_array().unwrap() {
        let label = c["label"].as_str().unwrap();
        let plaintext = h(&c["plaintextHex"]);
        if c["error"] == true {
            assert_eq!(
                hide::read_records(&plaintext),
                Err(Error::Malformed("a record runs past its chunk")),
                "{label}"
            );
            continue;
        }
        let list = written(&c["records"]);
        assert_eq!(
            hide::read_records(&plaintext).unwrap(),
            records(&list),
            "{label}"
        );
        if c["exact"] == true {
            let encoded = hide::encode_records(&records(&list)).unwrap();
            assert_eq!(encoded, plaintext, "{label}");
            let total: usize = records(&list).iter().map(Record::encoded_len).sum();
            assert_eq!(total, plaintext.len(), "{label}: the lengths add up");
        }
    }
}

#[test]
fn the_replay_window_accepts_each_number_once_and_none_below_the_window() {
    for c in vectors()["replay"].as_array().unwrap() {
        let mut w = ReplayWindow::default();
        for (i, step) in c["steps"].as_array().unwrap().iter().enumerate() {
            let number = n(&step["n"]);
            assert_eq!(
                w.fresh(number),
                step["fresh"].as_bool().unwrap(),
                "{}, step {i}",
                c["label"]
            );
            if w.fresh(number) {
                w.mark(number);
            }
        }
    }
}

#[test]
fn a_body_is_read_chunk_by_chunk_and_stops_where_the_specification_says() {
    let v = vectors();
    for c in v["reading"].as_array().unwrap() {
        let mut o = open(&v["opening"][0]);
        for (i, step) in c["steps"].as_array().unwrap().iter().enumerate() {
            let expected: Vec<u64> = step["opens"].as_array().unwrap().iter().map(n).collect();
            assert_eq!(
                opened_numbers(&mut o.gateway, &h(&step["areaHex"])),
                expected,
                "{}, step {i}",
                c["label"]
            );
        }
    }
}

#[test]
fn a_first_message_made_for_one_carrier_does_not_open_on_the_other() {
    let v = vectors();
    let c = &v["opening"][0];
    let kem = kem_of(c);
    let server = server_of(c);
    let payload = hide::opening_payload(512, b"connect").unwrap();

    let mut for_hqn =
        HqnInitiator::new(server.public(), &mut Fixed(h(&c["clientEphemeralPrivHex"]))).unwrap();
    assert_eq!(noise::HQN.label, noise::HQN_PROLOGUE_LABEL);
    let msg1 = for_hqn.write_message1(&kem, &payload).unwrap();
    let mut hide_responder = HqnResponder::for_carrier(hide::HQH, server.clone());
    assert_eq!(
        hide_responder.read_message1(&kem, &msg1),
        Err(Error::Authentication)
    );

    let mut for_hide = HqnInitiator::for_carrier(
        hide::HQH,
        server.public(),
        &mut Fixed(h(&c["clientEphemeralPrivHex"])),
    )
    .unwrap();
    let msg1 = for_hide.write_message1(&kem, &payload).unwrap();
    let mut hqn_responder = HqnResponder::new(server);
    assert_eq!(
        hqn_responder.read_message1(&kem, &msg1),
        Err(Error::Authentication)
    );
}

#[test]
fn an_area_is_exactly_the_room_given_whatever_the_records() {
    let v = vectors();
    let mut o = open(&v["opening"][0]);
    let list = [
        Record::Ack { received: 7 },
        Record::Answer {
            want: 4096,
            hold: 0,
        },
    ];
    let least = hide::MIN_CHUNK_LEN + hide::encode_records(&list).unwrap().len();
    assert_eq!(
        o.client.seal(&list, least - 1, &mut none()).unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
    assert_eq!(
        o.client
            .seal(&[], hide::MIN_CHUNK_LEN - 1, &mut none())
            .unwrap_err(),
        Error::Invalid("the records do not fit the body")
    );
    assert_eq!(o.client.next_number(), 0, "a refused seal uses no number");
    for room in [least, least + 1, least + 2, 1000, 70_000] {
        let sealed = o.client.seal(&list, room, &mut none()).unwrap();
        assert_eq!(sealed.bytes.len(), room);
        let chunks = o.gateway.open(&sealed.bytes);
        assert_eq!(chunks.len(), 1, "room {room}");
        assert_eq!(chunks[0].records().unwrap(), list, "room {room}");
    }
}

#[test]
fn room_past_the_largest_chunk_is_random_tail_and_the_chunk_still_opens() {
    let v = vectors();
    let mut o = open(&v["opening"][0]);
    let room = hide::CHUNK_HEADER_LEN + hide::MAX_CHUNK_CIPHERTEXT + 40;
    let sealed = o
        .client
        .seal(
            &[Record::Ack { received: 0 }],
            room,
            &mut Fixed(vec![0xaa; 40]),
        )
        .unwrap();
    assert_eq!(sealed.bytes.len(), room);
    assert_eq!(sealed.bytes[room - 40..], [0xaa; 40]);
    assert_eq!(opened_numbers(&mut o.gateway, &sealed.bytes), [0]);

    assert_eq!(
        o.client.seal(&[], room, &mut none()).unwrap_err(),
        Error::Entropy,
        "a tail is never left unfilled"
    );
    assert_eq!(o.client.next_number(), 1, "and that seal used no number");
}

#[test]
fn a_chunk_opens_once_only_in_its_session_and_only_unchanged() {
    let v = vectors();
    let mut a = open(&v["opening"][0]);
    let mut b = open(&v["opening"][1]);
    let sealed = a
        .client
        .seal(&[Record::Ack { received: 0 }], 64, &mut none())
        .unwrap()
        .bytes;
    assert!(b.gateway.open(&sealed).is_empty(), "another session's keys");

    let mut flipped = sealed.clone();
    flipped[20] ^= 1;
    assert!(a.gateway.open(&flipped).is_empty(), "a changed byte");
    let mut renumbered = sealed.clone();
    renumbered[7] ^= 1;
    assert!(a.gateway.open(&renumbered).is_empty(), "a changed number");
    let mut reserved = sealed.clone();
    reserved[..8].copy_from_slice(&u64::MAX.to_be_bytes());
    assert!(a.gateway.open(&reserved).is_empty(), "the reserved number");
    let mut no_tag = sealed[..hide::CHUNK_HEADER_LEN + 15].to_vec();
    no_tag[8..11].copy_from_slice(&[0, 0, 15]);
    no_tag.extend_from_slice(&[0; 16]);
    assert!(a.gateway.open(&no_tag).is_empty(), "shorter than a tag");

    assert_eq!(opened_numbers(&mut a.gateway, &sealed), [0]);
    assert!(a.gateway.open(&sealed).is_empty(), "the same chunk again");
    assert!(a.client.open(&sealed).is_empty(), "its own direction");

    // The same session keys under another session id: the id is authenticated.
    let c = &v["opening"][0];
    let mut again = open(c);
    let mut other_id = *again.gateway.id();
    other_id[0] ^= 1;
    let kem = kem_of(c);
    let mut initiator = HqnInitiator::for_carrier(
        hide::HQH,
        server_of(c).public(),
        &mut Fixed(h(&c["clientEphemeralPrivHex"])),
    )
    .unwrap();
    let msg1 = initiator
        .write_message1(&kem, &h(&c["payload1Hex"]))
        .unwrap();
    let mut responder = HqnResponder::for_carrier(hide::HQH, server_of(c));
    responder.read_message1(&kem, &msg1).unwrap();
    let (_, down) = responder
        .write_message2(
            &h(&c["sessionIdHex"]),
            &mut Fixed(h(&c["serverEphemeralPrivHex"])),
        )
        .unwrap();
    let mut misnamed = Session::new(down, other_id);
    let fresh = again
        .client
        .seal(&[Record::Ack { received: 0 }], 64, &mut none())
        .unwrap()
        .bytes;
    assert!(misnamed.open(&fresh).is_empty(), "another session id");
    assert_eq!(opened_numbers(&mut again.gateway, &fresh), [0]);
}

#[test]
fn the_openings_fields_are_bounded() {
    assert_eq!(
        hide::opening_payload(1, &vec![0; hide::MAX_CONNECT + 1]),
        Err(Error::Invalid("CONNECT too large"))
    );
    assert_eq!(
        hide::read_opening_payload(&[0; 3]),
        Err(Error::Malformed("opening payload too short"))
    );
    assert_eq!(
        hide::read_opening_payload(&vec![0; 4 + hide::MAX_CONNECT + 1]),
        Err(Error::Malformed("CONNECT too large"))
    );
    assert_eq!(
        hide::read_opening_payload(&[0, 0, 1, 0]).unwrap(),
        (256, &[][..])
    );

    assert_eq!(
        hide::read_session_id(&[0; 15]),
        Err(Error::Malformed("a session id is 16 bytes"))
    );
    assert_eq!(
        hide::read_session_id(&[0; 17]),
        Err(Error::Malformed("a session id is 16 bytes"))
    );
    assert_eq!(hide::new_session_id(&mut none()), Err(Error::Entropy));

    let msg1 = vec![1u8; noise::msg1_length(4 + 20)];
    assert_eq!(
        hide::opening_request(1, &msg1, 4 + msg1.len() - 1, &mut none()),
        Err(Error::Invalid("the body is smaller than the first message"))
    );
    assert_eq!(
        hide::opening_request(1, &vec![0; 65_536], 70_000, &mut none()),
        Err(Error::Invalid("frame too large"))
    );
    assert_eq!(
        hide::opening_request(1, &msg1, 4 + msg1.len() + 9, &mut none()),
        Err(Error::Entropy)
    );
    let body = hide::opening_request(7, &msg1, 4 + msg1.len() + 9, &mut Fixed(vec![2; 9])).unwrap();
    let [hi, lo] = u16::try_from(msg1.len()).unwrap().to_be_bytes();
    assert_eq!(body[..4], [1, 7, hi, lo]);
    assert_eq!(body[body.len() - 9..], [2; 9]);
    assert_eq!(
        hide::read_opening_request(&body).unwrap(),
        (7, msg1.as_slice())
    );
    assert_eq!(
        hide::read_opening_request(&body[..3]),
        Err(Error::Malformed("opening too short"))
    );
    assert_eq!(
        hide::read_opening_request(&body[..body.len() - 10]),
        Err(Error::Malformed("opening too short"))
    );
    let mut other = body.clone();
    other[0] = 2;
    assert_eq!(
        hide::read_opening_request(&other),
        Err(Error::Malformed("unknown version"))
    );
    let short = [&[1u8, 1, 0, 10][..], &[0; 10]].concat();
    assert_eq!(
        hide::read_opening_request(&short),
        Err(Error::Malformed("not the length of a first message"))
    );
    let longest = noise::msg1_length(4 + hide::MAX_CONNECT);
    let mut long = vec![0u8; 4 + longest + 1];
    long[0] = 1;
    long[2..4].copy_from_slice(&u16::try_from(longest + 1).unwrap().to_be_bytes());
    assert_eq!(
        hide::read_opening_request(&long),
        Err(Error::Malformed("not the length of a first message"))
    );
    long[2..4].copy_from_slice(&u16::try_from(longest).unwrap().to_be_bytes());
    assert_eq!(hide::read_opening_request(&long).unwrap().1.len(), longest);

    assert_eq!(
        hide::opening_answer(&vec![0; 65_536], &[]),
        Err(Error::Invalid("frame too large"))
    );
    assert_eq!(
        hide::read_opening_answer(&[0]),
        Err(Error::Malformed("opening answer too short"))
    );
    assert_eq!(
        hide::read_opening_answer(&[0, 9, 1, 2]),
        Err(Error::Malformed("opening answer too short"))
    );
}

#[test]
fn a_session_request_is_the_id_and_then_the_area() {
    let id = [9u8; hide::SESSION_ID_LEN];
    let body = hide::session_request(&id, b"area");
    assert_eq!(body.len(), hide::SESSION_ID_LEN + 4);
    assert_eq!(hide::read_session_request(&body), Some((&id, &b"area"[..])));
    assert_eq!(
        hide::read_session_request(&body[..hide::SESSION_ID_LEN - 1]),
        None
    );
    assert_eq!(
        hide::read_session_request(&id),
        Some((&id, &[][..])),
        "an id and nothing else"
    );
}

#[test]
fn records_refuse_fields_that_do_not_fit() {
    let most = vec![0u8; hide::MAX_DATA];
    let list = [Record::Data {
        offset: u64::MAX,
        bytes: &most,
    }];
    let encoded = hide::encode_records(&list).unwrap();
    assert_eq!(encoded.len(), list[0].encoded_len());
    assert_eq!(hide::read_records(&encoded).unwrap(), list);

    let over = vec![0u8; hide::MAX_DATA + 1];
    let list = [Record::Data {
        offset: 0,
        bytes: &over,
    }];
    assert_eq!(
        hide::encode_records(&list),
        Err(Error::Invalid("a data record carries at most 65535 bytes"))
    );
    let v = vectors();
    let mut o = open(&v["opening"][0]);
    assert_eq!(
        o.client.seal(&list, 70_000, &mut none()).unwrap_err(),
        Error::Invalid("a data record carries at most 65535 bytes")
    );
}

#[test]
fn a_session_prints_no_key() {
    let v = vectors();
    let o = open(&v["opening"][0]);
    let printed = format!("{:?}", o.client);
    assert!(printed.contains("Session"), "{printed}");
    assert!(!printed.contains("key: Some"), "{printed}");
    let sealed = hide::Sealed {
        n: 3,
        bytes: vec![1],
    };
    assert!(format!("{sealed:?}").contains("n: 3"));
    let chunk = hide::Chunk {
        n: 4,
        plaintext: vec![],
    };
    assert!(format!("{chunk:?}").contains("n: 4"));
    assert_eq!(chunk.clone(), chunk);
    assert!(format!("{:?}", ReplayWindow::default()).contains("ReplayWindow"));
    assert!(format!("{:?}", hide::HQH).contains("hqchat-hide/1"));
}
