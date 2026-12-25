// The one file classifier behind dlint, the agent hooks and Ship: path → language, the tools that own it, and the
// roots those tools run from. Nothing else decides which tool touches which file.
//   web     js/ts/svelte/css → bun fmt + bun lint, from the package root (its eslint-suppressions.json, .gitignore)
//   rust    rs               → rustfmt (per file, skip_children, crate edition) + clippy per crate
//   python  py               → ruff format + ruff check
//   shell   sh/bash, or no extension with a sh/bash/dash shebang → shfmt + shellcheck
//   go      go               → gofmt + go vet per module
// JSON, toml, md and yaml are never planned: compact JSON keeps what agents read small.
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

export type Lang = "web" | "rust" | "python" | "shell" | "go";

export type FilePlan = {
	path: string;
	lang: Lang;
	/** Nearest package.json directory inside the repo, else the repo root: where bun lint and bun fmt run. */
	packageRoot: string;
	/** Rust only: the crate directory and its resolved edition. */
	crate?: { root: string; edition: string };
	/** Go only: the nearest go.mod directory. */
	goModule?: string;
};

export type Fs = {
	exists: (path: string) => boolean;
	readFile: (path: string) => string;
	/** First bytes of a file, for shebang detection. */
	head: (path: string) => string;
};

export const nodeFs: Fs = {
	exists: existsSync,
	readFile: (path) => readFileSync(path, "utf8"),
	head: (path) => {
		// 800 bytes always decode to at least the first 200 UTF-16 units (at most 3 bytes per unit, 1 per bad byte).
		let fd: number | undefined;
		try {
			fd = openSync(path, "r");
			const buf = Buffer.alloc(800);
			const n = readSync(fd, buf, 0, buf.length, 0);
			return buf.subarray(0, n).toString("utf8").slice(0, 200);
		} catch {
			return "";
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	},
};

/** The same answers as `fs`, each path asked once: planning walks the same parent directories for every file. */
function memoized(fs: Fs): Fs {
	const exists = new Map<string, boolean>();
	const files = new Map<string, string>();
	return {
		exists: (path) => {
			let known = exists.get(path);
			if (known === undefined) exists.set(path, (known = fs.exists(path)));
			return known;
		},
		readFile: (path) => {
			let text = files.get(path);
			if (text === undefined) files.set(path, (text = fs.readFile(path)));
			return text;
		},
		head: fs.head,
	};
}

const BY_EXTENSION: Record<string, Lang> = {
	".js": "web",
	".jsx": "web",
	".ts": "web",
	".tsx": "web",
	".mjs": "web",
	".cjs": "web",
	".mts": "web",
	".cts": "web",
	".svelte": "web",
	".css": "web",
	".rs": "rust",
	".py": "python",
	".sh": "shell",
	".bash": "shell",
	".go": "go",
};

/** Build output, dependencies and VCS internals: never formatted or linted. */
const IGNORED_DIR = new Set([
	"node_modules",
	"target",
	"dist",
	".git",
	"vendor",
	".svelte-kit",
	"build",
	".output",
	".wxt",
	"__pycache__",
	".venv",
]);

/** The design-system anchor: read-only in every project, never formatted, linted or baselined. */
const PROTECTED = `${sep}src${sep}lib${sep}components${sep}ui${sep}`;

const SHELL_SHEBANG = /^#!\s*(?:\/usr)?\/bin\/(?:env\s+)?(?:sh|bash|dash)\b/;

export function isIgnoredPath(path: string): boolean {
	return path.split(/[\\/]/).some((part) => IGNORED_DIR.has(part));
}

export function isProtectedPath(path: string): boolean {
	return path.includes(PROTECTED);
}

/** The language that owns `path`, or undefined when no tool does. */
export function classify(path: string, fs: Fs = nodeFs): Lang | undefined {
	const ext = extname(path).toLowerCase();
	if (ext in BY_EXTENSION) return BY_EXTENSION[ext];
	if (ext === "" && SHELL_SHEBANG.test(fs.head(path))) return "shell";
	return undefined;
}

export function hasPackageTable(toml: string): boolean {
	return /^\[package\]\s*$/m.test(toml);
}

/** A project-template manifest (`name = "{{CARGO_PACKAGE_NAME}}"`) that cargo cannot parse until generated. */
export function hasTemplatePlaceholder(toml: string): boolean {
	return /\{\{[A-Z0-9_]+\}\}/.test(toml);
}

/** `[section]` body of a TOML text, up to the next table header. */
function tableBody(toml: string, name: string): string | undefined {
	const header = new RegExp(`^\\[${name.replace(".", "\\.")}\\]\\s*$`, "m");
	const match = header.exec(toml);
	if (!match) return undefined;
	const rest = toml.slice(match.index + match[0].length);
	const next = /^\[/m.exec(rest);
	return next ? rest.slice(0, next.index) : rest;
}

function editionIn(body: string | undefined): string | "workspace" | undefined {
	if (body === undefined) return undefined;
	if (/^\s*edition\s*(?:\.workspace\s*=\s*true|=\s*\{\s*workspace\s*=\s*true\s*\})/m.test(body)) return "workspace";
	return /^\s*edition\s*=\s*"(\d{4})"/m.exec(body)?.[1];
}

/** The edition rustfmt must use: the crate's own, else the workspace's `[workspace.package]`, else cargo's 2015. */
export function resolveEdition(crateRoot: string, fs: Fs = nodeFs): string {
	const own = editionIn(tableBody(fs.readFile(join(crateRoot, "Cargo.toml")), "package"));
	if (own !== "workspace") return own ?? "2015";
	for (let dir = dirname(crateRoot); ; dir = dirname(dir)) {
		const manifest = join(dir, "Cargo.toml");
		if (fs.exists(manifest)) {
			const toml = fs.readFile(manifest);
			if (tableBody(toml, "workspace") !== undefined) {
				const shared = editionIn(tableBody(toml, "workspace.package"));
				return shared && shared !== "workspace" ? shared : "2015";
			}
		}
		if (dirname(dir) === dir) return "2015";
	}
}

/** The crate that owns a Rust file, or undefined when it has none or sits in a template crate. */
export function findCrate(path: string, fs: Fs = nodeFs): { root: string; edition: string } | undefined {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		const manifest = join(dir, "Cargo.toml");
		if (fs.exists(manifest)) {
			const toml = fs.readFile(manifest);
			if (hasPackageTable(toml)) {
				return hasTemplatePlaceholder(toml) ? undefined : { root: dir, edition: resolveEdition(dir, fs) };
			}
		}
		if (dirname(dir) === dir) return undefined;
	}
}

/** Nearest directory holding `marker` between the file and `repoRoot` (inclusive), else `fallback`. */
function nearest<T>(path: string, repoRoot: string, marker: string, fs: Fs, fallback: T): string | T {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		if (fs.exists(join(dir, marker))) return dir;
		if (dir === repoRoot || dirname(dir) === dir) return fallback;
	}
}

