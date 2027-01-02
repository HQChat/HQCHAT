//! The desktop library as the Kotlin app sees it: the vault set up and
//! unlocked through this crate's API, the core's engine running on it.

use std::sync::Arc;

use hqchat_desktop::{DesktopVault, DesktopVaultError, Needs};
use hqchat_engine::software::MemoryStore;
use hqchat_ffi::{Config, Device, Effect, Engine, Store, StoreError, Tier};

struct Blobs(MemoryStore);

impl Store for Blobs {
    fn get(&self, key: String) -> Option<Vec<u8>> {
        hqchat_engine::Store::get(&self.0, key)
    }
    fn put(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        hqchat_engine::Store::put(&self.0, key, value).map_err(|_| StoreError::Write {
            reason: "full".into(),
        })
    }
    fn append(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        hqchat_engine::Store::append(&self.0, key, value).map_err(|_| StoreError::Write {
            reason: "full".into(),
        })
    }
    fn delete(&self, key: String) {
        hqchat_engine::Store::delete(&self.0, key)
    }
    fn list(&self, prefix: String) -> Vec<String> {
        hqchat_engine::Store::list(&self.0, prefix)
    }
}

fn config() -> Config {
    Config {
        server_url: "https://hqchat.test".into(),
        profile_id: "p".into(),
        device: Device::Linux,
        hqn_pins: vec![],
        media_url: None,
        moderation_key: None,
        hide: false,
    }
}

fn temp_dir() -> std::path::PathBuf {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).unwrap();
    let dir = std::env::temp_dir().join(format!("hqchat-desktop-{}", hex::encode(b)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const PASS: &str = "correct horse battery";

#[test]
fn an_identity_lives_on_the_desktop_vault_across_restarts() {
    let dir = temp_dir();
    let path = dir.to_string_lossy().into_owned();
    let store: Arc<dyn Store> = Arc::new(Blobs(MemoryStore::default()));

    // A machine with no TPM for this user: CI runners, VMs, macOS in development.
    let vault = DesktopVault::open_without_tpm(path.clone()).unwrap();
    let setup = vault.setup();
    assert_eq!(
        (setup.needs, setup.tier),
        (Needs::Passphrase, Tier::Software)
    );
    assert!(!vault.is_set_up());
    assert_eq!(vault.create(Some(PASS.into())).unwrap(), Tier::Software);
    let engine = Engine::new(config(), vault.key_vault(), store.clone()).unwrap();
    assert_eq!(
        engine.create_identity(1_789_689_600_000).unwrap(),
        vec![Effect::TierChanged {
            tier: Tier::Software
        }]
    );
    drop(engine);

    let vault = DesktopVault::open_without_tpm(path).unwrap();
    assert!(vault.is_set_up());
    let engine = Engine::new(config(), vault.key_vault(), store).unwrap();
    assert!(engine.unlock(0).is_err(), "locked until the passphrase");
    assert_eq!(
        vault.unlock(Some("wrong passphrase".into())),
        Err(DesktopVaultError::WrongSecret)
    );
    vault.unlock(Some(PASS.into())).unwrap();
    assert_eq!(engine.unlock(0).unwrap(), vec![Effect::FriendsChanged]);
    vault.lock();
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_shell_is_told_what_failed() {
    let dir = temp_dir();
    let vault = DesktopVault::open_without_tpm(dir.to_string_lossy().into_owned()).unwrap();
    assert_eq!(
        vault.create(Some("short".into())),
        Err(DesktopVaultError::WeakSecret)
    );
    assert_eq!(
        vault.unlock(Some(PASS.into())),
        Err(DesktopVaultError::NotSetUp)
    );
    vault.create(Some(PASS.into())).unwrap();
    assert_eq!(
        vault.create(Some(PASS.into())),
        Err(DesktopVaultError::AlreadySetUp)
    );
    std::fs::write(dir.join("vault.bin"), b"not a vault").unwrap();
    assert!(matches!(
        DesktopVault::open_without_tpm(dir.to_string_lossy().into_owned()),
        Err(DesktopVaultError::Corrupt { .. })
    ));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_machine_vault_opens_whatever_the_machine_has() {
    // The real platform: a TPM where there is one, the passphrase tier else.
    let dir = temp_dir();
    let vault = DesktopVault::open(dir.to_string_lossy().into_owned()).unwrap();
    assert!(!vault.is_set_up());
    let _ = vault.setup();
    let _ = std::fs::remove_dir_all(dir);
}
