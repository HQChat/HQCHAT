//! A `Store` on the file system, for the bot: one file per blob under a
//! directory, written through a temporary file, synced, then renamed, so a
//! crash leaves the old blob or the new one and never half of either. Files
//! are readable by their owner only.

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

use hqchat_engine::{Store, StoreError};

pub struct DirStore {
    root: PathBuf,
    /// How many directories were read so far: what a test sees of a listing's reach.
    #[cfg(test)]
    dirs_read: std::sync::atomic::AtomicUsize,
}

impl DirStore {
    pub fn new(root: impl Into<PathBuf>) -> io::Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            #[cfg(test)]
            dirs_read: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// Keys are the engine's own (`state`, `session/…`, `msg/…/…`): every
    /// segment is hex, digits or a word, never `..`.
    fn path(&self, key: &str) -> Option<PathBuf> {
        let ok = !key.is_empty()
            && key.split('/').all(|s| {
                !s.is_empty()
                    && s != "."
                    && s != ".."
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            });
        ok.then(|| self.root.join(key))
    }

    /// The directory under the root that `key` names, when the walk below
    /// would reach it under that very key: every segment a plain name, not a
    /// temporary one, and the directory's own path once links are followed.
    /// A file system that folds case opens `MSG` for `msg`; no key says so.
    fn dir(&self, key: &str) -> Option<PathBuf> {
        let mut dir = fs::canonicalize(&self.root).ok()?;
        for segment in key.split('/') {
            if !is_plain_name(segment) || segment.starts_with(".tmp-") {
                return None;
            }
            dir.push(segment);
        }
        (fs::canonicalize(&dir).ok()? == dir).then_some(dir)
    }

    /// Adds to `out` every key under `dir`, whose own key is `prefix`, that
    /// goes through an entry of `dir` named from `name_start` on.
    fn walk(&self, dir: &Path, prefix: &str, name_start: &str, out: &mut Vec<String>) {
        #[cfg(test)]
        self.dirs_read
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(".tmp-") || !name.starts_with(name_start) {
                continue;
            }
            let key = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            // Symlinks are neither: nothing the store wrote points elsewhere.
            match entry.file_type() {
                Ok(t) if t.is_dir() => self.walk(&entry.path(), &key, "", out),
                Ok(t) if t.is_file() => out.push(key),
                _ => {}
            }
        }
    }
}

/// Whether `segment` is one ordinary name: not empty, `.` or `..`, and
/// without a separator of this platform.
fn is_plain_name(segment: &str) -> bool {
    let mut parts = Path::new(segment).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(name)), None) if name == OsStr::new(segment)
    )
}

impl Store for DirStore {
    fn get(&self, key: String) -> Option<Vec<u8>> {
        fs::read(self.path(&key)?).ok()
    }

    fn put(&self, key: String, value: Vec<u8>) -> Result<(), StoreError> {
        let bad_key = || StoreError::Write(format!("bad key {key}"));
        let path = self.path(&key).ok_or_else(bad_key)?;
        let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
            return Err(bad_key());
        };
        let tmp = dir.join(format!(".tmp-{}", name.to_string_lossy()));
        write_durably(dir, &tmp, &path, &value).map_err(|e| StoreError::Write(e.to_string()))
    }

    fn delete(&self, key: String) {
        if let Some(path) = self.path(&key) {
            let _ = fs::remove_file(path);
        }
    }

    /// A prefix names a directory, up to its last `/`, then the start of a
    /// name in it: only that directory is read, and below it the entries so
    /// named. The keys of a conversation cost a walk of that conversation,
    /// however many others the store holds.
    fn list(&self, prefix: String) -> Vec<String> {
        let mut out = Vec::new();
        match prefix.rsplit_once('/') {
            Some((dir_key, name_start)) => {
                if let Some(dir) = self.dir(dir_key) {
                    self.walk(&dir, dir_key, name_start, &mut out);
                }
            }
            None => self.walk(&self.root, "", &prefix, &mut out),
        }
        out.sort();
        out
    }
}

