import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput } from "../lib/io.ts";
import { skillsCachePath, writeSkillsCache } from "../lib/skill-dirs.ts";
import { loadState } from "../lib/state.ts";
import { handleSessionStart, MAX_RULES_BYTES, routingSummaryText, truncateToBytes } from "./session-start.ts";

let root: string;
let userDir: string;
let projectDir: string;
let projectRoot: string;
let stateDir: string;
let fakeHome: string;
let fakePluginDir: string;
let prevStateEnv: string | undefined;
let prevOrchEnv: string | undefined;
let orchDir: string;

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
	// Never read the live roles snapshot or start a real `dash refresh` from tests.
	orchDir = join(root, "orchestration");
	prevOrchEnv = process.env.ORCHESTRATION_STATE_DIR;
	process.env.ORCHESTRATION_STATE_DIR = orchDir;
});

afterEach(() => {
	if (prevStateEnv === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevStateEnv;
	if (prevOrchEnv === undefined) delete process.env.ORCHESTRATION_STATE_DIR;
	else process.env.ORCHESTRATION_STATE_DIR = prevOrchEnv;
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

	test("reads unflagged skills from install-time skills cache without scanning disk", () => {
		const manualDir = join(fakeHome, ".agents", "skills");
		const globalCat = join(fakeHome, ".agents", "skills-routed", "writing", "note");
		const skillDir = join(projectRoot, ".agents", "skills-routed", "local-skill");
		mkdirSync(manualDir, { recursive: true });
		mkdirSync(globalCat, { recursive: true });
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(globalCat, "SKILL.md"), "---\nname: note\ndescription: Note\n---\nBody\n");
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: local-skill\ndescription: Local\n---\nBody\n");

		// Without cache file, SessionStart does not scan or rewrite plugin.json / skills.json.
		const withoutCache = handleSessionStart(makeInput("conv-4-nocache"), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(withoutCache).toEqual({});
		expect(loadState("conv-4-nocache").notices).toEqual([]);
		expect(existsSync(join(projectRoot, ".agents", "skills.json"))).toBe(false);

		// Once install writes the skills cache, SessionStart reads it and emits the notice.
		writeSkillsCache(stateDir, fakeHome, [projectRoot]);
		expect(existsSync(skillsCachePath(stateDir))).toBe(true);
		const withCache = handleSessionStart(makeInput("conv-4"), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
		});
		expect(withCache).toEqual({});
		expect(loadState("conv-4").notices).toHaveLength(1);
		expect(loadState("conv-4").notices[0]).toContain("local-skill");
		expect(loadState("conv-4").notices[0]).toContain("note");
	});
});

describe("session-start roles summary", () => {
	const NOW = 1_800_000_000;

	function writeSummary(generatedAt: number, roles = 2, autopilot = true): string {
		mkdirSync(orchDir, { recursive: true });
		const path = join(orchDir, "summary.json");
		writeFileSync(
			path,
			JSON.stringify({
				generatedAt,
				autopilot,
				bindings: { worker: "worker", lead: "@main" },
				reviewPolicy: { mode: "manual" },
				main: {
					routes: [{ harness: "agy", model: "claude-opus-5-5", effort: "high", tier: "sub_known" }],
				},
				roles: Array.from({ length: roles }, (_, i) => ({
					id: i === 0 ? "worker" : `role_${i.toString()}`,
					effort: { min: "low", max: "high" },
					status: "ok",
					routes: [{ harness: "pi", model: `p/model-${"m".repeat(60)}`, effort: "high", tier: "prepaid" }],
				})),
				benchmarks: {},
			}),
		);
		return path;
	}

	function run(conversationId: string, refresh = { calls: 0 }) {
		return handleSessionStart(makeInput(conversationId), {
			dirs: { user: userDir, project: projectDir },
			home: fakeHome,
			pluginDir: fakePluginDir,
			routingSummary: {
				nowSecs: NOW,
				refresh: {
					spawn: () => {
						refresh.calls += 1;
					},
				},
			},
		});
	}

	test("appends the summary as its own message after the rules, leaving the rules message unchanged", () => {
		writeFileSync(join(userDir, "global.md"), "# Global Rule\nAlways be concise.\n");
		writeSummary(NOW - 60);
		const refresh = { calls: 0 };
		const out = run("conv-s1", refresh);
		expect(out.injectSteps).toHaveLength(2);
		const rules = out.injectSteps![0]!.systemMessage.systemMessage;
		expect(rules).toContain("Always be concise.");
		expect(rules).not.toContain("Main session:");
		const summary = out.injectSteps![1]!.systemMessage.systemMessage;
		expect(summary).toStartWith("Orchestration roles (dashboard snapshot, 1 min old");
		expect(summary).toContain("Autopilot: on");
		expect(summary).toContain("Main session: agy claude-opus-5-5 high (sub_known)");
		expect(summary).toContain("- worker low..high: pi");
		expect(summary).toContain("- role_1 low..high: pi");
		expect(summary.split("\n").at(-1)).toBe("Delegate: dash delegate --role <id> [--effort <e>] TASK");
		// benchmarks {} has no fetchedAt: one background refresh, rate-limited on the next session
		expect(refresh.calls).toBe(1);
		run("conv-s2", refresh);
		expect(refresh.calls).toBe(1);
	});

	test("autopilot off narrows the summary to Main + Worker", () => {
		writeSummary(NOW - 60, 2, false);
		const out = run("conv-s-off");
		const summary = out.injectSteps![0]!.systemMessage.systemMessage;
		expect(summary).toContain("Autopilot: off");
		expect(summary).toContain("- worker low..high: pi");
		expect(summary).not.toContain("- role_1");
		expect(summary).not.toContain("Review policy:");
	});

	test("a 31-minute-old snapshot is marked [stale]; no rules still injects the summary", () => {
		writeSummary(NOW - 31 * 60);
		const out = run("conv-s3");
		expect(out.injectSteps).toHaveLength(1);
		expect(out.injectSteps![0]!.systemMessage.systemMessage).toStartWith("Orchestration roles [stale]");
	});

	test("a huge snapshot stays within 4096 bytes, far under the 24 KB message cap", () => {
		writeSummary(NOW, 500);
		const out = run("conv-s4");
		const summary = out.injectSteps![0]!.systemMessage.systemMessage;
		expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(4096);
		expect(Buffer.byteLength(summary, "utf8")).toBeLessThan(MAX_RULES_BYTES);
		expect(summary.split("\n")).toContain("…");
	});

	test("a missing snapshot injects nothing and starts no refresh", () => {
		const refresh = { calls: 0 };
		expect(run("conv-s5", refresh)).toEqual({});
		expect(refresh.calls).toBe(0);
	});
});

test("a delegated worker (PI_SUBAGENT=1) gets no roles summary", () => {
	expect(routingSummaryText({ path: "/nonexistent/summary.json" }, { PI_SUBAGENT: "1" })).toBe("");
});
