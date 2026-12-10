#!/usr/bin/env bash
# Read-only drift report: per repository, how many files each formatter would change.
#   drift.sh [repo...]   default: every git repo in the dashboard tree.json, minus the "meta" folder
# Columns: code files / off-format (prettier), rs files / cargo fmt diff hunks, py, sh, go files / off-format.
# Tools that are not installed print "-". Never writes.
set -u
DIR=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
TREE=${DLINT_TREE:-$HOME/dev/dashboard/apps/server/projects/tree.json}
PROTO_BUN_VERSION=$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' "$DIR/package.json")
export PROTO_BUN_VERSION
BUN=bun
[ -x "${PROTO_HOME:-$HOME/.proto}/shims/bun" ] && BUN="${PROTO_HOME:-$HOME/.proto}/shims/bun"

repos=("$@")
if [ ${#repos[@]} -eq 0 ]; then
	mapfile -t repos < <("$BUN" -e '
const t = await Bun.file(process.argv[1]).json();
for (const f of t.folders) if (f.label !== "meta") for (const p of f.paths) console.log(p.replace(/^~/, process.env.HOME));
' "$TREE")
fi

files() { git ls-files -co --exclude-standard | grep -E "$1" | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done; }
count() { grep -c . || true; }

printf '%-45s %12s %12s %10s %10s %10s\n' repo "code/off" "rs/hunks" "py/off" "sh/off" "go/off"
for repo in "${repos[@]}"; do
	[ -d "$repo/.git" ] || continue
	cd "$repo" || continue
	code=$(files '\.(js|mjs|cjs|ts|mts|cts|jsx|tsx|svelte|css)$')
	nc=$(printf '%s' "$code" | count)
	pc=0
	[ "$nc" -gt 0 ] && pc=$(printf '%s\n' "$code" | xargs -d '\n' timeout 300 "$BUN" fmt --no-script --list-different \
		--config "$DIR/prettier.config.js" --ignore-path "$DIR/prettierignore" --no-error-on-unmatched-pattern 2>/dev/null | count)
	nr=$(files '\.rs$' | count)
	hr=0
	if [ "$nr" -gt 0 ]; then
		while IFS= read -r m; do
			d=$(dirname "$m")
			# Workspace roots and standalone crates; members are covered by their workspace.
			if [ "$d" = . ] || grep -q '^\[workspace\]' "$m" || ! git ls-files --error-unmatch "$(dirname "$d")/Cargo.toml" >/dev/null 2>&1; then
				n=$(cd "$d" && timeout 300 cargo fmt --all --check 2>/dev/null | grep -c '^Diff in' || true)
				hr=$((hr + n))
			fi
		done < <(git ls-files | grep '\(^\|/\)Cargo.toml$')
	fi
	py=$(files '\.py$')
	np=$(printf '%s' "$py" | count)
	op=-
	command -v ruff >/dev/null && [ "$np" -gt 0 ] && op=$(printf '%s\n' "$py" | xargs -d '\n' ruff format --check --line-length 120 2>&1 | sed -n 's/^\([0-9]*\) files\? would be reformatted.*/\1/p' | tail -1)
	[ -z "$op" ] && op=0
	sh=$(files '\.(sh|bash)$')
	ns=$(printf '%s' "$sh" | count)
	os=-
	command -v shfmt >/dev/null && [ "$ns" -gt 0 ] && os=$(printf '%s\n' "$sh" | xargs -d '\n' shfmt -l 2>/dev/null | count)
	go=$(files '\.go$')
	ng=$(printf '%s' "$go" | count)
	og=-
	command -v gofmt >/dev/null && [ "$ng" -gt 0 ] && og=$(printf '%s\n' "$go" | xargs -d '\n' gofmt -l 2>/dev/null | count)
	printf '%-45s %12s %12s %10s %10s %10s\n' "${repo/#$HOME/~}" "$nc/$pc" "$nr/$hr" "$np/$op" "$ns/$os" "$ng/$og"
done