/// Writes `value` to `tmp`, syncs it, renames it over `path`, then syncs
/// the directory so the rename itself survives a power cut.
fn write_durably(dir: &Path, tmp: &Path, path: &Path, value: &[u8]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(tmp)?;
    file.write_all(value)?;
    file.sync_all()?;
    fs::rename(tmp, path)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    /// A directory of its own under the system's temporary one, removed on drop.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let dir = std::env::temp_dir().join(format!(
                "hqchat-node-store-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// The listing by the rule itself: every key under the root, whichever
    /// directory it is in, kept when it starts with `prefix`, sorted.
    fn list_all_then_filter(root: &Path, prefix: &str) -> Vec<String> {
        fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
            let Ok(entries) = fs::read_dir(dir) else {
                return;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with(".tmp-") {
                    continue;
                }
                let key = if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}/{name}")
                };
                match entry.file_type() {
                    Ok(t) if t.is_dir() => walk(&entry.path(), &key, out),
                    Ok(t) if t.is_file() => out.push(key),
                    _ => {}
                }
            }
        }
        let mut out = Vec::new();
        walk(root, "", &mut out);
        out.retain(|k| k.starts_with(prefix));
        out.sort();
        out
    }

    const KEYS: &[&str] = &[
        "state",
        "m",
        "session/aa01",
        "session/aa02",
        "session/ab01",
        "msg/c1/00000000000000000001",
        "msg/c1/00000000000000000002",
        "msg/c1/00000000000000000010",
        "msg/c10/00000000000000000001",
        "msg/c2/00000000000000000001",
        "msg/c2/00000000000000000002",
        "msg/c2/deep/er/leaf",
        "msgs/c1/00000000000000000001",
        "media/c1/a",
        "media/c2/b",
        "pending/0",
        "pending/1",
        "Upper/Case",
        "with-dash/and_underscore",
    ];

    /// A store with several conversations, and beside its own blobs what a
    /// stopped write or a hand can leave: temporary files, an empty
    /// directory, names no key has, links.
    fn populated(scratch: &Scratch) -> DirStore {
        let root = scratch.0.join("store");
        let store = DirStore::new(&root).unwrap();
        for key in KEYS {
            store
                .put((*key).to_owned(), key.as_bytes().to_vec())
                .unwrap();
        }
        fs::write(root.join(".tmp-state"), b"half").unwrap();
        fs::write(root.join("msg/c1/.tmp-00000000000000000003"), b"half").unwrap();
        fs::create_dir_all(root.join(".tmp-dir")).unwrap();
        fs::write(root.join(".tmp-dir/inside"), b"x").unwrap();
        fs::create_dir_all(root.join("msg/.tmp-c3")).unwrap();
        fs::write(root.join("msg/.tmp-c3/inside"), b"x").unwrap();
        fs::create_dir_all(root.join("msg/empty")).unwrap();
        fs::create_dir_all(root.join("odd.name")).unwrap();
        fs::write(root.join("odd.name/file with space"), b"x").unwrap();
        fs::write(root.join("msg/c1/.hidden"), b"x").unwrap();
        fs::create_dir_all(root.join("caf\u{e9}")).unwrap();
        fs::write(root.join("caf\u{e9}/au lait"), b"x").unwrap();
        #[cfg(unix)]
        {
            let outside = scratch.0.join("outside");
            fs::create_dir_all(&outside).unwrap();
            fs::write(outside.join("secret"), b"x").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("msg/link")).unwrap();
            std::os::unix::fs::symlink(outside.join("secret"), root.join("msg/c1/linked")).unwrap();
        }
        store
    }

    /// Every way into every key (each cut of it, with and without a slash
    /// after), and prefixes no key starts with.
    fn prefixes(root: &Path) -> BTreeSet<String> {
        let mut all = BTreeSet::new();
        for key in list_all_then_filter(root, "") {
            for (cut, _) in key.char_indices() {
                let head = key.get(..cut).unwrap();
                all.insert(head.to_owned());
                all.insert(format!("{head}/"));
            }
            all.insert(format!("{key}/"));
            all.insert(format!("{key}/x"));
            all.insert(key);
        }
        for odd in [
            "",
            "/",
            "//",
            "/msg/",
            ".",
            "./",
            "./msg/",
            "..",
            "../",
            "../outside/",
            "msg/../session/",
            "msg/./c1/",
            "msg//c1/",
            "msg/c1//",
            "msg/c1/../c2/",
            ".tmp-",
            ".tmp-dir/",
            ".tmp-dir/in",
            "msg/.tmp-c3/",
            "msg/c1/.tmp-",
            "msg/c1/.",
            "link/",
            "link/se",
            "msg/link/",
            "msg/c1/linked",
            "msg/c1/linked/",
            "msg/empty/",
            "msg/empty",
            "odd.name/",
            "odd.name/file ",
            "nope/",
            "nope/deeper/",
            "state/",
            "MSG/",
            "Msg/c1/",
            "msg/C1/",
            "upper/",
            "UPPER/CASE",
            "caf\u{e9}/",
            "cafe\u{301}/",
            "msg/c1/00000000000000000001\u{0}",
            "msg\\c1\\",
            "m\u{e9}/",
        ] {
            all.insert(odd.to_owned());
        }
        all
    }

    #[test]
    fn a_listing_is_what_filtering_every_key_gives() {
        let scratch = Scratch::new();
        let store = populated(&scratch);
        let root = scratch.0.join("store");

        let everything = store.list(String::new());
        for key in KEYS {
            assert!(everything.contains(&(*key).to_owned()), "{key} is listed");
        }
        assert!(!everything.iter().any(|k| k.contains(".tmp-")));
        assert!(!everything.iter().any(|k| k.contains("link")));

        let prefixes = prefixes(&root);
        assert!(prefixes.len() > 400, "{} prefixes", prefixes.len());
        for prefix in prefixes {
            assert_eq!(
                store.list(prefix.clone()),
                list_all_then_filter(&root, &prefix),
                "prefix {prefix:?}"
            );
        }
    }

    #[test]
    fn a_store_whose_directory_is_gone_lists_nothing() {
        let scratch = Scratch::new();
        let store = populated(&scratch);
        fs::remove_dir_all(scratch.0.join("store")).unwrap();
        for prefix in ["", "msg", "msg/", "msg/c1/"] {
            assert_eq!(store.list(prefix.to_owned()), Vec::<String>::new());
        }
    }

    #[test]
    fn a_conversation_is_listed_oldest_first() {
        let scratch = Scratch::new();
        let store = populated(&scratch);
        assert_eq!(
            store.list("msg/c1/".to_owned()),
            [
                "msg/c1/.hidden",
                "msg/c1/00000000000000000001",
                "msg/c1/00000000000000000002",
                "msg/c1/00000000000000000010",
            ]
        );
        assert_eq!(
            store.list("msg/c1".to_owned()).len(),
            5,
            "c1 and c10: a prefix may end inside a name"
        );
    }

    #[test]
    fn a_listing_reads_the_directory_it_names_and_no_other() {
        let scratch = Scratch::new();
        let store = DirStore::new(scratch.0.join("store")).unwrap();
        for chat in 0..20 {
            for slot in 0..5 {
                store
                    .put(format!("msg/c{chat:02}/{slot:020}"), vec![1])
                    .unwrap();
            }
            store.put(format!("session/s{chat:02}"), vec![1]).unwrap();
        }
        let reads = |prefix: &str| {
            let before = store.dirs_read.load(Ordering::Relaxed);
            let listed = store.list(prefix.to_owned());
            (
                listed.len(),
                store.dirs_read.load(Ordering::Relaxed) - before,
            )
        };

        assert_eq!(reads("msg/c07/"), (5, 1), "one conversation, one directory");
        assert_eq!(reads("msg/c07/0000000000000000000"), (5, 1));
        assert_eq!(reads("session/"), (20, 1));
        assert_eq!(reads("msg/c0"), (50, 11), "msg, then c00 to c09");
        assert_eq!(reads("msg/"), (100, 21));
        assert_eq!(reads("msg"), (100, 22), "the root, msg, its conversations");
        assert_eq!(reads(""), (120, 23), "everything");
        assert_eq!(reads("nope/"), (0, 0));
        assert_eq!(reads("msg/c99/"), (0, 0));
        assert_eq!(reads("../"), (0, 0));
    }
}
