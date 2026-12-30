import { Octokit } from "@octokit/rest";
import type { AuthorAssociation, ChangedFile, CommitInfo, FileStatus } from "../core/types.js";
import type {
  AppCheckInfo,
  CheckRunInfo,
  CheckRunWrite,
  CommitChange,
  CommitStatusWrite,
  CommentInfo,
  GitHubPort,
  IssueInfo,
  PullInfo,
  ReactionInfo,
  RepoRef,
  ReviewCommentRef,
  ReviewInfo,
  ReviewLineComment,
  ReviewThreadInfo,
  ReviewCommentInfo,
  ReviewThreadState,
  TreeEntry,
} from "./port.js";

/** GitHub caps the files endpoint at 3000 files. */
const MAX_FILES = 3000;
/** Commits read for `listCommits`; more than this is reported as truncated. */
const MAX_COMMITS = 100;
/** Time to download a repository archive, body included. */
const ARCHIVE_TIMEOUT_MS = 60_000;
/** Check run summaries are limited to 65535 characters. */
const MAX_SUMMARY = 65_000;

function isNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { status?: number }).status === 404;
}

interface GraphqlActor {
  __typename: string;
  login: string;
}

/**
 * An actor's login as the REST API gives it. GraphQL leaves the "[bot]" suffix off a bot's
 * login, so the type decides: a user who has a bot's bare name never becomes that bot.
 */
function restLogin(actor: GraphqlActor | null): string {
  if (!actor) return "ghost";
  const { __typename: type, login } = actor;
  return type === "Bot" && !login.endsWith("[bot]") ? `${login}[bot]` : login;
}

interface ThreadsResponse {
  errors?: { message: string }[];
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: {
            isResolved: boolean;
            isOutdated: boolean;
            path: string;
            line: number | null;
            comments: { nodes: { databaseId: number | null }[] };
          }[];
        };
      };
    };
  };
}

/** The GitHub App a port acts as. */
export interface AppIdentity {
  id: number;
  slug: string;
}

export interface ApiUsage {
  /** Requests sent through this port, GraphQL included. */
  requests: number;
  /** The REST budget as GitHub last reported it; shared with everything using the same one. */
  rest?: { remaining: number; limit: number };
}

export class OctokitPort implements GitHubPort {
  readonly octokit: Octokit;
  readonly usage: ApiUsage = { requests: 0 };

  /**
   * `app`: set when the token belongs to the user's own App. Only that App's check runs are
   * then read: GitHub lets no App update another's, and a decision another App recorded is
   * not this one's.
   */
  constructor(
    token: string,
    baseUrl?: string,
    private readonly app?: AppIdentity,
  ) {
    this.octokit = new Octokit({ auth: token, ...(baseUrl ? { baseUrl } : {}) });
    this.octokit.hook.before("request", () => {
      this.usage.requests++;
    });
    this.octokit.hook.after("request", (response) => this.recordBudget(response.headers));
    this.octokit.hook.error("request", (error) => {
      this.recordBudget((error as { response?: { headers?: object } }).response?.headers);
      throw error;
    });
  }

  private recordBudget(headers: object | undefined): void {
    const h = (headers ?? {}) as Record<string, string | undefined>;
    if (h["x-ratelimit-resource"] !== "core") return;
    const remaining = Number(h["x-ratelimit-remaining"]);
    const limit = Number(h["x-ratelimit-limit"]);
    if (Number.isFinite(remaining) && Number.isFinite(limit))
      this.usage.rest = { remaining, limit };
  }

  async getPull(r: RepoRef, number: number): Promise<PullInfo> {
    const { data } = await this.octokit.pulls.get({ ...r, pull_number: number });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      authorLogin: data.user?.login ?? "ghost",
      authorType: data.user?.type ?? "User",
      association: data.author_association as AuthorAssociation,
      headSha: data.head.sha,
      headRepoFullName: data.head.repo?.full_name ?? null,
      baseSha: data.base.sha,
      baseRef: data.base.ref,
      baseRepoFullName: data.base.repo.full_name,
      draft: Boolean(data.draft),
      labels: data.labels.map((l) => l.name ?? "").filter(Boolean),
      state: data.state as "open" | "closed",
      mergedAt: data.merged_at,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  async listFiles(r: RepoRef, number: number) {
    const raw = await this.octokit.paginate(this.octokit.pulls.listFiles, {
      ...r,
      pull_number: number,
      per_page: 100,
    });
    const files: ChangedFile[] = raw.map((f) => ({
      path: f.filename,
      ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
      status: f.status as FileStatus,
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
      ...(f.patch !== undefined ? { patch: f.patch } : {}),
      ...(f.sha ? { blobSha: f.sha } : {}),
    }));
    return { files, truncated: files.length >= MAX_FILES };
  }

  async getBlobText(r: RepoRef, sha: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.git.getBlob({ ...r, file_sha: sha });
      return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf8").toString(
        "utf8",
      );
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }

