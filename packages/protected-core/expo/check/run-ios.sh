#!/bin/sh
# Builds the application for the simulator, starts it there and waits for its result.
set -eu
cd "$(dirname "$0")"
npx expo prebuild --platform ios --no-install --clean
(cd ios && pod install)
xcodebuild -workspace ios/ProtectedCoreCheck.xcworkspace -scheme ProtectedCoreCheck \
  -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath ios/build ARCHS=arm64 -quiet
phone=$(xcrun simctl list devices available | grep -m 1 'iPhone' | grep -oE '[0-9A-F-]{36}')
xcrun simctl boot "$phone"
xcrun simctl bootstatus "$phone"
xcrun simctl install "$phone" ios/build/Build/Products/Release-iphonesimulator/ProtectedCoreCheck.app
node listen.mjs &
listener=$!
sleep 1
xcrun simctl launch "$phone" org.example.protectedcorecheck
result=0
wait "$listener" || result=$?
if [ "$result" != 0 ]; then
  xcrun simctl spawn "$phone" log show --last 4m --style compact \
    --predicate 'process == "ProtectedCoreCheck" AND messageType >= 16' | tail -60
fi
xcrun simctl shutdown "$phone"
exit "$result"
