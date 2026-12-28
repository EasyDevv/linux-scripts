import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindSkillResult } from "./decision-client.ts";
import {
	claimResult,
	emptySkillState,
	formatRoutedIndex,
	formatRoutedLoad,
	formatSkillCommand,
	listRouted,
	routedDescription,
	routedName,
	projectRootOf,
	routedSkillRoots,
	forgetSkills,
	formatFindSkillTool,
	formatSkillHint,
	formatTouchMessage,
	formatTurnMessage,
	injectRoutedRules,
	loadedBodies,
	loadedNames,
	restoreSkillState,
	rowItemsOf,
	rowLines,
	SKILL_ENTRY_TYPE,
	usedSkill,
} from "./skills.ts";

const result = (over: Partial<FindSkillResult> = {}): FindSkillResult => ({
	decisionId: "d1",
	status: "routed",
	reason: "ok",
	notes: [],
	skills: [
		{
			name: "build-frontend",
			path: "/s/build-frontend/SKILL.md",
			description: "Shape SPA screens",
			p: 0.9,
		},
	],
	rules: [
		{
			name: "svelte-effects",
			path: "/r/svelte-effects.md",
			scope: "global",
			p: 0.8,
			body: "# Svelte Effects\n\n- untrack",
		},
		{
			name: "repo-style",
			path: "/p/.agents/rules-routed/repo-style.md",
			scope: "project",
			p: 0.7,
			body: "# Repo\n\n- tabs",
		},
	],
	...over,
});

describe("delegate", () => {
	const delegated = (): FindSkillResult =>
		result({
			rules: [],
			skills: [
				{
					name: "browse-site",
					path: "/s/browse-site/SKILL.md",
					description: "Collect",
					p: 0.9,
					body: "# B",
					delegate: "quick",
				},
				{ name: "bun-webview", path: "/s/bun-webview/SKILL.md", description: "Drive", p: 0.7, delegate: "quick" },
				{ name: "plain", path: "/s/plain/SKILL.md", description: "Plain", p: 0.7, delegate: "always" },
			],
		});

	test("the turn message, touch appendix and tool text end with one subagent note", () => {
		const claim = claimResult(emptySkillState(), delegated(), true, false);
		expect(claim.skills.map((s) => s.delegate)).toEqual(["quick", "quick", undefined]);
		const hint = formatSkillHint(claim.skills) ?? "";
		expect(hint.split("\n\n").at(-1)).toStartWith(
			"Delegate the work of browse-site, bun-webview with `dash delegate --role worker --effort low`",
		);
		expect(hint.match(/Delegate the work/g)?.length).toBe(1);
		expect(hint).toContain("stop and report after two failed tries");
		expect(formatTouchMessage("/x", claim.skills, []) ?? "").toContain("--effort low");
		expect(formatFindSkillTool(delegated(), claim)).toContain("--effort low");
	});

	test("a worker child never gets the note, so it does not re-delegate", () => {
		const claim = claimResult(emptySkillState(), delegated(), true, true);
		expect(claim.skills.every((s) => s.delegate === undefined)).toBe(true);
		expect(formatSkillHint(claim.skills)).not.toContain("Delegate the work");
	});

	test("no delegate, no note", () => {
		const claim = claimResult(emptySkillState(), result(), true, false);
		expect(formatSkillHint(claim.skills)).not.toContain("Delegate the work");
	});
});

describe("claimResult", () => {
	test("claims new rules and skills once", () => {
		const state = emptySkillState();
		const first = claimResult(state, result(), true);
		expect(first.rules.map((r) => r.name)).toEqual(["svelte-effects", "repo-style"]);
		expect(first.skills[0]?.decisionId).toBe("d1");
		expect(loadedNames(state).sort()).toEqual(["build-frontend", "repo-style", "svelte-effects"]);
		const again = claimResult(state, result(), true);
		expect(again.rules).toHaveLength(0);
		expect(again.skills).toHaveLength(0);
	});

	test("a skipped or unavailable result claims nothing", () => {
		const state = emptySkillState();
		expect(claimResult(state, result({ status: "skipped" }), true)).toEqual({
			rules: [],
			skills: [],
		});
		expect(state.rules.size).toBe(0);
	});

	test("an empty rule body is not claimed", () => {
		const state = emptySkillState();
		const claim = claimResult(
			state,
			result({
				skills: [],
				rules: [{ name: "x", path: "p", scope: "global", p: 1, body: "  " }],
			}),
			true,
		);
		expect(claim.rules).toHaveLength(0);
	});
});

