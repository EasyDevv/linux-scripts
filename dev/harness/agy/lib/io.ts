/**
 * agy hook I/O: one JSON object on stdin, one on stdout (`hooks.json` runs each hook with `bun`).
 * agy parses the output strictly (an unknown key voids it) and fails open on any error, so every hook
 * runs through `runHook`: a throw or a bad input prints `{}` and exits 0, which changes nothing.
 * Payload shapes: `~/.agents/docs/plan/261219-agy-hook-payloads.jsonl` (captured from agy 1.6.1).
 */

export interface ToolCall {
	id?: string;
	name: string;
	args: Record<string, unknown>;
}

export interface HookInput {
	hookEventName: "SessionStart" | "PreInvocation" | "PostInvocation" | "PreToolUse" | "PostToolUse" | "Stop";
	conversationId: string;
	cwd?: string;
	workspacePaths?: string[];
	lastUserInput?: string;
	modelName?: string;
	transcriptPath?: string;
	artifactDirectoryPath?: string;
	/** PreInvocation / PostInvocation: 0 at the start of a turn, then one per follow-up model call. */
	invocationNum?: number;
	/** PreToolUse / PostToolUse. */
	toolCall?: ToolCall;
	stepIdx?: number;
	/** PostToolUse: "" on success, the error text on failure. Stop: the stop error. */
	error?: string;
	/** Stop. */
	terminationReason?: string;
	continuationActive?: boolean;
	fullyIdle?: boolean;
}

type Step = { systemMessage: { systemMessage: string; metadata?: { user_markdown: string } } };

/**
 * `injectSteps` output for SessionStart / PreInvocation: each model text becomes one system message
 * step; each person notice a step the UI renders (`metadata.user_markdown`) and the model never reads.
 */
export function inject(
	texts: readonly (string | undefined)[],
	notices: readonly string[] = [],
): { injectSteps?: Step[] } {
	const steps: Step[] = [
		...texts
			.filter((text): text is string => typeof text === "string" && text.trim() !== "")
			.map((text) => ({ systemMessage: { systemMessage: text } })),
		...notices
			.filter((notice) => notice.trim() !== "")
			.map((notice) => ({ systemMessage: { systemMessage: "", metadata: { user_markdown: notice } } })),
	];
	return steps.length > 0 ? { injectSteps: steps } : {};
}

export function parseInput(text: string): HookInput | undefined {
	try {
		const value = JSON.parse(text) as unknown;
		if (typeof value !== "object" || value === null) return undefined;
		const input = value as HookInput;
		return typeof input.conversationId === "string" && input.conversationId !== "" ? input : undefined;
	} catch {
		return undefined;
	}
}

/** The agent's working directory: `cwd`, else the first workspace path, else the process cwd. */
export function cwdOf(input: HookInput): string {
	return input.cwd || input.workspacePaths?.[0] || process.cwd();
}

/** Read stdin, run `handle`, print its result; fail open on anything. A delegated worker
 *  (`dash delegate` sets `PI_SUBAGENT=1`) runs no hook at all: no decision calls, no Main-only
 *  rules, no skill scan, no Stop lint turn — the worker brief already carries its rules. Only
 *  `worker`, a local check with no network call, runs for it. */
export async function runHook(
	handle: (input: HookInput) => Promise<object> | object,
	options: { worker?: (input: HookInput) => object; env?: Record<string, string | undefined> } = {},
): Promise<void> {
	let out: object = {};
	try {
		const input = parseInput(await Bun.stdin.text());
		const worker = (options.env ?? process.env).PI_SUBAGENT === "1";
		if (input && worker) out = options.worker?.(input) ?? {};
		else if (input) out = await handle(input);
	} catch (error) {
		if (process.env.AGY_BRIDGE_DEBUG === "1") console.error(error);
		out = {};
	}
	process.stdout.write(`${JSON.stringify(out)}\n`);
}
