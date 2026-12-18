//! The desktop vault's tiers (docs/architecture/multiplatform.md, "Hardware
//! keys on every platform"): a TPM behind Windows Hello or a PIN when there
//! is one, else a key sealed under a passphrase; a TPM that disappears is an
//! error, never a downgrade.

mod support;

use std::sync::atomic::Ordering;

use hqchat_engine::{KeyVault, Tier, VaultError};
use hqchat_vault_desktop::{DesktopVault, Needs, RECORD_FILE, TpmStatus, VaultFault};
use p256::SecretKey;
use p256::elliptic_curve::sec1::ToSec1Point;
use support::{FakeBinding, FakeTpm, TempDir, linux, no_tpm, windows};

const PASS: &str = "correct horse battery";
const PIN: &str = "482916";

/// The ECDH the engine does when it seals, checked against `agree`.
fn engine_agrees(vault: &dyn KeyVault) -> bool {
    let device = p256::PublicKey::from_sec1_bytes(&vault.device_public_key().unwrap()).unwrap();
    let eph = SecretKey::from_slice(&[7u8; 32]).unwrap();
    let expect = p256::ecdh::diffie_hellman(eph.to_nonzero_scalar(), device.as_affine());
    let got = vault
        .agree(eph.public_key().to_sec1_point(false).as_bytes().to_vec())
        .unwrap();
    got == expect.raw_secret_bytes().as_slice()
}

#[test]
fn without_a_tpm_the_key_is_sealed_under_a_passphrase() {
    let dir = TempDir::new();
    let vault = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    let setup = vault.setup();
    assert_eq!(setup.needs, Needs::Passphrase);
    assert_eq!(setup.tier, Tier::Software);
    assert_eq!(setup.tpm, TpmStatus::Absent);
    assert_eq!(vault.create(Some(PASS)).unwrap(), Tier::Software);
    assert_eq!(KeyVault::tier(&vault), Tier::Software);
    assert!(engine_agrees(&vault));
    assert_eq!(vault.state_secret().unwrap().len(), 32);
}

#[test]
fn a_passphrase_opens_the_vault_again_after_a_restart() {
    let dir = TempDir::new();
    let (public, state) = {
        let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
        v.create(Some(PASS)).unwrap();
        (v.device_public_key().unwrap(), v.state_secret().unwrap())
    };
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    assert!(v.is_set_up());
    assert_eq!(
        v.device_public_key().unwrap(),
        public,
        "the public key is readable while locked"
    );
    assert_eq!(v.agree(vec![4; 65]), Err(VaultError::Locked));
    assert_eq!(v.state_secret(), Err(VaultError::Locked));
    v.unlock(Some(PASS)).unwrap();
    assert_eq!(v.state_secret().unwrap(), state);
    assert!(engine_agrees(&v));
}

#[test]
fn a_wrong_passphrase_leaves_it_locked() {
    let dir = TempDir::new();
    DesktopVault::open(&dir.0, no_tpm(None))
        .unwrap()
        .create(Some(PASS))
        .unwrap();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    assert_eq!(
        v.unlock(Some("correct horse battery!")),
        Err(VaultFault::WrongSecret)
    );
    assert_eq!(v.unlock(None), Err(VaultFault::WrongSecret));
    assert_eq!(v.state_secret(), Err(VaultError::Locked));
}

#[test]
fn a_short_passphrase_is_refused() {
    let dir = TempDir::new();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    for weak in [None, Some(""), Some("1234567"), Some("        ")] {
        assert_eq!(v.create(weak), Err(VaultFault::WeakSecret), "{weak:?}");
    }
    assert!(!v.is_set_up());
}

#[test]
fn lock_forgets_the_key() {
    let dir = TempDir::new();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    v.create(Some(PASS)).unwrap();
    v.lock();
    assert_eq!(v.agree(vec![4; 65]), Err(VaultError::Locked));
    assert_eq!(v.state_secret(), Err(VaultError::Locked));
}

#[test]
fn a_vault_is_created_once() {
    let dir = TempDir::new();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    v.create(Some(PASS)).unwrap();
    assert_eq!(v.create(Some(PASS)), Err(VaultFault::AlreadySetUp));
    // The engine's create, called right after the shell set the vault up.
    assert_eq!(KeyVault::create(&v), Ok(Tier::Software));
}

#[test]
fn the_engine_cannot_create_a_vault_the_shell_has_not_set_up() {
    let dir = TempDir::new();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    assert!(matches!(
        KeyVault::create(&v),
        Err(VaultError::Unavailable(_))
    ));
    assert_eq!(v.device_public_key(), Err(VaultError::Missing));
    assert_eq!(v.unlock(Some(PASS)), Err(VaultFault::NotSetUp));
}

