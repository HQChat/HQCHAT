//! A TPM and a device binding in memory, with the failures the real ones
//! have: a wrong PIN, the dictionary-attack lockout, a TPM that is gone or
//! denied, a keyring that is no longer there.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use hqchat_vault_desktop::{
    Binding, BindingError, Platform, Tpm, TpmAuth, TpmError, TpmKey, TpmSession, TpmStatus,
};
use p256::SecretKey;
use p256::elliptic_curve::sec1::ToSec1Point;
use zeroize::Zeroizing;

/// What the fake TPM is doing; shared with the test so it can pull the chip.
#[derive(Default)]
pub struct TpmState {
    pub absent: AtomicBool,
    pub denied: AtomicBool,
    pub failures: AtomicU32,
    pub agreements: AtomicU32,
    /// Windows Hello's answer to the next prompt.
    pub hello_refuses: AtomicBool,
}

/// A key in the chip: its secret and its PIN (none under Hello).
type StoredKey = (Zeroizing<[u8; 32]>, Option<Vec<u8>>);

/// Keys "in the chip": blob → (secret, auth). A blob is an index here.
#[derive(Clone, Default)]
pub struct FakeTpm {
    pub state: Arc<TpmState>,
    keys: Arc<Mutex<Vec<StoredKey>>>,
    seals: Arc<Mutex<Vec<Zeroizing<Vec<u8>>>>>,
}

const LOCKOUT: u32 = 3;

impl FakeTpm {
    fn present(&self) -> Result<(), TpmError> {
        if self.state.absent.load(Ordering::SeqCst) {
            Err(TpmError::Gone)
        } else {
            Ok(())
        }
    }
    fn index(blob: &[u8]) -> Result<usize, TpmError> {
        let raw: [u8; 8] = blob
            .try_into()
            .map_err(|_| TpmError::Other("bad blob".into()))?;
        usize::try_from(u64::from_le_bytes(raw)).map_err(|_| TpmError::Other("bad blob".into()))
    }
}

impl Tpm for FakeTpm {
    fn status(&self) -> TpmStatus {
        if self.state.absent.load(Ordering::SeqCst) {
            TpmStatus::Absent
        } else if self.state.denied.load(Ordering::SeqCst) {
            TpmStatus::Denied {
                fix: "sudo usermod -aG tss \"$USER\", then log out and in".into(),
            }
        } else {
            TpmStatus::Present
        }
    }

    fn create_key(&self, auth: &TpmAuth) -> Result<TpmKey, TpmError> {
        self.present()?;
        let secret = loop {
            let mut b = [0u8; 32];
            getrandom::fill(&mut b).map_err(|_| TpmError::Other("rng".into()))?;
            if SecretKey::from_slice(&b).is_ok() {
                break Zeroizing::new(b);
            }
        };
        let public = SecretKey::from_slice(secret.as_ref())
            .map_err(|_| TpmError::Other("key".into()))?
            .public_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec();
        let pin = match auth {
            TpmAuth::Pin(p) => Some(p.as_bytes().to_vec()),
            TpmAuth::Hello => None,
        };
        let mut keys = self.keys.lock().unwrap();
        keys.push((secret, pin));
        let blob = u64::try_from(keys.len() - 1)
            .unwrap()
            .to_le_bytes()
            .to_vec();
        Ok(TpmKey { public, blob })
    }

    fn open(&self, blob: &[u8], auth: &TpmAuth) -> Result<Box<dyn TpmSession>, TpmError> {
        self.present()?;
        let keys = self.keys.lock().unwrap();
        let (secret, pin) = keys
            .get(Self::index(blob)?)
            .ok_or(TpmError::Other("no such key".into()))?;
        match (pin, auth) {
            (None, TpmAuth::Hello) => {
                if self.state.hello_refuses.load(Ordering::SeqCst) {
                    return Err(TpmError::Cancelled);
                }
            }
            (Some(want), TpmAuth::Pin(given)) => {
                if self.state.failures.load(Ordering::SeqCst) >= LOCKOUT {
                    return Err(TpmError::LockedOut);
                }
                if want.as_slice() != given.as_bytes() {
                    self.state.failures.fetch_add(1, Ordering::SeqCst);
                    return Err(TpmError::AuthFailed);
                }
                self.state.failures.store(0, Ordering::SeqCst);
            }
            _ => return Err(TpmError::AuthFailed),
        }
        Ok(Box::new(FakeSession {
            secret: secret.clone(),
            state: self.state.clone(),
        }))
    }

