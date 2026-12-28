/**
 * Pure find_skill policy for pi: what a result claims for the session, how routed rules and
 * skill hints reach the prompt, and when a recommended skill counts as used.
 *
 * Everything reaches the model through the transcript, never by editing the system prompt
 * mid-session: the system prompt and tool set are the head of the provider's prompt cache, so a
 * change there re-bills the whole conversation uncached. Rules and skill hints claimed on a prompt
 * ride in that turn's custom message; rules claimed by a file touch ride in the tool result.
 * Routed skills live in `skills-routed/` (`~/.agents` and the project's `.agents`), which pi does not
 * scan, so `<available_skills>` never lists them: these hints, the `find_skill` tool, `/routed` and
 * `/skill:<name>` are how the model learns of one, and a `read` of its `SKILL.md` loads it. Sessions written before transcript
 * delivery kept rules with `inject: true`; those still render into the system prompt.
 */

import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { FindSkillResult, FoundRule, FoundSkill } from "./decision-client.ts";

export const SKILL_ENTRY_TYPE = "decision-find-skill";
export const SKILL_HINT_TYPE = "decision-skill-hint";

export interface ClaimedRule {
	name: string;
	scope: "global" | "project";
	path: string;
	body: string;
	/** True only for rules claimed before transcript delivery (legacy): they render into the system prompt. */
	inject: boolean;
	/** Jev was down and keyword matching found this rule: a name+path hint, no body. */
	fallback?: boolean;
}

export interface HintedSkill {
	name: string;
	path: string;
	description: string;
	/** The find_skill decision that recommended it, so `used` joins back to it. */
	decisionId?: string;
	/** `SKILL.md` text the daemon asked to load; delivered once in the turn message, never persisted. */
	body?: string;
	/** Jev was down and keyword matching found this skill: a hint only. */
	fallback?: boolean;
	/** The worker tier its work goes to; never set inside a worker child, so it does not re-delegate. */
	delegate?: DelegateTier;
}

export const DELEGATE_TIERS = ["quick", "standard", "high"] as const;
export type DelegateTier = (typeof DELEGATE_TIERS)[number];

function asDelegate(value: unknown): DelegateTier | undefined {
	return typeof value === "string" && (DELEGATE_TIERS as readonly string[]).includes(value)
		? (value as DelegateTier)
		: undefined;
}

/** A skill's `delegate` grade as the `dash delegate` worker effort. */
const EFFORT: Record<DelegateTier, string> = { quick: "low", standard: "medium", high: "high" };

/**
 * The note after skills whose `delegate` is set: run their work on a `dash delegate` worker at that effort.
 */
export function delegationNote(skills: readonly HintedSkill[]): string | undefined {
	const byTier = new Map<DelegateTier, string[]>();
	for (const skill of skills)
		if (skill.delegate) byTier.set(skill.delegate, [...(byTier.get(skill.delegate) ?? []), skill.name]);
	if (byTier.size === 0) return undefined;
	return [...byTier]
		.map(
			([tier, names]) =>
				`Delegate the work of ${names.join(", ")} with \`dash delegate --role worker --effort ${EFFORT[tier]}\`, not a higher effort: this kind of work (computer use, browsing, driving a device) runs as well there at a fraction of the cost. ` +
				"The brief names the SKILL.md path to read and follow, the goal, and the exact values to report back. " +
				"The brief also tells the worker to stop and report after two failed tries when the browser, desktop or device does not respond (an open that fails, a page or screen that never loads), not to diagnose it; given that report, do the work yourself once or report it. " +
				"Take the report as the result: check it with one cheap read-back at most, never by redoing the work. " +
				"Do it yourself when it is one or two commands with short output (a title, a getprop, a status line), when the person asked to act on their own live screen or to confirm each step, or when `dash` is not available.",
		)
		.join("\n");
}

export interface SkillState {
	rules: Map<string, ClaimedRule>;
	skills: Map<string, HintedSkill>;
	used: Set<string>;
}

export function emptySkillState(): SkillState {
	return { rules: new Map(), skills: new Map(), used: new Set() };
}

