import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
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
import type { Json } from "../../src/core/domain/json.ts";
import type { Event, NewEvent } from "../../src/core/domain/ledger.ts";
import { LogOutput, logJson, renderLog } from "../../src/cli/log-verbs.ts";
import { groupLog, logHeadings } from "../../src/core/operate/log.ts";
import { closeStepKey } from "../../src/core/run/close-record.ts";
import { envelope, storeRevision } from "./fixtures.ts";
import {
  clearDb,
  dbUrl,
  describeDb,
  openDb,
  podHome,
  resetDb,
  runCli,
} from "./helpers.ts";
import { hostValue } from "./seed.ts";

const zone = "America/Los_Angeles";

function tick(host: string, extra: Partial<Record<string, Json>> = {}): Json {
  return {
    host,
    tick_id: `tick:${host}`,
    actor: "person:human",
    schedule_revision: "rev",
    plan_event: null,
    overrides: [],
    triggers: [],
    steps: [
      { step: "read_plan", op_key: "k1", result: "ok", detail: null },
      {
        step: "observe",
        op_key: "k2",
        result: "failed",
        detail: { error: "boom" },
      },
      { step: "launch", op_key: "k3", result: "skipped", detail: null },
      { step: "attention", op_key: "k4", result: "not_built", detail: null },
    ],
    launch: [],
    refuse: [{ key: "S-3", reason: "quota" }],
    ...extra,
  };
}

function row(
  type: NewEvent["type"],
  ts: string,
  payload: Json,
  extra: Partial<NewEvent> = {},
): NewEvent {
  return {
    type,
    ts: new Date(ts),
    host: "local",
    run_id: null,
    task_id: null,
    dispatch_id: null,
    op_key: null,
    payload,
    source: { kind: "command", verb: "test" },
    ...extra,
  };
}

const day = [
  row(
    "start",
    "2026-11-15T07:59:59.000Z",
    { seat: "early", role: "lead" },
    {
      run_id: "run-1",
    },
  ),
  row(
    "start",
    "2026-11-15T08:00:00.000Z",
    { seat: "lead", role: "lead" },
    {
      run_id: "run-2",
    },
  ),
  row(
    "close",
    "2026-11-15T09:00:00.000Z",
    { story: "S-2" },
    {
      run_id: "run-2",
    },
  ),
  row("decision", "2026-11-15T10:00:00.000Z", {
    decision_id: "dec_1",
    outcome: "answered",
    reason: "answered",
  }),
  row("plan", "2026-11-15T10:30:00.000Z", { kind: "published", host: "local" }),
  row("plan", "2026-11-15T10:40:00.000Z", {
    kind: "hold",
    host: "local",
    key: "S-9",
    reason: "waits",
  }),
  row("escalate", "2026-11-15T11:00:00.000Z", {
    story: "S-2",
    kind: "p0",
    text: "a defect\nafter merge",
  }),
  row(
    "hold",
    "2026-11-15T12:00:00.000Z",
    { reason: "launch_unknown" },
    {
      run_id: "run-2",
    },
  ),
  row("tick", "2026-11-15T13:00:00.000Z", tick("local")),
  row("tick", "2026-11-15T13:05:00.000Z", tick("other")),
  row("delivery", "2026-11-15T14:00:00.000Z", { kind: "report" }),
  row("ignored", "2026-11-15T15:00:00.000Z", { reason: "close_report_sender" }),
  row("unknown_launch", "2026-11-15T16:00:00.000Z", { seat: "ghost" }),
  row("cancel", "2026-11-15T17:00:00.000Z", "not an object"),
  row("tick", "2026-11-15T18:00:00.000Z", { host: "local", steps: "bad" }),
  row("hold", "2026-11-16T07:59:59.000Z", { reason: "last instant" }),
  row("hold", "2026-11-16T08:00:00.000Z", { reason: "next day" }),
];

