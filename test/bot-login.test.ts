import { describe, expect, it, vi } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { OctokitPort } from "../src/github/octokit.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

type Author = { __typename: string; login: string } | null;

/** Runs the real GraphQL mapping over a response whose thread was opened by `author`. */
function portAnswering(author: Author, body: string) {
  const port = new OctokitPort("t");
  vi.spyOn(port.octokit, "request").mockImplementation((async () => ({
    data: {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "PRRT_1",
                  isResolved: false,
                  isOutdated: false,
                  path: "src/a.ts",
                  line: 2,
                  originalLine: 2,
                  comments: {
                    nodes: [
                      {
                        databaseId: 501,
                        id: "RC_501",
                        body,
                        createdAt: "2026-12-10T00:00:00Z",
                        author,
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    },
  })) as never);
  return port;
}

const files = [file("src/a.ts", { patch: "@@ -1,2 +1,2 @@\n ctx\n+added" })];

/** First review posts a low finding; the second reports the same one as medium. */
async function reReview(author: Author) {
  const gh = new FakeGitHub();
  gh.addPr(1, files);
  const run = async (severity: string, headSha: string) => {
    const rc: RunContext = {
      gh,
      repo: REPO,
      ctx: prContext(files, { headSha }),
      policy: fixturePolicy().policy,
      env: {},
      dryRun: false,
      now: () => new Date("2026-12-12T00:00:00Z"),
      debounce: async () => "ready",
      log: () => {},
      botLogin: "github-actions[bot]",
    };
    const finding = {
      path: "src/a.ts",
      line: 2,
      severity,
      title: "Unchecked sum",
      body: "It wraps.",
      evidence: "added",
    };
    const llm = new FakeLlm({
      review: { summary: "s", verdict: "approve", verdict_reason: "r", findings: [finding] },
    });
    const step = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    return { step, prompt: llm.calls[0]?.user ?? "" };
  };
  await run("low", "aaaaaaa1");
  const port = portAnswering(author, gh.commentReviews[0]?.comments[0]?.body ?? "");
  gh.listReviewThreads = (r, n) => port.listReviewThreads(r, n);
  return { gh, ...(await run("medium", "aaaaaaa2")) };
}

describe("own findings across GitHub's two forms of a bot login", () => {
  // Protects: GraphQL names the bot without "[bot]", REST with it; either way the re-review
  // finds its own thread, keeps the severity and replies there.
  it.each(["github-actions", "github-actions[bot]"])(
    "carries over the earlier finding when GraphQL names the bot %s",
    async (login) => {
      const { gh, step, prompt } = await reReview({ __typename: "Bot", login });
      expect(prompt).toContain('<untrusted kind="previous-review">');
      expect(step).toMatchObject({ findingsCount: 1, maxSeverity: "low" });
      expect(gh.replies).toHaveLength(1);
      expect(gh.commentReviews[1]?.comments).toEqual([]);
    },
  );

  // Protects: the login is matched by actor type, so nobody else's thread is taken as ours.
  it.each([
    ["a user with the bot's bare name", { __typename: "User", login: "github-actions" }],
    ["another bot", { __typename: "Bot", login: "coderabbitai" }],
    ["a deleted account", null],
  ])("does not take a thread by %s as its own", async (_who, author) => {
    const { gh, step, prompt } = await reReview(author);
    expect(prompt).not.toContain("previous-review");
    expect(step).toMatchObject({ findingsCount: 1, maxSeverity: "medium" });
    expect(gh.replies).toEqual([]);
  });
});
