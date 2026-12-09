#!/usr/bin/env bash
# hqcat-log-review [--since <time>]: what a reviewer reads in this host's logs,
# grouped and counted (docs/runbooks/log-review.md). The journal part is
# review.jq; this adds what auditd watched and the units failed right now.
# Installed on every role by infra/nixos/modules/log-review.nix, which sets
# HQCAT_LOG_REVIEW_JQ. Run as root.
set -euo pipefail

usage="usage: hqcat-log-review [--since <time>]   (default \"7 days ago\"; any time journalctl takes)"
since="7 days ago"
case "${1:-}" in
  "") ;;
  --since) since="${2:?$usage}" ;;
  -h | --help)
    echo "$usage"
    exit 0
    ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
start="$(date -d "$since" '+%s')" || {
  echo "not a time: $since" >&2
  exit 2
}

journalctl --since "@$start" -o json --no-pager |
  jq -nr --arg host "$(uname -n)" --arg since "$(date -u -d "@$start" '+%Y-%m-%d %H:%M UTC')" -f "${HQCAT_LOG_REVIEW_JQ:?}"

# The watches are read from the loaded rules, so a key added in hardening.nix
# is reviewed without a change here.
echo
echo "Changes auditd watched (the last 5 of each)"
mapfile -t keys < <(auditctl -l | grep -o -- '-k [^ ]*' | cut -d' ' -f2 | sort -u)
if [[ ${#keys[@]} -eq 0 ]]; then
  echo "  no audit watches loaded"
fi
read -r day time < <(LC_ALL=C date -d "@$start" '+%m/%d/%Y %H:%M:%S')
for key in "${keys[@]}"; do
  events="$(LC_ALL=C ausearch -k "$key" -ts "$day" "$time" --format text 2>/dev/null || true)"
  if [[ -z "$events" ]]; then
    echo "  $key: none"
  else
    echo "  $key: $(wc -l <<<"$events")"
    tail -n 5 <<<"$events" | sed 's/^/    /'
  fi
done

echo
echo "Units failed now"
mapfile -t failed < <(systemctl --failed --plain --no-legend --no-pager)
if [[ ${#failed[@]} -eq 0 ]]; then echo "  none"; else printf '  %s\n' "${failed[@]}"; fi
