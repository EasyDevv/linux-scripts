import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatSummary,
	maybeRefresh,
	readSummary,
	REFRESH_INTERVAL_SECS,
	settingsKey,
	type RoutingSummary,
	SUMMARY_MAX_BYTES,
} from "./routing-summary.ts";

const NOW = 1_800_000_000;

function fixture(generatedAt = NOW - 60): RoutingSummary {
	return {
		generatedAt,
		bindings: { worker: "worker", lead: "@main" },
		reviewPolicy: { mode: "manual", rebuttal: "main_orchestrator" },
		main: {
			status: "ok",
			routes: [
				{ harness: "agy", model: "claude-opus-5-5", effort: "high", account: "lemon", tier: "sub_known", slack: 0 },
				{ harness: "pi", model: "anthropic/claude-opus-5-5", effort: "max", tier: "sub_unknown" },
				{ harness: "pi", model: "never-shown", effort: "low", tier: "prepaid" },
			],
		},
		roles: [
			{
				id: "explorer",
				effort: { min: "off", max: "medium" },
				status: "ok",
				routes: [
					{
						harness: "pi",
						model: "openrouter/deepseek/deepseek-v4.1-flash-1214",
						effort: "medium",
						tier: "prepaid",
						scoreLabel: "arena #3",
					},
				],
			},
			{
				id: "worker",
				effort: { min: "low", max: "high" },
				status: "ok",
				routes: [
					{ harness: "agy", model: "gemini-helium", effort: "high", tier: "harvest", slack: 0.42 },
					{ harness: "agy", model: "gemini-4-neon", effort: "high", tier: "sub_known", slack: -0.026 },
					{ harness: "pi", model: "opencode-go/deepseek-v4.1-flash", effort: "high", tier: "sub_unknown" },
					{ harness: "pi", model: "fourth-route", effort: "high", tier: "prepaid" },
				],
			},
			{ id: "image", effort: { min: "low", max: "high" }, status: "exhausted", routes: [] },
			{
				id: "critic",
				effort: { min: "medium", max: "xhigh" },
				status: "escalated",
				runsAs: "@main",
				routes: [{ harness: "pi", model: "x/y", effort: "xhigh", tier: "prepaid" }],
			},
			{
				id: "deep_worker",
				effort: { min: "medium", max: "xhigh" },
				status: "escalated",
				runsAs: "worker",
				routes: [{ harness: "pi", model: "z/w", effort: "high", tier: "prepaid" }],
			},
		],
		benchmarks: {},
	};
}

describe("formatSummary", () => {
	test("fresh snapshot: autopilot on by default, main line, review policy, one line per role, delegate line", () => {
		const text = formatSummary(fixture(), NOW);
		const lines = text.split("\n");
		expect(lines[0]).toStartWith("Orchestration roles (dashboard snapshot, 1 min old; worker=worker lead=@main)");
		expect(text).not.toContain("[stale]");
		expect(lines).toContain(
			"Autopilot: on (follow ~/.agents/orchestration/skills/autopilot/SKILL.md automatically for non-trivial work)",
		);
		expect(lines).toContain(
			"Main session: agy claude-opus-5-5 high@lemon (sub_known) > pi anthropic/claude-opus-5-5 max (sub_unknown)",
		);
		expect(lines).toContain("Review policy: manual (rebuttal: main_orchestrator)");
		expect(lines).toContain(
			"- explorer off..medium: pi openrouter/deepseek/deepseek-v4.1-flash-1214 medium [prepaid] arena #3",
		);
		expect(lines).toContain(
			"- worker low..high: agy gemini-helium high [harvest +42%] > agy gemini-4-neon high [sub_known] > pi opencode-go/deepseek-v4.1-flash high [sub_unknown]",
		);
		expect(lines).toContain("- image low..high (EXHAUSTED)");
		expect(lines).toContain("- critic medium..xhigh (falls back to main): pi x/y xhigh [prepaid]");
		expect(lines).toContain("- deep_worker medium..xhigh (escalates to worker): pi z/w high [prepaid]");
		expect(lines.at(-1)).toBe("Delegate: dash delegate --role <id> [--effort <e>] TASK");
		expect(text).not.toContain("never-shown");
		expect(text).not.toContain("fourth-route");
		// slack is the only percentage shown
		expect(text.match(/%/g)?.length).toBe(1);
	});

	test("autopilot off: plain Main + Worker mode without playbooks, review policy, or other roles", () => {
		const text = formatSummary({ ...fixture(), autopilot: false }, NOW);
		const lines = text.split("\n");
		expect(lines).toContain(
			"Autopilot: off (plain Main + Worker mode; skip playbooks and multi-role orchestration unless /autopilot is invoked)",
		);
		expect(lines).toContain(
			"Main session: agy claude-opus-5-5 high@lemon (sub_known) > pi anthropic/claude-opus-5-5 max (sub_unknown)",
		);
		expect(text).not.toContain("Review policy:");
		expect(text).toContain("- worker low..high:");
		expect(text).not.toContain("- explorer");
		expect(text).not.toContain("- critic");
		expect(lines.at(-1)).toBe("Delegate: dash delegate --role worker [--effort <e>] TASK");
	});

	test("31-minute-old snapshot is marked [stale]", () => {
		const text = formatSummary(fixture(NOW - 31 * 60), NOW);
		expect(text.split("\n")[0]).toStartWith("Orchestration roles [stale] (dashboard snapshot, 31 min old");
	});

	test("missing generatedAt is stale", () => {
		const summary = fixture();
		delete summary.generatedAt;
		expect(formatSummary(summary, NOW)).toContain("[stale]");
	});

	test("huge snapshot stays within 4096 bytes, cut at whole role lines with an ellipsis", () => {
		const summary = fixture();
		summary.roles = Array.from({ length: 400 }, (_, i) => ({
			id: `role_${i.toString()}`,
			effort: { min: "low", max: "high" },
			status: "ok",
			routes: [
				{
					harness: "pi",
					model: `provider/very-long-model-name-${"x".repeat(40)}-${i.toString()}`,
					effort: "high",
					tier: "prepaid",
				},
				{ harness: "agy", model: "gemini-é-ü-漢字", effort: "high", tier: "harvest", slack: 0.1 },
			],
		}));
		const text = formatSummary(summary, NOW);
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
		const lines = text.split("\n");
		expect(lines.at(-2)).toBe("…");
		expect(lines.at(-1)).toStartWith("Delegate:");
		expect(lines[2]).toStartWith("Main session:");
		for (const line of lines.filter((l) => l.startsWith("- role_"))) {
			expect(line).toEndWith("[harvest +10%]");
		}
	});

	test("missing snapshot formats as an empty string", () => {
		expect(formatSummary(undefined, NOW)).toBe("");
	});
});

