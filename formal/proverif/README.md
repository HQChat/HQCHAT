# ProVerif models of the HQChat protocol

These are symbolic models of the end-to-end protocol in
[`docs/architecture/e2ee-protocol.md`](../../docs/architecture/e2ee-protocol.md),
written from the Rust core (`core/hqchat-protocol`, `core/hqchat-engine`) at the
HQC v5.1 release. They are checked with [ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05.

```bash
nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh
```

`run.sh` runs each model and compares every result with `expected/<model>.txt`.
Every model together takes about two minutes. CI runs the same command in
[`.github/workflows/proverif.yml`](../../.github/workflows/proverif.yml). It reports only: no merge
waits on it.

## How ProVerif works, in short

- The protocol is written as processes in the applied pi-calculus. `new` draws a
  fresh value, `in` and `out` use the network, and `!` runs any number of copies.
- Cryptography is **perfect and symbolic**. A ciphertext opens only with its key,
  and a hash cannot be inverted. The models check the protocol's logic, not
  HQC, AES or SHA-256.
- The attacker is **Dolev-Yao**. It is the network, the broker and the server:
  it reads, drops, reorders, replays and forges anything it can compute. It may
  also own accounts that honest users befriend.
- ProVerif translates everything to Horn clauses and saturates them. That covers
  an **unbounded number of sessions**, at the price of over-approximation. A
  result can be:
  - `true`: proved.
  - `false`: an attack, with a trace.
  - `cannot be proved`: possibly a false attack.

  No query in `expected/` is `cannot be proved`.
- **Compromise** is modelled by giving keys to the attacker. This happens either in
  a later `phase`, after the sessions (forward secrecy), or at a point of the
  attacker's choosing, marked by an event (post-compromise security, key-compromise
  impersonation).

## Models

| File | Covers | Source in the code |
|---|---|---|
| `lib/primitives.pvl` | SHA-256, HKDF, AES-256-GCM with AAD, the HKDF labels | `kdf.rs`, `aead.rs` |
| `lib/kem_ideal.pvl` | HQC-256 as a KEM with implicit rejection | `native/hqc/upstream/src/common/hqc-kem.c` |
| `first_contact.pv` | **P1** init over committed prekeys (protocol v3), **P2** handshake v3, **P4** sign-in proof | `ratchet.rs` `start_as_*`, `handshake.rs`, `convo.rs`, `auth_proof.rs`, `prekey_schedule.rs`, `identity.rs` |
| `first_contact_v2_control.pv` | Q8 on the v2 bundle (control: must find the attack v3 closes) | the v2 `start_as_initiator` |
| `handshake_v1.pv` | The version-1 handshake (regression: must find its attack) | the v1 description in `e2ee-protocol.md` |
| `ratchet.pv` | **P3** the KEM ratchet: init chain plus three steps | `ratchet.rs` `init_root`, `root_step`, `message_key`, `chain_next` |
| `access.pv` (+ `lib/sig.pvl`) | Session credentials, MQTT CONNECT, topic capabilities | `auth.rs`, `mqtt_proof.rs`, `topics.rs`, `auth-flow.md` |
| `hqn.pv`, `hqn_weak.pv` (+ `lib/noise.pvl`, `lib/hqn.pvl`) | The hqn/1 transport, Noise pqNK hybrid: H1–H13, and the controls without a pinned key. Results and write-up: [hqn.md](hqn.md) | `noise.rs`, `services/server/src/gateway/` |
| `at_rest.pv`, `at_rest_tags.pv` (+ `lib/device.pvl`) | Storage at rest against the device attackers D1–D5: S1–S11, and the slot tags T1. Results and write-up: [README-at-rest.md](README-at-rest.md) | `persist.rs`, `core.rs`, `convo.rs` |
| `media.pv` | **M** media blobs and pointers: secrecy, integrity after a pointer leak, one content per blob (key commitment), with controls | `media.rs`, `body.rs`, `services/server/src/server/media.ts` |
| `groups.pv` | **G** groups by pairwise fan-out: who wrote what in which group, who may add a member, who reads a message, with controls | the groups plan; `group.rs` and the engine's group code, to come |

P1, P2 and P4 share one model because they share one key: the HQC identity key
is the target of the init (`ss_id`), of a peer's handshake challenge, and of
the server's sign-in challenge. Only a joint model can show that none of the
three acts as an oracle for another.

## Results

**Bold** marks an expected attack: a known, documented property that the model
must find, or else it is too weak to mean anything. Every model also has
reachability checks (the honest run completes), so no proof is vacuous.

### First contact (`first_contact.pv`)

