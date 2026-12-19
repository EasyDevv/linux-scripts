import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput } from "../lib/io.ts";
import { loadState, withState } from "../lib/state.ts";
import { handlePreInvocation } from "./pre-invocation.ts";

let root: string;
let prevStateEnv: string | undefined;
let prevDecisionUrl: string | undefined;
let servers: ReturnType<typeof Bun.serve>[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agy-pre-invocation-"));
	prevStateEnv = process.env.AGY_BRIDGE_STATE;
	prevDecisionUrl = process.env.DECISION_URL;
	process.env.AGY_BRIDGE_STATE = join(root, "state");
});

afterEach(() => {
	for (const server of servers) server.stop(true);
	servers = [];
	if (prevStateEnv === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevStateEnv;
	if (prevDecisionUrl === undefined) delete process.env.DECISION_URL;
	else process.env.DECISION_URL = prevDecisionUrl;
	rmSync(root, { recursive: true, force: true });
});

function makeInput(overrides: Partial<HookInput> = {}): HookInput {
	return {
		hookEventName: "PreInvocation",
		conversationId: "conv-1",
		cwd: root,
		invocationNum: 0,
		lastUserInput: "Fix the failing test",
		...overrides,
	};
}

function startFakeDaemon(handler: (path: string, body: Record<string, unknown>) => Response | Promise<Response>) {
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
			return handler(url.pathname, body);
		},
	});
	servers.push(server);
	process.env.DECISION_URL = server.url.toString().replace(/\/$/, "");
	return server;
}

