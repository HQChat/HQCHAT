# core

The HQChat core in Rust: one implementation of the protocol and the client,
linked by the iOS, macOS, Android, Linux and Windows apps (uniffi) and by the
server (napi). The design is in
[docs/architecture/multiplatform.md](../docs/architecture/multiplatform.md);
the flow of one message through it in
[docs/architecture/core-wiring.md](../docs/architecture/core-wiring.md).

| Crate | Holds |
|---|---|
| `hqc-sys` | the HQC-256 C build and its raw FFI; the only crate allowed `unsafe` |
| `hqc` | the safe HQC-256 KEM |
| `hqchat-protocol` | the wire protocol: ids, topics, payload encryption, frames, ratchet, handshake, proofs, hqn/1, hqh/1 framing and stream, MQTT |
| `hqchat-engine` | the client as a sans-IO `Engine`: commands in, `Effect`s out, `KeyVault` and `Store` callbacks; sign-in, friends, prekeys, the broker session over hqn/1 or WSS, conversations, state sealed at rest |
| `hqchat-node` | the server's binding (napi): the protocol functions, the hqn/1 gateway, the `Engine` for the bot |
| `hqchat-ffi` | the apps' binding (uniffi, Swift and Kotlin); what it generates is the Swift package `core/swift/HQChatCore` and the Gradle build `core/kotlin` |
| `hqchat-vault-desktop` | the desktop `KeyVault` (Windows, Linux): a TPM key behind Windows Hello or its own PIN, else a key sealed under a passphrase (Argon2id), also bound to DPAPI or the Secret Service where there is one |
| `hqchat-desktop` | the Linux and Windows apps' library: the engine and the desktop vault in one, the vault's Kotlin bindings in `core/kotlin/hqchatcore-desktop` (`hqchat-desktop/build-host.sh`) |
| `hqchat-media-sandbox` | runs media jobs on other people's bytes in a confined child process, one per job: the request and response frames, the `hqchat-media-worker` binary (seccomp allow-list, Landlock, resource limits on Linux) with its jobs (JPEG to RGBA through zune-jpeg without SIMD, text cleaning), the app's supervisor with its deadline, and the checks on what a worker sends back |
| `hqchat-verdict` | a test tool: the Rust side of the differential fuzzers in `services/server/test/fuzz` |

## Safety rules

Speed never buys a weaker guarantee. The lints in `Cargo.toml` enforce these
rules, and CI fails on any warning:

- **`unsafe` lives in `hqc-sys` only.** It has four calls into C, each over
  fixed-size arrays and each with a `SAFETY` comment. Every other crate
  forbids `unsafe`, except the two bindings, which deny it: napi's and
  uniffi's macros generate `unsafe` under their own `allow`.
- **Library code never panics on input.** No `unwrap`, `expect`, `panic!`,
  indexing or slicing. Bytes from the network or the disk go through
  `hqchat_protocol::wire::Reader`, whose every read returns an error instead
  of running past the end.
- **No silent truncation or wrapping.** Lengths go on the wire through
  `try_from`, never `as`. Arithmetic on counters and clocks is checked or
  explicitly saturating/wrapping, and release builds keep overflow checks.
- **Secrets are wiped.** Key types implement `ZeroizeOnDrop` and print as
  `…`. HKDF output is `Zeroizing`. After every HQC call, the C side zeroes
  the stack it used (about 205 KiB at peak).
- **Errors are not dropped.** A store write that fails reaches the app as
  `Effect::StorageFailed`, and a failed OS random generator fails the
  operation.
- **A panic never crosses a binding.** Every `Engine` call runs under
  `catch_unwind` and the FFI crates build with `panic = "unwind"`, so a bug
  becomes an error in Swift or Node, never undefined behaviour.
- **What rests on disk does not rest on P-256 alone.** `state` (the
  identity, prekey secrets, the directory, the data key) is sealed under the
  hardware key's ECDH joined with a 256-bit state secret the vault keeps;
  slot names hold no friend id or message id (`hqchat-engine/src/persist.rs`).
- **The C is hardened.** HQC compiles with stack protector, fortified libc,
  stack-clash probes (Linux), zero-initialized locals, zeroed call-used
  registers, and CET or BTI/PAC landing pads (`/GS` and `/guard:cf` on
  MSVC). None of these change what the code computes.
- **Dependencies are audited.** `cargo deny check` refuses RustSec
  advisories, yanked crates, licences AGPL cannot carry, and sources other
  than crates.io.

Tests may unwrap, index and use plain arithmetic: `clippy.toml` exempts
`#[test]` functions, and `scripts/check.sh core` relaxes those lints in a
second pass that covers test helpers.

Everything runs inside `nix develop`, which provides the toolchain and
`HQC_SOURCE`, the prepared HQC tree the build compiles:

```bash
cd core && cargo test
```

The full gate (format, both lint passes, `cargo deny`, every test, the Node
addon), which CI runs on every pull request, is:

```bash
scripts/check.sh core
```

The Swift package for the apps is built on a Mac (`nix develop .#apple
--command core/hqchat-ffi/build-apple.sh`, which `apps/apple/verify.sh` runs);
its generated bindings are committed and must match what the core generates.
The Android library and Kotlin bindings are built the same way, in `nix
develop .#android` (`core/hqchat-ffi/build-android.sh`; `scripts/check.sh
android` builds and tests them, `scripts/check.sh android-device` on an
emulator from `scripts/android-emulator.sh`).
See [the HQC library runbook](../docs/runbooks/hqc-native-library.md).

AGPL-3.0, like the server ([LICENSING.md](../LICENSING.md)).
