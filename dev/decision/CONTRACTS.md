# decision — feature contracts

Shared by the daemon features, the pi extension (`~/.pi/agent/extensions/decision/`), the agy
(Antigravity CLI) plugin (`~/.local/share/scripts/dev/harness/agy/`), both built on the shared client
core (`~/.local/share/scripts/dev/harness/core/`: response types, `decisionClient(harness)`, claim and
formatting policy), the Claude Code plugin (archived
261219: `~/.agents/plugins-archive/decision/`), and `decision eval` / `decision audit`. Change a
contract here first.

The live clients are pi and agy (261219). A feature lands in both where agy has the hook for it; where
it cannot, the section says so. The Claude notes below describe what the archived plugin did; they are
not a to-do list for new work.

### agy client (`harness: "agy"`)

- Hooks, not an extension API: `SessionStart` (always-on rules), `PreInvocation` (`invocationNum` 0:
  `find_skill` on `lastUserInput` + loop prompt event; later calls: queued notices), `PreToolUse`
  (`guard` call phase, loop call event), `PostToolUse` (path-touch `find_skill {paths}`, guard result
  phase), `Stop` (auto-lint). Everything reaches the model as an injected `systemMessage` step in the
  transcript, or as the tool's `overwriteResult` for a failed call.
- Tool mapping onto the daemon's names: `run_command {CommandLine}` → `bash {command}`,
  `read_file {Path}` → `read {path}`, `edit_file {Path, Target, Replacement}` → `edit {path, oldText,
  newText}`, `write_file {Path, Content}` → `write {path}`. A `rewrite` maps back (`command` →
  `CommandLine`, `path` → `Path`) through PreToolUse `overwrite`.
- Routed skills: `plugin.json` lists the `skills-routed` / `skills-optional` folders for `/name`; their
  `disable-model-invocation: true` keeps them out of the model's catalog. As a backstop PreToolUse denies
  a read of a routed `SKILL.md` (`read_file`, or a shell command naming one) unless find_skill claimed it
  this session, the person typed `/<name>`, or find_skill did not answer for the turn (fail-open). pi
  needs no gate: it never lists routed skills.
- Cannot: `model_route` (a hook cannot switch the model mid-session), `find_tool` (agy has no deferred
  tool set), a guard `hint` on a successful result (PostToolUse gets no output; the text waits for the
  next model call instead), `history` (hooks see only `lastUserInput`).

## Common

- Daemon: `http://127.0.0.1:45130` (`DECISION_URL` overrides). Every client is fail-open: no answer,
  timeout, non-2xx, or `status != "routed"` changes nothing.
- A backend that fails with a connection error (EPROTO, ECONNRESET, EAI_AGAIN, TLS handshake …) is
  tried once more at once while the call is under 1.2 s and parked for 10 s, a timeout or abort for 10 s,
  another classifier error for 60 s, a thrown non-network error for 10 min (`engine.ts`). A blip must
  not make every harness show `unavailable` for minutes (261121).
- Which classifiers exist: the central model catalog (`../models-catalog/CONTRACTS.md`, the list Settings › Models
  shows), then pi-ai's built-in list. A `config.json` `backends` entry the daemon cannot resolve is logged as
  `skipped: "<model>: not in catalog"` and the next entry answers; check `skipped` after pinning a model.
- Every feature result carries `FeatureResult` (`features/types.ts`): `decisionId?`, `status:
  routed | skipped | unavailable`, `reason`, `notes[]`, `backend?`, `calibrated?`, `latencyMs?`.
- Every body may carry `harness` (`pi` | `agy` | `claude` | `cli` | `eval`) and `sessionId` (the harness's
  own session id, so `decision audit` can join the log with the transcript).
- Skips (slash command, acknowledgement, short continuation with history) come from
  `skipReason` in `features/model-route.ts`, so every feature skips the same prompts.
- `history` is the last two user/assistant exchanges, each clipped to 600 chars. Both clients send it on
  `find_skill` and `model_route` prompt calls: pi from the session branch (`historyExcerpt`), Claude Code
  from `$.session.messages()` on `prompt.submit`, `AskUserQuestion` answers and auto-continuation
  (`hooks/decision.ts` `historyExcerpt`). Without it a short continuation is routed as fresh work.
