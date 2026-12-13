#!/usr/bin/env bash
# Runs iPhone Simulator checks for iOS CI (#2395, #2435, #2455, #2465, #2471).
#
# Modes:
#   Default (full lane): runs JarvisUITests on an iPhone Pro simulator (bottom navigation tap-through, every page,
#     design/legibility pictures, view-type size guard) and reruns the primary legibility pictures on an iPhone Pro
#     Max simulator. Run on demand (`gh workflow run ios-ci.yml --ref <branch> -f full=true`) and nightly on main.
#   --view-types-only (fast lane): installs the already-built (or freshly built) app on one iPhone Pro simulator and
#     launches it directly with `--ui-test-view-types --view-types-exit` to verify every SwiftUI view body type fits
#     the main-thread stack without running XCUITest, tap-through, or pictures.
#
# Any crash report the app leaves during the run is copied to <output-folder>/crash-reports and its crashing thread is
# printed in the log. Needs the generated Xcode project in apps/ios.
#
# Usage: ios_navigation_tap_test.sh <derived-data-path> <output-folder> [--built] [--view-types-only]
#   --built            the app (and UI test for full runs) was already built into <derived-data-path>.
#   --view-types-only  run only the fast-lane view-type size probe in one Simulator.
set -uo pipefail
DERIVED="$1"
OUT="$2"
BUILT=false
VIEW_TYPES_ONLY=false
shift 2
for arg in "$@"; do
  case "$arg" in
    --built) BUILT=true ;;
    --view-types-only) VIEW_TYPES_ONLY=true ;;
    *)
      echo "::error::Unknown option: $arg"
      exit 2
      ;;
  esac
done

mkdir -p "$OUT"
cd apps/ios || exit 1

if [[ "$BUILT" != "true" ]]; then
  BUILD_ACTION="build-for-testing"
  if [[ "$VIEW_TYPES_ONLY" == "true" ]]; then
    BUILD_ACTION="build"
  fi
  if ! xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination 'generic/platform=iOS Simulator' \
      -derivedDataPath "$DERIVED" CODE_SIGNING_ALLOWED=NO "$BUILD_ACTION" > "$OUT/navigation-build.log" 2>&1; then
    tail -n 40 "$OUT/navigation-build.log"
    echo "::error::The app did not build for the Simulator ($BUILD_ACTION)."
    exit 1
  fi
fi

SIM_ID="$(xcrun simctl list devices available --json \
  | jq -r '[.devices[][] | select(.name | startswith("iPhone")) | select(.name | contains("Pro")) | select(.name | contains("Max") | not)][0].udid // empty')"
if [[ -z "$SIM_ID" ]]; then
  echo "::error::No iPhone Pro simulator is available."
  exit 1
fi
xcrun simctl boot "$SIM_ID" 2>/dev/null || true
xcrun simctl bootstatus "$SIM_ID" -b > /dev/null

CRASH_DIR="$HOME/Library/Logs/DiagnosticReports"
STARTED="$OUT/.started"
touch "$STARTED"

collect_crash_reports() {
  local label="$1"
  local found=0
  mkdir -p "$OUT/crash-reports"
  find "$CRASH_DIR" -maxdepth 2 -type f -newer "$STARTED" \( -name 'Jarvis*.ips' -o -name 'Jarvis*.crash' \) \
    -exec cp {} "$OUT/crash-reports/" \; 2>/dev/null || true
  for report in "$OUT"/crash-reports/*.ips "$OUT"/crash-reports/*.crash; do
    [[ -f "$report" ]] || continue
    found=$((found + 1))
    if [[ "$report" == *.ips ]]; then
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
    fi
    echo "::error::The app crashed during the $label: $(basename "$report") (crashing thread above)."
  done
  if [[ $found -gt 0 ]]; then
    return 1
  fi
  return 0
}

if [[ "$VIEW_TYPES_ONLY" == "true" ]]; then
  APP_PATH="$DERIVED/Build/Products/Debug-iphonesimulator/Jarvis.app"
  if [[ ! -d "$APP_PATH" ]]; then
    echo "::error::Built simulator app not found at $APP_PATH."
    exit 1
  fi
  if ! xcrun simctl install "$SIM_ID" "$APP_PATH"; then
    echo "::error::Could not install Jarvis.app on simulator $SIM_ID."
    exit 1
  fi

  status=0
  perl -e 'alarm 300; exec @ARGV' \
    xcrun simctl launch --console "$SIM_ID" com.danaakesen.jarvis --ui-test-view-types --view-types-exit \
    < /dev/null 2>&1 | tr -d '\r' | tee "$OUT/view-types.log" || status=$?

  SUMMARY_LINE="$(grep -E '^\[view-types\] summary count=[0-9]+ failures=' "$OUT/view-types.log" | tail -n 1 || true)"
  if [[ -z "$SUMMARY_LINE" ]]; then
    echo "::error::The view-type size guard did not print a summary line (app timed out, failed to launch, or crashed)."
    status=1
  elif ! grep -qE '^\[view-types\] summary count=[1-9][0-9]* failures=none$' <<< "$SUMMARY_LINE"; then
    echo "::error::View-type size guard failed: $SUMMARY_LINE"
    status=1
  fi

  crashes=0
  collect_crash_reports "view-type size guard" || crashes=$?
  if [[ $crashes -gt 0 ]]; then
    status=1
  fi
  exit $status
fi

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

collect_crash_reports "navigation tap test" || true

if [[ $status -ne 0 ]]; then
  echo "::error::The bottom navigation tap test failed: see the errors above and the pictures in the artifact."
fi
exit $status
