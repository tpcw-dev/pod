import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, expect, test } from "vitest";
import { platformPackage } from "../../src/adapters/local-postgres/server.ts";
import {
  connect,
  type Connection,
} from "../../src/adapters/postgres/connection.ts";
import { revisionId } from "../../src/core/config/canonical-json.ts";
import { envelope, storeRevision } from "./fixtures.ts";
import {
  dbUrl,
  describeDb,
  openDb,
  operatorHome,
  resetDb,
  runCli,
  type CliResult,
} from "./helpers.ts";
import { operator } from "./identity-fixture.ts";
import { dispatched, freshRun } from "./run-fixture.ts";

const noLocal =
  platformPackage(process.platform, process.arch) === null ||
  process.getuid?.() === 0;
const homes: string[] = [];
const scratch: string[] = [];

function home(kind: "url" | "local"): string {
  const dir = operatorHome(operator, `db:\n  kind: ${kind}\n`);
  homes.push(dir);
  return dir;
}

function pod(dir: string, args: string[], url = dbUrl()): CliResult {
  return runCli(args, { POD_HOME: dir, POD_DB_URL: url });
}

function ok(ran: CliResult): Record<string, unknown> {
  expect(ran.status, JSON.stringify(ran.json)).toBe(0);
  return ran.json.result ?? {};
}

function localConnection(dir: string): { port: number; password: string } {
  return JSON.parse(readFileSync(join(dir, "db", "connection"), "utf8")) as {
    port: number;
    password: string;
  };
}

function localPassword(dir: string): string {
  return localConnection(dir).password;
}

function localUrl(dir: string): string {
  const { port, password } = localConnection(dir);
  return `postgres://pod:${encodeURIComponent(password)}@127.0.0.1:${port}/pod`;
}

