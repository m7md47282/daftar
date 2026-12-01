#!/usr/bin/env bash
# Build the Trenaza app for the stores (docs/workflows/app-store-submission.md):
#   Google Play  → web/dist/store/trenaza.aab   (signed with the upload key outside the repo)
#   App Store    → web/dist/store/ios/Trenaza.xcarchive + an .ipa (signed by Xcode with the Apple team)
# The store builds never offer their own updates (store rules); the website APK is web/scripts/release-android.sh.
# Version: web/mobile-release.properties (VERSION_NAME shown in the stores, VERSION_CODE = build number; raise it each upload).
#   bash web/scripts/build-store.sh            both
#   bash web/scripts/build-store.sh android    Google Play only
#   bash web/scripts/build-store.sh ios        App Store only (add UPLOAD=1 to send it to App Store Connect)
set -euo pipefail
cd "$(dirname "$0")/.."
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
which="${1:-both}"
team="${APPLE_TEAM:-XPM4W3AT27}"
code=$(grep '^VERSION_CODE=' mobile-release.properties | cut -d= -f2)
name=$(grep '^VERSION_NAME=' mobile-release.properties | cut -d= -f2)
out=dist/store
mkdir -p "$out"
node node_modules/@angular/cli/bin/ng.js build mobile --configuration production

if [ "$which" = both ] || [ "$which" = android ]; then
  [ -f ../../trenaza-android-signing/keystore.properties ] || [ -n "${TRENAZA_KEYSTORE_PROPS:-}" ] || { echo "signing key not found"; exit 1; }
  echo "sdk.dir=$ANDROID_HOME" > android/local.properties
  npx cap sync android
  (cd android && ./gradlew bundleRelease --no-daemon -q)
  cp android/app/build/outputs/bundle/release/app-release.aab "$out/trenaza.aab"
  echo "Google Play: $out/trenaza.aab ($name, code $code)"
fi

if [ "$which" = both ] || [ "$which" = ios ]; then
  npx cap sync ios
  rm -rf "$out/ios"; mkdir -p "$out/ios"
  xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release -destination 'generic/platform=iOS' \
    -archivePath "$out/ios/Trenaza.xcarchive" DEVELOPMENT_TEAM="$team" CODE_SIGN_STYLE=Automatic \
    MARKETING_VERSION="$name" CURRENT_PROJECT_VERSION="$code" -allowProvisioningUpdates archive -quiet
  dest=export; [ "${UPLOAD:-}" = 1 ] && dest=upload
  cat > "$out/ios/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$dest</string>
  <key>teamID</key><string>$team</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST
  xcodebuild -exportArchive -archivePath "$out/ios/Trenaza.xcarchive" -exportPath "$out/ios" \
    -exportOptionsPlist "$out/ios/ExportOptions.plist" -allowProvisioningUpdates -quiet
  echo "App Store: $out/ios ($name, build $code)$([ "$dest" = upload ] && echo ' — uploaded to App Store Connect')"
fi
