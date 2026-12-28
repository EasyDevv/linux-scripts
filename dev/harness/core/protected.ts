/**
 * Folders an agent may read but not change, held by the kernel instead of by reading the command.
 *
 * A gate that looks at the command text cannot see `python3 - <<E … open(path, "w")` or a script file, so the
 * agent finds the wall only after it has already written past it. Here every shell command runs in a mount
 * namespace where those folders are read-only (`bwrap --ro-bind`, as Codex and Claude Code do on Linux), and
 * `protectedNote` names them in the prompt so nothing is planned inside them.
 *
 * A guard against mistakes, not a security boundary: a command that needs the real user id (`sudo`, `ssh`,
 * `podman`, a git remote) cannot run in a user namespace and runs outside it, behind the text gate only.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface Protection {
	/** Absolute read-only folders and files, outermost only. */
	dirs: string[];
	/** Paths under them the person opened. */
	grants: string[];
}

/** Paths the person opened for this conversation (`dash ask --allow-write`), as the dashboard hands them over. */
export function grantsFromEnv(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	return (env.DASH_WRITE_GRANTS ?? "")
		.split("\n")
		.filter((path) => path.trim() !== "")
		.map((path) => resolve(cwd, path));
}

export function isGranted(path: string, grants: readonly string[]): boolean {
	return grants.some((grant) => {
		const rel = relative(grant, path);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
}

/** The outermost folders of `cwd`'s repository that `denied` closes; a denied file in an open folder stands alone. */
export function protectedDirs(cwd: string, denied: (absolute: string) => boolean): string[] {
	const git = (args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const root = git(["rev-parse", "--show-toplevel"]).stdout?.trim();
	if (!root) return [];
	const listed = git(["ls-files", "-z", "-co", "--exclude-standard", "--full-name", root]).stdout ?? "";
	const closed = new Map<string, boolean>();
	const isClosed = (dir: string): boolean => {
		const known = closed.get(dir);
		if (known !== undefined) return known;
		const value = denied(join(dir, "any-file"));
		closed.set(dir, value);
		return value;
	};
	const found = new Set<string>();
	for (const file of listed.split("\0")) {
		if (!file) continue;
		const absolute = join(root, file);
		let dir = dirname(absolute);
		if (!isClosed(dir)) continue;
		while (dir !== root && isClosed(dirname(dir))) dir = dirname(dir);
		found.add(dir);
	}
	return [...found].sort();
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
/** Commands that need the real user id or its keys: a user namespace breaks `sudo`, `ssh` and rootless `podman`. */
const OUTSIDE =
	/(?:^|[\s;&|(`'"/])(?:sudo|doas|pkexec|ssh|scp|sftp|rsync|bwrap|podman|buildah|distrobox|git\s+(?:-C\s+\S+\s+)?(?:push|pull|fetch|clone|ls-remote|submodule))(?=$|[\s;&|)`'"])/;

let usable: boolean | undefined;
function hasBwrap(): boolean {
	usable ??= spawnSync("bwrap", ["--dev-bind", "/", "/", "--", "true"]).status === 0;
	return usable;
}

/** `command` with the protected folders mounted read-only, or unchanged when it cannot or need not be. */
export function sandboxed(command: string, { dirs, grants }: Protection): string {
	const closed = dirs.filter((dir) => existsSync(dir) && !isGranted(dir, grants));
	if (closed.length === 0 || OUTSIDE.test(command) || !hasBwrap()) return command;
	const open = grants.filter((path) => existsSync(path) && isGranted(path, closed));
	const mounts = [
		...closed.map((dir) => `--ro-bind ${quote(dir)} ${quote(dir)}`),
		...open.map((path) => `--bind ${quote(path)} ${quote(path)}`),
	];
	return `exec bwrap --dev-bind / / ${mounts.join(" ")} -- bash -c ${quote(command)}`;
}

/** What the agent is told before it plans anything. */
export function protectedNote(cwd: string, { dirs, grants }: Protection, inThread: boolean): string {
	const names = dirs.filter((dir) => !isGranted(dir, grants)).map((dir) => relative(cwd, dir) || ".");
	if (names.length === 0) return "";
	const ask = inThread
		? '`dash ask --allow-write <path> "<why>"` and end your turn'
		: "ask the person to type `/allow-write <path>`";
	return [
		`Read-only folders: ${names.join(", ")}`,
		"Every tool and every script you run gets `Read-only file system` there. Plan the change outside them from the start (a wrapper, a call site, a theme rule); do not try another way in.",
		`Only when the task cannot be done otherwise: ${ask}.`,
	].join("\n");
}

const EROFS = /Read-only file system|EROFS/;
/** sudo called from inside a script: the mount namespace strips setuid, and the command text did not show it. */
const NO_SUDO = /sudo:.*(?:no new privileges|must be owned by uid 0)/;
/** Rootless podman called from inside a script: it cannot map its user ids in a nested namespace. */
const NO_PODMAN = /new[ug]idmap.*(?:Could not set caps|Operation not permitted)/;
/** Why a command failed, when it ran into one of the folders or into the namespace itself. */
export function readOnlyHint(output: string, cwd: string, protection: Protection, inThread: boolean): string {
	if (NO_SUDO.test(output))
		return "A script called sudo inside the read-only sandbox. Run its sudo command directly (`sudo …`): it then runs outside, and the person is asked for the password in the dashboard.";
	if (NO_PODMAN.test(output))
		return "A script called podman inside the read-only sandbox, where it cannot map user ids. Run its podman command directly (`podman …`): it then runs outside. `podman system migrate` or a reboot does not help.";
	return EROFS.test(output) ? protectedNote(cwd, protection, inThread) : "";
}
