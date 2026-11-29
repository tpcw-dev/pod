import { dirname } from "node:path";
import {
  checkBinaries,
  connectionUrl,
  LocalServerRefused,
  startServer,
  type ServerRefusal,
} from "../adapters/local-postgres/server.ts";
import { connect, type Connection } from "../adapters/postgres/connection.ts";
import { PodError, usageError } from "./errors.ts";
import {
  databaseKind,
  databaseUrl,
  type HostSettings,
} from "./host-profile.ts";

export function refusalError(refusal: ServerRefusal): PodError {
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
    case "uninitialised":
      return usageError(`no local database is initialised in ${refusal.dir}`, [
        "pod db start",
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

export async function onLocalServer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof LocalServerRefused) throw refusalError(error.refusal);
    throw error;
  }
}

export function localHostId(settings: HostSettings): string | null {
  return databaseKind(settings).kind === "local" ? settings.hostId : null;
}

export async function databaseUrlFor(
  settings: HostSettings,
  { initialise }: { initialise: boolean },
): Promise<string> {
  if (databaseKind(settings).kind === "url") return databaseUrl(settings);
  return onLocalServer(async () => {
    await startServer(settings.dbDir, { initialise });
    return connectionUrl(settings.dbDir);
  });
}

export async function openDatabase(
  settings: HostSettings,
): Promise<Connection> {
  return connect(await databaseUrlFor(settings, { initialise: false }));
}

export async function checkDatabase(settings: HostSettings): Promise<void> {
  if (databaseKind(settings).kind === "url") {
    databaseUrl(settings);
    return;
  }
  await onLocalServer(checkBinaries);
}
