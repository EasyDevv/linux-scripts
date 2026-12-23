#!/usr/bin/env bash
# emu-soak.sh: measure how often the emulator itself dies. It opens and force-stops drawing apps in
# a loop, the moment gfxstream crashes in (google/gfxstream#192), on a throwaway (-read-only) copy
# of an AVD. The judge is the emulator process, not adb. Run it before changing the emulator
# version or GPU mode; keep a run that crashes as proof that the loop still finds the bug.
# SOAK_SNAPSHOT=droid-ready loads that snapshot instead of booting cold.
# Usage: emu-soak.sh AVD ROUNDS [GPU] [PORT] [EMULATOR_BINARY]   Exit 0 survived, 1 died, 3 no boot.
set -uo pipefail

avd="${1:?AVD}" rounds="${2:?ROUNDS}" gpu="${3:-host}" port="${4:-5580}"
export ANDROID_SDK_ROOT="${ANDROID_HOME:-/opt/android-sdk}"
bin="${5:-$ANDROID_SDK_ROOT/emulator/emulator}"
serial="emulator-$port"
log="$(mktemp "/tmp/emu-soak-$port-XXXX.log")"
a() { timeout 20 adb -s "$serial" "$@" </dev/null; }

load=(-no-snapshot)
[[ -n "${SOAK_SNAPSHOT:-}" ]] && load=(-snapshot "$SOAK_SNAPSHOT" -force-snapshot-load -no-snapshot-save)

"$bin" -avd "$avd" -read-only -port "$port" -gpu "$gpu" -no-window -no-audio -no-boot-anim \
	"${load[@]}" >"$log" 2>&1 &
pid=$!
trap 'a emu kill >/dev/null 2>&1; sleep 2; kill "$pid" 2>/dev/null' EXIT
alive() { kill -0 "$pid" 2>/dev/null; }

result() {
	printf '%s gpu=%s %s rounds=%s/%s preempted=%s null_ctx=%s rss=%sMB secs=%s log=%s\n' \
		"$("$bin" -version 2>/dev/null | grep -om1 'version [0-9.]*')" "$gpu" "$1" "$2" "$rounds" \
		"$(grep -c 'context was preempted' "$log")" "$(grep -c 'null ctx' "$log")" \
		"$(awk '/VmRSS/{print int($2 / 1024)}' "/proc/$pid/status" 2>/dev/null)" "$SECONDS" "$log"
}

until [[ "$(a shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]] &&
	a shell pm path android >/dev/null 2>&1; do
	alive || {
		result DIED-IN-BOOT 0
		exit 1
	}
	((SECONDS < 240)) || {
		result NO-BOOT 0
		exit 3
	}
	sleep 1
done

SECONDS=0
apps=()
for p in com.easydev.dashboard com.android.chrome org.chromium.webview_shell com.android.settings; do
	act="$(a shell cmd package resolve-activity --brief -c android.intent.category.LAUNCHER "$p" | tail -1 | tr -d '\r')"
	[[ "$act" == */* ]] && apps+=("$act")
done
((${#apps[@]})) || {
	echo "no app to open" >&2
	exit 3
}

for ((i = 1; i <= rounds; i++)); do
	act="${apps[i % ${#apps[@]}]}"
	a shell am start -n "$act" >/dev/null 2>&1
	sleep "0.$((RANDOM % 9 + 1))"
	((i % 3)) || sleep 2
	a shell am force-stop "${act%%/*}" >/dev/null 2>&1
	alive || {
		result DIED "$i"
		exit 1
	}
done
sleep 3
alive || {
	result DIED "$rounds"
	exit 1
}
[[ "$(a shell echo ok | tr -d '\r')" == ok ]] || {
	result HUNG "$rounds"
	exit 1
}
result SURVIVED "$rounds"
