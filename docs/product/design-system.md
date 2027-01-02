# hqchat — component reference

Every reusable piece of the interface, what it is for, its states, and the rule
for when to use it. Pairs with [user-journey.md](user-journey.md) (what a person
does).

Source of truth: `apps/apple/HQChat/Helpers/Design/` (tokens, backdrop,
headers, rows, identity marks, motion, controls, sheets) and
`HQChat/Helpers/StatusPresentation.swift` (state surfaces). None of it touches
app logic.

---

## 1. Foundations

### Colour — `HQColor` (`Design/Tokens.swift`)

Tokens only: no raw `Color(hex:)` in `Views/`. A new colour gets a name here
first.

| Token | Value | Use |
|---|---|---|
| `bgTop` / `bgBottom` | `#101116` / `#16171d` | screen gradient |
| `screen` | `#070809` | header and composer bars |
| `panel` | `#0a0b10` | raised panels |
| `green` / `greenBright` / `greenDeep` | `#16c46e` / `#1bd676` / `#0f7d49` | secure, primary action, you |
| `purple` / `purpleLight` | `#7b2ff7` / `#ac7dff` | identity, contacts |
| `warning` | `#ffb23b` | pending, unverified, caution |
| `danger` / `dangerLight` | `#ff5a3c` / `#ff8a72` | destructive, failed |
| `textPrimary` → `textFaint` | `#eef0f3` → `#9092a0` | the text ramp |
| `onGreen` | `#06140c` | ink on a green fill |
| `textOnCard`, `textOff` | `#cdcfd6`, `#8a8c96` | card body, disabled label |
| `inkOnGreenBubble` / `inkOnGreyBubble` | `#eafff4` / `#dfe1e8` | message text |
| `hairline`, `fillSoft` | white 10% / 4% | dividers, faint fills |
| `surface` / `surfaceBorder` | `#15161c` / white 12% | cards, list rows, bubbles: solid, so the backdrop's scanlines never run under text |
| `control` / `controlBorder` | `#22242d` / white 34% | the fill and outline of a neutral control |
| `controlOff` | `#1a1b21` | a disabled control's fill |
| `dangerFill` | `#3a0f0a` | a destructive control's fill |

**Contrast rule.** Every text token clears 6:1 on `surface` (the faintest,
`textFaint`, measures 6.1), and a disabled label (`textOff` on `controlOff`)
still clears 5:1: a control that is off must stay readable. `purple` measures
3.22 and stays a border or fill colour, never text; `purpleLight` measures
6.1 on `surface` and 5.0 on its own tint, and less on a tinted `control`, so
small violet text goes on `surface`.

**Size rule.** Nothing the app draws is smaller than 12 pt; body text is 15 to
17, a row title 17, a control label 15 or 16.

### Type — `HQFont`

Two voices, both scaling with Dynamic Type:

- `HQFont.mono(size, weight:)`: machine text (keys, timestamps, status,
  prompts, section labels).
- `HQFont.ui(size, weight:)`: prose (names, messages, explanations).

Sizes are design points at the default text size; `HQFont.scaled(_:)` applies
the reader's setting through `UIFontMetrics`, and is what a frame that must
keep pace with its text uses. Because `UIFontMetrics` reads UIKit's
content-size category, `ContentView` keys itself on `dynamicTypeSize`, which is
what makes a text-size change take effect.

### Shape and motion

Squares and hairlines. Rounded corners are the exception (avatars, a few
pills); corner brackets mark a selected card. The two perpetual animations,
the background bokeh and the cursor blink, hold still under
`accessibilityReduceMotion`.

### Sizes — `HQMetric`

| Token | Value | Use |
|---|---|---|
| `tap` | 44 | the smallest hit area of anything tappable |
| `primary` | 52 | the main action of a screen |
| `control` | 50 | secondary and destructive buttons, fields |
| `compact` | 36 | the drawn height of a button inside a row or card (its hit area is still 44) |
| `row` | 60 | the smallest row in a group |
| `gutter` | 16 | screen edge to content; headers, bars, cards, bubbles and the composer all start and end on it |

**Every control looks like a control.** A button is a key cap: a fill and an
outline, never bare text or a bare glyph. An icon-only control sits on a 44×44
square cap (`HQIconButton`). A setting that is on or off is a row that is
wholly the switch (`HQSwitchRow`). `UITests/testEveryControlIsBigEnoughToTap`
walks every screen and fails on any button under 44×44.

`.hqTapTarget(_:)` still exists for the rare control drawn outside these
styles.

### Voice

**Everything the app draws itself is lowercase**: tab labels, settings rows,
buttons, empty states, headers. Sentence case is for system surfaces (alerts,
share sheets, permission prompts), per Apple's HIG.