const expectedText = `log for 2026-11-15 (America/Los_Angeles), host local
## Launched
- 2026-11-15T08:00:00.000Z #N start run run-2 seat=lead role=lead
## Closed
- 2026-11-15T09:00:00.000Z #N close run run-2 story=S-2
## Groomed
none
## Decided
- 2026-11-15T10:00:00.000Z #N decision outcome=answered reason=answered decision_id=dec_1
- 2026-11-15T10:30:00.000Z #N plan kind=published
## Needs a person
- 2026-11-15T11:00:00.000Z #N escalate story=S-2 kind=p0 text=a defect after merge
## Held
- 2026-11-15T10:40:00.000Z #N plan kind=hold key=S-9 reason=waits
- 2026-11-15T12:00:00.000Z #N hold run run-2 reason=launch_unknown
- 2026-11-16T07:59:59.000Z #N hold reason=last instant
## Skipped
- 2026-11-15T13:00:00.000Z #N tick step launch skipped
- 2026-11-15T13:00:00.000Z #N tick refuse {"key":"S-3","reason":"quota"}
- 2026-11-15T15:00:00.000Z #N ignored reason=close_report_sender
## Errors
- 2026-11-15T13:00:00.000Z #N tick step observe failed {"error":"boom"}
- 2026-11-15T16:00:00.000Z #N unknown_launch seat=ghost
- 2026-11-15T17:00:00.000Z #N cancel payload unreadable
- 2026-11-15T18:00:00.000Z #N tick payload unreadable`;

