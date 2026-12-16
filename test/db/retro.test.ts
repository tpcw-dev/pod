import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { makeFixtureCodeHost } from "../../src/adapters/code-host/fixture.ts";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import { dispatch } from "../../src/core/dispatch/dispatch.ts";
import type { Json } from "../../src/core/domain/json.ts";
import type { Finding } from "../../src/core/domain/retro.ts";
import type { OrcaPort } from "../../src/core/ports/orca.ts";
import { retroRecord } from "../../src/core/retro/record.ts";
import { retroRun, type RetroRunInput } from "../../src/core/retro/run.ts";
import { closeStepKey } from "../../src/core/run/close-record.ts";
import { takeover } from "../../src/core/run/takeover.ts";
import { normalizeExpected } from "../../src/core/learning/match.ts";
import { receiptLog } from "../../src/core/ledger/receipts.ts";
import {
  noCalls,
  ok,
  unknownReply,
  type TempEntry,
} from "../orca/temp-fixtures.ts";
import { launchedRun } from "./close-ports.ts";
import { envelope, storeRevision } from "./fixtures.ts";
import { clearDb, describeDb, openDb, resetDb } from "./helpers.ts";
import {
  createRun,
  dispatchInput,
  events,
  replay,
  started,
  worktreeId,
} from "./run-fixture.ts";
import { activeRevision, crewValue, processValue } from "./seed.ts";
import { runShow, runUse, staleHandle } from "./takeover-fixture.ts";
import { fsTranscriptFinder } from "../../src/adapters/transcripts/finder.ts";
import type { HarnessRoots } from "../../src/adapters/transcripts/finder.ts";
import {
  claude,
  claudeSession,
  grok,
  grokSession,
  transcriptRoots,
} from "../adapters/transcript-roots.ts";

const hold = ["timeout", "cancel", "unknown"];
const method = "Read each finding class and quote the transcript line.";

const retroProcess = {
  ...processValue,
  roles: [...processValue.roles, "retro"],
  steps: [
    ...processValue.steps,
    { id: "retro", type: "worker", role: "retro", after: "close", method },
  ],
  edges: [
    ...processValue.edges,
    { from: "retro", on: "done", to: "done" },
    { from: "retro", on: hold, to: "hold" },
  ],
};

const retroCrew = {
  seats: [
    ...crewValue.seats,
    { id: "retro-1", roles: ["retro"], runtime: "claude" },
    { id: "dev-retro", roles: ["developer", "retro"], runtime: "claude" },
  ],
};

const hostValue = {
  driver: "hat-a",
  hostnames: ["local"],
  manager: true,
  slots: { default: 2, max: 3 },
  reserved: {},
  projects: ["*"],
  transcripts: { claude: "/transcripts/{session_id}.jsonl" },
};

let clock = Date.parse("2026-11-11T00:00:00.000Z");
const now = () => new Date((clock += 1000));

let conn: Connection;
let roots: HarnessRoots;
let specs: string[];
let froms: (string | undefined)[];

function recording(entries: readonly TempEntry[]) {
  const { orca, log } = replay(conn, entries);
  const port: OrcaPort = {
    ...orca,
    taskCreate: (request) => {
      specs.push(request.spec);
      froms.push(request.from);
      return orca.taskCreate(request);
    },
  };
  return { orca, port, log };
}

function withSession(dispatchId: string, taskId: string, sessionId: string) {
  const reply = started(dispatchId, taskId) as {
    launch: { effective: Record<string, unknown> };
  };
  return {
    ...reply,
    launch: {
      ...reply.launch,
      effective: { ...reply.launch.effective, sessionId },
    },
  };
}

function grokReceipt(dispatchId: string, taskId: string) {
  const reply = started(dispatchId, taskId) as {
    launch: { effective: Record<string, unknown> };
  };
  return {
    ...reply,
    launch: {
      ...reply.launch,
      effective: { agent: "grok", model: "grok-4", effort: "medium" },
    },
  };
}

