#!/usr/bin/env bun
/**
 * Idempotent installer for the `agents-bridge` agy plugin.
 *   bun scripts/install.ts [--dry-run] [--uninstall]
 * Env: AGY_HOME overrides ~/.gemini.
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	cleanupOldWrappers,
	pluginSkillPaths,
	removePluginJsonSkills,
	removeSkillsCache,
	skillsCachePath,
	syncPluginJson,
	syncProjectSkillsJson,
	writeSkillsCache,
} from "../lib/skill-dirs.ts";
import { stateDir } from "../lib/state.ts";

export const PLUGIN_DIR = resolve(import.meta.dir, "..");
export const STATUS_LINE = {
	command: "bun ~/.local/share/scripts/dev/harness/agy/hooks/statusline.ts",
	stack_with_default: true,
};
export const SETTINGS_BACKUP_NAME = "settings.json.bak-agents-bridge";

export interface InstallOptions {
	agyHome?: string;
	pluginDir?: string;
	home?: string;
	stateDir?: string;
	seedRoots?: string[];
	dryRun?: boolean;
	uninstall?: boolean;
}

export interface InstallResult {
	actions: string[];
}

type JsonObject = Record<string, unknown>;

function readJsonObject(file: string): JsonObject {
	if (!existsSync(file)) return {};
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Expected JSON object in ${file}`);
	}
	return parsed as JsonObject;
}

function writeJsonObject(file: string, data: JsonObject): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** Shorten `absPath` to `~/...` when it lies under `home`. */
export function toTildePath(absPath: string, home: string): string {
	const resolvedPath = resolve(absPath);
	const resolvedHome = resolve(home);
	if (resolvedPath === resolvedHome) return "~";
	if (resolvedPath.startsWith(`${resolvedHome}/`)) return `~${resolvedPath.slice(resolvedHome.length)}`;
	return resolvedPath;
}

/** Legacy global `skills.json` entry paths that the installer used to manage (removed on install and uninstall). */
export function legacyGlobalSkillPaths(home: string, targetStateDir: string): string[] {
	const defaultRouted = join(resolve(home), ".local", "state", "agy-bridge", "routed");
	const stateRouted = resolve(join(targetStateDir, "routed"));
	return [
		...new Set([
			"~/.agents/skills",
			"~/.local/state/agy-bridge/routed",
			defaultRouted,
			toTildePath(stateRouted, home),
			stateRouted,
			".agents/.agy-routed",
		]),
	];
}

function entryPath(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const p = (value as JsonObject).path;
	return typeof p === "string" ? p : undefined;
}

function sameStatusLine(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const obj = value as JsonObject;
	return obj.command === STATUS_LINE.command && obj.stack_with_default === STATUS_LINE.stack_with_default;
}

function installPluginLink(linkPath: string, pluginDir: string, dryRun: boolean, actions: string[]): void {
	let stat;
	try {
		stat = lstatSync(linkPath);
	} catch {
		stat = undefined;
	}
	if (stat) {
		if (!stat.isSymbolicLink()) {
			throw new Error(`Refusing to replace non-symlink at ${linkPath}`);
		}
		if (resolve(dirname(linkPath), readlinkSync(linkPath)) === pluginDir) {
			return;
		}
		actions.push(`relink ${linkPath} -> ${pluginDir}`);
		if (!dryRun) {
			rmSync(linkPath);
			symlinkSync(pluginDir, linkPath);
		}
		return;
	}
	actions.push(`symlink ${linkPath} -> ${pluginDir}`);
	if (!dryRun) {
		mkdirSync(dirname(linkPath), { recursive: true });
		symlinkSync(pluginDir, linkPath);
	}
}

