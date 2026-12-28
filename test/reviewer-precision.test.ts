import { describe, expect, it } from "vitest";
import { FEEDBACK_FOOTER, renderSelfReview, SELF_REVIEW_MARKER } from "../src/adapters/self.js";
import type { FindingFeedback } from "../src/core/feedback.js";
import { embedDecision } from "../src/core/decision.js";
import { buildReport, type DecisionRecord, renderReport } from "../src/core/report.js";
import { collectFeedback } from "../src/engine/feedback.js";
import { FakeGitHub, file, REPO } from "./fakes.js";

const fb = (over: Partial<FindingFeedback> = {}): FindingFeedback => ({
  reviewer: "self",
  commentId: 1,
  path: "a.ts",
  line: 1,
  useful: 0,
  wrong: 0,
  resolved: false,
  outdated: false,
  ...over,
});

/** A minimal record: one completed self step at the given strategy level. */
function record(feedback?: FindingFeedback[], level: "L1" | "L2" = "L2"): DecisionRecord {
  return {
    decision: {
      schema: 1,
      repo: "acme/app",
      pr: 1,
      headSha: "h",
      baseSha: "b",
      policyHash: "x",
      mode: "shadow",
      author: { login: "a", association: "MEMBER" },
      rule: { level, floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
      triage: { ok: true, proposedLevel: level, reasons: [] },
      checkers: {},
      resolution: {
        finalLevel: level,
        applied: false,
        audit: false,
        downgrade: {
          className: null,
          stage: "shadow",
          effectiveStage: "shadow",
          reason: "shadow",
          targetLevel: level,
        },
      },
      strategyLevel: level,
      steps: [{ reviewer: "self", role: "primary", state: "completed", findingsCount: 3 }],
      gate: {
        conclusion: "neutral",
        enforcedConclusion: "success",
        reasons: [],
        humanRequired: false,
        humanApproved: false,
      },
      missCandidate: false,
      decidedAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    } as DecisionRecord["decision"],
    labels: [],
    ...(feedback ? { feedback } : {}),
    source: "replay",
  };
}

const tally = (r: DecisionRecord[], level: "L1" | "L2" = "L2") =>
  buildReport(r).quality.reviewers.find((x) => x.name === "self")?.feedbackByLevel[level];

describe("reviewer precision in the report", () => {
  // Protects: findings are counted per reviewer and per level, and a finding's label follows its votes.
  it("counts posted, useful, wrong and unlabelled findings per level", () => {
    const r = [
      record([fb({ useful: 2 }), fb({ wrong: 1 }), fb({}), fb({ useful: 1, wrong: 1 })], "L2"),
      record([fb({ useful: 1 })], "L1"),
    ];
    expect(tally(r, "L2")).toEqual({ posted: 4, useful: 1, wrong: 1, unlabelled: 2, actedOn: 0 });
    expect(tally(r, "L1")).toMatchObject({ posted: 1, useful: 1 });
    const text = renderReport(buildReport(r));
    expect(text).toContain(
      "self L2: posted 4, useful 1, wrong 1, unlabelled 2, acted on 0, precision 50%",
    );
    expect(text).toContain(
      "self L1: posted 1, useful 1, wrong 0, unlabelled 0, acted on 0, precision 100%",
    );
    expect(text).toContain("Convention: 👍");
  });

  // Protects: precision is "–", not 0% or NaN, when nobody labelled a finding.
  it("shows a dash for precision when there are no labels", () => {
    const text = renderReport(buildReport([record([fb({}), fb({})])]));
    expect(text).toContain("posted 2, useful 0, wrong 0, unlabelled 2, acted on 0, precision –");
    expect(text).not.toContain("NaN");
  });

  // Protects: resolved threads and outdated lines count as acted on, independent of reactions.
  it("counts a resolved thread or a changed line as acted on", () => {
    const r = [record([fb({ resolved: true }), fb({ outdated: true }), fb({ wrong: 1 }), fb({})])];
    expect(tally(r)).toMatchObject({ posted: 4, actedOn: 2, wrong: 1, unlabelled: 3 });
  });

  // Protects: replies are reported as their own range and never move the reaction precision.
  it("reports acceptance from replies apart from precision", () => {
    const reply = (label: "accepted" | "declined" | "unclear" | "none", commitConfirmed = false) =>
      fb({ reply: { label, commitConfirmed } });
    const text = renderReport(
      buildReport([
        record([
          reply("accepted", true),
          reply("accepted"),
          reply("declined"),
          reply("unclear"),
          reply("none"),
        ]),
      ]),
    );
    expect(text).toContain(
      "self L2: replied 4 of 5, accepted 2 (commit confirmed 1), declined 1, unclear 1, acceptance 50–75%",
    );
    expect(text).toContain("posted 5, useful 0, wrong 0, unlabelled 5, acted on 0, precision –");
    // Records from before replies were read have no acceptance section.
    expect(renderReport(buildReport([record([fb({})])]))).not.toContain("Finding acceptance");
  });

  // Protects: JSONL written before `feedback` existed still reports, with no precision section.
  it("reports records without feedback and prints no precision section", () => {
    const text = renderReport(buildReport([record(undefined)]));
    expect(text).toContain("Reviewer quality");
    expect(text).not.toContain("Reviewer precision");
    expect(tally([record(undefined)])).toMatchObject({ posted: 0 });
  });
});

function setup() {
  const gh = new FakeGitHub();
  gh.addPr(1, [file("a.ts")]);
  gh.permissions.set("carol", "write");
  gh.permissions.set("dave", "triage");
  gh.permissions.set("stranger", "read");
  return gh;
}
const post = (gh: FakeGitHub, reviewer = "self") =>
  gh.createReview(REPO, 1, {
    event: "COMMENT",
    body: `<!-- ${SELF_REVIEW_MARKER}:${reviewer}:abcdef1234567 -->\n#### Automated review`,
    commitId: "abcdef1234567",
    comments: [{ path: "a.ts", line: 1, body: "x" }],
  });
const commentIdOf = (gh: FakeGitHub, reviewId: number) =>
  gh.prs.get(1)?.lineComments.find((c) => c.reviewId === reviewId)?.id as number;
const react = (login: string, content: string, type = "User") => ({
  userLogin: login,
  userType: type,
  content,
});

describe("collectFeedback", () => {
  // Protects: only the PR author's and collaborators' thumbs count; bots, strangers and other emoji do not.
  it("counts author and collaborator reactions and ignores bots, strangers and other emoji", async () => {
    const gh = setup();
    const id = commentIdOf(gh, await post(gh));
    gh.reactions.set(id, [
      react("alice", "+1"),
      react("carol", "+1"),
      react("dave", "-1"),
      react("stranger", "+1"),
      react("coderabbitai[bot]", "-1", "Bot"),
      react("some-app", "-1", "Bot"),
      react("carol", "heart"),
    ]);
    const [f] = await collectFeedback(gh, REPO, 1, "alice");
    expect(f).toMatchObject({ reviewer: "self", commentId: id, useful: 2, wrong: 1 });
  });

  // Protects: thread state from GraphQL becomes resolved/outdated and the path/line of the finding.
  it("reads resolved and outdated from the thread of each comment", async () => {
    const gh = setup();
    const a = await post(gh);
    const b = await post(gh);
    gh.threadStates.set(1, [
      { commentId: commentIdOf(gh, a), isResolved: true, isOutdated: false, path: "a.ts", line: 4 },
      {
        commentId: commentIdOf(gh, b),
        isResolved: false,
        isOutdated: true,
        path: "a.ts",
        line: null,
      },
    ]);
    const out = await collectFeedback(gh, REPO, 1, "alice");
    expect(out).toMatchObject([
      { resolved: true, outdated: false, line: 4 },
      { resolved: false, outdated: true, line: null },
    ]);
  });

  // Protects: only self-review comments are read, attributed to the reviewer named in the marker.
  // Protects: a finding counts at the level its own review ran at, not the level of a later
  // head's decision that the replay happens to record.
  it("takes each review's level from the decision recorded on that review's head", async () => {
    const gh = setup();
    await post(gh);
    const l3 = record(undefined, "L2").decision;
    gh.checkRuns.push({
      id: 900,
      name: "review-gate",
      headSha: "abcdef1234567",
      summary: embedDecision({ ...l3, strategyLevel: "L3", headSha: "abcdef1234567" }),
    } as never);
    const [f] = await collectFeedback(gh, REPO, 1, "alice");
    expect(f?.level).toBe("L3");
    // Reported at L3 even though the replayed decision is L1.
    const tallyL3 = buildReport([record([f as FindingFeedback], "L1")]).quality.reviewers.find(
      (x) => x.name === "self",
    )?.feedbackByLevel.L3;
    expect(tallyL3?.posted).toBe(1);
  });

  it("ignores reviews that are not self reviews and keeps each reviewer's id", async () => {
    const gh = setup();
    await gh.createReview(REPO, 1, {
      event: "COMMENT",
      body: "human review",
      commitId: "h",
      comments: [{ path: "a.ts", line: 1, body: "x" }],
    });
    await post(gh, "deep");
    const out = await collectFeedback(gh, REPO, 1, "alice");
    expect(out.map((x) => x.reviewer)).toEqual(["deep"]);
  });
});

describe("the review footer", () => {
  // Protects: the reaction convention is stated on the review, but only when inline comments exist.
  it("states the convention when there are inline comments", () => {
    expect(renderSelfReview("self", "abcdef1", "s", [], [], 2)).toContain(FEEDBACK_FOOTER);
    expect(renderSelfReview("self", "abcdef1", "s", [])).not.toContain(FEEDBACK_FOOTER);
    expect(FEEDBACK_FOOTER).toContain("👍");
    expect(FEEDBACK_FOOTER).toContain("👎");
  });
});
