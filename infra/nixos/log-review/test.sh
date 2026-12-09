#!/usr/bin/env bash
# The journal part of hqcat-log-review against a fixed journal: fixture.jsonl
# (as `journalctl -o json` writes it) must review to expected.txt exactly.
# After a deliberate change, regenerate expected.txt with the same command and
# read the diff.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
review() { jq -nr --arg host test-host --arg since "7 days ago" -f "$here/review.jq" "$@"; }

diff -u "$here/expected.txt" <(review "$here/fixture.jsonl")
# An empty journal still gives every section.
[[ "$(review </dev/null | grep -c '^  none$')" == 11 ]] || {
  echo "an empty journal does not review to eleven empty sections" >&2
  exit 1
}
echo "log review: ok"
