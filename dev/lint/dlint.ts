// dlint: format, lint and layout-check every language a project uses, from any directory of the repo, with the central
// configs in this directory. `plan.ts` decides which tool owns which file; this file only runs them.
//   dlint [paths]            check: format check + lint + layout (default path: .)
//   dlint --write [paths]    format + safe fixes, then check; prunes fixed baseline entries of the checked files
//   dlint --changed ...      the files changed against HEAD plus untracked ones, instead of paths (`lint:fix`)
//   dlint --format [paths]   format only: never changes what code means (Ship, worktree commits)
//   dlint --quiet ...        errors only (hooks)
//   dlint --baseline         re-record the whole repo: ESLint suppressions per package root, everything else in
//                            dlint-baseline.json (`baseline.ts`)
//   DLINT_SKIP=1             do nothing (says so on stderr)
//   DLINT_CACHE=0            no memo: run every tool (DLINT_PROFILE=1 prints each run's time and the memo's hits)
// Speed: every tool run goes to a process pool at once, and output is printed in plan order afterwards. In check
// mode a run whose inputs are all unchanged is replayed byte for byte from the memo (`memo.ts`, ~/.cache/dlint).
// Only new findings fail. ESLint keeps its own eslint-suppressions.json; format drift, ruff, shellcheck and layout
// findings are recorded per file in dlint-baseline.json, written on a repo's first check run unless
// DLINT_NO_AUTO_BASELINE=1. --write never records one: the files it is handed may hold new findings.
// Per file it stays within the hook budget: no crate- or module-wide tools here (clippy, go vet live in dgate).
// JSON is never formatted: compact JSON keeps what agents read small.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { BASELINE_FILE, compare, type Finding, pathOf, readBaseline, writeBaseline } from "./baseline.ts";
import { fileViolations, repoViolations } from "./layout.ts";
import { Memo } from "./memo.ts";
import { type FilePlan, gitIgnored, groupBy, isIgnoredPath, planFiles, repoRootOf } from "./plan.ts";

const DIR = import.meta.dir;
const SUPPRESSIONS = "eslint-suppressions.json";
const PY_LINE = "120";

type Mode = "check" | "write" | "format" | "baseline";
/** `ignore`: never checked. `strict`: checked but never baselined, so it must stay clean (template sources). */
type Config = { ignore?: string[]; strict?: string[] };

function usage(message: string): never {
	console.error(`dlint: ${message} (use --write, --format, --quiet, --baseline)`);
	process.exit(2);
}

const args = process.argv.slice(2);
let mode: Mode = "check";
let quiet = false;
let changed = false;
const paths: string[] = [];
for (const arg of args) {
	if (arg === "--write") mode = "write";
	else if (arg === "--format") mode = "format";
	else if (arg === "--baseline") mode = "baseline";
	else if (arg === "--quiet") quiet = true;
	else if (arg === "--changed") changed = true;
	else if (arg.startsWith("-")) usage(`unknown option ${arg}`);
	else paths.push(arg);
}
if (process.env.DLINT_SKIP === "1") {
	console.error("dlint: skipped (DLINT_SKIP=1)");
	process.exit(0);
}
if (changed && paths.length > 0) usage("--changed takes no paths");
if (paths.length === 0 && !changed) paths.push(".");
if (mode === "baseline" && (changed || paths.length > 1 || paths[0] !== ".")) {
	usage("--baseline records the whole repo; run it without paths");
}

const cwd = process.cwd();
const root = repoRootOf(cwd);
const inGit = existsSync(join(root, ".git"));
const config = readConfig(root);
let status = 0;
const notes: string[] = [];

function readConfig(dir: string): Config {
	const file = join(dir, "dlint.json");
	if (!existsSync(file)) return {};
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Config;
	} catch {
		console.error("dlint: dlint.json is not valid JSON; ignoring it");
		return {};
	}
}

/**
 * Paths git itself listed as tracked or as untracked-and-not-ignored: `git check-ignore` reports neither (it skips
 * tracked files), so asking it about them is wasted time.
 */
const listed = new Set<string>();

