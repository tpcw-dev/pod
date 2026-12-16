import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fsTranscriptFinder } from "../../src/adapters/transcripts/finder.ts";
import {
  claude,
  claudeFolder,
  claudeSession,
  grok,
  grokFolder,
  grokSession,
  transcriptRoots,
} from "./transcript-roots.ts";

const worktree = "/Users/x/orca/workspaces/pod/tpc-1";
const id = "ctx_aaaaaaaaaaaa";
const preamble = (dispatch: string) =>
  `You are a dispatched worker.\n--task-id task_1 --dispatch-id ${dispatch} --outcome succeeded`;

function query(harness: string) {
  return { harness, worktree, dispatchId: id };
}

describe("fsTranscriptFinder", () => {
  test("claude: the one session whose first prompt names the Dispatch resolves with its id and path", async () => {
    const roots = transcriptRoots();
    const path = claudeSession(roots, worktree, "sess-a", [
      claude.lastPrompt,
      claude.attachment("no ids here"),
      claude.meta("caveat"),
      claude.prompt(preamble(id)),
    ]);
    claudeSession(roots, worktree, "sess-b", [
      claude.blocks(preamble("ctx_bbbbbbbbbbbb")),
    ]);
    expect(path).toBe(
      join(roots.claude, "-Users-x-orca-workspaces-pod-tpc-1", "sess-a.jsonl"),
    );
    expect(await fsTranscriptFinder(roots).find(query("claude"))).toEqual({
      kind: "found",
      session_id: "sess-a",
      path,
    });
  });

  test("claude: a prompt whose content is a block array matches", async () => {
    const roots = transcriptRoots();
    const path = claudeSession(roots, worktree, "sess-a", [
      claude.blocks(preamble(id)),
    ]);
    expect(await fsTranscriptFinder(roots).find(query("claude"))).toEqual({
      kind: "found",
      session_id: "sess-a",
      path,
    });
  });

  test("grok: the one session whose first prompt names the Dispatch resolves with chat_history.jsonl", async () => {
    const roots = transcriptRoots();
    const path = grokSession(roots, worktree, "01a2", [
      grok.system,
      grok.userInfo,
      grok.synthetic("reminder"),
      grok.prompt(preamble(id)),
    ]);
    expect(path).toBe(
      join(
        roots.grok,
        "%2FUsers%2Fx%2Forca%2Fworkspaces%2Fpod%2Ftpc-1",
        "01a2",
        "chat_history.jsonl",
      ),
    );
    expect(await fsTranscriptFinder(roots).find(query("grok"))).toEqual({
      kind: "found",
      session_id: "01a2",
      path,
    });
  });

  test("a session that names the id only after its first prompt, or before it outside a prompt, does not match", async () => {
    const roots = transcriptRoots();
    claudeSession(roots, worktree, "later", [
      claude.prompt(preamble("ctx_bbbbbbbbbbbb")),
      claude.prompt(`now look at ${id}`),
    ]);
    claudeSession(roots, worktree, "meta", [
      claude.meta(preamble(id)),
      claude.prompt("plain question"),
    ]);
    claudeSession(roots, worktree, "attach", [
      claude.attachment(preamble(id)),
      claude.prompt("plain question"),
    ]);
    grokSession(roots, worktree, "synthetic", [
      grok.synthetic(preamble(id)),
      grok.prompt("plain question"),
    ]);
    grokSession(roots, worktree, "userinfo", [
      { type: "user", content: [{ type: "text", text: preamble(id) }] },
      grok.prompt("plain question"),
    ]);
    const finder = fsTranscriptFinder(roots);
    expect(await finder.find(query("claude"))).toEqual({ kind: "none" });
    expect(await finder.find(query("grok"))).toEqual({ kind: "none" });
  });

  test("two sessions that name the Dispatch are many with the count", async () => {
    const roots = transcriptRoots();
    grokSession(roots, worktree, "one", [grok.prompt(preamble(id))]);
    grokSession(roots, worktree, "two", [grok.prompt(preamble(id))]);
    expect(await fsTranscriptFinder(roots).find(query("grok"))).toEqual({
      kind: "many",
      count: 2,
    });
  });

  test("a missing folder, an empty folder, and a folder of other Dispatches are none", async () => {
    const roots = transcriptRoots();
    const finder = fsTranscriptFinder(roots);
    expect(await finder.find(query("claude"))).toEqual({ kind: "none" });
    mkdirSync(claudeFolder(roots, worktree), { recursive: true });
    expect(await finder.find(query("claude"))).toEqual({ kind: "none" });
    claudeSession(roots, worktree, "other", [
      claude.prompt(preamble("ctx_bbbbbbbbbbbb")),
    ]);
    expect(await finder.find(query("claude"))).toEqual({ kind: "none" });
  });

  test("a harness with no layout is unknown_harness", async () => {
    const finder = fsTranscriptFinder(transcriptRoots());
    expect(await finder.find(query("codex"))).toEqual({
      kind: "unknown_harness",
    });
    expect(await finder.find(query("toString"))).toEqual({
      kind: "unknown_harness",
    });
  });

  test("the id matches only as a whole token", async () => {
    const roots = transcriptRoots();
    claudeSession(roots, worktree, "longer", [
      claude.prompt(preamble(`${id}b`)),
    ]);
    expect(await fsTranscriptFinder(roots).find(query("claude"))).toEqual({
      kind: "none",
    });
  });

  test("a prompt past the read cap does not match, and a malformed line before the prompt is skipped", async () => {
    const roots = transcriptRoots();
    claudeSession(roots, worktree, "far", [
      claude.attachment("x".repeat(2048)),
      claude.prompt(preamble(id)),
    ]);
    expect(await fsTranscriptFinder(roots, 1024).find(query("claude"))).toEqual(
      { kind: "none" },
    );

    const other = transcriptRoots();
    const path = claudeSession(other, worktree, "broken", [
      "{not json",
      claude.prompt(preamble(id)),
    ]);
    expect(await fsTranscriptFinder(other, 1024).find(query("claude"))).toEqual(
      { kind: "found", session_id: "broken", path },
    );
  });

  test("a claude subfolder and a grok entry that is a file are not sessions", async () => {
    const roots = transcriptRoots();
    const sub = join(claudeFolder(roots, worktree), "sess-a.jsonl");
    mkdirSync(join(sub, "subagents"), { recursive: true });
    writeFileSync(
      join(sub, "subagents", "x.jsonl"),
      JSON.stringify(claude.prompt(preamble(id))),
    );
    mkdirSync(grokFolder(roots, worktree), { recursive: true });
    writeFileSync(
      join(grokFolder(roots, worktree), "chat_history.jsonl"),
      JSON.stringify(grok.prompt(preamble(id))),
    );
    const finder = fsTranscriptFinder(roots);
    expect(await finder.find(query("claude"))).toEqual({ kind: "none" });
    expect(await finder.find(query("grok"))).toEqual({ kind: "none" });
  });
});