#[test]
fn on_windows_a_tpm_key_behind_hello_is_the_strong_tier() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    let v = DesktopVault::open(&dir.0, windows(&tpm, &binding)).unwrap();
    let setup = v.setup();
    assert_eq!((setup.needs, setup.tier), (Needs::Hello, Tier::Hardware));
    assert_eq!(v.create(None).unwrap(), Tier::Hardware);
    assert!(engine_agrees(&v));

    let v = DesktopVault::open(&dir.0, windows(&tpm, &binding)).unwrap();
    tpm.state.hello_refuses.store(true, Ordering::SeqCst);
    assert_eq!(v.unlock(None), Err(VaultFault::Cancelled));
    tpm.state.hello_refuses.store(false, Ordering::SeqCst);
    v.unlock(None).unwrap();
    assert!(engine_agrees(&v));
}

#[test]
fn on_linux_a_tpm_key_behind_a_pin_is_the_passcode_tier() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    let setup = v.setup();
    assert_eq!(
        (setup.needs, setup.tier),
        (Needs::Pin, Tier::HardwarePasscode)
    );
    assert_eq!(
        v.create(Some("12")),
        Err(VaultFault::WeakSecret),
        "a PIN has at least 6 characters"
    );
    assert_eq!(v.create(Some(PIN)).unwrap(), Tier::HardwarePasscode);
    let state = v.state_secret().unwrap();

    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    assert_eq!(v.unlock(Some("000000")), Err(VaultFault::WrongSecret));
    v.unlock(Some(PIN)).unwrap();
    assert_eq!(v.state_secret().unwrap(), state);
    assert!(engine_agrees(&v));
}

#[test]
fn the_tpm_lockout_is_reported_as_such() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    DesktopVault::open(&dir.0, linux(&tpm, &binding))
        .unwrap()
        .create(Some(PIN))
        .unwrap();
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    for _ in 0..3 {
        assert_eq!(v.unlock(Some("000000")), Err(VaultFault::WrongSecret));
    }
    assert_eq!(v.unlock(Some(PIN)), Err(VaultFault::LockedOut));
}

#[test]
fn a_tpm_that_disappears_is_an_error_never_a_downgrade() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    DesktopVault::open(&dir.0, linux(&tpm, &binding))
        .unwrap()
        .create(Some(PIN))
        .unwrap();

    let v = DesktopVault::open(&dir.0, no_tpm(Some(&binding))).unwrap();
    assert_eq!(v.unlock(Some(PIN)), Err(VaultFault::TpmGone));
    assert_eq!(
        KeyVault::tier(&v),
        Tier::HardwarePasscode,
        "the stored tier stands"
    );

    tpm.state.absent.store(true, Ordering::SeqCst);
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    assert_eq!(v.unlock(Some(PIN)), Err(VaultFault::TpmGone));
    assert_eq!(
        v.create(Some(PASS)),
        Err(VaultFault::AlreadySetUp),
        "no new software vault over it"
    );
}

#[test]
fn a_tpm_that_appears_later_offers_an_upgrade() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    DesktopVault::open(&dir.0, no_tpm(Some(&binding)))
        .unwrap()
        .create(Some(PASS))
        .unwrap();
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    assert!(v.upgrade_available());
    v.unlock(Some(PASS)).unwrap();
    assert_eq!(
        KeyVault::tier(&v),
        Tier::Software,
        "offered, not done behind the user's back"
    );

    let v = DesktopVault::open(&dir.0, no_tpm(Some(&binding))).unwrap();
    assert!(!v.upgrade_available());
}

#[test]
fn a_denied_tpm_falls_back_and_says_how_to_fix_it() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    tpm.state.denied.store(true, Ordering::SeqCst);
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    let setup = v.setup();
    assert_eq!(setup.needs, Needs::Passphrase);
    match setup.tpm {
        TpmStatus::Denied { fix } => assert!(fix.contains("tss"), "{fix}"),
        other => panic!("expected Denied, got {other:?}"),
    }
    assert_eq!(v.create(Some(PASS)).unwrap(), Tier::Software);
}

#[test]
fn the_passphrase_tier_is_also_bound_to_the_machine_when_it_can_be() {
    let (dir, binding) = (TempDir::new(), FakeBinding::default());
    DesktopVault::open(&dir.0, no_tpm(Some(&binding)))
        .unwrap()
        .create(Some(PASS))
        .unwrap();

    // Copied to a machine without that keyring, the passphrase is not enough.
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    assert!(matches!(
        v.unlock(Some(PASS)),
        Err(VaultFault::BindingGone(_))
    ));
    binding.gone.store(true, Ordering::SeqCst);
    let v = DesktopVault::open(&dir.0, no_tpm(Some(&binding))).unwrap();
    assert!(matches!(
        v.unlock(Some(PASS)),
        Err(VaultFault::BindingGone(_))
    ));

    binding.gone.store(false, Ordering::SeqCst);
    let v = DesktopVault::open(&dir.0, no_tpm(Some(&binding))).unwrap();
    v.unlock(Some(PASS)).unwrap();
}