function uninstallPluginLink(linkPath: string, pluginDir: string, dryRun: boolean, actions: string[]): void {
	let stat;
	try {
		stat = lstatSync(linkPath);
	} catch {
		return;
	}
	if (!stat.isSymbolicLink()) {
		throw new Error(`Refusing to remove non-symlink at ${linkPath}`);
	}
	if (resolve(dirname(linkPath), readlinkSync(linkPath)) !== pluginDir) {
		throw new Error(`Refusing to remove symlink pointing elsewhere at ${linkPath}`);
	}
	actions.push(`unlink ${linkPath}`);
	if (!dryRun) rmSync(linkPath);
}

function removeLegacyGlobalSkills(
	skillsFile: string,
	legacyPaths: readonly string[],
	dryRun: boolean,
	actions: string[],
): void {
	if (!existsSync(skillsFile)) return;
	const data = readJsonObject(skillsFile);
	if (!Array.isArray(data.entries)) return;
	const legacySet = new Set(legacyPaths);
	const removed: string[] = [];
	const filtered = data.entries.filter((entry) => {
		const p = entryPath(entry);
		if (p !== undefined && legacySet.has(p)) {
			removed.push(p);
			return false;
		}
		return true;
	});
	if (filtered.length === data.entries.length) return;

	if (filtered.length === 0 && Object.keys(data).length === 1) {
		actions.push(`remove empty ${skillsFile}`);
		if (!dryRun) rmSync(skillsFile);
		return;
	}
	data.entries = filtered;
	actions.push(`remove legacy skills entries from ${skillsFile}: ${[...new Set(removed)].join(", ")}`);
	if (!dryRun) writeJsonObject(skillsFile, data);
}

