//! The operator's offline review of a media report.
//!
//! Runs on a machine or VM with no access to production, which holds the
//! moderation private key. A report is the sealed file the admin dashboard
//! offers as a download; the upload log's hash comes from the dashboard's
//! upload page for the blob id this tool prints.
//!
//! ```text
//! hqchat-review keygen <keys-dir>
//! hqchat-review open <keys-dir> <report.hqcr> <logged-sha256> <out-dir> [<worker>]
//! ```
//!
//! `keygen` writes a key pair named by its id; the app ships the public half
//! with that id. `open` opens the report, says whether the reported account
//! uploaded exactly this file, and writes what it holds only after the media
//! firewall: a photo is decoded and re-encoded inside the sandbox, so what
//! lands on disk is a JPEG this project's own encoder made; text is cleaned
//! there. Other kinds are not written. The sandbox needs Linux.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hqc::{PublicKey, SecretKey};
use hqchat_media_sandbox::{Job, Limits, Output, Sandbox, SandboxError, encode};
use hqchat_protocol::evidence::{self, Evidence};
use hqchat_protocol::media::MediaKind;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const USAGE: &str = "usage:
  hqchat-review keygen <keys-dir>
  hqchat-review open <keys-dir> <report.hqcr> <logged-sha256> <out-dir> [<worker>]";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["keygen", dir] => keygen(Path::new(dir)),
        ["open", keys, report, logged, out] => open(keys, report, logged, out, None),
        ["open", keys, report, logged, out, worker] => {
            open(keys, report, logged, out, Some(PathBuf::from(worker)))
        }
        _ => Err(USAGE.to_owned()),
    };
    match result {
        Ok(lines) => match std::io::stdout().lock().write_all(lines.as_bytes()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::FAILURE,
        },
        Err(why) => {
            // Nothing more useful to do if stderr itself is gone.
            let _ignored = writeln!(std::io::stderr().lock(), "{why}");
            ExitCode::from(2)
        }
    }
}

/// A key's id: the first four bytes of its public key's SHA-256, so a
/// rotated key never reuses one by accident and no counter needs keeping.
fn key_id(public: &PublicKey) -> u32 {
    let digest: [u8; 32] = Sha256::digest(public.as_bytes()).into();
    u32::from_be_bytes(hqchat_protocol::wire::prefix(&digest))
}

fn public_path(dir: &Path, id: u32) -> PathBuf {
    dir.join(format!("moderation-{id:08x}.public"))
}

fn secret_path(dir: &Path, id: u32) -> PathBuf {
    dir.join(format!("moderation-{id:08x}.secret"))
}

/// Writes a new file only this user can read; never replaces one.
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("{}: {e}", path.display()))
}

fn keygen(dir: &Path) -> Result<String, String> {
    let pair = hqc::generate_keypair().map_err(|e| format!("key generation failed: {e}"))?;
    let id = key_id(&pair.public);
    write_private(&secret_path(dir, id), pair.secret.as_bytes())?;
    write_private(&public_path(dir, id), pair.public.as_bytes())?;
    Ok(format!(
        "key id {id}\npublic key (base64) {}\nThe .secret file never leaves this machine.\n",
        B64.encode(pair.public.as_bytes())
    ))
}

/// A report opened and checked against the upload log.
struct Reviewed {
    evidence: Evidence,
    attributed: bool,
}

fn review(keys: &Path, sealed: &[u8], logged: &[u8; 32]) -> Result<Reviewed, String> {
    let id = evidence::key_id(sealed).map_err(|e| format!("not a media report: {e}"))?;
    let read = |path: PathBuf| {
        fs::read(&path)
            .map(Zeroizing::new)
            .map_err(|e| format!("no key {id} here ({}): {e}", path.display()))
    };
    let public = PublicKey::from_bytes(&read(public_path(keys, id))?)
        .map_err(|e| format!("key {id}: bad public key: {e}"))?;
    let secret = SecretKey::from_bytes(&read(secret_path(keys, id))?)
        .map_err(|e| format!("key {id}: bad secret key: {e}"))?;
    let evidence = evidence::open(sealed, &public, &secret)
        .map_err(|e| format!("the report does not open with key {id}: {e}"))?;
    let attributed = evidence
        .is_upload(logged)
        .map_err(|e| format!("could not reseal the file: {e}"))?;
    Ok(Reviewed {
        evidence,
        attributed,
    })
}

