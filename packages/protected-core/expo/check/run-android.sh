#!/bin/sh
# Builds the application, starts it in an emulator and waits for its result.
set -eu
cd "$(dirname "$0")"
tools=$ANDROID_HOME/cmdline-tools/latest/bin
npx expo prebuild --platform android --no-install --clean
(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon --quiet)
image='system-images;android-36;google_apis;x86_64'
yes | "$tools/sdkmanager" "$image" emulator platform-tools > /dev/null || true
echo no | "$tools/avdmanager" create avd --force --name check --package "$image"
"$ANDROID_HOME/emulator/emulator" -avd check -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect > emulator.log 2>&1 &
adb=$ANDROID_HOME/platform-tools/adb
timeout 300 "$adb" wait-for-device shell \
  'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'
"$adb" install android/app/build/outputs/apk/release/app-release.apk
"$adb" logcat -c
"$adb" shell am start -W -n org.example.protectedcorecheck/.MainActivity
result=
tries=0
while [ -z "$result" ] && [ "$tries" -lt 60 ]; do
  sleep 2
  tries=$((tries + 1))
  result=$("$adb" logcat -d | grep -o 'protected-core-check: .*' | head -1 || true)
done
echo "${result:-no result}"
case $result in
  'protected-core-check: ok'*) code=0 ;;
  *)
    code=1
    "$adb" logcat -d '*:E' | tail -80
    ;;
esac
"$adb" emu kill || true
exit "$code"
