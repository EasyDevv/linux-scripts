# cc-proxy (archived 2026-12-19)

Claude Code is no longer the daily driver, so the local Anthropic proxy that sent its haiku/sonnet
aliases to other providers was retired. `AGENTS.md` here is the original guide, kept as written.

What was taken out of service the same day:

- `cc-proxy.service` stopped, disabled, and removed from `~/.config/systemd/user/` (copy kept here).
- Claude Code plugin `proxy@agents-local` uninstalled; its source moved to
  `~/.agents/plugins-archive/proxy`, and its entry removed from `~/.agents/plugins/.claude-plugin/marketplace.json`.
- Dashboard: Settings › Models › Claude proxy, the home usage card and `/api/cc-proxy/*` moved to
  `~/dev/dashboard/archive/cc-proxy/` (restore steps in its README).

Restore:

1. `git mv dev/archive/cc-proxy dev/cc-proxy` (relative imports such as `../auth/client/central-auth.ts`
   and `../models-catalog/central-catalog.ts` only resolve from `dev/cc-proxy`).
2. `cp dev/cc-proxy/cc-proxy.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now cc-proxy`.
3. Move `~/.agents/plugins-archive/proxy` back to `~/.agents/plugins/proxy`, re-add its marketplace entry,
   then `claude plugin marketplace update agents-local && claude plugin install proxy@agents-local`.
4. Restore the dashboard section from its archive README.
5. In `dlint-baseline.json`, change the `dev/archive/cc-proxy/` entries back to `dev/cc-proxy/`.

`bench/261115-real/` (13 real-commit tasks) is also the smoke set `admit-model` uses for pi tiers; it
now lives here.
