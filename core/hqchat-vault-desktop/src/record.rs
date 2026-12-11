//! The vault's file: which tier, the public key, and the private parts
//! sealed by the TPM or under the passphrase. Written atomically, readable
//! by its owner only.

use std::io::Write;
use std::path::Path;

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use hqchat_engine::Tier;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::{Binding, VaultFault, public_of, random};

const MAGIC: &[u8; 8] = b"HQCVLT01";
const AAD_LABEL: &[u8] = b"hqchat/vault-desktop/v1";

/// Argon2id settings, by id: a record names one and an unknown id is
/// refused, so a damaged or forged file cannot ask for a weaker or a ruinous
/// derivation. A new set gets a new id.
fn kdf(id: u8) -> Result<Argon2<'static>, VaultFault> {
    let params = match id {
        // RFC 9106's second recommendation, single lane: 64 MiB, 3 passes.
        1 => Params::new(64 * 1024, 3, 1, Some(32)),
        _ => return Err(VaultFault::Corrupt(format!("unknown key derivation {id}"))),
    }
    .map_err(|e| VaultFault::Corrupt(e.to_string()))?;
    Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
}
const KDF_NOW: u8 = 1;

#[derive(Serialize, Deserialize)]
pub(crate) struct Record {
    pub(crate) public: Vec<u8>,
    pub(crate) kind: Kind,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Kind {
    /// The key is in the TPM; the state secret is sealed to it.
    Tpm {
        hello: bool,
        key: Vec<u8>,
        state: Vec<u8>,
    },
    /// The device key and state secret under Argon2id(passphrase), then
    /// bound to the machine if `bound`.
    Passphrase {
        kdf: u8,
        salt: [u8; 16],
        nonce: [u8; 12],
        bound: bool,
        sealed: Vec<u8>,
    },
}

impl Record {
    pub(crate) fn tier(&self) -> Tier {
        match self.kind {
            Kind::Tpm { hello: true, .. } => Tier::Hardware,
            Kind::Tpm { hello: false, .. } => Tier::HardwarePasscode,
            Kind::Passphrase { .. } => Tier::Software,
        }
    }

    pub(crate) fn encode(&self) -> Result<Vec<u8>, VaultFault> {
        let mut out = MAGIC.to_vec();
        out.extend(postcard::to_stdvec(self).map_err(|e| VaultFault::Io(e.to_string()))?);
        Ok(out)
    }

    pub(crate) fn decode(bytes: &[u8]) -> Result<Record, VaultFault> {
        let body = bytes
            .strip_prefix(MAGIC.as_slice())
            .ok_or_else(|| VaultFault::Corrupt("not an HQChat vault".into()))?;
        let record: Record =
            postcard::from_bytes(body).map_err(|e| VaultFault::Corrupt(e.to_string()))?;
        if record.public.len() != 65 || p256::PublicKey::from_sec1_bytes(&record.public).is_err() {
            return Err(VaultFault::Corrupt(
                "the public key is not a P-256 point".into(),
            ));
        }
        Ok(record)
    }

    pub(crate) fn seal_passphrase(
        passphrase: &str,
        device: &[u8; 32],
        state: &[u8; 32],
        binding: Option<&dyn Binding>,
    ) -> Result<Record, VaultFault> {
        let public = public_of(device)?;
        let salt = *random::<16>()?;
        let nonce = *random::<12>()?;
        let bound = binding.is_some();
        let key = derive(KDF_NOW, passphrase, &salt)?;
        let mut plain = Zeroizing::new(Vec::with_capacity(64));
        plain.extend_from_slice(device);
        plain.extend_from_slice(state);
        let aad = aad(&public, KDF_NOW, &salt, bound);
        let inner = ChaCha20Poly1305::new(key.as_ref().into())
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &aad,
                },
            )
            .map_err(|_| VaultFault::Io("sealing failed".into()))?;
        let sealed = match binding {
            Some(b) => b.wrap(&inner).map_err(|e| VaultFault::BindingGone(e.0))?,
            None => inner,
        };
        Ok(Record {
            public,
            kind: Kind::Passphrase {
                kdf: KDF_NOW,
                salt,
                nonce,
                bound,
                sealed,
            },
        })
    }

    #[allow(clippy::type_complexity)]
    pub(crate) fn open_passphrase(
        &self,
        passphrase: &str,
        binding: Option<&dyn Binding>,
    ) -> Result<(Zeroizing<[u8; 32]>, Zeroizing<[u8; 32]>), VaultFault> {
        let Kind::Passphrase {
            kdf: id,
            salt,
            nonce,
            bound,
            sealed,
        } = &self.kind
        else {
            return Err(VaultFault::Corrupt("not a passphrase vault".into()));
        };
        let unwrapped;
        let inner: &[u8] = if *bound {
            let b = binding
                .filter(|b| b.available())
                .ok_or_else(|| VaultFault::BindingGone("no keyring on this machine".into()))?;
            unwrapped = b.unwrap(sealed).map_err(|e| VaultFault::BindingGone(e.0))?;
            &unwrapped
        } else {
            sealed
        };
        let key = derive(*id, passphrase, salt)?;
        let aad = aad(&self.public, *id, salt, *bound);
        let plain = Zeroizing::new(
            ChaCha20Poly1305::new(key.as_ref().into())
                .decrypt(
                    Nonce::from_slice(nonce),
                    Payload {
                        msg: inner,
                        aad: &aad,
                    },
                )
                .map_err(|_| VaultFault::WrongSecret)?,
        );
        let (device, state) = plain
            .split_at_checked(32)
            .ok_or_else(|| VaultFault::Corrupt("the sealed keys are short".into()))?;
        let device = crate::state_from(device)?;
        let state = crate::state_from(state)?;
        if public_of(&device)? != self.public {
            return Err(VaultFault::Corrupt(
                "the device key does not match its public key".into(),
            ));
        }
        Ok((device, state))
    }
}

fn derive(id: u8, passphrase: &str, salt: &[u8; 16]) -> Result<Zeroizing<[u8; 32]>, VaultFault> {
    let mut out = Zeroizing::new([0u8; 32]);
    kdf(id)?
        .hash_password_into(passphrase.as_bytes(), salt, out.as_mut())
        .map_err(|e| VaultFault::Io(e.to_string()))?;
    Ok(out)
}

/// Everything in the record but the ciphertext, so none of it can be swapped.
fn aad(public: &[u8], kdf: u8, salt: &[u8; 16], bound: bool) -> Vec<u8> {
    let mut out = AAD_LABEL.to_vec();
    out.extend_from_slice(public);
    out.push(kdf);
    out.extend_from_slice(salt);
    out.push(u8::from(bound));
    out
}

/// Replaces the file at `path` with `bytes`: a temporary beside it, synced,
/// renamed over it, the directory synced.
pub(crate) fn write(path: &Path, bytes: &[u8]) -> Result<(), VaultFault> {
    let io = |e: std::io::Error| VaultFault::Io(e.to_string());
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)?;
        #[cfg(unix)]
        if let Some(dir) = path.parent() {
            std::fs::File::open(dir)?.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        // The record itself is untouched; the half-written temporary goes.
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(io)
}