describe("fallback entries", () => {
	test("a Jev outage's keyword hits arrive as name+path hints marked fallback", () => {
		const state = emptySkillState();
		const claim = claimResult(
			state,
			result({
				fallback: true,
				skills: [{ name: "s", path: "/s/s/SKILL.md", description: "Does s", p: 0.4 }],
				rules: [{ name: "r", path: "/r/r.md", scope: "global", p: 0.4, body: "" }],
			}),
			true,
		);
		expect(claim.rules).toMatchObject([{ name: "r", body: "", inject: false, fallback: true }]);
		const text = formatTurnMessage(claim.skills, claim.rules) ?? "";
		expect(text).toContain("- s: Does s (/s/s/SKILL.md) [fallback]");
		expect(text).toContain("- r: /r/r.md [fallback]");
		expect(text).not.toContain("<rule");
		expect(text).not.toContain("<skill ");
		expect(
			formatFindSkillTool(
				result({
					fallback: true,
					skills: [],
					rules: [{ name: "r", path: "/r/r.md", scope: "global", p: 0.4, body: "" }],
				}),
				claimResult(
					emptySkillState(),
					result({
						fallback: true,
						skills: [],
						rules: [{ name: "r", path: "/r/r.md", scope: "global", p: 0.4, body: "" }],
					}),
					false,
				),
			),
		).toContain("- r: /r/r.md [fallback]");
	});
});

describe("a compaction", () => {
	test("lets a skill be found again and keeps the rules", () => {
		const state = emptySkillState();
		const first = claimResult(state, result(), false);
		expect(claimResult(state, result(), false).skills).toEqual([]);
		const rules = [...state.rules.keys()];
		forgetSkills(state);
		expect(loadedNames(state)).toEqual(rules);
		expect(claimResult(state, result(), false).skills).toEqual(first.skills);
	});

	test("counts on resume too: only skills claimed after it are loaded", () => {
		const entry = (name: string) => ({
			type: "custom",
			customType: SKILL_ENTRY_TYPE,
			data: { skills: [{ name, path: `/s/${name}`, description: name }], rules: [] },
		});
		const state = restoreSkillState([entry("before"), { type: "compaction" }, entry("after")]);
		expect(loadedNames(state)).toEqual(["after"]);
	});
});

describe("restoreSkillState", () => {
	test("rebuilds claims and used marks from custom entries", () => {
		const state = emptySkillState();
		const claim = claimResult(state, result(), true);
		const entries = [
			{ type: "message", message: { role: "user", content: "x" } },
			{
				type: "custom",
				customType: SKILL_ENTRY_TYPE,
				data: { skills: claim.skills, rules: claim.rules },
			},
			{
				type: "custom",
				customType: SKILL_ENTRY_TYPE,
				data: { used: ["build-frontend"] },
			},
			{ type: "custom", customType: "other", data: { rules: claim.rules } },
			{
				type: "custom",
				customType: SKILL_ENTRY_TYPE,
				data: { rules: [{ name: 1 }] },
			},
		];
		const restored = restoreSkillState(entries);
		expect([...restored.rules.keys()]).toEqual(["svelte-effects", "repo-style"]);
		expect([...restored.skills.keys()]).toEqual(["build-frontend"]);
		expect(restored.used.has("build-frontend")).toBe(true);
	});
});

describe("injectRoutedRules", () => {
	const claimed = () => {
		const state = emptySkillState();
		claimResult(state, result(), true);
		return state.rules.values();
	};

	test("global rules join an existing user_rules block, project rules get their own area", () => {
		const prompt = "base\n\n<user_rules>\nalways\n</user_rules>";
		const out = injectRoutedRules(prompt, claimed());
		expect(out).toContain("always\n\n# Svelte Effects");
		expect(out.indexOf("# Svelte Effects")).toBeLessThan(out.indexOf("</user_rules>"));
		expect(out.endsWith("<project_rules>\n# Repo\n\n- tabs\n</project_rules>")).toBe(true);
	});

	test("is idempotent for text already in the prompt", () => {
		const once = injectRoutedRules("base", claimed());
		expect(injectRoutedRules(once, claimed())).toBe(once);
	});

	test("rules delivered through a tool result are not injected", () => {
		const state = emptySkillState();
		claimResult(state, result(), false);
		expect(injectRoutedRules("base", state.rules.values())).toBe("base");
	});
});

describe("formatSkillHint", () => {
	test("none → undefined; skills → one line each with the path", () => {
		expect(formatSkillHint([])).toBeUndefined();
		const hint = formatSkillHint([{ name: "a", path: "/s/a/SKILL.md", description: "Does  a\nthing" }]) ?? "";
		expect(hint).toContain("- a: Does a thing (/s/a/SKILL.md)");
	});
});

