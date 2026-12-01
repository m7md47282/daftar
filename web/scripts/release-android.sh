#!/usr/bin/env bash
# Build the Trenaza Android app and put it where the website serves it (docs/workflows/mobile-chat-app.md).
#   1. raise VERSION_CODE (and VERSION_NAME) in web/mobile-release.properties
#   2. bash web/scripts/release-android.sh "ما الجديد في هذه النسخة"
#   3. deploy the website: the APK goes out at https://acc.trenaza.com/download/trenaza.apk and installed apps
#      offer the update on their next start.
# Needs JDK 21 and the Android SDK (Homebrew: openjdk@21, android-commandlinetools) and the signing key outside the
# repository (../trenaza-android-signing/keystore.properties). Never commit the key; back it up — without it the
# app can never be updated on phones that installed it.
set -euo pipefail
cd "$(dirname "$0")/.."
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
notes="${1:-}"
[ -f ../../trenaza-android-signing/keystore.properties ] || [ -n "${TRENAZA_KEYSTORE_PROPS:-}" ] || { echo "signing key not found (../trenaza-android-signing/keystore.properties)"; exit 1; }
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
# the website build offers its own updates (the store builds never do: web/scripts/build-store.sh)
node node_modules/@angular/cli/bin/ng.js build mobile --configuration production,sideload
npx cap sync android
(cd android && ./gradlew assembleRelease --no-daemon -q)
code=$(grep '^VERSION_CODE=' mobile-release.properties | cut -d= -f2)
name=$(grep '^VERSION_NAME=' mobile-release.properties | cut -d= -f2)
mkdir -p public/download
cp android/app/build/outputs/apk/release/app-release.apk public/download/trenaza.apk
node -e 'const [c, n, notes] = process.argv.slice(1); process.stdout.write(JSON.stringify({ versionCode: +c, versionName: n, url: "https://acc.trenaza.com/download/trenaza.apk", notes: notes || undefined }, null, 2) + "\n")' "$code" "$name" "$notes" > public/download/android.json
echo "ready: public/download/trenaza.apk ($name, code $code) — deploy the website to publish it"
