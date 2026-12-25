/**
 * Session-start orchestration summary for pi and agy. The dashboard's Rust `routing/` core ranks
 * every role's routes and rewrites `summary.json` on each input change and every 5 minutes; this
 * module only reads that snapshot and formats it (never ranks), capped at 4 KB. When the benchmark
 * cache is a day old it starts `dash refresh` in the background, at most once an hour.
 * Autopilot is per project: `readSummary` gives the snapshot as this session sees it.
 * Snapshot owner: `~/dev/dashboard/apps/server/src/routing/summary.rs`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SummaryRoute {
	harness?: string;
	model?: string;
	effort?: string;
	account?: string;
	tier?: string;
	slack?: number;
	scoreLabel?: string;
}

export interface SummaryEntry {
	id?: string;
	effort?: { min?: string; max?: string };
	status?: string;
	runsAs?: string;
	routes?: SummaryRoute[];
}

export interface RoutingSummary {
	generatedAt?: number;
	autopilot?: boolean;
	/** One person works here: team-only playbook steps (pull requests, merges) are left out. */
	solo?: boolean;
	/** Projects that chose their own Autopilot, by folder; the rest follow `autopilot`. */
	autopilotProjects?: Record<string, boolean>;
	bindings?: { worker?: string; lead?: string };
	reviewPolicy?: { mode?: string; rebuttal?: string };
	main?: SummaryEntry;
	roles?: SummaryEntry[];
	benchmarks?: { fetchedAt?: number | null; stale?: boolean };
}

/** Hard cap on the formatted text, in UTF-8 bytes. */
export const SUMMARY_MAX_BYTES = 4096;
/** A snapshot older than this is marked `[stale]` (same as `summary.rs` `STALE_SECS`). */
export const STALE_AFTER_SECS = 30 * 60;
/** Benchmarks older than this ask for a background refresh. */
export const BENCHMARK_MAX_AGE_SECS = 24 * 60 * 60;
/** At most one background refresh per this many seconds. */
export const REFRESH_INTERVAL_SECS = 60 * 60;

const ROUTES_PER_ROLE = 3;
const MAIN_ROUTES = 2;
const REFRESH_MARKER = "hook-refresh-at";
const ELLIPSIS = "…";
const DELEGATE_LINE = "Delegate: dash delegate --role <id> [--effort <e>] TASK";

/** `ORCHESTRATION_STATE_DIR`, else `$XDG_STATE_HOME/orchestration` or `~/.local/state/orchestration`. */
export function orchestrationStateDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.ORCHESTRATION_STATE_DIR?.trim();
	if (override) return override;
	return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "orchestration");
}

export function summaryPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(orchestrationStateDir(env), "summary.json");
}

/** A dashboard Thread is told (`DASH_AUTOPILOT`); a terminal takes the innermost project holding `cwd`. */
function autopilotOf(summary: RoutingSummary, cwd: string, env: NodeJS.ProcessEnv): boolean | undefined {
	if (env.DASH_AUTOPILOT === "on" || env.DASH_AUTOPILOT === "off") return env.DASH_AUTOPILOT === "on";
	const own = Object.entries(summary.autopilotProjects ?? {})
		.filter(([folder]) => cwd === folder || cwd.startsWith(`${folder}/`))
		.sort(([a], [b]) => b.length - a.length)[0];
	return own ? own[1] : summary.autopilot;
}

/** The parsed snapshot with this session's Autopilot, or `undefined` when the file is missing, unreadable, or not an
 *  object. */
export function readSummary(
	path: string = summaryPath(),
	cwd: string = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): RoutingSummary | undefined {
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const summary = value as RoutingSummary;
		return { ...summary, autopilot: autopilotOf(summary, cwd, env) };
	} catch {
		return undefined;
	}
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function tierTag(route: SummaryRoute): string | undefined {
	const tier = str(route.tier);
	if (!tier) return undefined;
	if (tier === "harvest" && typeof route.slack === "number" && Number.isFinite(route.slack)) {
		const pct = Math.round(route.slack * 100);
		return `harvest ${pct >= 0 ? "+" : ""}${pct.toString()}%`;
	}
	return tier;
}

function routeText(route: SummaryRoute, open: string, close: string): string {
	let text = [str(route.harness) ?? "?", str(route.model) ?? "?", str(route.effort) ?? "?"].join(" ");
	const account = str(route.account);
	if (account) text += `@${account}`;
	const tag = tierTag(route);
	if (tag) text += ` ${open}${tag}${close}`;
	const label = str(route.scoreLabel);
	if (label) text += ` ${label}`;
	return text;
}

function routesOf(entry: SummaryEntry | undefined, limit: number, open: string, close: string): string[] {
	const routes = Array.isArray(entry?.routes) ? entry.routes : [];
	return routes
		.filter((route): route is SummaryRoute => typeof route === "object" && route !== null)
		.slice(0, limit)
		.map((route) => routeText(route, open, close));
}

function roleLine(role: SummaryEntry): string {
	const min = str(role.effort?.min);
	const max = str(role.effort?.max);
	const range = min || max ? ` ${min ?? ""}..${max ?? ""}` : "";
	let status = "";
	if (role.status === "escalated") {
		const runsAs = str(role.runsAs);
		status = runsAs === "@main" ? " (falls back to main)" : ` (escalates to ${runsAs ?? "?"})`;
	} else if (role.status === "exhausted") status = " (EXHAUSTED)";
	const routes = routesOf(role, ROUTES_PER_ROLE, "[", "]");
	return `- ${str(role.id) ?? "?"}${range}${status}${routes.length > 0 ? `: ${routes.join(" > ")}` : ""}`;
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Keep whole lines while `text` fits `max` bytes (newline-joined). */
function fitLines(lines: readonly string[], max: number): string[] {
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const cost = bytes(line) + (kept.length > 0 ? 1 : 0);
		if (used + cost > max) break;
		kept.push(line);
		used += cost;
	}
	return kept;
}

