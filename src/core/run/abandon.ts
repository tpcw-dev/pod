import { z } from "zod";
import { memoWorkers } from "../check/workers.ts";
import { workerEnded } from "../check/check.ts";
import { openStates } from "../domain/decision.ts";
import { Json } from "../domain/json.ts";
import type { Dispatch, Run, Task } from "../domain/ledger.ts";
import { refuse, type Refused } from "../domain/outcome.ts";
import { quote } from "../domain/shell.ts";
import { openLaunches } from "../dispatch/quota.ts";
import { stopDispatch, type StopOutcome } from "../dispatch/stop.ts";
import { gateOf } from "../gate/receipt.ts";
import { moveTask } from "../ledger/move-task.ts";
import type { ReceiptLog } from "../ledger/receipts.ts";
import type { Db, Repo } from "../ports/db.ts";
import type { OrcaPort, WorkerRow } from "../ports/orca.ts";
import { ProcessValue } from "../process/schema.ts";

const abandonReason = "run_abandoned";

export const finishedTasks: readonly string[] = [
  "done",
  "superseded",
  "failed",
];

export const heldDecisions: readonly string[] = [
  ...openStates,
  "needs_human",
  "reserved_needs_human",
];

export interface SettleInput {
  story: string;
  generation: number;
  host: string;
  reason: string;
  actor: string;
  now: () => Date;
  only: "all" | "this_host";
}

export interface AbandonInput extends SettleInput {
  /** The caller of this close, which may differ from the actor that started the abandon. */
  caller: string;
  person: boolean;
  policy: unknown;
  process: unknown;
}

const Abandoned = z.looseObject({
  reason: z.literal(abandonReason),
  text: z.string(),
  actor: z.string(),
});

async function runWide(
  db: Repo,
  runId: string,
  type: "cancel" | "stop",
): Promise<{ id: number; text: string; actor: string } | null> {
  for (const event of await db.listEvents(runId, type)) {
    if (event.task_id !== null || event.dispatch_id !== null) continue;
    const parsed = Abandoned.safeParse(event.payload);
    if (parsed.success)
      return { id: event.id, text: parsed.data.text, actor: parsed.data.actor };
  }
  return null;
}

/** The run-wide cancel event an earlier abandon wrote, or null. */
export async function abandonRecord(
  db: Repo,
  runId: string,
): Promise<{ text: string; actor: string } | null> {
  return runWide(db, runId, "cancel");
}

/** The abandon fence: the run-wide stop event an earlier abandon wrote before its first settle, or null. runBlocked reads it, so no retry or dispatch of the Run starts after it. */
export async function fenceRecord(
  db: Repo,
  runId: string,
): Promise<{ id: number; text: string; actor: string } | null> {
  return runWide(db, runId, "stop");
}

function abandonEnded(row: WorkerRow): boolean {
  return (
    workerEnded(row) ||
    row.workerState === "succeeded" ||
    row.workerState === "failed"
  );
}

function closeCommand(input: SettleInput, host?: string): string {
  const command = `pod run close story:${input.story} --generation ${input.generation} --abandon ${quote(input.reason)}`;
  return host === undefined ? command : `on host ${host}: ${command}`;
}

function hereCommand(input: SettleInput): string {
  return input.only === "this_host"
    ? closeCommand(input, input.host)
    : closeCommand(input);
}

function generationRefusal(run: Run, generation: number, current: number) {
  return refuse(
    "owner_generation_stale",
    `--generation ${generation} differs from the Run's owner generation ${current}`,
    [
      `pod takeover story:${run.story_external_id} if this session should own the Run`,
    ],
  );
}

function personGates(tasks: readonly Task[], input: AbandonInput): string[] {
  const parsed = ProcessValue.safeParse(input.process);
  if (!parsed.success) return ["the pinned process, which does not parse"];
  const steps = parsed.data.steps;
  return tasks.flatMap((task) => {
    if (task.state !== "ready" && task.state !== "delivered") return [];
    const step = steps.find((row) => row.id === task.step_id);
    if (step === undefined) return [];
    const person =
      step.type === "human_wait" ||
      (step.gate !== undefined &&
        gateOf(input.policy, step.gate)?.type === "HQA");
    return person
      ? [`${step.gate ?? step.id} (Task ${task.task_id}, ${task.state})`]
      : [];
  });
}

