import { readFileSync } from "node:fs";
import { ok, type TempEntry } from "../orca/temp-fixtures.ts";

export const oldHandle = "term_138f909e-aaa2-496c-97ea-796ec49e4fb8";
export const newHandle = "term_new";
export const requestId = "77777777-7777-4777-8777-777777777777";

export function orcaRun(handle: string | null, generation: number) {
  return {
    run: {
      id: "run_1",
      objective: "Pod Run for story:S-1",
      coordinator_handle: handle,
      consumer_generation: generation,
      legacy: 0,
    },
  };
}

function recordedStdout(path: string): string {
  return (JSON.parse(readFileSync(path, "utf8")) as { stdout: string }).stdout;
}

const recorded = {
  runShow: recordedStdout("test/db/takeover-unsafe/001-run-show.json"),
  open: recordedStdout("test/db/takeover-unsafe/002-terminal-show.json"),
  closed: recordedStdout(
    "fixtures/orca/two-coordinator-handoff/006-terminal-show.json",
  ),
};

export const runShow = (handle: string | null = oldHandle): TempEntry =>
  handle === oldHandle
    ? { verb: "run-show", argv: ["--id", "run_1"], stdout: recorded.runShow }
    : ok("run-show", orcaRun(handle, 1), ["--id", "run_1"]);

export function terminal(handle: string, open: boolean): TempEntry {
  if (handle === oldHandle)
    return {
      verb: "terminal-show",
      argv: ["--terminal", handle],
      stdout: open ? recorded.open : recorded.closed,
    };
  return ok(
    "terminal-show",
    {
      terminal: {
        handle,
        connected: open,
        writable: open,
        exitCause: open ? null : { kind: "operator_close" },
      },
    },
    ["--terminal", handle],
  );
}

export const staleHandle = (handle: string): TempEntry => ({
  verb: "terminal-show",
  argv: ["--terminal", handle],
  exitCode: 1,
  stdout: readFileSync(
    "test/db/takeover-unsafe/terminal-show-missing.stdout",
    "utf8",
  ),
});

export const runUse = (from = newHandle) =>
  ok(
    "run-use",
    {
      ...orcaRun(from, 2),
      mutation: { requestId, replayed: false },
    },
    ["--id", "run_1", "--from", from],
  );
