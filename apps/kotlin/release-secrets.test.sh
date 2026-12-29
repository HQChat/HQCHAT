#!/usr/bin/env bash
# release-secrets.sh against stand-ins for gh, keytool, gcloud and the macOS
# Keychain (`security`): what it stores where, that a second run changes
# nothing, that it refuses wrong files before storing anything, and that no
# secret reaches its output. Nothing here talks to GitHub or Google.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "release secrets test: $*" >&2
  exit 1
}
# Whether a glob matched anything (compgen is missing from non-interactive bash builds).
any() {
  for f in "$@"; do [[ -e "$f" ]] && return 0; done
  return 1
}

# --- stand-ins -------------------------------------------------------------
mkdir -p "$work/bin"
cat >"$work/bin/gh" <<'EOF'
#!/usr/bin/env bash
# Secrets live in $STATE/secret.<name>, variables in $STATE/var.<name>.
set -euo pipefail
echo "gh $*" >>"$STATE/calls"
name="${3:-}"
case "$1 $2" in
  "auth status") ;;
  "api repos/LigneLibre/Frncaa/environments/production") echo '{"name":"production"}' ;;
  "secret list") for f in "$STATE"/secret.*; do [[ -e "$f" ]] && echo "${f##*/secret.}"; done; true ;;
  "secret set") cat >"$STATE/secret.$name" ;;
  "variable set")
    body=""
    while (($#)); do [[ "$1" == --body ]] && body="$2"; shift; done
    printf '%s' "$body" >"$STATE/var.$name" ;;
  *) echo "gh stand-in: unexpected: $*" >&2; exit 2 ;;
esac
EOF
cat >"$work/bin/keytool" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == -help ]] && exit 0
echo "keytool $*" >>"$STATE/calls"
store="" pass=""
while (($#)); do
  case "$1" in
    -keystore) store="$2" ;;
    -storepass:env) pass="${!2}" ;;
  esac
  shift
done
[[ -n "$pass" ]] || { echo "keytool stand-in: no password" >&2; exit 2; }
printf 'KEYSTORE:%s' "$pass" >"$store"
EOF
cat >"$work/bin/security" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "security $1" >>"$STATE/calls"
case "$1" in
  add-generic-password)
    while (($#)); do [[ "$1" == -w ]] && printf '%s' "$2" >"$STATE/keychain"; shift; done ;;
  find-generic-password) [[ -e "$STATE/keychain" ]] && cat "$STATE/keychain" ;;
esac
EOF
cat >"$work/bin/gcloud" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "gcloud $*" >>"$STATE/calls"
# An expired sign-in: listed as active, refused by everything that needs a token.
if [[ -e "$STATE/expired" && "$1" != auth ]]; then echo "invalid_grant: Bad Request" >&2; exit 1; fi
case "$*" in
  "auth list"*) echo "someone@example.com" ;;
  "auth print-access-token"*) [[ ! -e "$STATE/expired" ]] || { echo "invalid_grant" >&2; exit 1; } ;;
  "auth login"*) rm -f "$STATE/expired" ;;
  "iam service-accounts describe "*) [[ -e "$STATE/sa.$4" ]] ;;
  "iam service-accounts create "*) touch "$STATE/sa.$4@hqchat-test.iam.gserviceaccount.com" ;;
  "iam service-accounts keys create "*)
    all="$*"; email="${all##*--iam-account }"; email="${email%% *}"
    jq -n --arg e "$email" '{type: "service_account", project_id: "hqchat-test", client_email: $e,
      private_key: "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"}' >"$5" ;;
  "services enable "* | "projects add-iam-policy-binding "*) ;;
  *) echo "gcloud stand-in: unexpected: $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$work/bin/"*

