import * as v from "valibot";
import { matchesAny } from "../core/glob.js";
import type { GitHubPort, RepoRef, TreeEntry } from "../github/port.js";
import type { LlmTool, ToolHandlers, ToolResult } from "../llm/client.js";
import { readSnapshot } from "./repository-snapshot.js";
import type { ReadTexts } from "./review-filter.js";

/** Calls and bytes a review may use, unless the policy sets `tools.max_calls`. */
export const DEFAULT_MAX_TOOL_CALLS = 20;
export const DEFAULT_MAX_TOOL_BYTES = 200_000;

/** Longest file read_file and search look at (larger blobs are not read, whole or in part). */
const MAX_FILE_BYTES = 1_000_000;
const MAX_READ_LINES = 400;
const MAX_LISTED = 300;
/**
 * search reads files from the head commit's archive. Files that are not in it (it could not
 * be downloaded, is too large, or .gitattributes left them out) cost one API request each, so
 * no more than this many of them are fetched per search.
 */
const MAX_FETCHED_PER_SEARCH = 150;
/** Downloads of the archive tried per review. */
const MAX_ARCHIVE_ATTEMPTS = 2;
/** Files named as having more matches than were shown. */
const MAX_MORE_FILES = 20;
const MAX_MATCHES = 60;
/** Matches shown when each comes with the lines around it. */
const MAX_MATCHES_WITH_CONTEXT = 20;
const MAX_CONTEXT_LINES = 5;
/** Neighbours named when a prefix matches nothing. */
const MAX_NEAR = 30;
const MAX_MATCH_LINE_CHARS = 240;
/** A longer line is cut before it is matched, which also bounds a regex's work. */
const MAX_MATCHED_LINE_CHARS = 2000;
const MAX_PATTERN_CHARS = 200;
const SYMLINK_MODE = "120000";
const FETCH_CONCURRENCY = 8;
const RETRY_DELAY_MS = 1000;

const budgetMessage = (what: string) =>
  `The ${what} budget for this review is used up. Do not call any more tools; give your final answer now, using only what you have already read.`;

const listInput = v.object({ prefix: v.optional(v.string()) });
const readInput = v.object({
  path: v.string(),
  start_line: v.optional(v.number()),
  end_line: v.optional(v.number()),
  version: v.optional(v.picklist(["head", "base"])),
});
const searchInput = v.object({
  pattern: v.string(),
  path_prefix: v.optional(v.string()),
  ignore_case: v.optional(v.boolean()),
  whole_word: v.optional(v.boolean()),
  context_lines: v.optional(v.number()),
});

export const REPOSITORY_TOOLS: readonly LlmTool[] = [
  {
    name: "list_files",
    description:
      'List files of the repository at the pull request\'s head commit, optionally only those whose path starts with `prefix` (for example "crates/app/"). Use it to find manifests, modules and configuration before claiming something is missing.',
    inputSchema: {
      type: "object",
      properties: { prefix: { type: "string", description: "Path prefix; empty for the root." } },
    },
  },
  {
    name: "read_file",
    description:
      "Read a file at the pull request's head commit, with line numbers. Give start_line and end_line (1-based, inclusive) to read part of a long file; at most 400 lines are returned per call. With version \"base\" it reads the file on the base branch instead, without this pull request's changes.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative path." },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
        version: { type: "string", enum: ["head", "base"], description: "Default: head." },
      },
      required: ["path"],
    },
  },
  {
    name: "search",
    description:
      "Search file contents at the pull request's head commit for a literal string (no regular expressions), optionally under `path_prefix`. Returns matching lines as path:line: text. Set whole_word to skip longer names that contain the pattern, and context_lines (up to 5) to see the lines around each match without another read. Covers every file under the prefix unless the output says that some were not searched.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path_prefix: { type: "string" },
        ignore_case: { type: "boolean" },
        whole_word: { type: "boolean" },
        context_lines: { type: "integer" },
      },
      required: ["pattern"],
    },
  },
];

