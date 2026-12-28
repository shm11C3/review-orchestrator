/**
 * What a reply to a finding says became of it. This measures acceptance, not correctness: an
 * author (often an AI agent) can follow a wrong finding or decline a right one, so it is
 * reported next to the 👍/👎 precision and never mixed into it.
 *
 * Replies are untrusted text. They are matched against fixed phrases, never sent to a model,
 * and only the resulting label leaves this module.
 */

/** `unclear`: there are replies, but none says plainly that the finding was fixed or declined. */
export type ReplyLabel = "accepted" | "declined" | "unclear" | "none";

/** What `replay` records about the replies to one finding. The text itself is not kept. */
export interface ReplyOutcome {
  label: ReplyLabel;
  /** An accepted reply names a commit of the pull request that changed the file afterwards. */
  commitConfirmed: boolean;
}

/** Longest part of a reply that is read. */
const MAX_REPLY_CHARS = 4000;
/** The decision is stated up front; later sentences explain it and mention other fixes. */
const HEAD_SENTENCES = 2;
/** Most commits looked up for one reply. */
const MAX_SHAS = 5;

/** Openers that agree with the finding, alone or before the statement of the fix. */
const AGREED = /^(?:confirmed|agreed)\b/i;
const CHANGED =
  /^(?:fixed|restored|resolved|corrected|addressed|updated|added|removed|raised)\b(?! (?:a|the) (?:comment|note)\b)/i;
const FIXED_IN = /\bfixed (?:in|by|with|across)\b/i;
/** "Fixed in" that does not say this finding led to a fix. */
const NOT_FIXED = /\b(?:not|never|already|be|cannot|\w+n['’]t)(?: \w+)? fixed\b/i;
const FIXED_JA = /(?:修正|対応|変更)(?:しました|済み)/;

const DECLINED =
  /^(?:declin(?:ed|ing)|not chang(?:ed|ing)|no changes? (?:is |are )?(?:needed|required|necessary)|won['’]?t fix|will not fix|wontfix|not a bug|false positive)\b/i;
const DECLINED_WITHIN =
  /\b(?:leaving \w+(?: \w+)? as (?:is|it is|they are)|(?:is|are) a false positive|(?:is|are) by design)\b/i;
const DECLINED_JA =
  /(?:対応|修正|変更)(?:は)?(?:不要|しません|いたしません)|誤検知|仕様(?:どおり|通り)です/;

/** Partly done or put off: neither accepted nor declined. */
const PARTIAL =
  /^(?:partly|partially|deferred|tracked in|behaviou?r (?:is )?(?:kept|unchanged))\b|一部(?:のみ|だけ)?(?:修正|対応)|見送り/i;

/** The reply's own words: no code blocks, quotes, HTML comments or generated signature. */
function ownWords(body: string): string {
  const text = body
    .slice(0, MAX_REPLY_CHARS)
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "");
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    // A rule starts the footer that agents sign their replies with.
    if (/^\s*(?:-{3,}|_{3,}|\*{3,})\s*$/.test(line) && lines.some((l) => l.trim())) break;
    if (!line.trimStart().startsWith(">")) lines.push(line);
  }
  return lines.join("\n").trim();
}

/** The label of one reply, from its first sentences. */
export function classifyReply(body: string): Exclude<ReplyLabel, "none"> {
  const head = ownWords(body)
    .replace(/`[^`\n]*`/g, "``")
    .split(/(?<=[.!?])\s+|(?<=。)|\n+/)
    .map((s) => s.replace(/^[\s*_\-#]+/, "").trim())
    .filter(Boolean)
    .slice(0, HEAD_SENTENCES);
  if (head.some((s) => PARTIAL.test(s))) return "unclear";
  const declined = head.some(
    (s) => DECLINED.test(s) || DECLINED_WITHIN.test(s) || DECLINED_JA.test(s),
  );
  const accepted = head.some(
    (s) =>
      !NOT_FIXED.test(s) &&
      (AGREED.test(s) || CHANGED.test(s) || FIXED_IN.test(s) || FIXED_JA.test(s)),
  );
  if (accepted === declined) return "unclear";
  return accepted ? "accepted" : "declined";
}

/** Commit ids a reply names, as lowercase hex prefixes. */
export function commitsNamed(body: string): string[] {
  const found = ownWords(body).match(/(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])/gi) ?? [];
  return [...new Set(found.map((s) => s.toLowerCase()))].slice(0, MAX_SHAS);
}

/**
 * The reply that decides, from the replies that count, oldest first: the latest one with a
 * plain answer, so a later "thanks" does not hide it.
 */
export function decidingReply(bodies: readonly string[]): { label: ReplyLabel; body?: string } {
  for (const body of bodies.toReversed()) {
    const label = classifyReply(body);
    if (label !== "unclear") return { label, body };
  }
  return { label: bodies.length > 0 ? "unclear" : "none" };
}

/** Replies to one reviewer's findings at one level. */
export interface ReplyTally {
  /** Findings whose replies were read; 0 for records written before replies were. */
  read: number;
  accepted: number;
  commitConfirmed: number;
  declined: number;
  unclear: number;
}

export const zeroReplyTally = (): ReplyTally => ({
  read: 0,
  accepted: 0,
  commitConfirmed: 0,
  declined: 0,
  unclear: 0,
});

export function addReply(t: ReplyTally, r: ReplyOutcome): void {
  t.read++;
  if (r.label === "none") return;
  t[r.label]++;
  if (r.label === "accepted" && r.commitConfirmed) t.commitConfirmed++;
}

/**
 * Share of answered findings that were accepted, as whole percents: `low` counts every
 * unclear reply as declined, `high` as accepted. Null when nothing was answered.
 */
export function acceptanceRange(t: ReplyTally): { low: number; high: number } | null {
  const replied = t.accepted + t.declined + t.unclear;
  if (replied === 0) return null;
  const percent = (n: number) => Math.round((100 * n) / replied);
  return { low: percent(t.accepted), high: percent(t.accepted + t.unclear) };
}
