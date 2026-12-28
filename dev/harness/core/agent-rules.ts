import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";

export interface ListedFile {
	label: string;
	kind: "context" | "user" | "project";
	bytes: number;
	linked?: boolean;
	path?: string;
	relativePath?: string;
	always?: boolean;
	/** Project-relative globs from the frontmatter `paths:` key (legacy `applyTo:` still read). */
	paths?: string[];
}

const CONTEXT_CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

export function findProjectRoot(cwd: string): string {
	let dir = cwd;
	while (true) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return cwd;
		dir = parent;
	}
}

export function userRulesDir(): string {
	return join(homedir(), ".agents", "rules");
}

export function projectRulesDir(cwd: string): string {
	return join(findProjectRoot(cwd), ".agents", "rules");
}

function fileSize(path: string): number | undefined {
	try {
		const st = statSync(path);
		return st.isFile() ? st.size : undefined;
	} catch {
		return undefined;
	}
}

function realPathOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

export function displayPath(path: string, cwd: string): string {
	const projectRoot = findProjectRoot(cwd);
	if (path === projectRoot) return ".";
	if (path.startsWith(`${projectRoot}/`)) return path.slice(projectRoot.length + 1);
	if (path === cwd) return ".";
	if (path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
	const home = homedir();
	if (path === home || path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
	return path;
}

function findMarkdownFiles(dir: string, basePath = ""): string[] {
	if (!isDirectory(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;
		const fullPath = join(dir, entry.name);
		if (isDirectory(fullPath)) {
			results.push(...findMarkdownFiles(fullPath, relativePath));
		} else if (fileSize(fullPath) !== undefined && entry.name.endsWith(".md")) {
			results.push(relativePath);
		}
	}
	return results.sort();
}

export function collectContextFiles(cwd: string, agentDir: string): ListedFile[] {
	const files: ListedFile[] = [];
	const seen = new Set<string>();

	const addDir = (dir: string) => {
		for (const name of CONTEXT_CANDIDATES) {
			const absolutePath = join(dir, name);
			const bytes = fileSize(absolutePath);
			if (bytes === undefined || seen.has(absolutePath)) continue;
			seen.add(absolutePath);
			files.push({
				label: displayPath(absolutePath, cwd),
				kind: "context",
				bytes,
			});
			return;
		}
	};

	addDir(agentDir);
	let dir = cwd;
	while (true) {
		addDir(dir);
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return files;
}

export function collectRuleFiles(
	cwd: string,
	includeProject: boolean,
	dirs: { user?: string; project?: string } = {},
): ListedFile[] {
	const files: ListedFile[] = [];
	const seen = new Set<string>();

	const add = (dir: string, kind: ListedFile["kind"]) => {
		for (const relativePath of findMarkdownFiles(dir)) {
			const listingPath = join(dir, relativePath);
			const bytes = fileSize(listingPath);
			if (bytes === undefined) continue;
			const readPath = realPathOrSelf(listingPath);
			if (seen.has(readPath)) continue;
			seen.add(readPath);
			const parsed = parseRuleDocument(readRuleRaw(listingPath));
			files.push({
				label: displayPath(listingPath, cwd),
				kind,
				bytes,
				linked: isSymlink(listingPath) || readPath !== resolve(listingPath),
				path: listingPath,
				relativePath,
				always: parsed.always,
				paths: parsed.paths,
			});
		}
	};

	add(dirs.user ?? userRulesDir(), "user");
	if (includeProject) add(dirs.project ?? projectRulesDir(cwd), "project");
	return files;
}

export function collectFiles(cwd: string, includeProject: boolean, agentDir: string): ListedFile[] {
	return [...collectContextFiles(cwd, agentDir), ...collectRuleFiles(cwd, includeProject)];
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export function isAlwaysPattern(pattern: string): boolean {
	const value = pattern.trim();
	return value === "*" || value === "**" || value === "**/*" || value === "**/**";
}

function unquote(value: string): string {
	if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
		return value.slice(1, -1);
	}
	return value;
}

export function splitApplyTo(value: string): string[] {
	const parts: string[] = [];
	let current = "";
	let depth = 0;
	for (const char of value) {
		if (char === "{") depth += 1;
		else if (char === "}") depth = Math.max(0, depth - 1);
		if (char === "," && depth === 0) {
			if (current.trim()) parts.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

export function expandBraces(pattern: string): string[] {
	const match = /\{([^{}]+)\}/.exec(pattern);
	if (!match || match.index === undefined) return [pattern];
	const alternatives = match[1].split(",");
	const prefix = pattern.slice(0, match.index);
	const suffix = pattern.slice(match.index + match[0].length);
	return alternatives.flatMap((alt) => expandBraces(`${prefix}${alt}${suffix}`));
}

/**
 * `paths: ["src/**", package.json]` (inline YAML array, quoted or bare) or the same globs as a
 * comma-separated string. `applyTo:` is the older key for the same value and still read, so a rule
 * written before the rename keeps loading.
 */
export function parsePathList(raw: string): string[] {
	const value = raw.trim();
	if (!value) return [];
	const inner = value.startsWith("[") ? value.replace(/^\[/, "").replace(/\]\s*$/, "") : unquote(value);
	return splitApplyTo(inner)
		.map((part) => unquote(part.trim()))
		.filter((part) => part.length > 0);
}

export function parseRuleDocument(raw: string): { paths: string[]; always: boolean; body: string } {
	const match = raw.match(FRONTMATTER);
	if (!match) {
		return { paths: ["*"], always: true, body: raw.trimEnd() };
	}
	const frontmatter = match[1];
	const pathLine = frontmatter.match(/^paths:\s*(.*)$/m) ?? frontmatter.match(/^applyTo:\s*(.*)$/m);
	const body = raw.slice(match[0].length).trimEnd();
	if (!pathLine) return { paths: ["*"], always: true, body };
	const paths = parsePathList(pathLine[1] ?? "");
	// A `paths:`/`applyTo:` key with no glob is a broken rule: it never matches instead of
	// silently inlining into every session's system prompt.
	const always = paths.length > 0 && paths.every(isAlwaysPattern);
	return { paths, always, body };
}

function readRuleRaw(path: string | undefined): string {
	if (!path) return "";
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function readRuleBody(path: string | undefined): string {
	return parseRuleDocument(readRuleRaw(path)).body;
}

function formatRuleGroup(tag: string, files: ListedFile[]): string {
	if (files.length === 0) return "";
	const inner = files
		.map((file) => readRuleBody(file.path))
		.filter(Boolean)
		.join("\n\n");
	if (!inner) return "";
	return `<${tag}>\n${inner}\n</${tag}>`;
}

function formatRuleGroups(files: ListedFile[]): string {
	const userRules = files.filter((file) => file.kind === "user");
	const projectRules = files.filter((file) => file.kind === "project");
	if (userRules.length === 0 && projectRules.length === 0) return "";
	return [formatRuleGroup("user_rules", userRules), formatRuleGroup("project_rules", projectRules)]
		.filter(Boolean)
		.join("\n\n");
}

export function formatRulesPrompt(files: ListedFile[]): string {
	return formatRuleGroups(files.filter((file) => file.always !== false));
}

/**
 * Rules that go with a file a tool just touched, as an appendix to that tool's result. Text inside a tool
 * result has no visible sender, so it names the file each rule was read from and the model can check it.
 */
export function formatMatchedRules(files: ListedFile[]): string {
	const rules = files.map((file) => ({ label: file.label, body: readRuleBody(file.path) })).filter((rule) => rule.body);
	if (rules.length === 0) return "";
	return [
		"Standing rules for this file, attached by the harness from the rule files named below (follow them from now on):",
		...rules.map((rule) => `<rule path="${rule.label}">\n${rule.body}\n</rule>`),
	].join("\n");
}

export function globMatchesPath(relativePath: string, pattern: string): boolean {
	const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
	if (isAlwaysPattern(pattern)) return true;
	return expandBraces(pattern).some((glob) => {
		try {
			return matchesGlob(normalized, glob);
		} catch {
			return false;
		}
	});
}

export function matchDeferredRules(files: ListedFile[], toolPath: string, cwd: string): ListedFile[] {
	const absolute = toolPath.startsWith("/") ? toolPath : resolve(cwd, toolPath);
	const candidates = new Set(
		[toolPath.replace(/\\/g, "/").replace(/^\.\//, ""), displayPath(absolute, cwd).replace(/^\.\//, "")].filter(
			Boolean,
		),
	);
	return files.filter((file) => {
		if (file.always !== false) return false;
		const patterns = file.paths ?? [];
		return patterns.some((pattern) => [...candidates].some((candidate) => globMatchesPath(candidate, pattern)));
	});
}
