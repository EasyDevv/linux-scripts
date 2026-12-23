import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hooks = join(import.meta.dir, "..", "hooks");
let servers: ReturnType<typeof Bun.serve>[] = [];
let roots: string[] = [];

afterEach(() => {
	for (const server of servers) server.stop(true);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	servers = [];
	roots = [];
});

/** A decision daemon that only counts requests. */
function countingDaemon(): { url: string; calls: () => number } {
	let calls = 0;
	const server = Bun.serve({
		port: 0,
		fetch() {
			calls += 1;
			return Response.json({ skills: [], rules: [], action: "allow" });
		},
	});
	servers.push(server);
	return { url: server.url.toString().replace(/\/$/, ""), calls: () => calls };
}

async function runHookProcess(hook: string, payload: object, env: Record<string, string>): Promise<string> {
	const child = Bun.spawn(["bun", join(hooks, hook)], {
		stdin: new Blob([JSON.stringify(payload)]),
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...env },
	});
	const out = await new Response(child.stdout).text();
	await child.exited;
	return out;
}

const cases: [string, object][] = [
	["session-start.ts", { hookEventName: "SessionStart" }],
	["pre-invocation.ts", { hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: "Fix the failing test" }],
	[
		"pre-tool.ts",
		{ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "cargo test" } } },
	],
	[
		"post-tool.ts",
		{ hookEventName: "PostToolUse", toolCall: { name: "edit_file", args: { TargetFile: "/tmp/x.ts" } }, error: "" },
	],
	["stop.ts", { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", fullyIdle: true }],
];

describe("runHook for a delegated worker (PI_SUBAGENT=1)", () => {
	for (const [hook, event] of cases) {
		test(`${hook} prints {} and calls no decision endpoint`, async () => {
			const daemon = countingDaemon();
			const root = mkdtempSync(join(tmpdir(), "agy-io-"));
			roots.push(root);
			const out = await runHookProcess(
				hook,
				{ conversationId: "conv-worker", cwd: root, ...event },
				{ PI_SUBAGENT: "1", DECISION_URL: daemon.url, AGY_BRIDGE_STATE: join(root, "state") },
			);
			expect(out).toBe("{}\n");
			expect(daemon.calls()).toBe(0);
		});
	}

	test("pre-tool.ts denies a worker's sh -c wrapped rm -rf locally, with no decision call", async () => {
		const daemon = countingDaemon();
		const root = mkdtempSync(join(tmpdir(), "agy-io-"));
		roots.push(root);
		const out = await runHookProcess(
			"pre-tool.ts",
			{
				conversationId: "conv-worker",
				cwd: root,
				hookEventName: "PreToolUse",
				toolCall: { name: "run_command", args: { CommandLine: "sh -c 'rm -rf build'" } },
			},
			{ PI_SUBAGENT: "1", DECISION_URL: daemon.url, AGY_BRIDGE_STATE: join(root, "state") },
		);
		expect(JSON.parse(out)).toMatchObject({ decision: "deny" });
		expect(daemon.calls()).toBe(0);
	});

	test("a Main session still runs the hook (pre-invocation reaches decision)", async () => {
		const daemon = countingDaemon();
		const root = mkdtempSync(join(tmpdir(), "agy-io-"));
		roots.push(root);
		const env: Record<string, string> = { DECISION_URL: daemon.url, AGY_BRIDGE_STATE: join(root, "state") };
		const child = Bun.spawn(["bun", join(hooks, "pre-invocation.ts")], {
			stdin: new Blob([
				JSON.stringify({
					conversationId: "conv-main",
					cwd: root,
					hookEventName: "PreInvocation",
					invocationNum: 0,
					lastUserInput: "Fix the failing test",
				}),
			]),
			stdout: "pipe",
			env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "PI_SUBAGENT")), ...env },
		});
		await child.exited;
		expect(daemon.calls()).toBeGreaterThan(0);
	});
});
