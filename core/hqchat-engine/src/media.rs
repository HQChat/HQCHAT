//! Files: sealed, uploaded, sent as a pointer; fetched, checked, deleted.
//!
//! - **Sending.** The file arrives already converted in the sandbox. It is
//!   sealed under a fresh secret and kept on this device as the sealed blob,
//!   and the message is stored before anything leaves, with a pointer whose
//!   blob id is still zero. The server then gives an upload slot (an id, a
//!   delete token and a presigned PUT); once the PUT is through, the pointer
//!   gets its id and joins the outbox like any message. Files waiting for a
//!   slot or a PUT are listed in `uploads`, so a restart takes them up again.
//! - **Fetching.** A file is read from the media domain in the config, by
//!   its id alone: never from a URL a friend sent. The blob must have the
//!   length and hash the pointer states and open under its secret before it
//!   is kept; then the receiver deletes it from the server with the token,
//!   and wipes the token.
//! - **At rest.** A file is kept as its sealed blob, whose secret lives only
//!   in the message record (itself sealed with `data_key`), and opened again
//!   on every read. Forgetting a friend deletes their files with their
//!   messages.

use std::collections::{BTreeSet, HashMap};

use hqchat_protocol::OsEntropy;
use hqchat_protocol::PeerId;
use hqchat_protocol::media::{self, MediaPointer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::core::Core;
use crate::effect::{Effect, Method};
use crate::http::{Answer, Pending};
use crate::persist::{self, StoredAttachment, StoredMessage};
use crate::types::{CoreError, Delivery, MediaFailure, OutgoingFile};

/// The headers an upload slot may ask for: what R2 checks and what the media
/// domain serves back. Anything else in a slot is refused.
const UPLOAD_HEADERS: [&str; 6] = [
    "cache-control",
    "content-disposition",
    "content-length",
    "content-type",
    "if-none-match",
    "x-amz-content-sha256",
];

/// A file still to upload, as `uploads` keeps it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct StoredUpload {
    peer: String,
    msg_id: String,
}

/// What an upload in progress waits for.
#[derive(Debug)]
enum Stage {
    /// The server's answer to `/media/upload`.
    Slot,
    /// The answer to the PUT: then the pointer gets this id and token.
    Put {
        job: u64,
        blob_id: [u8; 32],
        delete_token: Zeroizing<[u8; 32]>,
    },
}

/// Files on the move. Holds ids only: secrets stay in the store.
#[derive(Default, Debug)]
pub(crate) struct Media {
    /// Files still to upload, in order; read from the store on first use.
    uploads: Vec<(PeerId, String)>,
    loaded: bool,
    /// Uploads in progress, by message id.
    active: HashMap<String, Stage>,
    /// Uploads that failed on this link: tried again on the next link, an
    /// unlock or the user's retry, not on every send.
    failed: BTreeSet<String>,
    /// Downloads in progress: job → (friend, message).
    downloads: HashMap<u64, (PeerId, String)>,
    /// Upload jobs: job → message id.
    puts: HashMap<u64, String>,
    next_job: u64,
}

fn protocol(e: hqchat_protocol::Error) -> CoreError {
    CoreError::Protocol(e.to_string())
}

/// 32 bytes from 64 hex digits.
fn hex32(s: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    hex::decode_to_slice(s, &mut out).ok()?;
    Some(out)
}

/// The PUT a slot describes, checked against the blob it is for: an
/// `https://` URL, only known headers, and the exact length and hash.
fn upload_of(
    slot: &Value,
    blob_len: u64,
    hash: &[u8; 32],
) -> Option<(String, Vec<(String, String)>)> {
    if slot.get("method").and_then(Value::as_str) != Some("PUT") {
        return None;
    }
    let url = slot.get("url").and_then(Value::as_str)?;
    if !url.starts_with("https://") {
        return None;
    }
    let mut headers = Vec::new();
    for (name, value) in slot.get("headers").and_then(Value::as_object)? {
        let name = name.to_ascii_lowercase();
        if !UPLOAD_HEADERS.contains(&name.as_str()) {
            return None;
        }
        headers.push((name, value.as_str()?.to_owned()));
    }
    let header = |n: &str| {
        headers
            .iter()
            .find(|(k, _)| k == n)
            .map(|(_, v)| v.as_str())
    };
    if header("content-length") != Some(blob_len.to_string().as_str())
        || header("x-amz-content-sha256") != Some(hex::encode(hash).as_str())
    {
        return None;
    }
    Some((url.to_owned(), headers))
}