| # | Property | Result |
|---|---|---|
| Q1 | First message secret, verified key, honest one-time prekey, **even after** the responder's identity and medium-term keys leak (forward secrecy) | true |
| Q2 | First message secret, verified key, **any** bundle (prekeys substituted or withheld by the server) | true |
| Q3 | **No one-time prekey, keys leak later: first message read** when the server picks the period whose key leaks. Forward secrecy rests on the medium-term key's deletion (Q8) | **false** |
| Q4 | **TOFU: the server substitutes the identity key and reads the first message.** No MITM protection without verification | **false** |
| Q5 | The responder opens an init as coming from honest A only if A sent that very init and message (handshake v3) | true |
| Q6 | The same, injective, through a one-time prekey | true |
| Q7 | The honest server accepts a sign-in only for a challenge the client answered at that server's origin, once | true |
| Q8 | First message secret, verified id, **any** bundle, on the period whose key was deleted, **even after** the responder's device state (identity key, chain from the next period on) leaks. False on the v2 bundle: `first_contact_v2_control.pv` | true |
| Q9 | **A leaked device state opens a first message sent with no one-time prekey on a period its chain still yields.** The documented cost of v3 | **false** |
| Q10 | The initiator encapsulates only to a medium-term key the owner of the pinned (verified) id made | true |

The v3 schedule is two periods, and the tree is a commitment with a public
opening (`open_at(commit(k0, k1), p_i) = k_i`): what a path to the root
proves when SHA-256 has no collisions. The hash-path argument itself is
computational (`cryptoverif/init_fs_committed.cv`). In TOFU mode the
initiator takes the served medium-term key as is, which gives the attacker
no less than the code does; checking it against a root the attacker supplies,
saturation did not terminate.
| v1 | **The v1 handshake lets a forged init be released by the contact's proof for its genuine one** | **false** |

### Ratchet (`ratchet.pv`)

The leaks are A's or B's whole state at each turn (root, the next chain key, the
ratchet secret), and B's long-term keys.

| # | Property | Result |
|---|---|---|
| R1, R2 | Init-chain messages: only B's long-term keys open them; no later state reaches back (forward secrecy) | true |
| R3 | Step 1: only A's state before it opens it | true |
| R4, R6 | Steps 2 and 3, against an active attacker: exactly the leaks listed can open them | true |
| R5, R7 | **Post-compromise security**: after one genuine step from the peer, earlier leaks no longer open anything | true |
| R8 | **A leaked state opens the next message** (the leaks are effective) | **false** |
| R9 | **Without the genuine healing step, an attacker who holds the state stays in the middle** | **false** |
| R10–R12 | Every step is authenticated, header included (the header is the AAD) | true |
| R11 | Key-compromise impersonation **ends at the first step**: B's long-term keys cannot forge step 2 | true |
| R13 | **KCI on the init chain: B's long-term keys let the attacker write in A's name** (accepted, `e2ee-protocol.md`) | **false** |
| R14 | ... and only B's long-term keys do | true |

### Access (`access.pv`)

The server and the broker are honest here: access control is a property
against everyone except the operator. Attackers are its own accounts (S, F),
the network (N), a client's TLS edge turned bad, leaked keys (D), and an
Ed25519 break (Q).

| # | Property | Result |
|---|---|---|
| C1 | No broker session as an honest client without its signing key, its identity key, its TLS edge, or an Ed25519 break | true |
| C2 | **A bad TLS edge gets a session as the client**: it uses a captured CONNECT first, steals the bearer and refreshes, or swaps the signing key in `/auth/verify` (documented) | **false** |
| C3 | **Q forges CONNECTs**: access control only; no end-to-end model uses Ed25519 | **false** |
| C4 | The broker accepts a CONNECT only as the client made it, for that id and key: a proof cannot be moved to another id | true |
| C5 | A conversation id between two honest users stays secret (a stranger can neither read nor write `cv/`, `hs/`), even when Q breaks Ed25519 | true |
| C6 | **A befriended attacker account holds the conversation id** (F) | **false** |

The key id is given to the attacker: the proofs do not rest on it staying
secret. Replay of a CONNECT (the spent-nonce memory) is state, proved in
Tamarin (F2). Receipts are messages on the ratchet's chains, with their
`msgId` in the AAD: R10–R12 authenticate them.

### Media (`media.pv`)

The ratchet is a private table here: a pointer from an honest sender reaches
its receiver secret and unaltered, as R1–R14 prove. Its compromise is one
leak per pointer, the ratchet message that carried it. The attacker is the
server, the broker and R2: it chooses blob ids and serves any bytes for any
id. It also owns accounts, so receivers take pointers it wrote. The segment
AEAD is modelled as **not** key-committing, like XChaCha20-Poly1305: the
attacker can build one ciphertext that opens under two keys to two contents.

