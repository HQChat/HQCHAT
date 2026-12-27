//! Every decoder that reads bytes off the network, fed mutations of real
//! frames (bit flips, truncations, extensions, rewritten length prefixes)
//! and random bytes: none may panic, and whatever one accepts must encode
//! back to what it read. A stable-toolchain stand-in for cargo-fuzz, which
//! needs nightly; deterministic, so a failure reproduces.

use hqchat_protocol::body::Body;
use hqchat_protocol::{envelope, handshake, hide, mqtt, mqtt_proof, noise};
use serde_json::Value;

/// A small deterministic generator (xorshift64*), so failures reproduce.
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

/// Mutations of `seed`: flips, truncations, extensions, overwritten spans.
fn mutations(seed: &[u8], rng: &mut Rng, count: usize) -> Vec<Vec<u8>> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let mut b = seed.to_vec();
        match rng.below(5) {
            0 if !b.is_empty() => {
                let i = rng.below(b.len());
                b[i] ^= 1 << rng.below(8);
            }
            1 => b.truncate(rng.below(b.len() + 1)),
            2 => b.extend((0..rng.below(64)).map(|_| rng.next() as u8)),
            3 if b.len() >= 4 => {
                let i = rng.below(b.len() - 3);
                b[i..i + 4].copy_from_slice(&(rng.next() as u32).to_be_bytes());
            }
            _ => b = (0..rng.below(256)).map(|_| rng.next() as u8).collect(),
        }
        out.push(b);
    }
    out
}

