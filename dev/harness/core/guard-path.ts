import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** pi tools that take an existing `path`; `write` creates files, so it is not here. */
export const PATH_CALLS = new Set(["read", "edit", "ls"]);
/** Failed tools whose missing path the guard explains (`find`/`grep` are asked on every call already). */
export const PATH_RESULTS = new Set(["read", "edit", "ls", "find", "grep"]);

/**
 * True when the call's `path` points at nothing. The daemon is asked only then, so a `read` of an
 * existing file never waits for it. pi strips a leading `@` from a path before using it.
 */
export function pathMissing(input: Record<string, unknown>, cwd: string, home = homedir()): boolean {
	const raw = typeof input.path === "string" ? input.path.replace(/^@/u, "") : "";
	if (raw === "") return false;
	const expanded = raw.replace(/^~(?=\/|$)/u, home);
	return !existsSync(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
}
