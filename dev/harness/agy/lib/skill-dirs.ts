/**
 * Direct skill-folder discovery for agy (no generated wrapper SKILL.md files).
 *
 * agy 1.6.1 follows symlinks and scans each listed folder ONE level deep
 * (`<dir>/<name>/SKILL.md`), so nested `skills-routed/<category>/<name>` folders
 * need each category folder listed explicitly:
 * - Global folders go into `plugin.json` `"skills"` as absolute paths (clean `/name` commands).
 * - Project folders go into `<repo>/.agents/skills.json` as repo-relative paths.
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

export const WRAPPER_MARKER = "<!-- agents-bridge routed wrapper -->";
export const PROJECT_SKILLS_EXCLUDE_LINE = "/.agents/skills.json";
export const OLD_EXCLUDE_LINES = ["/.agents/.agy-routed/", "/.agy-routed/"] as const;
export const OLD_PROJECT_ENTRIES = new Set([".agents/.agy-routed", ".agy-routed"]);
const PROJECT_ROUTED_PREFIX = ".agents/skills-routed";

export interface SyncOptions {
	dryRun?: boolean;
}

export interface ProjectSkillsOptions extends SyncOptions {
	/** Treat desired managed entries as empty (used on uninstall). */
	forceEmpty?: boolean;
}

function readText(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
	const text = readText(file);
	if (text === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(file: string, data: Record<string, unknown>): void {
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true });
	const tmp = join(dir, `.${basename(file)}.${process.pid}.tmp`);
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
	renameSync(tmp, file);
}

