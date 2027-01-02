//! A fake home server for the engine's tests: the REST endpoints with the
//! real protocol behind them (HQC challenge, proof check, signing-key
//! registration), and `pump`, which plays the shell.

#![allow(dead_code)]

pub mod broker;
pub mod groups;
pub mod hide;

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hqchat_engine::software::{MemoryStore, SoftwareVault};
use hqchat_engine::{Action, Config, Device, Effect, Engine, Method};
use hqchat_protocol::identity::IdentityRecord;
use hqchat_protocol::prekey_schedule::{self, PROTOCOL_REVISION};
use hqchat_protocol::{PeerId, auth_proof};
use serde_json::{Value, json};
use sha2::Digest as _;

pub const NOW: i64 = 1_790_000_000_000;
/// The epoch every identity created at [`NOW`] takes.
pub const EPOCH: u64 = 1_789_603_200;

/// The v3 id a seeded identity starting at [`EPOCH`] has.
pub fn seeded_id(seed: [u8; 32]) -> String {
    PeerId::of_record(&seeded(seed)).to_string()
}

/// The record of a seeded identity starting at [`EPOCH`].
pub fn seeded(seed: [u8; 32]) -> IdentityRecord {
    hqchat_engine::seeded_record(&seed, EPOCH).unwrap()
}

/// The operator's moderation key pair for these tests.
pub fn moderator() -> &'static hqc::KeyPair {
    static KEY: std::sync::OnceLock<hqc::KeyPair> = std::sync::OnceLock::new();
    KEY.get_or_init(|| hqc::generate_keypair().unwrap())
}

pub fn config(profile: &str) -> Config {
    Config {
        server_url: "https://hqchat.test".into(),
        profile_id: profile.into(),
        device: Device::Headless,
        allow_hqn: true,
        mode: hqchat_engine::Mode::Speed,
        hqn_pins: vec![],
        media_url: Some("https://media.test".into()),
        moderation_key: Some(hqchat_engine::ModerationKey {
            id: 7,
            public: moderator().public.as_bytes().to_vec(),
        }),
    }
}

#[derive(Default)]
pub struct User {
    pub pk_hex: String,
    pub root_hex: String,
    pub epoch: u64,
    pub username: Option<String>,
    pub signing_keys: Vec<(String, [u8; 32])>,
    pub push: Option<Value>,
    /// Medium-term prekeys by period: (prekey hex, path).
    pub medium: std::collections::BTreeMap<u32, (String, Value)>,
    pub one_time: Vec<(u64, String)>,
    pub blocked: Vec<String>,
    /// The id this account had before it moved to protocol v3.
    pub was: Option<String>,
    /// Whether this account's client follows the lanes: it said so, after
    /// the broker confirmed its subscriptions.
    pub lanes: bool,
}

/// A user's identity record as the server holds it, in hex.
#[derive(Clone, Debug)]
pub struct Rec {
    pub id: String,
    pub pk_hex: String,
    pub root_hex: String,
    pub epoch: u64,
}

impl Rec {
    pub fn pk(&self) -> Vec<u8> {
        hex::decode(&self.pk_hex).unwrap()
    }

    pub fn root(&self) -> [u8; 32] {
        hex::decode(&self.root_hex).unwrap().try_into().unwrap()
    }

    pub fn peer_id(&self) -> PeerId {
        PeerId::parse(&self.id).unwrap()
    }
}

/// A friendship's two topic ids.
#[derive(Clone)]
pub struct Friendship {
    pub convo: String,
    pub handshake: String,
}

