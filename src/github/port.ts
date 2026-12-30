import type { AuthorAssociation, ChangedFile, CommitInfo } from "../core/types.js";

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface PullInfo {
  number: number;
  title: string;
  body: string;
  authorLogin: string;
  authorType: string;
  association: AuthorAssociation;
  headSha: string;
  headRepoFullName: string | null;
  baseSha: string;
  baseRef: string;
  baseRepoFullName: string;
  draft: boolean;
  labels: string[];
  state: "open" | "closed";
  mergedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One entry of a git tree: a file (blob), a directory (tree) or a submodule (commit). */
export interface TreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  /** Git file mode; "120000" is a symlink. */
  mode: string;
  sha: string;
  /** Size in bytes; blobs only. */
  size?: number;
}

export interface ReviewInfo {
  id: number;
  userLogin: string;
  state: string;
  commitId: string | null;
  submittedAt: string | null;
  body?: string;
}

export interface ReviewCommentRef {
  id: number;
  /** GraphQL node id, needed to minimize the comment. */
  nodeId: string;
  /** REST id of the comment this one replies to; absent when it opens a thread. */
  inReplyToId?: number;
}

/** One comment of a review thread. */
export interface ReviewThreadComment {
  /** REST id, the target of a reply. */
  id: number;
  nodeId: string;
  userLogin: string;
  body: string;
  createdAt: string;
}

/** One inline review comment of a pull request with who wrote it (for `report`). */
export interface ReviewCommentInfo {
  id: number;
  /** Absent when the comment opens a thread. */
  inReplyToId?: number;
  userLogin: string;
  /** "User", "Bot", ... as GitHub reports it. */
  userType: string;
  path: string;
  body: string;
  createdAt: string;
}

/** When a commit was made and what it touched. */
export interface CommitChange {
  committedAt: string;
  /** Paths it changed, with the old name of a renamed file. */
  paths: string[];
}

/** An inline review thread: its first comment opened it, the rest are replies. */
export interface ReviewThreadInfo {
  /** GraphQL node id. */
  id: string;
  isResolved: boolean;
  /** GitHub's flag that the diff the thread was made on has changed since. */
  isOutdated: boolean;
  path: string;
  /** Line on the current diff; null when the thread is outdated. */
  line: number | null;
  originalLine: number | null;
  comments: ReviewThreadComment[];
}

export interface ReviewLineComment {
  path: string;
  line: number;
  body: string;
}

/** One reaction on a pull request review comment. */
export interface ReactionInfo {
  userLogin: string;
  /** "User", "Bot", ... as GitHub reports it. */
  userType: string;
  /** GitHub's reaction content: "+1", "-1", "heart", ... */
  content: string;
}

/** A review thread, identified by the id of its first comment. */
/** The resolved / outdated state of a thread, keyed by its first comment (for `report`). */
export interface ReviewThreadState {
  /** REST id of the thread's first comment (matches ReviewCommentRef.id). */
  commentId: number;
  isResolved: boolean;
  /** The commented line changed in a later commit. */
  isOutdated: boolean;
  path: string;
  line: number | null;
}

/** An issue, or a pull request read as one. */
export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  authorLogin: string;
  /** The author's association with the repository, as GitHub gives it ("OWNER", "NONE", ...). */
  association: string;
  isPullRequest: boolean;
}

export interface CommentInfo {
  id?: number;
  /** GraphQL node id, needed to minimize the comment. */
  nodeId?: string;
  userLogin: string;
  body: string;
  createdAt: string;
}

export interface CheckRunInfo {
  id: number;
  summary: string | null;
  /** "queued" | "in_progress" | "completed"; absent when unknown. */
  status?: string;
  title?: string | null;
}

export interface AppCheckInfo {
  status: string;
  conclusion: string | null;
}

export interface CheckRunAction {
  /** At most 20 characters. */
  label: string;
  /** At most 40 characters. */
  description: string;
  /** At most 20 characters. */
  identifier: string;
}

export type CommitStatusState = "pending" | "success" | "failure" | "error";

export interface CommitStatusWrite {
  context: string;
  state: CommitStatusState;
  /** At most 140 characters. */
  description: string;
  targetUrl?: string;
}

export interface CheckRunWrite {
  id?: number;
  headSha: string;
  name: string;
  status: "in_progress" | "completed";
  conclusion?: "success" | "neutral" | "action_required" | "failure" | "cancelled";
  title: string;
  summary: string;
  /** Buttons; only a GitHub App receives the clicks (spec §18.7). */
  actions?: CheckRunAction[];
}

/**
 * Everything the orchestrator needs from GitHub. Implemented with Octokit for real
 * runs and with an in-memory fake for tests and dry runs.
 */
