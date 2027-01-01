-- The account the helper bot signs in as. BOT_ID names the bot's id, and the
-- id changes with the bot's key; the server had no record of the account it
-- named before, so the earlier bot's account stayed after such a change: it
-- kept the bot's handle, and everyone kept a contact that never answers.
--
-- One row: the account BOT_ID named the last time the bot signed in, or the
-- server started with the bot's account there. When BOT_ID names another
-- account, the one recorded here is deleted as an account deletion does
-- (users.recordBot) and the new one is recorded.

CREATE TABLE bot_account (
  single boolean PRIMARY KEY DEFAULT true CHECK (single),
  id     text NOT NULL CHECK (id ~ '^[0-9a-f]{64}$')
);

GRANT SELECT, INSERT, UPDATE, DELETE ON bot_account TO ${APP_ROLE};
