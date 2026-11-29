import { constants, createReadStream } from "node:fs";
import { access, link, open, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createGunzip, createGzip } from "node:zlib";
import postgres from "postgres";
import { z } from "zod";
import { appliedHashes } from "./migrate.ts";

const identifier = /^[a-z_][a-z0-9_]*$/;

export const BackupHeader = z.strictObject({
  format: z.literal("pod-backup"),
  version: z.literal(1),
  pod_version: z.string(),
  created_at: z.iso.datetime(),
  kind: z.enum(["url", "local"]),
  journal: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
  tables: z.array(
    z.strictObject({
      name: z.string().regex(/^(config|ledger)\.[a-z_][a-z0-9_]*$/),
      columns: z.array(z.string().regex(identifier)).min(1),
      rows: z.int().min(0),
    }),
  ),
});
export type BackupHeader = z.infer<typeof BackupHeader>;

const HeaderVersion = z.object({
  format: z.literal("pod-backup"),
  version: z.int(),
});

/** The file is missing or cannot be read. */
export class BackupUnreadable extends Error {}

/** The file is not a pod backup, or names another format version. */
export class BackupFileInvalid extends Error {}

/** The file is a pod backup of a format version this pod does not read. */
export class BackupVersionUnsupported extends BackupFileInvalid {}

/** The final backup name already exists. */
export class BackupExists extends Error {}

/** A backup or restore failed after it started; a restore rolled back. */
export class BackupCopyFailed extends Error {
  constructor(
    message: string,
    readonly ownership = false,
  ) {
    super(message);
  }
}

/** Reading the file failed: bad gzip, a short file, or a line with no end. */
class Damaged extends Error {}

const endMarker = "\\.";
const newline = 0x0a;
const lineCap = 64 * 1024 * 1024;
const chunkBytes = 64 * 1024;
const schemas = ["config", "ledger"];

function sessionFor(url: string): postgres.Sql {
  return postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: {
      DateStyle: "ISO",
      TimeZone: "UTC",
      extra_float_digits: 3,
      client_encoding: "UTF8",
    },
  });
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function qualified(name: string): string {
  const [schema = "", table = ""] = name.split(".");
  return `${quote(schema)}.${quote(table)}`;
}

interface CatalogTable {
  name: string;
  columns: string[];
  key: string[];
}

async function catalogTables(
  sql: postgres.TransactionSql,
): Promise<CatalogTable[]> {
  return sql<CatalogTable[]>`
    select n.nspname || '.' || c.relname as name,
      array(
        select a.attname::text from pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0
          and not a.attisdropped and a.attgenerated = ''
        order by a.attnum
      ) as columns,
      array(
        select a.attname::text
        from pg_index i
        cross join unnest(i.indkey) with ordinality as k(attnum, ord)
        join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary
        order by k.ord
      ) as key
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ${sql(schemas)} and c.relkind = 'r'
    order by n.nspname, c.relname`;
}

async function countRows(
  sql: postgres.TransactionSql,
  table: string,
): Promise<number> {
  const [row] = await sql.unsafe<{ rows: number }[]>(
    `select count(*)::int as rows from ${qualified(table)}`,
  );
  return row?.rows ?? 0;
}

async function put(stream: Writable, chunk: Buffer | string): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    stream.write(chunk, (error) => (error ? reject(error) : resolve())),
  );
}

// postgres 3.4.9 pauses the socket when a COPY chunk fills the stream's
// buffer and resumes it only from the stream's read(). When that chunk is the
// last one, the stream ends without another read(), and the socket stays
// paused: the query never completes. Calling read() once more resumes it.
function resumeSocket(out: Readable): void {
  (out as Readable & { _read(size: number): void })._read(0);
}

function stampOf(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
}

export interface BackupWritten {
  file: string;
  bytes: number;
  journal: number;
  tables: { name: string; rows: number }[];
}

