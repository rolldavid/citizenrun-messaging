#!/bin/sh
# Builds the application, starts it in an emulator and waits for its result.
set -eu
cd "$(dirname "$0")"
tools=$ANDROID_HOME/cmdline-tools/latest/bin
emulator=$ANDROID_HOME/emulator/emulator
adb=$ANDROID_HOME/platform-tools/adb
image='system-images;android-36;google_apis;x86_64'
boot_seconds=600

npx expo prebuild --platform android --no-install --clean
(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon --quiet)
(cd android && ./gradlew :citizenrun-protected-core-expo:testDebugUnitTest \
  -PreactNativeArchitectures=x86_64 --no-daemon --quiet)
echo 'the requests for a passkey are right'

yes | "$tools/sdkmanager" "$image" emulator platform-tools > /dev/null || true
# Without the processor's help the emulator takes too long to be of use.
"$emulator" -accel-check

# avdmanager follows XDG_CONFIG_HOME and the emulator does not. Both follow this.
ANDROID_AVD_HOME=$(mktemp -d)
export ANDROID_AVD_HOME
log=$ANDROID_AVD_HOME/emulator.log
echo no | "$tools/avdmanager" create avd --force --name check --package "$image"
"$emulator" -list-avds

"$emulator" -avd check -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect > "$log" 2>&1 &
running=$!

finish() {
  code=$?
  trap - EXIT
  if [ "$code" -ne 0 ]; then
    echo '--- the end of the log of the emulator'
    tail -60 "$log"
    echo '--- devices and room on the disk'
    "$adb" devices || true
    df -h "$ANDROID_AVD_HOME" || true
  fi
  kill "$running" 2> /dev/null || true
  wait "$running" 2> /dev/null || true
  rm -r "$ANDROID_AVD_HOME" || true
  exit "$code"
}
trap finish EXIT

waited=0
until [ "$("$adb" shell getprop sys.boot_completed 2> /dev/null || true)" = 1 ]; do
  if ! kill -0 "$running" 2> /dev/null; then
    echo 'the emulator ended by itself'
    exit 1
  fi
  if [ "$waited" -ge "$boot_seconds" ]; then
    echo "the emulator did not start within $boot_seconds seconds"
    exit 1
  fi
  sleep 2
  waited=$((waited + 2))
done
echo "the emulator started after about $waited seconds"

"$adb" install android/app/build/outputs/apk/release/app-release.apk
"$adb" logcat -c
"$adb" shell am start -W -n org.example.protectedcorecheck/.MainActivity
result=
tries=0
while [ -z "$result" ] && [ "$tries" -lt 150 ]; do
  sleep 2
  tries=$((tries + 1))
  result=$("$adb" logcat -d | grep -o 'protected-core-check: .*' | head -1 || true)
done
echo "${result:-no result}"
case $result in
  'protected-core-check: ok'*) ;;
  *)
    "$adb" logcat -d '*:E' | tail -80
    echo '--- what the application said, and whether it still runs'
    "$adb" logcat -d | grep -E 'protected-core-|ReactNative|AndroidRuntime|SoLoader|ANR in' | tail -40 || true
    "$adb" shell pidof org.example.protectedcorecheck || true
    exit 1
    ;;
esac
