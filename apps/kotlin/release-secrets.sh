#!/usr/bin/env bash
# Every secret and variable the Android release needs, stored in the GitHub
# environment `production` in one run (docs/product/publishing.md, Android A1):
#
#   - the upload key: a PKCS12 keystore (RSA 3072, alias upload) made here, its
#     password in the macOS Keychain ("HQChat upload keystore") or, elsewhere,
#     next to it; kept in ~/.hqchat-release (HQCHAT_RELEASE_DIR). Back both up
#     to your password manager: Play support can reset a lost upload key, but
#     that takes days;
#   - the four HQCHAT_FIREBASE_* variables, read from the Android app's
#     google-services.json (Firebase console › Project settings › Your apps);
#   - FCM_SERVICE_ACCOUNT, the server's key for sending pushes: account
#     hqchat-fcm, FCM admin role only;
#   - PLAY_SERVICE_ACCOUNT_JSON, CI's key for uploading to Play: account
#     hqchat-play, which has no Cloud role. Play Console grants its rights once
#     you invite it (the script prints its address).
#
# The two service accounts are made with gcloud in the Firebase project (it
# asks you to log in once), unless you pass key files you made yourself.
# Anything already in GitHub is left alone, so running it again is safe.
#
#   apps/kotlin/release-secrets.sh [--google-services FILE] [--fcm-key FILE] [--play-key FILE]
#
# google-services.json defaults to ~/Downloads/google-services.json. It needs
# gh (logged in), jq and openssl; keytool and gcloud come from Nix when they
# are not installed.
set -euo pipefail

REPO="${HQCHAT_REPO:-LigneLibre/Frncaa}"
ENVIRONMENT=production
PACKAGE=martin.rougeron.dissqus
KEYCHAIN_SERVICE="HQChat upload keystore"
dir="${HQCHAT_RELEASE_DIR:-$HOME/.hqchat-release}"
google_services="$HOME/Downloads/google-services.json"
fcm_key="" play_key=""

die() {
  echo "release secrets: $*" >&2
  exit 1
}
while (($#)); do
  case "$1" in
    --google-services) google_services="${2:?--google-services needs a file}" ;;
    --fcm-key) fcm_key="${2:?--fcm-key needs a file}" ;;
    --play-key) play_key="${2:?--play-key needs a file}" ;;
    -h | --help)
      sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown argument $1 (see --help)" ;;
  esac
  shift 2
done
for tool in gh jq openssl base64; do command -v "$tool" >/dev/null || die "$tool is not installed"; done

# A service-account key, not a user credential or a google-services.json.
check_key() {
  jq -e '.type == "service_account" and (.client_email | type == "string") and (.private_key | type == "string")' \
    "$2" >/dev/null 2>&1 || die "$1 ($2) is not a service account key: its \"type\" must be \"service_account\""
}

# --- everything is read and checked before anything is stored -------------
[[ -f "$google_services" ]] || die "no $google_services: in the Firebase console, open Project settings › Your apps, \
add an Android app with package $PACKAGE if there is none, and download its google-services.json"
client="$(jq -c --arg p "$PACKAGE" \
  '[.client[]? | select(.client_info.android_client_info.package_name == $p)][0] // empty' "$google_services")"
[[ -n "$client" ]] || die "$google_services has no Android app $PACKAGE: add it in the Firebase console \
(Project settings › Your apps › Add app › Android) and download google-services.json again"
project="$(jq -r '.project_info.project_id // ""' "$google_services")"
# NAME=value lines, not an associative array: macOS's own bash is 3.2.
firebase="APP_ID=$(jq -r '.client_info.mobilesdk_app_id // ""' <<<"$client")
API_KEY=$(jq -r '.api_key[0].current_key // ""' <<<"$client")
PROJECT_ID=$project
SENDER_ID=$(jq -r '.project_info.project_number // ""' "$google_services")"
while IFS='=' read -r name value; do
  [[ "$value" =~ ^[A-Za-z0-9:._-]+$ ]] || die "$google_services has no usable $name"
done <<<"$firebase"
[[ -z "$fcm_key" ]] || check_key "the FCM key" "$fcm_key"
[[ -z "$play_key" ]] || check_key "the Play key" "$play_key"

gh auth status >/dev/null 2>&1 || die "gh is not logged in: run gh auth login"
gh api "repos/$REPO/environments/$ENVIRONMENT" >/dev/null || die "no environment $ENVIRONMENT in $REPO"
existing="$(gh secret list --env "$ENVIRONMENT" --repo "$REPO" --json name -q '.[].name')"
has() { grep -qx "$1" <<<"$existing"; }
store() { # name, value on stdin
  gh secret set "$1" --env "$ENVIRONMENT" --repo "$REPO"
  echo "stored secret $1"
}

