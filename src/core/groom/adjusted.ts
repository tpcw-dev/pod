import { z } from "zod";
import { canonicalJson } from "../config/canonical-json.ts";
import { parseGroom } from "../config/groom.ts";
import { Json } from "../domain/json.ts";
import {
  OUTBOX_MAX_TRIES,
  type Event,
  type OutboxRow,
} from "../domain/ledger.ts";
import { derivedOpKey } from "../ledger/op-key.ts";
import type { ReceiptLog } from "../ledger/receipts.ts";
import type { Db, Repo } from "../ports/db.ts";
import type { StoryRef, TrackerPort, TrackerStory } from "../ports/tracker.ts";
import {
  drainOutbox,
  parkedRemedy,
  type DrainInput,
} from "../tracker/outbox.ts";
import { groomStatus } from "../tracker/statuses.ts";
import { gateRows, sameRows } from "./gates.ts";

export type AdjustVia = "check" | "groom" | "run_create";

const Row = z.tuple([z.string(), z.string(), z.string()]);
const Side = z.object({
  points: z.number().nullable(),
  gates: z.array(Row).nullable(),
});
type Side = z.infer<typeof Side>;

const Proved = z.looseObject({
  points: z.number(),
  groom_revision: z.string(),
  gate_rows: z.array(Row).nullish(),
});

const Adjusted = z.looseObject({
  before: Side,
  after: Side,
  tier_crossed: z.boolean(),
});

export interface AdjustmentSnap {
  proved: string | null;
  estimate_acked: boolean;
}

function storyFilter(ref: StoryRef): Record<string, Json> {
  return { provider: ref.provider, story: ref.external_id };
}

export function groomLockKey(ref: StoryRef): string {
  return `${ref.provider}:${ref.external_id}`;
}

/** Taken just before the tracker read whose story `readAdjustment` will compare. */
export async function adjustmentSnap(
  db: Repo,
  ref: StoryRef,
): Promise<AdjustmentSnap> {
  const proved =
    (await db.latestEventWith("groom_proved", storyFilter(ref)))?.op_key ??
    null;
  if (proved === null) return { proved: null, estimate_acked: false };
  const estimate = await db.outboxByOpKey(proved);
  return {
    proved,
    estimate_acked: estimate !== null && estimate.acked_at !== null,
  };
}

function differs(
  before: Side,
  after: Side,
): { points: boolean; gates: boolean } {
  return {
    points: before.points !== after.points,
    gates:
      before.gates !== null &&
      after.gates !== null &&
      !sameRows(before.gates, after.gates),
  };
}

function tierOf(tiers: Record<string, string>, points: number): string {
  return tiers[String(points)] ?? `off_scale:${points}`;
}

export interface Adjustment {
  op_key: string;
  before: Side;
  after: Side;
  tier_crossed: boolean;
  lines: string[];
}

function adjustmentLines(
  story: string,
  before: Side,
  after: Side,
  crossed: boolean,
): string[] {
  const change = differs(before, after);
  return [
    `groom_adjusted: story:${story} points ${before.points ?? "-"} -> ${after.points ?? "-"}${change.gates ? ", gates changed" : ""}`,
    ...(crossed ? [`next: pod groom story:${story}`] : []),
  ];
}