/// The server's state. Shared by every client in a test.
#[derive(Default)]
pub struct FakeServer {
    /// Where this server is, when not at the usual origin.
    pub origin: Option<String>,
    pub users: HashMap<String, User>,
    challenges: HashMap<String, [u8; 32]>,
    tokens: HashMap<String, String>,
    next: u64,
    /// Seconds the server clock is ahead of the calling client's.
    pub skew_sec: i64,
    /// The server clock in Unix seconds, set from the calling client's.
    pub now_sec: i64,
    /// Every request, for assertions: (method, path).
    pub log: Vec<(Method, String)>,
    /// A server from before the lanes: no route, no word of them anywhere.
    pub lanes_unknown: bool,
    /// Accounts whose word about the lanes this server does not take: to
    /// their friends they are clients that know none.
    pub deaf_to_lanes: std::collections::HashSet<String>,
    /// How many of the next `/lanes` requests fail.
    pub fail_lanes: u32,
    /// How many keep-alives the broker was sent.
    pub pings: usize,
    /// Refuse `/auth/refresh` as if the session lapsed.
    pub expire_sessions: bool,
    /// Refuses every session request, whatever token it carries.
    pub refuse_sessions: bool,
    /// (from, to) invites waiting for an answer.
    pub invites: Vec<(String, String)>,
    /// Friendships by the sorted pair of ids.
    pub friendships: HashMap<(String, String), Friendship>,
    pub reports: Vec<Value>,
    /// Answer `/friends/blocked` with an error.
    pub fail_blocked: bool,
    pub broker: broker::Broker,
    /// Media blobs by id, as R2 and the media domain hold them.
    pub media: HashMap<String, Blob>,
    /// Answer every PUT with this status instead.
    pub fail_put: Option<u16>,
    /// Answer every request for an upload slot with this status instead.
    pub fail_slot: Option<u16>,
    /// Give slots whose URL is not `https://`.
    pub plain_slots: bool,
    /// The groups, by id.
    pub groups: std::collections::BTreeMap<String, groups::FakeGroup>,
    /// The hide carrier, when the gateway offers it.
    pub hide: Option<hide::HideGate>,
    /// `/auth/transport` is answered with this status, its body unchanged.
    pub transport_status: Option<u16>,
    /// The sign-in grant names a key id no CONNECT can be signed with.
    pub bad_key_id: bool,
}

/// One upload slot and what was PUT to it.
pub struct Blob {
    pub sha256: String,
    pub size: u64,
    pub delete_token: String,
    pub bytes: Option<Vec<u8>>,
    pub deleted: bool,
}

/// The blob id a presigned or public URL names.
fn blob_id_of(url: &str, base: &str) -> Option<String> {
    let rest = url.strip_prefix(base)?;
    Some(rest.split('?').next()?.to_owned())
}

type Reply = (u16, Value);

fn err(status: u16, code: &str) -> Reply {
    (status, json!({ "error": code }))
}

/// The identity record a sign-in body carries, refused as the server does.
fn record_of(body: &Value) -> Option<IdentityRecord> {
    let pk = hqc::PublicKey::from_bytes(&hex::decode(body["pk"].as_str()?).ok()?).ok()?;
    let root: [u8; 32] = hex::decode(body["prekeyRoot"].as_str()?)
        .ok()?
        .try_into()
        .ok()?;
    IdentityRecord::new(pk, root, body["epoch"].as_u64()?).ok()
}

impl FakeServer {
    pub fn shared() -> Rc<RefCell<FakeServer>> {
        Rc::new(RefCell::new(FakeServer::default()))
    }

    fn mint(&mut self) -> String {
        self.next += 1;
        format!("{:032x}", self.next)
    }

    pub fn topic_id(&mut self) -> String {
        self.next += 1;
        hex::encode(sha2::Sha256::digest(self.next.to_be_bytes()))
    }

    pub fn pair_of(a: &str, b: &str) -> (String, String) {
        Self::pair(a, b)
    }

    /// Turns the hqn/1 gateway on, with fresh keys, and advertises it.
    pub fn enable_hqn(&mut self) {
        use hqchat_protocol::noise::{ServerStatic, X25519Secret};
        self.broker.gateway = Some(ServerStatic {
            key_id: 1,
            x25519: X25519Secret::generate(&mut hqchat_protocol::OsEntropy).unwrap(),
            hqc: hqc::generate_keypair().unwrap(),
        });
    }

    fn pair(a: &str, b: &str) -> (String, String) {
        if a < b {
            (a.into(), b.into())
        } else {
            (b.into(), a.into())
        }
    }

    /// Sets the server clock from the calling client's.
    pub fn clock(&mut self, client_now: i64) {
        self.now_sec = client_now / 1000 + self.skew_sec;
    }

    /// The record of the user `id`.
    pub fn record(&self, id: &str) -> Rec {
        let u = &self.users[id];
        Rec {
            id: id.to_owned(),
            pk_hex: u.pk_hex.clone(),
            root_hex: u.root_hex.clone(),
            epoch: u.epoch,
        }
    }

    /// Records whether `id` follows the lanes and tells them and their
    /// friends to read their lists, as the server does when that changes:
    /// every row between them may say something else now.
    pub fn set_lanes(&mut self, id: &str, lanes: bool) {
        self.users.get_mut(id).unwrap().lanes = lanes;
        let friends = self.friends_of(id);
        if !friends.is_empty() {
            self.nudge_one(id);
        }
        for (friend, _) in friends {
            self.nudge_one(&friend);
        }
    }

    pub fn friends_of(&self, id: &str) -> Vec<(String, Friendship)> {
        self.friendships
            .iter()
            .filter_map(|((a, b), f)| {
                if a == id {
                    Some((b.clone(), f.clone()))
                } else if b == id {
                    Some((a.clone(), f.clone()))
                } else {
                    None
                }
            })
            .collect()
    }

