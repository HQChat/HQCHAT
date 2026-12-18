# CryptoVerif games for the HQChat protocol

These are **computational** proofs of first contact, the handshake, the sign-in
proof and one ratchet step, written from the Rust core
(`core/hqchat-protocol`, `core/hqchat-engine`) at the HQC v5.1 release and
checked with [CryptoVerif](https://bblanche.gitlabpages.inria.fr/CryptoVerif/) 2.12.

The ProVerif models next door (`../proverif/`) assume perfect cryptography.
These do not: each result is a bound on the adversary's advantage, in terms of
the advantages against HQC, HKDF, AES-GCM and SHA-256.

```bash
nix shell --inputs-from . nixpkgs#cryptoverif -c formal/cryptoverif/run.sh
```

`run.sh` runs each game and compares every result line, **bound included**, with
`expected/<game>.txt`. Every game together takes about 30 seconds. No proof
needed guidance: there is no `proof { … }` block in any file.

## How CryptoVerif works, in short

- The protocol is a probabilistic process. `new` draws a uniform value, `!i <= N`
  runs up to `N` copies, and the adversary is any probabilistic program that
  talks to the process over its channels. It schedules everything.
- A proof is a **sequence of games**. Each step either rewrites the game
  without changing what the adversary sees, or replaces a primitive by its
  ideal version, at the cost of that primitive's advantage. In the last game
  the property holds by inspection.
- The result is `Proved <query> up to probability <bound>`. The bound is a sum
  of terms such as `NI * Pprf(time_2, …)`: the number of times an assumption
  was used, times the advantage of an adversary of that running time against
  it. Nothing is asymptotic.
- CryptoVerif **does not search for attacks**. `Could not prove` means only
  that. It is used here on purpose, in the negative controls.

## Assumptions

One per primitive, declared in [`lib/hqchat.cvl`](lib/hqchat.cvl). The symbol
is the one that appears in the bounds.

| Symbol | Assumption | Code |
|---|---|---|
| `Pkem` | **HQC-256 is IND-CCA2**, as a KEM (CryptoVerif's `IND_CCA2_KEM`) | `core/hqc`, `ratchet.rs:288-291, 336-339, 398, 468` |
| `Pprf` | **HKDF-SHA256 is a PRF keyed by one 32-byte component of its ikm** (see *HKDF*) | `kdf.rs:12` |
| `Penc`, `Pencctxt` | **AES-256-GCM is IND-CPA and INT-CTXT** (the `AEAD` macro, random IV) | `aead.rs:17, 38` |
| `Phash` | **SHA-256 is collision resistant** (ids and the init transcript) | `handshake.rs:95`, `identity.rs` |
| `Pkeycoll`, `Pctxtcoll` | Two honest HQC keys, or two honest ciphertexts, collide. Statistical. | |

HQC's **binding** (MAL-BIND-K-CT, MAL-BIND-K-PK, `../proverif/README.md`) is
*not* assumed. IND-CCA2 alone does not stop two ciphertexts from decapsulating
to one secret. Where the symbolic model leans on that, these games lean on what
the protocol does anyway: the header (every ciphertext in it) is the AEAD's
AAD, and the handshake proof covers the transcript.

### HKDF

Every derivation is `HKDF-SHA256(salt, ikm, info)` with **`salt = "salt"`, a
constant**, except the sign-in proof, whose salt is its label. So the secret is
never in HMAC's key: HKDF-Extract is `HMAC(key = constant, message = ikm)`.
The usual "HMAC is a PRF" does not apply. There are two ways out.

1. **A random oracle.** One assumption, easy proofs. But a proof in the
   classical random-oracle model says nothing about a quantum adversary, who
   queries the hash in superposition, and CryptoVerif has no quantum
   random-oracle model. The point of F3 is the attacker Q.
2. **A PRF keyed through the ikm.** This is what the games use. The
   assumption: for a uniform 32-byte `k`,
   `F_k(salt, pre, post, info) = HKDF(salt, pre ‖ k ‖ post, info)` is a PRF.
   It is a standard-model assumption, and nothing in it is specific to
   classical adversaries.

What the second rests on. With `ikm = k` it is the **dual-PRF** (swap-PRF)
property of HMAC, keyed by its message, followed by HKDF-Expand as an ordinary
PRF keyed by the extracted key. Backendal, Bellare, Günther and Scarlata ("When
Messages are Keys: Is HMAC a dual-PRF?", CRYPTO 2023) reduce HMAC's dual-PRF
security to the compression function being a PRF when keyed through its
message block. With `ikm = pre ‖ k ‖ post` (the init's `ss_id ‖ ss_mt ‖ ss_ot`,
a step's `root ‖ ss`) it asks a little more: that SHA-256's compression
function is a PRF when keyed by a 32-byte **half** of its message block, the
chaining value and the other half being the adversary's. That is not a named
standard assumption. It is implied by a random-oracle model of the compression
function, so it is weaker than option 1; it is the honest price of a protocol
that concatenates secrets under a constant salt. *A design note, not a
finding: with the root as HKDF's salt (`HKDF(salt = root, ikm = ss)`), a
ratchet step would need only the standard dual-PRF assumption.*

How it is written. `kdf(k, x)` is the PRF, `k` its key, and the constructor of
`x` says where `k` sits and what the rest is (`lib/hqchat.cvl` lists them).
One HKDF call has one name **per secret it can be keyed by**: `ikm3` (keyed by
`ss_id`), `ikm3m` (by `ss_mt`), `ikm3o` (by `ss_ot`) are the same bytes. **A
game uses one name of each group**, the one keyed by the secret its proof
rests on. Using two in one game would let CryptoVerif treat one value as two
independent ones. Only `sanity.cv`, which has no security query, mentions more
than one.

### The quantum attacker (Q)

No game uses X25519, Ed25519 or P-256: the end-to-end layer has none. Q must
break one of the assumptions above with a quantum computer:

- IND-CCA2 of HQC-256 (the only public-key assumption), or
- the PRF security of HKDF-SHA256, or IND-CPA / INT-CTXT of AES-256-GCM, or
  collision resistance of SHA-256, where the best known quantum attacks are
  generic (Grover, BHT): roughly 128-bit for the 256-bit keys, and no better
  than the classical 128-bit for collisions.

The reductions themselves use only: replacing a primitive by its ideal version
behind **classical** oracles (the adversary never gets the KDF or the AEAD as an
oracle of its own), and counting collisions between uniform values. There is no
random oracle, no rewinding and no programming. Blanchet and Jacomme
("Post-quantum sound CryptoVerif and verification of hybrid TLS and SSH
key-exchanges", CSF 2024) give the conditions under which a CryptoVerif proof
holds against a quantum adversary. **This is argued here, not machine-checked**:
CryptoVerif 2.12 has no switch that enforces those conditions, and we did not
check each game step against the paper. F7 should.

## Games and results

Each query's comment in the `.cv` file says what it claims, against which
attackers, and for which code lines. "Bound" is the shape of what CryptoVerif
prints; the exact line is in `expected/`.

| Game | File | Property | Rests on | Bound (shape) |
|---|---|---|---|---|
| **G1a** | `init_secrecy.cv` | First message secret; the sender's state after it (`root0`, next chain key) is a fresh uniform pair | B's **identity key**. Every prekey and the bundle are the adversary's. | `2·Pkem + O(NI+NR)·Pprf + O(NI+NR)·Pencctxt + 4·NI·Penc` |
| **G1b** | `init_fs.cv` | The same, **forward secrecy**: identity and medium-term secrets are the adversary's from the start | an honest **one-time prekey** | `2·Pkem + 4·NK²·Pkeycoll + O(#I+#R)·Pprf + O(#I+#R)·Pencctxt + 2·#I·Penc` |
| **G1c** | `init_fs_mt.cv` | The same, with or without a one-time prekey: identity and one-time secrets are the adversary's | an honest **medium-term prekey**, not yet deleted | as G1b |
| **G1d** | `init_fs_committed.cv` | G1c without its hypothesis: the adversary serves **any** medium-term key and path; the initiator goes on only if the path reaches the root the responder's id commits to (protocol v3). The period-1 secret is the adversary's too | the deleted period's **committed** prekey, and SHA-256 collision resistance | `2·Pkem + 4·Phash(leaf) + 4·Phash(node) + O(NI+NR)·Pprf + O(NI+NR)·Pencctxt + 4·NI·Penc` |
| **G2a** | `hs_auth.cv` | `RespAccept(b, a, t, m) ⇒ InitSent(a, b, t, m)`: B opens an init as A's only if A sent that init, with that message, to B | A's and B's identity keys | `2·Pkem + O(N)·Pprf + O(N)·Pencctxt + 2·NI·Penc + 36·Phash + (2·NRO+NR)/\|sec\| + O(N²)·Pctxtcoll + 11·Pkeycoll` |
| **G2b** | `hs_auth.cv` | The same through a one-time prekey, **injective** | as G2a, and the one-time id being consumed | as G2a, `+ NRO²/(2·\|otid\|)` |
| **G3** | `signin.cv` | `ServerAccept(o, i, x) ⇒ ClientProof(o, i, x)`, **injective**: the server accepts only for the client's answer at its origin | the client's identity key | `Pkem + NS·Pprf + 2·Phash + NS/\|sec\|` |
| **G4a** | `ratchet_step_root.cv` | A step's message is secret and authentic; the new root and next chain key are a fresh uniform pair | the **old root**. The peer's ratchet key is the adversary's. | `O(N+#R)·Pprf + O(N+#R)·Pencctxt + O(N+#R)·Penc` |
| **G4b** | `ratchet_step_pcs.cv` | The same secrecy, **post-compromise**: the adversary chooses the old root | the peer's **fresh ratchet key** | `2·Pkem + 4·N²·Pkeycoll + O(#S+#R)·Pprf + O(#S+#R)·Pencctxt + 2·#S·Penc` |
| **G4c** | `chain.cv` | One message of a chain is secret and authentic, even if the next chain key leaks; the next chain key is fresh uniform | the chain key | `2·N·Pprf + O(N+#R)·Pencctxt + O(N+#R)·Penc` |
| **G5** | `sanity.cv` | **Executability**: no honest run of any role fails | nothing (probability 0) | `0` |

`N…` are the numbers of sessions of each role, `#I`, `#R`, `#S` the numbers of
calls to an oracle over all keys. Secrecy bounds carry a factor 2 (a bit is
guessed). Some bounds repeat a term: the automatic proof sometimes applies an
assumption once per branch (with and without a one-time prekey). They are
valid, not tight.

**Secrecy of the message key.** The brief asks for `secret` of the message
key. A key that is *used* is never indistinguishable from random: given a
candidate, the adversary seals with it and asks the receiver. So each game
proves the two things that a message key is for. (1) The message sealed under
it is secret: a secret bit `b` picks one of two messages (`query secret b`),
with the receiver's opening oracle in the game. (2) Every key derived next to
it and *not yet used* (`root0`, the next chain key, the new root) is
indistinguishable from a fresh uniform key (`query secret root0S …`). That is
the stronger statement, not a weaker one: it includes the AEAD.

### Negative controls

CryptoVerif cannot find an attack, so a documented weakness cannot be "found"
here. It is found by ProVerif. What these files show is that the properties
above are **not provable for free**: take the hypothesis away and the same
query fails.

| File | What was taken away | ProVerif finds the attack | Result |
|---|---|---|---|
| `init_control.cv` | Any honest key: no one-time prekey, identity and medium-term secrets known (Q3: keys leak later; Q4: TOFU substitution) | `first_contact.pv` Q3, Q4 | Could not prove |
| `hs_auth_v1_control.cv` | The transcript in the handshake proof (version 1) | `handshake_v1.pv` | Could not prove |
| `signin_control.cv` | The origin in the sign-in proof | `first_contact.pv` Q7 (it holds *because* of the origin) | Could not prove |
| `ratchet_control.cv` | The fresh ratchet key: known root, adversary's key | `ratchet.pv` R8, R9 | Could not prove |

A control that turns to `Proved` is a broken model, and `run.sh` fails on it.

## Attackers

The computational adversary is the network, the broker and the server at once:
it schedules every message and chooses every input. That covers **S**, **N**
and **SV**. **F** is the adversary's own keys: A initiates to any key it names
and proves to it (G2), the server challenges any key (G3).

**D** (a device) is not a reveal oracle here. CryptoVerif's IND-CCA2 KEM macro
has no key-reveal, and dynamic reveal is where automatic proofs usually stop.
Instead, **what D could take is the adversary's from the start**: it supplies
the secret itself. A key revealed at any time, early or late, is covered by a
game where the adversary always had it. This is stronger than "revealed after
the session", and it is why G1 is three games, one per key that may survive:

| Compromised (at any time) | Still secret, by |
|---|---|
| every prekey; the sender's state after the message | G1a, the identity key |
| identity key, medium-term prekey, sender's later state | G1b, the one-time prekey |
| identity key, one-time prekeys, sender's later state | G1c, the medium-term prekey |
| the peer's ratchet secret; the state after the step | G4a, the old root |
| the whole state before the step; the state after it | G4b, the fresh ratchet key |
| the chain's later keys | G4c, the chain key |

What this does not give: a property under a compromise that happens *between
two uses of the same key in one game* (for instance, an identity key that is
honest for one init and leaked before the next). Each game's key is either the
adversary's throughout or honest throughout.

**Q**: see *The quantum attacker*.

## Any number of steps

The games prove one step each. The step from one to many is a **hybrid
argument on paper**; it is not machine-checked.

The invariant is: *the sender's state (root, chain key) is a pair of
independent uniform keys, unknown to the adversary.*

- **It holds after the init**: G1a, G1b or G1c, queries 2 and 3 (`root0S`,
  `ck1S`), whichever key survived.
- **A chain message preserves it**: G4c. Given a uniform chain key, the message
  is secret and authentic and the next chain key is uniform again.
- **A ratchet step preserves it**: G4a. Given a uniform root, whatever the KEM
  secret is, the step's message is secret and authentic and the new root and
  chain key are uniform again.
- **A ratchet step restores it**: G4b. Whatever the root is, a step to a fresh
  ratchet key the adversary did not substitute gives a uniform root and chain
  key.

Each query is "indistinguishable from a fresh uniform key, even given the
other one". From the two queries on a pair, the pair is jointly uniform:
replace the first (its query, the second public), then the second (its query;
the first is now a value the adversary could have drawn itself). So after any
step, the real state can be swapped for a fresh one at the cost of that step's
bound, and the next step starts from the hypothesis of its own game. For a
session of `n` steps and messages, the advantage is at most the **sum of the
`n` bounds**. Secrecy of every message, and authenticity (G4a-4, G4c-3),
follow step by step.

What the argument needs and the games do not show:

- **Both sides.** Each game follows the sender's state and gives the receiver
  an opening oracle on the same key. That the receiver ends in the *same*
  state follows from G4a-4 and G4c-3 (it opens only what the sender sealed,
  header included) and from the derivations being deterministic. It is not a
  query.
- **The turn structure.** Who steps when, crossing steps, skipped keys,
  commit-after-authentication and the chain-id memory are state: Tamarin, brief
  F1. The games over-approximate them: the receiver tries any number of
  candidate steps against one root or one ratchet key.
- **An active attacker who holds the state** when the healing step is sent
  stays in the middle: G4b assumes the sender has the genuine key
  (`ratchet.pv` R9, `ratchet_control.cv`).

## Abstractions

| What | Sound? | Why |
|---|---|---|
| The adversary supplies `(ciphertext, secret)` for a key it owns, instead of the honest side encapsulating to that key; and supplies the secret the honest side would decapsulate | yes | Encapsulation is a public algorithm: any pair the real run produces, the adversary can produce. It can also give pairs that no run produces. More behaviours, same properties. |
| Compromise is static (see *Attackers*) | yes, for what is claimed | A game where the adversary always had a key covers its reveal at any time. It does not cover a key honest in one use and leaked before another. |
| `OtherUses`: HKDF over the decapsulation of any ciphertext under an identity key, on any input outside the game's own derivations, given to the adversary | yes | It covers every other role of that key (init, handshake proof, sign-in proof) and more: a real responder never outputs its chain key. It is how one game shows no role is an oracle against another. |
| Public header fields (ids, sender key, ratchet key, cid, n, pn) are the adversary's choice on the sending side | yes | More behaviours. The header is still the AAD, bit for bit. |
| The expected proof is derived when the answer arrives, not with the challenge (`convo.rs:842`, `auth_proof.rs:64`) | yes | The same value. The order is what lets CryptoVerif see that an answer nobody computed is a guess. |
| One-time prekey used any number of times in G1b; one receiver tries any number of steps in G4 | yes | More than the code allows (`convo.rs:991`, `ratchet.rs:454-479`). |
| `decap` may return ⊥ and the frame is dropped | yes | HQC never fails (implicit rejection): the branch is dead in the real code. |
| One HKDF call has one name per keying secret, and a game uses one | yes, **given the rule** | See *HKDF*. The rule is checked by reading, not by the tool. |
| Two symbols `Hid`, `Htr` for SHA-256 | yes | Their outputs are never compared and their inputs differ in form. Both bounds are `Phash`. |
| **One-time prekey ids** are uniform in a large type, not `u32` | **no, for the bound** | In the code an id is a key of a map (`convo.rs:991`), unique by construction. The model draws ids and pays `NRO²/(2·\|otid\|)` for two being equal: a term the real protocol does not have. The property (G2b) is unaffected. |
| A session label `sid` in the events of G4a and G4c | yes | Public, not on the wire; it only names the session in the correspondence. |
| Byte encodings (`lp`, lengths, the header's layout) are injective constructors | assumed | Proved elsewhere: Kani, brief F6. |

## Not covered

- **Real-or-random secrecy of a message key as a stand-alone key-exchange key**
  (with partnering). See *Secrecy of the message key*. It would need a
  partnering definition on the three ciphertexts, and there HQC's binding.
- **Dynamic compromise** within one game, and a reveal oracle on KEM keys.
- **A KCI bound as a theorem.** G2a needs B's identity key: with it the
  adversary writes the init chain in A's name (`ratchet.pv` R13, accepted). G4a
  shows it ends at the first step. There is no control for R13 here.
- **Any number of steps as one game**: the hybrid is on paper. Also the
  receiver's state as a query.
- **TOFU** (the initiator holds whatever identity key the server sent): no
  claim, as in the docs; `init_control.cv` covers it.
- **State**: glare, replay of an init without a one-time prekey, the proven
  transcripts memory, challenge lifetimes and bounds, the skipped-key cache,
  the 32-message / 15-minute step bounds. Tamarin, briefs F1 and F2.
- **Post-quantum soundness of each proof step**, machine-checked.
- **HQC itself**, AES-GCM, SHA-256: assumptions. The strength of HKDF's
  assumption for a secret in the middle of the ikm is discussed, not proved.
- The **v1 handshake attack**, the **CONNECT** proof and Ed25519, hqn/1,
  storage at rest: other models (`formal/README.md`).

## Files

| File | |
|---|---|
| `lib/hqchat.cvl` | The primitives and their assumptions. Appended to CryptoVerif's `default.cvl` by `run.sh`. |
| `*.cv` | One game each. `*_control.cv` are the negative controls. |
| `expected/*.txt` | The `RESULT` lines of a verified run, bounds included. |
| `run.sh` | Runs everything and diffs. `KEEP=dir` keeps the logs: every game of every proof. |
