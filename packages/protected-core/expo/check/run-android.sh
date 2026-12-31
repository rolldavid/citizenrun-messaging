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

# On a busy machine adb loses the emulator now and then. A start in which that happened does not count and
# is made again. A call that has no end while the emulator still answers another one is no such case: the
# application may be the cause, so that start counts.
lost=$ANDROID_AVD_HOME/lost
cat > "$ANDROID_AVD_HOME/adb" << EOF
#!/bin/sh
timeout "\${LIMIT:-60}" "$adb" "\$@" < /dev/null 2> "$lost.words"
code=\$?
cat "$lost.words" >&2
if [ "\$code" -eq 124 ]; then
  echo "no end of: \$*" >&2
  if [ "\$(timeout 20 "$adb" shell echo here < /dev/null 2> /dev/null)" != here ]; then
    echo "the emulator gave no answer at: \$*" >> "$lost"
  fi
elif grep -qE "^(adb|error): .*(offline|no devices|device .* not found|closed)" "$lost.words"; then
  echo "adb has lost the emulator at: \$*" >> "$lost"
fi
exit "\$code"
EOF
chmod +x "$ANDROID_AVD_HOME/adb"
adb=$ANDROID_AVD_HOME/adb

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

LIMIT=300 "$adb" install android/app/build/outputs/apk/release/app-release.apk
app=org.example.protectedcorecheck
silent=$PWD/silent
mkdir -p "$silent"

# Everything about an application that says nothing, before anything is done to it.
look() {
  echo "=== round $1, silent for $2 seconds"
  "$adb" exec-out screencap -p > "$silent/round-$1-$2.png" || true
  pid=$("$adb" shell pidof $app || true)
  echo "--- the process: ${pid:-gone}"
  "$adb" shell uptime || true
  echo '--- its whole log'
  [ -z "$pid" ] || "$adb" logcat -d --pid="$pid" | tail -150 || true
  echo '--- what is resumed and has the focus'
  "$adb" shell dumpsys activity activities \
    | grep -E 'Resumed|mFocused|mSleeping|KeyguardShowing|mLastPaused' || true
  "$adb" shell dumpsys window \
    | grep -E 'mCurrentFocus|mFocusedApp|mFocusedWindow|KeyguardShowing|mAwake|mScreenOn' || true
  "$adb" shell dumpsys power | grep -E 'mWakefulness=|mIsPowered|Display Power' || true
  if [ -n "$pid" ]; then
    echo '--- the threads'
    "$adb" shell ps -T -p "$pid" -o TID,S,WCHAN:32,CMD || true
    echo '--- the stacks of Java'
    "$adb" shell kill -3 "$pid" || true
    sleep 5
    "$adb" shell 'cat "/data/anr/$(ls -t /data/anr | head -1)"' > "$silent/round-$1-$2-java.txt" || true
    cat "$silent/round-$1-$2-java.txt"
    echo '--- the stacks below Java'
    "$adb" shell debuggerd -b "$pid" > "$silent/round-$1-$2-native.txt" || true
    cat "$silent/round-$1-$2-native.txt"
  fi
  echo '--- the Keystore'
  "$adb" shell 'debuggerd -b "$(pidof keystore2)"' | grep -vE '^$' | head -150 || true
  "$adb" logcat -d > "$silent/round-$1-$2-log.txt" || true
}

# The window that has the screen. For a passkey the system opens one of its own, also when there is none,
# and it waits for a person.
on_top() {
  "$adb" shell dumpsys activity activities | sed -n 's/.*topResumedActivity=.* u0 \([^ ]*\) .*/\1/p' | head -1
}

# The Android Keystore is a process of its own. Halted, it answers nobody.
keystore() {
  "$adb" shell "kill -$1 \$(pidof keystore2)"
  halted=$2
}

