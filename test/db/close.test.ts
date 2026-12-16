import { makeFixtureCodeHost } from "../../src/adapters/code-host/fixture.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import {
  canonicalJson,
  sha256Hex,
} from "../../src/core/config/canonical-json.ts";
import {
  CloseReport,
  CloseStepName,
  type WorktreeStatus,
} from "../../src/core/domain/close.ts";
import type { OrcaPort } from "../../src/core/ports/orca.ts";
import { closeRun, type CloseInput } from "../../src/core/run/close.ts";
import { closeStepKey } from "../../src/core/run/close-record.ts";
import { dispatch } from "../../src/core/dispatch/dispatch.ts";
import { hostFreeSlots } from "../../src/core/dispatch/quota.ts";
import { retry } from "../../src/core/dispatch/retry.ts";
import { recordHqa } from "../../src/core/gate/hqa.ts";
import { checkPass } from "../../src/core/check/check.ts";
import type { CodeHostPort } from "../../src/core/ports/code-host.ts";
import type { GitPort } from "../../src/core/ports/git.ts";
import { renderState } from "../../src/core/state/render.ts";
import { buildState } from "../../src/core/state/view.ts";
import { usageFacts } from "../../src/core/usage/facts.ts";
import { launchedWorktrees } from "../../src/core/dispatch/run-worktree.ts";
import { attend } from "../../src/core/operate/attention.ts";
import { WorkerListResult } from "../../src/core/ports/orca.ts";
import { seedHost } from "./seed.ts";
import { lost, noCalls, ok, type TempEntry } from "../orca/temp-fixtures.ts";
import { cliReplay, generation } from "./decision-fixture.ts";
import { describeDb, openDb, resetDb } from "./helpers.ts";
import { residentSeat } from "./resident-fixture.ts";
import {
  dispatched,
  dispatchInput,
  empty,
  events,
  freshRun,
  replay,
  taskState,
  workers,
  worktreeId,
} from "./run-fixture.ts";
import { checkArgs, gatedRun } from "./gate-fixture.ts";
import { closeBody, closeCommentTracker } from "./close-tracker.ts";
import { fakeGit, launchedRun, removedWorktree } from "./close-ports.ts";
import { fakeTracker, type FakeTracker } from "./fake-tracker.ts";
import { operator } from "./identity-fixture.ts";

let conn: Connection;

const emptyReport = CloseReport.parse({});
const emptyHash = sha256Hex(canonicalJson(emptyReport));
const clean: WorktreeStatus = { files: [], ahead: 0 };

function input(over: Partial<CloseInput> = {}): CloseInput {
  return {
    story: "S-1",
    provider: "linear",
    generation: 1,
    report: emptyReport,
    reportHash: emptyHash,
    keepFilesReviewed: false,
    host: "local",
    worktreeStatus: () => clean,
    now: () => new Date(),
    tracker: fakeTracker(),
    codeHost: makeFixtureCodeHost(),
    git: fakeGit(),
    actor: "person:operator-1",
    person: true,
    ...over,
  };
}

const shown = (handle: string, open: boolean): TempEntry =>
  ok(
    "terminal-show",
    {
      terminal: open
        ? { handle, connected: true, writable: true }
        : {
            handle,
            connected: false,
            writable: false,
            exitCause: { kind: "operator_close" },
          },
    },
    ["--terminal", handle],
  );

const read = (
  handle: string,
  tail: string[],
  extra: Record<string, unknown> = { source: "screen" },
): TempEntry =>
  ok(
    "terminal-read",
    { terminal: { handle, status: "running", tail, ...extra } },
    ["--terminal", handle, "--screen"],
  );

const grokBox = (text: string) => [
  "     Worked for 51s",
  `  ╭${"─".repeat(40)}╮`,
  `  │ ❯ ${text.padEnd(37)}│`,
  `  ╰${"─".repeat(20)} Grok 4.7 (medium) ─╯`,
  "  worktree │ Grok 4.7 │ 27% ctx",
];

const term = "term_ctx_1";

function noOpenPrs(): string {
  const file = join(mkdtempSync(join(tmpdir(), "pod-code-host-")), "host.json");
  writeFileSync(file, "{}");
  return file;
}

const forced = (entry: TempEntry): TempEntry => ({
  ...entry,
  argv: [...(entry.argv ?? []), "--force"],
});

const rmError = (code: string): TempEntry => ({
  verb: "worktree-rm",
  argv: ["--worktree", "id:repo-1::/w/one"],
  exitCode: 1,
  stdout: JSON.stringify({ ok: false, error: { code, message: code } }),
});

const checkout = { repo: "/r", branch: "feature-7", tip: "a".repeat(40) };

const closedPr = {
  number: 7,
  state: "closed" as const,
  head_branch: "feature-7",
  head_sha: "a".repeat(40),
  merge_commit: null,
};

const closeTracker = () =>
  closeCommentTracker("S-1", closeBody(`person:${operator}`, "run_1"));

async function operations() {
  return conn.sql<{ op_key: string; status: string }[]>`
    select op_key, status from ledger.operation where intent = 'close' order by created_at, op_key`;
}

async function runState() {
  return (await conn.db.getRun("run_1"))?.state;
}

async function finishTasks() {
  await conn.db.setTaskState("task_b", "done");
  await conn.db.setTaskState("task_r", "done");
}

async function settle(dispatchId: string) {
  await conn.db.settleDispatch(dispatchId, {
    activity: "settled",
    settlement: "done",
    settled_at: new Date(),
    at: new Date(),
  });
}

async function readyToClose() {
  await launchedRun(conn);
  await dispatched(conn, "ctx_1");
  await finishTasks();
  await settle("ctx_1");
}

async function close(entries: TempEntry[], over: Partial<CloseInput> = {}) {
  const { orca, log } = replay(conn, entries);
  const outcome = await closeRun(conn.db, orca, log, input(over));
  orca.assertDone();
  return outcome;
}

const offline: OrcaPort = {
  ...noCalls(),
  version: () => Promise.reject(new Error("no Orca call expected")),
};

async function seatDispatch(id: string, worktree: string, host?: string) {
  await conn.db.insertOperation({
    op_key: `seat-${id}`,
    intent: "dispatch",
    owner_generation: 1,
    at: new Date(),
  });
  await conn.db.moveOperation(`seat-${id}`, "done", null, new Date());
  await conn.db.insertDispatch({
    dispatch_id: id,
    task_id: "task_r",
    decision_id: null,
    run_id: "run_1",
    owner_host: "local",
    seat: "dev-2",
    role: "developer",
    requested_launch: { worktree },
    effective_launch: null,
    model_attribution: "unknown",
    retry_of: null,
    op_key: `seat-${id}`,
    settlement: host === undefined ? "done" : "open",
    terminal_handle: null,
    created_at: new Date(),
    settled_at: host === undefined ? new Date() : null,
    activity: host === undefined ? "settled" : "running",
    manifest_id: null,
    prompt_bytes: null,
  });
  await conn.db.appendEvent({
    type: "start",
    ts: new Date(),
    host: host ?? "local",
    run_id: "run_1",
    task_id: "task_r",
    dispatch_id: id,
    op_key: `seat-${id}`,
    payload: {},
    source: { kind: "command", verb: "dispatch" },
  });
}

async function openDecision(state: string) {
  const at = new Date();
  await conn.db.insertManifest({
    id: "man_1",
    run_id: "run_1",
    task_id: null,
    decision_id: null,
    parent_id: null,
    references: [],
    tests: null,
    created_at: at,
  });
  await conn.db.insertDecision({
    id: "dec_1",
    run_id: "run_1",
    task_id: null,
    category: "plan",
    effect: "accept_plan",
    question: "q",
    options: [],
    manifest_id: "man_1",
    state,
    outcome: null,
    reason: null,
    binding: "run",
    budget: {},
    spent: {},
    supersedes_decision_id: null,
    adoption: "pending",
    adoption_evidence: [],
    created_at: at,
    closed_at: null,
  });
}

