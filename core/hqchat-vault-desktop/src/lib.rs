//! The desktop [`KeyVault`] for Windows and Linux, where the JVM has no API
//! for either the TPM or Windows Hello (docs/architecture/multiplatform.md,
//! "Hardware keys on every platform"):
//!
//! | Tier | Windows | Linux |
//! |---|---|---|
//! | [`Tier::Hardware`] | a TPM key behind Windows Hello | — |
//! | [`Tier::HardwarePasscode`] | — | a TPM key behind its own PIN |
//! | [`Tier::Software`] | no TPM: a key sealed under a passphrase (Argon2id) | the same |
//!
//! The tier is chosen once, when the shell sets the vault up, and stored
//! with it. A TPM that disappears is an error, never a downgrade; one that
//! appears later is offered as an upgrade. The passphrase tier is also bound
//! to the machine (DPAPI, the Secret Service) when the machine has one.

#[cfg(target_os = "linux")]
mod linux;
mod platform;
mod record;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use hqchat_engine::{KeyVault, Tier, VaultError};
use p256::SecretKey;
use p256::elliptic_curve::sec1::ToSec1Point;
use zeroize::Zeroizing;

#[cfg(target_os = "linux")]
pub use linux::{LinuxTpm, TPM_DEVICE};
pub use platform::{
    Binding, BindingError, Platform, Tpm, TpmAuth, TpmError, TpmKey, TpmSession, TpmStatus,
};
use record::{Kind, Record};

/// The vault's file in the profile directory.
pub const RECORD_FILE: &str = "vault.bin";

/// The shortest passphrase the software tier takes, in characters.
pub const MIN_PASSPHRASE: usize = 8;
/// The shortest TPM PIN, in characters; the TPM's lockout does the rest.
pub const MIN_PIN: usize = 6;
/// A TPM authValue is at most one SHA-256 digest long.
const MAX_PIN_BYTES: usize = 32;
/// Bounds the Argon2id input.
const MAX_PASSPHRASE_BYTES: usize = 1024;

/// What the user gives when the vault is set up and at each unlock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Needs {
    /// Nothing typed: Windows Hello prompts.
    Hello,
    /// The TPM key's PIN.
    Pin,
    /// The passphrase.
    Passphrase,
}

/// What [`DesktopVault::create`] will do on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setup {
    /// The tier the vault will get.
    pub tier: Tier,
    /// What the user is asked for.
    pub needs: Needs,
    /// The TPM as found; `Denied` carries the command that fixes it.
    pub tpm: TpmStatus,
}

/// Why the shell's call failed; each is something to tell the user.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum VaultFault {
    /// The vault has not been set up on this device.
    #[error("the vault has not been set up")]
    NotSetUp,
    /// It has; it is never replaced in place.
    #[error("the vault is already set up")]
    AlreadySetUp,
    /// The passphrase or PIN is too short.
    #[error(
        "too short: a passphrase has at least {MIN_PASSPHRASE} characters, a PIN at least {MIN_PIN}"
    )]
    WeakSecret,
    /// A wrong passphrase or PIN, or Hello did not recognise the user.
    #[error("wrong passphrase or PIN")]
    WrongSecret,
    /// The TPM refuses after too many wrong PINs.
    #[error("the TPM is locked out after too many wrong PINs; try again later")]
    LockedOut,
    /// The user dismissed the prompt.
    #[error("cancelled")]
    Cancelled,
    /// The vault is in a TPM that is not there any more.
    #[error("the TPM that holds this device's key is not available")]
    TpmGone,
    /// The vault is in a TPM this user may not open now.
    #[error("the TPM refuses access: {fix}")]
    TpmDenied {
        /// What the user runs to get access.
        fix: String,
    },
    /// The vault is bound to a keyring that is not available.
    #[error("the keyring this vault is bound to is not available: {0}")]
    BindingGone(String),
    /// The record is damaged or not one of ours.
    #[error("the vault file is damaged: {0}")]
    Corrupt(String),
    /// Reading or writing the record failed.
    #[error("the vault file could not be written or read: {0}")]
    Io(String),
    /// The TPM failed in another way.
    #[error("the TPM failed: {0}")]
    Tpm(String),
}

/// What an unlock opened, forgotten by [`DesktopVault::lock`].
enum Opened {
    Software {
        device: Zeroizing<[u8; 32]>,
        state: Zeroizing<[u8; 32]>,
    },
    Tpm {
        session: Box<dyn TpmSession>,
        state: Zeroizing<[u8; 32]>,
    },
}

impl Opened {
    fn state(&self) -> &Zeroizing<[u8; 32]> {
        match self {
            Opened::Software { state, .. } | Opened::Tpm { state, .. } => state,
        }
    }
}