| # | Property | Result |
|---|---|---|
| M1 | A file stays secret unless its pointer leaks: the blob, its id and its hash (what the server and R2 hold) do not open it | true |
| M2 | So does the file secret: the key commitment in the header gives nothing away | true |
| M3 | What B shows as A's file is what A sealed for B, **even after the pointer leaks**: the hash in the pointer pins the blob | true |
| M3c | **Control: without the hash check, R2 holding a leaked pointer swaps in a file of its own** | **false** |
| M3d | ... and only with a leaked pointer | true |
| M4 | One blob opens to one content, whatever pointers name it, also when a dishonest sender built both: a report that quotes a blob by hash names what its receiver saw | true |
| M4c | **Control: without the commitment check, one blob and two pointers open to two contents** (invisible salamanders) | **false** |

The controls run as receiver kinds beside the real one, on the same pointers
and blobs, so each attack is the one the dropped check closes.

### Groups (`groups.pv`)

A group message is sealed once per member on the pairwise ratchet; there is
no group key. The ratchet is a private table here, one session per pair,
shared by every group the two are in. The attacker is the server and the
broker: it mints group ids, tells a client who invited it to what, chooses
who an honest admin is told has accepted, and delivers or withholds anything.
It also owns accounts that honest users befriend and honest admins add. A
roster is the admin and two other members, over three versions: enough to
join at any of them, to remove a member, and for an admin named by a
handover to act in turn.

The model was written before the code, from the plan: it is what the
engine's group tests are held to.

| # | Property | Result |
|---|---|---|
| G1, G4 | A message shown as s's in group g is one s sent in g: nobody writes in a member's name, and a message sent in one group is not shown in another, though both ride one pairwise session | true |
| G4c | **Control: a client that takes the group from the mailbox a frame arrived on shows it under another group** (the broker chooses the mailbox) | **false** |
| G2 | Only the admin adds: whoever a client comes to believe is a member, while the admin it listens to is honest, that admin named at that version | true |
| G2c | **Control: a client that takes a later roster from any member believes in whoever a dishonest member lists** | **false** |
| G2d | **Control: a client that takes the server's roster believes in whoever the server lists** (the ghost member) | **false** |
| G3 | A message sealed under a roster of honest members reaches nobody else: not the server, and not an account that an earlier roster listed | true |

G3 is close to what the abstraction says by itself: a sender seals for the
members of a roster it holds, and the ratchet keeps each copy secret. Its
weight comes from G2, which says that roster is one its admins made.

The rules G2 rests on are the ones the engine must implement exactly: a
first roster only from the friend whose invitation was accepted; each later
roster only as the next version, from the admin the held roster names; and
a client holds a roster only while it is listed in it.

## Assumptions

- **The KEM is ideal.** The shared secret binds both the public key and the
  ciphertext. HQC v5.1 does: see *Why the ideal KEM is faithful*.
- **Verified vs TOFU.** "Verified" means the initiator holds the responder's
  genuine identity key, from the safety number or QR code. "TOFU" means it holds
  whatever key the server sent. Both are modelled (Q1/Q2 vs Q4).
- **The server chooses every prekey bundle.** It can substitute or withhold the
  medium-term and one-time prekeys.
- **One-time prekeys are single use** and are never leaked: the code deletes them
  once used. Medium-term and identity keys leak in phase 1.
- **`ratchet.pv` assumes P2.** B opens only inits A sent. This is a private table,
  justified by Q5. Keeping it out keeps the ratchet model small.

## Modelling choices that matter

- **Fresh values in the responders and the server are drawn before their first
  input.** ProVerif indexes a name by the inputs above it. Indexed by the
  attacker's init, the clauses nest without end.
- **The initiator draws its own fresh values after the bundle, as the code does.**
  Drawn before it, one message would count in runs both with and without a
  one-time prekey, a false attack on Q1.
- **Ratchet step values are indexed by the session header only** (`new x[h]`).
  The alternative is to index them by the received step: after a leak, forged
  steps then nest without end.
- **The ratchet runs active and healing sessions side by side.** Within one
  session, the indexing above makes a forged step and a genuine one share their
  fresh values. So the post-compromise queries (R5, R7) run in sessions where the
  healing step is the genuine one. That is the usual definition of
  post-compromise security, and R9 shows why it is needed.
- **The session kind is part of the model's init header.** It is not on the wire.
  A table lookup with an `else` branch would not work, because ProVerif assumes
  the `else` can always run.
- **A media sender draws its secret and content after the server's blob id.**
  Drawn before it, two sessions that differ only by id share them, and a
  leaked pointer in one would count against the other: a false attack on M1
  and M2.
