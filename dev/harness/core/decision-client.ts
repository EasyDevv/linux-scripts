/**
 * HTTP client for the decision daemon (`~/.local/share/scripts/dev/decision`, systemd unit
 * `decision.service`), shared by every harness client (pi extension, agy plugin). Shapes follow
 * `CONTRACTS.md`; `decisionClient(harness)` stamps the harness on every call. Every failure — daemon
 * down, timeout, bad JSON — resolves `undefined`, which callers treat as "change nothing".
 */

export const DEFAULT_DECISION_URL = "http://127.0.0.1:45130";

/** A tier name from `~/.config/decision/tiers.json` (default quick, standard, high, premium). */
export type Tier = string;

export interface RouteResult {
	decisionId?: string;
	status: "routed" | "skipped" | "unavailable";
	tier?: Tier;
	kind?: string;
	reason: string;
	notes: string[];
	backend?: string;
	calibrated?: boolean;
	latencyMs?: number;
}

export interface RouteRequest {
	prompt: string;
	history?: string;
	cwd?: string;
	currentModel?: string;
	contextTokens?: number;
	sessionId?: string;
}

export function decisionUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.DECISION_URL?.trim() || DEFAULT_DECISION_URL;
}

async function post<T>(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T | undefined> {
	const timeout = AbortSignal.timeout(timeoutMs);
	try {
		const res = await fetch(`${decisionUrl()}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
		});
		if (!res.ok) return undefined;
		return res.status === 204 ? undefined : ((await res.json()) as T);
	} catch {
		return undefined;
	}
}

function requestRoute(
	harness: string,
	request: RouteRequest,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<RouteResult | undefined> {
	return post<RouteResult>("/v1/model_route", { ...request, harness }, timeoutMs, signal);
}

/** Decision log `feature` names, as `FeatureDef.name` in the daemon. */
export type Feature = "model_route" | "find_skill" | "find_tool" | "loop" | "guard";

/** Fire-and-forget evidence for `decision audit` (§9-2 of the plan). */
function reportOutcome(
	harness: string,
	feature: Feature,
	decisionId: string | undefined,
	sessionId: string | undefined,
	signal: string,
	detail?: unknown,
): Promise<void> {
	return post("/v1/outcome", { decisionId, feature, sessionId, harness, signal, detail }, 2_000).then(() => undefined);
}

// ── find_skill ───────────────────────────────────────────────────────────────────────────

export interface FoundSkill {
	name: string;
	path: string;
	description: string;
	p: number;
	/** The skill's `SKILL.md` without frontmatter, when the daemon wants it loaded into context. */
	body?: string;
	/** The worker tier this skill's work goes to (`delegate:` frontmatter, CONTRACTS.md › find_skill). */
	delegate?: string;
}

export interface FoundRule {
	name: string;
	path: string;
	scope: "global" | "project";
	p: number;
	/** Rule text without frontmatter. */
	body: string;
}

export interface FindSkillResult {
	decisionId?: string;
	status: "routed" | "skipped" | "unavailable";
	reason: string;
	notes: string[];
	backend?: string;
	calibrated?: boolean;
	latencyMs?: number;
	skills: FoundSkill[];
	rules: FoundRule[];
	candidates?: number;
	/** Jev did not answer: these skills and rules are code hints, not recommendations. */
	fallback?: true;
}

export interface FindSkillRequest {
	prompt: string;
	history?: string;
	cwd?: string;
	/** Skill and rule names already in context; the daemon never returns them again. */
	loaded?: string[];
	/** Files touched since the last call; with an empty prompt, only `paths:` globs answer. */
	paths?: string[];
	sessionId?: string;
}

function requestFindSkill(
	harness: string,
	request: FindSkillRequest,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<FindSkillResult | undefined> {
	return post<FindSkillResult>("/v1/find_skill", { ...request, harness }, timeoutMs, signal);
}

// ── find_tool ────────────────────────────────────────────────────────────────────────────

export interface InactiveTool {
	name: string;
	description: string;
}

export interface FindToolResult {
	decisionId?: string;
	status: "routed" | "skipped" | "unavailable";
	reason: string;
	notes: string[];
	backend?: string;
	latencyMs?: number;
	activate: { name: string; p: number }[];
	done?: number;
}

export interface FindToolRequest {
	userRequest: string;
	actionsTaken?: string[];
	assistantSaid?: string[];
	inactive: InactiveTool[];
	topK?: number;
	sessionId?: string;
}

function requestFindTool(
	harness: string,
	request: FindToolRequest,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<FindToolResult | undefined> {
	return post<FindToolResult>("/v1/find_tool", { ...request, harness }, timeoutMs, signal);
}

// ── loop ─────────────────────────────────────────────────────────────────────────────────

export type LoopEvent =
	| { kind: "prompt"; text?: string }
	| { kind: "call"; tool: string; args?: unknown }
	| { kind: "result"; tool: string; args?: unknown; output?: string; isError?: boolean }
	| { kind: "answer"; text: string };

export interface LoopDetection {
	tier: string;
	/** nudge: the model reads `message` next; continue: one more turn with it; shadow: record only. */
	action: "nudge" | "continue" | "shadow";
	tool?: string;
	count: number;
	message: string;
	failureClass?: string;
}

export interface LoopResult {
	decisionId?: string;
	status: "routed" | "skipped" | "unavailable";
	reason: string;
	detections: LoopDetection[];
}

function requestLoop(
	harness: string,
	request: { sessionId: string; events: LoopEvent[] },
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<LoopResult | undefined> {
	return post<LoopResult>("/v1/loop", { ...request, harness }, timeoutMs, signal);
}

// ── guard ───────────────────────────────────────────────────────────────────────────────────

export interface GuardRequest {
	sessionId?: string;
	cwd?: string;
	phase: "call" | "result";
	tool: string;
	args: Record<string, unknown>;
	output?: string;
	isError?: boolean;
}

export interface GuardResult {
	status: "routed" | "skipped" | "unavailable";
	action: "none" | "rewrite" | "deny" | "hint";
	rules: string[];
	args?: Record<string, unknown>;
	message?: string;
	notice?: string;
}

function requestGuard(
	harness: string,
	request: GuardRequest,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<GuardResult | undefined> {
	return post<GuardResult>("/v1/guard", { ...request, harness }, timeoutMs, signal);
}

// ── per-harness binding ──────────────────────────────────────────────────────────────────

/** `GET /health`: true when the daemon answers ok within `timeoutMs`. */
export async function healthy(timeoutMs = 500): Promise<boolean> {
	try {
		const res = await fetch(`${decisionUrl()}/health`, { signal: AbortSignal.timeout(timeoutMs) });
		return res.ok && ((await res.json()) as { ok?: boolean }).ok === true;
	} catch {
		return false;
	}
}

/** The daemon calls with `harness` set on every body (`pi`, `agy`, …). */
export function decisionClient(harness: string) {
	return {
		requestRoute: (request: RouteRequest, timeoutMs: number, signal?: AbortSignal) =>
			requestRoute(harness, request, timeoutMs, signal),
		/** Evidence for `decision audit`; await it where the process exits right after (a hook). */
		reportOutcome: (
			feature: Feature,
			decisionId: string | undefined,
			sessionId: string | undefined,
			signal: string,
			detail?: unknown,
		) => reportOutcome(harness, feature, decisionId, sessionId, signal, detail),
		requestFindSkill: (request: FindSkillRequest, timeoutMs: number, signal?: AbortSignal) =>
			requestFindSkill(harness, request, timeoutMs, signal),
		requestFindTool: (request: FindToolRequest, timeoutMs: number, signal?: AbortSignal) =>
			requestFindTool(harness, request, timeoutMs, signal),
		requestLoop: (request: { sessionId: string; events: LoopEvent[] }, timeoutMs: number, signal?: AbortSignal) =>
			requestLoop(harness, request, timeoutMs, signal),
		requestGuard: (request: GuardRequest, timeoutMs: number, signal?: AbortSignal) =>
			requestGuard(harness, request, timeoutMs, signal),
	};
}

export type DecisionClient = ReturnType<typeof decisionClient>;
