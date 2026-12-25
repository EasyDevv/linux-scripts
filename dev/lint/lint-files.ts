#!/usr/bin/env bun
// The shared lint runner behind pi's `auto-lint` extension (Claude Code's `claude-hook.ts` is archived): one
// `dlint --write --quiet <files>` for the touched files (dlint finds each file's tool and root through `plan.ts`), plus
// the crate- and module-wide checks that do not fit dlint's per-file budget: `cargo clippy` per crate, `go vet` per
// Go module. Run them and report what remains.
//   lint-files.ts [--scan] [--json] [--cwd dir] [files...]
//     files    touched files inside cwd's repository
//     --scan   with no touched files, check the whole cwd instead, inside a git repo only (never writes: no fixes,
//              no first-run baseline)
//     --json   print `{ notes, results, diagnostics }` for callers that render their own summary; otherwise print the
//              diagnostics
//   exit 0 clean, 1 diagnostics remain
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { classify, findCrate, type Fs, isIgnoredPath, nodeFs, planFiles, repoRootOf } from "./plan.ts";

export const LINT_DIR = import.meta.dir;
export const DLINT_TIMEOUT_MS = 120_000;
export const CLIPPY_TIMEOUT_MS = 180_000;
export const GO_VET_TIMEOUT_MS = 120_000;
export const MAX_DLINT_FILES = 200;

export type LintJob = {
	name: "dlint" | "clippy" | "go-vet";
	command: string;
	args: string[];
	cwd: string;
	timeout: number;
};

export type LintPlan = { jobs: LintJob[]; notes: string[] };

/** One finished job; `output` is stdout and stderr joined and trimmed. */
export type LintResult = { name: LintJob["name"]; cwd: string; code: number; killed: boolean; output: string };

type Exists = (path: string) => boolean;
type ReadFile = (path: string) => string;
const readUtf8: ReadFile = (path) => readFileSync(path, "utf8");

export { hasPackageTable, hasTemplatePlaceholder, isIgnoredPath } from "./plan.ts";

/** Files dlint owns in some language. */
export function isCodeSource(filePath: string): boolean {
	const lang = classify(filePath, { ...nodeFs, head: () => "" });
	return lang !== undefined && lang !== "rust";
}

export function isRustSource(filePath: string): boolean {
	return classify(filePath, { ...nodeFs, head: () => "" }) === "rust";
}

/** The crate to clippy for `filePath`, or undefined when it has none or sits in a template crate. */
export function findCargoPackageDir(
	filePath: string,
	exists: Exists = existsSync,
	readFile: ReadFile = readUtf8,
): string | undefined {
	return findCrate(filePath, { exists, readFile, head: () => "" })?.root;
}