jq -n '{project_info: {project_number: "123456789012", project_id: "hqchat-test"},
  client: [
    {client_info: {mobilesdk_app_id: "1:123456789012:android:other", android_client_info: {package_name: "com.example.other"}},
      api_key: [{current_key: "other-api-key"}]},
    {client_info: {mobilesdk_app_id: "1:123456789012:android:abc123", android_client_info: {package_name: "martin.rougeron.dissqus"}},
      api_key: [{current_key: "fixture-api-key"}]}]}' >"$work/google-services.json"

run() {
  PATH="$work/bin:$PATH" HQCHAT_RELEASE_DIR="$STATE/release" \
    "$here/release-secrets.sh" --google-services "$work/google-services.json" "$@"
}
fresh() {
  export STATE="$work/state-$1"
  mkdir -p "$STATE"
  : >"$STATE/calls"
}

# --- a first run stores all ten -------------------------------------------
fresh first
out="$(run 2>&1)" || fail "the first run failed: $out"
for s in HQCHAT_UPLOAD_KEYSTORE_B64 HQCHAT_UPLOAD_KEYSTORE_PASSWORD HQCHAT_UPLOAD_KEY_ALIAS \
  HQCHAT_UPLOAD_KEY_PASSWORD PLAY_SERVICE_ACCOUNT_JSON FCM_SERVICE_ACCOUNT; do
  [[ -s "$STATE/secret.$s" ]] || fail "secret $s not stored"
