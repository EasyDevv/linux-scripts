import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathMissing } from "./guard-path.ts";

describe("pathMissing", () => {
	const dir = mkdtempSync(join(tmpdir(), "guard-path-"));
	writeFileSync(join(dir, "a.txt"), "x");

	test("an existing file, absolute or relative to cwd, is not missing", () => {
		expect(pathMissing({ path: join(dir, "a.txt") }, "/")).toBe(false);
		expect(pathMissing({ path: "a.txt" }, dir)).toBe(false);
		expect(pathMissing({ path: `@${join(dir, "a.txt")}` }, "/")).toBe(false);
	});

	test("a path to nothing is missing", () => {
		expect(pathMissing({ path: join(dir, "b.txt") }, "/")).toBe(true);
		expect(pathMissing({ path: "~/no-such-guard-path" }, dir, dir)).toBe(true);
	});

	test("no path argument asks nothing", () => {
		expect(pathMissing({}, dir)).toBe(false);
		expect(pathMissing({ path: "" }, dir)).toBe(false);
	});
});