fn vector_bytes(file: &str, pick: impl Fn(&Value) -> Vec<String>) -> Vec<Vec<u8>> {
    let text = std::fs::read_to_string(format!(
        "{}/../../services/server/test/helpers/{file}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    pick(&serde_json::from_str(&text).unwrap())
        .into_iter()
        .map(|h| hex::decode(h).unwrap())
        .collect()
}

#[test]
fn the_frame_decoder_survives_mutations_of_every_vector_frame() {
    let seeds = vector_bytes("envelope-v4-vectors.json", |v| {
        v["cases"]
            .as_object()
            .unwrap()
            .values()
            .map(|c| c["frameHex"].as_str().unwrap().to_owned())
            .collect()
    });
    let mut rng = Rng(0x5eed_0001);
    for seed in &seeds {
        for m in mutations(seed, &mut rng, 400) {
            if let Ok((frame, aad)) = envelope::decode(&m) {
                assert_eq!(
                    envelope::encode(&frame).unwrap(),
                    m,
                    "accepted bytes must re-encode exactly"
                );
                assert!(m.starts_with(&aad));
            }
        }
    }
}

#[test]
fn the_handshake_decoder_survives_mutations() {
    let seeds = vector_bytes("handshake-vectors.json", |v| {
        vec![
            v["frames"]["challenge"]["frameHex"]
                .as_str()
                .unwrap()
                .to_owned(),
            v["frames"]["proof"]["frameHex"]
                .as_str()
                .unwrap()
                .to_owned(),
        ]
    });
    let mut rng = Rng(0x5eed_0002);
    for seed in &seeds {
        for m in mutations(seed, &mut rng, 1000) {
            if let Ok(frame) = handshake::decode(&m) {
                assert_eq!(handshake::encode(&frame).unwrap(), m);
            }
        }
    }
}

#[test]
fn the_mqtt_decoder_survives_mutated_streams() {
    let seeds: Vec<Vec<u8>> = {
        let text = include_str!("fixtures/mqtt-packet-9.0.2.json");
        let v: Value = serde_json::from_str(text).unwrap();
        v.as_object()
            .unwrap()
            .iter()
            .filter(|(k, val)| {
                !k.starts_with('_') && *k != "generator" && *k != "bigHead" && val.is_string()
            })
            .map(|(_, h)| hex::decode(h.as_str().unwrap()).unwrap())
            .collect()
    };
    let mut rng = Rng(0x5eed_0003);
    for seed in &seeds {
        for m in mutations(seed, &mut rng, 300) {
            let mut d = mqtt::Decoder::default();
            d.push(&m);
            while let Ok(Some(p)) = d.next_packet() {
                if matches!(p, mqtt::Packet::Oversized { .. }) {
                    continue;
                }
                let again = mqtt::encode(&p).expect("a decoded packet encodes");
                let mut back = mqtt::Decoder::default();
                back.push(&again);
                assert_eq!(back.next_packet().unwrap(), Some(p));
            }
        }
    }
}

#[test]
fn the_connect_password_parser_survives_mutations() {
    let text = std::fs::read_to_string(format!(
        "{}/../../services/server/test/helpers/mqtt-proof-vectors.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let v: Value = serde_json::from_str(&text).unwrap();
    let mut rng = Rng(0x5eed_0004);
    for c in v["cases"].as_array().unwrap() {
        let seed = c["connectField"].as_str().unwrap().as_bytes();
        for m in mutations(seed, &mut rng, 1000) {
            let Ok(s) = std::str::from_utf8(&m) else {
                continue;
            };
            if let Some(p) = mqtt_proof::parse_password(s) {
                assert_eq!(
                    mqtt_proof::format_password(&p),
                    s,
                    "one proof, one password"
                );
            }
        }
    }
}

#[test]
fn the_hqn_frame_reader_survives_any_stream() {
    let mut rng = Rng(0x5eed_0005);
    for _ in 0..500 {
        let mut r = noise::FrameReader::default();
        let stream: Vec<u8> = (0..rng.below(4096)).map(|_| rng.next() as u8).collect();
        for chunk in stream.chunks(rng.below(300) + 1) {
            r.push(chunk);
            while let Some(frame) = r.next_frame() {
                assert!(frame.len() <= noise::MAX_FRAME);
            }
        }
        assert!(r.pending() <= 2 + noise::MAX_FRAME);
    }
}

#[test]
fn the_body_decoder_survives_mutations_of_every_group_vector() {
    let seeds = vector_bytes("group-body-vectors.json", |v| {
        ["accepted", "kept", "refused"]
            .iter()
            .flat_map(|list| v[*list].as_array().unwrap())
            .map(|c| c["hex"].as_str().unwrap().to_owned())
            .collect()
    });
    assert!(seeds.len() >= 40);
    let mut rng = Rng(0x5eed_0006);
    let mut accepted = 0;
    for seed in &seeds {
        for m in mutations(seed, &mut rng, 400) {
            if let Ok(body) = Body::decode(&m) {
                accepted += 1;
                assert_eq!(body.encode().unwrap(), m, "re-encoding changed the body");
            }
        }
    }
    assert!(
        accepted > 500,
        "some mutations are still bodies: {accepted}"
    );
}

#[test]
fn the_hide_decoders_survive_mutations_of_every_vector_body() {
    // Records: whatever reads back encodes to a prefix of what was read,
    // since filler and unknown types end a chunk.
    let plaintexts = vector_bytes("hide-vectors.json", |v| {
        v["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["plaintextHex"].as_str().unwrap().to_owned())
            .collect()
    });
    let mut rng = Rng(0x5eed_0007);
    for seed in &plaintexts {
        for m in mutations(seed, &mut rng, 400) {
            if let Ok(records) = hide::read_records(&m) {
                let encoded = hide::encode_records(&records).unwrap();
                assert!(m.starts_with(&encoded));
            }
        }
    }

    // Bodies: an opening answer and sealed areas, read as each kind of body.
    // None of the readers holds a key here, so none may accept a chunk.
    let bodies = vector_bytes("hide-vectors.json", |v| {
        let mut out = vec![];
        for c in v["opening"].as_array().unwrap() {
            out.push(c["answerHex"].as_str().unwrap().to_owned());
            for name in ["up", "down"] {
                for chunk in c[name].as_array().unwrap() {
                    out.push(chunk["areaHex"].as_str().unwrap().to_owned());
                }
            }
        }
        out
    });
    for seed in &bodies {
        for m in mutations(seed, &mut rng, 200) {
            if let Ok((key_id, msg1)) = hide::read_opening_request(&m) {
                assert_eq!(key_id, m[1]);
                assert!(msg1.len() >= noise::msg1_length(4));
            }
            if let Ok((msg2, area)) = hide::read_opening_answer(&m) {
                assert_eq!(2 + msg2.len() + area.len(), m.len());
            }
            if let Some((id, area)) = hide::read_session_request(&m) {
                assert_eq!(id.len() + area.len(), m.len());
            }
            let _ = hide::read_opening_payload(&m);
            let _ = hide::read_session_id(&m);
        }
    }
}

#[test]
fn a_hide_session_opens_nothing_from_mutated_areas() {
    // The first opening's client chunks, as the gateway of another session
    // sees them, and as mutations: nothing opens, nothing panics, and the
    // session still opens its own chunk afterwards.
    let areas = vector_bytes("hide-vectors.json", |v| {
        v["reading"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|c| c["steps"].as_array().unwrap())
            .map(|s| s["areaHex"].as_str().unwrap().to_owned())
            .collect()
    });
    let state = noise::SymmetricState::new("hostile areas");
    let session = || {
        let (send, recv) = state.split();
        hide::Session::new(
            noise::Transport {
                send,
                recv,
                handshake_hash: state.h,
            },
            [3; hide::SESSION_ID_LEN],
        )
    };
    let peer = || {
        let (recv, send) = state.split();
        hide::Session::new(
            noise::Transport {
                send,
                recv,
                handshake_hash: state.h,
            },
            [3; hide::SESSION_ID_LEN],
        )
    };
    let mut receiver = session();
    let mut rng = Rng(0x5eed_0008);
    for seed in &areas {
        for m in mutations(seed, &mut rng, 100) {
            assert!(receiver.open(&m).is_empty());
        }
    }
    let own = peer()
        .seal(
            &[hide::Record::Ack { received: 1 }],
            64,
            &mut hqchat_protocol::OsEntropy,
        )
        .unwrap();
    for m in mutations(&own.bytes, &mut rng, 400) {
        if m != own.bytes && !m.starts_with(&own.bytes) {
            assert!(receiver.open(&m).is_empty(), "a changed chunk opened");
        }
    }
    assert_eq!(receiver.open(&own.bytes).len(), 1);
}