- A feature is a `FeatureDef` (`features/types.ts`) registered in `features/index.ts`; its
  questions live in `prompts/<name>/vN.json`; its eval cases in `evals/<name>.jsonl`.

## Tiers (`~/.config/decision/tiers.json`, `tiers.ts`)

- `{pi: [{name, minDemand, enabled?, models: [{model, thinkingLevel?}]}], route: {holdAboveTokens}}`.
  One list, ordered by `minDemand` with the first at 0 and at least one tier on; names and bands
  are its own. Default: quick 0 · standard 0.5 · high 1.5 · premium 2.5. The Claude tier list was
  removed (261219): a file that still carries a `claude` key, or the legacy single list
  `{tiers: [{name, minDemand, pi, claude}]}`, parses and the `claude` key/alias is ignored. The
  daemon never rewrites the file.
- model_route's demand (0–3) picks the tier on whose band it holds. `enabled: false` switches a tier
  off: its band goes to the nearest tier on below it, else the lowest tier on.
- pi reads `pi[].models` as that name's `models.profiles` ladder (a `config.jsonc` profile of the same
  name wins). Claude Code no longer applies `claude[]` to subagents (261111): Agent models are
  Claude Code's own (cc-proxy, which mapped an alias to another provider, is archived since 261219 in
  `~/.local/share/scripts/dev/archive/cc-proxy`). `claude[]` is no longer a tier list the daemon
  reads (261219); the dashboard's Lead role still reads it. Effort is model_route's `effort`, never
  a tier's.
- `route.holdAboveTokens`: past this context size a harness keeps its current model **and effort**
  in both directions (an effort change can bust the provider's prompt cache). Subagents and new
  sessions start with an empty context, so the hold never applies to them.
- The dashboard (Settings › Models) writes the file; every reader re-reads it on change.
- Optional top-level `slots` (dashboard-owned; the daemon ignores it — `parseTiers` reads only
  `pi`/`route`, and the file on disk is never rewritten by the daemon, so the key is
  preserved): `{plan: [rung], execute: {cheap: [rung], standard: [rung], frontier: [rung]},
  review: [rung], smoke: [rung]}` where a rung is `{harness: pi|claude|agy, model, effort}`.
  A slot is a role, not a model name: the dashboard's planner names a slot per child and the
  ladder picks the first rung that is neither cooling down nor (for agy) not offered by the
  account. Absent means the dashboard's built-in defaults (Neon-first plan ladder included).

## `POST /v1/model_route` (done)

- in: `{prompt, history?, cwd?, currentModel?, contextTokens?}`
- out: `{tier?, tiers?: {pi}, effort?: low|medium|high|xhigh, kind?, demand?}` — `tier` is pi's
  tier list whichever harness asked (the Claude tier list was removed, 261219; `tiers` keeps its
  object shape with only `pi`); `effort` is for Claude.
- Client switches (harness-local, no daemon change; the daemon is asked the same way either way):
  - **pi**: `config.jsonc` › `models.route.effort` (default `true`). `false` drops the tier's thinking
    level: a model picked by hand is left alone and the call is not sent at all; `decision/auto` still
    follows the tier's model and keeps the session's current level. The `/decision` dialog
    (`extensions/decision/panel.ts`, `settings.ts`) flips this and each other feature switch
    (`models.route.enabled`, `workloads.decision.{findSkill,findTool,loop,guard}`) and writes the
    key back to `config.jsonc` with its comments kept. `/decision status|why|on|off` still work, and
    without a terminal a bare `/decision` prints status.
  - **Claude Code**: no counterpart for `effort`: the plugin reads only `tier`/`kind` from this answer
    and never applies `effort`, so there is nothing to switch. Its switches are `loop` and `guard` in
    `~/.config/decision/claude.json`, edited by hand; the plugin has no settings dialog yet.

## `POST /v1/find_skill`

- in: `{prompt, history?, cwd?, loaded?: string[]}` — `loaded` names (skills or rules) already in
  context; they are never returned again.
- out: `{skills: [{name, path, description, p, body?}], rules: [{name, path, scope: "global"|"project", p,
  body}], candidates: number}` — a rule's `body` is its text without frontmatter. A skill carries `body`
  (its `SKILL.md` without frontmatter) only when the prompt version sets `limits.injectThreshold` and the
  skill is among the top `injectMax` (default 1) at p ≥ it and ≤ `injectMaxChars` (default 12000): the
  harness then puts the body in context itself, and a skill without `body` stays a hint.
- Catalog: skills `~/.agents/skills-routed/{<name>,<category>/<name>}/SKILL.md` and the same under
  `{projectRoot}/.agents/skills-routed/` (a folder without `SKILL.md` is a category, one level; the
  name never includes it);
  rules `~/.agents/rules-routed/*.md`, `{projectRoot}/.agents/rules-routed/*.md`. `projectRoot` is
  the nearest ancestor of `cwd` holding `.git`, else `cwd`.
- Routed skill frontmatter may set `delegate: quick|standard|high`: the skill's work (computer use,
  browsing, a phone or VM driven by script) runs well on a cheap worker, so every entry for it
  carries `delegate` (body, hint, path and keyword hits alike; any other value is dropped). pi
  appends one delegation note after the skills it delivers: `subagent` with agent `worker-sub` and
  that `grade` (Claude Code adds none: its pi worker plugin was removed 261111); the brief names the
  `SKILL.md` path, takes the report as the result (one cheap read-back at most) and keeps that tier.
  The brief also tells the worker to stop and report after two failed tries when the browser,
  desktop or device does not respond, instead of diagnosing it.
  The parent keeps the work when it is one or two short commands, when the person asked to act on
  their live screen or to confirm each step. Measured in `docs/backlog/261105-computer-use-quick-delegation.md`
  (the scripts repo). A worker child (`PI_SUBAGENT=1`) never adds the note, so it does not re-delegate.
  pi has no worker switch (its `subagent` has
  none to read), so its note is unconditional.
