import { pathsOf } from "../core/glob.js";
import type { ChangedFile, Finding } from "../core/types.js";

/**
 * Deterministic filter over the model's findings (ADR 0017). The model is asked to quote
 * the lines a finding is about; a finding whose quote is not in the text the model could
 * see is a guess, and a guess is not posted. Pure: no I/O, no model.
 */

/** Shortest evidence (after whitespace is collapsed) that can count as a quote. */
export const MIN_EVIDENCE_CHARS = 4;

/** A finding as the model reported it, before it is filtered. */
export interface RawFinding extends Finding {
  /** Exact quoted line(s) the finding is about. Model output: untrusted. */
  evidence: string;
  /** File the evidence was taken from, when it is not the finding's own path. */
  evidencePath?: string;
}

export type DropReason = "no_evidence" | "evidence_not_found" | "asks_author_to_verify" | "info";

export interface FilterResult {
  kept: Finding[];
  dropped: Record<DropReason, number>;
}

/** Text the reviewer read with its repository tools, by path. */
export interface ReadTexts {
  get(path: string): readonly string[];
}

export const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The lines of a patch without their `+`, `-` or space marker, and without hunk headers. */
function patchWithoutMarkers(patch: string): string {
  return patch
    .split("\n")
    .filter((l) => !l.startsWith("@@") && !l.startsWith("\\"))
    .map((l) => l.slice(1))
    .join("\n");
}

/**
 * One side of a patch: the code before (`-` and context lines) or after (`+` and context
 * lines) the change, so a quote spanning a replacement matches the version it came from.
 */
function patchSide(patch: string, side: "old" | "new"): string {
  const drop = side === "old" ? "+" : "-";
  return patch
    .split("\n")
    .filter((l) => !l.startsWith("@@") && !l.startsWith("\\") && !l.startsWith(drop))
    .map((l) => l.slice(1))
    .join("\n");
}

/** Evidence as quoted from a diff may keep the `+`/`-` markers; try it with and without. */
function evidenceVariants(evidence: string): string[] {
  const plain = collapse(evidence);
  const stripped = collapse(
    evidence
      .split("\n")
      .map((l) => l.replace(/^[+-] ?/, ""))
      .join("\n"),
  );
  return [...new Set([plain, stripped])].filter((e) => e.length >= MIN_EVIDENCE_CHARS);
}

/**
 * Phrasing that hands a check back to the author ("Confirm X is declared", "Please verify",
 * "make sure ...", "consider checking ..."). A reviewer able to check says what it found;
 * one that is not should stay silent. Anchored to imperative or directed forms so a finding
 * about code ("the token is never verified") is not caught.
 */
const ASKS_AUTHOR =
  /(?:^|[.!?;:\n]\s*(?:[-*]\s*)?)(?:confirm|verify|double[- ]?check|make sure|be sure|ensure that|ensure the|consider (?:checking|verifying|confirming|double[- ]?checking))\b|\b(?:please|kindly)\s+(?:confirm|verify|double[- ]?check|check|make sure|ensure)\b|\b(?:make sure|be sure|worth (?:checking|verifying|confirming|double[- ]?checking))\b|\bconsider (?:checking|verifying|confirming|double[- ]?checking)\b|\b(?:author|you)\s+(?:should|could|may want to|might want to|need to|needs to)\s+(?:confirm|verify|double[- ]?check|check)\b/i;

export function asksAuthorToVerify(f: { title: string; body: string }): boolean {
  return ASKS_AUTHOR.test(f.title) || ASKS_AUTHOR.test(f.body);
}

/** Patch of the changed file at `path` (by new or previous path). */
function patchOf(files: readonly ChangedFile[], path: string): string | undefined {
  return files.find((f) => pathsOf(f).includes(path))?.patch;
}

/**
 * Whether the evidence quote occurs in a source the reviewer actually had: the diff of the
 * finding's file (or of `evidencePath`), or text it read with a tool from `evidencePath`
 * (default: the finding's file).
 */
export function evidenceIsPresent(
  f: RawFinding,
  files: readonly ChangedFile[],
  read: ReadTexts,
  withheld: ReadonlySet<string>,
): boolean {
  const variants = evidenceVariants(f.evidence);
  if (variants.length === 0) return false;
  const sources: string[] = [];
  for (const path of new Set([f.path, ...(f.evidencePath ? [f.evidencePath] : [])])) {
    if (withheld.has(path)) continue;
    const patch = patchOf(files, path);
    if (patch) {
      sources.push(
        collapse(patch),
        collapse(patchWithoutMarkers(patch)),
        collapse(patchSide(patch, "old")),
        collapse(patchSide(patch, "new")),
      );
    }
    for (const t of read.get(path)) sources.push(collapse(t));
  }
  return variants.some((e) => sources.some((s) => s.includes(e)));
}

/**
 * Keeps the findings that quote evidence the reviewer had, drops the rest, and counts why.
 * `info` findings are dropped too: a finding needs a concrete failure to be worth a comment.
 */
export function filterFindings(
  findings: readonly RawFinding[],
  files: readonly ChangedFile[],
  read: ReadTexts,
  withheld: ReadonlySet<string> = new Set(),
): FilterResult {
  const dropped: Record<DropReason, number> = {
    no_evidence: 0,
    evidence_not_found: 0,
    asks_author_to_verify: 0,
    info: 0,
  };
  const kept: Finding[] = [];
  for (const raw of findings) {
    const { evidence, evidencePath: _evidencePath, ...f } = raw;
    if (f.severity === "info") dropped.info++;
    else if (asksAuthorToVerify(f)) dropped.asks_author_to_verify++;
    else if (collapse(evidence).length === 0) dropped.no_evidence++;
    else if (!evidenceIsPresent(raw, files, read, withheld)) dropped.evidence_not_found++;
    else kept.push(f);
  }
  return { kept, dropped };
}

/** One line for the step note, or undefined when nothing was dropped. */
export function describeDropped(d: Record<DropReason, number>): string | undefined {
  const parts = [
    d.no_evidence ? `${d.no_evidence} without evidence` : "",
    d.evidence_not_found ? `${d.evidence_not_found} with evidence not found in the diff` : "",
    d.asks_author_to_verify ? `${d.asks_author_to_verify} asking the author to verify` : "",
    d.info ? `${d.info} info-level` : "",
  ].filter(Boolean);
  return parts.length > 0 ? `dropped findings: ${parts.join(", ")}` : undefined;
}