export async function writeBackup(
  url: string,
  {
    dir,
    kind,
    podVersion,
    now,
  }: { dir: string; kind: "url" | "local"; podVersion: string; now: Date },
): Promise<BackupWritten> {
  const file = join(dir, `pod-${stampOf(now)}.backup.gz`);
  const partial = join(dir, `.pod-${stampOf(now)}.${process.pid}.partial`);
  const handle = await open(partial, "wx", 0o600);
  const sql = sessionFor(url);
  const gzip = createGzip();
  const written = pipeline(gzip, handle.createWriteStream({ flush: true }));
  written.catch(() => {});
  try {
    const header = await sql.begin(
      "isolation level repeatable read read only",
      async (tx) => {
        const journal = await appliedHashes(tx);
        const tables = await catalogTables(tx);
        const counted: BackupHeader["tables"] = [];
        for (const table of tables) {
          if (table.key.length === 0)
            throw new BackupCopyFailed(`${table.name} has no primary key`);
          counted.push({
            name: table.name,
            columns: table.columns,
            rows: await countRows(tx, table.name),
          });
        }
        const header: BackupHeader = {
          format: "pod-backup",
          version: 1,
          pod_version: podVersion,
          created_at: now.toISOString(),
          kind,
          journal,
          tables: counted,
        };
        await put(gzip, `${JSON.stringify(header)}\n`);
        for (const [index, table] of tables.entries()) {
          const columns = table.columns.map(quote).join(", ");
          const order = table.key.map(quote).join(", ");
          const out: Readable = await tx
            .unsafe(
              `copy (select ${columns} from ${qualified(table.name)} order by ${order}) to stdout`,
            )
            .readable();
          let lines = 0;
          try {
            for await (const chunk of out as AsyncIterable<Buffer>) {
              for (const byte of chunk) if (byte === newline) lines += 1;
              await put(gzip, chunk);
            }
          } finally {
            resumeSocket(out);
          }
          await put(gzip, `${endMarker}\n`);
          const expected = counted[index]?.rows ?? 0;
          if (lines !== expected)
            throw new BackupCopyFailed(
              `${table.name} gave ${lines} rows; the snapshot counted ${expected}`,
            );
        }
        return header;
      },
    );
    gzip.end();
    await written;
    try {
      await link(partial, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new BackupExists(`${file} already exists`);
      throw error;
    }
    return {
      file,
      bytes: (await stat(file)).size,
      journal: header.journal.length,
      tables: header.tables.map(({ name, rows }) => ({ name, rows })),
    };
  } finally {
    gzip.destroy();
    await handle.close().catch(() => {});
    await unlink(partial).catch(() => {});
    await sql.end();
  }
}

async function* lines(stream: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let rest: Buffer = Buffer.alloc(0);
  const chunks = stream[Symbol.asyncIterator]();
  for (;;) {
    let step: IteratorResult<Buffer>;
    try {
      step = await chunks.next();
    } catch (error) {
      throw new Damaged((error as Error).message);
    }
    if (step.done === true) break;
    const chunk = step.value;
    let data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    let at = data.indexOf(newline);
    while (at !== -1) {
      yield data.subarray(0, at);
      data = data.subarray(at + 1);
      at = data.indexOf(newline);
    }
    if (data.length > lineCap)
      throw new Damaged("a line is longer than 64 MiB");
    rest = data;
  }
  if (rest.length > 0) throw new Damaged("the file ends mid-line");
}

function gunzipped(file: string): Readable {
  const input = createReadStream(file);
  const gunzip = createGunzip();
  input.on("error", (error) => gunzip.destroy(error));
  return input.pipe(gunzip);
}

function parseHeader(line: Buffer): BackupHeader {
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8"));
  } catch {
    throw new BackupFileInvalid("the first line is not JSON");
  }
  const version = HeaderVersion.safeParse(value);
  if (version.success && version.data.version !== 1)
    throw new BackupVersionUnsupported(
      `pod-backup version ${version.data.version}; this pod reads version 1`,
    );
  const parsed = BackupHeader.safeParse(value);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue?.path.join(".") ?? "";
    throw new BackupFileInvalid(
      `the header is invalid: ${path === "" ? "" : `${path}: `}${issue?.message ?? ""}`,
    );
  }
  return parsed.data;
}

export interface HeaderRead {
  header: BackupHeader;
  line: Buffer;
}

