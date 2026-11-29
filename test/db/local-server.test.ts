import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterEach, expect, test } from "vitest";
import {
  hostRefusal,
  placeConnection,
  platformPackage,
  postmasterReady,
  serverFiles,
} from "../../src/adapters/local-postgres/server.ts";
import { connect } from "../../src/adapters/postgres/connection.ts";
import { applyConfig } from "../../src/core/config/apply.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const pkg = platformPackage(process.platform, process.arch);
const skip = pkg === null || process.getuid?.() === 0;
const homes: string[] = [];

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  json: {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: { code: string; message: string; nextSteps: string[] };
  };
}

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "pod-local-db-"));
  homes.push(home);
  return home;
}

function env(home: string): NodeJS.ProcessEnv {
  return { ...process.env, POD_HOME: home, POD_SEAT: "" };
}

function parse(status: number | null, stdout: string, stderr: string): Ran {
  try {
    return { status, stdout, stderr, json: JSON.parse(stdout) as Ran["json"] };
  } catch {
    throw new Error(
      `pod exited ${String(status)} without a JSON line\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
}

function db(home: string, verb: string): Ran {
  const result = spawnSync(
    join(repo, "node_modules/.bin/tsx"),
    [join(repo, "src/cli/index.ts"), "db", verb],
    { cwd: repo, encoding: "utf8", env: env(home) },
  );
  return parse(result.status, result.stdout, result.stderr);
}

function dbAsync(home: string, verb: string): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(
      join(repo, "node_modules/.bin/tsx"),
      [join(repo, "src/cli/index.ts"), "db", verb],
      { cwd: repo, env: env(home) },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve(parse(status, stdout, stderr)));
  });
}

async function pgCtl(): Promise<string> {
  return ((await import(pkg ?? "")) as { pg_ctl: string }).pg_ctl;
}

afterEach(async () => {
  for (const home of homes.splice(0)) {
    const data = join(home, "db", "data");
    if (existsSync(data))
      spawnSync(await pgCtl(), ["stop", "-m", "immediate", "-w", "-D", data]);
    rmSync(home, { recursive: true, force: true });
  }
});

function connection(home: string): { port: number; password: string } {
  return JSON.parse(readFileSync(join(home, "db", "connection"), "utf8")) as {
    port: number;
    password: string;
  };
}

function result(ran: Ran): Record<string, unknown> {
  expect(ran.status, ran.stdout + ran.stderr).toBe(0);
  return ran.json.result ?? {};
}

test("the postmaster status line counts as ready only when it reads ready", () => {
  const pidFile = (status: string) =>
    ["123", "/data", "1", "5432", "", "127.0.0.1", "0 0", status, ""].join(
      "\n",
    );
  expect(postmasterReady(pidFile("ready   "))).toBe(true);
  expect(postmasterReady(pidFile("starting"))).toBe(false);
  expect(postmasterReady(pidFile("stopping"))).toBe(false);
  expect(postmasterReady("123\n/data\n1\n5432\n")).toBe(false);
});

test("db refuses other platforms and the root user", () => {
  expect(hostRefusal("darwin", "arm64", 501)).toBeNull();
  expect(hostRefusal("linux", "x64", 1000)).toBeNull();
  expect(hostRefusal("win32", "x64", undefined)).toEqual({
    kind: "unsupported_platform",
    platform: "win32-x64",
  });
  expect(hostRefusal("linux", "arm64", 1000)).toEqual({
    kind: "unsupported_platform",
    platform: "linux-arm64",
  });
  expect(hostRefusal("linux", "x64", 0)).toEqual({ kind: "root" });
});

test("placing connection keeps the recorded cluster's password and removes the others", async () => {
  const dir = join(newHome(), "db");
  const files = serverFiles(dir);
  mkdirSync(files.data, { recursive: true });
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  writeFileSync(join(files.data, "pod-connection-id"), `${a}\n`);
  writeFileSync(join(dir, `connection.init-${a}`), '{"port":1,"password":"a"}');
  writeFileSync(join(dir, `connection.init-${b}`), '{"port":2,"password":"b"}');
  writeFileSync(join(dir, `pwfile.init-${b}`), "b\n");
  await placeConnection(files);
  expect(readFileSync(files.connection, "utf8")).toBe(
    '{"port":1,"password":"a"}',
  );
  expect(readdirSync(dir).sort()).toEqual(["connection", "data"]);
});

test("placing connection replaces an older connection with the recorded cluster's", async () => {
  const dir = join(newHome(), "db");
  const files = serverFiles(dir);
  mkdirSync(files.data, { recursive: true });
  const a = "11111111-1111-4111-8111-111111111111";
  writeFileSync(join(files.data, "pod-connection-id"), `${a}\n`);
  writeFileSync(files.connection, '{"port":9,"password":"old"}');
  writeFileSync(join(dir, `connection.init-${a}`), '{"port":1,"password":"a"}');
  await placeConnection(files);
  expect(readFileSync(files.connection, "utf8")).toBe(
    '{"port":1,"password":"a"}',
  );
  expect(readdirSync(dir).sort()).toEqual(["connection", "data"]);
});

test.skipIf(skip)(
  "db status refuses failed when data has no recorded connection",
  () => {
    const home = newHome();
    mkdirSync(join(home, "db", "data"), { recursive: true });
    const ran = db(home, "status");
    expect(ran.status).toBe(1);
    expect(ran.json.error).toMatchObject({
      code: "failed",
      message: `${join(home, "db", "connection")} is unreadable`,
    });
  },
);

test.skipIf(skip)(
  "db start initialises the data directory once and starts the server",
  async () => {
    const home = newHome();
    const started = result(db(home, "start"));
    expect(started).toMatchObject({ started: true, state: "running" });
    expect(existsSync(join(home, "db", "data", "PG_VERSION"))).toBe(true);
    const { port, password } = connection(home);
    expect(started["port"]).toBe(port);
    const sql = postgres({
      host: "127.0.0.1",
      port,
      user: "pod",
      password,
      database: "pod",
      max: 1,
    });
    try {
      const rows = await sql<{ name: string }[]>`
        select current_database() as name`;
      expect(rows[0]?.name).toBe("pod");
    } finally {
      await sql.end();
    }
    const inode = statSync(join(home, "db", "data")).ino;
    const bytes = readFileSync(join(home, "db", "connection"), "utf8");
    result(db(home, "stop"));
    expect(result(db(home, "start"))).toMatchObject({ started: true });
    expect(statSync(join(home, "db", "data")).ino).toBe(inode);
    expect(readFileSync(join(home, "db", "connection"), "utf8")).toBe(bytes);
  },
);

test.skipIf(skip)(
  "db start after data is removed writes the new cluster's connection",
  async () => {
    const home = newHome();
    result(db(home, "start"));
    result(db(home, "stop"));
    rmSync(join(home, "db", "data"), { recursive: true, force: true });
    const started = result(db(home, "start"));
    const { port, password } = connection(home);
    expect(started["port"]).toBe(port);
    expect(
      readdirSync(join(home, "db")).filter((name) => name.includes(".init-")),
    ).toEqual([]);
    const sql = postgres({
      host: "127.0.0.1",
      port,
      user: "pod",
      password,
      database: "pod",
      max: 1,
    });
    try {
      const rows = await sql<{ name: string }[]>`
        select current_database() as name`;
      expect(rows[0]?.name).toBe("pod");
    } finally {
      await sql.end();
    }
  },
);

test.skipIf(skip)("db status on a new home creates no files", () => {
  const home = newHome();
  expect(result(db(home, "status"))).toMatchObject({ state: "uninitialised" });
  expect(existsSync(join(home, "db"))).toBe(false);
});

test.skipIf(skip)(
  "a second db start while the server runs changes nothing and reports started false",
  () => {
    const home = newHome();
    const first = result(db(home, "start"));
    const second = result(db(home, "start"));
    expect(second).toMatchObject({ started: false, state: "running" });
    expect(second["pid"]).toBe(first["pid"]);
    expect(second["port"]).toBe(first["port"]);
  },
);

test.skipIf(skip)(
  "two db starts at once leave one server running, and both succeed",
  async () => {
    const home = newHome();
    const runs = await Promise.all([
      dbAsync(home, "start"),
      dbAsync(home, "start"),
    ]);
    const results = runs.map(result);
    expect(results.filter((item) => item["started"] === true)).toHaveLength(1);
    expect(results[0]?.["pid"]).toBe(results[1]?.["pid"]);
    expect(
      readdirSync(join(home, "db")).filter((name) => name.includes(".init-")),
    ).toEqual([]);
    expect(result(db(home, "status"))).toMatchObject({
      state: "running",
      pid: results[0]?.["pid"],
    });
  },
);

test.skipIf(skip)(
  "db start after the server is killed starts it again",
  async () => {
    const home = newHome();
    const pid = result(db(home, "start"))["pid"] as number;
    process.kill(pid, "SIGKILL");
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(existsSync(join(home, "db", "data", "postmaster.pid"))).toBe(true);
    const again = result(db(home, "start"));
    expect(again).toMatchObject({ started: true, state: "running" });
    expect(again["pid"]).not.toBe(pid);
  },
);

test.skipIf(skip)(
  "db status reports uninitialised, running, and stopped, and never prints the password",
  () => {
    const home = newHome();
    const runs: Ran[] = [];
    const step = (verb: string) => {
      const ran = db(home, verb);
      runs.push(ran);
      return result(ran);
    };
    expect(step("status")).toMatchObject({
      state: "uninitialised",
      url: null,
      dir: join(home, "db"),
    });
    step("start");
    const { port, password } = connection(home);
    const url = `postgres://pod@127.0.0.1:${port}/pod`;
    expect(step("status")).toMatchObject({ state: "running", url, port });
    step("stop");
    expect(step("status")).toMatchObject({ state: "stopped", url });
    expect(password.length).toBeGreaterThanOrEqual(43);
    for (const ran of runs) {
      expect(ran.stdout).not.toContain(password);
      expect(ran.stderr).not.toContain(password);
    }
    for (const log of ["server.log", "init.log"]) {
      const path = join(home, "db", log);
      if (existsSync(path))
        expect(readFileSync(path, "utf8")).not.toContain(password);
    }
  },
);

test.skipIf(skip)(
  "db stop stops the server, and a second db stop reports stopped false",
  () => {
    const home = newHome();
    expect(result(db(home, "stop"))).toMatchObject({
      stopped: false,
      state: "uninitialised",
    });
    result(db(home, "start"));
    expect(result(db(home, "stop"))).toMatchObject({
      stopped: true,
      state: "stopped",
    });
    expect(result(db(home, "stop"))).toMatchObject({
      stopped: false,
      state: "stopped",
    });
  },
);

test.skipIf(skip)(
  "the data directory and the connection file are owner-only",
  () => {
    const home = newHome();
    result(db(home, "start"));
    const mode = (name: string) =>
      statSync(join(home, "db", name)).mode & 0o777;
    expect(mode("")).toBe(0o700);
    expect(mode("data")).toBe(0o700);
    expect(mode("connection")).toBe(0o600);
    expect(mode("server.log")).toBe(0o600);
  },
);

function pod(home: string, args: string[]): Ran {
  const result = spawnSync(
    join(repo, "node_modules/.bin/tsx"),
    [join(repo, "src/cli/index.ts"), ...args],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...env(home), POD_DB_URL: "", ORCA_TERMINAL_HANDLE: "" },
    },
  );
  return parse(result.status, result.stdout, result.stderr);
}

