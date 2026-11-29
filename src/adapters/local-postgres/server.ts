import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

export type ServerStatus =
  | { state: "uninitialised" }
  | { state: "stopped"; port: number }
  | { state: "running"; port: number; pid: number; version: string };

export interface LiveStatus {
  state: "running";
  port: number;
  pid: number;
}

export type ServerRefusal =
  | { kind: "unsupported_platform"; platform: string }
  | { kind: "root" }
  | { kind: "not_installed"; pkg: string }
  | { kind: "not_a_directory"; path: string }
  | { kind: "uninitialised"; dir: string }
  | { kind: "connection_unreadable"; path: string }
  | { kind: "init_failed"; log: string }
  | { kind: "start_failed"; log: string }
  | { kind: "stop_failed"; log: string };

export class LocalServerRefused extends Error {
  constructor(readonly refusal: ServerRefusal) {
    super(refusal.kind);
  }
}

export interface LocalServerFiles {
  dir: string;
  data: string;
  log: string;
  connection: string;
}

interface Binaries {
  initdb: string;
  pg_ctl: string;
  postgres: string;
}

interface Connection {
  port: number;
  password: string;
}

const host = "127.0.0.1";
const startWaitMs = 60_000;
const pollMs = 200;
const connectionIdFile = "pod-connection-id";
const packages: Record<string, string> = {
  "darwin-arm64": "@embedded-postgres/darwin-arm64",
  "linux-x64": "@embedded-postgres/linux-x64",
};

export function serverFiles(dir: string): LocalServerFiles {
  return {
    dir,
    data: join(dir, "data"),
    log: join(dir, "server.log"),
    connection: join(dir, "connection"),
  };
}

export function platformPackage(platform: string, arch: string): string | null {
  return packages[`${platform}-${arch}`] ?? null;
}

export function hostRefusal(
  platform: string,
  arch: string,
  uid: number | undefined,
): ServerRefusal | null {
  if (platformPackage(platform, arch) === null)
    return { kind: "unsupported_platform", platform: `${platform}-${arch}` };
  if (uid === 0) return { kind: "root" };
  return null;
}

export function postmasterReady(pidFile: string): boolean {
  return pidFile.split("\n")[7]?.trim() === "ready";
}

async function binaries(): Promise<Binaries> {
  const refusal = hostRefusal(
    process.platform,
    process.arch,
    process.getuid?.(),
  );
  if (refusal !== null) throw new LocalServerRefused(refusal);
  const pkg = platformPackage(process.platform, process.arch) ?? "";
  try {
    return (await import(pkg)) as Binaries;
  } catch {
    throw new LocalServerRefused({ kind: "not_installed", pkg });
  }
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function checkDir(dir: string): Promise<boolean> {
  try {
    if (!(await stat(dir)).isDirectory())
      throw new LocalServerRefused({ kind: "not_a_directory", path: dir });
    return true;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
    return false;
  }
}

async function prepareDir(dir: string): Promise<void> {
  if (!(await checkDir(dir)))
    await mkdir(dir, { recursive: true, mode: 0o700 });
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], input?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code !== null) return resolve({ code, stdout, stderr });
      reject(new Error(`${file} was killed by ${String(signal)}`));
    });
    if (input !== undefined) {
      // A child that exits before reading its input closes the pipe; its exit
      // code reports the failure, so the write error is not one.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, host, resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  if (address === null || typeof address === "string")
    throw new Error("could not read a free port");
  return address.port;
}

function parseConnection(text: string): Connection | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const { port, password } = (value ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(port) || typeof password !== "string") return null;
  return { port: port as number, password };
}

async function readConnection(files: LocalServerFiles): Promise<Connection> {
  let text: string;
  try {
    text = await readFile(files.connection, "utf8");
  } catch {
    throw unreadableConnection(files);
  }
  const connection = parseConnection(text);
  if (connection === null) throw unreadableConnection(files);
  return connection;
}

