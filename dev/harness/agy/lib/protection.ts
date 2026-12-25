/** pi's `permission.pathWrite` for agy: the same read-only folders, from the same config. */
import { homedir } from "node:os";
import { DEFAULT_PERMISSION, loadOverlayConfig } from "../../../../../../../.pi/agent/extensions/lib/config.ts";
import { absolutePath, lastPathWrite } from "../../../../../../../.pi/agent/extensions/permissions/match.ts";
import { asksInDashboard } from "../../core/askpass.ts";
import { grantsFromEnv, isGranted, protectedDirs, protectedNote, sandboxed } from "../../core/protected.ts";
import type { DaemonCall } from "./tools.ts";

const inThread = () => Boolean(process.env.DASH_THREAD_ID);

function closes(cwd: string): (path: string) => boolean {
	const { pathWrite = {} } = loadOverlayConfig(cwd).permission ?? DEFAULT_PERMISSION;
	return (path) => lastPathWrite(cwd, path, pathWrite, homedir()) === "deny";
}

/** A refusal for a file tool, or the shell command to run instead. */
export function protect(call: DaemonCall, cwd: string): { reason: string } | { command: string } | undefined {
	const denied = closes(cwd);
	const grants = grantsFromEnv(cwd);
	if (call.tool === "bash") {
		const command = String(call.args.command);
		const run = asksInDashboard(sandboxed(command, { dirs: protectedDirs(cwd, denied), grants }));
		return run === command ? undefined : { command: run };
	}
	if (call.tool === "read") return undefined;
	const path = absolutePath(cwd, String(call.args.path), homedir());
	if (!denied(path) || isGranted(path, grants)) return undefined;
	return { reason: `${path} is read-only. ${protectionNote(cwd)}`.trim() };
}

export function protectionNote(cwd: string): string {
	const protection = { dirs: protectedDirs(cwd, closes(cwd)), grants: grantsFromEnv(cwd) };
	/* agy has no /allow-write: outside a Thread the person changes pathWrite in ~/.pi/agent/config.jsonc. */
	return protectedNote(cwd, protection, inThread()).replace(
		"ask the person to type `/allow-write <path>`",
		"ask the person to make the change or to open the path in ~/.pi/agent/config.jsonc",
	);
}