---

## 2. Chrome

### `HQPromptHeader` / `HQScreenHeader`

The top bar of the three tab roots.

```
hqchat:~/chats$ █                          [● SECURE ⌄]
```

`HQScreenHeader` is the app-level wrapper: the prompt and the connection chip.
**Props:** `path` (the screen name).

### `HQSubScreenHeader`

The same prompt one segment deeper, with a back cap (`‹`) on every pushed
screen (`contacts/add`, `contacts/<name>`, `settings/account`,
`settings/security`, `settings/diagnostics`) and a close cap (`×`,
`closes: true`) on every sheet (`contacts/<name>/verify`, `server`, `report`,
`profiles/new`).

**Rule:** pushed screens and sheets both wear this. Only alerts, share sheets
and permission prompts keep system chrome.

### `ConnectionStatusChip`

The connection as a terminal readout, a lit dot and a short code: `SECURE`,
`LINK..`, `AUTH..`, `DOWN`, `NO NET`, `ERROR`. It is always a button: it opens
the server sheet, which shows the state in words, the host, and **reconnect**
when a retry can help. macOS shows the same states as a round
`ConnectionStatusButton` in the toolbar.

### `HQRule`

The dashed separator used instead of `Divider`.

### `HQSearchField`

A boxed search field with a clear cap: the conversation search, add-contact
(with an `@` glyph, ASCII only) and the macOS sidebar search.

### Groups and rows (`Design/Rows.swift`)

`HQGroup` is a titled card of rows with an optional footer. Inside it:
`HQNavRow` (icon tile, title, subtitle, chevron or external-link mark),
`HQActionRow` (the same, as a button), `HQInfoRow` (label and value),
`HQSwitchRow` (title, subtitle, square switch; the whole row toggles) and
`HQRowDivider`. Settings, the contact screen, the server sheet and the report
sheet are built from these.

`hqList()` and `hqListRow()` give a `List` the same look: square rows on
`surface`, inset by the gutter, with their own hairline.

---

## 3. Rows

### `ContactRow`

One row, two jobs, selected by `style`:

| | `.conversation` (Chats) | `.contact` (Contacts) |
|---|---|---|
| Second line | last message, `you:` when ours | presence and encryption state |
| Trailing | arrival stamp, with the unread badge under it | invite action, if any |
| Chevron | none: the row opens the conversation | yes: the row opens the contact |
| Key stamp | no | yes, after the name |

The Chats list sorts by recency, the Contacts list by name. An unread badge
appears only where tapping opens the conversation.

**States:** invite sent (amber, **withdraw**) · wants to connect (violet,
**decline** and **accept** on a line of their own, each half the row wide) ·
accepted (presence and e2e) · unread (badge, brighter preview) · blocked
(**unblock**) · identity gone.

In Contacts, tapping an accepted, blocked or vanished row opens the contact
screen. Swipe actions stay as shortcuts; nothing is reachable only by a swipe.

### `ContactDetailView`

`contacts/<name>`: everything about one person, on one screen, reached from a
Contacts row or from the conversation header.

- identity card: avatar, `@handle`, the session status, the key id
- **message** (primary), or **read the conversation** when nothing can be sent
- `encryption`: the status in words, **verify safety number**, **rotate keys**,
  **reset secure session**
- `photos and videos`: two `HQSwitchRow`s
- `helper`: AI replies, when the contact is the bot
- `actions`: **report**, **block** / **unblock**, **remove contact**

Destructive rows confirm through one alert.

### `UserSearchRow`

A search result in add-contact. The trailing control follows
`ContactRelation`:

| Relation | Shows | Tappable |
|---|---|---|
| `.none` | green **add** key cap | yes |
| `.added` | green ✓ `added` | no |
| `.invited` | `invited` (amber) | no |
| `.awaitingYou` | `wants to connect` (violet) | no |
| `.you` | `you` | no |

### `ProfileRow`

An identity in the selector: avatar, `@handle`, creation date, key stamp. The
card is the select button; delete is a red cap beside it. The active profile
gets green corner brackets and an `in use` mark.

---

## 4. Conversation

### Header (`ChatHeader`)

One smooth bar with no boxes: the bar is the surface, and its controls are
bright 20 pt glyphs on it (`HQIconButton(bare: true)`), each 44 pt to hit and
with its ink on the same 16 pt gutter as the bubbles and the composer. Three
caps in a row read as a row of boxes.

- a green back chevron (iOS)
- the identity: avatar with presence, handle, status line. It opens the
  contact screen.
- a green settings glyph (`slider.horizontal.3`), which opens the same screen
  and is what says the contact has settings
- a white search glyph

