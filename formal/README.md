# Formal verification of HQChat

The goal is that **the whole protocol is proved against every attacker type**,
and that every proof lives in this directory and runs in CI. This file is the
map: one row per part of the protocol, one column per attacker, and in each
cell the proof that covers it (or the gap that remains).

## Attackers

Every proof names which of these it covers:

| Tag | Who | Capability |
|---|---|---|
| **S** | Stranger | Any signed-in account. Knows public ids and keys, publishes to any `u/{id}/inbox`. Has no conversation or handshake topic id. |
| **F** | Friend | Holds a live session and the friendship's `cv/` and `hs/` ids. Sends any frame there, well formed or not. |
| **SV** | Server / operator | Every HTTP answer, every topic, ordering, drops and delays, every prekey bundle, the directory. Includes the TLS edge (Cloudflare). |
| **N** | Network | On path. Reads, drops, replays and injects bytes. |
| **D** | Device | The disk image, the Keychain, a RAM dump after lock; or the device fully compromised at some point in time (state and long-term keys). |
| **Q** | Quantum | Breaks the classical primitives: X25519, Ed25519 and P-256. The post-quantum claim is that Q gains nothing on the end-to-end layer. |

A symbolic model's attacker is SV, which subsumes N and S. F is modelled as
accounts the attacker owns and that honest users befriend. D is modelled as
leaks of keys and state. Q is modelled by giving the attacker the classical
secrets.

## Coverage

Legend: ✅ proved here · 🔶 in progress (brief issued) · ⬜ not claimed (the
product does not claim it; stated in the docs) · — not applicable.

| Part | S | F | SV / N | D | Q | Where |
|---|---|---|---|---|---|---|
| Sign-in proof (P4) | ✅ | ✅ | ✅ | ✅ | — (HQC only) | `proverif/first_contact.pv` Q7 |
| Init and prekeys (P1) | ✅ | ✅ | ✅ verified key · ⬜ TOFU (attack found, documented) | ✅ forward secrecy | — (HQC only) | `proverif/first_contact.pv` Q1–Q4 |
| Committed prekeys (v3): the bundle served for a pinned id | ✅ | ✅ | ✅ only a key the id's owner made (Q10) · ✅ forward secrecy once the period's key is deleted, any bundle (Q8; v2 fails it: `first_contact_v2_control.pv`) | ⬜ a leaked device state opens a later init with no one-time key (Q9, the documented cost) | — (HQC only) | `proverif/first_contact.pv` Q8–Q10, `cryptoverif/init_fs_committed.cv` |
| Handshake v3 (P2) | ✅ | ✅ | ✅ | ✅ | — | `proverif/first_contact.pv` Q5–Q6, `handshake_v1.pv` |
| Ratchet, 3 steps (P3) | ✅ | ✅ | ✅ | ✅ FS, PCS, KCI bounds | — | `proverif/ratchet.pv` |
| Ratchet, **any number** of steps; turn rule, crossing steps, skipped keys, commit-after-authentication, chain-id memory | 🔶 | 🔶 | 🔶 | 🔶 | — | Tamarin, brief F1 |
| First-contact **state**: glare (lower id keeps), replay without a one-time prekey, one-time consumption, challenge bounds, proven-transcript memory | 🔶 | 🔶 | 🔶 | 🔶 | — | Tamarin, brief F2 |
| **Computational** security of init, handshake, sign-in and a ratchet step (bounds, not symbolic) | ✅ | ✅ | ✅ | ✅ forward secrecy, PCS | — (classical reductions: HQC IND-CCA2, HKDF as a PRF) | `cryptoverif/`, with negative controls |
| Session credentials: signing-key registration, refresh, MQTT CONNECT proof | ✅ | ✅ | ✅ N · ⬜ a bad TLS edge (attack found, documented) | ✅ | ⬜ Ed25519 forged (attack found: access control only) | `proverif/access.pv` C1–C4 |
| CONNECT replay (spent nonce) | 🔶 | 🔶 | 🔶 | 🔶 | — | Tamarin, brief F2 |
| Topic capabilities (`cv/`, `hs/` ids) | ✅ | ⬜ a friend holds them (by design) | ✅ N | ✅ | ✅ | `proverif/access.pv` C5–C6 |
| Receipts | ✅ | ✅ | ✅ | ✅ | — | messages on the ratchet's chains: `proverif/ratchet.pv` R10–R12 |
| hqn/1 transport (Noise pqNK, hybrid) | ✅ | — | ✅ pinned key | ✅ · ⬜ msg1 forward secrecy and replay (attacks found, documented in `noise.rs`) | ✅ holds if X25519 **or** HQC holds | `proverif/hqn.pv` H1–H13, `hqn_weak.pv` |
| Storage at rest (sealed state, sessions, messages, pending frames, tags) | — | — | — | ✅ D1–D5 with the Keychain intact · ⬜ rollback (EN-7) | ✅ P-256 alone opens no message · ⬜ a pending frame's envelope (documented) | `proverif/at_rest.pv` S1–S11, `at_rest_tags.pv` |
| Media blobs and pointers (key commitment, STREAM segments, pointer hash) | ✅ | ✅ a dishonest sender's blob opens to one content (M4) | ✅ R2 serves any bytes | ✅ a leaked pointer reveals its file but cannot change it (M3) | — (symmetric only; the pointer rides the ratchet) | `proverif/media.pv` M1–M4, with controls |
| Groups by pairwise fan-out (who wrote what where, who may add a member, who reads) | ✅ no member writes as another, no message crosses groups (G1, G4) | ✅ a dishonest member adds nobody (G2) | ✅ the server adds nobody (G2), and reads nothing (G3) | — (the pairwise sessions' leaks: `ratchet.pv`) | — (symmetric only; every copy rides the ratchet) | `proverif/groups.pv` G1–G4, with controls; written ahead of the code |
| Byte codecs (frame, handshake, `lp`, padding, MQTT): no panic, canonical, round trip | 🔶 | 🔶 | 🔶 | — | — | Kani, brief F6 |
| Model ↔ code correspondence, every model | 🔶 | 🔶 | 🔶 | 🔶 | 🔶 | review, brief F7 |
| Metadata: who talks to whom, sizes, timing | ⬜ | ⬜ | ⬜ (the server holds the friend graph: `apps/site` "what the server holds") | ⬜ | ⬜ | not claimed |
| Endpoint compromise while unlocked | — | — | — | ⬜ | — | not claimed |

## Layout

| Directory | Tool | Runs with |
|---|---|---|
| `proverif/` | ProVerif 2.05 | `nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh` |
| `tamarin/` | Tamarin 1.12 (F1, F2) | `nix shell --inputs-from . nixpkgs#tamarin-prover -c formal/tamarin/run.sh` |
| `cryptoverif/` | CryptoVerif 2.12 (F3) | `nix shell --inputs-from . nixpkgs#cryptoverif -c formal/cryptoverif/run.sh` |
| `core/*/src` `#[cfg(kani)]` | Kani (F6) | `cargo kani` in `core/` |

Each tool's directory has its own `expected/` results and `run.sh`, and its
own CI job, report-only. A row turns ✅ when its proof is merged and its
expected results are pinned. Every model is written by hand from the code:
checking each one against the code is the F7 row, still open.