export async function readBackupHeader(file: string): Promise<HeaderRead> {
  try {
    await access(file, constants.R_OK);
    if (!(await stat(file)).isFile()) throw new Error("not a file");
  } catch {
    throw new BackupUnreadable(`${file} is unreadable`);
  }
  const stream = gunzipped(file);
  try {
    const first = await lines(stream).next();
    if (first.done === true) throw new BackupFileInvalid("the file is empty");
    return { header: parseHeader(first.value), line: first.value };
  } catch (error) {
    if (error instanceof Damaged) throw new BackupFileInvalid(error.message);
    throw error;
  } finally {
    stream.destroy();
  }
}

export type RestoreResult =
  | {
      kind: "ok";
      tables: { name: string; rows: number }[];
      sequences: { name: string; next: number }[];
    }
  | { kind: "not_empty"; tables: string[] }
  | { kind: "schema_mismatch"; table: string };

class Refused extends Error {
  constructor(readonly result: Exclude<RestoreResult, { kind: "ok" }>) {
    super(result.kind);
  }
}

function schemaMismatch(
  target: CatalogTable[],
  header: BackupHeader,
): string | null {
  const byName = new Map(target.map((table) => [table.name, table]));
  for (const table of header.tables) {
    const found = byName.get(table.name);
    if (found === undefined) return table.name;
    if (found.columns.join(",") !== table.columns.join(",")) return table.name;
    byName.delete(table.name);
  }
  const [extra] = byName.keys();
  return extra ?? null;
}

async function next(
  source: AsyncIterator<Buffer>,
  table: string,
): Promise<Buffer> {
  const step = await source.next();
  if (step.done === true)
    throw new BackupCopyFailed(`the file ends inside ${table}`);
  return step.value;
}

async function feed(
  sink: Writable,
  source: AsyncIterator<Buffer>,
  table: string,
): Promise<number> {
  let fed = 0;
  let pending: Buffer[] = [];
  let size = 0;
  for (;;) {
    const line = await next(source, table);
    if (line.toString("latin1") === endMarker) break;
    pending.push(line, Buffer.from("\n"));
    size += line.length + 1;
    fed += 1;
    if (size >= chunkBytes) {
      await put(sink, Buffer.concat(pending));
      pending = [];
      size = 0;
    }
  }
  if (pending.length > 0) await put(sink, Buffer.concat(pending));
  return fed;
}

async function copyTable(
  tx: postgres.TransactionSql,
  source: AsyncIterator<Buffer>,
  table: BackupHeader["tables"][number],
): Promise<number> {
  const columns = table.columns.map(quote).join(", ");
  const sink = await tx
    .unsafe(`copy ${qualified(table.name)} (${columns}) from stdin`)
    .writable();
  sink.on("error", () => {});
  let fed: number;
  try {
    fed = await feed(sink, source, table.name);
  } catch (error) {
    // Ends the COPY with CopyFail, so the transaction can roll back.
    sink.destroy(error as Error);
    throw error;
  }
  sink.end();
  // The driver drops a COPY error that arrives after the stream ends, so the
  // count below is what fails: it runs in the aborted transaction.
  await nextTurn();
  let counted: number;
  try {
    [, counted] = await Promise.all([
      finished(sink),
      countRows(tx, table.name),
    ]);
  } catch {
    throw new BackupCopyFailed(`the server refused the rows of ${table.name}`);
  }
  if (fed !== table.rows || counted !== table.rows)
    throw new BackupCopyFailed(
      `${table.name} holds ${counted} rows from ${fed} lines; the file names ${table.rows}`,
    );
  return counted;
}

interface ForeignKey {
  table: string;
  name: string;
  definition: string;
}

interface OwnedSequence {
  sequence: string;
  name: string;
  table: string;
  column: string;
}

