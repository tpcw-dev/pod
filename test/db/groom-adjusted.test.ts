import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { parse } from "yaml";
import { makeReplayOrca } from "../../src/adapters/orca/replay.ts";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import { checkPass } from "../../src/core/check/check.ts";
import { launchLeaseSeconds } from "../../src/core/check/reconcile.ts";
import type { Json } from "../../src/core/domain/json.ts";
import {
  adjustmentSnap,
  readAdjustment,
} from "../../src/core/groom/adjusted.ts";
import {
  proposeGroom,
  type ProposeInput,
} from "../../src/core/groom/propose.ts";
import { derivedOpKey } from "../../src/core/ledger/op-key.ts";
import { receiptLog } from "../../src/core/ledger/receipts.ts";
import type { OrcaPort } from "../../src/core/ports/orca.ts";
import type { RepoReader } from "../../src/core/ports/repo-reader.ts";
import { runCreate, type RunCreateInput } from "../../src/core/run/create.ts";
import {
  drainOutbox,
  OUTBOX_MAX_TRIES,
} from "../../src/core/tracker/outbox.ts";
import {
  fixtures,
  noCalls,
  ok,
  type TempEntry,
} from "../orca/temp-fixtures.ts";
import { fakeTracker, trackerStory, type FakeTracker } from "./fake-tracker.ts";
import { envelope, storeRevision } from "./fixtures.ts";
import { clearDb, describeDb, openDb, resetDb } from "./helpers.ts";
import { dispatched, empty, freshRun, workers } from "./run-fixture.ts";
import { activeRevision, processValue, seedConfig } from "./seed.ts";

const sha = "abc1234def5678abc1234def5678abc1234def56";
const ref = { provider: "linear", external_id: "S-1" };
const runCreateBase = derivedOpKey("run_create", ref);

const gatesTable = (keeper: string, status = "pending") =>
  [
    "## Gates",
    "",
    "| Gate | Type | Gatekeeper | Status |",
    "| -- | -- | -- | -- |",
    `| PR review | AQA | ${keeper} | ${status} |`,
  ].join("\n");

let onCheck: (() => Promise<void>) | null = null;

const reader: RepoReader = {
  resolve: () => Promise.resolve(sha),
  grep: (_repo, _sha, _under, pattern) =>
    Promise.resolve(
      "word" in pattern && pattern.word === "parseThing"
        ? [{ path: "src/a.ts", line: 3, text: "  parseThing();" }]
        : [],
    ),
  show: () => Promise.resolve(""),
  exists: () => Promise.resolve(true),
  runCheck: async (_repo, _sha, command) => {
    if (onCheck !== null) await onCheck();
    return { command, state: "fails", exit: 1 };
  },
  changedFiles: () => Promise.resolve([]),
};

const groomValue = (
  parse(readFileSync("specs/groom/default.yaml", "utf8")) as {
    value: Json;
  }
).value;

async function seedGroom(conn: Connection): Promise<void> {
  await activeRevision(conn.db, "groom", "default", groomValue);
  for (const [name, size] of [
    ["impl-small", ["xs", "s"]],
    ["impl-medium", ["m"]],
  ] as const)
    await activeRevision(conn.db, "process", name, {
      ...processValue,
      selector: { stage: "impl", size: [...size] },
    } as Json);
  const policy = await storeRevision(conn.db, {
    ...envelope("policy", "p", {
      gates: { pr: { keeper: "rev-1", type: "AQA" } },
      profiles: { "hands-off": {} },
      active_profile: "hands-off",
    }),
    scope: "project",
    scope_ref: "p",
  });
  const activated = await conn.db.activate({
    scope: "project",
    scope_ref: "p",
    kind: "policy",
    name: "p",
    expected: null,
    revision_id: policy.id,
    bundle_id: null,
    activated_by: "operator",
    activated_at: new Date(),
  });
  if (!activated.ok) throw new Error("policy p is already active");
}

