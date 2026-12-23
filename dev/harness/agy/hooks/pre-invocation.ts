/**
 * PreInvocation hook: drain queued model texts (`pending`) and person notices (`notices`) on every
 * model call. At `invocationNum === 0`, reset turn-local lint state, route `lastUserInput` via
 * `find_skill`, and claim new rules/skills. Duplicate `invocationNum === 0` calls for the same
 * prompt skip routing.
 */
import { formatTurnMessage } from "../../core/skills.ts";
import { claim, loadedOf } from "../lib/claims.ts";
import { findSkill } from "../lib/client.ts";
import { cwdOf, type HookInput, inject, runHook } from "../lib/io.ts";
import { loadState, withState } from "../lib/state.ts";

/** Total wall-clock budget for this hook (ms): find_skill (4 s) plus short margin. */
export const HOOK_BUDGET_MS = 4_500;

export interface PreInvocationDeps {
	findSkill: typeof findSkill;
}

const DEFAULT_DEPS: PreInvocationDeps = { findSkill };

export async function handlePreInvocation(
	input: HookInput,
	deps: PreInvocationDeps = DEFAULT_DEPS,
): Promise<ReturnType<typeof inject>> {
	const isTurnStart = input.invocationNum === 0;
	const prompt = input.lastUserInput?.trim() ?? "";
	const cwd = cwdOf(input);

	const initial = loadState(input.conversationId);
	const shouldRoute = isTurnStart && prompt.length > 0 && initial.lastRoutedPrompt !== prompt;

	let findResult: Awaited<ReturnType<typeof findSkill>>;
	if (shouldRoute) {
		const loaded = loadedOf(initial);
		findResult = await deps.findSkill({ prompt, cwd, loaded, sessionId: input.conversationId }).catch(() => undefined);
	}

	const { texts, notices } = withState(input.conversationId, (state) => {
		if (isTurnStart) {
			state.edited = [];
			state.lintAsked = false;
		}
		const drainedPending = state.pending.splice(0, state.pending.length);
		const drainedNotices = state.notices.splice(0, state.notices.length);

		if (!shouldRoute) {
			return {
				texts: drainedPending,
				notices: drainedNotices,
			};
		}

		state.decisionDown = findResult === undefined || findResult.status === "unavailable";
		const nextClaim = claim(state, findResult);
		if (findResult !== undefined && findResult.status !== "unavailable") {
			state.lastRoutedPrompt = prompt;
		}
		const turnMessage = formatTurnMessage(nextClaim.skills, nextClaim.rules);
		return {
			texts: [turnMessage, ...drainedPending],
			notices: drainedNotices,
		};
	});

	return inject(texts, notices);
}

if (import.meta.main) await runHook((input) => handlePreInvocation(input));
