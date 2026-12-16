//! The Linux TPM backend against swtpm, a software TPM 2.0 started per test
//! (the Linux dev shell has it): the same commands a laptop's TPM gets.
#![cfg(target_os = "linux")]

#[allow(dead_code)]
mod support;

use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use hqchat_engine::{KeyVault, Tier};
use hqchat_vault_desktop::{
    DesktopVault, LinuxTpm, Platform, Tpm, TpmAuth, TpmError, TpmStatus, VaultFault,
};
use p256::SecretKey;
use p256::elliptic_curve::sec1::ToSec1Point;
use support::TempDir;
use zeroize::Zeroizing;

/// One swtpm on a free pair of ports (the swtpm TCTI takes the control port
/// to be the next one), stopped on drop.
struct Swtpm {
    child: Child,
    port: u16,
    _state: TempDir,
}

impl Swtpm {
    fn start() -> Swtpm {
        let state = TempDir::new();
        let port = loop {
            let a = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = a.local_addr().unwrap().port();
            if port < u16::MAX && TcpListener::bind(("127.0.0.1", port + 1)).is_ok() {
                break port;
            }
        };
        let child = Command::new("swtpm")
            .arg("socket")
            .arg("--tpm2")
            .arg("--tpmstate")
            .arg(format!("dir={}", state.0.display()))
            .arg("--server")
            .arg(format!("type=tcp,port={port},bindaddr=127.0.0.1"))
            .arg("--ctrl")
            .arg(format!("type=tcp,port={},bindaddr=127.0.0.1", port + 1))
            .arg("--flags")
            .arg("not-need-init,startup-clear")
            // Its syscall filter fails to load in emulated containers.
            .arg("--seccomp")
            .arg("action=none")
            .stdout(Stdio::null())
            .spawn()
            .expect("swtpm is in the Linux dev shell (nix develop)");
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(Instant::now() < deadline, "swtpm did not start");
            std::thread::sleep(Duration::from_millis(50));
        }
        Swtpm {
            child,
            port,
            _state: state,
        }
    }

    fn tpm(&self) -> LinuxTpm {
        LinuxTpm::with_tcti(&format!("swtpm:host=127.0.0.1,port={}", self.port)).unwrap()
    }
}

impl Drop for Swtpm {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn pin(p: &str) -> TpmAuth {
    TpmAuth::Pin(Zeroizing::new(p.to_owned()))
}

fn point(secret: &[u8; 32]) -> (SecretKey, p256::PublicKey) {
    let sk = SecretKey::from_slice(secret).unwrap();
    let pk = sk.public_key();
    (sk, pk)
}

#[test]
fn a_tpm_key_agrees_as_p256_ecdh_does() {
    let sw = Swtpm::start();
    let tpm = sw.tpm();
    assert_eq!(tpm.status(), TpmStatus::Present);
    let key = tpm.create_key(&pin("482916")).unwrap();
    assert_eq!(key.public.len(), 65);
    let device = p256::PublicKey::from_sec1_bytes(&key.public).unwrap();

    let session = tpm.open(&key.blob, &pin("482916")).unwrap();
    for seed in [1u8, 2, 3] {
        let (eph, eph_pub) = point(&[seed; 32]);
        let expect = p256::ecdh::diffie_hellman(eph.to_nonzero_scalar(), device.as_affine());
        let got = session.agree(&eph_pub).unwrap();
        assert_eq!(got.as_slice(), expect.raw_secret_bytes().as_slice());
    }
}

#[test]
fn a_wrong_pin_is_refused_and_the_lockout_follows() {
    let sw = Swtpm::start();
    let tpm = sw.tpm();
    let key = tpm.create_key(&pin("482916")).unwrap();
    assert_eq!(
        tpm.open(&key.blob, &pin("000000")).err(),
        Some(TpmError::AuthFailed)
    );
    let mut locked = false;
    for _ in 0..64 {
        match tpm.open(&key.blob, &pin("000000")).err() {
            Some(TpmError::AuthFailed) => {}
            Some(TpmError::LockedOut) => {
                locked = true;
                break;
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    assert!(locked, "the TPM's dictionary-attack lockout never came");
    assert_eq!(
        tpm.open(&key.blob, &pin("482916")).err(),
        Some(TpmError::LockedOut)
    );
}

#[test]
fn sealed_data_comes_back_only_from_the_same_tpm() {
    let (a, b) = (Swtpm::start(), Swtpm::start());
    let blob = a.tpm().seal(&[9u8; 32]).unwrap();
    assert_eq!(a.tpm().unseal(&blob).unwrap().as_slice(), &[9u8; 32]);
    assert!(
        b.tpm().unseal(&blob).is_err(),
        "another TPM cannot unseal it"
    );
    assert!(
        a.tpm().unseal(&blob[1..]).is_err(),
        "a damaged blob is an error"
    );
}

#[test]
fn a_key_from_another_tpm_does_not_load() {
    let (a, b) = (Swtpm::start(), Swtpm::start());
    let key = a.tpm().create_key(&pin("482916")).unwrap();
    assert!(b.tpm().open(&key.blob, &pin("482916")).is_err());
}

#[test]
fn a_tpm_that_stops_answering_is_gone() {
    let sw = Swtpm::start();
    let tpm = sw.tpm();
    let key = tpm.create_key(&pin("482916")).unwrap();
    let session = tpm.open(&key.blob, &pin("482916")).unwrap();
    drop(sw);
    let (_, eph_pub) = point(&[5; 32]);
    assert!(session.agree(&eph_pub).is_err());
    assert_eq!(tpm.status(), TpmStatus::Absent);
}

#[test]
fn the_vault_on_a_linux_tpm_is_the_pin_tier() {
    let sw = Swtpm::start();
    let dir = TempDir::new();
    let platform = || Platform {
        tpm: Some(Box::new(sw.tpm())),
        binding: None,
        hello: false,
    };
    let v = DesktopVault::open(&dir.0, platform()).unwrap();
    assert_eq!(v.create(Some("482916")).unwrap(), Tier::HardwarePasscode);
    let state = v.state_secret().unwrap();
    drop(v);

    let v = DesktopVault::open(&dir.0, platform()).unwrap();
    assert_eq!(v.unlock(Some("000000")), Err(VaultFault::WrongSecret));
    v.unlock(Some("482916")).unwrap();
    assert_eq!(v.state_secret().unwrap(), state);
    let device = p256::PublicKey::from_sec1_bytes(&v.device_public_key().unwrap()).unwrap();
    let (eph, eph_pub) = point(&[7; 32]);
    let expect = p256::ecdh::diffie_hellman(eph.to_nonzero_scalar(), device.as_affine());
    let got = v
        .agree(eph_pub.to_sec1_point(false).as_bytes().to_vec())
        .unwrap();
    assert_eq!(got.as_slice(), expect.raw_secret_bytes().as_slice());
}

#[test]
fn no_tpm_device_is_absent() {
    let tpm = LinuxTpm::device_at("/nonexistent/tpmrm0");
    assert_eq!(tpm.status(), TpmStatus::Absent);
}
