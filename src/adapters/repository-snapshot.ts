import { createHash } from "node:crypto";

/** Bytes unpacked before giving up on the rest of an archive (a decompression bomb guard). */
export const MAX_UNPACKED_BYTES = 500_000_000;
/** Bytes of file content kept in memory. */
export const MAX_KEPT_BYTES = 48_000_000;

const BLOCK = 512;
const REGULAR_FILE = new Set(["0", "\0", ""]);

export interface SnapshotLimits {
  maxUnpackedBytes?: number;
  maxKeptBytes?: number;
}

/** Reads exact amounts from a stream of chunks. */
class ByteReader {
  private readonly chunks: AsyncIterator<Uint8Array>;
  private rest: Uint8Array = new Uint8Array(0);
  /** Bytes taken from the stream so far. */
  total = 0;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.chunks = source[Symbol.asyncIterator]();
  }

  /** The next `n` bytes, or null at the end of the stream; `keep: false` only skips them. */
  async take(n: number, keep = true): Promise<Buffer | null> {
    const parts: Uint8Array[] = [];
    let missing = n;
    while (missing > 0) {
      if (this.rest.length === 0) {
        const next = await this.chunks.next();
        if (next.done) {
          if (missing === n) return null;
          throw new Error("the archive ended in the middle of an entry");
        }
        this.rest = next.value;
        this.total += next.value.length;
        continue;
      }
      const part = this.rest.subarray(0, missing);
      if (keep) parts.push(part);
      this.rest = this.rest.subarray(part.length);
      missing -= part.length;
    }
    return Buffer.concat(parts);
  }

  async close(): Promise<void> {
    await this.chunks.return?.();
  }
}

/** The git object id of a blob with this content, in the hash the wanted id is written in. */
export function gitBlobSha(content: Uint8Array, algorithm: "sha1" | "sha256" = "sha1"): string {
  return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * The contents of the wanted blobs found in a gzipped tar archive of a commit, by git blob
 * sha. Entries are matched by the hash of their content, never by the path the archive gives
 * them: the pull request's own .gitattributes can leave files out of an archive or rewrite
 * them (export-ignore, export-subst), and such a file is then simply not in the result. The
 * caller asks for the blobs it may show, so nothing else is kept. Nothing is written to disk
 * or run. An archive over the limits yields what was read up to there.
 */
export async function readSnapshot(
  archive: ReadableStream<Uint8Array>,
  wanted: ReadonlySet<string>,
  limits: SnapshotLimits = {},
): Promise<Map<string, Buffer>> {
  const maxUnpacked = limits.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
  const maxKept = limits.maxKeptBytes ?? MAX_KEPT_BYTES;
  const algorithm = [...wanted].some((s) => s.length === 64) ? "sha256" : "sha1";
  const unzipped = archive.pipeThrough(
    new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  const reader = new ByteReader(unzipped as unknown as AsyncIterable<Uint8Array>);
  const found = new Map<string, Buffer>();
  let kept = 0;
  try {
    while (found.size < wanted.size) {
      const header = await reader.take(BLOCK);
      // Two zero blocks end an archive; the first one is enough.
      if (header === null || header[0] === 0) break;
      const sizeField = header
        .toString("latin1", 124, 136)
        .replace(/[\0 ]+$/, "")
        .trim();
      if (!/^[0-7]+$/.test(sizeField)) throw new Error("the archive has an unreadable entry size");
      const size = Number.parseInt(sizeField, 8);
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (reader.total + size > maxUnpacked) break;
      const isFile = REGULAR_FILE.has(header.toString("latin1", 156, 157));
      const keep = isFile && kept + size <= maxKept;
      const content = await reader.take(size, keep);
      if (content === null && size > 0) {
        throw new Error("the archive ended in the middle of an entry");
      }
      if (padding > 0) await reader.take(padding, false);
      if (!keep || content === null) continue;
      const sha = gitBlobSha(content, algorithm);
      if (!wanted.has(sha) || found.has(sha)) continue;
      found.set(sha, content);
      kept += size;
    }
  } finally {
    await reader.close();
  }
  return found;
}
