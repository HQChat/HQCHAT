-- 012 created media_uploads without the server's grant. Where the migrations
-- run as the database's admin and the server as its own role (production), the
-- server could not record an upload, find one for a report or delete lapsed
-- rows: every statement on the table was refused. Where both are one user
-- (tests, a local run) this grants what the owner already has.

GRANT SELECT, INSERT, UPDATE, DELETE ON media_uploads TO ${APP_ROLE};
