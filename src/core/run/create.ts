import { z } from "zod";
import { snapshotHash } from "../config/canonical-json.ts";
import { noSingleActive, singleActive } from "../config/active.ts";
import { activeProfile } from "../config/policy.ts";
import { activeRate } from "../config/rate.ts";
import type { Revision } from "../domain/config.ts";
import type {
  Operation,
  Run,
  RunState,
  Size,
  Story,
} from "../domain/ledger.ts";
import { refuse, type Outcome, type Refused } from "../domain/outcome.ts";
import { failure, launchOutcome, stopOnOpen } from "../ledger/launch.ts";
import { derivedOpKey, newestAttempt, nextAttempt } from "../ledger/op-key.ts";
import { recordedReceipt, type ReceiptLog } from "../ledger/receipts.ts";
import { recordRunManifest } from "../manifest/run-manifest.ts";
import type { Db, Repo } from "../ports/db.ts";
import {
  RunCreateResult as RunCreateReply,
  type OrcaPort,
} from "../ports/orca.ts";
import { projectSteps } from "../process/project.ts";
import type { TrackerPort, TrackerStory } from "../ports/tracker.ts";
import {
  adjustmentSnap,
  crossMessage,
  groomLockKey,
  GroomRecheck,
  needsGroom,
  newestAdjustmentId,
  pendingCross,
  readAdjustment,
  recheckGroom,
  type AdjustmentSnap,
} from "../groom/adjusted.ts";
import { drainOutbox } from "../tracker/outbox.ts";
import { activeOf, activeProcesses } from "../process/active.ts";
import {
  fits,
  selectProcess,
  type ActiveProcess,
  type ProcessRef,
  type SelectorErrorCode,
} from "../process/select.ts";
import {
  openCoordinator,
  openResidentAuditor,
  pairInput,
  seatRefusal,
  type Seats,
  type SeatRefusal,
} from "./coordinator.ts";
import { readSteps, StepsInvalid, topoOrder, type Step } from "./steps.ts";

export interface RunCreateInput {
  story: string;
  process: ProcessRef | null;
  size: Size | null;
  stage: string | null;
  coordinator: string;
  host: string;
  provider: string;
  command: string;
  project?: string | null;
  seats?: Seats;
  now: () => Date;
}

export interface RunCreateResult {
  run_id: string;
  story: string;
  process: string;
  snapshot_hash: string;
  owner_generation: number;
  state: RunState;
  coordinator_dispatch_id: string | null;
  auditor_dispatch_id: string | null;
  seat_refusal?: SeatRefusal;
  tasks: { task_id: string; step_id: string; role: string; state: string }[];
}

interface Context {
  db: Db;
  orca: OrcaPort;
  tracker: TrackerPort | null;
  log: ReceiptLog;
  input: RunCreateInput;
  process: Revision;
  steps: Step[];
  size: Size;
  stage: string;
  crew: Revision;
  policy: Revision;
  tracked: Tracked;
  seen: number | null;
}

const RunRef = z.looseObject({ run_id: z.string() });
const FailedRef = z.looseObject({ outcome: z.literal("failed") });

function refOf(revision: Pick<Revision, "name" | "rev">): string {
  return `process.${revision.name}@${revision.rev}`;
}

function notSelected(
  code: SelectorErrorCode,
  story: string,
  stage: string,
  size: Size,
  input: RunCreateInput,
  activations: readonly ActiveProcess[],
) {
  const at = `stage ${stage}, size ${size}`;
  if (code === "selector_conflict")
    return refuse(
      code,
      `${input.process === null ? "the named process" : refOf(input.process)} does not fit ${at}`,
      ["--process name@rev names a process whose selector fits"],
    );
  if (code === "selector_none")
    return refuse(code, `no process Revision fits ${story} at ${at}`, [
      "--process name@rev",
    ]);
  const matching = activations
    .filter((active) => fits(active.selector, stage, size))
    .map(refOf);
  return refuse(
    code,
    `several process Revisions fit ${story} at ${at}: ${matching.join(", ")}`,
    [
      "--process name@rev",
      ...matching.map((ref) => `--process ${ref.slice("process.".length)}`),
    ],
  );
}

