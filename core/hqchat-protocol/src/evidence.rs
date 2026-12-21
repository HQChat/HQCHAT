//! Evidence for a media report: the file the reporter received, exactly as it
//! decrypted, and its pointer, sealed to the operator's moderation key.
//!
//! The server stores the sealed evidence and cannot read it. The operator
//! opens it offline, away from production, and [`Evidence::is_upload`] shows
//! whether the reported account uploaded exactly this file: sealing is
//! deterministic under the pointer's secret, so resealing the file gives the
//! blob whose hash the server logged at upload.
//!
//! ```text
//! "HQCR" ‖ u8(1) ‖ u32(key id) ‖ HQC ciphertext ‖ AES-GCM payload
//! payload = u32(len) ‖ pointer ‖ file
//! key     = HKDF(LABEL, shared secret, SHA-256(public key) ‖ SHA-256(ciphertext) ‖ key id)
//! ```
//!
//! The header is the AEAD's associated data, so the key id cannot be swapped.

use hqc::{Ciphertext, PublicKey, SecretKey};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::aead::{open_payload, seal_payload};
use crate::kdf::hkdf_sha256;
use crate::media::{self, MediaPointer};
use crate::wire::{Reader, len_u32, usize_from};
use crate::{Entropy, Error};

const MAGIC: [u8; 4] = *b"HQCR";
const VERSION: u8 = 1;
const LABEL: &[u8] = b"hqchat/media/v1/report";
/// Magic, version and key id: what the payload is bound to.
const PREFIX_BYTES: usize = MAGIC.len() + 1 + 4;

/// The largest file a report carries: a video at its ceiling, so every file
/// HQChat sends can be handed in whole and checked against the upload log.
pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
/// The most a sealed report can be: header, ciphertext, IV, tag, pointer.
pub const MAX_SEALED_BYTES: usize = MAX_FILE_BYTES + 64 * 1024;

/// The operator's public moderation key, as the app ships it.
pub struct ModerationKey {
    /// Names the key, so a rotated one can be told apart.
    pub id: u32,
    /// Its HQC public key.
    pub public: PublicKey,
}

/// A report opened by the operator.
pub struct Evidence {
    /// The key it was sealed to.
    pub key_id: u32,
    /// The pointer the reporter received.
    pub pointer: MediaPointer,
    /// The file as it decrypted on the reporter's device.
    pub file: Zeroizing<Vec<u8>>,
}

fn payload_key(
    shared: &[u8],
    public: &PublicKey,
    ct: &Ciphertext,
    key_id: u32,
) -> Zeroizing<[u8; 32]> {
    let mut info = Vec::with_capacity(68);
    info.extend_from_slice(&Sha256::digest(public.as_bytes()));
    info.extend_from_slice(&Sha256::digest(ct.as_bytes()));
    info.extend_from_slice(&key_id.to_be_bytes());
    hkdf_sha256::<32>(LABEL, shared, &info)
}

fn prefix(key_id: u32) -> [u8; PREFIX_BYTES] {
    let mut p = [0u8; PREFIX_BYTES];
    let id = key_id.to_be_bytes();
    for (slot, byte) in p
        .iter_mut()
        .zip(MAGIC.iter().chain([VERSION].iter()).chain(id.iter()))
    {
        *slot = *byte;
    }
    p
}

