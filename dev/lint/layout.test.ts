import { expect, test } from "bun:test";
import { detectStack, repoViolations } from "./layout.ts";

const tree = (...paths: string[]) => {
	const set = new Set(paths.map((p) => `/r/${p}`));
	return (path: string) => set.has(path);
};

test("an apps/client WXT extension with a Rust server is stack-svelte-wxt-rust, not stack-svelte-rust", () => {
	const exists = tree(
		"apps/client/package.json",
		"apps/client/wxt.config.ts",
		"apps/client/components.json",
		"apps/client/src/entrypoints",
		"apps/client/src/lib/utils.ts",
		"apps/client/src/lib/api.ts",
		"apps/server/Cargo.toml",
	);
	expect(detectStack("/r", undefined, exists)).toBe("stack-svelte-wxt-rust");
	expect(repoViolations("/r", [], undefined, exists)).toEqual([]);
});

test("a SvelteKit client with a Rust server stays stack-svelte-rust", () => {
	expect(detectStack("/r", undefined, tree("apps/client/package.json", "apps/server/Cargo.toml"))).toBe(
		"stack-svelte-rust",
	);
});

test("a root WXT extension is stack-svelte-wxt, with or without components.json", () => {
	expect(detectStack("/r", undefined, tree("wxt.config.ts", "components.json", "src/entrypoints"))).toBe(
		"stack-svelte-wxt",
	);
	expect(repoViolations("/r", [], undefined, tree("wxt.config.ts", "src/entrypoints"))).toEqual([]);
});
