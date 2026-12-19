-- The accounts made before protocol v3 keep their handles and friendships.
-- A v2 id is sha256 of the lowercase hex key; the same key's v3 id is the
-- digest of its identity record. At that key's first v3 sign-in, one
-- transaction moves the account from the old id to the new one
-- (users.moveAccount), and the new row keeps the old id here:
--
--   - a friend's client reads it in /friends ("was"), keeps the old contact
--     and its history read-only, and starts the new one beside it;
--   - a report on a conversation from before the move may still name it.
--
-- Only a v3 row has one, and only the id its own key had under the v2 rule.

ALTER TABLE users ADD COLUMN legacy_id text UNIQUE;
ALTER TABLE users ADD CONSTRAINT users_legacy_id_check CHECK (
  legacy_id IS NULL
  OR (prekey_root IS NOT NULL AND legacy_id = encode(pk_digest(identity_pk), 'hex'))
);
