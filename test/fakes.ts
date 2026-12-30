import type { ChangedFile, CommitInfo, PullRequestContext, TokenUsage } from "../src/core/types.js";
import type {
  AppCheckInfo,
  CheckRunInfo,
  CheckRunWrite,
  CommentInfo,
  CommitChange,
  CommitStatusWrite,
  GitHubPort,
  IssueInfo,
  PullInfo,
  ReactionInfo,
  RepoRef,
  ReviewCommentInfo,
  ReviewCommentRef,
  ReviewInfo,
  ReviewLineComment,
  ReviewThreadInfo,
  ReviewThreadState,
  TreeEntry,
} from "../src/github/port.js";
import { gzipSync } from "node:zlib";
import * as v from "valibot";
import { gitBlobSha } from "../src/adapters/repository-snapshot.js";
import type {
  JsonRequest,
  LlmClient,
  LlmTool,
  ToolHandlers,
  ToolLoopBudget,
  ToolResult,
} from "../src/llm/client.js";

export const REPO: RepoRef = { owner: "acme", repo: "app" };

/** A gzipped tar like GitHub's: a global pax header, one top directory, then the files. */
export function tarball(
  entries: { path: string; text: string; mode?: string }[],
): ReadableStream<Uint8Array> {
  const parts: Buffer[] = [];
  const add = (name: string, type: string, body: Buffer, link = "") => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write(body.length.toString(8).padStart(11, "0"), 124);
    h.write(type, 156);
    h.write(link, 157);
    h.write("ustar\0", 257);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  add("pax_global_header", "g", Buffer.from("52 comment=head000\n"));
  add("acme-app-head000/", "5", Buffer.alloc(0));
  for (const e of entries) {
    const name = `acme-app-head000/${e.path}`;
    if (e.mode === "120000") add(name, "2", Buffer.alloc(0), e.text);
    else add(name, "0", Buffer.from(e.text));
  }
  parts.push(Buffer.alloc(1024));
  return new Blob([gzipSync(Buffer.concat(parts))]).stream() as ReadableStream<Uint8Array>;
}

export function file(path: string, extra: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: "@@\n-a\n+b",
    ...extra,
  };
}

export function prContext(
  files: ChangedFile[],
  extra: Partial<PullRequestContext> = {},
): PullRequestContext {
  return {
    repo: { owner: REPO.owner, name: REPO.repo },
    number: 1,
    title: "Change",
    body: "",
    author: { login: "alice", association: "MEMBER", isBot: false },
    headSha: "head000",
    baseSha: "base000",
    baseRef: "main",
    isFork: false,
    draft: false,
    labels: [],
    files,
    filesTruncated: false,
    ...extra,
  };
}

export interface FakeReviewComment extends ReviewCommentRef {
  reviewId: number;
}

interface FakePr {
  pull: PullInfo;
  files: ChangedFile[];
  reviews: ReviewInfo[];
  reviewComments: Record<number, number>;
  lineComments: FakeReviewComment[];
  comments: CommentInfo[];
}

/** In-memory GitHub with just enough behaviour for the engine. */
export class FakeGitHub implements GitHubPort {
  prs = new Map<number, FakePr>();
  files = new Map<string, string>();
  checkRuns: (CheckRunWrite & { id: number })[] = [];
  missCount = 0;
  queries: string[] = [];
  private nextId = 1;

  addPr(number: number, files: ChangedFile[], extra: Partial<PullInfo> = {}): FakePr {
    const pr: FakePr = {
      pull: {
        number,
        title: "Change",
        body: "",
        authorLogin: "alice",
        authorType: "User",
        association: "MEMBER",
        headSha: `head${number}`,
        headRepoFullName: "acme/app",
        baseSha: "base",
        baseRef: "main",
        baseRepoFullName: "acme/app",
        draft: false,
        labels: [],
        state: "open",
        mergedAt: null,
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-01T00:00:00Z",
        ...extra,
      },
      files,
      reviews: [],
      reviewComments: {},
      lineComments: [],
      comments: [],
    };
    this.prs.set(number, pr);
    return pr;
  }

  private pr(number: number): FakePr {
    const pr = this.prs.get(number);
    if (!pr) throw Object.assign(new Error("not found"), { status: 404 });
    return pr;
  }

