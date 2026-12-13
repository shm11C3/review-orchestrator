import { createHash } from "node:crypto";
import type { ChangedFile } from "./types.js";

/** `@@ -a,b +c,d @@ section` becomes `@@`: line numbers and the section heading shift on a rebase. */
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/gm;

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
    if (f.patch === undefined) return undefined;
    // A removed file's patch already holds its whole content.
    if (f.status !== "removed" && !f.blobSha) return undefined;
    parts.push(
      JSON.stringify([
        f.path,
        f.previousPath ?? null,
        f.status,
        f.blobSha ?? null,
        f.patch.replace(HUNK_HEADER, "@@"),
      ]),
    );
  }
  parts.sort();
  return `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;
}