/**
 * The summary as plain text, at most `maxBytes` UTF-8 bytes. Role lines that do not fit are
 * dropped whole and replaced by one `…` line; the delegate line always closes the text.
 * Returns `""` for a missing snapshot.
 */
export function formatSummary(
	summary: RoutingSummary | undefined,
	nowSecs: number,
	maxBytes: number = SUMMARY_MAX_BYTES,
): string {
	if (!summary) return "";
	const generatedAt = typeof summary.generatedAt === "number" ? summary.generatedAt : undefined;
	const age = generatedAt === undefined ? undefined : Math.max(0, nowSecs - generatedAt);
	const stale = age === undefined || age > STALE_AFTER_SECS;
	const ageText = age === undefined ? "age unknown" : `${Math.floor(age / 60).toString()} min old`;
	const autopilotOn = summary.autopilot !== false;
	const worker = str(summary.bindings?.worker);
	const lead = str(summary.bindings?.lead);
	const bindings = [worker && `worker=${worker}`, lead && `lead=${lead}`].filter(Boolean).join(" ");

	const head = [
		`Orchestration roles${stale ? " [stale]" : ""} (dashboard snapshot, ${ageText}${bindings ? `; ${bindings}` : ""})`,
		autopilotOn
			? "Autopilot: on (follow ~/.agents/orchestration/skills/autopilot/SKILL.md automatically for non-trivial work)"
			: "Autopilot: off (plain Main + Worker mode; skip playbooks and multi-role orchestration unless /autopilot is invoked)",
	];
	const main = routesOf(summary.main, MAIN_ROUTES, "(", ")");
	if (main.length > 0) head.push(`Main session: ${main.join(" > ")}`);
	if (autopilotOn && summary.solo !== undefined)
		head.push(
			summary.solo ? "Solo: on (skip pull requests and every team-only step)" : "Solo: off (team playbooks apply)",
		);
	const mode = str(summary.reviewPolicy?.mode);
	if (autopilotOn && mode) {
		const rebuttal = str(summary.reviewPolicy?.rebuttal);
		head.push(`Review policy: ${mode}${rebuttal ? ` (rebuttal: ${rebuttal})` : ""}`);
	}
	const workerId = worker ?? "worker";
	const allRoles = (Array.isArray(summary.roles) ? summary.roles : []).filter(
		(role): role is SummaryEntry => typeof role === "object" && role !== null,
	);
	const roles = (autopilotOn ? allRoles : allRoles.filter((role) => str(role.id) === workerId)).map(roleLine);

	const tail = [autopilotOn ? DELEGATE_LINE : `Delegate: dash delegate --role ${workerId} [--effort <e>] TASK`];
	const reserve = bytes(tail.join("\n")) + bytes(ELLIPSIS) + 2;
	const body = fitLines([...head, ...roles], Math.max(0, maxBytes - reserve));
	const lines = body.length < head.length + roles.length ? [...body, ELLIPSIS, ...tail] : [...body, ...tail];
	return fitLines(lines, maxBytes).join("\n");
}

/** The settings a person chose in the snapshot: while these hold, a text already in a prompt stays good. */
export function settingsKey(summary: RoutingSummary): string {
	const key: unknown[] = [summary.autopilot !== false, summary.reviewPolicy ?? null, summary.bindings ?? null];
	// Left out while it is not said, so texts saved before `solo` existed keep their key.
	if (summary.autopilot !== false && summary.solo !== undefined) key.push(summary.solo);
	return JSON.stringify(key);
}

function benchmarksStale(summary: RoutingSummary, nowSecs: number): boolean {
	const bench = summary.benchmarks;
	if (bench?.stale === true) return true;
	const fetchedAt = bench?.fetchedAt;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return true;
	return nowSecs - fetchedAt > BENCHMARK_MAX_AGE_SECS;
}

export type SpawnRefresh = () => void;

/** `dash refresh`, detached from this process and never waited on. */
export const spawnDashRefresh: SpawnRefresh = () => {
	const child = spawn("dash", ["refresh"], { detached: true, stdio: "ignore" });
	child.on("error", () => {});
	child.unref();
};

export interface RefreshOptions {
	stateDir?: string;
	spawn?: SpawnRefresh;
}

/**
 * Start a background benchmark refresh when the snapshot's benchmarks are stale (no `fetchedAt`,
 * `stale: true`, or older than 24 h), at most once per hour across processes (a marker file in the
 * state dir holds the last trigger time). Returns whether it fired; never throws, never waits.
 */
export function maybeRefresh(summary: RoutingSummary | undefined, nowSecs: number, opts: RefreshOptions = {}): boolean {
	try {
		if (!summary || !benchmarksStale(summary, nowSecs)) return false;
		const dir = opts.stateDir ?? orchestrationStateDir();
		const marker = join(dir, REFRESH_MARKER);
		let last = Number.NaN;
		try {
			last = Number(readFileSync(marker, "utf8").trim());
		} catch {
			// no marker yet
		}
		if (Number.isFinite(last) && nowSecs - last < REFRESH_INTERVAL_SECS && nowSecs >= last) return false;
		mkdirSync(dir, { recursive: true });
		writeFileSync(marker, `${nowSecs.toString()}\n`);
		(opts.spawn ?? spawnDashRefresh)();
		return true;
	} catch {
		return false;
	}
}
