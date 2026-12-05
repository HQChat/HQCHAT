-- HQC v5.1 (native/hqc/HQC_UPSTREAM.txt) changes every key: no identity made
-- before it can sign in again, and no prekey or session made before it can be
-- used. Clients re-key as new accounts, so:
--
--   - the handles held by those identities are released, for their owners to
--     claim again from the new one;
--   - their prekeys, sessions, MQTT signing keys, open challenges, push tokens
--     and pending invites go, since nothing can use them.
--
-- The users, friendships, blocks and reports rows stay: they name ids that
-- cannot sign in any more, and moderation history keeps its meaning.

UPDATE users SET username = NULL WHERE username IS NOT NULL;

DELETE FROM prekeys_medium;
DELETE FROM prekeys_onetime;
DELETE FROM sessions;
DELETE FROM mqtt_session_keys;
DELETE FROM auth_challenges;
DELETE FROM push_tokens;
DELETE FROM invites;
