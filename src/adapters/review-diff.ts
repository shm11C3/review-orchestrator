import * as v from "valibot";
import { matchesAny, pathsOf } from "../core/glob.js";
import type { ChangedFile } from "../core/types.js";
import type { LlmTool, ToolHandlers, ToolResult } from "../llm/client.js";
import { fence, WITHHELD } from "../triage/index.js";

/** Characters of diff the model may read with read_diff in one pass, and in one call. */
const MAX_READ_CHARS = 400_000;
const MAX_CALL_CHARS = 60_000;
/** Calls of read_diff in one pass. They do not count as repository tool calls. */
export const MAX_DIFF_CALLS = 30;
/** A longer line is cut, and its file then never counts as read. */
const MAX_LINE_CHARS = 20_000;
const MAX_LISTED_UNREAD = 60;

const readDiffInput = v.object({
  paths: v.pipe(v.array(v.string()), v.minLength(1)),
  from_line: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export const READ_DIFF_TOOL: LlmTool = {
  name: "read_diff",
  description:
    "Read this pull request's diff of changed files whose diff is not in the message. Give several paths at once. A long diff is returned in parts: continue it with its path alone and from_line, a line number within that diff.",
  inputSchema: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Paths of changed files, as listed under Changed files.",
      },
      from_line: {
        type: "integer",
        description: "First diff line to return (1-based). Only with a single path.",
      },
    },
    required: ["paths"],
  },
};

interface Entry {
  file: ChangedFile;
  withheld: boolean;
  /** GitHub gave no patch although lines changed: the diff is too large for its API. */
  noPatch: boolean;
  /** Lines of the patch; empty when GitHub gave none. */
  lines: string[];
  inline: boolean;
  /** Read in full in an earlier review and unchanged since. */
  reviewed: boolean;
  /** Indexes of `lines` the model was shown with read_diff in this pass. */
  shown: Set<number>;
}

export interface ReviewDiffOptions {
  /** Most characters of diff in the message itself. */
  inlineChars: number;
  exclude: readonly string[];
  /** Paths this reviewer read in full before and that are unchanged since (ADR 0028). */
  reviewed?: ReadonlySet<string>;
  /** Files that need no reading when GitHub gives no patch for them (`paths.lockfiles`). */
  lockfiles?: readonly string[];
  /** Receives the tool and its paths (never file contents). */
  log?: (message: string) => void;
}

/**
 * The diff as a review sees it: what goes in the message, what the model reads with
 * `read_diff`, and which files it has not read in full (ADR 0025).
 */
export class ReviewDiff {
  readonly handlers: ToolHandlers = { read_diff: (i) => this.read(i) };
  /** What is left of `inlineChars`. */
  readonly remaining: number;
  private readonly entries: Entry[];
  private readonly patches: string[] = [];
  private calls = 0;
  private chars = 0;
  private totalCalls = 0;

  constructor(
    files: readonly ChangedFile[],
    private readonly o: ReviewDiffOptions,
  ) {
    let budget = o.inlineChars;
    this.entries = files.map((file) => {
      const withheld = pathsOf(file).some((p) => matchesAny(p, o.exclude));
      const lines = file.patch ? file.patch.split("\n") : [];
      const noPatch =
        lines.length === 0 && file.changes > 0 && !matchesAny(file.path, o.lockfiles ?? []);
      if (withheld) {
        this.patches.push(`--- ${file.path}\n(${WITHHELD})`);
        return {
          file,
          withheld,
          noPatch,
          lines,
          inline: false,
          reviewed: false,
          shown: new Set<number>(),
        };
      }
      const chunk = `--- ${file.path}\n${file.patch ?? "(no patch available)"}`;
      const reviewed = o.reviewed?.has(file.path) ?? false;
      const inline = !reviewed && chunk.length <= budget;
      if (inline) {
        budget -= chunk.length;
        this.patches.push(chunk);
      }
      return { file, withheld, noPatch, lines, inline, reviewed, shown: new Set<number>() };
    });
    this.remaining = budget;
  }

  /** Changed files whose diff the model has not been shown in full. */
  unread(): string[] {
    return this.entries
      .filter((e) => !e.withheld && (e.noPatch || this.isLeft(e)))
      .map((e) => e.file.path);
  }

  /** Those of them that read_diff can return. */
  readable(): string[] {
    return this.entries.filter((e) => this.isLeft(e) && !e.noPatch).map((e) => e.file.path);
  }

  private isLeft(e: Entry): boolean {
    return !e.withheld && !e.inline && !e.reviewed && e.shown.size < Math.max(e.lines.length, 1);
  }

  /** Whether the message leaves out a diff that read_diff can return. */
  hasMore(): boolean {
    return this.entries.some((e) => !e.withheld && !e.inline && e.lines.length > 0);
  }

