import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { gitBlobSha, readSnapshot } from "../src/adapters/repository-snapshot.js";
import { OctokitPort } from "../src/github/octokit.js";
import { REPO, tarball } from "./fakes.js";

const sha = (text: string) => gitBlobSha(Buffer.from(text));
const stream = (b: Buffer) => new Blob([new Uint8Array(b)]).stream() as ReadableStream<Uint8Array>;
const texts = (m: Map<string, Buffer>) => [...m.values()].map((b) => b.toString("utf8"));

describe("readSnapshot", () => {
  // Protects: the hash is git's own, so it can be compared with the tree's blob shas.
  it("hashes a blob as git does", () => {
    // echo 'hello' | git hash-object --stdin
    expect(sha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  // Protects: whatever the archive holds, only the blobs the caller asked for (never an
  // excluded file) are kept, and a file .gitattributes rewrote is not taken for the original.
  it("keeps only wanted blobs, matched by content", async () => {
    const found = await readSnapshot(
      tarball([
        { path: "a/b/c/d/deep.rs", text: "fn deep() {}\n" },
        { path: "secret.md", text: "SECRET" },
        { path: "rewritten.txt", text: "$Format:changed$" },
        { path: "link", text: "a/b", mode: "120000" },
        { path: `${"long/".repeat(60)}x.ts`, text: "x".repeat(1500) },
      ]),
      new Set([sha("fn deep() {}\n"), sha("$Format:%H$"), sha("x".repeat(1500))]),
    );
    expect(texts(found)).toEqual(["fn deep() {}\n", "x".repeat(1500)]);
  });

  // Protects: a cut-off or damaged download is an error, never a quietly partial repository.
  it("fails on a truncated or unreadable archive", async () => {
    const wanted = new Set([sha("missing")]);
    const whole = Buffer.from(
      await new Response(tarball([{ path: "a", text: "a".repeat(5000) }])).arrayBuffer(),
    );
    await expect(
      readSnapshot(stream(whole.subarray(0, whole.length - 20)), wanted),
    ).rejects.toBeInstanceOf(Error);
    await expect(readSnapshot(stream(gzipSync(Buffer.alloc(512, "x"))), wanted)).rejects.toThrow(
      "unreadable entry size",
    );
  });

  // Protects: an archive of the pull request's making cannot exhaust memory.
  it("stops at its limits", async () => {
    const files = Array.from({ length: 5 }, (_, i) => ({
      path: `f${i}`,
      text: String(i).repeat(1000),
    }));
    const wanted = new Set(files.map((f) => sha(f.text)));
    expect((await readSnapshot(tarball(files), wanted, { maxKeptBytes: 2500 })).size).toBe(2);
    expect((await readSnapshot(tarball(files), wanted, { maxUnpackedBytes: 1 })).size).toBe(0);
  });
});

describe("OctokitPort.getArchive", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  // Protects: the archive endpoint answers with a redirect; the body arrives as a stream.
  it("follows GitHub's redirect and streams the archive", async () => {
    const body = Buffer.from(
      await new Response(tarball([{ path: "src/x.ts", text: "x" }])).arrayBuffer(),
    );
    const urls: string[] = [];
    server = createServer((req, res) => {
      urls.push(req.url ?? "");
      if (req.url?.startsWith("/repos/")) res.writeHead(302, { location: "/download" }).end();
      else res.writeHead(200, { "content-type": "application/x-gzip" }).end(body);
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const archive = await new OctokitPort("t", `http://127.0.0.1:${port}`).getArchive(REPO, "abc");
    expect(texts(await readSnapshot(archive, new Set([sha("x")])))).toEqual(["x"]);
    expect(urls).toEqual(["/repos/acme/app/tarball/abc", "/download"]);
  });
});
