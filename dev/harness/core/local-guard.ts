/**
 * The guard as a client runs it: decision's own rule code, called in-process (no daemon, no HTTP).
 * Both clients use this one entry; the rules stay in `decision/features/guard.ts`.
 *
 * Only calls made before a shell or search tool runs are checked. Anything unexpected returns
 * undefined, so the call runs unchanged.
 */
import { guard, type GuardResult } from "../../decision/features/guard.ts";

const GUARDED = new Set(["bash", "find", "grep"]);

export type GuardAction =
	| { action: "deny"; message: string; notice?: string }
	| { action: "rewrite"; args: Record<string, unknown>; message?: string; notice?: string };

export function localGuard(
	harness: "pi" | "agy",
	tool: string,
	args: Record<string, unknown>,
	cwd: string,
): GuardAction | undefined {
	if (!GUARDED.has(tool)) return undefined;
	let result: GuardResult;
	try {
		result = guard({ harness, cwd, phase: "call", tool, args });
	} catch {
		return undefined;
	}
	const { action, message, notice } = result;
	if (action === "deny" && message) return { action, message, notice };
	if (action === "rewrite" && result.args) return { action, args: result.args, message, notice };
	return undefined;
}