    fn resolve(&self, to: &str) -> Option<String> {
        if self.users.contains_key(to) {
            return Some(to.to_owned());
        }
        self.users
            .iter()
            .find(|(_, u)| u.username.as_deref() == Some(to))
            .map(|(id, _)| id.clone())
    }

    fn session(&self, authorization: &Option<String>) -> Option<String> {
        if self.refuse_sessions {
            return None;
        }
        self.tokens.get(authorization.as_ref()?).cloned()
    }

    /// Ends every session, as the server does an hour after a session's
    /// last request; the signing keys and the links stay.
    pub fn lapse_sessions(&mut self) {
        self.tokens.clear();
    }

    fn grant(&mut self, id: &str, body: &Value) -> Value {
        let key: [u8; 32] = STANDARD
            .decode(body["mqttSigningKey"].as_str().unwrap_or(""))
            .unwrap()
            .try_into()
            .unwrap();
        let key_id = if self.bad_key_id {
            "k1".to_owned()
        } else {
            self.mint()
        };
        self.users
            .get_mut(id)
            .unwrap()
            .signing_keys
            .push((key_id.clone(), key));
        let server_now = self.now_sec;
        json!({ "serverTime": server_now, "mqttKeyId": key_id, "mqttKeyExpiresAt": server_now + 12 * 3600 })
    }

