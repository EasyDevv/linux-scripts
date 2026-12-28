import { expect, test } from "bun:test";
import { allowsModel, commandReason, type ModelList, writeReason } from "./model-allow.ts";

const list: ModelList = {
	enabled: true,
	providers: { openrouter: ["deepseek/flash"], lithosai: [], agy: ["gemini-4-neon"], "opencode-go": [] },
};

test("only listed models run; an empty list runs none; no list runs all", () => {
	expect(allowsModel(list, "openrouter", "deepseek/flash")).toBe(true);
	expect(allowsModel(list, "openrouter", "anthropic/claude-sonnet-5.6")).toBe(false);
	expect(allowsModel(list, "lithosai", "moonshotai/Kimi-K3")).toBe(false);
	expect(allowsModel(list, "anthropic", "claude-opus-5-6")).toBe(true);
	expect(allowsModel({ enabled: true, providers: {} }, "openrouter", "deepseek/flash")).toBe(false);
	expect(allowsModel({ ...list, enabled: false }, "lithosai", "x")).toBe(true);
	expect(allowsModel(list, "opencode-go", "beam-free", false, "/nowhere")).toBe(true);
	expect(allowsModel(list, "opencode-go", "paid", false, "/nowhere")).toBe(false);
});

test("an unreadable list refuses the providers billed per use", () => {
	expect(allowsModel(undefined, "openrouter", "deepseek/flash")).toBe(false);
	expect(allowsModel(undefined, "anthropic", "claude-opus-5-6")).toBe(true);
});

const denied = [
	"pi -p --model openrouter/anthropic/claude-opus-5.6 hi",
	"cd x && timeout 60 pi --no-session -p --model=lithosai/moonshotai/Kimi-K3 </dev/null",
	"bash -lc 'pi -p --model openrouter/x hi'",
	"pi -p --provider openrouter --model anthropic/claude-opus-5.6 hi",
	"pi -p --models anthropic/a,openrouter/b hi",
	'pi -ne -p --model "$M" hi',
	"pi -ne -p --model sonnet hi",
	"agy -p --model gemini-4-carbon-high hi",
	"curl https://openrouter.ai/api/v1/chat/completions -d @x",
	"python3 - <<'E'\npost('https://api.lithosai.cloud/v1/chat/completions')\nE",
	"echo '{}' > ~/.pi/agent/model-filter.json",
	"sed -i s/a/b/ ~/.pi/agent/model-filter.json",
	"curl -X PUT localhost:45111/api/pi/model-filter -d '{}'",
];
const allowed = [
	"pi -p --model openrouter/deepseek/flash hi",
	"pi -ne -p --model openrouter/deepseek/flash:low hi",
	"pi -p --model sonnet hi",
	"pi --list-models",
	"agy -p --model gemini-4-neon-high hi",
	"curl -s https://openrouter.ai/api/v1/credits",
	"rg -n 'openrouter.ai/api/v1/chat/completions' src",
	"cat ~/.pi/agent/model-filter.json 2>/dev/null",
	"curl -s localhost:45111/api/pi/model-filter",
	"echo 'pi --model openrouter/x'",
];
for (const command of denied) test(`denies ${command}`, () => expect(commandReason(command, list)).toBeString());
for (const command of allowed) test(`allows ${command}`, () => expect(commandReason(command, list)).toBeUndefined());

test("an agent does not write the list", () => {
	expect(writeReason("/home/a/.pi/agent/model-filter.json")).toBeString();
	expect(writeReason("/home/a/repo/model-filter.json")).toBeUndefined();
});