async function restoreInto(
  tx: postgres.TransactionSql,
  source: AsyncIterator<Buffer>,
  header: BackupHeader,
): Promise<Extract<RestoreResult, { kind: "ok" }>> {
  const target = await catalogTables(tx);
  if (target.length > 0)
    await tx.unsafe(
      `lock table ${target.map((table) => qualified(table.name)).join(", ")} in access exclusive mode`,
    );
  const filled: string[] = [];
  for (const table of target) {
    const [row] = await tx.unsafe<{ found: boolean }[]>(
      `select exists (select 1 from ${qualified(table.name)}) as found`,
    );
    if (row?.found === true) filled.push(table.name);
  }
  if (filled.length > 0)
    throw new Refused({ kind: "not_empty", tables: filled });
  const mismatch = schemaMismatch(target, header);
  if (mismatch !== null)
    throw new Refused({ kind: "schema_mismatch", table: mismatch });

  const keys = await tx<ForeignKey[]>`
    select format('%I.%I', n.nspname, c.relname) as table,
      quote_ident(k.conname) as name,
      pg_get_constraintdef(k.oid) as definition
    from pg_constraint k
    join pg_class c on c.oid = k.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where k.contype = 'f' and n.nspname in ${tx(schemas)}
    order by 1, 2`;
  for (const key of keys)
    await tx.unsafe(`alter table ${key.table} drop constraint ${key.name}`);

  const tables: { name: string; rows: number }[] = [];
  for (const table of header.tables)
    tables.push({
      name: table.name,
      rows: await copyTable(tx, source, table),
    });
  const trailing = await source.next();
  if (trailing.done !== true)
    throw new BackupCopyFailed("the file has data after its last table");

  for (const key of keys) {
    try {
      await tx.unsafe(
        `alter table ${key.table} add constraint ${key.name} ${key.definition}`,
      );
    } catch {
      throw new BackupCopyFailed(
        `a row of ${key.table} breaks its key ${key.name}`,
      );
    }
  }

  const owned = await tx<OwnedSequence[]>`
    select format('%I.%I', sn.nspname, s.relname) as sequence,
      sn.nspname || '.' || s.relname as name,
      format('%I.%I', tn.nspname, t.relname) as table,
      quote_ident(a.attname) as column
    from pg_depend d
    join pg_class s on s.oid = d.objid and s.relkind = 'S'
    join pg_namespace sn on sn.oid = s.relnamespace
    join pg_class t on t.oid = d.refobjid
    join pg_namespace tn on tn.oid = t.relnamespace
    join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
    where d.classid = 'pg_class'::regclass
      and d.refclassid = 'pg_class'::regclass
      and d.deptype in ('a', 'i')
      and tn.nspname in ${tx(schemas)}
    order by 2`;
  const sequences: { name: string; next: number }[] = [];
  for (const seq of owned) {
    const [row] = await tx.unsafe<{ top: string | null }[]>(
      `select max(${seq.column})::text as top from ${seq.table}`,
    );
    const top = row?.top ?? null;
    if (top === null) {
      await tx`select setval(${seq.sequence}::regclass, 1, false)`;
      sequences.push({ name: seq.name, next: 1 });
    } else {
      await tx`select setval(${seq.sequence}::regclass, ${top}::bigint)`;
      sequences.push({ name: seq.name, next: Number(BigInt(top) + 1n) });
    }
  }
  return { kind: "ok", tables, sequences };
}

function ownershipError(error: unknown): boolean {
  return error instanceof postgres.PostgresError && error.code === "42501";
}

export async function restoreBackup(
  url: string,
  file: string,
  read: HeaderRead,
): Promise<RestoreResult> {
  const stream = gunzipped(file);
  const source = lines(stream)[Symbol.asyncIterator]();
  const sql = sessionFor(url);
  try {
    const first = await source.next();
    if (first.done === true || !first.value.equals(read.line))
      throw new BackupCopyFailed(`${file} changed while it was read`);
    return await sql.begin((tx) => restoreInto(tx, source, read.header));
  } catch (error) {
    if (error instanceof Refused) return error.result;
    if (error instanceof Damaged)
      throw new BackupCopyFailed(`the file is damaged: ${error.message}`);
    if (ownershipError(error))
      throw new BackupCopyFailed(
        "the restoring role does not own the tables",
        true,
      );
    if (error instanceof postgres.PostgresError)
      throw new BackupCopyFailed(
        `the server refused the restore: ${error.message}`,
      );
    throw error;
  } finally {
    stream.destroy();
    await sql.end();
  }
}