function localHome(profile = "operator: tester\n"): string {
  const home = newHome();
  writeFileSync(join(home, "host.yaml"), profile);
  return home;
}

test.skipIf(skip)(
  "a verb round trip runs through the local kind with no URL set",
  () => {
    const home = localHome();
    const runs: Ran[] = [];
    const ok = (args: string[]) => {
      const ran = pod(home, args);
      runs.push(ran);
      return result(ran);
    };
    expect(ok(["db", "migrate"])).toMatchObject({
      applied: expect.any(Number),
    });
    expect(ok(["db", "status"])).toMatchObject({ state: "running" });
    expect(ok(["db", "stop"])).toMatchObject({ stopped: true });
    const applied = ok([
      "config",
      "apply",
      join(repo, "specs/policy/default.yaml"),
      "--activate",
      "--scope",
      "global",
      "--expected-revision",
      "none",
    ]);
    expect(ok(["db", "status"])).toMatchObject({ state: "running" });
    expect(ok(["config", "get", "policy.default"])).toMatchObject({
      id: applied["id"],
    });
    const { password } = connection(home);
    for (const ran of runs) {
      expect(ran.stdout).not.toContain(password);
      expect(ran.stderr).not.toContain(password);
      expect(ran.stdout).not.toContain(encodeURIComponent(password));
    }
  },
);

