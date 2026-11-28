import { expect, test } from "bun:test";

import { buildChromeLaunchArgs } from "./config.ts";

const base = {
	port: 12345,
	userDataDir: "/tmp/profile",
	url: "about:blank",
	headless: false,
};

test("dev launches lock device scale at 1", () => {
	const args = buildChromeLaunchArgs(base);
	expect(args).toContain("--force-device-scale-factor=1");
	expect(args).not.toContain("--ozone-platform=wayland");
});

test("a human window follows the session scale", () => {
	const args = buildChromeLaunchArgs({ ...base, followDisplay: true });
	expect(args.some((arg) => arg.startsWith("--force-device-scale-factor="))).toBe(
		false,
	);
	expect(args).not.toContain("--ozone-platform=wayland");
});

test("a human window on Wayland takes the compositor scale", () => {
	const args = buildChromeLaunchArgs({
		...base,
		followDisplay: true,
		wayland: true,
	});
	expect(args.some((arg) => arg.startsWith("--force-device-scale-factor="))).toBe(
		false,
	);
	expect(args).toContain("--ozone-platform=wayland");
});

test("Wayland does not unlock scale for a dev window", () => {
	const args = buildChromeLaunchArgs({ ...base, wayland: true });
	expect(args).toContain("--force-device-scale-factor=1");
	expect(args).not.toContain("--ozone-platform=wayland");
});

test("an explicit browser arg still overrides the session scale", () => {
	const args = buildChromeLaunchArgs({
		...base,
		followDisplay: true,
		wayland: true,
		extraArgs: ["--force-device-scale-factor=1", "--ozone-platform=x11"],
	});
	const scale = args.filter((arg) => arg.startsWith("--force-device-scale-factor="));
	const ozone = args.filter((arg) => arg.startsWith("--ozone-platform="));
	expect(scale).toEqual(["--force-device-scale-factor=1"]);
	expect(ozone).toEqual(["--ozone-platform=wayland", "--ozone-platform=x11"]);
});
