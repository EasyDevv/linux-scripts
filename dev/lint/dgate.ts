// dgate: the slow, whole-repo gate behind every project's `check:all`. It knows no stack: it runs dlint over the repo,
// the crate- and module-wide checks dlint leaves out of its per-file budget, then the project's own scripts.
//   1. dlint .                     format check, lint, layout (whole repo)
//   2. cargo clippy                every Cargo workspace root and standalone crate (template crates skipped)
//   3. go vet ./...                every go.mod
//   4. check, build, test          the root package.json scripts that exist, in that order;
//                                  without a package.json, the `gate` commands of dlint.json
// Stops at the first failing step; every step that did not run is listed, so nothing is skipped silently.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readClippyArgs } from "./lint-files.ts";
import { hasPackageTable, hasTemplatePlaceholder, repoRootOf } from "./plan.ts";

const DIR = import.meta.dir;

type Step = { name: string; cmd: string[]; cwd: string; env?: Record<string, string> };

/** Cargo roots: workspace roots and crates no tracked workspace above them owns. */
export function cargoRoots(manifests: string[], readToml: (path: string) => string): string[] {
	const workspaces = manifests.filter((m) => /^\[workspace\]\s*$/m.test(readToml(m))).map(dirname);
	const owned = (dir: string) => workspaces.some((w) => w !== dir && (w === "." || dir.startsWith(`${w}/`)));
	return manifests
		.filter((m) => {
			const toml = readToml(m);
			if (hasTemplatePlaceholder(toml)) return false;
			const isWorkspace = /^\[workspace\]\s*$/m.test(toml);
			return isWorkspace || (hasPackageTable(toml) && !owned(dirname(m)));
		})
		.map(dirname);
}

function main(): number {
	const root = repoRootOf(process.cwd());
	const tracked = Bun.spawnSync(["git", "ls-files", "-z", "-co", "--exclude-standard"], { cwd: root, stdout: "pipe" })
		.stdout.toString()
		.split("\0")
		.filter(Boolean);
	const read = (path: string) => readFileSync(join(root, path), "utf8");

	const steps: Step[] = [{ name: "dlint .", cmd: [join(DIR, "dlint"), "."], cwd: root }];
	const skipped: string[] = [];

	const manifests = tracked.filter((p) => p === "Cargo.toml" || p.endsWith("/Cargo.toml"));
	const clippyArgs = readClippyArgs(DIR);
	for (const dir of cargoRoots(manifests, read)) {
		const workspace = /^\[workspace\]\s*$/m.test(read(join(dir, "Cargo.toml")));
		steps.push({
			name: `cargo clippy (${dir})`,
			cmd: [
				"cargo",
				"clippy",
				...(workspace ? ["--workspace"] : []),
				"--all-targets",
				...(clippyArgs.length ? ["--", ...clippyArgs] : []),
			],
			cwd: join(root, dir),
			env: { CLIPPY_CONF_DIR: DIR },
		});
	}
	for (const mod of tracked.filter((p) => p === "go.mod" || p.endsWith("/go.mod")).map(dirname)) {
		steps.push({ name: `go vet (${mod})`, cmd: ["go", "vet", "./..."], cwd: join(root, mod) });
	}

	const pkgFile = join(root, "package.json");
	if (existsSync(pkgFile)) {
		const scripts: Record<string, string> = JSON.parse(readFileSync(pkgFile, "utf8")).scripts ?? {};
		for (const name of ["check", "build", "test"]) {
			if (name in scripts) steps.push({ name: `bun run ${name}`, cmd: ["bun", "run", name], cwd: root });
			else skipped.push(`${name} (no "${name}" script)`);
		}
	} else {
		let gate: string[] = [];
		try {
			gate = JSON.parse(readFileSync(join(root, "dlint.json"), "utf8")).gate ?? [];
		} catch {
			// No dlint.json, or not valid JSON: no gate commands.
		}
		if (gate.length === 0) skipped.push('project checks (no package.json, no "gate" in dlint.json)');
		for (const command of gate) steps.push({ name: command, cmd: ["sh", "-c", command], cwd: root });
	}

	let failed: string | undefined;
	for (const [i, step] of steps.entries()) {
		if (failed) {
			skipped.push(`${step.name} (not run: ${failed} failed)`);
			continue;
		}
		const started = performance.now();
		console.error(`dgate: ${step.name} — ${relative(root, step.cwd) || "."}`);
		const r = Bun.spawnSync(step.cmd, {
			cwd: step.cwd,
			env: { ...process.env, ...step.env },
			stdout: "inherit",
			stderr: "inherit",
		});
		const secs = ((performance.now() - started) / 1000).toFixed(1);
		if (r.exitCode !== 0) {
			failed = step.name;
			console.error(`dgate: ${step.name} FAILED (${secs}s, step ${i + 1}/${steps.length})`);
		} else console.error(`dgate: ${step.name} ok (${secs}s)`);
	}
	for (const s of skipped) console.error(`dgate: skipped ${s}`);
	console.error(failed ? `dgate: FAILED at ${failed}` : "dgate: ok");
	return failed ? 1 : 0;
}

if (import.meta.main) process.exit(main());
