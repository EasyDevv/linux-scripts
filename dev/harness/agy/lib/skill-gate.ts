/**
 * Routed-skill gate. agy lists every routed skill to the model (plugin.json `skills`), but pi's rule is
 * that a routed skill reaches the model only through decision. agy loads a skill by reading its
 * `SKILL.md` (`read_file`), so PreToolUse denies that read unless the skill is open for this session:
 * - decision claimed it (find_skill on a prompt or a file touch: `state.skills`), or
 * - the person typed `/<name>` (manual use), or
 * - decision was down when the turn was routed (fail-open, like pi's fallback hints).
 * Manual skills (`~/.agents/skills`), orchestration skills (`~/.agents/orchestration/skills`), and other files in a skill folder are never gated.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { projectRootOf } from "../../core/skills.ts";
import type { BridgeState } from "./state.ts";

export const GATE_MARKER = "[decision:skills]";

function real(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Roots whose skills are routed: global routed, the shared optional library, the project's routed. */
export function routedRoots(cwd: string, home: string): string[] {
	const roots = [join(home, ".agents", "skills-routed"), join(home, ".agents", "skills-optional")];
	const project = projectRootOf(cwd);
	if (resolve(project) !== resolve(home)) roots.push(join(project, ".agents", "skills-routed"));
	return roots.map(real);
}

/** The routed skill a path opens (its folder name), or undefined when the path is not a routed SKILL.md. */
export function routedSkillOf(path: string, cwd: string, home: string): string | undefined {
	if (basename(path) !== "SKILL.md") return undefined;
	const file = real(resolve(cwd, path));
	return routedRoots(cwd, home).some((root) => file.startsWith(`${root}/`)) ? basename(dirname(file)) : undefined;
}

/** `/name` or `/name args` typed by the person this turn. */
export function typedCommand(lastUserInput: string | undefined): string | undefined {
	const match = /^\/([A-Za-z0-9_.:-]+)(?:\s|$)/.exec((lastUserInput ?? "").trim());
	if (!match) return undefined;
	const name = match[1] as string;
	return name.slice(name.lastIndexOf(":") + 1);
}

export interface GateInput {
	path: string;
	cwd: string;
	home: string;
	lastUserInput?: string;
}

/** The deny reason, or undefined when the read may run. */
export function gateRead(input: GateInput, state: BridgeState): string | undefined {
	const name = routedSkillOf(input.path, input.cwd, input.home);
	if (name === undefined) return undefined;
	if (state.decisionDown === true) return undefined;
	if (typedCommand(input.lastUserInput) === name) return undefined;
	const file = real(resolve(input.cwd, input.path));
	if (state.skills.some((skill) => skill.name === name || real(skill.path) === file)) return undefined;
	return `${GATE_MARKER} ${name} is a routed skill that decision did not pick for this request, so it stays closed. Work with the skills decision suggested (or none); the person can load it with /${name}.`;
}

/** SKILL.md paths a shell command names (`cat …/SKILL.md`), so the gate also covers shell reads. */
export function skillPathsIn(command: string): string[] {
	return [...command.matchAll(/(?:^|[\s'"=])((?:~|\.{0,2})?\/?[^\s'"|;&<>]*SKILL\.md)\b/g)].map((m) => m[1] as string);
}

/** Expand a leading `~/` against home. */
export function expandHome(path: string, home: string): string {
	return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