    fn seal(&self, data: &[u8]) -> Result<Vec<u8>, TpmError> {
        self.present()?;
        let mut seals = self.seals.lock().unwrap();
        seals.push(Zeroizing::new(data.to_vec()));
        Ok(u64::try_from(seals.len() - 1)
            .unwrap()
            .to_le_bytes()
            .to_vec())
    }

    fn unseal(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, TpmError> {
        self.present()?;
        let seals = self.seals.lock().unwrap();
        seals
            .get(Self::index(blob)?)
            .cloned()
            .ok_or(TpmError::Other("no such object".into()))
    }
}

/// A key the user authorised once; agreements need no prompt until lock.
struct FakeSession {
    secret: Zeroizing<[u8; 32]>,
    state: Arc<TpmState>,
}

impl TpmSession for FakeSession {
    fn agree(&self, peer: &p256::PublicKey) -> Result<Zeroizing<[u8; 32]>, TpmError> {
        if self.state.absent.load(Ordering::SeqCst) {
            return Err(TpmError::Gone);
        }
        self.state.agreements.fetch_add(1, Ordering::SeqCst);
        let sk = SecretKey::from_slice(self.secret.as_ref())
            .map_err(|_| TpmError::Other("key".into()))?;
        let shared = p256::ecdh::diffie_hellman(sk.to_nonzero_scalar(), peer.as_affine());
        let mut out = Zeroizing::new([0u8; 32]);
        out.copy_from_slice(shared.raw_secret_bytes());
        Ok(out)
    }
}

/// DPAPI or the Secret Service: wraps bytes to this user on this machine.
#[derive(Clone, Default)]
pub struct FakeBinding {
    pub gone: Arc<AtomicBool>,
}

const MASK: u8 = 0x5a;

impl Binding for FakeBinding {
    fn available(&self) -> bool {
        !self.gone.load(Ordering::SeqCst)
    }
    fn wrap(&self, data: &[u8]) -> Result<Vec<u8>, BindingError> {
        if !self.available() {
            return Err(BindingError("keyring gone".into()));
        }
        let mut out = b"bound:".to_vec();
        out.extend(data.iter().map(|b| b ^ MASK));
        Ok(out)
    }
    fn unwrap(&self, data: &[u8]) -> Result<Zeroizing<Vec<u8>>, BindingError> {
        if !self.available() {
            return Err(BindingError("keyring gone".into()));
        }
        let body = data
            .strip_prefix(b"bound:")
            .ok_or(BindingError("not wrapped".into()))?;
        Ok(Zeroizing::new(body.iter().map(|b| b ^ MASK).collect()))
    }
}

/// A fresh directory under the target dir, removed on drop.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new() -> Self {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("hqchat-vault-{}", hex::encode(b)));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn linux(tpm: &FakeTpm, binding: &FakeBinding) -> Platform {
    Platform {
        tpm: Some(Box::new(tpm.clone())),
        binding: Some(Box::new(binding.clone())),
        hello: false,
    }
}

pub fn windows(tpm: &FakeTpm, binding: &FakeBinding) -> Platform {
    Platform {
        tpm: Some(Box::new(tpm.clone())),
        binding: Some(Box::new(binding.clone())),
        hello: true,
    }
}

pub fn no_tpm(binding: Option<&FakeBinding>) -> Platform {
    Platform {
        tpm: None,
        binding: binding.map(|b| Box::new(b.clone()) as Box<dyn Binding>),
        hello: false,
    }
}

pub fn engine_config() -> hqchat_engine::Config {
    hqchat_engine::Config {
        server_url: "https://hqchat.test".into(),
        profile_id: "desktop".into(),
        device: hqchat_engine::Device::Headless,
        allow_hqn: true,
        mode: hqchat_engine::Mode::Speed,
        hqn_pins: vec![],
        media_url: None,
        moderation_key: None,
    }
}
