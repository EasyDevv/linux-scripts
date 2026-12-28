#!/usr/bin/env bash
# Proves app isolation with throwaway containers started with the same limits as the template.
set -uo pipefail
. /etc/host-standard/env
image=docker.io/library/busybox:stable
bad=0
want() { # yes|no name command...
	local expect=$1 name=$2 got=no
	shift 2
	"$@" >/dev/null 2>&1 && got=yes
	if [[ $got == "$expect" ]]; then echo "ok   $([[ $expect == yes ]] && echo allowed || echo blocked): $name"; else
		echo "FAIL $name: wanted $expect, got $got"
		bad=1
	fi
}
read -ra apps <<<"$APPS"
trap 'podman rm -ft0 "${apps[@]/#/smoke-}" >/dev/null 2>&1; [[ -n ${pid:-} ]] && kill $pid' EXIT
podman pull -q $image >/dev/null || exit 1
n=0
for app in "${apps[@]}"; do
	n=$((n + 1))
	podman run -d --replace --name "smoke-$app" --network "app-$app" --ip "10.90.$n.250" --userns=auto --read-only \
		--cap-drop=all --security-opt=no-new-privileges --pids-limit=64 --memory=64m $image \
		sh -c 'mkdir -p /dev/shm/w; echo hi >/dev/shm/w/index.html; exec httpd -f -p 8080 -h /dev/shm/w' >/dev/null || exit 1
done
box() { podman exec "smoke-${apps[0]}" "$@"; }
get() { box wget -q -T4 -O- "$1"; }
public=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
python3 -m http.server 8999 --bind 0.0.0.0 -d /usr/share/doc/podman >/dev/null 2>&1 &
pid=$!
for _ in $(seq 50); do
	curl -s -o /dev/null http://127.0.0.1:8999/ && break
	sleep 0.1
done
control() { # The target must answer root, or "blocked" below would prove nothing.
	"$@" >/dev/null 2>&1 || {
		echo "FAIL control: $*"
		bad=1
	}
}
control curl -fsm4 http://10.90.1.1:8999/
control curl -fsm4 "http://$public:8999/"
control timeout 4 bash -c 'head -c3 </dev/tcp/10.90.1.1/22'
[[ ${#apps[@]} -gt 1 ]] && control curl -fsm4 http://10.90.2.250:8080/
uid() { ps -o uid= -p "$(podman inspect -f '{{.State.Pid}}' "smoke-$1")" | tr -d ' '; }
first=$(uid "${apps[0]}")
second=$(uid "${apps[1]:-${apps[0]}}")
[[ $first =~ ^[0-9]+$ && $second =~ ^[0-9]+$ ]] || {
	echo "FAIL control: container uids"
	bad=1
}
curl -sm4 -o /dev/null http://169.254.169.254/ || echo "note no cloud metadata service answers root here either"
want yes "app reaches the internet with DNS" get http://deb.debian.org/
want no "app reaches a host port by bridge address" get http://10.90.1.1:8999/
want no "app reaches a host port by public address" get "http://$public:8999/"
want no "app reaches host SSH" box sh -c "nc -w4 10.90.1.1 22 </dev/null | grep -q SSH"
want no "app reaches cloud metadata" get http://169.254.169.254/
[[ ${#apps[@]} -gt 1 ]] && want no "app reaches the other app" get http://10.90.2.250:8080/
want no "app writes its image" box touch /x
want no "app is host root" test "$first" -eq 0
[[ ${#apps[@]} -gt 1 ]] && want no "apps share a uid range" test "$first" -eq "$second"
as() {
	local user=$1
	shift
	setpriv --reuid="$user" --regid=nogroup --clear-groups "$@"
}
want yes "tunnel user reaches the app" as cloudflared curl -fsm4 http://10.90.1.250:8080/
want no "tunnel user reaches a host port" as cloudflared curl -fsm4 http://127.0.0.1:8999/
want no "another user reaches the app" as nobody curl -fsm4 http://10.90.1.250:8080/
exit $bad
