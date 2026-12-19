import { describe, expect, test } from "bun:test";
import { classify, LIMIT_RETRY_MS, noteFailure, parseResetIn, SIGNIN_RETRY_MS, sortIssues } from "./health.ts";

const NOW = 1_800_000_000_000;
const XAI_AUTH =
	"auth: xai: xai token refresh failed (HTTP 400): invalid_grant: Invalid or unknown refresh token; run `auth login xai`";
const GO_LIMIT =
	'{"type":"error","error":{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 4d 2h). To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/go."}}';

describe("parseResetIn", () => {
	test("days and hours", () => expect(parseResetIn(GO_LIMIT)).toBe(4 * 86_400_000 + 2 * 3_600_000));
	test("try again in minutes", () => expect(parseResetIn("Rate limited, try again in 20m")).toBe(20 * 60_000));
	test("none", () => expect(parseResetIn("quota exceeded")).toBeUndefined());
});

describe("classify", () => {
	test("auth refresh failure is sign-in with the command from the message", () =>
		expect(classify("xai", "auth", XAI_AUTH)).toEqual({ kind: "signin", fix: "auth login xai" }));
	test("401 without a command falls back to auth login <provider>", () =>
		expect(classify("openrouter", 401, "Unauthorized")).toEqual({ kind: "signin", fix: "auth login openrouter" }));
	test("429 with a plan limit is limit with reset time and link", () =>
		expect(classify("opencode-go", 429, GO_LIMIT, NOW)).toEqual({
			kind: "limit",
			resetsAt: NOW + 4 * 86_400_000 + 2 * 3_600_000,
			link: "https://opencode.ai/go",
		}));
	test("402 is limit", () => expect(classify("x", 402, "Payment required").kind).toBe("limit"));
	test("plain 429 is rate", () => expect(classify("x", 429, "Too many requests").kind).toBe("rate"));
	test("5xx and network are down", () => {
		expect(classify("x", 503, "").kind).toBe("down");
		expect(classify("x", "network", "ECONNRESET").kind).toBe("down");
	});
	test("other 4xx is rejected", () => expect(classify("x", 400, "bad tool schema").kind).toBe("rejected"));
});

describe("noteFailure", () => {
	test("sign-in pauses for the backstop and keeps since across repeats", () => {
		const first = noteFailure(undefined, "xai/grok-4.7", "auth", XAI_AUTH, 60, NOW);
		expect(first).toMatchObject({
			provider: "xai",
			kind: "signin",
			count: 1,
			since: NOW,
			pausedUntil: NOW + SIGNIN_RETRY_MS,
		});
		const again = noteFailure(first, "xai/grok-4.7", "auth", XAI_AUTH, 60, NOW + 1000);
		expect(again).toMatchObject({ count: 2, since: NOW, lastAt: NOW + 1000 });
	});
	test("limit pauses until the reset, or the fallback without one", () => {
		expect(noteFailure(undefined, "opencode-go/ds", 429, GO_LIMIT, 60, NOW).pausedUntil).toBe(
			NOW + 4 * 86_400_000 + 2 * 3_600_000,
		);
		expect(noteFailure(undefined, "opencode-go/ds", 402, "no credits", 60, NOW).pausedUntil).toBe(NOW + LIMIT_RETRY_MS);
	});
	test("a different kind starts over", () => {
		const down = noteFailure(undefined, "xai/grok-4.7", 503, "", 60, NOW);
		expect(down.pausedUntil).toBe(NOW + 60_000);
		expect(noteFailure(down, "xai/grok-4.7", "auth", XAI_AUTH, 60, NOW + 5).since).toBe(NOW + 5);
	});
	test("rejected never pauses", () => expect(noteFailure(undefined, "x/y", 400, "bad", 60, NOW).pausedUntil).toBe(0));
});

test("sortIssues puts sign-in before limit before down", () => {
	const make = (target: string, status: number | string, message: string) =>
		noteFailure(undefined, target, status, message, 60, NOW);
	const sorted = sortIssues([make("a/x", 503, ""), make("b/y", 429, GO_LIMIT), make("c/z", "auth", XAI_AUTH)]);
	expect(sorted.map((issue) => issue.kind)).toEqual(["signin", "limit", "down"]);
});