#[test]
fn agree_refuses_a_point_that_is_not_on_the_curve() {
    let dir = TempDir::new();
    let v = DesktopVault::open(&dir.0, no_tpm(None)).unwrap();
    v.create(Some(PASS)).unwrap();
    for bad in [vec![], vec![4; 65], vec![4; 64], vec![2; 33]] {
        assert!(matches!(v.agree(bad), Err(VaultError::Unavailable(_))));
    }
}

#[test]
fn the_engine_creates_and_reopens_an_identity_on_the_vault() {
    use hqchat_engine::software::MemoryStore;
    use hqchat_engine::{Engine, Store};
    use std::sync::Arc;

    let dir = TempDir::new();
    let store: Arc<dyn Store> = Arc::new(MemoryStore::default());
    let vault = Arc::new(DesktopVault::open(&dir.0, no_tpm(None)).unwrap());
    vault.create(Some(PASS)).unwrap();
    let engine = Engine::new(support::engine_config(), vault.clone(), store.clone()).unwrap();
    engine.create_identity(1_789_689_600_000).unwrap();
    drop(engine);
    drop(vault);

    let vault = Arc::new(DesktopVault::open(&dir.0, no_tpm(None)).unwrap());
    let engine = Engine::new(support::engine_config(), vault.clone(), store).unwrap();
    assert!(engine.unlock(0).is_err(), "locked until the passphrase");
    vault.unlock(Some(PASS)).unwrap();
    engine.unlock(0).unwrap();
}

#[test]
fn hello_is_asked_once_per_unlock_not_once_per_key_use() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    DesktopVault::open(&dir.0, windows(&tpm, &binding))
        .unwrap()
        .create(None)
        .unwrap();
    let v = DesktopVault::open(&dir.0, windows(&tpm, &binding)).unwrap();
    v.unlock(None).unwrap();
    tpm.state.hello_refuses.store(true, Ordering::SeqCst);
    for _ in 0..3 {
        assert!(engine_agrees(&v));
    }
}

#[test]
fn a_tpm_pulled_while_unlocked_fails_the_next_use() {
    let (dir, tpm, binding) = (TempDir::new(), FakeTpm::default(), FakeBinding::default());
    let v = DesktopVault::open(&dir.0, linux(&tpm, &binding)).unwrap();
    v.create(Some(PIN)).unwrap();
    tpm.state.absent.store(true, Ordering::SeqCst);
    let eph = SecretKey::from_slice(&[7u8; 32]).unwrap();
    let point = eph.public_key().to_sec1_point(false).as_bytes().to_vec();
    assert!(matches!(v.agree(point), Err(VaultError::Unavailable(_))));
}

#[test]
fn a_damaged_record_is_an_error_not_a_panic() {
    let dir = TempDir::new();
    DesktopVault::open(&dir.0, no_tpm(None))
        .unwrap()
        .create(Some(PASS))
        .unwrap();
    let path = dir.0.join(RECORD_FILE);
    let good = std::fs::read(&path).unwrap();
    for len in 0..good.len() {
        std::fs::write(&path, &good[..len]).unwrap();
        if let Ok(v) = DesktopVault::open(&dir.0, no_tpm(None)) {
            assert!(v.unlock(Some(PASS)).is_err(), "truncated to {len}");
        }
    }
    // Every flip costs a full Argon2id run when it parses: a sample of them.
    for i in (0..good.len()).step_by(good.len() / 24) {
        let mut bad = good.clone();
        bad[i] ^= 0x01;
        std::fs::write(&path, &bad).unwrap();
        if let Ok(v) = DesktopVault::open(&dir.0, no_tpm(None)) {
            assert!(v.unlock(Some(PASS)).is_err(), "byte {i} flipped");
        }
    }
}

#[cfg(unix)]
#[test]
fn the_record_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    DesktopVault::open(&dir.0, no_tpm(None))
        .unwrap()
        .create(Some(PASS))
        .unwrap();
    let mode = std::fs::metadata(dir.0.join(RECORD_FILE))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
    let names: Vec<_> = std::fs::read_dir(&dir.0)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(
        names,
        vec![std::ffi::OsString::from(RECORD_FILE)],
        "no temporary file left behind"
    );
}