- Routed rule frontmatter: `description:` (one line, what work it governs) and optional
  `skills: [a, b]` (also load this rule when one of those skills is selected).
- A touch report (`paths` and an empty `prompt`, prompt version with `limits.scriptFirst`) answers
  from `paths:` globs alone: matched rules, plus as hints (`p: 1`, no `body`) the skills whose glob
  matched and the skills a matched rule names in `skills:`. A prompt with a matched rule asks Jev
  about those paired skills too, past the shortlist. Clients append both to the tool result.
- Jev down or slow: `paths:` globs answer as above, plus keyword-matched candidates from the prompt
  (name + description token overlap, Korean by 2+ char substring), capped at 3 skills and 2 rules at
  `p: 0.4`. They arrive as hints only: no `body` (rules too), and the result carries `fallback: true`
  with reason `fallback: keyword (Jev unavailable)`. With no path or keyword match the answer stays
  `unavailable`. Clients render fallback entries as name+path lines marked `[fallback]`, never as
  bodies.
- Exposure is the folder plus an authored flag. `skills-routed/` is scanned by pi as no skill folder,
  and agy (which lists it for `/name`) skips it in the model catalog because every routed `SKILL.md`
  carries `disable-model-invocation: true` (261219; the catalog ignores the key), so a
  routed skill reaches the model only through this answer: a body, or a hint the model follows by
  reading the `SKILL.md` at `path` (not the Skill tool, which does not know it). `.agents/skills/`
  holds manual skills: the harnesses scan it, their authored `disable-model-invocation: true` keeps
  them out of the model catalog, `/name` (Claude Code) and `/skill:name` (pi) run them, and the
  catalog never reads it. Both clients offer `/routed <name>` to load a routed skill by hand, and
  register each routed skill as a command (`/<name> [request]` in Claude Code, `/skill:<name>` in
  pi) that loads it and sends the request; on a turn find_skill does not answer they list the
  routed skills by root, once a session.
  A client shows its link state in the footer (pi) or status line (Claude Code): `decision: on`
  while the daemon answers (at session start `GET /health` with `ok: true` stands in until the first
  prompt; after that find_skill's answer, a skip counts as one), `⚠ decision down · no skills` (Claude
  Code: `decision: ⚠ down · no skills`, the engine adds the prefix) while find_skill gets no answer or
  `unavailable`. Each such miss is also appended, best effort and capped at 200 lines, to
  `~/.local/state/decision/<harness>-down.jsonl` (`claude-down.jsonl`, `pi-down.jsonl`): the daemon
  logs only calls it received, so a client timeout or refused connection shows up only there.
