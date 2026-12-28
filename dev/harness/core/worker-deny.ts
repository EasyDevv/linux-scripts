/**
 * The shared worker safety policy (plan 261222 §4.2): commands a delegated worker (`PI_SUBAGENT=1`,
 * pi or agy) never runs. A guard against mistakes, not a security boundary.
 *
 * Denied: `rm` recursive + force (any flag order or spelling), `sudo` / `doas` (a password prompt
 * calls a person), and `git push | reset | stash | checkout | restore | clean`.
 *
 * A command is checked unit by unit: split on `&& || ; | &` and newlines outside quotes, with
 * `sh|bash|zsh|dash|ksh -c '…'` and `eval '…'` scripts checked as nested commands, and wrapper
 * prefixes (`env A=1`, `command`, `nohup`, `time`, `nice`, `timeout 5`, `xargs`, `exec`) skipped.
 */

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const GIT_DENIED = new Set(["push", "reset", "stash", "checkout", "restore", "clean"]);
/** Wrappers that run their argument words as a command; the value is how many option words they take. */
const WRAPPERS = new Set(["command", "nohup", "time", "exec", "builtin", "xargs", "stdbuf", "unbuffer"]);

/** Split on unquoted `&& || ; | &` and newlines; quotes and backslash escapes are kept as written. */
export function splitUnits(command: string): string[] {
	const units: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] as string;
		if (quote) {
			current += ch;
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				current += command[++i];
			} else if (ch === quote) {
				quote = undefined;
			}
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
			if (current.trim()) units.push(current.trim());
			current = "";
			continue;
		}
		if (ch === "`") {
			if (current.trim()) units.push(current.trim());
			current = "";
			continue;
		}
		if (ch === "$" && command[i + 1] === "(") {
			if (current.trim()) units.push(current.trim());
			current = "";
			i++;
			continue;
		}
		current += ch;
	}
	if (current.trim()) units.push(current.trim());
	return units;
}

/** Shell words of one unit with quotes removed (no expansion). */
export function words(unit: string): string[] {
	const out: string[] = [];
	let word = "";
	let started = false;
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < unit.length; i++) {
		const ch = unit[i] as string;
		if (quote) {
			if (ch === quote) quote = undefined;
			else if (ch === "\\" && quote === '"' && i + 1 < unit.length) word += unit[++i];
			else word += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
			continue;
		}
		if (ch === "\\" && i + 1 < unit.length) {
			word += unit[++i];
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) out.push(word);
			word = "";
			started = false;
			continue;
		}
		word += ch;
		started = true;
	}
	if (started) out.push(word);
	return out;
}

/** The words after wrapper prefixes, env assignments, and a leading path on the program name. */
export function program(all: string[]): string[] {
	let rest = all;
	for (;;) {
		const head = rest[0];
		if (head === undefined) return rest;
		const name = head.split("/").pop() ?? head;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
			rest = rest.slice(1);
		} else if (name === "env") {
			rest = rest.slice(1);
			while (rest[0]?.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? "")) rest = rest.slice(1);
		} else if (name === "timeout" || name === "nice") {
			rest = rest.slice(1);
			while (rest[0]?.startsWith("-")) rest = rest.slice(1);
			if (name === "timeout" && rest[0] !== undefined) rest = rest.slice(1);
		} else if (WRAPPERS.has(name)) {
			rest = rest.slice(1);
			while (rest[0]?.startsWith("-")) rest = rest.slice(1);
		} else {
			return [name, ...rest.slice(1)];
		}
	}
}

function rmIsRecursiveForce(args: string[]): boolean {
	let recursive = false;
	let force = false;
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--recursive") recursive = true;
		else if (arg === "--force") force = true;
		else if (/^-[A-Za-z]+$/.test(arg)) {
			if (/[rR]/.test(arg)) recursive = true;
			if (arg.includes("f")) force = true;
		}
	}
	return recursive && force;
}

/** The git subcommand after global options (`-C dir`, `-c k=v`, `--git-dir=…`). */
function gitSubcommand(args: string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return arg;
	}
	return undefined;
}

function unitReason(unit: string, depth: number): string | undefined {
	const [name, ...args] = program(words(unit));
	if (name === undefined) return undefined;
	if (SHELLS.has(name) || name === "eval") {
		const script = name === "eval" ? args.join(" ") : args[args.indexOf("-c") + 1];
		if ((name === "eval" || args.includes("-c")) && script && depth < 4) return reasonAt(script, depth + 1);
		return undefined;
	}
	if (name === "sudo" || name === "doas") return `${name}: a worker never asks a person for a password`;
	if (name === "rm" && rmIsRecursiveForce(args)) return "rm -rf: a worker never force-deletes recursively";
	if (name === "git") {
		const sub = gitSubcommand(args);
		if (sub && GIT_DENIED.has(sub)) return `git ${sub}: a worker never changes branches, history, or the remote`;
	}
	return undefined;
}

function reasonAt(command: string, depth: number): string | undefined {
	for (const unit of splitUnits(command)) {
		const reason = unitReason(unit, depth);
		if (reason) return reason;
	}
	return undefined;
}

/** Why a delegated worker may not run `command`, or undefined when it may. */
export function workerDenyReason(command: string): string | undefined {
	const reason = reasonAt(command, 0);
	return reason ? `worker policy: ${reason}. Report the need to the orchestrator instead.` : undefined;
}
