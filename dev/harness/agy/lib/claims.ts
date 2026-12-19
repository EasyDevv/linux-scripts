/**
 * find_skill claims through the shared pure policy (`../../core/skills.ts`), so agy
 * dedupes and formats exactly like pi: the bridge state keeps pi's `SkillState` as arrays.
 */
import { claimResult, emptySkillState, loadedNames, type SkillClaim, type SkillState } from "../../core/skills.ts";
import type { FindSkillResult } from "./client.ts";
import type { BridgeState } from "./state.ts";

export function toSkillState(state: BridgeState): SkillState {
	const skills = emptySkillState();
	for (const rule of state.rules) skills.rules.set(rule.name, rule);
	for (const skill of state.skills) skills.skills.set(skill.name, skill);
	for (const name of state.used) skills.used.add(name);
	return skills;
}

function storeSkillState(state: BridgeState, skills: SkillState): void {
	state.rules = [...skills.rules.values()];
	state.skills = [...skills.skills.values()];
	state.used = [...skills.used];
}

/** Names the daemon must not return again (pi's `loadedNames`). */
export function loadedOf(state: BridgeState): string[] {
	return loadedNames(toSkillState(state));
}

/** Claim a result into the state; returns only what is new (never injected twice). */
export function claim(state: BridgeState, result: FindSkillResult | undefined): SkillClaim {
	if (!result) return { rules: [], skills: [] };
	const skills = toSkillState(state);
	const claimed = claimResult(skills, result, false, false);
	storeSkillState(state, skills);
	return claimed;
}
