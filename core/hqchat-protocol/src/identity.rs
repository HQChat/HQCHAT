//! Client ids, 64 hex chars. Protocol v3 names a client by its identity
//! record:
//!
//! ```text
//! record = pk (7237) ‖ prekeyRoot (32) ‖ u64(epoch)      7,277 bytes
//! id     = SHA-256("hqchat/v3/id" ‖ record)
//! ```
//!
//! so the id commits to the HQC identity key and to every weekly prekey of
//! its schedule (see [`crate::prekey_schedule`]). The v2 rule, a digest of the
//! key's lowercase hex text, is kept until the switch to v3.
//!
//! An id proves nothing on its own: anyone holding the record can compute it.
//! A received record that does not hash to the id it claims must be refused,
//! never pinned.

use hqc::PublicKey;
use sha2::{Digest, Sha256};

use crate::Error;
use crate::prekey_schedule::epoch_is_aligned;

/// Length of an id in hex characters.
pub const PEER_ID_LENGTH: usize = 64;
/// An identity record's length in bytes.
pub const IDENTITY_RECORD_BYTES: usize = hqc::PUBLIC_KEY_BYTES + 32 + 8;

const ID_LABEL: &[u8] = b"hqchat/v3/id";

/// What a v3 id commits to: the HQC identity key, the root of its prekey
/// tree, and the Unix time its period 0 starts.
#[derive(Clone, PartialEq, Eq)]
pub struct IdentityRecord {
    public_key: PublicKey,
    prekey_root: [u8; 32],
    epoch: u64,
}

impl core::fmt::Debug for IdentityRecord {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "IdentityRecord({})", PeerId::of_record(self))
    }
}

impl IdentityRecord {
    /// A record; refuses an epoch that does not start a period.
    pub fn new(public_key: PublicKey, prekey_root: [u8; 32], epoch: u64) -> Result<Self, Error> {
        if !epoch_is_aligned(epoch) {
            return Err(Error::Invalid("an identity's epoch starts a period"));
        }
        Ok(Self {
            public_key,
            prekey_root,
            epoch,
        })
    }

    /// The identity key.
    pub fn public_key(&self) -> &PublicKey {
        &self.public_key
    }

    /// The root of the prekey tree.
    pub fn prekey_root(&self) -> &[u8; 32] {
        &self.prekey_root
    }

    /// When period 0 starts, in Unix seconds.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// The 7,277 bytes the id is the digest of.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(IDENTITY_RECORD_BYTES);
        out.extend_from_slice(self.public_key.as_bytes());
        out.extend_from_slice(&self.prekey_root);
        out.extend_from_slice(&self.epoch.to_be_bytes());
        out
    }

    /// Reads a record; refuses wrong sizes and an unaligned epoch.
    pub fn decode(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != IDENTITY_RECORD_BYTES {
            return Err(Error::Malformed("an identity record is 7277 bytes"));
        }
        let (pk, rest) = bytes.split_at(hqc::PUBLIC_KEY_BYTES);
        let (root, epoch) = rest.split_at(32);
        let public_key = PublicKey::from_bytes(pk)?;
        let prekey_root: [u8; 32] = root
            .try_into()
            .map_err(|_| Error::Malformed("prekey root"))?;
        let epoch: [u8; 8] = epoch.try_into().map_err(|_| Error::Malformed("epoch"))?;
        Self::new(public_key, prekey_root, u64::from_be_bytes(epoch))
    }
}

/// A client id: 32 bytes, shown as 64 lowercase hex characters. Both forms
/// are kept, built together, so neither can be invalid and converting
/// between them cannot fail. Lowercase hex sorts as the bytes do, so the
/// derived order and equality agree with the hex the other clients compare.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PeerId {
    bytes: [u8; 32],
    hex: String,
}

impl PeerId {
    /// The id a public key hashes to.
    pub fn of(public_key: &PublicKey) -> PeerId {
        Self::of_hex(&hex::encode(public_key.as_bytes()))
    }

    /// The id of a public key given as hex in either case: the digest is over
    /// the lowercase hex text, not the key bytes.
    pub fn of_hex(public_key_hex: &str) -> PeerId {
        Self::from_bytes(&Sha256::digest(public_key_hex.to_ascii_lowercase()).into())
    }

    /// The id an identity record hashes to.
    pub fn of_record(record: &IdentityRecord) -> PeerId {
        Self::of_record_fields(
            record.public_key.as_bytes(),
            &record.prekey_root,
            record.epoch,
        )
    }

