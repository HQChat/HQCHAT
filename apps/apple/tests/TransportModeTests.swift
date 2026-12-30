// The mode a profile chose, speed or hide: where it is kept, when it is used,
// and what the status says in hide mode. The choice is the person's and stays
// on the device; a build that does not offer it runs every profile in speed
// mode whatever is stored.

import Foundation

let suite = "transport-mode-tests-\(UUID().uuidString)"
let defaults = UserDefaults(suiteName: suite)!
defer { defaults.removePersistentDomain(forName: suite) }

let alice = UUID()
let bob = UUID()

// ── Kept per profile ───────────────────────────────────────────────────────

check(!TransportMode.hide(for: alice, offered: true, defaults: defaults), "a profile that chose nothing is in speed mode")

TransportMode.set(true, for: alice, defaults: defaults)
check(TransportMode.hide(for: alice, offered: true, defaults: defaults), "a profile that chose hide starts in hide")
check(!TransportMode.hide(for: bob, offered: true, defaults: defaults), "another profile keeps its own choice")
check(!TransportMode.hide(for: alice, offered: false, defaults: defaults),
      "a build that does not offer the choice runs in speed mode, whatever is stored")
check(TransportMode.hide(for: alice, offered: true, defaults: defaults), "and leaves the stored choice as it was")

TransportMode.set(false, for: alice, defaults: defaults)
check(!TransportMode.hide(for: alice, offered: true, defaults: defaults), "choosing speed is kept too")
check(defaults.object(forKey: TransportMode.key(alice)) == nil, "speed leaves nothing stored")

// ── Gone with the profile, and with the device's data ──────────────────────

TransportMode.set(true, for: alice, defaults: defaults)
TransportMode.set(true, for: bob, defaults: defaults)
TransportMode.forget(alice, defaults: defaults)
check(!TransportMode.hide(for: alice, offered: true, defaults: defaults), "a deleted profile's choice is gone")
check(TransportMode.hide(for: bob, offered: true, defaults: defaults), "the other profile's is not")

defaults.set("kept", forKey: "something.else")
TransportMode.set(true, for: alice, defaults: defaults)
TransportMode.forgetAll(defaults: defaults)
check(!TransportMode.hide(for: alice, offered: true, defaults: defaults) && !TransportMode.hide(for: bob, offered: true, defaults: defaults),
      "erasing the device forgets every profile's choice")
check(defaults.string(forKey: "something.else") == "kept", "and nothing that is not a mode")

// ── What the status says in hide mode ──────────────────────────────────────

check(TransportMode.code(.up) == "HIDDEN", "connected in hide mode reads HIDDEN")
check(TransportMode.code(.connecting) == "HIDE..", "connecting names the mode")
check(TransportMode.code(.down) == "HIDE DOWN", "so does a link that is down")
check(TransportMode.label(.up) == "Connected in hide mode · end-to-end encrypted", "spelled out for a screen reader")
check(TransportMode.label(.connecting) == "Connecting in hide mode…", "connecting, in words")
check(TransportMode.label(.down) == "Hide mode, disconnected", "down, in words")

// ── What the switch says each mode costs ───────────────────────────────────

check(TransportMode.cost(hide: false).contains("a network can tell which app this is"), "speed says what a network can tell")
check(TransportMode.cost(hide: true).contains("megabytes of data a minute"), "hide says what it costs")
check(TransportMode.noPrivateLink.hasPrefix("No private connection on this network."), "the notice says what is missing")
check(TransportMode.noPrivateLinkAfter == 20, "after twenty seconds without a link, not at the first failed attempt")

// ── The question asked before a profile is made ────────────────────────────

check(TransportMode.question == "Can your network be trusted?", "the first-run question")
check(TransportMode.trustedCost.hasPrefix("speed mode"), "yes is speed mode")
check(TransportMode.untrustedCost.hasPrefix("hide mode") && TransportMode.untrustedCost.contains("megabytes of data a minute"),
      "no is hide mode, and says what it costs")
check(!TransportMode.questionWhy.contains("HQChat"), "the question names no app")
check(TransportMode.answer(hide: true) == "network not trusted · hide mode", "the form shows a network that is not trusted")
check(TransportMode.answer(hide: false) == "network trusted · speed mode", "and one that is")

finish()
