# The HQC native library

HQC-256 comes from the upstream reference implementation, wrapped by
`native/hqc/src/low_wrap.c` (IND-CCA2 KEM: keypair from seed, encapsulate,
decapsulate, each returning a status and writing into caller-allocated
buffers). Every consumer builds it from the commit pinned in
`native/hqc/HQC_UPSTREAM.txt`, whose files are vendored in
`native/hqc/upstream/` so that no build fetches upstream, and every client reaches it through the Rust
core (`core/hqc-sys`), which compiles it for whatever target it is built for.

| Consumer | Built by | Result |
|---|---|---|
| Server, gateway, bot, CI, hosts | `nix build .#hqchat-node` (`core/hqchat-node/package.nix`), which compiles the prepared tree (`.#hqc.source`) into the core's Node addon | `lib/hqchat_node.node`, loaded through `HQCHAT_NODE` |
| Local server runs and the core's own tests | `core/hqchat-node/build.sh`, inside `nix develop` (`HQC_SOURCE`) | `core/hqchat-node/hqchat_node.node`, found by `services/common/src/core.ts` when `HQCHAT_NODE` is unset |
| The standalone library and its self-test | `nix build .#hqc` (`native/hqc/package.nix`) | `lib/libhqc_wrap.so`; no server program loads it any more |
| The Apple apps and the Swift test slices | `core/hqchat-ffi/build-apple.sh`, inside `nix develop .#apple` | `core/swift/HQChatCore/HQChatCoreFFI.xcframework`, never committed: built on each Mac, and by the Apple release workflow from the commit it ships (`release.sh` refuses any other build) |

Every build compiles the same bytes: `native/hqc/prepare-source.sh` turns the
pinned upstream tree into the compiled source (it guards the unused x86
intrinsics headers and adds the wrapper); `package.nix` runs it, and the core
builds from its output (`HQC_SOURCE`).

The Nix package runs a self-test (deterministic keys from a seed, round trips,
implicit rejection); the addon's build runs the core's known-answer tests, and
the server's unit suite checks them again through the addon
(`test/unit/hqc.test.ts`, `test/unit/core-addon.test.ts`), so a build that
computes anything different fails. The apps never call the C functions
themselves: Swift talks to the core.

## After a fresh clone, or a source bump

```bash
core/hqchat-node/build.sh                 # server and tests, inside nix develop
```

On a Mac, the Apple core package has to be built once before Xcode can build
the app (and again after every core change; `apps/apple/verify.sh` and the
scenarios' Apple step, `apps/apple/e2e/hqn-live/run.sh`, do it each run):

```bash
nix develop .#apple --command core/hqchat-ffi/build-apple.sh
```

It writes the xcframework, which git ignores, and regenerates the Swift
bindings in `core/swift/HQChatCore/Sources`, which are committed: a change
there belongs in the same commit as the core change that caused it. The Apple
release workflow builds the package itself and stops if the bindings it
generates differ from the committed ones.

## Moving to a new upstream commit

1. Update `REF` (the release tag) and `PINNED_COMMIT` in
   `native/hqc/HQC_UPSTREAM.txt`, then run `native/hqc/vendor.sh`, which
   replaces `native/hqc/upstream/` with that commit's `LICENSE`, `src/common`,
   `src/ref` and `lib`, and refuses a tag that points elsewhere. Commit the
   vendored files on their own, so the upstream diff is reviewed apart from
   ours; `native/hqc/vendor.sh --check` confirms they match upstream.
2. `nix build .#hqc` must pass its self-test and replay upstream's own
   known answers (`test/kat.c` over the first ten of
   `kats/ref/hqc-5/PQCkemKAT_32.rsp`, which `vendor.sh` copies). Only once
   those pass may the committed digests (`core/hqc/tests/kem.rs`,
   `npm run test:unit`) be pinned again; a new upstream that changes outputs
   changes every existing identity too.
3. Rebuild the core everywhere (`scripts/check.sh core`, and
   `core/hqchat-ffi/build-apple.sh` for the Apple package) and run the
   vectors: `cargo test` in `core/` and `npm run test:unit` in
   `services/server`.

The weekly `hqc-upstream.yml` workflow raises a notice when upstream has moved
past the pinned commit.