describe("groupLog", () => {
  const events: Event[] = day.map((each, index) => ({
    ...each,
    id: index + 1,
  }));

  test("prints the eight headings in order, each line naming its event", () => {
    const groups = groupLog(events, "local");
    expect(groups.map((group) => group.heading)).toEqual([...logHeadings]);
    expect(logHeadings).toEqual([
      "Launched",
      "Closed",
      "Groomed",
      "Decided",
      "Needs a person",
      "Held",
      "Skipped",
      "Errors",
    ]);
    const closed = groups.find((group) => group.heading === "Closed");
    expect(closed?.lines).toEqual([
      {
        event_id: 3,
        type: "close",
        ts: new Date("2026-11-15T09:00:00.000Z"),
        run_id: "run-2",
        text: "close run run-2 story=S-2",
      },
    ]);
    expect(groups.find((group) => group.heading === "Groomed")?.lines).toEqual(
      [],
    );
  });

  test("a payload host decides the host, else the event's host column", () => {
    const other = groupLog(events, "other").flatMap((group) => group.lines);
    expect(other.map((line) => line.event_id)).toEqual([10, 10, 10]);
  });

  test("a meta tick lists its failed and timed out steps under Errors", () => {
    const meta: Event = {
      ...events[8]!,
      payload: {
        agenda: "meta",
        host: "local",
        tick_id: "tick:meta",
        actor: "person:human",
        schedule_revision: "rev",
        slot: "morning",
        steps: [
          { step: "retro", op_key: "m1", result: "failed", detail: null },
          { step: "digest", op_key: "m2", result: "timed_out", detail: null },
          { step: "digest", op_key: "m3", result: "ok", detail: null },
        ],
      },
    };
    const groups = groupLog([meta], "local");
    expect(
      groups.flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual([
      "Errors: tick step retro failed",
      "Errors: tick step digest timed_out",
    ]);
  });

  test("a meta tick step that names its scope prints it", () => {
    const meta: Event = {
      ...events[8]!,
      payload: {
        agenda: "meta",
        host: "local",
        tick_id: "tick:meta",
        actor: "person:human",
        schedule_revision: "rev",
        slot: "morning",
        steps: [
          {
            step: "digest",
            scope: "project:pod",
            op_key: "m1",
            result: "failed",
            detail: { code: "seat_failed" },
          },
        ],
      },
    };
    expect(
      groupLog([meta], "local").flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual([
      'Errors: tick step digest project:pod failed {"code":"seat_failed"}',
    ]);
  });

  test("a host attention drain is a Held line with no Run phrase", () => {
    const drain: Event = {
      ...events[0]!,
      ...row("drain", "2026-11-15T12:00:00.000Z", {
        ended: false,
        op_key: "drain:host",
        scope: "host",
        host: "local",
        cause: "pause_at",
      }),
      id: 99,
    };
    const groups = groupLog([drain], "local");
    expect(
      groups.flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual(["Held: drain"]);
  });

  test("a groom proposal is a Groomed line naming its story and reason", () => {
    const groomed: Event = {
      ...events[0]!,
      ...row("groom_proved", "2026-11-15T12:00:00.000Z", {
        story: "S-4",
        provider: "linear",
        points: 3,
        reason: "one design choice",
      }),
      id: 98,
    };
    const groups = groupLog([groomed], "local");
    expect(
      groups.flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual(["Groomed: groom_proved story=S-4 reason=one design choice"]);
  });

  test("a long text is cut to 160 characters", () => {
    const [line] = groupLog(
      [{ ...events[6]!, payload: { text: "x".repeat(400) } }],
      "local",
    ).flatMap((group) => group.lines);
    expect(line?.text).toHaveLength(160);
  });

  test("a gate receipt is a Decided line with its gate, outcome, and receipt id; an adapter receipt is quiet", () => {
    const receipt = (id: number, payload: Json): Event => ({
      ...events[0]!,
      ...row("receipt", "2026-11-15T12:00:00.000Z", payload, {
        run_id: "run-1",
      }),
      id,
    });
    const groups = groupLog(
      [
        receipt(41, {
          receipt_id: 7,
          gate: "pr",
          outcome: "PASS",
          candidate_sha: "abc123",
        }),
        receipt(42, {
          receipt_id: 8,
          gate: "hqa",
          outcome: "FAIL",
          comment_id: "c-1",
          actor: "person:human",
        }),
        receipt(43, { verb: "tracker.comment", endedAt: "x", ok: true }),
      ],
      "local",
    );
    expect(
      groups.flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual([
      "Decided: receipt run run-1 gate=pr outcome=PASS receipt_id=7",
      "Decided: receipt run run-1 gate=hqa outcome=FAIL receipt_id=8",
    ]);
  });

  test("a reply is a Decided line that leaves out the answer text", () => {
    const groups = groupLog(
      [
        {
          ...events[0]!,
          ...row(
            "reply",
            "2026-11-15T12:00:00.000Z",
            {
              question_id: "msg_q",
              transport: "reply",
              content_hash: "abc",
              body: "the answer text",
              body_truncated: false,
              sent_message_id: null,
              answered_elsewhere: false,
            },
            { run_id: "run-1" },
          ),
          id: 44,
        },
      ],
      "local",
    );
    expect(
      groups.flatMap((group) =>
        group.lines.map((line) => `${group.heading}: ${line.text}`),
      ),
    ).toEqual(["Decided: reply run run-1"]);
  });

  const outboxRetry = (key: string): Event => ({
    ...row(
      "outbox_retry",
      "2026-11-15T12:00:00.000Z",
      {
        outbox_id: 285,
        story: "TPC-1855",
        key,
        tries: 5,
        reason: "readback_failed",
        actor: "seat:TPC-1882/coordinator",
      },
      { run_id: "run_28129de89d2d", op_key: key },
    ),
    id: 99,
  });
  const retrySuffix = "outbox_id=285 actor=seat:TPC-1882/coordinator";

  test("an outbox retry on a close key keeps outbox_id and actor whole at the end of its 160-character line", () => {
    const key = closeStepKey("run_28129de89d2d", "comment");
    const described = `outbox_retry run run_28129de89d2d story=TPC-1855 key=${key} reason=readback_failed`;
    const expected = `${described.slice(0, 160 - retrySuffix.length - 1)} ${retrySuffix}`;
    const groups = groupLog([outboxRetry(key)], "local");
    const [line] = groups.flatMap((group) => group.lines);
    expect(
      groups.flatMap((group) =>
        group.lines.map((entry) => `${group.heading}: ${entry.text}`),
      ),
    ).toEqual([`Decided: ${expected}`]);
    expect(line?.text).toHaveLength(160);
    const rendered = renderLog(
      LogOutput.parse({
        ...logJson({
          host: "local",
          day: "2026-11-15",
          time_zone: zone,
          since: new Date("2026-11-15T08:00:00.000Z"),
          until: new Date("2026-11-16T08:00:00.000Z"),
          headings: groups,
        }),
      }),
    );
    expect(rendered).toContain(`#99 ${expected}`);
    expect(rendered).toContain(retrySuffix);
  });

  test("an outbox retry with a short key prints its whole description and the suffix uncut", () => {
    const [line] = groupLog([outboxRetry("verdict-1")], "local").flatMap(
      (group) => group.lines,
    );
    expect(line?.text).toBe(
      `outbox_retry run run_28129de89d2d story=TPC-1855 key=verdict-1 reason=readback_failed ${retrySuffix}`,
    );
  });
});

describeDb("pod log", () => {
  let conn: Connection;
  const out = mkdtempSync(join(tmpdir(), "pod-log-"));

  async function activeHost(timezone: string): Promise<void> {
    const revision = await storeRevision(conn.db, {
      ...envelope("host", "local", { ...(hostValue(2) as object), timezone }),
      scope: "host",
      scope_ref: "local",
    });
    const activated = await conn.db.activate({
      scope: "host",
      scope_ref: "local",
      kind: "host",
      name: "local",
      expected: null,
      revision_id: revision.id,
      bundle_id: null,
      activated_by: "operator",
      activated_at: new Date("2026-11-01T00:00:00.000Z"),
    });
    if (!activated.ok) throw new Error("host not activated");
  }

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  beforeEach(async () => {
    await clearDb(conn);
    for (const each of day) await conn.db.appendEvent(each);
  });
  afterAll(() => conn.close());

  test("renders one local day of the ledger under the eight headings", async () => {
    await activeHost(zone);
    const result = runCli(["log", "--date", "2026-11-15", "--json"]);
    expect(result.status).toBe(0);
    expect(result.json.result).toMatchObject({
      host: "local",
      day: "2026-11-15",
      time_zone: zone,
      since: "2026-11-15T08:00:00.000Z",
      until: "2026-11-16T08:00:00.000Z",
    });
    const text = spawnSync(
      "node_modules/.bin/tsx",
      ["src/cli/index.ts", "log", "--date", "2026-11-15"],
      {
        encoding: "utf8",
        env: { ...process.env, POD_DB_URL: dbUrl(), POD_HOME: podHome },
      },
    );
    expect(text.stdout.trim().replaceAll(/#\d+/g, "#N")).toBe(expectedText);
  });

  test("the day before reads the event one second before local midnight", async () => {
    await activeHost(zone);
    const result = runCli(["log", "--date", "2026-11-14", "--json"]);
    const headings = result.json.result?.["headings"] as {
      heading: string;
      lines: { text: string }[];
    }[];
    expect(
      headings.flatMap((group) => group.lines.map((line) => line.text)),
    ).toEqual(["start run run-1 seat=early role=lead"]);
  });

  test("--host reads another host's events", async () => {
    await activeHost(zone);
    const result = runCli([
      "log",
      "--date",
      "2026-11-15",
      "--host",
      "other",
      "--json",
    ]);
    const headings = result.json.result?.["headings"] as {
      lines: { text: string }[];
    }[];
    expect(headings.flatMap((group) => group.lines).length).toBe(3);
  });

  test("a malformed or impossible --date is usage", () => {
    for (const date of ["2026-02-30", "2026-13-40", "yesterday"]) {
      const result = runCli(["log", "--date", date, "--json"]);
      expect(result.status, date).toBe(2);
      expect(result.json.error?.message).toBe("usage: log");
    }
  });

  test("a host timezone that is not a time zone reads UTC and says so", async () => {
    await activeHost("Mars/Base");
    const result = runCli(["log", "--date", "2026-11-15", "--json"]);
    expect(result.json.result).toMatchObject({
      time_zone: "UTC",
      since: "2026-11-15T00:00:00.000Z",
      nextSteps: [
        "the host Revision's timezone Mars/Base is not a time zone; log days read UTC",
      ],
    });
  });

  test("--html writes one table per heading", async () => {
    await activeHost(zone);
    const file = join(out, "log.html");
    expect(
      runCli(["log", "--date", "2026-11-15", "--html", file, "--json"]).status,
    ).toBe(0);
    const html = readFileSync(file, "utf8");
    for (const slug of [
      "launched",
      "closed",
      "groomed",
      "decided",
      "needs-a-person",
      "held",
      "skipped",
      "errors",
    ])
      expect(html).toContain(`<table id="log-${slug}">`);
    expect(html).toMatch(
      /<table id="log-groomed">[\s\S]*?none[\s\S]*?<\/table>/,
    );
  });
});
