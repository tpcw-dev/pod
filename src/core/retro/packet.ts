import { z } from "zod";
import type { Dispatch, Run } from "../domain/ledger.ts";
import type { TranscriptLine } from "../domain/retro.ts";
import { dispatchWorktree } from "../dispatch/retry.ts";
import { storedLocator, transcriptPath } from "../dispatch/transcript.ts";
import type {
  TranscriptFind,
  TranscriptFinder,
} from "../ports/transcript-finder.ts";

export interface PacketPr {
  number: number;
  state: string | null;
  merge_commit: string | null;
}

export interface PacketInput {
  run: Run;
  dispatches: readonly Dispatch[];
  prs: readonly PacketPr[];
  templates: Readonly<Record<string, string>>;
  finds: ReadonlyMap<string, TranscriptFind>;
}

const Launched = z.looseObject({ agent: z.string().min(1) });

function launchAgent(effectiveLaunch: unknown): string | null {
  return Launched.safeParse(effectiveLaunch).data?.agent ?? null;
}

export async function findTranscripts(
  dispatches: readonly Dispatch[],
  finder: TranscriptFinder,
): Promise<Map<string, TranscriptFind>> {
  const finds = new Map<string, TranscriptFind>();
  for (const dispatch of dispatches) {
    if (storedLocator(dispatch.effective_launch) !== null) continue;
    const harness = launchAgent(dispatch.effective_launch);
    const worktree = dispatchWorktree(dispatch);
    if (harness === null || worktree === null) continue;
    finds.set(
      dispatch.dispatch_id,
      await finder.find({
        harness,
        worktree,
        dispatchId: dispatch.dispatch_id,
      }),
    );
  }
  return finds;
}

function foundLine(
  dispatch: Dispatch,
  find: TranscriptFind | null,
): TranscriptLine {
  const base = {
    dispatch_id: dispatch.dispatch_id,
    harness: launchAgent(dispatch.effective_launch),
    session_id: null,
    path: null,
  };
  switch (find?.kind) {
    case "found":
      return {
        ...base,
        session_id: find.session_id,
        path: find.path,
        status: "resolved",
      };
    case "many":
      return { ...base, status: "unresolved", matches: find.count };
    default:
      return { ...base, status: "absent" };
  }
}

export function transcriptLine(
  dispatch: Dispatch,
  templates: Readonly<Record<string, string>>,
  find: TranscriptFind | null,
): TranscriptLine {
  const locator = storedLocator(dispatch.effective_launch);
  if (locator === null) return foundLine(dispatch, find);
  const path = transcriptPath(templates, locator);
  return {
    dispatch_id: dispatch.dispatch_id,
    harness: locator.harness,
    session_id: locator.session_id,
    path,
    status: path === null ? "unresolved" : "resolved",
  };
}

function describe(line: TranscriptLine): string {
  switch (line.status) {
    case "resolved":
      return line.path ?? "";
    case "unresolved":
      return line.matches === undefined
        ? `${line.harness} ${line.session_id}, no path for this harness on this host`
        : `${line.harness}, ${line.matches} sessions in this worktree name this Dispatch`;
    case "absent":
      return line.harness === null
        ? "absent, no harness is recorded for this Dispatch"
        : `absent, ${line.harness} wrote no session for this Dispatch on this host`;
  }
}

export function retroPacket(input: PacketInput): {
  text: string;
  transcripts: TranscriptLine[];
} {
  const { run, dispatches, prs, templates, finds } = input;
  const rows = dispatches.map((row) => ({
    row,
    line: transcriptLine(row, templates, finds.get(row.dispatch_id) ?? null),
  }));
  const manifests = [
    ...new Set(dispatches.flatMap((row) => row.manifest_id ?? [])),
  ];
  const text = [
    `Retro for Run ${run.run_id}, Story ${run.story_provider}:${run.story_external_id}.`,
    `Tracker record: story:${run.story_external_id} (${run.story_provider})`,
    `Evidence manifests: ${manifests.length === 0 ? "none" : manifests.join(" ")}`,
    `Merged PRs: ${
      prs.length === 0
        ? "none"
        : prs
            .map(
              (pr) =>
                `pr:${pr.number} ${pr.state ?? "unread"} ${pr.merge_commit ?? "none"}`,
            )
            .join("; ")
    }`,
    "Transcripts:",
    ...rows.map(
      ({ row, line }) =>
        `- ${row.dispatch_id} ${row.role} ${row.seat}: ${describe(line)}`,
    ),
    `Return findings as a YAML list for \`pod retro record FILE --run ${run.run_id}\`: text, expected, area, evidence_refs (transcript:<dispatch_id>:<line>, or a manifest, pr, or story reference), wording.`,
  ].join("\n");
  return { text, transcripts: rows.map(({ line }) => line) };
}
