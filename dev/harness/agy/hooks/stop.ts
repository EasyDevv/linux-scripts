/**
 * Stop hook: auto-lint files edited this turn via the shared `lint-files.ts` runner.
 * Findings force one continuation with pi's follow-up wording (capped at 8000 chars).
 */
import {
	hasFindings,
	type LintPlan,
	type LintResult,
	planLint,
	remainingFollowUp,
	runJobs,
} from "../../../lint/lint-files.ts";
import { cwdOf, type HookInput, runHook } from "../lib/io.ts";
import { loadState, saveState } from "../lib/state.ts";

export const MAX_REASON_CHARS = 8_000;

export type LintRunner = (input: { cwd: string; paths: string[] }) => LintResult[];

const defaultRunner: LintRunner = ({ cwd, paths }) => {
	const plan: LintPlan = planLint({ cwd, paths });
	return runJobs(plan);
};

export type StopOutput = { decision: "continue"; reason: string } | Record<string, never>;

export function formatFindingsReason(results: LintResult[], maxChars = MAX_REASON_CHARS): string {
	const diagnostics = results
		.filter(hasFindings)
		.map((r) => `${r.name} (${r.cwd}): ${r.output || `exit ${r.code}`}`)
		.join("\n\n");
	const full = remainingFollowUp(diagnostics);
	return full.length > maxChars ? `${full.slice(0, maxChars - 1)}…` : full;
}

export function handleStop(input: HookInput, runner: LintRunner = defaultRunner): StopOutput {
	const state = loadState(input.conversationId);
	const edited = [...new Set(state.edited)];
	const shouldLint =
		input.terminationReason === "NO_TOOL_CALL" && !input.continuationActive && !state.lintAsked && edited.length > 0;

	state.edited = [];
	if (!shouldLint) {
		saveState(input.conversationId, state);
		return {};
	}

	const results = runner({ cwd: cwdOf(input), paths: edited });
	if (!results.some(hasFindings)) {
		saveState(input.conversationId, state);
		return {};
	}

	state.lintAsked = true;
	saveState(input.conversationId, state);
	return { decision: "continue", reason: formatFindingsReason(results) };
}

if (import.meta.main) {
	await runHook((input) => handleStop(input));
}
