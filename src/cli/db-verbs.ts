import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  serverStatus,
  serverVersion,
  startServer,
  stopServer,
  type ServerStatus,
} from "../adapters/local-postgres/server.ts";
import { migrate } from "../adapters/postgres/migrate.ts";
import { databaseUrlFor, onLocalServer } from "./database.ts";
import { PodError } from "./errors.ts";
import { databaseKind, readHostProfile } from "./host-profile.ts";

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
  const url = await databaseUrlFor(readHostProfile(), { initialise: true });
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
export const DbStatusOutput = ServerOutput.extend({
  kind: z.enum(["url", "local"]),
  kind_reason: z.enum(["profile", "url_env", "credential", "default"]),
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
  const { kind, reason } = databaseKind(readHostProfile());
  return { ...server, kind, kind_reason: reason };
}

export function dbStop(): Promise<z.infer<typeof DbStopOutput>> {
  return onServer(async (dir) => {
    const { stopped } = await stopServer(dir);
    const { state } = await serverStatus(dir);
    return { stopped, state, dir };
  });
}
