import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_SKILLS_EXCLUDE_LINE, skillsCachePath, WRAPPER_MARKER } from "../lib/skill-dirs.ts";
import { legacyGlobalSkillPaths, runInstall, SETTINGS_BACKUP_NAME, STATUS_LINE, toTildePath } from "./install.ts";

let root = "";
let agyHome = "";
let fakeHome = "";
let fakeState = "";
let fakePluginDir = "";

function writeSkill(dir: string, name: string, description: string): string {
	const file = join(dir, "SKILL.md");
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nBody for ${name}\n`);
	return file;
}

function writeMarkerWrapper(dir: string, name: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n\n${WRAPPER_MARKER}\n`);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agy-install-test-"));
	agyHome = join(root, "gemini");
	fakeHome = join(root, "home");
	fakeState = join(root, "state");
	fakePluginDir = join(root, "plugin");
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(fakePluginDir, { recursive: true });
	writeFileSync(join(fakePluginDir, "plugin.json"), JSON.stringify({ name: "agents-bridge" }, null, 2));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("install", () => {
	test("installs cleanly, updates plugin.json, is idempotent, and uninstall restores", () => {
		const manualDir = join(fakeHome, ".agents", "skills");
		const globalCat = join(fakeHome, ".agents", "skills-routed", "writing", "g-skill");
		writeSkill(join(manualDir, "manual"), "manual", "Manual");
		writeSkill(globalCat, "g-skill", "Global skill");

		const linkPath = join(agyHome, "config", "plugins", "agents-bridge");
		const skillsFile = join(agyHome, "config", "skills.json");
		const settingsFile = join(agyHome, "antigravity-cli", "settings.json");
		const pluginFile = join(fakePluginDir, "plugin.json");

		const first = runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [],
		});
		expect(first.actions.length).toBe(4);
		expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
		expect(readlinkSync(linkPath)).toBe(fakePluginDir);
		expect(existsSync(skillsFile)).toBe(false);
		expect(existsSync(skillsCachePath(fakeState))).toBe(true);
		expect(JSON.parse(readFileSync(skillsCachePath(fakeState), "utf8")).globalUnflagged).toEqual(["g-skill", "manual"]);
		expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({ statusLine: STATUS_LINE });
		expect(JSON.parse(readFileSync(pluginFile, "utf8"))).toEqual({
			name: "agents-bridge",
			skills: [manualDir, join(fakeHome, ".agents", "skills-routed", "writing")],
		});

		const second = runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [],
		});
		expect(second.actions).toEqual([]);

		const un = runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [],
			uninstall: true,
		});
		expect(un.actions.length).toBe(4);
		expect(existsSync(linkPath)).toBe(false);
		expect(existsSync(settingsFile)).toBe(false);
		expect(existsSync(skillsCachePath(fakeState))).toBe(false);
		expect(JSON.parse(readFileSync(pluginFile, "utf8"))).toEqual({ name: "agents-bridge" });
	});

	test("removes legacy global skills.json entries on install and uninstall, deleting file when empty", () => {
		const homeState = join(fakeHome, ".local", "state", "agy-bridge");
		const skillsFile = join(agyHome, "config", "skills.json");
		mkdirSync(join(agyHome, "config"), { recursive: true });
		writeFileSync(
			skillsFile,
			JSON.stringify({
				entries: [
					{ path: "~/.agents/skills" },
					{ path: "~/.local/state/agy-bridge/routed" },
					{ path: join(homeState, "routed") },
					{ path: ".agents/.agy-routed" },
				],
			}),
		);

		expect(toTildePath(join(homeState, "routed"), fakeHome)).toBe("~/.local/state/agy-bridge/routed");
		expect(legacyGlobalSkillPaths(fakeHome, homeState)).toContain("~/.agents/skills");
		expect(legacyGlobalSkillPaths(fakeHome, homeState)).toContain(".agents/.agy-routed");

		runInstall({ agyHome, pluginDir: fakePluginDir, home: fakeHome, stateDir: homeState, seedRoots: [] });
		expect(existsSync(skillsFile)).toBe(false);

		// Preserves unrelated entries
		writeFileSync(
			skillsFile,
			JSON.stringify({
				inherits: [{ path: "/shared.json" }],
				entries: [{ path: "~/keep-me" }, { path: "~/.agents/skills" }, { path: join(fakeState, "routed") }],
			}),
		);
		runInstall({ agyHome, pluginDir: fakePluginDir, home: fakeHome, stateDir: fakeState, seedRoots: [] });
		expect(JSON.parse(readFileSync(skillsFile, "utf8"))).toEqual({
			inherits: [{ path: "/shared.json" }],
			entries: [{ path: "~/keep-me" }],
		});

		// Also removes legacy entries on uninstall
		writeFileSync(
			skillsFile,
			JSON.stringify({
				entries: [{ path: "~/.agents/skills" }, { path: join(fakeState, "routed") }],
			}),
		);
		runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [],
			uninstall: true,
		});
		expect(existsSync(skillsFile)).toBe(false);
	});

	test("preserves existing settings keys and backs up original once", () => {
		const settingsFile = join(agyHome, "antigravity-cli", "settings.json");
		const backupFile = join(agyHome, "antigravity-cli", SETTINGS_BACKUP_NAME);
		mkdirSync(join(agyHome, "antigravity-cli"), { recursive: true });
		const origSettings = { theme: "dark", model: "auto", nested: { a: 1 } };
		writeFileSync(settingsFile, JSON.stringify(origSettings, null, 2));

		runInstall({ agyHome, pluginDir: fakePluginDir, home: fakeHome, stateDir: fakeState, seedRoots: [] });
		expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({ ...origSettings, statusLine: STATUS_LINE });
		expect(JSON.parse(readFileSync(backupFile, "utf8"))).toEqual(origSettings);

		runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [],
			uninstall: true,
		});
		expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual(origSettings);
		expect(existsSync(backupFile)).toBe(false);
	});

	test("seeds repos, cleans old wrappers (even without skills-routed), skips excluded/linked-out, and uninstall cleans skills.json", () => {
		const devRoot = join(fakeHome, "dev");
		const repo = join(devRoot, "app");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeSkill(join(repo, ".agents", "skills-routed", "proj-only"), "proj-only", "Project helper");
		writeSkill(join(repo, ".agents", "skills-routed", "web", "ui"), "ui", "UI helper");

		const staleRepo = join(devRoot, "stale");
		mkdirSync(join(staleRepo, ".git", "info"), { recursive: true });
		writeFileSync(
			join(staleRepo, ".git", "info", "exclude"),
			`/.agents/.agy-routed/\n${PROJECT_SKILLS_EXCLUDE_LINE}\n`,
		);
		writeMarkerWrapper(join(staleRepo, ".agents", ".agy-routed", "old"), "old");
		writeFileSync(
			join(staleRepo, ".agents", "skills.json"),
			JSON.stringify({ entries: [{ path: ".agents/.agy-routed" }] }),
		);

		const linkedRepo = join(devRoot, "linked");
		const outside = join(root, "outside-agents");
		mkdirSync(join(linkedRepo, ".git"), { recursive: true });
		writeSkill(join(outside, "skills-routed", "ext"), "ext", "Outside");
		symlinkSync(outside, join(linkedRepo, ".agents"));

		const inNodeModules = join(devRoot, "node_modules", "pkg");
		mkdirSync(join(inNodeModules, ".git"), { recursive: true });
		writeSkill(join(inNodeModules, ".agents", "skills-routed", "nm-skill"), "nm-skill", "Skip");

		writeMarkerWrapper(join(fakeState, "routed", "old-global"), "old-global");

		runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [devRoot],
		});

		expect(existsSync(join(fakeState, "routed"))).toBe(false);
		expect(JSON.parse(readFileSync(join(repo, ".agents", "skills.json"), "utf8"))).toEqual({
			entries: [{ path: ".agents/skills-routed" }, { path: ".agents/skills-routed/web" }],
		});
		expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain(PROJECT_SKILLS_EXCLUDE_LINE);
		expect(existsSync(join(staleRepo, ".agents", ".agy-routed"))).toBe(false);
		expect(existsSync(join(staleRepo, ".agents", "skills.json"))).toBe(false);
		expect(readFileSync(join(staleRepo, ".git", "info", "exclude"), "utf8")).not.toContain("/.agents/.agy-routed/");
		expect(existsSync(join(outside, "skills.json"))).toBe(false);
		expect(existsSync(join(inNodeModules, ".agents", "skills.json"))).toBe(false);

		runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [devRoot],
			uninstall: true,
		});
		expect(existsSync(join(repo, ".agents", "skills.json"))).toBe(false);
	});

	test("refuses to replace a non-symlink directory", () => {
		const linkPath = join(agyHome, "config", "plugins", "agents-bridge");
		mkdirSync(linkPath, { recursive: true });
		expect(() =>
			runInstall({ agyHome, pluginDir: fakePluginDir, home: fakeHome, stateDir: fakeState, seedRoots: [] }),
		).toThrow(/non-symlink/);
	});

	test("dry-run reports actions without writing anything", () => {
		const devRoot = join(fakeHome, "dev");
		const repo = join(devRoot, "app");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeSkill(join(repo, ".agents", "skills-routed", "proj-only"), "proj-only", "Project helper");
		writeSkill(join(fakeHome, ".agents", "skills-routed", "writing", "w1"), "w1", "Write");
		writeMarkerWrapper(join(fakeState, "routed", "old"), "old");

		const { actions } = runInstall({
			agyHome,
			pluginDir: fakePluginDir,
			home: fakeHome,
			stateDir: fakeState,
			seedRoots: [devRoot],
			dryRun: true,
		});
		expect(actions.length).toBeGreaterThanOrEqual(6);
		expect(existsSync(join(agyHome, "config"))).toBe(false);
		expect(existsSync(join(agyHome, "antigravity-cli"))).toBe(false);
		expect(existsSync(join(fakeState, "routed", "old"))).toBe(true);
		expect(existsSync(join(repo, ".agents", "skills.json"))).toBe(false);
		expect(JSON.parse(readFileSync(join(fakePluginDir, "plugin.json"), "utf8"))).toEqual({ name: "agents-bridge" });
	});
});
