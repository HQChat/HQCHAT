# Authentication

How a client goes from holding a private key to a live MQTT session. There is
no password: an identity is an HQC-256 key pair generated on the device, and
signing in means proving it can decapsulate a ciphertext addressed to its
public key.

## Identity

- **Key pair:** HQC-256 (public key 7,237 bytes), generated on the device from a
  32-byte random seed that is never stored. The secret key, the ratchet
  sessions and the prekey secrets are sealed by the core under the profile's
  hardware key and state secret ([at rest](e2ee-protocol.md#at-rest-on-the-device)),
  so opening them needs the profile's protection tier: inbound frames wait, as
  ciphertext, for the unlock.
- **Prekey schedule:** 512 weekly medium-term prekeys, committed to by the
  root of a hash tree, created with the key pair
  ([prekeys](e2ee-protocol.md#identity-record-and-prekeys-protocol-v3)).
- **Client id (protocol v3):** `id = SHA-256("hqchat/v3/id" ‖ pk ‖ prekeyRoot
  ‖ u64 epoch)`, as 64 hex characters; the three fields are the identity
  record. Every topic, route and graph row names a client by its id. An id
  commits to its key and its whole prekey schedule (anyone can check a record
  against it) and proves nothing on its own (anyone holding the record can
  compute it).
- **Handle:** the username, 3–32 characters of `[A-Za-z0-9_]`, unique
  case-insensitively, with reserved names refused. Claimed after the first
  sign-in with `POST /username`. It is required: until an account holds one,
  `POST /friends/invite` and `POST /friends/accept` answer 403
  `USERNAME_REQUIRED`, and the apps ask for one before showing anything else.

## Sign-in

```mermaid
sequenceDiagram
    participant C as Client
    participant S as hqcat-server
    participant DB as Postgres
    C->>S: POST /auth/init { pk, prekeyRoot, epoch, origin, kem, proto }
    S->>S: origin allowed? rate limits (20/min per IP, 6/min per key and IP)
    S->>S: (ct, ss) = HQC.Encaps(pk); proof = signInProof(ss, origin, pk, ct)
    S->>DB: keep proof (never ss), 60 s, 4 open per key and source
    S-->>C: { ct, challenge }
    C->>C: ss = HQC.Decaps(sk, ct)  (needs the key's tier)
    C->>C: new Ed25519 key pair for MQTT
    C->>S: POST /auth/verify { pk, prekeyRoot, epoch, solution: signInProof(ss, origin, pk, ct), mqttSigningKey, challenge }
    S->>DB: match the challenge in constant time, spend only it
    S->>DB: id = digest of the record; ensure user, befriend the bot, mint bearer, register signing key
    S-->>C: { id, pk, username, sessionToken, serverTime, mqttKeyId, mqttKeyExpiresAt }
```

- The proof (v2, `core/hqchat-protocol/src/auth_proof.rs`) is
  `HKDF-SHA256(ss, salt "hqchat/v2/sign-in", info "hqchat/v2/sign-in" ‖
  len‖origin ‖ SHA-256(pk) ‖ SHA-256(ct))`. Binding the origin the client
  signed in at means a server that relays a client's sign-in to another
  cannot use the answer there; the server accepts only origins in
  `AUTH_ORIGINS` (or, unset, its own).
- The server keeps only the expected proof, never `ss` (the core drops it
  before the call returns), so `/auth/init` is not a decryption oracle.
- Challenges are kept per key and source address, and a wrong proof spends
  nothing: a stranger who knows a public key cannot keep its owner from
  signing in.
- Five failed proofs against one key within 15 minutes, or 60 inits for one
  key in a minute from all addresses together, raise an alert; there is no
  lockout, which would let anyone lock anyone out.
- A banned key is refused here (`403 BANNED`).
- `kem` names the HQC revision the client computes (`hqc::REVISION`,
  `"hqc-5.1"`). Revisions do not interoperate, so any other value, or none
  (every build before v5.1), gets `426 UPGRADE_REQUIRED` before any counter
  or challenge is touched, and the app asks for an update.
- `proto` names the protocol revision (`PROTOCOL_REVISION`, `"hqchat-3"`)
  and is checked the same way: a v2 build, which sends none, gets `426`.
- The server computes the id from the record and refuses a record that is
  not one (wrong sizes, an `epoch` off a week boundary). The proof binds the
  key; a different root or epoch is simply a different id, which only the
  key's holder can sign in as.

### Accounts from protocol v2

A v2 id is sha256 of the hex key; v3 names the same key by its record, so
every account made before v3 has a new id. The account moves to it, with
its handle and friendships:

- On the device, the first unlock on a v3 build keeps the HQC key, builds a
  prekey schedule (seconds, once) and takes the id its record names. What
  only the v2 id could use goes: sessions, one-time prekeys, the outbox, and
  verification marks.
- On the server, the key's first v3 sign-in moves the account in one
  transaction (`users.ensureUser`, `011_v3_moves.sql`): handle, creation
  date, friendships, invites, blocks, reports and ended friendships go to the
  new id, the rest of the v2 id's rows are deleted, and its friends are
  nudged. A moved friendship gets new topic ids; the old conversation stays
  reportable as an ended friendship, under either id.
- The new row keeps the v2 id (`users.legacy_id`), and `/friends` lists it
  as `was`. A friend's client keeps the old contact and its history
  read-only beside the new one, as for a reset, with or without a handle.
- A ban recorded against the v2 id follows the key: sign-in checks both.
- `BOT_ID` may name the bot's v2 id until it is updated: the server follows
  the move. The bot's v3 id is what `npm run bot -- --print-id` prints.
- `BOT_ID` may also name the bot's next id before the bot has signed in
  under it: until then new accounts get no bot, and get it at their next
  sign-in. The move does not depend on what the database already holds
  about the two ids: a row naming both is dropped (a report keeps all but
  its reporter), and where both have the same friendship, invite or block,
  the new id's row stays.
- With a new key the bot is a new account, and there is nothing to move.
  The server keeps which account the bot signed in as (`bot_account`,
  `020_bot_account.sql`). When `BOT_ID` names another account, at the bot's
  sign-in or at start, the one recorded is deleted as an account deletion
  does: its handle is free for the bot, and its friends no longer list it;
  each gets the new bot at their next sign-in. An earlier account with a
  handle that is not a reserved one is left, so a `BOT_ID` set to somebody's
  id by mistake does not cost them their account.

### Identities from before HQC v5.1

HQC v5.1 changed every key, and with it every id: no pre-v5.1 identity can
sign in again. The server's migration `007_hqc_5_1.sql` frees their handles
and deletes their prekeys, sessions and push tokens. On the device, the core
refuses such a profile at the unlock (`LegacyIdentity`, for a secret key of
the pre-v5.1 size); once the user agrees,
`rekey_legacy` gives it a fresh identity under the same data key, so the
history stays, read-only, with every friend shown as vanished. The app then
claims the handle again. A profile still in the 3.1.1 store gets a new
identity and its old data is deleted. The bot and the sims rebuild their
profiles from their seeds (`openBot`, `hqc-revision`), so their ids are the
ones `BOT_ID` and `SIM_SEEDS` derive.
- Client addresses for these limits come from the header `TRUSTED_PROXY`
  names (`cf-connecting-ip` behind Cloudflare); no header is believed
  otherwise.
- The first successful sign-in creates the account and befriends it to the
  deployment's bot.

## Sessions

| Credential | Form | Lifetime | Stored server-side as |
|---|---|---|---|
| REST bearer | 32 random bytes, hex | 1 hour idle (sliding), 30 days absolute | `sha256(token)` |
| MQTT signing key | Ed25519, private half in memory only | 12 hours; the two newest per client are kept | the public key and a 16-byte key id |

`POST /auth/refresh` (bearer) registers a new signing key without a new KEM
challenge, so it costs no biometric prompt. The client refreshes when less than
two minutes remain. A 401 on the bearer means a full sign-in, on any request
that carried it, not only the refresh: a client that only chats makes no REST
request for hours, so its bearer lapses while its signing key and its link
live on, and it learns of that from the first request it does make (an upload
slot, a friend request). The core then gives the session up, signs in again
and sends that request once more under the new bearer; a request made while
the sign-in is under way waits for it. A 401 within a minute of the sign-in,
or to a request already sent again, is the server's answer and reaches the
caller. `POST
/auth/logout` (bearer) ends that session, or with `everywhere: true` every
session and signing key of the account, and disconnects it. No response that
carries a token is cached (`cache-control: no-store`).

## MQTT CONNECT

The CONNECT carries `username = clientid = id` and a password that is a fresh
proof each time:

```
signed   = "hqchat-mqtt-connect/1" 0x00 clientid 0x00 keyId 0x00 ts 0x00 nonce(16 bytes)
password = v1.<keyId: 32 hex>.<ts: unix seconds>.<nonce: base64url>.<Ed25519 signature: base64url>
```

EMQX posts it to `/mqtt/authn`, which checks, in order: the exact shape, that
`clientid` equals the username, the timestamp within ±60 s of the server clock
(the client offsets its clock by `serverTime`), a live signing key with that
id, the signature, and finally the nonce, which is spent only once everything
else passed and is remembered for 120 s. The answer carries `expire_at`, the
signing key's expiry, after which EMQX disconnects the client.

The push bridge connects on a separate internal listener, bound to WireGuard,
as `svc-internal` with a secret generated at process start; that listener's
hook is `/mqtt/authn/internal`.

## Transport discovery

`GET /auth/transport` returns the hqn/1 gateway (host, addresses, port, its
static public keys and the path of its WebSocket) when the deployment runs
one. The app tries hqn/1 first, at the addresses given, then hqn/1 inside the
gateway's WebSocket (`wss://<domain>/hqn`), and uses MQTT over the broker's
WebSocket (`wss://<domain>/mqtt`) only when the server offers neither. See
[transport.md](transport.md).

## Signing out and deleting

Account deletion (`POST /account/delete`) removes the user, its graph rows,
prekeys, push token, sessions and signing keys, revokes the presented bearer
and disconnects the MQTT client. Reports filed against the account, blocks
other people placed on it and a ban are kept, so deleting and signing back in
with the same key walks around none of them.
On the device, deletion then removes that profile alone, with its keys and
rows; other profiles are kept. Wiping every profile is a separate, local-only
reset ([reset-local-data.md](../runbooks/reset-local-data.md)).
