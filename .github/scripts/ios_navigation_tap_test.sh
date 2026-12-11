#!/usr/bin/env bash
# Taps the iPhone bottom navigation in the Simulator (JarvisUITests, #2395) and fails when a tap does not move the
# active icon, More does not open or Settings cannot be reached. iOS CI runs it for pull requests that change the
# app's Swift sources; the pull request check is the gate, TestFlight does not run it. Needs the generated Xcode
# project in apps/ios.
#
# Usage: ios_navigation_tap_test.sh <derived-data-path> <output-folder> [--built]
#   --built  the app and its UI test were already built for testing into <derived-data-path>.
set -uo pipefail
DERIVED="$1"
OUT="$2"
mkdir -p "$OUT"
cd apps/ios || exit 1

if [[ "${3:-}" != "--built" ]]; then
  if ! xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination 'generic/platform=iOS Simulator' \
      -derivedDataPath "$DERIVED" CODE_SIGNING_ALLOWED=NO build-for-testing > "$OUT/navigation-build.log" 2>&1; then
    tail -n 40 "$OUT/navigation-build.log"
    echo "::error::The app or its navigation UI test did not build for the Simulator."
    exit 1
  fi
fi

SIM_ID="$(xcrun simctl list devices available --json \
  | jq -r '[.devices[][] | select(.name | startswith("iPhone")) | select(.name | contains("Pro")) | select(.name | contains("Max") | not)][0].udid // empty')"
if [[ -z "$SIM_ID" ]]; then
  echo "::error::No iPhone Pro simulator is available for the navigation tap test."
  exit 1
fi
xcrun simctl boot "$SIM_ID" 2>/dev/null || true
xcrun simctl bootstatus "$SIM_ID" -b > /dev/null

status=0
xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination "id=$SIM_ID" -derivedDataPath "$DERIVED" \
  -resultBundlePath "$OUT/navigation.xcresult" -only-testing:JarvisUITests CODE_SIGNING_ALLOWED=NO \
  test-without-building > "$OUT/navigation-test.log" 2>&1 || status=$?
grep -E "error:|Test Case|TEST (EXECUTE )?(SUCCEEDED|FAILED)" "$OUT/navigation-test.log" || true

# The screenshot after every step, for the run's artifact.
if [[ -d "$OUT/navigation.xcresult" ]]; then
  xcrun xcresulttool export attachments --path "$OUT/navigation.xcresult" --output-path "$OUT/navigation-pictures" \
    > /dev/null 2>&1 || echo "::warning::Could not export the navigation test pictures."
fi
if [[ $status -ne 0 ]]; then
  echo "::error::The bottom navigation tap test failed: see the errors above and the pictures in the artifact."
fi
exit $status