function stepsOf(process: Revision) {
  try {
    return { ok: true as const, steps: topoOrder(readSteps(process.value)) };
  } catch (error) {
    if (!(error instanceof StepsInvalid)) throw error;
    return refuse("schema_invalid", `${refOf(process)} ${error.message}`, [
      error.path,
    ]);
  }
}

interface Tracked {
  size: Size | null;
  stage: string | null;
  kickoffLine: ProcessRef | null;
  fields: Pick<Story, "status" | "title" | "kickoff_line">;
  story: TrackerStory | null;
  snap: AdjustmentSnap | null;
}

const untracked: Tracked = {
  size: null,
  stage: null,
  kickoffLine: null,
  fields: { status: null, title: null, kickoff_line: null },
  story: null,
  snap: null,
};

async function readTracked(
  db: Db,
  tracker: TrackerPort | null,
  log: ReceiptLog,
  input: RunCreateInput,
): Promise<Tracked | Refused> {
  if (tracker === null) return untracked;
  const snap = await adjustmentSnap(db, {
    provider: input.provider,
    external_id: input.story,
  });
  log.at({ run_id: null, task_id: null, op_key: null });
  const read = await tracker.readStory({
    provider: input.provider,
    external_id: input.story,
  });
  if (!read.ok)
    return refuse(
      "failed",
      `tracker read of story:${input.story} failed: ${read.error ?? "no reply"}`,
      [input.command],
    );
  if (read.result === null)
    return refuse("story_not_found", `no Story ${input.story} in the tracker`, [
      "check the Story id",
    ]);
  const story = read.result;
  return {
    size: story.size,
    stage: story.stageLabel,
    kickoffLine: story.kickoffLine,
    fields: {
      status: story.status,
      title: story.title,
      kickoff_line: story.kickoffText,
    },
    story,
    snap,
  };
}

export interface Selected {
  tracked: Tracked;
  size: Size;
  stage: string;
  process: Revision;
  steps: Step[];
  crew: Revision;
  policy: Revision;
}

export async function selectRun(
  db: Db,
  tracker: TrackerPort | null,
  log: ReceiptLog,
  input: RunCreateInput,
): Promise<{ ok: true; selected: Selected } | Refused> {
  const story = `story:${input.story}`;
  const tracked = await readTracked(db, tracker, log, input);
  if ("ok" in tracked) return tracked;
  const size = input.size ?? tracked.size;
  const stage = input.stage ?? tracked.stage;
  if (size === null)
    return refuse("selector_none", `${story} has no size`, [
      "--size xs|s|m|l|xl",
    ]);
  if (stage === null)
    return refuse("selector_none", `${story} has no stage`, ["--stage T"]);
  let named: Revision | null = null;
  if (input.process !== null) {
    named = await db.getRevisionByRef(
      "process",
      input.process.name,
      input.process.rev,
    );
    if (named === null)
      return refuse(
        "revision_not_found",
        `no Revision ${refOf(input.process)}`,
        ["pod config apply FILE"],
      );
    const checked = stepsOf(named);
    if (!checked.ok) return checked;
  }
  const activations = await activeProcesses(db);
  const selected = selectProcess({
    stage,
    size,
    kickoffLine: tracked.kickoffLine,
    cliProcess: input.process,
    activations,
    named: named === null ? null : activeOf(named),
  });
  if (!selected.ok)
    return notSelected(selected.code, story, stage, size, input, activations);
  const process =
    named?.id === selected.revisionId
      ? named
      : await db.getRevision(selected.revisionId);
  if (process === null)
    throw new Error(`Revision ${selected.revisionId} vanished`);
  const checked = stepsOf(process);
  if (!checked.ok) return checked;
  const { steps } = checked;
  const projectRef = input.project ?? null;
  const scope = projectRef === null ? "global" : "project";
  const scopeRef = projectRef ?? "";
  const crew = await singleActive(db, "crew", scope, scopeRef);
  if (crew === null) return noSingleActive("crew", scope, scopeRef);
  const policy = await singleActive(db, "policy", scope, scopeRef);
  if (policy === null) return noSingleActive("policy", scope, scopeRef);
  return {
    ok: true,
    selected: { tracked, size, stage, process, steps, crew, policy },
  };
}