- Human-text entry points routed — Claude: `prompt.submit` (typed or queued, composer origin),
  `AskUserQuestion` answers (PostToolUse), auto-continuation feedback that is not `isMeta`; pi:
  `input`/`before_agent_start`, `ask_user_question` answers (tool_result), `steer`/`followUp` while
  streaming (`queued.ts`, delivered via `sendMessage`).
- Rows for what was injected (client-side, no daemon field; both harnesses). Injected context is
  invisible in a transcript, so each client draws what a native Skill call draws, per rule or skill,
  under the row that carried it, in the same words: `● Skill(<name>)` over
  `  ⎿  Successfully loaded skill · <~path> · <N> lines` (`Rule(<name>)` / `loaded rule` for a rule,
  `Successfully reloaded …` for the same name injected again after a compaction cleared the claimed
  set, `Suggested skill · <~path>` for a hint with no body); six entries at most, then `● … and <n> more`.
  Only the look is borrowed: the model is not steered into a real Skill call (hints still say
  "Read the SKILL.md"). Claude Code has no API for a native row (a plugin's `$.tool.call`,
  `session.append` and an `@path` in the prompt were each tried: none is drawn), so `ui.render`
  decorates the `UserMessage` row (kept by prompt text) and the `ToolResult` row (kept by
  `tool_use_id`) from `rows` in the session state file (`render.tsx`; `/routed` and `/<name>` write the
  same words as their output). pi sends the hint with `display: true` and a `registerMessageRenderer`
  that draws the lines, not the body.

## `POST /v1/find_tool`

- in: `{userRequest, actionsTaken?: string[], assistantSaid?: string[], inactive: [{name, description}], topK?}`
- out: `{activate: [{name, p}], done?: number}` — additive only; `done` is advisory.

## `POST /v1/loop`

- in: `{sessionId, harness, agentId?, events: [{kind: "prompt", text?} | {kind: "call", tool, args} |
  {kind: "result", tool, args, output, isError} | {kind: "answer", text}]}` — `answer` is a run that
  ended on text alone; `agentId` keeps a subagent's counters apart.
- out: `{detections: [{tier, action: nudge|continue|shadow, tool?, count, message, failureClass?}]}`.
- Rules (pydantic LoopDetection): `exact_repetition` 5-in-10, `error_cycle` 3 identical results,
  `alternation` 3 A-B cycles, `monologue` 3 near-identical answers → `nudge` (the model reads `message`
  with the next tool result or prompt).
- `runaway`: a promise-shaped last sentence ("Let me run…", "…하겠습니다.") is asked to Jev; p ≥ 0.7 →
  `continue` (the harness forces one more turn), at most once per prompt.
- Maker (`subagent`, `Agent`): the same task again → `maker_duplicate`; a redispatch after a failed run
  → `maker_retry` with Jev's `failureClass`. Both `shadow`: logged and shown, never sent to the model.
- Clear results are not logged.

## `POST /v1/guard`

- in: `{harness, gateHarness?, sessionId?, cwd?, phase: "call" | "result", tool, args, output?, isError?}`.
  `gateHarness` (guard-replay, `decision eval`) is the harness the call stands for: rules gated on a
  harness read it, while the log keeps `harness: "eval"`. Clients ask
  only where a rule can fire: `call` for a shell call (`bash`, `Bash`), under pi a search tool
  (`find`, `grep`; Claude Code has none, it searches through Bash), and a `read`/`edit`/`ls` (Claude
  `Read`/`Edit`, `args.file_path`) whose path does not exist (the client checks the filesystem first, so
  an existing path never waits for the daemon); `result` for a failed edit (`edit`, `Edit`) and a failed
  `read`/`Read`/`find`/`grep`/`ls`. Code only, no Jev: one answer per shell call, so the daemon answers at once and the client
  waits at most `timeoutMs` (default 300), then runs the call unchanged.
