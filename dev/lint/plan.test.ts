import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
	classify,
	findCrate,
	gitIgnored,
	groupBy,
	hasPackageTable,
	isIgnoredPath,
	isProtectedPath,
	planFiles,
	resolveEdition,
} from "./plan.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "dlint-plan-"));
	dirs.push(root);
	for (const [path, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), body);
	}
	return root;
}

const rel = (root: string, path: string) => path.slice(root.length + 1);

test("ignored and protected paths", () => {
	expect(isIgnoredPath("/p/node_modules/a.ts")).toBe(true);
	expect(isIgnoredPath("/p/target/debug/lib.rs")).toBe(true);
	expect(isIgnoredPath("/p/.venv/lib/x.py")).toBe(true);
	expect(isIgnoredPath("/p/src/lib.rs")).toBe(false);
	expect(isProtectedPath("/p/apps/client/src/lib/components/ui/button/button.svelte")).toBe(true);
	expect(isProtectedPath("/p/src/lib/components/app-sidebar.svelte")).toBe(false);
});

test("classify by extension, shebang for extensionless scripts, nothing for json/toml/md", () => {
	const root = repo({
		"bin/deploy": "#!/usr/bin/env bash\necho hi\n",
		"bin/posix": "#!/bin/sh\necho hi\n",
		"bin/fishy": "#!/usr/bin/env fish\necho hi\n",
		"bin/tool": "\x7fELF",
	});
	expect(classify("/p/a.ts")).toBe("web");
	expect(classify("/p/Page.svelte")).toBe("web");
	expect(classify("/p/layout.css")).toBe("web");
	expect(classify("/p/lib.rs")).toBe("rust");
	expect(classify("/p/x.py")).toBe("python");
	expect(classify("/p/run.sh")).toBe("shell");
	expect(classify("/p/main.go")).toBe("go");
	for (const file of ["/p/data.json", "/p/Cargo.toml", "/p/README.md", "/p/ci.yml"])
		expect(classify(file)).toBe(undefined);
	expect(classify(join(root, "bin/deploy"))).toBe("shell");
	expect(classify(join(root, "bin/posix"))).toBe("shell");
	expect(classify(join(root, "bin/fishy"))).toBe(undefined);
	expect(classify(join(root, "bin/tool"))).toBe(undefined);
});

test("crate lookup stops at [package], skips template crates, resolves the edition", () => {
	const root = repo({
		"Cargo.toml": '[workspace]\nmembers = ["apps/*"]\n\n[workspace.package]\nedition = "2024"\n',
		"apps/server/Cargo.toml": '[package]\nname = "server"\nedition.workspace = true\n',
		"apps/server/src/lib.rs": "",
		"apps/inline/Cargo.toml": '[package]\nname = "inline"\nedition = { workspace = true }\n',
		"apps/inline/src/lib.rs": "",
		"apps/own/Cargo.toml": '[package]\nname = "own"\nedition = "2021"\n\n[dependencies]\nedition = "9999"\n',
		"apps/own/src/lib.rs": "",
		"apps/bare/Cargo.toml": '[package]\nname = "bare"\n',
		"apps/bare/src/lib.rs": "",
		"projects/stack/apps/server/Cargo.toml": '[package]\nname = "{{CARGO_PACKAGE_NAME}}"\n',
		"projects/stack/apps/server/src/lib.rs": "",
	});
	expect(hasPackageTable("[workspace.package]\n")).toBe(false);
	expect(findCrate(join(root, "apps/server/src/lib.rs"))).toEqual({ root: join(root, "apps/server"), edition: "2024" });
	expect(resolveEdition(join(root, "apps/inline"))).toBe("2024");
	expect(resolveEdition(join(root, "apps/own"))).toBe("2021");
	expect(resolveEdition(join(root, "apps/bare"))).toBe("2015");
	expect(findCrate(join(root, "projects/stack/apps/server/src/lib.rs"))).toBe(undefined);
	expect(findCrate(join(root, "Cargo.toml"))).toBe(undefined);
});

test("planFiles: package root per file, go module, skips with reasons", () => {
	const root = repo({
		"package.json": "{}",
		"apps/client/package.json": "{}",
		"apps/client/src/app.ts": "export {}\n",
		"apps/client/src/lib/components/ui/button.svelte": "<b/>\n",
		".product/data/cores.ts": "export {}\n",
		"scripts/run.py": "print(1)\n",
		"tools/go.mod": "module x\n",
		"tools/cmd/main.go": "package main\n",
		"data.json": "{}\n",
		"node_modules/x/index.js": "",
	});
	const outside = join(root, "..", "elsewhere.ts");
	const planned = planFiles({
		repoRoot: root,
		paths: [
			"apps/client/src/app.ts",
			"apps/client/src/app.ts",
			".product/data/cores.ts",
			"scripts/run.py",
			"tools/cmd/main.go",
			"data.json",
			"apps/client/src/lib/components/ui/button.svelte",
			"node_modules/x/index.js",
			"gone.ts",
			outside,
		],
	});
	expect(planned.files.map((f) => [rel(root, f.path), f.lang, rel(root, `${f.packageRoot}/x`)])).toEqual([
		["apps/client/src/app.ts", "web", "apps/client/x"],
		[".product/data/cores.ts", "web", "x"],
		["scripts/run.py", "python", "x"],
		["tools/cmd/main.go", "go", "x"],
	]);
	expect(planned.files[3].goModule).toBe(join(root, "tools"));
	expect(Object.fromEntries(planned.skipped.map((s) => [s.path.split("/").pop(), s.reason]))).toEqual({
		"button.svelte": "components/ui is read-only",
		"index.js": "build or dependency tree",
		"gone.ts": "missing",
		"elsewhere.ts": "outside repo",
	});
});

test("planFiles filters explicit paths through git check-ignore", () => {
	const root = repo({ ".gitignore": "generated/\n", "generated/out.ts": "x\n", "src/a.ts": "x\n" });
	Bun.spawnSync(["git", "init", "-q"], { cwd: root });
	const planned = planFiles({
		repoRoot: root,
		paths: ["generated/out.ts", "src/a.ts"],
		isGitIgnored: gitIgnored(root),
	});
	expect(planned.files.map((f) => rel(root, f.path))).toEqual(["src/a.ts"]);
	expect(planned.skipped).toEqual([{ path: join(root, "generated/out.ts"), reason: "git-ignored" }]);
});

test("gitIgnored outside a repository ignores nothing", () => {
	const root = repo({ "a.ts": "x\n" });
	expect(gitIgnored(root)([join(root, "a.ts")])).toEqual(new Set());
});

test("rust files without a crate are skipped, not guessed", () => {
	const root = repo({ "stray.rs": "fn main() {}\n" });
	const planned = planFiles({ repoRoot: root, paths: ["stray.rs"] });
	expect(planned.files).toEqual([]);
	expect(planned.skipped[0].reason).toBe("no crate or template crate");
});

test("groupBy keeps first-seen order", () => {
	expect([...groupBy(["b1", "a1", "b2"], (s) => s[0]).entries()]).toEqual([
		["b", ["b1", "b2"]],
		["a", ["a1"]],
	]);
});

test("CLI prints the plan as JSON", () => {
	const root = repo({ "a.py": "x = 1\n" });
	chmodSync(root, 0o755);
	const out = Bun.spawnSync(["bun", join(import.meta.dir, "plan.ts"), "a.py"], { cwd: root, stdout: "pipe" });
	expect(JSON.parse(out.stdout.toString()).files[0].lang).toBe("python");
});
