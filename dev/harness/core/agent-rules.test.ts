import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	collectRuleFiles,
	displayPath,
	formatMatchedRules,
	formatRulesPrompt,
	globMatchesPath,
	matchDeferredRules,
	parsePathList,
	parseRuleDocument,
} from "./agent-rules.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "agents-rules-"));
}

test("symlink rules keep the listing path, not the real path", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const original = join(root, "rules-optional", "architecture.md");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(join(root, "rules-optional"), { recursive: true });
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(original, "# Architecture\n");
		symlinkSync(original, join(projectRules, "architecture.md"));

		const files = collectRuleFiles(cwd, true, {
			user: join(root, "empty-user"),
			project: projectRules,
		});
		assert.equal(files.length, 1);
		assert.equal(files[0]?.kind, "project");
		assert.equal(files[0]?.linked, true);
		assert.equal(files[0]?.label, ".agents/rules/architecture.md");
		assert.equal(files[0]?.relativePath, "architecture.md");

		const prompt = formatRulesPrompt(files);
		assert.match(prompt, /<project_rules>\n# Architecture\n<\/project_rules>/);
		assert.doesNotMatch(prompt, /<architecture>/);
		assert.doesNotMatch(prompt, /rules-optional/);
		assert.doesNotMatch(prompt, /\.agents\/rules/);
		assert.doesNotMatch(prompt, /User rules:/);
		assert.doesNotMatch(prompt, /When a task matches/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("relative symlink still lists under the rules dir", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const original = join(root, "rules-optional", "architecture.md");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(join(root, "rules-optional"), { recursive: true });
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(original, "# Architecture\n");
		symlinkSync("../../../rules-optional/architecture.md", join(projectRules, "architecture.md"));

		const files = collectRuleFiles(cwd, true, {
			user: join(root, "empty-user"),
			project: projectRules,
		});
		assert.equal(files[0]?.label, ".agents/rules/architecture.md");
		assert.equal(files[0]?.linked, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("home originals display as ~, not ~/.agents/rules", () => {
	const cwd = join(tmpdir(), "unrelated-project");
	const original = join(homedir(), ".agents", "rules-optional", "architecture.md");
	assert.equal(displayPath(original, cwd), "~/.agents/rules-optional/architecture.md");
});

test("plain project rules keep a project-relative label", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(join(projectRules, "local.md"), "# Local\n");

		const files = collectRuleFiles(cwd, true, {
			user: join(root, "empty-user"),
			project: projectRules,
		});
		assert.equal(files[0]?.label, ".agents/rules/local.md");
		assert.equal(files[0]?.linked, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("star paths inlines body without frontmatter", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(join(projectRules, "architecture.md"), '---\npaths: ["*"]\n---\n# Architecture\n- Deepen modules.\n');

		const files = collectRuleFiles(cwd, true, {
			user: join(root, "empty-user"),
			project: projectRules,
		});
		assert.equal(files[0]?.always, true);
		const prompt = formatRulesPrompt(files);
		assert.equal(prompt, "<project_rules>\n# Architecture\n- Deepen modules.\n</project_rules>");
		assert.doesNotMatch(prompt, /paths/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("legacy applyTo still loads a rule written before the paths rename", () => {
	const parsed = parseRuleDocument('---\napplyTo: "**/*.svelte"\n---\n# Frontend\n');
	assert.deepEqual(parsed.paths, ["**/*.svelte"]);
	assert.equal(parsed.always, false);
});

test("conditional paths stays out of the system prompt until a matching file is used", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(
			join(projectRules, "frontend.md"),
			'---\npaths: ["**/*.svelte", "**/*.svelte.{ts,js}", "**/+*.{ts,js}", "**/*.{css,scss}"]\n---\n# Frontend\n- Minimize text.\n',
		);
		writeFileSync(join(projectRules, "stack.md"), '---\npaths: ["*"]\n---\n# Stack\n- Bun\n');

		const files = collectRuleFiles(cwd, true, {
			user: join(root, "empty-user"),
			project: projectRules,
		});
		const prompt = formatRulesPrompt(files);
		assert.match(prompt, /<project_rules>\n# Stack\n- Bun\n<\/project_rules>/);
		assert.doesNotMatch(prompt, /Frontend/);

		const matched = matchDeferredRules(files, "src/lib/Widget.svelte", cwd);
		assert.equal(matched.length, 1);
		assert.equal(matched[0]?.relativePath, "frontend.md");
		assert.match(
			formatMatchedRules(matched),
			/<rule path="\.agents\/rules\/frontend\.md">\n# Frontend\n- Minimize text\.\n<\/rule>$/,
		);
		assert.equal(formatMatchedRules([]), "");
		assert.equal(matchDeferredRules(files, "src/lib/util.ts", cwd).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseRuleDocument and frontend globs", () => {
	const parsed = parseRuleDocument('---\npaths: ["**/*.svelte", "**/*.svelte.{ts,js}"]\n---\n# Frontend\n');
	assert.equal(parsed.always, false);
	assert.equal(parsed.body, "# Frontend");
	assert.equal(globMatchesPath("src/routes/+page.svelte", "**/*.svelte"), true);
	assert.equal(globMatchesPath("src/lib/Widget.svelte.ts", "**/*.svelte.{ts,js}"), true);
	assert.equal(globMatchesPath("src/lib/util.ts", "**/*.svelte"), false);
});

test("parsePathList reads inline arrays with bare tokens and comma strings", () => {
	assert.deepEqual(parsePathList('["apps/client/**", "apps/server/**", Cargo.toml, package.json]'), [
		"apps/client/**",
		"apps/server/**",
		"Cargo.toml",
		"package.json",
	]);
	assert.deepEqual(parsePathList('"**/*.{ts,js}, **/*.{css,scss}"'), ["**/*.{ts,js}", "**/*.{css,scss}"]);
	assert.deepEqual(parsePathList("[]"), []);
	const empty = parseRuleDocument("---\npaths:\n---\n# Broken\n");
	assert.deepEqual(empty.paths, []);
	assert.equal(empty.always, false);
});

test("formatRulesPrompt inlines bodies without paths", () => {
	const root = tempDir();
	try {
		const cwd = join(root, "project");
		const userRules = join(root, "user-rules");
		const projectRules = join(cwd, ".agents", "rules");
		mkdirSync(userRules, { recursive: true });
		mkdirSync(projectRules, { recursive: true });
		writeFileSync(join(userRules, "pc-spec.md"), "## PC Spec\n- OS: linux\n");
		writeFileSync(join(projectRules, "provider-errors.md"), "# Provider Errors\n- Classify failures.\n");

		const files = collectRuleFiles(cwd, true, {
			user: userRules,
			project: projectRules,
		});
		const prompt = formatRulesPrompt(files);
		assert.equal(
			prompt,
			[
				"<user_rules>",
				"## PC Spec",
				"- OS: linux",
				"</user_rules>",
				"",
				"<project_rules>",
				"# Provider Errors",
				"- Classify failures.",
				"</project_rules>",
			].join("\n"),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