/// Seals `file` and its `pointer` to the operator's key.
pub fn seal(
    key: &ModerationKey,
    pointer: &MediaPointer,
    file: &[u8],
    entropy: &mut dyn Entropy,
) -> Result<Vec<u8>, Error> {
    if file.len() > MAX_FILE_BYTES {
        return Err(Error::Invalid("report: file too large to report"));
    }
    let pointer = Zeroizing::new(pointer.encode()?);
    let mut plain = Zeroizing::new(Vec::with_capacity(
        MAX_SEALED_BYTES.min(file.len().saturating_add(1024)),
    ));
    plain.extend_from_slice(&len_u32(pointer.len(), "report: pointer")?.to_be_bytes());
    plain.extend_from_slice(&pointer);
    plain.extend_from_slice(file);

    let (ct, shared) = hqc::encapsulate(&key.public)?;
    let aad = prefix(key.id);
    let sealed = seal_payload(
        &plain,
        &payload_key(shared.as_bytes(), &key.public, &ct, key.id),
        &aad,
        entropy,
    )?;
    let mut out = Vec::with_capacity(
        sealed
            .len()
            .saturating_add(PREFIX_BYTES + hqc::CIPHERTEXT_BYTES),
    );
    out.extend_from_slice(&aad);
    out.extend_from_slice(ct.as_bytes());
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// The key id a sealed report names, read without opening it, so the
/// operator can pick the matching private key.
pub fn key_id(sealed: &[u8]) -> Result<u32, Error> {
    let mut r = Reader::new(sealed, "report: truncated");
    if r.array::<4>()? != &MAGIC {
        return Err(Error::Malformed("report: not a media report"));
    }
    if r.u8()? != VERSION {
        return Err(Error::Malformed("report: unknown version"));
    }
    r.u32()
}

/// Opens a sealed report with the operator's key pair.
pub fn open(sealed: &[u8], public: &PublicKey, secret: &SecretKey) -> Result<Evidence, Error> {
    if sealed.len() > MAX_SEALED_BYTES {
        return Err(Error::Malformed("report: too large"));
    }
    let key_id = key_id(sealed)?;
    let mut r = Reader::new(sealed, "report: truncated");
    r.take(PREFIX_BYTES)?;
    let ct = Ciphertext::from_bytes(r.take(hqc::CIPHERTEXT_BYTES)?)?;
    let shared = hqc::decapsulate(secret, &ct)?;
    let plain = Zeroizing::new(open_payload(
        r.rest(),
        &payload_key(shared.as_bytes(), public, &ct, key_id),
        &prefix(key_id),
    )?);
    let mut p = Reader::new(&plain, "report: truncated payload");
    let len = usize_from(p.u32()?);
    let pointer = MediaPointer::decode(p.take(len)?)?;
    let file = Zeroizing::new(p.rest().to_vec());
    if file.len() > MAX_FILE_BYTES {
        return Err(Error::Malformed("report: file too large"));
    }
    Ok(Evidence {
        key_id,
        pointer,
        file,
    })
}

impl Evidence {
    /// Whether the file, resealed under the pointer's secret, is the blob the
    /// server logged at upload: then the uploader sent exactly this file. A
    /// reporter who altered the file, or paired it with another pointer,
    /// fails here.
    pub fn is_upload(&self, logged_hash: &[u8; 32]) -> Result<bool, Error> {
        let sealed = media::reseal(&self.file, &self.pointer.secret)?;
        let as_pointed = bool::from(sealed.hash.ct_eq(&self.pointer.blob.hash));
        let as_logged = bool::from(sealed.hash.ct_eq(logged_hash));
        Ok(as_pointed && as_logged)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::MediaKind;

    fn upload(file: &[u8]) -> (MediaPointer, [u8; 32]) {
        let (secret, sealed) = media::seal(file, &mut crate::OsEntropy).unwrap();
        let hash = sealed.hash;
        let pointer = MediaPointer {
            kind: MediaKind::Image,
            blob_id: [7; 32],
            secret,
            blob: sealed.blob_ref(),
            delete_token: Zeroizing::new([9; 32]),
            width: 10,
            height: 10,
            duration_ms: 0,
            preview: vec![],
            name: String::new(),
        };
        (pointer, hash)
    }

    fn operator(id: u32) -> (ModerationKey, SecretKey) {
        let pair = hqc::generate_keypair().unwrap();
        (
            ModerationKey {
                id,
                public: pair.public,
            },
            pair.secret,
        )
    }

    #[test]
    fn the_operator_opens_a_report_and_sees_who_uploaded_it() {
        let (key, secret) = operator(3);
        let file = vec![0xd8; 70_000];
        let (pointer, logged) = upload(&file);
        let sealed = seal(&key, &pointer, &file, &mut crate::OsEntropy).unwrap();
        assert_eq!(key_id(&sealed).unwrap(), 3);

        let e = open(&sealed, &key.public, &secret).unwrap();
        assert_eq!(e.key_id, 3);
        assert_eq!(*e.file, file);
        assert_eq!(e.pointer.blob_id, [7; 32]);
        assert!(e.is_upload(&logged).unwrap());
        assert!(!e.is_upload(&[0; 32]).unwrap(), "another upload's hash");
    }

    #[test]
    fn an_altered_file_is_not_the_upload() {
        let (key, secret) = operator(1);
        let file = vec![1; 5000];
        let (pointer, logged) = upload(&file);
        let mut forged = file.clone();
        forged[10] ^= 1;
        let sealed = seal(&key, &pointer, &forged, &mut crate::OsEntropy).unwrap();
        let e = open(&sealed, &key.public, &secret).unwrap();
        assert!(!e.is_upload(&logged).unwrap());
    }

    #[test]
    fn only_the_operator_opens_it_and_nothing_in_it_can_be_swapped() {
        let (key, secret) = operator(1);
        let (other, other_secret) = operator(1);
        let file = vec![2; 100];
        let (pointer, _) = upload(&file);
        let sealed = seal(&key, &pointer, &file, &mut crate::OsEntropy).unwrap();
        assert!(open(&sealed, &other.public, &other_secret).is_err());

        let mut relabeled = sealed.clone();
        relabeled[8] ^= 1;
        assert!(
            open(&relabeled, &key.public, &secret).is_err(),
            "key id is bound"
        );
        let mut flipped = sealed.clone();
        let last = flipped.len() - 1;
        flipped[last] ^= 1;
        assert!(open(&flipped, &key.public, &secret).is_err());
        assert!(open(&sealed[..sealed.len() - 1], &key.public, &secret).is_err());
        assert!(key_id(b"HQCM\x01\0\0\0\0").is_err());
    }

    #[test]
    fn a_file_past_the_ceiling_is_refused() {
        let (key, _) = operator(1);
        let (pointer, _) = upload(b"x");
        let big = vec![0; MAX_FILE_BYTES + 1];
        assert!(seal(&key, &pointer, &big, &mut crate::OsEntropy).is_err());
    }
}
