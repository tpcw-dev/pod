import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import {
  checkPass,
  resume,
  type CheckInput,
} from "../../src/core/check/check.ts";
import { launchLeaseSeconds } from "../../src/core/check/reconcile.ts";
import { dispatch } from "../../src/core/dispatch/dispatch.ts";
import { retry, type RetryInput } from "../../src/core/dispatch/retry.ts";
import type { Json } from "../../src/core/domain/json.ts";
import { recordHqa } from "../../src/core/gate/hqa.ts";
import { candidateSha } from "../../src/core/gate/receipt.ts";
import { postVerdict } from "../../src/core/gate/verdict.ts";
import { derivedOpKey } from "../../src/core/ledger/op-key.ts";
import { runBlocked } from "../../src/core/ledger/run-blocked.ts";
import { moveTask } from "../../src/core/ledger/move-task.ts";
import { receiptLog } from "../../src/core/ledger/receipts.ts";
import { recordOutcome } from "../../src/core/process/project.ts";
import { OUTBOX_MAX_TRIES } from "../../src/core/tracker/outbox.ts";
import { noCalls, ok, type TempEntry } from "../orca/temp-fixtures.ts";
import { fixtures } from "../orca/temp-fixtures.ts";
import { fakeTracker, trackerStory, type FakeTracker } from "./fake-tracker.ts";
import { deliver as deliverTo, gatedRun, headSha } from "./gate-fixture.ts";
import {
  clearDb,
  dbUrl,
  describeDb,
  openDb,
  podHome,
  resetDb,
  runCli,
} from "./helpers.ts";
import {
  batch,
  createRun,
  dispatched,
  dispatchInput,
  empty,
  events,
  freshRun,
  message,
  replay,
  started,
  taskState,
  workers,
  worktreeId,
} from "./run-fixture.ts";
import {
  failMerge,
  mergeRun,
  passReworkReview,
  setState,
} from "./merge-fixture.ts";
import { activeRevision, processValue } from "./seed.ts";

const run = ["--run", "run_1"];
const ack = (id: string) => ["--run", "run_1", "--ack", id];

function input(over: Partial<CheckInput> = {}): CheckInput {
  return {
    run: "run_1",
    generation: 1,
    host: "local",
    capacity: 1,
    leaseSeconds: launchLeaseSeconds,
    now: () => new Date(),
    ...over,
  };
}

const done = (id: string, dispatchId: string, outcome = "succeeded") =>
  message(id, "worker_done", { taskId: "task_b", dispatchId, outcome });

