import type { Run } from "../domain/ledger.ts";
import type { Db } from "../ports/db.ts";
import type { StoryRef, TrackerStory } from "../ports/tracker.ts";
import {
  adjustmentSnap,
  readAdjustment,
  type AdjustmentSnap,
} from "../groom/adjusted.ts";
import { fence } from "./fence.ts";

function runStory(run: Run): StoryRef {
  return { provider: run.story_provider, external_id: run.story_external_id };
}

export function groomSnap(db: Db, run: Run): Promise<AdjustmentSnap> {
  return adjustmentSnap(db, runStory(run));
}

/** Writes one groom_adjusted event when the Story pod check read differs from its last proposal. */
export async function checkAdjustment(
  db: Db,
  story: TrackerStory,
  input: {
    run: Run;
    generation: number;
    host: string;
    now: () => Date;
    snap: AdjustmentSnap;
  },
): Promise<string[]> {
  const adjustment = await readAdjustment(db, story, {
    via: "check",
    host: input.host,
    now: input.now,
    snap: input.snap,
    fence: async (tx) => {
      await fence(tx, input.run.run_id, input.generation);
    },
  });
  return adjustment?.lines ?? [];
}
