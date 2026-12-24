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

## The look

The iOS app's design, component for component: `docs/product/design-system.md`
(section 10 maps the names). The rules the device tests hold the screens to
(`ControlsTest`):

- every control has a fill and an outline, and is at least `HQMetric.tap`
  (48 dp) either way; a small key (`InlineAction`) is drawn 36 dp tall inside
  a 48 dp target
- a switch is its whole row (`SwitchRow`), a setting or an action is a row as
  wide as its card (`ActionRow`)
- nothing about a contact hides behind a glyph or a menu: the conversation's
  header opens the contact's screen (`ContactScreen`), which holds the safety
  number, the session reset, what they may send, report, block and remove
- a group reads the same way (`Groups.kt`, `GroupPages.kt`): its
  conversation's header opens the group's screen (`GroupScreen`), and a
  member's row there opens that member's screen (`GroupMemberScreen`), contact
  or not
- headers, cards, bubbles and the composer share one 16 dp gutter, and no text
  is under 12 sp
