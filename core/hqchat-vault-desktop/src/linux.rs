//! The TPM on Linux, through tpm2-tss (ESAPI), at `/dev/tpmrm0` (the
//! kernel's resource manager).
//!
//! Every command runs in a salted HMAC session on the storage primary key,
//! with parameter encryption: the PIN, the peer point and the shared secret
//! never cross the bus to a discrete TPM in clear. The storage primary is
//! derived again on each use (same template, same key on the same TPM), so
//! nothing is left in the TPM's NV memory.
//!
//! An ESAPI context cannot move between threads, and the vault is shared
//! across them; a key the user authorised therefore stays loaded in a worker
//! thread that owns its context, until its [`TpmSession`] is dropped.

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::mpsc;

use p256::elliptic_curve::sec1::ToSec1Point;
use serde::{Deserialize, Serialize};
use tss_esapi::attributes::{ObjectAttributesBuilder, SessionAttributesBuilder};
use tss_esapi::constants::SessionType;
use tss_esapi::constants::response_code::Tss2ResponseCodeKind;
use tss_esapi::handles::{KeyHandle, ObjectHandle, SessionHandle};
use tss_esapi::interface_types::algorithm::{HashingAlgorithm, PublicAlgorithm};
use tss_esapi::interface_types::ecc::EccCurve;
use tss_esapi::interface_types::resource_handles::Hierarchy;
use tss_esapi::interface_types::session_handles::AuthSession;
use tss_esapi::structures::{
    Auth, Digest, EccParameter, EccPoint, EccScheme, HashScheme, KeyDerivationFunctionScheme,
    KeyedHashScheme, Private, Public, PublicBuilder, PublicEccParametersBuilder,
    PublicKeyedHashParameters, SensitiveData, SymmetricDefinition, SymmetricDefinitionObject,
};
use tss_esapi::tcti_ldr::DeviceConfig;
use tss_esapi::traits::{Marshall, UnMarshall};
use tss_esapi::{Context, TctiNameConf};
use zeroize::Zeroizing;

use crate::platform::{Tpm, TpmAuth, TpmError, TpmKey, TpmSession, TpmStatus};

/// The kernel's TPM resource manager.
pub const TPM_DEVICE: &str = "/dev/tpmrm0";

/// What fixes a TPM this user may not open, outside a sandbox.
const GROUP_FIX: &str = "sudo usermod -aG tss \"$USER\", then log out and back in";

/// The TPM 2.0 of a Linux machine.
pub struct LinuxTpm {
    tcti: Option<TctiNameConf>,
    device: Option<PathBuf>,
}

impl LinuxTpm {
    /// The machine's TPM, at [`TPM_DEVICE`].
    pub fn device() -> LinuxTpm {
        LinuxTpm::device_at(TPM_DEVICE)
    }

    /// The TPM at `path`.
    pub fn device_at(path: impl AsRef<Path>) -> LinuxTpm {
        let path = path.as_ref().to_path_buf();
        let tcti = path
            .to_str()
            .and_then(|p| DeviceConfig::from_str(p).ok())
            .map(TctiNameConf::Device);
        LinuxTpm {
            tcti,
            device: Some(path),
        }
    }

    /// A TPM behind a tpm2-tss TCTI string (`swtpm:host=…,port=…` for the
    /// tests' software TPM).
    pub fn with_tcti(conf: &str) -> Result<LinuxTpm, TpmError> {
        let tcti = TctiNameConf::from_str(conf).map_err(|e| TpmError::Other(e.to_string()))?;
        Ok(LinuxTpm {
            tcti: Some(tcti),
            device: None,
        })
    }

    fn context(&self) -> Result<Context, TpmError> {
        let tcti = self.tcti.clone().ok_or(TpmError::Gone)?;
        Context::new(tcti).map_err(|_| TpmError::Gone)
    }
}

/// Where a key or sealed object lives outside the TPM: its wrapped private
/// part and its public area.
#[derive(Serialize, Deserialize)]
struct Blob {
    private: Vec<u8>,
    public: Vec<u8>,
}

impl Blob {
    fn encode(private: &Private, public: &Public) -> Result<Vec<u8>, TpmError> {
        let blob = Blob {
            private: private.value().to_vec(),
            public: public.marshall().map_err(err)?,
        };
        postcard::to_stdvec(&blob).map_err(|e| TpmError::Other(e.to_string()))
    }

