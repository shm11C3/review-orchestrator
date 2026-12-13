import { createHash } from "node:crypto";
import type { ChangedFile } from "./types.js";

/** `@@ -a,b +c,d @@ section` becomes `@@`: line numbers and the section heading shift on a rebase. */
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/gm;

/**
 * A key for the content of a pull request's change, independent of the commits that carry
 * it (ADR 0005 結果). A rebase that only moves the hunks keeps the key; any change to a
 * file, a path, a status or a changed line alters it.
 *
 * Undefined when the change cannot be keyed completely (a file without a patch, such as a
 * binary or a very large diff, or a truncated file list): the review is then never reused.
 */
export function patchKey(files: readonly ChangedFile[], truncated: boolean): string | undefined {
  if (truncated || files.length === 0) return undefined;
  const parts: string[] = [];
  for (const f of files) {
    if (f.patch === undefined) return undefined;
    parts.push(
      JSON.stringify([
        f.path,
        f.previousPath ?? null,
        f.status,
        f.patch.replace(HUNK_HEADER, "@@"),
      ]),
    );
  }
  parts.sort();
  return `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;
}
