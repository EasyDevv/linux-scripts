#!/bin/sh
root="$HOME/.local/share/scripts"
. "$root/dev/bun-bin/bun-bin.sh"
bun_bin atree "$root/git/atree" "" "$@"