    fn decode(bytes: &[u8]) -> Result<(Private, Public), TpmError> {
        let blob: Blob = postcard::from_bytes(bytes)
            .map_err(|_| TpmError::Other("a damaged TPM blob".into()))?;
        let private = Private::try_from(blob.private).map_err(err)?;
        let public = Public::unmarshall(&blob.public).map_err(err)?;
        Ok((private, public))
    }
}

fn err(e: tss_esapi::Error) -> TpmError {
    if let tss_esapi::Error::Tss2Error(rc) = e {
        match rc.kind() {
            Some(Tss2ResponseCodeKind::AuthFail | Tss2ResponseCodeKind::BadAuth) => {
                return TpmError::AuthFailed;
            }
            Some(Tss2ResponseCodeKind::Lockout) => return TpmError::LockedOut,
            _ => {}
        }
    }
    TpmError::Other(e.to_string())
}

/// The TCG storage primary key template (ECC P-256, AES-128-CFB).
fn primary(ctx: &mut Context) -> Result<KeyHandle, TpmError> {
    let params = PublicEccParametersBuilder::new_restricted_decryption_key(
        SymmetricDefinitionObject::AES_128_CFB,
        EccCurve::NistP256,
    )
    .build()
    .map_err(err)?;
    let attributes = ObjectAttributesBuilder::new()
        .with_fixed_tpm(true)
        .with_fixed_parent(true)
        .with_sensitive_data_origin(true)
        .with_user_with_auth(true)
        .with_no_da(true)
        .with_restricted(true)
        .with_decrypt(true)
        .build()
        .map_err(err)?;
    let public = PublicBuilder::new()
        .with_public_algorithm(PublicAlgorithm::Ecc)
        .with_name_hashing_algorithm(HashingAlgorithm::Sha256)
        .with_object_attributes(attributes)
        .with_ecc_parameters(params)
        .with_ecc_unique_identifier(EccPoint::default())
        .build()
        .map_err(err)?;
    ctx.execute_with_nullauth_session(|c| {
        c.create_primary(Hierarchy::Owner, public, None, None, None, None)
    })
    .map(|r| r.key_handle)
    .map_err(err)
}

/// A salted HMAC session on `primary`, encrypting responses, and commands
/// too when `decrypt` (only commands whose first parameter is a buffer).
fn session(ctx: &mut Context, primary: KeyHandle, decrypt: bool) -> Result<AuthSession, TpmError> {
    let session = ctx
        .start_auth_session(
            Some(primary),
            None,
            None,
            SessionType::Hmac,
            SymmetricDefinition::AES_128_CFB,
            HashingAlgorithm::Sha256,
        )
        .map_err(err)?
        .ok_or_else(|| TpmError::Other("the TPM gave no session".into()))?;
    let (attributes, mask) = SessionAttributesBuilder::new()
        .with_continue_session(true)
        .with_decrypt(decrypt)
        .with_encrypt(true)
        .build();
    ctx.tr_sess_set_attributes(session, attributes, mask)
        .map_err(err)?;
    ctx.set_sessions((Some(session), None, None));
    Ok(session)
}

/// Flushes what a command sequence left loaded, whatever its outcome; the
/// TPM has few transient slots.
fn flush(ctx: &mut Context, objects: &[ObjectHandle]) {
    ctx.clear_sessions();
    for &h in objects {
        // A handle that is already gone has nothing left to free.
        let _ = ctx.flush_context(h);
    }
}

fn session_object(s: AuthSession) -> ObjectHandle {
    ObjectHandle::from(SessionHandle::from(s))
}

/// Runs `f` with the storage primary and a session on it, then flushes both.
fn with_primary<T>(
    ctx: &mut Context,
    decrypt: bool,
    f: impl FnOnce(&mut Context, KeyHandle) -> Result<T, TpmError>,
) -> Result<T, TpmError> {
    let primary = primary(ctx)?;
    let result = session(ctx, primary, decrypt).and_then(|s| {
        let out = f(ctx, primary);
        flush(ctx, &[session_object(s)]);
        out
    });
    flush(ctx, &[primary.into()]);
    result
}

fn pin_of(auth: &TpmAuth) -> Result<Auth, TpmError> {
    match auth {
        TpmAuth::Pin(pin) => Auth::try_from(pin.as_bytes().to_vec()).map_err(err),
        TpmAuth::Hello => Err(TpmError::Other("Windows Hello is not on Linux".into())),
    }
}

/// `p` as the TPM takes it: x and y, 32 bytes each.
fn tpm_point(p: &p256::PublicKey) -> Result<EccPoint, TpmError> {
    let encoded = p.to_sec1_point(false);
    let (x, y) = encoded
        .as_bytes()
        .get(1..)
        .and_then(|xy| xy.split_at_checked(32))
        .ok_or_else(|| TpmError::Other("not an uncompressed point".into()))?;
    Ok(EccPoint::new(
        EccParameter::try_from(x.to_vec()).map_err(err)?,
        EccParameter::try_from(y.to_vec()).map_err(err)?,
    ))
}