/** Tracked and untracked files under a directory minus .gitignore, or a plain walk outside git. */
function expand(dir: string): string[] {
	if (inGit) {
		const out = Bun.spawnSync(["git", "ls-files", "-z", "-co", "--exclude-standard", "--", dir], {
			cwd,
			stdout: "pipe",
		});
		const found = out.stdout
			.toString()
			.split("\0")
			.filter(Boolean)
			.map((p) => resolve(cwd, p));
		for (const path of found) listed.add(path);
		return found;
	}
	const found: string[] = [];
	const walk = (d: string) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const path = join(d, entry.name);
			if (isIgnoredPath(path)) continue;
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) found.push(path);
		}
	};
	walk(resolve(cwd, dir));
	return found;
}

const isDir = (p: string) => {
	try {
		return statSync(resolve(cwd, p)).isDirectory();
	} catch {
		return false;
	}
};

const ignoreGlobs = (config.ignore ?? []).map((pattern) => new Bun.Glob(pattern));
const strictGlobs = (config.strict ?? []).map((pattern) => new Bun.Glob(pattern));
const isStrict = (rel: string) => strictGlobs.some((g) => g.match(rel));
const notIgnored = (abs: string[]) => abs.filter((p) => !ignoreGlobs.some((g) => g.match(relative(root, p))));
const checkIgnore = inGit ? gitIgnored(root) : undefined;
const isGitIgnored = checkIgnore && ((abs: string[]) => checkIgnore(abs.filter((p) => !listed.has(p))));
const plan = (abs: string[]) => planFiles({ repoRoot: root, paths: abs, isGitIgnored }).files;

/** Files changed against HEAD (staged or not) and untracked ones, that still exist: what "fix as you touch" means. */
function changedFiles(): string[] {
	const git = (args: string[]) =>
		Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe" })
			.stdout.toString()
			.split("\0")
			.filter(Boolean);
	const hasHead = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", "HEAD"], { cwd: root }).exitCode === 0;
	// A path in the diff may be deleted from the index and back as an ignored file: only ls-files output is "listed".
	const fromIndex = hasHead ? [] : git(["ls-files", "-z"]);
	const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]);
	for (const p of [...fromIndex, ...untracked]) listed.add(join(root, p));
	const rels = [...(hasHead ? git(["diff", "-z", "--name-only", "HEAD"]) : fromIndex), ...untracked];
	return [...new Set(rels)].map((p) => join(root, p)).filter((p) => existsSync(p));
}

if (changed && !inGit) usage("--changed needs a git repo");
const wholeRepo = mode === "baseline" || paths.some((p) => isDir(p) && resolve(cwd, p) === root);
const configured = notIgnored(
	changed ? changedFiles() : paths.flatMap((p) => (isDir(p) ? expand(p) : [resolve(cwd, p)])),
);
const planned = plan(configured);

function resolveBin(name: string): string | undefined {
	const bin = name.includes(sep) ? name : Bun.which(name);
	if (bin && existsSync(bin)) return bin;
	const note = `dlint: ${name} is not installed; skipped (proto install ${name})`;
	if (!notes.includes(note)) notes.push(note);
	return undefined;
}

// Every tool run is a child process in a pool as wide as the machine; results are printed in plan order afterwards,
// so the output does not depend on which run finished first.
type Res = { code: number; stdout: string; stderr: string; signal?: boolean };
type Out = { code: number; text: string };

const SLOTS = Math.max(1, availableParallelism());
let active = 0;
const waiting: (() => void)[] = [];
async function inSlot<T>(fn: () => Promise<T>): Promise<T> {
	if (active < SLOTS) active++;
	else await new Promise<void>((wake) => waiting.push(wake));
	try {
		return await fn();
	} finally {
		const next = waiting.shift();
		if (next) next();
		else active--;
	}
}

