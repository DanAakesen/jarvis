#!/usr/bin/env bash
# TEMPORARY (#2395): bisects which apps/ios commit between build 174 and build 175 breaks the bottom navigation, by
# building each older apps/ios tree with the current UI test and running testBottomNavigation in the Simulator.
# Removed again before the pull request is ready.
set -uo pipefail
GOOD=d28321932f550a7824db76a83db5c0b7051501bb
BAD=7b352e6c6
SIM_ID="$1"
OUT="$RUNNER_TEMP/bisect"
mkdir -p "$OUT"
cp -R apps/ios/Tests "$OUT/Tests"
COMMITS=($(git log --reverse --format=%H "$GOOD..$BAD" -- apps/ios))
echo "Candidates: ${#COMMITS[@]}"

result_of() { # prints pass, fail or skip for one commit
  local sha="$1" short
  short="$(git rev-parse --short "$sha")"
  rm -rf apps/ios
  git checkout -q "$sha" -- apps/ios || { echo skip; return; }
  rm -rf apps/ios/Tests && cp -R "$OUT/Tests" apps/ios/Tests
  ruby -ryaml -e '
    path = ARGV[0]
    project = YAML.load_file(path)
    project["targets"]["JarvisUITests"] = {
      "type" => "bundle.ui-testing", "platform" => "iOS", "deploymentTarget" => "26.0",
      "sources" => [{ "path" => "Tests/UITests" }], "dependencies" => [{ "target" => "Jarvis" }],
      "settings" => { "base" => {
        "PRODUCT_BUNDLE_IDENTIFIER" => "com.danaakesen.jarvis.uitests", "TARGETED_DEVICE_FAMILY" => "1",
        "SWIFT_VERSION" => "5.0", "IPHONEOS_DEPLOYMENT_TARGET" => "26.0", "GENERATE_INFOPLIST_FILE" => "YES",
        "TEST_TARGET_NAME" => "Jarvis" } } }
    project["schemes"]["Jarvis"]["test"] = { "targets" => ["JarvisUITests"] }
    File.write(path, project.to_yaml)
  ' apps/ios/project.yml >&2
  if ! (cd apps/ios && xcodegen generate >&2 && xcodebuild -project Jarvis.xcodeproj -scheme Jarvis \
      -destination 'generic/platform=iOS Simulator' -derivedDataPath "$RUNNER_TEMP/BisectBuild" \
      CODE_SIGNING_ALLOWED=NO build-for-testing > "$OUT/build-$short.log" 2>&1); then
    echo skip; return
  fi
  if (cd apps/ios && xcodebuild -project Jarvis.xcodeproj -scheme Jarvis -destination "id=$SIM_ID" \
      -derivedDataPath "$RUNNER_TEMP/BisectBuild" -resultBundlePath "$OUT/$short.xcresult" \
      -only-testing:JarvisUITests/JarvisNavigationUITests/testBottomNavigation \
      CODE_SIGNING_ALLOWED=NO test-without-building > "$OUT/test-$short.log" 2>&1); then
    echo pass
  else
    echo fail
  fi
}

report() { echo "$1" | tee -a "$OUT/summary.txt"; echo "::notice::$1"; }

baseline="$(result_of "$GOOD")"
report "build 174 $GOOD: $baseline"
if [[ "$baseline" != pass ]]; then report "Stopping: the test does not pass at build 174."; exit 0; fi

# Invariant: index lo passes (-1 is build 174), index hi fails (the last candidate is build 175).
lo=-1; hi=$(( ${#COMMITS[@]} - 1 ))
while (( hi - lo > 1 )); do
  mid=$(( (lo + hi) / 2 ))
  probe=$mid
  outcome=skip
  while (( probe < hi )); do
    outcome="$(result_of "${COMMITS[$probe]}")"
    report "$(git log -1 --format='%h %s' "${COMMITS[$probe]}"): $outcome"
    [[ "$outcome" != skip ]] && break
    probe=$(( probe + 1 ))
  done
  if [[ "$outcome" == pass ]]; then lo=$probe
  elif [[ "$outcome" == fail ]]; then hi=$probe
  else report "Every commit from index $mid up to $hi failed to build; stopping."; break; fi
done
report "First failing commit: $(git log -1 --format='%h %s' "${COMMITS[$hi]}") (last passing: $( (( lo < 0 )) && echo 'build 174' || git log -1 --format='%h' "${COMMITS[$lo]}"))"
rm -rf apps/ios && git checkout -q HEAD -- apps/ios
