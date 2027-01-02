//! What a person reads when an action fails, and what a report can be
//! about: one table for every app, so a refusal reads the same on each and
//! no server code or status is shown as it came.

use crate::effect::Action;

/// One thing a report can be about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReportCategory {
    /// What goes to the server, as `ReportInput::reason`.
    pub id: &'static str,
    /// What the person reads.
    pub label: &'static str,
}

/// The categories the server takes, in the order a screen lists them.
pub const REPORT_CATEGORIES: [ReportCategory; 6] = [
    ReportCategory {
        id: "harassment",
        label: "harassment or bullying",
    },
    ReportCategory {
        id: "spam",
        label: "spam or a scam",
    },
    ReportCategory {
        id: "sexual",
        label: "sexual content",
    },
    ReportCategory {
        id: "violence",
        label: "violence or threats",
    },
    ReportCategory {
        id: "csae",
        label: "child sexual abuse or exploitation",
    },
    ReportCategory {
        id: "other",
        label: "something else",
    },
];

/// The server could not be reached.
pub const UNREACHABLE: &str = "Can't reach the server. Check your connection and try again.";
/// No answer came in the time an app waits.
pub const NO_ANSWER: &str = "The server didn't answer. Try again.";
/// The keys are locked.
pub const LOCKED: &str = "Unlock Frncaa to do that.";
const BUSY: &str = "Too many requests. Wait a moment and try again.";
const SERVER_TROUBLE: &str = "The server had a problem. Try again in a moment.";
const NOT_DONE: &str = "That couldn't be done. Try again.";

fn on_a_group(action: Action) -> bool {
    matches!(
        action,
        Action::GroupCreate
            | Action::GroupInvite
            | Action::GroupCancel
            | Action::GroupAccept
            | Action::GroupDecline
            | Action::GroupRemove
            | Action::GroupHandOver
            | Action::GroupLeave
    )
}

/// What a code means when the action was on a group.
fn group_words(code: &str) -> Option<&'static str> {
    Some(match code {
        "GROUP_FULL" => "This group is full.",
        "GROUP_LIMIT" => "You're in as many groups as an account can be.",
        "NOT_ADMIN" => "Only the group's admin can do that.",
        "STALE_VERSION" => "The group just changed. Try again.",
        "GROUP_FROZEN" => "This group has no admin any more, so it can't change.",
        "ALREADY_MEMBER" => "They're already in the group.",
        "NOT_FRIENDS" => "Only a contact of yours can be invited.",
        "NO_INVITATION" => "That invitation is no longer there.",
        "NO_SUCH_MEMBER" => "They're not in the group any more.",
        "NOT_FOUND" | "NO_GROUP" => "That group is no longer there.",
        "ADMIN_MUST_HAND_OVER" => "Make someone else the admin before you leave.",
        "SELF_REMOVE" => "To go, leave the group.",
        "SELF_HANDOVER" => "You're the admin already.",
        _ => return None,
    })
}

/// What a code means whatever the action.
fn code_words(code: &str) -> Option<&'static str> {
    Some(match code {
        "USER_NOT_FOUND" | "NOT_FOUND" => "No account with that username.",
        "USERNAME_TAKEN" => "That username is already taken. Try another.",
        "USERNAME_RESERVED" => "That username is reserved. Try another.",
        "INVALID_USERNAME" => "That username isn't allowed. Try another.",
        "USERNAME_REQUIRED" => "Choose a username first.",
        "ALREADY_FRIENDS" => "You're already connected.",
        "SELF_INVITE" => "You can't invite yourself.",
        "SELF_BLOCK" => "You can't block yourself.",
        "FRIEND_LIMIT" => "The contact limit has been reached.",
        "NOT_FRIENDS" | "NOT_A_MEMBER" | "NO_CONVERSATION" => {
            "You're not connected with that person."
        }
        "UNKNOWN_IDENTITY" | "UNKNOWN_PEER" => "That account is no longer there.",
        "NO_PREKEYS" => "They haven't finished setting up yet. Try again in a moment.",
        "RATE_LIMITED" => BUSY,
        "LOCKED" => LOCKED,
        "NOT_REPORTABLE" => "Only a message they sent can be reported.",
        "MEDIA_DISABLED" | "STORAGE_UNAVAILABLE" => "Files can't be sent right now.",
        "UPGRADE_REQUIRED" => "This version of Frncaa is too old. Update the app.",
        "BANNED" => "This account has been suspended.",
        _ => return None,
    })
}