export interface RepositoryToolsOptions {
  gh: GitHubPort;
  repo: RepoRef;
  /** The pull request's head commit: every read is at this commit. */
  headSha: string;
  /** Commit that read_file's `version: "base"` reads. */
  baseSha: string;
  /** `model_input.exclude`: matching paths are invisible to every tool. */
  exclude: readonly string[];
  maxCalls?: number;
  maxBytes?: number;
  /** Wait before a failed read is tried once more. */
  retryDelayMs?: number;
  /** Receives the tool and its path (never file contents). */
  log?: (message: string) => void;
}

type Version = "head" | "base";
interface Listing {
  files: TreeEntry[];
  truncated: boolean;
}

interface Item {
  /** What the model sees. */
  out: string;
  /** The same text without decoration, kept as an evidence source. */
  record?: { path: string; text: string };
}

/** Another request right away cannot succeed: the limit resets later. */
function isRateLimit(e: unknown): boolean {
  const { status, message } = e as { status?: number; message?: string };
  return status === 429 || /rate limit/i.test(message ?? "");
}

const WORD = /[\p{L}\p{N}_$]/u;

/** Whether `needle` occurs in `line`, as a whole word when asked. */
function occurs(line: string, needle: string, wholeWord: boolean): boolean {
  if (!wholeWord) return line.includes(needle);
  for (let i = line.indexOf(needle); i >= 0; i = line.indexOf(needle, i + 1)) {
    const before = line[i - 1];
    const after = line[i + needle.length];
    if (!(before && WORD.test(before)) && !(after && WORD.test(after))) return true;
  }
  return false;
}

const lineNumber = (n: number, text: string) => `${n}| ${text}`;

/** Matches with the lines around them; windows that touch become one block, as in `grep -C`. */
function withContext(
  path: string,
  lines: readonly string[],
  hits: readonly number[],
  around: number,
): Item[] {
  const items: Item[] = [];
  const matched = new Set(hits);
  for (let i = 0; i < hits.length; i++) {
    const start = Math.max((hits[i] as number) - around, 0);
    while (
      i + 1 < hits.length &&
      (hits[i + 1] as number) - around <= (hits[i] as number) + around + 1
    )
      i++;
    const end = Math.min((hits[i] as number) + around, lines.length - 1);
    const block = lines.slice(start, end + 1).map((l) => l.slice(0, MAX_MATCH_LINE_CHARS));
    items.push({
      out: `${path}\n${block
        .map((l, j) => `${start + j + 1}${matched.has(start + j) ? ":" : "-"} ${l}`)
        .join("\n")}`,
      record: { path, text: block.join("\n") },
    });
  }
  return items;
}

/**
 * Read-only repository tools for a review, at the head commit (read_file also at the base) and through GitHubPort only.
 * Excluded paths are invisible (not listed, not readable, not searched), reads are git
 * blobs (a symlink yields its target path, never the target's content), and one budget of
 * calls and bytes covers the whole review. What the model read is kept so the post-filter
 * can accept quotes from it (ADR 0017). What GitHub failed to deliver is kept too: a review
 * that could not read what it asked for must not approve (ADR 0021).
 */
export class RepositoryTools {
  readonly tools = REPOSITORY_TOOLS;
  readonly handlers: ToolHandlers;
  readonly maxCalls: number;
  private readonly maxBytes: number;
  private calls = 0;
  private bytes = 0;
  private exhausted = false;
  private readonly trees = new Map<Version, Promise<Listing>>();
  private readonly blobs = new Map<string, Promise<string | null>>();
  private snapshot: Map<string, Buffer> | undefined;
  private archiveAttempts = 0;
  /** Reads that failed and have not succeeded since: a tree, or a blob's sha. */
  private readonly failed = new Set<string>();
  private readonly read = new Map<string, string[]>();

