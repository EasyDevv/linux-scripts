import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindSkillResult } from "../lib/client.ts";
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
	const touchCalls: Parameters<PostToolDeps["findSkill"]>[] = [];
	const deps: PostToolDeps = {
		findSkill: async (req, timeoutMs) => {
			touchCalls.push([req, timeoutMs]);
			return undefined;
		},
		ruleDirs: { user: userRulesDir, project: projectRulesDir },
		...overrides,
	};
	return { deps, touchCalls };
}

describe("post-tool", () => {
	test("bash calls and failed reads make zero HTTP calls (no guard/loop/outcome)", async () => {
		const paths: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				paths.push(new URL(req.url).pathname);
				return Response.json({ status: "routed" });
			},
		});
		const prevUrl = process.env.DECISION_URL;
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
		try {
			expect(await handlePostTool(makeInput("run_command", { CommandLine: "ls" }))).toEqual({});
			expect(await handlePostTool(makeInput("read_file", { Path: "missing.txt" }, "ENOENT"))).toEqual({});
			expect(paths).toEqual([]);
		} finally {
			if (prevUrl === undefined) delete process.env.DECISION_URL;
			else process.env.DECISION_URL = prevUrl;
			await server.stop(true);
		}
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
		expect(state.pending[0]).toContain('<rule path=".agents/rules/ts-rule.md">');
		expect(state.pending[0]).toContain("Use strict types.");
	});

	test("find_skill touch lookup is cached per path and queues formatted message without outcome HTTP", async () => {
		const { deps, touchCalls } = makeDeps({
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
		expect(await handlePostTool(makeInput("read_file", { Path: "index.ts" }), deps)).toEqual({});
		// Second touch of the same path hits the state.touched cache — no second find_skill call.
		expect(await handlePostTool(makeInput("read_file", { Path: file }), deps)).toEqual({});

		expect(touchCalls).toHaveLength(1);
		expect(touchCalls[0]![0]).toMatchObject({ prompt: "", paths: [file], cwd: workDir, sessionId: "conv-post" });
		const state = loadState("conv-post");
		expect(state.touched).toEqual([file]);
		expect(state.pending).toHaveLength(1);
		expect(state.pending[0]).toContain("Prefer explicit return types.");
		expect(state.pending[0]).toContain("ts-helper");
	});

	test("reading a hinted skill SKILL.md records used locally once", async () => {
		const skillPath = join(workDir, "my-skill", "SKILL.md");
		const init = emptyState();
		init.skills.push({
			name: "my-skill",
			path: skillPath,
			description: "Test skill",
			decisionId: "dec-hint-1",
		});
		saveState("conv-post", init);

		const { deps } = makeDeps();
		await handlePostTool(makeInput("read_file", { Path: skillPath }), deps);
		await handlePostTool(makeInput("read_file", { Path: skillPath }), deps);

		expect(loadState("conv-post").used).toEqual(["my-skill"]);
	});

	test("daemon down returns {}", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("down", { status: 503 }),
		});
		const prevUrl = process.env.DECISION_URL;
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
		try {
			const out = await handlePostTool(makeInput("read_file", { Path: "exists.txt" }));
			expect(out).toEqual({});
		} finally {
			if (prevUrl === undefined) delete process.env.DECISION_URL;
			else process.env.DECISION_URL = prevUrl;
			await server.stop(true);
		}
	});
});