    /// One request, answered at the calling client's `client_now` plus the
    /// server's skew.
    pub fn http(
        &mut self,
        method: Method,
        path: &str,
        authorization: &Option<String>,
        body: &[u8],
        client_now: i64,
    ) -> Reply {
        self.clock(client_now);
        self.log.push((method, path.to_owned()));
        let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        match (method, path) {
            (Method::Post, "/auth/init") => {
                if body["kem"].as_str() != Some(hqc::REVISION)
                    || body["proto"].as_str() != Some(PROTOCOL_REVISION)
                {
                    return err(426, "UPGRADE_REQUIRED");
                }
                let Some(record) = record_of(&body) else {
                    return err(400, "INVALID_RECORD");
                };
                let origin = self.origin.as_deref().unwrap_or("https://hqchat.test");
                if body["origin"].as_str() != Some(origin) {
                    return err(400, "BAD_ORIGIN");
                }
                let (ct, proof) = auth_proof::challenge(record.public_key(), origin).unwrap();
                self.challenges
                    .insert(PeerId::of_record(&record).to_string(), proof);
                (200, json!({ "ct": STANDARD.encode(ct.as_bytes()) }))
            }
            (Method::Post, "/auth/verify") => {
                let Some(record) = record_of(&body) else {
                    return err(400, "INVALID_RECORD");
                };
                let pk_hex = hex::encode(record.public_key().as_bytes());
                let id = PeerId::of_record(&record).to_string();
                let solution = STANDARD
                    .decode(body["solution"].as_str().unwrap_or(""))
                    .unwrap_or_default();
                match self.challenges.remove(&id) {
                    Some(expected) if auth_proof::proof_matches(&expected, &solution) => {}
                    _ => return err(401, "auth failed"),
                }
                self.users.entry(id.clone()).or_insert_with(|| User {
                    pk_hex,
                    root_hex: hex::encode(record.prekey_root()),
                    epoch: record.epoch(),
                    ..Default::default()
                });
                // A client that does not name the lanes at sign-in is one
                // that knows none: whatever an earlier one said is void.
                let declares = body["lanes"] == json!(true) && !self.deaf_to_lanes.contains(&id);
                if !declares && self.users[&id].lanes {
                    self.set_lanes(&id, false);
                }
                let token = self.mint();
                self.tokens.insert(token.clone(), id.clone());
                let mut grant = self.grant(&id, &body);
                grant["id"] = json!(id);
                grant["sessionToken"] = json!(token);
                if !self.lanes_unknown {
                    grant["lanes"] = json!(self.users[&id].lanes);
                }
                (200, grant)
            }
            (Method::Post, "/auth/refresh") => match self.session(authorization) {
                Some(id) if !self.expire_sessions => (200, self.grant(&id, &body)),
                _ => err(401, "session expired"),
            },
            (Method::Post, "/lanes") if !self.lanes_unknown => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                if self.fail_lanes > 0 {
                    self.fail_lanes -= 1;
                    return err(500, "");
                }
                let follows = body["follows"] == json!(true) && !self.deaf_to_lanes.contains(&id);
                if self.users[&id].lanes != follows {
                    self.set_lanes(&id, follows);
                }
                (200, json!({ "lanes": self.users[&id].lanes }))
            }
            (Method::Post, "/username") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let name = body["username"].as_str().unwrap_or("").to_owned();
                if self
                    .users
                    .values()
                    .any(|u| u.username.as_deref() == Some(&name))
                {
                    return err(409, "USERNAME_TAKEN");
                }
                self.users.get_mut(&id).unwrap().username = Some(name);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/push/token") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                self.users.get_mut(&id).unwrap().push = Some(body);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/account/delete") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                self.users.remove(&id);
                self.tokens.retain(|_, v| *v != id);
                self.leave_all_groups(&id);
                (200, json!({ "ok": true }))
            }
            (Method::Get, "/auth/transport") => {
                let hide = match &self.hide {
                    Some(g) => {
                        let mut said = json!({ "path": g.path, "idle": g.idle,
                            "window": g.window, "hold": g.hold, "body": g.body });
                        if g.files {
                            said["files"] = json!(true);
                        }
                        if let Some(profile) = &g.profile {
                            said["profile"] = profile.clone();
                        }
                        said
                    }
                    None => Value::Null,
                };
                let (status, described) = match &self.broker.gateway {
                    Some(g) => {
                        let p = g.public();
                        (
                            200,
                            json!({ "hqn": { "enabled": true,
                            "host": self.broker.gateway_host.as_deref().unwrap_or("gw.hqchat.test"), "port": 443,
                            "addrs": self.broker.gateway_addrs, "ws": self.broker.sealed_ws, "keys": [{
                            "keyId": p.key_id, "x25519": STANDARD.encode(p.x25519), "hqc": STANDARD.encode(p.hqc.as_bytes())
                        }] }, "hide": hide }),
                        )
                    }
                    None => (200, json!({ "hqn": null, "hide": hide })),
                };
                (self.transport_status.unwrap_or(status), described)
            }
            (Method::Get, "/friends") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let friends: Vec<Value> = self
                    .friends_of(&id)
                    .into_iter()
                    .map(|(peer, f)| {
                        let user = self.users.get(&peer);
                        let username = user.and_then(|u| u.username.clone()).unwrap_or_default();
                        let was = user.and_then(|u| u.was.clone());
                        let mut row = json!({ "id": peer, "username": username, "convo_id": f.convo, "handshake_id": f.handshake, "was": was });
                        if !self.lanes_unknown {
                            let split = self.users[&id].lanes && user.is_some_and(|u| u.lanes);
                            row["split"] = json!(split);
                        }
                        row
                    })
                    .collect();
                (200, json!({ "friends": friends }))
            }
            (Method::Get, "/friends/blocked") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                if self.fail_blocked {
                    return err(503, "");
                }
                (200, json!({ "blocked": self.users[&id].blocked }))
            }
            (Method::Post, "/friends/unblock") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let peer = body["peer"].as_str().unwrap_or("").to_owned();
                self.users
                    .get_mut(&id)
                    .unwrap()
                    .blocked
                    .retain(|b| *b != peer);
                (200, json!({ "ok": true }))
            }
            (Method::Get, "/friends/invites") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let invites: Vec<Value> = self
                    .invites
                    .iter()
                    .filter(|(_, to)| *to == id)
                    .map(|(from, _)| {
                        let username = self
                            .users
                            .get(from)
                            .and_then(|u| u.username.clone())
                            .unwrap_or_default();
                        json!({ "id": from, "username": username })
                    })
                    .collect();
                (200, json!({ "invites": invites }))
            }
            (Method::Post, "/friends/invite") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let Some(to) = self.resolve(body["to"].as_str().unwrap_or("")) else {
                    return err(404, "USER_NOT_FOUND");
                };
                self.invites.push((id, to.clone()));
                // The recipient is told, as the server does: an invite is
                // not something a client finds by asking on a clock.
                self.nudge_one(&to);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/friends/cancel") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let Some(peer) = self.resolve(body["peer"].as_str().unwrap_or("")) else {
                    return err(400, "");
                };
                let before = self.invites.len();
                self.invites
                    .retain(|(f, t)| !((*f == id && *t == peer) || (*f == peer && *t == id)));
                if self.invites.len() == before {
                    return err(400, "");
                }
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/friends/accept") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let from = body["from"].as_str().unwrap_or("").to_owned();
                let Some(i) = self
                    .invites
                    .iter()
                    .position(|(f, t)| *f == from && *t == id)
                else {
                    return err(404, "NO_INVITE");
                };
                self.invites.remove(i);
                let f = Friendship {
                    convo: self.topic_id(),
                    handshake: self.topic_id(),
                };
                self.friendships.insert(Self::pair(&id, &from), f);
                self.nudge(&id, &from);
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/friends/remove") | (Method::Post, "/friends/block") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let peer = body["peer"].as_str().unwrap_or("").to_owned();
                self.friendships.remove(&Self::pair(&id, &peer));
                self.nudge(&id, &peer);
                if path.ends_with("block") {
                    self.users.get_mut(&id).unwrap().blocked.push(peer);
                }
                (200, json!({ "ok": true }))
            }
            (Method::Post, "/report") => {
                if self.session(authorization).is_none() {
                    return err(401, "");
                }
                self.reports.push(body);
                (200, json!({ "id": "r1" }))
            }
            (Method::Post, "/prekeys") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let user = self.users.get_mut(&id).unwrap();
                let root: [u8; 32] = hex::decode(&user.root_hex).unwrap().try_into().unwrap();
                let mut medium = Vec::new();
                for m in body["medium"].as_array().cloned().unwrap_or_default() {
                    let index = m["index"].as_u64().and_then(|i| u32::try_from(i).ok());
                    let pk = m["prekey"].as_str().and_then(|h| hex::decode(h).ok());
                    let path = m["path"].as_array().and_then(|p| {
                        p.iter()
                            .map(|h| hex::decode(h.as_str()?).ok()?.try_into().ok())
                            .collect::<Option<Vec<[u8; 32]>>>()
                    });
                    match (index, pk, path) {
                        (Some(i), Some(pk), Some(path))
                            if prekey_schedule::verify(i, &pk, &path, &root) =>
                        {
                            medium.push((i, (hex::encode(pk), m["path"].clone())));
                        }
                        _ => return err(400, "INVALID_PREKEY_PROOF"),
                    }
                }
                user.medium.extend(medium);
                for k in body["oneTime"].as_array().cloned().unwrap_or_default() {
                    user.one_time.push((
                        k["id"].as_u64().unwrap(),
                        k["prekey"].as_str().unwrap().to_owned(),
                    ));
                }
                (200, json!({ "ok": true }))
            }
            (Method::Get, "/prekeys/count") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                (200, json!({ "remaining": self.users[&id].one_time.len() }))
            }
            (Method::Post, "/prekeys/claim") => {
                let Some(id) = self.session(authorization) else {
                    return err(401, "");
                };
                let peer = body["peer"].as_str().unwrap_or("").to_owned();
                // Friends, or members of one group (`canReach`).
                if !self.friendships.contains_key(&Self::pair(&id, &peer))
                    && !self.share_group(&id, &peer)
                {
                    return err(403, "NOT_FRIENDS");
                }
                let Some(user) = self.users.get_mut(&peer) else {
                    return err(404, "NO_PREKEYS");
                };
                let period =
                    prekey_schedule::period(user.epoch, u64::try_from(self.now_sec).unwrap())
                        .and_then(|p| u32::try_from(p).ok());
                let Some((index, (prekey, path))) =
                    period.and_then(|i| user.medium.get(&i).map(|m| (i, m.clone())))
                else {
                    return err(404, "NO_PREKEYS");
                };
                let medium = json!({ "index": index, "prekey": prekey, "path": path });
                let one_time = if user.one_time.is_empty() {
                    Value::Null
                } else {
                    let (id, prekey) = user.one_time.remove(0);
                    json!({ "id": id, "prekey": prekey })
                };
                (200, json!({ "medium": medium, "oneTime": one_time }))
            }
            (Method::Post, "/media/upload") => {
                if self.session(authorization).is_none() {
                    return err(401, "UNAUTHORIZED");
                }
                if let Some(status) = self.fail_slot {
                    return err(status, "RATE_LIMITED");
                }
                let (Some(size), Some(sha256)) = (body["size"].as_u64(), body["sha256"].as_str())
                else {
                    return err(400, "INVALID_FIELD");
                };
                let blob_id = self.topic_id();
                let delete_token = self.topic_id();
                self.media.insert(
                    blob_id.clone(),
                    Blob {
                        sha256: sha256.into(),
                        size,
                        delete_token: delete_token.clone(),
                        bytes: None,
                        deleted: false,
                    },
                );
                (
                    200,
                    json!({
                        "blobId": blob_id,
                        "deleteToken": delete_token,
                        "upload": {
                            "method": "PUT",
                            "url": format!(
                                "{}://media.test/up/{blob_id}?sig=1",
                                if self.plain_slots { "http" } else { "https" }
                            ),
                            "headers": {
                                "content-length": size.to_string(),
                                "content-type": "application/octet-stream",
                                "if-none-match": "*",
                                "x-amz-content-sha256": sha256,
                            },
                        },
                        "download": format!("https://media.test/{blob_id}"),
                    }),
                )
            }
            (Method::Post, "/media/delete") => {
                // No session, as the server takes it: the token is enough.
                let id = body["blobId"].as_str().unwrap_or_default();
                let token = body["deleteToken"].as_str().unwrap_or_default();
                match self.media.get_mut(id) {
                    Some(b) if b.delete_token == token => {
                        b.deleted = true;
                        b.bytes = None;
                        (200, json!({ "ok": true }))
                    }
                    _ => err(404, "NOT_FOUND"),
                }
            }
            (Method::Get, p) if p.starts_with("/peer/") && p.ends_with("/key") => {
                let id = &p["/peer/".len()..p.len() - "/key".len()];
                match self.users.get(id) {
                    Some(u) => (
                        200,
                        json!({ "id": id, "publicKey": u.pk_hex, "prekeyRoot": u.root_hex, "epoch": u.epoch }),
                    ),
                    None => err(404, "NOT_FOUND"),
                }
            }
            (method, p) if p.starts_with("/groups") => {
                self.groups_http(method, p, authorization, &body)
            }
            _ => err(404, "NOT_FOUND"),
        }
    }
}

