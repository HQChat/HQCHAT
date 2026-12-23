//! The Rust half of the differential fuzzers in `services/server/test/fuzz`.
//!
//! Each mode reads a batch file and prints one verdict line per input line,
//! in the exact formats of the Swift verdict programs in `apps/apple/fuzz`,
//! so every harness can run against either implementation:
//!
//! ```text
//! hqchat-verdict envelope-v4 <batch.hexlines>
//! hqchat-verdict envelope-v4-encode <batch.jsonl>
//! hqchat-verdict handshake <decode|encode|round> <batch.jsonl>
//! hqchat-verdict noise <frames|msg2> <batch.jsonl> <noise-hqn-vectors.json>
//! hqchat-verdict prekey-proof <batch.jsonl>
//! hqchat-verdict body <decode|encode|hash> <batch>
//! ```
//!
//! The formats are documented beside each mode below and in the Swift files
//! of the same name. Refusal reasons are never compared.

use std::io::Write;
use std::process::ExitCode;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hqc::{Ciphertext, KeyPair, PublicKey, SecretKey, SharedSecret};
use hqchat_protocol::body::Body;
use hqchat_protocol::envelope::{self, Frame, Header, InitFields, Kind, OneTime};
use hqchat_protocol::group::{GroupBody, GroupContent, GroupId, GroupMessage, Roster, roster_hash};
use hqchat_protocol::handshake::{self, HandshakeFrame};
use hqchat_protocol::media::{MediaKind, MediaPointer};
use hqchat_protocol::noise::{FrameReader, HqnInitiator, ServerStaticPublic};
use hqchat_protocol::{Entropy, Error, Kem, PeerId};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["envelope-v4", file] => read(file).map(|raw| envelope_decode(&raw)),
        ["envelope-v4-encode", file] => read(file).map(|raw| envelope_encode(&raw)),
        ["handshake", mode @ ("decode" | "encode" | "round"), file] => {
            read(file).map(|raw| handshake_verdicts(mode, &raw))
        }
        ["noise", mode @ ("frames" | "msg2"), file, vectors] => {
            read(file).and_then(|raw| noise_verdicts(mode, &raw, vectors))
        }
        ["prekey-proof", file] => read(file).map(|raw| prekey_proof_verdicts(&raw)),
        ["body", mode @ ("decode" | "encode" | "hash"), file] => {
            read(file).map(|raw| body_verdicts(mode, &raw))
        }
        _ => Err(USAGE.to_owned()),
    };
    match result {
        Ok(out) => match std::io::stdout().lock().write_all(out.as_bytes()) {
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

const USAGE: &str = "usage: hqchat-verdict envelope-v4 <batch> | envelope-v4-encode <batch> \
                     | handshake <decode|encode|round> <batch> \
                     | noise <frames|msg2> <batch> <vectors.json> | prekey-proof <batch> \
                     | body <decode|encode|hash> <batch>";

fn read(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))
}

fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// ── envelope-v4 ─────────────────────────────────────────────────────────────
//
// In: one hex frame per line; empty lines are zero-length frames.
// Out: `A <aadLen>:<sha256(aad)>:<sha256(fields)>` or `R <reason>`.

fn envelope_decode(raw: &str) -> String {
    let mut out = String::new();
    for line in raw.split('\n') {
        let verdict = match hex::decode(line) {
            Err(_) => "R not hex".to_owned(),
            Ok(bytes) => match envelope::decode(&bytes) {
                Ok((frame, aad)) => format!(
                    "A {}:{}:{}",
                    aad.len(),
                    sha_hex(&aad),
                    fields_digest(&frame)
                ),
                Err(e) => format!("R {e}"),
            },
        };
        out.push_str(&verdict);
        out.push('\n');
    }
    out
}

