# Third-party components in the Kotlin app

| Component | Licence | Use |
|---|---|---|
| Jetpack Compose, AndroidX Activity (Google) | Apache-2.0 | the UI |
| Kotlin standard library, kotlinx.coroutines (JetBrains) | Apache-2.0 | the language and the shell's thread |
| Firebase Cloud Messaging (Google) | Android SDK terms; started only with this build's Firebase settings | the content-free wake |
| OkHttp, Okio (Square) | Apache-2.0 | HTTP, the WebSocket, certificate pinning |
| JNA (Java Native Access) | Apache-2.0 (or LGPL-2.1) | loads the core's library, as the uniffi bindings need |
| the HQChat core (`core/`) | AGPL-3.0, linked under the maintainer's copyright ([LICENSING.md](../../LICENSING.md)) | everything cryptographic |

Test-only: JUnit 4 (EPL-1.0), AndroidX Test, OkHttp MockWebServer and okhttp-tls (Apache-2.0).
