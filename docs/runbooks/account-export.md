# Account export

Everything the server holds for one account, in one command. On the app host:

```
hqcat-ops account <username|id>            # text, to read
hqcat-ops account <username|id> --json     # the same, to attach
```

Two uses: answering a lawful request from an authority, and answering an
account holder who asks for a copy of their data. It reads and never writes.
It exits 1 when nothing names the account and 2 without an argument.

## What it prints

| Section | From |
|---|---|
| The account: username, id, public key, prekey root, creation time | `users` |
| A ban, and banned accounts that held this username before | `banned_ids` |
| Devices registered for notifications, with the push token | `push_tokens` |
| Sign-in sessions and broker session keys, as times only | `sessions`, `mqtt_session_keys` |
| Sign-ins in progress and rate-limit counters (minutes) | `auth_challenges`, `rate_counters` |
| Contacts, ended contacts, invitations, blocks in both directions | `friendships`, `ended_friendships`, `invites`, `blocks` |
| Groups, former groups, group invitations | `groups`, `group_members`, `ended_group_members`, `group_invites` |
| Encrypted files uploaded: size and times | `media_uploads` |
| Reports it filed and reports about it: category, time, decision | `reports` |
| Counts of prekeys, and whether it signed in today | `prekeys_medium`, `prekeys_onetime`, `active_today` |

It ends by stating what the server does not hold for any account: message and
file content, private keys, an email address or phone number, and network
addresses.

## What it leaves out, and where that is

- **What a reporter wrote.** A report's note, excerpt and attached file are
  somebody's words about somebody else. Read them with `hqcat-ops reports`
  ([moderation](moderation.md)), and hand them over only when the request asks
  for them.
- **Network addresses.** The database records none. A sign-in in progress
  carries a short digest of the caller's address for a few minutes, which the
  export prints. The hosts' own journals show raw addresses for as long as
  journald keeps them ([logs](logs.md)): `journalctl --since <day> | grep <id>`
  on the app host and on the broker host.
- **Presence.** Whether the account is online right now is in the broker, not
  the database.

## A username can change hands

A banned account's username is released, and anyone may take it. A request
that names a username at a past date may mean the account that held it then.
The export says so under "earlier holders of this username"; run it again with
that id.

## A table added to the schema

`collect` in `services/server/scripts/account.ts` reads every table that names
an account. A test fails when the schema has a table that is neither read
there nor listed in `TABLES_WITHOUT_ACCOUNT_ROWS` with its reason, so the
sentence "nothing else is held" stays true.
