# A find_skill answer slower than the client wait was thrown away

Conclusion: fixed in the two clients' wait times. The daemon answered in 3–5 s on 0.7% of calls and both clients had given up before it did, so those turns got no skill and no rule at all.

- Evidence: `pi-down.jsonl` 31 rows, 24 of them 2026-12-24..27, all `feature: find_skill`, reason `no answer (daemon unreachable, timeout, or bad reply)`. Over `log-261222..261227.jsonl` 24 of 3471 `find_skill` results took over 3000 ms, p99 2814 ms, max 5075 ms. Two of those are this thread's own turns: session `01a2b4f9-70a1-...` timed out at 00:49:38 and the daemon logged its answer (4710 ms) at 00:49:40; session `01a2b4f9-abb3-...` timed out at 01:01:28 and the daemon logged "nothing applies" (4859 ms) at 01:01:30. The person saw "decision is down, so no skill was picked for this prompt".
- Root cause: pi waited `findSkill.timeoutMs` 3000 ms (`~/.pi/agent/config.jsonc`), agy waited `TIMEOUTS.findSkill` 4000 ms, and the classifier backend (`openrouter/liquid/d1.3`, `pplx-decider-v1.3:free`) reaches 5.1 s.
- Changed: pi `~/.pi/agent/config.jsonc` `decision.findSkill.timeoutMs` 3000 → 6000; agy `~/.local/share/scripts/dev/harness/agy/lib/client.ts` `TIMEOUTS.findSkill` 4_000 → 6_000 (parity, per `decision-harness-clients`). No daemon change.
- Check: `decisionConfigFromRoots([readJsonc(~/.pi/agent/config.jsonc)])` prints `findSkill.timeoutMs = 6000`; `bun test extensions/decision/config.test.ts` 4 pass; `bun test agy/hooks agy/lib` 58 pass, 2 pre-existing failures in `session-start roles summary` about the autopilot flag, unrelated; live `pi --no-session -p "조사 문서 정리해줘"` (deepseek-v4.1-flash) logged `2 skills, 0 rules (asked 86 of 86)` returning write-doc and write-study-doc.

## Backlog

- Not measured with real slow answers: no `find_skill` call over 6 s has been observed, so 6000 covers the observed maximum (5075 ms) with little margin. Check: watch `pi-down.jsonl` for a new row; if one appears with a latency above 6000 ms in the log, raise again.
- `findTool.timeoutMs` is still 3000 on both sides. Not changed here because `auto` is off and the tool is model-invoked, so a late answer costs one tool call, not the turn. Check: grep `pi-down.jsonl` for `find_tool`.
- The pi code default (`extensions/decision/config.ts` `findSkill.timeoutMs: 3_000`) is unchanged, so a config without the key falls back to 3000. Check: `decisionConfigFromRoots([{} as never])`.
- The write-doc description still misses "다시 써줘 / 정리해줘" phrasing without report nouns (probe 0.47 and 0.30 against the 0.5 threshold). Owner: `chat/.agents/skills-routed/writing/write-doc/SKILL.md` description; not changed in this run.
- write-doc is a project-routed skill registered only under `/home/easydev/chat`; with no `cwd` or another project it is not in the catalog (86 → 77 entries). By design, noted because it reads as a miss.
