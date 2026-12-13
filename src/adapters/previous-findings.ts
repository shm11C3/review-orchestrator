import { type Finding, SEVERITIES, type Severity } from "../core/types.js";
import type { ReviewThreadInfo } from "../github/port.js";

/**
 * What a re-review knows about its own earlier review: the findings, and what became of
 * each (author replies, resolved, outdated). Pure parsing, rendering and the guard that
 * keeps a re-review from repeating answered findings or raising severity without evidence
 * (ADR 0017). Fetching is the reviewer's job.
 */

/** A finding's inline comment carries this marker so a thread is attributable to a reviewer. */
export const INLINE_MARKER = "review-orchestrator:self-finding";

export const inlineMarker = (reviewer: string): string => `<!-- ${INLINE_MARKER}:${reviewer} -->`;

export interface PreviousThread {
  /** Node id of the thread. */
  id: string;
  /** REST id of the comment that opened it: the target of a reply. */
  rootCommentId: number;
  resolved: boolean;
  /** GitHub says the code the thread was on has changed since. */
  outdated: boolean;
  /** Line on the current diff; null once outdated. */
  line: number | null;
  /** When the thread was opened (ISO time), to prefer the latest of several matches. */
  openedAt: string;
  /**
   * Comments by anyone but the reviewer, oldest first. Untrusted text. `fromAuthor` marks
   * the pull request's author: only an author reply counts as an answer.
   */
  replies: { author: string; fromAuthor: boolean; text: string }[];
}

export interface PreviousFinding {
  path: string;
  line?: number;
  severity: Severity;
  title: string;
  body: string;
  thread?: PreviousThread;
}

const MAX_PREVIOUS = 30;
const MAX_BODY_CHARS = 600;
const MAX_REPLY_CHARS = 500;
const MAX_REPLIES = 4;
const MAX_PROMPT_CHARS = 14_000;
/** Findings this close on the same file may be the same one, when their titles are alike. */
const NEAR_LINES = 5;
const SAME_TOPIC = 0.4;

const SEVERITY_WORD = SEVERITIES.join("|");
const toSeverity = (s: string): Severity | undefined =>
  (SEVERITIES as readonly string[]).includes(s.toLowerCase())
    ? (s.toLowerCase() as Severity)
    : undefined;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Findings of a posted review body (the shape renderSelfReview writes): a bullet
 * `- **sev** \`path:line\` – title`, and the body indented under it.
 */
export function parseReviewBodyFindings(body: string): PreviousFinding[] {
  const out: PreviousFinding[] = [];
  const head = new RegExp(`^- \\*\\*(${SEVERITY_WORD})\\*\\* \`([^\`]+)\` – (.*)$`);
  let current: PreviousFinding | undefined;
  for (const line of body.split("\n")) {
    const m = head.exec(line);
    if (m) {
      const [, sev, loc, title] = m;
      const at = /^(.*):(\d+)$/.exec(loc ?? "");
      const severity = toSeverity(sev ?? "");
      if (!severity) continue;
      current = {
        path: at?.[1] ?? loc ?? "",
        ...(at?.[2] ? { line: Number(at[2]) } : {}),
        severity,
        title: title ?? "",
        body: "",
      };
      out.push(current);
    } else if (current && line.startsWith("  ")) {
      current.body = `${current.body}${current.body ? "\n" : ""}${line.slice(2)}`;
    } else {
      current = undefined;
    }
  }
  return out;
}

/** The finding an inline thread of this reviewer opened, or null when it is not one. */
export function previousFromThread(
  t: ReviewThreadInfo,
  reviewer: string,
  prAuthor?: string,
): PreviousFinding | null {
  const root = t.comments[0];
  if (!root || !root.body.includes(inlineMarker(reviewer))) return null;
  const text = root.body.replace(inlineMarker(reviewer), "").trim();
  const m = new RegExp(`^\\*\\*(${SEVERITY_WORD})\\*\\* – ([^\\n]*)(?:\\n\\n([\\s\\S]*))?$`).exec(
    text,
  );
  const severity = toSeverity(m?.[1] ?? "");
  if (!m || !severity) return null;
  const line = t.line ?? t.originalLine ?? undefined;
  return {
    path: t.path,
    ...(line ? { line } : {}),
    severity,
    title: m[2] ?? "",
    body: (m[3] ?? "").trim(),
    thread: {
      id: t.id,
      rootCommentId: root.id,
      resolved: t.isResolved,
      outdated: t.isOutdated,
      line: t.line,
      openedAt: root.createdAt,
      replies: t.comments
        .slice(1)
        .filter((c) => c.userLogin !== root.userLogin)
        .map((c) => ({
          author: c.userLogin,
          fromAuthor:
            prAuthor !== undefined && c.userLogin.toLowerCase() === prAuthor.toLowerCase(),
          text: cut(c.body.trim(), MAX_REPLY_CHARS),
        })),
    },
  };
}

const status = (p: PreviousFinding): string => {
  const t = p.thread;
  if (!t) return "posted in the review body (no thread)";
  if (t.resolved) return "resolved";
  const state = t.outdated ? "outdated: the code it was on has changed" : "open";
  if (t.replies.some((r) => r.fromAuthor)) return `${state}, the author replied`;
  return t.replies.length > 0 ? `${state}, others replied (not the author)` : `${state}, no reply`;
};

