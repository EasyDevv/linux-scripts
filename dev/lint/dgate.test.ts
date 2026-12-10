import { expect, test } from "bun:test";
import { cargoRoots } from "./dgate.ts";

test("cargo roots: workspace roots and crates no workspace owns, template crates skipped", () => {
	const tomls: Record<string, string> = {
		"Cargo.toml": '[workspace]\nmembers = ["apps/server"]\n',
		"apps/server/Cargo.toml": '[package]\nname = "server"\n',
		"tools/solo/Cargo.toml": '[package]\nname = "solo"\n',
		"apps/server/projects/stack/Cargo.toml": '[package]\nname = "{{CARGO_PACKAGE_NAME}}"\n',
	};
	expect(cargoRoots(Object.keys(tomls), (p) => tomls[p])).toEqual(["."]);
	const noRoot = {
		"a/Cargo.toml": '[package]\nname = "a"\n',
		"b/Cargo.toml": "[workspace]\n",
		"b/c/Cargo.toml": '[package]\nname = "c"\n',
	};
	expect(cargoRoots(Object.keys(noRoot), (p) => noRoot[p as keyof typeof noRoot])).toEqual(["a", "b"]);
});
