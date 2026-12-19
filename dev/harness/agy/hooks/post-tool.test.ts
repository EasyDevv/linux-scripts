import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindSkillResult, GuardResult, LoopResult } from "../lib/client.ts";
import type { HookInput } from "../lib/io.ts";
import { loadState, saveState, emptyState } from "../lib/state.ts";
import { handlePostTool, type PostToolDeps } from "./post-tool.ts";

let stateDir = "";
let workDir = "";
let userRulesDir = "";
let projectRulesDir = "";
let prevState: string | undefined;

beforeEach(() => {
	prevState = process.env.AGY_BRIDGE_STATE;
	stateDir = mkdtempSync(join(tmpdir(), "agy-post-tool-state-"));
	workDir = mkdtempSync(join(tmpdir(), "agy-post-tool-work-"));
	userRulesDir = mkdtempSync(join(tmpdir(), "agy-post-tool-user-rules-"));
	projectRulesDir = join(workDir, ".agents", "rules");
	mkdirSync(projectRulesDir, { recursive: true });
	process.env.AGY_BRIDGE_STATE = stateDir;
});

afterEach(() => {
	if (prevState === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevState;
	rmSync(stateDir, { recursive: true, force: true });
	rmSync(workDir, { recursive: true, force: true });
	rmSync(userRulesDir, { recursive: true, force: true });
});

function makeInput(name: string, args: Record<string, unknown>, error = "", conversationId = "conv-post"): HookInput {
	return {
		hookEventName: "PostToolUse",
		conversationId,
		cwd: workDir,
		error,
		toolCall: { id: "call_1", name, args },
	};
}

function makeDeps(overrides: Partial<PostToolDeps> = {}) {
	const guardCalls: Parameters<PostToolDeps["guard"]>[0][] = [];
	const touchCalls: Parameters<PostToolDeps["findSkill"]>[] = [];
	const loopCalls: Parameters<PostToolDeps["loop"]>[0][] = [];
	const outcomeCalls: Parameters<PostToolDeps["outcome"]>[] = [];
	const deps: PostToolDeps = {
		guard: async (req) => {
			guardCalls.push(req);
			return undefined;
		},
		findSkill: async (req, timeoutMs) => {
			touchCalls.push([req, timeoutMs]);
			return undefined;
		},
		loop: async (req) => {
			loopCalls.push(req);
			return undefined;
		},
		outcome: async (...args) => {
			outcomeCalls.push(args);
		},
		ruleDirs: { user: userRulesDir, project: projectRulesDir },
		...overrides,
	};
	return { deps, guardCalls, touchCalls, loopCalls, outcomeCalls };
}

describe("post-tool", () => {
	test("failed read gets overwriteResult with error first and records notice", async () => {
		const err = "File not found: missing.txt";
		const { deps, guardCalls, touchCalls, loopCalls } = makeDeps({
			guard: async (req) => {
				guardCalls.push(req);
				return {
					status: "routed",
					action: "hint",
					rules: ["path_resolve"],
					message: "Did you mean present.txt?",
					notice: "path hint shown",
				} satisfies GuardResult;
			},
		});

		const out = await handlePostTool(makeInput("read_file", { Path: "missing.txt" }, err), deps);

		expect(out).toEqual({ overwriteResult: `${err}\n\nDid you mean present.txt?` });
		expect(guardCalls).toHaveLength(1);
		expect(guardCalls[0]).toMatchObject({
			phase: "result",
			tool: "read",
			output: err,
			isError: true,
		});
		expect(touchCalls).toHaveLength(0);
		expect(loopCalls).toHaveLength(1);
		expect(loopCalls[0].events).toEqual([
			{ kind: "result", tool: "read", args: { path: "missing.txt" }, isError: true },
		]);
		expect(loadState("conv-post").notices).toEqual(["path hint shown"]);
	});

	test("successful edit records absolute path in edited without duplicates", async () => {
		const file = join(workDir, "src", "app.ts");
		mkdirSync(join(workDir, "src"), { recursive: true });
		writeFileSync(file, "export const x = 1;\n");
		const { deps } = makeDeps();

		await handlePostTool(makeInput("edit_file", { Path: "src/app.ts", Target: "1", Replacement: "2" }), deps);
		await handlePostTool(makeInput("edit_file", { Path: file, Target: "2", Replacement: "3" }), deps);
		await handlePostTool(makeInput("write_file", { Path: "src/new.ts", Content: "export {}\n" }), deps);

		expect(loadState("conv-post").edited).toEqual([file, join(workDir, "src", "new.ts")]);
	});

	test("deferred path rule is delivered once", async () => {
		const rulePath = join(projectRulesDir, "ts-rule.md");
		writeFileSync(rulePath, '---\npaths: ["src/**/*.ts"]\n---\nUse strict types.\n');
		const { deps } = makeDeps();

		await handlePostTool(makeInput("read_file", { Path: "src/a.ts" }), deps);
		await handlePostTool(makeInput("read_file", { Path: "src/b.ts" }), deps);

		const state = loadState("conv-post");
		expect(state.ruleFiles).toEqual([rulePath]);
		expect(state.pending).toHaveLength(1);
		expect(state.pending[0]).toContain("<project_rules>");
		expect(state.pending[0]).toContain("Use strict types.");
	});

	test("find_skill touch claim queues formatted message and reports injected outcome with via path", async () => {
		const { deps, touchCalls, outcomeCalls } = makeDeps({
			findSkill: async (req, timeoutMs) => {
				touchCalls.push([req, timeoutMs]);
				return {
					decisionId: "dec-touch-1",
					status: "routed",
					reason: "path glob",
					notes: [],
					skills: [
						{
							name: "ts-helper",
							path: "/skills/ts-helper/SKILL.md",
							description: "TypeScript helper skill",
							p: 1,
						},
					],
					rules: [
						{
							name: "ts-global",
							path: "/rules/ts-global.md",
							scope: "global",
							p: 1,
							body: "Prefer explicit return types.",
						},
					],
				} satisfies FindSkillResult;
			},
		});

		const file = join(workDir, "index.ts");
		const out = await handlePostTool(makeInput("read_file", { Path: "index.ts" }), deps);

		expect(out).toEqual({});
		expect(touchCalls).toHaveLength(1);
		expect(touchCalls[0][0]).toMatchObject({ prompt: "", paths: [file], cwd: workDir, sessionId: "conv-post" });
		const state = loadState("conv-post");
		expect(state.pending).toHaveLength(1);
		expect(state.pending[0]).toContain("Prefer explicit return types.");
		expect(state.pending[0]).toContain("ts-helper");
		expect(outcomeCalls).toEqual([
			[
				"find_skill",
				"dec-touch-1",
				"conv-post",
				"injected",
				{ skills: ["ts-helper"], rules: ["ts-global"], bodies: [], via: "path" },
			],
		]);
	});

	test("reading a hinted skill SKILL.md records used and reports outcome once", async () => {
		const skillPath = join(workDir, "my-skill", "SKILL.md");
		const init = emptyState();
		init.skills.push({
			name: "my-skill",
			path: skillPath,
			description: "Test skill",
			decisionId: "dec-hint-1",
		});
		saveState("conv-post", init);

		const { deps, outcomeCalls } = makeDeps();
		await handlePostTool(makeInput("read_file", { Path: skillPath }), deps);
		await handlePostTool(makeInput("read_file", { Path: skillPath }), deps);

		expect(loadState("conv-post").used).toEqual(["my-skill"]);
		expect(outcomeCalls).toEqual([["find_skill", "dec-hint-1", "conv-post", "used", { name: "my-skill" }]]);
	});

	test("loop nudge queues message and ignores shadow on result event", async () => {
		const { deps, outcomeCalls } = makeDeps({
			loop: async () =>
				({
					decisionId: "dec-loop-2",
					status: "routed",
					reason: "error_cycle",
					detections: [
						{ tier: "maker_retry", action: "shadow", count: 2, message: "shadow" },
						{ tier: "error_cycle", action: "nudge", count: 3, message: "Same error three times." },
					],
				}) satisfies LoopResult,
		});

		await handlePostTool(makeInput("run_command", { CommandLine: "bun test" }, "exit status 1"), deps);

		expect(loadState("conv-post").pending).toEqual(["Same error three times."]);
		expect(outcomeCalls).toEqual([["loop", "dec-loop-2", "conv-post", "nudged", { tiers: ["error_cycle"] }]]);
	});

	test("daemon down returns {}", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("down", { status: 503 }),
		});
		const prevUrl = process.env.DECISION_URL;
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
		try {
			const out = await handlePostTool(makeInput("read_file", { Path: "missing.txt" }, "ENOENT"));
			expect(out).toEqual({});
		} finally {
			if (prevUrl === undefined) delete process.env.DECISION_URL;
			else process.env.DECISION_URL = prevUrl;
			await server.stop(true);
		}
	});
});
