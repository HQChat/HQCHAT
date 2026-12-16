//! The core for the Linux and Windows apps: one library holding the engine
//! (`hqchat-ffi`, Kotlin package `hqchat.core`) and the desktop vault (this
//! crate, `hqchat.desktop`). The JVM has no API for the TPM or Windows Hello,
//! so the vault is in Rust; the app sets the system property
//! `uniffi.component.hqchat_ffi.libraryOverride` to `hqchat_desktop` so the
//! core's bindings load this library as well.

use std::path::Path;
use std::sync::Arc;

use hqchat_engine::KeyVault as _;
use hqchat_ffi::{KeyVault, Tier, VaultError};
use hqchat_vault_desktop as vault;

uniffi::setup_scaffolding!();

/// What the user gives to set the vault up and to unlock it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Needs {
    /// Nothing typed: Windows Hello prompts.
    Hello,
    /// The TPM key's PIN (Linux).
    Pin,
    /// The passphrase (no TPM).
    Passphrase,
}

/// The TPM as found.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum TpmState {
    /// Usable.
    Present,
    /// None.
    Absent,
    /// There is one this user may not open; `fix` is the command to show.
    Denied {
        /// What the user runs.
        fix: String,
    },
}

/// What setting the vault up here will ask for and give.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct VaultSetup {
    /// The tier it will get.
    pub tier: Tier,
    /// What the user is asked for.
    pub needs: Needs,
    /// The TPM as found.
    pub tpm: TpmState,
}

/// Why a vault call failed; each is something to tell the user.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, uniffi::Error)]
pub enum DesktopVaultError {
    /// The vault has not been set up on this device.
    #[error("the vault has not been set up")]
    NotSetUp,
    /// It has; it is never replaced in place.
    #[error("the vault is already set up")]
    AlreadySetUp,
    /// The passphrase or PIN is too short.
    #[error("too short")]
    WeakSecret,
    /// A wrong passphrase or PIN, or Hello did not recognise the user.
    #[error("wrong passphrase or PIN")]
    WrongSecret,
    /// The TPM refuses after too many wrong PINs.
    #[error("the TPM is locked out")]
    LockedOut,
    /// The user dismissed the prompt.
    #[error("cancelled")]
    Cancelled,
    /// The TPM that holds the key is not available.
    #[error("the TPM is not available")]
    TpmGone,
    /// The TPM refuses this user.
    #[error("the TPM refuses access: {fix}")]
    TpmDenied {
        /// What the user runs.
        fix: String,
    },
    /// The keyring the vault is bound to is not available.
    #[error("the keyring is not available: {reason}")]
    BindingGone {
        /// Why.
        reason: String,
    },
    /// The vault file is damaged.
    #[error("the vault file is damaged: {reason}")]
    Corrupt {
        /// Why.
        reason: String,
    },
    /// Reading or writing the vault file failed.
    #[error("the vault file could not be read or written: {reason}")]
    Io {
        /// Why.
        reason: String,
    },
    /// The TPM failed in another way.
    #[error("the TPM failed: {reason}")]
    Tpm {
        /// Why.
        reason: String,
    },
}

impl From<vault::VaultFault> for DesktopVaultError {
    fn from(f: vault::VaultFault) -> Self {
        use vault::VaultFault as F;
        match f {
            F::NotSetUp => Self::NotSetUp,
            F::AlreadySetUp => Self::AlreadySetUp,
            F::WeakSecret => Self::WeakSecret,
            F::WrongSecret => Self::WrongSecret,
            F::LockedOut => Self::LockedOut,
            F::Cancelled => Self::Cancelled,
            F::TpmGone => Self::TpmGone,
            F::TpmDenied { fix } => Self::TpmDenied { fix },
            F::BindingGone(reason) => Self::BindingGone { reason },
            F::Corrupt(reason) => Self::Corrupt { reason },
            F::Io(reason) => Self::Io { reason },
            F::Tpm(reason) => Self::Tpm { reason },
        }
    }
}

/// The machine's TPM and keyring, as this build can reach them.
fn machine() -> vault::Platform {
    #[cfg(target_os = "linux")]
    let tpm: Option<Box<dyn vault::Tpm>> = Some(Box::new(vault::LinuxTpm::device()));
    #[cfg(not(target_os = "linux"))]
    let tpm: Option<Box<dyn vault::Tpm>> = None;
    vault::Platform {
        tpm,
        binding: None,
        hello: false,
    }
}