async function held(
  db: Repo,
  run: Run,
  tasks: readonly Task[],
  input: AbandonInput,
): Promise<Refused | null> {
  const decisions = (await db.listRunDecisions(run.run_id))
    .filter((row) => heldDecisions.includes(row.state))
    .map(
      (row) =>
        `Decision ${row.id} is ${row.state}: pod decide cancel ${row.id}`,
    );
  const owed = [...decisions, ...(await heldLaunches(db, tasks))];
  if (owed.length === 0) return null;
  return refuse(
    "owed_work",
    `Run ${run.run_id} cannot be abandoned while ${owed.length} item(s) are held by their own verbs`,
    [...owed, `pod state story:${input.story}`],
  );
}

async function hostOf(db: Repo, row: Dispatch): Promise<string> {
  return (
    (await db.dispatchEvent(row.dispatch_id, "start"))?.host ?? row.owner_host
  );
}

async function openDispatches(db: Repo, run: Run): Promise<Dispatch[]> {
  return (await db.listDispatches(run.run_id))
    .filter(
      (row) =>
        row.settlement === "open" &&
        row.dispatch_id !== run.coordinator_dispatch_id,
    )
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
}

async function foreignHosts(
  db: Repo,
  open: readonly Dispatch[],
  input: SettleInput,
): Promise<Refused | null> {
  const foreign: string[] = [];
  const hosts = new Set<string>();
  for (const row of open) {
    const host = await hostOf(db, row);
    if (host === input.host) continue;
    foreign.push(`Dispatch ${row.dispatch_id} started on host ${host}`);
    hosts.add(host);
  }
  if (foreign.length === 0) return null;
  return refuse(
    "wrong_host",
    `${foreign.length} open Dispatch(es) started on another host, and this close runs on ${input.host}`,
    [
      ...foreign,
      ...[...hosts].map((host) => closeCommand(input, host)),
      closeCommand(input),
    ],
  );
}

async function writeFence(
  db: Db,
  run: Run,
  input: SettleInput,
): Promise<Refused | null> {
  return db.transaction(async (tx) => {
    const current = await tx.lockRun(run.run_id);
    if (current === null) throw new Error(`Run ${run.run_id} vanished`);
    if (current.owner_generation !== input.generation)
      return generationRefusal(run, input.generation, current.owner_generation);
    if ((await fenceRecord(tx, run.run_id)) !== null) return null;
    await tx.appendEvent({
      type: "stop",
      ts: input.now(),
      host: input.host,
      run_id: run.run_id,
      task_id: null,
      dispatch_id: null,
      op_key: null,
      payload: Json.parse({
        reason: abandonReason,
        text: input.reason,
        actor: input.actor,
      }),
      source: { kind: "command", verb: "run close" },
    });
    return null;
  });
}

function waitRefusal(
  row: Dispatch,
  outcome: Extract<StopOutcome, { kind: "wait" }>,
  input: SettleInput,
): Refused {
  const cause =
    outcome.requestId !== null
      ? `request ${outcome.requestId} not completed`
      : outcome.unknown
        ? "no known outcome"
        : "no completed worker-stop";
  return refuse(
    "owed_work",
    `the stop of Dispatch ${row.dispatch_id} has ${cause}; a re-run of the close reads the worker list and settles an ended worker through settleStopped, with no second worker-stop, and stops a live worker again`,
    [hereCommand(input)],
  );
}