The old `⋯` menu is gone, and everything it held (verify, photos and videos,
report) lives on the contact screen.

| Status | Meaning |
|---|---|
| `live · e2e · verified` (green) | a session exists and the safety number was verified |
| `live · e2e · not verified` (amber) | a session exists, not verified; never green |
| `e2e · on first message` | ready; sending opens the session |
| `e2e · reconnecting` | no session yet, and not ready |
| `blocked`, `identity gone` | nothing can be sent |

Above it, `ChatBanners`: verify the safety number (an empty, unverified
conversation), identity gone, blocked.

### `MessageBubble`

Square-cornered, 16 pt text, direction by fill: outgoing green 20% on the
right, incoming white 5% on the left, both over solid `surface`, each with a
1 pt border (`HQBubble.fill` / `.stroke`).
Below it: the time and, for outgoing, `sending` (clock), `sent` (check),
`queued` (amber clock: they were offline), `delivered` (filled green check) or
`failed` (red `not sent`, with a **retry** key cap). VoiceOver reads the pair as one phrase ("20:48, sent"). A long press on
a bubble offers **copy**, and on an incoming one **report**.

### `DaySeparator`

`──── today ────` whenever the calendar day changes: `today`, `yesterday`,
`mon 18 aug`, lowercase and localised.

### `ChatComposer`

```
[▧]  [ >  type a message…                    ]  [➤]
```

An attach cap, a boxed field that grows to five lines, and a solid green send
cap, disabled while empty or sending. A vanished or blocked contact gets a
read-only notice in its place, saying why nothing can be sent. There is no
"setting up" state: the session opens with the first message.

Media in the transcript follows the same rule as every control: the opt-in
card carries a violet key cap (**allow photos from @name**), a withheld or
flagged item a **show anyway** cap, and tap-to-load and play show an icon cap.

### `ReportSheet`

The message being reported (or a description of a conversation report), a
category chosen from rows with square radio marks, an optional note, a plain
statement of what will be uploaded, and "also block", checked by default. The
red **send report** button stays at the bottom of the sheet.

---

## 5. State surfaces

### `HQBanner`

A full-width strip for a condition with an action. Kinds: `.offline`,
`.reconnecting`, `.warning`, `.error`. It always carries a verb ("verify",
"choose", "retry"), drawn as a key cap in the banner's tint.

**Rule: place a banner by its scope.** Session-wide status (offline,
reconnecting, "@name is taken") is rendered once by `ConnectionBanner` and
`AppStatusBanners` in `MainAppView`, above the platform fork. Anything placed
inside one shell (`RootTabView` on iOS, `FriendListView` on macOS) exists on
that platform only, and nothing fails to compile to tell you.

A banner at the root cannot touch a shell's navigation, which is why
`AppState.showAccountSettings()` exists: iOS switches tab, macOS opens a sheet.

### `HQEmptyState`

Icon, lowercase title, one specific sentence saying what would put something
there, and where a next step exists, a button that takes it ("go to contacts",
"add contact"). **An empty conversation gets nothing**: the composer is
enough.

### `LoadingView`

Spinner plus what is happening ("connecting…").

### `.hqError(_:)`

The single presentation path for errors: anything that can fail routes here
rather than being logged and dropped.

---

## 6. Controls

| Style | Use | Height |
|---|---|---|
| `HQPrimaryButtonStyle` | the one main action on a screen (green fill) | 52 |
| `HQSecondaryButtonStyle` | neutral (`control` fill, `controlBorder` outline) | 50 |
| `HQDangerButtonStyle` | destructive (`dangerFill`, red outline) | 50 |
| `HQCompactButtonStyle(look:)` | a button inside a row, card or banner; looks `.primary`, `.neutral`, `.danger`, `.accent(colour)` | 36 drawn, 44 hit |
| `HQIconButton` | an icon-only control on a square cap, or `bare` (glyph only) inside a bar that is itself the surface; needs a `label` | 44 × 44 |
| `HQSwitchStyle` / `HQSwitchRow` | on or off; the whole row is the switch | row |

Every style draws its disabled state itself (`controlOff` fill, `textOff`
label), so a control that cannot be used still reads as a control.

`HQTextField`: a boxed field with a caret and an optional `@` prefix; the
outline lights green on focus (`hqFieldBox`), and the height scales with the
text. `HQFieldLabel`: uppercase mono section label, tinted with its section's
accent.

Destructive actions confirm through `alert`, not `confirmationDialog`, whose
cancel action iOS 26 never delivers.

---

## 7. Identity

`HQAvatar`: initials on a violet tile, with an optional presence dot. In a
row or a bar it is `flat` (an outline, no halo), so nothing spills over the
row's edge; the halo stays on the large avatar of a profile card.
`HQFingerprint.short(_:)`: the key as readable groups, always labelled
(`key a1b2 c3d4`). `HQLogoMark`, `HQWordmark`: brand marks, onboarding only.

