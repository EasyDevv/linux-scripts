# agents-bridge

Antigravity CLI (`agy`) plugin that connects `agy` sessions to `~/.agents` rules/skills, the `decision` daemon (`harness: "agy"`), auto-lint, `pi-web-access` MCP, and a status line.

## Hooks

| Hook | Behaviour |
| --- | --- |
| `SessionStart` | Injects always-on rules from `~/.agents/rules/*.md` and project `.agents/rules/*.md` (without narrowing `paths:`). |
| `PreInvocation` (`n=0`) | Calls `POST /v1/find_skill` on `lastUserInput`, claims matches, injects `formatTurnMessage`; sends `loop` prompt event. |
| `PreInvocation` (`n>0`) | Drains queued model texts (`pending`) and user notices (`notices`) via `injectSteps`. |
| `PreToolUse` | Maps tool calls to the daemon contract, runs `POST /v1/guard phase=call` (deny / rewrite / queue hint) and `loop` call event. |
| `PostToolUse` | Path tools run `find_skill {paths}` and deferred path rules; records edited files; runs `guard phase=result` on errors. |
| `Stop` | Lints edited files via `lint-files.ts` once per turn (`NO_TOOL_CALL`, not `continuationActive`); findings return `continue` (≤ 8000 chars). |
| `statusLine` | Prints `decision: on` or `decision: down` from `GET /health` (500 ms timeout, 10 s cache). |

## MCP

- `mcp_config.json` registers `pi-web-access` (`~/.pi/agent/node_modules/.bin/pi-web-access-mcp`).

## Install / Uninstall

```bash
bun scripts/install.ts --dry-run   # preview changes
bun scripts/install.ts             # install (idempotent)
bun scripts/install.ts --uninstall # reverse changes
```

Installer manages:
- symlink `~/.gemini/config/plugins/agents-bridge` → this directory (refuses non-symlinks);
- `plugin.json` `skills` (`~/.agents/skills` and the `skills-routed` / `skills-optional` category folders);
- `~/.gemini/antigravity-cli/settings.json` `statusLine` (original backed up once to `settings.json.bak-agents-bridge`);
- project `.agents/skills.json` for repos under `~/dev`, `~/chat`, `~/.local/share/scripts` (max depth 4).

Override target directory with `AGY_HOME`.

## Routed skills as / commands

agy follows symlinks but scans one folder level and never loads a project-scope skill that resolves outside the repo, so:

- `plugin.json` `skills` lists `~/.agents/skills` and every category folder of `~/.agents/skills-routed` and `~/.agents/skills-optional` (absolute paths give plain `/name`).
- A project with its own routed skills gets one git-excluded `.agents/skills.json` naming its folders; links into `skills-optional` come from the global list.
- Both refresh at session start and apply from the next session.
- Every routed `SKILL.md` carries `disable-model-invocation: true`, so the model's catalog never lists them (about 9.5k input tokens per call saved); decision hints them per prompt. As a backstop `PreToolUse` keeps a routed `SKILL.md` closed until decision picks it, the person types `/<name>`, or decision is down (`lib/skill-gate.ts`). SessionStart warns about a routed skill without the flag.

## Debug

- Set `AGY_BRIDGE_DEBUG=1` to log hook errors to stderr (hooks still fail open and print `{}`).
- State dir: `${AGY_BRIDGE_STATE:-${XDG_STATE_HOME:-~/.local/state}/agy-bridge}` (`<conversationId>.json`, `statusline-cache.json`).

## What agy cannot do

From `CONTRACTS.md` › agy client:
- `model_route` (a hook cannot switch the model mid-session)
- `find_tool` (agy has no deferred tool set)
- a guard `hint` on a successful result (`PostToolUse` gets no output; the text waits for the next model call instead)
- `history` (hooks see only `lastUserInput`)

## agy quirks found while porting (1.6.1)

- PreToolUse `overwrite` applies without a `decision` key, so a guard rewrite never auto-approves a call.
- Hook payload shapes: `~/.agents/docs/plan/261219-agy-hook-payloads.jsonl`.
