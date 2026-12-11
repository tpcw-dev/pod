import { posix } from "node:path";
import { candidateSha } from "../gate/receipt.ts";
import type { Repo } from "../ports/db.ts";
import type { RepoReader } from "../ports/repo-reader.ts";
import type { StoryRef } from "../ports/tracker.ts";

export interface Overlap {
  story: string;
  run_id: string;
  path: string;
}

export interface OverlapUnread {
  story: string;
  run_id: string;
  reason: string;
}

function normalised(named: string): string {
  return posix.normalize(named).replace(/\/+$/, "");
}

export function sharedPaths(
  named: readonly string[],
  changed: readonly string[],
): string[] {
  const names = named.map(normalised);
  const found: string[] = [];
  for (const path of changed)
    if (
      !found.includes(path) &&
      names.some((name) => path === name || path.startsWith(`${name}/`))
    )
      found.push(path);
  return found;
}

export async function overlapsOf(
  db: Repo,
  reader: RepoReader,
  input: {
    story: StoryRef;
    repo: string;
    base: string;
    files: readonly string[];
  },
): Promise<{ overlap: Overlap[]; unread: OverlapUnread[] }> {
  const overlap: Overlap[] = [];
  const unread: OverlapUnread[] = [];
  if (input.files.length === 0) return { overlap, unread };
  for (const run of await db.listOpenRuns()) {
    if (
      run.story_provider === input.story.provider &&
      run.story_external_id === input.story.external_id
    )
      continue;
    const story = `story:${run.story_external_id}`;
    const head = await candidateSha(db, run.run_id);
    if (head === null) {
      unread.push({ story, run_id: run.run_id, reason: "no pushed head" });
      continue;
    }
    const changed = await reader.changedFiles(input.repo, input.base, head);
    if (changed === null) {
      unread.push({
        story,
        run_id: run.run_id,
        reason: `head ${head.slice(0, 7)} not in ${input.repo}`,
      });
      continue;
    }
    for (const path of sharedPaths(input.files, changed))
      overlap.push({ story, run_id: run.run_id, path });
  }
  return { overlap, unread };
}

export function overlapLine(row: Overlap): string {
  return `overlap: ${row.story} ${row.path} (run ${row.run_id})`;
}

export function unreadLine(row: OverlapUnread): string {
  return `overlap unread: ${row.story} run ${row.run_id}: ${row.reason}`;
}
