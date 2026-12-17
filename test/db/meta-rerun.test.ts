import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import { decideDigest } from "../../src/core/digest/decide.ts";
import { hostFreeSlots } from "../../src/core/dispatch/quota.ts";
import { receiptLog, type ReceiptLog } from "../../src/core/ledger/receipts.ts";
import {
  dryRunMeta,
  runMetaSteps,
  type MetaDeps,
} from "../../src/core/operate/meta.ts";
import {
  metaSeat,
  seatOpKey,
  type MetaSeatDeps,
} from "../../src/core/operate/meta-seat.ts";
import {
  metaStepOpKey,
  newestOutput,
  readWatermark,
} from "../../src/core/operate/watermark.ts";
import type { OrcaPort } from "../../src/core/ports/orca.ts";
import {
  noCalls,
  ok,
  unknownReply,
  type TempEntry,
} from "../orca/temp-fixtures.ts";
import { clearDb, describeDb, openDb, resetDb } from "./helpers.ts";
import { learn, metaProcess, morningPolicy } from "./meta-digest-seed.ts";
import { activate, host, metaTable, seedMeta } from "./meta-seed.ts";
import { replay, workers } from "./run-fixture.ts";

const day = (n: number) => new Date(`2026-11-${14 + n}T10:30:00.000Z`);
const noneKey = metaStepOpKey("digest", "global", null);

type Writes = "cite" | "none" | "not-yaml" | "bad-schema";

let conn: Connection;
let home: string;
let writes: Writes;
let packets: string[];
let launches: number;

function started(dispatchId: string) {
  return {
    dispatchId,
    state: "ready",
    taskId: `task_${dispatchId}`,
    terminalHandle: `term_${dispatchId}`,
    runId: "run_w",
    run: { id: "run_w", created: true },
    launch: {
      requested: { agent: "claude", model: "m-1" },
      effective: { agent: "claude", model: "m-1" },
    },
  };
}

function listed(dispatchId: string, workerState: string): TempEntry {
  return ok(
    "worker-list",
    {
      ...(workers([{ dispatchId, workerState }]) as Record<string, unknown>),
      scope: { run: "run_w", source: "flag" },
    },
    ["--run", "run_w"],
  );
}

/** One Seat that reads its packet and writes its FILE between two lists. */
function seatRun(): TempEntry[] {
  launches += 1;
  const id = `ctx_${launches}`;
  return [
    ok("worker-start", started(id)),
    listed(id, "running"),
    listed(id, "ready"),
    ok("worker-stop", { dispatchId: id, state: "stopped" }),
  ];
}

function fileBody(packet: string): string {
  if (writes === "none") return "[]\n";
  if (writes === "not-yaml") return "proposals: [unclosed\n";
  if (writes === "bad-schema") return "- theme: only a theme\n";
  const ids = [...packet.matchAll(/learning (\d+) \[/gu)].map((m) => m[1]);
  return ids
    .map(
      (id) =>
        `- theme: t${id}\n  text: proposal ${id}\n  learning_ids: [${id}]\n  evidence_refs: [learning:${id}]\n`,
    )
    .join("");
}

/** The Seat: reads the packet of each folder with no FILE and writes one. */
function seatWrites(): Promise<void> {
  const root = join(home, "meta");
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const folder = join(root, name);
    const packet = join(folder, "packet.md");
    const file = join(folder, "proposals.yaml");
    if (!existsSync(packet) || existsSync(file)) continue;
    const text = readFileSync(packet, "utf8");
    packets.push(text);
    writeFileSync(file, fileBody(text));
  }
  return Promise.resolve();
}

function seatDeps(orca: OrcaPort, log: ReceiptLog, at: Date): MetaSeatDeps {
  return {
    db: conn.db,
    orca,
    log,
    host,
    home,
    now: () => at,
    pause: seatWrites,
  };
}

async function morning(
  at: Date,
  entries: TempEntry[] | null,
  over: Partial<MetaDeps> = {},
) {
  const { orca, log } =
    entries === null
      ? { orca: noCalls(), log: receiptLog(conn.db, host) }
      : replay(conn, entries);
  const [record] = await runMetaSteps(
    conn.db,
    { host, writer: host, actor: "person:human", now: at },
    ["digest"],
    metaTable(conn, { seat: metaSeat(seatDeps(orca, log, at)), ...over }),
  );
  if ("assertDone" in orca) (orca as { assertDone: () => void }).assertDone();
  return record;
}

async function proposalIds(): Promise<number[]> {
  const rows = await conn.sql<{ id: number }[]>`
    select id from ledger.digest_proposal order by id`;
  return rows.map((row) => row.id);
}

async function rule(at: Date): Promise<void> {
  for (const id of await proposalIds()) {
    const proposal = await conn.db.getDigestProposal(id);
    if (proposal?.ruling !== null || proposal.shown_on === null) continue;
    const ruled = await decideDigest(conn.db, {
      number: id,
      verdict: "accept",
      reason: "fine",
      actor: "person:human",
      host,
      now: () => at,
    });
    if (!ruled.ok) throw new Error(ruled.refusal.message);
  }
}

