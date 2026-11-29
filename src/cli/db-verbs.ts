import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import {
  connectionUrl,
  serverStatus,
  serverVersion,
  startServer,
  stopServer,
  type ServerStatus,
} from "../adapters/local-postgres/server.ts";
import {
  BackupCopyFailed,
  BackupExists,
  BackupFileInvalid,
  BackupUnreadable,
  BackupVersionUnsupported,
  readBackupHeader,
  restoreBackup,
  writeBackup,
  type HeaderRead,
} from "../adapters/postgres/backup.ts";
import { connect } from "../adapters/postgres/connection.ts";
import {
  appliedHashes,
  journalHashes,
  migrate,
} from "../adapters/postgres/migrate.ts";
import { revisionRef } from "../core/config/apply.ts";
import { otherHostRevisions } from "../core/config/host.ts";
import { scopeText } from "../core/config/mirror.ts";
import { databaseUrlFor, onLocalServer } from "./database.ts";
import { PodError, usageError } from "./errors.ts";
import {
  databaseKind,
  podHome,
  readHostProfile,
  type HostSettings,
} from "./host-profile.ts";

export function migrationsFolder(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const folder = join(dir, "db", "migrations");
    if (existsSync(join(folder, "meta", "_journal.json"))) return folder;
    const up = dirname(dir);
    if (up === dir)
      throw new Error("db/migrations/meta/_journal.json not found");
    dir = up;
  }
}

export const DbMigrateInput = z.strictObject({ args: z.tuple([]) });
export const DbMigrateOutput = z.object({ journal: z.int(), applied: z.int() });

export async function dbMigrate(): Promise<z.infer<typeof DbMigrateOutput>> {
  return migrateOrRefuse(
    await databaseUrlFor(readHostProfile(), { initialise: true }),
  );
}

async function migrateOrRefuse(
  url: string,
): Promise<z.infer<typeof DbMigrateOutput>> {
  const result = await migrate(url, migrationsFolder());
  if (result.kind === "journal_mismatch")
    throw new PodError(
      "journal_mismatch",
      3,
      "the applied-migrations table holds migrations the journal lacks",
      [
        ...result.unknown.map((hash) => `unknown applied migration ${hash}`),
        "git log -- db/migrations",
      ],
    );
  return { journal: result.journal, applied: result.applied };
}

const DbState = z.enum(["uninitialised", "stopped", "running"]);
export const DbStartInput = z.strictObject({ args: z.tuple([]) });
export const DbStatusInput = z.strictObject({ args: z.tuple([]) });
export const DbStopInput = z.strictObject({ args: z.tuple([]) });
const ServerOutput = z.object({
  state: DbState,
  dir: z.string(),
  url: z.string().nullable(),
  port: z.int().nullable(),
  version: z.string().nullable(),
  pid: z.int().nullable(),
});
const OtherHost = z.object({
  ref: z.string(),
  scope: z.string(),
  host: z.string(),
});
export const DbStatusOutput = ServerOutput.extend({
  kind: z.enum(["url", "local"]),
  kind_reason: z.enum(["profile", "url_env", "credential", "default"]),
  other_hosts: z.array(OtherHost).nullable(),
});
export const DbStartOutput = ServerOutput.extend({ started: z.boolean() });
export const DbStopOutput = z.object({
  stopped: z.boolean(),
  state: DbState,
  dir: z.string(),
});
type ServerDescription = z.infer<typeof ServerOutput>;

function onServer<T>(work: (dir: string) => Promise<T>): Promise<T> {
  return onLocalServer(() => work(readHostProfile().dbDir));
}

function describe(dir: string, status: ServerStatus): ServerDescription {
  const url = (port: number) => `postgres://pod@127.0.0.1:${port}/pod`;
  switch (status.state) {
    case "uninitialised":
      return {
        state: status.state,
        dir,
        url: null,
        port: null,
        version: null,
        pid: null,
      };
    case "stopped":
      return {
        state: status.state,
        dir,
        url: url(status.port),
        port: null,
        version: null,
        pid: null,
      };
    case "running":
      return {
        state: status.state,
        dir,
        url: url(status.port),
        port: status.port,
        version: status.version,
        pid: status.pid,
      };
  }
}

export function dbStart(): Promise<z.infer<typeof DbStartOutput>> {
  return onServer(async (dir) => {
    const { started, status } = await startServer(dir);
    const version = await serverVersion();
    return { ...describe(dir, { ...status, version }), started };
  });
}

export async function dbStatus(): Promise<z.infer<typeof DbStatusOutput>> {
  const server = await onServer(async (dir) =>
    describe(dir, await serverStatus(dir)),
  );
  const settings = readHostProfile();
  const { kind, reason } = databaseKind(settings);
  const other_hosts =
    kind === "local" && server.state === "running"
      ? await otherHostsOnServer(settings)
      : null;
  return { ...server, kind, kind_reason: reason, other_hosts };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((each, i) => each === b[i]);
}

function byRefThenHost(
  a: z.infer<typeof OtherHost>,
  b: z.infer<typeof OtherHost>,
): number {
  if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
  return a.host < b.host ? -1 : a.host > b.host ? 1 : 0;
}

