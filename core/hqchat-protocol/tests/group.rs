//! Group bodies: what a member seals for each other member, and every rule a
//! reader holds it to. The bytes here are built by hand, so each rule is
//! tested against the layout and not against the encoder's idea of it.

use hqchat_protocol::body::{Body, GROUP, TYPED};
use hqchat_protocol::group::{
    GroupBody, GroupContent, GroupId, GroupMessage, MAX_MEMBERS, MAX_NAME_BYTES, Roster,
    roster_hash,
};
use hqchat_protocol::media::{self, MediaKind, MediaPointer};
use hqchat_protocol::{Error, OsEntropy, PeerId};
use sha2::{Digest, Sha256};

const GID: [u8; 32] = [0x47; 32];
const ZERO: [u8; 32] = [0; 32];
const PREV: [u8; 32] = [0x50; 32];
const MESSAGE: u8 = 0;
const ROSTER: u8 = 1;
const LEAVE: u8 = 2;

fn id(n: u8) -> [u8; 32] {
    [n; 32]
}

fn peer(n: u8) -> PeerId {
    PeerId::from_bytes(&id(n))
}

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

/// `admin ‖ u16 n ‖ members ‖ lp(name) ‖ prevHash`, with `n` as given so a
/// test can lie about it.
fn raw_roster(
    admin: &[u8; 32],
    n: u16,
    members: &[[u8; 32]],
    name: &[u8],
    prev: &[u8; 32],
) -> Vec<u8> {
    let mut out = admin.to_vec();
    out.extend_from_slice(&n.to_be_bytes());
    for m in members {
        out.extend_from_slice(m);
    }
    out.extend_from_slice(&(name.len() as u32).to_be_bytes());
    out.extend_from_slice(name);
    out.extend_from_slice(prev);
    out
}

fn hash_of(version: u32, roster: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"hqchat/group/v1/roster");
    h.update(GID);
    h.update(version.to_be_bytes());
    h.update(roster);
    h.finalize().into()
}

/// A whole body: `0xFF ‖ 3 ‖ gid ‖ version ‖ rosterHash ‖ seq ‖ kind ‖ content`.
fn raw_group(version: u32, hash: &[u8; 32], seq: u32, kind: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![TYPED, GROUP];
    out.extend_from_slice(&GID);
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(hash);
    out.extend_from_slice(&seq.to_be_bytes());
    out.push(kind);
    out.extend_from_slice(content);
    out
}

/// A roster body whose hash field is right for the roster it carries.
fn raw_roster_body(version: u32, roster: &[u8]) -> Vec<u8> {
    raw_group(version, &hash_of(version, roster), 1, ROSTER, roster)
}

fn three_members(version: u32) -> Vec<u8> {
    let prev = if version == 1 { ZERO } else { PREV };
    raw_roster(
        &id(2),
        3,
        &[id(1), id(2), id(3)],
        "Les Amis".as_bytes(),
        &prev,
    )
}

fn group(bytes: &[u8]) -> GroupBody {
    match Body::decode(bytes) {
        Ok(Body::Group(g)) => g,
        other => panic!("not a group body: {other:?}"),
    }
}

fn refused(bytes: &[u8], why: &str) {
    assert!(
        matches!(Body::decode(bytes), Err(Error::Malformed(_))),
        "{why}: {:?}",
        Body::decode(bytes)
    );
}

fn round_trips(bytes: &[u8]) {
    assert_eq!(Body::decode(bytes).unwrap().encode().unwrap(), bytes);
}

// ---- What is accepted ----------------------------------------------------------

#[test]
fn a_text_message_round_trips() {
    let bytes = raw_group(4, &id(0xaa), 17, MESSAGE, "salut 👋".as_bytes());
    let g = group(&bytes);
    assert_eq!(g.gid, GroupId::from_bytes(GID));
    assert_eq!((g.version, g.seq), (4, 17));
    assert_eq!(g.roster_hash, id(0xaa));
    let GroupContent::Message(GroupMessage::Text(text)) = &g.content else {
        panic!("not text: {g:?}");
    };
    assert_eq!(text, "salut 👋");
    round_trips(&bytes);
}