# --- the upload key -------------------------------------------------------
upload=(HQCHAT_UPLOAD_KEYSTORE_B64 HQCHAT_UPLOAD_KEYSTORE_PASSWORD HQCHAT_UPLOAD_KEY_ALIAS HQCHAT_UPLOAD_KEY_PASSWORD)
missing=()
for s in "${upload[@]}"; do has "$s" || missing+=("$s"); done
keystore="$dir/upload.p12"
password_file="$dir/upload.password"
save_password() {
  if command -v security >/dev/null; then
    security add-generic-password -U -a upload -s "$KEYCHAIN_SERVICE" -w "$1"
  else
    (umask 077 && printf '%s' "$1" >"$password_file")
  fi
}
read_password() {
  if command -v security >/dev/null; then
    security find-generic-password -a upload -s "$KEYCHAIN_SERVICE" -w 2>/dev/null
  else
    cat "$password_file" 2>/dev/null
  fi
}
keytool_() {
  if command -v keytool >/dev/null && keytool -help >/dev/null 2>&1; then
    keytool "$@"
  else
    nix shell nixpkgs#jdk17 --command keytool "$@"
  fi
}
if ((${#missing[@]} == 0)); then
  echo "upload key: already in GitHub"
else
  if [[ ! -f "$keystore" ]]; then
    has HQCHAT_UPLOAD_KEYSTORE_B64 && die "GitHub holds an upload keystore but this machine does not ($keystore), \
and ${missing[*]} are missing: store them from wherever that keystore came from, or delete HQCHAT_UPLOAD_* in \
the $ENVIRONMENT environment to start again"
    (umask 077 && mkdir -p "$dir")
    chmod 700 "$dir"
    password="$(openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-32)"
    save_password "$password"
    (
      export HQCHAT_KS_PW="$password"
      keytool_ -genkeypair -noprompt -storetype PKCS12 -keystore "$keystore" \
        -alias upload -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=HQChat upload" \
        -storepass:env HQCHAT_KS_PW -keypass:env HQCHAT_KS_PW >/dev/null
    )
    chmod 600 "$keystore"
    echo "made the upload keystore $keystore"
  fi
  password="$(read_password)" || true
  [[ -n "$password" ]] || die "$keystore exists but its password is not in the Keychain ($KEYCHAIN_SERVICE) or $password_file"
  for s in "${missing[@]}"; do
    case "$s" in
      HQCHAT_UPLOAD_KEYSTORE_B64) base64 <"$keystore" | tr -d '\n' | store "$s" ;;
      HQCHAT_UPLOAD_KEY_ALIAS) printf upload | store "$s" ;;
      *) printf '%s' "$password" | store "$s" ;;
    esac
  done
fi

# --- the Firebase variables (not secret: they ship in the app) ------------
while IFS='=' read -r name value; do
  gh variable set "HQCHAT_FIREBASE_$name" --env "$ENVIRONMENT" --repo "$REPO" --body "$value"
done <<<"$firebase"
echo "set the HQCHAT_FIREBASE_* variables from $google_services"

# --- the two service-account keys -----------------------------------------
play_email=""
need_gcloud=0
{ has FCM_SERVICE_ACCOUNT || [[ -n "$fcm_key" ]]; } || need_gcloud=1
{ has PLAY_SERVICE_ACCOUNT_JSON || [[ -n "$play_key" ]]; } || need_gcloud=1
gcloud_() {
  if command -v gcloud >/dev/null; then
    gcloud "$@"
  else
    nix shell nixpkgs#google-cloud-sdk --command gcloud "$@"
  fi
}
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if ((need_gcloud)); then
  # An account can be listed as active with an expired sign-in Google refuses
  # (invalid_grant): only a token it hands out proves the sign-in still works.
  gcloud_ auth print-access-token >/dev/null 2>&1 || gcloud_ auth login --brief
  gcloud_ services enable fcm.googleapis.com androidpublisher.googleapis.com --project "$project"
fi
# Makes the account if needed and a new key for it in $tmp; prints the key's path.
new_key() { # account id, display name
  local email="$1@$project.iam.gserviceaccount.com"
  gcloud_ iam service-accounts describe "$email" --project "$project" >/dev/null 2>&1 ||
    gcloud_ iam service-accounts create "$1" --display-name "$2" --project "$project" >/dev/null
  gcloud_ iam service-accounts keys create "$tmp/$1.json" --iam-account "$email" --project "$project" >/dev/null 2>&1 ||
    die "Google refused a key for $email: if an organization policy forbids service-account keys, make one yourself and pass it with --fcm-key or --play-key"
  check_key "the new key for $email" "$tmp/$1.json"
  printf '%s' "$tmp/$1.json"
}

if has FCM_SERVICE_ACCOUNT; then
  echo "FCM key: already in GitHub"
else
  if [[ -z "$fcm_key" ]]; then
    fcm_key="$(new_key hqchat-fcm "HQChat push sender")"
    gcloud_ projects add-iam-policy-binding "$project" \
      --member "serviceAccount:hqchat-fcm@$project.iam.gserviceaccount.com" \
      --role roles/firebasecloudmessaging.admin --condition=None >/dev/null
  fi
  jq -c . "$fcm_key" | store FCM_SERVICE_ACCOUNT
fi

if has PLAY_SERVICE_ACCOUNT_JSON; then
  echo "Play key: already in GitHub"
else
  [[ -n "$play_key" ]] || play_key="$(new_key hqchat-play "HQChat Play upload")"
  play_email="$(jq -r .client_email "$play_key")"
  jq -c . "$play_key" | store PLAY_SERVICE_ACCOUNT_JSON
fi

echo
echo "Done. Left for you:"
echo "  - back up $keystore and its password (Keychain: \"$KEYCHAIN_SERVICE\") to your password manager"
if [[ -n "$play_email" ]]; then
  echo "  - in Play Console › Users and permissions › Invite new users, invite"
  echo "      $play_email"
  echo "    with access to the app HQChat and the permission \"Release to testing tracks\""
fi
