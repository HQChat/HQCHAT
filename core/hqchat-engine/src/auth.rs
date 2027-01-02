//! Sign-in and credentials (docs/architecture/auth-flow.md): the HQC
//! challenge at `/auth/init`, the proof and a fresh Ed25519 signing key at
//! `/auth/verify`, `/auth/refresh` for a new signing key on the same session,
//! the server clock offset, and the account actions that need a session.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hqchat_protocol::mqtt_proof::{self, SigningKey};
use hqchat_protocol::prekey_schedule::PROTOCOL_REVISION;
use hqchat_protocol::{OsEntropy, PeerId, auth_proof};
use serde_json::{Value, json};

use crate::core::Core;
use crate::effect::{Action, ConnState, Effect, Method, UnlockReason};
use crate::http::{Answer, Pending, Replay};
use crate::types::{CoreError, Device, PushToken};

/// A signing key with less than this left is refreshed rather than used.
pub(crate) const KEY_REFRESH_MARGIN_MS: i64 = 120_000;

/// A session refused this soon after it was granted did not lapse from
/// idleness (the server ends one an hour after its last request): a new
/// sign-in would be refused the same way, so the refusal stands.
const SESSION_RENEW_MIN_AGE_MS: i64 = 60_000;

/// How many session requests wait for a sign-in; more go out as they are.
const WAITING_MAX: usize = 64;

/// The session and the MQTT credentials, in memory only.
#[derive(Debug, Default)]
pub(crate) struct Auth {
    pub token: Option<String>,
    pub signing: Option<SigningKey>,
    pub key_id: Option<String>,
    /// Expiry of the signing key, on the device clock.
    pub key_expires_at: i64,
    /// Server clock minus device clock, in milliseconds.
    pub clock_offset_ms: i64,
    pub in_flight: bool,
    /// Counts the sessions granted, so a request knows which one it carried.
    pub session: u64,
    /// When the session held now was granted, on the device clock.
    pub session_at: i64,
    /// Session requests to send once signed in: refused on a lapsed
    /// session, or made while the sign-in was under way.
    pub waiting: Vec<(Pending, Replay)>,
    /// Whether the server holds that this client follows the lanes, as its
    /// sign-in answered. `None` from a server that knows no lanes.
    pub lanes: Option<bool>,
}

impl Auth {
    /// Unix seconds on the server's clock.
    pub fn server_now_sec(&self, now: i64) -> i64 {
        now.saturating_add(self.clock_offset_ms).div_euclid(1000)
    }

    pub fn fresh(&self, now: i64) -> bool {
        self.token.is_some()
            && self.signing.is_some()
            && self.key_expires_at.saturating_sub(now) > KEY_REFRESH_MARGIN_MS
    }

    /// Forgets the session and its signing key, for a full sign-in. The
    /// server clock, the count of sessions and the requests waiting stay.
    pub fn lapse(&mut self) {
        self.token = None;
        self.signing = None;
        self.key_id = None;
        self.key_expires_at = 0;
        self.in_flight = false;
    }

    /// Whether one more request may wait for the sign-in.
    pub fn can_wait(&self) -> bool {
        self.waiting.len() < WAITING_MAX
    }
}

impl Core {
    /// Signs in when unlocked; otherwise asks for the unlock it needs.
    pub fn ensure_signed_in(&mut self, now: i64) {
        if self.auth.in_flight || self.auth.fresh(now) {
            return;
        }
        if self.auth.token.is_some() && self.auth.signing.is_some() {
            return self.refresh();
        }
        match self.unlocked.as_ref() {
            Some(u) => {
                let pk = hex::encode(u.identity.public.as_bytes());
                let root = hex::encode(u.schedule.tree.root());
                let epoch = u.schedule.epoch;
                let Some(origin) = auth_proof::origin_of(&self.config.server_url) else {
                    return self.emit(Effect::Dropped {
                        reason: "the server URL is not an http(s) origin".into(),
                    });
                };
                self.auth.in_flight = true;
                self.emit(Effect::Connection(ConnState::Authenticating));
                // The origin is the one this client signs in at: the proof
                // is bound to it, and the server refuses one it is not. The
                // HQC and protocol revisions let the server refuse a build it
                // cannot talk to with 426 rather than a challenge that cannot
                // be answered. The record is what the server derives the id
                // from.
                self.request(
                    Method::Post,
                    "/auth/init",
                    Some(json!({
                        "pk": pk,
                        "prekeyRoot": root,
                        "epoch": epoch,
                        "origin": origin,
                        "kem": hqc::REVISION,
                        "proto": PROTOCOL_REVISION,
                    })),
                    false,
                    Pending::AuthInit,
                );
            }
            None => self.emit(Effect::NeedUnlock {
                reason: UnlockReason::SignIn,
            }),
        }
    }

