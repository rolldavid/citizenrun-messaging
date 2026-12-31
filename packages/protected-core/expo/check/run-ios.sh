#!/bin/sh
# Builds the application for the simulator, starts it there and waits for its result.
set -eu
cd "$(dirname "$0")"

folder=$(mktemp -d)
swiftc -parse-as-library -o "$folder/passkey" ../ios/CodeError.swift ../ios/PasskeyRequest.swift \
  ../ios/PasskeyAnswer.swift ../ios/PasskeySecrets.swift \
  test/passkey.swift
"$folder/passkey"
swiftc -parse-as-library -o "$folder/waiting" ../ios/CodeError.swift ../ios/Limited.swift test/waiting.swift
"$folder/waiting"
swiftc -parse-as-library -o "$folder/files" ../ios/Files.swift test/folder.swift
"$folder/files"

npx expo prebuild --platform ios --no-install --clean
(cd ios && pod install)
xcodebuild -workspace ios/ProtectedCoreCheck.xcworkspace -scheme ProtectedCoreCheck \
  -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath ios/build ARCHS=arm64 -quiet
phone=$(xcrun simctl list devices available | grep -m 1 'iPhone' | grep -oE '[0-9A-F-]{36}')
xcrun simctl boot "$phone"
xcrun simctl bootstatus "$phone"
xcrun simctl install "$phone" ios/build/Build/Products/Release-iphonesimulator/ProtectedCoreCheck.app

# The result comes as a message, and stands in the log of the simulator too: either will do.
node listen.mjs "$folder/result" &
listener=$!
read_log() {
  xcrun simctl spawn "$phone" log show --last 15m --style compact --predicate \
    'process == "ProtectedCoreCheck" AND eventMessage CONTAINS "protected-core-check: "' \
    | grep -oE 'protected-core-check: (ok|failed).*' | tail -1 || true
}
xcrun simctl launch "$phone" org.example.protectedcorecheck
# A slow machine takes minutes until the application runs, so the time counts from here.
started=$(date +%s)
result=
until [ -n "$result" ] || [ $(($(date +%s) - started)) -gt 600 ]; do
  sleep 5
  result=$(cat "$folder/result" 2> /dev/null || read_log)
done
kill "$listener" 2> /dev/null || true
echo "${result:-no result} (after $(($(date +%s) - started)) seconds)"
code=0
case $result in
  'protected-core-check: ok'*) ;;
  *)
    code=1
    xcrun simctl spawn "$phone" log show --last 15m --style compact \
      --predicate 'process == "ProtectedCoreCheck" AND messageType >= 16' | tail -60
    ;;
esac
xcrun simctl shutdown "$phone"
rm -r "$folder"
exit "$code"
