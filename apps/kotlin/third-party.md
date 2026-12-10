# Third-party components in the Kotlin app

| Component | Licence | Use |
|---|---|---|
| Jetpack Compose, AndroidX Activity (Google) | Apache-2.0 | the UI |
| Kotlin standard library, kotlinx.coroutines (JetBrains) | Apache-2.0 | the language and the shell's thread |
| JNA (Java Native Access) | Apache-2.0 (or LGPL-2.1) | loads the core's library, as the uniffi bindings need |
| the HQChat core (`core/`) | AGPL-3.0, linked under the maintainer's copyright ([LICENSING.md](../../LICENSING.md)) | everything cryptographic |

Test-only: JUnit 4 (EPL-1.0), AndroidX Test (Apache-2.0).