/// The device key of one desktop profile.
pub struct DesktopVault {
    path: PathBuf,
    platform: Platform,
    record: Mutex<Option<Record>>,
    opened: Mutex<Option<Opened>>,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // Every holder leaves the value consistent before it can fail.
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>, VaultFault> {
    let mut out = Zeroizing::new([0u8; N]);
    getrandom::fill(out.as_mut()).map_err(|_| VaultFault::Io("no entropy".into()))?;
    Ok(out)
}

fn tpm_fault(e: TpmError) -> VaultFault {
    match e {
        TpmError::AuthFailed => VaultFault::WrongSecret,
        TpmError::LockedOut => VaultFault::LockedOut,
        TpmError::Cancelled => VaultFault::Cancelled,
        TpmError::Gone => VaultFault::TpmGone,
        TpmError::Other(m) => VaultFault::Tpm(m),
    }
}

fn state_from(bytes: &[u8]) -> Result<Zeroizing<[u8; 32]>, VaultFault> {
    let mut out = Zeroizing::new([0u8; 32]);
    if bytes.len() != out.len() {
        return Err(VaultFault::Corrupt(
            "the state secret is not 32 bytes".into(),
        ));
    }
    out.copy_from_slice(bytes);
    Ok(out)
}

impl DesktopVault {
    /// The vault in `dir` (a profile's directory), set up or not.
    pub fn open(dir: &Path, platform: Platform) -> Result<DesktopVault, VaultFault> {
        let path = dir.join(RECORD_FILE);
        let record = match std::fs::read(&path) {
            Ok(bytes) => Some(Record::decode(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(VaultFault::Io(e.to_string())),
        };
        Ok(DesktopVault {
            path,
            platform,
            record: Mutex::new(record),
            opened: Mutex::new(None),
        })
    }

    fn tpm_status(&self) -> TpmStatus {
        self.platform
            .tpm
            .as_ref()
            .map_or(TpmStatus::Absent, |t| t.status())
    }

    /// What setting the vault up here will ask for and give.
    pub fn setup(&self) -> Setup {
        let tpm = self.tpm_status();
        let (tier, needs) = match (&tpm, self.platform.hello) {
            (TpmStatus::Present, true) => (Tier::Hardware, Needs::Hello),
            (TpmStatus::Present, false) => (Tier::HardwarePasscode, Needs::Pin),
            _ => (Tier::Software, Needs::Passphrase),
        };
        Setup { tier, needs, tpm }
    }

    /// Whether the vault has been set up on this device.
    pub fn is_set_up(&self) -> bool {
        guard(&self.record).is_some()
    }

    /// Whether a TPM is usable now under a vault that has none.
    pub fn upgrade_available(&self) -> bool {
        matches!(
            guard(&self.record).as_ref().map(|r| &r.kind),
            Some(Kind::Passphrase { .. })
        ) && self.tpm_status() == TpmStatus::Present
    }

    /// Sets the vault up with the tier [`DesktopVault::setup`] describes,
    /// and leaves it unlocked. `secret` is the PIN or passphrase; `None`
    /// under Hello.
    pub fn create(&self, secret: Option<&str>) -> Result<Tier, VaultFault> {
        let mut record = guard(&self.record);
        if record.is_some() {
            return Err(VaultFault::AlreadySetUp);
        }
        let setup = self.setup();
        let state = random::<32>()?;
        let (new, opened) = match (setup.needs, self.platform.tpm.as_ref()) {
            (Needs::Hello | Needs::Pin, Some(tpm)) => {
                let auth = match setup.needs {
                    Needs::Hello => TpmAuth::Hello,
                    _ => TpmAuth::Pin(checked_pin(secret)?),
                };
                let key = tpm.create_key(&auth).map_err(tpm_fault)?;
                let sealed = tpm.seal(state.as_ref()).map_err(tpm_fault)?;
                let session = tpm.open(&key.blob, &auth).map_err(tpm_fault)?;
                let kind = Kind::Tpm {
                    hello: setup.needs == Needs::Hello,
                    key: key.blob,
                    state: sealed,
                };
                (
                    Record {
                        public: key.public,
                        kind,
                    },
                    Opened::Tpm { session, state },
                )
            }
            _ => {
                let passphrase = checked_passphrase(secret)?;
                let device = loop {
                    let candidate = random::<32>()?;
                    if SecretKey::from_slice(candidate.as_ref()).is_ok() {
                        break candidate;
                    }
                };
                let binding = self.platform.binding.as_deref().filter(|b| b.available());
                let new = Record::seal_passphrase(&passphrase, &device, &state, binding)?;
                (new, Opened::Software { device, state })
            }
        };
        record::write(&self.path, &new.encode()?)?;
        let tier = new.tier();
        *record = Some(new);
        *guard(&self.opened) = Some(opened);
        Ok(tier)
    }

    /// Opens the vault for the engine: Hello prompts, or `secret` is the PIN
    /// or passphrase. Call before `Engine::unlock`.
    pub fn unlock(&self, secret: Option<&str>) -> Result<(), VaultFault> {
        let record = guard(&self.record);
        let record = record.as_ref().ok_or(VaultFault::NotSetUp)?;
        let opened = match &record.kind {
            Kind::Tpm { hello, key, state } => {
                let tpm = self.platform.tpm.as_ref().ok_or(VaultFault::TpmGone)?;
                match tpm.status() {
                    TpmStatus::Present => {}
                    TpmStatus::Absent => return Err(VaultFault::TpmGone),
                    TpmStatus::Denied { fix } => return Err(VaultFault::TpmDenied { fix }),
                }
                let auth = if *hello {
                    TpmAuth::Hello
                } else {
                    TpmAuth::Pin(Zeroizing::new(
                        secret.ok_or(VaultFault::WrongSecret)?.to_owned(),
                    ))
                };
                let session = tpm.open(key, &auth).map_err(tpm_fault)?;
                let state = state_from(&tpm.unseal(state).map_err(tpm_fault)?)?;
                Opened::Tpm { session, state }
            }
            Kind::Passphrase { .. } => {
                let passphrase = secret.ok_or(VaultFault::WrongSecret)?;
                let (device, state) =
                    record.open_passphrase(passphrase, self.platform.binding.as_deref())?;
                Opened::Software { device, state }
            }
        };
        *guard(&self.opened) = Some(opened);
        Ok(())
    }

    /// Forgets what the unlock opened.
    pub fn lock(&self) {
        *guard(&self.opened) = None;
    }
}

fn checked_passphrase(secret: Option<&str>) -> Result<Zeroizing<String>, VaultFault> {
    let s = secret.ok_or(VaultFault::WeakSecret)?;
    if s.trim().chars().count() < MIN_PASSPHRASE || s.len() > MAX_PASSPHRASE_BYTES {
        return Err(VaultFault::WeakSecret);
    }
    Ok(Zeroizing::new(s.to_owned()))
}

fn checked_pin(secret: Option<&str>) -> Result<Zeroizing<String>, VaultFault> {
    let s = secret.ok_or(VaultFault::WeakSecret)?;
    if s.trim().chars().count() < MIN_PIN || s.len() > MAX_PIN_BYTES {
        return Err(VaultFault::WeakSecret);
    }
    Ok(Zeroizing::new(s.to_owned()))
}

impl KeyVault for DesktopVault {
    /// The vault is set up by the shell, which has the user's PIN or
    /// passphrase; the engine's create only reads the tier it got.
    fn create(&self) -> Result<Tier, VaultError> {
        let record = guard(&self.record);
        let record = record.as_ref().ok_or_else(|| {
            VaultError::Unavailable("the shell has not set the desktop vault up".into())
        })?;
        if guard(&self.opened).is_none() {
            return Err(VaultError::Locked);
        }
        Ok(record.tier())
    }

    fn device_public_key(&self) -> Result<Vec<u8>, VaultError> {
        guard(&self.record)
            .as_ref()
            .map(|r| r.public.clone())
            .ok_or(VaultError::Missing)
    }

    fn agree(&self, ephemeral_public: Vec<u8>) -> Result<Vec<u8>, VaultError> {
        let opened = guard(&self.opened);
        let opened = opened.as_ref().ok_or(VaultError::Locked)?;
        if ephemeral_public.len() != 65 {
            return Err(VaultError::Unavailable(
                "the peer key is not a 65-byte point".into(),
            ));
        }
        let peer = p256::PublicKey::from_sec1_bytes(&ephemeral_public)
            .map_err(|_| VaultError::Unavailable("the peer key is not a P-256 point".into()))?;
        match opened {
            Opened::Software { device, .. } => {
                let key = SecretKey::from_slice(device.as_ref()).map_err(|_| {
                    VaultError::Unavailable("the device key is not a P-256 scalar".into())
                })?;
                let shared = p256::ecdh::diffie_hellman(key.to_nonzero_scalar(), peer.as_affine());
                Ok(shared.raw_secret_bytes().to_vec())
            }
            Opened::Tpm { session, .. } => session
                .agree(&peer)
                .map(|s| s.to_vec())
                .map_err(|e| VaultError::Unavailable(tpm_fault(e).to_string())),
        }
    }

    fn state_secret(&self) -> Result<Vec<u8>, VaultError> {
        guard(&self.opened)
            .as_ref()
            .map(|o| o.state().to_vec())
            .ok_or(VaultError::Locked)
    }

    fn tier(&self) -> Tier {
        guard(&self.record)
            .as_ref()
            .map_or(Tier::Software, Record::tier)
    }
}

/// The public key a device secret stands for, 65-byte uncompressed.
fn public_of(device: &[u8; 32]) -> Result<Vec<u8>, VaultFault> {
    let key = SecretKey::from_slice(device)
        .map_err(|_| VaultFault::Corrupt("the device key is not a P-256 scalar".into()))?;
    Ok(key.public_key().to_sec1_point(false).as_bytes().to_vec())
}