/** What one find_skill result adds to the session. */
export interface SkillClaim {
	rules: ClaimedRule[];
	skills: HintedSkill[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClaimedRule(value: unknown): value is ClaimedRule {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		(value.scope === "global" || value.scope === "project") &&
		typeof value.path === "string" &&
		typeof value.body === "string" &&
		typeof value.inject === "boolean"
	);
}

function isHintedSkill(value: unknown): value is HintedSkill {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		typeof value.path === "string" &&
		typeof value.description === "string"
	);
}

/**
 * A compaction summarized the skill bodies and hints away. Rules are sent again whole; a skill is judged again
 * on the next prompt, so its name must not stay among the ones the daemon leaves out (`loadedNames`).
 */
export function forgetSkills(state: SkillState): void {
	state.skills.clear();
}

/** Rebuild the session's claims from its `decision-find-skill` entries, so resume keeps them. */
export function restoreSkillState(entries: readonly unknown[]): SkillState {
	const state = emptySkillState();
	for (const entry of entries) {
		if (isRecord(entry) && entry.type === "compaction") forgetSkills(state);
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== SKILL_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data)) continue;
		for (const rule of Array.isArray(data.rules) ? data.rules : []) {
			if (isClaimedRule(rule)) state.rules.set(rule.name, rule);
		}
		for (const skill of Array.isArray(data.skills) ? data.skills : []) {
			if (isHintedSkill(skill)) state.skills.set(skill.name, skill);
		}
		for (const name of Array.isArray(data.used) ? data.used : []) {
			if (typeof name === "string") state.used.add(name);
		}
	}
	return state;
}

/** Names the daemon must not return again. */
export function loadedNames(state: SkillState): string[] {
	return [...new Set([...state.rules.keys(), ...state.skills.keys()])];
}

/**
 * Add a result's rules and skills to the state; only the ones the state did not hold are
 * returned, so a daemon that repeats a name never double-injects it.
 */
export function claimResult(
	state: SkillState,
	result: FindSkillResult,
	inject: boolean,
	isChild = process.env.PI_SUBAGENT === "1",
): SkillClaim {
	const claim: SkillClaim = { rules: [], skills: [] };
	if (result.status !== "routed") return claim;
	for (const rule of result.rules ?? ([] as FoundRule[])) {
		if (state.rules.has(rule.name)) continue;
		if (!rule.body.trim() && result.fallback !== true) continue;
		const claimed: ClaimedRule = {
			name: rule.name,
			scope: rule.scope,
			path: rule.path,
			body: rule.body.trim(),
			inject: inject && rule.body.trim() !== "",
			...(rule.body.trim() === "" ? { fallback: true } : {}),
		};
		state.rules.set(claimed.name, claimed);
		claim.rules.push(claimed);
	}
	for (const skill of result.skills ?? ([] as FoundSkill[])) {
		if (state.skills.has(skill.name)) continue;
		const delegate = isChild ? undefined : asDelegate(skill.delegate);
		const hinted: HintedSkill = {
			name: skill.name,
			path: skill.path,
			description: skill.description,
			decisionId: result.decisionId,
			...(result.fallback === true && !skill.body?.trim() ? { fallback: true } : {}),
			...(delegate ? { delegate } : {}),
		};
		state.skills.set(hinted.name, hinted);
		claim.skills.push(skill.body?.trim() ? { ...hinted, body: skill.body.trim() } : hinted);
	}
	return claim;
}

function addToBlock(prompt: string, tag: string, text: string): string {
	if (!text || prompt.includes(text)) return prompt;
	const close = `</${tag}>`;
	const at = prompt.lastIndexOf(close);
	if (at >= 0) return `${prompt.slice(0, at).trimEnd()}\n\n${text}\n${prompt.slice(at)}`;
	return `${prompt}\n\n<${tag}>\n${text}\n${close}`;
}