impl Core {
    fn media_slot(&self, peer: &PeerId, msg_id: &str) -> Result<String, CoreError> {
        self.names
            .as_ref()
            .map(|n| n.media(peer, msg_id))
            .ok_or(CoreError::Vault(crate::ports::VaultError::Locked))
    }

    /// The message `msg_id` with `peer` and its slot.
    fn media_message(
        &self,
        peer: &PeerId,
        msg_id: &str,
    ) -> Result<(String, StoredMessage), CoreError> {
        let missing = || CoreError::State("no such message".into());
        let slot = self.message_slot_of(peer, msg_id).ok_or_else(missing)?;
        let m = self.get_message(&slot)?.ok_or_else(missing)?;
        Ok((slot, m))
    }

    fn next_media_job(&mut self) -> u64 {
        self.media.next_job = self.media.next_job.wrapping_add(1);
        self.media.next_job
    }

    // ── The upload list ────────────────────────────────────────────────────

    fn load_uploads(&mut self) -> Result<(), CoreError> {
        if self.media.loaded {
            return Ok(());
        }
        let u = self.unlocked()?;
        let stored: Vec<StoredUpload> =
            persist::get_data(self.store.as_ref(), &u.data_key, persist::UPLOADS)?
                .unwrap_or_default();
        self.media.uploads = stored
            .into_iter()
            .filter_map(|s| Some((PeerId::parse(&s.peer).ok()?, s.msg_id)))
            .collect();
        self.media.loaded = true;
        Ok(())
    }

    fn save_uploads(&self) -> Result<(), CoreError> {
        let u = self.unlocked()?;
        let stored: Vec<StoredUpload> = self
            .media
            .uploads
            .iter()
            .map(|(p, m)| StoredUpload {
                peer: p.to_string(),
                msg_id: m.clone(),
            })
            .collect();
        persist::put_data(self.store.as_ref(), &u.data_key, persist::UPLOADS, &stored)
    }

    /// Takes `msg_id` off the upload list.
    fn drop_upload(&mut self, msg_id: &str) {
        self.media.active.remove(msg_id);
        self.media.failed.remove(msg_id);
        let before = self.media.uploads.len();
        self.media.uploads.retain(|(_, m)| m != msg_id);
        if self.media.uploads.len() != before
            && let Err(e) = self.save_uploads()
        {
            self.storage_failed("uploads", &e);
        }
    }

    /// Forgets every file with `peer`: the blobs kept here and the uploads.
    pub fn forget_media(&mut self, peer: &PeerId) {
        if let Some(prefix) = self.names.as_ref().map(|n| n.media_prefix(peer)) {
            for slot in self.store.list(prefix) {
                self.store.delete(slot);
            }
        }
        self.media.downloads.retain(|_, (p, _)| p != peer);
        let gone: Vec<String> = self
            .media
            .uploads
            .iter()
            .filter(|(p, _)| p == peer)
            .map(|(_, m)| m.clone())
            .collect();
        for msg_id in gone {
            self.drop_upload(&msg_id);
        }
        self.media
            .puts
            .retain(|_, m| self.media.active.contains_key(m));
    }

    // ── Sending ────────────────────────────────────────────────────────────

    /// Seals `file`, keeps the blob, stores the message and starts the upload.
    pub fn send_file(
        &mut self,
        peer: &PeerId,
        file: OutgoingFile,
        now: i64,
    ) -> Result<(), CoreError> {
        self.unlocked()?;
        if !self
            .peers
            .get(peer)
            .is_some_and(|p| p.convo.is_some() && !p.is_read_only())
        {
            return Err(CoreError::NotAFriend);
        }
        self.load_uploads()?;
        let (secret, sealed) = media::seal(&file.content, &mut OsEntropy).map_err(protocol)?;
        let pointer = MediaPointer {
            kind: file.kind,
            blob_id: [0; 32],
            secret,
            blob: sealed.blob_ref(),
            delete_token: Zeroizing::new([0; 32]),
            width: file.width,
            height: file.height,
            duration_ms: file.duration_ms,
            preview: file.preview,
            name: file.name,
        };
        // Refuses a preview, name or size out of bounds before anything is kept.
        let bytes = pointer.encode().map_err(protocol)?;
        let msg_id = crate::convo::new_msg_id()?;
        let at = self.stamp(now);
        self.store
            .put(self.media_slot(peer, &msg_id)?, sealed.blob)?;
        let record = StoredMessage {
            format: persist::MESSAGE_FORMAT,
            msg_id: msg_id.clone(),
            outgoing: true,
            text: String::new(),
            at,
            delivery: Some(persist::delivery_byte(Delivery::Sending)),
            attachment: Some(StoredAttachment::Unsent(bytes)),
        };
        self.put_message(peer, &record)?;
        self.media.uploads.push((peer.clone(), msg_id.clone()));
        self.save_uploads()?;
        self.emit(Effect::MessageAdded(record.view(peer)));
        self.start_upload(peer, &msg_id);
        Ok(())
    }

