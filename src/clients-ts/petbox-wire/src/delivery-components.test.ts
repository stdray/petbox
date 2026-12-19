// Unit tests for the delivery-component registry (work: wire-apply-granularity):
// the registry rows, the --only/--except selection algebra, and the token-price
// estimators. The e2e half (apply actually honoring a selection, parity, dry-run
// writing nothing) lives in apply-components.test.ts.
//
// Run: node --test src/delivery-components.test.ts

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { renderAgentMarkdown } from "./apply-artifacts.ts";
import type { AgentDefinition } from "./agent-definition.ts";
import {
  APPLY_DEFAULT_COMPONENTS,
  DELIVERY_COMPONENTS,
  DELIVERY_COMPONENT_IDS,
  estimateTokens,
  gitignorePrice,
  isDeliveryComponentId,
  mcpPrice,
  parseComponentList,
  protocolPrice,
  resolveComponentSelection,
  rolesPrice,
  skillsIndexText,
  skillsPrice,
} from "./delivery-components.ts";
import { buildProtocol, opencodePetboxTool } from "./protocol.ts";
import { SESSION_BANNER_BUDGET_BYTES } from "./session-budget.ts";

const TEMPLATES = join(import.meta.dirname, "templates");

const FIXTURE: AgentDefinition = {
  name: "fixture",
  roles: [
    { slug: "worker", tier: "leaf", requiredCapabilities: [] },
    { slug: "orchestrator", tier: "lead", requiredCapabilities: ["spawn_subagents"] },
  ],
};

test("registry: the six components, canon harnesses only, apply defaults = today's apply", () => {
  assert.deepEqual(DELIVERY_COMPONENT_IDS, ["roles", "skills", "protocol", "mcp", "gitignore", "agents-user"]);
  assert.deepEqual(APPLY_DEFAULT_COMPONENTS, ["roles", "skills", "gitignore"]);
  for (const component of DELIVERY_COMPONENTS) {
    assert.deepEqual(
      [...component.harnesses].sort(),
      ["claude-code", "opencode", "pi"],
      `${component.id} must apply to exactly the canon harnesses (pi added by wire-minimal-default-pi-target, with caveats)`,
    );
    assert.ok(component.description.length > 0, `${component.id} needs a human description`);
    assert.ok(component.deliveredBy.length > 0, `${component.id} needs a delivery home`);
  }
  // protocol/mcp are wire steps, opt-in in apply — the flag-less parity contract rests on this.
  assert.equal(DELIVERY_COMPONENTS.find((c) => c.id === "protocol")?.applyDefault, false);
  assert.equal(DELIVERY_COMPONENTS.find((c) => c.id === "mcp")?.applyDefault, false);
  // agents-user (card wire-profile-declares-roles §23) is opt-in too: a plain apply must not
  // start rewriting the machine's user definition layer behind the operator's back.
  assert.equal(DELIVERY_COMPONENTS.find((c) => c.id === "agents-user")?.applyDefault, false);
});

test("parseComponentList: trims, de-duplicates, and refuses unknown ids naming the valid set", () => {
  const ok = parseComponentList(" roles , skills ,roles ");
  assert.deepEqual(ok, { ok: true, ids: ["roles", "skills"] });

  const bad = parseComponentList("roles,bogus");
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.deepEqual(bad.unknown, ["bogus"]);
    for (const id of DELIVERY_COMPONENT_IDS) {
      assert.ok(bad.message.includes(id), `refusal must list valid component '${id}': ${bad.message}`);
    }
  }
  assert.equal(isDeliveryComponentId("mcp"), true);
  assert.equal(isDeliveryComponentId("pi"), false);
});

