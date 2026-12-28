/**
 * agy's binding of the shared decision client (`../../core/decision-client.ts`): every call carries
 * `harness: "agy"`, with agy's per-hook budgets.
 */
import { decisionClient, healthy as daemonHealthy, type FindSkillRequest } from "../../core/decision-client.ts";

export type { FindSkillResult, FoundRule, FoundSkill } from "../../core/decision-client.ts";

/** Per-call budgets (ms). find_skill may hold the start of a turn (daemon design intent: about 3 s). */
// findSkill 6_000: 판정 응답이 5.1초까지 걸린 사례가 있어 pi 클라이언트와 같은 대기 시간을 쓴다(261227).
export const TIMEOUTS = { findSkill: 6_000, touch: 1_500, health: 500 };

const client = decisionClient("agy");

export function findSkill(request: FindSkillRequest, timeoutMs = TIMEOUTS.findSkill) {
	return client.requestFindSkill(request, timeoutMs);
}

export function healthy(timeoutMs = TIMEOUTS.health): Promise<boolean> {
	return daemonHealthy(timeoutMs);
}