    /// Starts every upload on the list that is not under way and did not fail
    /// on this link. Needs a session with the server.
    pub fn pump_uploads(&mut self) {
        if self.unlocked.is_none() || self.auth.token.is_none() {
            return;
        }
        if let Err(e) = self.load_uploads() {
            self.storage_failed("uploads", &e);
            return;
        }
        let waiting: Vec<(PeerId, String)> = self
            .media
            .uploads
            .iter()
            .filter(|(_, m)| !self.media.active.contains_key(m) && !self.media.failed.contains(m))
            .cloned()
            .collect();
        for (peer, msg_id) in waiting {
            self.start_upload(&peer, &msg_id);
        }
    }

    /// A new link or an unlock: uploads that failed before are tried again.
    pub fn retry_uploads(&mut self) {
        self.media.failed.clear();
        self.pump_uploads();
    }

    /// Whether `msg_id` is a file still to upload; if so, starts it again.
    pub fn retry_upload(&mut self, peer: &PeerId, msg_id: &str) -> bool {
        if self.load_uploads().is_err() || !self.media.uploads.iter().any(|(_, m)| m == msg_id) {
            return false;
        }
        self.media.failed.remove(msg_id);
        self.set_status(peer, msg_id, Delivery::Sending);
        self.start_upload(peer, msg_id);
        true
    }

    /// Asks the server for a slot for the blob of `msg_id`.
    fn start_upload(&mut self, peer: &PeerId, msg_id: &str) {
        if self.auth.token.is_none() || self.media.active.contains_key(msg_id) {
            return;
        }
        let Some(blob) = self
            .media_message(peer, msg_id)
            .ok()
            .and_then(|(_, m)| m.pointer())
            .map(|p| p.blob)
        else {
            return self.drop_upload(msg_id);
        };
        self.media.active.insert(msg_id.to_owned(), Stage::Slot);
        self.request(
            Method::Post,
            "/media/upload",
            Some(json!({ "size": blob.blob_len, "sha256": hex::encode(blob.hash) })),
            true,
            Pending::MediaSlot {
                peer: peer.clone(),
                msg_id: msg_id.to_owned(),
            },
        );
    }

    /// An upload could not go on. A refusal of the file itself ends it; any
    /// other failure leaves it on the list for the next link or a retry.
    fn upload_failed(&mut self, peer: &PeerId, msg_id: &str, lasting: bool) {
        self.media.active.remove(msg_id);
        if lasting {
            self.drop_upload(msg_id);
        } else {
            self.media.failed.insert(msg_id.to_owned());
        }
        self.set_status(peer, msg_id, Delivery::Failed);
    }

    pub fn on_media_slot(&mut self, peer: PeerId, msg_id: String, a: Answer) {
        if !matches!(self.media.active.get(&msg_id), Some(Stage::Slot)) {
            return;
        }
        if !a.ok() {
            // 400 and 413 refuse this file for good; a quota, a lapsed
            // session or an outage pass.
            let lasting = matches!(a.status, 400 | 413);
            return self.upload_failed(&peer, &msg_id, lasting);
        }
        let blob = match self.media_message(&peer, &msg_id) {
            Ok((_, m)) => m.pointer().map(|p| p.blob),
            Err(_) => None,
        };
        let parsed = blob.and_then(|blob| {
            let blob_id = hex32(a.str("blobId")?)?;
            let token = Zeroizing::new(hex32(a.str("deleteToken")?)?);
            let (url, headers) = upload_of(a.body.get("upload")?, blob.blob_len, &blob.hash)?;
            Some((blob_id, token, url, headers))
        });
        let body = self
            .media_slot(&peer, &msg_id)
            .ok()
            .and_then(|slot| self.store.get(slot));
        let (Some((blob_id, delete_token, url, headers)), Some(body)) = (parsed, body) else {
            return self.upload_failed(&peer, &msg_id, false);
        };
        let job = self.next_media_job();
        self.media.puts.insert(job, msg_id.clone());
        self.media.active.insert(
            msg_id,
            Stage::Put {
                job,
                blob_id,
                delete_token,
            },
        );
        self.emit(Effect::Upload {
            job,
            url,
            headers,
            body,
        });
    }