describe("readSummary", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "routing-summary-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("missing or broken file reads as undefined and formats empty", () => {
		expect(readSummary(join(dir, "nope.json"))).toBeUndefined();
		expect(formatSummary(readSummary(join(dir, "nope.json")), NOW)).toBe("");
		writeFileSync(join(dir, "bad.json"), "{not json");
		expect(readSummary(join(dir, "bad.json"))).toBeUndefined();
		writeFileSync(join(dir, "arr.json"), "[]");
		expect(readSummary(join(dir, "arr.json"))).toBeUndefined();
	});

	test("Autopilot is the Thread's, else the innermost project's, else the default", () => {
		const path = join(dir, "summary.json");
		writeFileSync(
			path,
			JSON.stringify({ ...fixture(), autopilot: true, autopilotProjects: { "/p": false, "/p/in": true } }),
		);
		const on = (cwd: string, env: NodeJS.ProcessEnv = {}) => readSummary(path, cwd, env)?.autopilot;
		expect([on("/other"), on("/p/src"), on("/p/in/src"), on("/pa")]).toEqual([true, false, true, true]);
		expect(on("/p/src", { DASH_AUTOPILOT: "on" })).toBe(true);
		expect(on("/other", { DASH_AUTOPILOT: "off" })).toBe(false);
	});

	test("reads a snapshot file", () => {
		const path = join(dir, "summary.json");
		writeFileSync(path, JSON.stringify(fixture()));
		expect(formatSummary(readSummary(path), NOW)).toContain("Main session: agy claude-opus-5-5");
	});
});

describe("maybeRefresh", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "routing-refresh-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("stale benchmarks trigger at most once per hour", () => {
		let calls = 0;
		const spawn = () => {
			calls += 1;
		};
		const summary = fixture();
		expect(maybeRefresh(summary, NOW, { stateDir: dir, spawn })).toBe(true);
		expect(maybeRefresh(summary, NOW + 60, { stateDir: dir, spawn })).toBe(false);
		expect(maybeRefresh(summary, NOW + REFRESH_INTERVAL_SECS - 1, { stateDir: dir, spawn })).toBe(false);
		expect(calls).toBe(1);
		expect(readFileSync(join(dir, "hook-refresh-at"), "utf8").trim()).toBe(NOW.toString());
		expect(maybeRefresh(summary, NOW + REFRESH_INTERVAL_SECS, { stateDir: dir, spawn })).toBe(true);
		expect(calls).toBe(2);
	});

	test("fresh benchmarks never trigger; old or flagged ones do", () => {
		let calls = 0;
		const spawn = () => {
			calls += 1;
		};
		const fresh = { ...fixture(), benchmarks: { fetchedAt: NOW - 3600, stale: false } };
		expect(maybeRefresh(fresh, NOW, { stateDir: dir, spawn })).toBe(false);
		expect(existsSync(join(dir, "hook-refresh-at"))).toBe(false);
		const old = { ...fixture(), benchmarks: { fetchedAt: NOW - 25 * 3600, stale: false } };
		expect(maybeRefresh(old, NOW, { stateDir: dir, spawn })).toBe(true);
		const flagged = { ...fixture(), benchmarks: { fetchedAt: NOW, stale: true } };
		expect(maybeRefresh(flagged, NOW + 2 * REFRESH_INTERVAL_SECS, { stateDir: dir, spawn })).toBe(true);
		expect(calls).toBe(2);
	});

	test("never throws: missing snapshot, failing spawn, unwritable state dir", () => {
		expect(maybeRefresh(undefined, NOW, { stateDir: dir, spawn: () => {} })).toBe(false);
		const boom = () => {
			throw new Error("spawn failed");
		};
		expect(maybeRefresh(fixture(), NOW, { stateDir: dir, spawn: boom })).toBe(false);
		writeFileSync(join(dir, "file"), "");
		expect(maybeRefresh(fixture(), NOW, { stateDir: join(dir, "file", "sub"), spawn: () => {} })).toBe(false);
	});
});

test("the settings key ignores age and routes, and follows a person's choice", () => {
	const key = settingsKey(fixture());
	expect(settingsKey({ ...fixture(NOW - 9_000), roles: [] })).toBe(key);
	expect(settingsKey({ ...fixture(), autopilot: false })).not.toBe(key);
	expect(settingsKey({ ...fixture(), reviewPolicy: { mode: "always" } })).not.toBe(key);
});