async function settleStopped(
  db: Db,
  run: Run,
  row: Dispatch,
  workerState: Record<string, Json>,
  input: SettleInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    const at = input.now();
    const moved = await tx.settleDispatch(row.dispatch_id, {
      activity: "settled",
      settlement: "stopped",
      settled_at: at,
      at,
    });
    if (!moved) return;
    await tx.appendEvent({
      type: "stop",
      ts: at,
      host: input.host,
      run_id: run.run_id,
      task_id: row.task_id,
      dispatch_id: row.dispatch_id,
      op_key: null,
      payload: Json.parse({ reason: abandonReason, ...workerState }),
      source: { kind: "command", verb: "run close" },
    });
  });
}

function workerFields(row: WorkerRow | undefined): Record<string, Json> {
  if (row === undefined) return { worker_state: "absent" };
  return {
    worker_state: row.workerState,
    ...(row.workerState === "abandoned"
      ? { terminal_state: row.terminalState ?? null }
      : {}),
  };
}

export type Settled = { ok: true; settled: string[] };

/** Settles each open worker Dispatch of the Run, leaving its Task where it is; a live stop that must wait refuses before an ended or absent one settles. With only "this_host", Dispatches started on another host are left out. */
export async function settleOpen(
  db: Db,
  orca: OrcaPort,
  log: ReceiptLog,
  run: Run,
  input: SettleInput,
): Promise<Settled | Refused> {
  let open = await openDispatches(db, run);
  if (input.only === "this_host") {
    const here: Dispatch[] = [];
    for (const row of open)
      if ((await hostOf(db, row)) === input.host) here.push(row);
    open = here;
  }
  if (open.length === 0) return { ok: true, settled: [] };
  const foreign = await foreignHosts(db, open, input);
  if (foreign !== null) return foreign;
  const workers = memoWorkers(orca, run.run_id);
  log.at({ run_id: run.run_id, task_id: null, op_key: null });
  const rows = await workers();
  if (rows === null)
    return refuse(
      "owed_work",
      `the worker list for Run ${run.run_id} could not be read`,
      [hereCommand(input)],
    );
  const fenced = await writeFence(db, run, input);
  if (fenced !== null) return fenced;
  const rowOf = (row: Dispatch) =>
    rows.find((item) => item.dispatchId === row.dispatch_id);
  const settled: string[] = [];
  for (const row of open) {
    const found = rowOf(row);
    if (found === undefined || abandonEnded(found)) continue;
    const stopped = await stopDispatch(db, orca, log, {
      dispatch: row,
      cause: { reason: abandonReason },
      requestId: null,
      unknown: false,
      workers,
      host: input.host,
      now: input.now,
    });
    if (stopped.kind === "wait") return waitRefusal(row, stopped, input);
    settled.push(row.dispatch_id);
  }
  for (const row of open) {
    const found = rowOf(row);
    if (found !== undefined && !abandonEnded(found)) continue;
    await settleStopped(db, run, row, workerFields(found), input);
    settled.push(row.dispatch_id);
  }
  return { ok: true, settled };
}

async function heldLaunches(
  db: Repo,
  tasks: readonly Task[],
): Promise<string[]> {
  const ids = new Set(tasks.map((task) => task.task_id));
  return (await openLaunches(db))
    .filter((row) => ids.has(row.request?.task_id ?? ""))
    .map((row) => `launch ${row.op_key} is ${row.status}: pod check`);
}

/** Writes the run-wide cancel event once, and on every call moves each open Task to hold and then superseded, so a Task created after the first record is ended too. */
async function record(
  db: Db,
  run: Run,
  input: SettleInput,
): Promise<Refused | null> {
  const hosts = new Set([run.host]);
  for (const row of await db.listDispatches(run.run_id))
    hosts.add(await hostOf(db, row));
  return db.transaction(async (tx) => {
    for (const host of [...hosts].sort()) await tx.lockQuota(host);
    const current = await tx.lockRun(run.run_id);
    if (current === null) throw new Error(`Run ${run.run_id} vanished`);
    if (current.owner_generation !== input.generation)
      return generationRefusal(run, input.generation, current.owner_generation);
    const tasks = await tx.listTasks(run.run_id);
    const launches = await heldLaunches(tx, tasks);
    if (launches.length > 0)
      return refuse(
        "owed_work",
        `Run ${run.run_id} cannot be abandoned while ${launches.length} launch reservation(s) of its Tasks are open`,
        [...launches, closeCommand(input)],
      );
    const open = tasks.filter((task) => !finishedTasks.includes(task.state));
    if ((await abandonRecord(tx, run.run_id)) === null)
      await appendCancel(tx, run, input, open);
    for (const task of open) {
      if (task.state !== "hold") await moveTask(tx, task.task_id, "hold");
      await moveTask(tx, task.task_id, "superseded");
    }
    return null;
  });
}

