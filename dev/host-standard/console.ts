#!/usr/bin/env bun
/**
 * Types a login into a provider's web console (noVNC), which cannot paste. Called by `host-standard NAME console`.
 * stdin: {"url", "user", "passphrase", "before": a line to run, "root": then one to run with sudo, "leave": log out again, "shot": where to put the last screen (PPM)}.
 * It speaks VNC (RFB 3.8) to the same socket the web page uses, so the same machine screen shows the result.
 */
import { writeFileSync } from "node:fs";

const { url, user, passphrase, leave, shot, before, root } = await Bun.stdin.json();
const page = new URL(url);
const path = page.searchParams.get("path") ?? `?token=${page.searchParams.get("token")}`;
const socket = new WebSocket(`wss://${page.host}/${path.replace(/^\//, "")}`, ["binary"]);
socket.binaryType = "arraybuffer";

let buffer = Buffer.alloc(0);
let wake = () => {};
let closed = false;
socket.onmessage = (event) => {
	buffer = Buffer.concat([buffer, Buffer.from(event.data as ArrayBuffer)]);
	wake();
};
socket.onclose = () => {
	closed = true;
	wake();
};
async function read(size: number): Promise<Buffer> {
	while (buffer.length < size) {
		if (closed) throw new Error("the console closed the connection");
		await new Promise<void>((resolve) => (wake = resolve));
	}
	const out = buffer.subarray(0, size);
	buffer = buffer.subarray(size);
	return out;
}
const send = (...bytes: number[]) => socket.send(new Uint8Array(bytes));
const pause = (ms: number) => Bun.sleep(ms);
setTimeout(
	() => {
		console.error("the console did not answer in time");
		process.exit(1);
	},
	root ? 150_000 : 60_000,
).unref();

await read(12);
socket.send(new TextEncoder().encode("RFB 003.008\n"));
const kinds = [...(await read((await read(1))[0]))];
if (!kinds.includes(1)) throw new Error(`the console asks for its own login (${kinds})`);
send(1);
if ((await read(4)).readUInt32BE() !== 0) throw new Error("the console refused the session");
send(1);
const init = Buffer.from(await read(24));
const [width, height] = [init.readUInt16BE(0), init.readUInt16BE(2)];
await read(init.readUInt32BE(20));

const SHIFTED = /[A-Z~!@#$%^&*()_+{}|:"<>?]/;
async function key(symbol: number) {
	const shift = symbol < 128 && SHIFTED.test(String.fromCharCode(symbol));
	if (shift) send(4, 1, 0, 0, 0, 0, 0xff, 0xe1);
	for (const down of [1, 0]) {
		send(4, down, 0, 0, (symbol >>> 24) & 255, (symbol >>> 16) & 255, (symbol >>> 8) & 255, symbol & 255);
		await pause(25);
	}
	if (shift) send(4, 0, 0, 0, 0, 0, 0xff, 0xe1);
}
async function line(text: string) {
	for (const char of text) await key(char.charCodeAt(0));
	await key(0xff0d);
}

/** One full screen, raw 32-bit pixels. */
async function capture(file: string) {
	// 32 bits per pixel, little endian, red at bit 16.
	send(0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0);
	send(2, 0, 0, 1, 0, 0, 0, 0);
	send(3, 0, 0, 0, 0, 0, width >> 8, width & 255, height >> 8, height & 255);
	const pixels = Buffer.alloc(width * height * 3);
	for (;;) {
		const type = (await read(1))[0];
		if (type === 2) continue;
		if (type === 3) {
			const head = Buffer.from(await read(7));
			await read(head.readUInt32BE(3));
			continue;
		}
		if (type !== 0) throw new Error(`unexpected console message ${type}`);
		const count = Buffer.from(await read(3)).readUInt16BE(1);
		for (let index = 0; index < count; index++) {
			const rect = Buffer.from(await read(12));
			const [x, y, w, h] = [0, 2, 4, 6].map((at) => rect.readUInt16BE(at));
			const data = await read(w * h * 4);
			for (let row = 0; row < h; row++)
				for (let column = 0; column < w; column++) {
					const from = (row * w + column) * 4;
					const to = ((y + row) * width + x + column) * 3;
					pixels[to] = data[from + 2];
					pixels[to + 1] = data[from + 1];
					pixels[to + 2] = data[from];
				}
		}
		break;
	}
	writeFileSync(file, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]), { mode: 0o600 });
}

if (user) {
	// Ctrl+C, U, D first: whatever is there (an open shell, a half-typed name, a password prompt) ends at a fresh
	// `login:`, so the passphrase can only land in a hidden password prompt.
	send(4, 1, 0, 0, 0, 0, 0xff, 0xe3);
	for (const char of "cud") await key(char.charCodeAt(0));
	send(4, 0, 0, 0, 0, 0, 0xff, 0xe3);
	await pause(4000);
	await line(user);
	await pause(3000);
	await line(passphrase);
	await pause(4000);
}
if (user && root) {
	await line(before);
	await pause(1500);
	// A short line, so it always meets sudo's hidden prompt (this host's sudo asks every time).
	await line(`sudo ${root}`);
	await pause(2500);
	await line(passphrase);
	await pause(4000);
}
if (shot) await capture(shot);
if (user && leave) {
	await line("exit");
	await pause(1000);
}
socket.close();
process.exit(0);
