import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import { applyConfig, type ApplyInput } from "../../src/core/config/apply.ts";
import type { RevisionEnvelope } from "../../src/core/domain/config.ts";
import type { Json } from "../../src/core/domain/json.ts";
import { envelope } from "./fixtures.ts";
import { clearDb, describeDb, openDb, resetDb } from "./helpers.ts";

const at = new Date("2026-11-28T00:00:00.000Z");

function host(id: string, projects: string[], slots: number): RevisionEnvelope {
  return {
    ...envelope("host", id, {
      driver: "driver-a",
      hostnames: [id],
      manager: false,
      timezone: "America/New_York",
      slots: { default: slots, max: slots },
      reserved: {},
      projects,
    }),
    scope: "host",
    scope_ref: id,
  };
}

function crew(hosts: (string | undefined)[]): RevisionEnvelope {
  return envelope("crew", "default", {
    seats: hosts.map((seatHost, i) => ({
      id: `seat-${i}`,
      roles: ["developer"],
      runtime: "runtime-a",
      ...(seatHost === undefined ? {} : { host: seatHost }),
    })),
  } as Json);
}

function schedule(hostId: string): RevisionEnvelope {
  return {
    ...envelope("schedule", "default", { tick_minutes: 5, hold_minutes: 30 }),
    scope: "host",
    scope_ref: hostId,
  };
}

function activating(
  e: RevisionEnvelope,
  localHost?: string | null,
): ApplyInput {
  return {
    envelope: e,
    actor: "operator",
    reason: "",
    now: at,
    activate: { expected: null, opKey: null, host: "host-a" },
    ...(localHost === undefined ? {} : { localHost }),
  };
}

const steps = [
  "name host host-a in the Revision",
  "or set db.kind url in the host profile, for a database that serves several hosts",
];

describeDb("a local database serves one host", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());
  beforeEach(() => clearDb(conn));

  async function counts(): Promise<Record<string, number>> {
    const tables = [
      "config.revision",
      "config.activation",
      "ledger.operation",
      "ledger.event",
    ];
    const found: Record<string, number> = {};
    for (const table of tables) {
      const [row] = await conn.sql.unsafe<{ n: number }[]>(
        `select count(*)::int as n from ${table}`,
      );
      found[table] = row?.n ?? -1;
    }
    return found;
  }

  async function refused(input: ApplyInput, message: string): Promise<void> {
    const before = await counts();
    expect(await applyConfig(conn.db, input)).toEqual({
      kind: "process_invalid",
      refusal: { code: "wrong_host", message, nextSteps: steps },
    });
    expect(await counts()).toEqual(before);
  }

  async function activates(input: ApplyInput): Promise<void> {
    const outcome = await applyConfig(conn.db, input);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") expect(outcome.result.activation).not.toBeNull();
  }

  test("under local, activating another host's host Revision refuses wrong_host and writes nothing", async () => {
    await refused(
      activating(host("host-b", ["proj-1"], 2), "host-a"),
      "host.host-b names host host-b, and a local database serves only host host-a",
    );
  });

  test("under local, an empty host Revision for another host is refused", async () => {
    await refused(
      activating(host("host-b", [], 0), "host-a"),
      "host.host-b names host host-b, and a local database serves only host host-a",
    );
  });

  test("under local, a crew Revision with a Seat on another host is refused naming the Seat path", async () => {
    await refused(
      activating(crew([undefined, "host-a", "host-b"]), "host-a"),
      "crew.default names host host-b at seats.2.host, and a local database serves only host host-a",
    );
  });

  test("under local, a schedule Revision at another host's scope is refused", async () => {
    await refused(
      activating(schedule("host-b"), "host-a"),
      "schedule.default names host host-b, and a local database serves only host host-a",
    );
  });

  test("under local, an agent's activation request for another host is refused", async () => {
    await refused(
      {
        ...activating(host("host-b", [], 0), "host-a"),
        activate: null,
        request: { host: "host-a" },
      },
      "host.host-b names host host-b, and a local database serves only host host-a",
    );
  });

  test("under local, this host's Revisions and a crew Revision with no Seat host activate", async () => {
    await activates(activating(host("host-a", ["*"], 2), "host-a"));
    await activates(activating(schedule("host-a"), "host-a"));
    await activates(activating(crew([undefined, "host-a"]), "host-a"));
  });

  test("under local, storing another host's Revision without activating it is not refused", async () => {
    const before = await counts();
    const outcome = await applyConfig(conn.db, {
      ...activating(host("host-b", [], 0), "host-a"),
      activate: null,
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") expect(outcome.result.activation).toBeNull();
    expect(await counts()).toEqual({
      ...before,
      "config.revision": (before["config.revision"] ?? 0) + 1,
    });
  });

  test("under url, three host Revisions, one seating every project and two with no projects and 0 slots, all activate, and a crew Revision with Seats on all three activates", async () => {
    await activates(activating(host("host-a", ["*"], 2)));
    await activates(activating(host("host-b", [], 0)));
    await activates(activating(host("host-c", [], 0)));
    await activates(activating(crew(["host-a", "host-b", "host-c"])));
    await activates(activating(schedule("host-b"), null));
  });
});
