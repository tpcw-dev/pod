import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { realGit } from "../../src/cli/git.ts";

let root = "";

afterEach(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

test("realGit lists nested worktrees, removes a clean one, and refuses a dirty one without force", async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pod-git-")));
  const repo = join(root, "repo");
  const run = join(root, "run");
  const clean = join(run, ".tmp/crew/reviewer/checkout");
  const dirty = join(run, ".tmp/crew/reviewer/pr-167");
  git(root, "init", "-q", repo);
  git(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "i",
  );
  git(repo, "worktree", "add", "-q", run, "-b", "run");
  git(repo, "worktree", "add", "-q", clean, "-b", "clean");
  git(repo, "worktree", "add", "-q", dirty, "-b", "dirty");
  writeFileSync(join(dirty, "work.txt"), "unsaved");

  expect(await realGit.worktrees(repo)).toEqual([repo, run, clean, dirty]);
  expect(await realGit.removeWorktree(repo, clean)).toEqual({ ok: true });
  const refused = await realGit.removeWorktree(repo, dirty);
  expect(refused).toMatchObject({
    ok: false,
    reason: expect.stringContaining("contains modified or untracked files"),
  });
  expect(await realGit.worktrees(repo)).toEqual([repo, run, dirty]);
});