test("resolveComponentSelection: defaults, --only opt-in, --except subtraction, empty refusal", () => {
  assert.deepEqual(resolveComponentSelection({}), {
    ok: true,
    selected: ["roles", "skills", "gitignore"],
  });
  assert.deepEqual(resolveComponentSelection({ only: ["mcp"] }), { ok: true, selected: ["mcp"] });
  assert.deepEqual(resolveComponentSelection({ except: ["roles"] }), {
    ok: true,
    selected: ["skills", "gitignore"],
  });
  assert.deepEqual(resolveComponentSelection({ only: ["roles", "skills"], except: ["skills"] }), {
    ok: true,
    selected: ["roles"],
  });
  const empty = resolveComponentSelection({ only: ["roles"], except: ["roles"] });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.message, /empty/);
});

test("roles price: chars of the rendered files over every role × harness copy, chars/4", () => {
  // Three harness copies now (cc + opencode + pi tintinweb render); the pi copy differs
  // in format, so the expected sum renders each harness explicitly instead of doubling.
  const perCopy = FIXTURE.roles.reduce(
    (sum, role) =>
      sum +
      renderAgentMarkdown(role).length +
      renderAgentMarkdown(role, undefined, { harness: "opencode" }).length +
      renderAgentMarkdown(role, undefined, { harness: "pi" }).length,
    0,
  );
  const price = rolesPrice(FIXTURE);
  assert.equal(price.tokens, estimateTokens(perCopy));
  assert.match(price.basis, /2 role\(s\) × 3 harness copies/);
});

test("skills price: the auto-skill salience index from template descriptions, bodies excluded", () => {
  const text = skillsIndexText(TEMPLATES);
  assert.ok(text !== null, "the shipped templates must yield a readable auto-skill index");
  const price = skillsPrice(TEMPLATES);
  assert.equal(price.tokens, estimateTokens(text.length));
  assert.ok(price.tokens > 0);
  // Auto skills are indexed; a manual one is not (its body still loads on explicit call).
  assert.ok(text.includes("`petbox-methodology`"), `index must name the auto skills:\n${text}`);
  assert.ok(!text.includes("petbox-factory-run"), `manual skills stay out of the index:\n${text}`);
});

test("protocol price: cc = banner-budget ceiling per session-start; oc = protocol chars per request (reviewer P2)", () => {
  const price = protocolPrice(FIXTURE, "some-project");
  assert.ok(price.perHarnessTokens !== undefined);
  assert.deepEqual(Object.keys(price.perHarnessTokens).sort(), ["claude-code", "opencode", "pi"]);
  // pi: wire installs no protocol injection (extensions, not hooks) — honestly 0.
  assert.equal(price.perHarnessTokens["pi"], 0);
  // cc: the budget ceiling ITSELF — assembleSessionBanner holds protocol+canon inside it, so
  // protocol chars must NOT be added on top (that was the double-count P2 removed).
  assert.equal(price.perHarnessTokens["claude-code"], estimateTokens(SESSION_BANNER_BUDGET_BYTES));
  // oc: opencode-plugin has no banner budget — exactly its buildProtocol chars, nothing added.
  const ocChars = buildProtocol("some-project", opencodePetboxTool, { harness: "opencode", definition: FIXTURE }).length;
  assert.equal(price.perHarnessTokens["opencode"], estimateTokens(ocChars));
  assert.equal(price.tokens, Math.max(...Object.values(price.perHarnessTokens)));
  assert.match(price.basis, /session-start banner budget ceiling/);
  assert.match(price.basis, /no banner budget/);
});

test("mcp and gitignore prices: generated-config chars, positive and key-free", () => {
  const mcp = mcpPrice("PETBOX_DEMO_API_KEY");
  assert.ok(mcp.tokens > 0);
  assert.match(mcp.basis, /tool schemas are server-defined, not counted/);
  const gitignore = gitignorePrice();
  assert.ok(gitignore.tokens > 0);
  assert.match(gitignore.basis, /managed \.gitignore entries/);
  assert.match(gitignore.basis, /runtime token price 0/, "gitignore config chars are a footprint, not a runtime price");
});
