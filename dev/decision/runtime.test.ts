import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { configPath } from "./runtime.ts";

describe("configPath", () => {
	test("DECISION_CONFIG wins, then XDG_CONFIG_HOME, then ~/.config", () => {
		expect(configPath({ DECISION_CONFIG: "/s/c.json", XDG_CONFIG_HOME: "/x" })).toBe("/s/c.json");
		expect(configPath({ XDG_CONFIG_HOME: "/x" })).toBe("/x/decision/config.json");
		expect(configPath({})).toBe(join(homedir(), ".config", "decision", "config.json"));
	});
});