describeDb("pod check", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    await freshRun(conn);
    await dispatched(conn, "ctx_1");
  });
  afterAll(() => conn.close());

  async function pass(
    entries: readonly TempEntry[],
    over: Partial<CheckInput> = {},
  ) {
    const { orca, log } = replay(conn, entries);
    const outcome = await checkPass(conn.db, orca, null, log, input(over));
    orca.assertDone();
    return outcome;
  }

  test("a matched worker_done settles the Dispatch, moves the Task, and frees the slot", async () => {
    const outcome = await pass([
      ok("check", batch("delivery_1", [done("msg_1", "ctx_1")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "succeeded" }]),
        run,
      ),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        deliveries: [
          { message_id: "msg_1", dispatch_id: "ctx_1", outcome: "done" },
        ],
        acked: ["delivery_1"],
        free_slots: 1,
        stopped: [],
        unknown_workers: [],
      },
    });
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      activity: "settled",
      settlement: "done",
      settled_at: expect.any(Date),
    });
    const manifestId = (await conn.db.getDispatch("ctx_1"))?.manifest_id;
    expect(manifestId).toEqual(expect.any(String));
    if (manifestId !== null && manifestId !== undefined)
      expect((await conn.db.getManifest(manifestId))?.tests).toBeNull();
    expect(await taskState(conn, "task_b")).toBe("done");
    expect(await taskState(conn, "task_r")).toBe("ready");
    expect((await events(conn, "delivery")).map((row) => row.payload)).toEqual([
      expect.objectContaining({
        message_id: "msg_1",
        outcome: "done",
        delivery_id: "delivery_1",
      }),
    ]);
    expect((await events(conn, "outcome")).map((row) => row.payload)).toEqual([
      {
        task_id: "task_b",
        step_id: "build",
        lineage_id: "run_1:build",
        outcome: "done",
        edge: { to: "review", new_task: false, then: null },
      },
    ]);
  });

  const sha = "0123456789abcdef0123456789abcdef01234567";
  const deliver = (fields: Record<string, unknown>) =>
    pass([
      ok(
        "check",
        batch("delivery_1", [
          message("msg_1", "worker_done", {
            taskId: "task_b",
            dispatchId: "ctx_1",
            outcome: "succeeded",
            ...fields,
          }),
        ]),
        run,
      ),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "succeeded" }]),
        run,
      ),
    ]);

  test("a worker_done with head appends one push event that is the candidate SHA", async () => {
    expect(await candidateSha(conn.db, "run_1")).toBeNull();
    await deliver({ head: sha });
    expect(await events(conn, "push")).toEqual([
      {
        task_id: "task_b",
        dispatch_id: "ctx_1",
        payload: { task_id: "task_b", dispatch_id: "ctx_1", sha },
      },
    ]);
    expect(await candidateSha(conn.db, "run_1")).toBe(sha);
    expect(await events(conn, "pr")).toEqual([]);
    expect(await events(conn, "deploy")).toEqual([]);
  });

  test("a worker_done with pr and deploy appends one event of each", async () => {
    const deploy = {
      environment: "staging",
      deployment_id: "dep-1",
      deployed_revision: "rev-9",
      source_commit: sha,
    };
    await deliver({
      pr: { number: 7, url: "https://x/pr/7", head: sha },
      deploy,
    });
    expect((await events(conn, "pr")).map((row) => row.payload)).toEqual([
      {
        task_id: "task_b",
        dispatch_id: "ctx_1",
        number: 7,
        url: "https://x/pr/7",
        head: sha,
      },
    ]);
    expect((await events(conn, "deploy")).map((row) => row.payload)).toEqual([
      { task_id: "task_b", dispatch_id: "ctx_1", ...deploy },
    ]);
    expect(await events(conn, "push")).toEqual([]);
  });

  test("a malformed tests entry is dropped and the sibling is stored", async () => {
    const outcome = await deliver({
      tests: [
        {
          command: "pnpm test",
          exit_code: 0,
          seconds: 1.25,
          timeout_seconds: null,
          note: "extra",
        },
        {
          command: "timeout 60 pnpm test",
          exit_code: "1",
          seconds: 2,
          timeout_seconds: 60,
        },
      ],
    });
    const manifestId = (await conn.db.getDispatch("ctx_1"))?.manifest_id;
    expect(manifestId).toEqual(expect.any(String));
    if (manifestId === null || manifestId === undefined) return;
    expect((await conn.db.getManifest(manifestId))?.tests).toEqual([
      {
        command: "pnpm test",
        exit_code: 0,
        seconds: 1.25,
        timeout_seconds: null,
      },
    ]);
    expect(outcome.ok && outcome.result.nextSteps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ignored tests\[1\] on message msg_1: /),
      ]),
    );
  });

  test("a malformed head or pr is an ignored line and records no event", async () => {
    const outcome = await deliver({
      head: sha.toUpperCase(),
      pr: { number: "7", url: "https://x/pr/7", head: sha },
    });
    expect(await events(conn, "push")).toEqual([]);
    expect(await events(conn, "pr")).toEqual([]);
    expect(outcome.ok && outcome.result.nextSteps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ignored head on message msg_1: /),
        expect.stringMatching(/^ignored pr on message msg_1: /),
      ]),
    );
  });

  test("a failed worker_done on an ungated step takes the unknown edge to hold", async () => {
    await pass([
      ok("check", batch("delivery_1", [done("msg_1", "ctx_1", "failed")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "failed" }]),
        run,
      ),
    ]);
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "failed",
    });
    expect(await taskState(conn, "task_b")).toBe("hold");
    expect(await taskState(conn, "task_r")).toBe("pending");
    expect((await events(conn, "hold")).at(-1)?.payload).toEqual({
      reason: "edge",
      outcome: "unknown",
      from: "delivered",
    });
  });

  test("a tracker Canceled holds the Run and its open Tasks once, each hold naming its prior state", async () => {
    const tracker = fakeTracker(
      trackerStory({ status: "Canceled", statusType: "canceled" }),
    );
    const quiet = [
      ok("check", empty(null), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "running" }]),
        run,
      ),
    ];
    for (let i = 0; i < 2; i += 1) {
      const { orca, log } = replay(conn, quiet);
      const outcome = await checkPass(conn.db, orca, tracker, log, input());
      orca.assertDone();
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          nextSteps: expect.arrayContaining([
            "story:S-1 is Canceled in the tracker; the Run is on hold",
          ]),
        },
      });
    }
    expect(tracker.calls).toEqual(["readStory", "readStory"]);
    expect((await events(conn, "cancel")).map((row) => row.payload)).toEqual([
      { reason: "tracker_canceled", status: "Canceled" },
    ]);
    expect((await conn.db.getRun("run_1"))?.state).toBe("hold");
    expect(await taskState(conn, "task_b")).toBe("hold");
    expect(
      await conn.sql`select task_id, payload from ledger.event where type = 'hold' order by id`,
    ).toEqual([
      {
        task_id: null,
        payload: { reason: "tracker_canceled", from: "active" },
      },
      {
        task_id: "task_b",
        payload: { reason: "tracker_canceled", from: "dispatched" },
      },
      {
        task_id: "task_r",
        payload: { reason: "tracker_canceled", from: "pending" },
      },
    ]);
    expect((await conn.db.getStory("linear", "S-1"))?.status).toBe("Canceled");
  });

  test("a tracker Canceled leaves a Task already on hold with its earlier hold event", async () => {
    await conn.db.setTaskState("task_b", "hold");
    await conn.db.appendEvent({
      type: "hold",
      ts: new Date(),
      host: "local",
      run_id: "run_1",
      task_id: "task_b",
      dispatch_id: null,
      op_key: null,
      payload: { reason: "unknown_delivery", from: "dispatched" },
      source: { kind: "command", verb: "check" },
    });
    const tracker = fakeTracker(
      trackerStory({ status: "Canceled", statusType: "canceled" }),
    );
    const { orca, log } = replay(conn, [
      ok("check", empty(null), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "running" }]),
        run,
      ),
    ]);
    expect((await checkPass(conn.db, orca, tracker, log, input())).ok).toBe(
      true,
    );
    orca.assertDone();
    expect(
      await conn.sql`select payload from ledger.event where type = 'hold' and task_id = 'task_b' order by id`,
    ).toEqual([
      { payload: { reason: "unknown_delivery", from: "dispatched" } },
    ]);
    expect(await taskState(conn, "task_b")).toBe("hold");
  });

  test("a mismatched dispatchId records ignored and moves nothing", async () => {
    const outcome = await pass([
      ok(
        "check",
        batch("delivery_1", [
          done("msg_1", "ctx_other"),
          message("msg_2", "heartbeat", {
            dispatchId: "ctx_other",
            phase: "waiting",
          }),
          message("msg_3", "status", "not json"),
        ]),
        run,
      ),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "ready" }]),
        run,
      ),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { deliveries: [], ignored: 3 },
    });
    expect(
      (await events(conn, "ignored")).map((row) => row.payload["reason"]),
    ).toEqual(["unknown_dispatch", "unknown_dispatch", "no_dispatch"]);
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "open",
      activity: "running",
    });
    expect(await taskState(conn, "task_b")).toBe("dispatched");
  });

  test("a batch read again before its ack records nothing twice", async () => {
    const first = [
      done("msg_1", "ctx_1"),
      message("msg_2", "heartbeat", { dispatchId: "ctx_1" }),
      done("msg_3", "ctx_other"),
    ];
    const failed = await pass([
      ok("check", batch("delivery_1", first), run),
      { verb: "check", argv: ack("delivery_1"), exitCode: 1, stdout: "" },
    ]);
    expect(failed).toMatchObject({ ok: false, refusal: { code: "failed" } });
    const again = await pass([
      ok("check", batch("delivery_1", first), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok("worker-list", workers([]), run),
    ]);
    expect(again).toMatchObject({
      ok: true,
      result: { deliveries: [], ignored: 0, acked: ["delivery_1"] },
    });
    expect(await events(conn, "delivery")).toHaveLength(1);
    expect(
      (await events(conn, "ignored")).map((row) => row.payload["reason"]),
    ).toEqual(["settled_dispatch", "unknown_dispatch"]);
  });

  test("escalation leaves the Dispatch waiting, and an unnamed type holds the Task", async () => {
    await pass([
      ok(
        "check",
        batch("delivery_1", [
          message("msg_1", "escalation", { dispatchId: "ctx_1" }),
        ]),
        run,
      ),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok("worker-list", workers([]), run),
    ]);
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      activity: "waiting",
      settlement: "open",
      settled_at: null,
    });
    expect(await taskState(conn, "task_b")).toBe("delivered");
    await pass([
      ok(
        "check",
        batch("delivery_3", [
          message("msg_3", "novel", { dispatchId: "ctx_1" }),
        ]),
        run,
      ),
      ok("check", empty("delivery_3"), ack("delivery_3")),
      ok("worker-list", workers([]), run),
    ]);
    expect(await taskState(conn, "task_b")).toBe("delivered");
    await conn.sql`update ledger.task set state = 'dispatched' where task_id = 'task_b'`;
    await pass([
      ok(
        "check",
        batch("delivery_2", [
          message("msg_2", "novel", { dispatchId: "ctx_1" }),
        ]),
        run,
      ),
      ok("check", empty("delivery_2"), ack("delivery_2")),
      ok("worker-list", workers([]), run),
    ]);
    expect(await taskState(conn, "task_b")).toBe("hold");
    expect(
      (await events(conn, "delivery")).map((row) => row.payload["outcome"]),
    ).toEqual(["waiting", "unknown", "unknown"]);
    expect((await events(conn, "hold")).at(-1)?.payload).toMatchObject({
      reason: "unknown_delivery",
      message_id: "msg_2",
      from: "dispatched",
    });
  });

  test("a stopped worker blocks its Task only, and its late worker_done is ignored", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "stopped" }]),
        run,
      ),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { stopped: ["ctx_1"], free_slots: 1 },
    });
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      activity: "settled",
      settlement: "stopped",
    });
    expect(await taskState(conn, "task_b")).toBe("blocked");
    expect((await events(conn, "stop")).map((row) => row.dispatch_id)).toEqual([
      "ctx_1",
    ]);
    expect(await runBlocked(conn.db, "run_1")).toBeNull();
    await pass([
      ok("check", batch("delivery_1", [done("msg_1", "ctx_1")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "stopped" }]),
        run,
      ),
    ]);
    expect(
      (await events(conn, "ignored")).map((row) => row.payload["reason"]),
    ).toEqual(["settled_dispatch"]);
    expect(await events(conn, "stop")).toHaveLength(1);
    expect(await taskState(conn, "task_b")).toBe("blocked");
  });

  const ended = (over: { terminalState?: string } = {}) =>
    workers([
      {
        dispatchId: "ctx_1",
        workerState: "abandoned",
        terminalState: over.terminalState ?? "released",
      },
    ]);
  const question = (id: string) => ({
    id,
    type: "question",
    subject: `subject of ${id}`,
    body: `body of ${id}`,
    payload: JSON.stringify({ dispatchId: "ctx_1", taskId: "task_b" }),
  });
  const retryLine =
    "Task task_b is blocked on ended Dispatch ctx_1: pod retry --dispatch ctx_1 --generation 1";

  test("an abandoned worker whose terminal is released settles its Dispatch as stopped and blocks its Task", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended(), run),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { stopped: ["ctx_1"], free_slots: 1 },
    });
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      activity: "settled",
      settlement: "stopped",
    });
    expect(await taskState(conn, "task_b")).toBe("blocked");
    expect(await events(conn, "stop")).toEqual([
      {
        task_id: "task_b",
        dispatch_id: "ctx_1",
        payload: { worker_state: "abandoned", terminal_state: "released" },
      },
    ]);
  });

  test("an abandoned worker whose terminal is not released changes nothing", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended({ terminalState: "retained" }), run),
    ]);
    expect(outcome).toMatchObject({ ok: true, result: { stopped: [] } });
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "open",
    });
    expect(await taskState(conn, "task_b")).toBe("dispatched");
    expect(await events(conn, "stop")).toEqual([]);
  });

  test("a worker_done read in the same pass wins over an abandoned worker", async () => {
    const outcome = await pass([
      ok("check", batch("delivery_1", [done("msg_1", "ctx_1")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok("worker-list", ended(), run),
    ]);
    expect(outcome).toMatchObject({ ok: true, result: { stopped: [] } });
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "done",
    });
    expect(await events(conn, "stop")).toEqual([]);
  });

  test("pod check names pod retry for a blocked Task whose latest Dispatch is settled stopped", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "stopped" }]),
        run,
      ),
    ]);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    expect(outcome.result.nextSteps).toContain(retryLine);
  });

  test("the retry line names the question the ended Dispatch left unanswered", async () => {
    const asked = await pass([
      ok("check", batch("delivery_1", [question("msg_q")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "ready" }]),
        run,
      ),
    ]);
    if (!asked.ok) throw new Error(asked.refusal.message);
    expect(await taskState(conn, "task_b")).toBe("delivered");
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "open",
      activity: "waiting",
    });
    expect(asked.result.nextSteps).toContain(
      "worker asks on ctx_1 (subject of msg_q): pod reply --message msg_q --generation 1 FILE",
    );
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended(), run),
    ]);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "stopped",
    });
    expect(await taskState(conn, "task_b")).toBe("blocked");
    expect(outcome.result.nextSteps).toContain(
      `${retryLine}; ctx_1 left question msg_q unanswered: answer the new Dispatch's repeat of it with pod reply and the same answer`,
    );
    expect(outcome.result.nextSteps.join("\n")).not.toContain(
      "worker asks on ctx_1",
    );
  });

  function retryInput(over: Partial<RetryInput> = {}): RetryInput {
    return {
      dispatch: "ctx_1",
      generation: 1,
      opKey: null,
      host: "local",
      capacity: 1,
      gitStatus: "## main",
      command: (opKey) => `pod retry --dispatch ctx_1 --op-key ${opKey}`,
      now: () => new Date(),
      ...over,
    };
  }

  test("pod check names a new op key for a blocked Task whose retry failed", async () => {
    await pass([ok("check", empty(), run), ok("worker-list", ended(), run)]);
    const failed = replay(conn, [
      {
        verb: "worker-start",
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "task_not_startable", message: "no" },
        }),
      },
    ]);
    expect(
      await retry(conn.db, failed.orca, failed.log, retryInput()),
    ).toMatchObject({ ok: false, refusal: { code: "failed" } });
    const base = derivedOpKey("retry", {
      run_id: "run_1",
      task_id: "task_b",
      seat: "dev-1",
      attempt: "2",
    });
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended(), run),
    ]);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    expect(
      outcome.result.nextSteps.filter((line) => line.startsWith("Task task_b")),
    ).toEqual([`${retryLine} --op-key ${base}:2`]);
  });

  test("an abandoned worker's Task gets a new Dispatch from the retry pod check names", async () => {
    const first = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended(), run),
    ]);
    if (!first.ok) throw new Error(first.refusal.message);
    expect(first.result.nextSteps).toContain(retryLine);
    const named = retryLine.split(": ")[1]?.split(" ") ?? [];
    const flag = (name: string) => named[named.indexOf(name) + 1] ?? "";
    const restart = replay(conn, [
      ok("worker-start", started("ctx_2"), [
        "--task",
        "task_b",
        "--worktree",
        `id:${worktreeId}`,
      ]),
    ]);
    const retried = await retry(
      conn.db,
      restart.orca,
      restart.log,
      retryInput({
        dispatch: flag("--dispatch"),
        generation: Number(flag("--generation")),
      }),
    );
    restart.orca.assertDone();
    expect(retried).toMatchObject({
      ok: true,
      result: { dispatch_id: "ctx_2", retry_of: "ctx_1" },
    });
    const [receipt] = await conn.sql<{ argv: string[] }[]>`
      select payload -> 'argv' as argv from ledger.event
      where type = 'receipt' and payload ->> 'verb' = 'worker-start'
        and op_key like 'retry:%'`;
    expect(receipt?.argv).not.toContain("--retry-of");
    const last = await pass([
      ok("check", empty(), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_2", workerState: "ready" }]),
        run,
      ),
    ]);
    if (!last.ok) throw new Error(last.refusal.message);
    expect(last.result.nextSteps.join("\n")).not.toContain("pod retry");
  });

  test("a delivered Task whose question was answered stays delivered when its worker ends", async () => {
    await pass([
      ok("check", batch("delivery_1", [question("msg_q")]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "ready" }]),
        run,
      ),
    ]);
    await conn.db.appendEvent({
      type: "reply",
      ts: new Date(),
      host: "local",
      run_id: "run_1",
      task_id: "task_b",
      dispatch_id: "ctx_1",
      op_key: null,
      payload: { question_id: "msg_q" },
      source: { kind: "command", verb: "reply" },
    });
    await conn.sql`update ledger.dispatch set activity = 'running' where dispatch_id = 'ctx_1'`;
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", ended(), run),
    ]);
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
      settlement: "stopped",
    });
    expect(await taskState(conn, "task_b")).toBe("delivered");
    expect(outcome.result.nextSteps.join("\n")).not.toContain("pod retry");
  });

  test("an unknown worker records unknown_launch once and holds the Run and its open Tasks", async () => {
    const list = workers([
      { dispatchId: "ctx_1", workerState: "ready" },
      { dispatchId: "ctx_rogue", taskId: "task_r", workerState: "ready" },
    ]);
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", list, run),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { unknown_workers: ["ctx_rogue"] },
    });
    expect((await conn.db.getRun("run_1"))?.state).toBe("hold");
    expect(await taskState(conn, "task_b")).toBe("hold");
    expect(await taskState(conn, "task_r")).toBe("pending");
    expect(
      (await events(conn, "hold")).map((row) => [
        row.task_id,
        row.payload["from"],
      ]),
    ).toEqual([
      [null, "active"],
      ["task_b", "dispatched"],
    ]);
    await pass([ok("check", empty(), run), ok("worker-list", list, run)]);
    expect(await events(conn, "unknown_launch")).toHaveLength(1);
  });

  const followUp = (over: { workerState?: string; followUpOf?: string } = {}) =>
    workers([
      { dispatchId: "ctx_1", workerState: "succeeded" },
      {
        dispatchId: "ctx_f",
        taskId: "task_o",
        workerState: over.workerState ?? "starting",
        agentTerminalHandle: "term_ctx_1",
        ...(over.followUpOf === undefined
          ? {}
          : { followUpOf: over.followUpOf }),
      },
    ]);
  const stopF = ["--dispatch", "ctx_f"];
  const stopReasons = async () =>
    (await events(conn, "stop")).map((row) => [
      row.dispatch_id,
      row.payload["outcome"],
      row.payload["follow_up_of"],
    ]);

  test("a same-terminal worker whose followUpOf names another Dispatch records unknown_launch and holds", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp({ followUpOf: "ctx_other" }), run),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { unknown_workers: ["ctx_f"] },
    });
    expect((await conn.db.getRun("run_1"))?.state).toBe("hold");
    expect(
      (await events(conn, "unknown_launch"))[0]?.payload,
    ).not.toHaveProperty("follow_up_of");
  });

  test("a same-terminal follow-up is recorded with follow_up_of, stopped once, and does not hold the Run", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp(), run),
      ok("worker-stop", { dispatchId: "ctx_f", state: "stopped" }, stopF),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { unknown_workers: [] },
    });
    if (!outcome.ok) throw new Error("check refused");
    expect(outcome.result.nextSteps).toContain(
      "follow-up ctx_f of ctx_1 stopped; resend to an open Dispatch if the message still matters",
    );
    expect((await conn.db.getRun("run_1"))?.state).toBe("active");
    expect(await taskState(conn, "task_b")).toBe("dispatched");
    expect(await events(conn, "hold")).toHaveLength(0);
    expect(
      (await events(conn, "unknown_launch")).map((row) => [
        row.dispatch_id,
        row.payload["follow_up_of"],
      ]),
    ).toEqual([["ctx_f", "ctx_1"]]);
    expect(await stopReasons()).toEqual([["ctx_f", "stopped", "ctx_1"]]);
    await pass([ok("check", empty(), run), ok("worker-list", followUp(), run)]);
    expect(await events(conn, "unknown_launch")).toHaveLength(1);
    expect(await events(conn, "stop")).toHaveLength(1);
  });

  test("a follow-up that already ended is recorded stopped without a worker-stop", async () => {
    await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp({ workerState: "succeeded" }), run),
    ]);
    expect(await stopReasons()).toEqual([["ctx_f", "stopped", "ctx_1"]]);
  });

  test("an unknown worker-stop reply is settled by request-show, not a second worker-stop", async () => {
    const first = await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp(), run),
      ok(
        "worker-stop",
        { dispatchId: "ctx_f", state: "outcome_unknown", requestId: "req_1" },
        stopF,
      ),
    ]);
    if (!first.ok) throw new Error("check refused");
    expect(first.result.nextSteps).toContain(
      "worker-stop of follow-up ctx_f of ctx_1 has no known outcome; pod check settles it from request req_1 or the worker list",
    );
    expect(await stopReasons()).toEqual([["ctx_f", "unknown", "ctx_1"]]);
    expect((await events(conn, "stop"))[0]?.payload["request_id"]).toBe(
      "req_1",
    );
    await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp(), run),
      ok("request-show", { requestId: "req_1", state: "completed" }, [
        "--request",
        "req_1",
      ]),
    ]);
    expect(await stopReasons()).toEqual([
      ["ctx_f", "unknown", "ctx_1"],
      ["ctx_f", "stopped", "ctx_1"],
    ]);
  });

  test("a failed worker-stop records nothing and the next pass stops again", async () => {
    const first = await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp(), run),
      {
        verb: "worker-stop",
        argv: stopF,
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "runtime_busy", message: "busy" },
        }),
      },
    ]);
    if (!first.ok) throw new Error("check refused");
    expect(first.result.nextSteps).toContain(
      "worker-stop of follow-up ctx_f of ctx_1 failed: runtime_busy; run pod check again",
    );
    expect(await events(conn, "stop")).toHaveLength(0);
    await pass([
      ok("check", empty(), run),
      ok("worker-list", followUp(), run),
      ok("worker-stop", { dispatchId: "ctx_f", state: "stopped" }, stopF),
    ]);
    expect(await stopReasons()).toEqual([["ctx_f", "stopped", "ctx_1"]]);
  });

  test("a follow-up worker_done in the pass that first lists it is ignored with reason follow_up", async () => {
    const said = {
      ...(done("msg_f", "ctx_f") as Record<string, unknown>),
      from_handle: "term_ctx_1",
    };
    await pass([
      ok("check", batch("delivery_1", [said]), run),
      ok("check", empty("delivery_1"), ack("delivery_1")),
      ok("worker-list", followUp(), run),
      ok("worker-stop", { dispatchId: "ctx_f", state: "stopped" }, stopF),
    ]);
    expect(
      (await events(conn, "ignored")).map((row) => [
        row.payload["message_id"],
        row.payload["type"],
        row.payload["reason"],
        row.payload["follow_up_of"],
      ]),
    ).toEqual([["msg_f", "worker_done", "follow_up", "ctx_1"]]);
    expect(await events(conn, "delivery")).toHaveLength(0);
    expect(await taskState(conn, "task_b")).toBe("dispatched");
    expect((await conn.db.getDispatch("ctx_1"))?.settlement).toBe("open");
  });

  test("worker-list follows nextCursor across pages", async () => {
    const outcome = await pass([
      ok("check", empty(), run),
      ok(
        "worker-list",
        workers(
          [{ dispatchId: "ctx_x", taskId: "task_r", workerState: "ready" }],
          "c2",
        ),
        run,
      ),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "stopped" }]),
        ["--run", "run_1", "--cursor", "c2"],
      ),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { stopped: ["ctx_1"], unknown_workers: ["ctx_x"] },
    });
  });

  test("a stale generation is refused before any Orca call", async () => {
    const log = receiptLog(conn.db, "local");
    expect(
      await checkPass(conn.db, noCalls(), null, log, input({ generation: 2 })),
    ).toMatchObject({
      ok: false,
      refusal: { code: "owner_generation_stale" },
    });
  });

  test("a pass whose generation goes stale before the drain returns the stale result and records no cancel", async () => {
    await conn.db.insertOperation({
      op_key: "verdict-stale",
      intent: "verdict",
      owner_generation: 1,
      at: new Date(),
    });
    await conn.db.enqueueOutbox({
      op_key: "verdict-stale",
      target: "tracker",
      payload: {
        kind: "status",
        story: { provider: "linear", external_id: "S-1" },
        status: "Doing",
      },
    });
    const tracker = fakeTracker();
    const setStatus = tracker.setStatus.bind(tracker);
    tracker.setStatus = async (req) => {
      await conn.sql`update ledger.run set owner_generation = 2 where run_id = 'run_1'`;
      tracker.story = trackerStory({
        status: "Canceled",
        statusType: "canceled",
      });
      return setStatus(req);
    };
    const { orca, log } = replay(conn, [
      ok("check", empty(null), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "running" }]),
        run,
      ),
    ]);
    expect(await checkPass(conn.db, orca, tracker, log, input())).toMatchObject(
      {
        ok: false,
        refusal: { code: "owner_generation_stale" },
      },
    );
    expect(await events(conn, "cancel")).toEqual([]);
  });

  test("a check Orca refuses is failed and names the error code", async () => {
    const outcome = await pass([
      {
        verb: "check",
        argv: run,
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "consumer_fenced", message: "no" },
        }),
      },
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: {
        code: "failed",
        nextSteps: expect.arrayContaining(["Orca error consumer_fenced"]),
      },
    });
  });

  test("the CLI warns when a credential the credentials file holds is still exported", () => {
    const home = mkdtempSync(join(tmpdir(), "pod-home-"));
    copyFileSync(join(podHome, "host.yaml"), join(home, "host.yaml"));
    writeFileSync(join(home, "credentials"), `POD_DB_URL=${dbUrl()}\n`, {
      mode: 0o600,
    });
    const checked = runCli(["check", "--run", "run_1", "--generation", "1"], {
      POD_HOME: home,
      POD_ORCA_FIXTURES: fixtures([
        ok("check", empty(), run),
        ok("worker-list", workers([]), run),
      ]),
    });
    expect(checked.status).toBe(0);
    expect(checked.json.result?.["nextSteps"]).toContain(
      "POD_DB_URL is exported in this session; Seats inherit it. Remove it from the session environment",
    );
  });

  test("the CLI takes --run, rejects mixed forms, and refuses a resume of a Run not in hold", () => {
    const done = runCli(["check", "--run", "run_1", "--generation", "1"], {
      POD_ORCA_FIXTURES: fixtures([
        ok("check", empty(), run),
        ok("worker-list", workers([]), run),
      ]),
    });
    expect(done.status).toBe(0);
    expect(done.json).toMatchObject({
      ok: true,
      result: { run_id: "run_1" },
      meta: { ownerGeneration: 1, orca: "1.4.211" },
    });
    for (const args of [
      ["check", "--generation", "1"],
      ["check", "--run", "run_1", "--task", "task_b", "--generation", "1"],
      ["check", "--run", "run_1", "--interval", "5", "--generation", "1"],
      ["check", "--resume", "--generation", "1"],
      [
        "check",
        "--resume",
        "--run",
        "run_1",
        "--task",
        "task_b",
        "--generation",
        "1",
      ],
      ["check", "--resume", "--run", "run_1", "--wait", "--generation", "1"],
    ])
      expect(runCli(args).status, args.join(" ")).toBe(2);
    const resumed = runCli([
      "check",
      "--resume",
      "--run",
      "run_1",
      "--generation",
      "1",
    ]);
    expect(resumed.status).toBe(3);
    expect(resumed.json.error).toMatchObject({
      code: "task_not_ready",
      nextSteps: ["Run state active"],
    });
  });

  test("the CLI prints each resumed row's to", async () => {
    await conn.sql`update ledger.task set state = 'hold' where task_id = 'task_b'`;
    const resumed = runCli([
      "check",
      "--resume",
      "--task",
      "task_b",
      "--generation",
      "1",
    ]);
    expect(resumed.status).toBe(0);
    expect(resumed.json).toMatchObject({
      ok: true,
      result: { resumed: [{ kind: "task", id: "task_b", to: "ready" }] },
    });
  });
});

