#!/bin/sh
# Runs a TypeScript command as a compiled binary (`bun compile`, machine code ahead of time):
# it starts in half the time.
#   . bun-bin.sh; bun_bin NAME DIR "BUILD FLAGS" [ARG…]     (DIR/main.ts is the entry)
# The binary lives in ~/.cache/bun-bin and is built again when a source file, a lockfile, a prompt
# or Bun itself is newer, so an edit takes effect on the next run as before. When the build fails
# the source runs instead: a command never stops working because of it.
bun_bin() {
	name=$1 dir=$2 flags=$3
	shift 3
	bun="${BUN_BIN:-$HOME/.proto/bin/bun}"
	bin="${XDG_CACHE_HOME:-$HOME/.cache}/bun-bin/$name"
	stale=
	# Shell built-ins only: this runs on every call. Folders count too (a file added or removed).
	for file in "$dir" "$dir"/*.ts "$dir"/package.json "$dir"/bun.lock "$dir"/node_modules \
		"$dir"/features "$dir"/features/*.ts "$dir"/prompts "$dir"/prompts/* "$dir"/prompts/*/* "$bun"; do
		if [ "$file" -nt "$bin" ]; then
			stale=1
			break
		fi
	done
	if [ -n "$stale" ] || [ ! -x "$bin" ]; then
		mkdir -p "${bin%/*}"
		part="$bin.$$"
		# Its own name until it is whole: two calls at once never run half a binary.
		# shellcheck disable=SC2086 # flags is a word list
		if (cd "$dir" && "$bun" compile $flags ./main.ts --outfile "$part") >"$bin.log" 2>&1 &&
			mv -f "$part" "$bin"; then
			:
		else
			rm -f "$part"
			echo "$name: compile failed ($bin.log); running the source" >&2
			exec "$bun" "$dir/main.ts" "$@"
		fi
	fi
	exec "$bin" "$@"
}