/** Find git repos under `roots` (up to `maxDepth`) with `.agents/skills-routed` or old wrapper dirs. */
export function findRoutedRepos(roots: readonly string[], maxDepth = 4): string[] {
	const found: string[] = [];
	const seen = new Set<string>();

	const walk = (dir: string, depth: number): void => {
		const resolved = resolve(dir);
		if (seen.has(resolved)) return;
		seen.add(resolved);
		try {
			if (!statSync(resolved).isDirectory()) return;
		} catch {
			return;
		}
		const hasRouted = existsSync(join(resolved, ".agents", "skills-routed"));
		const hasOld = existsSync(join(resolved, ".agents", ".agy-routed")) || existsSync(join(resolved, ".agy-routed"));
		if (existsSync(join(resolved, ".git")) && (hasRouted || hasOld)) {
			found.push(resolved);
		}
		if (depth >= maxDepth) return;
		let entries;
		try {
			entries = readdirSync(resolved, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (entry.name === "node_modules" || entry.name === "target") continue;
			if (entry.name.startsWith(".")) continue;
			walk(join(resolved, entry.name), depth + 1);
		}
	};

	for (const root of roots) walk(root, 0);
	return found.sort();
}

function installSettings(settingsFile: string, backupFile: string, dryRun: boolean, actions: string[]): void {
	const existed = existsSync(settingsFile);
	const originalRaw = existed ? readFileSync(settingsFile, "utf8") : undefined;
	const data = existed ? readJsonObject(settingsFile) : {};
	if (sameStatusLine(data.statusLine)) return;

	if (existed && originalRaw !== undefined && !existsSync(backupFile)) {
		actions.push(`backup ${settingsFile} -> ${backupFile}`);
		if (!dryRun) writeFileSync(backupFile, originalRaw);
	}
	data.statusLine = { ...STATUS_LINE };
	actions.push(`set statusLine in ${settingsFile}`);
	if (!dryRun) writeJsonObject(settingsFile, data);
}

function uninstallSettings(settingsFile: string, backupFile: string, dryRun: boolean, actions: string[]): void {
	const hasSettings = existsSync(settingsFile);
	const hasBackup = existsSync(backupFile);
	if (!hasSettings && !hasBackup) return;

	const data = hasSettings ? readJsonObject(settingsFile) : {};
	const backup = hasBackup ? readJsonObject(backupFile) : undefined;
	const changed = sameStatusLine(data.statusLine);

	if (changed) {
		if (backup && Object.hasOwn(backup, "statusLine")) {
			data.statusLine = backup.statusLine;
		} else {
			delete data.statusLine;
		}
		if (Object.keys(data).length === 0 && !hasBackup) {
			actions.push(`remove empty ${settingsFile}`);
			if (!dryRun) rmSync(settingsFile);
		} else {
			actions.push(`restore statusLine in ${settingsFile}`);
			if (!dryRun) writeJsonObject(settingsFile, data);
		}
	}
	if (hasBackup) {
		actions.push(`remove backup ${backupFile}`);
		if (!dryRun) rmSync(backupFile);
	}
}

export function runInstall(options: InstallOptions = {}): InstallResult {
	const home = resolve(options.home ?? homedir());
	const agyHome = options.agyHome ?? (process.env.AGY_HOME || join(home, ".gemini"));
	const pluginDir = resolve(options.pluginDir ?? PLUGIN_DIR);
	const targetStateDir = resolve(options.stateDir ?? stateDir());
	const seedRoots = options.seedRoots ?? [
		join(home, "dev"),
		join(home, "chat"),
		join(home, ".local", "share", "scripts"),
	];
	const dryRun = options.dryRun ?? false;
	const uninstall = options.uninstall ?? false;
	const legacyPaths = legacyGlobalSkillPaths(home, targetStateDir);

	const linkPath = join(agyHome, "config", "plugins", "agents-bridge");
	const skillsFile = join(agyHome, "config", "skills.json");
	const settingsFile = join(agyHome, "antigravity-cli", "settings.json");
	const backupFile = join(agyHome, "antigravity-cli", SETTINGS_BACKUP_NAME);
	const repos = findRoutedRepos(seedRoots);

	const actions: string[] = [];
	if (uninstall) {
		uninstallPluginLink(linkPath, pluginDir, dryRun, actions);
		removeLegacyGlobalSkills(skillsFile, legacyPaths, dryRun, actions);
		uninstallSettings(settingsFile, backupFile, dryRun, actions);
		if (removePluginJsonSkills(pluginDir, { dryRun })) {
			actions.push(`remove skills from ${join(pluginDir, "plugin.json")}`);
		}
		for (const repo of repos) {
			actions.push(...syncProjectSkillsJson(repo, home, { dryRun, forceEmpty: true }));
		}
		if (removeSkillsCache(targetStateDir, { dryRun })) {
			actions.push(`remove skills cache ${skillsCachePath(targetStateDir)}`);
		}
	} else {
		installPluginLink(linkPath, pluginDir, dryRun, actions);
		removeLegacyGlobalSkills(skillsFile, legacyPaths, dryRun, actions);
		installSettings(settingsFile, backupFile, dryRun, actions);
		if (syncPluginJson(pluginDir, home, { dryRun })) {
			const dirs = pluginSkillPaths(home);
			actions.push(`set skills in ${join(pluginDir, "plugin.json")} (${dirs.length} dirs)`);
		}
		actions.push(...cleanupOldWrappers(undefined, targetStateDir, { dryRun }));
		for (const repo of repos) {
			actions.push(...cleanupOldWrappers(repo, undefined, { dryRun }));
			actions.push(...syncProjectSkillsJson(repo, home, { dryRun }));
		}
		if (writeSkillsCache(targetStateDir, home, repos, { dryRun })) {
			actions.push(`write skills cache ${skillsCachePath(targetStateDir)}`);
		}
	}
	return { actions };
}

if (import.meta.main) {
	const args = new Set(process.argv.slice(2));
	const dryRun = args.has("--dry-run");
	const uninstall = args.has("--uninstall");
	for (const arg of args) {
		if (arg !== "--dry-run" && arg !== "--uninstall") {
			console.error(`unknown option: ${arg} (use --dry-run, --uninstall)`);
			process.exit(2);
		}
	}
	const { actions } = runInstall({ dryRun, uninstall });
	if (actions.length === 0) {
		console.log("no changes");
	} else {
		const prefix = dryRun ? "[dry-run] " : "";
		for (const action of actions) console.log(`${prefix}${action}`);
	}
}
