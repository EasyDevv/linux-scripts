import { describe, expect, test } from "bun:test";
import { workerDenyReason } from "./worker-deny.ts";

const denied = [
	"rm -rf build",
	"rm -fr build",
	"rm -r -f build",
	"rm --recursive --force build",
	"rm -Rf build",
	"/bin/rm -rf build",
	"echo a && rm -rf build",
	"ls; rm -rf build",
	"true || sudo -n true",
	"sh -c 'rm -rf build'",
	'bash -c "cd x && git push origin main"',
	"eval 'sudo ls'",
	"env FOO=1 sudo ls",
	"FOO=1 git push",
	"timeout 5 git reset --hard",
	"nohup git stash",
	"git -C repo checkout main",
	"git -c core.x=y restore .",
	"git clean -fdx",
	"xargs rm -rf < list",
	"echo $(sudo whoami)",
	"echo `git push`",
	"cat a | sudo tee /etc/x",
	"doas ls",
];

const allowed = [
	"rm -r build",
	"rm -f file.txt",
	"rm file",
	"git status",
	"git diff --stat",
	"git log --oneline -5",
	"git add -A",
	"echo 'rm -rf build'",
	'echo "git push"',
	"grep -rn sudo .",
	"cargo test --no-fail-fast",
	"bun test",
	"ssh host 'ls'",
];

describe("workerDenyReason", () => {
	for (const command of denied) {
		test(`denies: ${command}`, () => {
			expect(workerDenyReason(command)).toBeString();
		});
	}
	for (const command of allowed) {
		test(`allows: ${command}`, () => {
			expect(workerDenyReason(command)).toBeUndefined();
		});
	}
});
