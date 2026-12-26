#!/bin/sh
# The daemon of `decision.service`, compiled. The other subcommands (eval, audit, promote) read and
# write this folder, so they run from the source (`main.ts`).
root="$HOME/.local/share/scripts"
. "$root/dev/bun-bin/bun-bin.sh"
bun_bin decision "$root/dev/decision" "--asset prompts" serve
