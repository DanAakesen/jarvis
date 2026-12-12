#!/usr/bin/env bash
# Taps the iPhone bottom navigation in the Simulator (JarvisUITests, #2395) and fails when a tap does not move the
# active icon, More does not open, Settings cannot be reached or a page crashes the app when it opens (#2435). A
# crash report the app leaves is kept for the artifact and its crashing thread is printed in the log. iOS CI runs it
# for pull requests that change the app's Swift sources; the pull request check is the gate, TestFlight does not run
# it. Needs the generated Xcode project in apps/ios.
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

CRASH_DIR="$HOME/Library/Logs/DiagnosticReports"
STARTED="$OUT/.started"
touch "$STARTED"

status=0
xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination "id=$SIM_ID" -derivedDataPath "$DERIVED" \
  -resultBundlePath "$OUT/navigation.xcresult" -only-testing:JarvisUITests CODE_SIGNING_ALLOWED=NO \
  test-without-building > "$OUT/navigation-test.log" 2>&1 || status=$?
grep -E "error:|Test Case|\[timing\]|\[view-types\]|TEST (EXECUTE )?(SUCCEEDED|FAILED)" "$OUT/navigation-test.log" || true

# The primary legibility pictures (#2455) again on a 440 pt wide Pro Max, the size of the phone they were seen on,
# when the runner has one: only the device-profile-a set, into the same pictures folder.
MAX_ID="$(xcrun simctl list devices available --json \
  | jq -r '[.devices[][] | select(.name | startswith("iPhone")) | select(.name | contains("Pro Max"))][0].udid // empty')"
if [[ -n "$MAX_ID" ]]; then
  xcrun simctl boot "$MAX_ID" 2>/dev/null || true
  xcrun simctl bootstatus "$MAX_ID" -b > /dev/null
  TEST_RUNNER_JARVIS_LEGIBILITY_PROFILES=device-profile-a \
    xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination "id=$MAX_ID" -derivedDataPath "$DERIVED" \
    -resultBundlePath "$OUT/legibility-pro-max.xcresult" \
    -only-testing:JarvisUITests/JarvisNavigationUITests/testLegibilityPictures CODE_SIGNING_ALLOWED=NO \
    test-without-building > "$OUT/legibility-pro-max-test.log" 2>&1 || status=$?
  grep -E "error:|Test Case|TEST (EXECUTE )?(SUCCEEDED|FAILED)" "$OUT/legibility-pro-max-test.log" || true
  if [[ -d "$OUT/legibility-pro-max.xcresult" ]]; then
    xcrun xcresulttool export attachments --path "$OUT/legibility-pro-max.xcresult" \
      --output-path "$OUT/navigation-pictures/pro-max" > /dev/null 2>&1 \
      || echo "::warning::Could not export the Pro Max legibility pictures."
  fi
else
  echo "::warning::No iPhone Pro Max simulator: the device-profile-a pictures are only on the Pro size."
fi

# The screenshot after every step, for the run's artifact.
if [[ -d "$OUT/navigation.xcresult" ]]; then
  xcrun xcresulttool export attachments --path "$OUT/navigation.xcresult" --output-path "$OUT/navigation-pictures" \
    > /dev/null 2>&1 || echo "::warning::Could not export the navigation test pictures."
fi
# Crash reports the app wrote during the run (the Simulator writes them on the host): keep them and print each one's
# exception and crashing thread, so the log names the cause without downloading the artifact.
mkdir -p "$OUT/crash-reports"
find "$CRASH_DIR" -maxdepth 2 -type f -newer "$STARTED" \( -name 'Jarvis*.ips' -o -name 'Jarvis*.crash' \) \
  -exec cp {} "$OUT/crash-reports/" \; 2>/dev/null || true
for report in "$OUT"/crash-reports/*.ips; do
  [[ -f "$report" ]] || continue
  echo "::group::Crash report $(basename "$report")"
  python3 - "$report" <<'PY' || echo "Could not read $report"
import json, sys
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
header, _, body = text.partition("\n")
report = json.loads(body)
exception = report.get("exception", {})
print("Exception:", exception.get("type"), exception.get("signal"), exception.get("codes", ""))
termination = report.get("termination", {})
if termination:
    print("Termination:", termination.get("namespace"), termination.get("indicator"), termination.get("reasons", ""))
for key, lines in (report.get("asi") or {}).items():
    print("Application specific:", key, " | ".join(lines))
images = report.get("usedImages", [])
def frames(thread_frames, limit=40):
    for index, frame in enumerate(thread_frames[:limit]):
        image = images[frame.get("imageIndex", -1)].get("name", "?") if 0 <= frame.get("imageIndex", -1) < len(images) else "?"
        symbol = frame.get("symbol", hex(frame.get("imageOffset", 0)))
        print(f"  {index:2} {image:28} {symbol} + {frame.get('symbolLocation', 0)}")
if report.get("lastExceptionBacktrace"):
    print("Last exception backtrace:")
    frames(report["lastExceptionBacktrace"])
faulting = report.get("faultingThread", 0)
threads = report.get("threads", [])
if faulting < len(threads):
    print(f"Crashing thread {faulting}:")
    frames(threads[faulting].get("frames", []))
PY
  echo "::endgroup::"
  echo "::error::The app crashed during the navigation tap test: $(basename "$report") (crashing thread above)."
done

if [[ $status -ne 0 ]]; then
  echo "::error::The bottom navigation tap test failed: see the errors above and the pictures in the artifact."
fi
exit $status
