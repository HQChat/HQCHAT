-- Reports from a group. A report so far named the conversation two friends
-- share; members of a group share none, so a report now names either that
-- conversation or the group it happened in.
--
-- ended_group_members says who left a group, or was removed from it, for as
-- long as an ended friendship is kept (30 days): removing someone, or leaving,
-- must not make what happened there unreportable. A row is an id and a group
-- id, nothing else; it goes when it lapses and with the account, and leaving
-- the same group again starts its window again. It has no foreign key to
-- groups: a group its last member left is deleted, and stays reportable until
-- these rows lapse.

ALTER TABLE reports ALTER COLUMN conversation_id DROP NOT NULL;
ALTER TABLE reports
  ADD COLUMN group_id text CHECK (group_id IS NULL OR group_id ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT reports_one_place CHECK ((conversation_id IS NULL) <> (group_id IS NULL));

CREATE TABLE ended_group_members (
  group_id   text NOT NULL CHECK (group_id ~ '^[0-9a-f]{64}$'),
  user_id    text NOT NULL CHECK (user_id ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX ended_group_members_user_id_idx ON ended_group_members (user_id);
CREATE INDEX ended_group_members_expires_at_idx ON ended_group_members (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON ended_group_members TO ${APP_ROLE};
