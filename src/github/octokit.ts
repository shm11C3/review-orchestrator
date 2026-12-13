import { Octokit } from "@octokit/rest";
import type { AuthorAssociation, ChangedFile, FileStatus } from "../core/types.js";
import type {
  CheckRunInfo,
  CheckRunWrite,
  CommentInfo,
  GitHubPort,
  PullInfo,
  RepoRef,
  ReviewCommentRef,
  ReviewInfo,
  ReviewLineComment,
  ReviewThreadInfo,
  TreeEntry,
} from "./port.js";

/** GitHub caps the files endpoint at 3000 files. */
const MAX_FILES = 3000;
/** Check run summaries are limited to 65535 characters. */
const MAX_SUMMARY = 65_000;

function isNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { status?: number }).status === 404;
}

export class OctokitPort implements GitHubPort {
  readonly octokit: Octokit;

  constructor(token: string, baseUrl?: string) {
    this.octokit = new Octokit({ auth: token, ...(baseUrl ? { baseUrl } : {}) });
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
    return raw.map((c): ReviewCommentRef => ({ id: c.id, nodeId: c.node_id }));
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
                  author: { login: string } | null;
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
                  comments(first: 30) { nodes { databaseId id body createdAt author { login } } }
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
                    userLogin: c.author?.login ?? "ghost",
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

  async createIssueComment(r: RepoRef, number: number, body: string): Promise<void> {
    await this.octokit.issues.createComment({ ...r, issue_number: number, body });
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

  async findCheckRun(r: RepoRef, headSha: string, name: string): Promise<CheckRunInfo | null> {
    const { data } = await this.octokit.checks.listForRef({
      ...r,
      ref: headSha,
      check_name: name,
      filter: "latest",
      per_page: 10,
    });
    const run = data.check_runs[0];
    return run ? { id: run.id, summary: run.output.summary ?? null } : null;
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
