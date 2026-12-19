-- The media upload log. Every upload slot the server signs is recorded here:
-- which account asked, the blob id the server chose, the SHA-256 and size the
-- slot fixes. A report about a picture can then be checked against the account
-- that really uploaded it. The blob itself lives in R2, sealed under a secret
-- this server never sees, and goes when the receiver deletes it or after the
-- bucket's 14-day lifecycle rule.
--
-- The delete token is the receiver's capability to delete the blob: only its
-- SHA-256 is kept, so a copy of this table deletes nothing. A delete is
-- recorded (deleted_at) and the row stays for the report window, then lapses
-- with the same 90 days as a report (sweepExpired).
--
-- Rows outlive an account deletion on purpose: they are what makes abuse sent
-- just before deleting the account attributable.

CREATE TABLE media_uploads (
  blob_id     text PRIMARY KEY CHECK (blob_id ~ '^[0-9a-f]{64}$'),
  uploader_id text NOT NULL CHECK (uploader_id ~ '^[0-9a-f]{64}$'),
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size        bigint NOT NULL CHECK (size > 0),
  delete_hash bytea NOT NULL CHECK (length(delete_hash) = 32),
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  expires_at  timestamptz NOT NULL DEFAULT now() + interval '90 days'
);
CREATE INDEX media_uploads_uploader_idx ON media_uploads (uploader_id, created_at);
CREATE INDEX media_uploads_expires_idx ON media_uploads (expires_at);
