/**
 * agy's binding of the shared decision client (`../../core/decision-client.ts`): every call carries
 * `harness: "agy"`, with agy's per-hook budgets. Hooks are short processes, so `outcome` is awaited.
 */
import {
	decisionClient,
	healthy as daemonHealthy,
	type Feature,
	type FindSkillRequest,
	type GuardRequest,
	type LoopEvent,
} from "../../core/decision-client.ts";

export type {
	FindSkillResult,
	FoundRule,
	FoundSkill,
	GuardResult,
	LoopEvent,
	LoopResult,
} from "../../core/decision-client.ts";

/** Per-call budgets (ms). find_skill may hold the start of a turn (daemon design intent: about 3 s). */
export const TIMEOUTS = { findSkill: 4_000, touch: 1_500, guard: 300, loop: 800, outcome: 1_500, health: 500 };

const client = decisionClient("agy");

export function findSkill(request: FindSkillRequest, timeoutMs = TIMEOUTS.findSkill) {
	return client.requestFindSkill(request, timeoutMs);
}

export function guard(request: GuardRequest) {
	return client.requestGuard(request, TIMEOUTS.guard);
}

export function loop(request: { sessionId: string; events: LoopEvent[] }) {
	return client.requestLoop(request, TIMEOUTS.loop);
}

export function outcome(
	feature: Extract<Feature, "find_skill" | "loop" | "guard">,
	decisionId: string | undefined,
	sessionId: string | undefined,
	signal: string,
	detail?: unknown,
): Promise<void> {
	return client.reportOutcome(feature, decisionId, sessionId, signal, detail);
}

export function healthy(timeoutMs = TIMEOUTS.health): Promise<boolean> {
	return daemonHealthy(timeoutMs);
}
