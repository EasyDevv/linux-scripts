import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput } from "../lib/io.ts";
import { loadState } from "../lib/state.ts";
import { handlePreTool, workerPreTool } from "./pre-tool.ts";

let stateDir = "";
let workDir = "";
let prevState: string | undefined;

beforeEach(() => {
	prevState = process.env.AGY_BRIDGE_STATE;
	stateDir = mkdtempSync(join(tmpdir(), "agy-pre-tool-state-"));
	workDir = mkdtempSync(join(tmpdir(), "agy-pre-tool-work-"));
	process.env.AGY_BRIDGE_STATE = stateDir;
});

afterEach(() => {
	if (prevState === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevState;
	rmSync(stateDir, { recursive: true, force: true });
	rmSync(workDir, { recursive: true, force: true });
});

function makeInput(name: string, args: Record<string, unknown>, conversationId = "conv-pre"): HookInput {
	return {
		hookEventName: "PreToolUse",
		conversationId,
		cwd: workDir,
		toolCall: { id: "call_1", name, args },
	};
}

describe("pre-tool", () => {
	test("sudo runs without agy's hidden terminal, so it asks in the dashboard; a worker may not call it", async () => {
		const sudo = makeInput("run_command", { CommandLine: "sudo id -u" });
		const out = (await handlePreTool(sudo)) as { overwrite?: { CommandLine?: string } };
		expect(out.overwrite?.CommandLine).toContain("exec setsid --wait bash -c 'sudo id -u'");
		expect(await workerPreTool(sudo)).toMatchObject({ decision: "deny" });
	});

	test("a read-only folder is closed to the file tools and to shell scripts, for a worker too", async () => {
		const locked = join(workDir, "src/lib/components/ui");
		mkdirSync(locked, { recursive: true });
		writeFileSync(join(locked, "a.ts"), "base\n");
		spawnSync("git", ["init", "-q"], { cwd: workDir });
		const edit = makeInput("edit_file", { Path: join(locked, "a.ts"), Target: "a", Replacement: "b" });
		const shell = makeInput("run_command", { CommandLine: "python3 fix.py" });
		for (const run of [handlePreTool, workerPreTool]) {
			expect(await run(edit)).toMatchObject({ decision: "deny" });
			const out = (await run(shell)) as { overwrite?: { CommandLine?: string } };
			expect(out.overwrite?.CommandLine).toContain(`--ro-bind '${locked}'`);
			expect(await run(makeInput("write_file", { Path: join(workDir, "b.ts"), Content: "" }))).toEqual({});
		}
	});

	test("denies a whole-home search and rewrites pkill -f in-process", async () => {
		expect(await handlePreTool(makeInput("run_command", { CommandLine: "find ~ -name x" }))).toMatchObject({
			decision: "deny",
		});
		expect(await handlePreTool(makeInput("run_command", { CommandLine: "pkill -f vite" }))).toEqual({
			overwrite: { CommandLine: "pkill -A -f vite" },
		});
		expect(loadState("conv-pre").pending).toHaveLength(1);
	});

	test("makes zero decision HTTP calls for bash, read, edit, and write", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits += 1;
				return Response.json({ status: "routed", action: "none" });
			},
		});
		const prevUrl = process.env.DECISION_URL;
		process.env.DECISION_URL = `http://127.0.0.1:${server.port}`;
		try {
			writeFileSync(join(workDir, "exists.txt"), "ok\n");
			expect(await handlePreTool(makeInput("run_command", { CommandLine: "ls" }))).toEqual({});
			expect(await handlePreTool(makeInput("read_file", { Path: "exists.txt" }))).toEqual({});
			expect(await handlePreTool(makeInput("read_file", { Path: "missing.txt" }))).toEqual({});
			expect(await handlePreTool(makeInput("write_file", { Path: "new.txt", Content: "hi" }))).toEqual({});
			expect(hits).toBe(0);
			const state = loadState("conv-pre");
			expect(state.pending).toEqual([]);
			expect(state.notices).toEqual([]);
		} finally {
			if (prevUrl === undefined) delete process.env.DECISION_URL;
			else process.env.DECISION_URL = prevUrl;
			await server.stop(true);
		}
	});
});
