/**
 * PostToolUse hook:
 * - Failed `read`/`edit`: guard `phase: "result"` → `hint` becomes `overwriteResult` keeping error first.
 * - Successful `edit`/`write`: record absolute path in `edited` (deduped) for Stop lint.
 * - Successful path tool (`read`/`edit`/`write`): deliver unseen deferred path rules and `find_skill`
 *   touch claims into `pending`; record `used` when a `read` opens a hinted skill's `SKILL.md`.
 * - Every mapped call: send loop `{kind: "result", tool, args, isError}`.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { formatTouchMessage, loadedBodies, usedSkill } from "../../core/skills.ts";
import { collectRuleFiles, formatMatchedRules, matchDeferredRules } from "../../core/agent-rules.ts";
import { claim, loadedOf, toSkillState } from "../lib/claims.ts";
import {
	findSkill,
	guard,
	loop,
	outcome,
	TIMEOUTS,
	type FindSkillResult,
	type GuardResult,
	type LoopResult,
} from "../lib/client.ts";
import { cwdOf, runHook, type HookInput } from "../lib/io.ts";
import { loadState, withState } from "../lib/state.ts";
import { isEdit, pathOf, toDaemon } from "../lib/tools.ts";

export interface PostToolDeps {
	findSkill: typeof findSkill;
	guard: typeof guard;
	loop: typeof loop;
	outcome: typeof outcome;
	ruleDirs?: { user?: string; project?: string };
	home?: string;
}

const defaultDeps: PostToolDeps = { findSkill, guard, loop, outcome };

export type PostToolOutput = Record<string, never> | { overwriteResult: string };

function resolveToolPath(raw: string, cwd: string, home: string): string {
	const expanded = raw.replace(/^~(?=\/|$)/u, home);
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function collectLoopDetections(
	result: LoopResult | undefined,
): { messages: string[]; signal: "nudged" | "continued"; tiers: string[] } | undefined {
	if (!result?.detections?.length) return undefined;
	const sent = result.detections.filter((d) => d.action === "nudge" || d.action === "continue");
	if (sent.length === 0) return undefined;
	const messages = sent.map((d) => d.message).filter((m) => m.trim() !== "");
	if (messages.length === 0) return undefined;
	return {
		messages,
		signal: sent.some((d) => d.action === "continue") ? "continued" : "nudged",
		tiers: sent.map((d) => d.tier),
	};
}

export async function handlePostTool(input: HookInput, deps: PostToolDeps = defaultDeps): Promise<PostToolOutput> {
	const call = input.toolCall;
	const mapped = toDaemon(call);
	if (!call || !mapped) return {};

	const cwd = cwdOf(input);
	const errorText = typeof input.error === "string" ? input.error : "";
	const isError = errorText !== "";
	const rawPath = pathOf(call);
	const absPath = rawPath !== undefined ? resolveToolPath(rawPath, cwd, deps.home ?? homedir()) : undefined;
	const isPathTool = mapped.tool === "read" || mapped.tool === "edit" || mapped.tool === "write";

	const snapshot = !isError && isPathTool ? loadState(input.conversationId) : undefined;

	const guardPromise: Promise<GuardResult | undefined> =
		isError && (mapped.tool === "read" || mapped.tool === "edit")
			? deps.guard({
					sessionId: input.conversationId,
					cwd,
					phase: "result",
					tool: mapped.tool,
					args: mapped.args,
					output: errorText,
					isError: true,
				})
			: Promise.resolve(undefined);

	const touchPromise: Promise<FindSkillResult | undefined> =
		!isError && isPathTool && absPath !== undefined
			? deps.findSkill(
					{
						prompt: "",
						paths: [absPath],
						cwd,
						loaded: snapshot ? loadedOf(snapshot) : [],
						sessionId: input.conversationId,
					},
					TIMEOUTS.touch,
				)
			: Promise.resolve(undefined);

	const loopPromise: Promise<LoopResult | undefined> = deps.loop({
		sessionId: input.conversationId,
		events: [{ kind: "result", tool: mapped.tool, args: mapped.args, isError }],
	});

	const [guardResult, touchResult, loopResult] = await Promise.all([guardPromise, touchPromise, loopPromise]);

	let output: PostToolOutput = {};
	const pending: string[] = [];
	const notices: string[] = [];
	const outcomeCalls: Promise<void>[] = [];

	if (guardResult && guardResult.action !== "none") {
		if (guardResult.notice) notices.push(guardResult.notice);
		if (guardResult.action === "hint" && guardResult.message) {
			output = { overwriteResult: `${errorText}\n\n${guardResult.message}` };
		}
	}

	const detected = collectLoopDetections(loopResult);
	if (detected) {
		pending.push(detected.messages.join("\n"));
		outcomeCalls.push(
			deps.outcome("loop", loopResult?.decisionId, input.conversationId, detected.signal, {
				tiers: detected.tiers,
			}),
		);
	}

	const matchedRules =
		!isError && isPathTool && absPath !== undefined
			? matchDeferredRules(collectRuleFiles(cwd, true, deps.ruleDirs), absPath, cwd)
			: [];

	const shouldMutateState =
		(!isError && isPathTool && absPath !== undefined) || pending.length > 0 || notices.length > 0;

	if (shouldMutateState) {
		withState(input.conversationId, (state) => {
			if (!isError && absPath !== undefined) {
				if (isEdit(call) && !state.edited.includes(absPath)) {
					state.edited.push(absPath);
				}

				if (mapped.tool === "read") {
					const usedName = usedSkill(absPath, toSkillState(state));
					if (usedName) {
						state.used.push(usedName);
						const hinted = state.skills.find((s) => s.name === usedName);
						outcomeCalls.push(
							deps.outcome("find_skill", hinted?.decisionId, input.conversationId, "used", {
								name: usedName,
							}),
						);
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
						outcomeCalls.push(
							deps.outcome("find_skill", touchResult.decisionId, input.conversationId, "injected", {
								skills: claimed.skills.map((s) => s.name),
								rules: claimed.rules.map((r) => r.name),
								bodies: loadedBodies(claimed.skills),
								via: "path",
							}),
						);
					}
				}
			}

			state.pending.push(...pending);
			state.notices.push(...notices);
		});
	}

	if (outcomeCalls.length > 0) {
		await Promise.all(outcomeCalls);
	}

	return output;
}

if (import.meta.main) {
	await runHook(handlePostTool);
}