describeDb("pod check and Gate receipts", () => {
  let conn: Connection;
  let tracker: FakeTracker;
  const bypassPath = join(
    mkdtempSync(join(tmpdir(), "pod-check-bypass-")),
    "bypass.jsonl",
  );
  writeFileSync(
    bypassPath,
    `${JSON.stringify({ host: "h1", result: "pass", at: "t-1" })}\n`,
  );
  const principals = { human: { tracker_account: "keeper-1" } };
  const hqaGate = { pr: { keeper: "human", type: "HQA" } };

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  async function quietCheck() {
    const { orca, log } = replay(conn, [
      ok("check", empty(null), run),
      ok("worker-list", workers([]), run),
    ]);
    const outcome = await checkPass(
      conn.db,
      orca,
      tracker,
      log,
      input({ capacity: 2 }),
    );
    orca.assertDone();
    return outcome;
  }

  async function recordKeeper(body: string) {
    tracker.comments.unshift({
      ref: { provider: "linear", external_id: "S-1", comment_id: "c-keeper" },
      authorId: "keeper-1",
      body,
      editedAt: null,
    });
    const recorded = await recordHqa(
      conn.db,
      noCalls(),
      tracker,
      receiptLog(conn.db, "local"),
      {
        story: { provider: "linear", external_id: "S-1" },
        generation: 1,
        host: "local",
        hostName: "h1",
        bypassPath,
        principal: "human",
        command: "pod hqa record story:S-1 --generation 1",
        now: () => new Date(),
      },
    );
    if (!recorded.ok) throw new Error(recorded.refusal.message);
    return recorded.result.receipt_id ?? 0;
  }

  function edit(body: string) {
    const [comment] = tracker.comments;
    if (comment === undefined) throw new Error("no comment to edit");
    tracker.comments[0] = {
      ...comment,
      body,
      editedAt: new Date(Date.now() + 60_000).toISOString(),
    };
  }

  const syncStates = async () =>
    (
      await conn.sql<
        { sync_state: string }[]
      >`select sync_state from ledger.gate_receipt order by id`
    ).map((row) => row.sync_state);

  const receiptHolds = async () =>
    (await events(conn, "hold")).filter(
      (row) => row.payload["reason"] === "receipt_voided",
    );

  test("a pending verdict receipt is synced once its outbox row is acked", async () => {
    await gatedRun(conn, { gates: { pr: { keeper: "rev-1", type: "AQA" } } });
    tracker = fakeTracker();
    const posted = await postVerdict(
      conn.db,
      noCalls(),
      receiptLog(conn.db, "local"),
      {
        file: {
          gate: "pr",
          task: "task_r",
          head_sha: headSha,
          reviewer: "rev-1",
          outcome: "PASS",
        },
        generation: 1,
        host: "local",
        command: "pod verdict post v.yaml --generation 1",
        now: () => new Date(),
      },
    );
    expect(posted.ok).toBe(true);
    expect(await syncStates()).toEqual(["pending"]);
    await quietCheck();
    expect(tracker.comments.map((row) => row.body)).toEqual([
      `rev-1: pr PASS\nHead: ${headSha}`,
    ]);
    expect(await syncStates()).toEqual(["synced"]);
  });

  test("a parked outbox row is named once and gets no tracker call", async () => {
    await gatedRun(conn, { gates: { pr: { keeper: "rev-1", type: "AQA" } } });
    tracker = fakeTracker();
    await conn.db.insertOperation({
      op_key: "status-parked",
      intent: "verdict",
      owner_generation: 1,
      at: new Date(),
    });
    const { id } = await conn.db.enqueueOutbox({
      op_key: "status-parked",
      target: "tracker",
      payload: {
        kind: "status",
        story: { provider: "linear", external_id: "S-1" },
        status: "Doing",
      },
    });
    await conn.db.failOutbox(id, "status_unknown", { park: true });
    const outcome = await quietCheck();
    const parked = `tracker outbox row ${id} parked after ${OUTBOX_MAX_TRIES} tries: status_unknown; fix the cause, then run pod outbox retry ${id}`;
    expect(
      outcome.ok &&
        outcome.result.nextSteps.filter((line) => line.includes(`row ${id} `)),
    ).toEqual([parked]);
    expect(tracker.calls).not.toContain("setStatus");
    expect(tracker.calls).not.toContain("readback");
    expect(tracker.calls).not.toContain("postComment");
  });

  test("a payload_invalid parked row is named without the retry verb", async () => {
    await gatedRun(conn, { gates: { pr: { keeper: "rev-1", type: "AQA" } } });
    tracker = fakeTracker();
    await conn.db.insertOperation({
      op_key: "comment-invalid",
      intent: "verdict",
      owner_generation: 1,
      at: new Date(),
    });
    const { id } = await conn.db.enqueueOutbox({
      op_key: "comment-invalid",
      target: "tracker",
      payload: {
        kind: "comment",
        story: { provider: "linear", external_id: "S-1" },
        body: "x",
        hash: "0".repeat(64),
      },
    });
    await conn.db.failOutbox(id, "payload_invalid", { park: true });
    const outcome = await quietCheck();
    expect(
      outcome.ok &&
        outcome.result.nextSteps.filter((line) => line.includes(`row ${id} `)),
    ).toEqual([
      `tracker outbox row ${id} parked after ${OUTBOX_MAX_TRIES} tries: payload_invalid; a retry cannot fix its payload`,
    ]);
  });

  test("an edited keeper comment voids its receipt once and holds the Run, leaving the done Task", async () => {
    await gatedRun(conn, { gates: hqaGate, principals });
    tracker = fakeTracker();
    const receiptId = await recordKeeper("pr PASS");
    expect(await taskState(conn, "task_r")).toBe("done");
    await quietCheck();
    expect(await syncStates()).toEqual(["synced"]);
    edit("pr PASS (edited)");
    const first = await quietCheck();
    expect(first.ok && first.result.nextSteps).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`receipt ${receiptId} on gate pr is voided`),
      ]),
    );
    const reads = tracker.calls.length;
    await quietCheck();
    expect(tracker.calls.slice(reads)).toEqual(["readStory"]);
    expect(await syncStates()).toEqual(["voided"]);
    expect((await conn.db.getRun("run_1"))?.state).toBe("hold");
    expect(await taskState(conn, "task_r")).toBe("done");
    expect(await receiptHolds()).toEqual([
      {
        task_id: null,
        dispatch_id: null,
        payload: {
          reason: "receipt_voided",
          receipt_id: receiptId,
          from: "active",
        },
      },
      {
        task_id: "task_r",
        dispatch_id: null,
        payload: {
          reason: "receipt_voided",
          receipt_id: receiptId,
          moved: false,
        },
      },
    ]);
  });

  test("a voided receipt on a held Task adds no Task event, so resume reads the earlier from", async () => {
    await gatedRun(conn, { gates: hqaGate, principals });
    tracker = fakeTracker();
    await recordKeeper("pr FAIL");
    expect(await taskState(conn, "task_r")).toBe("hold");
    edit("pr FAIL, edited");
    await quietCheck();
    expect(await syncStates()).toEqual(["voided"]);
    expect((await receiptHolds()).map((row) => row.task_id)).toEqual([null]);
    const resumed = await resume(conn.db, {
      run: "run_1",
      task: null,
      generation: 1,
      host: "local",
      now: () => new Date(),
    });
    expect(resumed.ok).toBe(true);
    expect(await taskState(conn, "task_r")).toBe("delivered");
  });

  test("a voided receipt on a delivered Task moves it to hold with its from", async () => {
    await gatedRun(conn, { gates: hqaGate, principals });
    tracker = fakeTracker();
    const receiptId = await recordKeeper("pr PASS");
    await conn.sql`update ledger.task set state = 'delivered' where task_id = 'task_r'`;
    edit("pr PASS, edited");
    await quietCheck();
    expect(await taskState(conn, "task_r")).toBe("hold");
    expect((await receiptHolds()).at(-1)).toEqual({
      task_id: "task_r",
      dispatch_id: null,
      payload: {
        reason: "receipt_voided",
        receipt_id: receiptId,
        from: "delivered",
      },
    });
  });
});

