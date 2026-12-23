//! services/server/test/helpers/group-body-vectors.json, as
//! group-body.test.ts asserts it against the TypeScript reference. Read in
//! place, so both implementations answer to one copy.

use hqchat_protocol::body::{Body, GROUP, TYPED};
use hqchat_protocol::group::{
    GroupBody, GroupContent, GroupId, GroupMessage, MAX_MEMBERS, MAX_NAME_BYTES, Roster,
    roster_hash,
};
use hqchat_protocol::media::MediaPointer;
use hqchat_protocol::{Error, PeerId};
use serde_json::Value;

const VECTORS: &str = include_str!("../../../services/server/test/helpers/group-body-vectors.json");

/// Every rule a reader enforces; each must have a vector.
const RULES: [&str; 11] = [
    "version",
    "members",
    "order",
    "admin",
    "name",
    "prevHash",
    "rosterHash",
    "inner",
    "leave",
    "trailing",
    "truncated",
];

fn vectors() -> Value {
    let v: Value = serde_json::from_str(VECTORS).unwrap();
    assert_eq!(v["version"], 1);
    assert_eq!(v["type"], GROUP);
    assert_eq!(v["rosterLabel"], "hqchat/group/v1/roster");
    assert_eq!(v["maxMembers"], MAX_MEMBERS);
    assert_eq!(v["maxNameBytes"], MAX_NAME_BYTES);
    v
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn bytes(v: &Value) -> Vec<u8> {
    hex::decode(s(v)).unwrap()
}

fn array(v: &Value) -> [u8; 32] {
    bytes(v).try_into().unwrap()
}

fn number(v: &Value) -> u32 {
    u32::try_from(v.as_u64().unwrap()).unwrap()
}

fn cases<'a>(v: &'a Value, list: &str) -> &'a Vec<Value> {
    v[list].as_array().unwrap()
}

fn roster_of(v: &Value) -> Roster {
    assert_eq!(
        hex::encode(s(&v["name"])),
        s(&v["nameHex"]),
        "the name's bytes"
    );
    Roster {
        admin: PeerId::parse(s(&v["admin"])).unwrap(),
        members: v["members"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| PeerId::parse(s(m)).unwrap())
            .collect(),
        name: s(&v["name"]).to_owned(),
        prev_hash: array(&v["prevHash"]),
    }
}

/// The typed value a vector's fields describe.
fn group_of(v: &Value) -> GroupBody {
    let content = match s(&v["kind"]) {
        "roster" => GroupContent::Roster(roster_of(&v["roster"])),
        "leave" => GroupContent::Leave,
        "message" => GroupContent::Message(match v.get("text") {
            Some(text) => GroupMessage::Text(s(text).to_owned()),
            None => GroupMessage::Media(MediaPointer::decode(&bytes(&v["pointerHex"])).unwrap()),
        }),
        other => panic!("a kind this test does not know: {other}"),
    };
    GroupBody {
        gid: GroupId::from_bytes(array(&v["gid"])),
        version: number(&v["version"]),
        roster_hash: array(&v["rosterHash"]),
        seq: number(&v["seq"]),
        content,
    }
}

#[test]
fn every_roster_has_the_pinned_hash() {
    let v = vectors();
    let rosters = cases(&v, "rosters");
    assert!(rosters.len() >= 4);
    for c in rosters {
        let label = s(&c["label"]);
        let gid = GroupId::from_bytes(array(&c["gid"]));
        let hash = roster_hash(&gid, number(&c["version"]), &roster_of(c)).unwrap();
        assert_eq!(hex::encode(hash), c["hash"], "{label}");
    }
}