function isDirFollow(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isFileFollow(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function safeReaddir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function hasSkillMd(dir: string): boolean {
	return isFileFollow(join(dir, "SKILL.md"));
}

function hasDirectSkillChild(dir: string): boolean {
	for (const name of safeReaddir(dir)) {
		if (name.startsWith(".")) continue;
		if (hasSkillMd(join(dir, name))) return true;
	}
	return false;
}

/**
 * Folders agy must scan under a `skills-routed` root: `root` itself if it has any
 * `<child>/SKILL.md`, plus every non-dot child folder without `SKILL.md` that has
 * `<child>/<name>/SKILL.md` (a category). Follows symlinks. Sorted. Missing root -> [].
 */
export function skillDirsUnder(root: string): string[] {
	const resolved = resolve(root);
	if (!isDirFollow(resolved)) return [];

	const dirs: string[] = [];
	let rootHasSkill = false;

	for (const name of safeReaddir(resolved)) {
		if (name.startsWith(".")) continue;
		const child = join(resolved, name);
		if (!isDirFollow(child)) continue;
		if (hasSkillMd(child)) {
			rootHasSkill = true;
		} else if (hasDirectSkillChild(child)) {
			dirs.push(child);
		}
	}

	if (rootHasSkill) dirs.push(resolved);
	return dirs.sort();
}

/** Absolute skill folder paths for `plugin.json` `"skills"`. */
export function pluginSkillPaths(home: string): string[] {
	const resolvedHome = resolve(home);
	const paths: string[] = [];
	const manualDir = join(resolvedHome, ".agents", "skills");
	if (isDirFollow(manualDir)) paths.push(manualDir);
	const crewDir = join(resolvedHome, ".agents", "orchestration", "skills");
	if (isDirFollow(crewDir)) paths.push(crewDir);
	paths.push(...skillDirsUnder(join(resolvedHome, ".agents", "skills-routed")));
	// Shared library a project links into its skills-routed: agy skips project-scope skills that resolve
	// outside the repo, so the library is listed globally instead (user decision 261219).
	paths.push(...skillDirsUnder(join(resolvedHome, ".agents", "skills-optional")));
	return paths;
}

function updatePluginJsonSkills(
	pluginDir: string,
	nextSkills: readonly string[] | undefined,
	opts: SyncOptions = {},
): boolean {
	const file = join(resolve(pluginDir), "plugin.json");
	const data = readJsonObject(file);
	if (!data) return false;

	const hasKey = Object.hasOwn(data, "skills");
	if (nextSkills === undefined) {
		if (!hasKey) return false;
		if (!opts.dryRun) {
			delete data.skills;
			writeJsonAtomic(file, data);
		}
		return true;
	}

	const same = hasKey && Array.isArray(data.skills) && JSON.stringify(data.skills) === JSON.stringify(nextSkills);
	if (same) return false;

	if (!opts.dryRun) {
		data.skills = [...nextSkills];
		writeJsonAtomic(file, data);
	}
	return true;
}

/**
 * Rewrite `<pluginDir>/plugin.json` so `"skills"` equals `pluginSkillPaths(home)`,
 * keeping all other keys. Writes only on change (atomic). Returns whether it changed.
 */
export function syncPluginJson(pluginDir: string, home: string, opts: SyncOptions = {}): boolean {
	return updatePluginJsonSkills(pluginDir, pluginSkillPaths(home), opts);
}

/** Remove the `"skills"` key from `<pluginDir>/plugin.json` (used on uninstall). */
export function removePluginJsonSkills(pluginDir: string, opts: SyncOptions = {}): boolean {
	return updatePluginJsonSkills(pluginDir, undefined, opts);
}

/** Whether `<projectRoot>/.agents` resolves strictly inside `<projectRoot>`. */
function agentsInside(projectRoot: string): boolean {
	try {
		const root = realpathSync(projectRoot);
		const agents = realpathSync(join(projectRoot, ".agents"));
		return agents.startsWith(`${root}/`);
	} catch {
		return false;
	}
}

/**
 * Repo-relative skill folders for `<projectRoot>/.agents/skills.json`.
 * Returns [] when `<projectRoot>/.agents` resolves outside `<projectRoot>`.
 */
export function projectSkillEntries(projectRoot: string): string[] {
	const resolvedRoot = resolve(projectRoot);
	if (!agentsInside(resolvedRoot)) return [];
	const routedDir = join(resolvedRoot, ".agents", "skills-routed");
	// agy skips a project-scope skill whose real path leaves the repo (a link into skills-optional), so a
	// folder holding only such links gets no entry.
	const real = realpathSync(resolvedRoot);
	const inside = (dir: string, name: string) => {
		try {
			return realpathSync(join(dir, name)).startsWith(`${real}/`);
		} catch {
			return false;
		}
	};
	return skillDirsUnder(routedDir)
		.filter((dir) => safeReaddir(dir).some((name) => hasSkillMd(join(dir, name)) && inside(dir, name)))
		.map((dir) => relative(resolvedRoot, dir));
}

function entryPathOf(entry: unknown): string | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
	const p = (entry as { path?: unknown }).path;
	return typeof p === "string" ? p : undefined;
}

function isOldWrapperPath(p: string | undefined): boolean {
	if (p === undefined) return false;
	return OLD_PROJECT_ENTRIES.has(p) || p.endsWith("/.agents/.agy-routed");
}

function isManagedProjectPath(p: string | undefined): boolean {
	if (p === undefined) return false;
	return p === PROJECT_ROUTED_PREFIX || p.startsWith(`${PROJECT_ROUTED_PREFIX}/`);
}

function hasExcludeLine(repoRoot: string, line: string): boolean {
	const excludeFile = join(repoRoot, ".git", "info", "exclude");
	const text = readText(excludeFile);
	if (text === undefined) return false;
	return text.split(/\r?\n/).some((l) => l.trim() === line);
}

function ensureGitExclude(repoRoot: string, line: string, dryRun: boolean): boolean {
	const gitDir = join(repoRoot, ".git");
	if (!isDirFollow(gitDir)) return false;
	if (hasExcludeLine(repoRoot, line)) return false;
	if (!dryRun) {
		const excludeFile = join(gitDir, "info", "exclude");
		const existing = readText(excludeFile) ?? "";
		mkdirSync(dirname(excludeFile), { recursive: true });
		const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
		writeFileSync(excludeFile, `${existing}${sep}${line}\n`);
	}
	return true;
}

/**
 * Sync `<projectRoot>/.agents/skills.json` managed entries only (`.agents/skills-routed*`
 * and old wrapper paths). Keeps every other entry and key; never rewrites invalid JSON.
 * Skips when `projectRoot` equals `home`. Returns a short action list.
 */
export function syncProjectSkillsJson(projectRoot: string, home: string, opts: ProjectSkillsOptions = {}): string[] {
	const resolvedRoot = resolve(projectRoot);
	if (resolvedRoot === resolve(home)) return [];

	const dryRun = opts.dryRun ?? false;
	const want = opts.forceEmpty ? [] : projectSkillEntries(resolvedRoot);
	const file = join(resolvedRoot, ".agents", "skills.json");
	const existed = existsSync(file);

	if (!existed && want.length === 0) return [];

	let data: Record<string, unknown> = {};
	if (existed) {
		const parsed = readJsonObject(file);
		if (!parsed) return [];
		if (parsed.entries !== undefined && !Array.isArray(parsed.entries)) return [];
		data = parsed;
	}

	const entries = Array.isArray(data.entries) ? [...data.entries] : [];
	let hasOld = false;
	const currentManaged: string[] = [];
	const rest: unknown[] = [];

	for (const entry of entries) {
		const p = entryPathOf(entry);
		if (isOldWrapperPath(p)) {
			hasOld = true;
		} else if (isManagedProjectPath(p)) {
			currentManaged.push(p!);
		} else {
			rest.push(entry);
		}
	}

	const sameManaged = currentManaged.length === want.length && currentManaged.every((p, i) => p === want[i]);
	if (existed && !hasOld && sameManaged) return [];

	const actions: string[] = [];
	const otherKeys = Object.keys(data).filter((key) => key !== "entries");

	if (want.length === 0 && rest.length === 0 && otherKeys.length === 0) {
		if (hasExcludeLine(resolvedRoot, PROJECT_SKILLS_EXCLUDE_LINE)) {
			actions.push(`remove empty ${file}`);
			if (!dryRun) rmSync(file, { force: true });
			removeOldExcludeLines(resolvedRoot, dryRun, actions, [PROJECT_SKILLS_EXCLUDE_LINE]);
			return actions;
		}
		if (!dryRun) {
			data.entries = [];
			writeJsonAtomic(file, data);
		}
		actions.push(`clear managed entries in ${file}`);
		return actions;
	}

	const nextEntries = [...want.map((path) => ({ path })), ...rest];
	if (!dryRun) {
		data.entries = nextEntries;
		writeJsonAtomic(file, data);
	}
	if (!existed) {
		actions.push(`create ${file} (${want.join(", ")})`);
		if (ensureGitExclude(resolvedRoot, PROJECT_SKILLS_EXCLUDE_LINE, dryRun)) {
			actions.push(`add ${PROJECT_SKILLS_EXCLUDE_LINE} to ${join(resolvedRoot, ".git", "info", "exclude")}`);
		}
	} else if (want.length === 0) {
		actions.push(`remove managed entries from ${file}`);
	} else {
		actions.push(`update ${file} (${want.join(", ")})`);
	}
	return actions;
}

function hasWrapperMarkerLine(file: string): boolean {
	const text = readText(file);
	if (text === undefined) return false;
	return text.split(/\r?\n/).some((line) => line.trim() === WRAPPER_MARKER);
}

function cleanWrapperContainer(dir: string, dryRun: boolean, actions: string[]): void {
	if (!existsSync(dir)) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}

	let removedCount = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const sub = join(dir, entry.name);
		if (!hasWrapperMarkerLine(join(sub, "SKILL.md"))) continue;
		removedCount += 1;
		actions.push(`remove wrapper ${sub}`);
		if (!dryRun) rmSync(sub, { recursive: true, force: true });
	}

	if (removedCount === entries.length) {
		actions.push(`remove empty dir ${dir}`);
		if (!dryRun) {
			try {
				rmdirSync(dir);
			} catch {
				// leave non-empty dir alone
			}
		}
	}
}