export async function readAdjustment(
  db: Db,
  story: TrackerStory,
  ctx: {
    via: AdjustVia;
    host: string;
    now: () => Date;
    snap: AdjustmentSnap;
    actor?: string;
    fence?: (tx: Repo) => Promise<void>;
  },
): Promise<Adjustment | null> {
  const ref = story.ref;
  return db.transaction(async (tx) => {
    if (ctx.fence !== undefined) await ctx.fence(tx);
    await tx.lockGroom(groomLockKey(ref));
    const proved = await tx.latestEventWith("groom_proved", storyFilter(ref));
    const provedKey = proved?.op_key ?? null;
    if (
      proved === null ||
      provedKey === null ||
      provedKey !== ctx.snap.proved ||
      !ctx.snap.estimate_acked
    )
      return null;
    const proposal = Proved.safeParse(proved.payload);
    if (!proposal.success) return null;
    const newest = Adjusted.safeParse(
      (
        await tx.latestEventWith("groom_adjusted", {
          ...storyFilter(ref),
          proved: provedKey,
        })
      )?.payload,
    );
    const before: Side = newest.success
      ? newest.data.after
      : {
          points: proposal.data.points,
          gates: proposal.data.gate_rows ?? null,
        };
    const after: Side = {
      points: story.points,
      gates: gateRows(story.description),
    };
    const change = differs(before, after);
    if (!change.points && !change.gates) return null;
    const opKey = derivedOpKey("groom_adjusted", {
      provider: ref.provider,
      external_id: ref.external_id,
      proved: provedKey,
      before: canonicalJson(before),
      after: canonicalJson(after),
    });
    const at = ctx.now();
    const inserted = await tx.insertOperation({
      op_key: opKey,
      intent: "groom_adjusted",
      owner_generation: 0,
      at,
    });
    if (!inserted.created) return null;
    const revision = await tx.getRevision(proposal.data.groom_revision);
    const tiers = revision === null ? {} : parseGroom(revision.value).tiers;
    const crossed =
      before.points !== null &&
      after.points !== null &&
      tierOf(tiers, before.points) !== tierOf(tiers, after.points);
    const actor =
      (change.points
        ? story.changedBy.estimate?.actor
        : story.changedBy.description?.actor) ?? "unknown";
    const payload = {
      ...storyFilter(ref),
      proved: provedKey,
      groom_revision: proposal.data.groom_revision,
      before,
      after,
      actor,
      tier_crossed: crossed,
      via: ctx.via,
    };
    await tx.appendEvent({
      type: "groom_adjusted",
      ts: at,
      host: ctx.host,
      run_id: null,
      task_id: null,
      dispatch_id: null,
      op_key: opKey,
      payload: Json.parse(payload),
      source: {
        kind: "command",
        verb: ctx.via,
        ...(ctx.actor === undefined ? {} : { actor: ctx.actor }),
      },
    });
    if (crossed)
      await tx.enqueueOutbox({
        op_key: opKey,
        target: "tracker",
        payload: {
          kind: "status",
          story: { provider: ref.provider, external_id: ref.external_id },
          status: groomStatus,
        },
      });
    await tx.moveOperation(opKey, "done", Json.parse({ request: payload }), at);
    return {
      op_key: opKey,
      before,
      after,
      tier_crossed: crossed,
      lines: adjustmentLines(ref.external_id, before, after, crossed),
    };
  });
}

export interface OpenCrossing {
  id: number;
  op_key: string;
  error: string;
  before: number | null;
  after: number | null;
  last_error: string | null;
}

function settled(row: OutboxRow): boolean {
  return row.acked_at !== null;
}

function openOf(event: Event, row: OutboxRow): OpenCrossing | null {
  const parsed = Adjusted.safeParse(event.payload);
  if (!parsed.success || event.op_key === null) return null;
  return {
    id: row.id,
    op_key: event.op_key,
    error:
      row.tries >= OUTBOX_MAX_TRIES ? "parked" : (row.last_error ?? "pending"),
    before: parsed.data.before.points,
    after: parsed.data.after.points,
    last_error: row.last_error,
  };
}

/** The tier-crossing adjustments of a Story whose Pending-groom row has not reached the tracker. */
export async function unsettledCrossings(
  tx: Repo,
  ref: StoryRef,
): Promise<OpenCrossing[]> {
  const open: OpenCrossing[] = [];
  for (const event of await tx.eventsWith("groom_adjusted", {
    ...storyFilter(ref),
    tier_crossed: true,
  })) {
    if (event.op_key === null) continue;
    const row = await tx.outboxByOpKey(event.op_key);
    if (row === null || settled(row)) continue;
    const crossing = openOf(event, row);
    if (crossing !== null) open.push(crossing);
  }
  return open;
}