describeDb("groom adjustments", () => {
  let conn: Connection;
  let tracker: FakeTracker;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    onCheck = null;
    await clearDb(conn);
    await seedConfig(conn.db);
    await seedGroom(conn);
    tracker = fakeTracker(
      trackerStory({
        points: null,
        size: null,
        description: gatesTable("rev-1"),
      }),
    );
  });
  afterAll(() => conn.close());

  const log = () => receiptLog(conn.db, "local");

  function groomInput(over: Partial<ProposeInput> = {}): ProposeInput {
    return {
      story: ref,
      stage: null,
      points: 2,
      reason: "one change",
      repo: "/repo",
      sha,
      ref: "origin/main",
      date: "2026-12-11",
      functions: ["parseThing"],
      asserts: [],
      checks: ["exit 1"],
      files: ["src/a.ts"],
      timeoutMs: 1000,
      host: "local",
      actor: "person:operator",
      command: "pod groom story:S-1",
      project: "p",
      now: () => new Date(),
      ...over,
    };
  }

  function groom(over: Partial<ProposeInput> = {}) {
    return proposeGroom(conn.db, tracker, reader, log(), groomInput(over));
  }

  async function check() {
    const snap = await adjustmentSnap(conn.db, ref);
    return readAdjustment(conn.db, tracker.story, {
      via: "check",
      host: "local",
      now: () => new Date(),
      snap,
    });
  }

  function drain() {
    return drainOutbox(conn.db, tracker, log(), {
      run_id: null,
      generation: 0,
      host: "local",
      now: () => new Date(),
    });
  }

  function edit(over: Partial<FakeTracker["story"]>) {
    tracker.story = { ...tracker.story, ...over };
  }

  async function count(type: string): Promise<number> {
    const [row] = await conn.sql<{ n: number }[]>`
      select count(*)::int as n from ledger.event where type = ${type}`;
    return row?.n ?? 0;
  }

  async function adjusted() {
    return conn.sql<{ payload: Record<string, unknown> }[]>`
      select payload from ledger.event where type = 'groom_adjusted' order by id`;
  }

  async function statusRows() {
    return conn.sql<{ status: string; acked: boolean }[]>`
      select payload->>'status' as status, acked_at is not null as acked
      from ledger.outbox where payload->>'kind' = 'status' order by id`;
  }

  async function operation(opKey: string) {
    const [row] = await conn.sql<{ status: string; result_ref: unknown }[]>`
      select status, result_ref from ledger.operation where op_key = ${opKey}`;
    return row ?? null;
  }

  function orcaWith(
    entries: readonly TempEntry[],
    before?: () => Promise<void>,
  ) {
    const replay = makeReplayOrca({
      dir: fixtures(entries),
      sink: receiptLog(conn.db, "local").sink,
    });
    const port: OrcaPort = {
      ...replay,
      runCreate: async (req) => {
        if (before !== undefined) await before();
        return replay.runCreate(req);
      },
    };
    return { port, replay };
  }

  const createInput: RunCreateInput = {
    story: "S-1",
    process: { name: "impl", rev: 1 },
    size: "s",
    stage: "impl",
    coordinator: "session-1",
    host: "local",
    provider: "linear",
    command: "pod run create story:S-1",
    now: () => new Date(),
  };

  const created = (runId: string): TempEntry[] => [
    ok("run-create", { run: { id: runId } }),
    ok("task-create", { task: { id: `${runId}_b`, status: "ready" } }),
    ok("task-create", { task: { id: `${runId}_r`, status: "pending" } }),
  ];

  function create(orca: OrcaPort) {
    return runCreate(conn.db, orca, tracker, log(), createInput);
  }

  async function crossTo3(): Promise<void> {
    edit({ points: 3, size: "m" });
    const cross = await check();
    expect(cross?.tier_crossed).toBe(true);
  }

  test("a proposal records the Gates rows, and a check with nothing changed writes no adjustment", async () => {
    expect((await groom()).ok).toBe(true);
    const [proved] = await conn.sql<{ gate_rows: unknown }[]>`
      select payload->'gate_rows' as gate_rows from ledger.event where type = 'groom_proved'`;
    expect(proved?.gate_rows).toEqual([["pr review", "AQA", "rev-1"]]);
    expect(await check()).toBeNull();
    expect(await count("groom_adjusted")).toBe(0);
  });

  test("an estimate change writes one groom_adjusted with before, after, and the actor, and a repeat check writes none", async () => {
    expect((await groom()).ok).toBe(true);
    edit({
      points: 1,
      changedBy: {
        estimate: { actor: "user-7", at: "2026-12-11T10:00:00Z" },
        description: null,
      },
    });
    const first = await check();
    expect(first).toMatchObject({
      tier_crossed: false,
      lines: ["groom_adjusted: story:S-1 points 2 -> 1"],
    });
    expect(await check()).toBeNull();
    expect((await adjusted()).map((row) => row.payload)).toEqual([
      expect.objectContaining({
        story: "S-1",
        before: { points: 2, gates: [["pr review", "AQA", "rev-1"]] },
        after: { points: 1, gates: [["pr review", "AQA", "rev-1"]] },
        actor: "user-7",
        tier_crossed: false,
        via: "check",
      }),
    ]);
    expect(await statusRows()).toEqual([{ status: "Todo", acked: true }]);
  });

  test("a change from 2 to 3 points crosses a tier: it enqueues Pending-groom and names the next groom", async () => {
    expect((await groom()).ok).toBe(true);
    edit({ points: 3, size: "m" });
    expect(await check()).toMatchObject({
      tier_crossed: true,
      lines: [
        "groom_adjusted: story:S-1 points 2 -> 3",
        "next: pod groom story:S-1",
      ],
    });
    expect((await adjusted())[0]?.payload).toMatchObject({ actor: "unknown" });
    await drain();
    expect(tracker.story.status).toBe("Pending-groom");
    expect(await statusRows()).toEqual([
      { status: "Todo", acked: true },
      { status: "Pending-groom", acked: true },
    ]);
  });

  test("a keeper edit in the Gates table is an adjustment, and a Status change alone is not", async () => {
    expect((await groom()).ok).toBe(true);
    edit({ description: gatesTable("rev-1", "pass") });
    expect(await check()).toBeNull();
    edit({ description: gatesTable("rev-2", "pass") });
    expect(await check()).toMatchObject({
      tier_crossed: false,
      lines: ["groom_adjusted: story:S-1 points 2 -> 2, gates changed"],
    });
  });

  test("with no Gates table only the points are compared", async () => {
    edit({ description: "## Goal\n\nNo table." });
    expect((await groom()).ok).toBe(true);
    edit({ description: gatesTable("rev-9") });
    expect(await check()).toBeNull();
    edit({ points: 1 });
    expect(await check()).toMatchObject({
      lines: ["groom_adjusted: story:S-1 points 2 -> 1"],
    });
  });

  test("on a hands-off project a groom after a cross refuses needs_groom and writes no proposal; the next groom proposes and moves the Story to Todo", async () => {
    expect((await groom()).ok).toBe(true);
    edit({ points: 3, size: "m" });
    const refused = await groom({ points: 3 });
    expect(refused).toMatchObject({
      ok: false,
      refusal: {
        code: "needs_groom",
        message:
          "story:S-1 points moved from 2 to 3, across a groom tier; the adjustment is recorded and the Story is back in Pending-groom",
      },
    });
    expect(await count("groom_proved")).toBe(1);
    expect(await count("groom_adjusted")).toBe(1);
    expect(await statusRows()).toEqual([
      { status: "Todo", acked: true },
      { status: "Pending-groom", acked: true },
    ]);
    const next = await groom({ points: 3 });
    expect(next).toMatchObject({
      ok: true,
      result: {
        recorded: true,
        adjusted: [],
        route: { profile: "hands-off", moved: true, status: "Todo" },
      },
    });
    expect(await count("groom_adjusted")).toBe(1);
    expect(tracker.statuses).toEqual(["Todo", "Pending-groom", "Todo"]);
  });

  test("a crossing row the tracker fails keeps every groom refusing until it is acked, then Pending-groom lands before Todo", async () => {
    expect((await groom()).ok).toBe(true);
    edit({ points: 3, size: "m" });
    tracker.failStatus = true;
    const notConfirmed = {
      ok: false,
      refusal: {
        code: "needs_groom",
        message:
          "story:S-1 points moved from 2 to 3, across a groom tier; the move back to Pending-groom is not confirmed by the tracker: timeout",
      },
    };
    expect(await groom({ points: 3 })).toMatchObject(notConfirmed);
    expect(await groom({ points: 3 })).toMatchObject(notConfirmed);
    expect(await count("groom_proved")).toBe(1);
    expect(await statusRows()).toEqual([
      { status: "Todo", acked: true },
      { status: "Pending-groom", acked: false },
    ]);
    tracker.failStatus = false;
    expect(await groom({ points: 3 })).toMatchObject({
      ok: true,
      result: { route: { moved: true } },
    });
    await drain();
    expect(tracker.story.status).toBe("Todo");
    expect(tracker.statuses).toEqual(["Todo", "Pending-groom", "Todo"]);
  });

  test("a crossing row committed and not drained is delivered by the next groom before its proposal", async () => {
    expect((await groom()).ok).toBe(true);
    await crossTo3();
    expect(await statusRows()).toEqual([
      { status: "Todo", acked: true },
      { status: "Pending-groom", acked: false },
    ]);
    expect((await groom({ points: 3 })).ok).toBe(true);
    expect(tracker.statuses).toEqual(["Todo", "Pending-groom", "Todo"]);
  });

  test("a parked crossing row keeps the groom refusing and names the parked row", async () => {
    expect((await groom()).ok).toBe(true);
    await crossTo3();
    const [parked] = await conn.sql<{ id: number }[]>`
      update ledger.outbox set tries = ${OUTBOX_MAX_TRIES}, last_error = 'timeout'
      where payload->>'status' = 'Pending-groom' returning id`;
    const parkedId = parked?.id;
    expect(await groom({ points: 3 })).toMatchObject({
      ok: false,
      refusal: {
        code: "needs_groom",
        message: `story:S-1 points moved from 2 to 3, across a groom tier; the move back to Pending-groom is not confirmed by the tracker: parked; tracker outbox row ${parkedId}: fix the cause, then run pod outbox retry ${parkedId}`,
      },
    });
    expect(tracker.statuses).toEqual(["Todo"]);
  });

  test("a crossing row parked on payload_invalid is named without the retry verb", async () => {
    expect((await groom()).ok).toBe(true);
    await crossTo3();
    const [parked] = await conn.sql<{ id: number }[]>`
      update ledger.outbox set tries = ${OUTBOX_MAX_TRIES}, last_error = 'payload_invalid'
      where payload->>'status' = 'Pending-groom' returning id`;
    const outcome = await groom({ points: 3 });
    expect(outcome).toMatchObject({
      ok: false,
      refusal: {
        code: "needs_groom",
        message: `story:S-1 points moved from 2 to 3, across a groom tier; the move back to Pending-groom is not confirmed by the tracker: parked; tracker outbox row ${parked?.id}: a retry cannot fix its payload`,
      },
    });
    expect(JSON.stringify(outcome)).not.toContain("pod outbox retry");
  });

  test("a tier cross recorded while the groom runs its checks makes the groom refuse with nothing written", async () => {
    expect((await groom()).ok).toBe(true);
    edit({ points: 1, size: "xs" });
    expect((await check())?.tier_crossed).toBe(false);
    onCheck = async () => {
      onCheck = null;
      await crossTo3();
    };
    const raced = await groom({ points: 1, reason: "smaller" });
    expect(raced).toMatchObject({
      ok: false,
      refusal: { code: "needs_groom" },
    });
    if (raced.ok) return;
    expect(raced.refusal.message).toContain("(cross:");
    expect(await count("groom_proved")).toBe(1);
    await drain();
    expect(tracker.story.status).toBe("Pending-groom");
    expect((await statusRows()).map((row) => row.status)).toEqual([
      "Todo",
      "Pending-groom",
    ]);
  });

  test("a tracker edit during the checks with no adjustment yet refuses changed", async () => {
    expect((await groom()).ok).toBe(true);
    onCheck = () => {
      onCheck = null;
      edit({ description: gatesTable("rev-3") });
      return Promise.resolve();
    };
    const raced = await groom({ reason: "again" });
    expect(raced).toMatchObject({
      ok: false,
      refusal: { code: "needs_groom" },
    });
    if (raced.ok) return;
    expect(raced.refusal.message).toContain(
      "(changed: the Gates rows changed)",
    );
    expect(await count("groom_proved")).toBe(1);
  });

  test("an adjustment read that waits on the proposal's lock compares nothing against the new proposal", async () => {
    expect((await groom()).ok).toBe(true);
    const staleSnap = await adjustmentSnap(conn.db, ref);
    const stale = { ...tracker.story };
    expect(stale.points).toBe(2);
    let release = () => {};
    const latch = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    let held = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const gated: FakeTracker = {
      ...tracker,
      async readStory(story) {
        reads += 1;
        if (reads === 2) {
          held();
          await latch;
        }
        return tracker.readStory(story);
      },
    };
    const proposal = proposeGroom(
      conn.db,
      gated,
      reader,
      log(),
      groomInput({ points: 1, reason: "smaller" }),
    );
    await holding;
    let settled = false;
    const reading = readAdjustment(conn.db, stale, {
      via: "check",
      host: "local",
      now: () => new Date(),
      snap: staleSnap,
    }).then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    release();
    expect((await proposal).ok).toBe(true);
    expect(await reading).toBeNull();
    expect(await check()).toBeNull();
    expect(await count("groom_adjusted")).toBe(0);
  });

  test("run create refuses needs_groom after a cross, with no operation row and no Orca call, until a new proposal", async () => {
    expect((await groom()).ok).toBe(true);
    await crossTo3();
    tracker.failStatus = true;
    const unacked = await create(noCalls());
    expect(unacked).toMatchObject({
      ok: false,
      refusal: {
        code: "needs_groom",
        message:
          "story:S-1 points moved from 2 to 3, across a groom tier; the move back to Pending-groom is not confirmed by the tracker: timeout",
      },
    });
    tracker.failStatus = false;
    const acked = await create(noCalls());
    expect(acked).toMatchObject({
      ok: false,
      refusal: {
        code: "needs_groom",
        message:
          "story:S-1 points moved from 2 to 3, across a groom tier; it is back in Pending-groom",
      },
    });
    expect(await operation(runCreateBase)).toBeNull();
    expect((await groom({ points: 3 })).ok).toBe(true);
    const { port, replay } = orcaWith(created("run_1"));
    expect(await create(port)).toMatchObject({
      ok: true,
      result: { run_id: "run_1" },
    });
    replay.assertDone();
  });

  test("run create changes between its entry read and its first transaction refuse with no operation row", async () => {
    expect((await groom()).ok).toBe(true);
    let reads = 0;
    const moving: FakeTracker = {
      ...tracker,
      async readStory(story) {
        reads += 1;
        const got = await tracker.readStory(story);
        if (reads === 1) edit({ points: 1 });
        return got;
      },
    };
    const outcome = await runCreate(
      conn.db,
      noCalls(),
      moving,
      log(),
      createInput,
    );
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "needs_groom" },
    });
    expect(await operation(runCreateBase)).toBeNull();
  });

  test("a cross committed while Orca creates the run records a failed attempt naming the Orca run, and the next attempt after a regroom records the Run", async () => {
    expect((await groom()).ok).toBe(true);
    const { port, replay } = orcaWith(
      [ok("run-create", { run: { id: "run_empty" } })],
      crossTo3,
    );
    const outcome = await create(port);
    replay.assertDone();
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "needs_groom" },
    });
    if (outcome.ok) return;
    expect(outcome.refusal.message).toContain(
      "Orca run run_empty is left empty",
    );
    expect(await operation(runCreateBase)).toEqual({
      status: "done",
      result_ref: {
        outcome: "failed",
        verb: "run-create",
        refused: "needs_groom",
        reason: "cross",
        orca_run_id: "run_empty",
      },
    });
    expect(await conn.db.getRun("run_empty")).toBeNull();
    expect(
      (await conn.db.getStory("linear", "S-1"))?.run_id ?? null,
    ).toBeNull();
    expect((await create(noCalls())).ok).toBe(false);
    expect(await operation(`${runCreateBase}:2`)).toBeNull();
    expect((await groom({ points: 3 })).ok).toBe(true);
    const next = orcaWith(created("run_2"));
    expect(await create(next.port)).toMatchObject({
      ok: true,
      result: { run_id: "run_2" },
    });
    next.replay.assertDone();
    expect(await operation(`${runCreateBase}:2`)).toMatchObject({
      status: "done",
      result_ref: { run_id: "run_2" },
    });
  });

  test("a tracker edit while Orca creates the run records a failed attempt with reason changed", async () => {
    expect((await groom()).ok).toBe(true);
    const { port } = orcaWith(
      [ok("run-create", { run: { id: "run_empty" } })],
      () => {
        edit({ points: 1 });
        return Promise.resolve();
      },
    );
    expect(await create(port)).toMatchObject({
      ok: false,
      refusal: { code: "needs_groom" },
    });
    expect(await operation(runCreateBase)).toMatchObject({
      result_ref: { reason: "changed", orca_run_id: "run_empty" },
    });
  });

  async function stoppedBeforeOrca(): Promise<void> {
    await conn.db.insertOperation({
      op_key: runCreateBase,
      intent: "run_create",
      owner_generation: 1,
      at: new Date(),
    });
    await conn.db.upsertStory({
      provider: "linear",
      external_id: "S-1",
      size: "s",
      stage: "impl",
      run_id: null,
      dependencies: [],
      synced_at: new Date(),
      status: "Backlog",
      title: "Story S-1",
      kickoff_line: null,
    });
  }

  async function stoppedAfterReceipt(runId: string): Promise<void> {
    await stoppedBeforeOrca();
    const receipts = receiptLog(conn.db, "local");
    const orca = makeReplayOrca({
      dir: fixtures([ok("run-create", { run: { id: runId } })]),
      sink: receipts.sink,
    });
    receipts.at({ run_id: null, task_id: null, op_key: runCreateBase });
    await orca.runCreate({
      objective: "Pod Run for story:S-1",
      from: "session-1",
    });
  }

  test("a rerun after a stop between the run-create receipt and the Run records the Run with the receipt's run id and no new Orca run", async () => {
    expect((await groom()).ok).toBe(true);
    await stoppedAfterReceipt("run_seen");
    const { port, replay } = orcaWith(created("run_seen").slice(1));
    expect(await create(port)).toMatchObject({
      ok: true,
      result: { run_id: "run_seen" },
    });
    replay.assertDone();
  });

  for (const acked of [true, false])
    test(`a rerun after the receipt, on a Story crossed with its row ${acked ? "acked" : "unacked"}, records the failed attempt with that Orca run`, async () => {
      expect((await groom()).ok).toBe(true);
      await stoppedAfterReceipt("run_seen");
      await crossTo3();
      if (acked) await drain();
      else tracker.failStatus = true;
      const outcome = await create(noCalls());
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "needs_groom" },
      });
      expect(await operation(runCreateBase)).toEqual({
        status: "done",
        result_ref: {
          outcome: "failed",
          verb: "run-create",
          refused: "needs_groom",
          reason: "cross",
          orca_run_id: "run_seen",
        },
      });
      expect(await conn.db.getRun("run_seen")).toBeNull();
      expect((await statusRows()).at(-1)).toEqual({
        status: "Pending-groom",
        acked,
      });
      expect((await create(noCalls())).ok).toBe(false);
      expect(await operation(`${runCreateBase}:2`)).toBeNull();
      tracker.failStatus = false;
      expect((await groom({ points: 3 })).ok).toBe(true);
      const next = orcaWith(created("run_2"));
      expect(await create(next.port)).toMatchObject({
        ok: true,
        result: { run_id: "run_2" },
      });
      next.replay.assertDone();
    });

  test("a pending run_create with no receipt still refuses launch_unknown, also when the Story needs a groom", async () => {
    expect((await groom()).ok).toBe(true);
    await stoppedBeforeOrca();
    await crossTo3();
    expect(await create(noCalls())).toMatchObject({
      ok: false,
      refusal: { code: "launch_unknown" },
    });
    expect(await operation(runCreateBase)).toMatchObject({ status: "pending" });
  });

  test("two concurrent reruns of one pending run_create record one Run", async () => {
    expect((await groom()).ok).toBe(true);
    await stoppedAfterReceipt("run_seen");
    const first = orcaWith(created("run_seen").slice(1));
    await Promise.allSettled([create(first.port), create(noCalls())]);
    expect(await operation(runCreateBase)).toMatchObject({
      status: "done",
      result_ref: { run_id: "run_seen" },
    });
    const [runs] = await conn.sql<{ n: number }[]>`
      select count(*)::int as n from ledger.run`;
    expect(runs?.n).toBe(1);
  });
});