export interface GitHubPort {
  /** Whose token this is. Fails for a token that is nobody's, such as an installation's. */
  getViewer(): Promise<{ login: string; type: string }>;
  getPull(r: RepoRef, number: number): Promise<PullInfo>;
  listFiles(r: RepoRef, number: number): Promise<{ files: ChangedFile[]; truncated: boolean }>;
  getFileText(r: RepoRef, path: string, ref: string): Promise<string | null>;
  /**
   * A git blob's text, without following symlinks (a symlink's blob is its target path),
   * or null when it does not exist.
   */
  getBlobText(r: RepoRef, sha: string): Promise<string | null>;
  /**
   * Every entry of the repository at a commit (the recursive git tree). `truncated` is true
   * when GitHub cut the listing off, so it is not the whole repository.
   */
  getTree(r: RepoRef, commitSha: string): Promise<{ entries: TreeEntry[]; truncated: boolean }>;
  /**
   * The repository at a commit as one gzipped tar archive, in a single API request. The
   * content comes from the pull request: read it in memory, never unpack or run it.
   */
  getArchive(r: RepoRef, commitSha: string): Promise<ReadableStream<Uint8Array>>;
  /** The repository's default branch and the commit it points at now. */
  getDefaultBranchHead(r: RepoRef): Promise<{ branch: string; sha: string }>;
  listReviews(r: RepoRef, number: number): Promise<ReviewInfo[]>;
  listReviewComments(r: RepoRef, number: number, reviewId: number): Promise<ReviewCommentRef[]>;
  /** Every inline review comment of the pull request, whichever review it belongs to (read-only). */
  listPullReviewComments(r: RepoRef, number: number): Promise<ReviewCommentInfo[]>;
  /** Every inline review thread of the pull request, with its comments and state. */
  listReviewThreads(r: RepoRef, number: number): Promise<ReviewThreadInfo[]>;
  /** Replies in the thread that `commentId` (a review comment) belongs to. */
  replyToReviewComment(r: RepoRef, number: number, commentId: number, body: string): Promise<void>;
  /** Replaces the body of a submitted review. */
  updateReviewBody(r: RepoRef, number: number, reviewId: number, body: string): Promise<void>;
  /** Collapses a comment (issue comment or review comment) as outdated, by GraphQL node id. */
  minimizeOutdated(nodeId: string): Promise<void>;
  /** Reactions on a pull request review comment (read-only; REST). */
  listReviewCommentReactions(r: RepoRef, commentId: number): Promise<ReactionInfo[]>;
  /** Resolved / outdated state of every review thread of a pull request (read-only; GraphQL). */
  listReviewThreadStates(r: RepoRef, number: number): Promise<ReviewThreadState[]>;
  countReviewComments(r: RepoRef, number: number, reviewId: number): Promise<number>;
  listIssueComments(r: RepoRef, number: number, since?: string): Promise<CommentInfo[]>;
  /** Posts a comment and returns its id (GitHub's ids only grow, so they order comments). */
  createIssueComment(r: RepoRef, number: number, body: string): Promise<number>;
  /** Deletes an issue comment; a comment that is already gone is not an error. */
  deleteIssueComment(r: RepoRef, commentId: number): Promise<void>;
  /** Replaces the body of an issue comment. */
  updateIssueComment(r: RepoRef, commentId: number, body: string): Promise<void>;
  addLabels(r: RepoRef, number: number, labels: string[]): Promise<void>;
  removeLabel(r: RepoRef, number: number, label: string): Promise<void>;
  findCheckRun(r: RepoRef, headSha: string, name: string): Promise<CheckRunInfo | null>;
  /** The latest check run another App made for the commit, by its slug and check name. */
  findAppCheck(
    r: RepoRef,
    headSha: string,
    appSlug: string,
    name: string,
  ): Promise<AppCheckInfo | null>;
  /**
   * Head commits the pull request had before its current one, newest first: heads replaced
   * by a force push (a rebase) and earlier commits of the branch. At most `limit`.
   */
  listEarlierHeads(r: RepoRef, number: number, limit: number): Promise<string[]>;
  /**
   * An issue of the repository, or null when it does not exist or was moved to another
   * repository. Read-only.
   */
  getIssue(r: RepoRef, number: number): Promise<IssueInfo | null>;
  /**
   * Who wrote each commit of the pull request and whether GitHub verified its signature.
   * `truncated` is true when the pull request has more commits than were listed.
   */
  listCommits(r: RepoRef, number: number): Promise<{ commits: CommitInfo[]; truncated: boolean }>;
  /** One commit of the repository (read-only). */
  getCommitChange(r: RepoRef, sha: string): Promise<CommitChange>;
  writeCheckRun(r: RepoRef, run: CheckRunWrite): Promise<number>;
  /**
   * Sets a commit status. Unlike a check run it belongs to no check suite and is matched
   * by its context name, so a branch rule requiring that name always sees it.
   */
  setCommitStatus(r: RepoRef, sha: string, status: CommitStatusWrite): Promise<void>;
  /** Number of pull requests matching a search query. */
  countPulls(query: string): Promise<number>;
  /** "admin" | "maintain" | "write" | "triage" | "read" | "none". */
  getPermission(r: RepoRef, login: string): Promise<string>;
  /** Submits a pull request review and returns its id. */
  createReview(
    r: RepoRef,
    number: number,
    review: {
      event: "APPROVE" | "COMMENT";
      body: string;
      commitId: string;
      /** Line comments on the new side of the diff; every line must be inside a hunk. */
      comments?: ReviewLineComment[];
    },
  ): Promise<number>;
  dismissReview(r: RepoRef, number: number, reviewId: number, message: string): Promise<void>;
  listPullNumbers(
    r: RepoRef,
    opts: { state: "open" | "closed" | "all"; since?: string; limit: number },
  ): Promise<number[]>;
}
