import { portClass } from "./port-identity.ts";

export const DEFAULT_BINARY = "chromium";
export const DEFAULT_PORT = 9222;

export const BROWSER_DEFAULTS = Object.freeze({
	port: DEFAULT_PORT,
	url: "about:blank",
	windowSize: Object.freeze({ width: 1440, height: 900 }) as {
		readonly width: 1440;
		readonly height: 900;
	},
	remoteDebuggingAddress: "127.0.0.1",
	chromeFlags: Object.freeze([
		"--no-first-run",
		"--no-default-browser-check",
		"--force-device-scale-factor=1",
	]),
});

export const LOCK_DEFAULTS = Object.freeze({
	idleTimeoutMs: 60_000,
});

const SCALE_LOCK = "--force-device-scale-factor=";

export function buildChromeLaunchArgs(opts: {
	port: number;
	userDataDir: string;
	url: string;
	headless: boolean;
	startMinimized?: boolean;
	extraArgs?: string[];
	/** Visible human window: leave scale to the session, and use Wayland when it has one. */
	followDisplay?: boolean;
	wayland?: boolean;
}): string[] {
	const chromeFlags = opts.followDisplay
		? BROWSER_DEFAULTS.chromeFlags.filter((flag) => !flag.startsWith(SCALE_LOCK))
		: BROWSER_DEFAULTS.chromeFlags;
	const flags: string[] = [
		`--remote-debugging-port=${opts.port}`,
		`--remote-debugging-address=${BROWSER_DEFAULTS.remoteDebuggingAddress}`,
		...chromeFlags,
		`--user-data-dir=${opts.userDataDir}`,
		`--class=${portClass(opts.port)}`,
		`--window-size=${BROWSER_DEFAULTS.windowSize.width},${BROWSER_DEFAULTS.windowSize.height}`,
		...(opts.followDisplay && opts.wayland ? ["--ozone-platform=wayland"] : []),
		...(opts.extraArgs ?? []),
	];

	if (opts.headless) flags.push("--headless=new");
	if (opts.startMinimized) flags.push("--start-minimized");

	flags.push(opts.url);
	return flags;
}