    /// The PUT is through: the pointer gets its id and goes out.
    pub fn on_uploaded(&mut self, job: u64, status: u16, now: i64) {
        let Some(msg_id) = self.media.puts.remove(&job) else {
            return;
        };
        // Locked meanwhile: nothing can be written; the next unlock uploads
        // again under a new slot.
        if self.unlocked.is_none() {
            self.media.active.remove(&msg_id);
            self.media.failed.insert(msg_id);
            return;
        }
        let Some(peer) = self
            .media
            .uploads
            .iter()
            .find(|(_, m)| *m == msg_id)
            .map(|(p, _)| p.clone())
        else {
            return;
        };
        let Some(Stage::Put {
            job: expected,
            blob_id,
            delete_token,
        }) = self.media.active.remove(&msg_id)
        else {
            return;
        };
        // 412: an earlier PUT of this slot went through and its answer was
        // lost; the slot is write-once, so the blob there is this one.
        if expected != job || !((200..300).contains(&status) || status == 412) {
            return self.upload_failed(&peer, &msg_id, false);
        }
        if let Err(e) = self.finish_upload(&peer, &msg_id, blob_id, &delete_token) {
            self.storage_failed("message", &e);
            return self.upload_failed(&peer, &msg_id, false);
        }
        self.drop_upload(&msg_id);
        self.flush(&peer, now);
    }