#[test]
fn an_empty_text_message_is_a_text_message() {
    let bytes = raw_group(1, &id(0xaa), 0, MESSAGE, b"");
    assert!(matches!(
        group(&bytes).content,
        GroupContent::Message(GroupMessage::Text(t)) if t.is_empty()
    ));
    round_trips(&bytes);
}

#[test]
fn a_media_message_round_trips() {
    let inner = Body::Media(pointer()).encode().unwrap();
    let bytes = raw_group(2, &id(0xaa), 5, MESSAGE, &inner);
    let g = group(&bytes);
    let GroupContent::Message(GroupMessage::Media(p)) = &g.content else {
        panic!("not media: {g:?}");
    };
    assert_eq!((p.kind, p.width, p.height), (MediaKind::Image, 800, 600));
    round_trips(&bytes);
}

#[test]
fn a_roster_round_trips() {
    for version in [1, 2, u32::MAX] {
        let bytes = raw_roster_body(version, &three_members(version));
        let g = group(&bytes);
        let GroupContent::Roster(r) = &g.content else {
            panic!("not a roster: {g:?}");
        };
        assert_eq!(r.admin, peer(2));
        assert_eq!(r.members, [peer(1), peer(2), peer(3)]);
        assert_eq!(r.name, "Les Amis");
        assert_eq!(r.prev_hash, if version == 1 { ZERO } else { PREV });
        assert_eq!(g.roster_hash, roster_hash(&g.gid, version, r).unwrap());
        round_trips(&bytes);
    }
}

#[test]
fn a_leave_round_trips() {
    let bytes = raw_group(9, &id(0xaa), 3, LEAVE, b"");
    let g = group(&bytes);
    assert!(matches!(g.content, GroupContent::Leave));
    assert_eq!((g.version, g.seq, g.roster_hash), (9, 3, id(0xaa)));
    round_trips(&bytes);
}

#[test]
fn a_typed_value_encodes_to_the_layout() {
    let roster = Roster {
        admin: peer(2),
        members: vec![peer(1), peer(2), peer(3)],
        name: "Les Amis".into(),
        prev_hash: PREV,
    };
    let gid = GroupId::from_bytes(GID);
    let body = GroupBody::of_roster(gid, 2, 1, roster).unwrap();
    assert_eq!(
        Body::Group(body).encode().unwrap(),
        raw_roster_body(2, &three_members(2))
    );

    let text = GroupBody {
        gid,
        version: 4,
        roster_hash: id(0xaa),
        seq: 17,
        content: GroupContent::Message(GroupMessage::Text("salut".into())),
    };
    assert_eq!(
        Body::Group(text).encode().unwrap(),
        raw_group(4, &id(0xaa), 17, MESSAGE, b"salut")
    );
}

#[test]
fn no_group_body_reads_as_text() {
    let bytes = raw_group(1, &id(0xaa), 0, MESSAGE, b"hello");
    assert_eq!(bytes[0], TYPED);
    assert!(
        String::from_utf8(bytes).is_err(),
        "a client that only knows text must drop it"
    );
}

// ---- The roster hash -----------------------------------------------------------

#[test]
fn the_roster_hash_is_sha256_over_the_label_the_group_the_version_and_the_roster() {
    let gid = GroupId::from_bytes(GID);
    let roster = Roster {
        admin: peer(2),
        members: vec![peer(1), peer(2), peer(3)],
        name: "Les Amis".into(),
        prev_hash: PREV,
    };
    assert_eq!(
        roster_hash(&gid, 2, &roster).unwrap(),
        hash_of(2, &three_members(2))
    );
}