function removeOldExcludeLines(
	repoRoot: string,
	dryRun: boolean,
	actions: string[],
	remove: readonly string[] = OLD_EXCLUDE_LINES,
): void {
	const gitDir = join(repoRoot, ".git");
	if (!isDirFollow(gitDir)) return;
	const excludeFile = join(gitDir, "info", "exclude");
	const text = readText(excludeFile);
	if (text === undefined) return;

	const lines = text.split(/\r?\n/);
	const drop = new Set<string>(remove);
	const hadTrailingNewline = text.endsWith("\n");
	const body = hadTrailingNewline ? lines.slice(0, -1) : lines;
	const filtered = body.filter((line) => !drop.has(line.trim()));
	if (filtered.length === body.length) return;

	actions.push(`remove ${[...drop].join(", ")} from ${excludeFile}`);
	if (!dryRun) {
		const next = filtered.length === 0 ? "" : `${filtered.join("\n")}${hadTrailingNewline ? "\n" : ""}`;
		writeFileSync(excludeFile, next);
	}
}

/**
 * One-time migration: remove wrapper subdirectories whose SKILL.md contains `WRAPPER_MARKER`
 * (and their parent dir if empty) plus the old `.git/info/exclude` wrapper lines.
 */
export function cleanupOldWrappers(
	projectRoot: string | undefined,
	targetStateDir: string | undefined,
	opts: SyncOptions = {},
): string[] {
	const dryRun = opts.dryRun ?? false;
	const actions: string[] = [];
	const containers = new Set<string>();

	if (targetStateDir) containers.add(join(resolve(targetStateDir), "routed"));
	if (projectRoot) {
		const resolvedRoot = resolve(projectRoot);
		containers.add(join(resolvedRoot, ".agents", ".agy-routed"));
		containers.add(join(resolvedRoot, ".agy-routed"));
	}

	for (const dir of containers) cleanWrapperContainer(dir, dryRun, actions);
	if (projectRoot) removeOldExcludeLines(resolve(projectRoot), dryRun, actions);
	return actions;
}