/** Records and delivers what the tracker read shows since the last groom; never refuses. */
async function groomReadback(
  ctx: Pick<Context, "db" | "log" | "input" | "tracked">,
  tracker: TrackerPort,
): Promise<void> {
  const { db, log, input, tracked } = ctx;
  if (tracked.story === null || tracked.snap === null) return;
  const drain = {
    run_id: null,
    generation: 0,
    host: input.host,
    now: input.now,
  };
  await pendingCross(db, tracker, log, tracked.story.ref, drain);
  const adjustment = await readAdjustment(db, tracked.story, {
    via: "run_create",
    host: input.host,
    now: input.now,
    snap: tracked.snap,
  });
  if (adjustment !== null)
    await drainOutbox(db, tracker, log, {
      ...drain,
      op_keys: [adjustment.op_key],
    });
}

type Opened =
  | { kind: "open"; operation: Operation }
  | { kind: "created" }
  | { kind: "refused"; refusal: Refused };

function changedRefusal(story: string, recheck: GroomRecheck, command: string) {
  return recheck.reason === "read"
    ? refuse("failed", recheck.detail, [command])
    : refuse(
        "needs_groom",
        `${story} changed while run create ran (${recheck.reason}: ${recheck.detail}); nothing was written`,
        [`pod groom ${story}`],
      );
}

/** The groom question both transactions ask under lockGroom: a cross not yet regroomed, or a Story changed since the entry read. */
async function groomBlock(
  tx: Repo,
  ctx: Context,
): Promise<GroomRecheck | null> {
  const { input, tracked } = ctx;
  const needs = await needsGroom(tx, {
    provider: input.provider,
    external_id: input.story,
  });
  if (needs.needs)
    return new GroomRecheck(
      "cross",
      crossMessage(
        input.story,
        needs.before,
        needs.after,
        needs.open,
        "it is back in Pending-groom",
      ),
    );
  if (ctx.tracker === null || tracked.story === null) return null;
  return recheckGroom(tx, ctx.tracker, ctx.log, tracked.story, ctx.seen, {
    skipUngroomed: true,
  });
}

async function openAttempt(
  ctx: Context,
  opKey: string,
  at: Date,
): Promise<Opened> {
  const { db, input, tracked } = ctx;
  const story = `story:${input.story}`;
  return db.transaction(async (tx): Promise<Opened> => {
    await tx.lockGroom(
      groomLockKey({ provider: input.provider, external_id: input.story }),
    );
    const operation = await tx.getOperation(opKey);
    if (operation !== null) return { kind: "open", operation };
    const blocked = await groomBlock(tx, ctx);
    if (blocked?.reason === "cross")
      return {
        kind: "refused",
        refusal: refuse("needs_groom", blocked.detail, [`pod groom ${story}`]),
      };
    if (blocked !== null)
      return {
        kind: "refused",
        refusal: changedRefusal(story, blocked, input.command),
      };
    const inserted = await tx.insertOperation({
      op_key: opKey,
      intent: "run_create",
      owner_generation: 1,
      at,
    });
    if (!inserted.created)
      return { kind: "open", operation: inserted.operation };
    await tx.upsertStory({
      provider: input.provider,
      external_id: input.story,
      size: ctx.size,
      stage: ctx.stage,
      run_id: null,
      dependencies: [],
      synced_at: at,
      ...tracked.fields,
    });
    return { kind: "created" };
  });
}

