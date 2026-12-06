#!/bin/sh
# Builds the Android release APK and publishes it as a GitHub release of this repository: the
# web version's "Get the Android app" link points at the latest release's bewelcome.apk.
#
#   app/scripts/release-android.sh            # build and publish
#   SKIP_BUILD=1 app/scripts/release-android.sh  # publish the APK already built
#
# Server addresses built into the app (override as needed):
#   EXPO_PUBLIC_GRAPHQL_URL        "Live" on the login screen (the Render demo)
#   EXPO_PUBLIC_LOCAL_GRAPHQL_URL  "Local" on the login screen (a computer on the same Wi-Fi)
# Signed with the debug key: fine for direct installs, not for the Play Store.
set -eu
cd "$(dirname "$0")/.."

export EXPO_PUBLIC_GRAPHQL_URL="${EXPO_PUBLIC_GRAPHQL_URL:-https://bewelcome-demo.onrender.com/graphql}"
export EXPO_PUBLIC_LOCAL_GRAPHQL_URL="${EXPO_PUBLIC_LOCAL_GRAPHQL_URL:-http://$(ipconfig getifaddr en0 2>/dev/null || echo localhost):4000/graphql}"
APK=android/app/build/outputs/apk/release/app-release.apk

if [ -z "${SKIP_BUILD:-}" ]; then
  npx expo prebuild -p android --no-install
  # prebuild rewrites the android/ios npm scripts: put them back
  sed -i '' 's|"android": "expo run:android"|"android": "expo start --android"|; s|"ios": "expo run:ios"|"ios": "expo start --ios"|' package.json
  (cd android && NODE_ENV=production ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a)
fi

TAG="android-$(date -u +%Y%m%d-%H%M)"
cp "$APK" /tmp/bewelcome.apk
gh release create "$TAG" /tmp/bewelcome.apk \
  --target "$(git rev-parse HEAD)" \
  --title "Android build $(date -u +%Y-%m-%d)" \
  --notes "Android test build (arm64, debug-signed). Live: $EXPO_PUBLIC_GRAPHQL_URL. Test login: member-3 / password."
rm /tmp/bewelcome.apk
echo "Published: https://github.com/aminnoura/bewelcome/releases/latest/download/bewelcome.apk"