# Does what a person does with that window, and in every round something else.
# 1: the person closes it.
# 2: it is taken away together with the application's own, which is what an update of its owner does, and
#    the person comes back.
# 3: the person closes it, and after the last one the Keystore answers nobody until the application has
#    said so.
# 4: what shows it ends by a fault.
tend() {
  if [ -n "$halted" ] && "$adb" logcat -d | grep -q 'protected-core-step: no keys'; then
    keystore CONT ''
    echo "round $1, the Keystore goes on"
  fi
  top=$(on_top || true)
  case $top in
    *[Cc]redential*Activity)
      echo "round $1, a window waits: $top"
      away=0
      sleep 2
      asked=$("$adb" logcat -d | grep -c 'protected-core-step: a passkey, asked' || true)
      case $(($1 % 4)) in
        1) "$adb" shell input keyevent KEYCODE_BACK ;;
        2) "$adb" shell am force-stop "${top%%/*}" ;;
        3)
          if [ "$asked" -eq 2 ]; then
            keystore STOP yes
            echo "round $1, the Keystore is halted"
          fi
          "$adb" shell input keyevent KEYCODE_BACK
          ;;
        *)
          shown_by=$("$adb" shell ps -A -o PID,NAME | awk 'tolower($2) ~ /credential/ { print $1 }')
          # Without quotes: one number for each process.
          "$adb" shell kill -9 $shown_by
          ;;
      esac
      sleep 2
      ;;
    $app/*) away=0 ;;
    *)
      # Between two windows nothing is in front for a moment.
      away=$((away + 1))
      if [ "$away" -ge 5 ]; then
        echo "round $1, in front is ${top:-nothing}: back to the application"
        "$adb" shell am start -n $app/.MainActivity > /dev/null
        away=0
      fi
      ;;
  esac
}

boot() { "$adb" shell cat /proc/sys/kernel/random/boot_id; }
as_root() {
  "$adb" root
  sleep 3
  LIMIT=120 "$adb" wait-for-device
  booted=$(boot)
}
reach() {
  [ "$("$adb" get-state 2> /dev/null || true)" != device ] || return 0
  echo "round $1, the emulator is not there"
  echo gone >> "$lost"
  LIMIT=120 "$adb" wait-for-device || return 1
  if [ "$(boot)" = "$booted" ]; then
    echo "round $1, it is back, and Android ran on"
  else
    echo "round $1, it is back, and Android has begun anew"
    as_root
  fi
}

as_root
failed=0
halted=
again=0
round=1
while [ "$round" -le "${ROUNDS:-4}" ]; do
  reach "$round"
  rm -f "$lost"
  away=0
  # What does not arrive here is seen below: no result, and a start that does not count.
  "$adb" shell am force-stop $app || true
  "$adb" shell pm clear $app > /dev/null || true
  "$adb" logcat -c || true
  # A main thread that stands still keeps the application from the front: its stacks, at once.
  "$adb" shell am start -W -n $app/.MainActivity || look "$round" start
  started=$(date +%s)
  result=
  looked=
  while [ -z "$result" ] && [ $(($(date +%s) - started)) -lt 200 ]; do
    sleep 1
    reach "$round" || break
    result=$("$adb" logcat -d | grep -o 'protected-core-check: .*' | head -1 || true)
    [ -n "$result" ] || tend "$round" || true
    if [ -z "$result" ] && [ -z "$looked" ] && [ $(($(date +%s) - started)) -ge 100 ]; then
      look "$round" 100
      looked=yes
    fi
  done
  [ -z "$halted" ] || keystore CONT '' || true
  echo "ROUND $round: ${result:-no result} (after $(($(date +%s) - started)) seconds)"
  "$adb" logcat -d | grep -o 'protected-core-s.*' || true
  case $result in
    'protected-core-check: failed'*) failed=1 ;;
    *)
      if [ -s "$lost" ] && [ "$again" -lt 3 ]; then
        again=$((again + 1))
        echo "round $round does not count and is made again:"
        cat "$lost"
        continue
      fi
      [ -n "$result" ] || failed=1
      ;;
  esac
  round=$((round + 1))
done
echo "$again starts did not count, because the emulator was out of reach"
exit "$failed"
