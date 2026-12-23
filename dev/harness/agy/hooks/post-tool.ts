/**
 * PostToolUse hook:
 * - Successful `edit`/`write`: record absolute path in `edited` (deduped) for Stop lint.
 * - Successful path tool (`read`/`edit`/`write`): deliver unseen deferred path rules and cached
 *   (once per session per absolute path) `find_skill` touch claims into `pending`; record `used`
 *   locally when a `read` opens a hinted skill's `SKILL.md`.
 * - Zero `guard`, `loop`, or `outcome` HTTP calls.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { formatTouchMessage, usedSkill } from "../../core/skills.ts";
import { collectRuleFiles, formatMatchedRules, matchDeferredRules } from "../../core/agent-rules.ts";
import { claim, loadedOf, toSkillState } from "../lib/claims.ts";
import { findSkill, TIMEOUTS, type FindSkillResult } from "../lib/client.ts";
import { cwdOf, runHook, type HookInput } from "../lib/io.ts";
import { loadState, withState } from "../lib/state.ts";
import { isEdit, pathOf, toDaemon } from "../lib/tools.ts";

export interface PostToolDeps {
	findSkill: typeof findSkill;
	ruleDirs?: { user?: string; project?: string };
	home?: string;
}

const defaultDeps: PostToolDeps = { findSkill };

export type PostToolOutput = Record<string, never> | { overwriteResult: string };

function resolveToolPath(raw: string, cwd: string, home: string): string {
	const expanded = raw.replace(/^~(?=\/|$)/u, home);
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

export async function handlePostTool(input: HookInput, deps: PostToolDeps = defaultDeps): Promise<PostToolOutput> {
	const call = input.toolCall;
	const mapped = toDaemon(call);
	if (!call || !mapped) return {};

	const errorText = typeof input.error === "string" ? input.error : "";
	const isError = errorText !== "";
	const isPathTool = mapped.tool === "read" || mapped.tool === "edit" || mapped.tool === "write";
	if (isError || !isPathTool) return {};

	const cwd = cwdOf(input);
	const rawPath = pathOf(call);
	if (rawPath === undefined) return {};
	const absPath = resolveToolPath(rawPath, cwd, deps.home ?? homedir());

	const snapshot = loadState(input.conversationId);
	const alreadyTouched = snapshot.touched.includes(absPath);

	const touchResult: FindSkillResult | undefined = !alreadyTouched
		? await deps
				.findSkill(
					{
						prompt: "",
						paths: [absPath],
						cwd,
						loaded: loadedOf(snapshot),
						sessionId: input.conversationId,
					},
					TIMEOUTS.touch,
				)
				.catch(() => undefined)
		: undefined;

	const matchedRules = matchDeferredRules(collectRuleFiles(cwd, true, deps.ruleDirs), absPath, cwd);

	withState(input.conversationId, (state) => {
		if (!state.touched.includes(absPath)) {
			state.touched.push(absPath);
		}

		if (isEdit(call) && !state.edited.includes(absPath)) {
			state.edited.push(absPath);
		}

		if (mapped.tool === "read") {
			const usedName = usedSkill(absPath, toSkillState(state));
			if (usedName) {
				state.used.push(usedName);
			}
		}

		const seenRules = new Set(state.ruleFiles);
		const unseen = matchedRules.filter((file) => !seenRules.has(file.path ?? file.label));
		if (unseen.length > 0) {
			const formatted = formatMatchedRules(unseen);
			if (formatted) state.pending.push(formatted);
			for (const file of unseen) {
				const key = file.path ?? file.label;
				if (!seenRules.has(key)) {
					seenRules.add(key);
					state.ruleFiles.push(key);
				}
			}
		}

		if (touchResult) {
			const claimed = claim(state, touchResult);
			if (claimed.rules.length > 0 || claimed.skills.length > 0) {
				const touchMessage = formatTouchMessage(absPath, claimed.skills, claimed.rules);
				if (touchMessage) state.pending.push(touchMessage);
			}
		}
	});

	return {};
}

if (import.meta.main) {
	await runHook(handlePostTool);
}
