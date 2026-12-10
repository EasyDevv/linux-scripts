// The repo baseline for everything ESLint's own suppressions do not cover: format drift, ruff and shellcheck findings,
// and layout violations, one id per (kind, file), in `dlint-baseline.json` (one line, repo root). Only new ids fail.
// A repo without the file gets it on its first run (computed over the whole repo, even when the run named a few files)
// unless DLINT_NO_AUTO_BASELINE=1 (template verification wants zero, not a baseline).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BASELINE_FILE = "dlint-baseline.json";

/** One finding: `id` is `<kind>:<repo-relative path>` (kind: format, ruff, shellcheck, doc-name, required). */
export type Finding = { id: string; message: string };

export const pathOf = (id: string) => id.slice(id.indexOf(":") + 1);

export function readBaseline(root: string): Set<string> | undefined {
	const file = join(root, BASELINE_FILE);
	if (!existsSync(file)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

export function writeBaseline(root: string, ids: Iterable<string>): void {
	writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify([...new Set(ids)].sort())}\n`);
}

/**
 * Findings not in the baseline fail. With `prune`, baseline entries for files this run checked (every entry on a
 * whole-repo run) that no longer occur are dropped, so fixing a file as it is touched shrinks the baseline. An entry
 * the run could not judge (`unverified`: its tool is missing or failed on its own) is always kept.
 */
export function compare(input: {
	known: Set<string>;
	findings: Finding[];
	unverified?: Set<string>;
	checked: Set<string>;
	wholeRepo: boolean;
	prune: boolean;
}): { failures: Finding[]; kept?: string[] } {
	const failures = input.findings.filter((f) => !input.known.has(f.id));
	if (!input.prune) return { failures };
	const live = new Set(input.findings.map((f) => f.id));
	const judged = (id: string) => !input.unverified?.has(id) && (input.wholeRepo || input.checked.has(pathOf(id)));
	const kept = [...input.known].filter((id) => live.has(id) || !judged(id));
	return { failures, kept: kept.length === input.known.size ? undefined : kept };
}
