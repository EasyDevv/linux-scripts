// End-to-end probes for dlint.ts: a throwaway git repo with planted violations in every language.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, test } from "bun:test";

const DLINT = join(import.meta.dir, "dlint.ts");
const PINNED = JSON.parse(readFileSync(join(import.meta.dir, "package.json"), "utf8")).packageManager.split("@")[1];
const BUN = join(process.env.PROTO_HOME ?? join(homedir(), ".proto"), "shims", "bun");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
// Every test's memo goes to a throwaway store, never ~/.cache/dlint.
const CACHE = mkdtempSync(join(tmpdir(), "dlint-e2e-cache-"));
afterAll(() => rmSync(CACHE, { recursive: true, force: true }));

function repo(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "dlint-e2e-"));
	dirs.push(root);
	for (const [path, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), body);
	}
	Bun.spawnSync(["git", "init", "-q"], { cwd: root });
	return root;
}

function dlint(cwd: string, args: string[], env: Record<string, string> = {}) {
	const started = performance.now();
	const r = Bun.spawnSync([BUN, DLINT, ...args], {
		cwd,
		env: { ...process.env, PROTO_BUN_VERSION: PINNED, DLINT_NO_AUTO_BASELINE: "1", DLINT_CACHE_DIR: CACHE, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: r.exitCode,
		out: `${r.stdout.toString()}\n${r.stderr.toString()}`,
		ms: performance.now() - started,
	};
}

const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

const OFF = {
	"web/a.ts": "const  a = 1\nexport { a }\n",
	"src/lib.rs": "pub fn  add(a:u8,b:u8)->u8{a+b}\n",
	"Cargo.toml": '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n',
	"tool.py": "import os\nx=1\n",
	"run.sh": "#!/bin/sh\nif true; then\n    echo $1\nfi\n",
	"bin/deploy": "#!/usr/bin/env bash\nif true; then\n    echo hi\nfi\n",
	"main.go": "package main\nfunc main(){}\n",
	"data.json": '{ "a":   1 }\n',
};

test("check mode reports every language and changes nothing", () => {
	const root = repo(OFF);
	const r = dlint(root, ["."]);
	expect(r.code).toBe(1);
	for (const needle of ["web/a.ts", "lib.rs", "tool.py", "run.sh", "bin/deploy", "main.go"])
		expect(r.out).toContain(needle);
	for (const [path, body] of Object.entries(OFF)) expect(read(root, path)).toBe(body);
});

test("--format formats every language but keeps code meaning (no lint fixes, json untouched)", () => {
	const root = repo(OFF);
	const r = dlint(root, ["--format", "."]);
	expect(r.code).toBe(0);
	expect(read(root, "web/a.ts")).toBe("const a = 1;\nexport { a };\n");
	expect(read(root, "src/lib.rs")).toBe("pub fn add(a: u8, b: u8) -> u8 {\n    a + b\n}\n");
	expect(read(root, "tool.py")).toBe("import os\n\nx = 1\n");
	expect(read(root, "run.sh")).toBe("#!/bin/sh\nif true; then\n\techo $1\nfi\n");
	expect(read(root, "bin/deploy")).toBe("#!/usr/bin/env bash\nif true; then\n\techo hi\nfi\n");
	expect(read(root, "main.go")).toBe("package main\n\nfunc main() {}\n");
	expect(read(root, "data.json")).toBe(OFF["data.json"]);
});

test("--write also applies safe lint fixes", () => {
	const root = repo({ "tool.py": "import os\nx = 1\n" });
	dlint(root, ["--write", "tool.py"]);
	expect(read(root, "tool.py")).toBe("x = 1\n");
});

test("shellcheck findings fail the check", () => {
	const root = repo({ "run.sh": "#!/bin/sh\nrm -rf $DIR/\n" });
	const r = dlint(root, ["run.sh"]);
	expect(r.code).toBe(1);
	expect(r.out).toContain("SC2115");
});

test("rustfmt touches only the named file, not its `mod` children", () => {
	const root = repo({
		"Cargo.toml": '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n',
		"src/main.rs": "mod child;\nfn main(){}\n",
		"src/child.rs": "pub fn  x( ){}\n",
	});
	const r = dlint(root, ["--format", "src/main.rs"]);
	expect(r.code).toBe(0);
	expect(read(root, "src/main.rs")).toBe("mod child;\nfn main() {}\n");
	expect(read(root, "src/child.rs")).toBe("pub fn  x( ){}\n");
	expect(r.out).not.toContain("Warning");
});

test("components/ui and git-ignored files are never touched", () => {
	const root = repo({
		".gitignore": "gen/\n",
		"src/lib/components/ui/b.ts": "const  b = 1\n",
		"gen/out.ts": "const  c = 1\n",
	});
	const r = dlint(root, ["--format", "src/lib/components/ui/b.ts", "gen/out.ts"]);
	expect(r.code).toBe(0);
	expect(read(root, "src/lib/components/ui/b.ts")).toBe("const  b = 1\n");
	expect(read(root, "gen/out.ts")).toBe("const  c = 1\n");
});

test("eslint baselines live in each package root and work from the repo root (A3)", () => {
	const root = repo({
		"package.json": "{}",
		"apps/client/package.json": "{}",
		"apps/client/src/bad.ts": "debugger;\nexport {};\n",
	});
	expect(dlint(join(root, "apps/client"), ["src/bad.ts"]).code).toBe(1);
	expect(dlint(root, ["--baseline"]).code).toBe(0);
	expect(existsSync(join(root, "apps/client/eslint-suppressions.json"))).toBe(true);
	expect(read(root, "apps/client/eslint-suppressions.json").split("\n").length).toBe(2);
	expect(dlint(root, ["apps/client/src/bad.ts"]).code).toBe(0);
	expect(dlint(join(root, "apps/client"), ["src/bad.ts"]).code).toBe(0);
});

test("DLINT_SKIP=1 does nothing and says so", () => {
	const root = repo({ "web/a.ts": "const  a = 1\n" });
	const r = dlint(root, ["--write", "."], { DLINT_SKIP: "1" });
	expect(r.code).toBe(0);
	expect(r.out).toContain("skipped (DLINT_SKIP=1)");
	expect(read(root, "web/a.ts")).toBe("const  a = 1\n");
});

test("dlint.json ignore keeps files out", () => {
	const root = repo({ "dlint.json": '{"ignore":["vendored/**"]}', "vendored/x.py": "x=1\n" });
	expect(dlint(root, ["."]).code).toBe(0);
});

test("baseline: written on the first run, then only new findings fail; zero-baseline mode fails at once", () => {
	const root = repo({
		"docs/old-notes.md": "# old\n",
		"docs/plan/261210-ok.md": "# ok\n",
		"old.py": "x=1\n",
		"old.sh": "#!/bin/sh\nrm -rf $D/\n",
	});
	const strict = dlint(root, ["."]);
	expect(strict.code).toBe(1);
	for (const needle of ["docs/old-notes.md", "old.py", "SC2115"]) expect(strict.out).toContain(needle);
	const auto = { DLINT_NO_AUTO_BASELINE: "0" };
	const first = dlint(root, ["docs/plan/261210-ok.md"], auto);
	expect(first.code).toBe(0);
	expect(first.out).toContain("recorded 3 known findings");
	expect(read(root, "dlint-baseline.json")).toBe(
		'["doc-name:docs/old-notes.md","format:old.py","shellcheck:old.sh"]\n',
	);
	expect(dlint(root, ["."], auto).code).toBe(0);
	writeFileSync(join(root, "docs/new.md"), "# new\n");
	writeFileSync(join(root, "new.py"), "y=2\n");
	const next = dlint(root, ["."], auto);
	expect(next.code).toBe(1);
	for (const needle of ["docs/new.md", "new.py"]) expect(next.out).toContain(needle);
	for (const needle of ["docs/old-notes.md", "old.py:", "SC2115"]) expect(next.out).not.toContain(needle);
});

test("baseline: --write on a touched file prunes its fixed entries and keeps the rest", () => {
	const root = repo({ "old.py": "x=1\n", "other.py": "y=2\n" });
	writeFileSync(join(root, "dlint-baseline.json"), '["format:old.py","format:other.py"]\n');
	expect(dlint(root, ["--write", "old.py"]).code).toBe(0);
	expect(read(root, "old.py")).toBe("x = 1\n");
	expect(read(root, "dlint-baseline.json")).toBe('["format:other.py"]\n');
});

test("--write with no baseline records none (the files it is handed may hold new findings)", () => {
	const root = repo({ "a.py": "import os\n", "b.py": "y=2\n" });
	const r = dlint(root, ["--write", "a.py"], { DLINT_NO_AUTO_BASELINE: "0" });
	expect(existsSync(join(root, "dlint-baseline.json"))).toBe(false);
	expect(r.out).toContain("no dlint-baseline.json yet");
	expect(read(root, "b.py")).toBe("y=2\n");
});

test("--changed fixes only files changed against HEAD and new ones", () => {
	const root = repo({ "old.py": "x=1\n", "edited.py": "y = 2\n" });
	const git = (...args: string[]) =>
		Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
	git("add", ".");
	git("commit", "-qm", "init");
	writeFileSync(join(root, "edited.py"), "y=3\n");
	writeFileSync(join(root, "new.py"), "z=4\n");
	writeFileSync(join(root, "dlint-baseline.json"), '["format:old.py"]\n');
	expect(dlint(root, ["--write", "--changed"]).code).toBe(0);
	expect(read(root, "old.py")).toBe("x=1\n");
	expect(read(root, "edited.py")).toBe("y = 3\n");
	expect(read(root, "new.py")).toBe("z = 4\n");
});

test("dlint.json strict paths are checked but never baselined", () => {
	const root = repo({ "dlint.json": '{"strict":["templates/**"]}', "templates/t.py": "x=1\n", "app.py": "y=2\n" });
	expect(dlint(root, ["."], { DLINT_NO_AUTO_BASELINE: "0" }).code).toBe(1);
	expect(read(root, "dlint-baseline.json")).toBe('["format:app.py"]\n');
	expect(dlint(root, ["."], { DLINT_NO_AUTO_BASELINE: "0" }).out).toContain("templates/t.py");
});

test("a file a tool cannot parse fails with the tool's message", () => {
	const root = repo({ "bad.py": "def f(:\n", "bad.ts": "const = \n" });
	writeFileSync(join(root, "dlint-baseline.json"), "[]\n");
	const r = dlint(root, ["."]);
	expect(r.code).toBe(1);
	expect(r.out).toContain("bad.py: cannot format");
	expect(r.out).toContain("bad.ts: cannot format");
});

test("layout: a stack's missing required file fails only on whole-repo runs", () => {
	const root = repo({
		"svelte.config.js": "export default {};\n",
		"components.json": "{}",
		"src/app.html": "<html></html>\n",
	});
	const whole = dlint(root, ["."]);
	expect(whole.out).toContain("src/lib/utils.ts: missing (stack-svelte layout)");
	expect(dlint(root, ["svelte.config.js"]).out).not.toContain("missing");
});

test("one file per language stays within the 3 s hook budget", () => {
	const root = repo(OFF);
	for (const file of ["web/a.ts", "src/lib.rs", "tool.py", "run.sh", "main.go"]) {
		const r = dlint(root, ["--write", "--quiet", file]);
		expect(r.ms).toBeLessThan(3000);
	}
});

// Memo (memo.ts): a replay must print what a fresh run prints. Files settle first: a run never stores what changed
// within 50 ms of its start.
const settle = () => Bun.sleepSync(120);
const memoLine = (out: string) => /dlint-profile: memo (\d+) hits, (\d+) misses/.exec(out)?.slice(1).map(Number);
const withoutProfile = (out: string) =>
	out
		.split("\n")
		.filter((l) => !l.startsWith("dlint-profile:"))
		.join("\n");

const WEB = {
	"web/package.json": "{}\n",
	"web/a.ts": "var x = 1;\nexport { x };\n",
	"run.sh": "#!/bin/sh\nif true; then\n    echo hi\nfi\n",
	"tool.py": "import os\n",
};

test("memo: a warm rerun replays every tool run and prints the same bytes", () => {
	const root = repo(WEB);
	settle();
	// The first run's ruff creates .ruff_cache in the root, so the runs that list the root are stored one run later.
	const cold = dlint(root, ["."], { DLINT_PROFILE: "1" });
	dlint(root, ["."]);
	const warm = dlint(root, ["."], { DLINT_PROFILE: "1" });
	const fresh = dlint(root, ["."], { DLINT_CACHE: "0" });
	expect(cold.code).toBe(1);
	expect(memoLine(warm.out)?.[1]).toBe(0);
	expect(memoLine(warm.out)?.[0]).toBeGreaterThan(3);
	expect(withoutProfile(warm.out)).toBe(fresh.out);
	expect(warm.code).toBe(fresh.code);
});

test("memo: an edited input, a new config next to it and an ESLint fix are each seen", () => {
	const root = repo(WEB);
	settle();
	const first = dlint(root, ["."]);
	expect(first.out).toContain("shfmt: run.sh");
	expect(first.out).toContain("no-var");
	expect(first.out).toContain("ruff: tool.py");
	// shfmt reads .editorconfig: four-space indent becomes the style, so run.sh is formatted.
	writeFileSync(join(root, ".editorconfig"), "[*]\nindent_style = space\nindent_size = 4\n");
	writeFileSync(join(root, "web/a.ts"), "const x = 1;\nexport { x };\n");
	writeFileSync(join(root, "tool.py"), "import os\n\nprint(os.sep)\n");
	for (const wait of [false, true]) {
		if (wait) settle();
		const cached = dlint(root, ["."]);
		const fresh = dlint(root, ["."], { DLINT_CACHE: "0" });
		expect(cached.out).toBe(fresh.out);
		expect(cached.out).not.toContain("shfmt: run.sh");
		expect(cached.out).not.toContain("no-var");
		expect(cached.out).not.toContain("ruff: tool.py");
	}
});

// Bun lints natively and only its JavaScript plugins are traced: what they read has to reach the memo.
// The project resolves Tailwind itself, hence the linked node_modules (tailwindcss is a dev dependency for this).
test("memo: the stylesheet and a local Tailwind plugin the shadcn rules read are each seen", () => {
	const root = repo({
		"web/package.json": "{}\n",
		"web/components.json": '{ "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "$lib/components/ui" } }\n',
		"web/src/app.css": '@import "tailwindcss";\n',
		"web/src/plugin.js": 'export default ({ addUtilities }) => addUtilities({ ".zed": { color: "red" } });\n',
		"web/src/a.svelte": '<div class="zed">a</div>\n',
	});
	symlinkSync(join(import.meta.dir, "node_modules"), join(root, "web/node_modules"));
	const seen = () => {
		settle();
		dlint(root, ["web/src/a.svelte"]);
		const cached = dlint(root, ["web/src/a.svelte"]);
		expect(cached.out).toBe(dlint(root, ["web/src/a.svelte"], { DLINT_CACHE: "0" }).out);
		return cached.out.includes("no-unknown-classes");
	};
	expect(seen()).toBe(true);
	writeFileSync(join(root, "web/src/app.css"), '@import "tailwindcss";\n@plugin "./plugin.js";\n');
	expect(seen()).toBe(false);
	writeFileSync(join(root, "web/src/plugin.js"), "export default () => {};\n");
	expect(seen()).toBe(true);
}, 30_000);

test("a clean run prints nothing: bun lint's summary line is dropped", () => {
	const root = repo({ "web/package.json": "{}\n", "web/a.ts": "export const a = 1;\n" });
	const r = dlint(root, ["web/a.ts"]);
	expect(r.code).toBe(0);
	expect(r.out.trim()).toBe("");
});