describeDb("pod check usage observations", () => {
  let conn: Connection;
  const start = new Date("2026-10-31T12:00:00Z");
  const later = (minutes: number) =>
    new Date(start.getTime() + minutes * 60_000);
  const line = "usage has no source for claude, codex; pod state shows unknown";

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    await freshRun(conn);
    await dispatched(conn, "ctx_1");
  });
  afterAll(() => conn.close());

  async function quiet(at: Date) {
    const { orca, log } = replay(conn, [
      ok("check", empty(), run),
      ok(
        "worker-list",
        workers([{ dispatchId: "ctx_1", workerState: "running" }]),
        run,
      ),
    ]);
    const outcome = await checkPass(
      conn.db,
      orca,
      null,
      log,
      input({ now: () => at }),
    );
    orca.assertDone();
    return outcome;
  }

  async function observations() {
    return conn.sql<
      {
        provider: string;
        seat: string | null;
        value: string | null;
        coverage: string;
        observed_ms: number;
        source: unknown;
      }[]
    >`select provider, seat, value, coverage, source,
        (extract(epoch from observed_at) * 1000)::float8 as observed_ms
      from ledger.usage_observation order by provider, id`;
  }

  test("a pass records one no_source row per pinned seat provider and names them last", async () => {
    const outcome = await quiet(start);
    expect(await observations()).toEqual([
      {
        provider: "claude",
        seat: null,
        value: null,
        coverage: "no_source",
        observed_ms: start.getTime(),
        source: { kind: "none" },
      },
      {
        provider: "codex",
        seat: null,
        value: null,
        coverage: "no_source",
        observed_ms: start.getTime(),
        source: { kind: "none" },
      },
    ]);
    expect(outcome.ok && outcome.result.nextSteps.at(-1)).toBe(line);
  });

  test("a pass within the hour records nothing and prints no usage line, and one after it records again", async () => {
    await quiet(start);
    const within = await quiet(later(30));
    expect(await observations()).toHaveLength(2);
    expect(within.ok && within.result.nextSteps).not.toContain(line);
    const after = await quiet(later(61));
    expect(await observations()).toHaveLength(4);
    expect(after.ok && after.result.nextSteps.at(-1)).toBe(line);
  });

  test("a pass that Orca refuses records no row, and the next pass records and prints the line", async () => {
    const { orca, log } = replay(conn, [
      {
        verb: "check",
        argv: run,
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "consumer_fenced", message: "no" },
        }),
      },
    ]);
    const refused = await checkPass(
      conn.db,
      orca,
      null,
      log,
      input({ now: () => start }),
    );
    expect(refused.ok).toBe(false);
    expect(await observations()).toEqual([]);
    const next = await quiet(later(1));
    expect(await observations()).toHaveLength(2);
    expect(next.ok && next.result.nextSteps.at(-1)).toBe(line);
  });

  test("a provider with a usage record row has a reader, so a later pass writes no no_source row for it", async () => {
    await conn.db.insertUsageObservation({
      provider: "claude",
      seat: null,
      window_start: later(-300),
      window_end: later(-120),
      value: "40",
      coverage: "measured",
      observed_at: later(-120),
      source: { kind: "usage record", window: "example-window", pace: "ok" },
    });
    const outcome = await quiet(start);
    expect(
      (await observations()).map((row) => [row.provider, row.coverage]),
    ).toEqual([
      ["claude", "measured"],
      ["codex", "no_source"],
    ]);
    expect(outcome.ok && outcome.result.nextSteps.at(-1)).toBe(
      "usage has no source for codex; pod state shows unknown",
    );
  });

  test("a Run with no pinned configuration records nothing and prints no usage line", async () => {
    await conn.sql`truncate config.snapshot cascade`;
    const outcome = await quiet(start);
    expect(await observations()).toEqual([]);
    expect(outcome.ok && outcome.result.nextSteps).not.toContain(line);
  });
});

