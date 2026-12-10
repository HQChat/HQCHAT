#!/usr/bin/env bash
# The Android app's store, live, against the local e2e stack's server,
# noise-gw, EMQX and helper bot (shared/src/test/kotlin/hqchat/app/live).
# Called by services/server/test/scenarios/run-local.sh with the stack's
# environment set (TEST_BASE_URL, TEST_MQTT_URL, TEST_HQN_HOST,
# TEST_BOT_USERNAME).
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
nix develop "$root#android" --command gradle -p "$root/apps/kotlin" --console=plain :shared:liveTest