- out: `{action: none | rewrite | deny | hint, rules: string[], args?, message?, notice?}`.
  - `rewrite`: run with `args` instead (the whole argument set: `command` for a shell rule, `path` /
    `file_path` for `path_resolve`; the client assigns every key); `message` goes after the tool result for the model.
  - `deny`: do not run; `message` is the block reason the model reads.
  - `hint`: append `message` to the failed result.
  - `notice`: one line for the person (toast / notify), every action but `none`.
- Rules: `pkill_self` (`pkill -f` without `-A` matches its own shell → add `-A`), `quote_glob` (a
  glob meant for the program as its own word, after `-name`/`-path`/`--glob`/`-g`/`--include`, is
  single-quoted; a glob glued to an option, `--include=*.ts`, matches no file and passes as typed: pi
  runs bash and Claude Code's zsh sets `no_nomatch` in `~/.zshenv`), `rm_trash` (not under
  `harness: claude`: `rm` with only flags trash-put takes, `-rRfidv`/`--recursive|force|dir|verbose|interactive`,
  and a path not under `/tmp` → the command word becomes `trash-put`; `sudo`/`command`/`exec rm`, `\rm`,
  `git rm`, `find -exec rm` stay. Claude Code gets it from an `rm` function in `~/.zshenv`, because a hook
  rewrite is not covered by the auto mode review: a rewritten Bash call must be sent again, a rewritten
  REPL call is refused. `cwd` resolves relative paths; a `~` path is home, never cwd-relative),
  `wide_search` (`find`/`grep -r`/`rg` over `~` or `/` without a depth ≤ 3 → deny; the pi `find`/`grep` tools rooted at `~`, `/` or `/home`, by `path`, an absolute `find` pattern, or the `cwd` → deny), `wait_loop`
  (`harness: claude` only since 261219: pi has no background mode and agy backgrounds a slow
  `run_command` itself (`WaitMsBeforeAsync`); a foreground `until`/`while` loop with
  `sleep` polling a task output file, `/tasks/` or `*.output|*.out|*.log`, → deny toward
  `run_in_background`/Monitor; the client sends `args.run_in_background: true` for a background
  call, which is never denied), `edit_hint` (where
  the oldText's closest match is and its first differing line; overlapping and repeated spans by line),
  `path_resolve` (a `path`/`file_path` that does not exist. `call`: the path is a component of a skill
  folder (`…/.agents/skills*/<group>/<skill>/…`) and the same skill, or the same file name inside it,
  exists exactly once elsewhere (a copy under the `cwd` beats a global one) → `rewrite` with the whole
  `args` and that path. `result` with `ENOENT`/`Path not found`/`File does not exist`: any other miss →
  `hint` with the nearest existing directory's entries and same-name files below it. Filesystem only,
  ≤ 10 ms; `write` is never checked).
- Text the model reads is appended after the tool result, never in the system prompt (cache).
- `none` results are not logged.

## `POST /v1/dispatch`

Moved to the dashboard on 261023: `~/dev/dashboard/apps/server/src/workflow/dispatch/jev.rs`.
The dashboard calls `POST /v1/decide` with feature `dispatch`, version `v1`, harness `dashboard`;
the contract now lives in the dashboard's `docs/plan/261022-agent-composer.md`.

## `POST /v1/outcome`

- in: `{decisionId?, feature, signal, detail?}` → 204.
- signals: model_route `applied`; find_skill `injected` (`detail: {skills, rules, bodies?}` — `bodies` names the skills whose body the harness loaded), `used`
  (`detail: {name}`); find_tool `activated`, `called` (`detail: {name}`).

## Log

`~/.local/state/decision/log-YYMMDD.jsonl`, one JSON per line: `type: decide` (engine call),
`type: result` (`feature`, `version`, `harness`, `sessionId`, `decisionId`, the feature result),
`type: outcome` (above).

## Eval case

`evals/<feature>.jsonl`: `{input: <the HTTP body>, expected: <label>, source: "seed"|<sessionId>, note?}`.
Labels: model_route a tier; find_skill `{skills: string[], rules: string[]}`; find_tool `string[]`.
`FeatureDef.score(expected, result)` returns the metrics.
