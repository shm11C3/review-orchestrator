/**
 * Lines of the new file that a pull request review comment can be attached to: every
 * context and added line inside a hunk of a unified diff (GitHub rejects the whole review
 * when a comment points anywhere else). Removed lines have no new-side number.
 */
export function commentableLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let next: number | null = null;
  for (const raw of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      next = Number(header[1]);
      continue;
    }
    if (next === null) continue;
    if (raw.startsWith("+") || raw.startsWith(" ") || raw === "") {
      lines.add(next);
      next++;
    }
    // "-" (removed) and "\ No newline at end of file" do not occupy a new-side line.
  }
  return lines;
}