/** A cited and ruled morning, so the scope has an output; returns the next key. */
async function citedMorning(): Promise<string> {
  await learn(conn, "cited", day(0));
  expect(await morning(day(1), seatRun())).toMatchObject({ result: "ok" });
  await rule(day(1));
  const newest = await newestOutput(conn.db, "digest", "digest", "global");
  return metaStepOpKey("digest", "global", newest?.event_id ?? null);
}

async function launchCount(): Promise<number> {
  const [row] = await conn.sql<{ n: number }[]>`
    select count(*)::int as n from ledger.operation
    where result_ref->'request'->>'launch' = 'true'`;
  return row?.n ?? 0;
}

async function watermark() {
  return (await readWatermark(conn.db, "digest", "digest", "global"))?.event_id;
}

const mismatch: TempEntry = {
  verb: "worker-start",
  exitCode: 1,
  stdout: JSON.stringify({
    ok: false,
    error: {
      code: "request_mismatch",
      message: "Mutation request req-1 was already used with different input.",
      data: { orchestrationRequestId: "req-1", originalCommand: [] },
    },
  }),
};

describeDb("a meta step op key ends with its output", () => {
  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    await clearDb(conn);
    home = mkdtempSync(join(tmpdir(), "pod-meta-rerun-"));
    writes = "cite";
    packets = [];
    launches = 0;
    await seedMeta(conn, undefined, morningPolicy);
    await activate(conn, "process", "meta", "global", "", metaProcess);
    await activate(conn, "crew", "default", "global", "", {
      seats: [
        { id: "digest-1", roles: ["digest"], runtime: "claude", model: "m-1" },
      ],
    });
  });
  afterAll(() => conn.close());

  test("A: two mornings whose FILE cites nothing, then a new learning: the next Seat's packet holds it", async () => {
    await learn(conn, "uncited", day(0));
    writes = "none";
    expect(await morning(day(1), seatRun())).toMatchObject({ result: "ok" });
    expect(await morning(day(2), seatRun())).toMatchObject({ result: "ok" });
    const fresh = await learn(conn, "fresh", day(2));
    writes = "cite";
    expect(await morning(day(3), seatRun())).toMatchObject({ result: "ok" });
    expect(packets).toHaveLength(3);
    expect(packets[2]).toContain(`learning ${fresh} [`);
  });

  test("E: a cited morning, an empty morning, then a new learning on each of two mornings: a Seat gets each, and the watermark moves", async () => {
    await learn(conn, "first", day(0));
    expect(await morning(day(1), seatRun())).toMatchObject({ result: "ok" });
    await rule(day(1));
    expect(await morning(day(2), null)).toMatchObject({ result: "ok" });
    const second = await learn(conn, "second", day(2));
    const before = await watermark();
    expect(await morning(day(3), seatRun())).toMatchObject({ result: "ok" });
    expect(packets.at(-1)).toContain(`learning ${second} [`);
    const moved = await watermark();
    expect(moved).toBeGreaterThan(before ?? 0);
    const third = await learn(conn, "third", day(3));
    expect(await morning(day(4), seatRun())).toMatchObject({ result: "ok" });
    expect(packets.at(-1)).toContain(`learning ${third} [`);
    expect(await watermark()).toBeGreaterThan(moved ?? 0);
  });

  test("B: a failed readback, a ruling, and a new learning: one morning is schema_invalid, the next is ok, no proposal twice", async () => {
    await learn(conn, "first", day(0));
    expect(
      await morning(day(1), seatRun(), {
        readback: () => Promise.resolve(false),
      }),
    ).toMatchObject({ result: "failed", detail: { code: "readback_failed" } });
    await rule(day(1));
    const second = await learn(conn, "second", day(1));
    expect(await morning(day(2), null)).toMatchObject({
      result: "failed",
      detail: { code: "schema_invalid" },
    });
    expect(await morning(day(3), seatRun())).toMatchObject({ result: "ok" });
    expect(packets.at(-1)).toContain(`learning ${second} [`);
    expect(await proposalIds()).toHaveLength(2);
  });

  test.each([
    ["is not YAML", "not-yaml", "file_unreadable"],
    ["fails the schema", "bad-schema", "schema_invalid"],
  ] as const)(
    "C: a FILE that %s fails one morning, and the next starts attempt 2 and is ok",
    async (_name, bad, code) => {
      await learn(conn, "first", day(0));
      writes = bad;
      expect(await morning(day(1), seatRun())).toMatchObject({
        result: "failed",
        detail: { code },
      });
      writes = "cite";
      expect(await morning(day(2), seatRun())).toMatchObject({ result: "ok" });
      expect((await conn.db.getOperation(seatOpKey(noneKey, 2)))?.status).toBe(
        "done",
      );
    },
  );

  test("a stopped slot: the rerun uses the same FILE, starts no Seat, and stores no second proposal", async () => {
    await learn(conn, "first", day(0));
    const first = await morning(day(1), seatRun(), {
      readback: () => Promise.resolve(false),
    });
    expect(first).toMatchObject({ result: "failed" });
    expect(await proposalIds()).toHaveLength(1);
    const rerun = await morning(day(1), null);
    expect(rerun).toMatchObject({ op_key: first?.op_key, result: "ok" });
    expect(await proposalIds()).toHaveLength(1);
    expect(await launchCount()).toBe(1);
  });

  test("M: a completed request whose replay is refused request_mismatch stays unknown with its request id and holds its slot", async () => {
    await learn(conn, "first", day(0));
    await morning(day(1), [unknownReply("worker-start", "req-1")]);
    for (const at of [day(2), day(3)]) {
      const record = await morning(at, [
        ok("request-show", { requestId: "req-1", state: "completed" }),
        mismatch,
      ]);
      expect(JSON.stringify(record?.detail)).toContain("request_mismatch");
      expect(await conn.db.getOperation(seatOpKey(noneKey, 1))).toMatchObject({
        status: "unknown",
        result_ref: { requestId: "req-1" },
      });
      expect(await hostFreeSlots(conn.db, host, 2)).toBe(1);
      expect(await launchCount()).toBe(1);
    }
  });

  test("the dry run prints the real run's key for a scope that has an output", async () => {
    await learn(conn, "first", day(0));
    await morning(day(1), seatRun());
    const dry = await dryRunMeta(
      conn.db,
      { host, now: day(2), slot: "morning" },
      metaTable(conn),
    );
    if (!("slots" in dry)) throw new Error("dry run refused");
    const planned = dry.slots[0]?.steps.find((each) => each.step === "digest");
    const real = await morning(day(2), null);
    expect(planned?.op_key).toBe(real?.op_key);
    expect(real?.op_key).not.toBe(noneKey);
  });

  test("an unknown launch, an empty morning, then a new learning: no second Seat", async () => {
    const key = await citedMorning();
    const first = await learn(conn, "first", day(1));
    expect(
      await morning(day(2), [unknownReply("worker-start", "req-1")]),
    ).toMatchObject({ op_key: key, result: "failed" });
    await conn.db.setLearningAdoption(first, "rejected", day(2));
    expect(await morning(day(3), null)).toMatchObject({
      op_key: key,
      result: "ok",
    });
    await learn(conn, "second", day(3));
    const record = await morning(day(4), [
      ok("request-show", { requestId: "req-1", state: "pending" }),
    ]);
    expect(record).toMatchObject({ op_key: key, result: "failed" });
    expect(await launchCount()).toBe(2);
  });

  test("an open Dispatch, an empty morning, then a new learning: no second Seat", async () => {
    const key = await citedMorning();
    const first = await learn(conn, "first", day(1));
    const controller = new AbortController();
    const opened = replay(conn, [
      ok("worker-start", started("ctx_open")),
      listed("ctx_open", "running"),
      {
        verb: "worker-stop",
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, error: { code: "busy" } }),
      },
    ]);
    await metaSeat({
      ...seatDeps(opened.orca, opened.log, day(2)),
      pause: () => {
        controller.abort();
        return Promise.resolve();
      },
    }).run({
      step: "digest",
      role: "digest",
      method: null,
      scope: "global",
      opKey: key,
      packet: `learning ${first} [lead/process] first`,
      signal: controller.signal,
    });
    opened.orca.assertDone();
    expect((await conn.db.getDispatch("ctx_open"))?.settlement).toBe("open");
    await conn.db.setLearningAdoption(first, "rejected", day(2));
    expect(await morning(day(3), null)).toMatchObject({
      op_key: key,
      result: "ok",
    });
    await learn(conn, "second", day(3));
    const record = await morning(day(4), [listed("ctx_open", "failed")]);
    expect(record).toMatchObject({ op_key: key, result: "failed" });
    expect(await launchCount()).toBe(2);
  });

  test("a FILE present at the timeout is not marked, and the next run uses it", async () => {
    const first = await learn(conn, "first", day(0));
    const controller = new AbortController();
    const timed = replay(conn, [
      ok("worker-start", started("ctx_slow")),
      listed("ctx_slow", "running"),
      ok("worker-stop", { dispatchId: "ctx_slow", state: "stopped" }),
    ]);
    const outcome = await metaSeat({
      ...seatDeps(timed.orca, timed.log, day(1)),
      pause: async () => {
        await seatWrites();
        controller.abort();
      },
    }).run({
      step: "digest",
      role: "digest",
      method: null,
      scope: "global",
      opKey: noneKey,
      packet: `learning ${first} [lead/process] first`,
      signal: controller.signal,
    });
    timed.orca.assertDone();
    expect(outcome.ok).toBe(false);
    expect(await morning(day(1), null)).toMatchObject({ result: "ok" });
    expect(await proposalIds()).toHaveLength(1);
    expect(await launchCount()).toBe(1);
  });
});
