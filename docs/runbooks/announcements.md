# Announcements

One announcement at a time, written by the team for everyone who uses the
app: a planned outage, a required update, a change in what the app does.

- **Read it:** `https://hqchat.app/announcement`, a page anyone can open.
- **The apps** read `https://hqchat.app/announcement.json` (below) and show
  each new announcement until it is dismissed. Builds from before the HQC v5.1
  app do not read it: they never show it.
- **Write it:** `https://hqchat.app/announcement/edit`, behind a password.

All three are served by the site Worker (`apps/site/src/announcement.js`,
routed from `index.js`); the text lives in the Workers KV namespace
`<environment>-announcements`.

## Set the password

The Worker holds only a PBKDF2 hash of it, never the password.

1. Make the hash. The script asks for the password twice and prints only the
   hash; use 16 characters or more, from a password manager:

   ```bash
   node apps/site/scripts/hash-password.mjs
   ```

2. Store the hash as the `ANNOUNCE_PASSWORD_HASH` secret of the GitHub
   Environment (`gh secret set ANNOUNCE_PASSWORD_HASH --env production`), and
   run Deploy. Terraform gives it to the Worker as a secret.

Without the secret the editor answers 503 and the page and feed still work. To
change the password, repeat both steps. The Cloudflare API token needs
*Workers KV Storage: Edit* for the namespace.

## Publish or clear

Open the editor, write plain text (no HTML; line breaks are kept; 2,000
characters at most), give the password, and press **publish**. **clear**
removes it. The page, the feed and the apps follow within about a minute (the
feed is cached for 60 s).

Five wrong passwords from one address lock that address out for 15 minutes.
The attempts are counted in the Worker's `Counters` Durable Object
(`apps/site/src/limits.js`), one by one even when they arrive together. If
the count cannot be reached, the editor answers 503 and checks no password.

## The feed (version 1)

```json
{ "version": 1, "announcement": { "id": "…", "text": "…", "publishedAt": "2026-12-05T18:00:00.000Z" } }
```

`announcement` is `null` when there is none. `id` changes with every publish,
even of the same text: the app shows an id once, until it is dismissed. A
reader must accept a `version` it knows and ignore the feed otherwise.

## Writing one

- Say what changes, when (date and time with the time zone), and what the
  reader has to do. It is read on a phone.
- It is public: anyone can open the page. Write nothing you would not put on
  the website.