#[test]
fn the_roster_hash_changes_with_every_field() {
    let gid = GroupId::from_bytes(GID);
    let base = Roster {
        admin: peer(2),
        members: vec![peer(1), peer(2), peer(3)],
        name: "Les Amis".into(),
        prev_hash: PREV,
    };
    let h = roster_hash(&gid, 2, &base).unwrap();
    let with = |change: &dyn Fn(&mut Roster)| {
        let mut r = base.clone();
        change(&mut r);
        roster_hash(&gid, 2, &r).unwrap()
    };
    assert_ne!(
        h,
        roster_hash(&GroupId::from_bytes([0x48; 32]), 2, &base).unwrap()
    );
    assert_ne!(h, roster_hash(&gid, 3, &base).unwrap());
    assert_ne!(h, with(&|r| r.admin = peer(1)));
    assert_ne!(h, with(&|r| r.members = vec![peer(1), peer(2)]));
    assert_ne!(h, with(&|r| r.members = vec![peer(1), peer(2), peer(4)]));
    assert_ne!(h, with(&|r| r.name = "Les Amis!".into()));
    assert_ne!(h, with(&|r| r.prev_hash = id(0x51)));
}

#[test]
fn a_roster_that_breaks_a_rule_has_no_hash() {
    let gid = GroupId::from_bytes(GID);
    let unsorted = Roster {
        admin: peer(2),
        members: vec![peer(2), peer(1)],
        name: String::new(),
        prev_hash: ZERO,
    };
    assert!(matches!(
        roster_hash(&gid, 1, &unsorted),
        Err(Error::Invalid(_))
    ));
}

// ---- What is refused -----------------------------------------------------------

#[test]
fn version_zero_is_refused_for_every_kind() {
    refused(&raw_group(0, &id(0xaa), 1, MESSAGE, b"hi"), "message");
    refused(&raw_group(0, &id(0xaa), 1, LEAVE, b""), "leave");
    refused(&raw_group(0, &id(0xaa), 1, 200, b"later"), "a later kind");
    let roster = raw_roster(&id(2), 3, &[id(1), id(2), id(3)], b"", &ZERO);
    refused(&raw_roster_body(0, &roster), "roster");
}

#[test]
fn a_roster_has_one_to_thirty_two_members() {
    let ids: Vec<[u8; 32]> = (1..=33).map(id).collect();
    let one = raw_roster(&ids[0], 1, &ids[..1], b"", &ZERO);
    let full = raw_roster(&ids[0], 32, &ids[..32], b"", &ZERO);
    assert_eq!(MAX_MEMBERS, 32);
    for ok in [one, full] {
        round_trips(&raw_roster_body(1, &ok));
    }
    let none = raw_roster(&ids[0], 0, &[], b"", &ZERO);
    refused(&raw_roster_body(1, &none), "no members");
    let over = raw_roster(&ids[0], 33, &ids, b"", &ZERO);
    refused(&raw_roster_body(1, &over), "33 members");
}

#[test]
fn members_are_strictly_ascending() {
    let swapped = raw_roster(&id(2), 3, &[id(1), id(3), id(2)], b"", &ZERO);
    refused(&raw_roster_body(1, &swapped), "out of order");
    let twice = raw_roster(&id(2), 3, &[id(1), id(2), id(2)], b"", &ZERO);
    refused(&raw_roster_body(1, &twice), "a member twice");
    // The order is of the raw bytes, most significant first.
    let mut low = [0u8; 32];
    low[31] = 0xff;
    let mut high = [0u8; 32];
    high[0] = 1;
    round_trips(&raw_roster_body(
        1,
        &raw_roster(&low, 2, &[low, high], b"", &ZERO),
    ));
    refused(
        &raw_roster_body(1, &raw_roster(&low, 2, &[high, low], b"", &ZERO)),
        "byte order",
    );
}

#[test]
fn the_admin_is_a_member() {
    let outsider = raw_roster(&id(9), 3, &[id(1), id(2), id(3)], b"", &ZERO);
    refused(
        &raw_roster_body(1, &outsider),
        "an admin outside the roster",
    );
}

#[test]
fn the_name_is_utf8_of_at_most_64_bytes_and_may_be_empty() {
    assert_eq!(MAX_NAME_BYTES, 64);
    let named = |name: &[u8]| raw_roster_body(1, &raw_roster(&id(1), 1, &[id(1)], name, &ZERO));
    round_trips(&named(b""));
    round_trips(&named(&[b'a'; 64]));
    // 16 four-byte characters: 64 bytes.
    round_trips(&named("👋".repeat(16).as_bytes()));
    refused(&named(&[b'a'; 65]), "65 bytes");
    refused(&named(&[0xc3]), "not UTF-8");
    refused(&named(&[b'a', 0xff]), "not UTF-8");

    // A length that claims more than is there, or more than a name may be.
    let mut lying = named(b"abc");
    let at = lying.len() - 32 - 3 - 4;
    lying[at..at + 4].copy_from_slice(&u32::MAX.to_be_bytes());
    refused(&lying, "a length past the end");
}

