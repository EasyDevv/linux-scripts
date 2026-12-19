/**
 * PreToolUse hook: runs decision guard (`phase: "call"`) and loop (`kind: "call"`) concurrently.
 * - `bash` is always guarded; `read`/`edit` only when the target path is missing; `write` never.
 * - `deny` blocks the call; `rewrite` emits `overwrite` without `decision` (no auto-approve).
 * - Guard hints/rewrite messages and non-shadow loop detections are queued in `pending`.
 * - A read of a routed SKILL.md that decision did not open is denied first (`lib/skill-gate.ts`).
 */
import { pathMissing } from "../../core/guard-path.ts";
import { guard, loop, outcome, type GuardResult, type LoopResult } from "../lib/client.ts";
import { cwdOf, runHook, type HookInput } from "../lib/io.ts";
import { homedir } from "node:os";
import { expandHome, gateRead, skillPathsIn } from "../lib/skill-gate.ts";
import { loadState, withState } from "../lib/state.ts";
import { toDaemon, toOverwrite } from "../lib/tools.ts";

export interface PreToolDeps {
	guard: typeof guard;
	loop: typeof loop;
	outcome: typeof outcome;
	/** Home for the routed-skill roots (tests). */
	home?: string;
}

/** The routed-skill gate for a read (path tool, or a shell command naming a SKILL.md). */
function gateFor(
	input: HookInput,
	mapped: NonNullable<ReturnType<typeof toDaemon>>,
	cwd: string,
	home: string,
): { name: string; reason: string } | undefined {
	const paths =
		mapped.tool === "read"
			? [String(mapped.args.path)]
			: mapped.tool === "bash"
				? skillPathsIn(String(mapped.args.command)).map((p) => expandHome(p, home))
				: [];
	if (paths.length === 0) return undefined;
	const state = loadState(input.conversationId);
	for (const path of paths) {
		const reason = gateRead({ path, cwd, home, lastUserInput: input.lastUserInput }, state);
		if (reason) return { name: reason.split(" ")[1] ?? "skill", reason };
	}
	return undefined;
}

const defaultDeps: PreToolDeps = { guard, loop, outcome };

export type PreToolOutput =
	Record<string, never> | { decision: "deny"; reason: string } | { overwrite: Record<string, unknown> };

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

export async function handlePreTool(input: HookInput, deps: PreToolDeps = defaultDeps): Promise<PreToolOutput> {
	const call = input.toolCall;
	const mapped = toDaemon(call);
	if (!call || !mapped) return {};

	const cwd = cwdOf(input);
	const blocked = gateFor(input, mapped, cwd, deps.home ?? homedir());
	if (blocked) {
		withState(input.conversationId, (state) => {
			state.notices.push(`skills: kept ${blocked.name} closed (decision did not pick it)`);
		});
		return { decision: "deny", reason: blocked.reason };
	}
	const shouldGuard =
		mapped.tool === "bash" || ((mapped.tool === "read" || mapped.tool === "edit") && pathMissing(mapped.args, cwd));

	const guardPromise: Promise<GuardResult | undefined> = shouldGuard
		? deps.guard({
				sessionId: input.conversationId,
				cwd,
				phase: "call",
				tool: mapped.tool,
				args: mapped.args,
			})
		: Promise.resolve(undefined);

	const loopPromise: Promise<LoopResult | undefined> = deps.loop({
		sessionId: input.conversationId,
		events: [{ kind: "call", tool: mapped.tool, args: mapped.args }],
	});

	const [guardResult, loopResult] = await Promise.all([guardPromise, loopPromise]);

	let output: PreToolOutput = {};
	const pending: string[] = [];
	const notices: string[] = [];

	if (guardResult && guardResult.action !== "none") {
		if (guardResult.notice) notices.push(guardResult.notice);
		if (guardResult.action === "deny" && guardResult.message) {
			output = { decision: "deny", reason: guardResult.message };
		} else if (guardResult.action === "rewrite" && guardResult.args) {
			const overwrite = toOverwrite(call, guardResult.args);
			if (overwrite) output = { overwrite };
			if (guardResult.message) pending.push(guardResult.message);
		} else if (guardResult.action === "hint" && guardResult.message) {
			pending.push(guardResult.message);
		}
	}

	const detected = collectLoopDetections(loopResult);
	if (detected) {
		pending.push(detected.messages.join("\n"));
	}

	if (pending.length > 0 || notices.length > 0) {
		withState(input.conversationId, (state) => {
			state.pending.push(...pending);
			state.notices.push(...notices);
		});
	}

	if (detected) {
		await deps.outcome("loop", loopResult?.decisionId, input.conversationId, detected.signal, {
			tiers: detected.tiers,
		});
	}

	return output;
}

if (import.meta.main) {
	await runHook(handlePreTool);
}
