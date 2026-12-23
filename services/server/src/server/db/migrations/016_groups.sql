-- Group rosters, for routing only. A group message is sealed once per member
-- on the pairwise ratchet, and a client believes a new member only when the
-- admin's sealed message names them: these rows say whom the broker and the
-- prekey routes should let reach whom, and order the admin's changes.
--
-- The server holds ids and nothing else about a group. Its name travels end
-- to end in the admin's roster message, so there is no column for it.
--
-- groups.version counts changes to who is in the group or who is its admin.
-- admin_id is null once the admin's account was deleted or banned: the group
-- stays for its members, and nobody can change it but by leaving.
--
-- group_members.mailbox_id names the member's MQTT topic for this group
-- (gm/{mailbox_id}), given to the group's members only. Every remaining
-- member's id is replaced when anyone leaves, because whoever left knows them.
--
-- The ids are 32 random bytes from the server (db/groups.ts), not a column
-- default: the uuid expression friendships use has six fixed bits per half.

CREATE TABLE groups (
  id         text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  admin_id   text CHECK (admin_id ~ '^[0-9a-f]{64}$'),
  version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX groups_admin_id_idx ON groups (admin_id);

CREATE TABLE group_members (
  group_id   text NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  user_id    text NOT NULL CHECK (user_id ~ '^[0-9a-f]{64}$'),
  mailbox_id text NOT NULL UNIQUE CHECK (mailbox_id ~ '^[0-9a-f]{64}$'),
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user_id_idx ON group_members (user_id);

-- An invitation the invitee has not answered. It counts towards the group's
-- size, and from_id is always the group's admin: a handover withdraws the
-- invitations the former admin sent.
CREATE TABLE group_invites (
  group_id   text NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  to_id      text NOT NULL CHECK (to_id ~ '^[0-9a-f]{64}$'),
  from_id    text NOT NULL CHECK (from_id ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, to_id)
);
CREATE INDEX group_invites_to_id_idx ON group_invites (to_id);
CREATE INDEX group_invites_from_id_idx ON group_invites (from_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON groups, group_members, group_invites TO ${APP_ROLE};
