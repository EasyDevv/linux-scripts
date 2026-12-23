# Fewer and smaller decision calls

## Conclusion

| Change | Measured |
| --- | --- |
| find_skill v8: shared judging text sent once (`policy`) | Jev cost -40% (8 cases); p50 893 → 736 ms; recall equal; precision 0.659 → 0.748 |
| find_tool `auto` off | removes about 36% of pi's classifier calls (14 days: 162 of ~450) |
| guard in-process, loop and outcome gone | 0 HTTP per tool call; about 0.006 ms per call |

## Evidence

- `docs/eval/261223-find_skill-v8-vs-v7.md` holds the last run only (each run overwrites it). 87 seed cases: recall 0.808 both, exact 0.460 → 0.540. 40 synthetic cases: recall 0.863 both, precision 0.631 → 0.698.
- Those recall figures were held down by labels naming retired skills and rules. After relabelling (same day), v8 vs v7: 84 seed cases recall 0.978 both, exact 0.619 vs 0.524, precision 0.795 vs 0.720; 40 synthetic cases recall 0.988 both, exact 0.575 vs 0.475, precision 0.773 vs 0.694.
- Relabelling: renamed skills updated, retired rules removed (`frontend-consistency` now lives in `build-frontend`), cases for opt-in entries moved to a project that links them, 3 cases for retired skills dropped (`orca-cli`, `analyze-grade-waste`, `port-harness`).
- Bodies injected at p >= 0.85: wrong 39 → 26, right 66 → 65. "Wrong" includes renamed labels, so it is an upper bound.

## Rejected

- Keyword shortlist instead of the classifier: recall 0.378.
- 260-character descriptions (v9): recall -0.006 seed, -0.038 synthetic.
- A skill index in the main model's prompt: not measured; estimated to cost more, since the main model rereads it every step.

## Backlog

- Judge `injectThreshold` 0.95 on the relabelled cases (before relabelling it halved wrong bodies but turned 7 right ones into hints).
- `/v1/loop` has no client: remove `features/loop.ts` if nothing needs it by the next cleanup.