describeDb("pod check settles a human wait the ledger settled", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  async function pass(entries: readonly TempEntry[]) {
    const { orca, log } = replay(conn, [
      ok("check", empty(null), run),
      ...entries,
      ok("worker-list", workers([]), run),
    ]);
    const outcome = await checkPass(
      conn.db,
      orca,
      null,
      log,
      input({ capacity: 2 }),
    );
    orca.assertDone();
    return outcome;
  }

  test("one pass sends the missing task-update once and a second pass sends nothing", async () => {
    await gatedRun(conn, {
      gates: { pr: { keeper: "human", type: "HQA" } },
      principals: { human: { tracker_account: "keeper-1" } },
      review: "human_wait",
    });
    await conn.db.transaction(async (tx) => {
      await moveTask(tx, "task_r", "delivered");
      await recordOutcome(tx, {
        task: "task_r",
        outcome: "PASS",
        at: new Date(),
        host: "local",
        source: { kind: "command", verb: "hqa record" },
      });
    });
    expect(await taskState(conn, "task_r")).toBe("done");
    expect(await taskState(conn, "task_s")).toBe("ready");

    const first = await pass([
      ok("task-update", {}, [
        "--id",
        "task_r",
        "--status",
        "completed",
        "--run",
        "run_1",
        "--from",
        "session-1",
      ]),
    ]);
    expect(first.ok).toBe(true);
    const second = await pass([]);
    expect(second.ok).toBe(true);
    expect(
      await conn.sql`select status from ledger.operation where intent = 'task_update'`,
    ).toEqual([{ status: "done" }]);
  });
});