impl FakeServer {
    /// A PUT to a presigned URL, checked as R2 checks it.
    pub fn media_put(&mut self, url: &str, headers: &[(String, String)], body: &[u8]) -> u16 {
        if let Some(status) = self.fail_put {
            return status;
        }
        let Some(blob) =
            blob_id_of(url, "https://media.test/up/").and_then(|id| self.media.get_mut(&id))
        else {
            return 403;
        };
        let header = |n: &str| headers.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone());
        let hash = hex::encode(sha2::Sha256::digest(body));
        if header("content-length") != Some(body.len().to_string())
            || body.len() as u64 != blob.size
            || header("x-amz-content-sha256").as_deref() != Some(hash.as_str())
            || hash != blob.sha256
        {
            return 400;
        }
        if blob.bytes.is_some() || blob.deleted {
            return 412;
        }
        blob.bytes = Some(body.to_vec());
        200
    }

    /// A GET on the media domain.
    pub fn media_get(&self, url: &str) -> (u16, Vec<u8>) {
        match blob_id_of(url, "https://media.test/")
            .and_then(|id| self.media.get(&id))
            .and_then(|b| b.bytes.clone())
        {
            Some(bytes) => (200, bytes),
            None => (404, Vec::new()),
        }
    }
}

/// A converted photo, as the sandbox hands it over.
pub fn photo() -> hqchat_engine::OutgoingFile {
    hqchat_engine::OutgoingFile {
        kind: hqchat_protocol::media::MediaKind::Image,
        content: (0..150_000u32).map(|i| (i % 251) as u8).collect(),
        preview: vec![0xd8; 200],
        width: 2048,
        height: 1536,
        duration_ms: 0,
        name: String::new(),
    }
}