  constructor(private readonly o: RepositoryToolsOptions) {
    this.maxCalls = o.maxCalls ?? DEFAULT_MAX_TOOL_CALLS;
    this.maxBytes = o.maxBytes ?? DEFAULT_MAX_TOOL_BYTES;
    this.handlers = {
      list_files: (i) => this.run("list_files", i, listInput, (x) => this.listFiles(x)),
      read_file: (i) => this.run("read_file", i, readInput, (x) => this.readFile(x)),
      search: (i) => this.run("search", i, searchInput, (x) => this.search(x)),
    };
  }

  /** Text the model has been shown, by path, for the evidence check. */
  readonly readTexts: ReadTexts = { get: (path) => this.read.get(path) ?? [] };

  /** Calls and bytes of passes that `startNextPass` closed. */
  private earlier = { calls: 0, bytes: 0, exhausted: false };

  /** For the step note: every pass of the review together. */
  usage(): { calls: number; bytes: number; exhausted: boolean } {
    return {
      calls: this.earlier.calls + this.calls,
      bytes: this.earlier.bytes + this.bytes,
      exhausted: this.earlier.exhausted || this.exhausted,
    };
  }

  /**
   * A fresh budget for the next pass of the same review. Files already fetched stay cached,
   * and text already shown stays valid evidence. A failed read stays failed too: the
   * verdict rests on both passes (ADR 0021).
   */
  startNextPass(): void {
    this.earlier = this.usage();
    this.calls = 0;
    this.bytes = 0;
    this.exhausted = false;
  }

  /** Whether something the model asked for could not be read, and still has not been. */
  hasUnreadable(): boolean {
    return [...this.failed].some((key) => !this.snapshot?.has(key));
  }

  private async run<T>(
    name: string,
    raw: unknown,
    schema: v.GenericSchema<unknown, T>,
    fn: (input: T) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (this.calls >= this.maxCalls) {
      this.exhausted = true;
      return { text: budgetMessage("tool call"), isError: true };
    }
    if (this.bytes >= this.maxBytes) {
      this.exhausted = true;
      return { text: budgetMessage("data"), isError: true };
    }
    this.calls++;
    const parsed = v.safeParse(schema, raw);
    if (!parsed.success) {
      return { text: `Invalid input: ${v.summarize(parsed.issues)}`, isError: true };
    }
    try {
      return await fn(parsed.output);
    } catch (e) {
      this.o.log?.(`repository tool ${name} failed: ${(e as Error).message}`);
      return { text: "The repository could not be read right now.", isError: true };
    }
  }