function otherHostsOnServer(
  settings: HostSettings,
): Promise<z.infer<typeof OtherHost>[] | null> {
  return onLocalServer(async () => {
    const connection = connect(await connectionUrl(settings.dbDir));
    try {
      const applied = await appliedHashes(connection.sql);
      if (!sameList(applied, journalHashes(migrationsFolder()))) return null;
      const found = await otherHostRevisions(connection.db, settings.hostId);
      return found
        .map(({ revision, host }) => ({
          ref: revisionRef(revision),
          scope: scopeText(revision),
          host,
        }))
        .sort(byRefThenHost);
    } finally {
      await connection.close();
    }
  });
}

export function dbStop(): Promise<z.infer<typeof DbStopOutput>> {
  return onServer(async (dir) => {
    const { stopped } = await stopServer(dir);
    const { state } = await serverStatus(dir);
    return { stopped, state, dir };
  });
}

const TableRows = z.object({ name: z.string(), rows: z.int() });
export const DbBackupInput = z.strictObject({ args: z.tuple([]) });
export const DbBackupOutput = z.object({
  file: z.string(),
  bytes: z.int(),
  kind: z.enum(["url", "local"]),
  journal: z.int(),
  tables: z.array(TableRows),
});
export const DbRestoreInput = z.strictObject({ args: z.tuple([z.string()]) });
export const DbRestoreOutput = z.object({
  file: z.string(),
  kind: z.enum(["url", "local"]),
  journal: z.int(),
  migrated: z.int(),
  tables: z.array(TableRows),
  sequences: z.array(z.object({ name: z.string(), next: z.int() })),
});

function backupFailed(error: BackupCopyFailed): PodError {
  return new PodError("failed", 1, error.message, [
    "no backup file was written; run pod db backup again",
  ]);
}

function restoreFailed(error: BackupCopyFailed): PodError {
  return new PodError(
    "failed",
    1,
    error.message,
    error.ownership
      ? ["restore as the role that owns the tables"]
      : [
          "the target holds no restored row; run pod db restore again with a whole file",
        ],
  );
}

export async function dbBackup(): Promise<z.infer<typeof DbBackupOutput>> {
  const settings = readHostProfile();
  const { kind } = databaseKind(settings);
  const url = await databaseUrlFor(settings, { initialise: false });
  const dir = join(podHome(), "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  try {
    const written = await writeBackup(url, {
      dir,
      kind,
      podVersion: pkg.version,
      now: new Date(),
    });
    return { ...written, kind };
  } catch (error) {
    if (error instanceof BackupExists)
      throw new PodError("failed", 1, error.message, [
        "run pod db backup again after a second",
      ]);
    if (error instanceof BackupCopyFailed) throw backupFailed(error);
    throw error;
  }
}

async function readHeader(file: string): Promise<HeaderRead> {
  try {
    return await readBackupHeader(file);
  } catch (error) {
    if (error instanceof BackupUnreadable)
      throw usageError(error.message, ["pod db backup"]);
    if (error instanceof BackupVersionUnsupported)
      throw usageError(`${file} is ${error.message}`, ["pod db backup"]);
    if (error instanceof BackupFileInvalid)
      throw usageError(`${file} is not a pod backup: ${error.message}`, [
        "pod db backup",
      ]);
    throw error;
  }
}

export async function dbRestore(
  input: z.infer<typeof DbRestoreInput>,
): Promise<z.infer<typeof DbRestoreOutput>> {
  const file = resolve(input.args[0]);
  const read = await readHeader(file);
  const { header } = read;
  const known = journalHashes(migrationsFolder());
  if (header.journal.join(",") !== known.join(","))
    throw new PodError(
      "journal_mismatch",
      3,
      `${file} was written by a pod whose migrations differ from this one`,
      [
        `restore ${file} with pod ${header.pod_version}`,
        "then run pod db migrate with this pod",
      ],
    );
  const settings = readHostProfile();
  const { kind } = databaseKind(settings);
  const url = await databaseUrlFor(settings, { initialise: false });
  const { applied } = await migrateOrRefuse(url);
  let result;
  try {
    result = await restoreBackup(url, file, read);
  } catch (error) {
    if (error instanceof BackupCopyFailed) throw restoreFailed(error);
    throw error;
  }
  switch (result.kind) {
    case "not_empty":
      throw new PodError(
        "restore_target_not_empty",
        3,
        `the target database has rows in ${result.tables.slice(0, 5).join(", ")}`,
        [
          "restore into an empty database, or point POD_HOME or the profile at one",
        ],
      );
    case "schema_mismatch":
      throw new PodError(
        "journal_mismatch",
        3,
        `${result.table} differs between ${file} and the target database`,
        [
          `restore ${file} with pod ${header.pod_version}`,
          "then run pod db migrate with this pod",
        ],
      );
    case "ok":
      return {
        file,
        kind,
        journal: header.journal.length,
        migrated: applied,
        tables: result.tables,
        sequences: result.sequences,
      };
  }
}