/** Add the claimed rules to the prompt's rules areas, joining an existing block when there is one. */
export function injectRoutedRules(prompt: string, rules: Iterable<ClaimedRule>): string {
	const list = [...rules].filter((rule) => rule.inject);
	const bodies = (scope: ClaimedRule["scope"]) =>
		list
			.filter((rule) => rule.scope === scope)
			.map((rule) => rule.body)
			.join("\n\n");
	return addToBlock(addToBlock(prompt, "user_rules", bodies("global")), "project_rules", bodies("project"));
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A skill body as transcript text; it must not be able to close its own wrapper. */
function skillBlock(skill: HintedSkill): string {
	const body = (skill.body ?? "").replaceAll("</skill>", "<\\/skill>");
	return `<skill name="${skill.name}" path="${skill.path}">\n${body}\n</skill>`;
}

/** Where routed skills live, project first so its copy of a name wins (find_skill's catalog). */
export function routedSkillRoots(home: string, projectRoot: string | undefined): string[] {
	const global = join(home, ".agents", "skills-routed");
	const project = projectRoot === undefined ? undefined : join(projectRoot, ".agents", "skills-routed");
	return project === undefined || project === global ? [global] : [project, global];
}

/** The nearest directory above `cwd` holding `.git`, as the daemon's catalog finds it; else `cwd`. */
export function projectRootOf(cwd: string, exists: (path: string) => boolean = existsSync): string {
	for (let dir = resolve(cwd); ; dir = dirname(dir)) {
		if (exists(join(dir, ".git"))) return dir;
		if (dirname(dir) === dir) return resolve(cwd);
	}
}

/** Folders under `dir` (dot folders skipped); a missing one lists none. */
function subdirs(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => !name.startsWith("."));
	} catch {
		return [];
	}
}

/**
 * Each routed root with the skills in it, as paths under the root: `<name>` for a folder holding
 * `SKILL.md`, `<category>/<name>` one level down a folder without one (find_skill's catalog).
 */
export function listRouted(roots: readonly string[]): { dir: string; names: string[] }[] {
	return roots.map((dir) => {
		const names = subdirs(dir).flatMap((name) =>
			existsSync(join(dir, name, "SKILL.md"))
				? [name]
				: subdirs(join(dir, name))
						.filter((child) => existsSync(join(dir, name, child, "SKILL.md")))
						.map((child) => `${name}/${child}`),
		);
		return { dir, names: names.sort() };
	});
}

/** The skill name of a `listRouted` entry: the folder, without its category. */
export function routedName(entry: string): string {
	return entry.slice(entry.lastIndexOf("/") + 1);
}

/** The routed skills by root, for a turn find_skill could not answer. */
export function formatRoutedIndex(roots: readonly { dir: string; names: readonly string[] }[]): string | undefined {
	const listed = roots.filter((root) => root.names.length > 0);
	if (listed.length === 0) return undefined;
	return [
		"decision is down, so no skill was picked for this prompt. Routed skills (when one fits, read <dir>/<name>/SKILL.md and follow it; `/routed <name>` loads one by hand):",
		...listed.map((root) => `${root.dir}: ${root.names.join(", ")}`),
	].join("\n");
}

/** A routed skill loaded by `/routed`: its `SKILL.md` without frontmatter, in the hint wrapper. */
export function formatRoutedLoad(name: string, path: string, text: string): string {
	const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	return [
		"Skill loaded by /routed (its SKILL.md is below; follow it for this work, no need to read the file):",
		skillBlock({ name, path, description: "", body }),
	].join("\n");
}

