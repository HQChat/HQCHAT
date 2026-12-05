# Announcements to every account

The helper bot is friends with every account, on every app version, so it is
how the team tells everyone something: a planned outage, a required update, a
change in what the app does. An operator writes free text to @helper from
their own account. Nothing goes out without a preview and a confirmation.

## Become an operator

1. Find your account's id from its username:

   ```bash
   curl -s 'https://api.hqchat.app/users?username=<your username>'
   ```

2. Add it to `botOperators` in `infra/environments/<name>.json` (a list of
   ids), merge, and run Deploy. The ids reach the bot's unit as
   `BOT_OPERATORS` and nothing else.

An id names one identity. If the account is renewed (a new identity, as at the
HQC v5.1 cutover), its id changes: look it up again and update the list.

## Send one

In your chat with @helper:

| Send | What happens |
|---|---|
| `/announce <text>` | Drafts it. The bot answers with the text as everyone will read it and how many people get it. Case and line breaks are kept; 2,000 characters at most. |
| `/announce send` | Sends the draft, five a second, and tells you when it is done. |
| `/announce cancel` | Drops the draft. |
| `/announce` | Shows the draft. |

It goes to every friend of the bot except you, the accounts it blocked and the
ones that vanished. An account that cannot be reached right now (no session
yet) is reported as failed and the draft is kept: `/announce send` again
reaches only those, since the bot keeps who already has each text
(`/var/lib/hqcat-bot/announced-<digest>.json`, ids only). Changing one
character makes it a new announcement that everyone gets.

Anyone who is not an operator and sends `/announce` gets the bot's usual
answer, and nothing is sent.

## Writing one

- Say what changes, when (date and time with the time zone), and what the
  reader has to do. People read it in a chat, on a phone.
- It is end-to-end encrypted like any message, but it is a broadcast: write
  nothing you would not put on the website.
- Send a test first: with only your own id as operator, it still goes to
  everyone. Draft it, read the preview, then send.