/// One of each class a name may not hold, and what it may: the nearest
/// neighbours of each, and the path separators, which mean nothing in the
/// name of a group.
const NOT_IN_A_NAME: [char; 18] = [
    '\u{0}', '\n', '\u{1f}', '\u{7f}', '\u{85}', '\u{9f}', // control
    '\u{61c}', '\u{200e}', '\u{200f}', // bidirectional marks
    '\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}', // embeddings and overrides
    '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}', // isolates
];
const IN_A_NAME: [char; 12] = [
    ' ', '~', '\u{a0}', '\u{61b}', '\u{200d}', '\u{2029}', '\u{202f}', '\u{2065}', '\u{206a}',
    '👋', '/', '\\',
];

#[test]
fn the_name_holds_nothing_unsafe_to_display_and_may_hold_a_path_separator() {
    let named =
        |name: &str| raw_roster_body(1, &raw_roster(&id(1), 1, &[id(1)], name.as_bytes(), &ZERO));
    for c in NOT_IN_A_NAME {
        for name in [
            format!("{c}"),
            format!("Les{c}Amis"),
            format!("Les Amis{c}"),
        ] {
            refused(&named(&name), &format!("U+{:04X}", u32::from(c)));
            let roster = roster_of(1, &[1], &name, ZERO);
            assert!(
                matches!(
                    roster_hash(&GroupId::from_bytes(GID), 1, &roster),
                    Err(Error::Invalid(_))
                ),
                "U+{:04X} has no hash",
                u32::from(c)
            );
            unsendable(roster_body(1, roster), "a name that could disguise itself");
        }
    }
    for c in IN_A_NAME {
        round_trips(&named(&format!("Les{c}Amis")));
    }
    for name in ["Famille / Amis", "Famille \\ Amis", "/", "\\"] {
        round_trips(&named(name));
        let roster = roster_of(1, &[1], name, ZERO);
        assert!(roster_hash(&GroupId::from_bytes(GID), 1, &roster).is_ok());
    }
}

#[test]
fn the_previous_hash_is_zero_exactly_at_version_one() {
    let with = |version: u32, prev: &[u8; 32]| {
        raw_roster_body(version, &raw_roster(&id(1), 1, &[id(1)], b"", prev))
    };
    round_trips(&with(1, &ZERO));
    round_trips(&with(2, &PREV));
    refused(&with(1, &PREV), "a first roster with a previous one");
    refused(&with(2, &ZERO), "a later roster without a previous one");
    let mut one_bit = ZERO;
    one_bit[31] = 1;
    refused(&with(1, &one_bit), "a first roster with one bit set");
    round_trips(&with(2, &one_bit));
}

#[test]
fn a_roster_bodys_hash_is_the_hash_of_the_roster_it_carries() {
    let roster = three_members(2);
    let right = hash_of(2, &roster);
    round_trips(&raw_group(2, &right, 1, ROSTER, &roster));
    let mut wrong = right;
    wrong[0] ^= 1;
    refused(&raw_group(2, &wrong, 1, ROSTER, &roster), "a flipped bit");
    refused(
        &raw_group(2, &hash_of(3, &roster), 1, ROSTER, &roster),
        "the hash at another version",
    );
    // The same roster under another version hashes differently, so a body
    // moved to that version is refused too.
    refused(&raw_group(3, &right, 1, ROSTER, &roster), "another version");
}

