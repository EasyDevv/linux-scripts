import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { asksInDashboard } from "./askpass.ts";

test("only a command that calls sudo is changed", () => {
	for (const command of ["ls", "echo pseudo", "cat sudoers", "sudoedit x"])
		expect(asksInDashboard(command)).toBe(command);
	for (const command of ["sudo id", "cd x && sudo -n true", "bash -c 'sudo id'", "/usr/bin/sudo id"])
		expect(asksInDashboard(command)).toContain("setsid --wait");
});

test("even inside a terminal it has none, and its output and exit code come back", () => {
	const inner = asksInDashboard('true sudo; (: </dev/tty) 2>&1; echo "it\'s $SUDO_ASKPASS"; exit 3');
	/* `script` gives the command a terminal, as agy does. */
	const run = spawnSync("script", ["-qec", inner, "/dev/null"], {
		encoding: "utf8",
		env: { ...process.env, SUDO_ASKPASS: "/x/ask", SHELL: "/bin/bash" },
	});
	expect(run.stdout).toMatch(/\/dev\/tty/);
	expect(run.stdout).toContain("it's /x/ask");
	expect(run.status).toBe(3);
});
