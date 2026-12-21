#!/usr/bin/env bash
# Build-on-demand wrapper for idlewatch.c (Wayland input idle watcher). The binary lives in
# ~/.cache/idlewatch and is rebuilt when the source is newer. Needs gcc, wayland-scanner,
# wayland-protocols, and the libwayland-client headers.
set -euo pipefail

dir="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
bin="${XDG_CACHE_HOME:-$HOME/.cache}/idlewatch/idlewatch"

# Runs in a subshell: plain variables stay visible to the EXIT trap and die with it.
build() {
	xml="$(pkg-config --variable=pkgdatadir wayland-protocols 2>/dev/null || echo /usr/share/wayland-protocols)/staging/ext-idle-notify/ext-idle-notify-v1.xml"
	tmp="$(mktemp -d)"
	out_tmp="$bin.tmp.$$"
	# Script-owned temp paths only.
	trap 'rm -rf "$tmp" "$out_tmp"' EXIT
	wayland-scanner client-header "$xml" "$tmp/ext-idle-notify-v1-client-protocol.h"
	wayland-scanner private-code "$xml" "$tmp/ext-idle-notify-v1-protocol.c"
	mkdir -p "$(dirname "$bin")"
	# shellcheck disable=SC2046
	gcc -O2 -Wall -I"$tmp" -o "$out_tmp" "$dir/idlewatch.c" "$tmp/ext-idle-notify-v1-protocol.c" \
		$(pkg-config --cflags --libs wayland-client)
	mv "$out_tmp" "$bin"
}

if [[ ! -x "$bin" ]] || [[ "$dir/idlewatch.c" -nt "$bin" ]]; then
	(build)
fi

exec "$bin" "$@"