function unreadableConnection(files: LocalServerFiles): LocalServerRefused {
  return new LocalServerRefused({
    kind: "connection_unreadable",
    path: files.connection,
  });
}

const stagingPrefixes = ["connection.init-", "pwfile.init-"];

async function removeStaleStaging(
  files: LocalServerFiles,
  keep: string,
): Promise<void> {
  for (const name of await readdir(files.dir)) {
    const prefix = stagingPrefixes.find((item) => name.startsWith(item));
    if (prefix === undefined || name.slice(prefix.length) === keep) continue;
    await rm(join(files.dir, name), { force: true });
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function recordedId(files: LocalServerFiles): Promise<string> {
  let id: string;
  try {
    id = (await readFile(join(files.data, connectionIdFile), "utf8")).trim();
  } catch {
    throw unreadableConnection(files);
  }
  if (!uuid.test(id)) throw unreadableConnection(files);
  return id;
}

export async function placeConnection(files: LocalServerFiles): Promise<void> {
  const id = await recordedId(files).catch(() => null);
  if (id !== null) {
    try {
      await rename(join(files.dir, `connection.init-${id}`), files.connection);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
  }
  if (!(await exists(files.connection))) throw unreadableConnection(files);
  await removeStaleStaging(files, id ?? "");
}

async function runLogged(
  log: string,
  file: string,
  args: string[],
  input?: string,
): Promise<boolean> {
  const result = await run(file, args, input);
  await appendFile(log, result.stdout + result.stderr, { mode: 0o600 });
  return result.code === 0;
}

async function initialise(
  files: LocalServerFiles,
  bin: Binaries,
): Promise<void> {
  const id = randomUUID();
  const tmp = join(files.dir, `data.init-${id}`);
  const pwfile = join(files.dir, `pwfile.init-${id}`);
  const staging = join(files.dir, `connection.init-${id}`);
  const log = join(files.dir, `init.log.${id}`);
  const password = randomBytes(32).toString("base64url");
  const port = await freePort();
  let renamed = false;
  try {
    await writeFile(staging, JSON.stringify({ port, password }), {
      mode: 0o600,
      flag: "wx",
    });
    await writeFile(pwfile, `${password}\n`, { mode: 0o600, flag: "wx" });
    await (await open(log, "wx", 0o600)).close();
    const initdb = await runLogged(log, bin.initdb, [
      "-D",
      tmp,
      "-U",
      "pod",
      `--pwfile=${pwfile}`,
      "-A",
      "scram-sha-256",
      "-E",
      "UTF8",
      "--no-locale",
    ]);
    if (!initdb) throw new Error("initdb failed");
    await appendFile(
      join(tmp, "postgresql.auto.conf"),
      `listen_addresses = '${host}'\nport = ${port}\nunix_socket_directories = ''\n`,
    );
    await writeFile(join(tmp, connectionIdFile), `${id}\n`, { mode: 0o600 });
    const created = await runLogged(
      log,
      bin.postgres,
      ["--single", "-D", tmp, "postgres"],
      "CREATE DATABASE pod\n",
    );
    if (!created) throw new Error("CREATE DATABASE failed");
    try {
      await rename(tmp, files.data);
      renamed = true;
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes(errnoCode(error) ?? ""))
        throw error;
    }
    await rm(log, { force: true });
  } catch {
    if (!(await exists(files.data))) {
      await rename(log, join(files.dir, "init.log")).catch(() => undefined);
      throw new LocalServerRefused({
        kind: "init_failed",
        log: join(files.dir, "init.log"),
      });
    }
    await rm(log, { force: true });
  } finally {
    await rm(pwfile, { force: true });
    if (!renamed) {
      await rm(tmp, { recursive: true, force: true });
      await rm(staging, { force: true });
    }
  }
}

function pidOf(stdout: string): number | null {
  const match = /PID: (\d+)/.exec(stdout);
  return match?.[1] === undefined ? null : Number(match[1]);
}

async function versionOf(bin: Binaries): Promise<string> {
  const { stdout } = await run(bin.postgres, ["--version"]);
  return /PostgreSQL\) (\S+)/.exec(stdout)?.[1] ?? "unknown";
}

async function readPidFile(files: LocalServerFiles): Promise<string | null> {
  try {
    return await readFile(join(files.data, "postmaster.pid"), "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

type Probe =
  | { kind: "uninitialised" }
  | { kind: "absent"; port: number }
  | { kind: "not_ready"; port: number }
  | LiveStatus;

async function probe(files: LocalServerFiles, bin: Binaries): Promise<Probe> {
  if (!(await exists(files.data))) return { kind: "uninitialised" };
  await placeConnection(files);
  const connection = await readConnection(files);
  const status = await run(bin.pg_ctl, ["status", "-D", files.data]);
  if (status.code === 4) return { kind: "uninitialised" };
  if (status.code === 3) return { kind: "absent", port: connection.port };
  if (status.code !== 0)
    throw new LocalServerRefused({ kind: "start_failed", log: files.log });
  const pidFile = await readPidFile(files);
  const pid = pidOf(status.stdout);
  if (pidFile === null || pid === null || !postmasterReady(pidFile))
    return { kind: "not_ready", port: connection.port };
  const port = Number(pidFile.split("\n")[3]);
  return {
    state: "running",
    pid,
    port: Number.isInteger(port) && port > 0 ? port : connection.port,
  };
}

export async function serverStatus(dir: string): Promise<ServerStatus> {
  const bin = await binaries();
  if (!(await checkDir(dir))) return { state: "uninitialised" };
  const probed = await probe(serverFiles(dir), bin);
  if ("state" in probed) return { ...probed, version: await versionOf(bin) };
  if (probed.kind === "uninitialised") return { state: "uninitialised" };
  return { state: "stopped", port: probed.port };
}

export async function serverVersion(): Promise<string> {
  return versionOf(await binaries());
}

export async function checkBinaries(): Promise<void> {
  await binaries();
}

export async function connectionUrl(dir: string): Promise<string> {
  const files = serverFiles(dir);
  await placeConnection(files);
  const { port, password } = await readConnection(files);
  return `postgres://pod:${encodeURIComponent(password)}@${host}:${port}/pod`;
}

async function waitUntilRunning(
  files: LocalServerFiles,
  bin: Binaries,
): Promise<LiveStatus | null> {
  const deadline = Date.now() + startWaitMs;
  for (;;) {
    const probed = await probe(files, bin);
    if ("state" in probed) return probed;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function startServer(
  dir: string,
  { initialise: create = true }: { initialise?: boolean } = {},
): Promise<{ started: boolean; status: LiveStatus }> {
  const bin = await binaries();
  const files = serverFiles(dir);
  if (!create && !((await checkDir(dir)) && (await exists(files.data))))
    throw new LocalServerRefused({ kind: "uninitialised", dir });
  await prepareDir(dir);
  if (!(await exists(files.data))) await initialise(files, bin);
  const before = await probe(files, bin);
  if ("state" in before) return { started: false, status: before };
  const result = await run(bin.pg_ctl, [
    "start",
    "-w",
    "-D",
    files.data,
    "-l",
    files.log,
  ]);
  const status = await waitUntilRunning(files, bin);
  if (status === null)
    throw new LocalServerRefused({ kind: "start_failed", log: files.log });
  return { started: result.code === 0, status };
}

export async function stopServer(dir: string): Promise<{ stopped: boolean }> {
  const bin = await binaries();
  if (!(await checkDir(dir))) return { stopped: false };
  const files = serverFiles(dir);
  const before = await probe(files, bin);
  if (!("state" in before) && before.kind !== "not_ready")
    return { stopped: false };
  const result = await run(bin.pg_ctl, [
    "stop",
    "-m",
    "fast",
    "-w",
    "-D",
    files.data,
  ]);
  if (result.code === 0) return { stopped: true };
  if ("state" in (await probe(files, bin)))
    throw new LocalServerRefused({ kind: "stop_failed", log: files.log });
  return { stopped: false };
}