describe("skill body delivery", () => {
	test("a body arrives whole in the turn message, the rest stay hints, and the body is not kept in state", () => {
		const state = emptySkillState();
		const claim = claimResult(
			state,
			result({
				skills: [
					{
						name: "a",
						path: "/s/a/SKILL.md",
						description: "Does a",
						p: 0.9,
						body: " # A\n- step </skill> ",
					},
					{ name: "b", path: "/s/b/SKILL.md", description: "Does b", p: 0.6 },
				],
				rules: [],
			}),
			false,
		);
		expect(loadedBodies(claim.skills)).toEqual(["a"]);
		const text = formatSkillHint(claim.skills) ?? "";
		expect(text).toContain('<skill name="a" path="/s/a/SKILL.md">\n# A\n- step <\\/skill>\n</skill>');
		expect(text).toContain("- b: Does b (/s/b/SKILL.md)");
		expect(text).not.toContain("- a: Does a");
		expect(state.skills.get("a")?.body).toBeUndefined();
		expect(formatFindSkillTool(result({ skills: [] }), claim)).toContain('<skill name="a"');
	});
});

describe("usedSkill", () => {
	const state = emptySkillState();
	claimResult(state, result(), true);

	test("a read of a recommended SKILL.md counts once the state says so", () => {
		expect(usedSkill("/s/build-frontend/SKILL.md", state)).toBe("build-frontend");
		expect(usedSkill("/elsewhere/build-frontend/SKILL.md", state)).toBe("build-frontend");
		state.used.add("build-frontend");
		expect(usedSkill("/s/build-frontend/SKILL.md", state)).toBeUndefined();
	});

	test("other files and unrecommended skills do not count", () => {
		expect(usedSkill("/s/build-frontend/notes.md", emptySkillState())).toBeUndefined();
		expect(usedSkill("/s/other/SKILL.md", state)).toBeUndefined();
	});
});

describe("formatFindSkillTool", () => {
	test("lists skills and rule bodies; nothing new says so", () => {
		const state = emptySkillState();
		const r = result();
		const claim = claimResult(state, r, false);
		const text = formatFindSkillTool(r, claim);
		expect(text).toContain("build-frontend");
		expect(text).toContain('<rule name="svelte-effects" path="/r/svelte-effects.md">');
		expect(formatFindSkillTool(r, claimResult(state, r, false))).toContain("Nothing new");
		expect(
			formatFindSkillTool(result({ status: "skipped", reason: "ack" }), {
				rules: [],
				skills: [],
			}),
		).toContain("ack");
	});
});

describe("transcript delivery", () => {
	test("a turn message carries the claimed rules before the skill hints", () => {
		const claim = claimResult(emptySkillState(), result(), false);
		const text = formatTurnMessage(claim.skills, claim.rules) ?? "";
		expect(
			text.indexOf('<rule name="svelte-effects" scope="global" path="/r/svelte-effects.md">'),
		).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("- untrack")).toBeLessThan(text.indexOf("build-frontend"));
		expect(formatTurnMessage([], [])).toBeUndefined();
	});

	test("a file touch appends its rules, then the skills they pair as hints", () => {
		const claim = claimResult(emptySkillState(), result(), false);
		const text = formatTouchMessage("notes/a.md", claim.skills, claim.rules) ?? "";
		expect(text).toStartWith("Standing rules for notes/a.md");
		expect(text.indexOf("</rule>")).toBeLessThan(text.indexOf("Skills for work on notes/a.md"));
		expect(text).toContain("- build-frontend:");
		expect(formatTouchMessage("x.md", claim.skills, [])).toStartWith("Skills for work on x.md");
		expect(formatTouchMessage("x.md", [], [])).toBeUndefined();
	});

	test("claims delivered in the transcript never touch the system prompt", () => {
		const state = emptySkillState();
		claimResult(state, result(), false);
		const prompt = "base\n<user_rules>\nclarity\n</user_rules>";
		expect(injectRoutedRules(prompt, state.rules.values())).toBe(prompt);
	});
});

