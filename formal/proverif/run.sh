#!/usr/bin/env bash
# Runs every ProVerif model and compares its results with expected/<model>.txt.
#
#   formal/proverif/run.sh                 every *.pv here
#   formal/proverif/run.sh ratchet         one model
#   KEM=kem_ideal formal/proverif/run.sh   the KEM library (lib/<KEM>.pvl)
#   UPDATE=1 formal/proverif/run.sh        rewrite the expected files (review the diff!)
#
# A model that needs more libraries than primitives and the KEM lists them,
# one name per line (e.g. "noise" for lib/noise.pvl), in <model>.libs.
#
# ProVerif comes from the flake's pinned nixpkgs, as CI runs it:
#   nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh
#
# A result line is "RESULT <query> is true|false|cannot be proved". ProVerif
# numbers its variables (m_4, h_3); the numbers are stripped before comparing,
# so renaming inside a model does not count as a change of result.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
kem="${KEM:-kem_ideal}"
models=("$@")
if [ ${#models[@]} -eq 0 ]; then
  for f in *.pv; do models+=("${f%.pv}"); done
fi

command -v proverif >/dev/null || {
  echo "proverif not on PATH: nix shell --inputs-from . nixpkgs#proverif -c $0" >&2
  exit 2
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
status=0
for model in "${models[@]}"; do
  log="$work/$model.log"
  start=$SECONDS
  libs=(-lib lib/primitives -lib "lib/$kem")
  if [ -f "$model.libs" ]; then
    while read -r extra; do
      [ -n "$extra" ] && libs+=(-lib "lib/$extra")
    done <"$model.libs"
  fi
  if ! proverif "${libs[@]}" "$model.pv" >"$log" 2>&1; then
    echo "✗ $model: proverif failed"
    tail -20 "$log"
    status=1
    continue
  fi
  grep '^RESULT' "$log" | sed -E 's/([A-Za-z])_[0-9]+/\1/g' >"$work/$model.txt"
  if [ "${UPDATE:-0}" = 1 ]; then
    cp "$work/$model.txt" "expected/$model.txt"
    echo "↻ $model: expected/$model.txt rewritten"
  elif diff -u "expected/$model.txt" "$work/$model.txt"; then
    echo "✓ $model: $(wc -l <"$work/$model.txt" | tr -d ' ') results as expected ($((SECONDS - start)) s)"
  else
    echo "✗ $model: results differ from expected/$model.txt"
    status=1
  fi
done
exit $status
