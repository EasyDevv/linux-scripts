import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePreTool } from "../hooks/pre-tool.ts";
import { gateRead, routedSkillOf, skillPathsIn, typedCommand } from "./skill-gate.ts";
import { emptyState, loadState, saveState } from "./state.ts";

let root = "";
let home = "";
let repo = "";

function skill(dir: string): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
	return join(dir, "SKILL.md");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "gate-"));
	home = join(root, "home");
	repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	process.env.AGY_BRIDGE_STATE = join(root, "state");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	delete process.env.AGY_BRIDGE_STATE;
});

describe("routedSkillOf", () => {
	test("global routed, optional, project routed and project links are gated; manual skills and other files are not", () => {
		const plan = skill(join(home, ".agents", "skills-routed", "writing", "write-plan"));
		const opt = skill(join(home, ".agents", "skills-optional", "web", "site-to-design"));
		const own = skill(join(repo, ".agents", "skills-routed", "build-providers"));
		const manual = skill(join(home, ".agents", "skills", "eli5"));
		const crew = skill(join(home, ".agents", "orchestration", "skills", "interrogate"));
		mkdirSync(join(repo, ".agents", "skills-routed", "web"), { recursive: true });
		symlinkSync(
			join(home, ".agents", "skills-optional", "web", "site-to-design"),
			join(repo, ".agents", "skills-routed", "web", "site-to-design"),
		);
		expect(routedSkillOf(plan, repo, home)).toBe("write-plan");
		expect(routedSkillOf(opt, repo, home)).toBe("site-to-design");
		expect(routedSkillOf(own, repo, home)).toBe("build-providers");
		expect(routedSkillOf(".agents/skills-routed/web/site-to-design/SKILL.md", repo, home)).toBe("site-to-design");
		expect(routedSkillOf(manual, repo, home)).toBeUndefined();
		expect(routedSkillOf(crew, repo, home)).toBeUndefined();
		expect(
			routedSkillOf(join(home, ".agents", "skills-routed", "writing", "write-plan", "references", "a.md"), repo, home),
		).toBeUndefined();
	});
});

describe("gateRead", () => {
	test("closed by default; open after a decision claim, a typed /name, or with decision down", () => {
		const plan = skill(join(home, ".agents", "skills-routed", "writing", "write-plan"));
		const state = emptyState();
		const input = { path: plan, cwd: repo, home };
		expect(gateRead(input, state)).toContain("/write-plan");
		expect(gateRead({ ...input, lastUserInput: "/write-plan dark mode" }, state)).toBeUndefined();
		expect(gateRead({ ...input, lastUserInput: "/agents-bridge:write-plan" }, state)).toBeUndefined();
		expect(gateRead({ ...input, lastUserInput: "please /write-plan" }, state)).toContain("closed");
		expect(gateRead(input, { ...state, decisionDown: true })).toBeUndefined();
		expect(
			gateRead(input, { ...state, skills: [{ name: "write-plan", path: plan, description: "" }] }),
		).toBeUndefined();
	});

	test("typedCommand and skillPathsIn", () => {
		expect(typedCommand("/write-plan x")).toBe("write-plan");
		expect(typedCommand("hello /write-plan")).toBeUndefined();
		expect(skillPathsIn("cat ~/.agents/skills-routed/writing/write-plan/SKILL.md | head")).toEqual([
			"~/.agents/skills-routed/writing/write-plan/SKILL.md",
		]);
	});
});

describe("pre-tool gate", () => {
	const deps = {
		guard: async () => undefined,
		loop: async () => undefined,
		outcome: async () => {},
	};

	test("denies a read_file and a shell cat of an unpicked routed SKILL.md, with a person notice", async () => {
		const plan = skill(join(home, ".agents", "skills-routed", "writing", "write-plan"));
		const base = {
			hookEventName: "PreToolUse" as const,
			conversationId: "c1",
			cwd: repo,
			lastUserInput: "write a plan",
		};
		const read = await handlePreTool(
			{ ...base, toolCall: { name: "read_file", args: { Path: plan } } },
			{ ...deps, home },
		);
		expect(read).toMatchObject({ decision: "deny" });
		const cat = await handlePreTool(
			{ ...base, toolCall: { name: "run_command", args: { CommandLine: `cat ${plan}` } } },
			{ ...deps, home },
		);
		expect(cat).toMatchObject({ decision: "deny" });
		expect(loadState("c1").notices[0]).toContain("write-plan");
	});

	test("a claimed skill reads normally", async () => {
		const plan = skill(join(home, ".agents", "skills-routed", "writing", "write-plan"));
		const state = emptyState();
		state.skills.push({ name: "write-plan", path: plan, description: "" });
		saveState("c2", state);
		const out = await handlePreTool(
			{
				hookEventName: "PreToolUse",
				conversationId: "c2",
				cwd: repo,
				toolCall: { name: "read_file", args: { Path: plan } },
			},
			{ ...deps, home },
		);
		expect(out).toEqual({});
	});
});
