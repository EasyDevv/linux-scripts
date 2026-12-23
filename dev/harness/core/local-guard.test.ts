import { describe, expect, test } from "bun:test";
import { localGuard } from "./local-guard.ts";

describe("localGuard", () => {
	test("denies a whole-home search, also after other commands", () => {
		const hit = localGuard("pi", "bash", { command: "cd ~/.agents; find ~ -type l | head" }, "/tmp");
		expect(hit?.action).toBe("deny");
	});

	test("lets a named or depth-limited search run", () => {
		expect(localGuard("agy", "bash", { command: "find ~/.agents -type l" }, "/tmp")).toBeUndefined();
		expect(localGuard("agy", "bash", { command: "find ~ -maxdepth 2 -name x" }, "/tmp")).toBeUndefined();
	});

	test("rewrites pkill -f so it spares its own shell", () => {
		const hit = localGuard("agy", "bash", { command: "pkill -f vite" }, "/tmp");
		expect(hit).toMatchObject({ action: "rewrite", args: { command: "pkill -A -f vite" } });
	});

	test("ignores tools it does not cover and malformed args", () => {
		expect(localGuard("pi", "read", { path: "/nope" }, "/tmp")).toBeUndefined();
		expect(localGuard("pi", "bash", {}, "/tmp")).toBeUndefined();
	});
});
