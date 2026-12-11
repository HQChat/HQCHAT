//! What the vault needs from the machine: a TPM 2.0, and a way to bind bytes
//! to this user on this machine (DPAPI on Windows, the Secret Service on
//! Linux). The real ones live in their own modules, the only place with
//! `unsafe` (their FFI); the tests use fakes.

use zeroize::Zeroizing;

/// Whether the TPM can be used by this user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TpmStatus {
    /// Usable.
    Present,
    /// No TPM, or none the platform exposes.
    Absent,
    /// There is one, but this user may not open it (Linux: not in the `tss`
    /// group; a Flatpak without the device). `fix` is the command to show.
    Denied {
        /// What the user runs to get access.
        fix: String,
    },
}

/// How the user authorises the TPM key.
pub enum TpmAuth {
    /// Windows Hello (face, fingerprint or its PIN), prompted by Windows.
    Hello,
    /// The key's own PIN (its TPM authValue), behind the TPM's
    /// dictionary-attack lockout.
    Pin(Zeroizing<String>),
}

/// Why a TPM call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TpmError {
    /// A wrong PIN, or Hello did not recognise the user.
    AuthFailed,
    /// Too many wrong PINs: the TPM refuses until its lockout ends.
    LockedOut,
    /// The user dismissed the prompt.
    Cancelled,
    /// The TPM is not there any more.
    Gone,
    /// Anything else the platform said.
    Other(String),
}

/// A P-256 key created in the TPM.
pub struct TpmKey {
    /// 65-byte uncompressed point.
    pub public: Vec<u8>,
    /// The wrapped private key, loadable only by this TPM.
    pub blob: Vec<u8>,
}

/// A TPM 2.0.
pub trait Tpm: Send + Sync {
    /// Whether it can be used now.
    fn status(&self) -> TpmStatus;
    /// A new non-exportable P-256 key behind `auth`.
    fn create_key(&self, auth: &TpmAuth) -> Result<TpmKey, TpmError>;
    /// The key in `blob`, authorised once: agreements need no further prompt
    /// until the session is dropped.
    fn open(&self, blob: &[u8], auth: &TpmAuth) -> Result<Box<dyn TpmSession>, TpmError>;
    /// `data` sealed to this TPM, with no user authorisation.
    fn seal(&self, data: &[u8]) -> Result<Vec<u8>, TpmError>;
    /// What [`Tpm::seal`] sealed.
    fn unseal(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, TpmError>;
}

/// A TPM key the user authorised.
pub trait TpmSession: Send + Sync {
    /// One ECDH (TPM2_ECDH_ZGen): the 32-byte x coordinate.
    fn agree(&self, peer: &p256::PublicKey) -> Result<Zeroizing<[u8; 32]>, TpmError>;
}

/// Why the machine binding failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindingError(pub String);

/// Binds bytes to this user on this machine: what it wraps cannot be
/// unwrapped from a copy of the files elsewhere.
pub trait Binding: Send + Sync {
    /// Whether it can be used now (the Secret Service may not be running).
    fn available(&self) -> bool;
    /// `data`, bound.
    fn wrap(&self, data: &[u8]) -> Result<Vec<u8>, BindingError>;
    /// What [`Binding::wrap`] bound.
    fn unwrap(&self, data: &[u8]) -> Result<Zeroizing<Vec<u8>>, BindingError>;
}

/// The machine the vault runs on.
pub struct Platform {
    /// The TPM, if the build has a backend for this OS.
    pub tpm: Option<Box<dyn Tpm>>,
    /// DPAPI or the Secret Service, if there is one.
    pub binding: Option<Box<dyn Binding>>,
    /// Windows: the TPM key is gated by Windows Hello, not a PIN of ours.
    pub hello: bool,
}
