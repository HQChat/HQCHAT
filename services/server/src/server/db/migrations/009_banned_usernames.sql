-- A ban deletes the account, and with it the username: the admin dashboard
-- (src/admin) lists bans by the name the operator banned, so banned_ids keeps
-- the username the account had at that moment. It does not reserve the name.
-- NULL for bans recorded before this column, and for accounts that never chose one.

ALTER TABLE banned_ids ADD COLUMN username citext;