describeDb("pod check names the coordinator's next step", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  const oneSeatEach = {
    seats: [
      { id: "dev-1", roles: ["developer"], runtime: "claude" },
      { id: "rev-1", roles: ["reviewer"], runtime: "codex" },
    ],
  };

  async function oneSeatRun(
    gates: Json = { pr: { keeper: "rev-1", type: "AQA" } },
  ) {
    await clearDb(conn);
    await activeRevision(conn.db, "policy", "default", { gates });
    await activeRevision(conn.db, "crew", "default", oneSeatEach);
    await activeRevision(conn.db, "process", "impl", processValue);
    await createRun(conn);
  }

  async function quiet(over: Partial<CheckInput> = {}) {
    const { orca, log } = replay(conn, [
      ok("check", empty(), run),
      ok("worker-list", workers([]), run),
    ]);
    const outcome = await checkPass(
      conn.db,
      orca,
      null,
      log,
      input({ capacity: 2, ...over }),
    );
    orca.assertDone();
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    return outcome.result.nextSteps;
  }

  const dispatchLine = (task: string, seat: string) =>
    `pod dispatch --task ${task} --seat ${seat} --generation 1`;
  const verdictLine = `gate pr (AQA, rev-1) waits on Task task_r at candidate ${headSha}: pod verdict post FILE --generation 1`;

  test("a ready worker Task with no Dispatch names pod dispatch", async () => {
    await oneSeatRun();
    expect(await quiet()).toContain(dispatchLine("task_b", "dev-1"));
  });

  test("a role filled by more than one Seat on this host names the role and pod brief", async () => {
    await freshRun(conn);
    expect(await quiet()).toContain(
      "pod dispatch --task task_b --seat SEAT --generation 1, with a Seat for role developer from pod brief (dev-1, both-1)",
    );
  });

  test("a reviewer Seat that built the change is not named for the review", async () => {
    await freshRun(conn);
    await dispatched(conn, "ctx_1", { seat: "both-1" });
    const built = await deliverTo(conn, "ctx_1", "task_b", { head: headSha });
    expect(built.result.nextSteps).toContain(dispatchLine("task_r", "rev-1"));
  });

  test("no dispatch line while no slot is free or after a refused dispatch op", async () => {
    await oneSeatRun();
    const named = (steps: string[]) =>
      steps.filter((line) => line.startsWith("pod dispatch"));
    expect(named(await quiet({ capacity: 0 }))).toEqual([]);
    const refused = await dispatch(
      conn.db,
      noCalls(),
      replay(conn, []).log,
      dispatchInput({ seat: "rev-1" }),
    );
    expect(refused).toMatchObject({
      ok: false,
      refusal: { code: "role_unfilled" },
    });
    expect(named(await quiet())).toEqual([]);
  });

  test("a failed dispatch op of a ready Task names the next op key until the Task has an open Dispatch", async () => {
    await oneSeatRun();
    const failed = replay(conn, [
      {
        verb: "worker-start",
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "dependency_not_ready", message: "not yet" },
        }),
      },
    ]);
    const refused = await dispatch(
      conn.db,
      failed.orca,
      failed.log,
      dispatchInput(),
    );
    expect(refused).toMatchObject({ ok: false, refusal: { code: "failed" } });
    const key = derivedOpKey("dispatch", {
      run_id: "run_1",
      task_id: "task_b",
      seat: "dev-1",
      attempt: "2",
    });
    const named = (steps: string[]) =>
      steps.filter((line) => line.startsWith("pod dispatch"));
    expect(named(await quiet())).toEqual([
      `${dispatchLine("task_b", "dev-1")} --op-key ${key}`,
    ]);
    await dispatched(conn, "ctx_1", { opKey: key });
    expect(named(await quiet())).toEqual([]);
  });

  test("a delivered Task waiting on an AQA gate names pod verdict post in the pass that read it", async () => {
    await oneSeatRun();
    await dispatched(conn, "ctx_1", { seat: "dev-1" });
    const built = await deliverTo(conn, "ctx_1", "task_b", { head: headSha });
    expect(built.result.nextSteps).toContain(dispatchLine("task_r", "rev-1"));
    await dispatched(conn, "ctx_2", { task: "task_r", seat: "rev-1" });
    const reviewed = await deliverTo(conn, "ctx_2", "task_r");
    expect(reviewed.result.nextSteps).toContain(verdictLine);
    expect(
      reviewed.result.nextSteps.filter((line) =>
        line.startsWith("pod dispatch"),
      ),
    ).toEqual([]);

    const posted = await postVerdict(
      conn.db,
      noCalls(),
      receiptLog(conn.db, "local"),
      {
        file: {
          gate: "pr",
          task: "task_r",
          head_sha: headSha,
          reviewer: "rev-1",
          outcome: "PASS",
        },
        generation: 1,
        host: "local",
        command: "pod verdict post v.yaml --generation 1",
        now: () => new Date(),
      },
    );
    expect(posted.ok).toBe(true);
    expect(await quiet()).not.toContain(verdictLine);
  });

  test("a Task waiting on an HQA gate names its keeper and pod hqa record", async () => {
    await gatedRun(conn, {
      gates: { pr: { keeper: "human", type: "HQA" } },
      principals: { human: { tracker_account: "keeper-1" } },
    });
    expect(await quiet()).toContain(
      "waiting on pr (human): human runs pod hqa record story:S-1 --generation 1 after the verdict comment, or a listed delegate posts the verdict comment with keeper-quote: and delegated-by: lines and pod check records it",
    );
  });
});

