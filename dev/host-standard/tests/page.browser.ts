// The approval page in a real Chrome with a virtual fingerprint sensor. Started by page.py; prints `ok NAME` or `FAIL NAME | why`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const job = (await Bun.stdin.json()) as {
	host: string;
	port: number;
	spki: string;
	code: string;
	decoy: string;
	jobs: [string, string];
	shots: string;
	work: string;
};
const chrome = Bun.spawn(
	[
		"google-chrome-stable",
		"--headless=new",
		"--remote-debugging-port=0",
		`--user-data-dir=${join(job.work, "chrome")}`,
		`--host-resolver-rules=MAP ${job.host}:443 127.0.0.1:${job.port}`,
		`--ignore-certificate-errors-spki-list=${job.spki}`,
		"--no-first-run",
		"about:blank",
	],
	{ stderr: "pipe", stdout: "ignore" },
);
let log = "";
let address = "";
for await (const part of chrome.stderr) {
	log += new TextDecoder().decode(part);
	address = /ws:\/\/\S+/.exec(log)?.[0] ?? "";
	if (address) break;
}
const targets = (await (await fetch(`http://${new URL(address).host}/json`)).json()) as {
	type: string;
	webSocketDebuggerUrl: string;
}[];
const socket = new WebSocket(targets.find((target) => target.type === "page")!.webSocketDebuggerUrl);
await new Promise((resolve) => (socket.onopen = resolve));
let last = 0;
const open = new Map<number, (reply: { result?: Record<string, never>; error?: unknown }) => void>();
socket.onmessage = (event) => {
	const reply = JSON.parse(String(event.data));
	open.get(reply.id)?.(reply);
};
const send = (method: string, params: object = {}) =>
	new Promise<Record<string, any>>((resolve, reject) => {
		open.set(++last, (reply) =>
			reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolve(reply.result!),
		);
		socket.send(JSON.stringify({ id: last, method, params }));
	});
const read = async (code: string) =>
	(await send("Runtime.evaluate", { expression: code, returnByValue: true, userGesture: true })).result.value;
const until = async (code: string, ms = 15_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await read(`Boolean(${code})`)) return true;
		await Bun.sleep(50);
	}
	return false;
};
const expect = (name: string, ok: boolean, why = "") =>
	console.log(ok ? `ok ${name}` : `FAIL ${name} | ${why.replaceAll("\n", " ")}`);
const body = () => read("document.body.innerText");
async function shot(name: string) {
	if (!job.shots) return;
	mkdirSync(job.shots, { recursive: true });
	for (const scheme of ["dark", "light"]) {
		await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
		const { data } = await send("Page.captureScreenshot", { captureBeyondViewport: true });
		writeFileSync(join(job.shots, `${name}-${scheme}.png`), Buffer.from(data, "base64"));
	}
}

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send("WebAuthn.enable");
const sensor = {
	protocol: "ctap2",
	transport: "internal",
	hasUserVerification: true,
	isUserVerified: true,
	automaticPresenceSimulation: true,
};
const card = (id: string) => `document.querySelector('[data-role="job"][data-id="${id}"]')`;
const setKey = `(() => { const input = document.querySelector('input'); input.value = ${JSON.stringify(job.code)}; input.form.requestSubmit(); })()`;

// A sensor whose keys are copied to other devices, as a password manager does.
let { authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", {
	options: { ...sensor, defaultBackupEligibility: true, defaultBackupState: true },
});
await send("Page.navigate", { url: `https://${job.host}/` });
expect(
	"the page opens",
	await until(`document.querySelector('[data-role="key"]')`),
	`${await body()} ${await read("location.href")}`,
);
expect(
	"no approve button before the key",
	!(await read(`document.querySelector('[data-role="approve"]')`)) && (await read(`Boolean(${card(job.jobs[0])})`)),
);
await shot("setup");
await read(setKey);
expect(
	"a key that syncs is refused in words",
	await until(`document.querySelector('#note').textContent.includes('syncs')`),
	await body(),
);
await send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });

({ authenticatorId } = await send("WebAuthn.addVirtualAuthenticator", { options: sensor }));
await until("document.querySelector('input') && !document.querySelector('button').disabled");
await read(setKey);
expect(
	"the fingerprint key is set",
	await until(`document.querySelector('#note').textContent.includes('This phone approves')`),
	await body(),
);
expect(
	"the script is shown as text",
	(await body()).includes("<b>phone</b>") && (await body()).includes("pipes a download"),
	await body(),
);
expect("nothing is cut on the right", await read("document.documentElement.scrollWidth <= innerWidth"));
await shot("waiting");

// The hacked PC lets the upper script vanish while a finger is on its way down: nothing below may move.
const top = (id: string) => read(`${card(id)}.getBoundingClientRect().top`);
const [upper, lower] = await read(`[...document.querySelectorAll('[data-role="job"]')].map((one) => one.dataset.id)`);
const before = await top(lower);
await read(`fetch("/api/refuse", { method: "POST", body: ${JSON.stringify(JSON.stringify({ id: job.decoy }))} })`);
expect(
	"a script that is gone says so",
	await until(`${card(job.decoy)}?.textContent.includes('No longer waiting: refused')`),
	await body(),
);
expect(
	"and leaves the next one in place",
	upper === job.decoy &&
		(await top(lower)) === before &&
		!(await read(`Boolean(${card(job.decoy)}.querySelector('button'))`)),
	`${upper} ${before} ${await top(lower)}`,
);

await send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
await read(`${card(job.jobs[0])}.querySelector('[data-role="approve"]').click()`);
expect(
	"a wrong finger runs nothing",
	(await until(`document.querySelector('#note').className === 'bad'`, 130_000)) &&
		(await read(`Boolean(${card(job.jobs[0])})`)),
	await body(),
);
await send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
await until(`${card(job.jobs[0])}?.querySelector('[data-role="approve"]:enabled')`);
await read(`${card(job.jobs[0])}.querySelector('[data-role="approve"]').click()`);
expect(
	"the fingerprint approves",
	await until(`document.querySelector('#note').textContent.startsWith('Approved')`),
	await body(),
);
await until(`${card(job.jobs[1])}?.querySelector('[data-role="refuse"]:enabled')`);
await read(`${card(job.jobs[1])}.querySelector('[data-role="refuse"]').click()`);
expect(
	"refuse needs no finger",
	await until(`document.querySelector('#note').textContent.startsWith('Refused')`),
	await body(),
);
expect(
	"the result appears",
	await until(
		`[...document.querySelectorAll('[data-role="past"]')].some((row) => row.textContent.includes('greeting') && row.textContent.includes('done'))`,
	),
	await body(),
);
await read(`document.querySelector('[data-role="past"]:last-of-type')?.setAttribute('open', '')`);
await shot("done");
console.log("END");
socket.close();
chrome.kill();
await chrome.exited;
process.exit(0);
