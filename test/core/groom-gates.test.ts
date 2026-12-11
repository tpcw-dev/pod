import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";
import {
  childGates,
  gateRows,
  gateTriples,
  resolveGates,
} from "../../src/core/groom/gates.ts";

function spec(path: string): unknown {
  return (parse(readFileSync(path, "utf8")) as { value: unknown }).value;
}

const policy = spec("specs/policy/default.yaml");
const story = { provider: "linear", external_id: "S-1" };
const epic = { provider: "linear", external_id: "E-1" };

function triples(process: string, profile: string | null = null) {
  const resolved = resolveGates({
    process: spec(`specs/process/${process}.yaml`),
    policy,
    profile,
    chain: [],
  });
  return resolved.ok ? gateTriples(resolved.gates) : resolved.refusal.code;
}

test("each reference process gives its gate steps resolved through the default policy, an unmapped gate with no keeper", () => {
  expect(triples("impl-small")).toEqual([
    ["review", "AQA", "reviewer-seat"],
    ["merge", "AQA", "lead"],
    ["hqa_after_deploy", "HQA", "human-gatekeeper"],
  ]);
  expect(triples("impl-medium")).toEqual([
    ["plan_review", null, null],
    ["story_qa", null, null],
    ["merge", "AQA", "lead"],
    ["hqa_after_deploy", "HQA", "human-gatekeeper"],
  ]);
  expect(triples("impl-large")).toEqual([
    ["plan_review", null, null],
    ["review", "AQA", "reviewer-seat"],
    ["integration_review", null, null],
    ["merge", "AQA", "lead"],
    ["hqa_after_deploy", "HQA", "human-gatekeeper"],
  ]);
  expect(triples("impl-xlarge")).toEqual([
    ["review", "AQA", "reviewer-seat"],
    ["integration_review", null, null],
    ["merge", "AQA", "lead"],
    ["hqa_after_deploy", "HQA", "human-gatekeeper"],
  ]);
  expect(triples("prd")).toEqual([
    ["audit", null, null],
    ["prd_review", "HQA", "human-gatekeeper"],
  ]);
  expect(triples("design")).toEqual([
    ["taste_qa", null, null],
    ["design_clickthrough", "HQA", "human-gatekeeper"],
  ]);
});

test("the hands-off profile's replaces lifts prd_review to a decision-pair AQA", () => {
  const resolved = resolveGates({
    process: spec("specs/process/prd.yaml"),
    policy,
    profile: "hands-off",
    chain: [],
  });
  expect(resolved).toMatchObject({
    ok: true,
    gates: [
      { gate: "audit", source: "process" },
      {
        gate: "prd_review",
        type: "AQA",
        keeper: "decision-pair",
        source: "profile",
      },
    ],
  });
  expect(triples("prd", "standard")).toEqual([
    ["audit", null, null],
    ["prd_review", "HQA", "human-gatekeeper"],
  ]);
});

const storyDescription = [
  "## Goal",
  "",
  "Ship it.",
  "",
  "## Child gates",
  "",
  "| Gate | Type | Gatekeeper | Status |",
  "| -- | -- | -- | -- |",
  "| **Review** | AQA | someone | pending |",
  "| HQA after deploy | HQA | operator | pending |",
  "| `Security review` | AQA | security-seat | pending |",
  "| short |",
  "",
  "## Gates",
  "",
  "| Gate | Type | Gatekeeper | Status |",
  "| -- | -- | -- | -- |",
  "| Not a child gate | AQA | x | pending |",
].join("\n");

const epicDescription = [
  "## Child gates",
  "| Gate | Gatekeeper | Status |",
  "|:--|:--|--|",
  "| security review | epic-keeper | pending |",
  "| E2E-HQA | operator | pending |",
].join("\n");

test("Child gates from the Story and its epic follow the process gates, deduplicated by the lowercased Gate cell", () => {
  const resolved = resolveGates({
    process: spec("specs/process/impl-small.yaml"),
    policy,
    profile: null,
    chain: [
      { ref: story, description: storyDescription },
      { ref: epic, description: epicDescription },
    ],
  });
  expect(resolved.ok && resolved.gates).toEqual([
    {
      gate: "review",
      type: "AQA",
      keeper: "reviewer-seat",
      source: "process",
    },
    { gate: "merge", type: "AQA", keeper: "lead", source: "process" },
    {
      gate: "hqa_after_deploy",
      type: "HQA",
      keeper: "human-gatekeeper",
      source: "process",
    },
    {
      gate: "HQA after deploy",
      type: "HQA",
      keeper: "operator",
      source: story,
    },
    {
      gate: "Security review",
      type: "AQA",
      keeper: "security-seat",
      source: story,
    },
    { gate: "short", type: null, keeper: null, source: story },
    { gate: "E2E-HQA", type: null, keeper: "operator", source: epic },
  ]);
});

test("a Child gates header without a status column gives no rows", () => {
  const description = [
    "## Child gates",
    "| Gate | Type | Gatekeeper |",
    "| -- | -- | -- |",
    "| Extra review | AQA | someone |",
  ].join("\n");
  expect(childGates(description, story)).toEqual([]);
  expect(childGates(null, story)).toEqual([]);
});

test("a process with no gate and no Child gates is refused gates_empty", () => {
  const resolved = resolveGates({
    process: spec("specs/process/meta.yaml"),
    policy,
    profile: null,
    chain: [{ ref: story, description: "## Goal\n\nNo gates here." }],
  });
  expect(resolved).toMatchObject({
    ok: false,
    refusal: { code: "gates_empty" },
  });
});

test("the description's Gates table reads as sorted [gate, type, keeper] rows, ignoring Status", () => {
  const rows = gateRows(
    [
      "## Gates",
      "| Gate | Type | Gatekeeper | Status |",
      "| -- | -- | -- | -- |",
      "| PR review | AQA | crew (reviewer) | pending |",
      "| HQA after deploy | HQA | jane | pass |",
    ].join("\n"),
  );
  expect(rows).toEqual([
    ["hqa after deploy", "HQA", "jane"],
    ["pr review", "AQA", "crew (reviewer)"],
  ]);
  expect(gateRows("## Goal\n\nNone.")).toBeNull();
  expect(gateRows(null)).toBeNull();
});