#[test]
fn every_accepted_body_decodes_to_its_fields_and_encodes_to_its_bytes() {
    let v = vectors();
    let accepted = cases(&v, "accepted");
    assert!(accepted.len() >= 8);
    let mut kinds = std::collections::BTreeSet::new();
    for c in accepted {
        let label = s(&c["label"]);
        let wire = bytes(&c["hex"]);
        let expected = group_of(c);
        let Body::Group(read) = Body::decode(&wire).unwrap() else {
            panic!("{label}: not a group body");
        };
        assert_eq!(read.gid, expected.gid, "{label}: gid");
        assert_eq!(read.version, expected.version, "{label}: version");
        assert_eq!(read.roster_hash, expected.roster_hash, "{label}: hash");
        assert_eq!(read.seq, expected.seq, "{label}: seq");
        match (&read.content, &expected.content) {
            (GroupContent::Roster(a), GroupContent::Roster(b)) => assert_eq!(a, b, "{label}"),
            (GroupContent::Leave, GroupContent::Leave) => {}
            (
                GroupContent::Message(GroupMessage::Text(a)),
                GroupContent::Message(GroupMessage::Text(b)),
            ) => assert_eq!(a, b, "{label}"),
            (
                GroupContent::Message(GroupMessage::Media(a)),
                GroupContent::Message(GroupMessage::Media(b)),
            ) => assert_eq!(a.encode().unwrap(), b.encode().unwrap(), "{label}"),
            (a, b) => panic!("{label}: read {a:?}, expected {b:?}"),
        }
        assert_eq!(
            Body::Group(read).encode().unwrap(),
            wire,
            "{label}: re-encoded"
        );
        assert_eq!(
            Body::Group(expected).encode().unwrap(),
            wire,
            "{label}: encoded from its fields"
        );
        kinds.insert(s(&c["kind"]).to_owned());
    }
    assert_eq!(kinds.len(), 3, "a message, a roster and a leave: {kinds:?}");
}

#[test]
fn every_body_from_a_later_version_is_kept_as_it_came() {
    let v = vectors();
    let kept = cases(&v, "kept");
    assert!(kept.len() >= 4);
    for c in kept {
        let label = s(&c["label"]);
        let wire = bytes(&c["hex"]);
        assert_eq!(wire[..2], [TYPED, GROUP], "{label}");
        let Body::Unsupported { kind, bytes: rest } = Body::decode(&wire).unwrap() else {
            panic!("{label}: not kept");
        };
        assert_eq!((kind, rest.as_slice()), (GROUP, &wire[2..]), "{label}");
        assert_eq!(
            Body::Unsupported { kind, bytes: rest }.encode().unwrap(),
            wire,
            "{label}"
        );
    }
}

#[test]
fn every_refused_body_is_refused_and_every_rule_has_one() {
    let v = vectors();
    let mut rules = std::collections::BTreeSet::new();
    for c in cases(&v, "refused") {
        let (rule, label) = (s(&c["rule"]), s(&c["label"]));
        let wire = bytes(&c["hex"]);
        assert!(
            matches!(Body::decode(&wire), Err(Error::Malformed(_))),
            "{rule}: {label}: {:?}",
            Body::decode(&wire)
        );
        // And it cannot be sent as a body this version merely cannot read.
        let unread = Body::Unsupported {
            kind: GROUP,
            bytes: wire[2..].to_vec(),
        };
        assert!(
            matches!(unread.encode(), Err(Error::Invalid(_))),
            "{rule}: {label}"
        );
        rules.insert(rule.to_owned());
    }
    let expected: std::collections::BTreeSet<String> =
        RULES.iter().map(|r| (*r).to_owned()).collect();
    assert_eq!(rules, expected);
}

#[test]
fn every_class_of_character_a_name_may_not_hold_has_a_refused_vector() {
    let v = vectors();
    let labels: Vec<&str> = cases(&v, "refused")
        .iter()
        .filter(|c| c["rule"] == "name")
        .map(|c| s(&c["label"]))
        .collect();
    for what in [
        "a control character",
        "a bidirectional mark",
        "a bidirectional embedding or override",
        "a bidirectional isolate",
    ] {
        assert!(labels.iter().any(|l| l.starts_with(what)), "{what}");
    }
}

#[test]
fn a_path_separator_in_a_name_is_accepted() {
    let v = vectors();
    for separator in ['/', '\\'] {
        let c = cases(&v, "accepted")
            .iter()
            .find(|c| c["kind"] == "roster" && s(&c["roster"]["name"]).contains(separator))
            .unwrap_or_else(|| panic!("no accepted roster named with {separator:?}"));
        assert!(matches!(
            Body::decode(&bytes(&c["hex"])),
            Ok(Body::Group(_))
        ));
    }
}
