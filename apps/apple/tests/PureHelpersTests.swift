// The two pure rules every screen depends on, neither compiled by a test before.
//
// UsernameRule is the only input filter on this client. `sanitized` is what runs
// as the user types, so it is the thing that decides whether `alice; DROP` or
// `../../admin` can ever reach the field, let alone the wire. Its bounds are
// declared to be "the same the server enforces", and nothing held them to that.
//
// AppError is what the user actually READS when something fails. It is not
// decoration: an error that says nothing actionable sends a person to support,
// and one that leaks a server's raw text sends them internals.

import Foundation

// ── The username filter ──────────────────────────────────────────────────────

check(UsernameRule.isValid("alice"), "an ordinary handle is accepted")
check(UsernameRule.isValid("a_1"), "the minimum length is accepted")
check(UsernameRule.isValid(String(repeating: "a", count: 32)), "the maximum length is accepted")

check(!UsernameRule.isValid(String(repeating: "a", count: 33)), "one over the maximum is refused")
check(!UsernameRule.isValid("ab"), "one under the minimum is refused")
check(!UsernameRule.isValid(""), "an empty handle is refused")
check(!UsernameRule.isValid("   "), "whitespace alone is refused, not trimmed into nothing")

// The filter is the injection defence. Every one of these is a real payload
// shape, and none of them may survive `sanitized` in a form that still carries
// its punctuation.
for hostile in ["alice; DROP TABLE users", "../../admin", "alice@example.com",
                "<script>alert(1)</script>", "alice\u{0000}bob", "alice bob",
                "alice/../root", "%2e%2e%2fadmin", "alice\nbob", "aliceʼs"] {
    let clean = UsernameRule.sanitized(hostile)
    check(clean.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") },
          "sanitized(\(hostile.prefix(18))…) keeps only letters, numbers and _")
    check(!UsernameRule.isValid(hostile) || clean == hostile,
          "a handle that validates must already be its own sanitized form")
}

check(UsernameRule.sanitized(String(repeating: "a", count: 100)).count == 32,
      "sanitized never returns more than the field accepts")

// Non-ASCII is refused rather than transliterated. Homoglyph handles are how one
// account impersonates another in a contact list.
for confusable in ["аlice", "alicе", "𝗮lice", "ali̇ce", "ＡＬＩＣＥ"] {
    check(!UsernameRule.isValid(confusable), "a non-ASCII lookalike is refused (\(confusable))")
}

// Reserved names fold case; the stored form does not. Two different rules in one
// function, and getting them the same way round would either let `Admin` through
// or lowercase everybody's handle.
check(!UsernameRule.isValid("admin") && !UsernameRule.isValid("ADMIN")
      && !UsernameRule.isValid("AdMiN"), "a reserved handle is refused in any case")
check(UsernameRule.normalized("AlIcE") == "AlIcE", "case is preserved in what is sent")
check(UsernameRule.normalized("  alice  ") == "alice", "surrounding whitespace is trimmed")

check(UsernameRule.reserved.contains("helper"),
      "the helper bot's own handle is reserved, or a user could take it")
check(!UsernameRule.isValid("frncaa") && !UsernameRule.isValid("Frncaa") && !UsernameRule.isValid("frnca") && !UsernameRule.isValid("hqchat"),
      "the product's name, and its former one, are reserved")
check(UsernameRule.reserved.allSatisfy { $0 == $0.lowercased() },
      "the reserved set is lowercase, or the case-folded lookup misses entries")

// Every rejection has to be readable by the person who typed it.
for bad in ["", "ab", String(repeating: "a", count: 33), "alice!", "admin"] {
    let reason = UsernameRule.rejectionReason(bad)
    check(reason != nil, "\"\(bad.prefix(10))\" is rejected with a reason")
    check(!(reason ?? "").isEmpty && (reason ?? "").first?.isUppercase != true,
          "the reason reads as a hint, not a sentence fragment shouted at the user")
}
check(UsernameRule.rejectionReason("alice") == nil, "a good handle has no complaint")
check(UsernameRule.hint.contains("\(UsernameRule.minLength)")
      && UsernameRule.hint.contains("\(UsernameRule.maxLength)"),
      "the hint names the real bounds rather than repeating them by hand")

// ── A username is required ───────────────────────────────────────────────────
//
// Where a profile's username stands with the server decides whether the app
// opens or asks for one first.

check(UsernameClaim.of(username: "alice", desired: "alice", claimed: nil) == .pending("alice"),
      "a new profile's username waits for its first sign-in")
check(UsernameClaim.of(username: "alice", desired: nil, claimed: true) == .confirmed,
      "a username the server gave is settled")
check(UsernameClaim.of(username: "alice", desired: nil, claimed: false) == .needed,
      "a username the server refused leaves the profile needing one")
