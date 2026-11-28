import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  LocalServerRefused,
  serverStatus,
  startServer,
  stopServer,
  type ServerRefusal,
  type ServerStatus,
} from "../adapters/local-postgres/server.ts";
import { migrate } from "../adapters/postgres/migrate.ts";
import { PodError, usageError } from "./errors.ts";
import { databaseUrl, readHostProfile } from "./host-profile.ts";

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
  const url = databaseUrl(readHostProfile());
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
export const DbStatusOutput = z.object({
  state: DbState,
  dir: z.string(),
  url: z.string().nullable(),
  port: z.int().nullable(),
  version: z.string().nullable(),
  pid: z.int().nullable(),
});
export const DbStartOutput = DbStatusOutput.extend({ started: z.boolean() });
export const DbStopOutput = z.object({
  stopped: z.boolean(),
  state: DbState,
  dir: z.string(),
});
type DbStatus = z.infer<typeof DbStatusOutput>;

function refusalError(refusal: ServerRefusal): PodError {
  switch (refusal.kind) {
    case "unsupported_platform":
      return usageError(
        `pod db runs on macOS arm64 and Linux x64, not ${refusal.platform}`,
        ["run pod db on macOS arm64 or Linux x64"],
      );
    case "root":
      return usageError("Postgres does not run as root", [
        "run pod as a user other than root",
      ]);
    case "not_installed":
      return usageError(`${refusal.pkg} is not installed`, ["pnpm install"]);
    case "not_a_directory":
      return usageError(`${refusal.path} is not a directory`, [
        `move ${refusal.path} aside, or set db.dir in the host profile`,
      ]);
    case "connection_unreadable":
      return new PodError("failed", 1, `${refusal.path} is unreadable`, [
        `read ${refusal.path}`,
      ]);
    case "init_failed":
      return new PodError(
        "failed",
        1,
        `initialising ${dirname(refusal.log)} failed`,
        [`read ${refusal.log}`],
      );
    case "start_failed":
      return new PodError("failed", 1, "the Postgres server did not start", [
        `read ${refusal.log}`,
      ]);
    case "stop_failed":
      return new PodError("failed", 1, "the Postgres server did not stop", [
        `read ${refusal.log}`,
      ]);
  }
}

async function onServer<T>(work: (dir: string) => Promise<T>): Promise<T> {
  try {
    return await work(readHostProfile().dbDir);
  } catch (error) {
    if (error instanceof LocalServerRefused) throw refusalError(error.refusal);
    throw error;
  }
}

function describe(dir: string, status: ServerStatus): DbStatus {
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
    return { ...describe(dir, status), started };
  });
}

export function dbStatus(): Promise<DbStatus> {
  return onServer(async (dir) => describe(dir, await serverStatus(dir)));
}

export function dbStop(): Promise<z.infer<typeof DbStopOutput>> {
  return onServer(async (dir) => {
    const { stopped } = await stopServer(dir);
    const { state } = await serverStatus(dir);
    return { stopped, state, dir };
  });
}