done
password="$(cat "$STATE/secret.HQCHAT_UPLOAD_KEYSTORE_PASSWORD")"
((${#password} >= 24)) || fail "the keystore password is short: ${#password} characters"
[[ "$(cat "$STATE/secret.HQCHAT_UPLOAD_KEY_PASSWORD")" == "$password" ]] || fail "a PKCS12 key password must equal its store's"
[[ "$(cat "$STATE/secret.HQCHAT_UPLOAD_KEY_ALIAS")" == upload ]] || fail "alias is not upload"
[[ "$(base64 -d <"$STATE/secret.HQCHAT_UPLOAD_KEYSTORE_B64")" == "KEYSTORE:$password" ]] ||
  fail "the stored keystore is not the generated one"
[[ "$(cat "$STATE/keychain")" == "$password" ]] || fail "the password is not in the Keychain"
grep -q -- "-storetype PKCS12" "$STATE/calls" && grep -q -- "-keysize 3072" "$STATE/calls" &&
  grep -q -- "-alias upload" "$STATE/calls" || fail "the keystore is not PKCS12, RSA 3072, alias upload"
[[ "$(stat -c %a "$STATE/release" 2>/dev/null || stat -f %Lp "$STATE/release")" == 700 ]] ||
  fail "the keystore folder is readable by others"

for pair in APP_ID=1:123456789012:android:abc123 API_KEY=fixture-api-key \
  PROJECT_ID=hqchat-test SENDER_ID=123456789012; do
  [[ "$(cat "$STATE/var.HQCHAT_FIREBASE_${pair%%=*}")" == "${pair#*=}" ]] ||
    fail "HQCHAT_FIREBASE_${pair%%=*} is not ${pair#*=}"
done

jq -e '.client_email == "hqchat-fcm@hqchat-test.iam.gserviceaccount.com"' "$STATE/secret.FCM_SERVICE_ACCOUNT" >/dev/null ||
  fail "FCM_SERVICE_ACCOUNT is not the hqchat-fcm account's key"
jq -e '.client_email == "hqchat-play@hqchat-test.iam.gserviceaccount.com"' "$STATE/secret.PLAY_SERVICE_ACCOUNT_JSON" >/dev/null ||
  fail "PLAY_SERVICE_ACCOUNT_JSON is not the hqchat-play account's key"
grep -q "services enable fcm.googleapis.com androidpublisher.googleapis.com --project hqchat-test" "$STATE/calls" ||
  fail "the FCM and Play APIs are not enabled"
grep -q "add-iam-policy-binding hqchat-test --member serviceAccount:hqchat-fcm@hqchat-test.iam.gserviceaccount.com --role roles/firebasecloudmessaging.admin" "$STATE/calls" ||
  fail "the FCM account lacks the FCM admin role"
grep -q "hqchat-play.*--role" "$STATE/calls" && fail "the Play account got a Cloud role; Play Console grants its rights"
any "$STATE"/release/*.json && fail "a service-account key was left on disk"

grep -q "hqchat-play@hqchat-test.iam.gserviceaccount.com" <<<"$out" || fail "the output does not name the account to invite in Play Console"
grep -qF "$password" <<<"$out" && fail "the output shows the keystore password"
grep -q "FAKE" <<<"$out" && fail "the output shows a private key"

# --- a second run changes nothing -----------------------------------------
cp "$STATE/calls" "$work/calls-before"
out="$(run 2>&1)" || fail "the second run failed: $out"
new="$(tail -n +"$(($(wc -l <"$work/calls-before") + 1))" "$STATE/calls")"
grep -q "secret set" <<<"$new" && fail "the second run replaced a secret: $(grep 'secret set' <<<"$new")"
grep -q "keytool\|keys create" <<<"$new" && fail "the second run made a new key"

# --- a keystore made but not stored is reused, not replaced ---------------
fresh partial
mkdir -m 700 "$STATE/release"
printf 'KEYSTORE:kept-password-0123456789abcdef' >"$STATE/release/upload.p12"
printf 'kept-password-0123456789abcdef' >"$STATE/keychain"
run >/dev/null 2>&1 || fail "a run with a keystore already made failed"
grep -q keytool "$STATE/calls" && fail "an existing keystore was replaced"
[[ "$(cat "$STATE/secret.HQCHAT_UPLOAD_KEYSTORE_PASSWORD")" == kept-password-0123456789abcdef ]] ||
  fail "the existing keystore's password was not used"

# --- wrong files are refused before anything is stored --------------------
fresh wrong-app
jq '.client |= map(select(.client_info.android_client_info.package_name != "martin.rougeron.dissqus"))' \
  "$work/google-services.json" >"$work/other-app.json"
if out="$(PATH="$work/bin:$PATH" HQCHAT_RELEASE_DIR="$STATE/release" \
  "$here/release-secrets.sh" --google-services "$work/other-app.json" 2>&1)"; then
  fail "a google-services.json without martin.rougeron.dissqus was accepted"
fi
grep -q "martin.rougeron.dissqus" <<<"$out" || fail "the refusal does not name the package: $out"
any "$STATE"/secret.* && fail "something was stored before the refusal"

fresh not-a-key
echo '{"type": "authorized_user"}' >"$work/user.json"
if out="$(run --fcm-key "$work/user.json" 2>&1)"; then fail "a non-service-account FCM key was accepted"; fi
grep -q "service account" <<<"$out" || fail "the refusal does not say why: $out"
any "$STATE"/secret.* && fail "something was stored before the refusal"

# --- a key file given is used instead of gcloud ---------------------------
fresh given
jq -n '{type: "service_account", project_id: "hqchat-test", client_email: "mine@hqchat-test.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n"}' >"$work/mine.json"
run --fcm-key "$work/mine.json" --play-key "$work/mine.json" >/dev/null 2>&1 || fail "a run with key files failed"
grep -q "keys create" "$STATE/calls" && fail "gcloud made a key although files were given"
jq -e '.client_email == "mine@hqchat-test.iam.gserviceaccount.com"' "$STATE/secret.FCM_SERVICE_ACCOUNT" >/dev/null ||
  fail "the given FCM key was not stored"

# --- an expired gcloud sign-in is renewed, not used ------------------------
fresh expired
touch "$STATE/expired"
run >/dev/null 2>&1 || fail "a run with an expired gcloud sign-in failed"
grep -q "gcloud auth login" "$STATE/calls" || fail "an expired gcloud sign-in was not renewed"
[[ -s "$STATE/secret.FCM_SERVICE_ACCOUNT" ]] || fail "the FCM key was not stored after signing in again"

echo "release secrets: ok"
