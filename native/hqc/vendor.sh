#!/usr/bin/env bash
# Copies the HQC reference implementation at the commit pinned in
# HQC_UPSTREAM.txt into upstream/, or checks that upstream/ still holds
# exactly those bytes.
#
#   native/hqc/vendor.sh          replace upstream/ with the pinned commit's files
#   native/hqc/vendor.sh --check  exit 1 if upstream/ differs from them
#
# Only what the build reads is kept: LICENSE, src/common, src/ref and lib,
# byte for byte, and the first ten HQC-5 known answers of upstream's own KAT
# file (kats/PQCkemKAT_32.rsp), which test/kat.c replays. When REF is a tag,
# it must point at PINNED_COMMIT.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
pin() { sed -n "s/^$1=//p" "$here/HQC_UPSTREAM.txt"; }
repo="$(pin REPO)"
ref="$(pin REF)"
commit="$(pin PINNED_COMMIT)"
paths=(LICENSE src/common src/ref lib)

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git -C "$work" init -q fetch
git -C "$work/fetch" fetch -q --depth 1 "$repo" "$commit"
[[ "$(git -C "$work/fetch" rev-parse FETCH_HEAD)" == "$commit" ]] ||
  {
    echo "fetched commit is not $commit" >&2
    exit 1
  }

tagged="$(git ls-remote "$repo" "refs/tags/$ref^{}" | awk '{print $1}')"
if [[ -n "$tagged" && "$tagged" != "$commit" ]]; then
  echo "tag $ref is at $tagged, not $commit" >&2
  exit 1
fi

mkdir "$work/tree"
git -C "$work/fetch" archive FETCH_HEAD "${paths[@]}" | tar -x -C "$work/tree"
mkdir "$work/tree/kats"
git -C "$work/fetch" show FETCH_HEAD:kats/ref/hqc-5/PQCkemKAT_32.rsp |
  awk '/^count = 10$/ { stop = 1 } !stop' >"$work/tree/kats/PQCkemKAT_32.rsp"

if [[ "${1:-}" == "--check" ]]; then
  diff -r "$work/tree" "$here/upstream" >/dev/null ||
    {
      echo "native/hqc/upstream differs from $repo at $commit" >&2
      exit 1
    }
  echo "native/hqc/upstream matches $commit"
else
  rm -rf "$here/upstream"
  mv "$work/tree" "$here/upstream"
  echo "native/hqc/upstream now holds $commit"
fi
