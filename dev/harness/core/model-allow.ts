/**
 * The person's model list (`~/.pi/agent/model-filter.json`, edited in the dashboard's Settings › Models) as a
 * gate for agents: which model may run, and which shell commands or writes would get around the list.
 *
 * The rules match the server's (`dashboard/apps/server/src/pi_models.rs`): a provider with a list runs only
 * what it names, an empty list runs nothing, a provider with no list stays whole unless its calls are billed one
 * by one, `enabled: false` allows all.
 * An unreadable file refuses only the providers billed per use. A guard against an agent's own choices, not a
 * security boundary.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { program, splitUnits, words } from "./worker-deny.ts";

export interface ModelList {
	enabled: boolean;
	providers: Record<string, string[]>;
}

/** Billed per call from prepaid credit (the server's `quota_source`). */
const METERED = new Set(["openrouter", "lithosai"]);
/** The provider whose free models the dashboard may keep listed (`includeFree`). */
const FREE_PROVIDER = "opencode-go";
const LIST_FILE = "model-filter.json";
const EFFORT = /[:-](off|none|minimal|low|medium|high|xhigh|max)$/;
const WHERE = "The person chooses the models in the dashboard, Settings › Models.";

function readJson(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

/** The list on disk; undefined when it cannot be read. */
export function readModelList(home = homedir()): ModelList | undefined {
	try {
		const list = readJson(join(home, ".pi/agent", LIST_FILE)) as Partial<ModelList>;
		if (typeof list.enabled !== "boolean") return undefined;
		return { enabled: list.enabled, providers: list.providers ?? {} };
	} catch {
		return undefined;
	}
}

function freeStaysListed(home: string): boolean {
	try {
		return (readJson(join(home, ".local/state/dashboard", LIST_FILE)) as { includeFree?: boolean }).includeFree ?? true;
	} catch {
		return true;
	}
}

/** Whether `provider` may run `id`. `free`: the catalog prices it at zero. */
export function allowsModel(
	list: ModelList | undefined,
	provider: string,
	id: string,
	free = false,
	home = homedir(),
): boolean {
	if (!list) return !METERED.has(provider);
	if (!list.enabled) return true;
	const named = list.providers[provider];
	if (named ? named.includes(id) : !METERED.has(provider)) return true;
	return provider === FREE_PROVIDER && (free || id.endsWith("-free")) && freeStaysListed(home);
}

export const refusal = (model: string): string =>
	`${model} is not in the model list, so it does not run. ${WHERE} Do not look for another way to reach it.`;

const valuesOf = (args: string[], names: string[]): string[] =>
	args.flatMap((arg, at) => {
		if (names.includes(arg)) return args[at + 1] === undefined ? [] : [args[at + 1] as string];
		const name = names.find((option) => option.startsWith("--") && arg.startsWith(`${option}=`));
		return name ? [arg.slice(name.length + 1)] : [];
	});

function unitReason(unit: string, list: ModelList | undefined, depth: number): string | undefined {
	const [name, ...args] = program(words(unit));
	if (name === undefined) return undefined;
	if (["sh", "bash", "zsh", "dash", "ksh", "fish", "eval"].includes(name)) {
		const script = name === "eval" ? args.join(" ") : args[args.findIndex((arg) => /^-[a-z]*c$/.test(arg)) + 1];
		const nested = name === "eval" || args.some((arg) => /^-[a-z]*c$/.test(arg));
		return nested && script && depth < 4 ? commandReason(script, list, depth + 1) : undefined;
	}
	if (name === "agy") {
		const model = valuesOf(args, ["--model", "-m"]).find((id) => !allowsModel(list, "agy", id.replace(EFFORT, "")));
		return model && refusal(model);
	}
	if (name !== "pi" && name !== "pi-bolt") return undefined;
	const provider = valuesOf(args, ["--provider"]).at(-1);
	/* Without its extensions pi has no gate of its own (`model-allow`), so the command must say an allowed model. */
	const bare = args.some((arg) => arg === "-ne" || arg === "--no-extensions");
	const models = valuesOf(args, ["--model", "--models"]).flatMap((value) => value.split(","));
	for (const model of models) {
		const full = provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
		const slash = full.indexOf("/");
		const exact = slash > 0 && !full.includes("$");
		const allowed =
			exact &&
			[full, full.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "")].some((ref) =>
				allowsModel(list, ref.slice(0, slash), ref.slice(slash + 1)),
			);
		if (exact && !allowed) return refusal(full);
		if (!exact && bare) return `Name the model as provider/id when pi runs without its extensions. ${WHERE}`;
	}
	if (bare && models.length === 0 && provider && METERED.has(provider))
		return `Name the model as provider/id when pi runs without its extensions. ${WHERE}`;
	return undefined;
}

const RUNS_CODE = /\b(curl|wget|https?ie|python3?|node|bun|deno)\b/;
const PAID_CALL =
	/(openrouter\.ai\/api\/(v1\/)?|api\.lithosai\.cloud\/v1\/)(chat\/completions|completions|responses|messages)\b/;
const CHANGES_LIST =
	/>|\b(tee|cp|mv|rm|trash-put|ln|install|truncate|sponge|dd|python3?|node|bun|deno|perl)\b|\bsed\b.*\s-i/;
const SENDS = /\bPUT\b|\s(-d|--data\S*|--json|-T)\b/;

/** Why a shell command may not run, or undefined. */
export function commandReason(command: string, list = readModelList(), depth = 0): string | undefined {
	if (command.includes(LIST_FILE) && CHANGES_LIST.test(command.replace(/[0-9]?>(&[0-9]|\s*\/dev\/null)/g, "")))
		return `The model list is the person's to change. ${WHERE}`;
	if (command.includes("/api/pi/model-filter") && SENDS.test(command))
		return `The model list is the person's to change. ${WHERE}`;
	if (PAID_CALL.test(command) && RUNS_CODE.test(command))
		return `A direct call to a pay-per-use API goes around the model list. Use \`dash delegate\`. ${WHERE}`;
	for (const unit of splitUnits(command)) {
		const reason = unitReason(unit, list, depth);
		if (reason) return reason;
	}
	return undefined;
}

/** Why an agent may not write `path`, or undefined. */
export function writeReason(path: string): string | undefined {
	return basename(path) === LIST_FILE && /\.pi\/agent\/|\.local\/state\/dashboard\//.test(path)
		? `The model list is the person's to change. ${WHERE}`
		: undefined;
}