/// A coordinate the TPM returned, left-padded to 32 bytes.
fn coordinate(c: &EccParameter) -> Result<Zeroizing<[u8; 32]>, TpmError> {
    let bytes = c.value();
    let mut out = Zeroizing::new([0u8; 32]);
    let start = out
        .len()
        .checked_sub(bytes.len())
        .ok_or_else(|| TpmError::Other("a coordinate longer than 32 bytes".into()))?;
    out.get_mut(start..)
        .ok_or_else(|| TpmError::Other("a coordinate longer than 32 bytes".into()))?
        .copy_from_slice(bytes);
    Ok(out)
}

fn ecdh(
    ctx: &mut Context,
    key: KeyHandle,
    peer: &p256::PublicKey,
) -> Result<Zeroizing<[u8; 32]>, TpmError> {
    let z = ctx.ecdh_z_gen(key, tpm_point(peer)?).map_err(err)?;
    coordinate(z.x())
}

type Request = (
    p256::PublicKey,
    mpsc::Sender<Result<Zeroizing<[u8; 32]>, TpmError>>,
);

/// A loaded, authorised key, owned by its worker thread.
struct LinuxSession {
    requests: mpsc::Sender<Request>,
}

impl TpmSession for LinuxSession {
    fn agree(&self, peer: &p256::PublicKey) -> Result<Zeroizing<[u8; 32]>, TpmError> {
        let (reply, answer) = mpsc::channel();
        self.requests
            .send((*peer, reply))
            .map_err(|_| TpmError::Gone)?;
        answer.recv().map_err(|_| TpmError::Gone)?
    }
}

/// Loads the key and proves the PIN with one ECDH (on the curve's
/// generator); the key then stays loaded for `serve`.
fn load_authorised(
    tcti: TctiNameConf,
    blob: &[u8],
    pin: Auth,
) -> Result<(Context, KeyHandle), TpmError> {
    let (private, public) = Blob::decode(blob)?;
    let mut ctx = Context::new(tcti).map_err(|_| TpmError::Gone)?;
    let key = with_primary(&mut ctx, true, |c, primary| {
        c.load(primary, private, public).map_err(err)
    })?;
    let checked = (|| {
        ctx.tr_set_auth(key.into(), pin).map_err(err)?;
        let generator = p256::PublicKey::from_affine(p256::AffinePoint::GENERATOR)
            .map_err(|_| TpmError::Other("the P-256 generator".into()))?;
        let primary = primary(&mut ctx)?;
        let s = session(&mut ctx, primary, true);
        let outcome = s.and_then(|_| ecdh(&mut ctx, key, &generator));
        flush(&mut ctx, &[primary.into()]);
        outcome
    })();
    match checked {
        Ok(_) => Ok((ctx, key)),
        Err(e) => {
            flush(&mut ctx, &[key.into()]);
            Err(e)
        }
    }
}

impl Tpm for LinuxTpm {
    fn status(&self) -> TpmStatus {
        let Some(device) = &self.device else {
            return if self.context().is_ok() {
                TpmStatus::Present
            } else {
                TpmStatus::Absent
            };
        };
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(device)
        {
            Ok(_) => TpmStatus::Present,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => TpmStatus::Denied {
                fix: GROUP_FIX.into(),
            },
            Err(_) => match std::env::var("FLATPAK_ID") {
                // A Flatpak sees no /dev/tpmrm0 unless it is given the devices.
                Ok(id) if Path::new("/.flatpak-info").exists() => TpmStatus::Denied {
                    fix: format!("flatpak override --user --device=all {id}"),
                },
                _ => TpmStatus::Absent,
            },
        }
    }