fn open(
    keys: &str,
    report: &str,
    logged: &str,
    out: &str,
    worker: Option<PathBuf>,
) -> Result<String, String> {
    let mut hash = [0u8; 32];
    hex::decode_to_slice(logged.trim(), &mut hash)
        .map_err(|_| "the logged SHA-256 is 64 hex digits".to_owned())?;
    let sealed = fs::read(report).map_err(|e| format!("{report}: {e}"))?;
    let r = review(Path::new(keys), &sealed, &hash)?;
    let p = &r.evidence.pointer;
    let mut lines = format!(
        "key id      {}\nblob id     {}\nkind        {:?}\nfile        {} bytes, {}×{}\n",
        r.evidence.key_id,
        hex::encode(p.blob_id),
        p.kind,
        r.evidence.file.len(),
        p.width,
        p.height,
    );
    lines.push_str(if r.attributed {
        "ATTRIBUTED  yes: resealed under its pointer, the file is the blob the upload log names\n"
    } else {
        "ATTRIBUTED  NO: the file or its pointer is not the logged upload; this is not proof against the account\n"
    });

    let worker = match worker {
        Some(w) => w,
        None => std::env::current_exe()
            .map_err(|e| format!("cannot find the media worker: {e}"))?
            .with_file_name("hqchat-media-worker"),
    };
    let out = Path::new(out);
    match firewall(
        &Sandbox::new(worker, Limits::default()),
        p.kind,
        &r.evidence.file,
    ) {
        Ok(Some((bytes, ext))) => {
            let path = out.join(format!("{}.{ext}", hex::encode(&p.blob_id[..8])));
            write_private(&path, &bytes)?;
            lines.push_str(&format!("written     {}\n", path.display()));
        }
        Ok(None) => lines.push_str("written     nothing: this kind is not decoded yet\n"),
        Err(SandboxError::Unsupported) => {
            lines.push_str("written     nothing: decoding needs the Linux sandbox\n");
        }
        Err(e) => lines.push_str(&format!(
            "written     nothing: the firewall refused it ({e})\n"
        )),
    }
    Ok(lines)
}

/// What a reported file becomes after the firewall, and its extension; none
/// for kinds it does not handle. Untrusted bytes are only ever parsed inside
/// a confined worker.
fn firewall(
    sandbox: &Sandbox,
    kind: MediaKind,
    file: &[u8],
) -> Result<Option<(Vec<u8>, &'static str)>, SandboxError> {
    match kind {
        MediaKind::Image => {
            let Output::Image {
                width,
                height,
                pixels,
            } = sandbox.run(Job::DecodeJpeg, file)?
            else {
                return Ok(None);
            };
            let Some(input) = encode::input(width, height, &pixels) else {
                return Ok(None);
            };
            match sandbox.run(Job::EncodeJpeg, &input)? {
                Output::Bytes(jpeg) => Ok(Some((jpeg, "jpg"))),
                Output::Image { .. } | Output::Video { .. } => Ok(None),
            }
        }
        MediaKind::Text => match sandbox.run(Job::CleanText, file)? {
            Output::Bytes(text) => Ok(Some((text, "txt"))),
            Output::Image { .. } | Output::Video { .. } => Ok(None),
        },
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hqchat_protocol::OsEntropy;
    use hqchat_protocol::evidence::ModerationKey;
    use hqchat_protocol::media::{self, MediaPointer};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hqchat-review-{name}-{}",
            hex::encode(rand_bytes())
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn rand_bytes() -> [u8; 8] {
        let mut b = [0u8; 8];
        hqchat_protocol::Entropy::fill(&mut OsEntropy, &mut b).unwrap();
        b
    }

    /// A report as the app files it, against a key from `keygen`.
    fn reported(keys: &Path, file: &[u8]) -> (Vec<u8>, [u8; 32]) {
        let name = fs::read_dir(keys)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .find(|n| n.ends_with(".public"))
            .unwrap();
        let public = PublicKey::from_bytes(&fs::read(keys.join(&name)).unwrap()).unwrap();
        let id = key_id(&public);
        let (secret, sealed) = media::seal(file, &mut OsEntropy).unwrap();
        let pointer = MediaPointer {
            kind: MediaKind::Image,
            blob_id: [5; 32],
            secret,
            blob: sealed.blob_ref(),
            delete_token: Zeroizing::new([6; 32]),
            width: 1,
            height: 1,
            duration_ms: 0,
            preview: vec![],
            name: String::new(),
        };
        let key = ModerationKey { id, public };
        (
            evidence::seal(&key, &pointer, file, &mut OsEntropy).unwrap(),
            sealed.hash,
        )
    }

    #[test]
    fn a_report_opens_with_the_generated_key_and_is_attributed() {
        let keys = scratch("keys");
        let said = keygen(&keys).unwrap();
        assert!(said.starts_with("key id "));
        let (sealed, logged) = reported(&keys, &[7; 3000]);

        let r = review(&keys, &sealed, &logged).unwrap();
        assert!(r.attributed);
        assert_eq!(*r.evidence.file, vec![7; 3000]);
        assert!(!review(&keys, &sealed, &[0; 32]).unwrap().attributed);

        #[cfg(unix)]
        for entry in fs::read_dir(&keys).unwrap() {
            use std::os::unix::fs::PermissionsExt;
            let mode = entry.unwrap().metadata().unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "key files are private");
        }
        assert!(keygen(&keys).is_ok(), "a second key sits beside the first");
        fs::remove_dir_all(keys).unwrap();
    }

    #[test]
    fn a_report_for_another_key_or_garbage_is_refused() {
        let keys = scratch("mine");
        let other = scratch("theirs");
        keygen(&keys).unwrap();
        keygen(&other).unwrap();
        let (sealed, logged) = reported(&other, b"x");
        assert!(review(&keys, &sealed, &logged).is_err(), "not our key");
        assert!(review(&keys, b"a photo", &logged).is_err());
        fs::remove_dir_all(keys).unwrap();
        fs::remove_dir_all(other).unwrap();
    }

    #[test]
    fn the_logged_hash_must_be_hex() {
        assert!(open("/nonexistent", "/nonexistent", "zz", "/tmp", None).is_err());
    }
}