const PROFILE = process.env.DLINT_PROFILE === "1";
function spawn(cmd: string[], dir: string, env?: Record<string, string>): Promise<Res> {
	return inSlot(async () => {
		const start = performance.now();
		const child = Bun.spawn(cmd, {
			cwd: dir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: env ? { ...process.env, ...env } : undefined,
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (PROFILE) {
			const name = cmd[0] === process.execPath ? `bun ${cmd[1]}` : cmd[0].split(sep).pop();
			const ms = (performance.now() - start).toFixed(0);
			console.error(`dlint-profile: ${ms}ms ${name} ${relative(root, dir) || "."} (${cmd.length} args)`);
		}
		return { code: code ?? 1, stdout, stderr, signal: child.signalCode !== null };
	});
}

/** Print a run's output the way an inherited stdout/stderr would have shown it. */
function show(res: Res | undefined): void {
	if (!res) return;
	if (res.stdout) process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.code !== 0) status = 1;
}

// The memo (memo.ts): key = argv + cwd + the environment tools read + dlint's own sources and central configs.
const memo = new Memo(root, inGit && process.env.DLINT_CACHE !== "0");
const TOOL_ENV =
	/^(?:NODE_|BUN_|ESLINT|TIMING$|DEBUG$|RUFF_|SHELLCHECK|PROTO_HOME$|PROTO_\w+_VERSION$|RUSTUP_|RUSTFMT|CARGO_|GO|CI$|NO_COLOR$|FORCE_COLOR$|LANG$|LC_|TZ$|HOME$|XDG_CONFIG_HOME$|EDITORCONFIG|PRETTIER)/;
const CENTRAL = [
	"dlint.ts",
	"memo.ts",
	"plan.ts",
	"trace.cjs",
	"eslint.config.js",
	"prettier.config.js",
	"prettierignore",
	"package.json",
	"bun.lock",
];
function centralDeps(): string[] {
	const deps = CENTRAL.map((f) => `r${join(DIR, f)}`);
	deps.push(`l${join(DIR, "node_modules")}`);
	const pkg = JSON.parse(readFileSync(join(DIR, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
	for (const name of Object.keys(pkg.dependencies ?? {}))
		deps.push(`r${join(DIR, "node_modules", name, "package.json")}`);
	return deps;
}
const base = memo.enabled
	? memo.key([
			"dlint",
			process.execPath,
			centralDeps().map((dep) => [dep, memo.sig(dep)]),
			Object.entries(process.env)
				.filter(([k]) => TOOL_ENV.test(k))
				.sort(([a], [b]) => (a < b ? -1 : 1)),
		])
	: "";

const PROTO = process.env.PROTO_HOME ?? join(homedir(), ".proto");
const RUSTUP = process.env.RUSTUP_HOME ?? join(homedir(), ".rustup");
const PROTO_TOOL: Record<string, string> = { gofmt: "go" };
/** Files proto reads, besides .prototools, to pick a tool's version. */
const VERSION_FILES: Record<string, string[]> = {
	go: ["go.mod", "go.work"],
};
function ancestors(dir: string): string[] {
	const out: string[] = [];
	for (let d = resolve(dir); ; d = dirname(d)) {
		out.push(d);
		if (dirname(d) === d) return out;
	}
}
/** What decides which binary a tool name runs from `dir`: the binary, plus proto's or rustup's version choice. */
function toolDeps(bin: string, dir: string): string[] {
	const deps = [`b${bin}`];
	if (dirname(bin) === join(PROTO, "shims")) {
		const tool = PROTO_TOOL[basename(bin)] ?? basename(bin);
		for (const d of ancestors(dir)) {
			for (const f of [".prototools", ...(VERSION_FILES[tool] ?? [])]) deps.push(`r${join(d, f)}`);
		}
		const tools = join(PROTO, "tools", tool);
		deps.push(`r${join(PROTO, ".prototools")}`, `l${tools}`, `r${join(tools, "manifest.json")}`);
	} else if (basename(realpathSync(bin)) === "rustup") {
		for (const d of ancestors(dir)) deps.push(`r${join(d, "rust-toolchain")}`, `r${join(d, "rust-toolchain.toml")}`);
		const chains = join(RUSTUP, "toolchains");
		deps.push(`r${join(RUSTUP, "settings.toml")}`, `l${chains}`);
		for (const chain of existsSync(chains) ? readdirSync(chains) : []) {
			deps.push(`b${join(chains, chain, "bin", basename(bin))}`);
		}
	}
	return deps;
}

/** Config files each native tool discovers from a file's directory upwards, plus user-level ones. */
const XDG = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
const CONFIGS: Record<string, { names: string[]; user: string[] }> = {
	rustfmt: { names: ["rustfmt.toml", ".rustfmt.toml"], user: [join(XDG, "rustfmt", "rustfmt.toml")] },
	ruff: {
		names: ["pyproject.toml", "ruff.toml", ".ruff.toml"],
		user: [join(XDG, "ruff", "pyproject.toml"), join(XDG, "ruff", "ruff.toml"), join(XDG, "ruff", ".ruff.toml")],
	},
	shfmt: { names: [".editorconfig"], user: [] },
	shellcheck: {
		names: [".shellcheckrc", "shellcheckrc"],
		user: [join(homedir(), ".shellcheckrc"), join(XDG, "shellcheckrc")],
	},
};
function configDeps(tool: string, dir: string, files: string[]): string[] {
	const config = CONFIGS[tool];
	if (!config) return [];
	const deps = config.user.map((f) => `r${f}`);
	for (const d of new Set(files.flatMap((f) => ancestors(dirname(resolve(dir, f)))))) {
		for (const name of config.names) deps.push(`r${join(d, name)}`);
		// ruff tells first-party imports from third-party ones by what sits next to the package (`src` setting).
		if (tool === "ruff" && (d === root || d.startsWith(root + sep))) deps.push(`l${d}`, `l${join(d, "src")}`);
	}
	return deps;
}

/**
 * A read-only list-mode run, replayed from the memo while its files, their configs and the tool binary are unchanged.
 * Undefined when the tool is not installed.
 */
async function check(cmd: string[], dir: string, files: string[], extra: string[] = []): Promise<Out | undefined> {
	const bin = resolveBin(cmd[0]);
	if (!bin) return undefined;
	const argv = [bin, ...cmd.slice(1)];
	const tool = basename(cmd[0]);
	const memoable = memo.enabled && !readsBeyondConfigs(tool, dir, files);
	const key = memoable ? memo.key([base, "check", argv, dir]) : "";
	const hit = memoable ? memo.get<Out>(key) : undefined;
	if (hit) return hit;
	const started = Date.now();
	const res = await spawn(argv, dir);
	const out = { code: res.code, text: `${res.stdout}${res.stderr}` };
	if (memoable && !res.signal) {
		const deps = [...files.map((f) => `r${resolve(dir, f)}`), ...configDeps(tool, dir, files), ...extra];
		memo.set(key, out, [...deps, ...toolDeps(bin, dir)], started);
	}
	return out;
}

/**
 * A config that pulls in files the deps do not name: shellcheck's external-sources (it then reads `source`d
 * scripts) or ruff's `extend` (another config). Such runs are not memoized.
 */
const BEYOND: Record<string, RegExp> = { shellcheck: /external-sources\s*=\s*true/, ruff: /^\s*extend\s*=/m };
function readsBeyondConfigs(tool: string, dir: string, files: string[]): boolean {
	const pattern = BEYOND[tool];
	if (!pattern) return false;
	return configDeps(tool, dir, files).some((dep) => {
		const path = dep.slice(1);
		return dep[0] === "r" && existsSync(path) && statSync(path).isFile() && pattern.test(readFileSync(path, "utf8"));
	});
}

/**
 * Paths a traced Node run touched that are not covered by the key (dlint's own tree, kernel files, the trace), or
 * undefined when the run did something the trace cannot follow, or left no trace at all.
 */
function traceDeps(file: string): string[] | undefined {
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	const skip = [`${DIR}${sep}`, "/proc/", "/sys/", "/dev/"];
	const deps = new Set<string>();
	for (const line of text.split("\n")) {
		if (line.length < 3) continue;
		if (line[0] === "x") return undefined;
		const path = line.slice(2);
		if (path === file || skip.some((s) => path.startsWith(s))) continue;
		deps.add(`${line[0]}${path}`);
	}
	return [...deps];
}

let traces = 0;
/** What `bun lint` adds on stderr around ESLint's own output; it holds a time, so a replay would differ from a run. */
const LINT_SUMMARY = /^(?:✓ No problems in|Linted|Fixed) \d+ .*\n?/gm;
async function spawnLint(args: string[], pkg: string, env?: Record<string, string>): Promise<Res> {
	const res = await spawn([...bunLint, ...args], pkg, env);
	// @shadcn/lint gives a project notice once per thread, and how many threads load it varies.
	const notices = new Set<string>();
	const once = (line: string) => !line.startsWith("[@shadcn/lint]") || (!notices.has(line) && !!notices.add(line));
	const stderr = res.stderr.replace(LINT_SUMMARY, "").split("\n").filter(once).join("\n");
	return { ...res, stderr };
}

/** A stylesheet that loads the project's own JavaScript into Tailwind: Bun imports it unseen by the trace. */
const LOCAL_PLUGIN = /@(?:plugin|config)\s+["'][./]/;
const loadsLocalPlugin = (deps: string[]) =>
	deps.some((dep) => {
		const path = dep.slice(1);
		return dep[0] === "r" && path.endsWith(".css") && existsSync(path) && LOCAL_PLUGIN.test(readFileSync(path, "utf8"));
	});

/**
 * `bun lint` in a package root; check mode is replayed from the memo while every path the run touched is unchanged.
 * The trace sees what the config and the JavaScript plugins read; what Bun reads natively is named here.
 */
async function lintIn(pkg: string, args: string[], files: string[]): Promise<Res | undefined> {
	if (mode !== "check" || !memo.enabled) return spawnLint(args, pkg);
	const key = memo.key([base, "lint", bunLint, args, pkg]);
	const hit = memo.get<Res>(key);
	if (hit) return hit;
	const trace = join(tmpdir(), `dlint-trace-${process.pid}-${traces++}`);
	const started = Date.now();
	const res = await spawnLint(args, pkg, { DLINT_TRACE: trace });
	const deps = traceDeps(trace);
	if (existsSync(trace)) unlinkSync(trace);
	if (!res.signal && deps && !loadsLocalPlugin(deps)) {
		const native = files.map((f) => `r${resolve(pkg, f)}`);
		native.push(`r${join(pkg, SUPPRESSIONS)}`, `b${process.execPath}`);
		for (const d of ancestors(pkg)) for (const f of ["package.json", "bunfig.toml"]) native.push(`r${join(d, f)}`);
		memo.set(key, res, new Set([...deps, ...native, ...moduleDirDeps(pkg)]), started);
	}
	return res;
}

/**
 * Packages are resolved with stats the trace cannot see; which package a name resolves to changes only when a
 * node_modules listing does (bun's isolated store names each version `.bun/<name>@<version>`).
 */
function moduleDirDeps(dir: string): string[] {
	const deps: string[] = [];
	for (const d of ancestors(dir)) {
		const modules = join(d, "node_modules");
		deps.push(`l${modules}`);
		if (!existsSync(modules)) continue;
		deps.push(`l${join(modules, ".bun")}`);
		for (const entry of readdirSync(modules)) if (entry.startsWith("@")) deps.push(`l${join(modules, entry)}`);
	}
	return deps;
}

const rel = (dir: string, files: FilePlan[]) => files.map((f) => relative(dir, f.path));

// Web: bun lint (ESLint's config, rules and suppressions) and bun fmt from each package root, where its
// eslint-suppressions.json and .gitignore live.
const bunLint = [
	process.execPath,
	"lint",
	// A project's own `lint` script (`dlint .`) would otherwise run in place of the linter.
	"--no-script",
	"--format",
	"stylish",
	// ESLint has no such inference, and it would read type files the memo does not know about.
	"--no-infer-globals",
	"--config",
	join(DIR, "eslint.config.js"),
	"--no-error-on-unmatched-pattern",
	"--no-warn-ignored",
];
function bunFmt(pkg: string, flag: string, targets: string[]): string[] {
	const ignore = ["--ignore-path", join(DIR, "prettierignore")];
	if (existsSync(join(pkg, ".gitignore"))) ignore.push("--ignore-path", ".gitignore");
	// --no-script: a project's own `fmt` script would otherwise run in place of the formatter.
	// --list-different prints its list at the default log level only.
	const log = flag === "--list-different" ? [] : ["--log-level", "warn"];
	return [
		process.execPath,
		"fmt",
		"--no-script",
		flag,
		...log,
		"--config",
		join(DIR, "prettier.config.js"),
		...ignore,
		"--no-error-on-unmatched-pattern",
		...targets,
	];
}
const rustfmt = (edition: string) => ["rustfmt", "--edition", edition, "--config", "skip_children=true"];
const crateGroups = (files: FilePlan[]) =>
	groupBy(
		files.filter((f) => f.crate),
		(f) => `${f.crate?.root}\0${f.crate?.edition}`,
	).values();

/**
 * Which of `files` a list-mode tool run flagged, with the lines that name each. A line names a file when, after a
 * `-->`, `at` or `[error]` lead, it is the path itself or the path followed by `:line`.
 */
function flagged(text: string, dir: string, files: string[]): Map<string, string[]> {
	const wanted = new Set(files.map((f) => resolve(root, f)));
	const hits = new Map<string, string[]>();
	for (const line of text.split("\n")) {
		const s = line.trim().replace(/^(?:-->|at|\[error\]|\[warn\])\s+/, "");
		if (!s) continue;
		const path = /^(.+?):\d+(?::\d+)?(?::|$)/.exec(s)?.[1] ?? s;
		const abs = resolve(dir, path);
		if (!wanted.has(abs)) continue;
		const key = relative(root, abs);
		hits.set(key, [...(hits.get(key) ?? []), line.trim()]);
	}
	return hits;
}

/** Baseline ids this run could not judge (tool missing or failed on its own); never pruned. */
const unverified = new Set<string>();

/** Turn one list-mode run into findings; a failure that names no file is the tool's own error and fails the run. */
function findingsOf(kind: string, tool: string, out: Out | undefined, dir: string, files: string[]): Finding[] {
	if (!out) {
		for (const file of files) unverified.add(`${kind}:${file}`);
		return [];
	}
	const hits = flagged(out.text, dir, files);
	if (out.code !== 0 && hits.size === 0) {
		console.log(`${tool}: failed (exit ${out.code})\n${out.text.trim()}`);
		status = 1;
		for (const file of files) unverified.add(`${kind}:${file}`);
	}
	return [...hits].map(([file, lines]) => {
		const detail = lines.filter((l) => resolve(dir, l) !== resolve(root, file) && !/: unformatted:/.test(l));
		const message =
			kind === "format"
				? `${tool}: ${file}: ${detail.length ? `cannot format: ${detail.join("; ")}` : "not formatted (dlint --write fixes it)"}`
				: lines.map((l) => `${tool}: ${l}`).join("\n");
		return { id: `${kind}:${file}`, message };
	});
}

type Checked = { kind: string; tool: string; dir: string; files: string[]; out: Promise<Out | undefined> };

/** Everything the baseline covers, read-only: format drift, ruff, shellcheck. ESLint is left to its own suppressions. */
function collect(files: FilePlan[]): Checked[] {
	const byLang = groupBy(files, (f) => f.lang);
	const runs: Checked[] = [];
	const add = (kind: string, tool: string, dir: string, files: string[], out: Promise<Out | undefined>) =>
		runs.push({ kind, tool, dir, files, out });
	const centralIgnore = `r${join(DIR, "prettierignore")}`;
	for (const [pkg, group] of groupBy(byLang.get("web") ?? [], (f) => f.packageRoot)) {
		const targets = rel(pkg, group);
		const extra = [centralIgnore, `r${join(pkg, ".gitignore")}`];
		const out = check(bunFmt(pkg, "--list-different", targets), pkg, targets, extra);
		add("format", "bun fmt", pkg, rel(root, group), out);
	}
	for (const group of crateGroups(byLang.get("rust") ?? [])) {
		const crate = group[0].crate!;
		const targets = rel(crate.root, group);
		const out = check([...rustfmt(crate.edition), "--check", "-l", ...targets], crate.root, targets);
		add("format", "rustfmt", crate.root, rel(root, group), out);
	}
	const py = rel(root, byLang.get("python") ?? []);
	if (py.length > 0) {
		const fmt = ["ruff", "format", "--check", "--output-format", "concise", "--line-length", PY_LINE, ...py];
		add("format", "ruff format", root, py, check(fmt, root, py));
		const lint = ["ruff", "check", "--output-format", "concise", "--line-length", PY_LINE, ...py];
		add("ruff", "ruff", root, py, check(lint, root, py));
	}
	const shell = rel(root, byLang.get("shell") ?? []);
	if (shell.length > 0) {
		add("format", "shfmt", root, shell, check(["shfmt", "-l", ...shell], root, shell));
		const lint = ["shellcheck", "-f", "gcc", "--severity", "warning", ...shell];
		add("shellcheck", "shellcheck", root, shell, check(lint, root, shell));
	}
	const go = rel(root, byLang.get("go") ?? []);
	if (go.length > 0) add("format", "gofmt", root, go, check(["gofmt", "-l", ...go], root, go));
	return runs;
}

/** The findings of `collect`'s runs, in plan order (tool failures print in that order too). */
async function findingsFrom(runs: Checked[]): Promise<Finding[]> {
	const outs = await Promise.all(runs.map((r) => r.out));
	return runs.flatMap((r, i) => findingsOf(r.kind, r.tool, outs[i], r.dir, r.files));
}

/** Format, plus ruff's safe fixes in --write. --format prints the tools' output (Ship reads the exit code). */
async function fixAll(files: FilePlan[]): Promise<void> {
	const fix = async (cmd: string[], dir: string) => {
		const bin = resolveBin(cmd[0]);
		return bin ? spawn([bin, ...cmd.slice(1)], dir) : undefined;
	};
	const byLang = groupBy(files, (f) => f.lang);
	const runs: Promise<Res | undefined>[] = [];
	for (const [pkg, group] of groupBy(byLang.get("web") ?? [], (f) => f.packageRoot)) {
		runs.push(fix(bunFmt(pkg, "--write", rel(pkg, group)), pkg));
	}
	for (const group of crateGroups(byLang.get("rust") ?? [])) {
		const crate = group[0].crate!;
		runs.push(fix([...rustfmt(crate.edition), ...rel(crate.root, group)], crate.root));
	}
	const py = rel(root, byLang.get("python") ?? []);
	if (py.length > 0) {
		// Fixes first, then format: a removed import can leave a blank line behind.
		runs.push(
			(async () => {
				if (mode === "write") await fix(["ruff", "check", "--fix", "--quiet", "--line-length", PY_LINE, ...py], root);
				return fix(["ruff", "format", "--line-length", PY_LINE, ...py], root);
			})(),
		);
	}
	const shell = rel(root, byLang.get("shell") ?? []);
	if (shell.length > 0) runs.push(fix(["shfmt", "-w", ...shell], root));
	const go = rel(root, byLang.get("go") ?? []);
	if (go.length > 0) runs.push(fix(["gofmt", "-w", ...go], root));
	const results = await Promise.all(runs);
	if (mode === "format") for (const res of results) show(res);
	memo.forget();
}

/** ESLint per package root, all at once; --write fixes and prunes suppressions that no longer match. */
async function lintWeb(files: FilePlan[]): Promise<() => void> {
	const groups = [
		...groupBy(
			files.filter((f) => f.lang === "web"),
			(f) => f.packageRoot,
		),
	];
	const flags = [...(process.stdout.isTTY ? ["--color"] : []), ...(quiet ? ["--quiet"] : [])];
	// A suppression a fix elsewhere made stale is --write's to prune, not a reason to fail a check.
	if (mode === "check") flags.push("--pass-on-unpruned-suppressions");
	const results = await Promise.all(
		groups.map(([pkg, group]) => {
			const extra =
				mode === "write" ? ["--fix", ...(existsSync(join(pkg, SUPPRESSIONS)) ? ["--prune-suppressions"] : [])] : [];
			const targets = rel(pkg, group);
			return lintIn(pkg, [...flags, ...extra, ...targets], targets);
		}),
	);
	for (const [pkg] of groups) compactSuppressions(join(pkg, SUPPRESSIONS));
	if (mode === "write") memo.forget();
	// The caller prints when the run's other output is due, as the sequential dlint did.
	return () => results.forEach(show);
}

/** Suppress every current ESLint error of a package: a fresh record, and no file for a clean package. */
async function suppressAll(pkg: string, files: FilePlan[]): Promise<void> {
	const file = join(pkg, SUPPRESSIONS);
	if (existsSync(file)) unlinkSync(file);
	await spawnLint(["--quiet", "--suppress-all", ...rel(pkg, files)], pkg);
	if (existsSync(file) && Object.keys(JSON.parse(readFileSync(file, "utf8"))).length === 0) unlinkSync(file);
	compactSuppressions(file);
}

/** The whole repo's findings into dlint-baseline.json; ESLint suppressions for every package (`all`) or the new ones. */
async function recordBaseline(all: boolean): Promise<Set<string>> {
	const allAbs = notIgnored(expand(root));
	const files = plan(allAbs);
	const packages = [
		...groupBy(
			files.filter((f) => f.lang === "web"),
			(f) => f.packageRoot,
		),
	].filter(([pkg]) => !isStrict(relative(root, pkg)) && (all || !existsSync(join(pkg, SUPPRESSIONS))));
	const checks = collect(files);
	await Promise.all(packages.map(([pkg, group]) => suppressAll(pkg, group)));
	memo.forget();
	const found = [
		...(await findingsFrom(checks)),
		...repoViolations(
			root,
			allAbs.map((p) => relative(root, p)),
		),
	];
	const ids = found.map((f) => f.id).filter((id) => !isStrict(pathOf(id)));
	writeBaseline(root, ids);
	notes.push(`dlint: recorded ${ids.length} known findings in ${BASELINE_FILE}; only new ones fail from now on`);
	return new Set(ids);
}

function compactSuppressions(file: string): void {
	if (!existsSync(file)) return;
	const text = readFileSync(file, "utf8");
	const compact = JSON.stringify(JSON.parse(text));
	if (text.trim() !== compact) writeFileSync(file, `${compact}\n`);
}

if (mode === "baseline") {
	if (!inGit) usage("--baseline needs a git repo");
	await recordBaseline(true);
} else if (mode === "format") {
	await fixAll(planned);
} else {
	let known = inGit ? readBaseline(root) : undefined;
	const hadBaseline = known !== undefined;
	if (!known && inGit && mode === "check" && process.env.DLINT_NO_AUTO_BASELINE !== "1")
		known = await recordBaseline(false);
	else if (!known && inGit && mode === "write" && !quiet) {
		notes.push(
			`dlint: no ${BASELINE_FILE} yet; run \`dlint .\` (or \`dlint --baseline\`) on a clean tree to record one`,
		);
	}
	known ??= new Set();
	// --write: ESLint fixes, then format (a lint fix can leave layout behind), then the same check as check mode.
	// A check reads only, so its ESLint and its list-mode runs go together.
	const checks = mode === "check" ? collect(planned) : undefined;
	const printLint = await lintWeb(planned);
	if (mode === "write") await fixAll(planned);
	// A file deleted from the work tree but not yet from the index is still listed by git; it has nothing to check.
	const rels = configured.filter((p) => existsSync(p)).map((p) => relative(root, p));
	const runs = checks ?? collect(planned);
	await Promise.all(runs.map((r) => r.out));
	printLint();
	const fromRuns = await findingsFrom(runs);
	const findings = [...fromRuns, ...(wholeRepo ? repoViolations(root, rels) : fileViolations(rels))];
	const result = compare({
		known,
		findings,
		unverified,
		checked: new Set(rels),
		wholeRepo,
		prune: mode === "write" && hadBaseline,
	});
	if (result.kept) writeBaseline(root, result.kept);
	for (const f of result.failures) console.log(f.message);
	if (result.failures.length > 0) status = 1;
	const old = findings.length - result.failures.length;
	if (old > 0 && !quiet)
		notes.push(`dlint: ${old} known findings left (${BASELINE_FILE}); fix them as you touch those files`);
}

memo.save();
if (PROFILE) console.error(`dlint-profile: memo ${memo.hits} hits, ${memo.misses} misses`);
for (const note of notes) console.error(note);
process.exit(status);