  /** One more try after a short wait, except when only waiting for a rate limit would help. */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (isRateLimit(e)) throw e;
      await new Promise((r) => setTimeout(r, this.o.retryDelayMs ?? RETRY_DELAY_MS));
      return await fn();
    }
  }

  /** Every readable file at a commit, loaded once per review; a failure is not kept. */
  private async files(version: Version = "head"): Promise<Listing> {
    const key = version === "head" ? "tree" : "base tree";
    let tree = this.trees.get(version);
    if (!tree) {
      tree = this.loadFiles(version === "head" ? this.o.headSha : this.o.baseSha);
      this.trees.set(version, tree);
    }
    try {
      const loaded = await tree;
      this.failed.delete(key);
      return loaded;
    } catch (e) {
      this.trees.delete(version);
      this.failed.add(key);
      throw e;
    }
  }

  private async loadFiles(commitSha: string): Promise<Listing> {
    const { entries, truncated } = await this.withRetry(() =>
      this.o.gh.getTree(this.o.repo, commitSha),
    );
    return {
      files: entries
        .filter((e) => e.type === "blob" && !matchesAny(e.path, this.o.exclude))
        .toSorted(
          (a, b) =>
            a.path.split("/").length - b.path.split("/").length || (a.path < b.path ? -1 : 1),
        ),
      truncated,
    };
  }

  /** The text of a listed file. A listed blob GitHub does not return is a failed read. */
  private async blob(sha: string): Promise<string> {
    const local = this.snapshot?.get(sha);
    if (local) return local.toString("utf8");
    let p = this.blobs.get(sha);
    if (!p) {
      p = this.withRetry(() => this.o.gh.getBlobText(this.o.repo, sha));
      this.blobs.set(sha, p);
    }
    try {
      const text = await p;
      if (text === null) throw new Error(`blob ${sha} was not found`);
      this.failed.delete(sha);
      return text;
    } catch (e) {
      this.blobs.delete(sha);
      this.failed.add(sha);
      throw e;
    }
  }

  /**
   * Loads the head commit's files with one request instead of one per file. Best effort:
   * without it, search falls back to fetching a bounded number of files.
   */
  private async loadSnapshot(files: readonly TreeEntry[]): Promise<void> {
    if (this.snapshot || this.archiveAttempts >= MAX_ARCHIVE_ATTEMPTS) return;
    this.archiveAttempts++;
    const wanted = new Set(
      files
        .filter((f) => f.mode !== SYMLINK_MODE && (f.size ?? 0) <= MAX_FILE_BYTES)
        .map((f) => f.sha),
    );
    try {
      this.snapshot = await readSnapshot(
        await this.o.gh.getArchive(this.o.repo, this.o.headSha),
        wanted,
      );
      this.o.log?.(
        `repository archive: ${this.snapshot.size} of ${wanted.size} distinct file(s) loaded`,
      );
    } catch (e) {
      this.o.log?.(`could not load the repository archive: ${(e as Error).message || String(e)}`);
    }
  }

  /**
   * Fits items into what is left of the byte budget, remembers what was shown as evidence,
   * and says so when the output was cut.
   */
  private emit(header: string, items: Item[], tail: string[] = []): ToolResult & { shown: number } {
    let remaining = this.maxBytes - this.bytes;
    const lines: string[] = [header];
    remaining -= header.length + 1;
    let shown = 0;
    for (const item of items) {
      if (item.out.length + 1 > remaining) break;
      remaining -= item.out.length + 1;
      lines.push(item.out);
      shown++;
      if (item.record) {
        const list = this.read.get(item.record.path) ?? [];
        list.push(item.record.text);
        this.read.set(item.record.path, list);
      }
    }
    if (shown < items.length) {
      this.exhausted = true;
      lines.push(`[output cut: ${items.length - shown} more line(s) did not fit the data budget]`);
    }
    lines.push(...tail);
    const text = lines.join("\n");
    this.bytes += text.length;
    return { text, shown };
  }

  private async listFiles({ prefix }: v.InferOutput<typeof listInput>): Promise<ToolResult> {
    const p = (prefix ?? "").replace(/^\.?\//, "");
    this.o.log?.(`repository tool list_files: ${p || "(root)"}`);
    const { files, truncated } = await this.files();
    const matching = files.filter((f) => f.path.startsWith(p));
    if (matching.length === 0) return this.noSuchPrefix(p, files, truncated);
    const items: Item[] = matching
      .slice(0, MAX_LISTED)
      .map((f) => ({ out: `${f.path}${f.size !== undefined ? ` (${f.size} bytes)` : ""}` }));
    const tail = [
      ...(matching.length > MAX_LISTED
        ? [`[${matching.length - MAX_LISTED} more file(s); narrow the prefix]`]
        : []),
      ...(truncated ? ["[GitHub truncated the repository listing: it is not complete]"] : []),
    ];
    return { text: this.emit(`${matching.length} file(s) under "${p}"`, items, tail).text };
  }

  /** Says that a prefix matches no path, which an empty result would not, and what is nearby. */
  private noSuchPrefix(
    prefix: string,
    files: readonly TreeEntry[],
    truncated: boolean,
  ): ToolResult {
    let parent = prefix;
    let near: string[] = [];
    while (parent && near.length === 0) {
      parent = parent.replace(/[^/]*\/?$/, "");
      const start = parent;
      near = [
        ...new Set(
          files
            .filter((f) => f.path.startsWith(start))
            .map((f) => /^[^/]*\/?/.exec(f.path.slice(start.length))?.[0] ?? ""),
        ),
      ];
    }
    const more = near.length > MAX_NEAR ? ", ..." : "";
    const header = truncated
      ? `No listed path starts with "${prefix}", but GitHub truncated the listing, so one may still exist.`
      : `No path in the repository starts with "${prefix}", so nothing was searched or listed.`;
    const { text } = this.emit(
      near.length > 0
        ? `${header} Under "${parent}" there is: ${near.slice(0, MAX_NEAR).join(", ")}${more}`
        : header,
      [],
    );
    return { text, isError: true };
  }

  private async readFile(input: v.InferOutput<typeof readInput>): Promise<ToolResult> {
    const path = input.path.replace(/^\.?\//, "");
    const version = input.version ?? "head";
    const at = version === "base" ? " on the base branch" : "";
    this.o.log?.(`repository tool read_file: ${path}${at}`);
    const { files, truncated } = await this.files(version);
    const entry = files.find((f) => f.path === path);
    // An excluded path answers exactly like a missing one. With a truncated listing, a file
    // that is not in it may still exist: never assert absence then.
    if (!entry) {
      return {
        text: truncated
          ? `${path} is not in the repository listing, but GitHub truncated that listing, so the file may still exist. Do not conclude it is absent.`
          : `No such file${at}: ${path}`,
        isError: true,
      };
    }
    if ((entry.size ?? 0) > MAX_FILE_BYTES) {
      return {
        text: `${path} is too large to read (${entry.size} bytes).`,
        isError: true,
      };
    }
    // The blob, never the path: a symlink's blob is its target path, not the target's content.
    const text = await this.blob(entry.sha);
    if (text.includes("\u0000")) return { text: `${path} is a binary file.`, isError: true };
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const startArg = input.start_line;
    const endArg = input.end_line;
    for (const n of [startArg, endArg]) {
      if (n !== undefined && (!Number.isInteger(n) || n < 1)) {
        return { text: "start_line and end_line are whole numbers from 1.", isError: true };
      }
    }
    const start = startArg ?? 1;
    const end = Math.min(
      endArg ?? start + MAX_READ_LINES - 1,
      start + MAX_READ_LINES - 1,
      lines.length,
    );
    if (start > lines.length) {
      return { text: `${path} has ${lines.length} line(s).`, isError: true };
    }
    const slice = lines.slice(start - 1, end);
    const items: Item[] = slice.map((l, i) => ({ out: lineNumber(start + i, l) }));
    const result = this.emit(
      `${path}${entry.mode === SYMLINK_MODE ? " (symbolic link; this is its target path)" : ""}${at} lines ${start}-${end} of ${lines.length}`,
      items,
      end < lines.length && endArg === undefined
        ? [`[more lines follow: read from line ${end + 1}]`]
        : [],
    );
    // Keep what was actually shown as one text, so a multi-line quote can be matched. The base
    // version is not evidence: what it has and the head has not is in the diff.
    if (result.shown > 0 && version === "head") {
      const list = this.read.get(path) ?? [];
      list.push(slice.slice(0, result.shown).join("\n"));
      this.read.set(path, list);
    }
    return { text: result.text };
  }

  private async search(input: v.InferOutput<typeof searchInput>): Promise<ToolResult> {
    const prefix = (input.path_prefix ?? "").replace(/^\.?\//, "");
    this.o.log?.(
      `repository tool search: ${prefix || "(root)"} (pattern of ${input.pattern.length} chars)`,
    );
    if (input.pattern.length === 0 || input.pattern.length > MAX_PATTERN_CHARS) {
      return { text: `The pattern must be 1 to ${MAX_PATTERN_CHARS} characters.`, isError: true };
    }
    const ignoreCase = input.ignore_case === true;
    // Literal only: a model-supplied regular expression runs synchronously and can backtrack
    // catastrophically, blocking the run; no pattern guard can rule that out.
    const needle = ignoreCase ? input.pattern.toLowerCase() : input.pattern;
    const test = (line: string) =>
      occurs(ignoreCase ? line.toLowerCase() : line, needle, input.whole_word === true);
    const around = Math.min(Math.max(Math.floor(input.context_lines ?? 0), 0), MAX_CONTEXT_LINES);
    const maxShown = around > 0 ? MAX_MATCHES_WITH_CONTEXT : MAX_MATCHES;
    const { files, truncated } = await this.files();
    if (prefix && !files.some((f) => f.path.startsWith(prefix))) {
      return this.noSuchPrefix(prefix, files, truncated);
    }
    await this.loadSnapshot(files);
    const inPrefix = files.filter((f) => f.path.startsWith(prefix) && f.mode !== SYMLINK_MODE);
    const candidates = inPrefix.filter((f) => (f.size ?? 0) <= MAX_FILE_BYTES);
    const items: Item[] = [];
    /** Matches beyond the shown ones, by file. */
    const more = new Map<string, number>();
    let matches = 0;
    let shownMatches = 0;
    let fetched = 0;
    let notSearched = 0;
    for (let i = 0; i < candidates.length; i += FETCH_CONCURRENCY) {
      const batch = candidates.slice(i, i + FETCH_CONCURRENCY).filter((f) => {
        if (this.snapshot?.has(f.sha)) return true;
        // Enough matches to show, or enough requests spent: leave the rest and say so.
        if (matches >= maxShown || fetched >= MAX_FETCHED_PER_SEARCH) {
          notSearched++;
          return false;
        }
        fetched++;
        return true;
      });
      const texts = await Promise.all(batch.map((f) => this.blob(f.sha)));
      for (const [j, f] of batch.entries()) {
        const text = texts[j] as string;
        if (text.includes("\u0000")) continue;
        // Cheap way past the many files without a match.
        if (!ignoreCase && !text.includes(needle)) continue;
        const lines = text.split("\n");
        const hits: number[] = [];
        for (const [n, line] of lines.entries()) {
          if (!test(line.slice(0, MAX_MATCHED_LINE_CHARS))) continue;
          matches++;
          if (shownMatches >= maxShown) {
            more.set(f.path, (more.get(f.path) ?? 0) + 1);
            continue;
          }
          shownMatches++;
          if (around > 0) {
            hits.push(n);
            continue;
          }
          const shown = line.trim().slice(0, MAX_MATCH_LINE_CHARS);
          items.push({
            out: `${f.path}:${n + 1}: ${shown}`,
            record: { path: f.path, text: shown },
          });
        }
        items.push(...withContext(f.path, lines, hits, around));
      }
    }
    const tooLarge = inPrefix.length - candidates.length;
    const moreFiles = [...more].slice(0, MAX_MORE_FILES).map(([path, n]) => `${path} (${n})`);
    const tail = [
      ...(truncated
        ? [
            "[GitHub truncated the repository listing, so some files were not searched: no match is not evidence of absence]",
          ]
        : []),
      ...(moreFiles.length > 0
        ? [
            `[showing the first ${maxShown} matches; narrow the search. More matches in: ${moreFiles.join(", ")}${more.size > moreFiles.length ? `, and ${more.size - moreFiles.length} more file(s)` : ""}]`,
          ]
        : []),
      ...(notSearched > 0
        ? [
            `[searched ${candidates.length - notSearched} of ${candidates.length} files, nearest the root first, so no match is not evidence of absence; narrow with path_prefix]`,
          ]
        : []),
      ...(tooLarge > 0 ? [`[${tooLarge} file(s) too large to search]`] : []),
    ];
    return { text: this.emit(`${matches} match(es)`, items, tail).text };
  }
}