export async function runCreate(
  db: Db,
  orca: OrcaPort,
  tracker: TrackerPort | null,
  log: ReceiptLog,
  input: RunCreateInput,
): Promise<Outcome<RunCreateResult>> {
  const story = `story:${input.story}`;
  const chosen = await selectRun(db, tracker, log, input);
  if (!chosen.ok) return chosen;
  const { tracked, size, stage, process, steps, crew, policy } =
    chosen.selected;
  if (tracker !== null)
    await groomReadback({ db, log, input, tracked }, tracker);
  const seen = await newestAdjustmentId(db, {
    provider: input.provider,
    external_id: input.story,
  });
  const { version } = await orca.version();
  const ctx: Context = {
    db,
    orca,
    tracker,
    log,
    input,
    process,
    steps,
    size,
    stage,
    crew,
    policy,
    tracked,
    seen,
  };
  const opKey = await attemptOf(
    db,
    derivedOpKey("run_create", {
      provider: input.provider,
      external_id: input.story,
    }),
  );
  const first = await openAttempt(ctx, opKey, input.now());
  if (first.kind === "refused") return first.refusal;
  if (first.kind === "open")
    return recorded(ctx, first.operation, opKey, version);

  log.at({ run_id: null, task_id: null, op_key: opKey });
  const receipt = await orca.runCreate({
    objective: `Pod Run for ${story}`,
    from: input.coordinator,
  });
  const outcome = launchOutcome(receipt);
  if (outcome.kind === "unknown") {
    await db.moveOperation(
      opKey,
      "unknown",
      { verb: "run-create", requestId: outcome.requestId },
      input.now(),
    );
    return refuse(
      "launch_unknown",
      `run-create for ${story} has no known outcome`,
      [input.command, "pod check"],
    );
  }
  if (outcome.kind === "failed" || receipt.result === null) {
    await db.moveOperation(
      opKey,
      "done",
      failure("run-create", receipt.raw, receipt.exitCode),
      input.now(),
    );
    return refuse("failed", `run-create for ${story} failed`, [
      input.command,
      "pod check",
    ]);
  }
  return settled(ctx, opKey, receipt.result.run.id, version);
}

type Settled =
  | { kind: "run" }
  | { kind: "recorded"; operation: Operation }
  | { kind: "needs_groom"; recheck: GroomRecheck };

/**
 * The transaction that inserts the Run, under lockGroom. A Story that needs a
 * groom, or changed since the entry read, gets a failed attempt that names the
 * Orca run instead of a Run.
 */
async function settleCreated(
  ctx: Context,
  opKey: string,
  runId: string,
): Promise<Settled> {
  const { input, crew, policy, process, tracked } = ctx;
  const ref = { provider: input.provider, external_id: input.story };
  const hash = snapshotHash(
    {
      crew: crew.id,
      process: process.id,
      policy: policy.id,
    },
    {},
  );
  const at = input.now();
  return ctx.db.transaction(async (tx): Promise<Settled> => {
    await tx.lockGroom(groomLockKey(ref));
    const operation = await tx.getOperation(opKey);
    if (operation !== null && operation.status !== "pending")
      return { kind: "recorded", operation };
    const recheck = await groomBlock(tx, ctx);
    if (recheck?.reason === "read") throw recheck;
    if (recheck !== null) {
      await tx.moveOperation(
        opKey,
        "done",
        {
          outcome: "failed",
          verb: "run-create",
          refused: "needs_groom",
          reason: recheck.reason,
          orca_run_id: runId,
        },
        at,
      );
      return { kind: "needs_groom", recheck };
    }
    const rate = await tx.getActivation(activeRate);
    await tx.insertRun({
      run_id: runId,
      story_provider: input.provider,
      story_external_id: input.story,
      host: input.host,
      coordinator: input.coordinator,
      owner_generation: 1,
      snapshot_hash: hash,
      state: "active",
      created_at: at,
      coordinator_dispatch_id: null,
    });
    await tx.insertSnapshot({
      run_id: runId,
      crew_revision_id: crew.id,
      process_revision_id: process.id,
      policy_revision_id: policy.id,
      rate_revision_id: rate?.revision_id ?? null,
      effective_gate_map: {},
      hash,
      pinned_at: at,
      project: input.project ?? null,
      profile: activeProfile(policy.value),
    });
    await tx.upsertStory({
      provider: input.provider,
      external_id: input.story,
      size: ctx.size,
      stage: ctx.stage,
      run_id: runId,
      dependencies: [],
      synced_at: at,
      ...tracked.fields,
    });
    await tx.moveOperation(
      opKey,
      "done",
      { run_id: runId, created_by: input.coordinator },
      at,
    );
    return { kind: "run" };
  });
}