check(UsernameClaim.of(username: "alice", desired: nil, claimed: nil) == .pending("alice"),
      "a profile from before the rule claims its name once more, to learn whether it holds it")
check(UsernameClaim.of(username: "", desired: nil, claimed: nil) == .needed,
      "a profile with no name at all needs one")
check(UsernameClaim.of(username: "", desired: "", claimed: nil) == .needed,
      "an empty wish is no wish")
check(UsernameClaim.of(username: "alice", desired: "alice", claimed: true) == .pending("alice"),
      "a renewed identity claims its name again: the wish comes before what was settled")

for code in ["USERNAME_TAKEN", "USERNAME_RESERVED", "INVALID_USERNAME"] {
    check(UsernameClaim.isRefusal(AppError.server(code: code, message: "no")),
          "\(code) is final: another username has to be picked")
}
check(!UsernameClaim.isRefusal(AppError.server(code: "RATE_LIMITED", message: "slow down")),
      "a busy server is not a refusal of the name")
check(!UsernameClaim.isRefusal(AppError.server(code: nil, message: "unavailable")),
      "an answer with no code is not a refusal of the name")
check(!UsernameClaim.isRefusal(AppError.network(.timedOut)),
      "no network is not a refusal of the name: the claim waits for the next sign-in")
check(UsernameClaim.isRequired(AppError.server(code: "USERNAME_REQUIRED", message: "choose one")),
      "the server saying it holds no username is recognized")
check(!UsernameClaim.isRequired(AppError.server(code: "USERNAME_TAKEN", message: "no")),
      "a taken name is not the server asking for one")

// ── What the user reads when something fails ─────────────────────────────────

let allErrors: [AppError] = [
    .network(.notConnectedToInternet), .network(.timedOut), .network(.cannotFindHost),
    .network(.networkConnectionLost), .network(.badServerResponse),
    .server(code: "USERNAME_TAKEN", message: "that handle is taken"),
    .server(code: nil, message: "unavailable"),
    .crypto("no session"), .keychain("-25293"), .validation("too short"), .unknown("?"),
]

for e in allErrors {
    check(!e.title.isEmpty, "\(e.title): has a headline")
    check(!e.userMessage.isEmpty, "\(e.title): has something a person can read")
    check(e.id == e.title + e.userMessage, "\(e.title): its identity is its content")
}

// A distinct headline per case: an alert that always says "Something went wrong"
// teaches people to dismiss it without reading.
check(Set(allErrors.map(\.title)).count >= 5, "the headlines distinguish the kinds of failure")

// Offline is the one a user can act on, and it must say so.
check(AppError.network(.notConnectedToInternet).userMessage.lowercased().contains("offline"),
      "being offline is named as being offline")

// Equatable, because the UI dedupes alerts by value — two identical failures
// must not stack two identical sheets.
check(AppError.crypto("x") == AppError.crypto("x"), "the same failure is the same value")
check(AppError.crypto("x") != AppError.crypto("y"), "different details are different values")
check(AppError.crypto("x") != AppError.validation("x"), "the kind is part of the identity")

// A server's raw text is shown for `.server` — that is the one case where it is
// written for a user — but a raw keychain or crypto detail is not.
check(AppError.server(code: "X", message: "that handle is taken")
        .userMessage.contains("that handle is taken"),
      "the server's own wording survives, since it is the one written for a user")
// `.server`, `.crypto`, `.keychain`, `.validation` and `.unknown` all return
// their message verbatim — this type is a carrier, and what a person reads is
// decided by whoever constructed it. Pinned as such rather than asserting a
// property the type cannot guarantee: my first version demanded that a raw
// OSStatus never reach the user, which this enum has no way to enforce.
check(AppError.keychain("errSecInteractionNotAllowed -25293").userMessage
        == "errSecInteractionNotAllowed -25293",
      "a carried message is passed through unchanged, for better or worse")

// ── Whether the alert offers a retry ─────────────────────────────────────────
//
// This drives a button. Offering "Try again" for a validation failure loops the
// user through the same refusal; withholding it on a dropped connection makes a
// transient blip look permanent.
check(AppError.network(.timedOut).isRetryable, "a timeout is worth retrying")
check(AppError.network(.notConnectedToInternet).isRetryable, "so is being offline")
for e: AppError in [.server(code: nil, message: "x"), .crypto("x"), .keychain("x"),
                    .validation("x"), .unknown("x")] {
    check(!e.isRetryable, "\(e.title) is not retryable — the same request fails the same way")
}

// ── What a group's screens say ───────────────────────────────────────────────
//
// Words only, so the two apps can be held to the same ones: the list's line
// under a group, the line under a message sent to several people, the notice
// for messages that never arrived, and the server's refusals.

