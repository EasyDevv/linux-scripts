# Claude Code hooks (archived 2026-12-19)

Claude Code is no longer the daily driver, so every hook in `~/.claude/settings.json` was taken out.
`claude-settings-hooks.json` is the exact `hooks` block as it was (a full backup:
`~/.claude/settings.json.bak-261219-archive-hooks`).

| hook | event | file here | was at |
| --- | --- | --- | --- |
| lint collect / run | PostToolUse (Edit/Write) / Stop | `lint/claude-hook.ts` | `dev/lint/claude-hook.ts` |
| subagent-watch | PreToolUse Agent (async, rewake) | `subagent-watch/` | `dev/subagent-watch/` |
| claude-limitwake | StopFailure rate_limit | (binary, trashed) | `~/.local/bin/claude-limitwake` |

- The shared lint runner `dev/lint/lint-files.ts` stays live for pi's `auto-lint` extension.
- `claude-limitwake` is built from `~/dev/home-server/automation/limitwake` (`go build`); that repo is untouched.
- The `improve-subagent-watch` skill moved to `~/.agents/skills-archive/improve-subagent-watch`; its state
  `~/.local/state/subagent-watch/` is left in place.

Restore: move each file back to its "was at" path (`claude-hook.ts` imports `./lint-files.ts`, so it only
runs from `dev/lint/`), rebuild `claude-limitwake` if needed, put `claude-settings-hooks.json` back as the
`hooks` key of `~/.claude/settings.json`, and in `dlint-baseline.json` change the
`dev/archive/claude-hooks/subagent-watch/` entries back to `dev/subagent-watch/`.