/**
 * Skills in `dirs` (each scanned one level) whose SKILL.md lacks `disable-model-invocation: true`: agy
 * would list them to the model. Names only, sorted.
 */
export function unflaggedSkills(dirs: readonly string[]): string[] {
	const out = new Set<string>();
	for (const dir of dirs) {
		for (const name of safeReaddir(dir)) {
			const file = join(dir, name, "SKILL.md");
			const text = readText(file);
			if (text === undefined) continue;
			const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
			if (!/^disable-model-invocation:\s*true\s*$/m.test(front)) out.add(name);
		}
	}
	return [...out].sort();
}

export const SKILLS_CACHE_FILE = "skills-cache.json";

export interface SkillsCache {
	version: 1;
	generatedAt: string;
	globalUnflagged: string[];
	projects: Record<string, string[]>;
}

export function skillsCachePath(targetStateDir: string): string {
	return join(resolve(targetStateDir), SKILLS_CACHE_FILE);
}

export function buildSkillsCache(home: string, projectRoots: readonly string[]): SkillsCache {
	const globalUnflagged = unflaggedSkills(pluginSkillPaths(home));
	const projects: Record<string, string[]> = {};
	for (const root of projectRoots) {
		const resolved = resolve(root);
		const loose = unflaggedSkills(projectSkillEntries(resolved).map((entry) => join(resolved, entry)));
		if (loose.length > 0) projects[resolved] = loose;
	}
	return {
		version: 1,
		generatedAt: new Date().toISOString(),
		globalUnflagged,
		projects,
	};
}

export function readSkillsCache(targetStateDir: string): SkillsCache | undefined {
	const raw = readJsonObject(skillsCachePath(targetStateDir));
	if (!raw || raw.version !== 1 || !Array.isArray(raw.globalUnflagged)) return undefined;
	const globalUnflagged = raw.globalUnflagged.filter((item): item is string => typeof item === "string");
	const projects: Record<string, string[]> = {};
	if (typeof raw.projects === "object" && raw.projects !== null && !Array.isArray(raw.projects)) {
		for (const [key, value] of Object.entries(raw.projects as Record<string, unknown>)) {
			if (Array.isArray(value)) {
				projects[key] = value.filter((item): item is string => typeof item === "string");
			}
		}
	}
	return {
		version: 1,
		generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : "",
		globalUnflagged,
		projects,
	};
}

export function writeSkillsCache(
	targetStateDir: string,
	home: string,
	projectRoots: readonly string[],
	opts: SyncOptions = {},
): boolean {
	const file = skillsCachePath(targetStateDir);
	const next = buildSkillsCache(home, projectRoots);
	const prev = readSkillsCache(targetStateDir);
	const same =
		prev !== undefined &&
		JSON.stringify(prev.globalUnflagged) === JSON.stringify(next.globalUnflagged) &&
		JSON.stringify(prev.projects) === JSON.stringify(next.projects);
	if (same) return false;
	if (!opts.dryRun) {
		writeJsonAtomic(file, next as unknown as Record<string, unknown>);
	}
	return true;
}

export function removeSkillsCache(targetStateDir: string, opts: SyncOptions = {}): boolean {
	const file = skillsCachePath(targetStateDir);
	if (!existsSync(file)) return false;
	if (!opts.dryRun) rmSync(file, { force: true });
	return true;
}

export function unflaggedFromCache(cache: SkillsCache | undefined, projectRoot: string): string[] {
	if (!cache) return [];
	const merged = new Set<string>(cache.globalUnflagged);
	const proj = cache.projects[resolve(projectRoot)];
	if (proj) {
		for (const name of proj) merged.add(name);
	}
	return [...merged].sort();
}
