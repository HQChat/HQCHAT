#!/usr/bin/env bash
# Runs every CryptoVerif game and compares its results with expected/<game>.txt.
#
#   formal/cryptoverif/run.sh                 every *.cv here
#   formal/cryptoverif/run.sh signin          one game
#   UPDATE=1 formal/cryptoverif/run.sh        rewrite the expected files (review the diff!)
#   KEEP=dir formal/cryptoverif/run.sh        keep the full logs (the games, the proofs) in dir
#
# CryptoVerif comes from the flake's pinned nixpkgs, as CI runs it:
#   nix shell --inputs-from . nixpkgs#cryptoverif -c formal/cryptoverif/run.sh
#
# The library is CryptoVerif's own default.cvl followed by lib/hqchat.cvl.
#
# An expected file holds two kinds of line:
#   RESULT Proved <query> up to probability <bound>     a proof, with its bound
#   RESULT Could not prove <query>                      a negative control (README)
# The bound is part of what is compared: a change of bound is a change of result.
# The "time" terms inside a bound are kept symbolic by CryptoVerif (time_1, …);
# their definitions are in the log.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
games=("$@")
if [ ${#games[@]} -eq 0 ]; then
  for f in *.cv; do games+=("${f%.cv}"); done
fi

command -v cryptoverif >/dev/null || {
  echo "cryptoverif not on PATH: nix shell --inputs-from . nixpkgs#cryptoverif -c $0" >&2
  exit 2
}
bin="$(command -v cryptoverif)"
bin="$(readlink -f "$bin" 2>/dev/null || realpath "$bin")"
stock="${CRYPTOVERIF_LIB:-${bin%/bin/*}/libexec/default.cvl}"
[ -f "$stock" ] || {
  echo "CryptoVerif's default.cvl not found at $stock: set CRYPTOVERIF_LIB" >&2
  exit 2
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat "$stock" lib/hqchat.cvl >"$work/lib.cvl"
status=0
for game in "${games[@]}"; do
  log="$work/$game.log"
  start=$SECONDS
  # CryptoVerif exits non-zero when a query is left unproved; a negative
  # control does that on purpose, so the exit code is not the verdict.
  cryptoverif -lib "$work/lib" -o "$work" "$game.cv" >"$log" 2>&1 || true
  [ -n "${KEEP:-}" ] && mkdir -p "$KEEP" && cp "$log" "$KEEP/$game.log"
  if ! grep -q '^RESULT' "$log"; then
    echo "✗ $game: cryptoverif gave no result"
    tail -20 "$log"
    status=1
    continue
  fi
  grep '^RESULT' "$log" | grep -v '^RESULT time' >"$work/$game.txt"
  if [ "${UPDATE:-0}" = 1 ]; then
    mkdir -p expected
    cp "$work/$game.txt" "expected/$game.txt"
    echo "↻ $game: expected/$game.txt rewritten"
  elif diff -u "expected/$game.txt" "$work/$game.txt"; then
    echo "✓ $game: $(wc -l <"$work/$game.txt" | tr -d ' ') results as expected ($((SECONDS - start)) s)"
  else
    echo "✗ $game: results differ from expected/$game.txt"
    status=1
  fi
done
exit $status
