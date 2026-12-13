#!/usr/bin/env bash
# Checks that every secret the bundles carry gets from the environment's
# secrets to where it is read, by name:
#
#   deploy.yml "Publish the secret bundles" env → publish-secrets.sh recipes
#   → app.nix bundle entries and server credentials → the server's *_FILE
#
# A name dropped at any step leaves the setting empty on the host without an
# error, which is how the FCM key once never reached the server.
#
#   infra/scripts/secret-names.test.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
deploy="$root/.github/workflows/deploy.yml"
publish="$root/infra/scripts/publish-secrets.sh"
app="$root/infra/nixos/modules/app.nix"
failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

# The names one publish-secrets.sh role adds, one per line.
recipe() {
  sed -n "s/^ *$1) added=\"\$(extra \(.*\))\" ;;\$/\1/p" "$publish" | tr ' ' '\n'
}

# The quoted names of one app.nix list, one per line.
nix_list() {
  awk -v start="  $1 = [" '$0 == start { on = 1; next } on && /^ *\];/ { exit } on' "$app" | tr -d ' "'
}

# The env block of the deploy step that publishes the bundles.
publish_env="$(awk '/- name: Publish the secret bundles/ { on = 1; next } on && /^ *run:/ { exit } on' "$deploy")"

for role in app mqtt sim; do
  names="$(recipe "$role")"
  [[ -n "$names" ]] || fail "publish-secrets.sh has no recipe for $role"
  for name in $names; do
    var="$(tr '[:lower:]' '[:upper:]' <<<"$name")"
    # BOT_ID is worked out from BOT_SEED in the step itself.
    [[ "$var" == BOT_ID ]] && continue
    grep -qx " *$var: \${{ secrets\.$var }}" <<<"$publish_env" ||
      fail "deploy.yml does not hand $var to publish-secrets.sh ($role)"
  done
done

app_recipe="$(recipe app)"
bundle="$(nix_list bundleEntries)"
creds="$(nix_list serverCreds)"

# The keys the server's push senders read, each from a credential file.
for name in apns_key_p8 fcm_service_account; do
  var="$(tr '[:lower:]' '[:upper:]' <<<"$name")"
  grep -qx "$name" <<<"$app_recipe" || fail "publish-secrets.sh leaves $name out of the app bundle"
  grep -qx "$name" <<<"$bundle" || fail "app.nix bundleEntries has no $name"
  grep -qx "$name" <<<"$creds" || fail "app.nix serverCreds has no $name"
  grep -q "^ *${var}_FILE = \"%d/$name\";" "$app" || fail "app.nix never sets ${var}_FILE for the server"
done

if ((failures)); then
  echo "$failures failure(s)" >&2
  exit 1
fi
echo "secret names: ok"
