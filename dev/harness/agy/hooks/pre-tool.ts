/**
 * PreToolUse hook: local routed-skill read gate (`lib/skill-gate.ts`) and in-process guard
 * (`core/local-guard.ts`) for interactive sessions, and shared worker deny policy (`workerPreTool`) for delegated workers. Zero decision HTTP calls.
 */
import { homedir } from "node:os";
import { localGuard } from "../../core/local-guard.ts";
import { commandReason, writeReason } from "../../core/model-allow.ts";
import { workerDenyReason } from "../../core/worker-deny.ts";
import { cwdOf, runHook, type HookInput } from "../lib/io.ts";
import { expandHome, gateRead, skillPathsIn } from "../lib/skill-gate.ts";
import { protect } from "../lib/protection.ts";
import { loadState, withState } from "../lib/state.ts";
import { toDaemon, toOverwrite } from "../lib/tools.ts";

export interface PreToolDeps {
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

/** The person's model list: no command that goes around it, no write that changes it. */
function modelReason(mapped: NonNullable<ReturnType<typeof toDaemon>>): string | undefined {
	if (mapped.tool === "bash") return commandReason(String(mapped.args.command));
	return mapped.tool === "write" || mapped.tool === "edit" ? writeReason(String(mapped.args.path)) : undefined;
}

export type PreToolOutput =
	Record<string, never> | { decision: "deny"; reason: string } | { overwrite: Record<string, unknown> };

export async function handlePreTool(input: HookInput, deps: PreToolDeps = {}): Promise<PreToolOutput> {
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

	const unlisted = modelReason(mapped);
	if (unlisted) return { decision: "deny", reason: unlisted };

	const guarded = localGuard("agy", mapped.tool, mapped.args, cwd);
	/* The read-only folders come last, around the command that will really run. */
	const next = guarded?.action === "rewrite" ? { ...mapped, args: guarded.args } : mapped;
	const closed = guarded?.action === "deny" ? undefined : protect(next, cwd);
	if (closed && "reason" in closed) return { decision: "deny", reason: closed.reason };
	const wrapped = closed && toOverwrite(call, closed);
	if (!guarded) return wrapped ? { overwrite: wrapped } : {};
	const overwrite = guarded.action === "rewrite" ? toOverwrite(call, guarded.args) : undefined;
	if (guarded.action === "rewrite" && !overwrite) return {};
	withState(input.conversationId, (state) => {
		if (guarded.notice) state.notices.push(guarded.notice);
		if (overwrite && guarded.message) state.pending.push(guarded.message);
	});
	if (guarded.action === "deny") return { decision: "deny", reason: guarded.message };
	const run = wrapped ?? overwrite;
	return run ? { overwrite: run } : {};
}

/** A delegated worker's only hook work: the read-only folders, and the shared worker deny policy on shell
 *  commands (agy's own `permissions.deny` misses `sh -c '…'` and reordered `rm` flags; plan 261222 A2). */
export function workerPreTool(input: HookInput): PreToolOutput {
	const mapped = toDaemon(input.toolCall);
	if (!input.toolCall || !mapped) return {};
	const denied = mapped.tool === "bash" ? workerDenyReason(String(mapped.args.command)) : undefined;
	const reason = denied ?? modelReason(mapped);
	if (reason) return { decision: "deny", reason };
	const closed = protect(mapped, cwdOf(input));
	if (closed && "reason" in closed) return { decision: "deny", reason: closed.reason };
	const overwrite = closed && toOverwrite(input.toolCall, closed);
	return overwrite ? { overwrite } : {};
}

if (import.meta.main) {
	await runHook(handlePreTool, { worker: workerPreTool });
}
