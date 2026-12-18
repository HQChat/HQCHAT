-- Protocol v3 (hqchat-3): an id is the digest of an identity record, the HQC
-- public key, the root of the identity's prekey schedule and the schedule's
-- epoch, and every medium-term prekey is published for its own weekly period
-- with the Merkle path that puts it under that root.
--
-- This migration changes the schema only. What happens to the accounts made
-- before it (keep their handles and friendships, or reset them) is decided
-- apart; their rows stay valid under the rule they were made with.
--
--   - users gains the record's root and epoch. A row with neither is a v2
--     id, sha256 of the lowercase hex key, as before; a row with both is a
--     v3 id, sha256("hqchat/v3/id" || key || root || epoch as 8 big-endian
--     bytes). The core computes the same digest (PeerId::of_record).
--   - prekeys_medium is keyed by (id, period) and keeps each key's path. Its
--     v2 rows go: a v2 medium-term key has no path, and no v3 client can use
--     one.

ALTER TABLE users
  ADD COLUMN prekey_root text CHECK (prekey_root ~ '^[0-9a-f]{64}$'),
  ADD COLUMN epoch bigint CHECK (epoch >= 0 AND epoch <= 9007199254740991 AND epoch % 604800 = 0);

-- 001 wrote the v2 rule on identity_pk; it reads id too, so Postgres named
-- it after the table.
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE users ADD CONSTRAINT users_record_check CHECK (
  CASE
    WHEN prekey_root IS NULL AND epoch IS NULL THEN
      encode(pk_digest(identity_pk), 'hex') = id
    WHEN prekey_root IS NOT NULL AND epoch IS NOT NULL THEN
      encode(sha256('hqchat/v3/id'::bytea || decode(identity_pk, 'hex') || decode(prekey_root, 'hex')
                    || int8send(epoch)), 'hex') = id
    ELSE false
  END
);

DROP TABLE prekeys_medium;
CREATE TABLE prekeys_medium (
  id         text NOT NULL,
  period     integer NOT NULL CHECK (period >= 0 AND period < 512),
  prekey     text NOT NULL,
  -- The nine sibling hashes from the leaf up, 64 hex characters each.
  path       text[] NOT NULL CHECK (cardinality(path) = 9),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, period)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON prekeys_medium TO ${APP_ROLE};
