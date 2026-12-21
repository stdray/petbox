/**
 * The child's half of the rule split is its role file's `skills:` list — pi-subagents
 * preloads exactly the named fragments' bodies, and `prompt_mode: replace` carries nothing
 * else. A role file WITHOUT that field (the wire-rendered `petbox-*.md` roles) would leave
 * the child with an empty rule set, so `agent-rules.ts` delivers the always-set itself.
 * These assertions pin both halves of that decision: the role name comes from the tag
 * pi-subagents writes, and only a file that really declares no `skills:` field is a fallback
 * case — an explicit list, an inherit (`true`) or a file we do not have is left alone.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { strict as assert } from "node:assert";
import { test } from "bun:test";

import { activeRoleName, roleDeclaresNoSkills } from "../../extensions/agent-rules.ts";

test("the role name comes from the pi-subagents tag", () => {
	assert.equal(activeRoleName('<active_agent name="petbox-worker"/>\n\nYou are …'), "petbox-worker");
	assert.equal(activeRoleName('preamble\n<active_agent name="scout"/>'), "scout");
});

test("a main-session prompt names no role", () => {
	assert.equal(activeRoleName("You are pi, a coding agent."), undefined);
	assert.equal(activeRoleName(undefined), undefined);
	assert.equal(activeRoleName(42), undefined);
});

function withRoleFile(name: string, frontmatter: string, run: (cwd: string) => void): void {
	const cwd = mkdtempSync(join(tmpdir(), "pi-rule-fallback-"));
	try {
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), `---\n${frontmatter}\n---\n\nbody\n`);
		run(cwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("a role file with no skills: field is a fallback case", () => {
	withRoleFile("wire-role", 'name: wire-role\nprompt_mode: replace', (cwd) => {
		assert.equal(roleDeclaresNoSkills("wire-role", cwd), true);
	});
});

test("a role that names a skills list delivers its own rules", () => {
	withRoleFile("listed-role", "name: listed-role\nskills: amd-common, amd-loops", (cwd) => {
		assert.equal(roleDeclaresNoSkills("listed-role", cwd), false);
	});
});

test("inheriting all skills is the role's own decision, not a hole", () => {
	withRoleFile("inherit-role", "name: inherit-role\nskills: true", (cwd) => {
		assert.equal(roleDeclaresNoSkills("inherit-role", cwd), false);
	});
});

test("a role with no file at hand (a built-in type) is left alone", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-rule-fallback-"));
	try {
		assert.equal(roleDeclaresNoSkills("no-such-role-anywhere-xyz", cwd), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
