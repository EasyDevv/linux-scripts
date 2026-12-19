import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LintResult } from "../../../lint/lint-files.ts";
import type { HookInput } from "../lib/io.ts";
import { emptyState, loadState, saveState } from "../lib/state.ts";
import { handleStop, type LintRunner, MAX_REASON_CHARS } from "./stop.ts";

let stateRoot = "";
const prevStateEnv = process.env.AGY_BRIDGE_STATE;

function makeInput(overrides: Partial<HookInput> = {}): HookInput {
	return {
		hookEventName: "Stop",
		conversationId: "conv-stop-test",
		cwd: "/tmp/proj",
		terminationReason: "NO_TOOL_CALL",
		continuationActive: false,
		fullyIdle: true,
		error: "",
		...overrides,
	};
}

function finding(output = "src/a.ts:1:1 error unused var"): LintResult {
	return { name: "dlint", cwd: "/tmp/proj", code: 1, killed: false, output };
}

function clean(): LintResult {
	return { name: "dlint", cwd: "/tmp/proj", code: 0, killed: false, output: "" };
}

beforeEach(() => {
	stateRoot = mkdtempSync(join(tmpdir(), "agy-stop-test-"));
	process.env.AGY_BRIDGE_STATE = stateRoot;
});

afterEach(() => {
	if (prevStateEnv === undefined) delete process.env.AGY_BRIDGE_STATE;
	else process.env.AGY_BRIDGE_STATE = prevStateEnv;
	rmSync(stateRoot, { recursive: true, force: true });
});

describe("handleStop", () => {
	test("findings return continue once, set lintAsked, and clear edited", () => {
		saveState("conv-stop-test", {
			...emptyState(),
			edited: ["/tmp/proj/src/a.ts", "/tmp/proj/src/a.ts"],
		});

		let calls: { cwd: string; paths: string[] }[] = [];
		const runner: LintRunner = (req) => {
			calls.push(req);
			return [finding()];
		};

		const first = handleStop(makeInput(), runner);
		expect(calls).toEqual([{ cwd: "/tmp/proj", paths: ["/tmp/proj/src/a.ts"] }]);
		expect(first.decision).toBe("continue");
		expect("reason" in first && first.reason).toContain("auto-lint remaining: dlint --write");
		expect("reason" in first && first.reason).toContain("src/a.ts:1:1 error unused var");

		const afterFirst = loadState("conv-stop-test");
		expect(afterFirst.lintAsked).toBe(true);
		expect(afterFirst.edited).toEqual([]);

		// Second stop in a row does not lint or continue
		saveState("conv-stop-test", { ...afterFirst, edited: ["/tmp/proj/src/b.ts"] });
		calls = [];
		const second = handleStop(makeInput(), runner);
		expect(second).toEqual({});
		expect(calls).toEqual([]);
		expect(loadState("conv-stop-test").edited).toEqual([]);
	});

	test("continuationActive=true returns {} without linting and clears edited", () => {
		saveState("conv-stop-test", { ...emptyState(), edited: ["/tmp/proj/src/a.ts"] });
		let called = false;
		const runner: LintRunner = () => {
			called = true;
			return [finding()];
		};

		const out = handleStop(makeInput({ continuationActive: true }), runner);
		expect(out).toEqual({});
		expect(called).toBe(false);
		expect(loadState("conv-stop-test").edited).toEqual([]);
	});

	test("no edits returns {} and does not run lint", () => {
		saveState("conv-stop-test", emptyState());
		let called = false;
		const runner: LintRunner = () => {
			called = true;
			return [finding()];
		};

		expect(handleStop(makeInput(), runner)).toEqual({});
		expect(called).toBe(false);
	});

	test("non-NO_TOOL_CALL terminationReason returns {} without linting and clears edited", () => {
		saveState("conv-stop-test", { ...emptyState(), edited: ["/tmp/proj/src/a.ts"] });
		let called = false;
		const runner: LintRunner = () => {
			called = true;
			return [finding()];
		};

		expect(handleStop(makeInput({ terminationReason: "USER_CANCELED" }), runner)).toEqual({});
		expect(called).toBe(false);
		expect(loadState("conv-stop-test").edited).toEqual([]);
	});

	test("clean lint returns {}, clears edited, leaves lintAsked false", () => {
		saveState("conv-stop-test", { ...emptyState(), edited: ["/tmp/proj/src/a.ts"] });
		const out = handleStop(makeInput(), () => [clean()]);
		expect(out).toEqual({});
		const state = loadState("conv-stop-test");
		expect(state.edited).toEqual([]);
		expect(state.lintAsked).toBe(false);
	});

	test("long diagnostics are truncated at 8000 chars", () => {
		saveState("conv-stop-test", { ...emptyState(), edited: ["/tmp/proj/src/a.ts"] });
		const out = handleStop(makeInput(), () => [finding("x".repeat(12_000))]);
		expect(out.decision).toBe("continue");
		expect("reason" in out ? out.reason.length : 0).toBe(MAX_REASON_CHARS);
		expect("reason" in out && out.reason.endsWith("…")).toBe(true);
	});
});