export type Planned = { files: FilePlan[]; skipped: { path: string; reason: string }[] };

/**
 * Plan every path under `repoRoot`: deduplicated, existing, outside build trees, `components/ui` and git-ignored
 * paths (`isGitIgnored` receives absolute paths, so explicit arguments get the same filter as directory walks).
 */
export function planFiles(input: {
	repoRoot: string;
	paths: string[];
	fs?: Fs;
	isGitIgnored?: (paths: string[]) => Set<string>;
}): Planned {
	const fs = memoized(input.fs ?? nodeFs);
	const root = resolve(input.repoRoot);
	const candidates: string[] = [];
	const skipped: Planned["skipped"] = [];
	const seen = new Set<string>();
	for (const raw of input.paths) {
		if (raw.length === 0) continue;
		const path = resolve(root, raw);
		if (seen.has(path)) continue;
		seen.add(path);
		const rel = relative(root, path);
		if (rel === ".." || rel.startsWith(`..${sep}`)) skipped.push({ path, reason: "outside repo" });
		else if (isIgnoredPath(path)) skipped.push({ path, reason: "build or dependency tree" });
		else if (isProtectedPath(path)) skipped.push({ path, reason: "components/ui is read-only" });
		else if (!fs.exists(path)) skipped.push({ path, reason: "missing" });
		else candidates.push(path);
	}
	const ignored = input.isGitIgnored?.(candidates) ?? new Set<string>();
	const files: FilePlan[] = [];
	for (const path of candidates) {
		if (ignored.has(path)) {
			skipped.push({ path, reason: "git-ignored" });
			continue;
		}
		const lang = classify(path, fs);
		if (!lang) continue;
		const plan: FilePlan = { path, lang, packageRoot: nearest(path, root, "package.json", fs, root) };
		if (lang === "rust") {
			const crate = findCrate(path, fs);
			if (!crate) {
				skipped.push({ path, reason: "no crate or template crate" });
				continue;
			}
			plan.crate = crate;
		}
		if (lang === "go") plan.goModule = nearest(path, root, "go.mod", fs, undefined);
		files.push(plan);
	}
	return { files, skipped };
}

/** `git check-ignore` over absolute paths; a directory outside git ignores nothing. */
export function gitIgnored(repoRoot: string): (paths: string[]) => Set<string> {
	return (paths) => {
		if (paths.length === 0) return new Set();
		const result = Bun.spawnSync(["git", "check-ignore", "--stdin", "-z"], {
			cwd: repoRoot,
			stdin: new TextEncoder().encode(paths.join("\0")),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== 0 && result.exitCode !== 1) return new Set();
		return new Set(
			result.stdout
				.toString()
				.split("\0")
				.filter(Boolean)
				.map((path) => resolve(repoRoot, path)),
		);
	};
}

/** The git top level of `dir`, or `dir` itself outside git. */
export function repoRootOf(dir: string): string {
	const result = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	return result.exitCode === 0 ? result.stdout.toString().trim() : resolve(dir);
}

/** Group values by a key, keeping first-seen key order. */
export function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const k = key(item);
		const group = groups.get(k);
		if (group) group.push(item);
		else groups.set(k, [item]);
	}
	return groups;
}

if (import.meta.main) {
	// `bun plan.ts [files...]`: print the plan as JSON, for debugging and for callers in other languages.
	const repoRoot = repoRootOf(process.cwd());
	const planned = planFiles({ repoRoot, paths: process.argv.slice(2), isGitIgnored: gitIgnored(repoRoot) });
	console.log(JSON.stringify(planned));
}
