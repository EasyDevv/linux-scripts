/**
 * agy `statusLine` command: prints `decision: on` or `decision: down` from `/health`,
 * cached for 10 s in the state dir. Ignores stdin and always exits 0.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { healthy, TIMEOUTS } from "../lib/client.ts";
import { stateDir } from "../lib/state.ts";

export const CACHE_TTL_MS = 10_000;

interface CacheEntry {
	ok: boolean;
	ts: number;
}

function readCache(cacheFile: string, now: number): boolean | undefined {
	try {
		const raw = JSON.parse(readFileSync(cacheFile, "utf8")) as Partial<CacheEntry>;
		if (typeof raw.ok === "boolean" && typeof raw.ts === "number" && now - raw.ts < CACHE_TTL_MS) {
			return raw.ok;
		}
	} catch {
		// miss
	}
	return undefined;
}

function writeCache(cacheFile: string, dir: string, ok: boolean, now: number): void {
	try {
		mkdirSync(dir, { recursive: true });
		const tmp = `${cacheFile}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ ok, ts: now }));
		renameSync(tmp, cacheFile);
	} catch {
		// best effort
	}
}

export async function getStatusLine(deps?: {
	check?: () => Promise<boolean>;
	now?: () => number;
	dir?: string;
}): Promise<string> {
	const dir = deps?.dir ?? stateDir();
	const cacheFile = join(dir, "statusline-cache.json");
	const now = (deps?.now ?? Date.now)();
	const cached = readCache(cacheFile, now);
	if (cached !== undefined) return cached ? "decision: on" : "decision: down";

	let ok = false;
	try {
		ok = await (deps?.check ? deps.check() : healthy(TIMEOUTS.health));
	} catch {
		ok = false;
	}
	writeCache(cacheFile, dir, ok, now);
	return ok ? "decision: on" : "decision: down";
}

if (import.meta.main) {
	try {
		process.stdout.write(`${await getStatusLine()}\n`);
	} catch {
		process.stdout.write("decision: down\n");
	}
	process.exit(0);
}
