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
| rav1d | https://github.com/memorysafety/rav1d | 1.1.0 | BSD-2-Clause | decodes received AV1 videos, in the sandbox |
| rav1e | https://github.com/xiph/rav1e | 0.8.1 | BSD-2-Clause, with the AOMedia Patent License 1.0 | encodes the videos the user sends |
| Symphonia (core, common, metadata, AAC codec) | https://github.com/pdeljanov/Symphonia | 0.6.1 | MPL-2.0 | decodes received AAC sound, in the sandbox |
| tract (core, data, linalg, tflite) | https://github.com/sonos/tract | 0.23.12 | MIT OR Apache-2.0 | runs the safety classifier |
| nsfw_model, MobileNetV2 224 × 224 TFLite export | https://github.com/GantMan/nsfw_model | release 1.2.0 (`mobilenet_v2_140_224.1.zip`, pinned by hash in `native/safety-model/package.nix`) | MIT | the on-device safety classifier's weights |

### Notices these licences ask for

- **The Independent JPEG Group (jpeg-encoder):** this software is based in part on the work of the Independent JPEG Group.
- **rav1d (BSD-2-Clause):**

  ```
  Copyright © 2018-2019, VideoLAN and dav1d authors
  Copyright © 2023-2024, VideoLAN, dav1d authors, and Internet Security Research Group
  All rights reserved.
  ```

- **rav1e (BSD-2-Clause):**

  ```
  Copyright (c) 2017-2023, the rav1e contributors
  All rights reserved.
  ```

  Both are under these terms:

  ```
  Redistribution and use in source and binary forms, with or without
  modification, are permitted provided that the following conditions are met:

  1. Redistributions of source code must retain the above copyright notice, this
     list of conditions and the following disclaimer.

  2. Redistributions in binary form must reproduce the above copyright notice,
     this list of conditions and the following disclaimer in the documentation
     and/or other materials provided with the distribution.

  THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
  ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
  WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
  DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
  ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
  (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
  LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
  ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
  (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
  SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
  ```

  rav1e also comes with the Alliance for Open Media Patent License 1.0 (`PATENTS` in the crate).
- **Symphonia (MPL-2.0):** used unmodified. Its source, under the Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/), is at the upstream repository above, at tag `v0.6.1`.
- **nsfw_model (MIT):** Copyright (c) 2020 The nsfw_model Developers, under the MIT licence (the text is in `LICENSE.md` in that repository). The weights are a fine-tune of MobileNetV2.