/// One client: an engine with its own vault and store.
/// A request the server answered, whose answer has not reached the engine.
pub struct OnItsWay {
    pub req: u64,
    pub status: u16,
    pub body: Vec<u8>,
}

pub struct Client {
    pub engine: Engine,
    pub vault: Arc<SoftwareVault>,
    pub store: Arc<MemoryStore>,
    pub server: Rc<RefCell<FakeServer>>,
    pub profile: String,
    /// Every effect that reached the "UI", in order.
    pub seen: Vec<Effect>,
    pub engine_id: String,
    /// The device clock this client's shell reports.
    pub now: i64,
}

impl Client {
    pub fn new(server: &Rc<RefCell<FakeServer>>, profile: &str) -> Client {
        Client::with_config(server, profile, config(profile))
    }

    pub fn with_config(server: &Rc<RefCell<FakeServer>>, profile: &str, config: Config) -> Client {
        let vault = Arc::new(SoftwareVault::default());
        let store = Arc::new(MemoryStore::default());
        let engine = Engine::new(config, vault.clone(), store.clone()).unwrap();
        Client {
            engine,
            vault,
            store,
            server: server.clone(),
            profile: profile.into(),
            seen: Vec::new(),
            engine_id: String::new(),
            now: NOW,
        }
    }

    /// A client with an identity, started and signed in.
    pub fn signed_in(server: &Rc<RefCell<FakeServer>>, profile: &str) -> Client {
        Client::signed_in_with(server, profile, config(profile))
    }

    pub fn signed_in_with(
        server: &Rc<RefCell<FakeServer>>,
        profile: &str,
        config: Config,
    ) -> Client {
        let mut c = Client::with_config(server, profile, config);
        let e = c.engine.create_identity(NOW).unwrap();
        c.pump(e);
        let before: Vec<String> = server.borrow().users.keys().cloned().collect();
        c.start(NOW);
        c.engine_id = server
            .borrow()
            .users
            .keys()
            .find(|k| !before.contains(k))
            .cloned()
            .unwrap_or_default();
        c
    }