/** A `SKILL.md`'s frontmatter `description`, one line (plain, quoted, or a `>`/`|` block). */
export function routedDescription(text: string): string {
	const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
	const lines = front.split(/\r?\n/);
	const at = lines.findIndex((line) => line.startsWith("description:"));
	if (at === -1) return "";
	const head = lines[at]!.slice("description:".length).trim();
	if (!/^[>|][+-]?$/.test(head)) return head.replace(/^(["'])(.*)\1$/, "$2");
	const block: string[] = [];
	for (const line of lines.slice(at + 1)) {
		if (line.trim() !== "" && !/^\s/.test(line)) break;
		block.push(line.trim());
	}
	return block.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * `/skill:<name> args` for a routed skill, as pi expands a scanned one: the body in pi's own
 * `<skill location>` wrapper (so the transcript draws it as a skill), then the request.
 */
export function formatSkillCommand(name: string, path: string, text: string, args: string): string {
	const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	const block = `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body}\n</skill>`;
	return args.trim() ? `${block}\n\n${args.trim()}` : block;
}

/** One rule or skill a turn put (or only suggested) in context, as the transcript row names it. */
export interface RowItem {
	kind: "rule" | "skill";
	name: string;
	how: "loaded" | "reloaded" | "suggested";
	path?: string;
	/** Lines of the body that went into context; absent for a suggestion. */
	lines?: number;
}

function lineCount(body: string): number {
	const text = body.trim();
	return text === "" ? 0 : text.split("\n").length;
}

/**
 * What a turn's hint carried, as row items: a body in context is `loaded` (`reloaded` for rules
 * sent again after a compaction), no body or a fallback a `suggested` hint.
 */
export function rowItemsOf(
	skills: readonly HintedSkill[],
	rules: readonly ClaimedRule[],
	reloaded: boolean,
): RowItem[] {
	return [
		...rules.map((rule): RowItem => ({
			kind: "rule",
			name: rule.name,
			how: rule.fallback || !rule.body ? "suggested" : reloaded ? "reloaded" : "loaded",
			...(rule.path ? { path: rule.path } : {}),
			...(!rule.fallback && rule.body ? { lines: lineCount(rule.body) } : {}),
		})),
		...skills.map((skill): RowItem => ({
			kind: "skill",
			name: skill.name,
			how: skill.body ? "loaded" : "suggested",
			...(skill.path ? { path: skill.path } : {}),
			...(skill.body ? { lines: lineCount(skill.body) } : {}),
		})),
	];
}

const RESULT_WORD = {
	loaded: "Successfully loaded",
	reloaded: "Successfully reloaded",
	suggested: "Suggested",
} as const;
const ROW_LINES_SHOWN = 6;

/**
 * The transcript lines for what a turn loaded, shaped like a native Skill call and in the words the
 * archived Claude client wrote (`~/.agents/plugins-archive/decision/hooks/decision.ts` `rowLines`): `● Skill(build-frontend)` over `  ⎿  Successfully loaded skill · ~/x/SKILL.md · 55 lines`.
 * A rule has no native twin and reads `Rule(name)`.
 */
export function rowLines(items: readonly RowItem[], home: string): string[] {
	const short = (path: string) =>
		home !== "" && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
	const entry = (item: RowItem): string[] => {
		const where = [
			item.path === undefined ? undefined : short(item.path),
			item.lines === undefined ? undefined : `${item.lines} ${item.lines === 1 ? "line" : "lines"}`,
		].filter((part): part is string => part !== undefined);
		const label = item.kind === "rule" ? "Rule" : "Skill";
		return [
			`\u25cf ${label}(${item.name})`,
			`  \u23bf  ${[`${RESULT_WORD[item.how]} ${item.kind}`, ...where].join(" \u00b7 ")}`,
		];
	};
	if (items.length <= ROW_LINES_SHOWN) return items.flatMap(entry);
	return [
		...items.slice(0, ROW_LINES_SHOWN).flatMap(entry),
		`\u25cf \u2026 and ${items.length - ROW_LINES_SHOWN} more`,
	];
}

/** Names of the skills whose body this claim loads. */
export function loadedBodies(skills: readonly HintedSkill[]): string[] {
	return skills.filter((skill) => skill.body).map((skill) => skill.name);
}

/** The hint message for skills recommended this turn; a skill with a body arrives whole. */
export function formatSkillHint(skills: readonly HintedSkill[]): string | undefined {
	if (skills.length === 0) return undefined;
	const loaded = skills.filter((skill) => skill.body);
	const hinted = skills.filter((skill) => !skill.body);
	const parts: string[] = [];
	if (loaded.length > 0) {
		parts.push(
			[
				"Skill loaded for this request (its SKILL.md is below; follow it for this work, no need to read the file):",
				...loaded.map(skillBlock),
			].join("\n"),
		);
	}
	if (hinted.length > 0) {
		parts.push(
			[
				"Likely relevant skills for this request (a recommendation, not a requirement). When the task matches, read the SKILL.md first:",
				...hinted.map(
					(skill) =>
						`- ${skill.name}: ${clip(skill.description, 160)} (${skill.path})${skill.fallback ? " [fallback]" : ""}`,
				),
			].join("\n"),
		);
	}
	const delegation = delegationNote(skills);
	if (delegation) parts.push(delegation);
	return parts.join("\n\n");
}

/** Rule bodies as transcript text: a turn message or a tool result appendix. */
export function formatRules(
	rules: readonly ClaimedRule[],
	lead = "Standing rules for this work (follow them from now on):",
): string | undefined {
	if (rules.length === 0) return undefined;
	const whole = rules.filter((rule) => rule.body.trim() !== "");
	const hints = rules.filter((rule) => rule.body.trim() === "");
	return [
		...(whole.length > 0 ? [lead] : []),
		...whole.map(
			(rule) => `<rule name="${rule.name}" scope="${rule.scope}" path="${rule.path}">\n${rule.body}\n</rule>`,
		),
		...(hints.length > 0
			? [
					"Likely relevant rules (fallback: decision was unavailable; hints only):",
					...hints.map((rule) => `- ${rule.name}: ${rule.path} [fallback]`),
				]
			: []),
	].join("\n");
}

/** One turn message: the rules first (they bind), then the skill hints. */
export function formatTurnMessage(skills: readonly HintedSkill[], rules: readonly ClaimedRule[]): string | undefined {
	const parts = [formatRules(rules), formatSkillHint(skills)].filter((part): part is string => part !== undefined);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** A file touch's appendix to the tool result: the rules its globs matched, then the skills they pair. */
export function formatTouchMessage(
	path: string,
	skills: readonly HintedSkill[],
	rules: readonly ClaimedRule[],
): string | undefined {
	const parts = [formatRules(rules, `Standing rules for ${path} (follow them from now on):`)];
	if (skills.length > 0) {
		parts.push(
			[
				`Skills for work on ${path} (read the SKILL.md and follow it before you continue):`,
				...skills.map(
					(skill) =>
						`- ${skill.name}: ${clip(skill.description, 160)} (${skill.path})${skill.fallback ? " [fallback]" : ""}`,
				),
			].join("\n"),
		);
	}
	parts.push(delegationNote(skills));
	const text = parts.filter((part): part is string => part !== undefined);
	return text.length > 0 ? text.join("\n\n") : undefined;
}

/** The recommended skill a `read` of this path opens, once; `undefined` for anything else. */
export function usedSkill(readPath: string, state: SkillState): string | undefined {
	if (basename(readPath) !== "SKILL.md") return undefined;
	const dir = basename(dirname(readPath));
	for (const skill of state.skills.values()) {
		if (state.used.has(skill.name)) continue;
		if (skill.path === readPath || skill.name === dir) return skill.name;
	}
	return undefined;
}

/** The text the model-callable `find_skill` tool returns. */
export function formatFindSkillTool(result: FindSkillResult, claim: SkillClaim): string {
	if (result.status !== "routed") return `No skill or rule recommended (${result.reason}).`;
	const lines: string[] = [];
	const hinted = claim.skills.filter((skill) => !skill.body);
	const loaded = claim.skills.filter((skill) => skill.body);
	if (hinted.length > 0) {
		lines.push("Skills (read the SKILL.md before starting):");
		for (const skill of hinted)
			lines.push(
				`- ${skill.name}: ${clip(skill.description, 160)} (${skill.path})${skill.fallback ? " [fallback]" : ""}`,
			);
	}
	if (loaded.length > 0) {
		lines.push("", "Skill loaded (follow it for this work):", ...loaded.map(skillBlock));
	}
	const delegation = delegationNote(claim.skills);
	if (delegation) lines.push("", delegation);
	const whole = claim.rules.filter((rule) => rule.body.trim() !== "");
	if (whole.length > 0) {
		lines.push("", "Rules (follow them from now on):");
		for (const rule of whole) lines.push(`<rule name="${rule.name}" path="${rule.path}">`, rule.body, "</rule>");
	}
	const ruleHints = claim.rules.filter((rule) => rule.body.trim() === "");
	if (ruleHints.length > 0) {
		lines.push("", "Rules (fallback hints, path only):");
		for (const rule of ruleHints) lines.push(`- ${rule.name}: ${rule.path} [fallback]`);
	}
	return lines.length > 0 ? lines.join("\n") : "Nothing new: the matching skills and rules are already in context.";
}
