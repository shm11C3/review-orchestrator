import picomatch from "picomatch";

const cache = new Map<string, (path: string) => boolean>();

/**
 * Match a repository path against glob patterns. Patterns without a slash also match
 * the basename (so `Cargo.lock` matches `crates/x/Cargo.lock`). Dotfiles are matched.
 */
export function matchesAny(path: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const key = patterns.join("\u0000");
  let matcher = cache.get(key);
  if (!matcher) {
    const withSlash = patterns.filter((p) => p.includes("/"));
    const bare = patterns.filter((p) => !p.includes("/"));
    const full = withSlash.length ? picomatch(withSlash, { dot: true }) : () => false;
    const base = bare.length ? picomatch(bare, { dot: true, basename: true }) : () => false;
    matcher = (p: string) => full(p) || base(p);
    cache.set(key, matcher);
  }
  return matcher(path);
}

/** Paths a change touches, including the old path of a rename. */
export function pathsOf(file: { path: string; previousPath?: string }): string[] {
  return file.previousPath && file.previousPath !== file.path
    ? [file.path, file.previousPath]
    : [file.path];
}