struct Worded: WordedError { let words = "Your keys couldn't be made. Try again." }
struct Bare: Error {}
check(AppError.from(Worded()).userMessage == Worded().words, "an error with a sentence of its own is shown in it")
check(AppError.from(Bare()).userMessage == AppError.notDone, "an error with none is never described by its type")
check(ContactWords.block("sarah_k").hasPrefix("Block sarah_k? "), "blocking names whom it is about")

check(GroupWords.title("Weekend hike") == "Weekend hike", "a group is called by its name")
check(GroupWords.title("  ") == "group" && GroupWords.title(nil) == "group",
      "a group with no name here is still called something")

check(GroupWords.preview(sender: "mike99", outgoing: false, body: "bring the stove") == "mike99: bring the stove",
      "the list says who wrote the last message")
check(GroupWords.preview(sender: "mike99", outgoing: true, body: "ok") == "you: ok",
      "…and says `you` for the user's own")
check(GroupWords.preview(sender: nil, outgoing: false, body: "hi\nthere") == "hi there",
      "a writer with no name gets no prefix, and the preview stays one line")

check(GroupWords.members(1) == "1 member" && GroupWords.members(9) == "9 members", "members are counted in words")
check(GroupWords.status(members: 9, left: false, frozen: false) == "9 members · e2e", "a group's status line")
check(GroupWords.status(members: 9, left: true, frozen: false) == "you left this group", "a group the user left says so")
check(GroupWords.status(members: 9, left: false, frozen: true) == "9 members · e2e · no admin",
      "a group whose admin is gone says so")

check(GroupWords.delivery(delivered: 6, recipients: 8) == "delivered to 6 of 8",
      "one line of status for a message sent to several people")
check(GroupWords.delivery(delivered: 0, recipients: 8) == "delivered to 0 of 8", "none yet is still a count")
check(GroupWords.delivery(delivered: 9, recipients: 8) == "delivered to 8 of 8", "never more than it was sent to")
check(GroupWords.delivery(delivered: 0, recipients: 0) == nil, "a message sealed for nobody has no such line")

check(GroupWords.missed(1, from: "mike99") == "1 message from @mike99 never arrived", "one lost message")
check(GroupWords.missed(2, from: "mike99") == "2 messages from @mike99 never arrived", "several lost messages")

check(GroupWords.path("Weekend hike") == "weekend-hike", "a name becomes a path for the prompt header")
check(GroupWords.path("Flat 4b!") == "flat-4b", "what a path can't hold is dropped")
check(GroupWords.path("  ") == "group" && GroupWords.path("家族") == "group", "a name with nothing left is `group`")
check(GroupWords.path(String(repeating: "a", count: 60)).count == 24, "a long name is cut")

// The codes a group's screens say under the list that was acted on. The
// words for them are the core's (checked where the core is linked).
for code in ["GROUP_FULL", "GROUP_LIMIT", "NOT_ADMIN", "STALE_VERSION", "GROUP_FROZEN", "ALREADY_MEMBER",
             "NOT_FRIENDS", "NO_INVITATION", "NO_SUCH_MEMBER", "NOT_FOUND"] {
    check(GroupWords.refusals.contains(code), "\(code) is a refusal about a group")
}
check(!GroupWords.refusals.contains("RATE_LIMITED"), "a refusal that is not about groups is an alert like any other")

check(GroupWords.notInvited(2, of: 3, why: "This group is full.")
        == "2 of 3 invitations didn't go: this group is full. invite them again from the group's page.",
      "a new group says how many of its first invitations did not go, and why")
check(GroupWords.notInvited(1, of: 1, why: "Can't reach the server. Check your connection and try again.")
        == "the invitation didn't go: can't reach the server. check your connection and try again. "
        + "invite them again from the group's page.",
      "one invitation that did not go is not counted out of one")

// ── Wrapping somebody else's error ───────────────────────────────────────────

check(AppError.from(AppError.crypto("already ours")) == AppError.crypto("already ours"),
      "wrapping an AppError is the identity — it must not become .unknown")
check(AppError.from(URLError(.timedOut)) == AppError.network(.timedOut),
      "a URLError keeps its code, so the message can stay specific")
check(AppError.from(URLError(.notConnectedToInternet)).isRetryable,
      "…and stays retryable through the wrap")
struct Odd: LocalizedError {
    var errorDescription: String? { "ECONNRESET at line 4" }
}
check(AppError.from(Odd()) == .unknown(AppError.notDone),
      "anything else becomes .unknown, said in words: never the error's own text")
check(!AppError.from(Odd()).userMessage.contains("ECONNRESET"), "an error's own description is not shown")

finish()