    /// The same digest over fields as a frame carries them, before their
    /// sizes are checked: a key of the wrong size cannot reach a real id
    /// without a SHA-256 preimage, so a decoder may compare first.
    pub fn of_record_fields(public_key: &[u8], prekey_root: &[u8; 32], epoch: u64) -> PeerId {
        let mut h = Sha256::new();
        h.update(ID_LABEL);
        h.update(public_key);
        h.update(prekey_root);
        h.update(epoch.to_be_bytes());
        Self::from_bytes(&h.finalize().into())
    }

    /// Whether `record` hashes to this id.
    pub fn matches_record(&self, record: &IdentityRecord) -> bool {
        Self::of_record(record) == *self
    }

    /// Reads an id; refuses anything but 64 lowercase hex characters.
    pub fn parse(value: &str) -> Result<PeerId, Error> {
        let mut bytes = [0u8; 32];
        if !is_lower_hex(value, PEER_ID_LENGTH) || hex::decode_to_slice(value, &mut bytes).is_err()
        {
            return Err(Error::Malformed("an id is 64 lowercase hex characters"));
        }
        Ok(Self::from_bytes(&bytes))
    }

    /// The id's 32 bytes, as frames carry it.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.bytes
    }

    /// The id that 32 frame bytes carry.
    pub fn from_bytes(bytes: &[u8; 32]) -> PeerId {
        PeerId {
            bytes: *bytes,
            hex: hex::encode(bytes),
        }
    }

    /// The id as hex.
    pub fn as_str(&self) -> &str {
        &self.hex
    }

    /// Whether `public_key` hashes to this id.
    pub fn matches(&self, public_key: &PublicKey) -> bool {
        Self::of(public_key) == *self
    }
}

impl core::fmt::Display for PeerId {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(&self.hex)
    }
}

/// Exactly `len` characters of lowercase hex, and nothing else.
pub(crate) fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "f25f33617a50eb83c2d695798e186e0ef2fb91018220e8383cf8577cc905e231";

    fn record(epoch: u64) -> Result<IdentityRecord, Error> {
        let pk = PublicKey::from_bytes(&[0x42; hqc::PUBLIC_KEY_BYTES]).unwrap();
        IdentityRecord::new(pk, [7; 32], epoch)
    }

    #[test]
    fn a_record_round_trips_and_names_its_id() {
        let r = record(1_778_112_000).unwrap();
        let bytes = r.encode();
        assert_eq!(bytes.len(), IDENTITY_RECORD_BYTES);
        assert_eq!(IdentityRecord::decode(&bytes).unwrap(), r);
        let id = PeerId::of_record(&r);
        assert!(id.matches_record(&r));
        let other = record(1_778_112_000 + 604_800).unwrap();
        assert!(!id.matches_record(&other), "the epoch is committed");
    }

    #[test]
    fn a_record_of_the_wrong_size_or_an_unaligned_epoch_is_refused() {
        assert!(record(1).is_err());
        let bytes = record(0).unwrap().encode();
        assert!(IdentityRecord::decode(&bytes[1..]).is_err());
        let mut long = bytes.clone();
        long.push(0);
        assert!(IdentityRecord::decode(&long).is_err());
        let mut unaligned = bytes;
        unaligned[IDENTITY_RECORD_BYTES - 1] = 1;
        assert!(IdentityRecord::decode(&unaligned).is_err());
    }

    #[test]
    fn parse_takes_exactly_64_lowercase_hex() {
        assert_eq!(PeerId::parse(ID).unwrap().as_str(), ID);
        assert!(PeerId::parse(&ID.to_uppercase()).is_err());
        assert!(PeerId::parse(&ID[1..]).is_err());
        assert!(PeerId::parse(&format!("{ID}0")).is_err());
        assert!(PeerId::parse(&ID.replace('f', "g")).is_err());
        assert!(PeerId::parse("").is_err());
    }

    #[test]
    fn bytes_round_trip() {
        let id = PeerId::parse(ID).unwrap();
        assert_eq!(PeerId::from_bytes(&id.to_bytes()), id);
    }

    #[test]
    fn a_key_matches_its_own_id_only() {
        let a = hqc::generate_keypair().unwrap().public;
        let b = hqc::generate_keypair().unwrap().public;
        let id = PeerId::of(&a);
        assert!(id.matches(&a));
        assert!(!id.matches(&b));
    }
}
