import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readSnapshot } from "../src/adapters/repository-snapshot.js";
import { CloneSource } from "../src/eval/clone.js";

const REPO = { owner: "acme", repo: "app" };
let root = "";
let clone = "";
let base = "";
let head = "";

function git(dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  return execFileSync("git", ["-C", dir, ...identity, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "eval-clone-"));
  const origin = join(root, "origin");
  clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  const write = (name: string, text: string | Buffer) => writeFileSync(join(origin, name), text);
  const commit = (message: string) => {
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", message);
    return git(origin, "rev-parse", "HEAD");
  };
  write("a.ts", "one\ntwo\n");
  write("old name.ts", "1\n2\n3\n4\n5\n6\n");
  write("gone.ts", "x\n");
  const fork = commit("fork point");
  write("main-only.ts", "later\n");
  base = commit("the base branch moves on");
  execFileSync("git", ["clone", "-q", origin, clone]);

  // The pull request's head: on no branch, so the clone does not have it.
  git(origin, "checkout", "-q", "--detach", fork);
  write("a.ts", "one\nTWO");
  git(origin, "mv", "old name.ts", "日本語.ts");
  git(origin, "rm", "-q", "gone.ts");
  write("icon.bin", Buffer.from([0, 1, 2, 0]));
  head = commit("change");
  git(origin, "update-ref", "refs/pull/1/head", head);
  git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
  git(origin, "checkout", "-q", "main");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("CloneSource", () => {
  it("fetches a missing head and lists the changes since the merge base", async () => {
    const { files } = await new CloneSource(clone).compareFiles(REPO, base, head);
    // `main-only.ts` changed on the base branch, not in the pull request.
    expect(files.map((f) => [f.path, f.status, f.previousPath])).toEqual([
      ["a.ts", "modified", undefined],
      ["gone.ts", "removed", undefined],
      ["icon.bin", "added", undefined],
      ["日本語.ts", "renamed", "old name.ts"],
    ]);
    expect(files[0]).toMatchObject({
      additions: 1,
      deletions: 1,
      patch: "@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n\\ No newline at end of file",
    });
    expect(files[2]?.patch).toBeUndefined();
    expect(files[3]?.patch).toBeUndefined();
  });

  it("lists the commits that the base does not have, with their messages", async () => {
    const commits = await new CloneSource(clone).listCommits(REPO, base, head);
    expect(commits).toEqual([{ sha: head, authorLogin: null, verified: false, message: "change" }]);
  });

  it("reads the tree and the files of a commit", async () => {
    const source = new CloneSource(clone);
    const { entries } = await source.getTree(REPO, head);
    const entry = entries.find((e) => e.path === "日本語.ts");
    expect(entry).toMatchObject({ type: "blob", mode: "100644", size: 12 });
    expect(await source.getBlobText(REPO, entry?.sha ?? "")).toBe("1\n2\n3\n4\n5\n6\n");
    const blobs = new Set(entries.filter((e) => e.type === "blob").map((e) => e.sha));
    const snapshot = await readSnapshot(await source.getArchive(REPO, head), blobs);
    expect(new Set(snapshot.keys())).toEqual(blobs);
  });
});
