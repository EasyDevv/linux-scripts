import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanupOldWrappers,
	OLD_EXCLUDE_LINES,
	pluginSkillPaths,
	PROJECT_SKILLS_EXCLUDE_LINE,
	projectSkillEntries,
	removePluginJsonSkills,
	skillDirsUnder,
	syncPluginJson,
	syncProjectSkillsJson,
	unflaggedSkills,
	WRAPPER_MARKER,
} from "./skill-dirs.ts";

let root = "";
let home = "";
let state = "";

function writeSkill(dir: string, name: string, description = "Test skill"): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`);
}

function writeMarkerWrapper(dir: string, name: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: "old"\ndisable-model-invocation: true\n---\n\n${WRAPPER_MARKER}\n`,
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agy-skill-dirs-test-"));
	home = join(root, "home");
	state = join(root, "state");
	mkdirSync(home, { recursive: true });
	mkdirSync(state, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("skillDirsUnder", () => {
	test("handles missing root, flat skills, categories, dot folders, and symlinked categories", () => {
		expect(skillDirsUnder(join(root, "missing"))).toEqual([]);

		const routed = join(root, "skills-routed");
		writeSkill(join(routed, "flat-one"), "flat-one");
		writeSkill(join(routed, "build", "builder"), "builder");
		writeSkill(join(routed, "writing", "writer"), "writer");
		// Empty category folder without any <name>/SKILL.md should be skipped
		mkdirSync(join(routed, "empty-cat", "notes"), { recursive: true });
		// Dot folder with a skill inside should be skipped
		writeSkill(join(routed, ".hidden", "secret"), "secret");

		// Symlinked category outside routed root
		const extCat = join(root, "external-web");
		writeSkill(join(extCat, "fetcher"), "fetcher");
		symlinkSync(extCat, join(routed, "web"));

		// Symlinked flat skill
		const extFlat = join(root, "external-flat");
		writeSkill(extFlat, "ext-flat");
		symlinkSync(extFlat, join(routed, "ext-flat"));

		expect(skillDirsUnder(routed)).toEqual([
			routed,
			join(routed, "build"),
			join(routed, "web"),
			join(routed, "writing"),
		]);
	});

	test("returns only category folders when root has no direct skill", () => {
		const routed = join(root, "cat-only");
		writeSkill(join(routed, "system", "sys"), "sys");
		expect(skillDirsUnder(routed)).toEqual([join(routed, "system")]);
	});

	test("returns only root when root has only flat skills", () => {
		const routed = join(root, "flat-only");
		writeSkill(join(routed, "solo"), "solo");
		expect(skillDirsUnder(routed)).toEqual([routed]);
	});
});

describe("pluginSkillPaths / syncPluginJson", () => {
	test("lists manual skills then routed dirs, keeps other keys, and is idempotent", () => {
		const manual = join(home, ".agents", "skills");
		const routed = join(home, ".agents", "skills-routed");
		writeSkill(join(manual, "manual-cmd"), "manual-cmd");
		writeSkill(join(routed, "web", "browser"), "browser");
		writeSkill(join(routed, "build", "make"), "make");

		expect(pluginSkillPaths(home)).toEqual([manual, join(routed, "build"), join(routed, "web")]);

		const pluginDir = join(root, "plugin");
		mkdirSync(pluginDir, { recursive: true });
		const pluginFile = join(pluginDir, "plugin.json");
		writeFileSync(pluginFile, JSON.stringify({ name: "agents-bridge", version: "1.0.0" }, null, 2));

		expect(syncPluginJson(pluginDir, home)).toBe(true);
		const parsed = JSON.parse(readFileSync(pluginFile, "utf8"));
		expect(parsed).toEqual({
			name: "agents-bridge",
			version: "1.0.0",
			skills: [manual, join(routed, "build"), join(routed, "web")],
		});

		const mtimeBefore = statSync(pluginFile).mtimeMs;
		expect(syncPluginJson(pluginDir, home)).toBe(false);
		expect(statSync(pluginFile).mtimeMs).toBe(mtimeBefore);

		// Dry-run does not modify plugin.json
		expect(removePluginJsonSkills(pluginDir, { dryRun: true })).toBe(true);
		expect(JSON.parse(readFileSync(pluginFile, "utf8")).skills).toHaveLength(3);

		expect(removePluginJsonSkills(pluginDir)).toBe(true);
		expect(JSON.parse(readFileSync(pluginFile, "utf8"))).toEqual({
			name: "agents-bridge",
			version: "1.0.0",
		});
		expect(removePluginJsonSkills(pluginDir)).toBe(false);
	});

	test("appends orchestration/skills after manual skills and before routed ones", () => {
		const manual = join(home, ".agents", "skills");
		const crew = join(home, ".agents", "orchestration", "skills");
		const routed = join(home, ".agents", "skills-routed");
		writeSkill(join(manual, "manual-cmd"), "manual-cmd");
		writeSkill(join(crew, "interrogate"), "interrogate");
		writeSkill(join(routed, "web", "browser"), "browser");
		expect(pluginSkillPaths(home)).toEqual([manual, crew, join(routed, "web")]);
	});

	test("appends the shared skills-optional categories after routed ones", () => {
		const routed = join(home, ".agents", "skills-routed");
		const optional = join(home, ".agents", "skills-optional");
		writeSkill(join(routed, "web", "browser"), "browser");
		writeSkill(join(optional, "kr-api", "naver-map"), "naver-map");
		expect(pluginSkillPaths(home)).toEqual([join(routed, "web"), join(optional, "kr-api")]);
	});

	test("omits manual skills dir when missing", () => {
		const routed = join(home, ".agents", "skills-routed");
		writeSkill(join(routed, "alpha"), "alpha");
		expect(pluginSkillPaths(home)).toEqual([routed]);
	});
});

describe("projectSkillEntries", () => {
	test("returns repo-relative paths inside repo and [] when .agents links outside", () => {
		const repo = join(root, "repo");
		writeSkill(join(repo, ".agents", "skills-routed", "flat"), "flat");
		writeSkill(join(repo, ".agents", "skills-routed", "web", "ui"), "ui");
		expect(projectSkillEntries(repo)).toEqual([".agents/skills-routed", ".agents/skills-routed/web"]);

		const linked = join(root, "linked");
		const outside = join(root, "outside-agents");
		mkdirSync(linked, { recursive: true });
		writeSkill(join(outside, "skills-routed", "web", "ui"), "ui");
		symlinkSync(outside, join(linked, ".agents"));
		expect(projectSkillEntries(linked)).toEqual([]);
	});

	test("a folder holding only links that leave the repo gets no entry", () => {
		const repo = join(root, "repo2");
		const lib = join(home, ".agents", "skills-optional", "web", "site-to-design");
		writeSkill(lib, "site-to-design");
		mkdirSync(join(repo, ".agents", "skills-routed", "web"), { recursive: true });
		symlinkSync(lib, join(repo, ".agents", "skills-routed", "web", "site-to-design"));
		writeSkill(join(repo, ".agents", "skills-routed", "research", "own"), "own");
		mkdirSync(join(repo, ".agents", "skills-routed", "research"), { recursive: true });
		symlinkSync(lib, join(repo, ".agents", "skills-routed", "research", "linked"));
		expect(projectSkillEntries(repo)).toEqual([".agents/skills-routed/research"]);
	});
});

describe("syncProjectSkillsJson", () => {
	test("skips when projectRoot equals home", () => {
		writeSkill(join(home, ".agents", "skills-routed", "g1"), "g1");
		expect(syncProjectSkillsJson(home, home)).toEqual([]);
		expect(existsSync(join(home, ".agents", "skills.json"))).toBe(false);
	});

	test("creates file, adds .git/info/exclude once, never touches .gitignore, and is idempotent", () => {
		const repo = join(root, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
		writeSkill(join(repo, ".agents", "skills-routed", "local"), "local");
		writeSkill(join(repo, ".agents", "skills-routed", "api", "fetch"), "fetch");

		const first = syncProjectSkillsJson(repo, home);
		expect(first.length).toBe(2);
		expect(JSON.parse(readFileSync(join(repo, ".agents", "skills.json"), "utf8"))).toEqual({
			entries: [{ path: ".agents/skills-routed" }, { path: ".agents/skills-routed/api" }],
		});
		expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe(`${PROJECT_SKILLS_EXCLUDE_LINE}\n`);
		expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules/\n");

		expect(syncProjectSkillsJson(repo, home)).toEqual([]);
	});

	test("keeps other keys and entries, removes old wrapper entries, and respects order idempotence", () => {
		const repo = join(root, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeSkill(join(repo, ".agents", "skills-routed", "api", "fetch"), "fetch");
		const file = join(repo, ".agents", "skills.json");
		writeFileSync(
			file,
			JSON.stringify({
				inherits: [{ path: "/base.json" }],
				entries: [
					{ path: ".agents/.agy-routed" },
					{ path: ".agy-routed" },
					{ path: "/abs/repo/.agents/.agy-routed" },
					{ path: "tools/custom" },
					{ path: ".agents/skills-routed/stale-cat" },
				],
			}),
		);

		const actions = syncProjectSkillsJson(repo, home);
		expect(actions.length).toBe(1);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			inherits: [{ path: "/base.json" }],
			entries: [{ path: ".agents/skills-routed/api" }, { path: "tools/custom" }],
		});
		// Existing file must not add exclude line
		expect(existsSync(join(repo, ".git", "info", "exclude"))).toBe(false);

		// User reordered entries: must not rewrite
		writeFileSync(
			file,
			JSON.stringify({
				inherits: [{ path: "/base.json" }],
				entries: [{ path: "tools/custom" }, { path: ".agents/skills-routed/api" }],
			}),
		);
		expect(syncProjectSkillsJson(repo, home)).toEqual([]);
	});

	test("deletes empty file only when excluded by us; otherwise leaves empty entries", () => {
		const excludedRepo = join(root, "excluded");
		mkdirSync(join(excludedRepo, ".git", "info"), { recursive: true });
		mkdirSync(join(excludedRepo, ".agents"), { recursive: true });
		writeFileSync(join(excludedRepo, ".git", "info", "exclude"), `${PROJECT_SKILLS_EXCLUDE_LINE}\n`);
		const excludedFile = join(excludedRepo, ".agents", "skills.json");
		writeFileSync(excludedFile, JSON.stringify({ entries: [{ path: ".agents/.agy-routed" }] }));

		expect(syncProjectSkillsJson(excludedRepo, home)).toEqual([
			`remove empty ${excludedFile}`,
			`remove ${PROJECT_SKILLS_EXCLUDE_LINE} from ${join(excludedRepo, ".git", "info", "exclude")}`,
		]);
		expect(readFileSync(join(excludedRepo, ".git", "info", "exclude"), "utf8")).toBe("");
		expect(existsSync(excludedFile)).toBe(false);

		const trackedRepo = join(root, "tracked");
		mkdirSync(join(trackedRepo, ".git"), { recursive: true });
		mkdirSync(join(trackedRepo, ".agents"), { recursive: true });
		const trackedFile = join(trackedRepo, ".agents", "skills.json");
		writeFileSync(trackedFile, JSON.stringify({ entries: [{ path: ".agents/.agy-routed" }] }));

		expect(syncProjectSkillsJson(trackedRepo, home)).toEqual([`clear managed entries in ${trackedFile}`]);
		expect(existsSync(trackedFile)).toBe(true);
		expect(JSON.parse(readFileSync(trackedFile, "utf8"))).toEqual({ entries: [] });
	});

	test("never rewrites invalid or non-object JSON", () => {
		const repo = join(root, "repo");
		mkdirSync(join(repo, ".agents"), { recursive: true });
		const file = join(repo, ".agents", "skills.json");

		writeFileSync(file, "{broken json");
		expect(syncProjectSkillsJson(repo, home)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("{broken json");

		writeFileSync(file, "[]");
		expect(syncProjectSkillsJson(repo, home)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("[]");
	});
});

describe("cleanupOldWrappers", () => {
	test("removes only marker dirs, removes parent if empty, and strips the two old exclude lines", () => {
		const repo = join(root, "repo");
		const excludeFile = join(repo, ".git", "info", "exclude");
		mkdirSync(join(repo, ".git", "info"), { recursive: true });
		writeFileSync(
			excludeFile,
			`# comment\n${OLD_EXCLUDE_LINES[0]}\n${PROJECT_SKILLS_EXCLUDE_LINE}\n${OLD_EXCLUDE_LINES[1]}\n`,
		);

		writeMarkerWrapper(join(state, "routed", "old-global"), "old-global");
		writeMarkerWrapper(join(repo, ".agents", ".agy-routed", "old-proj"), "old-proj");
		writeMarkerWrapper(join(repo, ".agy-routed", "old-root"), "old-root");
		// Non-marker dir must survive and keep its parent dir alive
		writeSkill(join(repo, ".agy-routed", "manual-keep"), "manual-keep");

		// Dry-run does not delete anything
		const dryActions = cleanupOldWrappers(repo, state, { dryRun: true });
		expect(dryActions.length).toBeGreaterThanOrEqual(5);
		expect(existsSync(join(state, "routed", "old-global"))).toBe(true);
		expect(readFileSync(excludeFile, "utf8")).toContain(OLD_EXCLUDE_LINES[0]);

		cleanupOldWrappers(repo, state);
		expect(existsSync(join(state, "routed"))).toBe(false);
		expect(existsSync(join(repo, ".agents", ".agy-routed"))).toBe(false);
		expect(existsSync(join(repo, ".agy-routed", "old-root"))).toBe(false);
		expect(existsSync(join(repo, ".agy-routed", "manual-keep", "SKILL.md"))).toBe(true);
		expect(readFileSync(excludeFile, "utf8")).toBe(`# comment\n${PROJECT_SKILLS_EXCLUDE_LINE}\n`);
	});
});

describe("unflaggedSkills", () => {
	test("names the skills whose frontmatter lacks disable-model-invocation: true", () => {
		const dir = join(root, "routed", "web");
		writeSkill(join(dir, "loose"), "loose");
		mkdirSync(join(dir, "hidden"), { recursive: true });
		writeFileSync(
			join(dir, "hidden", "SKILL.md"),
			"---\nname: hidden\ndescription: x\ndisable-model-invocation: true\n---\n",
		);
		expect(unflaggedSkills([dir, join(root, "missing")])).toEqual(["loose"]);
	});
});