async function activateHost(value: Json) {
  const revision = await storeRevision(conn.db, {
    ...envelope("host", "local", value),
    scope: "host",
    scope_ref: "local",
  });
  await conn.db.activate({
    scope: "host",
    scope_ref: "local",
    kind: "host",
    name: "local",
    expected: null,
    revision_id: revision.id,
    bundle_id: null,
    activated_by: "operator",
    activated_at: now(),
  });
}

async function launch(taskId: string, seat: string, reply: unknown) {
  const { orca, log } = replay(conn, [ok("worker-start", reply)]);
  const outcome = await dispatch(
    conn.db,
    orca,
    log,
    dispatchInput({ task: taskId, seat, capacity: 10 }),
  );
  if (!outcome.ok) throw new Error(outcome.refusal.message);
}

async function launchBefore(taskId: string, seat: string, reply: unknown) {
  await conn.db.setRunState("run_1", "active");
  await conn.db.setTaskState(taskId, "ready");
  await launch(taskId, seat, reply);
  await conn.db.setTaskState(taskId, "done");
  await conn.db.setRunState("run_1", "done");
}

async function seed(kinds: string[] = ["lead", "tech"]) {
  await clearDb(conn);
  roots = transcriptRoots();
  specs = [];
  froms = [];
  await activeRevision(conn.db, "policy", "default", {
    gates: ["pr"],
    learning: { kinds },
  });
  await activeRevision(conn.db, "crew", "default", retroCrew);
  await activeRevision(conn.db, "process", "impl", retroProcess);
  await activateHost(hostValue);
  await createRun(conn);
  await launch("task_b", "dev-1", withSession("ctx_dev", "task_b", "sess-1"));
  await conn.db.setTaskState("task_b", "done");
  await conn.db.setTaskState("task_r", "ready");
  await launch("task_r", "rev-1", grokReceipt("ctx_rev", "task_r"));
  await conn.db.setTaskState("task_r", "done");
  await conn.db.appendEvent({
    type: "pr",
    ts: now(),
    host: "local",
    run_id: "run_1",
    task_id: "task_b",
    dispatch_id: "ctx_dev",
    op_key: null,
    payload: { number: 7, url: "https://code.example/pr/7", head: "abc1234" },
    source: { kind: "command", verb: "test" },
  });
}

async function close(retroDue: boolean) {
  await conn.db.setRunState("run_1", "done");
  await conn.db.appendEvent({
    type: "close",
    ts: now(),
    host: "local",
    run_id: "run_1",
    task_id: null,
    dispatch_id: null,
    op_key: closeStepKey("run_1", "archive"),
    payload: {
      op_key: closeStepKey("run_1", "archive"),
      retro_due: retroDue,
      worktrees: [
        {
          selector: "id:repo-1::/w/one",
          path: "/w/one",
          repo: "repo-1",
          branch: "feature",
          tip: "abc1234",
        },
      ],
    },
    source: { kind: "command", verb: "run close" },
  });
}

const codeHost = makeFixtureCodeHost({
  prs: [
    {
      number: 7,
      state: "merged",
      head_branch: "feature",
      head_sha: "abc1234",
      merge_commit: "def5678",
    },
  ],
});

function runInput(over: Partial<RetroRunInput> = {}): RetroRunInput {
  return {
    run: "run_1",
    seat: "retro-1",
    generation: 1,
    attempt: "1",
    host: "local",
    capacity: 3,
    codeHost,
    transcripts: fsTranscriptFinder(roots),
    caller: "session-1",
    command: "pod retro run:run_1 --seat retro-1 --generation 1",
    now,
    ...over,
  };
}

const retroLaunch = [
  ok("task-create", { task: { id: "task_retro", status: "ready" } }),
  ok("worker-start", started("ctx_retro", "task_retro")),
];

async function runRetro(
  entries: readonly TempEntry[] = retroLaunch,
  over: Partial<RetroRunInput> = {},
) {
  if (entries.length === 0)
    return retroRun(
      conn.db,
      noCalls(),
      receiptLog(conn.db, "local"),
      runInput(over),
    );
  const { orca, port, log } = recording(entries);
  const outcome = await retroRun(conn.db, port, log, runInput(over));
  orca.assertDone();
  return outcome;
}