/// What to tell the person when `action` failed with `status` and `code`
/// (`Effect::ActionFailed`). A code this table does not know, and an answer
/// with none, are said by what kind of failure the status is: never the
/// code itself, never a number.
pub fn failure_words(action: Action, status: u16, code: &str) -> &'static str {
    if status == 0 && code.is_empty() {
        return UNREACHABLE;
    }
    let known = if on_a_group(action) {
        group_words(code).or_else(|| code_words(code))
    } else {
        code_words(code)
    };
    known.unwrap_or(match status {
        429 => BUSY,
        500.. => SERVER_TROUBLE,
        _ => NOT_DONE,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_that_was_not_reached_is_said_so() {
        assert_eq!(failure_words(Action::Invite, 0, ""), UNREACHABLE);
        // The core's own refusal has a code and status 0.
        assert_eq!(failure_words(Action::Report, 0, "LOCKED"), LOCKED);
    }

    #[test]
    fn a_code_reads_by_what_the_action_was_on() {
        assert_eq!(
            failure_words(Action::Invite, 404, "NOT_FOUND"),
            "No account with that username."
        );
        assert_eq!(
            failure_words(Action::GroupAccept, 404, "NOT_FOUND"),
            "That group is no longer there."
        );
        assert_eq!(
            failure_words(Action::GroupInvite, 403, "NOT_FRIENDS"),
            "Only a contact of yours can be invited."
        );
        assert_eq!(
            failure_words(Action::Block, 403, "NOT_FRIENDS"),
            "You're not connected with that person."
        );
        // A code that is not about groups reads the same on a group.
        assert_eq!(
            failure_words(Action::GroupCreate, 403, "USERNAME_REQUIRED"),
            "Choose a username first."
        );
    }

    #[test]
    fn a_code_nobody_wrote_words_for_is_never_shown_as_it_came() {
        for (status, code, words) in [
            (400, "INVALID_FIELD", NOT_DONE),
            (400, "", NOT_DONE),
            (401, "", NOT_DONE),
            (429, "", BUSY),
            (500, "INTERNAL", SERVER_TROUBLE),
            (503, "", SERVER_TROUBLE),
        ] {
            let said = failure_words(Action::Report, status, code);
            assert_eq!(said, words, "{status} {code}");
            assert!(!said.contains(char::is_numeric) && !said.contains('_'));
        }
    }

    #[test]
    fn every_action_and_every_known_code_has_words_of_its_own() {
        let actions = [
            Action::SignIn,
            Action::SetUsername,
            Action::Invite,
            Action::Accept,
            Action::Cancel,
            Action::Remove,
            Action::Block,
            Action::Unblock,
            Action::Report,
            Action::DeleteAccount,
            Action::RegisterPush,
            Action::PublishPrekeys,
            Action::GroupCreate,
            Action::GroupInvite,
            Action::GroupCancel,
            Action::GroupAccept,
            Action::GroupDecline,
            Action::GroupRemove,
            Action::GroupHandOver,
            Action::GroupLeave,
        ];
        let codes = [
            "GROUP_FULL",
            "GROUP_LIMIT",
            "NOT_ADMIN",
            "STALE_VERSION",
            "GROUP_FROZEN",
            "ALREADY_MEMBER",
            "NO_INVITATION",
            "NO_SUCH_MEMBER",
            "NO_GROUP",
            "ADMIN_MUST_HAND_OVER",
            "SELF_REMOVE",
            "SELF_HANDOVER",
        ];
        for action in actions {
            for code in codes {
                let said = failure_words(action, 409, code);
                assert_eq!(said == NOT_DONE, !on_a_group(action), "{action:?} {code}");
            }
            for code in [
                "USER_NOT_FOUND",
                "USERNAME_TAKEN",
                "USERNAME_RESERVED",
                "INVALID_USERNAME",
                "USERNAME_REQUIRED",
                "ALREADY_FRIENDS",
                "SELF_INVITE",
                "SELF_BLOCK",
                "FRIEND_LIMIT",
                "NOT_A_MEMBER",
                "NO_CONVERSATION",
                "UNKNOWN_IDENTITY",
                "UNKNOWN_PEER",
                "NO_PREKEYS",
                "RATE_LIMITED",
                "LOCKED",
                "NOT_REPORTABLE",
                "MEDIA_DISABLED",
                "STORAGE_UNAVAILABLE",
                "UPGRADE_REQUIRED",
                "BANNED",
            ] {
                assert_ne!(failure_words(action, 400, code), NOT_DONE, "{code}");
            }
        }
    }

    #[test]
    fn a_report_is_about_one_of_six_things_each_named_once() {
        let ids: Vec<_> = REPORT_CATEGORIES.iter().map(|c| c.id).collect();
        assert_eq!(
            ids,
            ["harassment", "spam", "sexual", "violence", "csae", "other"]
        );
        for c in REPORT_CATEGORIES {
            assert!(!c.label.is_empty() && c.label != c.id);
        }
    }

    // The server's own list, read from its source: a category added or
    // dropped there fails here until the apps' list follows.
    #[test]
    fn the_categories_are_the_ones_the_server_takes() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../services/server/src/server/db/reports.ts"
        );
        let source = std::fs::read_to_string(path).unwrap();
        let line = source
            .lines()
            .find(|l| l.contains("REPORT_CATEGORIES ="))
            .unwrap();
        let mut server: Vec<&str> = line.split('"').skip(1).step_by(2).collect();
        let mut ours: Vec<&str> = REPORT_CATEGORIES.iter().map(|c| c.id).collect();
        server.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, server);
    }
}