describe("pre-invocation", () => {
	test("n=0 routes prompt, injects rule body before pending, sends loop prompt & outcome, resets lint state", async () => {
		const calls: { path: string; body: Record<string, unknown> }[] = [];
		startFakeDaemon((path, body) => {
			calls.push({ path, body });
			if (path === "/v1/find_skill") {
				return Response.json({
					decisionId: "dec-1",
					status: "routed",
					reason: "matched",
					notes: [],
					skills: [
						{
							name: "my-skill",
							path: "/skills/my-skill/SKILL.md",
							description: "Helpful skill",
							p: 0.9,
							body: "Skill body content",
						},
					],
					rules: [
						{
							name: "testing-rule",
							path: "/rules/testing-rule.md",
							scope: "global",
							p: 0.85,
							body: "Run targeted tests first.",
						},
					],
				});
			}
			if (path === "/v1/loop") {
				return Response.json({ status: "routed", reason: "ok", detections: [] });
			}
			if (path === "/v1/outcome") {
				return new Response(null, { status: 204 });
			}
			return new Response("not found", { status: 404 });
		});

		withState("conv-1", (state) => {
			state.pending.push("Queued touch note");
			state.notices.push("Guard rewrote rm to trash-put");
			state.edited.push("/tmp/old.ts");
			state.lintAsked = true;
		});

		const out = await handlePreInvocation(makeInput());
		expect(Object.keys(out)).toEqual(["injectSteps"]);
		expect(out.injectSteps).toHaveLength(3);
		expect(out.injectSteps![0]!.systemMessage.systemMessage).toContain('<rule name="testing-rule" scope="global">');
		expect(out.injectSteps![0]!.systemMessage.systemMessage).toContain("Run targeted tests first.");
		expect(out.injectSteps![0]!.systemMessage.systemMessage).toContain("Skill body content");
		expect(out.injectSteps![1]!.systemMessage.systemMessage).toBe("Queued touch note");
		expect(out.injectSteps![2]!.systemMessage).toEqual({
			systemMessage: "",
			metadata: { user_markdown: "Guard rewrote rm to trash-put" },
		});

		const state = loadState("conv-1");
		expect(state.pending).toEqual([]);
		expect(state.notices).toEqual([]);
		expect(state.edited).toEqual([]);
		expect(state.lintAsked).toBe(false);
		expect(state.lastRoutedPrompt).toBe("Fix the failing test");
		expect(state.rules.map((r) => r.name)).toEqual(["testing-rule"]);
		expect(state.skills.map((s) => s.name)).toEqual(["my-skill"]);
		expect(state.skills[0]!.body).toBeUndefined();

		const findCall = calls.find((c) => c.path === "/v1/find_skill")!;
		expect(findCall.body.harness).toBe("agy");
		expect(findCall.body.prompt).toBe("Fix the failing test");
		expect(findCall.body.cwd).toBe(root);
		expect(findCall.body.sessionId).toBe("conv-1");
		expect(findCall.body.loaded).toEqual([]);

		const loopCall = calls.find((c) => c.path === "/v1/loop")!;
		expect(loopCall.body.harness).toBe("agy");
		expect(loopCall.body.sessionId).toBe("conv-1");
		expect(loopCall.body.events).toEqual([{ kind: "prompt", text: "Fix the failing test" }]);

		const outcomeCall = calls.find((c) => c.path === "/v1/outcome")!;
		expect(outcomeCall.body).toEqual({
			decisionId: "dec-1",
			feature: "find_skill",
			sessionId: "conv-1",
			harness: "agy",
			signal: "injected",
			detail: {
				skills: ["my-skill"],
				rules: ["testing-rule"],
				bodies: ["my-skill"],
				via: "prompt",
			},
		});
	});

	test("duplicate n=0 for same prompt skips routing and loop", async () => {
		let hits = 0;
		startFakeDaemon((path) => {
			hits += 1;
			if (path === "/v1/find_skill") {
				return Response.json({
					decisionId: "dec-2",
					status: "routed",
					reason: "matched",
					notes: [],
					skills: [],
					rules: [{ name: "r1", path: "/r1.md", scope: "global", p: 0.9, body: "Rule 1" }],
				});
			}
			if (path === "/v1/loop") return Response.json({ status: "routed", reason: "ok", detections: [] });
			return new Response(null, { status: 204 });
		});

		const first = await handlePreInvocation(makeInput({ lastUserInput: "Same prompt" }));
		expect(first.injectSteps).toHaveLength(1);
		const hitsAfterFirst = hits;
		expect(hitsAfterFirst).toBe(3);

		withState("conv-1", (state) => {
			state.pending.push("Later note");
		});
		const second = await handlePreInvocation(makeInput({ lastUserInput: "Same prompt" }));
		expect(hits).toBe(hitsAfterFirst);
		expect(second).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Later note" } }] });
	});

	test("n=1 does not call find_skill or reset lint state, but drains pending and notices", async () => {
		let hits = 0;
		startFakeDaemon(() => {
			hits += 1;
			return Response.json({ status: "routed", reason: "ok", detections: [] });
		});

		withState("conv-1", (state) => {
			state.pending.push("From post-tool");
			state.notices.push("Guard notice");
			state.edited.push("/tmp/a.ts");
			state.lintAsked = true;
		});

		const out = await handlePreInvocation(makeInput({ invocationNum: 1 }));
		expect(hits).toBe(0);
		expect(out).toEqual({
			injectSteps: [
				{ systemMessage: { systemMessage: "From post-tool" } },
				{ systemMessage: { systemMessage: "", metadata: { user_markdown: "Guard notice" } } },
			],
		});

		const state = loadState("conv-1");
		expect(state.pending).toEqual([]);
		expect(state.notices).toEqual([]);
		expect(state.edited).toEqual(["/tmp/a.ts"]);
		expect(state.lintAsked).toBe(true);
	});

	test("daemon down still drains pending and notices without blocking", async () => {
		const dead = Bun.serve({ port: 0, fetch: () => new Response("ok") });
		const deadUrl = dead.url.toString().replace(/\/$/, "");
		dead.stop(true);
		process.env.DECISION_URL = deadUrl;

		withState("conv-1", (state) => {
			state.pending.push("Still delivered");
			state.notices.push("Still shown");
		});

		const started = Date.now();
		const out = await handlePreInvocation(makeInput({ invocationNum: 0 }));
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(out).toEqual({
			injectSteps: [
				{ systemMessage: { systemMessage: "Still delivered" } },
				{ systemMessage: { systemMessage: "", metadata: { user_markdown: "Still shown" } } },
			],
		});

		const state = loadState("conv-1");
		expect(state.pending).toEqual([]);
		expect(state.notices).toEqual([]);
		expect(state.lastRoutedPrompt).toBeUndefined();
	});

	test("empty lastUserInput on n=0 skips routing, resets lint state, and drains pending", async () => {
		let hits = 0;
		startFakeDaemon(() => {
			hits += 1;
			return Response.json({ status: "skipped", reason: "empty", notes: [], skills: [], rules: [] });
		});

		withState("conv-1", (state) => {
			state.pending.push("Pending item");
			state.edited.push("/tmp/file.ts");
			state.lintAsked = true;
		});

		const out = await handlePreInvocation(makeInput({ invocationNum: 0, lastUserInput: "   " }));
		expect(hits).toBe(0);
		expect(out).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Pending item" } }] });
		const state = loadState("conv-1");
		expect(state.edited).toEqual([]);
		expect(state.lintAsked).toBe(false);
	});
});
