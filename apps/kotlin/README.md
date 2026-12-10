# HQChat for Android (Kotlin)

The Android app, around the Rust core as the Apple app is
([docs/architecture/multiplatform.md](../../docs/architecture/multiplatform.md)).

| Module | What |
|---|---|
| `shared` | the shell around the core: the effect loop, the file store, the transports, the view models. Plain JVM, so its tests run on the host against a host build of the core |
| `android` | the app: Compose UI, the Keystore vault, FCM |

The core comes from the included build [`core/kotlin`](../../core/kotlin)
(its Kotlin bindings and the AAR with the `.so` for each ABI).

```bash
nix develop .#android
core/hqchat-ffi/build-android.sh      # once after a clone and after every core change
scripts/check.sh android              # builds, JVM tests, Android lint
scripts/android-emulator.sh           # a headless emulator, then:
scripts/check.sh android-device       # the instrumented tests on it
```

PolyForm Strict 1.0.0 ([LICENSE.md](LICENSE.md)); third-party components in
[third-party.md](third-party.md).
