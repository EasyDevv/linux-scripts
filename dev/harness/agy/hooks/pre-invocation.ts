/**
 * PreInvocation hook: drain queued model texts (`pending`) and person notices (`notices`) on every
 * model call. At `invocationNum === 0`, reset turn-local lint state, route `lastUserInput` via
 * `find_skill` concurrently with a `loop` prompt event, claim new rules/skills, and report the
 * `injected` outcome. Duplicate `invocationNum === 0` calls for the same prompt skip routing.
 */
import { formatTurnMessage, loadedBodies } from "../../core/skills.ts";
import { claim, loadedOf } from "../lib/claims.ts";
import { findSkill, loop, outcome, TIMEOUTS } from "../lib/client.ts";
import { cwdOf, type HookInput, inject, runHook } from "../lib/io.ts";
import { loadState, withState } from "../lib/state.ts";

/** Total wall-clock budget for this hook (ms): find_skill (4 s) plus short outcome margin. */
export const HOOK_BUDGET_MS = 4_500;

export interface PreInvocationDeps {
	findSkill: typeof findSkill;
	loop: typeof loop;
	outcome: typeof outcome;
}

const DEFAULT_DEPS: PreInvocationDeps = { findSkill, loop, outcome };

async function waitWithin(promise: Promise<unknown>, budgetMs: number): Promise<void> {
	if (budgetMs <= 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			promise.catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, budgetMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function handlePreInvocation(
	input: HookInput,
	deps: PreInvocationDeps = DEFAULT_DEPS,
): Promise<ReturnType<typeof inject>> {
	const deadline = Date.now() + HOOK_BUDGET_MS;
	const isTurnStart = input.invocationNum === 0;
	const prompt = input.lastUserInput?.trim() ?? "";
	const cwd = cwdOf(input);

	const initial = loadState(input.conversationId);
	const shouldRoute = isTurnStart && prompt.length > 0 && initial.lastRoutedPrompt !== prompt;

	let findResult: Awaited<ReturnType<typeof findSkill>>;
	if (shouldRoute) {
		const loaded = loadedOf(initial);
		const [skillRes] = await Promise.all([
			deps.findSkill({ prompt, cwd, loaded, sessionId: input.conversationId }).catch(() => undefined),
			deps.loop({ sessionId: input.conversationId, events: [{ kind: "prompt", text: prompt }] }).catch(() => undefined),
		]);
		findResult = skillRes;
	}

	const { texts, notices, claimed, outcomeResult } = withState(input.conversationId, (state) => {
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
				claimed: { rules: [], skills: [] },
				outcomeResult: undefined,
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
			claimed: nextClaim,
			outcomeResult: findResult,
		};
	});

	if (outcomeResult && (claimed.rules.length > 0 || claimed.skills.length > 0)) {
		const remaining = Math.min(TIMEOUTS.outcome, deadline - Date.now());
		await waitWithin(
			deps.outcome("find_skill", outcomeResult.decisionId, input.conversationId, "injected", {
				skills: claimed.skills.map((skill) => skill.name),
				rules: claimed.rules.map((rule) => rule.name),
				bodies: loadedBodies(claimed.skills),
				via: "prompt",
			}),
			remaining,
		);
	}

	return inject(texts, notices);
}

if (import.meta.main) await runHook((input) => handlePreInvocation(input));
