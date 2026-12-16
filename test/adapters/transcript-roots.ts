import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  fsTranscriptFinder,
  type HarnessRoots,
} from "../../src/adapters/transcripts/finder.ts";
import type { TranscriptFinder } from "../../src/core/ports/transcript-finder.ts";

export function transcriptRoots(): HarnessRoots {
  const base = mkdtempSync(join(tmpdir(), "pod-transcripts-"));
  return { claude: join(base, "claude"), grok: join(base, "grok") };
}

export function emptyFinder(): TranscriptFinder {
  return fsTranscriptFinder(transcriptRoots());
}

export function claudeFolder(roots: HarnessRoots, worktree: string): string {
  return join(roots.claude, worktree.replace(/[^A-Za-z0-9]/g, "-"));
}

export function grokFolder(roots: HarnessRoots, worktree: string): string {
  return join(roots.grok, encodeURIComponent(worktree));
}

export function writeLines(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    lines
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n") + "\n",
  );
}

export const claude = {
  lastPrompt: { type: "last-prompt", lastPrompt: "hello" },
  attachment: (text: string) => ({ type: "attachment", attachment: { text } }),
  meta: (text: string) => ({
    type: "user",
    isMeta: true,
    message: { role: "user", content: text },
  }),
  prompt: (text: string) => ({
    type: "user",
    message: { role: "user", content: text },
  }),
  blocks: (text: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  }),
};

export const grok = {
  system: { type: "system", content: "you are grok" },
  userInfo: {
    type: "user",
    content: [{ type: "text", text: "<user_info>os</user_info>" }],
  },
  synthetic: (text: string) => ({
    type: "user",
    synthetic_reason: "reminder",
    content: [{ type: "text", text }],
  }),
  prompt: (text: string) => ({
    type: "user",
    prompt_index: 0,
    content: [{ type: "text", text }],
  }),
};

export function claudeSession(
  roots: HarnessRoots,
  worktree: string,
  id: string,
  lines: readonly unknown[],
): string {
  const path = join(claudeFolder(roots, worktree), `${id}.jsonl`);
  writeLines(path, lines);
  return path;
}

export function grokSession(
  roots: HarnessRoots,
  worktree: string,
  id: string,
  lines: readonly unknown[],
): string {
  const path = join(grokFolder(roots, worktree), id, "chat_history.jsonl");
  writeLines(path, lines);
  return path;
}