#[test]
fn the_inner_body_is_text_or_media_and_nothing_else() {
    let message = |inner: &[u8]| raw_group(1, &id(0xaa), 1, MESSAGE, inner);
    let nested = raw_group(1, &id(0xaa), 1, MESSAGE, b"hi");
    refused(&message(&nested), "a group in a group");
    refused(
        &message(&raw_group(1, &id(0xaa), 1, 200, b"")),
        "a later group in a group",
    );
    refused(&message(&[TYPED, 2]), "an open");
    refused(&message(&[TYPED]), "typed without a type");
    refused(&message(&[TYPED, 0]), "the reserved type");
    refused(&message(&[TYPED, 1]), "media without a pointer");
    refused(&message(&[0xc3]), "text that is not UTF-8");
    let mut media = Body::Media(pointer()).encode().unwrap();
    media.push(0);
    refused(&message(&media), "a pointer with a trailing byte");
}

#[test]
fn a_leave_has_no_content() {
    refused(&raw_group(1, &id(0xaa), 1, LEAVE, &[0]), "one byte");
    refused(&raw_group(1, &id(0xaa), 1, LEAVE, b"bye"), "words");
}

#[test]
fn nothing_follows_a_roster_and_nothing_is_cut_short() {
    let roster = three_members(1);
    let mut longer = raw_roster_body(1, &roster);
    longer.push(0);
    refused(&longer, "a trailing byte");
    let whole = raw_roster_body(1, &roster);
    for cut in 2..whole.len() {
        refused(&whole[..cut], "cut short");
    }
    // A count that claims a member more than the bytes hold.
    let claims = raw_roster(&id(1), 4, &[id(1), id(2), id(3)], b"", &ZERO);
    refused(&raw_roster_body(1, &claims), "a missing member");
}

#[test]
fn groups_nested_ten_thousand_deep_are_refused_without_recursing() {
    let mut bytes = raw_group(1, &id(0xaa), 1, MESSAGE, b"hi");
    for _ in 0..10_000 {
        bytes = raw_group(1, &id(0xaa), 1, MESSAGE, &bytes);
    }
    refused(&bytes, "nested");
}

// ---- What a later version may add ----------------------------------------------

fn kept_as_it_came(bytes: &[u8]) {
    let Body::Unsupported { kind, bytes: rest } = Body::decode(bytes).unwrap() else {
        panic!("not unsupported: {:?}", Body::decode(bytes));
    };
    assert_eq!((kind, rest.as_slice()), (GROUP, &bytes[2..]));
    assert_eq!(
        Body::Unsupported { kind, bytes: rest }.encode().unwrap(),
        bytes
    );
}

#[test]
fn an_unknown_kind_is_kept_as_it_came() {
    for kind in [3, 4, 200, 255] {
        kept_as_it_came(&raw_group(7, &id(0xaa), 1, kind, b"from a later version"));
        kept_as_it_came(&raw_group(7, &id(0xaa), 1, kind, b""));
    }
}

#[test]
fn a_message_holding_a_body_from_a_later_version_is_kept_as_it_came() {
    let message = |inner: &[u8]| raw_group(1, &id(0xaa), 1, MESSAGE, inner);
    kept_as_it_came(&message(&[TYPED, 42, 1, 2, 3]));
    let current = Body::Media(pointer()).encode().unwrap();
    let mut later_version = current.clone();
    later_version[2] = 2;
    let mut later_kind = current;
    later_kind[3] = 200;
    kept_as_it_came(&message(&later_version));
    kept_as_it_came(&message(&later_kind));
}

#[test]
fn a_group_body_this_version_reads_cannot_be_sent_as_unsupported() {
    let readable = [
        raw_group(1, &id(0xaa), 1, MESSAGE, b"hi"),
        raw_group(1, &id(0xaa), 1, LEAVE, b""),
        raw_roster_body(1, &three_members(1)),
    ];
    let malformed = [
        raw_group(0, &id(0xaa), 1, 200, b""),
        raw_group(1, &id(0xaa), 1, LEAVE, b"x"),
        vec![TYPED, GROUP],
    ];
    for bytes in readable.iter().chain(&malformed) {
        let b = Body::Unsupported {
            kind: GROUP,
            bytes: bytes[2..].to_vec(),
        };
        assert!(matches!(b.encode(), Err(Error::Invalid(_))));
    }
}

// ---- What the encoder refuses --------------------------------------------------

