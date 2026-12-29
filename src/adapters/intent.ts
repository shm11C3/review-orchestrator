import type { GitHubPort, IssueInfo, RepoRef } from "../github/port.js";
import { fence } from "../triage/index.js";

/** Characters for commit messages and linked issues together, less when the description is long. */
const MAX_INTENT_CHARS = 16_000;
const MIN_EXTRA_CHARS = 4_000;
const MAX_COMMIT_CHARS = 4_000;
const MAX_ISSUES = 3;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** GitHub hides everything after an unclosed comment too. */
function withoutComments(body: string): string {
  const [first = "", ...rest] = body.split("<!--");
  return [first, ...rest.map((p) => (p.includes("-->") ? p.slice(p.indexOf("-->") + 3) : ""))].join(
    "",
  );
}

/**
 * Issues of the same repository that the description links with a keyword ("Closes #12",
 * "Part of #7", also a full URL or owner/name#12), in order. A bare "#12" is not a link:
 * descriptions mention many numbers in passing. Another repository is never read.
 */
export function linkedIssues(body: string, repo: RepoRef): number[] {
  const name = `${escapeRegExp(repo.owner)}/${escapeRegExp(repo.repo)}`;
  const ref = `(?:(?:${name})?#|https://github\\.com/${name}/issues/)(\\d{1,9})\\b`;
  const keyword =
    "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references|part of|related to|relates to|implements|addresses|follow[- ]up (?:to|of))";
  const link = new RegExp(`\\b${keyword}:?\\s+${ref}((?:\\s*(?:,|and|&)\\s*${ref})*)`, "gi");
  const more = new RegExp(ref, "gi");
  const found = new Set<number>();
  // Quoted code and HTML comments (template hints) are not links.
  const text = withoutComments(body).replace(/```[\s\S]*?```/g, "");
  for (const m of text.matchAll(link)) {
    found.add(Number(m[1]));
    for (const n of (m[2] ?? "").matchAll(more)) found.add(Number(n[1]));
  }
  return [...found];
}

const TRAILER = /^(?:co-authored-by|signed-off-by|claude-session|change-id|reviewed-by):.*$/gim;

/** Commit messages, oldest first, without trailers and merge commits. */
function commitText(messages: readonly string[]): string {
  return messages
    .map((m) => m.replace(TRAILER, "").trim())
    .filter((m) => m && !/^Merge (?:branch|pull request|remote-tracking)/.test(m))
    .map((m) => `- ${m.replace(/\n+/g, "\n  ")}`)
    .join("\n");
}

function cut(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`
    : text;
}

const MAINTAINERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function issueText(i: IssueInfo): string {
  const by = MAINTAINERS.has(i.association) ? "a member of this repository" : "an outside user";
  return `${i.isPullRequest ? "Pull request" : "Issue"} #${i.number}, written by ${by}: ${i.title}\n\n${i.body}`;
}

export interface Intent {
  /** Blocks for the user message; empty when there is nothing beyond the description. */
  text: string;
  /** For the step note. */
  note: string;
}

/**
 * What the change is meant to do, beyond its title and description: commit messages and the
 * issues it links (ADR 0027). Best effort: what GitHub does not return is named in the note.
 */
export async function loadIntent(o: {
  gh: GitHubPort;
  repo: RepoRef;
  number: number;
  body: string;
  log: (m: string) => void;
}): Promise<Intent> {
  let budget = Math.max(MAX_INTENT_CHARS - o.body.length, MIN_EXTRA_CHARS);
  const blocks: string[] = [];
  const notes: string[] = [];
  const linked = linkedIssues(o.body, o.repo).filter((n) => n !== o.number);
  const [commits, issues] = await Promise.all([
    o.gh.listCommits(o.repo, o.number).catch((e: Error) => {
      o.log(`could not read the commit messages: ${e.message}`);
      notes.push("commit messages could not be read");
      return null;
    }),
    Promise.all(
      linked.slice(0, MAX_ISSUES).map(async (n) => {
        try {
          const issue = await o.gh.getIssue(o.repo, n);
          if (!issue) notes.push(`#${n} does not exist`);
          return issue;
        } catch (e) {
          o.log(`could not read #${n}: ${(e as Error).message}`);
          notes.push(`#${n} could not be read`);
          return null;
        }
      }),
    ),
  ]);
  const messages = commitText((commits?.commits ?? []).map((c) => c.message ?? ""));
  if (messages) {
    const text = cut(messages, Math.min(MAX_COMMIT_CHARS, budget));
    budget -= text.length;
    blocks.push(`Commit messages:\n\n${fence("commits", text)}`);
  }
  const found = issues.filter((i) => i !== null);
  for (const [k, issue] of found.entries()) {
    const text = cut(issueText(issue), Math.max(Math.floor(budget / (found.length - k)), 0));
    budget -= text.length;
    blocks.push(`Linked from the description:\n\n${fence("issue", text)}`);
  }
  if (found.length > 0) notes.unshift(`linked: ${found.map((i) => `#${i.number}`).join(", ")}`);
  if (linked.length > MAX_ISSUES) notes.push(`${linked.length - MAX_ISSUES} more not included`);
  return { text: blocks.join("\n\n"), note: notes.join("; ") };
}
