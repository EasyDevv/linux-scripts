#!/usr/bin/env bash
# dash: the dashboard routing CLI (roles, delegate, cooldowns, refresh) and the core Lead's tool.
# The script itself lives in the dashboard repo; this public entry only forwards to it.
# Plan: ~/dev/dashboard/docs/plan/261220-pstack-orchestration.md (P1).
exec "${DASHBOARD_REPO:-$HOME/dev/dashboard}/apps/server/scripts/dash" "$@"