  async getPull(_r: RepoRef, number: number) {
    return { ...this.pr(number).pull, labels: [...this.pr(number).pull.labels] };
  }
  async listFiles(_r: RepoRef, number: number) {
    return { files: this.pr(number).files, truncated: false };
  }
  /** Git blobs by sha, for getBlobText. */
  blobs = new Map<string, string>();
  /** Number of getBlobText calls: each is one API request. */
  blobCalls = 0;
  async getBlobText(_r: RepoRef, sha: string): Promise<string | null> {
    this.blobCalls++;
    return this.blobs.get(sha) ?? null;
  }
  /** Repository content at the head commit, for getTree; add entries with `addHeadFile`. */
  tree: TreeEntry[] = [];
  treeTruncated = false;
  /** Content of other commits; add entries with `addFileAt`. */
  trees = new Map<string, TreeEntry[]>();
  addFileAt(commitSha: string, path: string, text: string) {
    const sha = gitBlobSha(Buffer.from(text));
    const tree = this.trees.get(commitSha) ?? [];
    tree.push({ path, type: "blob", mode: "100644", sha, size: Buffer.byteLength(text) });
    this.trees.set(commitSha, tree);
    this.blobs.set(sha, text);
  }
  /** Commit shas getTree was asked for. */
  treeCalls: string[] = [];
  async getTree(_r: RepoRef, commitSha: string) {
    this.treeCalls.push(commitSha);
    const other = this.trees.get(commitSha);
    if (other) return { entries: other, truncated: false };
    return { entries: this.tree, truncated: this.treeTruncated };
  }
  /** Paths the head archive leaves out, as `export-ignore` in .gitattributes would. */
  archiveOmits = new Set<string>();
  archiveCalls = 0;
  async getArchive(_r: RepoRef, _commitSha: string): Promise<ReadableStream<Uint8Array>> {
    this.archiveCalls++;
    return tarball(
      this.tree
        .filter((e) => e.type === "blob" && !this.archiveOmits.has(e.path))
        .map((e) => ({ path: e.path, text: this.blobs.get(e.sha) ?? "", mode: e.mode })),
    );
  }
  /** A file at the head commit: a tree entry plus its blob. */
  addHeadFile(path: string, text: string, mode = "100644") {
    const sha = gitBlobSha(Buffer.from(text));
    this.tree.push({ path, type: "blob", mode, sha, size: Buffer.byteLength(text) });
    this.blobs.set(sha, text);
  }
  /** Set to move the default branch past the PR's base commit; null makes the call fail. */
  defaultBranchHead: { branch: string; sha: string } | null = { branch: "main", sha: "base" };
  defaultBranchCalls = 0;
  async getDefaultBranchHead(_r: RepoRef) {
    this.defaultBranchCalls++;
    if (!this.defaultBranchHead) throw new Error("boom");
    return this.defaultBranchHead;
  }
  async getFileText(_r: RepoRef, path: string, ref: string) {
    return this.files.get(`${ref}:${path}`) ?? null;
  }
  async listReviews(_r: RepoRef, number: number) {
    return this.pr(number).reviews;
  }
  /** Node ids passed to minimizeOutdated, in order. */
  minimized: string[] = [];
  /** When set, minimizeOutdated rejects with it. */
  minimizeError: Error | null = null;
  async listReviewComments(_r: RepoRef, number: number, reviewId: number) {
    return this.pr(number).lineComments.filter((c) => c.reviewId === reviewId);
  }
  /** Every inline comment by pull request number, for listPullReviewComments. */
  pullReviewComments = new Map<number, ReviewCommentInfo[]>();
  async listPullReviewComments(_r: RepoRef, number: number) {
    return this.pullReviewComments.get(number) ?? [];
  }
  /** Commits by sha, for getCommitChange; `commitsRead` lists the ones asked for. */
  commitChanges = new Map<string, CommitChange>();
  commitsRead: string[] = [];
  async getCommitChange(_r: RepoRef, sha: string) {
    this.commitsRead.push(sha);
    const change = this.commitChanges.get(sha);
    if (!change) throw new Error(`no commit ${sha}`);
    return change;
  }
  /** Inline review threads as GitHub would return them; tests add the ones they need. */
  threads: ReviewThreadInfo[] = [];
  /** When set, listReviewThreads rejects with it. */
  threadsError: Error | null = null;
  async listReviewThreads(_r: RepoRef, _number: number) {
    if (this.threadsError) throw this.threadsError;
    return this.threads;
  }
  /** Replies posted with replyToReviewComment. */
  replies: { number: number; commentId: number; body: string }[] = [];
  /** When set, replyToReviewComment rejects with it. */
  replyError: Error | null = null;
  async replyToReviewComment(_r: RepoRef, number: number, commentId: number, body: string) {
    if (this.replyError) throw this.replyError;
    this.replies.push({ number, commentId, body });
  }
  async updateReviewBody(_r: RepoRef, number: number, reviewId: number, body: string) {
    const review = this.pr(number).reviews.find((x) => x.id === reviewId);
    if (review) review.body = body;
  }
  async minimizeOutdated(nodeId: string) {
    if (this.minimizeError) throw this.minimizeError;
    this.minimized.push(nodeId);
  }
  /** Reactions by review comment id, for listReviewCommentReactions. */
  reactions = new Map<number, ReactionInfo[]>();
  /** Thread states by pull request number, for listReviewThreadStates. */
  threadStates = new Map<number, ReviewThreadState[]>();
  async listReviewCommentReactions(_r: RepoRef, commentId: number) {
    return this.reactions.get(commentId) ?? [];
  }
  async listReviewThreadStates(_r: RepoRef, number: number) {
    return this.threadStates.get(number) ?? [];
  }
  async countReviewComments(_r: RepoRef, number: number, reviewId: number) {
    return this.pr(number).reviewComments[reviewId] ?? 0;
  }
  async listIssueComments(_r: RepoRef, number: number, since?: string) {
    return this.pr(number)
      .comments.filter((c) => !since || c.createdAt >= since)
      .toSorted((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }
  async updateIssueComment(_r: RepoRef, commentId: number, body: string) {
    for (const pr of this.prs.values()) {
      const c = pr.comments.find((x) => x.id === commentId);
      if (c) c.body = body;
    }
  }
  async createIssueComment(_r: RepoRef, number: number, body: string) {
    const pr = this.pr(number);
    const id = this.nextId++;
    pr.comments.push({
      id,
      nodeId: `IC_${id}`,
      userLogin: "github-actions[bot]",
      body,
      createdAt: new Date().toISOString(),
    });
    return id;
  }
  async deleteIssueComment(_r: RepoRef, commentId: number) {
    for (const pr of this.prs.values()) pr.comments = pr.comments.filter((c) => c.id !== commentId);
  }
  async addLabels(_r: RepoRef, number: number, labels: string[]) {
    const pull = this.pr(number).pull;
    for (const l of labels) if (!pull.labels.includes(l)) pull.labels.push(l);
  }
  async removeLabel(_r: RepoRef, number: number, label: string) {
    const pull = this.pr(number).pull;
    pull.labels = pull.labels.filter((l) => l !== label);
  }
  async findCheckRun(_r: RepoRef, headSha: string, name: string): Promise<CheckRunInfo | null> {
    const run = this.checkRuns.toReversed().find((c) => c.headSha === headSha && c.name === name);
    return run ? { id: run.id, summary: run.summary, status: run.status, title: run.title } : null;
  }
  /** CodeRabbit's (or another App's) check per head commit. */
  appChecks = new Map<string, AppCheckInfo>();
  async findAppCheck(_r: RepoRef, headSha: string) {
    return this.appChecks.get(headSha) ?? null;
  }
  issues = new Map<number, IssueInfo>();
  issueCalls: number[] = [];
  async getIssue(_r: RepoRef, number: number) {
    this.issueCalls.push(number);
    return this.issues.get(number) ?? null;
  }
  /** Commits per pull request, for listCommits; `commitCalls` counts the calls. */
  commits = new Map<number, CommitInfo[]>();
  commitCalls = 0;
  async listCommits(_r: RepoRef, number: number) {
    this.commitCalls++;
    return { commits: this.commits.get(number) ?? [], truncated: false };
  }
  /** Earlier head commits per pull request, newest first (rebased away or older commits). */
  earlierHeads = new Map<number, string[]>();
  async listEarlierHeads(_r: RepoRef, number: number, limit: number) {
    return (this.earlierHeads.get(number) ?? []).slice(0, limit + 1);
  }
  async writeCheckRun(_r: RepoRef, run: CheckRunWrite) {
    if (run.id) {
      const i = this.checkRuns.findIndex((c) => c.id === run.id);
      this.checkRuns[i] = { ...run, id: run.id };
      return run.id;
    }
    const id = this.nextId++;
    this.checkRuns.push({ ...run, id });
    return id;
  }
  /** Every status set, in order. */
  statusWrites: { sha: string; context: string; state: string; description: string }[] = [];
  /** When set, setCommitStatus rejects with it (e.g. a 403 without statuses: write). */
  statusError: Error | null = null;
  async setCommitStatus(_r: RepoRef, sha: string, status: CommitStatusWrite) {
    if (this.statusError) throw this.statusError;
    this.statusWrites.push({ sha, ...status });
  }
  /** The latest status of a context on a commit. */
  statusOf(sha: string, context: string) {
    return this.statusWrites.findLast((s) => s.sha === sha && s.context === context);
  }
  async countPulls(query: string) {
    this.queries.push(query);
    return this.missCount;
  }
  permissions = new Map<string, string>();
  /** APPROVE reviews. */
  createdReviews: { number: number; body: string; commitId: string }[] = [];
  /** COMMENT reviews (the self reviewer's output), with their line comments. */
  commentReviews: {
    id: number;
    number: number;
    body: string;
    commitId: string;
    comments: ReviewLineComment[];
  }[] = [];
  /** When set, createReview rejects with it (e.g. a 422 for a comment outside the diff). */
  createReviewError: Error | null = null;
  dismissed: number[] = [];
  /** Whose token it is; null: an installation token, which is nobody's. */
  viewer: { login: string; type: string } | null = { login: "alice", type: "User" };
  async getViewer() {
    if (!this.viewer) throw new Error("Resource not accessible by integration");
    return this.viewer;
  }
  async getPermission(_r: RepoRef, login: string) {
    return this.permissions.get(login) ?? "write";
  }
  async createReview(
    _r: RepoRef,
    number: number,
    review: {
      event: "APPROVE" | "COMMENT";
      body: string;
      commitId: string;
      comments?: ReviewLineComment[];
    },
  ) {
    if (this.createReviewError) throw this.createReviewError;
    const id = 1000 + this.createdReviews.length + this.commentReviews.length + 1;
    if (review.event === "APPROVE") {
      this.createdReviews.push({ number, body: review.body, commitId: review.commitId });
    } else {
      this.commentReviews.push({
        id,
        number,
        body: review.body,
        commitId: review.commitId,
        comments: review.comments ?? [],
      });
    }
    this.pr(number).reviews.push({
      id,
      userLogin: this.botLogin,
      state: review.event === "APPROVE" ? "APPROVED" : "COMMENTED",
      commitId: review.commitId,
      submittedAt: new Date().toISOString(),
      body: review.body,
    });
    for (const _ of review.comments ?? []) {
      const cid = this.nextId++;
      this.pr(number).lineComments.push({ id: cid, nodeId: `RC_${cid}`, reviewId: id });
    }
    return id;
  }
  async dismissReview(_r: RepoRef, number: number, reviewId: number) {
    this.dismissed.push(reviewId);
    const review = this.pr(number).reviews.find((r) => r.id === reviewId);
    if (review) review.state = "DISMISSED";
  }
  botLogin = "github-actions[bot]";
  async listPullNumbers() {
    return [...this.prs.keys()];
  }
}

/** LLM stub that returns canned objects per schema name. */
/** For requests in tests where the pull request does not matter. */
export const ABOUT = { repo: REPO, number: 1, headSha: "a".repeat(40) };

export class FakeLlm implements LlmClient {
  readonly id = "fake";
  readonly model = "fake-model";
  calls: JsonRequest<unknown>[] = [];
  /** Usage reported to `onUsage` on every call, also a failing one. */
  usage: TokenUsage | undefined;
  constructor(private readonly responses: Record<string, unknown | Error>) {}
  async generateJson<T>(req: JsonRequest<T>): Promise<T> {
    this.calls.push(req as JsonRequest<unknown>);
    if (this.usage) req.onUsage?.(this.usage);
    const r = this.responses[req.schemaName];
    if (r instanceof Error) throw r;
    if (r === undefined) throw new Error(`no fake response for ${req.schemaName}`);
    return v.parse(req.schema, r);
  }
}

/** One scripted tool call. */
export interface ScriptedCall {
  tool: string;
  input: unknown;
}

/**
 * A model with a tool loop: it makes the scripted calls in order through the handlers it
 * is given, then answers with `final` (which sees every tool result, as the real model would).
 */
export class FakeToolLlm extends FakeLlm {
  toolRequests: { tools: readonly LlmTool[]; budget: ToolLoopBudget }[] = [];
  results: ToolResult[] = [];
  /** What `onAnswer` sent back, when it did not accept the answer. */
  followUps: string[] = [];
  constructor(
    private readonly script: ScriptedCall[],
    private readonly final: (results: ToolResult[]) => unknown,
    /** Calls made after an answer was sent back. */
    private readonly afterFollowUp: ScriptedCall[] = [],
  ) {
    super({});
  }
  async generateJsonWithTools<T>(
    req: JsonRequest<T>,
    tools: readonly LlmTool[],
    handlers: ToolHandlers,
    budget: ToolLoopBudget,
  ): Promise<T> {
    this.calls.push(req as JsonRequest<unknown>);
    this.toolRequests.push({ tools, budget });
    const make = async (script: ScriptedCall[]) => {
      for (const c of script) {
        const handler = handlers[c.tool];
        this.results.push(
          handler ? await handler(c.input) : { text: `Unknown tool "${c.tool}".`, isError: true },
        );
      }
    };
    await make(this.script);
    for (let text = budget.onAnswer?.(); text !== undefined; text = budget.onAnswer?.()) {
      this.followUps.push(text);
      await make(this.afterFollowUp);
    }
    return v.parse(req.schema, this.final(this.results));
  }
}