    pub fn on_auth_init(&mut self, a: Answer, now: i64) {
        let Some(ct) = a.str("ct").and_then(|ct| STANDARD.decode(ct).ok()) else {
            return self.auth_failed(&a, now);
        };
        let Ok(u) = self.unlocked() else {
            self.auth.in_flight = false;
            return self.emit(Effect::NeedUnlock {
                reason: UnlockReason::SignIn,
            });
        };
        let (Ok(ct), pk) = (
            hqc::Ciphertext::from_bytes(&ct),
            hex::encode(u.identity.public.as_bytes()),
        ) else {
            return self.auth_failed(&a, now);
        };
        let Ok(ss) = hqc::decapsulate(&u.identity.secret, &ct) else {
            return self.auth_failed(&a, now);
        };
        let Some(proof) = auth_proof::origin_of(&self.config.server_url)
            .and_then(|o| auth_proof::sign_in_proof(&ss, &o, &u.identity.public, &ct).ok())
        else {
            return self.auth_failed(&a, now);
        };
        let Ok(signing) = SigningKey::generate(&mut OsEntropy) else {
            return self.auth_failed(&a, now);
        };
        let body = json!({
            "pk": pk,
            "prekeyRoot": hex::encode(u.schedule.tree.root()),
            "epoch": u.schedule.epoch,
            "solution": STANDARD.encode(proof),
            "mqttSigningKey": STANDARD.encode(signing.public_key()),
            // This client knows the lanes. Whether it follows them it says
            // once the broker confirmed its subscriptions (`tell_lanes`).
            "lanes": true,
        });
        let _ = now;
        self.request(
            Method::Post,
            "/auth/verify",
            Some(body),
            false,
            Pending::AuthVerify { signing },
        );
    }

    pub fn on_auth_verify(&mut self, a: Answer, signing: SigningKey, now: i64) {
        let Some(token) = a.str("sessionToken").map(str::to_owned) else {
            return self.auth_failed(&a, now);
        };
        if self
            .me
            .as_ref()
            .is_none_or(|me| verified_id(&a, me).is_err())
        {
            return self.auth_failed(&a, now);
        }
        self.auth.token = Some(token);
        self.auth.session = self.auth.session.wrapping_add(1);
        self.auth.session_at = now;
        self.auth.lanes = a.body.get("lanes").and_then(|v| v.as_bool());
        self.adopt(&a, signing, now);
    }

    pub fn refresh(&mut self) {
        let Ok(signing) = SigningKey::generate(&mut OsEntropy) else {
            return;
        };
        let body = json!({ "mqttSigningKey": STANDARD.encode(signing.public_key()) });
        self.auth.in_flight = true;
        self.request(
            Method::Post,
            "/auth/refresh",
            Some(body),
            true,
            Pending::AuthRefresh { signing },
        );
    }

    pub fn on_auth_refresh(&mut self, a: Answer, signing: SigningKey, now: i64) {
        if a.status == 401 {
            // The session lapsed: a full sign-in.
            self.auth.lapse();
            return self.ensure_signed_in(now);
        }
        self.adopt(&a, signing, now);
    }

    /// Takes the signing key the server registered and the server clock.
    fn adopt(&mut self, a: &Answer, signing: SigningKey, now: i64) {
        self.auth.in_flight = false;
        let Some(key_id) = a.str("mqttKeyId").map(str::to_owned) else {
            return self.auth_failed(a, now);
        };
        if let Some(server_time) = a.body.get("serverTime").and_then(|v| v.as_i64()) {
            self.auth.clock_offset_ms = server_time.saturating_mul(1000).saturating_sub(now);
        }
        let expires = a
            .body
            .get("mqttKeyExpiresAt")
            .and_then(|v| v.as_i64())
            .map_or(now.saturating_add(12 * 3600 * 1000), |s| {
                s.saturating_mul(1000)
                    .saturating_sub(self.auth.clock_offset_ms)
            });
        self.auth.signing = Some(signing);
        self.auth.key_id = Some(key_id);
        self.auth.key_expires_at = expires;
        self.on_signed_in(now);
    }

