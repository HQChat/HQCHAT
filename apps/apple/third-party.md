# Third-party licences

`LICENSE.md` beside this file covers the app code this project wrote (see
`LICENSING.md` at the root for the rest of the repository). It does not cover
the components below, which were written by other people and carry their own
terms. Each entry names the exact upstream revision so the claim can be checked
rather than taken.

---

## HQC reference implementation

| | |
|---|---|
| **Where it lives** | Source not vendored: `native/hqc/package.nix` fetches it at build time; `native/hqc/HQC_UPSTREAM.txt` pins it. The Apple apps get it compiled inside the Rust core's static libraries (`core/swift/HQChatCore/HQChatCoreFFI.xcframework`), which are built from source and never committed. |
| **Upstream** | https://gitlab.com/pqc-hqc/hqc |
| **Revision** | `3a0f86f84f6cb9c90729f038828a6e5f7df8634f` (Nix hash `sha256-uBlMOtCz7c8ZA+ldPXuaHendLR3/wCVWgiND2ssEcVE=`) |
| **Licence** | Public domain (SPDX: `LicenseRef-PublicDomain`), per the upstream `LICENSE` at that revision |
| **Modified by this project?** | Yes, at build time only; see below |

The upstream `LICENSE` reads, in full:

> This software is released into the public domain.
>
> You are free to use, modify, and distribute this software for any purpose,
> with or without fee, and without any warranty.
>
> This project incorporates third-party code from the FIPS202 implementation
> used in the PQClean project, which is itself based on public domain code:
>
> - crypto_hash/keccakc512/simple/ from http://bench.cr.yp.to/supercop.html by Ronny Van Keer
> - TweetFips202 by Gilles Van Assche, Daniel J. Bernstein, and Peter Schwabe (https://twitter.com/tweetfips202)
>
> All of the included code is believed to be in the public domain.

The algorithm is the work of the HQC submission team: Carlos Aguilar Melchor,
Nicolas Aragon, Slim Bettaieb, Loïc Bidoux, Olivier Blazy, Jurjen Bos,
Jean-Christophe Deneuville, Arnaud Dion, Philippe Gaborit, Jérôme Lacan,
Edoardo Persichetti, Jean-Marc Robert, Pascal Véron and Gilles Zémor. Public
domain removes the legal obligation to credit them; it does not remove the
reason to.

**Local modifications.** No algorithm code is changed. `native/hqc/package.nix`
does two things to the fetched tree, both visible in that file:

1. It wraps each `#include <…intrin.h>` (x86 intrinsics headers that the
   reference C includes but does not use) in `#if defined(__i386__) ||
   defined(__x86_64__)`, so the tree compiles for ARM.
2. It adds this project's wrapper (`native/hqc/src/`: `low_wrap.c`,
   `wrapper.h`, `hqc_portability.h`), which exports
   `hqc_kem_{keypair,enc,dec}_wrap`. The wrapper is this project's code, under
   AGPL-3.0 with the rest of `native/`.

`core/hqchat-ffi/build-apple.sh` compiles the Apple targets, through the Rust
core (`core/hqc-sys`), from that same patched tree (`nix build .#hqc.source`).

---

## Swift packages

One row per package linked into a shipped build, as pinned in
`HQChat.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`.

| Component | Upstream | Version | Licence |
|---|---|---|---|
| sentry-cocoa | https://github.com/getsentry/sentry-cocoa | 9.25.0 (`d27a0ddf0cd1bc90ab038f5781fddc39b894430e`) | MIT |

No other package is linked. The tests, the e2e harness and the fuzzers use only
Apple frameworks and the sources above.

---

## Media components in the Rust core

Compiled into the core's library from crates.io at the versions in `core/Cargo.lock`, except the classifier, which `build-apple.sh` installs in the HQChatCore package as a resource. Every crate in their wider dependency tree carries a licence on `core/deny.toml`'s list (permissive licences and MPL-2.0), which CI enforces.

| Component | Upstream | Version | Licence | Use |
|---|---|---|---|---|
| zune-jpeg, zune-core | https://github.com/etemesi254/zune-image | 0.5.17, 0.5.5 | MIT OR Apache-2.0 OR Zlib | decodes received photos, in the sandbox |
| jpeg-encoder | https://github.com/vstroebel/jpeg-encoder | 0.7.1 | (MIT OR Apache-2.0) AND IJG | re-encodes photos before they are sent |
| rav1d | https://github.com/memorysafety/rav1d | 1.1.0 | BSD-2-Clause | decodes received AV1 videos, in the sandbox |
| rav1e | https://github.com/xiph/rav1e | 0.8.1 | BSD-2-Clause, with the AOMedia Patent License 1.0 | encodes the videos the user sends |
| Symphonia (core, common, metadata, AAC codec) | https://github.com/pdeljanov/Symphonia | 0.6.1 | MPL-2.0 | decodes received AAC sound, in the sandbox |
| tract (core, data, linalg, tflite) | https://github.com/sonos/tract | 0.23.12 | MIT OR Apache-2.0 | runs the safety classifier |
| nsfw_model, MobileNetV2 224 × 224 TFLite export | https://github.com/GantMan/nsfw_model | release 1.2.0 (`mobilenet_v2_140_224.1.zip`, pinned by hash in `native/safety-model/package.nix`) | MIT | the on-device safety classifier's weights |
| wasm2c runtime (`wasm-rt`, from WABT) | https://github.com/WebAssembly/wabt | 1.0.41, as packaged by Nixpkgs | Apache-2.0 | runs the iOS media sandbox in-process (`core/hqchat-media-wasm-host`) |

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
- **nsfw_model (MIT):** Copyright (c) 2020 The nsfw_model Developers, under the MIT terms quoted in full below for sentry-cocoa, with that copyright line. The weights are a fine-tune of MobileNetV2.
- **wasm2c runtime (Apache-2.0):** Copyright 2018 WebAssembly Community Group participants. Licensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Distributed on an "AS IS" basis, without warranties or conditions of any kind. The runtime files are compiled unmodified. The worker's C translation is generated from this project's code.

---

## Compiled artefacts in this repository

None. The core's static libraries
(`core/swift/HQChatCore/HQChatCoreFFI.xcframework`, which contain the HQC code
above) are built from source by `core/hqchat-ffi/build-apple.sh`, inside
`nix develop .#apple`: on a developer's Mac by `apps/apple/verify.sh`, and for
every App Store upload by the Apple release workflow, on its own runner from
the commit it ships. They are `.gitignore`d, and `apps/apple/release.sh`
refuses to archive without a build of the current commit. The Swift bindings
generated with them (`core/swift/HQChatCore/Sources/HQChatCore/HQChatCore.swift`)
are committed as text, and the release fails if they differ from what the
core generates.

---

## Full licence texts

### sentry-cocoa (MIT)

```
The MIT License (MIT)

Copyright (c) 2015 Sentry

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The HQC reference implementation is public domain and needs no licence text;
its upstream notice is quoted above.

---

## Keeping this accurate

- Update this file in the **same commit** that adds, removes or bumps a
  dependency.
- Record commit SHAs, not branch names. A branch is not a provenance claim.
- Re-check upstream licences on every bump — projects relicense.
- When a vendored component is patched, the patch belongs in the tree as a
  patch file, so the diff against upstream stays visible.

Questions or corrections: <support@martinrougeron.me>.
