import { expect, test } from "vitest";
import {
  heldCause,
  launchKeys,
  usageOnlyHeld,
} from "../../src/core/plan/plan.ts";
import { inForce, type InForce } from "../../src/core/plan/overrides.ts";
import { rankPlan, type PlanStory } from "../../src/core/plan/rank.ts";
import type { ActiveProcess } from "../../src/core/process/select.ts";
import { listedStory } from "../db/fake-tracker.ts";

const impl: ActiveProcess = {
  name: "impl",
  rev: 1,
  revisionId: "rev-impl",
  selector: { stage: "impl", size: ["xs", "s", "m"] },
};

const none: InForce = { holds: [], priority: null, order: null };

function story(
  key: string,
  project: string,
  over: Partial<PlanStory> = {},
): PlanStory {
  return {
    ...listedStory({
      ref: { provider: "linear", external_id: key },
      title: `Story ${key}`,
    }),
    project,
    current: null,
    ...over,
  };
}

function holdOn(key: string, reason: string): InForce {
  return inForce(
    [
      {
        id: 1,
        ts: new Date("2026-11-15T18:00:00.000Z"),
        op_key: "k1",
        payload: {
          kind: "hold",
          host: "local",
          day: "2026-11-15",
          actor: "person:human",
          until: null,
          expires_at: "2026-11-16T08:00:00.000Z",
          key,
          reason,
        },
      },
    ],
    new Date("2026-11-15T20:00:00.000Z"),
  );
}

function view(overrides: InForce) {
  return {
    overrides,
    ...rankPlan({
      stories: [
        story("A-1", "alpha", { priority: 1 }),
        story("A-2", "alpha", { priority: 2 }),
        story("A-3", "alpha", { blockers: ["A-9"] }),
        story("B-1", "beta", { priority: 1 }),
        story("B-2", "beta", { priority: 2 }),
      ],
      overrides,
      activations: [impl],
      reserved: {},
      providers: { alpha: ["open"], beta: ["busy"] },
      usage: [
        {
          provider: "open",
          state: "available",
          value: "10",
          pace: "ok",
          window: "5h",
          observation_id: 1,
        },
        {
          provider: "busy",
          state: "held",
          value: "90",
          pace: "avoid",
          window: "5h",
          observation_id: 2,
        },
      ],
    }),
  };
}

test("launchKeys lists the ranked keys in plan order, then the usage-only held keys in held order", () => {
  expect(launchKeys(view(none))).toEqual(["A-1", "A-2", "B-1", "B-2"]);
});

test("usageOnlyHeld leaves out a usage-held key with a pod plan hold, and every held entry with another reason", () => {
  const held = view(holdOn("B-2", "waiting on review"));
  expect(usageOnlyHeld(held).map((entry) => entry.key)).toEqual(["B-1"]);
  expect(launchKeys(held)).toEqual(["A-1", "A-2", "B-1"]);
});

test("heldCause names the pod plan hold for a usage-held key, and the entry's reason otherwise", () => {
  const held = view(holdOn("B-2", "waiting on review"));
  const cause = (key: string) => {
    const entry = held.held.find((each) => each.key === key);
    if (entry === undefined) throw new Error(`${key} is not held`);
    return heldCause(held, entry);
  };
  expect(cause("B-2")).toBe("waiting on review");
  expect(cause("B-1")).toBe("usage: busy");
  expect(cause("A-3")).toBe("blocked by A-9");
});
