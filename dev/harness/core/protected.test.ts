import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantsFromEnv, protectedDirs, protectedNote, readOnlyHint, sandboxed } from "./protected.ts";

let repo = "";
let locked = "";
const denied = (path: string) => path.includes("/lib/locked/");
const run = (command: string) => spawnSync("bash", ["-c", command], { cwd: repo, encoding: "utf8" });
const file = (name: string) => join(repo, "src/lib", name);

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "protected-"));
	locked = file("locked");
	mkdirSync(join(locked, "deep"), { recursive: true });
	for (const name of ["locked/a.txt", "locked/deep/b.txt", "open.txt"]) writeFileSync(file(name), "base");
	spawnSync("git", ["init", "-q"], { cwd: repo });
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

test("the outermost closed folder is found once", () => {
	expect(protectedDirs(repo, denied)).toEqual([locked]);
	expect(protectedDirs(tmpdir(), denied)).toEqual([]);
});

test("a script cannot write there by any route, and can everywhere else", () => {
	const closed = { dirs: [locked], grants: [] };
	const write = (name: string) => `python3 -c 'open("src/lib/${name}", "w").write("new")'`;
	const blocked = run(sandboxed(write("locked/a.txt"), closed));
	expect(blocked.stderr).toContain("Read-only file system");
	expect(readOnlyHint(blocked.stderr, repo, closed, true)).toContain("dash ask --allow-write");
	run(sandboxed("rm -f src/lib/locked/deep/b.txt; sed -i s/base/x/ src/lib/locked/a.txt", closed));
	expect(readFileSync(file("locked/a.txt"), "utf8")).toBe("base");
	expect(readFileSync(file("locked/deep/b.txt"), "utf8")).toBe("base");
	expect(run(sandboxed(write("open.txt"), closed)).status).toBe(0);
	expect(readFileSync(file("open.txt"), "utf8")).toBe("new");
});

test("a quote, a heredoc and the exit code come through", () => {
	const closed = { dirs: [locked], grants: [] };
	const out = run(sandboxed("cat <<'E'\nit's $HOME\nE\nexit 3", closed));
	expect([out.stdout, out.status]).toEqual(["it's $HOME\n", 3]);
});

test("a path the person opened is writable, its neighbours are not", () => {
	const some = { dirs: [locked], grants: grantsFromEnv(repo, { DASH_WRITE_GRANTS: "src/lib/locked/a.txt" }) };
	run(sandboxed("echo ok > src/lib/locked/a.txt; echo no > src/lib/locked/deep/b.txt", some));
	expect(readFileSync(file("locked/a.txt"), "utf8")).toBe("ok\n");
	expect(readFileSync(file("locked/deep/b.txt"), "utf8")).toBe("base");
	const all = { dirs: [locked], grants: [locked] };
	expect(sandboxed("ls", all)).toBe("ls");
	expect(protectedNote(repo, all, true)).toBe("");
});

test("what a user namespace breaks runs outside it", () => {
	const closed = { dirs: [locked], grants: [] };
	for (const command of [
		"sudo id",
		"cd x && git push",
		"ssh host ls",
		"git -C a fetch",
		"podman run --rm x",
		"a && podman ps",
	])
		expect(sandboxed(command, closed)).toBe(command);
	for (const command of ["git status", "echo pseudo", "rg ssh-key", "cat .ssh-notes", "ls podman-files"])
		expect(sandboxed(command, closed)).toStartWith("exec bwrap");
});

test("podman failing inside a script says to run it directly", () => {
	const closed = { dirs: [locked], grants: [] };
	const output = 'level=error msg="running `/usr/bin/newuidmap 1 0 1000 1`: newuidmap: Could not set caps"';
	expect(readOnlyHint(output, repo, closed, true)).toContain("Run its podman command directly");
});