    /// Writes the uploaded pointer into the message and queues it.
    fn finish_upload(
        &mut self,
        peer: &PeerId,
        msg_id: &str,
        blob_id: [u8; 32],
        delete_token: &[u8; 32],
    ) -> Result<(), CoreError> {
        let (_, mut m) = self.media_message(peer, msg_id)?;
        let mut pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("a file without a pointer".into()))?;
        pointer.blob_id = blob_id;
        pointer.delete_token = Zeroizing::new(*delete_token);
        m.attachment = Some(StoredAttachment::Media(pointer.encode().map_err(protocol)?));
        self.put_message(peer, &m)?;
        self.convo.outbox.push(crate::convo::Outgoing {
            peer: peer.clone(),
            msg_id: msg_id.to_owned(),
            in_flight: false,
        });
        self.save_state()
    }

    // ── Fetching ───────────────────────────────────────────────────────────

    /// Brings the file of `msg_id` to this device, or says it is here.
    pub fn fetch_media(&mut self, peer: &PeerId, msg_id: &str) -> Result<(), CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(peer, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        let slot = self.media_slot(peer, msg_id)?;
        if self.store.get(slot).is_some() {
            self.emit(Effect::MediaReady {
                peer: peer.to_string(),
                msg_id: msg_id.to_owned(),
            });
            return Ok(());
        }
        if pointer.blob_id == [0; 32] {
            return Err(CoreError::State("a file not uploaded yet".into()));
        }
        let base = self
            .config
            .media_url
            .as_deref()
            .filter(|u| u.starts_with("https://"))
            .ok_or_else(|| CoreError::State("no media domain configured".into()))?
            .trim_end_matches('/')
            .to_owned();
        if self
            .media
            .downloads
            .values()
            .any(|(p, m)| p == peer && m == msg_id)
        {
            return Ok(());
        }
        let job = self.next_media_job();
        self.media
            .downloads
            .insert(job, (peer.clone(), msg_id.to_owned()));
        self.emit(Effect::Download {
            job,
            url: format!("{base}/{}", hex::encode(pointer.blob_id)),
            max_bytes: pointer.blob.blob_len,
        });
        Ok(())
    }

    pub fn on_downloaded(&mut self, job: u64, status: u16, body: &[u8]) {
        let Some((peer, msg_id)) = self.media.downloads.remove(&job) else {
            return;
        };
        let failed = |c: &mut Core, reason| {
            c.emit(Effect::MediaFailed {
                peer: peer.to_string(),
                msg_id: msg_id.clone(),
                reason,
            });
        };
        if status == 404 {
            return failed(self, MediaFailure::Gone);
        }
        if !(200..300).contains(&status) {
            return failed(self, MediaFailure::Network);
        }
        let Ok((_, m)) = self.media_message(&peer, &msg_id) else {
            return;
        };
        let Some(pointer) = m.pointer() else {
            return;
        };
        // Length, hash, commitment and every tag, before anything is kept.
        if media::open(body, &pointer.secret, &pointer.blob).is_err() {
            return failed(self, MediaFailure::Corrupt);
        }
        let kept = self
            .media_slot(&peer, &msg_id)
            .and_then(|slot| Ok(self.store.put(slot, body.to_vec())?));
        if let Err(e) = kept {
            self.storage_failed("file", &e);
            return failed(self, MediaFailure::Network);
        }
        self.emit(Effect::MediaReady {
            peer: peer.to_string(),
            msg_id: msg_id.clone(),
        });
        // The receiver ends the blob's life on the server. No session: the
        // token is the capability, and an account would say who received it.
        if !m.outgoing && *pointer.delete_token != [0; 32] {
            self.request(
                Method::Post,
                "/media/delete",
                Some(json!({
                    "blobId": hex::encode(pointer.blob_id),
                    "deleteToken": hex::encode(*pointer.delete_token),
                })),
                false,
                Pending::MediaDelete { peer, msg_id },
            );
        }
    }

    /// The blob is deleted (or was already): its token is wiped.
    pub fn on_media_deleted(&mut self, peer: PeerId, msg_id: String, a: Answer) {
        if !(a.ok() || a.status == 404) {
            return;
        }
        let wiped = self.media_message(&peer, &msg_id).and_then(|(_, mut m)| {
            let Some(mut pointer) = m.pointer() else {
                return Ok(());
            };
            pointer.delete_token = Zeroizing::new([0; 32]);
            m.attachment = Some(StoredAttachment::Media(pointer.encode().map_err(protocol)?));
            self.put_message(&peer, &m)
        });
        if let Err(e) = wiped {
            self.storage_failed("message", &e);
        }
    }

    /// The file of `msg_id`, opened from the blob kept on this device.
    pub fn media_content(
        &self,
        peer: &PeerId,
        msg_id: &str,
    ) -> Result<Zeroizing<Vec<u8>>, CoreError> {
        self.unlocked()?;
        let (_, m) = self.media_message(peer, msg_id)?;
        let pointer = m
            .pointer()
            .ok_or_else(|| CoreError::State("not a file".into()))?;
        let blob = self
            .store
            .get(self.media_slot(peer, msg_id)?)
            .ok_or_else(|| CoreError::State("the file is not on this device".into()))?;
        media::open(&blob, &pointer.secret, &pointer.blob).map_err(protocol)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(headers: Value) -> Value {
        json!({ "method": "PUT", "url": "https://r2.test/b/k?sig", "headers": headers })
    }

    fn good(hash: &[u8; 32]) -> Value {
        json!({
            "content-length": "100",
            "content-type": "application/octet-stream",
            "if-none-match": "*",
            "x-amz-content-sha256": hex::encode(hash),
        })
    }

    #[test]
    fn a_slot_must_match_the_blob_exactly() {
        let hash = [7u8; 32];
        let (url, headers) = upload_of(&slot(good(&hash)), 100, &hash).unwrap();
        assert_eq!(url, "https://r2.test/b/k?sig");
        assert_eq!(headers.len(), 4);

        assert!(
            upload_of(&slot(good(&hash)), 101, &hash).is_none(),
            "length"
        );
        assert!(
            upload_of(&slot(good(&hash)), 100, &[8; 32]).is_none(),
            "hash"
        );
        let mut extra = good(&hash);
        extra["cookie"] = json!("a=b");
        assert!(
            upload_of(&slot(extra), 100, &hash).is_none(),
            "unknown header"
        );
        let mut plain = slot(good(&hash));
        plain["url"] = json!("http://r2.test/b/k");
        assert!(upload_of(&plain, 100, &hash).is_none(), "not https");
        let mut post = slot(good(&hash));
        post["method"] = json!("POST");
        assert!(upload_of(&post, 100, &hash).is_none(), "not a PUT");
        let mut number = good(&hash);
        number["content-length"] = json!(100);
        assert!(
            upload_of(&slot(number), 100, &hash).is_none(),
            "not a string"
        );
    }

    #[test]
    fn hex32_takes_exactly_32_bytes() {
        assert_eq!(hex32(&"ab".repeat(32)), Some([0xab; 32]));
        assert!(hex32(&"ab".repeat(31)).is_none());
        assert!(hex32(&"zz".repeat(32)).is_none());
    }
}