async function settled(
  ctx: Context,
  opKey: string,
  runId: string,
  version: string,
): Promise<Outcome<RunCreateResult>> {
  const story = `story:${ctx.input.story}`;
  let result: Settled;
  try {
    result = await settleCreated(ctx, opKey, runId);
  } catch (error) {
    if (error instanceof GroomRecheck)
      return changedRefusal(story, error, ctx.input.command);
    throw error;
  }
  if (result.kind === "recorded")
    return recorded(ctx, result.operation, opKey, version);
  if (result.kind === "needs_groom")
    return refuse(
      "needs_groom",
      `${story} needs a groom (${result.recheck.reason}: ${result.recheck.detail}); no Run was recorded; Orca run ${runId} is left empty`,
      [`pod groom ${story}`],
    );
  return project(ctx, runId, opKey, version);
}

async function receiptRunId(
  ctx: Context,
  opKey: string,
): Promise<string | null> {
  const event = await ctx.db.receiptEvent(opKey, "run-create");
  if (event === null) return null;
  const receipt = recordedReceipt(event.payload, RunCreateReply);
  if (receipt === null || receipt.result === null) return null;
  const outcome = launchOutcome(receipt);
  return outcome.kind === "unknown" || outcome.kind === "failed"
    ? null
    : receipt.result.run.id;
}

function failedAttempt(operation: Operation | null): boolean {
  return (
    operation?.status === "done" &&
    !RunRef.safeParse(operation.result_ref).success &&
    FailedRef.safeParse(operation.result_ref).success
  );
}

/**
 * The op key this call works under: the newest attempt, or the next one when
 * the newest ended in a failed run-create. An attempt that is open or holds a
 * Run is never followed, so a Story gets at most one Run.
 */
async function attemptOf(db: Db, base: string): Promise<string> {
  const newest = await newestAttempt(db, base);
  return failedAttempt(newest.operation)
    ? nextAttempt(base, newest).opKey
    : newest.opKey;
}

async function recorded(
  ctx: Context,
  operation: Operation,
  opKey: string,
  version: string,
): Promise<Outcome<RunCreateResult>> {
  if (operation.intent !== "run_create")
    return refuse(
      "duplicate_op",
      `op key ${opKey} belongs to intent ${operation.intent}`,
      ["pass a new --op-key"],
    );
  if (operation.status === "pending") {
    const runId = await receiptRunId(ctx, opKey);
    if (runId !== null) return settled(ctx, opKey, runId, version);
  }
  if (operation.status === "unknown" || operation.status === "pending")
    return stopOnOpen(
      ctx.orca,
      ctx.log,
      { run_id: null, task_id: null, op_key: opKey },
      operation,
      ctx.input.command,
    );
  const run = RunRef.safeParse(operation.result_ref);
  if (!run.success || FailedRef.safeParse(operation.result_ref).success)
    return refuse(
      "failed",
      `run-create for story:${ctx.input.story} failed before`,
      ["pod check"],
    );
  const snapshot = await ctx.db.getSnapshot(run.data.run_id);
  if (snapshot !== null && snapshot.process_revision_id !== ctx.process.id) {
    const pinned = await ctx.db.getRevision(snapshot.process_revision_id);
    return refuse(
      "selector_conflict",
      `Run ${run.data.run_id} pins ${pinned === null ? snapshot.process_revision_id : `process.${pinned.name}@${pinned.rev}`}, not process.${ctx.process.name}@${ctx.process.rev}`,
      [
        "drop --process or name the pinned Revision",
        `pod brief story:${ctx.input.story}`,
      ],
    );
  }
  return project(ctx, run.data.run_id, opKey, version);
}

