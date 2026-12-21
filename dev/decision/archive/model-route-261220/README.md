# model routing tiers (retired 261220)

Retired by the pstack orchestration plan (§8 P0; user-confirmed 261220): the `quick ~ premium`
tier grades, the daemon's prompt model routing endpoint and its prompt version file moved here as
history. The single source for model roles is now `~/.config/orchestration/roles.json`, written by
the dashboard and folded into pi `models.profiles` by `extensions/lib/grades.ts`.

Kept: `skipReason` moved to `features/skip.ts` (find_skill / find_tool still share it).