export function readClippyArgs(lintDir: string, readFile: ReadFile = readUtf8, exists: Exists = existsSync): string[] {
	const file = join(lintDir, "clippy-args.json");
	if (!exists(file)) return [];
	try {
		const parsed: unknown = JSON.parse(readFile(file));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

/**
 * Touched files inside cwd's repository get one `dlint --write --quiet`, run from the repository root; dlint groups
 * them by package root itself. A project scan (no touched files) only checks: a write over the whole tree would
 * mass-rewrite it.
 */
export function planLint(input: {
	cwd: string;
	paths: string[];
	lintDir?: string;
	scanProject?: boolean;
	exists?: Exists;
	readFile?: ReadFile;
	repoRoot?: string;
}): LintPlan {
	const lintDir = input.lintDir ?? LINT_DIR;
	const exists = input.exists ?? existsSync;
	const readFile = input.readFile ?? readUtf8;
	const fs: Fs = { exists, readFile, head: (path) => (exists(path) ? readFile(path).slice(0, 200) : "") };
	const root = input.repoRoot ?? repoRootOf(input.cwd);
	const notes: string[] = [];
	const jobs: LintJob[] = [];
	const dlint = join(lintDir, "dlint");

	const inside = input.paths.filter((raw) => {
		const rel = relative(root, resolve(input.cwd, raw));
		return raw.length > 0 && rel !== ".." && !rel.startsWith("../") && !isIgnoredPath(resolve(input.cwd, raw));
	});
	let files = planFiles({ repoRoot: root, paths: inside.map((p) => resolve(input.cwd, p)), fs }).files;
	if (files.length > MAX_DLINT_FILES) {
		files = files.slice(0, MAX_DLINT_FILES);
		notes.push(`dlint: truncated to ${MAX_DLINT_FILES} files`);
	}
	// Outside git a scan would walk the whole directory (say, $HOME) until the timeout.
	const scan = files.length === 0 && input.scanProject === true && exists(join(root, ".git"));
	if (files.length > 0 || scan) {
		if (!exists(dlint)) notes.push("dlint: missing lint/dlint");
		else if (scan) {
			const args = ["DLINT_NO_AUTO_BASELINE=1", dlint, "--quiet", "."];
			jobs.push({ name: "dlint", command: "env", args, cwd: input.cwd, timeout: DLINT_TIMEOUT_MS });
		} else {
			jobs.push({
				name: "dlint",
				command: dlint,
				args: ["--write", "--quiet", ...files.map((f) => relative(root, f.path))],
				cwd: root,
				timeout: DLINT_TIMEOUT_MS,
			});
		}
	}

	const clippyDirs = new Set(files.flatMap((f) => (f.crate ? [f.crate.root] : [])));
	if (clippyDirs.size === 0 && scan && exists(join(input.cwd, "Cargo.toml"))) clippyDirs.add(input.cwd);
	const clippyArgs = readClippyArgs(lintDir, readFile, exists);
	for (const dir of clippyDirs) {
		const args = [`CLIPPY_CONF_DIR=${lintDir}`, "cargo", "clippy"];
		if (clippyArgs.length > 0) args.push("--", ...clippyArgs);
		jobs.push({ name: "clippy", command: "env", args, cwd: dir, timeout: CLIPPY_TIMEOUT_MS });
	}
	for (const dir of new Set(files.flatMap((f) => (f.goModule ? [f.goModule] : [])))) {
		jobs.push({ name: "go-vet", command: "go", args: ["vet", "./..."], cwd: dir, timeout: GO_VET_TIMEOUT_MS });
	}

	return { jobs, notes };
}

export function clippyHasFindings(output: string): boolean {
	return /\b(?:warning|error|help):/.test(output);
}

/** Whether a finished job left something to fix: dlint by exit code, clippy also by its warnings. */
export function hasFindings(result: LintResult): boolean {
	if (result.killed) return false;
	return result.code !== 0 || (result.name === "clippy" && clippyHasFindings(result.output));
}

/** GNU timeout's exit code when it had to stop the command. */
const TIMED_OUT = new Set([124, 137]);

/**
 * Each job runs under GNU `timeout`, which signals the job's whole process group: a plain spawn timeout would kill
 * only dlint and leave its formatters writing files. `-k 5` follows up with SIGKILL.
 */
export function runJobs(plan: LintPlan): LintResult[] {
	return plan.jobs.map((job) => {
		const secs = String(Math.ceil(job.timeout / 1000));
		const result = Bun.spawnSync(["timeout", "-k", "5", secs, job.command, ...job.args], {
			cwd: job.cwd,
			stdout: "pipe",
			stderr: "pipe",
			timeout: job.timeout + 15_000,
		});
		const output = [result.stdout.toString(), result.stderr.toString()].filter(Boolean).join("\n").trim();
		const killed = result.exitCode === null || TIMED_OUT.has(result.exitCode);
		return { name: job.name, cwd: job.cwd, code: result.exitCode ?? 1, killed, output };
	});
}

/** The message every harness hands the model when lint findings remain (pi auto-lint, agy Stop hook). */
export const REMAINING_FOLLOW_UP_HEADER =
	"auto-lint remaining: dlint --write (bun fmt/bun lint) left diagnostics. Fix the ones you introduced in the listed files; baselined legacy findings of the same rule in a file can be listed with them. Do not spawn subagents. Do not start unrelated work.";

export function remainingFollowUp(diagnostics: string): string {
	return [REMAINING_FOLLOW_UP_HEADER, diagnostics].join("\n\n");
}

/** The full output of every job with findings; timeouts are left to the caller's summary. */
export function remainingDiagnostics(results: LintResult[]): string {
	return results
		.filter(hasFindings)
		.map((result) => (result.output.length > 0 ? result.output : `${result.name}: exit ${result.code}`))
		.join("\n\n");
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	let cwd = process.cwd();
	let scanProject = false;
	let json = false;
	const paths: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--scan") scanProject = true;
		else if (arg === "--json") json = true;
		else if (arg === "--cwd" && args[i + 1] !== undefined) cwd = resolve(args[++i]);
		else if (arg.startsWith("-")) {
			console.error(`lint-files: unknown option ${arg} (use --scan, --json, --cwd dir)`);
			process.exit(2);
		} else paths.push(arg);
	}
	const plan = planLint({ cwd, paths, scanProject });
	const results = runJobs(plan);
	const diagnostics = remainingDiagnostics(results);
	if (json) {
		const reported = results.map((result) => ({ ...result, findings: hasFindings(result) }));
		console.log(JSON.stringify({ notes: plan.notes, results: reported, diagnostics }));
	} else if (diagnostics.length > 0) console.log(diagnostics);
	process.exit(diagnostics.length > 0 ? 1 : 0);
}
