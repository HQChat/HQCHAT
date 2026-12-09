# Log review

Alerts catch what someone thought of in advance. The review is a person
reading a summary of each host's logs once a week, so the rest gets noticed
too: a sign-in nobody remembers, a secret changing outside a deploy, a unit
that fails every night.

## Running it

Every host (app, mqtt, sim) has `hqcat-log-review`. It reads that host's own
journal, which holds everything, with real addresses. Better Stack
([logs](logs.md)) holds pseudonyms and only a few days.

```bash
ssh root@<app host> hqcat-log-review
```

```bash
ssh root@<mqtt host> hqcat-log-review
```

```bash
ssh root@<sim host> hqcat-log-review
```

It covers the last 7 days. After an incident, or after missing a week, give the
start: `hqcat-log-review --since 2026-12-01` or `--since "14 days ago"`.

The output contains IP addresses and account details. Keep it off the public
repository, its issues and its pull requests.

## What to look at

| Section | Normal | Act on |
|---|---|---|
| SSH sign-ins | Yours and the deploy's, from addresses you know, with keys in `admin.sshKeys` | Any sign-in you cannot account for: treat the host as compromised. Replace the admin keys and the host's secrets, and rebuild it ([deploy](deploy.md)) |
| SSH attempts refused | Background scanning from many addresses | One address with thousands of attempts: check it is not one of your own tools retrying with a wrong key |
| sudo | Nothing (operators sign in as root) | Anything |
| System switches | One per deploy or rollback, at times you deployed | A switch at a time nobody deployed |
| Secret bundle changes | `updated <name>` right after a deploy that changed secrets | A change with no deploy; any `refusing`, `the bundle …` or `no age identity` line |
| Units that failed | None | Any: read `journalctl -u <unit>` around the time |
| Out-of-memory kills | None | Any: the host's size, or a leak |
| Outbound traffic refused | None, or a few to an address a dependency moved to | Repeated refusals to one address: something on the host is calling out where it should not |
| Broker watch alerts | None | Any still open: [debugging](debugging.md) |
| Sim objectives missed | None | See [sim alerts](sim.md#alerts) |
| Sign-in proof warnings | A few: clients with stale state | A sudden rise: someone trying keys against accounts |
| Errors by unit | A handful of known lines | A new line, or a known one far more often than last week |
| Changes auditd watched | `hqcat-secrets` by the bundle sync after a deploy, and at boot; `system-profile` at each switch | Any change to `sshd` or `admin-keys`, or a secrets or profile change not done by the sync or a switch |
| Units failed now | None | Any |

Errors are grouped with numbers and long hex replaced (`N`, `…`), so one
recurring error is one line with its count.

## Recording it

Write down the date, the hosts and anything you acted on, somewhere private (not
this repository). A week with nothing to note is still a line. That record is
what shows the logs were reviewed, not only stored.
