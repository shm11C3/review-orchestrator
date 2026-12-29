import { execFile, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { ChangedFile, CommitInfo, FileStatus } from "../core/types.js";
import type { RepoRef, TreeEntry } from "../github/port.js";
import type { EvalSource } from "./run.js";

const run = promisify(execFile);

/** Git's one-letter status, in the words GitHub uses for a pull request's files. */
const STATUS: Record<string, FileStatus> = {
  A: "added",
  C: "copied",
  D: "removed",
  M: "modified",
  R: "renamed",
  T: "changed",
};

/**
 * Reads the cases' commits from a local clone. An evaluation reads hundreds of files per
 * review; through the API that would use up the hourly limit, which GITHUB_TOKEN shares with
 * the reviews running in the same repository.
 */
export class CloneSource implements EvalSource {
  private readonly commits = new Map<string, Promise<void>>();
  private fetching: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  private async git(...args: string[]): Promise<string> {
    const { stdout } = await run("git", ["-C", this.dir, "-c", "core.quotePath=false", ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    return stdout;
  }

  /** Heads of squashed or rebased pull requests are on no branch, so a clone lacks them. */
  private ensureCommit(sha: string): Promise<void> {
    let p = this.commits.get(sha);
    if (!p) {
      p = this.git("cat-file", "-e", `${sha}^{commit}`).then(
        () => undefined,
        () => {
          // One fetch at a time: they would compete for the same lock files.
          const fetched = this.fetching.then(async () => {
            await this.git("fetch", "--quiet", "--no-tags", "origin", sha);
          });
          this.fetching = fetched.catch(() => undefined);
          return fetched;
        },
      );
      this.commits.set(sha, p);
    }
    return p;
  }

  /** The files changed since the merge base, as the pull request showed them. */
  async compareFiles(_r: RepoRef, base: string, head: string) {
    await Promise.all([this.ensureCommit(base), this.ensureCommit(head)]);
    const diff = (...args: string[]) =>
      this.git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", ...args);
    const range = `${base}...${head}`;
    // With -z: ":<modes> <shas> <status>", then one path, or two for a rename or a copy.
    const raw = (await diff("--raw", "--no-abbrev", "-z", range)).split("\0");
    const files: ChangedFile[] = [];
    for (let i = 0; raw[i];) {
      const [, , , blobSha = "", code = ""] = (raw[i++] ?? "").split(" ");
      const letter = code.charAt(0);
      const first = raw[i++] ?? "";
      const path = letter === "R" || letter === "C" ? (raw[i++] ?? "") : first;
      const paths = path === first ? [path] : [first, path];
      // GitHub joins hunks that are one unchanged line apart.
      const patch = await diff(
        "--patch",
        "--inter-hunk-context=1",
        range,
        "--",
        ...paths.map((p) => `:(literal)${p}`),
      );
      const start = patch.search(/^@@ /m);
      const hunks = start < 0 ? undefined : patch.slice(start).replace(/\n$/, "");
      const count = (sign: string) =>
        hunks?.split("\n").filter((l) => l.startsWith(sign)).length ?? 0;
      const additions = count("+");
      const deletions = count("-");
      files.push({
        path,
        ...(path === first ? {} : { previousPath: first }),
        status: STATUS[letter] ?? "changed",
        additions,
        deletions,
        changes: additions + deletions,
        ...(hunks === undefined ? {} : { patch: hunks }),
        ...(/^0+$/.test(blobSha) ? {} : { blobSha }),
      });
    }
    return { files, truncated: false };
  }

  async listCommits(_r: RepoRef, base: string, head: string): Promise<CommitInfo[]> {
    await Promise.all([this.ensureCommit(base), this.ensureCommit(head)]);
    const log = await this.git("log", "--reverse", "-z", "--format=%H%n%B", `${base}..${head}`);
    return log
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [sha = "", ...message] = entry.split("\n");
        return { sha, authorLogin: null, verified: false, message: message.join("\n").trim() };
      });
  }

  async getTree(_r: RepoRef, commitSha: string) {
    await this.ensureCommit(commitSha);
    const entries: TreeEntry[] = [];
    for (const line of (await this.git("ls-tree", "-r", "-t", "-l", "-z", commitSha)).split("\0")) {
      const m = /^(\d+) (blob|tree|commit) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line);
      if (!m) continue;
      const [, mode = "", type, sha = "", size = "-", path = ""] = m;
      entries.push({
        path,
        type: type as TreeEntry["type"],
        mode,
        sha,
        ...(size === "-" ? {} : { size: Number(size) }),
      });
    }
    return { entries, truncated: false };
  }

  async getArchive(_r: RepoRef, commitSha: string): Promise<ReadableStream<Uint8Array>> {
    await this.ensureCommit(commitSha);
    const archive = spawn(
      "git",
      ["-C", this.dir, "archive", "--format=tar.gz", "--prefix=repository/", commitSha],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    archive.on("error", (e) => archive.stdout.destroy(e));
    return Readable.toWeb(archive.stdout) as ReadableStream<Uint8Array>;
  }

  async getBlobText(_r: RepoRef, sha: string): Promise<string | null> {
    return this.git("cat-file", "blob", sha);
  }
}