  async getTree(
    r: RepoRef,
    commitSha: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const { data } = await this.octokit.git.getTree({
      ...r,
      tree_sha: commitSha,
      recursive: "true",
    });
    const entries: TreeEntry[] = [];
    for (const e of data.tree) {
      if (!e.path || !e.sha || !e.mode) continue;
      if (e.type !== "blob" && e.type !== "tree" && e.type !== "commit") continue;
      entries.push({
        path: e.path,
        type: e.type,
        mode: e.mode,
        sha: e.sha,
        ...(e.size !== undefined ? { size: e.size } : {}),
      });
    }
    return { entries, truncated: Boolean(data.truncated) };
  }

  async getArchive(r: RepoRef, commitSha: string): Promise<ReadableStream<Uint8Array>> {
    const { data } = await this.octokit.repos.downloadTarballArchive({
      ...r,
      ref: commitSha,
      // The body as a stream: the reader stops at its limits instead of buffering it whole.
      request: {
        parseSuccessResponseBody: false,
        signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
      },
    });
    return data as ReadableStream<Uint8Array>;
  }

  async getDefaultBranchHead(r: RepoRef): Promise<{ branch: string; sha: string }> {
    const { data: repo } = await this.octokit.repos.get({ ...r });
    const { data } = await this.octokit.repos.getBranch({ ...r, branch: repo.default_branch });
    return { branch: repo.default_branch, sha: data.commit.sha };
  }

