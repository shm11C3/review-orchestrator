import { createAppAuth } from "@octokit/auth-app";
import { OctokitPort } from "../github/octokit.js";
import type { GitHubPort } from "../github/port.js";
import type { ServerConfig } from "./config.js";

/**
 * GitHub clients acting as the App's installations. Installation tokens are cached by
 * `@octokit/auth-app` until shortly before they expire.
 */
export function installationPorts(config: ServerConfig): (id: number) => Promise<GitHubPort> {
  const auth = createAppAuth({ appId: config.appId, privateKey: config.privateKey });
  return async (installationId) => {
    const { token } = await auth({ type: "installation", installationId });
    return new OctokitPort(token, config.githubApiUrl, {
      id: config.appId,
      slug: config.appSlug,
    });
  };
}
