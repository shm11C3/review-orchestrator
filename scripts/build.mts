import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BuildOptions, build } from "rolldown";

type Minify = NonNullable<NonNullable<BuildOptions["output"]>["minify"]>;

/**
 * The bundles are committed, so they are built without source maps (no local paths) and
 * kept readable. BUILD_MINIFY=full|dce-only|none is only for comparing sizes.
 */
const MINIFY: Record<string, Minify> = {
  none: false,
  "dce-only": "dce-only",
  full: true,
};
const minify = MINIFY[process.env.BUILD_MINIFY ?? "none"] ?? false;

const targets = [
  { input: "src/apps/action/main.ts", file: "dist/action.js", banner: "" },
  { input: "src/apps/cli/main.ts", file: "dist/cli.js", banner: "#!/usr/bin/env node" },
  { input: "src/apps/server/main.ts", file: "dist/server.js", banner: "" },
];

/** Package directories (inside node_modules) that ended up in a bundle. */
const bundled = new Set<string>();

for (const t of targets) {
  const out = await build({
    input: t.input,
    platform: "node",
    logLevel: "warn",
    output: {
      file: t.file,
      format: "esm",
      codeSplitting: false,
      sourcemap: false,
      minify,
      comments: { legal: true },
      ...(t.banner ? { banner: t.banner } : {}),
    },
  });
  for (const chunk of out.output) {
    if (chunk.type !== "chunk") continue;
    for (const id of Object.keys(chunk.modules)) {
      const m = /^(.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)/.exec(id);
      if (m?.[1]) bundled.add(m[1]);
    }
  }
  console.log(`built ${t.file}`);
}

/**
 * The committed bundles redistribute their dependencies, so their licenses and notices
 * ship with them. Sorted for a stable diff (CI checks dist/ is up to date).
 */
function licenseFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^(licen[cs]e|notice|copying)(\.(md|txt))?$/i.test(f))
    .toSorted();
}
const entries = [...bundled]
  .map((dir) => {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name: string;
      version: string;
      license?: string;
    };
    return { dir, pkg };
  })
  .toSorted((a, b) => a.pkg.name.localeCompare(b.pkg.name));
const seen = new Set<string>();
const sections: string[] = [];
for (const { dir, pkg } of entries) {
  const id = `${pkg.name}@${pkg.version}`;
  if (seen.has(id)) continue;
  seen.add(id);
  const files = existsSync(dir) ? licenseFiles(dir) : [];
  const texts = files.map((f) => readFileSync(join(dir, f), "utf8").trim());
  sections.push(
    [
      `${id} (${pkg.license ?? "license not stated"})`,
      "-".repeat(78),
      texts.length ? texts.join("\n\n") : "No license file is included in this package.",
    ].join("\n"),
  );
}
writeFileSync(
  "dist/THIRD_PARTY_LICENSES.txt",
  `Third-party software included in the review-orchestrator bundles in dist/.\n\n${sections.join("\n\n\n")}\n`,
);
console.log(`wrote dist/THIRD_PARTY_LICENSES.txt (${sections.length} packages)`);