describeDb("pod run close", () => {
  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    await freshRun(conn);
  });
  afterAll(async () => {
    await conn.close();
  });

  test("a Task that is not done refuses owed_work with no Orca call and writes no step", async () => {
    const outcome = await closeRun(
      conn.db,
      offline,
      replay(conn, []).log,
      input(),
    );
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "owed_work" },
    });
    if (outcome.ok) return;
    expect(outcome.refusal.nextSteps).toContain("Task task_b is ready");
    expect(outcome.refusal.nextSteps).toContain("Task task_r is pending");
    expect(await operations()).toEqual([]);
    expect(await events(conn, "close")).toEqual([]);
    expect(await runState()).toBe("active");
  });

  test("a running Dispatch refuses owed_work", async () => {
    await dispatched(conn, "ctx_1");
    await finishTasks();
    const outcome = await closeRun(
      conn.db,
      offline,
      replay(conn, []).log,
      input(),
    );
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "owed_work" },
    });
    if (!outcome.ok)
      expect(outcome.refusal.nextSteps).toContain("Dispatch ctx_1 is running");
    expect(await operations()).toEqual([]);
  });

  test.each(["round:1", "needs_human", "reserved_needs_human"])(
    "a Decision in %s refuses owed_work",
    async (state) => {
      await readyToClose();
      await openDecision(state);
      const outcome = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(),
      );
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "owed_work" },
      });
      if (!outcome.ok)
        expect(outcome.refusal.nextSteps).toContain(
          `Decision dec_1 is ${state}`,
        );
      expect(await operations()).toEqual([]);
    },
  );

  test("text in the composer row of an open Dispatch terminal refuses unanswered_question", async () => {
    await readyToClose();
    const outcome = await close([
      shown(term, true),
      read(term, grokBox("yes, take option A")),
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "unanswered_question" },
    });
    if (!outcome.ok)
      expect(outcome.refusal.nextSteps[0]).toBe(
        `orca terminal read --terminal ${term} --screen`,
      );
    expect(await operations()).toEqual([]);
  });

  test("a claude prompt row with text refuses unanswered_question", async () => {
    await readyToClose();
    const outcome = await close([
      shown(term, true),
      read(term, [
        "● done",
        "❯ please confirm the merge",
        "─".repeat(30),
        "Opus",
      ]),
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "unanswered_question" },
    });
  });

  test("a stale draft over an empty composer row does not refuse", async () => {
    await readyToClose();
    const outcome = await close([
      shown(term, true),
      read(term, grokBox(""), { source: "screen", draft: "old input" }),
      removedWorktree(),
    ]);
    expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
  });

  test.each([
    ["screen-unavailable", { source: "screen-unavailable" }],
    ["stream", { source: "stream" }],
    ["absent", {}],
  ])(
    "a terminal read whose source is %s refuses unanswered_question",
    async (_name, extra) => {
      await readyToClose();
      const outcome = await close([
        shown(term, true),
        read(term, grokBox(""), extra),
      ]);
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "unanswered_question" },
      });
      if (!outcome.ok)
        expect(outcome.refusal.message).toContain("could not be read");
    },
  );

  test("a failed terminal read refuses unanswered_question", async () => {
    await readyToClose();
    const outcome = await close([shown(term, true), lost("terminal-read")]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "unanswered_question" },
    });
  });

  test("a closed Dispatch terminal is not read", async () => {
    await readyToClose();
    const outcome = await close([shown(term, false), removedWorktree()]);
    expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
  });

  test("an untracked file refuses needs_file and lists it", async () => {
    await readyToClose();
    const outcome = await close([shown(term, false)], {
      worktreeStatus: () => ({ files: ["notes.txt"], ahead: 0 }),
    });
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "needs_file" },
    });
    if (outcome.ok) return;
    expect(outcome.refusal.message).toContain("/w/one");
    expect(outcome.refusal.nextSteps).toContain("/w/one: notes.txt");
    expect(outcome.refusal.nextSteps.at(-1)).toBe(
      "pod run close story:S-1 --generation 1 --keep-files-reviewed after a person reviewed the files",
    );
    expect(await operations()).toEqual([]);
  });

  test("a branch ahead of its upstream refuses needs_file", async () => {
    await readyToClose();
    const outcome = await close([shown(term, false)], {
      worktreeStatus: () => ({ files: [], ahead: 1 }),
    });
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "needs_file" },
    });
    if (!outcome.ok)
      expect(outcome.refusal.nextSteps).toContain(
        "/w/one: branch ahead of its upstream by 1",
      );
  });

  test("--keep-files-reviewed passes needs_file and records the actor per worktree", async () => {
    await readyToClose();
    await launchedRun(conn, "repo-1::/w/two");
    await seatDispatch("ctx_2", "id:repo-1::/w/two");
    const statuses: Record<string, WorktreeStatus> = {
      "/w/one": { files: [], ahead: 1 },
      "/w/two": { files: ["foo"], ahead: 4 },
    };
    const outcome = await close(
      [
        shown(term, false),
        forced(removedWorktree()),
        forced(removedWorktree("id:repo-1::/w/two")),
      ],
      {
        keepFilesReviewed: true,
        worktreeStatus: (path) => statuses[path] ?? null,
      },
    );
    const recorded = {
      actor: "operator",
      host: "local",
      worktrees: [
        { path: "/w/one", files: [], ahead: 1 },
        { path: "/w/two", files: ["foo"], ahead: 4 },
      ],
    };
    expect(outcome).toMatchObject({
      ok: true,
      result: { keep_files_reviewed: recorded },
    });
    const [event] = await events(conn, "close");
    expect(event?.payload["keep_files_reviewed"]).toEqual(recorded);
  });

  test("--keep-files-reviewed with nothing to review records nothing", async () => {
    await readyToClose();
    const outcome = await close([shown(term, false), removedWorktree()], {
      keepFilesReviewed: true,
    });
    expect(outcome).toMatchObject({
      ok: true,
      result: { keep_files_reviewed: null },
    });
  });

  test("a missing worktree is listed as gone, and a current worktree is omitted", async () => {
    await readyToClose();
    await seatDispatch("ctx_2", "current");
    const seen: string[] = [];
    const outcome = await close([shown(term, false), removedWorktree()], {
      worktreeStatus: (path) => {
        seen.push(path);
        return null;
      },
    });
    expect(seen).toEqual(["/w/one"]);
    expect(outcome).toMatchObject({ ok: true, result: { gone: ["/w/one"] } });
  });

  test("a clean close runs the keyed steps, writes one close event, and sets the Run done", async () => {
    await readyToClose();
    const outcome = await close([shown(term, false), removedWorktree()]);
    const archive = closeStepKey("run_1", "archive");
    const done = closeStepKey("run_1", "done");
    expect(outcome).toMatchObject({
      ok: true,
      opKey: done,
      result: {
        run_id: "run_1",
        story: "S-1",
        state: "done",
        owner_generation: 1,
        report_hash: emptyHash,
        report: { learnings: 0, leftovers: 0, decisions: 0 },
        steps: CloseStepName.options.map((step) => ({
          step,
          op_key: closeStepKey("run_1", step),
          status: "done",
          replayed: false,
        })),
        pr_events: [],
        keep_files_reviewed: null,
        gone: [],
        worktrees: [{ path: "/w/one", removed: true, via: "removed" }],
        branches: [],
        already_closed: false,
      },
    });
    expect(await operations()).toEqual(
      expect.arrayContaining([
        { op_key: archive, status: "done" },
        { op_key: done, status: "done" },
      ]),
    );
    const run = await conn.db.getRun("run_1");
    const closes = await events(conn, "close");
    expect(closes).toHaveLength(1);
    expect(closes[0]?.payload).toMatchObject({
      op_key: archive,
      snapshot_hash: run?.snapshot_hash,
      report_hash: emptyHash,
      dispatches: [
        {
          dispatch_id: "ctx_1",
          seat: "dev-1",
          model_attribution: expect.any(String),
          settlement: "done",
        },
      ],
      seats: [
        {
          seat: "dev-1",
          dispatch_id: "ctx_1",
          activity: "settled",
          settlement: "done",
        },
      ],
      pr_events: [],
    });
    expect(run?.state).toBe("done");
  });

  test("a worktree Orca no longer knows counts as removed", async () => {
    await readyToClose();
    const outcome = await close([
      shown(term, false),
      rmError("selector_not_found"),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { worktrees: [{ path: "/w/one", removed: true, via: "absent" }] },
    });
  });

  test("a worktree rm that fails for another reason refuses failed and leaves the step pending", async () => {
    await readyToClose();
    const outcome = await close([
      shown(term, false),
      rmError("worktree_archive_hook_failed"),
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: {
        code: "failed",
        message: expect.stringContaining("worktree_archive_hook_failed"),
      },
    });
    expect(await operations()).toEqual(
      expect.arrayContaining([
        { op_key: closeStepKey("run_1", "worktree"), status: "pending" },
      ]),
    );
    expect(await runState()).toBe("active");
  });

  test("close never removes a worktree the Run did not create", async () => {
    await readyToClose();
    await seatDispatch("ctx_2", "id:repo-2::/w/two");
    const outcome = await close([shown(term, false), removedWorktree()]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        state: "done",
        worktrees: [
          { path: "/w/one", removed: true, via: "removed" },
          {
            path: "/w/two",
            removed: false,
            via: "kept",
            reason: "not_run_worktree",
          },
        ],
      },
    });
  });

  describe("nested worktrees", () => {
    const reviewer = "/w/one/.tmp/crew/reviewer/checkout";
    const reviewerPr = "/w/one/.tmp/crew/reviewer/pr-167";
    const foreignNested = "/w/two/.tmp/crew/reviewer/checkout";

    function nestedGit(
      listed: () => string[],
      refuse: ReadonlySet<string> = new Set(),
    ) {
      const removed: string[] = [];
      const git = fakeGit({
        checkout: () => Promise.resolve(checkout),
        worktrees: () => Promise.resolve(listed()),
        removeWorktree: (repo, path) => {
          expect(repo).toBe("/r");
          if (refuse.has(path))
            return Promise.resolve({
              ok: false as const,
              reason: `fatal: '${path}' contains modified or untracked files, use --force to delete it`,
            });
          removed.push(path);
          return Promise.resolve({ ok: true as const });
        },
      });
      return { git, removed };
    }

    test("a clean nested worktree is removed before the Run worktree, and a foreign worktree's nested one is not touched", async () => {
      await readyToClose();
      await seatDispatch("ctx_2", "id:repo-2::/w/two");
      const { git, removed } = nestedGit(() => [
        "/r",
        "/w/one",
        reviewer,
        "/w/two",
        foreignNested,
        "/w/one-other",
      ]);
      const outcome = await close([shown(term, false), removedWorktree()], {
        git,
        codeHost: makeFixtureCodeHost({ prs: [closedPr] }),
      });
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          state: "done",
          worktrees: [
            { path: "/w/one", removed: true, via: "removed" },
            { path: "/w/two", removed: false, reason: "not_run_worktree" },
          ],
        },
      });
      expect(removed).toEqual([reviewer]);
    });

    test("a nested worktree git refuses to remove refuses the close with its path, and a re-run finds only what remains", async () => {
      await readyToClose();
      let listed = ["/r", "/w/one", reviewer, reviewerPr];
      const first = nestedGit(() => listed, new Set([reviewerPr]));
      const refused = await close([shown(term, false)], {
        git: first.git,
        codeHost: makeFixtureCodeHost({ prs: [closedPr] }),
      });
      expect(refused).toMatchObject({
        ok: false,
        refusal: {
          code: "failed",
          message: expect.stringContaining(
            `git worktree remove ${reviewerPr} refused: fatal:`,
          ),
          nextSteps: [
            expect.stringMatching(
              new RegExp(`read the work in ${reviewerPr}.*do not force`),
            ),
            expect.stringContaining("pod run close"),
          ],
        },
      });
      expect(first.removed).toEqual([reviewer]);
      expect(await runState()).toBe("active");

      listed = ["/r", "/w/one", reviewerPr];
      const second = nestedGit(() => listed);
      const outcome = await close([shown(term, false), removedWorktree()], {
        git: second.git,
        codeHost: makeFixtureCodeHost({ prs: [closedPr] }),
      });
      expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
      expect(second.removed).toEqual([reviewerPr]);
    });

    test("an unreadable worktree list refuses the close before the Run worktree is touched", async () => {
      await readyToClose();
      const outcome = await close([shown(term, false)], {
        git: fakeGit({
          checkout: () => Promise.resolve(checkout),
          worktrees: () => Promise.resolve(null),
        }),
        codeHost: makeFixtureCodeHost({ prs: [closedPr] }),
      });
      expect(outcome).toMatchObject({
        ok: false,
        refusal: {
          code: "failed",
          message: expect.stringContaining("git worktree list in /r failed"),
        },
      });
    });
  });

  test("a re-run of a close whose archive holds a foreign worktree first skips it and finishes", async () => {
    await readyToClose();
    await seatDispatch("ctx_2", "id:repo-2::/w/two");
    const key = closeStepKey("run_1", "archive");
    const at = new Date();
    const request = {
      run_id: "run_1",
      step: "archive",
      report_hash: emptyHash,
    };
    await conn.db.insertOperation({
      op_key: key,
      intent: "close",
      owner_generation: 1,
      at,
      result_ref: { request },
    });
    const plan = [
      {
        selector: "id:repo-2::/w/two",
        path: "/w/two",
        repo: "/r2",
        branch: "main",
        tip: null,
      },
      {
        selector: `id:${worktreeId}`,
        path: "/w/one",
        repo: "/r",
        branch: "feature-7",
        tip: null,
      },
    ];
    await conn.db.appendEvent({
      type: "close",
      ts: at,
      host: "local",
      run_id: "run_1",
      task_id: null,
      dispatch_id: null,
      op_key: key,
      payload: { op_key: key, report_hash: emptyHash, worktrees: plan },
      source: { kind: "command", verb: "run close" },
    });
    await conn.db.moveOperation(key, "done", { request, result: {} }, at);
    const outcome = await close([shown(term, false), removedWorktree()]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        state: "done",
        worktrees: [
          {
            path: "/w/two",
            removed: false,
            via: "kept",
            reason: "not_run_worktree",
          },
          { path: "/w/one", removed: true, via: "removed" },
        ],
      },
    });
    expect(await events(conn, "close")).toHaveLength(1);
    expect(await runState()).toBe("done");
  });

  test("--keep-files-reviewed never forces the removal of a foreign Dispatch checkout", async () => {
    await readyToClose();
    await seatDispatch("ctx_2", "id:repo-2::/w/two");
    const seen: string[] = [];
    const outcome = await close([shown(term, false), removedWorktree()], {
      keepFilesReviewed: true,
      worktreeStatus: (path) => {
        seen.push(path);
        return path === "/w/two" ? { files: ["notes.txt"], ahead: 0 } : clean;
      },
    });
    expect(seen).toEqual(["/w/one"]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        keep_files_reviewed: null,
        worktrees: [
          { path: "/w/one", removed: true, via: "removed" },
          { path: "/w/two", removed: false, via: "kept" },
        ],
      },
    });
  });

  test("launchedWorktrees reads only a launch of this Run on its host", async () => {
    const run = await conn.db.getRun("run_1");
    if (run === null) throw new Error("no run_1");
    expect(await launchedWorktrees(conn.db, run)).toEqual([]);
    await launchedRun(conn, "repo-9::/w/elsewhere", "other-host");
    for (const [key, ref] of [
      ["launch-malformed", { run_id: "run_1", worktree: "id:x" }],
      [
        "launch-other-run",
        {
          request: {
            launch: true,
            host: "local",
            project: "pod",
            story: "S-2",
            subject: "manual",
          },
          worktree: { id: "repo-3::/w/three", path: "/w/three", branch: "b" },
          run_id: "run_2",
        },
      ],
    ] as const) {
      await conn.db.insertOperation({
        op_key: key,
        intent: "tick",
        owner_generation: 0,
        at: new Date(),
      });
      await conn.db.moveOperation(key, "done", ref, new Date());
    }
    expect(await launchedWorktrees(conn.db, run)).toEqual([]);
    await launchedRun(conn);
    expect(await launchedWorktrees(conn.db, run)).toEqual([`id:${worktreeId}`]);
  });

  test("a Run with no launch record removes no worktree", async () => {
    await dispatched(conn, "ctx_1");
    await finishTasks();
    await settle("ctx_1");
    const outcome = await close([shown(term, false)]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        state: "done",
        worktrees: [
          {
            path: "/w/one",
            removed: false,
            via: "kept",
            reason: "not_run_worktree",
          },
        ],
      },
    });
  });

  test("the close lists the Run's pr events and closes when the code host reads none open", async () => {
    await readyToClose();
    await conn.db.appendEvent({
      type: "pr",
      ts: new Date(),
      host: "local",
      run_id: "run_1",
      task_id: "task_b",
      dispatch_id: "ctx_1",
      op_key: null,
      payload: { number: 7, state: "open" },
      source: { kind: "command", verb: "check" },
    });
    const outcome = await close([shown(term, false), removedWorktree()], {
      git: fakeGit({ checkout: () => Promise.resolve(checkout) }),
      codeHost: makeFixtureCodeHost({ prs: [closedPr] }),
    });
    expect(outcome).toMatchObject({
      ok: true,
      result: { pr_events: [{ payload: { number: 7, state: "open" } }] },
    });
  });

  test("a merged PR in another repository, read by its url, lets the close finish", async () => {
    await readyToClose();
    const url = "https://code.example/other/pull/882";
    await conn.db.appendEvent({
      type: "pr",
      ts: new Date(),
      host: "local",
      run_id: "run_1",
      task_id: "task_b",
      dispatch_id: "ctx_1",
      op_key: null,
      payload: { number: 882, url, head: "b".repeat(40) },
      source: { kind: "command", verb: "check" },
    });
    const outcome = await close([shown(term, false), removedWorktree()], {
      git: fakeGit({ checkout: () => Promise.resolve(checkout) }),
      codeHost: makeFixtureCodeHost({
        prs: [
          {
            number: 882,
            state: "merged",
            head_branch: "other-feature",
            head_sha: "b".repeat(40),
            merge_commit: "c".repeat(40),
          },
        ],
      }),
    });
    expect(outcome).toMatchObject({
      ok: true,
      result: { state: "done", pr_events: [{ payload: { number: 882, url } }] },
    });
  });

  test("an archive step left unknown with its event written reads back without a second event", async () => {
    await readyToClose();
    const key = closeStepKey("run_1", "archive");
    const at = new Date();
    await conn.db.insertOperation({
      op_key: key,
      intent: "close",
      owner_generation: 1,
      at,
    });
    await conn.db.appendEvent({
      type: "close",
      ts: at,
      host: "local",
      run_id: "run_1",
      task_id: null,
      dispatch_id: null,
      op_key: key,
      payload: { op_key: key, report_hash: emptyHash, marker: "first" },
      source: { kind: "command", verb: "run close" },
    });
    await conn.db.moveOperation(key, "unknown", null, at);
    const outcome = await close([shown(term, false)]);
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        worktrees: [],
        state: "done",
        steps: CloseStepName.options.map((step) => ({
          step,
          replayed: step === "archive",
        })),
      },
    });
    const closes = await events(conn, "close");
    expect(closes).toHaveLength(1);
    expect(closes[0]?.payload["marker"]).toBe("first");
    expect(await runState()).toBe("done");
  });

  test("an archive step left unknown with no event acts once", async () => {
    await readyToClose();
    const key = closeStepKey("run_1", "archive");
    const at = new Date();
    await conn.db.insertOperation({
      op_key: key,
      intent: "close",
      owner_generation: 1,
      at,
    });
    await conn.db.moveOperation(key, "unknown", null, at);
    const outcome = await close([shown(term, false), removedWorktree()]);
    expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
    expect(await events(conn, "close")).toHaveLength(1);
    expect(await operations()).toEqual(
      expect.arrayContaining([{ op_key: key, status: "done" }]),
    );
  });

  test("a re-run of a closed Run returns the recorded result and writes nothing", async () => {
    await readyToClose();
    const first = await close([shown(term, false), removedWorktree()]);
    const before = await conn.sql`select count(*)::int as n from ledger.event`;
    const again = await closeRun(
      conn.db,
      offline,
      replay(conn, []).log,
      input({ generation: 7 }),
    );
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.result).toEqual({
      ...first.result,
      steps: first.result.steps.map((step) => ({ ...step, replayed: true })),
      already_closed: true,
    });
    expect(await conn.sql`select count(*)::int as n from ledger.event`).toEqual(
      before,
    );
  });

  test("a stale --generation refuses owner_generation_stale and writes no step", async () => {
    await readyToClose();
    const outcome = await closeRun(
      conn.db,
      offline,
      replay(conn, []).log,
      input({ generation: 2 }),
    );
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "owner_generation_stale" },
    });
    expect(await operations()).toEqual([]);
  });

  test("a half-finished close with another report refuses duplicate_op", async () => {
    await readyToClose();
    const key = closeStepKey("run_1", "archive");
    const at = new Date();
    await conn.db.insertOperation({
      op_key: key,
      intent: "close",
      owner_generation: 1,
      at,
    });
    await conn.db.moveOperation(
      key,
      "done",
      { request: { run_id: "run_1", step: "archive", report_hash: "other" } },
      at,
    );
    const outcome = await close([shown(term, false)]);
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "duplicate_op" },
    });
    expect(await runState()).toBe("active");
  });

  test("the Run's coordinator Dispatch is exempt from the running and composer checks", async () => {
    await readyToClose();
    await residentSeat(conn, "ctx_dec", "decider", "running");
    await conn.sql`update ledger.run set coordinator_dispatch_id = 'ctx_dec' where run_id = 'run_1'`;
    const outcome = await close([shown(term, false), removedWorktree()]);
    expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
  });

  test("the CLI refuses an invalid report FILE with schema_invalid before any read", () => {
    const dir = mkdtempSync(join(tmpdir(), "pod-close-"));
    const file = join(dir, "close.yaml");
    writeFileSync(file, "learnings:\n  - text: x\n    area: nowhere\n");
    return cliReplay(conn, [
      "run",
      "close",
      "story:S-1",
      ...generation,
      file,
    ]).then((result) => {
      expect(result.status).toBe(2);
      expect(result.json.error?.code).toBe("schema_invalid");
    });
  });

  test("the CLI closes with an omitted FILE as the empty report", async () => {
    await finishTasks();
    const result = await cliReplay(
      conn,
      ["run", "close", "story:S-1", ...generation],
      [],
      { POD_TRACKER_FIXTURES: closeTracker() },
    );
    expect(result).toMatchObject({
      status: 0,
      json: {
        ok: true,
        result: {
          state: "done",
          report_hash: emptyHash,
          report: { learnings: 0, leftovers: 0, decisions: 0 },
        },
      },
    });
  });

  test("the CLI refuses an unidentified terminal identity_missing and writes no step", async () => {
    await finishTasks();
    const result = await cliReplay(
      conn,
      ["run", "close", "story:S-1", ...generation],
      [],
      { ORCA_TERMINAL_HANDLE: "term-stray" },
    );
    expect(result.status).toBe(3);
    expect(result.json.error?.code).toBe("identity_missing");
    expect(await operations()).toEqual([]);
    expect(await runState()).not.toBe("done");
  });

  test("the CLI takes --keep-files-reviewed past needs_file and records the operator", async () => {
    await readyToClose();
    const worktree = mkdtempSync(join(tmpdir(), "pod-close-cli-"));
    expect(spawnSync("git", ["-C", worktree, "init", "-q"]).status).toBe(0);
    writeFileSync(join(worktree, "notes.txt"), "draft\n");
    await conn.sql`update ledger.dispatch set terminal_handle = null, requested_launch = jsonb_set(requested_launch, '{worktree}', to_jsonb(${`id:repo-1::${worktree}`}::text)) where dispatch_id = 'ctx_1'`;
    await launchedRun(conn, `repo-1::${worktree}`);
    const args = ["run", "close", "story:S-1", ...generation];
    const refused = await cliReplay(conn, args);
    expect(refused.status).toBe(3);
    expect(refused.json.error?.code).toBe("needs_file");
    const branch = spawnSync(
      "git",
      ["-C", worktree, "symbolic-ref", "--short", "HEAD"],
      { encoding: "utf8" },
    ).stdout.trim();
    const kept = await cliReplay(
      conn,
      [...args, "--keep-files-reviewed"],
      [forced(removedWorktree(`id:repo-1::${worktree}`))],
      {
        POD_TRACKER_FIXTURES: closeCommentTracker(
          "S-1",
          closeBody(`person:${operator}`, "run_1", {
            worktree: `removed ${worktree}`,
            kept: `${branch} (integration unreadable; local kept: integration unreadable)`,
          }),
        ),
        POD_CODE_HOST_FIXTURES: noOpenPrs(),
      },
    );
    expect(kept).toMatchObject({
      status: 0,
      json: {
        ok: true,
        result: {
          state: "done",
          keep_files_reviewed: {
            actor: "operator",
            host: "local",
            worktrees: [{ path: worktree, files: ["notes.txt"], ahead: 0 }],
          },
        },
      },
    });
  });

  describe("--abandon", () => {
    const reason = "superseded by another story";
    const runArgv = ["--run", "run_1"];
    const listed = (rows: Parameters<typeof workers>[0]) =>
      ok("worker-list", workers(rows), runArgv);
    const stopped = ok(
      "worker-stop",
      { dispatchId: "ctx_1", state: "stopped" },
      ["--dispatch", "ctx_1"],
    );
    let touched: string[];
    const command = `pod run close story:S-1 --generation 1 --abandon '${reason}'`;
    const fence = {
      task_id: null,
      dispatch_id: null,
      payload: {
        reason: "run_abandoned",
        text: reason,
        actor: "person:operator-1",
      },
    };
    const waitMessage =
      "the stop of Dispatch ctx_1 has no known outcome; a re-run of the close reads the worker list and settles an ended worker through settleStopped, with no second worker-stop, and stops a live worker again";

    function silentGit(): GitPort {
      const refuse = (name: string) => () => {
        touched.push(`git.${name}`);
        return Promise.reject(new Error(`no git ${name} expected`));
      };
      return {
        checkout: refuse("checkout"),
        integration: refuse("integration"),
        fetch: refuse("fetch"),
        localTip: refuse("localTip"),
        remoteTip: refuse("remoteTip"),
        checkedOut: refuse("checkedOut"),
        worktrees: refuse("worktrees"),
        removeWorktree: refuse("removeWorktree"),
        deleteLocal: refuse("deleteLocal"),
        deleteRemote: refuse("deleteRemote"),
      };
    }

    function silentCodeHost(): CodeHostPort {
      return {
        pr: () => {
          touched.push("codeHost.pr");
          return Promise.reject(new Error("no PR read expected"));
        },
        openPrs: () => {
          touched.push("codeHost.openPrs");
          return Promise.reject(new Error("no PR list expected"));
        },
      };
    }

    function abandoning(
      tracker: FakeTracker,
      over: Partial<CloseInput> = {},
    ): Partial<CloseInput> {
      return {
        tracker,
        git: silentGit(),
        codeHost: silentCodeHost(),
        abandon: { reason },
        ...over,
      };
    }

    async function pendingTask(id: string) {
      const task = await conn.db.getTask("task_r");
      if (task === null) throw new Error("task_r is missing");
      await conn.db.insertTask({ ...task, task_id: id, state: "pending" });
    }

    async function ledger() {
      return {
        events:
          await conn.sql`select type, count(*)::int as n from ledger.event group by type order by type`,
        tasks:
          await conn.sql`select task_id, state from ledger.task order by task_id`,
        dispatches:
          await conn.sql`select dispatch_id, settlement, activity from ledger.dispatch order by dispatch_id`,
        operations: await operations(),
      };
    }

    beforeEach(() => {
      touched = [];
    });

    test("a live Dispatch is stopped, its slot frees, every open Task is superseded, and one cancel event records the abandon", async () => {
      await launchedRun(conn);
      await dispatched(conn, "ctx_1");
      await pendingTask("task_x");
      const before = await hostFreeSlots(conn.db, "local", 2);
      const tracker = fakeTracker();
      const outcome = await close(
        [listed([{ dispatchId: "ctx_1", workerState: "running" }]), stopped],
        abandoning(tracker),
      );
      expect(outcome).toMatchObject({
        ok: true,
        result: {
          state: "done",
          abandoned: reason,
          retro_due: false,
          worktrees: [],
          branches: [],
        },
      });
      expect(await hostFreeSlots(conn.db, "local", 2)).toBe(before + 1);
      expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
        settlement: "stopped",
        activity: "settled",
      });
      for (const id of ["task_b", "task_r", "task_x"])
        expect(await taskState(conn, id)).toBe("superseded");
      expect(await events(conn, "cancel")).toEqual([
        {
          task_id: null,
          dispatch_id: null,
          payload: {
            reason: "run_abandoned",
            text: reason,
            actor: "person:operator-1",
            tasks: [
              { task_id: "task_b", from: "dispatched" },
              { task_id: "task_r", from: "pending" },
              { task_id: "task_x", from: "pending" },
            ],
            dispatches: ["ctx_1"],
          },
        },
      ]);
      expect(await events(conn, "stop")).toEqual([
        fence,
        expect.objectContaining({
          dispatch_id: "ctx_1",
          payload: expect.objectContaining({ reason: "run_abandoned" }),
        }),
      ]);
      expect(touched).toEqual([]);
      expect(
        await conn.db.outboxByOpKey(closeStepKey("run_1", "status")),
      ).toBeNull();
      expect(tracker.calls).not.toContain("setStatus");
      expect(tracker.comments).toHaveLength(1);
      expect(tracker.comments[0]?.body.split("\n")[1]).toBe(
        `Abandoned: ${reason}`,
      );
      const [archive] = await events(conn, "close");
      expect(archive?.payload).toMatchObject({
        abandon: { reason, actor: "person:operator-1" },
        retro_due: false,
      });
      expect(await runState()).toBe("done");
    });

    test("a Dispatch whose worker the list shows succeeded settles with no worker-stop", async () => {
      await dispatched(conn, "ctx_1");
      const outcome = await close(
        [listed([{ dispatchId: "ctx_1", workerState: "succeeded" }])],
        abandoning(fakeTracker()),
      );
      expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
      expect(await events(conn, "stop")).toEqual([
        fence,
        expect.objectContaining({
          dispatch_id: "ctx_1",
          payload: { reason: "run_abandoned", worker_state: "succeeded" },
        }),
      ]);
      expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
        settlement: "stopped",
      });
      expect(await events(conn, "cancel")).toMatchObject([
        {
          payload: {
            tasks: expect.arrayContaining([
              { task_id: "task_b", from: "dispatched" },
            ]),
          },
        },
      ]);
    });

    test("a Dispatch the worker list does not show settles as absent", async () => {
      await dispatched(conn, "ctx_1");
      const outcome = await close([listed([])], abandoning(fakeTracker()));
      expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
      expect(await events(conn, "stop")).toEqual([
        fence,
        expect.objectContaining({
          dispatch_id: "ctx_1",
          payload: { reason: "run_abandoned", worker_state: "absent" },
        }),
      ]);
    });

    test("a worker-stop with no known outcome refuses owed_work, moves no Task, and a re-run settles from the worker list", async () => {
      await dispatched(conn, "ctx_1");
      const refused = await close(
        [
          listed([{ dispatchId: "ctx_1", workerState: "running" }]),
          lost("worker-stop", ["--dispatch", "ctx_1"]),
        ],
        abandoning(fakeTracker()),
      );
      expect(refused).toMatchObject({
        ok: false,
        refusal: {
          code: "owed_work",
          message: waitMessage,
          nextSteps: [command],
        },
      });
      if (!refused.ok)
        expect(JSON.stringify(refused.refusal)).not.toContain("pod check");
      expect(await events(conn, "cancel")).toEqual([]);
      expect(await events(conn, "stop")).toEqual([fence]);
      expect(await taskState(conn, "task_b")).toBe("dispatched");
      expect(await taskState(conn, "task_r")).toBe("pending");
      expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
        settlement: "open",
      });
      const closed = await close(
        [listed([{ dispatchId: "ctx_1", workerState: "stopped" }])],
        abandoning(fakeTracker()),
      );
      expect(closed).toMatchObject({ ok: true, result: { abandoned: reason } });
      expect((await events(conn, "stop")).at(-1)).toMatchObject({
        dispatch_id: "ctx_1",
        payload: { reason: "run_abandoned", worker_state: "stopped" },
      });
      expect(await events(conn, "cancel")).toMatchObject([
        {
          payload: {
            tasks: [
              { task_id: "task_b", from: "dispatched" },
              { task_id: "task_r", from: "pending" },
            ],
            dispatches: ["ctx_1"],
          },
        },
      ]);
    });

    test("a live worker whose stop must wait refuses before an absent Dispatch settles", async () => {
      await dispatched(conn, "ctx_1");
      await seatDispatch("ctx_2", "id:repo-1::/w/two", "local");
      const before = await ledger();
      const refused = await close(
        [
          listed([{ dispatchId: "ctx_1", workerState: "running" }]),
          lost("worker-stop", ["--dispatch", "ctx_1"]),
        ],
        abandoning(fakeTracker()),
      );
      expect(refused).toMatchObject({
        ok: false,
        refusal: { code: "owed_work", message: waitMessage },
      });
      expect(await events(conn, "stop")).toEqual([fence]);
      expect(await conn.db.getDispatch("ctx_2")).toMatchObject({
        settlement: "open",
      });
      expect((await ledger()).tasks).toEqual(before.tasks);
      expect((await ledger()).dispatches).toEqual(before.dispatches);
    });

    test("a re-run settles a Dispatch opened after the abandon phase, leaves its Task as it is, and closes", async () => {
      await launchedRun(conn);
      const tracker = fakeTracker();
      tracker.dropPost = true;
      tracker.postLands = false;
      await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(tracker)),
      );
      await seatDispatch("ctx_late", "id:repo-1::/w/late", "local");
      tracker.dropPost = false;
      tracker.postLands = true;
      const closed = await close(
        [listed([{ dispatchId: "ctx_late", workerState: "succeeded" }])],
        { tracker, git: silentGit(), codeHost: silentCodeHost() },
      );
      expect(closed).toMatchObject({
        ok: true,
        result: { state: "done", abandoned: reason },
      });
      expect(await conn.db.getDispatch("ctx_late")).toMatchObject({
        settlement: "stopped",
      });
      expect(await taskState(conn, "task_r")).toBe("superseded");
    });

    test("the close command in a refusal single-quotes the reason for the shell", async () => {
      await dispatched(conn, "ctx_1");
      const refused = await close(
        [
          listed([{ dispatchId: "ctx_1", workerState: "running" }]),
          lost("worker-stop", ["--dispatch", "ctx_1"]),
        ],
        abandoning(fakeTracker(), {
          abandon: { reason: "$(id) it's `gone`" },
        }),
      );
      if (refused.ok) throw new Error("expected a refusal");
      expect(refused.refusal.nextSteps).toEqual([
        `pod run close story:S-1 --generation 1 --abandon '$(id) it'\\''s \`gone\`'`,
      ]);
    });

    test("an open Decision refuses owed_work naming it, and nothing is written", async () => {
      await dispatched(conn, "ctx_1");
      await openDecision("round:1");
      const before = await ledger();
      const outcome = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(fakeTracker())),
      );
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "owed_work" },
      });
      if (!outcome.ok)
        expect(outcome.refusal.nextSteps).toContain(
          "Decision dec_1 is round:1: pod decide cancel dec_1",
        );
      expect(await ledger()).toEqual(before);
    });

    describe("a Dispatch that started on another host", () => {
      const onOther = `on host other: ${command}`;
      const listedR = (workerState: string) =>
        listed([{ dispatchId: "ctx_1", taskId: "task_r", workerState }]);

      async function foreignRun() {
        await seatDispatch("ctx_1", "id:repo-1::/w/one", "other");
        await conn.db.setTaskState("task_r", "dispatched");
      }

      test("the close on the Run's host refuses wrong_host naming the close on that host, and nothing is written", async () => {
        await foreignRun();
        const before = await ledger();
        const outcome = await closeRun(
          conn.db,
          offline,
          replay(conn, []).log,
          input(abandoning(fakeTracker())),
        );
        expect(outcome).toMatchObject({
          ok: false,
          refusal: {
            code: "wrong_host",
            nextSteps: [
              "Dispatch ctx_1 started on host other",
              onOther,
              command,
            ],
          },
        });
        expect(JSON.stringify(outcome)).not.toContain("pod check");
        expect(await ledger()).toEqual(before);
      });

      test("the close on that host stops it, leaves its Task, and the Run's host then closes", async () => {
        await foreignRun();
        const tracker = fakeTracker();
        const settled = await close(
          [listedR("running"), stopped],
          abandoning(tracker, { host: "other" }),
        );
        expect(settled).toMatchObject({
          ok: false,
          refusal: {
            code: "wrong_host",
            message:
              "Run run_1 belongs to host local; settled 1 Dispatch(es) started on other",
            nextSteps: [`on host local: ${command}`],
          },
        });
        expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
          settlement: "stopped",
        });
        expect(await events(conn, "stop")).toEqual([
          fence,
          expect.objectContaining({
            dispatch_id: "ctx_1",
            payload: expect.objectContaining({ reason: "run_abandoned" }),
          }),
        ]);
        expect(await taskState(conn, "task_r")).toBe("dispatched");
        expect(await events(conn, "cancel")).toEqual([]);
        expect(await operations()).toEqual([]);
        expect(tracker.calls).toEqual([]);
        expect(touched).toEqual([]);
        expect(
          await retry(conn.db, noCalls(), replay(conn, []).log, {
            dispatch: "ctx_1",
            generation: 1,
            opKey: null,
            host: "other",
            capacity: 2,
            gitStatus: "## main",
            command: (opKey) => `pod retry --op-key ${opKey}`,
            now: () => new Date(),
          }),
        ).toMatchObject({ ok: false, refusal: { code: "task_not_ready" } });
        const closed = await close([], abandoning(fakeTracker()));
        expect(closed).toMatchObject({
          ok: true,
          result: { state: "done", abandoned: reason },
        });
        expect(await events(conn, "cancel")).toMatchObject([
          {
            payload: {
              tasks: expect.arrayContaining([
                { task_id: "task_r", from: "dispatched" },
              ]),
              dispatches: ["ctx_1"],
            },
          },
        ]);
      });

      test("an ended worker on that host settles with no worker-stop", async () => {
        await foreignRun();
        await close(
          [listedR("succeeded")],
          abandoning(fakeTracker(), { host: "other" }),
        );
        expect((await events(conn, "stop")).at(-1)).toMatchObject({
          dispatch_id: "ctx_1",
          payload: { reason: "run_abandoned", worker_state: "succeeded" },
        });
      });

      test("a stop that must wait on that host names only the close on that host", async () => {
        await foreignRun();
        const refused = await close(
          [listedR("running"), lost("worker-stop", ["--dispatch", "ctx_1"])],
          abandoning(fakeTracker(), { host: "other" }),
        );
        expect(refused).toMatchObject({
          ok: false,
          refusal: {
            code: "owed_work",
            message: waitMessage,
            nextSteps: [onOther],
          },
        });
        expect(JSON.stringify(refused)).not.toContain("pod check");
        expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
          settlement: "open",
        });
        expect(await taskState(conn, "task_r")).toBe("dispatched");
        expect(await events(conn, "stop")).toEqual([fence]);
      });
    });

    test("a launch reservation made during the settle refuses owed_work before the cancel event, and a re-run records once it resolves", async () => {
      await dispatched(conn, "ctx_1");
      const { orca, log } = replay(conn, [
        listed([{ dispatchId: "ctx_1", workerState: "running" }]),
        stopped,
      ]);
      const racing: OrcaPort = {
        ...orca,
        async workerStop(args) {
          await conn.db.insertOperation({
            op_key: "op_race",
            intent: "dispatch",
            owner_generation: 1,
            at: new Date(),
          });
          await conn.sql`update ledger.operation set result_ref = ${JSON.stringify({ request: { task_id: "task_r", host: "local" } })}::jsonb where op_key = 'op_race'`;
          return orca.workerStop(args);
        },
      };
      const refused = await closeRun(
        conn.db,
        racing,
        log,
        input(abandoning(fakeTracker())),
      );
      orca.assertDone();
      expect(refused).toMatchObject({
        ok: false,
        refusal: { code: "owed_work" },
      });
      if (!refused.ok)
        expect(refused.refusal.nextSteps).toContain(
          "launch op_race is pending: pod check",
        );
      expect(await events(conn, "cancel")).toEqual([]);
      expect(await taskState(conn, "task_r")).toBe("pending");
      expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
        settlement: "stopped",
      });
      await conn.db.moveOperation("op_race", "done", null, new Date());
      const closed = await close([], abandoning(fakeTracker()));
      expect(closed).toMatchObject({ ok: true, result: { abandoned: reason } });
      expect(await events(conn, "cancel")).toMatchObject([
        { payload: { dispatches: ["ctx_1"] } },
      ]);
    });

    test("a tick during a waiting stop retries nothing, and a re-run with no flag closes as abandoned", async () => {
      await seedHost(conn.db);
      await dispatched(conn, "ctx_1");
      await conn.sql`update ledger.dispatch set created_at = ${new Date(Date.now() - 300_000).toISOString()} where dispatch_id = 'ctx_1'`;
      const refused = await close(
        [
          listed([{ dispatchId: "ctx_1", workerState: "running" }]),
          lost("worker-stop", ["--dispatch", "ctx_1"]),
        ],
        abandoning(fakeTracker()),
      );
      expect(refused).toMatchObject({
        ok: false,
        refusal: { code: "owed_work" },
      });
      const rows = WorkerListResult.parse(
        workers([{ dispatchId: "ctx_1", workerState: "stopped" }]),
      ).workers;
      const retried: string[] = [];
      const result = await attend(
        conn.db,
        {
          capacity: 2,
          workers: () => Promise.resolve(rows),
          retry(row, opKey) {
            retried.push(row.dispatch_id);
            return retry(conn.db, noCalls(), replay(conn, []).log, {
              dispatch: row.dispatch_id,
              generation: 1,
              opKey,
              host: "local",
              capacity: 2,
              gitStatus: "## main",
              command: (key) => `pod retry --op-key ${key}`,
              now: () => new Date(),
            });
          },
        },
        { host: "local", writer: "local", now: new Date() },
      );
      expect(await conn.db.getDispatch("ctx_1")).toMatchObject({
        settlement: "stopped",
      });
      expect(await taskState(conn, "task_b")).toBe("blocked");
      expect(result.detail).toMatchObject({ retried: [] });
      expect(
        await conn.sql`select count(*)::int as n from ledger.dispatch where retry_of = 'ctx_1'`,
      ).toEqual([{ n: 0 }]);
      expect(
        await dispatch(
          conn.db,
          noCalls(),
          replay(conn, []).log,
          dispatchInput({ task: "task_r", seat: "rev-1" }),
        ),
      ).toMatchObject({ ok: false, refusal: { code: "task_not_ready" } });
      const tracker = fakeTracker();
      const closed = await close([], {
        tracker,
        git: silentGit(),
        codeHost: silentCodeHost(),
      });
      expect(closed).toMatchObject({
        ok: true,
        result: { state: "done", abandoned: reason },
      });
      expect(
        await conn.db.outboxByOpKey(closeStepKey("run_1", "status")),
      ).toBeNull();
      expect(touched).toEqual([]);
      expect(await events(conn, "cancel")).toMatchObject([
        {
          payload: {
            tasks: expect.arrayContaining([
              { task_id: "task_b", from: "blocked" },
            ]),
            dispatches: ["ctx_1"],
          },
        },
      ]);
    });

    test("the fence is written once, and an abandon with no open Dispatch writes none", async () => {
      await dispatched(conn, "ctx_1");
      for (let round = 0; round < 2; round++)
        await close(
          [
            listed([{ dispatchId: "ctx_1", workerState: "running" }]),
            lost("worker-stop", ["--dispatch", "ctx_1"]),
          ],
          abandoning(fakeTracker()),
        );
      expect(await events(conn, "stop")).toEqual([fence]);
      await freshRun(conn);
      const closed = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(fakeTracker())),
      );
      expect(closed).toMatchObject({ ok: true, result: { abandoned: reason } });
      expect(await events(conn, "stop")).toEqual([]);
      expect(await events(conn, "cancel")).toHaveLength(1);
    });

    test("an open PR does not refuse open_pr, and the PR is not read", async () => {
      await launchedRun(conn);
      await conn.db.appendEvent({
        type: "pr",
        ts: new Date(),
        host: "local",
        run_id: "run_1",
        task_id: "task_b",
        dispatch_id: null,
        op_key: null,
        payload: { number: 7, state: "open" },
        source: { kind: "command", verb: "check" },
      });
      const outcome = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(fakeTracker())),
      );
      expect(outcome).toMatchObject({
        ok: true,
        result: { state: "done", abandoned: reason },
      });
      expect(touched).toEqual([]);
    });

    test("a re-run with no --abandon after the abandon phase closes as abandoned", async () => {
      await launchedRun(conn);
      const tracker = fakeTracker();
      tracker.dropPost = true;
      tracker.postLands = false;
      const refused = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(tracker)),
      );
      expect(refused).toMatchObject({
        ok: false,
        refusal: { code: "tracker_unconfirmed" },
      });
      expect(await events(conn, "cancel")).toHaveLength(1);
      tracker.dropPost = false;
      tracker.postLands = true;
      const closed = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input({ tracker, git: silentGit(), codeHost: silentCodeHost() }),
      );
      expect(closed).toMatchObject({
        ok: true,
        result: { state: "done", abandoned: reason, retro_due: false },
      });
      expect(touched).toEqual([]);
      expect(
        await conn.db.outboxByOpKey(closeStepKey("run_1", "status")),
      ).toBeNull();
      expect(tracker.comments.at(-1)?.body.split("\n")[1]).toBe(
        `Abandoned: ${reason}`,
      );
    });

    test("a re-run supersedes a Task created after the cancel event and writes no second cancel event", async () => {
      await launchedRun(conn);
      const tracker = fakeTracker();
      tracker.dropPost = true;
      tracker.postLands = false;
      await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(abandoning(tracker)),
      );
      expect(await events(conn, "cancel")).toHaveLength(1);
      await pendingTask("task_late");
      tracker.dropPost = false;
      tracker.postLands = true;
      const closed = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input({ tracker, git: silentGit(), codeHost: silentCodeHost() }),
      );
      expect(closed).toMatchObject({
        ok: true,
        result: { state: "done", abandoned: reason },
      });
      expect(await taskState(conn, "task_late")).toBe("superseded");
      expect(await events(conn, "cancel")).toHaveLength(1);
    });

    test("after an abandoned close, pod dispatch and pod retry on the Run refuse task_not_ready", async () => {
      await dispatched(conn, "ctx_1");
      await close([listed([])], abandoning(fakeTracker()));
      const log = replay(conn, []).log;
      expect(
        await dispatch(
          conn.db,
          noCalls(),
          log,
          dispatchInput({ task: "task_r", seat: "rev-1" }),
        ),
      ).toMatchObject({ ok: false, refusal: { code: "task_not_ready" } });
      expect(
        await retry(conn.db, noCalls(), log, {
          dispatch: "ctx_1",
          generation: 1,
          opKey: null,
          host: "local",
          capacity: 2,
          gitStatus: "## main",
          command: (opKey) => `pod retry --op-key ${opKey}`,
          now: () => new Date(),
        }),
      ).toMatchObject({ ok: false, refusal: { code: "task_not_ready" } });
    });

    test("dayFacts for the close day counts no points for the abandoned Run and keeps its seats", async () => {
      await dispatched(conn, "ctx_1");
      await close([listed([])], abandoning(fakeTracker()));
      const since = new Date(Date.now() - 86_400_000);
      const until = new Date(Date.now() + 86_400_000);
      const facts = await usageFacts(
        conn.db,
        { kind: "day", day: "today", since, until },
        "UTC",
        "fibonacci",
      );
      expect(facts.done).toEqual([]);
      expect(facts.seats.map((seat) => seat.dispatch.dispatch_id)).toContain(
        "ctx_1",
      );
    });

    test("an agent Seat's --abandon on a Run whose pinned process does not parse is refused before any write", async () => {
      await conn.sql`update config.snapshot set process_revision_id = policy_revision_id where run_id = 'run_1'`;
      const before = await ledger();
      const outcome = await closeRun(
        conn.db,
        offline,
        replay(conn, []).log,
        input(
          abandoning(fakeTracker(), {
            actor: "seat:S-1/coordinator",
            abandon: { reason },
            person: false,
          }),
        ),
      );
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: "activation_needs_person" },
      });
      expect(await ledger()).toEqual(before);
    });

    describe("at a person's gate", () => {
      const principals = { human: { tracker_account: "keeper-1" } };

      async function atMerge() {
        await gatedRun(conn, {
          gates: { merge: { keeper: "human", type: "HQA" } },
          principals,
          gate: "merge",
        });
      }

      test("a Run abandoned at the merge gate records no receipt, reads abandoned, and a later verdict records nothing", async () => {
        await atMerge();
        const outcome = await closeRun(
          conn.db,
          offline,
          replay(conn, []).log,
          input(abandoning(fakeTracker())),
        );
        expect(outcome).toMatchObject({ ok: true, result: { state: "done" } });
        expect(await conn.db.listGateReceipts("run_1")).toEqual([]);
        const built = await buildState(
          { repo: conn.db, host: "local", docs: null, now: () => new Date() },
          { story: "S-1", project: null },
        );
        if (!built.ok) throw new Error(built.refusal.message);
        expect(renderState(built.view)).toContain(
          "merge step review HQA keeper human task task_r superseded: abandoned, no receipt",
        );
        const tracker = fakeTracker();
        tracker.comments.unshift({
          ref: { provider: "linear", external_id: "S-1", comment_id: "c-9" },
          authorId: "keeper-1",
          body: "merge PASS",
          editedAt: null,
        });
        await recordHqa(conn.db, noCalls(), tracker, replay(conn, []).log, {
          story: { provider: "linear", external_id: "S-1" },
          generation: 1,
          host: "local",
          hostName: "h1",
          bypassPath: join(mkdtempSync(join(tmpdir(), "pod-bypass-")), "b"),
          principal: "human",
          command: "pod hqa record story:S-1 --generation 1",
          now: () => new Date(),
        });
        const { orca, log } = replay(conn, [
          ok("check", empty(null), runArgv),
          ok("worker-list", workers([]), runArgv),
        ]);
        await checkPass(conn.db, orca, tracker, log, checkArgs);
        expect(await conn.db.listGateReceipts("run_1")).toEqual([]);
      });

      test("after a waiting stop, a plain re-run finishes for a person and refuses an agent Seat naming that Seat", async () => {
        await atMerge();
        await seatDispatch("ctx_live", "id:repo-1::/w/live", "local");
        const waited = await close(
          [
            ok(
              "worker-list",
              workers([{ dispatchId: "ctx_live", workerState: "running" }]),
              runArgv,
            ),
            lost("worker-stop", ["--dispatch", "ctx_live"]),
          ],
          abandoning(fakeTracker()),
        );
        expect(waited).toMatchObject({
          ok: false,
          refusal: { code: "owed_work" },
        });
        expect(await events(conn, "cancel")).toEqual([]);
        const before = await ledger();
        const agent = await close([], {
          actor: "seat:S-1/coordinator",
          person: false,
          git: silentGit(),
          codeHost: silentCodeHost(),
        });
        expect(agent).toMatchObject({
          ok: false,
          refusal: { code: "activation_needs_person" },
        });
        if (!agent.ok) {
          expect(agent.refusal.message).toContain("seat:S-1/coordinator");
          expect(agent.refusal.message).not.toContain("person:operator-1");
        }
        expect(await ledger()).toEqual(before);
        const closed = await close(
          [
            ok(
              "worker-list",
              workers([{ dispatchId: "ctx_live", workerState: "succeeded" }]),
              runArgv,
            ),
          ],
          { git: silentGit(), codeHost: silentCodeHost() },
        );
        expect(closed).toMatchObject({
          ok: true,
          result: { state: "done", abandoned: reason },
        });
        expect(await taskState(conn, "task_r")).toBe("superseded");
        expect(await conn.db.listGateReceipts("run_1")).toEqual([]);
      });

      test("an agent Seat's --abandon on a Run waiting at a person's gate is refused before any write", async () => {
        await atMerge();
        const before = await ledger();
        const outcome = await closeRun(
          conn.db,
          offline,
          replay(conn, []).log,
          input(
            abandoning(fakeTracker(), {
              actor: "seat:S-1/coordinator",
              abandon: { reason },
              person: false,
            }),
          ),
        );
        expect(outcome).toMatchObject({
          ok: false,
          refusal: { code: "activation_needs_person" },
        });
        if (!outcome.ok)
          expect(outcome.refusal.message).toContain(
            "merge (Task task_r, delivered)",
          );
        expect(await ledger()).toEqual(before);
      });
    });
  });
});
