import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput } from "../lib/io.ts";
import { loadState } from "../lib/state.ts";
import { handleSessionStart, truncateToBytes } from "./session-start.ts";

let root: string;
let userDir: string;
let projectDir: string;
let projectRoot: string;
let stateDir: string;
let fakeHome: string;
let fakePluginDir: string;
let prevStateEnv: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agy-session-start-"));
	userDir = join(root, "user-rules");
	projectRoot = join(root, "repo");
	projectDir = join(projectRoot, ".agents", "rules");
	stateDir = join(root, "state");
	fakeHome = join(root, "home");
	fakePluginDir = join(root, "plugin");
	mkdirSync(userDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(join(projectRoot, ".git"), { recursive: true });
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(fakePluginDir, { recursive: true });
	writeFileSync(join(fakePluginDir, "plugin.json"), JSON.stringify({ name: "agents-bridge" }, null, 2));
	prevStateEnv = process.env.AGY_BRIDGE_STATE;
	process.env.AGY_BRIDGE_STATE = stateDir;
});

afterEach(() => {
	if (prevStateEnv === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevStateEnv;
	rmSync(root, { recursive: true, force: true });
});

function makeInput(conversationId = "conv-1"): HookInput {
	return {
		hookEventName: "SessionStart",
		conversationId,
		cwd: projectRoot,
		workspacePaths: [projectRoot],
	};
}

describe("session-start", () => {
	test("injects always-on rules once as one system message and records absolute paths", () => {
		const globalRule = join(userDir, "global.md");
		const starRule = join(userDir, "star.md");
		const projectRule = join(projectDir, "repo.md");
		writeFileSync(globalRule, "# Global Rule\nAlways be concise.\n");
		writeFileSync(starRule, '---\npaths: ["*"]\n---\n# Star Rule\nAlways apply.\n');
		writeFileSync(projectRule, "# Repo Rule\nUse tabs.\n");

		const out = handleSessionStart(makeInput(), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(Object.keys(out)).toEqual(["injectSteps"]);
		expect(out.injectSteps).toHaveLength(1);
		const msg = out.injectSteps![0]!.systemMessage.systemMessage;
		expect(msg).toContain("<user_rules>");
		expect(msg).toContain("Always be concise.");
		expect(msg).toContain("Always apply.");
		expect(msg).toContain("<project_rules>");
		expect(msg).toContain("Use tabs.");

		const state = loadState("conv-1");
		expect(state.ruleFiles.sort()).toEqual([globalRule, projectRule, starRule].sort());

		const second = handleSessionStart(makeInput(), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(second).toEqual({});
	});

	test("does not inject or record path-narrowed rules at session start", () => {
		const alwaysRule = join(userDir, "always.md");
		const pathOnlyRule = join(projectDir, "ts-only.md");
		writeFileSync(alwaysRule, "# Always\nKeep it simple.\n");
		writeFileSync(pathOnlyRule, '---\npaths: ["src/**/*.ts"]\n---\n# TS Only\nNo any.\n');

		const out = handleSessionStart(makeInput("conv-2"), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		const msg = out.injectSteps![0]!.systemMessage.systemMessage;
		expect(msg).toContain("Keep it simple.");
		expect(msg).not.toContain("No any.");

		const state = loadState("conv-2");
		expect(state.ruleFiles).toEqual([alwaysRule]);
	});

	test("returns empty object when no always-on rules exist", () => {
		writeFileSync(join(projectDir, "narrow.md"), '---\npaths: ["*.go"]\n---\nGo only.\n');
		const out = handleSessionStart(makeInput("conv-3"), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(out).toEqual({});
		expect(loadState("conv-3").ruleFiles).toEqual([]);
	});

	test("truncates oversized rules text cleanly within byte budget", () => {
		const large = `규칙 내용 ${"가".repeat(300)}\n${"a".repeat(500)}`;
		const truncated = truncateToBytes(large, 300);
		expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(300);
		expect(truncated).toContain("[truncated: rules exceeded 24 KB limit]");
		expect(truncated).not.toContain("\uFFFD");
	});

	test("refreshes plugin.json, project skills.json, and cleans old wrappers fail-open without altering hook output", () => {
		const manualDir = join(fakeHome, ".agents", "skills");
		const globalCat = join(fakeHome, ".agents", "skills-routed", "writing", "note");
		const skillDir = join(projectRoot, ".agents", "skills-routed", "local-skill");
		mkdirSync(manualDir, { recursive: true });
		mkdirSync(globalCat, { recursive: true });
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(globalCat, "SKILL.md"), "---\nname: note\ndescription: Note\n---\nBody\n");
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: local-skill\ndescription: Local\n---\nBody\n");

		const oldGlobal = join(stateDir, "routed", "old-cmd");
		mkdirSync(oldGlobal, { recursive: true });
		writeFileSync(join(oldGlobal, "SKILL.md"), "---\nname: old-cmd\n---\n<!-- agents-bridge routed wrapper -->\n");

		const out = handleSessionStart(makeInput("conv-4"), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(out).toEqual({});
		expect(JSON.parse(readFileSync(join(fakePluginDir, "plugin.json"), "utf8"))).toEqual({
			name: "agents-bridge",
			skills: [manualDir, join(fakeHome, ".agents", "skills-routed", "writing")],
		});
		expect(JSON.parse(readFileSync(join(projectRoot, ".agents", "skills.json"), "utf8"))).toEqual({
			entries: [{ path: ".agents/skills-routed" }],
		});
		expect(existsSync(join(stateDir, "routed"))).toBe(false);
	});
});
