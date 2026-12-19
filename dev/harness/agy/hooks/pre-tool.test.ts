import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardResult, LoopEvent, LoopResult } from "../lib/client.ts";
import type { HookInput } from "../lib/io.ts";
import { loadState } from "../lib/state.ts";
import { handlePreTool, type PreToolDeps } from "./pre-tool.ts";

let stateDir = "";
let workDir = "";
let prevState: string | undefined;

beforeEach(() => {
	prevState = process.env.AGY_BRIDGE_STATE;
	stateDir = mkdtempSync(join(tmpdir(), "agy-pre-tool-state-"));
	workDir = mkdtempSync(join(tmpdir(), "agy-pre-tool-work-"));
	process.env.AGY_BRIDGE_STATE = stateDir;
});

afterEach(() => {
	if (prevState === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevState;
	rmSync(stateDir, { recursive: true, force: true });
	rmSync(workDir, { recursive: true, force: true });
});

function makeInput(name: string, args: Record<string, unknown>, conversationId = "conv-pre"): HookInput {
	return {
		hookEventName: "PreToolUse",
		conversationId,
		cwd: workDir,
		toolCall: { id: "call_1", name, args },
	};
}

function makeDeps(overrides: Partial<PreToolDeps> = {}) {
	const guardCalls: Parameters<PreToolDeps["guard"]>[0][] = [];
	const loopCalls: Parameters<PreToolDeps["loop"]>[0][] = [];
	const outcomeCalls: Parameters<PreToolDeps["outcome"]>[] = [];
	const deps: PreToolDeps = {
		guard: async (req) => {
			guardCalls.push(req);
			return undefined;
		},
		loop: async (req) => {
			loopCalls.push(req);
			return undefined;
		},
		outcome: async (...args) => {
			outcomeCalls.push(args);
		},
		...overrides,
	};
	return { deps, guardCalls, loopCalls, outcomeCalls };
}

describe("pre-tool", () => {
	test("deny blocks tool call and records notice", async () => {
		const { deps, guardCalls, loopCalls } = makeDeps({
			guard: async (req) => {
				guardCalls.push(req);
				return {
					status: "routed",
					action: "deny",
					rules: ["wide_search"],
					message: "Search path too broad.",
					notice: "blocked wide_search",
				} satisfies GuardResult;
			},
		});

		const out = await handlePreTool(makeInput("run_command", { CommandLine: "grep -r foo ~" }), deps);

		expect(out).toEqual({ decision: "deny", reason: "Search path too broad." });
		expect(guardCalls).toHaveLength(1);
		expect(guardCalls[0]).toMatchObject({
			phase: "call",
			tool: "bash",
			args: { command: "grep -r foo ~" },
			cwd: workDir,
		});
		expect(loopCalls).toHaveLength(1);
		expect(loopCalls[0].events).toEqual([{ kind: "call", tool: "bash", args: { command: "grep -r foo ~" } }]);
		const state = loadState("conv-pre");
		expect(state.notices).toEqual(["blocked wide_search"]);
		expect(state.pending).toEqual([]);
	});

	test("rewrite maps command -> CommandLine without decision key and queues message + notice", async () => {
		const { deps } = makeDeps({
			guard: async () =>
				({
					status: "routed",
					action: "rewrite",
					rules: ["rm_trash"],
					args: { command: "trash-put foo.txt" },
					message: "Rewrote rm to trash-put.",
					notice: "rm → trash-put",
				}) satisfies GuardResult,
		});

		const out = await handlePreTool(makeInput("run_command", { CommandLine: "rm foo.txt" }), deps);

		expect(out).toEqual({ overwrite: { CommandLine: "trash-put foo.txt" } });
		expect("decision" in out).toBe(false);
		const state = loadState("conv-pre");
		expect(state.pending).toEqual(["Rewrote rm to trash-put."]);
		expect(state.notices).toEqual(["rm → trash-put"]);
	});

	test("rewrite maps path -> Path without decision key on missing read", async () => {
		const { deps, guardCalls } = makeDeps({
			guard: async (req) => {
				guardCalls.push(req);
				return {
					status: "routed",
					action: "rewrite",
					rules: ["path_resolve"],
					args: { path: "/resolved/skill/SKILL.md" },
					message: "Resolved moved skill path.",
					notice: "path resolved",
				} satisfies GuardResult;
			},
		});

		const out = await handlePreTool(makeInput("read_file", { Path: "missing/SKILL.md" }), deps);

		expect(guardCalls).toHaveLength(1);
		expect(guardCalls[0].tool).toBe("read");
		expect(out).toEqual({ overwrite: { Path: "/resolved/skill/SKILL.md" } });
		expect("decision" in out).toBe(false);
		const state = loadState("conv-pre");
		expect(state.pending).toEqual(["Resolved moved skill path."]);
		expect(state.notices).toEqual(["path resolved"]);
	});

	test("existing-path read skips guard daemon call", async () => {
		const existing = join(workDir, "exists.txt");
		writeFileSync(existing, "ok\n");
		const { deps, guardCalls, loopCalls } = makeDeps();

		const out = await handlePreTool(makeInput("read_file", { Path: "exists.txt" }), deps);

		expect(out).toEqual({});
		expect(guardCalls).toHaveLength(0);
		expect(loopCalls).toHaveLength(1);
		expect(loopCalls[0].events).toEqual([
			{ kind: "call", tool: "read", args: { path: "exists.txt" } } satisfies LoopEvent,
		]);
	});

	test("write_file is never guarded", async () => {
		const { deps, guardCalls, loopCalls } = makeDeps();

		const out = await handlePreTool(makeInput("write_file", { Path: "new.txt", Content: "hi" }), deps);

		expect(out).toEqual({});
		expect(guardCalls).toHaveLength(0);
		expect(loopCalls).toHaveLength(1);
	});

	test("hint queues message and notice without blocking", async () => {
		const { deps } = makeDeps({
			guard: async () =>
				({
					status: "routed",
					action: "hint",
					rules: ["shell_hint"],
					message: "Prefer rg over grep.",
					notice: "hint: use rg",
				}) satisfies GuardResult,
		});

		const out = await handlePreTool(makeInput("run_command", { CommandLine: "grep foo bar" }), deps);

		expect(out).toEqual({});
		const state = loadState("conv-pre");
		expect(state.pending).toEqual(["Prefer rg over grep."]);
		expect(state.notices).toEqual(["hint: use rg"]);
	});

	test("loop nudge and continue queue pending and report outcome; shadow is ignored", async () => {
		const { deps, outcomeCalls } = makeDeps({
			loop: async () =>
				({
					decisionId: "dec-loop-1",
					status: "routed",
					reason: "repetition",
					detections: [
						{ tier: "maker_duplicate", action: "shadow", count: 2, message: "shadow msg" },
						{ tier: "exact_repetition", action: "nudge", count: 5, message: "Stop repeating ls." },
						{ tier: "runaway", action: "continue", count: 1, message: "Run the promised check." },
					],
				}) satisfies LoopResult,
		});

		const out = await handlePreTool(makeInput("run_command", { CommandLine: "ls" }), deps);

		expect(out).toEqual({});
		const state = loadState("conv-pre");
		expect(state.pending).toEqual(["Stop repeating ls.\nRun the promised check."]);
		expect(outcomeCalls).toEqual([
			["loop", "dec-loop-1", "conv-pre", "continued", { tiers: ["exact_repetition", "runaway"] }],
		]);
	});

	test("daemon down returns {} with no state mutation", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("down", { status: 503 }),
		});
		const prevUrl = process.env.DECISION_URL;
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
		try {
			const out = await handlePreTool(makeInput("run_command", { CommandLine: "ls" }));
			expect(out).toEqual({});
			const state = loadState("conv-pre");
			expect(state.pending).toEqual([]);
			expect(state.notices).toEqual([]);
		} finally {
			if (prevUrl === undefined) delete process.env.DECISION_URL;
			else process.env.DECISION_URL = prevUrl;
			await server.stop(true);
		}
	});
});