/// Every decoded field, NUL-separated, as `envelope-v4-differential.ts` digests it.
fn fields_digest(frame: &Frame) -> String {
    let h = &frame.header;
    let kind = match h.kind {
        Kind::Init => "init",
        Kind::Receipt => "receipt",
        Kind::Msg => "msg",
    };
    let blob = |b: Option<&Vec<u8>>| b.map(hex::encode).unwrap_or_default();
    let init = h.init.as_ref();
    let parts = [
        kind.to_owned(),
        h.sender.to_string(),
        h.to.to_string(),
        h.msg_id.clone(),
        hex::encode(h.cid),
        h.n.to_string(),
        h.pn.to_string(),
        h.one_time
            .as_ref()
            .map(|o| o.ot_id.to_string())
            .unwrap_or_default(),
        blob(h.rk.as_ref()),
        blob(h.kem_ct.as_ref()),
        blob(init.map(|i| &i.ct_id)),
        blob(init.map(|i| &i.ct_mt)),
        blob(h.one_time.as_ref().map(|o| &o.ct_ot)),
        blob(init.map(|i| &i.sender_pk)),
        init.map(|i| hex::encode(i.sender_prekey_root))
            .unwrap_or_default(),
        init.map(|i| i.sender_epoch.to_string()).unwrap_or_default(),
        init.map(|i| i.mt_index.to_string()).unwrap_or_default(),
        hex::encode(&frame.payload),
    ];
    let mut digest = Sha256::new();
    for part in parts {
        digest.update(part.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

// ── envelope-v4-encode ──────────────────────────────────────────────────────
//
// In: one JSON struct per line, binary fields as hex.
// Out: `A <frameHex>` or `R`.

fn envelope_encode(raw: &str) -> String {
    let mut out = String::new();
    for line in raw.split('\n') {
        match wire_frame(line).and_then(|f| envelope::encode(&f).ok()) {
            Some(bytes) => {
                out.push_str("A ");
                out.push_str(&hex::encode(bytes));
            }
            None => out.push('R'),
        }
        out.push('\n');
    }
    out
}

/// The struct as the encoder takes it, or `None` for any field the typed
/// API cannot hold: the harness counts that as a refusal, as the TS and
/// Swift encoders refuse the same values.
fn wire_frame(line: &str) -> Option<Frame> {
    let value: Value = serde_json::from_str(line).ok()?;
    let obj = value.as_object()?;
    let text = |k: &str| obj.get(k).and_then(Value::as_str);
    let counter = |k: &str| {
        obj.get(k)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
    };
    let kind = match text("t") {
        Some("init") => Kind::Init,
        Some("receipt") => Kind::Receipt,
        _ => Kind::Msg,
    };
    let has_record = ["senderPrekeyRoot", "senderEpoch", "mtIndex"]
        .iter()
        .any(|k| obj.contains_key(*k));
    let init = match (
        blob(obj, "senderPk")?,
        blob(obj, "ctId")?,
        blob(obj, "ctMt")?,
    ) {
        (Some(sender_pk), Some(ct_id), Some(ct_mt)) => Some(InitFields {
            sender_pk,
            sender_prekey_root: blob(obj, "senderPrekeyRoot")??.try_into().ok()?,
            sender_epoch: obj.get("senderEpoch")?.as_u64()?,
            ct_id,
            ct_mt,
            mt_index: counter("mtIndex")?,
        }),
        (None, None, None) if !has_record => None,
        _ => return None,
    };
    let one_time = match (blob(obj, "ctOt")?, obj.contains_key("otId")) {
        (Some(ct_ot), true) => Some(OneTime {
            ct_ot,
            ot_id: counter("otId")?,
        }),
        (None, false) => None,
        _ => return None,
    };
    let header = Header {
        kind,
        sender: PeerId::parse(text("sender")?).ok()?,
        to: PeerId::parse(text("to")?).ok()?,
        msg_id: text("msgId")?.to_owned(),
        cid: hex::decode(text("cid")?).ok()?.try_into().ok()?,
        n: counter("n")?,
        pn: counter("pn")?,
        rk: blob(obj, "rk")?,
        kem_ct: blob(obj, "kemCt")?,
        init,
        one_time,
        padded: obj.get("padded").and_then(Value::as_bool).unwrap_or(false),
    };
    Some(Frame {
        header,
        payload: blob(obj, "payload")?.unwrap_or_default(),
    })
}

/// `Some(None)` when absent, `Some(Some(bytes))` when hex, `None` when the
/// field is present and unreadable.
fn blob(obj: &Map<String, Value>, key: &str) -> Option<Option<Vec<u8>>> {
    match obj.get(key) {
        None => Some(None),
        Some(v) => hex::decode(v.as_str()?).ok().map(Some),
    }
}

// ── handshake ───────────────────────────────────────────────────────────────
//
// decode  in: a JSON string of base64 per line
//         out: `A <chal|proof> <from> <to> <nonceHex> <sha256(body)> <bodyLen>` or `R`
// encode  in: `{kind, from, to, nonce, ct?, proof?}`, bytes as base64
//         out: `A <sha256(frame)> <len>` or `R`
// round   out: `T` round-tripped, `F <why>` did not, `R` encode refused

fn handshake_verdicts(mode: &str, raw: &str) -> String {
    let mut out = String::new();
    for line in raw.split('\n').filter(|l| !l.is_empty()) {
        let verdict = match mode {
            "decode" => handshake_decode(line),
            "encode" => match handshake_frame(line).and_then(|f| handshake::encode(&f).ok()) {
                Some(bytes) => format!("A {} {}", sha_hex(&bytes), bytes.len()),
                None => "R".to_owned(),
            },
            _ => handshake_round(line),
        };
        out.push_str(&verdict);
        out.push('\n');
    }
    out
}

fn handshake_decode(line: &str) -> String {
    let bytes = serde_json::from_str::<String>(line)
        .ok()
        .and_then(|b64| B64.decode(b64).ok());
    match bytes.and_then(|b| handshake::decode(&b).ok()) {
        Some(frame) => describe(&frame),
        None => "R".to_owned(),
    }
}

fn describe(frame: &HandshakeFrame) -> String {
    let (kind, from, to, nonce, body) = match frame {
        HandshakeFrame::Challenge {
            from,
            to,
            nonce,
            ct,
        } => ("chal", from, to, nonce, ct.as_slice()),
        HandshakeFrame::Proof {
            from,
            to,
            nonce,
            proof,
        } => ("proof", from, to, nonce, proof.as_slice()),
    };
    format!(
        "A {kind} {from} {to} {} {} {}",
        hex::encode(nonce),
        sha_hex(body),
        body.len()
    )
}

fn handshake_frame(line: &str) -> Option<HandshakeFrame> {
    let value: Value = serde_json::from_str(line).ok()?;
    let obj = value.as_object()?;
    let text = |k: &str| obj.get(k).and_then(Value::as_str);
    let bytes = |k: &str| text(k).and_then(|s| B64.decode(s).ok());
    let from = PeerId::parse(text("from")?).ok()?;
    let to = PeerId::parse(text("to")?).ok()?;
    let nonce = bytes("nonce")?.try_into().ok()?;
    match text("kind")? {
        "chal" => Some(HandshakeFrame::Challenge {
            from,
            to,
            nonce,
            ct: bytes("ct")?,
        }),
        "proof" => Some(HandshakeFrame::Proof {
            from,
            to,
            nonce,
            proof: bytes("proof")?.try_into().ok()?,
        }),
        _ => None,
    }
}

fn handshake_round(line: &str) -> String {
    let Some(frame) = handshake_frame(line) else {
        return "R".to_owned();
    };
    let Ok(bytes) = handshake::encode(&frame) else {
        return "R".to_owned();
    };
    match handshake::decode(&bytes) {
        Err(_) => "F encode produced bytes its own decoder refuses".to_owned(),
        Ok(back) if back == frame => "T".to_owned(),
        Ok(_) => "F fields".to_owned(),
    }
}

// ── noise ───────────────────────────────────────────────────────────────────
//
// frames  in: a JSON array of base64 chunks, fed to one FrameReader in order
//         out: `F <n> <sha256 of the frames, each u16-length-prefixed> <pending>`
// msg2    in: a JSON string of base64, read by an initiator in the state
//             vector case 0 leaves after msg1
//         out: `A <payloadHex> <handshakeHashHex>` or `R`
// Either: `X` for a line that is not the expected JSON.

fn noise_verdicts(mode: &str, raw: &str, vectors: &str) -> Result<String, String> {
    let case = first_case(&read(vectors)?)?;
    let mut out = String::new();
    for line in raw.split('\n').filter(|l| !l.is_empty()) {
        let verdict = if mode == "frames" {
            noise_frames(line)
        } else {
            noise_msg2(line, &case)
        };
        out.push_str(&verdict);
        out.push('\n');
    }
    Ok(out)
}

fn noise_frames(line: &str) -> String {
    let Ok(chunks) = serde_json::from_str::<Vec<String>>(line) else {
        return "X".to_owned();
    };
    let mut reader = FrameReader::default();
    let mut joined = Vec::new();
    let mut n = 0u64;
    for chunk in chunks {
        reader.push(&B64.decode(chunk).unwrap_or_default());
        while let Some(frame) = reader.next_frame() {
            n = n.saturating_add(1);
            let len = u16::try_from(frame.len()).unwrap_or(u16::MAX);
            joined.extend_from_slice(&len.to_be_bytes());
            joined.extend_from_slice(&frame);
        }
    }
    format!("F {n} {} {}", sha_hex(&joined), reader.pending())
}

/// What vector case 0 pins: the server's public keys, the client's ephemeral
/// secret, the KEM's output and msg1's payload.
struct Case {
    server: ServerStaticPublic,
    ephemeral: Vec<u8>,
    kem: PinnedKem,
    payload1: Vec<u8>,
}

fn first_case(json: &str) -> Result<Case, String> {
    let v: Value = serde_json::from_str(json).map_err(|e| format!("vectors: {e}"))?;
    let c = v
        .get("cases")
        .and_then(|c| c.get(0))
        .ok_or("vectors: no cases")?;
    let field = |k: &str| -> Result<Vec<u8>, String> {
        c.get(k)
            .and_then(Value::as_str)
            .and_then(|s| hex::decode(s).ok())
            .ok_or_else(|| format!("vectors: case 0 has no {k}"))
    };
    let key_id = c
        .get("keyId")
        .and_then(Value::as_u64)
        .and_then(|k| u8::try_from(k).ok())
        .ok_or("vectors: case 0 has no keyId")?;
    Ok(Case {
        server: ServerStaticPublic {
            key_id,
            x25519: field("serverStaticPubHex")?
                .try_into()
                .map_err(|_| "vectors: serverStaticPubHex is not 32 bytes")?,
            hqc: PublicKey::from_bytes(&field("serverHqcPublicHex")?)
                .map_err(|e| format!("vectors: {e}"))?,
        },
        ephemeral: field("clientEphemeralPrivHex")?,
        kem: PinnedKem {
            ct: field("kemCiphertextHex")?,
            ss: field("kemSharedSecretHex")?
                .try_into()
                .map_err(|_| "vectors: kemSharedSecretHex is not 32 bytes")?,
        },
        payload1: field("payload1Hex")?,
    })
}

fn noise_msg2(line: &str, case: &Case) -> String {
    let Some(msg2) = serde_json::from_str::<String>(line)
        .ok()
        .and_then(|s| B64.decode(s).ok())
    else {
        return "X".to_owned();
    };
    let opened = HqnInitiator::new(case.server.clone(), &mut Fixed(case.ephemeral.clone()))
        .and_then(|mut client| {
            client.write_message1(&case.kem, &case.payload1)?;
            client.read_message2(&msg2)
        });
    match opened {
        Ok((payload, transport)) => format!(
            "A {} {}",
            hex::encode(payload),
            hex::encode(transport.handshake_hash)
        ),
        Err(_) => "R".to_owned(),
    }
}

/// Hands out pinned bytes in order: the vector's ephemeral key.
struct Fixed(Vec<u8>);

impl Entropy for Fixed {
    fn fill(&mut self, buf: &mut [u8]) -> Result<(), Error> {
        if self.0.len() < buf.len() {
            return Err(Error::Entropy);
        }
        let rest = self.0.split_off(buf.len());
        for (slot, byte) in buf.iter_mut().zip(&self.0) {
            *slot = *byte;
        }
        self.0 = rest;
        Ok(())
    }
}

/// The KEM with its one random draw pinned, as the vectors fix it.
struct PinnedKem {
    ct: Vec<u8>,
    ss: [u8; 32],
}

impl Kem for PinnedKem {
    fn generate_keypair(&self) -> Result<KeyPair, Error> {
        Err(Error::Invalid("not used"))
    }
    fn encapsulate(&self, _pk: &PublicKey) -> Result<(Ciphertext, SharedSecret), Error> {
        Ok((
            Ciphertext::from_bytes(&self.ct)?,
            SharedSecret::from_bytes(self.ss),
        ))
    }
    fn decapsulate(&self, _sk: &SecretKey, _ct: &Ciphertext) -> Result<SharedSecret, Error> {
        Ok(SharedSecret::from_bytes(self.ss))
    }
}

// ── prekey-proof ────────────────────────────────────────────────────────────
//
// In: one JSON object per line, `{"index": n, "prekey": b64, "path": [b64…],
// "root": b64}`. Out: `T` when the prekey verifies at that index under that
// root, `R` otherwise, including for an index that is not a u32.

fn prekey_proof_verdicts(raw: &str) -> String {
    raw.lines()
        .map(|line| {
            let accepted = prekey_proof(line).unwrap_or(false);
            if accepted { "T\n" } else { "R\n" }
        })
        .collect()
}

fn prekey_proof(line: &str) -> Option<bool> {
    let v: Value = serde_json::from_str(line).ok()?;
    let index = u32::try_from(v.get("index")?.as_i64()?).ok()?;
    let b64 = |field: &Value| field.as_str().and_then(|s| B64.decode(s).ok());
    let prekey = b64(v.get("prekey")?)?;
    let root: [u8; 32] = b64(v.get("root")?)?.try_into().ok()?;
    let path: Option<Vec<[u8; 32]>> = v
        .get("path")?
        .as_array()?
        .iter()
        .map(|s| b64(s).and_then(|b| b.try_into().ok()))
        .collect();
    Some(hqchat_protocol::prekey_schedule::verify(
        index, &prekey, &path?, &root,
    ))
}

// ── body ────────────────────────────────────────────────────────────────────
//
// decode  in: one hex body per line; an empty line is the empty body
//         out: `A <what was read>` in the words of `describe_body`, `R`, or
//              `F` when what was read does not encode back to its bytes
// encode  in: a group body per line, `{gid, version, rosterHash, seq, kind,
//             text? | pointer? | roster?}`: bytes as hex, ids as 64 hex
//             characters, `roster` as `{admin, members, name, prevHash}`
//         out: `A <bodyHex>` or `R`, also for fields the typed API cannot hold
// hash    in: `{gid, version, roster}` per line
//         out: `A <rosterHashHex>` or `R`

fn body_verdicts(mode: &str, raw: &str) -> String {
    let mut out = String::new();
    for line in raw.split('\n') {
        let verdict = match mode {
            "decode" => body_decode(line),
            "encode" => match group_of(line).and_then(|g| Body::Group(g).encode().ok()) {
                Some(bytes) => format!("A {}", hex::encode(bytes)),
                None => "R".to_owned(),
            },
            _ => match hash_of(line) {
                Some(hash) => format!("A {}", hex::encode(hash)),
                None => "R".to_owned(),
            },
        };
        out.push_str(&verdict);
        out.push('\n');
    }
    out
}

fn body_decode(line: &str) -> String {
    let Ok(bytes) = hex::decode(line) else {
        return "R".to_owned();
    };
    match Body::decode(&bytes) {
        Err(_) => "R".to_owned(),
        Ok(body) => match body.encode() {
            Ok(again) if again == bytes => format!("A {}", describe_body(&body)),
            _ => "F".to_owned(),
        },
    }
}

/// Every decoded field, as `body-differential.ts` spells it.
fn describe_body(body: &Body) -> String {
    match body {
        Body::Text(text) => describe_text(text),
        Body::Media(pointer) => describe_pointer(pointer),
        Body::Open => "open".to_owned(),
        Body::Unsupported { kind, bytes } => {
            format!("unsupported {kind} {} {}", sha_hex(bytes), bytes.len())
        }
        Body::Group(g) => {
            let content = match &g.content {
                GroupContent::Message(GroupMessage::Text(text)) => describe_text(text),
                GroupContent::Message(GroupMessage::Media(pointer)) => describe_pointer(pointer),
                GroupContent::Roster(roster) => describe_roster(&g.gid, g.version, roster),
                GroupContent::Leave => "leave".to_owned(),
            };
            format!(
                "group {} {} {} {} {content}",
                g.gid,
                g.version,
                hex::encode(g.roster_hash),
                g.seq
            )
        }
    }
}

fn describe_text(text: &str) -> String {
    format!("text {} {}", sha_hex(text.as_bytes()), text.len())
}

fn describe_pointer(p: &MediaPointer) -> String {
    let kind = match p.kind {
        MediaKind::Image => "image",
        MediaKind::Video => "video",
        MediaKind::Audio => "audio",
        MediaKind::Document => "document",
        MediaKind::Text => "text",
    };
    let mut fixed = Sha256::new();
    fixed.update(p.blob_id);
    fixed.update(p.secret.as_bytes());
    fixed.update(p.blob.hash);
    fixed.update(p.delete_token.as_ref());
    format!(
        "media {kind} {} {} {} {} {} {} {} {} {}",
        hex::encode(fixed.finalize()),
        p.blob.blob_len,
        p.blob.segments,
        p.width,
        p.height,
        p.duration_ms,
        sha_hex(&p.preview),
        p.preview.len(),
        sha_hex(p.name.as_bytes())
    )
}

fn describe_roster(gid: &GroupId, version: u32, roster: &Roster) -> String {
    let members: Vec<&str> = roster.members.iter().map(PeerId::as_str).collect();
    let hash = roster_hash(gid, version, roster)
        .map(hex::encode)
        .unwrap_or_else(|_| "none".to_owned());
    format!(
        "roster {} {} {} {} {} {} {hash}",
        roster.admin,
        roster.members.len(),
        sha_hex(members.join(",").as_bytes()),
        sha_hex(roster.name.as_bytes()),
        roster.name.len(),
        hex::encode(roster.prev_hash)
    )
}

fn hex32(v: &Value, key: &str) -> Option<[u8; 32]> {
    hex::decode(v.get(key)?.as_str()?).ok()?.try_into().ok()
}

fn uint32(v: &Value, key: &str) -> Option<u32> {
    u32::try_from(v.get(key)?.as_u64()?).ok()
}

fn roster_of(v: &Value) -> Option<Roster> {
    let id = |field: &Value| PeerId::parse(field.as_str()?).ok();
    Some(Roster {
        admin: id(v.get("admin")?)?,
        members: v
            .get("members")?
            .as_array()?
            .iter()
            .map(id)
            .collect::<Option<Vec<PeerId>>>()?,
        name: String::from_utf8(hex::decode(v.get("name")?.as_str()?).ok()?).ok()?,
        prev_hash: hex32(v, "prevHash")?,
    })
}

fn group_of(line: &str) -> Option<GroupBody> {
    let v: Value = serde_json::from_str(line).ok()?;
    let bytes = |key: &str| hex::decode(v.get(key)?.as_str()?).ok();
    let content = match v.get("kind")?.as_str()? {
        "roster" => GroupContent::Roster(roster_of(v.get("roster")?)?),
        "leave" => GroupContent::Leave,
        "message" => GroupContent::Message(match bytes("pointer") {
            Some(pointer) => GroupMessage::Media(MediaPointer::decode(&pointer).ok()?),
            None => GroupMessage::Text(String::from_utf8(bytes("text")?).ok()?),
        }),
        _ => return None,
    };
    Some(GroupBody {
        gid: GroupId::from_bytes(hex32(&v, "gid")?),
        version: uint32(&v, "version")?,
        roster_hash: hex32(&v, "rosterHash")?,
        seq: uint32(&v, "seq")?,
        content,
    })
}

fn hash_of(line: &str) -> Option<[u8; 32]> {
    let v: Value = serde_json::from_str(line).ok()?;
    let gid = GroupId::from_bytes(hex32(&v, "gid")?);
    roster_hash(&gid, uint32(&v, "version")?, &roster_of(v.get("roster")?)?).ok()
}
