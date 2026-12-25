# Skills were never found again after a compaction

Conclusion: fixed in the pi client. The classifier was right; the client kept telling it to leave the skill out.

- Evidence: session `01a2a660-f8b3-72db-833c-504dc1457374` (dashboard). `elevate-aesthetics` arrived with its body at 04:48, the session compacted at 06:13, and every later prompt said "nothing applies (asked 82 of 82)". Judged without `loaded`, the 05:48 and 06:04 prompts score it 0.952 and 0.972.
- Root cause: `session_compact` sent the rules again, but hinted and loaded skills stayed in `loaded`, which the daemon never returns.
- Changed: `harness/core/skills.ts` (`forgetSkills`, also on a `compaction` entry in `restoreSkillState`), pi `extensions/decision/index.ts`, `CONTRACTS.md`, two cases in `evals/find_skill.jsonl`.
- Check: replaying the session's entries at 06:33 with the 06:04 prompt returned nothing before and build-frontend, elevate-aesthetics, improve-ux after. `bun test core agy` 172 pass, pi `extensions/decision` 59 pass, `decision eval --all` recall 0.979 (floor 0.9).

## Backlog

- Not seen live yet: no pi session has compacted with the new code. Check: after the next compaction, the next prompt's `decision-find-skill` entry asks about the full catalog again.
- agy reports no compaction to its hooks, so a skill claimed before one stays left out there. Check: look for a compaction event in agy release notes.
- A skill given only as a name, and never read, also stays left out until a compaction. Not measured how often that loses a skill.
