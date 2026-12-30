import type { GitHubPort, RepoRef } from "../github/port.js";

/** The pull request, at one commit, that a model is asked about. */
export interface WorkRef {
  repo: RepoRef;
  number: number;
  headSha: string;
}

/** The pull request is not, or not only, the work of the person whose plan would be used. */
export class NotOwnWork extends Error {
  constructor(why: string) {
    super(`Claude Code works only on its owner's own pull requests: ${why}`);
    this.name = "NotOwnWork";
  }
}

/** Login of the commits that Claude Code itself makes for the owner. */
const OWN_AGENT = "claude";

const nameOf = ({ repo, number, headSha }: WorkRef) =>
  `${repo.owner}/${repo.repo}#${number}@${headSha}`.toLowerCase();

/**
 * Proof that a pull request is the owner's own work. A personal Claude plan is for its
 * owner's use, so `ClaudeCodeClient` cannot be made without one (ADR 0033).
 *
 * `verify` is the only way to get one, and it reads everything it relies on from GitHub by
 * itself: no caller, policy or job can vouch for a pull request. The owner is whoever the
 * GitHub token of this machine belongs to, which must be the person signed in to Claude Code.
 */
export class OwnWork {
  readonly #work: string;

  private constructor(work: WorkRef) {
    this.#work = nameOf(work);
  }

  /** Throws `NotOwnWork` when it is someone else's, and GitHub's error when it cannot tell. */
  static async verify(
    gh: Pick<GitHubPort, "getViewer" | "getPull" | "listCommits">,
    work: WorkRef,
  ): Promise<OwnWork> {
    const viewer = await gh.getViewer();
    if (viewer.type !== "User") {
      throw new NotOwnWork(`the GitHub token is that of ${viewer.login}, not of a person`);
    }
    const owner = viewer.login.toLowerCase();
    const pull = await gh.getPull(work.repo, work.number);
    if (pull.authorType !== "User" || pull.authorLogin.toLowerCase() !== owner) {
      throw new NotOwnWork("someone else opened this one");
    }
    const { commits, truncated } = await gh.listCommits(work.repo, work.number);
    const own = (login: string | null) =>
      login !== null && [owner, OWN_AGENT].includes(login.toLowerCase());
    if (!commits.every((c) => own(c.authorLogin))) {
      throw new NotOwnWork("this one has commits by someone else");
    }
    if (truncated || !commits.some((c) => c.sha === work.headSha)) {
      throw new NotOwnWork("not every commit of this one could be checked");
    }
    return new OwnWork(work);
  }

  /** The proof is for one commit of one pull request. Fails for a forged proof too. */
  static assertCovers(proof: OwnWork, work: WorkRef): void {
    OwnWork.assertProof(proof);
    if (proof.#work !== nameOf(work)) throw new NotOwnWork("the proof is for another one");
  }

  /** Types do not exist at run time: this also stops a cast. */
  static assertProof(proof: unknown): asserts proof is OwnWork {
    if (typeof proof !== "object" || proof === null || !(#work in proof)) {
      throw new NotOwnWork("nothing shows whose this one is");
    }
  }
}