/** Delivers each unsettled crossing row by op key; open while any stays unacked. */
export async function pendingCross(
  db: Db,
  tracker: TrackerPort,
  log: ReceiptLog,
  ref: StoryRef,
  input: Omit<DrainInput, "op_keys">,
): Promise<{ open: false } | { open: true; rows: OpenCrossing[] }> {
  const first = await unsettledCrossings(db, ref);
  if (first.length === 0) return { open: false };
  await drainOutbox(db, tracker, log, {
    ...input,
    op_keys: first.map((row) => row.op_key),
  });
  const rows = await unsettledCrossings(db, ref);
  return rows.length === 0 ? { open: false } : { open: true, rows };
}

/** A tier-crossing adjustment newer than the newest proposal, or any unsettled crossing row. */
export async function needsGroom(
  tx: Repo,
  ref: StoryRef,
): Promise<
  | { needs: false }
  | {
      needs: true;
      open: OpenCrossing[];
      before: number | null;
      after: number | null;
    }
> {
  const crossing = await tx.latestEventWith("groom_adjusted", {
    ...storyFilter(ref),
    tier_crossed: true,
  });
  if (crossing === null) return { needs: false };
  const proved = await tx.latestEventWith("groom_proved", storyFilter(ref));
  const open = await unsettledCrossings(tx, ref);
  if (proved !== null && proved.id > crossing.id && open.length === 0)
    return { needs: false };
  const parsed = Adjusted.safeParse(crossing.payload);
  return {
    needs: true,
    open,
    before: parsed.success ? parsed.data.before.points : null,
    after: parsed.success ? parsed.data.after.points : null,
  };
}

export function crossMessage(
  story: string,
  before: number | null,
  after: number | null,
  open: readonly OpenCrossing[],
  settledTail: string,
): string {
  const moved = `story:${story} points moved from ${before ?? "-"} to ${after ?? "-"}, across a groom tier`;
  if (open.length === 0) return `${moved}; ${settledTail}`;
  const errors = open.map((row) => row.error).join(", ");
  const parked = open
    .filter((row) => row.error === "parked")
    .map(
      (row) =>
        `; tracker outbox row ${row.id}: ${parkedRemedy(row.id, row.last_error)}`,
    )
    .join("");
  return `${moved}; the move back to ${groomStatus} is not confirmed by the tracker: ${errors}${parked}`;
}

export type RecheckReason = "cross" | "adjusted" | "changed" | "read";

export class GroomRecheck {
  constructor(
    readonly reason: RecheckReason,
    readonly detail: string,
  ) {}
}

export async function recheckGroom(
  tx: Repo,
  tracker: TrackerPort,
  log: ReceiptLog,
  first: TrackerStory,
  seen: number | null,
  options: { skipUngroomed: boolean },
): Promise<GroomRecheck | null> {
  const ref = first.ref;
  const newest = await tx.latestEventWith("groom_adjusted", storyFilter(ref));
  if ((newest?.id ?? null) !== seen)
    return new GroomRecheck("adjusted", "an adjustment was recorded");
  if (
    options.skipUngroomed &&
    (await tx.latestEventWith("groom_proved", storyFilter(ref))) === null
  )
    return null;
  log.at({ run_id: null, task_id: null, op_key: null });
  const again = await tracker.readStory(ref);
  if (!again.ok || again.result === null)
    return new GroomRecheck(
      "read",
      `tracker read of story:${ref.external_id} failed: ${again.error ?? "not found"}`,
    );
  if (again.result.points !== first.points)
    return new GroomRecheck(
      "changed",
      `points ${first.points ?? "-"} -> ${again.result.points ?? "-"}`,
    );
  if (
    !sameRows(gateRows(first.description), gateRows(again.result.description))
  )
    return new GroomRecheck("changed", "the Gates rows changed");
  return null;
}

export async function newestAdjustmentId(
  db: Repo,
  ref: StoryRef,
): Promise<number | null> {
  return (
    (await db.latestEventWith("groom_adjusted", storyFilter(ref)))?.id ?? null
  );
}
