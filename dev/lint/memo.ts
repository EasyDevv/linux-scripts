// Result memo for dlint's read-only tool runs (check-mode bun lint, the list-mode format/lint checks). A stored result is
// replayed byte for byte only while every input the run depended on is unchanged, so a replay cannot differ from a
// fresh run of a deterministic tool. Inputs ("deps") are absolute paths tagged with how the run used them:
//   r<path>   content (sha256; "-" when missing, "d" for a directory)
//   s<path>   existence and type only
//   l<path>   a directory's entry names
//   b<path>   a binary, by inode/size/mtime/ctime (tool installs are replaced, never edited in place)
// ESLint's deps come from `trace.cjs` (every path its JavaScript touched) plus what Bun reads natively; the native tools' deps are their inputs
// plus the config files each one is documented to discover (dlint.ts). The key holds the argv, cwd, the tool-relevant
// environment and dlint's own sources. One JSON store per repo under ~/.cache/dlint; DLINT_CACHE=0 turns it off.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Entry = { used: number; deps: [string, string][]; value: unknown };
type Store = { v: number; stat: Record<string, [string, string]>; entries: Record<string, Entry> };

const VERSION = 1;
/** File times are coarse (kernel tick): anything touched this close to a run's start may have changed during it. */
const RACY_MS = 50;
const KEEP_DAYS = 14;

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export class Memo {
	readonly enabled: boolean;
	private file: string;
	private store: Store = { v: VERSION, stat: {}, entries: {} };
	private sigs = new Map<string, string>();
	private dirty = false;
	hits = 0;
	misses = 0;

	constructor(root: string, enabled = process.env.DLINT_CACHE !== "0") {
		this.enabled = enabled;
		const base = process.env.DLINT_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "dlint");
		this.file = join(base, `${sha(root).slice(0, 24)}.json`);
		if (!enabled) return;
		try {
			const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Store;
			if (parsed.v === VERSION) this.store = parsed;
		} catch {
			// No store yet, or an unreadable one: start empty.
		}
	}

	/** The key for a run: anything that is not a file the run reads. */
	key(parts: unknown[]): string {
		return sha(JSON.stringify(parts));
	}

	/** The current signature of a dep (see the header); computed once per process. */
	sig(dep: string): string {
		const known = this.sigs.get(dep);
		if (known !== undefined) return known;
		const how = dep[0];
		const path = dep.slice(1);
		let sig: string;
		const st = statSync(path, { bigint: true, throwIfNoEntry: false });
		if (!st) sig = "-";
		else if (st.isDirectory()) {
			sig = how === "l" ? `l:${sha(readdirSync(path).sort().join("\0"))}` : "d";
		} else if (!st.isFile()) sig = "o";
		else if (how === "s") sig = "f";
		else if (how === "b") sig = `b:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
		else sig = `f:${this.contentHash(path, st)}`;
		this.sigs.set(dep, sig);
		return sig;
	}

	/** Content hash through a stat cache, as git's index does; an entry is trusted only once it is no longer racy. */
	private contentHash(path: string, st: import("node:fs").BigIntStats): string {
		const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
		const cached = this.store.stat[path];
		if (cached && cached[0] === stamp) return cached[1];
		const hash = sha(readFileSync(path));
		if (Number(st.mtimeNs / 1_000_000n) < Date.now() - 1000 && Number(st.ctimeNs / 1_000_000n) < Date.now() - 1000) {
			this.store.stat[path] = [stamp, hash];
			this.dirty = true;
		}
		return hash;
	}

	/** The stored value for `key` when every dep still has its recorded signature. */
	get<T>(key: string): T | undefined {
		if (!this.enabled) return undefined;
		const entry = this.store.entries[key];
		if (!entry) return (this.misses++, undefined);
		for (const [dep, sig] of entry.deps) {
			if (this.sig(dep) === sig) continue;
			if (process.env.DLINT_PROFILE === "1") console.error(`dlint-profile: miss, changed ${dep}`);
			return (this.misses++, undefined);
		}
		// Age is only for pruning: refreshing it hourly keeps a fully warm run from rewriting the store.
		if (entry.used < Date.now() - 3_600_000) {
			entry.used = Date.now();
			this.dirty = true;
		}
		this.hits++;
		return entry.value as T;
	}

	/**
	 * Record a run's value against its deps, read after the run. A dep that changed since `started` (or just before)
	 * makes the run racy: what it read may not be what is hashed now, so nothing is stored.
	 */
	set(key: string, value: unknown, deps: Iterable<string>, started: number): void {
		if (!this.enabled) return;
		const recorded: [string, string][] = [];
		for (const dep of new Set(deps)) {
			this.sigs.delete(dep);
			const st = statSync(dep.slice(1), { throwIfNoEntry: false });
			if (st && (st.mtimeMs >= started - RACY_MS || st.ctimeMs >= started - RACY_MS)) return;
			recorded.push([dep, this.sig(dep)]);
		}
		this.store.entries[key] = { used: Date.now(), deps: recorded, value };
		this.dirty = true;
	}

	/** Forget this process's signatures after the run changed files (fixes, suppressions). */
	forget(): void {
		this.sigs.clear();
	}

	save(): void {
		if (!this.enabled || !this.dirty) return;
		const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
		for (const [key, entry] of Object.entries(this.store.entries))
			if (entry.used < cutoff) delete this.store.entries[key];
		const live = new Set(Object.values(this.store.entries).flatMap((e) => e.deps.map(([dep]) => dep.slice(1))));
		for (const path of Object.keys(this.store.stat)) if (!live.has(path)) delete this.store.stat[path];
		try {
			mkdirSync(join(this.file, ".."), { recursive: true });
			const tmp = `${this.file}.${process.pid}`;
			writeFileSync(tmp, JSON.stringify(this.store));
			renameSync(tmp, this.file);
		} catch {
			// A cache that cannot be written only costs the next run its speed.
		}
	}
}