describeDb("pod check groom readback", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  test("a check pass records a tier-crossing adjustment once, names the next groom, and moves the Story back to Pending-groom", async () => {
    await freshRun(conn);
    await dispatched(conn, "ctx_1");
    await seedGroom(conn);
    const tracker = fakeTracker(trackerStory({ points: null, size: null }));
    const groomed = await proposeGroom(
      conn.db,
      tracker,
      reader,
      receiptLog(conn.db, "local"),
      {
        story: ref,
        stage: null,
        points: 2,
        reason: "one change",
        repo: "/repo",
        sha,
        ref: "origin/main",
        date: "2026-12-11",
        functions: ["parseThing"],
        asserts: [],
        checks: ["exit 1"],
        files: ["src/a.ts"],
        timeoutMs: 1000,
        host: "local",
        actor: "person:operator",
        command: "pod groom story:S-1",
        now: () => new Date(),
      },
    );
    expect(groomed.ok).toBe(true);
    tracker.story = { ...tracker.story, points: 3, size: "m" };
    const run = ["--run", "run_1"];
    const outcomes = [];
    for (let i = 0; i < 2; i += 1) {
      const log = receiptLog(conn.db, "local");
      const orca = makeReplayOrca({
        dir: fixtures([
          ok("check", empty(null), run),
          ok(
            "worker-list",
            workers([{ dispatchId: "ctx_1", workerState: "running" }]),
            run,
          ),
        ]),
        sink: log.sink,
      });
      outcomes.push(
        await checkPass(conn.db, orca, tracker, log, {
          run: "run_1",
          generation: 1,
          host: "local",
          capacity: 1,
          leaseSeconds: launchLeaseSeconds,
          now: () => new Date(),
        }),
      );
    }
    expect(outcomes[0]).toMatchObject({
      ok: true,
      result: {
        nextSteps: expect.arrayContaining([
          "groom_adjusted: story:S-1 points 2 -> 3",
          "next: pod groom story:S-1",
        ]),
      },
    });
    expect(outcomes[1]).toMatchObject({
      ok: true,
      result: {
        nextSteps: expect.not.arrayContaining([
          "groom_adjusted: story:S-1 points 2 -> 3",
        ]),
      },
    });
    const [events] = await conn.sql<{ n: number }[]>`
      select count(*)::int as n from ledger.event where type = 'groom_adjusted'`;
    expect(events?.n).toBe(1);
    expect(tracker.story.status).toBe("Pending-groom");
  });
});