async function appendCancel(
  tx: Repo,
  run: Run,
  input: SettleInput,
  open: readonly Task[],
): Promise<void> {
  const fence = await fenceRecord(tx, run.run_id);
  const stopped =
    fence === null
      ? []
      : (await tx.listEvents(run.run_id, "stop")).flatMap((event) =>
          event.id > fence.id &&
          event.dispatch_id !== null &&
          event.dispatch_id !== run.coordinator_dispatch_id
            ? [event.dispatch_id]
            : [],
        );
  await tx.appendEvent({
    type: "cancel",
    ts: input.now(),
    host: input.host,
    run_id: run.run_id,
    task_id: null,
    dispatch_id: null,
    op_key: null,
    payload: Json.parse({
      reason: abandonReason,
      text: input.reason,
      actor: input.actor,
      tasks: open.map((task) => ({
        task_id: task.task_id,
        from: task.state,
      })),
      dispatches: [...new Set(stopped)],
    }),
    source: { kind: "command", verb: "run close" },
  });
}

async function checks(
  db: Repo,
  run: Run,
  input: AbandonInput,
): Promise<Refused | null> {
  const tasks = await db.listTasks(run.run_id);
  const gates = input.person ? [] : personGates(tasks, input);
  if (gates.length > 0)
    return refuse(
      "activation_needs_person",
      `${input.caller} is an agent Seat, and Run ${run.run_id} waits at a person's gate: ${gates.join(", ")}`,
      [`a person runs ${hereCommand(input)}`],
    );
  return held(db, run, tasks, input);
}

/** Settles the Run's open Dispatches and supersedes its open Tasks; a refusal before the settle writes nothing. */
export async function abandonRun(
  db: Db,
  orca: OrcaPort,
  log: ReceiptLog,
  run: Run,
  input: AbandonInput,
): Promise<Refused | null> {
  const refused = await checks(db, run, input);
  if (refused !== null) return refused;
  return finishAbandon(db, orca, log, run, input);
}

/** Settles the Run's open Dispatches, then records the abandon: the cancel event once, and every open Task superseded on each call. A re-run after the cancel event calls it directly. */
export async function finishAbandon(
  db: Db,
  orca: OrcaPort,
  log: ReceiptLog,
  run: Run,
  input: SettleInput,
): Promise<Refused | null> {
  const settled = await settleOpen(db, orca, log, run, input);
  if (!settled.ok) return settled;
  return record(db, run, input);
}

/** On a host that is not the Run's: settles the Dispatches started on this host, then refuses wrong_host naming the Run's host. It never writes the cancel event or moves a Task. */
export async function settleForeign(
  db: Db,
  orca: OrcaPort,
  log: ReceiptLog,
  run: Run,
  input: AbandonInput & { checked: boolean },
): Promise<Refused> {
  const here = { ...input, only: "this_host" as const };
  if (!input.checked) {
    const refused = await checks(db, run, here);
    if (refused !== null) return refused;
  }
  const settled = await settleOpen(db, orca, log, run, here);
  if (!settled.ok) return settled;
  const others = new Set<string>();
  for (const row of await openDispatches(db, run)) {
    const host = await hostOf(db, row);
    if (host !== input.host && host !== run.host) others.add(host);
  }
  return refuse(
    "wrong_host",
    `Run ${run.run_id} belongs to host ${run.host}; settled ${settled.settled.length} Dispatch(es) started on ${input.host}`,
    [
      ...[...others].sort().map((host) => closeCommand(input, host)),
      closeCommand(input, run.host),
    ],
  );
}