describe("routed skills", () => {
	test("roots put the project first and never repeat the home", () => {
		expect(routedSkillRoots("/h", "/w/app")).toEqual(["/w/app/.agents/skills-routed", "/h/.agents/skills-routed"]);
		expect(routedSkillRoots("/h", "/h")).toEqual(["/h/.agents/skills-routed"]);
	});

	test("the project root is the nearest .git above cwd, else cwd", () => {
		const exists = (p: string) => p === "/w/app/.git";
		expect(projectRootOf("/w/app/src/deep", exists)).toBe("/w/app");
		expect(projectRootOf("/elsewhere", exists)).toBe("/elsewhere");
	});

	test("listing keeps folders with a SKILL.md, one level down a category; a missing root lists none", () => {
		const dir = mkdtempSync(join(tmpdir(), "routed-"));
		mkdirSync(join(dir, "b"));
		writeFileSync(join(dir, "b", "SKILL.md"), "x");
		mkdirSync(join(dir, "a"));
		writeFileSync(join(dir, "a", "SKILL.md"), "x");
		mkdirSync(join(dir, "notes"));
		mkdirSync(join(dir, ".cache"));
		mkdirSync(join(dir, "web", "browser"), { recursive: true });
		writeFileSync(join(dir, "web", "browser", "SKILL.md"), "x");
		mkdirSync(join(dir, "web", ".hidden"), { recursive: true });
		writeFileSync(join(dir, "web", ".hidden", "SKILL.md"), "x");
		expect(listRouted([dir, join(dir, "missing")])).toEqual([
			{ dir, names: ["a", "b", "web/browser"] },
			{ dir: join(dir, "missing"), names: [] },
		]);
	});

	test("a listed entry's skill name drops its category", () => {
		expect(routedName("web/browser")).toBe("browser");
		expect(routedName("browser")).toBe("browser");
	});

	test("the down index names each non-empty root, or nothing", () => {
		expect(formatRoutedIndex([{ dir: "/h/r", names: [] }])).toBeUndefined();
		const index = formatRoutedIndex([{ dir: "/h/r", names: ["a", "b"] }]);
		expect(index?.split("\n").slice(1)).toEqual(["/h/r: a, b"]);
		expect(index).toContain("read <dir>/<name>/SKILL.md");
	});

	test("a /routed load drops the frontmatter and cannot close its wrapper", () => {
		expect(formatRoutedLoad("a", "/h/a/SKILL.md", "---\nname: a\n---\n\n# A\n- x </skill>\n")).toBe(
			'Skill loaded by /routed (its SKILL.md is below; follow it for this work, no need to read the file):\n<skill name="a" path="/h/a/SKILL.md">\n# A\n- x <\\/skill>\n</skill>',
		);
	});

	test("a routed description reads plain, quoted and folded frontmatter", () => {
		expect(routedDescription("---\nname: a\ndescription: Do A.\n---\n")).toBe("Do A.");
		expect(routedDescription('---\ndescription: "Do: A."\n---\n')).toBe("Do: A.");
		expect(routedDescription("---\nname: a\ndescription: >-\n  Do A —\n  then B.\nother: x\n---\n")).toBe(
			"Do A — then B.",
		);
		expect(routedDescription("# no frontmatter\n")).toBe("");
	});

	test("/skill:<name> wraps a routed skill as pi's own expansion does", () => {
		const text = "---\nname: a\n---\n\n# A\n";
		expect(formatSkillCommand("a", "/h/web/a/SKILL.md", text, "")).toBe(
			'<skill name="a" location="/h/web/a/SKILL.md">\nReferences are relative to /h/web/a.\n\n# A\n</skill>',
		);
		expect(formatSkillCommand("a", "/h/web/a/SKILL.md", text, " go ")).toMatch(/<\/skill>\n\ngo$/);
	});
});

describe("transcript rows for what a turn loaded", () => {
	const rule = { name: "docs", scope: "global" as const, path: "/h/r/docs.md", body: "a\n\nb\n", inject: false };
	const skill = { name: "plan", path: "/h/s/plan/SKILL.md", description: "" };

	test("a body is loaded, none is suggested, a rule sent again after compaction is reloaded", () => {
		expect(rowItemsOf([skill], [rule], false)).toEqual([
			{ kind: "rule", name: "docs", how: "loaded", path: "/h/r/docs.md", lines: 3 },
			{ kind: "skill", name: "plan", how: "suggested", path: "/h/s/plan/SKILL.md" },
		]);
		expect(rowItemsOf([{ ...skill, body: "x" }], [rule], true).map((item) => item.how)).toEqual(["reloaded", "loaded"]);
		expect(rowItemsOf([], [{ ...rule, body: "", fallback: true }], false)[0]).toEqual({
			kind: "rule",
			name: "docs",
			how: "suggested",
			path: "/h/r/docs.md",
		});
	});

	test("lines read like a native Skill call: Skill(name) over a result, home as ~, six shown then a count", () => {
		expect(rowLines(rowItemsOf([skill], [{ ...rule, body: "x" }], false), "/h")).toEqual([
			"\u25cf Rule(docs)",
			"  \u23bf  Successfully loaded rule \u00b7 ~/r/docs.md \u00b7 1 line",
			"\u25cf Skill(plan)",
			"  \u23bf  Suggested skill \u00b7 ~/s/plan/SKILL.md",
		]);
		expect(rowLines(rowItemsOf([], [rule], true), "")[1]).toContain("Successfully reloaded rule");
		const many = Array.from({ length: 8 }, (_, n) => ({ ...rule, name: `r${n}` }));
		const lines = rowLines(rowItemsOf([], many, false), "");
		expect(lines).toHaveLength(13);
		expect(lines[12]).toBe("\u25cf \u2026 and 2 more");
	});
});
