//! Message bodies: text stays byte for byte what clients before media wrote,
//! and nothing typed can pass for text.

use hqchat_protocol::OsEntropy;
use hqchat_protocol::body::{Body, TYPED};
use hqchat_protocol::media::{self, MediaKind, MediaPointer};

fn pointer() -> MediaPointer {
    let (secret, sealed) = media::seal(&[7u8; 3000], &mut OsEntropy).unwrap();
    MediaPointer {
        kind: MediaKind::Image,
        blob_id: [3; 32],
        secret,
        blob: sealed.blob_ref(),
        delete_token: [4; 32].into(),
        width: 800,
        height: 600,
        duration_ms: 0,
        preview: vec![9; 40],
        name: String::new(),
    }
}

#[test]
fn text_is_its_utf8_bytes_and_nothing_else() {
    for text in ["", "hello", "héllo 👋", "\u{0}"] {
        let bytes = Body::Text(text.into()).encode().unwrap();
        assert_eq!(bytes, text.as_bytes());
        match Body::decode(&bytes).unwrap() {
            Body::Text(t) => assert_eq!(t, text),
            other => panic!("{other:?}"),
        }
    }
}

#[test]
fn text_that_is_not_utf8_is_refused() {
    assert!(Body::decode(&[0xc3]).is_err());
    assert!(Body::decode(&[b'a', 0xff]).is_err());
}

#[test]
fn no_typed_body_reads_as_text() {
    let bodies = [
        Body::Media(pointer()).encode().unwrap(),
        Body::Open.encode().unwrap(),
        Body::Unsupported {
            kind: 9,
            bytes: b"later".to_vec(),
        }
        .encode()
        .unwrap(),
    ];
    for b in bodies {
        assert_eq!(b[0], TYPED);
        assert!(
            String::from_utf8(b).is_err(),
            "a client that only knows text must drop it"
        );
    }
}

#[test]
fn a_media_body_round_trips() {
    let p = pointer();
    let bytes = Body::Media(p).encode().unwrap();
    let Body::Media(q) = Body::decode(&bytes).unwrap() else {
        panic!("not media");
    };
    assert_eq!(q.kind, MediaKind::Image);
    assert_eq!((q.width, q.height), (800, 600));
    assert_eq!(Body::Media(q).encode().unwrap(), bytes);
}

#[test]
fn an_open_body_is_two_bytes_and_carries_nothing() {
    assert_eq!(Body::Open.encode().unwrap(), [TYPED, 2]);
    assert!(matches!(Body::decode(&[TYPED, 2]), Ok(Body::Open)));
    assert!(Body::decode(&[TYPED, 2, 0]).is_err());
}

#[test]
fn an_unknown_type_is_kept_as_it_came() {
    let bytes = [TYPED, 42, 1, 2, 3];
    let Body::Unsupported { kind, bytes: rest } = Body::decode(&bytes).unwrap() else {
        panic!("not unsupported");
    };
    assert_eq!((kind, rest.as_slice()), (42, &[1u8, 2, 3][..]));
    assert_eq!(
        Body::Unsupported { kind, bytes: rest }.encode().unwrap(),
        bytes
    );
}

#[test]
fn a_pointer_of_a_later_version_or_kind_is_kept_as_it_came() {
    let current = Body::Media(pointer()).encode().unwrap();
    let mut later_version = current.clone();
    later_version[2] = 2;
    let mut later_kind = current.clone();
    later_kind[3] = 200;
    for bytes in [later_version, later_kind] {
        let Body::Unsupported { kind, bytes: rest } = Body::decode(&bytes).unwrap() else {
            panic!("not unsupported");
        };
        assert_eq!((kind, rest.as_slice()), (1, &bytes[2..]));
        assert_eq!(
            Body::Unsupported { kind, bytes: rest }.encode().unwrap(),
            bytes
        );
    }
}

#[test]
fn malformed_typed_bodies_are_refused() {
    assert!(Body::decode(&[TYPED]).is_err(), "no type");
    assert!(Body::decode(&[TYPED, 0]).is_err(), "reserved");
    assert!(
        Body::decode(&[TYPED, 1]).is_err(),
        "media without a pointer"
    );
    let mut media = Body::Media(pointer()).encode().unwrap();
    media.push(0);
    assert!(
        Body::decode(&media).is_err(),
        "a pointer with a trailing byte"
    );
}

#[test]
fn a_known_type_cannot_be_sent_as_unsupported() {
    for kind in [0, 1, 2] {
        let b = Body::Unsupported {
            kind,
            bytes: vec![],
        };
        assert!(b.encode().is_err(), "type {kind}");
    }
    let current = Body::Media(pointer()).encode().unwrap();
    let b = Body::Unsupported {
        kind: 1,
        bytes: current[2..].to_vec(),
    };
    assert!(b.encode().is_err(), "a pointer this version reads");
}

#[test]
fn mutated_bodies_never_panic_and_reencode_to_what_they_read() {
    let seed = Body::Media(pointer()).encode().unwrap();
    let mut x: u64 = 0x0b0d;
    let mut next = || {
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    };
    for _ in 0..5_000 {
        let mut b = seed.clone();
        let i = (next() % b.len() as u64) as usize;
        match next() % 3 {
            0 => b[i] ^= 1 << (next() % 8),
            1 => b.truncate(i),
            _ => b[1] = next() as u8,
        }
        if let Ok(body) = Body::decode(&b) {
            assert_eq!(body.encode().unwrap(), b);
        }
    }
}
