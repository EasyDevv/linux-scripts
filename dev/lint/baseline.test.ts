import { expect, test } from "bun:test";
import { compare } from "./baseline.ts";

const f = (id: string) => ({ id, message: id });

test("only findings outside the baseline fail", () => {
	const r = compare({
		known: new Set(["format:a.py"]),
		findings: [f("format:a.py"), f("ruff:b.py")],
		checked: new Set(),
		wholeRepo: false,
		prune: false,
	});
	expect(r.failures.map((x) => x.id)).toEqual(["ruff:b.py"]);
	expect(r.kept).toBeUndefined();
});

test("pruning drops fixed entries of checked files only", () => {
	const known = new Set(["format:a.py", "format:b.py", "shellcheck:c.sh"]);
	const r = compare({ known, findings: [], checked: new Set(["a.py", "c.sh"]), wholeRepo: false, prune: true });
	expect(r.kept).toEqual(["format:b.py"]);
});

test("an entry the run could not judge (tool missing or failed) is never pruned", () => {
	const known = new Set(["format:a.sh", "shellcheck:a.sh"]);
	const r = compare({
		known,
		findings: [],
		unverified: new Set(["shellcheck:a.sh"]),
		checked: new Set(["a.sh"]),
		wholeRepo: true,
		prune: true,
	});
	expect(r.kept).toEqual(["shellcheck:a.sh"]);
});
