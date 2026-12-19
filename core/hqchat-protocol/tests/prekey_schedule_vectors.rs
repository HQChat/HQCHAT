//! services/server/test/helpers/prekey-schedule-vectors.json: the protocol v3
//! schedule the TypeScript reference computed, rebuilt here from the chain
//! seed through HQC. Read in place, so both suites share one file.

use hqchat_protocol::prekey_schedule::{
    ChainState, PREKEY_COUNT, PREKEY_PERIOD_SECONDS, PREKEY_TREE_DEPTH, PrekeyTree, leaf, verify,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const VECTORS: &str =
    include_str!("../../../services/server/test/helpers/prekey-schedule-vectors.json");

fn h32(v: &Value) -> [u8; 32] {
    hex::decode(v.as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap()
}

#[test]
fn the_schedule_reproduces_from_its_chain_seed() {
    let v: Value = serde_json::from_str(VECTORS).unwrap();
    assert_eq!(v["version"], 1);
    assert_eq!(v["periodSeconds"], PREKEY_PERIOD_SECONDS);
    assert_eq!(v["treeDepth"], PREKEY_TREE_DEPTH);
    assert_eq!(v["prekeys"], PREKEY_COUNT);
    let s = &v["schedule"];

    let identity = hqc::keypair_from_seed(&hqc::Seed::from_bytes(h32(&s["identitySeed"]))).unwrap();
    assert_eq!(
        hex::encode(Sha256::digest(identity.public.as_bytes())),
        s["identityPkSha256"].as_str().unwrap()
    );

    let c0 = ChainState::from_bytes(h32(&s["c0"]));
    assert_eq!(c0.next().as_bytes(), &h32(&s["c1"]));
    let mt0 = c0.key_pair().unwrap();
    assert_eq!(
        hex::encode(Sha256::digest(mt0.public.as_bytes())),
        s["mtPk0Sha256"].as_str().unwrap()
    );

    let mut c = c0;
    let mut leaves = Vec::with_capacity(512);
    let mut mt5 = None;
    for i in 0..PREKEY_COUNT {
        let pair = c.key_pair().unwrap();
        leaves.push(leaf(i, &pair.public).unwrap());
        if i == 5 {
            mt5 = Some(pair.public);
        }
        c = c.next();
    }
    for (i, want) in s["leaves"].as_object().unwrap() {
        let i: usize = i.parse().unwrap();
        assert_eq!(leaves[i], h32(want), "leaf {i}");
    }

    let tree = PrekeyTree::from_leaves(&leaves).unwrap();
    assert_eq!(tree.root(), h32(&s["root"]));
    let path5: Vec<[u8; 32]> = s["path5"].as_array().unwrap().iter().map(h32).collect();
    assert_eq!(tree.path(5).unwrap().to_vec(), path5);
    assert!(verify(5, mt5.unwrap().as_bytes(), &path5, &tree.root()));
    assert!(
        !verify(5, mt0.public.as_bytes(), &path5, &tree.root()),
        "another period's key"
    );
}
