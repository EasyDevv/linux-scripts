// File layout check: where files must live, from the template file tree and the docs-archive rule. Never moves a
// file; findings go through the shared baseline (`baseline.ts`), so only new violations fail.
//   per-file rules   doc names (`docs/<subcat>/YYMMDD-<slug>.md`), run on any path list
//   repo rules       files a stack must have (`layout/stacks.json`), run only when the whole repo is checked
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Finding } from "./baseline.ts";

const STACKS_FILE = join(import.meta.dir, "layout", "stacks.json");

type Stack = { detect: string[]; required: string[] };

const DOC_NAME = /^docs\/[a-z0-9][a-z0-9-]*\/\d{6}-[a-z0-9][a-z0-9.-]*\.md$/;
const DOC_EXEMPT = new Set(["README.md", "AGENTS.md", "CLAUDE.md"]);

/** A repo-relative path under `docs/` that breaks `docs/<subcat>/YYMMDD-<slug>.md`. */
export function docNameViolation(rel: string): Finding | undefined {
	if (!rel.startsWith("docs/") || !rel.endsWith(".md") || DOC_EXEMPT.has(basename(rel))) return undefined;
	if (DOC_NAME.test(rel)) return undefined;
	return { id: `doc-name:${rel}`, message: `layout: ${rel}: docs go in docs/<subcat>/YYMMDD-<slug>.md (lowercase)` };
}

export function readStacks(file = STACKS_FILE): [string, Stack][] {
	return Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, Stack>);
}

/** The first stack, in file order, whose detect files all exist; undefined for a repo no template made. */
export function detectStack(root: string, stacks = readStacks(), exists = existsSync): string | undefined {
	return stacks.find(([, stack]) => stack.detect.every((path) => exists(join(root, path))))?.[0];
}

export function fileViolations(rels: string[]): Finding[] {
	return rels.map(docNameViolation).filter((v): v is Finding => v !== undefined);
}

export function repoViolations(root: string, rels: string[], stacks = readStacks(), exists = existsSync): Finding[] {
	const found = fileViolations(rels);
	const stack = detectStack(root, stacks, exists);
	const required = stacks.find(([name]) => name === stack)?.[1].required ?? [];
	for (const path of required) {
		if (!exists(join(root, path))) {
			found.push({ id: `required:${path}`, message: `layout: ${path}: missing (${stack} layout)` });
		}
	}
	return found;
}