    fn auth_failed(&mut self, a: &Answer, now: i64) {
        self.auth.in_flight = false;
        self.emit(Effect::Connection(ConnState::Offline));
        self.fail(Action::SignIn, a);
        // A server that is unreachable, overloaded or restarting is tried
        // again on the reconnect backoff: a headless client (the bot, started
        // before the server listens) has nothing else to wake it. A refusal
        // waits for the user.
        if a.status == 0 || a.status == 429 || a.status >= 500 {
            self.retry_later(now);
        }
        // What waited for this sign-in has no session to go on.
        for (pending, replay) in std::mem::take(&mut self.auth.waiting) {
            let refused = Answer {
                status: 401,
                body: Value::Null,
            };
            self.ask = replay.ask;
            self.route(pending, refused, now);
        }
    }

    /// A request that carried a session came back 401. The server ends a
    /// session an hour after its last request, while the signing key, and
    /// with it the link, lives for twelve: a client that only chats holds a
    /// dead session and does not know it. So the session is given up, the
    /// client signs in again, and the request is sent once more under the
    /// new session. A refusal of a session just granted, or of a request
    /// already sent again, is the server's answer and goes to the handler.
    pub(crate) fn session_refused(
        &mut self,
        pending: Pending,
        replay: Replay,
        answer: Answer,
        now: i64,
    ) {
        let held = self.auth.token.is_some() && replay.session == self.auth.session;
        let young = now.saturating_sub(self.auth.session_at) < SESSION_RENEW_MIN_AGE_MS;
        if replay.again || (held && young) || !self.auth.can_wait() {
            return self.route(pending, answer, now);
        }
        if held {
            self.auth.lapse();
        }
        if self.auth.token.is_some() {
            // It rode an older session and a newer one is here already.
            return self.send_again(pending, replay);
        }
        self.auth.waiting.push((pending, replay));
        self.ensure_signed_in(now);
    }

    /// What follows a sign-in or refresh: the directory, the prekeys and
    /// the connection.
    pub fn on_signed_in(&mut self, now: i64) {
        for (pending, replay) in std::mem::take(&mut self.auth.waiting) {
            self.send_again(pending, replay);
        }
        // A file handed in while there was no session starts now.
        self.pump_uploads();
        self.sync_directory();
        self.ensure_prekeys(now);
        self.connect(now);
    }

    /// A fresh CONNECT password; `None` without a usable signing key.
    pub fn connect_password(&self, now: i64) -> Option<String> {
        let me = self.me.as_ref()?;
        let (key, key_id) = (self.auth.signing.as_ref()?, self.auth.key_id.as_ref()?);
        mqtt_proof::sign_connect(
            me,
            key_id,
            key,
            self.auth.server_now_sec(now),
            &mut OsEntropy,
        )
        .ok()
    }

    // ── Account actions ────────────────────────────────────────────────────

    pub fn set_username(&mut self, username: &str) {
        self.request(
            Method::Post,
            "/username",
            Some(json!({ "username": username })),
            true,
            Pending::Action(Action::SetUsername),
        );
    }

    pub fn register_push(&mut self, token: &PushToken) {
        let body = match (token, self.config.device) {
            (PushToken::Apns { token, sandbox }, device) => json!({
                "platform": if device == Device::Macos { "macos" } else { "ios" },
                "environment": if *sandbox { "sandbox" } else { "production" },
                "token": token,
            }),
            // The server's push bridge speaks APNs only until phase 4.
            (PushToken::Fcm { token }, _) => {
                json!({ "platform": "android", "environment": "production", "token": token })
            }
            (PushToken::UnifiedPush { endpoint }, _) => {
                json!({ "platform": "unifiedpush", "environment": "production", "token": endpoint })
            }
        };
        self.request(
            Method::Post,
            "/push/token",
            Some(body),
            true,
            Pending::Action(Action::RegisterPush),
        );
    }

    pub fn delete_account(&mut self) {
        self.request(
            Method::Post,
            "/account/delete",
            None,
            true,
            Pending::DeleteAccount,
        );
    }

    /// The server deleted the account: this profile's data goes too.
    pub(crate) fn on_account_deleted(&mut self, a: Answer) {
        if !a.ok() {
            return self.fail(Action::DeleteAccount, &a);
        }
        for key in self.store.list(String::new()) {
            self.store.delete(key);
        }
        self.forget_slots(None);
        self.unlocked = None;
        self.me = None;
        self.peers.clear();
        self.has_identity = false;
        self.auth = Auth::default();
        self.emit(Effect::AccountDeleted);
    }
}

/// The id in a verify answer, checked against our own.
pub(crate) fn verified_id(a: &Answer, me: &PeerId) -> Result<(), CoreError> {
    match a.str("id") {
        Some(id) if id == me.as_str() => Ok(()),
        _ => Err(CoreError::Protocol(
            "the server signed in another id".into(),
        )),
    }
}