    /// `start` at `now`, as a shell does on launch and on every resume.
    pub fn start(&mut self, now: i64) {
        self.now = now;
        let e = self.engine.start(
            now,
            hqchat_engine::NetworkInfo {
                key: "test".into(),
                expensive: false,
            },
        );
        self.pump(e);
    }

    /// A timer fired at `now`.
    pub fn tick(&mut self, now: i64) {
        self.now = now;
        let e = self.engine.tick(now);
        self.pump(e);
    }

    /// Makes `a` and `b` friends through the API, as two users would.
    pub fn befriend(a: &mut Client, b: &mut Client) {
        let e = a.engine.invite(b.id());
        a.pump(e);
        b.start(b.now);
        let e = b.engine.accept(a.id());
        b.pump(e);
        a.start(a.now);
        settle(&mut [a, b]);
    }

    fn has_delivery(&self) -> bool {
        self.server
            .borrow()
            .broker
            .outbox
            .iter()
            .any(|(p, _, _)| *p == self.profile)
    }

    /// Has the server answer the first request in `effects`, and keeps the
    /// answer from the engine for now: it is on its way.
    pub fn ask(&mut self, effects: &mut Vec<Effect>) -> Option<OnItsWay> {
        let at = effects
            .iter()
            .position(|e| matches!(e, Effect::Http { .. }))?;
        let Effect::Http {
            req,
            method,
            path,
            authorization,
            body,
        } = effects.remove(at)
        else {
            return None;
        };
        let (status, reply) =
            self.server
                .borrow_mut()
                .http(method, &path, &authorization, &body, self.now);
        Some(OnItsWay {
            req,
            status,
            body: reply.to_string().into_bytes(),
        })
    }

    /// The answer reaches the engine. Returns what the engine does with it,
    /// carrying none of it out yet.
    pub fn hear(&mut self, answer: OnItsWay) -> Vec<Effect> {
        self.engine
            .on_http(answer.req, answer.status, answer.body, self.now)
    }

    /// Answers the first request in `effects` and puts what the engine does
    /// with the answer in its place, carrying none of it out yet.
    pub fn pump_one_http(&mut self, effects: &mut Vec<Effect>) {
        if let Some(answer) = self.ask(effects) {
            let more = self.hear(answer);
            effects.extend(more);
        }
    }

