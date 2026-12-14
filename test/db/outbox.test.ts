import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import type { OutboxPayload } from "../../src/core/domain/ledger.ts";
import { receiptLog } from "../../src/core/ledger/receipts.ts";
import { StaleGeneration } from "../../src/core/check/fence.ts";
import {
  OUTBOX_MAX_TRIES,
  commentPayload,
  drainOutbox,
} from "../../src/core/tracker/outbox.ts";
import { fakeTracker, trackerStory, type FakeTracker } from "./fake-tracker.ts";
import { describeDb, openDb, resetDb, runCli } from "./helpers.ts";
import { freshRun } from "./run-fixture.ts";

const story = { provider: "linear", external_id: "S-1" };

describeDb("tracker outbox drain", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    expect(runCli(["db", "migrate"]).status).toBe(0);
    conn = openDb();
  });
  afterAll(() => conn.close());
  beforeEach(() => freshRun(conn));

  async function enqueue(payload: OutboxPayload) {
    const key = `verdict-${Math.random().toString(36).slice(2)}`;
    await conn.db.insertOperation({
      op_key: key,
      intent: "verdict",
      owner_generation: 1,
      at: new Date(),
    });
    const row = await conn.db.enqueueOutbox({
      op_key: key,
      target: "tracker",
      payload,
    });
    return row.id;
  }

  const enqueueComment = (body: string) => enqueue(commentPayload(story, body));

  function drain(
    fake: FakeTracker,
    over: { run_id?: string; generation?: number } = {},
  ) {
    return drainOutbox(conn.db, fake, receiptLog(conn.db, "local"), {
      run_id: "run_1",
      generation: 1,
      host: "local",
      now: () => new Date(),
      ...over,
    });
  }

  async function row(id: number) {
    const [found] = await conn.sql<
      { tries: number; last_error: string | null; acked: boolean }[]
    >`select tries, last_error, acked_at is not null as acked from ledger.outbox where id = ${id}`;
    return found;
  }

  test("a dropped reply then a readback acks once, and a second drain posts nothing", async () => {
    const id = await enqueueComment("verdict PASS");
    const fake = fakeTracker();
    fake.dropPost = true;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback", "postComment", "readback"]);
    expect(await row(id)).toEqual({ tries: 0, last_error: null, acked: true });
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [], failed: [] });
    expect(fake.calls).toEqual([]);
    expect(fake.comments).toHaveLength(1);
  });

  test("a post that succeeds but does not show records readback_missing, and the next drain acks without a second post", async () => {
    const id = await enqueueComment("verdict FAIL");
    const fake = fakeTracker();
    fake.postLands = false;
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "readback_missing" }],
    });
    expect(await row(id)).toEqual({
      tries: 1,
      last_error: "readback_missing",
      acked: false,
    });
    fake.comments.push({
      ref: { ...story, comment_id: "late" },
      authorId: "bot",
      body: "verdict FAIL",
      editedAt: null,
    });
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback"]);
  });

  test("a comment already present is acked with no post", async () => {
    const id = await enqueueComment("already here");
    const fake = fakeTracker();
    fake.comments.push({
      ref: { ...story, comment_id: "c-0" },
      authorId: "human",
      body: "already here",
      editedAt: null,
    });
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback"]);
  });

  test("a failed first readback fails the row with no post", async () => {
    const id = await enqueueComment("not yet");
    const fake = fakeTracker();
    fake.failReadbacks = [1];
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "readback_failed" }],
    });
    expect(fake.calls).toEqual(["readback"]);
  });

  test("a failed second readback fails the row after one post", async () => {
    const id = await enqueueComment("posted blind");
    const fake = fakeTracker();
    fake.failReadbacks = [2];
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "readback_failed" }],
    });
    expect(fake.calls).toEqual(["readback", "postComment", "readback"]);
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback"]);
  });

  test("a hash that is not sha256 of the body is payload_invalid with no port call", async () => {
    const id = await enqueue({
      kind: "comment",
      story,
      body: "x",
      hash: "0".repeat(64),
    });
    const fake = fakeTracker();
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "payload_invalid" }],
    });
    expect(fake.calls).toEqual([]);
  });

  test("a status row against a Canceled Story is acked canceled_by_human with no mutation, and cancels the Run once", async () => {
    const id = await enqueue({ kind: "status", story, status: "Doing" });
    const fake = fakeTracker(
      trackerStory({ status: "Canceled", statusType: "canceled" }),
    );
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["setStatus"]);
    const [acked] = await conn.sql<
      { readback: { error: string } }[]
    >`select readback from ledger.outbox where id = ${id}`;
    expect(acked?.readback.error).toBe("canceled_by_human");
    expect(
      await conn.sql`select payload from ledger.event where type = 'cancel'`,
    ).toEqual([
      { payload: { reason: "tracker_canceled", status: "Canceled" } },
    ]);
    expect((await conn.db.getRun("run_1"))?.state).toBe("hold");
    await enqueue({ kind: "status", story, status: "Doing" });
    await drain(fake);
    expect(
      await conn.sql`select 1 from ledger.event where type = 'cancel'`,
    ).toHaveLength(1);
  });

  test("a status row for the checked Run against a Canceled Story with a stale generation throws StaleGeneration and leaves the row pending", async () => {
    const id = await enqueue({ kind: "status", story, status: "Doing" });
    const fake = fakeTracker(
      trackerStory({ status: "Canceled", statusType: "canceled" }),
    );
    await expect(drain(fake, { generation: 2 })).rejects.toBeInstanceOf(
      StaleGeneration,
    );
    expect(
      await conn.sql`select 1 from ledger.event where type = 'cancel'`,
    ).toHaveLength(0);
    expect(await row(id)).toEqual({ tries: 0, last_error: null, acked: false });
  });

  test("a status row for another Run against a Canceled Story is acked canceled_by_human and does not cancel that Run", async () => {
    const id = await enqueue({ kind: "status", story, status: "Doing" });
    const fake = fakeTracker(
      trackerStory({ status: "Canceled", statusType: "canceled" }),
    );
    expect(await drain(fake, { run_id: "run_2" })).toEqual({
      acked: [id],
      failed: [],
    });
    const [acked] = await conn.sql<
      { readback: { error: string } }[]
    >`select readback from ledger.outbox where id = ${id}`;
    expect(acked?.readback.error).toBe("canceled_by_human");
    expect(
      await conn.sql`select 1 from ledger.event where type = 'cancel'`,
    ).toHaveLength(0);
    expect((await conn.db.getRun("run_1"))?.state).toBe("active");
  });

  test("a status row whose Story read fails is failed with the read error and no mutation", async () => {
    const id = await enqueue({ kind: "status", story, status: "Doing" });
    const fake = fakeTracker();
    fake.failRead = true;
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "timeout" }],
    });
    expect(fake.calls).toEqual(["setStatus"]);
  });

  test("a status row against an open Story sets the status and acks", async () => {
    const id = await enqueue({ kind: "status", story, status: "Doing" });
    const fake = fakeTracker();
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["setStatus", "setStatus:mutation"]);
    expect(fake.story.status).toBe("Doing");
  });
  test("a row whose post fails five passes running is parked and not offered on the sixth", async () => {
    const id = await enqueueComment("never lands");
    const fake = fakeTracker();
    fake.dropPost = true;
    fake.postLands = false;
    for (let pass = 1; pass <= OUTBOX_MAX_TRIES; pass += 1)
      expect(await drain(fake)).toEqual({
        acked: [],
        failed: [{ id, error: "dropped" }],
      });
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [], failed: [] });
    expect(fake.calls).toEqual([]);
    expect(await conn.db.listOutboxParked()).toMatchObject([
      { id, tries: OUTBOX_MAX_TRIES, last_error: "dropped", acked_at: null },
    ]);
  });

  test("a payload_invalid row is parked after one pass", async () => {
    const id = await enqueue({
      kind: "comment",
      story,
      body: "x",
      hash: "0".repeat(64),
    });
    const fake = fakeTracker();
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "payload_invalid" }],
    });
    expect(await row(id)).toEqual({
      tries: OUTBOX_MAX_TRIES,
      last_error: "payload_invalid",
      acked: false,
    });
    expect((await conn.db.listOutboxParked()).map((row) => row.id)).toEqual([
      id,
    ]);
    expect(await drain(fake)).toEqual({ acked: [], failed: [] });
    expect(fake.calls).toEqual([]);
  });

  test("a row that fails four times and then acks is acked and never parked", async () => {
    const id = await enqueueComment("lands late");
    const fake = fakeTracker();
    fake.dropPost = true;
    fake.postLands = false;
    for (let pass = 1; pass < OUTBOX_MAX_TRIES; pass += 1)
      expect(await drain(fake)).toEqual({
        acked: [],
        failed: [{ id, error: "dropped" }],
      });
    fake.dropPost = false;
    fake.postLands = true;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(await row(id)).toEqual({
      tries: OUTBOX_MAX_TRIES - 1,
      last_error: null,
      acked: true,
    });
    expect(await conn.db.listOutboxParked()).toEqual([]);
  });

  async function park(id: number, error = "readback_failed") {
    for (let pass = 1; pass <= OUTBOX_MAX_TRIES; pass += 1)
      await conn.db.failOutbox(id, error);
    expect(await row(id)).toEqual({
      tries: OUTBOX_MAX_TRIES,
      last_error: error,
      acked: false,
    });
  }

  const retry = (...args: string[]) =>
    runCli(["outbox", "retry", ...args], { POD_SEAT: "developer" });

  async function retryEvents() {
    return conn.sql<
      { run_id: string | null; op_key: string; payload: unknown }[]
    >`select run_id, op_key, payload from ledger.event where type = 'outbox_retry' order by id`;
  }

  async function snapshot(id: number) {
    const [found] = await conn.sql<
      {
        tries: number;
        last_error: string | null;
        acked_at: Date | null;
        payload: unknown;
        op_key: string;
      }[]
    >`select tries, last_error, acked_at, payload, op_key from ledger.outbox where id = ${id}`;
    return found;
  }

  test("a parked comment row reset by outbox retry keeps its error and payload, records who reset it, and posts once on the next drain", async () => {
    const id = await enqueueComment("parked on a rate limit");
    const fake = fakeTracker();
    fake.failReadbacks = [1, 2, 3, 4, 5];
    for (let pass = 1; pass <= OUTBOX_MAX_TRIES; pass += 1)
      expect(await drain(fake)).toEqual({
        acked: [],
        failed: [{ id, error: "readback_failed" }],
      });
    const before = await snapshot(id);
    const reset = retry(String(id));
    expect(reset.status).toBe(0);
    expect(reset.json.result).toMatchObject({
      outbox_id: id,
      op_key: before?.op_key,
      story: "story:S-1",
      run_id: "run_1",
      tries: OUTBOX_MAX_TRIES,
      last_error: "readback_failed",
    });
    expect(await snapshot(id)).toEqual({ ...before, tries: 0 });
    expect(await retryEvents()).toEqual([
      {
        run_id: "run_1",
        op_key: before?.op_key,
        payload: {
          outbox_id: id,
          story: "story:S-1",
          key: before?.op_key,
          tries: OUTBOX_MAX_TRIES,
          reason: "readback_failed",
          actor: "seat:developer",
        },
      },
    ]);
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback", "postComment", "readback"]);
    expect(fake.comments.map((comment) => comment.body)).toEqual([
      "parked on a rate limit",
    ]);
  });

  test("a reset comment row whose comment is already on the ticket is acked with no second post", async () => {
    const id = await enqueueComment("landed before the limit");
    const fake = fakeTracker();
    fake.failReadbacks = [2, 3, 4, 5, 6];
    expect(await drain(fake)).toEqual({
      acked: [],
      failed: [{ id, error: "readback_failed" }],
    });
    for (let pass = 2; pass <= OUTBOX_MAX_TRIES; pass += 1)
      expect(await drain(fake)).toEqual({
        acked: [],
        failed: [{ id, error: "readback_failed" }],
      });
    expect(fake.comments).toHaveLength(1);
    expect(retry(String(id)).status).toBe(0);
    fake.calls.length = 0;
    expect(await drain(fake)).toEqual({ acked: [id], failed: [] });
    expect(fake.calls).toEqual(["readback"]);
    expect(fake.comments).toHaveLength(1);
  });

  test.each([
    {
      name: "a missing row",
      setup: async () => 999_999,
      code: "outbox_not_found",
      message: (id: number) => `tracker outbox row ${id} does not exist`,
    },
    {
      name: "an acked row",
      setup: async () => {
        const id = await enqueueComment("acked");
        await park(id);
        await conn.db.ackOutbox(id, null);
        return id;
      },
      code: "outbox_not_parked",
      message: (id: number) =>
        new RegExp(
          `^tracker outbox row ${id} is acked at .+; there is nothing to retry$`,
        ),
    },
    {
      name: "a row that is not parked",
      setup: async () => {
        const id = await enqueueComment("two tries");
        await conn.db.failOutbox(id, "timeout");
        await conn.db.failOutbox(id, "timeout");
        return id;
      },
      code: "outbox_not_parked",
      message: (id: number) =>
        `tracker outbox row ${id} is not parked: 2 of ${OUTBOX_MAX_TRIES} tries, last error timeout; the next drain retries it`,
    },
    {
      name: "a payload_invalid row",
      setup: async () => {
        const id = await enqueueComment("bad payload");
        await conn.db.failOutbox(id, "payload_invalid", { park: true });
        return id;
      },
      code: "outbox_not_parked",
      message: (id: number) =>
        `tracker outbox row ${id} is parked on payload_invalid; a retry cannot fix its payload`,
    },
  ])(
    "outbox retry refuses $name and writes nothing",
    async ({ setup, code, message }) => {
      const id = await setup();
      const before = await snapshot(id);
      const result = retry(String(id));
      expect(result.status).toBe(3);
      expect(result.json.error?.code).toBe(code);
      const expected = message(id);
      if (typeof expected === "string")
        expect(result.json.error?.message).toBe(expected);
      else expect(result.json.error?.message).toMatch(expected);
      expect(await snapshot(id)).toEqual(before);
      expect(await retryEvents()).toEqual([]);
    },
  );

  test("outbox retry with no id or a non-numeric id is usage", () => {
    expect(retry().status).toBe(2);
    expect(retry("abc").status).toBe(2);
    expect(retry("0").status).toBe(2);
  });
});