test.skipIf(skip)(
  "a verb on an uninitialised local database refuses usage, names pod db start, and creates no cluster",
  () => {
    const home = localHome();
    const ran = pod(home, ["config", "get", "policy.default"]);
    expect(ran.status).toBe(2);
    expect(ran.json.error).toEqual({
      code: "usage",
      message: `no local database is initialised in ${join(home, "db")}`,
      nextSteps: ["pod db start"],
    });
    expect(existsSync(join(home, "db"))).toBe(false);
  },
);

test.skipIf(skip)("db status names the kind and the reason", () => {
  expect(result(pod(localHome(), ["db", "status"]))).toMatchObject({
    state: "uninitialised",
    kind: "local",
    kind_reason: "default",
  });
  expect(
    result(pod(localHome("db:\n  kind: url\n"), ["db", "status"])),
  ).toMatchObject({
    state: "uninitialised",
    kind: "url",
    kind_reason: "profile",
  });
});

test.skipIf(skip)(
  "db status lists active Revisions that name another host",
  async () => {
    const home = localHome("operator: tester\nhost_id: host-a\n");
    expect(result(pod(home, ["db", "start"]))).toMatchObject({
      state: "running",
    });
    expect(result(pod(home, ["db", "status"]))).toMatchObject({
      other_hosts: null,
    });
    result(pod(home, ["db", "migrate"]));
    expect(result(pod(home, ["db", "status"]))).toMatchObject({
      other_hosts: [],
    });
    const file = join(home, "host-c.yaml");
    writeFileSync(
      file,
      readFileSync(join(repo, "specs/host/host.example.yaml"), "utf8")
        .replaceAll("host-a", "host-c")
        .replace("project-a: 1", "{}")
        .replace(/projects:\n(    - .*\n)+/, "projects: []\n"),
    );
    const refused = pod(home, [
      "config",
      "apply",
      file,
      "--activate",
      "--scope",
      "host:host-c",
      "--expected-revision",
      "none",
    ]);
    expect(refused.status, refused.stdout + refused.stderr).toBe(3);
    expect(refused.json.error).toEqual({
      code: "wrong_host",
      message:
        "host.host-c names host host-c, and a local database serves only host host-a",
      nextSteps: [
        "name host host-a in the Revision",
        "or set db.kind url in the host profile, for a database that serves several hosts",
      ],
    });
    const { port, password } = connection(home);
    const conn = connect(
      `postgres://pod:${encodeURIComponent(password)}@127.0.0.1:${port}/pod`,
    );
    try {
      const applied = await applyConfig(conn.db, {
        envelope: {
          kind: "host",
          name: "host-b",
          schema_version: 1,
          scope: "host",
          scope_ref: "host-b",
          parent: null,
          value: {
            driver: "driver-a",
            hostnames: ["host-b"],
            manager: false,
            timezone: "America/New_York",
            slots: { default: 0, max: 0 },
            reserved: {},
            projects: [],
          },
        },
        actor: "operator",
        reason: "",
        now: new Date(),
        activate: { expected: null, opKey: null, host: "host-b" },
      });
      expect(applied.kind).toBe("ok");
    } finally {
      await conn.close();
    }
    expect(result(pod(home, ["db", "status"]))).toMatchObject({
      state: "running",
      other_hosts: [
        { ref: "host.host-b@1", scope: "host:host-b", host: "host-b" },
      ],
    });
    result(pod(home, ["db", "stop"]));
    expect(result(pod(home, ["db", "status"]))).toMatchObject({
      state: "stopped",
      other_hosts: null,
    });
    expect(
      result(pod(localHome("db:\n  kind: url\n"), ["db", "status"])),
    ).toMatchObject({ kind: "url", other_hosts: null });
  },
);
