import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decisionClient, healthy } from "./decision-client.ts";

const seen: { path: string; body: Record<string, unknown> }[] = [];
let server: ReturnType<typeof Bun.serve>;
let saved: string | undefined;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === "/health") return Response.json({ ok: true });
			seen.push({ path, body: (await req.json()) as Record<string, unknown> });
			return path === "/v1/outcome"
				? new Response(null, { status: 204 })
				: Response.json({ status: "routed", reason: "", notes: [] });
		},
	});
	saved = process.env.DECISION_URL;
	process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server.stop(true);
	if (saved === undefined) delete process.env.DECISION_URL;
	else process.env.DECISION_URL = saved;
});

describe("decisionClient", () => {
	test("stamps its harness on every call", async () => {
		const agy = decisionClient("agy");
		await agy.requestFindSkill({ prompt: "x" }, 1_000);
		await agy.requestGuard({ phase: "call", tool: "bash", args: { command: "ls" } }, 1_000);
		await agy.requestLoop({ sessionId: "s", events: [] }, 1_000);
		await decisionClient("pi").reportOutcome("find_skill", "d1", "s", "used");
		expect(seen.map((s) => [s.path, s.body.harness])).toEqual([
			["/v1/find_skill", "agy"],
			["/v1/guard", "agy"],
			["/v1/loop", "agy"],
			["/v1/outcome", "pi"],
		]);
		expect(await healthy()).toBe(true);
	});

	test("a daemon that is not there resolves undefined", async () => {
		process.env.DECISION_URL = "http://127.0.0.1:1";
		expect(await decisionClient("pi").requestFindSkill({ prompt: "x" }, 300)).toBeUndefined();
		expect(await healthy(300)).toBe(false);
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
	});
});
