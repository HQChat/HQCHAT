# Debugging: "my message didn't arrive"

The order to look in, and what each answer means. Commands run as root on the
app host unless they say otherwise.

## 0. Get the two client ids

Everything is keyed on client ids: the SHA-256 of the identity record
(public key, prekey root, epoch; [protocol v3](../architecture/e2ee-protocol.md#identity-record-and-prekeys-protocol-v3)),
64 hex characters. From a username:

```bash
curl -s "https://<domain>/users?username=<handle>" | jq -r .id
```

## 1. Is the stack healthy at all?

```bash
curl -s 127.0.0.1:8090/health | jq
```

`version` is the deployed commit. `broker: []` means EMQX, its authn hook, its
static ACL (file source loaded, `no_match = deny`, **wildcards off**) and the
database are all up. A non-empty list is your answer: fix that first.

**`emqx.wildcard_subscription`** in that list is a security incident, not a
message problem: with wildcards on, any client can subscribe to `cv/#` and read
every conversation's ciphertext and metadata. See
[emqx-acl.md](../architecture/emqx-acl.md).

## 2. Do both clients hold the conversation topic?

The conversation topic is `cv/{convo_id}`, a random id from the friendship row,
handed to both members by `GET /friends`:

```bash
psql "$(cat /etc/hqcat/secrets/database_url_direct)" \
  -c "SELECT convo_id, handshake_id FROM friendships
      WHERE (id_lo, id_hi) = (LEAST('$ID_A','$ID_B'), GREATEST('$ID_A','$ID_B'))"
```

No row means they are not friends, and there is no topic. The broker refuses a
publish or subscribe to any other topic per packet, without disconnecting.

## 3. Did the message reach the broker?

On the broker host:

```bash
journalctl -u podman-emqx -f
```

The EMQX dashboard listens on the WireGuard address only; tunnel to it through
the app host (`ssh -L 18083:<broker wg address>:18083 root@<app host>`), then
*Diagnose → Topic metrics* on the conversation topic.

- **Nothing published** → it never left the sender. Look at the app (§6).
- **Published, not delivered** → the recipient is not subscribed (§5).

## 4. Was the recipient woken?

```bash
hqcat-ops check-push <username>
```

It answers the three questions that all present as "my phone did not buzz":

1. **Is APNs configured?** An incomplete config (a key with no topic, say) is
   escalated to Sentry at boot and wakes nobody.
2. **Has the device registered?** No row in `push_tokens` means the OS never
   handed the app a token: permission denied, or a build without the
   `aps-environment` entitlement. The app re-registers on every sign-in.
3. **Did the server think they were reachable?** The push bridge wakes only
   members it believes are offline, and decides once, when the message is
   published. A device asleep but still marked online gets nothing for that
   message.

```bash
journalctl -u hqcat-server | grep 'could not wake'
```

Each line names the reason (`no-config`, `no-topic-ios`, `rejected`, …), once
per account per reason.

For (3): the app publishes a retained `offline` when it goes to the background
and holds an iOS background assertion until the frame reaches the socket. If
the announcement did not go out, only the Last-Will corrects it, once the
broker gives up on the keepalive (about 90 seconds).

## 5. Is it queued rather than lost?

QoS-1 messages for a disconnected client are held in its MQTT session, not in
the database, and replay when it reconnects with the same client id and
`clean-session = false`.

## 6. On the device

The protocol log (Settings → diagnostics) records connections, subscriptions,
handshakes and every received or dropped frame, with ids, sizes and reasons,
never content:

- **`subscribeRefused`** → the client asked for a topic the server never gave
  it; a directory sync re-asks with the current ones.
- **`dropped`** → the frame arrived and was refused; the reason, worded by
  the core (`Effect::Dropped`), says where (topic binding, decode, decrypt,
  an unproven first contact, a cap reached). Reasons name no conversation or
  handshake id, and ids in them are shortened.
- **Nothing received** → the app is not subscribed. Check that sign-in ran a
  directory sync and that the conversation topic is in its subscription set.

## 7. Sentry

Filter by `component` (`server`, `bot`, `noise-gw`). Every REST response
carries `x-request-id`; the same id is on the log line and the Sentry event.

`logger.error()` bills a Sentry event; `warn` and `info` only leave a
breadcrumb. Errors are throttled per fingerprint: the first goes through, then
at most one per `SENTRY_THROTTLE_MS` (default 10 minutes), tagged
`[+N identical suppressed]`. Fingerprints collapse ids, numbers and handles, so
the same failure for a thousand users is one fingerprint.

- `[+N identical suppressed]` is the number that matters, not the event count.
- The journal is never throttled: `journalctl -u hqcat-server -f`.

An expected, self-resolving condition is not an error: a peer without prekeys
yet, a reconnect that will succeed, a retried poll are `warn` or `debug`.

## 8. A photo or file is not sent

Text travels over the broker; a file goes to the media bucket first. The app
asks `POST /media/upload` for a slot, PUTs the sealed blob to the media domain
with the slot's signed URL, and only then sends the message that points at it.
On that domain `/up/*` is a Worker (`infra/workers/media-upload.mjs`) that
checks the server's signature and writes the bucket; every other path is the
bucket's own. The receiver reads the blob from the same domain and deletes it.

```bash
hqcat-ops check-media
```

It does the same with one small blob of random bytes, against the real
domain and bucket, and deletes it: a slot from the server's own signing code,
the PUT, the read back (whole and by range), then that the slot takes no
second write and no other bytes. Each line says the answer it got: the
Worker's one word, or R2's error code. Run it after any deployment that
touches media: the tests run the Worker against a stand-in bucket, never the
deployed route.

- **The upload is refused with `403 signature`** → the server and the Worker
  do not hold the same key. Both come from one Terraform resource
  (`random_bytes.media_upload_key`): the Worker's binding and the app host's
  bundle are from different applies; deploy again.
- **`403 expired`** → the app host's clock.
- **`400 refused`** → the bucket refused the write behind the Worker: its
  binding (`infra/terraform/media.tf`), or R2 itself.
- **`404`, `405` or an R2 error on the upload** → the request never reached
  the Worker: its route `<media domain>/up/*`.
- **The delete fails with `403 AccessDenied`** → the bucket's token, which the
  server's own deletes use: its permission or its resource.
- **The check passes and files still fail** → the slot request itself. Look
  for `POST /media/upload` in the Cloudflare logs: `401` is a session the app
  did not renew, `429` the daily quota, `503` media off on this deployment.

A refused upload never reaches R2: an empty bucket with no write in R2's own
analytics means refused uploads, not no uploads. The Worker's requests and
their statuses are in its own metrics in the Cloudflare dashboard.

## 9. A client in hide mode

A client in hide mode has no connection to the gateway's address: it makes
`POST` requests to the carrier's path on the API host, and the gateway opens
its broker connection for it. Steps 2 to 5 hold as they are; the client id
is the same.

- **The app says there is no private connection.** The server offers no
  carrier, or the carrier does not answer. Hide mode does not fall back.

  ```bash
  curl -s https://<api host>/auth/transport | jq .hide
  ```

  `null` means the server passes no description on: `HIDE_ENABLED` is not
  set, the environment names no `hidePath`, or the gateway's `/keys` page
  did not describe a carrier. A description with no `files` is a gateway
  that was given no media domain: text works, photos fail.
- **On the broker host**, the gateway's private page counts the carrier:

  ```bash
  curl -s http://<wireguard address>:<health port>/health | jq .hide
  ```

  `sessions` is clients in hide mode now, `refused` counts requests turned
  away by reason, `filesBytes` is what files' pieces take in memory. The
  gateway's start-up line says whether files are carried, and by which
  origin.
- **Every refusal looks like an unknown path** (a 404 with the API's body),
  on purpose. The reason is in `refused` and in the gateway's debug log,
  never in the answer.
- **A message arrives late.** That is the mode: what the app writes on its
  own rides the next request, and an app nobody is touching fetches every 8
  to 25 s. A minute is within the rule; several minutes is not.
- **A photo is not sent or not fetched.** In hide mode the gateway makes the
  `PUT` and the `GET` at the media domain. Check step 8 first, from the
  broker host as well: it must reach the media domain on port 443. A status
  the upload host gave reaches the app as it is; `0` means the gateway got
  no answer, was asked for something outside the media domain, or holds too
  much already.

## Quick table

| What you see | Where to look |
|---|---|
| Publishes refused | the clients do not hold the friendship's topic (§2) |
| Delivered to some devices only | per-device subscription or session (§3, §5) |
| Delivered late, in a burst, after opening the app | working as designed: session replay (§5) |
| No push while backgrounded, ever | APNs unconfigured: `check-push` (§4) |
| No push while backgrounded, sometimes | presence stuck online (§4) |
| Arrives but shows nothing | a dropped frame (§6) |
| Text arrives, photos stay "not sent" | the media bucket or the slot: `check-media` (§8) |
