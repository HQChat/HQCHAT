//! What `DirStore::append` keeps on the disk.

use super::*;

/// A store under a directory of its own, removed when the test is done.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> (Self, DirStore) {
        let root = std::env::temp_dir().join(format!("dirstore-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let store = DirStore::new(&root).unwrap();
        (Scratch(root), store)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_blob_grows_by_what_is_appended_to_it() {
    let (scratch, store) = Scratch::new("append");
    store.append("media/c/m".into(), vec![1, 2]).unwrap();
    store.append("media/c/m".into(), vec![3]).unwrap();
    assert_eq!(store.get("media/c/m".into()), Some(vec![1, 2, 3]));
    assert_eq!(store.list("media/".into()), vec!["media/c/m".to_owned()]);

    // It is the owner's alone, as a blob written whole is.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(scratch.0.join("media/c/m"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // A blob written whole replaces what was appended.
    store.put("media/c/m".into(), vec![9]).unwrap();
    assert_eq!(store.get("media/c/m".into()), Some(vec![9]));
}

#[test]
fn a_key_that_names_no_file_is_refused() {
    let (_scratch, store) = Scratch::new("bad-key");
    for key in ["", "../out", "a//b", "a/./b"] {
        assert!(store.append(key.into(), vec![1]).is_err(), "{key:?}");
    }
}
