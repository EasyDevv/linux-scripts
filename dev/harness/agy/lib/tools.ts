/**
 * agy tool calls ↔ the decision daemon's tool contract (CONTRACTS.md › agy client):
 * `run_command {CommandLine}` → `bash {command}`, `read_file {Path}` → `read {path}`,
 * `edit_file {Path, Target, Replacement}` → `edit {path, oldText, newText}`, `write_file {Path, Content}`
 * → `write {path, content}`. A daemon `rewrite` maps back to agy's keys for PreToolUse `overwrite`.
 */
import type { ToolCall } from "./io.ts";

export interface DaemonCall {
	tool: "bash" | "read" | "edit" | "write";
	args: Record<string, unknown>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export function toDaemon(call: ToolCall | undefined): DaemonCall | undefined {
	if (!call) return undefined;
	const a = call.args ?? {};
	switch (call.name) {
		case "run_command": {
			const command = str(a.CommandLine);
			return command === undefined ? undefined : { tool: "bash", args: { command } };
		}
		case "read_file":
		case "view_file": {
			const path = str(a.Path) ?? str(a.AbsolutePath);
			return path === undefined ? undefined : { tool: "read", args: { path } };
		}
		case "edit_file": {
			const path = str(a.Path);
			if (path === undefined) return undefined;
			return { tool: "edit", args: { path, oldText: str(a.Target) ?? "", newText: str(a.Replacement) ?? "" } };
		}
		case "write_file": {
			const path = str(a.Path);
			return path === undefined ? undefined : { tool: "write", args: { path, content: str(a.Content) ?? "" } };
		}
		default:
			return undefined;
	}
}

/** The file a path tool touches, or undefined. */
export function pathOf(call: ToolCall | undefined): string | undefined {
	const mapped = toDaemon(call);
	return mapped && mapped.tool !== "bash" ? str(mapped.args.path) : undefined;
}

/** Whether the call changes a file (edit or write). */
export function isEdit(call: ToolCall | undefined): boolean {
	const tool = toDaemon(call)?.tool;
	return tool === "edit" || tool === "write";
}

/** A daemon `rewrite` (the whole arg set in daemon keys) as agy `overwrite` keys; only keys that map. */
export function toOverwrite(call: ToolCall, daemonArgs: Record<string, unknown>): Record<string, unknown> | undefined {
	const out: Record<string, unknown> = {};
	if (call.name === "run_command" && typeof daemonArgs.command === "string") out.CommandLine = daemonArgs.command;
	if (call.name !== "run_command") {
		const path = str(daemonArgs.path) ?? str(daemonArgs.file_path);
		if (path !== undefined)
			out[call.name === "view_file" && "AbsolutePath" in call.args ? "AbsolutePath" : "Path"] = path;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}