    /// Plays the shell: carries out every effect, answers requests, moves
    /// bytes to and from the broker, until nothing is left for this client.
    pub fn pump(&mut self, effects: Vec<Effect>) {
        let mut queue: std::collections::VecDeque<Effect> = effects.into();
        loop {
            while let Some(effect) = queue.pop_front() {
                let now = self.now;
                match effect {
                    Effect::Http {
                        req,
                        method,
                        path,
                        authorization,
                        body,
                    } => {
                        let (status, reply) = self.server.borrow_mut().http(
                            method,
                            &path,
                            &authorization,
                            &body,
                            now,
                        );
                        queue.extend(self.engine.on_http(
                            req,
                            status,
                            reply.to_string().into_bytes(),
                            now,
                        ));
                    }
                    Effect::Carry {
                        req,
                        path,
                        body,
                        wait_ms,
                    } => {
                        let answer = {
                            let mut server = self.server.borrow_mut();
                            server.clock(now);
                            server.carry(&self.profile, req, &path, &body)
                        };
                        self.seen.push(Effect::Carry {
                            req,
                            path,
                            body,
                            wait_ms,
                        });
                        if let Some((status, answer)) = answer {
                            queue.extend(self.engine.on_http(req, status, answer, now));
                        }
                    }
                    Effect::Open { conn, endpoint } => {
                        let to = match &endpoint {
                            hqchat_engine::Endpoint::Tcp { host, .. } => {
                                broker::Dial::Tcp(host.clone())
                            }
                            hqchat_engine::Endpoint::Wss { url } => {
                                broker::Dial::Ws(ws_path(url).to_owned())
                            }
                        };
                        self.seen.push(Effect::Open { conn, endpoint });
                        let open = self.server.borrow_mut().mqtt_open(&self.profile, conn, &to);
                        if open {
                            queue.extend(self.engine.on_opened(conn, now));
                        } else {
                            let reason = hqchat_engine::CloseReason::Failed("refused".into());
                            queue.extend(self.engine.on_closed(conn, reason, now));
                        }
                    }
                    Effect::Write { conn, bytes } => {
                        let mut server = self.server.borrow_mut();
                        server.clock(now);
                        server.mqtt_bytes(&self.profile, conn, &bytes);
                    }
                    Effect::Close { conn } => {
                        self.server.borrow_mut().mqtt_closed(&self.profile, conn);
                        self.seen.push(Effect::Close { conn });
                    }
                    Effect::Upload {
                        job,
                        url,
                        headers,
                        key,
                        msg_id,
                    } => {
                        // The shell sends the blob from where its store keeps it.
                        let body = hqchat_engine::Store::get(&*self.store, key.clone())
                            .unwrap_or_default();
                        let status = self.server.borrow_mut().media_put(&url, &headers, &body);
                        self.seen.push(Effect::Upload {
                            job,
                            url,
                            headers,
                            key,
                            msg_id,
                        });
                        queue.extend(self.engine.on_uploaded(job, status, now));
                    }
                    Effect::Download {
                        job,
                        url,
                        max_bytes,
                    } => {
                        let (status, body) = self.server.borrow().media_get(&url);
                        let (status, body) = if body.len() as u64 > max_bytes {
                            (0, Vec::new())
                        } else {
                            (status, body)
                        };
                        self.seen.push(Effect::Download {
                            job,
                            url,
                            max_bytes,
                        });
                        queue.extend(self.engine.on_downloaded(job, status, body));
                    }
                    other => self.seen.push(other),
                }
            }
            let deliveries: Vec<(u64, broker::Out)> = {
                let mut s = self.server.borrow_mut();
                let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut s.broker.outbox)
                    .into_iter()
                    .partition(|(p, _, _)| *p == self.profile);
                s.broker.outbox = rest;
                mine.into_iter().map(|(_, c, o)| (c, o)).collect()
            };
            if deliveries.is_empty() {
                break;
            }
            for (conn, out) in deliveries {
                let now = self.now;
                if self.server.borrow().hide_conn(&self.profile, conn) {
                    // A connection the gateway holds: the bytes ride the
                    // answers of the requests it was keeping.
                    let answers = self.server.borrow_mut().hide_down(&self.profile, conn, out);
                    self.answer_carried(answers);
                    continue;
                }
                match out {
                    broker::Out::Bytes(b) => queue.extend(self.engine.on_bytes(conn, b, now)),
                    broker::Out::Close => {
                        let reason = hqchat_engine::CloseReason::Remote;
                        queue.extend(self.engine.on_closed(conn, reason, now));
                    }
                }
            }
        }
    }

    /// Hands answers of the hide carrier to the engine and carries out what
    /// follows.
    pub fn answer_carried(&mut self, answers: Vec<hide::Carried>) {
        for (req, status, body) in answers {
            let effects = self.engine.on_http(req, status, body, self.now);
            self.pump(effects);
        }
    }

    /// The request this client's engine left at the gateway: the last body
    /// its shell was told to wait a hold for.
    pub fn waiting_request(&self) -> u64 {
        self.seen
            .iter()
            .rev()
            .find_map(|e| match e {
                Effect::Carry { req, wait_ms, .. } if *wait_ms > 15_000 => Some(*req),
                _ => None,
            })
            .expect("a request is waiting")
    }

    /// The holds of this client's requests run out at the gateway.
    pub fn release_held(&mut self) {
        let answers = self.server.borrow_mut().hide_release(&self.profile);
        self.answer_carried(answers);
    }

    /// This client's id, as the server registered it.
    pub fn id(&self) -> String {
        self.engine_id.clone()
    }
}

/// Pumps every client until the broker has nothing left for any of them.
pub fn settle(clients: &mut [&mut Client]) {
    loop {
        let mut moved = false;
        for c in clients.iter_mut() {
            if c.has_delivery() {
                c.pump(Vec::new());
                moved = true;
            }
        }
        if !moved {
            break;
        }
    }
}

/// Whether `effects` say the server accepted `action`, whichever command
/// asked for it.
pub fn done(effects: &[Effect], action: Action) -> bool {
    effects
        .iter()
        .any(|e| matches!(e, Effect::ActionDone { action: a, .. } if *a == action))
}

/// Whether `effects` say `action` failed with this status and code.
pub fn failed_with(effects: &[Effect], action: Action, status: u16, code: &str) -> bool {
    effects.iter().any(|e| {
        matches!(e, Effect::ActionFailed { action: a, status: s, code: c, .. }
            if *a == action && *s == status && c == code)
    })
}

/// The number `effects` give the command that took up `action`.
pub fn ask_of(effects: &[Effect], action: Action) -> u64 {
    effects
        .iter()
        .find_map(|e| match e {
            Effect::ActionStarted { action: a, ask } if *a == action => Some(*ask),
            _ => None,
        })
        .unwrap_or_default()
}

/// The path of a WebSocket URL: what follows the host.
pub fn ws_path(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    rest.find('/').map_or("", |i| &rest[i..])
}
