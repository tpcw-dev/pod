import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { makeReplayTracker } from "../../src/adapters/linear/replay.ts";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import type { Json } from "../../src/core/domain/json.ts";
import { sharedPaths } from "../../src/core/groom/overlap.ts";
import {
  groomLines,
  proposeGroom,
  type ProposeInput,
} from "../../src/core/groom/propose.ts";
import { receiptLog } from "../../src/core/ledger/receipts.ts";
import type { RepoReader } from "../../src/core/ports/repo-reader.ts";
import { envelope, storeRevision } from "../db/fixtures.ts";
import { describeDb, openDb, resetDb, runCli } from "../db/helpers.ts";

// The fixtures under fixtures/tracker/groom-route/ are hand-edited from the
// groom-proposal recordings: the Story key, the description (reserved/), the
// comment body and its hash, and the Todo move (hands-off/) are edited, not
// recorded.
const dir = "fixtures/tracker/groom-route";
const sha = "abc1234def5678abc1234def5678abc1234def56";
const otherHead = "def5678abc1234def5678abc1234def5678abc12";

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
  runCheck: (_repo, _sha, command) =>
    Promise.resolve({ command, state: "fails", exit: 1 }),
  changedFiles: (_repo, base, head) =>
    Promise.resolve(
      base === sha && head === otherHead
        ? ["scripts/a.py", "scripts/x.pyc", "profiles.json"]
        : null,
    ),
};

const work = mkdtempSync(join(tmpdir(), "pod-groom-route-"));

function file(name: string, text: string): string {
  const path = join(work, name);
  writeFileSync(path, text);
  return path;
}

const activate = [
  "--activate",
  "--scope",
  "global",
  "--expected-revision",
  "none",
];

function apply(path: string): void {
  const applied = runCli(["config", "apply", path, ...activate]);
  expect(applied.status, applied.json.error?.message).toBe(0);
}

function processFile(name: string, selector: string): string {
  return file(
    `${name}.yaml`,
    readFileSync("test/replay/gate-scenario/process-review.yaml", "utf8")
      .replace(/^name: .*$/m, `name: ${name}`)
      .replace(/^ {2}selector: .*$/m, `  selector: ${selector}`),
  );
}

function projectPolicy(profile: string): Json {
  return {
    gates: { review: { keeper: "reviewer-seat", type: "AQA" } },
    profiles: { "hands-off": {}, "hands-on": {} },
    active_profile: profile,
    reserved: { needs_human: [{ name: "spend", match: ["budget"] }] },
  };
}

function input(story: string, over: Partial<ProposeInput> = {}): ProposeInput {
  return {
    story: { provider: "linear", external_id: story },
    stage: null,
    points: 3,
    reason: "one design choice",
    repo: "/repo",
    sha,
    ref: "origin/main",
    date: "2026-11-20",
    functions: ["parseThing"],
    asserts: [],
    checks: ["exit 1"],
    files: ["src/a.ts"],
    timeoutMs: 1000,
    host: "rec",
    actor: "person:operator",
    command: `pod groom story:${story}`,
    now: () => new Date("2026-11-20T18:00:00.000Z"),
    ...over,
  };
}