fn roster_of(admin: u8, members: &[u8], name: &str, prev: [u8; 32]) -> Roster {
    Roster {
        admin: peer(admin),
        members: members.iter().map(|&m| peer(m)).collect(),
        name: name.into(),
        prev_hash: prev,
    }
}

fn unsendable(body: GroupBody, why: &str) {
    assert!(
        matches!(Body::Group(body).encode(), Err(Error::Invalid(_))),
        "{why}"
    );
}

fn roster_body(version: u32, roster: Roster) -> GroupBody {
    // The right hash wherever the roster has one, so each case fails for
    // its own rule alone.
    let gid = GroupId::from_bytes(GID);
    GroupBody {
        gid,
        version,
        roster_hash: roster_hash(&gid, version, &roster).unwrap_or(ZERO),
        seq: 1,
        content: GroupContent::Roster(roster),
    }
}

#[test]
fn the_encoder_refuses_what_the_decoder_refuses() {
    let gid = GroupId::from_bytes(GID);
    let plain = |version: u32, content: GroupContent| GroupBody {
        gid,
        version,
        roster_hash: id(0xaa),
        seq: 1,
        content,
    };
    unsendable(plain(0, GroupContent::Leave), "version 0");
    unsendable(
        plain(0, GroupContent::Message(GroupMessage::Text("hi".into()))),
        "version 0",
    );

    let everyone: Vec<u8> = (1..=33).collect();
    unsendable(roster_body(1, roster_of(1, &[], "", ZERO)), "no members");
    unsendable(
        roster_body(1, roster_of(1, &everyone, "", ZERO)),
        "33 members",
    );
    unsendable(
        roster_body(1, roster_of(1, &[2, 1], "", ZERO)),
        "out of order",
    );
    unsendable(
        roster_body(1, roster_of(1, &[1, 1], "", ZERO)),
        "a member twice",
    );
    unsendable(
        roster_body(1, roster_of(9, &[1, 2], "", ZERO)),
        "admin outside",
    );
    unsendable(
        roster_body(1, roster_of(1, &[1], &"a".repeat(65), ZERO)),
        "a long name",
    );
    unsendable(
        roster_body(1, roster_of(1, &[1], "", PREV)),
        "previous at 1",
    );
    unsendable(roster_body(2, roster_of(1, &[1], "", ZERO)), "none at 2");
    unsendable(roster_body(0, roster_of(1, &[1], "", ZERO)), "version 0");

    let mut wrong = roster_body(1, roster_of(1, &[1, 2], "ok", ZERO));
    wrong.roster_hash[5] ^= 0x10;
    unsendable(wrong, "a hash of another roster");

    assert!(matches!(
        GroupBody::of_roster(gid, 1, 1, roster_of(1, &[2, 1], "", ZERO)),
        Err(Error::Invalid(_))
    ));
}

// ---- Hostile bytes -------------------------------------------------------------

#[test]
fn mutated_group_bodies_never_panic_and_reencode_to_what_they_read() {
    let seeds = [
        raw_group(4, &id(0xaa), 17, MESSAGE, "salut 👋".as_bytes()),
        raw_group(
            2,
            &id(0xaa),
            5,
            MESSAGE,
            &Body::Media(pointer()).encode().unwrap(),
        ),
        raw_roster_body(1, &three_members(1)),
        raw_roster_body(2, &three_members(2)),
        raw_group(9, &id(0xaa), 3, LEAVE, b""),
        raw_group(7, &id(0xaa), 1, 200, b"later"),
    ];
    let mut x: u64 = 0x6709;
    let mut next = || {
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    };
    let mut accepted = 0;
    for round in 0..30_000 {
        let mut b = seeds[round % seeds.len()].clone();
        let i = (next() % b.len() as u64) as usize;
        match next() % 5 {
            0 => b[i] ^= 1 << (next() % 8),
            1 => b.truncate(i),
            2 => b.push(next() as u8),
            // The count and the kind after it.
            3 => b[70 + (next() % 5) as usize] = next() as u8,
            _ => {}
        }
        if let Ok(body) = Body::decode(&b) {
            accepted += 1;
            assert_eq!(body.encode().unwrap(), b);
        }
    }
    assert!(accepted > 1_000, "the seeds are read: {accepted}");
}
