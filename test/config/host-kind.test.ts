import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { parse, stringify } from "yaml";
import type { Connection } from "../../src/adapters/postgres/connection.ts";
import {
  hostsNamed,
  otherHostRefusal,
  validateHost,
} from "../../src/core/config/host.ts";
import { hostCapacity } from "../../src/core/plan/capacity.ts";
import { envelope, storeRevision } from "../db/fixtures.ts";
import { clearDb, describeDb, openDb, resetDb, runCli } from "../db/helpers.ts";

const examplePath = "specs/host/host.example.yaml";
const example = parse(readFileSync(examplePath, "utf8")) as {
  kind: string;
  name: string;
  scope: string;
  scope_ref: string;
  value: unknown;
};
const dir = mkdtempSync(join(tmpdir(), "pod-host-"));
const seat = { POD_SEAT: "developer" };
const neither = { POD_SEAT: "", POD_HOME: mkdtempSync(join(tmpdir(), "pod-")) };

function hostValue(overrides: Record<string, unknown> = {}) {
  return {
    driver: "hat-a",
    hostnames: ["box-a"],
    manager: false,
    timezone: "America/New_York",
    slots: { default: 2, max: 3 },
    reserved: {},
    projects: [],
    ...overrides,
  };
}

function hostFile(
  name: string,
  value: Record<string, unknown>,
  scopeRef = name,
): string {
  const path = join(dir, `${name}-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(
    path,
    stringify({
      kind: "host",
      name,
      schema_version: 1,
      scope: "host",
      scope_ref: scopeRef,
      value,
    }),
  );
  return path;
}

function refusedAt(value: unknown) {
  const refusal = validateHost(value);
  return refusal === null ? null : [refusal.code, refusal.nextSteps[0]];
}

test("the example host file is a host Revision that passes the host schema", () => {
  expect(example.kind).toBe("host");
  expect(example.scope).toBe("host");
  expect(example.scope_ref).toBe(example.name);
  expect(validateHost(example.value)).toBeNull();
});

test("a transcripts template without {session_id} is schema_invalid naming the harness", () => {
  expect(
    refusedAt(hostValue({ transcripts: { "harness-a": "/logs/all.jsonl" } })),
  ).toEqual(["schema_invalid", "transcripts.harness-a"]);
  expect(
    validateHost(
      hostValue({ transcripts: { "harness-a": "/logs/{session_id}.jsonl" } }),
    ),
  ).toBeNull();
});

test("slots.default above slots.max is schema_invalid naming slots.default", () => {
  expect(refusedAt(hostValue({ slots: { default: 4, max: 3 } }))).toEqual([
    "schema_invalid",
    "slots.default",
  ]);
});

test("a reserved total above slots.max is schema_invalid naming reserved", () => {
  expect(
    refusedAt(hostValue({ reserved: { p1: 2, p2: 2 }, projects: ["p1"] })),
  ).toEqual(["schema_invalid", "reserved"]);
  expect(refusedAt(hostValue({ reserved: { p1: 3 } }))).toBeNull();
});

test.each([
  [{ decision_seat: true }, "decision_seat"],
  [{ harnesses: ["h1"], notion_harnesses: ["h2"] }, "notion_harnesses"],
  [{ projects: ["*", "p1"] }, "projects"],
  [{ projects: ["p1", "p1"] }, "projects"],
  [{ limits: { max_swap_used_pct: 101 } }, "limits.max_swap_used_pct"],
  [
    { limits: { crew_memory_max: "4 GB", crew_swap_max: "2G" } },
    "limits.crew_memory_max",
  ],
  [{ hostnames: [] }, "hostnames"],
  [{ timezone: undefined }, "timezone"],
  [{ timezone: "Etc/UTC" }, "timezone"],
  [{ timezone: "UTC" }, "timezone"],
  [{ timezone: "+08:00" }, "timezone"],
  [{ timezone: "Mars/Olympus_Mons" }, "timezone"],
  [{ extra: 1 }, "extra"],
])("%j is schema_invalid naming %s", (overrides, path) => {
  expect(refusedAt(hostValue(overrides))).toEqual(["schema_invalid", path]);
});

describeDb("host kind", () => {
  let conn: Connection;

  beforeAll(async () => {
    await resetDb();
    conn = openDb();
  });
  afterAll(() => conn.close());
  beforeEach(() => clearDb(conn));

  function activate(name: string, value: Record<string, unknown>) {
    const result = runCli([
      "config",
      "apply",
      hostFile(name, value),
      "--activate",
      "--scope",
      `host:${name}`,
      "--expected-revision",
      "none",
    ]);
    expect(result.status, result.json.error?.message).toBe(0);
  }

  function apply(name: string, value: Record<string, unknown>) {
    return runCli(["config", "apply", hostFile(name, value)]);
  }

  test("a host Revision whose scope_ref differs from its name is refused naming scope_ref", () => {
    const result = runCli([
      "config",
      "apply",
      hostFile("alpha", hostValue(), "beta"),
    ]);
    expect(result.status).toBe(2);
    expect(result.json.error?.code).toBe("schema_invalid");
    expect(result.json.error?.nextSteps[0]).toBe("scope_ref");
  });

  test('"*" or a project another active host seats is refused naming projects', () => {
    activate("alpha", hostValue({ projects: ["*"] }));
    const star = apply("beta", hostValue({ projects: ["*"] }));
    expect(star.status).toBe(2);
    expect(star.json.error?.code).toBe("schema_invalid");
    expect(star.json.error?.nextSteps[0]).toBe("projects");
    expect(star.json.error?.message).toContain("alpha");
  });

  test("a repeated project name is refused, an empty list passes, and a host keeps its own project", () => {
    activate("alpha", hostValue({ projects: ["p1"] }));
    const repeated = apply("beta", hostValue({ projects: ["p2", "p1"] }));
    expect(repeated.status).toBe(2);
    expect(repeated.json.error?.nextSteps[0]).toBe("projects");
    expect(repeated.json.error?.message).toContain("p1");
    expect(repeated.json.error?.message).toContain("alpha");
    expect(apply("beta", hostValue({ projects: [] })).status).toBe(0);
    expect(
      apply("alpha", hostValue({ projects: ["p1"], driver: "hat-b" })).status,
    ).toBe(0);
  });

  test("an active host Revision with no timezone still gives its slots and seats its projects, and config set adds one", async () => {
    const bare = Object.fromEntries(
      Object.entries(hostValue({ projects: ["p1"] })).filter(
        ([key]) => key !== "timezone",
      ),
    );
    const revision = await storeRevision(conn.db, {
      ...envelope("host", "alpha", bare),
      scope: "host",
      scope_ref: "alpha",
    });
    const activated = await conn.db.activate({
      scope: "host",
      scope_ref: "alpha",
      kind: "host",
      name: "alpha",
      expected: null,
      revision_id: revision.id,
      bundle_id: null,
      activated_by: "operator",
      activated_at: new Date("2026-11-14T00:00:00.000Z"),
    });
    expect(activated.ok).toBe(true);
    expect(await hostCapacity(conn.db, "alpha", new Date())).toBe(2);
    expect(
      apply("beta", hostValue({ projects: ["p1"] })).json.error?.message,
    ).toContain("alpha");
    const set = runCli([
      "config",
      "set",
      "host.alpha",
      "timezone=America/Los_Angeles",
      "--scope",
      "host:alpha",
      "--reason",
      "add the host timezone",
      "--ticket",
      "TRK-2",
    ]);
    expect(set.status, set.json.error?.message).toBe(0);
  });

  test("the example written by a Seat and activated by a person round-trips through config get", () => {
    const written = runCli(
      ["config", "apply", examplePath, "--ticket", "TRK-1"],
      seat,
    );
    expect(written.status, written.json.error?.message).toBe(0);
    expect(written.json.result?.["activation"]).toBeNull();
    expect(written.json.result?.["pending"]).not.toBeNull();
    const target = `host.${example.name}`;
    expect(runCli(["config", "get", target], neither).json.error?.code).toBe(
      "config_missing",
    );
    const ref = written.json.result?.["ref"] as string;
    const activated = runCli([
      "config",
      "activate",
      ref,
      "--scope",
      `host:${example.name}`,
      "--expected-revision",
      "none",
    ]);
    expect(activated.status, activated.json.error?.message).toBe(0);
    const got = runCli(["config", "get", target], neither);
    expect(got.status, got.json.error?.message).toBe(0);
    expect(got.json.result).toEqual({
      ref,
      id: written.json.result?.["id"],
      scope: "host",
      scope_ref: example.name,
      value: example.value,
    });
  });

  test("config get with nothing active refuses config_missing without an operator or a Seat", () => {
    const result = runCli(["config", "get", "host.alpha"], neither);
    expect(result.status).toBe(3);
    expect(result.json.error?.code).toBe("config_missing");
    const policy = runCli(["config", "get", "policy.default"], neither);
    expect(policy.status).toBe(3);
    expect(policy.json.error?.code).toBe("config_missing");
  });

  test("config get refuses a target that is not kind.name and a malformed scope", () => {
    expect(runCli(["config", "get", "nokind"], neither).json.error?.code).toBe(
      "usage",
    );
    expect(
      runCli(["config", "get", "host.alpha", "--scope", "global:x"], neither)
        .json.error?.code,
    ).toBe("usage");
  });
});

test("a Revision names the host of its host scope and the hosts of its crew Seats", () => {
  const atHost = {
    ...envelope("schedule", "default", {}),
    scope: "host" as const,
    scope_ref: "host-b",
  };
  expect(hostsNamed(atHost)).toEqual([{ host: "host-b", path: null }]);
  const seats = envelope("crew", "default", {
    seats: [
      { id: "a", roles: ["developer"], runtime: "runtime-a" },
      { id: "b", roles: ["reviewer"], runtime: "runtime-b", host: "host-c" },
    ],
  });
  expect(hostsNamed(seats)).toEqual([{ host: "host-c", path: "seats.1.host" }]);
  expect(
    hostsNamed(envelope("crew", "default", { seats: [{ id: 1 }] })),
  ).toEqual([]);
  expect(hostsNamed(envelope("policy", "default", {}))).toEqual([]);
});

test("otherHostRefusal refuses only a host other than the local one", () => {
  const empty = {
    ...envelope("host", "host-b", hostValue({ projects: [] })),
    scope: "host" as const,
    scope_ref: "host-b",
  };
  expect(otherHostRefusal(empty, null)).toBeNull();
  expect(otherHostRefusal(empty, "host-b")).toBeNull();
  expect(otherHostRefusal(empty, "host-a")).toMatchObject({
    code: "wrong_host",
    message:
      "host.host-b names host host-b, and a local database serves only host host-a",
  });
  const invalidCrew = {
    ...envelope("crew", "default", { seats: "none" }),
    scope: "host" as const,
    scope_ref: "host-b",
  };
  expect(otherHostRefusal(invalidCrew, "host-a")?.code).toBe("wrong_host");
});