describeDb("pod check after a merge FAIL", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  async function quiet() {
    const { orca, log } = replay(conn, [
      ok("check", empty(), run),
      ok("worker-list", workers([]), run),
    ]);
    const outcome = await checkPass(
      conn.db,
      orca,
      null,
      log,
      input({ capacity: 2 }),
    );
    orca.assertDone();
    if (!outcome.ok) throw new Error(outcome.refusal.message);
    return outcome.result.nextSteps;
  }

  test("pod check names no land dispatch while the re-armed merge gate waits", async () => {
    await mergeRun(conn);
    await failMerge(conn, fakeTracker());
    await passReworkReview(conn);
    const steps = await quiet();
    expect(steps).toContain(
      "waiting on merge (human): human runs pod hqa record story:S-1 --generation 1 after the verdict comment, or a listed delegate posts the verdict comment with keeper-quote: and delegated-by: lines and pod check records it",
    );
    expect(steps.filter((line) => line.includes("task_l"))).toEqual([]);
    expect(await taskState(conn, "task_l")).toBe("pending");
  });

  test("pod check sends no new task-update for a failed merge Task already settled failed", async () => {
    await mergeRun(conn);
    await setState(conn, "task_m", "delivered");
    await conn.db.transaction((tx) =>
      recordOutcome(tx, {
        task: "task_m",
        outcome: "FAIL",
        at: new Date(),
        host: "local",
        source: { kind: "command", verb: "hqa record" },
      }),
    );
    const opKey = derivedOpKey("task_update", {
      run_id: "run_1",
      task_id: "task_m",
      status: "failed",
    });
    await conn.db.insertOperation({
      op_key: opKey,
      intent: "task_update",
      owner_generation: 1,
      at: new Date(),
    });
    await conn.db.moveOperation(
      opKey,
      "done",
      { task_id: "task_m", status: "failed" },
      new Date(),
    );
    expect(await taskState(conn, "task_m")).toBe("failed");
    await quiet();
    expect(
      await conn.sql`select op_key from ledger.operation where intent = 'task_update'`,
    ).toEqual([{ op_key: opKey }]);
  });
});