- **An attacker's account is a term, `evil(z)`, not a table lookup that
  fails.** Honest ids are fresh names, so none is one, and a body sealed for
  such an account is output in the clear. Telling the two apart with an
  `else` on the table of honest ids would not work, for the reason above.
- **A client's rosters are a table, which only grows.** Which roster a
  client took after which is exact (a version follows the one before it),
  but a sender in the model may still seal under an older roster it holds.
  That a sender uses its latest roster is a test of the engine.
- **The salamander destructor uses `otherwise`.** When both keys are equal it
  opens to the first content only, as a real AEAD would, so M4 is not lost to
  a destructor with two results for one input.

## Not modelled

These are properties of state, counters, time or bytes, which a symbolic model
of this kind does not represent. They are covered by the Rust tests and the
differential fuzzers:

- the turn rule's liveness, crossing steps, and glare (simultaneous inits);
- the skipped-key cache (2,000 keys, 8-step expiry), the 32-message / 15-minute
  step bounds, and the 60-second challenge lifetime;
- commit-after-authentication, the chain-id replay memory, and replay of a
  no-one-time-prekey init (the engine never replaces a session that exists);
- receipts (a receipt is a message on the same chains), padding, and lengths;
- the byte encodings (`lp`, frame and handshake codecs), which the vectors and
  hostile-input tests cover;
- media lengths, Padmé padding and segment counts beyond two (truncation,
  reordering and relabelling are refused in `hqchat-protocol/tests/media.rs`),
  and the delete token: the server issues it, so against this attacker it
  guards nothing;
- in groups: the order in time of a client's own rosters; removals that the
  server or a leaving member announces (they only shrink the set a sender
  seals for); the roster hash and the per-sender sequence number (they show
  that a member is behind or a message was lost, and authenticate nothing);
  the group's name; and transcript consistency, which is not claimed: a
  member can send different words to different members;
- hqn/1 (the Noise transport) and storage at rest, which are separate models
  (`formal/README.md`).

## Why the ideal KEM is faithful

A symbolic KEM is stronger than a real one unless the real one *binds* its
shared secret (Cremers, Dax, Medinger, "Keeping up with the KEMs", CCS 2024).
HQChat leaves `ct` and `pk` out of its HKDF inputs, so binding is what
`lib/kem_ideal.pvl` silently assumes. We checked it against the pinned
reference (`native/hqc/HQC_UPSTREAM.txt`, v5.1.0 at 06567cc):

- `K` is the first 32 bytes of `G(H(ek) ‖ m ‖ salt)` (SHA3-512). `H` absorbs every
  byte of `ek`. Decapsulation re-encrypts and compares every byte of the
  ciphertext, and `ct` is parsed by a raw copy, so the 3 padding bits of `u` are
  not malleable. Rejection is `J(H(ek), σ, c ‖ salt)`.
- `dk` is a 32-byte seed, and decapsulation regenerates `ek` from it. There is no
  expanded secret key for an adversary to tamper with.
- **This gives MAL-BIND-K-PK and MAL-BIND-K-CT**, so also the LEAK and HON levels
  and both combined properties. HQChat needs only the LEAK level. No two distinct
  ciphertexts give the same `K`, whether under one `dk` or across two, short of a
  hash collision.
- BIND-CT-PK does not hold at any level, as for every implicitly rejecting KEM:
  decapsulation never fails. No protocol property depends on it.
- Re-encapsulation, unknown key share on init, bundle-key substitution, step
  transplant, and handshake or sign-in proof relay were each checked against
  this; none survives. Substituting a bundle key ends in a failed AEAD, which is
  denial of service only (and Q2 proves secrecy holds).

Notes on scope:

- **Strength.** Binding rests on a 256-bit `K`, which is 128-bit collision
  strength, as is HKDF-SHA256 downstream. That is below a 256-bit (CNSA 2.0)
  label. Symbolic models do not see it.
- **Keys no seed generates.** Encapsulation does not validate `ek`, so an attacker
  can publish an `ek` that is not the output of key generation but that it can
  still decrypt to. The models give attacker-owned keys as `pk(sk)` for an `sk`
  the attacker knows. That covers it: the attacker knows every `K` to such a key,
  and binding (which hashes all of `ek`) keeps it from colliding with an honest one.
- **Decapsulation never fails.** The `.ok()?` on decapsulation in `ratchet.rs`
  never rejects. Rejection always comes from the AEAD, which is how
  `kem_ideal.pvl` models it.

If a future HQC revision changes this, a weaker `lib/kem_*.pvl` runs against the
same protocol models (`KEM=… run.sh`).
