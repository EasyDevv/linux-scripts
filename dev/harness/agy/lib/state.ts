/**
 * Per-conversation state shared by the hooks (each hook is its own process):
 * `${AGY_BRIDGE_STATE:-${XDG_STATE_HOME:-~/.local/state}/agy-bridge}/<conversationId>.json`.
 * A missing or corrupt file reads as empty; writes are atomic (tmp + rename).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ClaimedRule, HintedSkill } from "../../core/skills.ts";

export interface BridgeState {
	/** find_skill claims (pi's `SkillState` as arrays), so the daemon never returns a name twice. */
	rules: ClaimedRule[];
	skills: HintedSkill[];
	/** Skill names whose SKILL.md was read after a hint (`used` outcome sent once). */
	used: string[];
	/** Always-on / path rule files already delivered (absolute paths). */
	ruleFiles: string[];
	/** Absolute paths already checked via find_skill `paths:` touch lookup this session. */
	touched: string[];
	/** Texts for the model, delivered at the next PreInvocation (touch rules, guard and loop notes). */
	pending: string[];
	/** One-line notices for the person (guard notices), shown at the next PreInvocation; the model never reads them. */
	notices: string[];
	/** Files edited or written this turn, for the Stop lint. */
	edited: string[];
	/** The Stop hook already handed lint findings back for this turn. */
	lintAsked: boolean;
	/** Last prompt text routed at PreInvocation n=0 (guards against duplicate n=0 firings). */
	lastRoutedPrompt?: string;
	/** find_skill did not answer for the last routed prompt: the routed-skill gate stays open (fail-open). */
	decisionDown?: boolean;
}

export function emptyState(): BridgeState {
	return {
		rules: [],
		skills: [],
		used: [],
		ruleFiles: [],
		touched: [],
		pending: [],
		notices: [],
		edited: [],
		lintAsked: false,
	};
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.AGY_BRIDGE_STATE) return env.AGY_BRIDGE_STATE;
	const base = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(base, "agy-bridge");
}

function fileOf(conversationId: string): string {
	return join(stateDir(), `${conversationId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

export function loadState(conversationId: string): BridgeState {
	try {
		const raw = JSON.parse(readFileSync(fileOf(conversationId), "utf8")) as Partial<BridgeState>;
		return { ...emptyState(), ...raw };
	} catch {
		return emptyState();
	}
}

export function saveState(conversationId: string, state: BridgeState): void {
	mkdirSync(stateDir(), { recursive: true });
	const file = fileOf(conversationId);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(state));
	renameSync(tmp, file);
}

/** Load, change, save. Returns the callback's value. */
export function withState<T>(conversationId: string, change: (state: BridgeState) => T): T {
	const state = loadState(conversationId);
	const value = change(state);
	saveState(conversationId, state);
	return value;
}
