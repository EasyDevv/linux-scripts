# decision

Typed routing decisions served over HTTP to two harnesses, pi and agy (Antigravity CLI, 261219).
Claude Code is no longer used as a daily driver (261219) and its client plugin is archived. This
repo is the source of truth; the harness-side clients are thin and fail-open.

## Design intent (user-confirmed 261023)

Settle a design change against these before tuning numbers. Reopen one only on a new fact, and name it.

- **Purpose: behaviour quality.** decision exists so the agent follows the skill and procedure the
  work needs. Smaller context and cheaper models serve that goal; neither may override it.
- **A miss is worse than an extra.** When recall and tokens or cache conflict, recall wins, with no
  token cap. Measure recall before exact and precision.
- **Authority: inject when confident, hint otherwise.** A high-p skill's body goes into context, and
  the rest stay as names and paths. Never block or undo an action because a skill was not read.
- **Every sentence a person writes is routed:** the prompt, question answers (`AskUserQuestion`,
  `ask_user_question`), queued and steering messages, and feedback typed into a denial or a plan
  review. Text the agent writes itself is not routed.
- **Model calls: only where code cannot judge (user, 261223).** One classifier call per routed prompt;
  paths, guard rules and skips are code. Shared question text goes in the state once (`policy`).
- **Latency: find_skill may hold the start of a turn for about 3 s.** Judge every candidate in that
  window (parallel or one wide call); at the deadline, return what has come back.
- **Failure: code fallback.** When Jev is down or slow, `paths:` globs and keyword matching still
  return candidates, as hints only: no bodies and nothing blocked.
- **Routing knowledge lives in the router.** A `SKILL.md` `description` says what the skill does.
  General routing judgments ("pasted inspector JSON or a log is payload, not the request"; "an error
  in a running app is reproduced first") live in `prompts/find_skill/` and `evals/`, not in
  descriptions.
- **Guard: never stop legitimate work (user, 261121).** A guard rule acts only on a call that would
  fail or do harm, and lets the call run (rewrite, a shell setting) before it denies. Its cost on
  legitimate calls (`guard-replay.py` › `guard cost`: a deny re-sent and then succeeding, a rewrite
  Claude auto mode sent back or refused) is measured like its catches; a rule that costs more than it
  saves is narrowed or removed.
- **Verified by labelled eval plus session replay.** `decision eval` reports recall, then exact. A
  reported failure is replayed with pi (`pi --no-session -p`) to check behaviour: was the skill read, did
  the agent ask instead of act.
- **Scope: global features only.** Core features serve every harness: `find_skill` (+rules),
  `guard` (in-process in the clients, no HTTP), and `find_tool` (only when the model asks). A feature only one app uses moves into that app;
  `dispatch` belongs to the dashboard, which may still call `POST /v1/decide` for Jev.

## Harness linkage (do not fork the logic into them)

| Consumer | Path |
| --- | --- |
| shared client core | `~/.local/share/scripts/dev/harness/core/` (`decision-client.ts` = `decisionClient(harness)`, `skills.ts` claims and formatting, `agent-rules.ts`, `guard-path.ts`; pure, `node:*` only, own tests) |
| pi extension | `~/.pi/agent/extensions/decision/` (`index.ts` hooks, `client.ts` binds core to `pi`, `config.ts`; `/decision` dialog: `panel.ts`, `panel-model.ts`, `settings.ts`) |
| agy plugin | `~/.local/share/scripts/dev/harness/agy/` (`hooks.json`, `hooks/*.ts`, `lib/client.ts` binds core to `agy`; contract in CONTRACTS.md › agy client) |
| Claude Code plugin (archived 261219) | `~/.agents/plugins-archive/decision/hooks/` (not installed) |

- Daemon `decision serve` on `http://127.0.0.1:45130` (`DECISION_URL` overrides), run as the
  `decision.service` systemd user unit. Clients change nothing when the daemon is down, slow, or
  answers `status != "routed"`.
- The unit runs `serve.sh`: the daemon compiled with `bun compile`, built again at start when a source file or prompt is
  newer, so an edit still needs only `decision service restart`. `eval`, `audit` and `promote` run from the source.
- Scratch daemon: `DECISION_CONFIG=<file> XDG_STATE_HOME=<tmp> bun main.ts serve`. Do not move `XDG_CONFIG_HOME`:
  it also holds the model catalog, and the free classifier is then skipped as `not in catalog`.
- `CONTRACTS.md` is the shared contract: change it first, then both clients. `POST /v1/*`
  shapes, `FeatureResult`, `harness`/`sessionId`, skip reasons.
- A feature change lands in the pi extension and the agy plugin (`bun test` in each). Where agy's
  hooks cannot carry it, say so in CONTRACTS.md › agy client. The Claude plugin is archived; leave the
  daemon's existing `harness: "claude"` paths as they are.
- Prompt routing tiers retired 261220 (dashboard plan `~/dev/dashboard/docs/plan/261220-pstack-orchestration.md`
  §8 P0): the old `~/.config/decision/tiers` file, `tiers.ts` and the daemon's prompt routing feature
  are archived under `archive/model-route-261220/`. The single source for model roles is
  `~/.config/orchestration/roles.json` (written by the dashboard), folded into pi `models.profiles`.
  Shared prompt skip rules live in `features/skip.ts`.
- `decision audit` joins the decision log with the harness transcripts (`PI_CODING_AGENT_DIR` or
  `~/.pi/agent/sessions`, `~/.claude/projects`).
- Skill exposure is the folder (CONTRACTS.md › find_skill): `.agents/skills-routed/` is find_skill's
  catalog and no harness scans it; `.agents/skills/` holds manual skills the harnesses scan and the
  catalog ignores. Every routed skill carries an authored `disable-model-invocation: true` (261219): agy lists
  routed folders for `/name` and the flag keeps them out of its model catalog. Nothing rewrites it
  automatically; the old Claude-era flag pass is in `archive/skill-flags/`.
