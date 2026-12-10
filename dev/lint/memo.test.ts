// memo.ts: a value comes back only while every dep keeps its signature; racy runs are never stored.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Memo } from "./memo.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "dlint-memo-"));
	dirs.push(root);
	// Outside the root: the store itself must not change a listing the tests depend on.
	process.env.DLINT_CACHE_DIR = `${root}-cache`;
	dirs.push(`${root}-cache`);
	const old = new Date(Date.now() - 10_000);
	const file = (path: string, body: string) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), body);
		utimesSync(join(root, path), old, old);
		return join(root, path);
	};
	return { root, file, open: () => new Memo(root, true) };
}

/** A run that starts now, after the files above settled (ctime cannot be backdated; the racy window is 50 ms). */
const past = () => {
	Bun.sleepSync(80);
	return Date.now();
};

test("a stored value replays in a new process while its deps are unchanged", () => {
	const { root, file, open } = setup();
	const a = file("a.txt", "one");
	const memo = open();
	const key = memo.key(["run"]);
	memo.set(key, { out: "x" }, [`r${a}`, `r${join(root, "missing.toml")}`, `l${root}`], past());
	memo.save();
	expect(open().get(key)).toEqual({ out: "x" });
});

test("content, a created config, a listing and a deleted input each invalidate", () => {
	const { root, file, open } = setup();
	const a = file("src/a.txt", "one");
	const deps = [`r${a}`, `r${join(root, "src", "ruff.toml")}`, `l${join(root, "src")}`];
	const store = () => {
		const memo = open();
		memo.set(memo.key(["run"]), "v", deps, past());
		memo.save();
		return memo.key(["run"]);
	};
	const changes = [
		() => file("src/a.txt", "two"),
		() => file("src/ruff.toml", "line-length = 1"),
		() => file("src/b.txt", ""),
		() => rmSync(a),
	];
	for (const change of changes) {
		file("src/a.txt", "one");
		rmSync(join(root, "src", "ruff.toml"), { force: true });
		rmSync(join(root, "src", "b.txt"), { force: true });
		const key = store();
		expect(open().get(key)).toBe("v");
		change();
		expect(open().get(key)).toBeUndefined();
	}
});

test("same bytes rewritten keep the value (content, not mtime, is the signature)", () => {
	const { file, open } = setup();
	const a = file("a.txt", "same");
	const memo = open();
	const key = memo.key(["run"]);
	memo.set(key, 1, [`r${a}`], past());
	memo.save();
	file("a.txt", "same");
	expect(open().get(key)).toBe(1);
});

test("a dep modified after the run started is racy: nothing is stored", () => {
	const { root, open } = setup();
	const memo = open();
	const started = Date.now();
	writeFileSync(join(root, "fresh.txt"), "x");
	const key = memo.key(["run"]);
	memo.set(key, 1, [`r${join(root, "fresh.txt")}`], started);
	memo.save();
	expect(open().get(key)).toBeUndefined();
});

test("DLINT_CACHE off stores and returns nothing", () => {
	const { root, file } = setup();
	const memo = new Memo(root, false);
	const key = memo.key(["run"]);
	memo.set(key, 1, [`r${file("a.txt", "x")}`], past());
	expect(memo.get(key)).toBeUndefined();
});