    fn create_key(&self, auth: &TpmAuth) -> Result<TpmKey, TpmError> {
        let pin = pin_of(auth)?;
        let params = PublicEccParametersBuilder::new()
            .with_ecc_scheme(EccScheme::EcDh(HashScheme::new(HashingAlgorithm::Sha256)))
            .with_curve(EccCurve::NistP256)
            .with_is_signing_key(false)
            .with_is_decryption_key(true)
            .with_restricted(false)
            .with_key_derivation_function_scheme(KeyDerivationFunctionScheme::Null)
            .build()
            .map_err(err)?;
        // Not no_da: wrong PINs count towards the TPM's lockout.
        let attributes = ObjectAttributesBuilder::new()
            .with_fixed_tpm(true)
            .with_fixed_parent(true)
            .with_sensitive_data_origin(true)
            .with_user_with_auth(true)
            .with_decrypt(true)
            .build()
            .map_err(err)?;
        let template = PublicBuilder::new()
            .with_public_algorithm(PublicAlgorithm::Ecc)
            .with_name_hashing_algorithm(HashingAlgorithm::Sha256)
            .with_object_attributes(attributes)
            .with_ecc_parameters(params)
            .with_ecc_unique_identifier(EccPoint::default())
            .build()
            .map_err(err)?;
        let mut ctx = self.context()?;
        let created = with_primary(&mut ctx, true, |c, primary| {
            c.create(primary, template, Some(pin), None, None, None)
                .map_err(err)
        })?;
        let Public::Ecc { unique, .. } = &created.out_public else {
            return Err(TpmError::Other("the TPM made a key that is not ECC".into()));
        };
        let mut public = vec![0x04];
        public.extend_from_slice(coordinate(unique.x())?.as_ref());
        public.extend_from_slice(coordinate(unique.y())?.as_ref());
        Ok(TpmKey {
            public,
            blob: Blob::encode(&created.out_private, &created.out_public)?,
        })
    }

    fn open(&self, blob: &[u8], auth: &TpmAuth) -> Result<Box<dyn TpmSession>, TpmError> {
        let pin = pin_of(auth)?;
        let tcti = self.tcti.clone().ok_or(TpmError::Gone)?;
        let blob = blob.to_vec();
        let (requests, inbox) = mpsc::channel::<Request>();
        let (ready, loaded) = mpsc::channel();
        std::thread::Builder::new()
            .name("hqchat-tpm".into())
            .spawn(move || match load_authorised(tcti, &blob, pin) {
                Err(e) => {
                    let _ = ready.send(Err(e));
                }
                Ok((mut ctx, key)) => {
                    if ready.send(Ok(())).is_err() {
                        flush(&mut ctx, &[key.into()]);
                        return;
                    }
                    // Until the session is dropped, which closes the inbox.
                    for (peer, reply) in inbox {
                        let answer = primary(&mut ctx).and_then(|primary| {
                            let outcome = session(&mut ctx, primary, true).and_then(|s| {
                                let z = ecdh(&mut ctx, key, &peer);
                                flush(&mut ctx, &[session_object(s)]);
                                z
                            });
                            flush(&mut ctx, &[primary.into()]);
                            outcome
                        });
                        let _ = reply.send(answer);
                    }
                    flush(&mut ctx, &[key.into()]);
                }
            })
            .map_err(|e| TpmError::Other(e.to_string()))?;
        loaded
            .recv()
            .map_err(|_| TpmError::Other("the TPM worker stopped".into()))??;
        Ok(Box::new(LinuxSession { requests }))
    }

    fn seal(&self, data: &[u8]) -> Result<Vec<u8>, TpmError> {
        let attributes = ObjectAttributesBuilder::new()
            .with_fixed_tpm(true)
            .with_fixed_parent(true)
            .with_user_with_auth(true)
            .with_no_da(true)
            .build()
            .map_err(err)?;
        let template = PublicBuilder::new()
            .with_public_algorithm(PublicAlgorithm::KeyedHash)
            .with_name_hashing_algorithm(HashingAlgorithm::Sha256)
            .with_object_attributes(attributes)
            .with_keyed_hash_parameters(PublicKeyedHashParameters::new(KeyedHashScheme::Null))
            .with_keyed_hash_unique_identifier(Digest::default())
            .build()
            .map_err(err)?;
        let sensitive = SensitiveData::try_from(data.to_vec()).map_err(err)?;
        let mut ctx = self.context()?;
        let created = with_primary(&mut ctx, true, |c, primary| {
            c.create(primary, template, None, Some(sensitive), None, None)
                .map_err(err)
        })?;
        Blob::encode(&created.out_private, &created.out_public)
    }

    fn unseal(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, TpmError> {
        let (private, public) = Blob::decode(blob)?;
        let mut ctx = self.context()?;
        let object = with_primary(&mut ctx, true, |c, primary| {
            c.load(primary, private, public).map_err(err)
        })?;
        // Unseal has no command parameter to encrypt; its answer is.
        let out = with_primary(&mut ctx, false, |c, _| c.unseal(object.into()).map_err(err));
        flush(&mut ctx, &[object.into()]);
        Ok(Zeroizing::new(out?.value().to_vec()))
    }
}
