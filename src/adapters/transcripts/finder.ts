import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathSegment } from "../../core/domain/retro.ts";
import type {
  TranscriptFind,
  TranscriptFinder,
  TranscriptQuery,
} from "../../core/ports/transcript-finder.ts";

export interface HarnessRoots {
  claude: string;
  grok: string;
}

interface Session {
  id: string;
  file: string;
}

interface Layout {
  folder(worktree: string): string;
  sessions(folder: string): Promise<Session[]>;
  isPrompt(line: Record<string, unknown>): boolean;
  promptText(line: Record<string, unknown>): string;
}

export const readCap = 4 * 1024 * 1024;

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) =>
      typeof block === "object" &&
      block !== null &&
      "text" in block &&
      typeof block.text === "string"
        ? block.text
        : "",
    )
    .join("\n");
}

async function entries(folder: string) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

function claudeLayout(root: string): Layout {
  return {
    folder: (worktree) => join(root, worktree.replace(/[^A-Za-z0-9]/g, "-")),
    sessions: async (folder) =>
      (await entries(folder))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => ({
          id: entry.name.slice(0, -".jsonl".length),
          file: entry.name,
        })),
    isPrompt: (line) =>
      line["type"] === "user" &&
      line["isSidechain"] !== true &&
      line["isMeta"] !== true,
    promptText: (line) => {
      const message = line["message"];
      return typeof message === "object" && message !== null
        ? blockText((message as Record<string, unknown>)["content"])
        : "";
    },
  };
}

function grokLayout(root: string): Layout {
  return {
    folder: (worktree) => join(root, encodeURIComponent(worktree)),
    sessions: async (folder) => {
      const found: Session[] = [];
      for (const entry of await entries(folder)) {
        if (!entry.isDirectory()) continue;
        const file = join(entry.name, "chat_history.jsonl");
        const info = await stat(join(folder, file)).catch(() => null);
        if (info?.isFile() === true) found.push({ id: entry.name, file });
      }
      return found;
    },
    isPrompt: (line) => line["type"] === "user" && "prompt_index" in line,
    promptText: (line) => blockText(line["content"]),
  };
}

function parsed(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function firstPrompt(
  path: string,
  layout: Layout,
  cap: number,
): Promise<string | null> {
  const stream = createReadStream(path, { end: cap - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const text of lines) {
      const line = parsed(text);
      if (line !== null && layout.isPrompt(line))
        return layout.promptText(line);
    }
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function names(text: string, dispatchId: string): boolean {
  const escaped = dispatchId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(text);
}

export function fsTranscriptFinder(
  roots: HarnessRoots = {
    claude: join(homedir(), ".claude", "projects"),
    grok: join(homedir(), ".grok", "sessions"),
  },
  cap = readCap,
): TranscriptFinder {
  const layouts: Readonly<Record<string, Layout>> = {
    claude: claudeLayout(roots.claude),
    grok: grokLayout(roots.grok),
  };
  return {
    async find(query: TranscriptQuery): Promise<TranscriptFind> {
      const layout = Object.hasOwn(layouts, query.harness)
        ? layouts[query.harness]
        : undefined;
      if (layout === undefined) return { kind: "unknown_harness" };
      const folder = layout.folder(query.worktree);
      const matches: Session[] = [];
      for (const session of await layout.sessions(folder)) {
        if (!pathSegment(session.id)) continue;
        const prompt = await firstPrompt(
          join(folder, session.file),
          layout,
          cap,
        );
        if (prompt !== null && names(prompt, query.dispatchId))
          matches.push(session);
      }
      const [only] = matches;
      if (matches.length > 1) return { kind: "many", count: matches.length };
      if (only === undefined) return { kind: "none" };
      return {
        kind: "found",
        session_id: only.id,
        path: join(folder, only.file),
      };
    },
  };
}
