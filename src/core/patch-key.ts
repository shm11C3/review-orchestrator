import { createHash } from "node:crypto";
import type { ChangedFile } from "./types.js";

/** `@@ -a,b +c,d @@ section` becomes `@@`: line numbers and the section heading shift on a rebase. */
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/gm;

/** One file's change as text to hash, or undefined when GitHub gives not all of it. */
function fileContent(f: ChangedFile): string | undefined {
  if (f.patch === undefined) return undefined;
  // A removed file's patch already holds its whole content.
  if (f.status !== "removed" && !f.blobSha) return undefined;
  return JSON.stringify([
    f.path,
    f.previousPath ?? null,
    f.status,
    f.blobSha ?? null,
    f.patch.replace(HUNK_HEADER, "@@"),
  ]);
}

/**
 * A short key for one file's change, stable like `patchKey`; undefined when it cannot be keyed.
 * 132 bits: an author must not be able to craft two versions of a file with the same key.
 */
export function fileKey(f: ChangedFile): string | undefined {
  const content = fileContent(f);
  return content && createHash("sha256").update(content).digest("base64url").slice(0, 22);
}

/**
 * A key for the content of a pull request's change, independent of the commits that carry
 * it (ADR 0005 結果). Each file contributes its path, status, normalized patch and its git
 * blob at the head: the blob pins the whole post-change file, so the same hunk text applied
 * at a different place (two functions with identical context) gives a different key, while
 * a rebase onto a base that did not touch the file keeps it.
 *
 * Undefined when the change cannot be keyed completely (a file without a patch, such as a
 * binary or a very large diff, a non-removed file without a blob, or a truncated file list):
 * the review is then never reused.
 */
export function patchKey(files: readonly ChangedFile[], truncated: boolean): string | undefined {
  if (truncated || files.length === 0) return undefined;
  const parts: string[] = [];
  for (const f of files) {
    const content = fileContent(f);
    if (content === undefined) return undefined;
    parts.push(content);
  }
  parts.sort();
  return `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;
}
