// Imported by eslint.config.js, active under DLINT_TRACE=<out file>: records every path the config and the JavaScript
// plugins of a `bun lint` run looked at, so `memo.ts` can replay the run's output only while all are unchanged. Bun's own
// reads (the linted files, suppressions) do not pass through here: dlint.ts names those.
//   r <path>   read (file content, module load)
//   s <path>   stat / exists / access / realpath (existence and type)
//   l <path>   directory listing
//   x <cwd>    a read it cannot follow (glob, child process): the run is not replayable
// Main thread and worker threads append to the same file at exit; paths are absolute.
"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- it patches node:fs in place, which needs CommonJS */
const fs = require("node:fs");
const path = require("node:path");
const { isMainThread } = require("node:worker_threads");

const out = process.env.DLINT_TRACE;
if (out) {
	const seen = new Set();
	const pending = [];
	const append = fs.appendFileSync.bind(fs, out);
	const note = (kind, p) => {
		try {
			if (typeof p !== "string") p = p instanceof URL ? p.pathname : Buffer.isBuffer(p) ? p.toString() : undefined;
			if (typeof p === "number" || !p) return;
			const line = `${kind} ${path.resolve(p)}`;
			if (seen.has(line)) return;
			seen.add(line);
			// A worker can be terminated without an exit event: it writes each record at once.
			if (isMainThread) pending.push(line);
			else append(`${line}\n`);
		} catch {
			// A path the tool passed that is not one (a buffer of bytes, a fd): nothing to record.
		}
	};
	const wrap = (obj, name, kind) => {
		const orig = obj[name];
		if (typeof orig !== "function") return;
		const wrapped = function (p, ...rest) {
			note(kind, p);
			return orig.call(this, p, ...rest);
		};
		Object.assign(wrapped, orig);
		obj[name] = wrapped;
	};
	const kinds = {
		r: ["readFile", "open", "createReadStream"],
		s: ["stat", "lstat", "exists", "access", "realpath", "readlink"],
		l: ["readdir", "opendir"],
	};
	for (const [kind, names] of Object.entries(kinds)) {
		for (const name of names) {
			wrap(fs, name, kind);
			wrap(fs, `${name}Sync`, kind);
			wrap(fs.promises, name, kind);
		}
	}
	// Reads this file cannot see (a glob's walk, a child process): `x` tells dlint the run's inputs are unknown.
	for (const [obj, names] of [
		[fs, ["glob", "globSync"]],
		[fs.promises, ["glob"]],
		[require("node:child_process"), ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
	]) {
		for (const name of names) {
			const orig = obj[name];
			if (typeof orig !== "function") continue;
			obj[name] = function (...args) {
				note("x", process.cwd());
				return orig.apply(this, args);
			};
		}
	}
	if (fs.realpathSync.native) {
		const orig = fs.realpathSync.native;
		fs.realpathSync.native = (p, ...rest) => (note("s", p), orig(p, ...rest));
	}
	const { registerHooks, syncBuiltinESMExports } = require("node:module");
	// ESM `import { readFileSync } from "node:fs"` bindings are copies: make them the wrapped functions too.
	syncBuiltinESMExports();
	registerHooks?.({
		load(url, context, next) {
			if (url.startsWith("file:")) note("r", decodeURIComponent(new URL(url).pathname));
			return next(url, context);
		},
	});
	process.on("exit", () => {
		if (pending.length > 0) append(`${pending.join("\n")}\n`);
	});
}
