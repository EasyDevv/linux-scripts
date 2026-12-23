import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CentralAuth } from "../auth/client/central-auth.ts";
import { CentralAuthStore, DECISION_KEY, decisionKey } from "./auth.ts";

function store(credentials: Record<string, unknown>) {
	const path = join(mkdtempSync(join(tmpdir(), "decision-auth-")), "credentials.json");
	writeFileSync(path, JSON.stringify({ version: 1, credentials }));
	return new CentralAuthStore(new CentralAuth({ path }), { opencode: "opencode-go" });
}

describe("CentralAuthStore", () => {
	test("reads a stored key and reports where it came from, never the key", async () => {
		const auth = store({ zai: { type: "api_key", key: "sk-z" } });
		expect(await auth.read("zai")).toEqual({ type: "api_key", key: "sk-z" } as never);
		expect(auth.origin("zai")).toBe("auth:zai");
		expect(await auth.read("lithosai")).toBeUndefined();
		expect(auth.origin("lithosai")).toBeUndefined();
	});

	test("openrouter uses the decision key only, never the stored general key", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "decision-auth-")), "credentials.json");
		const general = { openrouter: { type: "api_key", key: "general" } };
		writeFileSync(path, JSON.stringify({ version: 1, credentials: general }));
		const central = new CentralAuth({ path });
		const set = new CentralAuthStore(central, {}, () => ({ key: "dec", from: "file" }));
		expect(await set.read("openrouter")).toEqual({ type: "api_key", key: "dec" });
		expect(set.origin("openrouter")).toBe(`file:${DECISION_KEY}`);
		const unset = new CentralAuthStore(central, {}, () => undefined);
		expect(unset.read("openrouter")).rejects.toThrow(DECISION_KEY);
		expect(unset.problem).toContain(DECISION_KEY);
	});

	test("decisionKey: environment first, then the env file, quotes and export stripped", () => {
		const file = join(mkdtempSync(join(tmpdir(), "decision-env-")), ".env");
		writeFileSync(file, `OPENROUTER_API_KEY=general\nexport ${DECISION_KEY}="from-file"\n`);
		expect(decisionKey({ [DECISION_KEY]: "from-env" }, file)).toEqual({ key: "from-env", from: "env" });
		expect(decisionKey({}, file)).toEqual({ key: "from-file", from: "file" });
		writeFileSync(file, "OPENROUTER_API_KEY=general\n");
		expect(decisionKey({}, file)).toBeUndefined();
	});

	test("opencode borrows the opencode-go key unless it has its own", async () => {
		const borrowed = store({ "opencode-go": { type: "api_key", key: "go-key" } });
		expect(await borrowed.read("opencode")).toEqual({ type: "api_key", key: "go-key" } as never);
		expect(borrowed.origin("opencode")).toBe("auth:opencode-go");
		const own = store({
			"opencode-go": { type: "api_key", key: "go-key" },
			opencode: { type: "api_key", key: "zen-key" },
		});
		expect(await own.read("opencode")).toEqual({ type: "api_key", key: "zen-key" } as never);
	});

	test("list names providers and types only", async () => {
		const auth = store({ a: { type: "api_key", key: "secret" } });
		expect(await auth.list()).toEqual([{ providerId: "a", type: "api_key" }]);
	});

	test("modify never writes: it returns what is stored", async () => {
		const auth = store({ a: { type: "api_key", key: "k" } });
		expect(await auth.modify("a")).toEqual({ type: "api_key", key: "k" } as never);
	});
});
