# Storage at rest (`at_rest.pv`, `at_rest_tags.pv`)

Two models of what the core stores on the device
(`core/hqchat-engine/src/persist.rs`,
[`e2ee-protocol.md`](../../docs/architecture/e2ee-protocol.md) "At rest on the
device"). They follow the conventions of [`README.md`](README.md) and run with
the others:

```bash
nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh at_rest at_rest_tags
```

Both take under two seconds.

| File | Covers | Source in the code |
|---|---|---|
| `lib/device.pvl` | P-256 ECDH, ECIES to the device key, the state seal, slot names and tags, the stored records | `persist.rs`, `ports.rs` `KeyVault` |
| `at_rest.pv` | Secrecy and integrity of `state`, `session/`, `msg/` and `pending/` against every device attacker | `persist.rs`, `core.rs` `save_state`, `open_state`, `convo.rs` `store_pending`, `drain_pending`, `engine.rs` `lock` |
| `at_rest_tags.pv` | Slot names do not say who the user talks to (observational equivalence) | `persist.rs` `SlotNames` |

## The model

- **The disk is the public channel.** Every blob the app writes is output with
  its slot name. Every blob the app reads is an input. So the attacker holds a
  disk image at every moment, and it also writes the disk: it swaps, rolls
  back, moves and forges blobs.
- **The hardware key is never output.** The app reaches it only as
  `ecdh(d, ·)`, once per opening, as `KeyVault::agree` does. Sealing uses the
  public key alone.
- **One device**: one contact, one session written twice, one stored message,
  and one frame that arrived while locked. The readers (the unlock, a read
  under the data key, the drain of pending frames) are replicated, so the
  attacker presents any blob at any slot, any number of times.

## Attackers

Each is a leak that the attacker triggers, in any combination. An event marks
each leak, and every result names the leaks it depends on.

| | Holds | In the model |
|---|---|---|
| D1 | the disk image | everything on the channel |
| D2 | D1 and the Keychain item | `LeakKeychain`: the state secret |
| D3 | D1 and the memory of the locked app | `RamDump`: the slot-name key and the friend directory, which `Engine::lock` keeps (`engine.rs:127`, `core.rs:112`, `:135`). `Unlocked` is dropped and wiped |
| D4 | D1 and a break of P-256 (Q) | `QBreak`: the hardware key itself. This also covers anyone who could call the hardware ECDH, which is weaker |
| D5 | writes the disk | always on |

## Results

**Bold** marks an expected attack.

| # | Property | Result |
|---|---|---|
| sanity | The unlock opens the latest state. The session and the message open. The frame kept while locked is drained and read | reachable |
| S1 | No message, session secret, identity secret or data key reaches the attacker unless it has **both** the state secret and a break of P-256. This covers D1 to D5, alone and in every other combination | true |
| S2 | **With both, everything opens** (the leaks are effective) | **false** |
| S3 | The topic of a frame kept while locked reaches the attacker only through a break of P-256, or from the directory in memory | true |
| S4 | **A break of P-256 alone opens the envelope of a pending frame** and shows its topic. The message inside stays closed (S1). Documented: `persist.rs:12` | **false** |
| S5 | **D3: the memory of a locked app holds the slot-name key.** Kept by design (`persist.rs:52`). It opens no blob (S1), but it links slot names to friend ids and message ids | **false** |
| S6 | Short of opening `state`, only that memory gives the slot-name key | true |
| S7 | Under the data key, a record opens at a slot only if it was sealed for that slot. A session or a message moved to another slot name does not open | true |
| S8 | The frame kept at one slot does not open at another, unless the attacker knows the record and seals it again (the check is live: reachable then) | true |
| S9 | With the Keychain intact, the app adopts a `state` only as the app sealed it. A blob sealed to the device key alone does not open as `state` | true |
| S10 | `state` never opens as a pending frame | true |
| S11 | **Rollback: an older `state`, or an older session, still opens after a newer one was written.** Known and accepted (EN-7) | **false** |
| T1 (`at_rest_tags.pv`) | Two stores whose contacts differ are indistinguishable, to D1 with the state secret (D2) and to D1 with P-256 broken (D4) | true |

In T1 the attacker knows every candidate: the contact ids, the message ids
and texts, the topics and the frames. What stays equal on both sides is what
the design leaves in clear: how many contacts and messages there are, and the
time of each.

## Assumptions and abstractions

- **Perfect primitives**: HKDF is a random oracle, AES-256-GCM is an ideal
  AEAD, and P-256 is a prime-order group with the Diffie-Hellman equation only.
- **The hardware tier.** The state secret is independent of the device key, as
  on the Secure Enclave with the Keychain. The software vault (the bot, the
  tests) is not modelled.
- **Slot names are data constructors.** The four prefixes differ and every
  field has a fixed width, so the encoding is unambiguous. This is sound.
- **Tags are not truncated.** The code keeps 16 bytes of each tag. Collisions
  are outside a symbolic model.
- **No AES-GCM IV**, as in `lib/primitives.pvl`. In T1 no record is sealed
  twice at one slot, so nothing repeats that an IV would hide.
- **Q is the hardware key given away.** Every ephemeral secret follows from
  it, because each blob carries its ephemeral public key.
- **The equivalence is passive.** The attacker of T1 reads the disk and does
  not write it. `at_rest.pv` covers the writer.

## Not covered

- What the app writes after it adopts a `state` read from the disk. The
  readers under the data key use the data key of the genuine state.
- An attacker inside the unlocked app, and the memory of an unlocked app (not
  claimed: `formal/README.md`).
- Deleting blobs, sizes, and the number and times of slots, which are in clear
  by design.
- Deleting a profile (the key pair and the state secret are destroyed), and
  the legacy import.
- The Apple shell around the vault: the Keychain access classes and the
  lifetime of the authenticated context are read from the code, not proved.