async function project(
  ctx: Context,
  runId: string,
  opKey: string,
  version: string,
): Promise<Outcome<RunCreateResult>> {
  const { db, orca, log, input } = ctx;
  const refused = await projectSteps(
    {
      db,
      orca,
      log,
      process: ctx.process,
      steps: ctx.steps,
      host: input.host,
      command: input.command,
      source: { kind: "command", verb: "run create" },
      now: input.now,
    },
    runId,
  );
  if (refused !== null) return refused;
  const pair = await openPair(ctx, runId);
  const run = await db.getRun(runId);
  if (run === null) throw new Error(`Run ${runId} vanished`);
  const tasks = await db.listTasks(runId);
  return {
    ok: true,
    opKey,
    orca: version,
    result: {
      run_id: runId,
      story: `story:${input.story}`,
      process: `process.${ctx.process.name}@${ctx.process.rev}`,
      snapshot_hash: run.snapshot_hash,
      owner_generation: run.owner_generation,
      state: run.state,
      coordinator_dispatch_id: run.coordinator_dispatch_id,
      auditor_dispatch_id: pair.auditor,
      ...(pair.refusal === null ? {} : { seat_refusal: pair.refusal }),
      tasks: tasks.map((task) => ({
        task_id: task.task_id,
        step_id: task.step_id,
        role: task.role,
        state: task.state,
      })),
    },
  };
}

interface Pair {
  auditor: string | null;
  refusal: SeatRefusal | null;
}

async function holdPair(
  ctx: Context,
  run: Run,
  refusal: SeatRefusal,
): Promise<Pair> {
  await ctx.db.transaction(async (tx) => {
    const current = await tx.lockRun(run.run_id);
    if (current === null) throw new Error(`Run ${run.run_id} vanished`);
    await tx.setRunCoordinator(run.run_id, {
      generation: current.owner_generation,
      dispatch_id: null,
      coordinator: current.coordinator,
    });
    if (current.state === "hold") return;
    await tx.setRunState(run.run_id, "hold");
    await tx.appendEvent({
      type: "hold",
      ts: ctx.input.now(),
      host: ctx.input.host,
      run_id: run.run_id,
      task_id: null,
      dispatch_id: null,
      op_key: null,
      payload: {
        reason: "seat_open",
        role: refusal.role,
        code: refusal.code,
        from: current.state,
      },
      source: { kind: "command", verb: "run create" },
    });
  });
  return { auditor: null, refusal };
}

async function openPair(ctx: Context, runId: string): Promise<Pair> {
  if (ctx.size !== "xl") return { auditor: null, refusal: null };
  const { db, orca, log, input } = ctx;
  const run = await db.getRun(runId);
  if (run === null) throw new Error(`Run ${runId} vanished`);
  const seats = pairInput(input.seats, input.host, input.now);
  const manifestId = (
    await db.transaction((tx) => recordRunManifest(tx, run, input.now()))
  ).id;
  const decider = await openCoordinator(db, orca, log, {
    ...seats,
    run,
    generation: run.owner_generation,
    viewPath: "",
    manifestId,
    relaunch: 0,
  });
  if (!decider.ok)
    return holdPair(ctx, run, seatRefusal("decider", decider.refusal));
  const seated = await db.getRun(runId);
  if (seated === null) throw new Error(`Run ${runId} vanished`);
  const auditor = await openResidentAuditor(db, orca, log, {
    ...seats,
    run: seated,
    manifestId,
    decider: decider.dispatch.dispatch_id,
  });
  if (!auditor.ok)
    return holdPair(ctx, run, seatRefusal("auditor", auditor.refusal));
  return { auditor: auditor.dispatch.dispatch_id, refusal: null };
}