---

## 8. Navigation

- **Tabs (iOS):** chats · contacts · settings, with badges; swipe left or right
  on a tab's root screen moves between them (`hqTabSwipe`).
- **Push:** conversation, contact, add-contact, account, security,
  diagnostics. Swipe right leaves any of them from anywhere on the screen.
- **Sheets:** key verification, server, report, new profile, each with the
  prompt header and a close cap. On macOS the contact screen is a sheet too.
- **Settings** groups: `you` (account, security), `privacy` (what is never
  sent, crash reports), `help and legal`, `advanced` (diagnostics).
- **New profile** is three numbered steps on one screen (username, protection,
  agreement); the bottom bar says what is still needed until **create
  profile** can be pressed.
- **macOS:** a sidebar of friends (or search results) beside the open
  conversation.

`hqSwipeNavigation(onBack:onForward:claims:)` is a simultaneous gesture with
conservative thresholds (≥ 90 pt horizontal, ≤ 55 pt vertical drift, 2:1
horizontal dominance), so list scrolling keeps short or diagonal drags.

**One drag, one result.** Two rules keep a swipe from doing two things:

- The gesture goes on one screen's own content, never around a `TabView` or a
  `NavigationStack`. Around those it also hears the screens pushed inside, and
  a swipe back out of add-contact used to change tab as well.
- A row with swipe actions claims its drags (`hqClaimsSwipe`, with the
  screen's `HQSwipeClaims`). Swiping a contact to remove it used to land on
  Settings.

`UITests` cover both, and that a tab root still swipes to its neighbour.

**Profile switching is hidden** (`Deployment.profileSwitching = false`) until
it is stable: no "switch profile" in Settings, no profile menu on macOS, no
second profile from the selection screen. First run still creates one profile,
and a device that already holds several still lists them to get in.

---

## 9. Adding something new

1. Does a component here already cover it? Extend it with a prop before adding
   a sibling (`ContactRow`'s two styles exist for this reason).
2. Colour from `HQColor`, type from `HQFont`. No literals.
3. Lowercase if the app draws it; sentence case only on system surfaces.
4. A control? One of the styles in section 6: a fill, an outline, 44 pt to hit.
   Icon-only is `HQIconButton`, which requires its label.
5. An action must be reachable by a visible control; a swipe, a long press or
   a menu may only be a shortcut to it.
6. A decorative icon beside text that already says it? `.accessibilityHidden(true)`.
7. An animation that repeats? Gate it on `accessibilityReduceMotion`.
8. A new state needs a visible, worded state, not a disabled control.

---

## 10. On Android

The same design, drawn in Compose in `apps/kotlin/ui/src/hqchat/app/ui`
(`Design.kt`, `Rows.kt`, `Icons.kt`): one product on both phones. The names
map one to one.

| Here | Compose |
|---|---|
| `HQColor`, `HQMetric` | `HQColor`, `HQMetric` |
| `HQPrimaryButtonStyle` | `PrimaryButton` |
| `HQSecondaryButtonStyle`, `HQDangerButtonStyle` | `OutlineButton`, `OutlineButton(danger = true)` |
| `HQCompactButtonStyle` | `InlineAction` (a tint, or none for the neutral key) |
| `HQIconButton` (`solid`, `bare`) | `IconControl` (`solid`, `bare`); the way back is `BackControl` |
| `HQTextField` | `LineField` |
| `HQGroup`, `HQRowDivider`, `HQIconTile` | `Group`, `RowDivider`, `IconTile` |
| `HQActionRow`, `HQSwitchRow` | `ActionRow`, `SwitchRow` |
| `hqCard` | `Modifier.card` |
| `ContactDetailView` | `ContactScreen` |

What differs, and why:

- **48 dp to hit, not 44 pt.** `HQMetric.tap` is Android's own minimum. Every
  control is drawn that large either way, and `ControlsTest` walks the screens
  to hold it.
- **No swipe between tabs and no swipe actions on rows.** The edge swipe is
  the system's way back, so a drag has one meaning already. Everything a
  swipe reaches on iOS is a row on the contact's screen.
- **The conversation header has no search glyph**: the Android app has no
  search in a conversation yet. The bar is otherwise the same: a green chevron
  back, the contact (which opens their screen), a green settings glyph that
  does the same.
- **Settings are one screen** of groups, with no account and security
  sub-screens: there is nothing more to put on them yet.
- **Icons are drawn** (`Icons.kt`, on a 24-unit grid) instead of SF Symbols.
- **One profile.** There is no profile switching to hide.