describeDb("groom-route", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
    for (const path of [
      file(
        "policy.yaml",
        "kind: policy\nname: groom-route\nschema_version: 1\nvalue:\n  gates:\n    review: { keeper: reviewer-seat, type: AQA }\n",
      ),
      "test/replay/stale-dispatch-id/crew.yaml",
      "specs/groom/default.yaml",
      processFile("impl-small", "{ stage: impl, size: [xs, s] }"),
      processFile("impl-medium", "{ stage: impl, size: [m] }"),
    ])
      apply(path);
    for (const [project, profile] of [
      ["off", "hands-off"],
      ["on", "hands-on"],
    ] as const) {
      const revision = await storeRevision(conn.db, {
        ...envelope("policy", project, projectPolicy(profile)),
        scope: "project",
        scope_ref: project,
      });
      const activated = await conn.db.activate({
        scope: "project",
        scope_ref: project,
        kind: "policy",
        name: project,
        expected: null,
        revision_id: revision.id,
        bundle_id: null,
        activated_by: "operator",
        activated_at: new Date(),
      });
      expect(activated.ok).toBe(true);
    }
  });
  afterAll(() => conn.close());

  async function propose(fixtures: string, over: ProposeInput) {
    const log = receiptLog(conn.db, "rec");
    const tracker = makeReplayTracker({
      dir: join(dir, fixtures),
      sink: log.trackerSink,
      estimateScale: "fibonacci",
    });
    const outcome = await proposeGroom(conn.db, tracker, reader, log, over);
    tracker.assertDone();
    return outcome;
  }

  async function outbox(story: string) {
    return conn.sql<{ kind: string; status: string | null; acked: boolean }[]>`
      select payload->>'kind' as kind, payload->>'status' as status,
        acked_at is not null as acked
      from ledger.outbox where payload->'story'->>'external_id' = ${story}
      order by id`;
  }

  test("hands-off at 3 points with no reserved term moves the Story to Todo through the outbox", async () => {
    const outcome = await propose(
      "hands-off",
      input("TRK-11", { project: "off" }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        route: { profile: "hands-off", moved: true, status: "Todo" },
        gates: [
          {
            gate: "review",
            type: "AQA",
            keeper: "reviewer-seat",
            source: "process",
          },
        ],
      },
    });
    if (!outcome.ok) return;
    expect(groomLines(outcome.result)).toEqual([
      "route: hands-off moved to Todo",
    ]);
    expect(await outbox("TRK-11")).toEqual([
      { kind: "estimate", status: null, acked: true },
      { kind: "comment", status: null, acked: true },
      { kind: "status", status: "Todo", acked: true },
    ]);
    const [receipt] = await conn.sql<{ n: number }[]>`
      select count(*)::int as n from ledger.event
      where type = 'receipt' and payload->>'operation' = 'SetStatus'`;
    expect(receipt?.n).toBe(1);
  });

  test("hands-off with a reserved term in the description leaves the Story and names the member", async () => {
    const outcome = await propose(
      "reserved",
      input("TRK-12", { project: "off" }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        route: { profile: "hands-off", moved: false, reason: "reserved spend" },
      },
    });
    if (!outcome.ok) return;
    expect(groomLines(outcome.result)).toEqual([
      "route: hands-off left in Backlog: reserved spend",
    ]);
    expect((await outbox("TRK-12")).map((row) => row.kind)).toEqual([
      "estimate",
      "comment",
    ]);
  });

  test("hands-on writes the proposal and leaves the Story in its status", async () => {
    const outcome = await propose(
      "hands-on",
      input("TRK-13", { project: "on" }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        route: { profile: "hands-on", moved: false, status: "Backlog" },
      },
    });
    if (!outcome.ok) return;
    expect(groomLines(outcome.result)).toEqual([
      "route: hands-on left in Backlog",
    ]);
    expect((await outbox("TRK-13")).map((row) => row.kind)).toEqual([
      "estimate",
      "comment",
    ]);
  });

  test("a running Story's pushed head that changes a --files path prints an overlap line in the reply and the comment", async () => {
    const now = new Date();
    await conn.db.upsertStory({
      provider: "linear",
      external_id: "OTHER-1",
      size: "s",
      stage: "impl",
      run_id: null,
      dependencies: [],
      synced_at: now,
      status: "Doing",
      title: "Other",
      kickoff_line: null,
    });
    await conn.db.insertRun({
      run_id: "run_other",
      story_provider: "linear",
      story_external_id: "OTHER-1",
      host: "rec",
      coordinator: "session-2",
      owner_generation: 1,
      snapshot_hash: "h",
      state: "active",
      created_at: now,
      coordinator_dispatch_id: null,
    });
    await conn.db.appendEvent({
      type: "push",
      ts: now,
      host: "rec",
      run_id: "run_other",
      task_id: null,
      dispatch_id: null,
      op_key: null,
      payload: { sha: otherHead },
      source: { kind: "command", verb: "check" },
    });
    const outcome = await propose(
      "overlap",
      input("TRK-14", { project: "on", files: ["scripts"] }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      result: {
        overlap: [
          { story: "story:OTHER-1", run_id: "run_other", path: "scripts/a.py" },
          {
            story: "story:OTHER-1",
            run_id: "run_other",
            path: "scripts/x.pyc",
          },
        ],
        overlap_unread: [],
      },
    });
    if (!outcome.ok) return;
    expect(groomLines(outcome.result)).toEqual([
      "route: hands-on left in Backlog",
      "overlap: story:OTHER-1 scripts/a.py (run run_other)",
      "overlap: story:OTHER-1 scripts/x.pyc (run run_other)",
    ]);
    expect(outcome.result.body.split("\n").slice(-2)).toEqual([
      "overlap: story:OTHER-1 scripts/a.py (run run_other)",
      "overlap: story:OTHER-1 scripts/x.pyc (run run_other)",
    ]);
  });

  test("a directory value covers the files inside it, and a file covers only itself", () => {
    const changed = [
      "scripts/a.py",
      "scripts/x.pyc",
      "profiles.json",
      "scriptsy/b.py",
    ];
    expect(sharedPaths(["scripts"], changed)).toEqual([
      "scripts/a.py",
      "scripts/x.pyc",
    ]);
    expect(sharedPaths(["scripts/"], changed)).toEqual([
      "scripts/a.py",
      "scripts/x.pyc",
    ]);
    expect(sharedPaths(["./scripts"], changed)).toEqual([
      "scripts/a.py",
      "scripts/x.pyc",
    ]);
    expect(sharedPaths(["scripts/x.py"], changed)).toEqual([]);
    expect(sharedPaths(["profiles.json", "scripts"], changed)).toEqual([
      "scripts/a.py",
      "scripts/x.pyc",
      "profiles.json",
    ]);
  });
});