async function scratchDatabase(): Promise<string> {
  const name = `pod_restore_${Math.random().toString(36).slice(2, 10)}`;
  const admin = openDb();
  try {
    await admin.sql.unsafe(`create database ${name}`);
  } finally {
    await admin.close();
  }
  scratch.push(name);
  const url = new URL(dbUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

async function withDb<T>(
  url: string,
  work: (conn: Connection) => Promise<T>,
): Promise<T> {
  const conn = connect(url);
  try {
    return await work(conn);
  } finally {
    await conn.close();
  }
}

interface Shape {
  counts: Record<string, number>;
  maxEvent: string | null;
  triggers: string[];
  keys: string[];
}

async function shape(url: string): Promise<Shape> {
  return withDb(url, async (conn) => {
    const tables = await conn.sql<{ name: string }[]>`
      select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname in ('config', 'ledger') order by 1`;
    const counts: Record<string, number> = {};
    for (const { name } of tables) {
      const [row] = await conn.sql.unsafe<{ n: number }[]>(
        `select count(*)::int as n from ${name}`,
      );
      counts[name] = row?.n ?? 0;
    }
    const [event] = await conn.sql<{ top: string | null }[]>`
      select max(id)::text as top from ledger.event`;
    const triggers = await conn.sql<{ name: string }[]>`
      select c.relname || '.' || t.tgname as name from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      where not t.tgisinternal and n.nspname in ('config', 'ledger')
      order by 1`;
    const keys = await conn.sql<{ key: string }[]>`
      select conrelid::regclass::text || ' ' || conname || ' ' ||
        pg_get_constraintdef(oid) as key
      from pg_constraint
      where contype = 'f'
        and connamespace in ('config'::regnamespace, 'ledger'::regnamespace)
      order by 1`;
    return {
      counts,
      maxEvent: event?.top ?? null,
      triggers: triggers.map((row) => row.name),
      keys: keys.map((row) => row.key),
    };
  });
}

function fileRows(file: string): Record<string, number> {
  const [line = ""] = gunzipSync(readFileSync(file))
    .toString("utf8")
    .split("\n");
  const header = JSON.parse(line) as {
    tables: { name: string; rows: number }[];
  };
  return Object.fromEntries(header.tables.map((t) => [t.name, t.rows]));
}

function rewrite(
  file: string,
  edit: (header: Record<string, unknown>) => void,
): string {
  const text = gunzipSync(readFileSync(file)).toString("utf8");
  const at = text.indexOf("\n");
  const header = JSON.parse(text.slice(0, at)) as Record<string, unknown>;
  edit(header);
  const out = join(
    mkdtempSync(join(tmpdir(), "pod-backup-")),
    "edited.backup.gz",
  );
  writeFileSync(out, gzipSync(JSON.stringify(header) + text.slice(at)));
  return out;
}

function written(bytes: Buffer | string): string {
  const out = join(mkdtempSync(join(tmpdir(), "pod-backup-")), "bad.backup.gz");
  writeFileSync(out, bytes);
  return out;
}

describeDb("db backup and db restore", () => {
  let urlHome: string;
  let urlFile: string;
  let localHome: string | null = null;
  let backedUp: Record<string, unknown>;

  beforeAll(async () => {
    await resetDb();
    await withDb(dbUrl(), async (conn) => {
      await freshRun(conn);
      await dispatched(conn, "ctx_1");
      await conn.sql`
        update ledger.run set coordinator_dispatch_id = 'ctx_1'
        where run_id = 'run_1'`;
      const parent = await storeRevision(
        conn.db,
        envelope("policy", "policy", { gates: ["review"], limit: 1.5 }),
      );
      await storeRevision(conn.db, {
        ...envelope("policy", "policy", {
          gates: ["review", "hqa"],
          note: "日本\ttab\\slash\nline",
        }),
        parent: parent.id,
      });
      for (let i = 0; i < 400; i += 1)
        await storeRevision(
          conn.db,
          envelope("policy", `bulk-${i}`, { note: "x".repeat(500) }),
        );
    });
    const lesson = join(mkdtempSync(join(tmpdir(), "pod-learning-")), "l.yaml");
    writeFileSync(
      lesson,
      "source_story: S-1\nevidence_refs: [pr:1]\ntext: keep the seam\n",
    );
    ok(runCli(["learning", "add", lesson, "--area", "impl", "--kind", "lead"]));
    urlHome = home("url");
  });

  afterAll(async () => {
    for (const dir of homes.splice(0)) {
      if (dir === localHome) pod(dir, ["db", "stop"]);
      rmSync(dir, { recursive: true, force: true });
    }
    const admin = openDb();
    try {
      for (const name of scratch.splice(0))
        await admin.sql.unsafe(`drop database if exists ${name} with (force)`);
    } finally {
      await admin.close();
    }
  });

  test("a backup writes nothing to the database", async () => {
    const before = await shape(dbUrl());
    expect(before.counts["ledger.dispatch"]).toBe(1);
    expect(before.counts["ledger.learning_occurrence"]).toBe(1);
    expect(before.counts["config.revision"]).toBeGreaterThan(400);
    backedUp = ok(pod(urlHome, ["db", "backup"]));
    urlFile = backedUp["file"] as string;
    expect(await shape(dbUrl())).toEqual(before);
    expect(backedUp).toMatchObject({ kind: "url" });
    expect(fileRows(urlFile)).toEqual(before.counts);
    expect(backedUp["tables"]).toEqual(
      Object.entries(before.counts).map(([name, rows]) => ({ name, rows })),
    );
  });

  test("the backup file is 0600 under POD_HOME/backups and holds no password or URL", () => {
    const dir = join(urlHome, "backups");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(urlFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([urlFile.slice(dir.length + 1)]);
    expect(urlFile).toMatch(/\/pod-\d{8}T\d{6}Z\.backup\.gz$/);
    const text = gunzipSync(readFileSync(urlFile)).toString("utf8");
    const out = JSON.stringify(backedUp);
    const url = new URL(dbUrl());
    for (const secret of [dbUrl(), `${url.username}:${url.password}@`]) {
      expect(text).not.toContain(secret);
      expect(out).not.toContain(secret);
    }
  });

  test.skipIf(noLocal)(
    "a backup from the url kind restores into the local kind, and every Revision recomputes to its id",
    async () => {
      const source = await shape(dbUrl());
      localHome = home("local");
      ok(pod(localHome, ["db", "start"]));
      const restored = ok(pod(localHome, ["db", "restore", urlFile]));
      expect(restored).toMatchObject({ kind: "local", file: urlFile });
      const target = await shape(localUrl(localHome));
      expect(target.counts).toEqual(source.counts);
      expect(target.counts).toEqual(fileRows(urlFile));
      expect(target.triggers).toEqual(source.triggers);
      expect(target.triggers.length).toBeGreaterThanOrEqual(9);
      expect(target.keys).toEqual(source.keys);
      expect(JSON.stringify(restored)).not.toContain(localPassword(localHome));
      await withDb(localUrl(localHome), async (conn) => {
        const [run] = await conn.sql<{ coordinator: string | null }[]>`
          select coordinator_dispatch_id as coordinator from ledger.run`;
        expect(run?.coordinator).toBe("ctx_1");
        const ids = await conn.sql<
          { id: string }[]
        >`select id from config.revision`;
        expect(ids.length).toBeGreaterThan(2);
        for (const { id } of ids) {
          const revision = await conn.db.getRevision(id);
          expect(revision && revisionId(revision)).toBe(id);
        }
        const columns = await conn.sql<{ name: string }[]>`
          select quote_ident(attname) as name from pg_attribute
          where attrelid = 'ledger.event'::regclass and attnum > 0
            and not attisdropped and attname <> 'id' order by attnum`;
        const list = columns.map((c) => c.name).join(", ");
        const [inserted] = await conn.sql.unsafe<{ id: string }[]>(
          `insert into ledger.event (${list}) select ${list} from ledger.event
           order by id limit 1 returning id::text`,
        );
        expect(BigInt(inserted?.id ?? "0")).toBeGreaterThan(
          BigInt(source.maxEvent ?? "0"),
        );
      });
    },
  );

  test.skipIf(noLocal)(
    "a backup from the local kind restores into an empty url database",
    async () => {
      if (localHome === null)
        throw new Error("the url to local case did not run");
      const fromLocal = ok(pod(localHome, ["db", "backup"]));
      expect(fromLocal).toMatchObject({ kind: "local" });
      const file = fromLocal["file"] as string;
      const password = localPassword(localHome);
      expect(JSON.stringify(fromLocal)).not.toContain(password);
      expect(gunzipSync(readFileSync(file)).toString("utf8")).not.toContain(
        password,
      );
      const target = await scratchDatabase();
      const restored = ok(pod(home("url"), ["db", "restore", file], target));
      expect(restored["migrated"]).toBeGreaterThan(0);
      const source = await shape(localUrl(localHome));
      const after = await shape(target);
      expect(after.counts).toEqual(source.counts);
      expect(after.keys).toEqual(source.keys);
    },
  );

  test("restore refuses a target that has rows and writes nothing", async () => {
    const before = await shape(dbUrl());
    const refused = pod(urlHome, ["db", "restore", urlFile]);
    expect(refused.status).toBe(3);
    expect(refused.json.error?.code).toBe("restore_target_not_empty");
    expect(await shape(dbUrl())).toEqual(before);
  });

  test("restore refuses a file whose journal differs from the code's", async () => {
    const file = rewrite(urlFile, (header) => {
      const journal = header["journal"] as string[];
      journal[0] = "0".repeat(64);
      header["pod_version"] = "0.0.1";
    });
    const target = await scratchDatabase();
    const refused = pod(home("url"), ["db", "restore", file], target);
    expect(refused.status).toBe(3);
    expect(refused.json.error?.code).toBe("journal_mismatch");
    expect(refused.json.error?.nextSteps.join("\n")).toContain("pod 0.0.1");
    await withDb(target, async (conn) => {
      const [found] = await conn.sql<{ n: number }[]>`
        select count(*)::int as n from pg_namespace where nspname in ('config', 'ledger')`;
      expect(found?.n).toBe(0);
    });
  });

  test("restore of a truncated file writes no row", async () => {
    const whole = readFileSync(urlFile);
    const half = written(whole.subarray(0, Math.floor(whole.length / 2)));
    const target = await scratchDatabase();
    const targetHome = home("url");
    const failed = pod(targetHome, ["db", "restore", half], target);
    expect(failed.status, JSON.stringify(failed.json)).toBe(1);
    expect(failed.json.error?.code).toBe("failed");
    const empty = await shape(target);
    expect(Object.values(empty.counts).every((n) => n === 0)).toBe(true);
    expect(empty.keys).toEqual((await shape(dbUrl())).keys);
    const again = ok(pod(targetHome, ["db", "restore", urlFile], target));
    expect(again["migrated"]).toBe(0);
    expect((await shape(target)).counts).toEqual(fileRows(urlFile));
  });

  test("restore refuses a file that is not a pod backup before it touches the target", async () => {
    const target = await scratchDatabase();
    const targetHome = home("url");
    const lines = gunzipSync(readFileSync(urlFile)).toString("utf8");
    const cases = [
      written("plain text\n"),
      written(gzipSync("not json\n")),
      rewrite(urlFile, (header) => (header["version"] = 2)),
      written(gzipSync(lines.slice(0, lines.indexOf("\n")))),
      join(tmpdir(), "pod-no-such-backup.gz"),
    ];
    for (const file of cases) {
      const refused = pod(targetHome, ["db", "restore", file], target);
      expect(refused.status, file).toBe(2);
      expect(refused.json.error?.code).toBe("usage");
    }
    const version = pod(targetHome, ["db", "restore", cases[2] ?? ""], target);
    expect(version.json.error?.message).toBe(
      `${cases[2]} is pod-backup version 2; this pod reads version 1`,
    );
    await withDb(target, async (conn) => {
      const [found] = await conn.sql<{ n: number }[]>`
        select count(*)::int as n from pg_namespace where nspname in ('config', 'ledger')`;
      expect(found?.n).toBe(0);
    });
  });
});
