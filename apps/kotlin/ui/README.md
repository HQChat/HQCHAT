# The shared screens

The Compose screens of the Android and desktop apps, compiled by each app
from this one source directory (`android/build.gradle.kts` and
`desktop/build.gradle.kts` add `ui/src`). Compose Multiplatform keeps the
`androidx.compose` package names, so the same files build against Android's
Compose and the desktop's.

What only one platform has, each app provides under the same name, in
package `hqchat.app.ui`:

| Function | Android | Desktop |
|---|---|---|
| `SystemBack(enabled, onBack)` | the back gesture (`BackHandler`) | Escape |

The screens read the app through `hqchat.app.Chat` (`shared/`) and nothing
else, so they run on a demo `Chat` in the UI tests of either app.