/// The device key of one desktop profile.
#[derive(uniffi::Object)]
pub struct DesktopVault {
    inner: Arc<vault::DesktopVault>,
}

impl DesktopVault {
    fn on(dir: &str, platform: vault::Platform) -> Result<Arc<Self>, DesktopVaultError> {
        let inner = vault::DesktopVault::open(Path::new(dir), platform)?;
        Ok(Arc::new(DesktopVault {
            inner: Arc::new(inner),
        }))
    }
}

#[uniffi::export]
impl DesktopVault {
    /// The vault in the profile directory `dir`, on this machine's TPM.
    #[uniffi::constructor]
    pub fn open(dir: String) -> Result<Arc<Self>, DesktopVaultError> {
        DesktopVault::on(&dir, machine())
    }

    /// The vault in `dir` as on a machine without a TPM: the passphrase
    /// tier. For development builds and tests; the app uses `open`.
    #[uniffi::constructor]
    pub fn open_without_tpm(dir: String) -> Result<Arc<Self>, DesktopVaultError> {
        DesktopVault::on(
            &dir,
            vault::Platform {
                tpm: None,
                binding: None,
                hello: false,
            },
        )
    }

    /// What setting the vault up here will ask for and give.
    pub fn setup(&self) -> VaultSetup {
        let s = self.inner.setup();
        VaultSetup {
            tier: s.tier.into(),
            needs: match s.needs {
                vault::Needs::Hello => Needs::Hello,
                vault::Needs::Pin => Needs::Pin,
                vault::Needs::Passphrase => Needs::Passphrase,
            },
            tpm: match s.tpm {
                vault::TpmStatus::Present => TpmState::Present,
                vault::TpmStatus::Absent => TpmState::Absent,
                vault::TpmStatus::Denied { fix } => TpmState::Denied { fix },
            },
        }
    }

    /// Whether the vault has been set up on this device.
    pub fn is_set_up(&self) -> bool {
        self.inner.is_set_up()
    }

    /// Whether a TPM is usable now under a vault that has none.
    pub fn upgrade_available(&self) -> bool {
        self.inner.upgrade_available()
    }

    /// Sets the vault up and leaves it unlocked; `secret` is the PIN or the
    /// passphrase, none under Hello.
    pub fn create(&self, secret: Option<String>) -> Result<Tier, DesktopVaultError> {
        Ok(self.inner.create(secret.as_deref())?.into())
    }

    /// Opens the vault; call before `Engine.unlock`.
    pub fn unlock(&self, secret: Option<String>) -> Result<(), DesktopVaultError> {
        Ok(self.inner.unlock(secret.as_deref())?)
    }

    /// Forgets what the unlock opened.
    pub fn lock(&self) {
        self.inner.lock();
    }

    /// The vault as the engine takes it.
    pub fn key_vault(&self) -> Arc<dyn KeyVault> {
        Arc::new(EngineVault(self.inner.clone()))
    }
}

/// The desktop vault behind the core's `KeyVault` interface.
struct EngineVault(Arc<vault::DesktopVault>);

impl KeyVault for EngineVault {
    fn create(&self) -> Result<Tier, VaultError> {
        hqchat_engine::KeyVault::create(self.0.as_ref())
            .map(Into::into)
            .map_err(vault_error)
    }
    fn device_public_key(&self) -> Result<Vec<u8>, VaultError> {
        self.0.device_public_key().map_err(vault_error)
    }
    fn agree(&self, ephemeral_public: Vec<u8>) -> Result<Vec<u8>, VaultError> {
        self.0.agree(ephemeral_public).map_err(vault_error)
    }
    fn state_secret(&self) -> Result<Vec<u8>, VaultError> {
        self.0.state_secret().map_err(vault_error)
    }
    fn tier(&self) -> Tier {
        hqchat_engine::KeyVault::tier(self.0.as_ref()).into()
    }
}

fn vault_error(e: hqchat_engine::VaultError) -> VaultError {
    match e {
        hqchat_engine::VaultError::Locked => VaultError::Locked,
        hqchat_engine::VaultError::Missing => VaultError::Missing,
        hqchat_engine::VaultError::Unavailable(reason) => VaultError::Unavailable { reason },
    }
}
