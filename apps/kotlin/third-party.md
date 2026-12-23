# Third-party components in the Kotlin app

| Component | Licence | Use |
|---|---|---|
| Jetpack Compose, AndroidX Activity (Google) | Apache-2.0 | the UI |
| AndroidX Media3: ExoPlayer, UI, Transformer (Google) | Apache-2.0 | plays received videos, exports the videos the user sends |
| Kotlin standard library, kotlinx.coroutines (JetBrains) | Apache-2.0 | the language and the shell's thread |
| Firebase Cloud Messaging (Google) | Android SDK terms; started only with this build's Firebase settings | the content-free wake |
| OkHttp, Okio (Square) | Apache-2.0 | HTTP, the WebSocket, certificate pinning |
| JNA (Java Native Access) | Apache-2.0 (or LGPL-2.1) | loads the core's library, as the uniffi bindings need |
| the HQChat core (`core/`) | AGPL-3.0, linked under the maintainer's copyright ([LICENSING.md](../../LICENSING.md)) | everything cryptographic |

Test-only: JUnit 4 (EPL-1.0), AndroidX Test, OkHttp MockWebServer and okhttp-tls (Apache-2.0).

## Media components in the Rust core

Compiled into the core's library from crates.io at the versions in `core/Cargo.lock`, except the classifier, which the Android build packages as an asset. Every crate in their wider dependency tree carries a licence on `core/deny.toml`'s list (permissive licences and MPL-2.0), which CI enforces.

| Component | Upstream | Version | Licence | Use |
|---|---|---|---|---|
| zune-jpeg, zune-core | https://github.com/etemesi254/zune-image | 0.5.17, 0.5.5 | MIT OR Apache-2.0 OR Zlib | decodes received photos, in the sandbox |
| jpeg-encoder | https://github.com/vstroebel/jpeg-encoder | 0.7.1 | (MIT OR Apache-2.0) AND IJG | re-encodes photos before they are sent |
| mp4parse | https://github.com/mozilla/mp4parse-rust | 0.17.0 | MPL-2.0 | reads a video file's structure before the system's player gets it, in the sandbox |
| tract (core, data, linalg, tflite) | https://github.com/sonos/tract | 0.23.12 | MIT OR Apache-2.0 | runs the safety classifier |
| nsfw_model, MobileNetV2 224 × 224 TFLite export | https://github.com/GantMan/nsfw_model | release 1.2.0 (`mobilenet_v2_140_224.1.zip`, pinned by hash in `native/safety-model/package.nix`) | MIT | the on-device safety classifier's weights |

### Notices these licences ask for

- **The Independent JPEG Group (jpeg-encoder):** this software is based in part on the work of the Independent JPEG Group.
- **mp4parse (MPL-2.0):** used unmodified. Its source, under the Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/), is the crate's own, published at https://crates.io/crates/mp4parse/0.17.0, from the upstream repository above.
- **nsfw_model (MIT):** Copyright (c) 2020 The nsfw_model Developers, under the MIT licence (the text is in `LICENSE.md` in that repository). The weights are a fine-tune of MobileNetV2.
