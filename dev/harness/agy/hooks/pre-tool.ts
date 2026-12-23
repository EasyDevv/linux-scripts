/**
 * PreToolUse hook: local routed-skill read gate (`lib/skill-gate.ts`) and in-process guard
 * (`core/local-guard.ts`) for interactive sessions, and shared worker deny policy (`workerPreTool`) for delegated workers. Zero decision HTTP calls.
 */
import { homedir } from "node:os";
import { localGuard } from "../../core/local-guard.ts";
import { workerDenyReason } from "../../core/worker-deny.ts";
import { cwdOf, runHook, type HookInput } from "../lib/io.ts";
import { expandHome, gateRead, skillPathsIn } from "../lib/skill-gate.ts";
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

	const guarded = localGuard("agy", mapped.tool, mapped.args, cwd);
	if (!guarded) return {};
	const overwrite = guarded.action === "rewrite" ? toOverwrite(call, guarded.args) : undefined;
	if (guarded.action === "rewrite" && !overwrite) return {};
	withState(input.conversationId, (state) => {
		if (guarded.notice) state.notices.push(guarded.notice);
		if (overwrite && guarded.message) state.pending.push(guarded.message);
	});
	return guarded.action === "deny" ? { decision: "deny", reason: guarded.message } : overwrite ? { overwrite } : {};
}

/** A delegated worker's only hook work: the shared worker deny policy on shell commands (agy's own
 *  `permissions.deny` misses `sh -c '…'` and reordered `rm` flags; plan 261222 A2). */
export function workerPreTool(input: HookInput): PreToolOutput {
	const mapped = toDaemon(input.toolCall);
	if (mapped?.tool !== "bash" || typeof mapped.args.command !== "string") return {};
	const reason = workerDenyReason(mapped.args.command);
	return reason ? { decision: "deny", reason } : {};
}

if (import.meta.main) {
	await runHook(handlePreTool, { worker: workerPreTool });
}