  /** Files this reviewer has now read in full, in this review or an earlier one. */
  seen(): ChangedFile[] {
    return this.entries
      .filter((e) => !e.withheld && !e.noPatch && !this.isLeft(e))
      .map((e) => e.file);
  }

  /** Whether read_diff can still return something. */
  canRead(): boolean {
    return this.calls < MAX_DIFF_CALLS && this.chars < MAX_READ_CHARS;
  }

  usage(): { calls: number } {
    return { calls: this.totalCalls };
  }

  /** The next pass is a new conversation: it has seen only what is in the message. */
  startNextPass(): void {
    this.calls = 0;
    this.chars = 0;
    for (const e of this.entries) e.shown.clear();
  }

  /** Every changed file, with a mark on those whose diff is not in the message. */
  fileList(withTool: boolean): string {
    return this.entries
      .map((e) => {
        const f = e.file;
        const from = f.previousPath ? `${f.previousPath} -> ` : "";
        const mark = e.withheld
          ? `\t(${WITHHELD})`
          : e.reviewed
            ? "\t(you read it before, unchanged since: use read_diff if you need it)"
            : e.noPatch
              ? "\t(GitHub gives no diff: too large)"
              : e.inline
                ? ""
                : `\t(diff not included${withTool ? ": use read_diff" : ", size limit reached"})`;
        return `${f.status}\t+${f.additions}/-${f.deletions}\t${from}${f.path}${mark}`;
      })
      .join("\n");
  }

  /** The part of the diff that goes in the message. */
  text(): string {
    return this.patches.join("\n");
  }

  withheldCount(): number {
    return this.entries.filter((e) => e.withheld).length;
  }

  private async read(raw: unknown): Promise<ToolResult> {
    if (!this.canRead()) {
      return {
        text: "The limit for reading the diff is used up. Give your final answer now, using what you have read.",
        isError: true,
      };
    }
    this.calls++;
    this.totalCalls++;
    const parsed = v.safeParse(readDiffInput, raw);
    if (!parsed.success) {
      return { text: `Invalid input: ${v.summarize(parsed.issues)}`, isError: true };
    }
    const paths = [...new Set(parsed.output.paths.map((p) => p.replace(/^\.?\//, "")))];
    const from = parsed.output.from_line ?? 1;
    if (from > 1 && paths.length > 1) {
      return { text: "from_line works only with a single path.", isError: true };
    }
    this.o.log?.(`read_diff: ${paths.join(", ")}`);

    let budget = Math.min(MAX_CALL_CHARS, MAX_READ_CHARS - this.chars);
    const blocks: string[] = [];
    const notes: string[] = [];
    const left: string[] = [];
    let full = false;
    for (const path of paths) {
      const entry = this.entries.find((e) => e.file.path === path);
      if (!entry) {
        notes.push(`[${path} is not a changed file]`);
        continue;
      }
      if (entry.withheld) {
        notes.push(`[${path}: ${WITHHELD}]`);
        continue;
      }
      const total = entry.lines.length;
      if (total === 0) {
        entry.shown.add(0);
        notes.push(`[${path}: GitHub gives no patch for this file]`);
        continue;
      }
      if (from > total) {
        notes.push(`[${path}: its diff has ${total} line(s)]`);
        continue;
      }
      if (full) {
        left.push(path);
        continue;
      }
      const out: string[] = [];
      let next = from - 1;
      for (; next < total; next++) {
        const line = entry.lines[next] as string;
        const cut = line.length > MAX_LINE_CHARS;
        const shown = cut ? `${line.slice(0, MAX_LINE_CHARS)} [line cut]` : line;
        if (shown.length + 1 > budget) {
          full = true;
          break;
        }
        budget -= shown.length + 1;
        this.chars += shown.length + 1;
        out.push(shown);
        if (!cut) entry.shown.add(next);
      }
      if (out.length === 0) {
        left.push(path);
        continue;
      }
      blocks.push(`--- ${path} (diff lines ${from}-${next} of ${total})\n${out.join("\n")}`);
      if (next < total) notes.push(`[${path}: more follows, continue with from_line ${next + 1}]`);
    }
    if (left.length > 0) notes.push(`[not returned, ask again: ${left.join(", ")}]`);
    return {
      text: [...(blocks.length > 0 ? [fence("diff", blocks.join("\n"))] : []), ...notes].join("\n"),
    };
  }
}

/** Sent back once when the model answers before it has read the whole diff. */
export function unreadReminder(unread: readonly string[]): string {
  const more = unread.length - MAX_LISTED_UNREAD;
  return `You have not read the whole diff yet. Not read in full:
${unread.slice(0, MAX_LISTED_UNREAD).join("\n")}${more > 0 ? `\nand ${more} more` : ""}

Read these with read_diff, check them like the rest, then give your complete answer again: it
replaces the one you just gave, so repeat the findings that still hold.`;
}