  async getFileText(r: RepoRef, path: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.repos.getContent({ ...r, path, ref });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
      return Buffer.from(data.content, "base64").toString("utf8");
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async listReviews(r: RepoRef, number: number): Promise<ReviewInfo[]> {
    const raw = await this.octokit.paginate(this.octokit.pulls.listReviews, {
      ...r,
      pull_number: number,
      per_page: 100,
    });
    return raw.map((v) => ({
      id: v.id,
      userLogin: v.user?.login ?? "ghost",
      state: v.state,
      commitId: v.commit_id ?? null,
      submittedAt: v.submitted_at ?? null,
      body: v.body ?? "",
    }));
  }

  async listReviewComments(r: RepoRef, number: number, reviewId: number) {
    const raw = await this.octokit.paginate(this.octokit.pulls.listCommentsForReview, {
      ...r,
      pull_number: number,
      review_id: reviewId,
      per_page: 100,
    });
    return raw.map((c): ReviewCommentRef => ({
      id: c.id,
      nodeId: c.node_id,
      ...(c.in_reply_to_id ? { inReplyToId: c.in_reply_to_id } : {}),
    }));
  }

  async listReviewThreads(r: RepoRef, number: number): Promise<ReviewThreadInfo[]> {
    interface Page {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: {
              id: string;
              isResolved: boolean;
              isOutdated: boolean;
              path: string;
              line: number | null;
              originalLine: number | null;
              comments: {
                nodes: {
                  databaseId: number | null;
                  id: string;
                  body: string;
                  createdAt: string;
                  author: GraphqlActor | null;
                }[];
              };
            }[];
          };
        } | null;
      } | null;
    }
    const threads: ReviewThreadInfo[] = [];
    let cursor: string | null = null;
    // Bounded: 10 pages of 100 threads is far more than a review's context can hold.
    for (let page = 0; page < 10; page++) {
      const { data } = await this.octokit.request("POST /graphql", {
        query: `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id isResolved isOutdated path line originalLine
                  comments(first: 30) { nodes { databaseId id body createdAt author { __typename login } } }
                }
              }
            }
          }
        }`,
        variables: { owner: r.owner, repo: r.repo, number, cursor },
      });
      const body = data as { data?: Page; errors?: { message: string }[] };
      if (body.errors && body.errors.length > 0) {
        throw new Error(body.errors.map((e) => e.message).join("; "));
      }
      const connection: NonNullable<Page["repository"]>["pullRequest"] =
        body.data?.repository?.pullRequest ?? null;
      if (!connection) break;
      for (const t of connection.reviewThreads.nodes) {
        threads.push({
          id: t.id,
          isResolved: t.isResolved,
          isOutdated: t.isOutdated,
          path: t.path,
          line: t.line,
          originalLine: t.originalLine,
          comments: t.comments.nodes.flatMap((c) =>
            c.databaseId === null
              ? []
              : [
                  {
                    id: c.databaseId,
                    nodeId: c.id,
                    userLogin: restLogin(c.author),
                    body: c.body,
                    createdAt: c.createdAt,
                  },
                ],
          ),
        });
      }
      if (!connection.reviewThreads.pageInfo.hasNextPage) break;
      cursor = connection.reviewThreads.pageInfo.endCursor;
    }
    return threads;
  }

  async replyToReviewComment(r: RepoRef, number: number, commentId: number, body: string) {
    await this.octokit.pulls.createReplyForReviewComment({
      ...r,
      pull_number: number,
      comment_id: commentId,
      body,
    });
  }

  async updateReviewBody(r: RepoRef, number: number, reviewId: number, body: string) {
    await this.octokit.pulls.updateReview({
      ...r,
      pull_number: number,
      review_id: reviewId,
      body,
    });
  }

  async minimizeOutdated(nodeId: string): Promise<void> {
    // @octokit/rest has no GraphQL client; the endpoint is reachable through request().
    const { data } = await this.octokit.request("POST /graphql", {
      query: `mutation($id: ID!) {
        minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) {
          minimizedComment { isMinimized }
        }
      }`,
      variables: { id: nodeId },
    });
    const errors = (data as { errors?: { message: string }[] }).errors;
    if (errors && errors.length > 0) {
      throw new Error(errors.map((e) => e.message).join("; "));
    }
  }

  async listReviewCommentReactions(r: RepoRef, commentId: number): Promise<ReactionInfo[]> {
    const raw = await this.octokit.paginate(
      this.octokit.reactions.listForPullRequestReviewComment,
      {
        ...r,
        comment_id: commentId,
        per_page: 100,
      },
    );
    return raw.map((x) => ({
      userLogin: x.user?.login ?? "ghost",
      userType: x.user?.type ?? "User",
      content: x.content,
    }));
  }

  async listPullReviewComments(r: RepoRef, number: number): Promise<ReviewCommentInfo[]> {
    const raw = await this.octokit.paginate(this.octokit.pulls.listReviewComments, {
      ...r,
      pull_number: number,
      per_page: 100,
    });
    return raw.map((c) => ({
      id: c.id,
      ...(c.in_reply_to_id ? { inReplyToId: c.in_reply_to_id } : {}),
      userLogin: c.user?.login ?? "ghost",
      userType: c.user?.type ?? "User",
      path: c.path,
      body: c.body,
      createdAt: c.created_at,
    }));
  }

  async listReviewThreadStates(r: RepoRef, number: number): Promise<ReviewThreadState[]> {
    const out: ReviewThreadState[] = [];
    let after: string | null = null;
    for (;;) {
      const res: { data: ThreadsResponse } = await this.octokit.request("POST /graphql", {
        query: `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first: 1) { nodes { databaseId } }
                }
              }
            }
          }
        }`,
        variables: { owner: r.owner, repo: r.repo, number, after },
      });
      const errors = res.data.errors;
      if (errors && errors.length > 0) throw new Error(errors.map((e) => e.message).join("; "));
      const threads = res.data.data?.repository?.pullRequest?.reviewThreads;
      if (!threads) return out;
      for (const t of threads.nodes) {
        const id = t.comments.nodes[0]?.databaseId;
        if (id === undefined || id === null) continue;
        out.push({
          commentId: id,
          isResolved: t.isResolved,
          isOutdated: t.isOutdated,
          path: t.path,
          line: t.line,
        });
      }
      if (!threads.pageInfo.hasNextPage) return out;
      after = threads.pageInfo.endCursor;
    }
  }

  async countReviewComments(r: RepoRef, number: number, reviewId: number): Promise<number> {
    const raw = await this.octokit.paginate(this.octokit.pulls.listCommentsForReview, {
      ...r,
      pull_number: number,
      review_id: reviewId,
      per_page: 100,
    });
    return raw.length;
  }

  async listIssueComments(r: RepoRef, number: number, since?: string): Promise<CommentInfo[]> {
    const raw = await this.octokit.paginate(this.octokit.issues.listComments, {
      ...r,
      issue_number: number,
      per_page: 100,
      ...(since ? { since } : {}),
    });
    return raw.map((c) => ({
      id: c.id,
      nodeId: c.node_id,
      userLogin: c.user?.login ?? "ghost",
      body: c.body ?? "",
      createdAt: c.created_at,
    }));
  }

  async createIssueComment(r: RepoRef, number: number, body: string): Promise<number> {
    const { data } = await this.octokit.issues.createComment({ ...r, issue_number: number, body });
    return data.id;
  }

  async deleteIssueComment(r: RepoRef, commentId: number): Promise<void> {
    try {
      await this.octokit.issues.deleteComment({ ...r, comment_id: commentId });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  async updateIssueComment(r: RepoRef, commentId: number, body: string): Promise<void> {
    await this.octokit.issues.updateComment({ ...r, comment_id: commentId, body });
  }

  async addLabels(r: RepoRef, number: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.octokit.issues.addLabels({ ...r, issue_number: number, labels });
  }

  async removeLabel(r: RepoRef, number: number, label: string): Promise<void> {
    try {
      await this.octokit.issues.removeLabel({ ...r, issue_number: number, name: label });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  async findAppCheck(
    r: RepoRef,
    headSha: string,
    appSlug: string,
    name: string,
  ): Promise<AppCheckInfo | null> {
    const { data } = await this.octokit.checks.listForRef({
      ...r,
      ref: headSha,
      check_name: name,
      filter: "latest",
      per_page: 10,
    });
    // By slug, not name alone: a workflow in the pull request can name its job anything.
    const run = data.check_runs.find((c) => c.app?.slug === appSlug);
    return run ? { status: run.status, conclusion: run.conclusion } : null;
  }

  async findCheckRun(r: RepoRef, headSha: string, name: string): Promise<CheckRunInfo | null> {
    const { data } = await this.octokit.checks.listForRef({
      ...r,
      ref: headSha,
      check_name: name,
      ...(this.app ? { app_id: this.app.id } : {}),
      filter: "latest",
      per_page: 10,
    });
    const run = data.check_runs[0];
    return run
      ? {
          id: run.id,
          summary: run.output.summary ?? null,
          status: run.status,
          title: run.output.title,
        }
      : null;
  }

  async getIssue(r: RepoRef, number: number): Promise<IssueInfo | null> {
    try {
      const { data } = await this.octokit.issues.get({ ...r, issue_number: number });
      // GitHub redirects a transferred issue to its new repository, which may be private.
      const home = `/repos/${r.owner}/${r.repo}`.toLowerCase();
      if (!data.repository_url.toLowerCase().endsWith(home)) return null;
      return {
        number: data.number,
        title: data.title,
        body: data.body ?? "",
        authorLogin: data.user?.login ?? "ghost",
        association: data.author_association ?? "NONE",
        isPullRequest: data.pull_request !== undefined,
      };
    } catch (e) {
      if (isNotFound(e) || (e as { status?: number }).status === 410) return null;
      throw e;
    }
  }

  async listCommits(r: RepoRef, number: number) {
    // One page: a pull request with more commits is treated as not listed (fail closed).
    const { data } = await this.octokit.pulls.listCommits({
      ...r,
      pull_number: number,
      per_page: MAX_COMMITS,
    });
    const commits: CommitInfo[] = data.map((c) => ({
      sha: c.sha,
      authorLogin: c.author?.login ?? null,
      verified: c.commit.verification?.verified === true,
      message: c.commit.message,
    }));
    return { commits, truncated: commits.length >= MAX_COMMITS };
  }

  async getCommitChange(r: RepoRef, sha: string): Promise<CommitChange> {
    const { data } = await this.octokit.repos.getCommit({ ...r, ref: sha });
    return {
      committedAt: data.commit.committer?.date ?? "",
      paths: (data.files ?? []).flatMap((f) =>
        f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
      ),
    };
  }

  async listEarlierHeads(r: RepoRef, number: number, limit: number): Promise<string[]> {
    const { data } = await this.octokit.request("POST /graphql", {
      query: `query($owner: String!, $name: String!, $number: Int!, $n: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            timelineItems(last: $n, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
              nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } }
            }
            commits(last: $n) { nodes { commit { oid } } }
          }
        }
      }`,
      variables: { owner: r.owner, name: r.repo, number, n: limit + 1 },
    });
    const body = data as {
      errors?: { message: string }[];
      data?: {
        repository?: {
          pullRequest?: {
            timelineItems?: { nodes?: ({ beforeCommit?: { oid?: string } | null } | null)[] };
            commits?: { nodes?: ({ commit?: { oid?: string } } | null)[] };
          } | null;
        } | null;
      };
    };
    if (body.errors && body.errors.length > 0) {
      throw new Error(body.errors.map((e) => e.message).join("; "));
    }
    const pr = body.data?.repository?.pullRequest;
    const forced = (pr?.timelineItems?.nodes ?? []).map((n) => n?.beforeCommit?.oid);
    const commits = (pr?.commits?.nodes ?? []).map((n) => n?.commit?.oid);
    // Both lists are oldest first; the newest earlier head is the most likely match. The
    // branch's own last commit is the current head, which the caller already has.
    const out: string[] = [];
    for (const oid of [...forced.toReversed(), ...commits.toReversed()]) {
      if (oid && !out.includes(oid)) out.push(oid);
    }
    return out.slice(0, limit + 1);
  }

  async writeCheckRun(r: RepoRef, run: CheckRunWrite): Promise<number> {
    const summary =
      run.summary.length > MAX_SUMMARY ? `${run.summary.slice(0, MAX_SUMMARY)}\n…` : run.summary;
    const output = { title: run.title, summary };
    const actions = run.actions ? { actions: run.actions } : {};
    const status = run.status;
    const conclusion = run.status === "completed" ? run.conclusion : undefined;
    if (run.id) {
      await this.octokit.checks.update({
        ...r,
        check_run_id: run.id,
        status,
        ...(conclusion ? { conclusion } : {}),
        output,
        ...actions,
      });
      return run.id;
    }
    const { data } = await this.octokit.checks.create({
      ...r,
      name: run.name,
      head_sha: run.headSha,
      status,
      ...(conclusion ? { conclusion } : {}),
      output,
      ...actions,
    });
    return data.id;
  }

  async setCommitStatus(r: RepoRef, sha: string, status: CommitStatusWrite): Promise<void> {
    await this.octokit.repos.createCommitStatus({
      ...r,
      sha,
      context: status.context,
      state: status.state,
      description: status.description.slice(0, 140),
      ...(status.targetUrl ? { target_url: status.targetUrl } : {}),
    });
  }

  async getViewer(): Promise<{ login: string; type: string }> {
    const { data } = await this.octokit.users.getAuthenticated();
    return { login: data.login, type: data.type };
  }

  async getPermission(r: RepoRef, login: string): Promise<string> {
    try {
      const { data } = await this.octokit.repos.getCollaboratorPermissionLevel({
        ...r,
        username: login,
      });
      return data.role_name ?? data.permission;
    } catch (e) {
      if (isNotFound(e)) return "none";
      throw e;
    }
  }

  async createReview(
    r: RepoRef,
    number: number,
    review: {
      event: "APPROVE" | "COMMENT";
      body: string;
      commitId: string;
      comments?: ReviewLineComment[];
    },
  ): Promise<number> {
    const { data } = await this.octokit.pulls.createReview({
      ...r,
      pull_number: number,
      event: review.event,
      body: review.body,
      commit_id: review.commitId,
      ...(review.comments && review.comments.length > 0
        ? {
            comments: review.comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: "RIGHT" as const,
              body: c.body,
            })),
          }
        : {}),
    });
    return data.id;
  }

  async dismissReview(r: RepoRef, number: number, reviewId: number, message: string) {
    await this.octokit.pulls.dismissReview({
      ...r,
      pull_number: number,
      review_id: reviewId,
      message,
    });
  }

  async countPulls(query: string): Promise<number> {
    const { data } = await this.octokit.search.issuesAndPullRequests({ q: query, per_page: 1 });
    return data.total_count;
  }

  async listPullNumbers(
    r: RepoRef,
    opts: { state: "open" | "closed" | "all"; since?: string; limit: number },
  ): Promise<number[]> {
    const out: number[] = [];
    for await (const page of this.octokit.paginate.iterator(this.octokit.pulls.list, {
      ...r,
      state: opts.state,
      sort: "updated",
      direction: "desc",
      per_page: 100,
    })) {
      for (const p of page.data) {
        if (opts.since && p.updated_at < opts.since) return out;
        out.push(p.number);
        if (out.length >= opts.limit) return out;
      }
    }
    return out;
  }
}