function finding(over: Partial<Finding> = {}): Finding {
  return {
    text: "the reviewer reran the suite the lead had already run",
    expected: "the reviewer reuses the lead's check output",
    area: "process",
    evidence_refs: ["transcript:ctx_dev:12"],
    wording: "reran the full suite",
    ...over,
  };
}

function record(findings: Finding[]) {
  return retroRecord(conn.db, {
    run: "run_1",
    findings,
    host: "local",
    now,
  });
}

async function operations(intent: string) {
  return conn.sql<{ op_key: string; status: string }[]>`
    select op_key, status from ledger.operation where intent = ${intent} order by op_key`;
}

describeDb("pod retro", () => {
  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());

  describe("a Run that is not due a retro", () => {
    beforeEach(() => seed());

    test("a Run with no close event is refused retro_not_due and writes nothing", async () => {
      const outcome = await runRetro([]);
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "retro_not_due" },
      });
      if (!outcome.ok)
        expect(outcome.refusal.nextSteps).toEqual([
          "pod run close story:S-1 --generation 1",
        ]);
      expect(await operations("retro")).toEqual([]);
      expect(await events(conn, "retro")).toEqual([]);
      expect(await conn.db.listTasks("run_1")).toHaveLength(2);
    });

    test("a close with retro_due false is refused retro_not_due, and record writes no learning", async () => {
      await close(false);
      expect(await runRetro([])).toMatchObject({
        ok: false,
        refusal: { code: "retro_not_due" },
      });
      expect(await record([finding()])).toMatchObject({
        ok: false,
        refusal: { code: "retro_not_due" },
      });
      expect(await conn.sql`select id from ledger.learning`).toHaveLength(0);
    });
  });

  describe("a Run due a retro", () => {
    beforeEach(async () => {
      await seed();
      await close(true);
    });

    test("dispatches one retro Task whose TASK block carries the Method line and the transcript locators", async () => {
      const outcome = await runRetro();
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          state: "dispatched",
          task_id: "task_retro",
          dispatch_id: "ctx_retro",
          transcripts: [
            {
              dispatch_id: "ctx_dev",
              harness: "claude",
              session_id: "sess-1",
              path: "/transcripts/sess-1.jsonl",
              status: "resolved",
            },
            { dispatch_id: "ctx_rev", status: "absent" },
          ],
        },
      });
      expect(specs).toHaveLength(1);
      const [spec] = specs;
      expect(spec).toContain(`\n\nMethod: ${method}`);
      expect(spec?.endsWith(`Method: ${method}`)).toBe(true);
      expect(spec).toContain(
        "- ctx_dev developer dev-1: /transcripts/sess-1.jsonl",
      );
      expect(spec).toContain(
        "- ctx_rev reviewer rev-1: absent, grok wrote no session for this Dispatch on this host",
      );
      expect(spec).toContain("Merged PRs: pr:7 merged def5678");
      expect(spec).toContain("Tracker record: story:S-1 (linear)");
      const tasks = await conn.db.listTasks("run_1");
      expect(tasks.filter((task) => task.step_id === "retro")).toHaveLength(1);
      expect((await conn.db.getRun("run_1"))?.state).toBe("done");
      const rows = await conn.db.listDispatches("run_1");
      expect(rows.map((row) => row.dispatch_id)).toContain("ctx_retro");
    });

    test("a grok session whose first prompt names the Dispatch resolves it, and a stored locator still wins", async () => {
      const path = grokSession(roots, "/w/one", "01a2", [
        grok.userInfo,
        grok.prompt("worker preamble --dispatch-id ctx_rev"),
      ]);
      claudeSession(roots, "/w/one", "sess-folder", [
        claude.prompt("worker preamble --dispatch-id ctx_dev"),
      ]);
      const outcome = await runRetro();
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          transcripts: [
            {
              dispatch_id: "ctx_dev",
              session_id: "sess-1",
              path: "/transcripts/sess-1.jsonl",
              status: "resolved",
            },
            {
              dispatch_id: "ctx_rev",
              harness: "grok",
              session_id: "01a2",
              path,
              status: "resolved",
            },
          ],
        },
      });
      expect(specs[0]).toContain(`- ctx_rev reviewer rev-1: ${path}`);
    });

    test("two grok sessions that name the Dispatch resolve unresolved with the count", async () => {
      for (const session of ["one", "two"])
        grokSession(roots, "/w/one", session, [
          grok.prompt("worker preamble --dispatch-id ctx_rev"),
        ]);
      const outcome = await runRetro();
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          transcripts: [
            { dispatch_id: "ctx_dev", status: "resolved" },
            {
              dispatch_id: "ctx_rev",
              harness: "grok",
              session_id: null,
              path: null,
              status: "unresolved",
              matches: 2,
            },
          ],
        },
      });
      expect(specs[0]).toContain(
        "- ctx_rev reviewer rev-1: grok, 2 sessions in this worktree name this Dispatch",
      );
    });

    test("a found session stores nothing: no locator on the launch record and no prompt text in an event", async () => {
      const secret = "prompt-text-that-must-not-be-stored";
      grokSession(roots, "/w/one", "01a2", [
        grok.prompt(`${secret} --dispatch-id ctx_rev`),
      ]);
      expect(await runRetro()).toMatchObject({ ok: true });
      const rows = await conn.db.listDispatches("run_1");
      const rev = rows.find((row) => row.dispatch_id === "ctx_rev");
      expect(rev?.effective_launch).not.toHaveProperty("transcript");
      const stored = await conn.sql<{ text: string }[]>`
        select payload::text as text from ledger.event
        union all select effective_launch::text from ledger.dispatch`;
      expect(stored.some((row) => row.text.includes(secret))).toBe(false);
    });

    test("the launch record keeps the receipt's session id as a locator and no path", async () => {
      const rows = await conn.db.listDispatches("run_1");
      const dev = rows.find((row) => row.dispatch_id === "ctx_dev");
      const rev = rows.find((row) => row.dispatch_id === "ctx_rev");
      expect(dev?.effective_launch).toMatchObject({
        transcript: { harness: "claude", session_id: "sess-1" },
      });
      expect(JSON.stringify(dev?.effective_launch)).not.toContain(
        "/transcripts/",
      );
      expect(rev?.effective_launch).not.toHaveProperty("transcript");
    });

    test.each(["..", ".", "a/b", "a\\b", ""])(
      "a session id of %j records no locator",
      async (sessionId) => {
        await launchBefore(
          "task_b",
          "both-1",
          withSession("ctx_odd", "task_b", sessionId),
        );
        const row = (await conn.db.listDispatches("run_1")).find(
          (each) => each.dispatch_id === "ctx_odd",
        );
        expect(row?.effective_launch).not.toHaveProperty("transcript");
      },
    );

    test("a stored session id that is not one path segment resolves unresolved", async () => {
      await conn.sql`
        update ledger.dispatch
        set effective_launch = jsonb_set(effective_launch, '{transcript,session_id}', '"../x"')
        where dispatch_id = 'ctx_dev'`;
      const outcome = await runRetro();
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          transcripts: [
            {
              dispatch_id: "ctx_dev",
              session_id: "../x",
              path: null,
              status: "unresolved",
            },
            { dispatch_id: "ctx_rev", status: "absent" },
          ],
        },
      });
      expect(specs[0]).not.toContain("/transcripts/");
    });

    test("a Seat that worked on the Run is refused reviewer_not_independent", async () => {
      await launchBefore("task_b", "dev-retro", started("ctx_dr", "task_b"));
      const outcome = await runRetro(
        [ok("task-create", { task: { id: "task_retro", status: "ready" } })],
        { seat: "dev-retro", capacity: 10 },
      );
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "reviewer_not_independent" },
      });
    });

    test("a refused dispatch names a new --op-key, and a rerun with one launches", async () => {
      await conn.sql`
        update ledger.dispatch set settlement = 'open', activity = 'running'`;
      const full = await runRetro(
        [ok("task-create", { task: { id: "task_retro", status: "ready" } })],
        { capacity: 2 },
      );
      expect(full).toMatchObject({
        ok: false,
        refusal: { code: "quota_exhausted" },
      });
      if (!full.ok)
        expect(full.refusal.nextSteps[0]).toBe(
          "pod retro run:run_1 --seat retro-1 --generation 1 --op-key <new>",
        );
      const again = await runRetro(
        [ok("worker-start", started("ctx_retro", "task_retro"))],
        { attempt: "2" },
      );
      expect(again).toMatchObject({
        ok: true,
        result: { task_id: "task_retro", dispatch_id: "ctx_retro" },
      });
    });

    test("a failed task-create keeps the Run done, and a rerun with a new --op-key creates the Task", async () => {
      const failed = await runRetro([
        { verb: "task-create", exitCode: 1, stdout: "{}" },
      ]);
      expect(failed).toMatchObject({ ok: false, refusal: { code: "failed" } });
      if (!failed.ok)
        expect(failed.refusal.nextSteps).toEqual([
          "pod retro run:run_1 --seat retro-1 --generation 1 --op-key <new>",
        ]);
      expect((await conn.db.getRun("run_1"))?.state).toBe("done");
      expect(await events(conn, "hold")).toEqual([]);
      const again = await runRetro(retroLaunch, { attempt: "2" });
      expect(again).toMatchObject({
        ok: true,
        result: { task_id: "task_retro" },
      });
    });

    test("a caller other than the Run's coordinator is refused not_coordinator, with no Orca call and no operation row", async () => {
      const before = await conn.sql`select op_key from ledger.operation`;
      const outcome = await runRetro([], { caller: "term_other" });
      expect(outcome).toEqual({
        ok: false,
        refusal: {
          code: "not_coordinator",
          message:
            "POD_COORDINATOR is term_other, and Run run_1's coordinator is session-1",
          nextSteps: [
            "if terminal session-1 is still open, run pod retro run:run_1 --seat retro-1 --generation 1 there",
            "otherwise, from this terminal: export POD_COORDINATOR=$ORCA_TERMINAL_HANDLE && pod takeover story:S-1 --generation 1",
            "then pod retro run:run_1 --seat retro-1 --generation 2 --op-key <new>",
          ],
        },
      });
      expect(await conn.sql`select op_key from ledger.operation`).toEqual(
        before,
      );
    });

    test("an unset POD_COORDINATOR is refused not_coordinator", async () => {
      const outcome = await runRetro([], { caller: "" });
      expect(outcome).toMatchObject({
        ok: false,
        refusal: {
          code: "not_coordinator",
          message:
            "POD_COORDINATOR is not set; Run run_1's coordinator is session-1",
        },
      });
    });

    test("a failed task-create prints Orca's error code and message, and its replay does too", async () => {
      const fenced = JSON.stringify({
        ok: false,
        error: {
          code: "consumer_fenced",
          message: "This caller is not bound to Run run_1",
        },
      });
      const failed = await runRetro([
        { verb: "task-create", exitCode: 1, stdout: fenced },
      ]);
      expect(failed).toEqual({
        ok: false,
        refusal: {
          code: "failed",
          message:
            "task-create for step retro failed: consumer_fenced: This caller is not bound to Run run_1",
          nextSteps: [
            "pod retro run:run_1 --seat retro-1 --generation 1 --op-key <new>",
          ],
        },
      });
      expect(await runRetro([])).toMatchObject({
        ok: false,
        refusal: {
          code: "failed",
          message:
            "task-create for step retro failed before: consumer_fenced: This caller is not bound to Run run_1",
        },
      });
    });

    test("a takeover of a done Run whose old coordinator is stale leaves the Run done, and the retro sends task-create from the new coordinator", async () => {
      const old = "term_gone";
      await conn.sql`update ledger.run set coordinator = ${old}`;
      const closes = await events(conn, "close");
      const { orca, log } = replay(conn, [
        runShow(null),
        staleHandle(old),
        runUse("term_new"),
      ]);
      const views = mkdtempSync(join(tmpdir(), "pod-retro-takeover-"));
      const taken = await takeover(conn.db, orca, log, {
        story: "S-1",
        provider: "linear",
        generation: 1,
        coordinator: "term_new",
        opKey: null,
        viewPath: (runId, generation) =>
          join(views, `${runId}-${generation}.html`),
        host: "local",
        command: (opKey) => `pod takeover story:S-1 --op-key ${opKey}`,
        now,
      });
      orca.assertDone();
      expect(taken).toMatchObject({ ok: true });
      expect(await conn.db.getRun("run_1")).toMatchObject({
        state: "done",
        owner_generation: 2,
        coordinator: "term_new",
      });
      expect(await events(conn, "close")).toEqual(closes);
      const retro = await runRetro(retroLaunch, {
        caller: "term_new",
        generation: 2,
        attempt: "2",
      });
      expect(retro).toMatchObject({
        ok: true,
        result: { state: "dispatched", dispatch_id: "ctx_retro" },
      });
      expect(froms).toEqual(["term_new"]);
    });

    test("an unknown task-create returns launch_unknown and keeps the Run done", async () => {
      const lost = await runRetro([unknownReply("task-create", "req-1")]);
      expect(lost).toMatchObject({
        ok: false,
        refusal: { code: "launch_unknown" },
      });
      expect((await conn.db.getRun("run_1"))?.state).toBe("done");
      expect(await events(conn, "hold")).toEqual([]);
      const again = await runRetro(retroLaunch, { attempt: "2" });
      expect(again).toMatchObject({
        ok: true,
        result: { task_id: "task_retro" },
      });
    });

    test("a rerun with the same --op-key replays the dispatch and creates no second Task", async () => {
      await runRetro();
      const again = await runRetro([]);
      expect(again).toMatchObject({
        ok: true,
        result: {
          task_id: "task_retro",
          dispatch_id: "ctx_retro",
          replayed: true,
        },
      });
      const tasks = await conn.db.listTasks("run_1");
      expect(tasks.filter((task) => task.step_id === "retro")).toHaveLength(1);
    });

    test("a retro after close starts in the caller's checkout, not the launch worktree close removed", async () => {
      await launchedRun(conn);
      const outcome = await runRetro([
        ok("task-create", { task: { id: "task_retro", status: "ready" } }),
        ok("worker-start", started("ctx_retro", "task_retro"), [
          "--worktree",
          "current",
        ]),
      ]);
      expect(outcome).toMatchObject({
        ok: true,
        result: { dispatch_id: "ctx_retro" },
      });
    });

    test("a Dispatch of a step that is not after close still starts in the launch worktree", async () => {
      await launchedRun(conn);
      await conn.db.setRunState("run_1", "active");
      await conn.db.setTaskState("task_b", "ready");
      const { orca, log } = replay(conn, [
        ok("worker-start", started("ctx_dev2", "task_b"), [
          "--worktree",
          `id:${worktreeId}`,
        ]),
      ]);
      const outcome = await dispatch(
        conn.db,
        orca,
        log,
        dispatchInput({
          task: "task_b",
          seat: "dev-1",
          opKey: "k-before",
          capacity: 10,
        }),
      );
      expect(outcome).toMatchObject({ ok: true });
      orca.assertDone();
    });

    test("an active Run's retro Task is refused task_not_ready", async () => {
      await runRetro();
      await conn.db.setRunState("run_1", "active");
      const outcome = await dispatch(
        conn.db,
        noCalls(),
        receiptLog(conn.db, "local"),
        dispatchInput({
          task: "task_retro",
          seat: "retro-1",
          opKey: "k-active",
        }),
      );
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "task_not_ready" },
      });
    });

    test("retro record sends findings through matching as kind tech, reporter retro, and appends one retro event", async () => {
      await runRetro();
      const outcome = await record([
        finding(),
        finding({
          text: "the design named a CLI shape from memory",
          evidence_refs: ["pr:7"],
          wording: "quoted the CLI from memory",
          expected: undefined,
        }),
      ]);
      expect(outcome).toMatchObject({
        ok: true,
        result: { complete: true, ambiguous: [], replayed: false },
      });
      const rows = await conn.sql<
        {
          kind: string;
          source_story: string;
          reporter: string;
          wording: string;
        }[]
      >`
        select l.kind, l.source_story, o.reporter, o.wording
        from ledger.learning l join ledger.learning_occurrence o on o.learning_id = l.id
        order by l.id`;
      expect(rows).toEqual([
        {
          kind: "tech",
          source_story: "S-1",
          reporter: "retro",
          wording: "reran the full suite",
        },
        {
          kind: "tech",
          source_story: "S-1",
          reporter: "retro",
          wording: "quoted the CLI from memory",
        },
      ]);
      const retro = await events(conn, "retro");
      expect(retro).toHaveLength(1);
      if (outcome.ok)
        expect(retro[0]?.payload).toMatchObject({
          learning_ids: outcome.result.learning_ids,
          occurrence_ids: outcome.result.occurrence_ids,
          dispatch_id: "ctx_retro",
        });
    });

    test("an ambiguous finding is listed and not written, and a rerun with repeat_of completes", async () => {
      for (const text of ["first", "second"])
        await conn.db.insertLearning({
          source_story: "S-0",
          evidence_refs: ["transcript:ctx_dev:12"],
          text,
          adoption: "new",
          area: "process",
          project_id: null,
          kind: "tech",
          expected: normalizeExpected(finding().expected),
          theme: null,
          action_story: null,
          created_at: now(),
          adoption_at: now(),
        });
      const ids = (
        await conn.sql<
          { id: number }[]
        >`select id from ledger.learning order by id`
      ).map((row) => Number(row.id));
      const [first] = ids;
      const plain = finding({
        evidence_refs: ["pr:7"],
        area: "impl",
        expected: "a separate expectation",
      });
      const outcome = await record([plain, finding()]);
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          complete: false,
          ambiguous: [
            {
              index: 1,
              text: finding().text,
              candidates: ids,
              nextSteps: ids.map(
                (id) =>
                  `add repeat_of: ${id} to finding 1 in FILE and rerun pod retro record FILE --run run_1`,
              ),
            },
          ],
        },
      });
      expect(await events(conn, "retro")).toEqual([]);
      const before = await conn.sql`select id from ledger.learning_occurrence`;
      const done = await record([plain, finding({ repeat_of: first ?? 0 })]);
      expect(done).toMatchObject({ ok: true, result: { complete: true } });
      const after = await conn.sql`select id from ledger.learning_occurrence`;
      expect(after.length).toBe(before.length + 1);
      expect(await events(conn, "retro")).toHaveLength(1);
    });

    test("a rerun after the retro event converges on the same result", async () => {
      const first = await record([finding()]);
      const second = await record([finding()]);
      expect(second).toMatchObject({ ok: true, result: { replayed: true } });
      if (first.ok && second.ok)
        expect(second.result.learning_ids).toEqual(first.result.learning_ids);
      expect(await events(conn, "retro")).toHaveLength(1);
      const other = await record([
        finding({ text: "a different finding", expected: "something else" }),
      ]);
      expect(other).toMatchObject({ ok: true, result: { replayed: true } });
      expect(await conn.sql`select id from ledger.learning`).toHaveLength(1);
      const rerun = await runRetro([]);
      expect(rerun).toMatchObject({
        ok: true,
        result: { state: "recorded", replayed: true },
      });
      if (first.ok && rerun.ok)
        expect(rerun.result.recorded?.learning_ids).toEqual(
          first.result.learning_ids,
        );
    });

    test("a transcript ref naming another Run's Dispatch is schema_invalid and writes nothing", async () => {
      const outcome = await record([
        finding({ evidence_refs: ["transcript:ctx_other:3"] }),
      ]);
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "schema_invalid" },
      });
      expect(await conn.sql`select id from ledger.learning`).toHaveLength(0);
    });

    test("a policy without the tech kind refuses learning_kind_unknown before any write", async () => {
      await seed(["lead"]);
      await close(true);
      expect(await record([finding()])).toMatchObject({
        ok: false,
        refusal: { code: "learning_kind_unknown" },
      });
      expect(await conn.sql`select id from ledger.learning`).toHaveLength(0);
    });

    test("a process Revision with no retro step is schema_invalid", async () => {
      await clearDb(conn);
      await activeRevision(conn.db, "policy", "default", { gates: ["pr"] });
      await activeRevision(conn.db, "crew", "default", retroCrew);
      await activeRevision(conn.db, "process", "impl", processValue);
      await createRun(conn);
      await close(true);
      expect(await runRetro([])).toMatchObject({
        ok: false,
        refusal: { code: "schema_invalid" },
      });
    });
  });
});
