# ProVerif models of the HQChat protocol

These are symbolic models of the end-to-end protocol in
[`docs/architecture/e2ee-protocol.md`](../../docs/architecture/e2ee-protocol.md),
written from the Rust core (`core/hqchat-protocol`, `core/hqchat-engine`) at the
HQC v5.1 release. They are checked with [ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05.

```bash
nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh
```

`run.sh` runs each model and compares every result with `expected/<model>.txt`.
The three models together take about two minutes. CI runs the same command in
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
| `first_contact.pv` | **P1** init, **P2** handshake v2, **P4** sign-in proof | `ratchet.rs` `start_as_*`, `handshake.rs`, `convo.rs`, `auth_proof.rs` |
| `handshake_v1.pv` | The version-1 handshake (regression: must find its attack) | the v1 description in `e2ee-protocol.md` |
| `ratchet.pv` | **P3** the KEM ratchet: init chain plus three steps | `ratchet.rs` `init_root`, `root_step`, `message_key`, `chain_next` |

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
| Q3 | **No one-time prekey, keys leak later: first message read.** Forward secrecy rests on the medium-term key's deletion | **false** |
| Q4 | **TOFU: the server substitutes the identity key and reads the first message.** No MITM protection without verification | **false** |
| Q5 | The responder opens an init as coming from honest A only if A sent that very init and message (handshake v2) | true |
| Q6 | The same, injective, through a one-time prekey | true |
| Q7 | The honest server accepts a sign-in only for a challenge the client answered at that server's origin, once | true |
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

## Assumptions

- **The KEM is ideal.** The shared secret binds both the public key and the
  ciphertext. See *Open items*.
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
- the MQTT CONNECT proof (Ed25519), hqn/1 (the Noise transport), and storage at
  rest. These are outside the end-to-end layer.

## Open items

- **KEM binding.** HQC v5.1 derives `K = G(H(ek) ‖ m ‖ salt)` and rejects with
  `K̄ = J(H(ek), σ, c ‖ salt)`. Which of the X-BIND-P-Q properties
  (Cremers, Dax, Medinger, CCS 2024) this gives, and whether HQChat's KDFs
  (which leave `ct` and `pk` out of HKDF and rely on the AAD) need more, is being
  analysed. If a property fails, a `lib/kem_*.pvl` that models it runs against the
  same protocol models (`KEM=… run.sh`).
