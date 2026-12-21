/**
 * SessionStart hook: inject always-on rule files (`~/.agents/rules` and the project's
 * `.agents/rules`, via pi's `agent-rules.ts`) as one system message, and record their absolute
 * paths in `state.ruleFiles` so path-touch hooks never deliver them again.
 * agy reads skills once at session start, so this hook refreshes `plugin.json` `skills`, the
 * project's `.agents/skills.json`, and cleans up any old routed wrapper files fail-open without
 * changing hook output; changes take effect from the next session.
 * The dashboard's orchestration roles summary (`core/routing-summary.ts`, ≤ 4 KB, read-only from
 * `summary.json`) follows as its own system message, so it never eats into the rules' 24 KB budget;
 * a day-old benchmark cache starts `dash refresh` in the background.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { projectRootOf } from "../../core/skills.ts";
import { collectRuleFiles, formatRulesPrompt } from "../../core/agent-rules.ts";
import { formatSummary, maybeRefresh, readSummary, type RefreshOptions } from "../../core/routing-summary.ts";
import { cwdOf, type HookInput, inject, runHook } from "../lib/io.ts";
import {
	cleanupOldWrappers,
	pluginSkillPaths,
	projectSkillEntries,
	syncPluginJson,
	syncProjectSkillsJson,
	unflaggedSkills,
} from "../lib/skill-dirs.ts";
import { stateDir, withState } from "../lib/state.ts";

const PLUGIN_DIR = resolve(import.meta.dir, "..");

/** agy caps a single rule file at 24 KB; stay safely under that limit. */
export const MAX_RULES_BYTES = 24_000;
const TRUNCATION_NOTE = "\n\n[truncated: rules exceeded 24 KB limit]";

/** Truncate `text` on a UTF-8 byte budget without splitting surrogate pairs or multi-byte chars. */
export function truncateToBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const noteBytes = Buffer.byteLength(TRUNCATION_NOTE, "utf8");
	const budget = Math.max(0, maxBytes - noteBytes);
	if (budget === 0) return TRUNCATION_NOTE.trimStart();

	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) low = mid;
		else high = mid - 1;
	}
	if (low > 0 && low < text.length) {
		const code = text.charCodeAt(low - 1);
		if (code >= 0xd800 && code <= 0xdbff) low -= 1;
	}
	return `${text.slice(0, low).trimEnd()}${TRUNCATION_NOTE}`;
}

export interface SessionStartOptions {
	dirs?: { user?: string; project?: string };
	maxBytes?: number;
	home?: string;
	pluginDir?: string;
	/** Orchestration summary: snapshot path, clock (unix s), and refresh hooks for tests. */
	routingSummary?: { path?: string; nowSecs?: number; refresh?: RefreshOptions };
}

/** The roles summary text, `""` when the snapshot is missing or this session is a delegated
 *  worker (`dash delegate` sets `PI_SUBAGENT=1`: a worker never delegates); never throws. */
export function routingSummaryText(
	opts: SessionStartOptions["routingSummary"] = {},
	env: Record<string, string | undefined> = process.env,
): string {
	if (env.PI_SUBAGENT === "1") return "";
	try {
		const summary = readSummary(opts.path);
		const now = opts.nowSecs ?? Math.floor(Date.now() / 1000);
		maybeRefresh(summary, now, opts.refresh);
		return formatSummary(summary, now);
	} catch {
		return "";
	}
}

export function handleSessionStart(input: HookInput, opts: SessionStartOptions = {}): ReturnType<typeof inject> {
	const cwd = cwdOf(input);
	const files = collectRuleFiles(cwd, true, opts.dirs);
	const maxBytes = opts.maxBytes ?? MAX_RULES_BYTES;

	const text = withState(input.conversationId, (state) => {
		const delivered = new Set(state.ruleFiles);
		const fresh = files.filter((file) => {
			if (file.always === false) return false;
			const abs = file.path ? resolve(file.path) : undefined;
			return abs === undefined || !delivered.has(abs);
		});
		const prompt = formatRulesPrompt(fresh);
		if (!prompt) return undefined;
		for (const file of fresh) {
			if (!file.path) continue;
			const abs = resolve(file.path);
			if (!delivered.has(abs)) {
				delivered.add(abs);
				state.ruleFiles.push(abs);
			}
		}
		return truncateToBytes(prompt, maxBytes);
	});

	try {
		const home = opts.home ?? homedir();
		const projectRoot = projectRootOf(cwd);
		syncPluginJson(opts.pluginDir ?? PLUGIN_DIR, home);
		syncProjectSkillsJson(projectRoot, home);
		cleanupOldWrappers(projectRoot, stateDir());
		const loose = unflaggedSkills([
			...pluginSkillPaths(home),
			...projectSkillEntries(projectRoot).map((entry) => join(projectRoot, entry)),
		]);
		if (loose.length > 0) {
			withState(input.conversationId, (state) => {
				state.notices.push(
					`skills: ${loose.length} without \`disable-model-invocation: true\` are listed to the model: ${loose.slice(0, 8).join(", ")}${loose.length > 8 ? ", …" : ""}`,
				);
			});
		}
	} catch (error) {
		if (process.env.AGY_BRIDGE_DEBUG === "1") console.error(error);
	}

	return inject([text, routingSummaryText(opts.routingSummary)]);
}

if (import.meta.main) await runHook((input) => handleSessionStart(input));
