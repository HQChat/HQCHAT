# End-to-end encryption protocol

What two clients speak to each other. Every client and the server run one
implementation, the Rust core (`core/hqchat-protocol`, driven by
`core/hqchat-engine`); the TypeScript reference in
`services/server/test/reference/protocol/` is kept, for tests only, as an
independent second implementation. Each piece below is pinned byte for byte
between them by a vector file in `services/server/test/helpers/`, and the
differential fuzzers compare the two on random input.

## Primitives

| Use | Primitive |
|---|---|
| Every key agreement | HQC-256 KEM (IND-CCA2, implicit rejection): public key 7,237 B, ciphertext 14,421 B, shared secret 32 B |
| Message encryption | AES-256-GCM, 12-byte IV, 16-byte tag, the frame header as AAD |
| Key derivation | HKDF-SHA256, salt `"salt"`, a distinct `info` per use |
| Fingerprints, ids | SHA-256 |
| At rest on the device | AES-256-GCM under keys the core holds; the root of them sealed with P-256 ECDH to a hardware key (the Secure Enclave on Apple) joined with a 256-bit state secret ([below](#at-rest-on-the-device)) |

HQC is built from a pinned upstream commit (`native/hqc/HQC_UPSTREAM.txt`) and
checked against committed known-answer digests.

## Identity record and prekeys (protocol v3)

HQC cannot sign, so nothing can vouch for a prekey after the fact. Protocol v3
commits to every medium-term prekey up front instead, in the id itself:

```
record = identityPk (7,237 B) ‖ prekeyRoot (32 B) ‖ u64 epoch      big-endian
id     = SHA-256("hqchat/v3/id" ‖ record)
```

`prekeyRoot` is the root of a Merkle tree over 512 medium-term prekeys, one per
week (`core/hqchat-protocol/src/prekey_schedule.rs`):

```
c_0     = 32 random bytes, never derived from the identity key
k_i     = HKDF(c_i, "hqchat/v3/prekey/key")      (mtPk_i, mtSk_i) = HQC key pair from seed k_i
c_(i+1) = HKDF(c_i, "hqchat/v3/prekey/next")
leaf_i  = SHA-256("hqchat/v3/prekey/leaf" ‖ u32(i) ‖ mtPk_i)
node    = SHA-256("hqchat/v3/prekey/node" ‖ left ‖ right)          depth 9
```

`epoch` is when period 0 starts: the creation time rounded down to a multiple
of 604,800 s (a week, counted from the Unix epoch). Period `i` runs from
`epoch + i·604800` for one week, so the schedule covers 512 weeks, about ten
years. Building it is 512 HQC key generations, about 3 s on one core, spread
over worker threads when the identity is created.

The device keeps only the chain state of the current period, and the previous
period's during its grace (one day, 86,400 s, after that period ends). Every
earlier state is wiped. The chain only moves forward, so a device that holds
`c_j` cannot recompute any earlier prekey secret: that is what forward secrecy
for a first message rests on.

Each profile publishes, through `POST /prekeys`:

- its **medium-term prekeys** for the current period and the next three
  (`PREKEY_PUBLISH_AHEAD` = 4), each as `{ index, prekey, path }`, where `path`
  is the 9 sibling hashes to the root. The server checks each against the
  `prekeyRoot` of the record it holds (`400 INVALID_PREKEY_PROOF`), and keeps
  the previous period too, for initiators whose clock is a little behind;
- a pool of **one-time prekeys**, topped up to 8 whenever fewer than 4 remain.

`POST /prekeys/claim { peer }` (friends only) returns the medium-term prekey
of the server's current period with its index and path and, while the pool
lasts, one one-time prekey with its id, which the claim consumes.
`GET /peer/{id}/key` returns the record. The initiator checks, in this order:

| Rule | Check | On failure |
|---|---|---|
| V1 | the record hashes to the id asked for | the frame is dropped and the outbox fails |
| V6 | a record once pinned is never replaced: one per id | the pinned one is kept |
| V2 | the medium-term prekey sits at its index's leaf under the pinned `prekeyRoot` | the outbox fails |
| V3 | its period is live on this device's clock: from its start to the next period's, widened by one hour (`PREKEY_SKEW_SECONDS`) both ways | the outbox fails and the app is told the clock is the likely fault (`ClockSkew`) |

So the server can no longer substitute a medium-term prekey: the only key with
a valid path at a period is the one the id committed to. It can still
withhold the one-time prekey without anyone noticing. The session's forward
secrecy until the first step then rests on the medium-term prekey alone, whose
secret is wiped a day after its week ends.

## Starting a session (`init`)

The initiator, holding the peer's pinned record and a claimed bundle that
passed V2 and V3:

```
(ctId, ssId) = Encaps(identityPk)        authenticates the responder
(ctMt, ssMt) = Encaps(mtPk_mtIndex)      forward secrecy
(ctOt, ssOt) = Encaps(oneTimePk)         forward secrecy, when a one-time key was claimed
ikm   = ssId ‖ ssMt [‖ ssOt]
root  = HKDF(ikm, "hqchat/v2/init/root")
chain = HKDF(ikm, "hqchat/v2/init/chain")    the initiator's first sending chain
(rkPub, rkSec) = new HQC key pair             the initiator's first ratchet key
```

Every message the initiator sends carries the init fields (its own record,
`ctId`, `ctMt`, `mtIndex`, `ctOt`, `otId` and `rk`) until it first hears back, so a
burst sent while the peer is offline is all typed `init`, and any one of them
can open the session.

The responder first checks that it can still open `mtIndex` (V5): the current
period, the previous one within its grace, or the next one when it starts
within the hour (the skew), and never a period further ahead. That is
arithmetic only, so it runs before any challenge is sent or key derived; any
other init is dropped. An initiator gives up on an init still unanswered an
hour before the responder's grace ends, and rebuilds it on a current prekey.
The responder then decapsulates the three ciphertexts (refusing an `otId` whose
secret is already consumed), deriving the medium-term secret from its chain
state on the spot, derives the same root and opens the first
message. A one-time secret is deleted only after the payload authenticates. An
`init` from a peer we already have a session with never replaces it: its
payload is opened as an ordinary message, or, when both sides started at once,
the lower client id keeps its own session and the other yields and re-sends.

## Proving the initiator (handshake)

An `init` is built only from the responder's public keys, so it proves nothing
about who sent it. Before opening an `init`, the responder challenges on the
friendship's `hs/` topic, and the proof is bound to that one `init`:

```
transcript = SHA-256("hqchat/handshake/v3/init" ‖ sender ‖ to
                     ‖ lp(rk) ‖ lp(ctId) ‖ lp(ctMt) ‖ u32(mtIndex)
                     ‖ lp(ctOt or empty) ‖ u32(otId or 0xffffffff))
challenge:  (ct, ss) = Encaps(initiator's identity key), nonce = 32 random bytes
proof    =  HKDF-SHA256(ss, "salt", "hqchat/handshake/v3" ‖ nonce ‖ challengerId ‖ proverId ‖ transcript, 32)
```

`lp` is a `u32` big-endian length followed by the bytes. The ids are v3 ids,
so the proof also covers both records. The transcript is never sent: the responder computes it from the `init` it holds, the initiator
from the `init` it sent (its `pendingInit`). The initiator answers only while it
has a handshake pending, and only with a proof for its own `init`.

The responder keeps one challenge per distinct transcript, for 60 seconds,
holds the frames of that `init` (a burst shares one transcript), and opens
them only when the proof for that transcript matches. The bounds make forged
inits cheap to absorb: at most 4 open challenges per claimed sender, 8 held
frames per transcript and 2 MiB of held frames in all. A proven transcript is
remembered while the engine runs; every other `init`, including a new one
from the same contact, is challenged again.

Version 1 bound only the nonce and the two ids. A forged `init` naming a
contact (anyone who can publish to the inbox and claim the prekeys: a friend,
or the server) was then released by the contact's proof for its own, genuine
`init`. Version 2 bound the transcript without the prekey period. Version 3
adds `mtIndex`, so the period is authenticated with the rest of the init, and
its frames are the only ones accepted.

Handshake frame (`HQCH`, version 3, fixed offsets, big-endian):

| Offset | Field | Size |
|---|---|---|
| 0 | magic `HQCH` | 4 |
| 4 | version | 1 |
| 5 | kind (0 challenge, 1 proof) | 1 |
| 6 | from (raw client id) | 32 |
| 38 | to (raw client id) | 32 |
| 70 | nonce | 32 |
| 102 | challenge: `u32 len` + HQC ciphertext; proof: 32 bytes | |

## The double ratchet

A KEM double ratchet: since a KEM cannot be "combined" like Diffie-Hellman, a
step carries the sender's new ratchet public key and a ciphertext encapsulated
to the key the peer last advertised.

```
step (sender):    (kemCt, ss) = Encaps(peerRkPub);  new (rkPub, rkSec)
                  root', ck = HKDF(root ‖ ss, "hqchat/v2/root"), HKDF(root ‖ ss, "hqchat/v2/chain")
step (receiver):  ss = Decaps(rkSec, kemCt), same derivation, adopt peerRkPub = rk
message key:      mk  = HKDF(ck, "hqchat/v2/msg")
next chain key:   ck' = HKDF(ck, "hqchat/v2/ck")
chain id:         cid = first 16 bytes of SHA-256(rkPub), as hex
```

- **When to step:** the two sides take turns. A side may step only once a
  step from the peer has arrived since its own last step (the first sending
  chain is the exception: the peer has no key of ours to step against yet).
  Two steps that cross would each derive the next root from the same one and
  fork the session for good, as Signal's ratchet also avoids. On its turn, a
  sending chain steps once it has been used and has carried 32 messages or
  lived 15 minutes; these bounds are the post-compromise window, and a one-way
  run steps once per turn. "Rotate keys" lifts the bounds, never the turn.
  Sessions imported from the Swift app kept no turn: the lower id has it.
- **Out of order:** keys skipped on the way to a later message are cached by
  chain and index, at most 2,000 across all chains, oldest evicted, and
  dropped once their chain is 8 steps from the peer behind: a message that
  late is lost rather than kept openable. The keys a step leaves behind on
  the old chain (up to `pn`) are walked only after it authenticates.
- **Lost frames:** a step's `rk` and `kemCt` ride on more than the first
  frame of its chain: on frames 0 and 1, then on every eighth (8, 16, …),
  until the peer shows the step arrived: a step of its own against the new
  key, or a receipt for any message sealed on the new chain. A receiver may
  enter a chain at any of those frames, caching the keys before it. So a
  frame the broker loses costs that message only, never the conversation: a
  step carried by one frame alone, once lost, would leave the sender unable
  to step again and the receiver unable to open the chain. It does not ride
  every frame because a step is about 21.7 kB, and a peer who is away would
  be sent it with each message.
- **Frames ahead of their step:** a frame without the step that names a
  chain the receiver has not entered (the carriers before it were lost, or
  it overtook them) can be neither opened nor refused. The receiver keeps
  it, in memory, at most 16 frames and 256 KiB per contact (the oldest give
  way) and 4 MiB in all, and opens it when a carrier lets the chain in: at
  most seven frames ever sit between two carriers. It keeps the place in
  the history it arrived at.
- **Replays and forged steps:** a cached key is consumed only if its payload
  authenticates; a chain already left is never re-entered (the last 64 chain
  ids are remembered); everything a step would change is computed first and
  committed only after the payload authenticates. HQC's implicit rejection
  means a forged step decapsulates to a random secret, so the AEAD tag is the
  only authenticator, and nothing is written before it passes.

## The frame

Every conversation message is one binary frame. The header runs from byte 0
to the start of the payload length, and that whole span is the AAD, so a
receiver authenticates exactly the bytes it received.

| Offset | Field | Size |
|---|---|---|
| 0 | magic `HQCE` | 4 |
| 4 | version (4) | 1 |
| 5 | kind (0 msg, 1 init, 2 receipt) | 1 |
| 6 | flags: bit0 `rk`, bit1 `kemCt`, bit2 one-time, bit3 padded payload (ISO/IEC 7816-4, 256-byte classes) | 1 |
| 7 | sender (raw client id) | 32 |
| 39 | to (raw client id) | 32 |
| 71 | cid (raw) | 16 |
| 87 | n | u32 |
| 91 | pn (length of the previous sending chain) | u32 |
| 95 | msgId length (1..128) | u8 |
| 96 | msgId, UTF-8 | |
| | `rk` | `u32 len` + bytes, when flagged |
| | `kemCt` | `u32 len` + bytes, when flagged |
| | init only: sender public key | `u32 len` + bytes |
| | init only: sender `prekeyRoot` | 32 |
| | init only: sender `epoch` | u64 |
| | init only: `ctId`, `ctMt` | 2 × (`u32 len` + bytes) |
| | init only: `mtIndex` | u32 |
| | one-time: `ctOt` + `otId` | `u32 len` + bytes, `u32` |
| | payload `[IV 12][tag 16][ciphertext]` | `u32 len` + bytes |

A `receipt` is laid out exactly as a `msg`: it is sealed with the next message
key like any message, its payload is the empty string, and its `msgId` names
the message it acknowledges. A client sends one for every message it opens
(an `init`'s included), never for a receipt, and only inside a session the
peer has answered, so a receipt never opens one.

Rules both decoders enforce: unknown kinds and flags, a `msg` or `receipt` with `rk` but no `kemCt`
(or the reverse), an `init` without `rk` or with `kemCt`, empty or
over-1-MiB fields, invalid UTF-8, trailing bytes, a malformed id, and an
`init` whose sender record (key, `prekeyRoot`, `epoch`) does not hash to
`sender`, whose `epoch` is off a period boundary, or whose `mtIndex` is past
the schedule (512 or more) are all refused. Version 3 frames carried only the
sender key and no period; they are refused like any unknown version.

Approximate sizes: a plain message is about 130 bytes plus its text; a
stepping message, and each later carrier of the step until it is confirmed
(frame 1, then every eighth), adds about 21.7 kB;
an `init` with a one-time prekey is about 58 kB.

## Groups

A group has no key. Each message is sealed once per member, on the session the
sender already shares with that member, so a group inherits what a pair has:
forward secrecy, post-compromise security, and the same proofs. HQC cannot
sign, and the designs that share one key among a group (sender keys, MLS) need
a signature to stop one member writing as another. Sealing per pair needs none.

### The group body

What is sealed is a typed body. A client from before groups keeps it unread, so
its ratchet still advances.

```
group      = 0xFF ‖ 3 ‖ gid(32) ‖ u32(version) ‖ rosterHash(32) ‖ u32(seq) ‖ u8(kind) ‖ content
  kind 0   = message: a text or media body, as it would travel alone
  kind 1   = roster: admin(32) ‖ u16(n) ‖ n × member(32) ‖ u32(len) ‖ name ‖ prevHash(32)
  kind 2   = leave: empty
rosterHash = SHA-256("hqchat/group/v1/roster" ‖ gid ‖ u32(version) ‖ roster)
```

`version` counts the group's rosters from 1. `rosterHash` names one of them: in
a roster body the roster it carries, otherwise the roster its sender held.
`prevHash` is the hash of the roster before, so a group's rosters form a chain;
the first says it has none with zeros. `seq` counts what one sender sent to one
group, so a reader can say how many messages never came. Every copy of one
message carries the same `msgId`.

Both decoders refuse a version of 0; a roster with no member, more than 32,
members out of ascending order (so none twice), an admin who is not a member,
a name that is not UTF-8, is longer than 64 bytes or is unsafe to display, a
previous hash at version 1 or none after it; a message holding anything but
text or media; a leave with content; and bytes cut short or left over. A kind
a client does not know is kept unread rather than refused.

### Who is in a group

The server holds a roster of ids, for routing: which mailbox topics exist, and
who may claim whose prekeys. It never makes anyone a member. A client believes:

- **a first roster** only from the friend whose invitation its user accepted,
  for that group, naming that friend as admin and the user as a member;
- **a later roster** only as the next version, built on the one it holds, from
  the admin that one names. A roster naming another admin is a handover;
- **an addition** only from such a roster. A member the server lists and no
  roster names is sealed nothing;
- **a removal** from the admin's roster, from the member's own `leave`, or from
  the server's list (an account deleted or banned). Taking a removal from the
  server gives it nothing it lacks: it can already withhold frames.

The admin seals each roster for every member and sends it again every six
hours until that member's receipt confirms it. A message from a member no
roster names yet waits for the roster that does, at most 64 per group. The
server orders the admin's changes: each request carries the version it expects
and a stale one is refused.

### Sending and receiving

- **Who a copy is for** is decided when each copy is sealed: the members the
  roster names and the server lists, less whoever left since the message was
  written and whoever the user blocked. A removal is immediate: there is no
  key to rotate, the senders just stop sealing for that member.
- **Sessions with members who are not friends** open on demand, as with a
  friend: an `init` to their inbox, the challenge and proof on the mailbox the
  recipient has in the group they share. Two people have one session, whatever
  they share: a friendship, a group, or several.
- **Pace.** One message is as many publishes as there are other members. A
  client sends at most 30 copies and 600 KiB a second, under the broker's
  50 messages and 1 MB a second per connection.
- **Receipts** come per member and are shown as one status: delivered to 7
  of 9.
- **A file** is uploaded once and its pointer is sealed for each member. Its
  delete token is left out, so no member's download deletes it for the others;
  the blob lapses on the server's schedule, 14 days after upload. Whether a
  member's files open by themselves is the user's choice per person, as in a
  conversation.
- **A block** holds in a group too. Nothing is sealed for someone the user
  blocked and nothing they write is shown, friend or not; the other members
  still read both. Blocking the group's admin also drops the rosters they
  send, so the blocker's view of the group stops changing.

Limits: 32 members, pending invitations included; 50 groups per account;
invitations only to a friend, counted in the same 20 a day as friend requests.

`formal/proverif/groups.pv` states what this is held to, against a server and
broker that mint group ids, choose who is relayed, and own accounts: a message
shown under a group was sent by that member for that group; only the admin
adds; a removed member reads nothing sent after the sender learned of it; and
nothing replays from one group into another.

## Routing rules on receipt

A frame is accepted only if it is addressed to this client (`to`), comes from a
known contact that has not vanished or from a member of a group the user is in,
and arrived on the topic its kind allows: an `init` on our inbox; a `msg` or
`receipt` on that friendship's `cv/` topic, or on the mailbox this client has
in a group the server lists the sender in. A group body is taken only on that
group's mailbox and from a member; a body that is not for a group is taken from
friends only, so sharing a group opens no conversation.

## Verification

The safety number is SHA-256 of the two raw ids in sorted order, shown as 12
groups of 5 digits (and a QR code). A v3 id commits to the identity key and
the whole prekey schedule, so comparing it covers both: once verified, no
prekey the server serves can be anything but the one committed to. Because an
id is the hash of a record, a changed key or schedule is a new contact: the
old one is marked vanished and kept read-only, never silently re-keyed.

## At rest on the device

The core seals everything it stores (`core/hqchat-engine/src/persist.rs`); the
app sees opaque blobs under opaque names.

| Slot | Sealed with | Holds |
|---|---|---|
| `state` | P-256 ECDH with the device key, joined with the vault's 256-bit state secret, through HKDF-SHA256, then AES-256-GCM | the identity, prekey secrets, the friend directory, the groups (the roster believed, each member's mailbox id) and the people reached only through one, the outbox, the data key |
| `session/{peer tag}` | AES-256-GCM under the data key | one ratchet session |
| `msg/{chat tag}/{time}/{id tag}` | AES-256-GCM under the data key | one message. A chat is a friend or a group: a group's messages sit under the group's one tag, whoever wrote them |
| `pending/{seq}` | ECIES to the device key | a frame that arrived while locked (ratchet ciphertext already) |

The device key is a P-256 key that never leaves the hardware (the Secure
Enclave on Apple, gated by the profile's protection tier); the state secret
sits in the Keychain beside it, so a future break of P-256 alone does not open
`state`. Sealing a pending frame needs only the public key, so frames received
in the background are stored sealed; opening anything needs the hardware
ECDH. Every blob is bound to its slot name as AAD. A tag is an HMAC under a
key derived from the data key, so a copy of the store does not list who the
user talks to, which chats are groups, or the message ids the server saw; the
time stays in clear to order the history. Deleting a profile deletes its key pair and state secret,
which makes its blobs permanently unreadable.

## Properties to know

- **First messages and key compromise.** An init is sent before any round
  trip, so its first messages cannot be bound to the challenge. Someone who
  holds the responder's identity and prekey secrets can derive the init
  chain, read what the initiator sent on it, and write on it in the
  initiator's name, until the first steps. This is the key-compromise
  impersonation every asynchronous zero-round-trip exchange has (X3DH and
  PQXDH alike). It ends at the responder's first step, which encapsulates to
  the initiator's ratchet key, and the initiator retires the init chain on
  its own first turn.
- **A leaked device state reads first messages to come.** The chain state
  the device holds derives every later period's medium-term secret: it has
  to, to answer inits made to those periods. Someone who copies an unlocked
  device's state can therefore open a first message sent with no one-time
  prekey to any period from then on, until the identity is replaced. Messages
  to periods already past stay out of reach (the chain does not run
  backwards), and so does any init that also used a one-time prekey. This is
  the price of committing the schedule up front; the formal model states it
  as Q9.
- **First contact depends on the clock.** An initiator encapsulates only to
  a period that is live on its own clock (V3), and the responder opens it
  only through the period's grace (V5). A device whose clock is off by more
  than an hour sees the server's prekey as not live and cannot start a
  conversation; the app says to check the clock. Messages inside an existing
  session do not depend on it.
- **The CONNECT proof is not bound to the TLS channel.** Within its ±60 s
  window, whoever terminates TLS (Cloudflare, on the WebSocket path) could use
  a captured proof first; the single-use nonce stops only a second use.

## Not provided

Read receipts, typing indicators, disappearing messages, attachments, and
multi-device for one identity. Padding hides a message's length within its
256-byte size class only, and a frame's kind (message or receipt) is in its
header.

Nothing in this protocol hides from a network that two people talk, or when.
That is the transport's part: speed mode does not attempt it, and hide mode
does within the limits its own document lists
([hide-transport.md](hide-transport.md), "What hide mode does not hide").

In a group: a shared transcript (a member can send different words to
different members, and nothing detects it); history for someone who joins
later; membership hidden from the server, which lists who is in each group
though not its name; and more than one admin.
