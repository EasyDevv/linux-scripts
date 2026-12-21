import { describe, expect, test } from "bun:test";
import { skipReason } from "./skip.ts";

describe("skipReason", () => {
	test("slash commands, acks and short follow-ups skip", () => {
		expect(skipReason({ prompt: "/model" })).toBe("slash command");
		expect(skipReason({ prompt: "/skill:learn now" })).toBe("slash command");
		expect(skipReason({ prompt: "/design/draft iframe flickers on switch" })).toBeUndefined();
		expect(skipReason({ prompt: "ㅇㅇ" })).toBe("acknowledgement");
		expect(skipReason({ prompt: "진행" })).toBe("acknowledgement");
		expect(skipReason({ prompt: "그거 고쳐", history: "earlier" })).toBe("short continuation");
		expect(skipReason({ prompt: "그거 고쳐" })).toBeUndefined();
	});
});
