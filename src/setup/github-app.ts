import { createPrivateKey, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** Permissions and events the App needs (spec §18.3). */
export const APP_PERMISSIONS = {
  checks: "write",
  statuses: "write",
  pull_requests: "write",
  issues: "write",
  contents: "read",
  metadata: "read",
} as const;
export const APP_EVENTS = ["pull_request", "pull_request_review", "check_run", "issue_comment"];

export interface ManifestOptions {
  name: string;
  webhookUrl: string;
  redirectUrl?: string;
  homepage?: string;
}

/** A GitHub App manifest: the App is created with these settings in one step. */
export function appManifest(o: ManifestOptions): Record<string, unknown> {
  return {
    name: o.name,
    url: o.homepage ?? "https://github.com/shm11C3/review-orchestrator",
    description:
      "Routes pull requests to reviewers by review level and gates merges (self-hosted).",
    hook_attributes: { url: o.webhookUrl, active: true },
    ...(o.redirectUrl ? { redirect_url: o.redirectUrl } : {}),
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: APP_EVENTS,
  };
}

/** GitHub issues PKCS#1 keys; Web Crypto (Cloudflare Workers) needs PKCS#8. */
export function toPkcs8(pem: string): string {
  return createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString();
}

export interface CreatedApp {
  id: number;
  slug: string;
  html_url: string;
  pem: string;
  webhook_secret: string;
}

export function envFileFor(app: CreatedApp): string {
  return [
    "# review-orchestrator GitHub App credentials. Keep this file secret and out of git.",
    `GITHUB_APP_ID=${app.id}`,
    `GITHUB_APP_SLUG=${app.slug}`,
    `GITHUB_WEBHOOK_SECRET=${app.webhook_secret}`,
    `GITHUB_APP_PRIVATE_KEY="${toPkcs8(app.pem).trim().replace(/\n/g, "\\n")}"`,
    "# Repositories this server may act on, comma separated (owner/repo).",
    "ALLOWED_REPOS=",
    "",
  ].join("\n");
}

const page = (body: string) =>
  `<!doctype html><meta charset="utf-8"><title>review-orchestrator</title><body style="font-family:system-ui;max-width:40rem;margin:3rem auto;line-height:1.5">${body}</body>`;

/**
 * Create a GitHub App from the manifest in the user's own browser. A local server on
 * 127.0.0.1 posts the manifest to GitHub and receives the one-time code, which is
 * exchanged for the App's credentials and written to a file only the user can read.
 */
export async function createAppInteractively(opts: {
  name: string;
  webhookUrl: string;
  org?: string;
  out: string;
  force: boolean;
  githubUrl?: string;
  apiUrl?: string;
  log: (m: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<CreatedApp> {
  if (existsSync(opts.out) && !opts.force) {
    throw new Error(`${opts.out} exists; use --force to overwrite it`);
  }
  const githubUrl = opts.githubUrl ?? "https://github.com";
  const apiUrl = opts.apiUrl ?? "https://api.github.com";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const state = randomBytes(16).toString("hex");
  const target = opts.org
    ? `${githubUrl}/organizations/${encodeURIComponent(opts.org)}/settings/apps/new`
    : `${githubUrl}/settings/apps/new`;

  return new Promise<CreatedApp>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const { port } = server.address() as AddressInfo;
      const redirectUrl = `http://127.0.0.1:${port}/callback`;
      if (url.pathname === "/") {
        const manifest = JSON.stringify(
          appManifest({ name: opts.name, webhookUrl: opts.webhookUrl, redirectUrl }),
        ).replace(/"/g, "&quot;");
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(
          page(
            `<p>Creating the GitHub App <b>${opts.name.replace(/</g, "&lt;")}</b>. GitHub will ask you to confirm.</p><form id="f" method="post" action="${target}?state=${state}"><input type="hidden" name="manifest" value="${manifest}"><button>Continue to GitHub</button></form><script>document.getElementById("f").submit()</script>`,
          ),
        );
        return;
      }
      if (url.pathname === "/callback") {
        const code = url.searchParams.get("code");
        if (url.searchParams.get("state") !== state || !code) {
          res.statusCode = 400;
          res.end(page("<p>Invalid callback. Start again from the command line.</p>"));
          return;
        }
        fetchImpl(`${apiUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, {
          method: "POST",
          headers: { accept: "application/vnd.github+json" },
        })
          .then(async (r) => {
            if (!r.ok)
              throw new Error(`GitHub returned ${r.status}: ${(await r.text()).slice(0, 200)}`);
            return (await r.json()) as CreatedApp;
          })
          .then((app) => {
            writeFileSync(opts.out, envFileFor(app), { mode: 0o600 });
            res.setHeader("content-type", "text/html; charset=utf-8");
            res.end(
              page(
                `<p>Created <a href="${app.html_url}">${app.slug}</a>. The credentials were saved on your computer; you can close this tab.</p><p>Next, install the App on your repositories: <a href="${app.html_url}/installations/new">${app.html_url}/installations/new</a></p>`,
              ),
            );
            server.close();
            resolve(app);
          })
          .catch((e: unknown) => {
            res.statusCode = 500;
            res.end(page("<p>Could not finish creating the App. See the terminal.</p>"));
            server.close();
            reject(e);
          });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      opts.log(`Open http://127.0.0.1:${port}/ in your browser to create the GitHub App.`);
    });
    setTimeout(
      () => {
        server.close();
        reject(new Error("timed out waiting for GitHub (10 minutes)"));
      },
      10 * 60 * 1000,
    ).unref();
  });
}