/** The previous findings as the text fenced into the prompt. */
export function renderPreviousForPrompt(previous: readonly PreviousFinding[]): string {
  const blocks: string[] = [];
  let used = 0;
  for (const [i, p] of previous.slice(0, MAX_PREVIOUS).entries()) {
    const lines = [
      `[${i + 1}] ${p.severity} \`${p.line ? `${p.path}:${p.line}` : p.path}\` – ${p.title}`,
      `    status: ${status(p)}`,
    ];
    if (p.body)
      lines.push(`    you wrote: ${cut(p.body, MAX_BODY_CHARS).replace(/\n/g, "\n      ")}`);
    for (const r of (p.thread?.replies ?? []).slice(0, MAX_REPLIES)) {
      lines.push(`    reply by ${r.author}: ${r.text.replace(/\n/g, "\n      ")}`);
    }
    const block = lines.join("\n");
    if (used + block.length > MAX_PROMPT_CHARS) {
      blocks.push(`(${previous.length - i} more earlier finding(s) omitted)`);
      break;
    }
    used += block.length;
    blocks.push(block);
  }
  return blocks.join("\n\n");
}

const normalizeTitle = (t: string): string =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function similarity(a: string, b: string): number {
  const wa = new Set(normalizeTitle(a).split(" ").filter(Boolean));
  const wb = new Set(normalizeTitle(b).split(" ").filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / (wa.size + wb.size - both);
}

/**
 * Whether `f` reports `p` again: same file, and either the same title (normalized) or a
 * nearby line with a similar title. A nearby line alone is not enough: two different
 * problems can sit next to each other, and a match can drop a finding.
 */
export function isSameFinding(f: Finding, p: PreviousFinding): boolean {
  if (f.path !== p.path) return false;
  if (normalizeTitle(f.title) === normalizeTitle(p.title)) return true;
  const near =
    f.line !== undefined && p.line !== undefined && Math.abs(f.line - p.line) <= NEAR_LINES;
  return near && similarity(f.title, p.title) >= SAME_TOPIC;
}

export interface GuardedFinding {
  finding: Finding;
  /** The open thread this finding continues, when it can be answered there. */
  continues?: PreviousThread;
}

export interface GuardResult {
  kept: GuardedFinding[];
  /** Severity lowered back to the earlier one for want of new evidence. */
  capped: number;
  /** Dropped: the thread is resolved and its code unchanged. */
  droppedResolved: number;
  /** Dropped: the author answered, the code is unchanged, and nothing new was given. */
  droppedAnswered: number;
}

const rank = (s: Severity | undefined) => SEVERITIES.indexOf(s ?? "medium");

/** A match with a thread beats one without; a current thread beats an outdated one. */
const matchScore = (x: PreviousFinding): number =>
  (x.thread ? 2 : 0) + (x.thread && !x.thread.outdated ? 1 : 0);

/**
 * Deterministic guard over findings that repeat an earlier one:
 * - on a resolved thread whose code is unchanged: dropped;
 * - on a thread the author answered, code unchanged, with no `newEvidence`: dropped;
 * - with a higher severity than before and no `newEvidence`: capped at the earlier severity;
 * - on a still-open thread at the same line: marked to continue in that thread.
 * `thread.outdated` is GitHub's own signal that the code under the thread changed.
 */
export function applyPreviousGuard(
  findings: readonly Finding[],
  previous: readonly PreviousFinding[],
): GuardResult {
  const result: GuardResult = { kept: [], capped: 0, droppedResolved: 0, droppedAnswered: 0 };
  for (const f of findings) {
    // Prefer a match with a thread (that is where the answer is), then a current thread over
    // an outdated one, then the latest: an older assessment must not override a newer one.
    const matches = previous.filter((x) => isSameFinding(f, x));
    const p = matches.toSorted(
      (a, b) =>
        matchScore(b) - matchScore(a) ||
        (b.thread?.openedAt ?? "").localeCompare(a.thread?.openedAt ?? ""),
    )[0];
    if (!p) {
      // Nothing to be new against: the claim is meaningless on a first report.
      const { newEvidence: _unused, ...first } = f;
      result.kept.push({ finding: first });
      continue;
    }
    const t = p.thread;
    const hasNew = Boolean(f.newEvidence?.trim());
    if (t?.resolved && !t.outdated) {
      result.droppedResolved++;
      continue;
    }
    if (t && !t.outdated && t.replies.some((r) => r.fromAuthor) && !hasNew) {
      result.droppedAnswered++;
      continue;
    }
    let finding = f;
    if (!hasNew && rank(f.severity) > rank(p.severity)) {
      finding = { ...f, severity: p.severity };
      result.capped++;
    }
    const open = t && !t.resolved && !t.outdated && t.line !== null && t.line === f.line;
    result.kept.push({ finding, ...(open ? { continues: t } : {}) });
  }
  return result;
}

/** One line for the step note, or undefined when the guard changed nothing. */
export function describeGuard(g: GuardResult): string | undefined {
  const parts = [
    g.capped ? `${g.capped} kept at the earlier severity` : "",
    g.droppedResolved ? `${g.droppedResolved} dropped as resolved` : "",
    g.droppedAnswered ? `${g.droppedAnswered} dropped as answered` : "",
  ].filter(Boolean);
  return parts.length > 0 ? `earlier findings: ${parts.join(", ")}` : undefined;
}
