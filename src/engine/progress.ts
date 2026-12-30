import { evaluateHumanApproval } from "../adapters/human.js";
import type { ReviewerAdapter, RunContext } from "../adapters/types.js";
import { gateHeadline } from "../core/headline.js";
import {
  LEVEL_NOT_JUDGED_REASON,
  levelNotJudged,
  maintainerRequirement,
  maintainerSources,
  TRIAGE_MAINTAINER_REASON,
  withheldReason,
} from "../core/maintainer.js";
import { requestReason } from "../core/request-reason.js";
import {
  advance,
  blockingFinding,
  evaluateGate,
  isMissCandidate,
  partlyReadHead,
  queuedReviews,
  strategyFor,
  missingReview,
  unreviewedHead,
} from "../core/strategy.js";
import type { Decision, ReviewStep } from "../core/types.js";
import { MODEL_ADAPTERS, type StrategyConfig } from "../policy/schema.js";

const MAX_ROUNDS = 10;

/** Note on a step a run without credentials left for one with them. */
export const NEEDS_CREDENTIALED_RUN =
  "waiting for a run with this reviewer's credential: push a commit, or run the workflow for this pull request (workflow_dispatch with pr-number)";

/** The first reviewer of a handoff that was asked and has not answered, if any. */
function awaited(
  strategy: StrategyConfig,
  steps: ReviewStep[],
): { index: number; deadline: Date; minutes: number } | null {
  if (strategy.type !== "handoff") return null;
  const index = steps.findIndex((s) => s.role === "primary" && s.state === "triggered");
  const s = steps[index];
  if (!s?.triggeredAt || s.passive) return null;
  const minutes = strategy.wait_minutes;
  return { index, deadline: new Date(Date.parse(s.triggeredAt) + minutes * 60_000), minutes };
}

/** Bounds the wait for the worker even if the clock does not move. */
const MAX_QUEUE_LOOKS = 120;

/** Until when to wait for the reviews that a worker is doing, or null when waiting is no use. */
async function queueDeadline(
  run: RunContext,
  steps: ReviewStep[],
  adapters: Map<string, ReviewerAdapter>,
): Promise<Date | null> {
  let last: Date | null = null;
  for (const s of steps) {
    if (s.state !== "triggered") continue;
    try {
      const until = (await adapters.get(s.reviewer)?.waitUntil?.(run, s)) ?? null;
      if (until && (!last || until > last)) last = until;
    } catch (e) {
      run.log(`could not look for the worker of ${s.reviewer}: ${(e as Error).message}`);
    }
  }
  return last;
}

/**
 * Observe triggered reviewers, trigger what the plan needs next, and re-evaluate the
 * gate. Safe to call repeatedly (on every review event) for the same decision.
 */
export async function progress(
  decision: Decision,
  run: RunContext,
  adapters: Map<string, ReviewerAdapter>,
  /**
   * Reviewers this run cannot start for lack of credentials. Their steps stay as they are
   * (not unavailable, so no fallback runs) for the run that has the credentials.
   */
  leaveUnstarted: ReadonlySet<string> = new Set(),
): Promise<Decision> {
  const strategy = strategyFor(run.policy, decision.strategyLevel);
  let steps: ReviewStep[] = decision.steps.map((s) => ({ ...s }));
  const shadow = run.policy.mode === "shadow";

  // Completed results that can still change on this head are read again first.
  for (const [i, s] of steps.entries()) {
    const adapter = adapters.get(s.reviewer);
    const rereadable = s.state === "completed" || (s.everyHead && s.state === "unavailable");
    if (!rereadable || !adapter?.refresh) continue;
    try {
      steps[i] = { ...s, ...(await adapter.refresh(run, s)) };
    } catch (e) {
      run.log(`refresh ${s.reviewer} failed: ${(e as Error).message}`);
    }
  }

  // A review that came after the wait still counts: its change request must reach the gate.
  for (const [i, s] of steps.entries()) {
    const adapter = adapters.get(s.reviewer);
    if (!s.timedOut || !adapter) continue;
    try {
      const update = await adapter.observe(run, { ...s, state: "triggered" });
      if (update.state === "completed") {
        const { timedOut: _timedOut, note: _note, ...rest } = s;
        steps[i] = { ...rest, ...update };
      }
    } catch (e) {
      run.log(`observe ${s.reviewer} failed: ${(e as Error).message}`);
    }
  }

  // Steps that asked to wait (debounce) are not triggered again in this run.
  const deferred = new Set<number>();
  const runRounds = async () => {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      for (const [i, s] of steps.entries()) {
        if (s.state !== "triggered") continue;
        const adapter = adapters.get(s.reviewer);
        if (!adapter) continue;
        try {
          steps[i] = { ...s, ...(await adapter.observe(run, s)) };
        } catch (e) {
          run.log(`observe ${s.reviewer} failed: ${(e as Error).message}`);
        }
      }

      const next = advance(steps, strategy);
      steps = next.steps;
      const toTrigger = next.toTrigger.filter((i) => !deferred.has(i));
      if (toTrigger.length === 0) break;

      for (const i of toTrigger) {
        const s = steps[i] as ReviewStep;
        if (
          decision.modelsWithheld &&
          MODEL_ADAPTERS.has(run.policy.reviewers[s.reviewer]?.adapter ?? "")
        ) {
          // Not unavailable: nothing stands in for it but the maintainer the gate waits for.
          steps[i] = { ...s, state: "skipped", note: "models are not used for this pull request" };
          continue;
        }
        const adapter = adapters.get(s.reviewer);
        if (!adapter && leaveUnstarted.has(s.reviewer)) {
          // Not unavailable: no fallback starts and no quota is spent on its behalf. The
          // note says how to get the run with credentials when none is coming on its own.
          steps[i] = { ...s, note: NEEDS_CREDENTIALED_RUN };
          deferred.add(i);
          continue;
        }
        if (!adapter) {
          steps[i] = {
            ...s,
            state: "unavailable",
            note: "reviewer not configured or missing credentials",
          };
          continue;
        }
        if (shadow && adapter.capabilities.costHint === "quota") {
          // In shadow mode the service keeps its own auto review; only observe it.
          steps[i] = {
            ...s,
            state: "triggered",
            passive: true,
            triggeredAt: decision.decidedAt,
            note: "shadow: observing the service's own review",
          };
          continue;
        }
        try {
          const { note, ...rest } = s;
          const base = note === NEEDS_CREDENTIALED_RUN ? rest : s;
          const update = await adapter.trigger(run, base, requestReason(decision, steps, i));
          steps[i] = { ...base, ...update };
          if ((steps[i] as ReviewStep).state === "planned") deferred.add(i);
        } catch (e) {
          steps[i] = { ...s, state: "failed", note: (e as Error).message.slice(0, 200) };
        }
      }
    }
  };
  if (!run.ctx.draft) {
    await runRounds();
    // In a handoff the next reviewer needs this run's credentials, so the run waits.
    for (let looks = 0; run.awaitReviewer; looks++) {
      const waiting = awaited(strategy, steps);
      if (!waiting) break;
      const { index, deadline, minutes } = waiting;
      // The count bounds the wait even if the clock does not move.
      if (run.now() >= deadline || looks > 2 * minutes) {
        steps[index] = {
          ...(steps[index] as ReviewStep),
          state: "unavailable",
          timedOut: true,
          note: `no review within ${minutes} minutes`,
        };
      } else if ((await run.awaitReviewer(deadline)) !== "ready") {
        break;
      }
      await runRounds();
    }
    // A worker that is running answers within minutes: the run waits and posts the result.
    for (let looks = 0; run.awaitReviewer && looks < MAX_QUEUE_LOOKS; looks++) {
      const deadline = await queueDeadline(run, steps, adapters);
      if (!deadline || run.now() >= deadline) break;
      if ((await run.awaitReviewer(deadline)) !== "ready") break;
      await runRounds();
    }
  }

  // A serious finding (`block_on`) is cleared the same way as `require_human`: a maintainer
  // approves this head commit. A new commit gets a fresh LLM review, so theirs clear
  // naturally; a CodeRabbit change request stays until CodeRabbit reviews again or a
  // maintainer approves it (see CodeRabbitReviewer).
  // With `approval.human: [merge]` nobody is waited for: the maintainer who merges is the
  // approval, so the gate only records that it is left to them (`humanAtMerge`).
  const methods = run.policy.approval.human;
  const atMerge = methods.includes("merge");
  // So is a head that no reviewer has read because the one that should have was unavailable,
  // or that was read only in part.
  // `evaluateGate` words the hold of a review that is missing altogether.
  const missing = missingReview(strategy, steps, decision.strategyLevel);
  const blockReason =
    [
      blockingFinding(strategy, steps, atMerge),
      missing ? undefined : unreviewedHead(strategy, steps, atMerge),
      partlyReadHead(strategy, steps, decision.strategyLevel, atMerge),
    ]
      .filter(Boolean)
      .join("; ") || undefined;
  const requirement = maintainerRequirement(
    run.policy,
    decision.rule,
    strategy,
    decision.triage,
    decision.size,
    decision.modelsWithheld,
  );
  const humanRequired =
    requirement.required ||
    blockReason !== undefined ||
    missing !== undefined ||
    // With `merge` alone nobody is asked, and the gate stays pending until the review comes.
    (!atMerge && queuedReviews(steps).length > 0);
  // `merge` alone has nothing to look up; combined with other methods an explicit approval
  // still counts (and then no longer waits for the merge).
  const lookUp = humanRequired && methods.some((m) => m !== "merge");
  const human = lookUp
    ? await evaluateHumanApproval({
        gh: run.gh,
        repo: run.repo,
        ctx: run.ctx,
        policy: run.policy,
        matchedRules: decision.rule.matched,
        recorded: decision.gate.approvals ?? [],
        clicks: run.clicks ?? [],
        buttonsAvailable: run.buttonsAvailable ?? false,
      })
    : { approved: false, approvals: [] };

  const gate = evaluateGate({
    level: decision.resolution.finalLevel,
    strategy,
    steps,
    humanRequired,
    humanApproved: human.approved,
    ...(atMerge && humanRequired ? { humanAtMerge: true } : {}),
    ...(blockReason ? { blockReason } : {}),
    approvals: human.approvals,
    ...(human.reason ? { humanReason: human.reason } : {}),
    mode: run.policy.mode,
  });
  if (run.ctx.draft) {
    gate.reasons.unshift("draft pull request: reviewers are not started until it is ready");
  }
  // Say why a maintainer is needed when only triage asked for it; rules and strategies are
  // already visible in the policy.
  if (requirement.byTriage && blockReason === undefined && !human.approved) {
    gate.reasons.push(TRIAGE_MAINTAINER_REASON);
  }
  if (levelNotJudged(run.policy, strategy, decision.triage) && !human.approved) {
    gate.reasons.push(LEVEL_NOT_JUDGED_REASON);
  }
  if (decision.modelsWithheld && !human.approved) {
    gate.reasons.push(withheldReason(decision.modelsWithheld));
  }
  if (decision.size?.above && !human.approved) {
    gate.reasons.push(`large change: ${decision.size.above}`);
  }
  gate.headline = gateHeadline({
    gate,
    steps,
    draft: Boolean(run.ctx.draft),
    sources: maintainerSources(run.policy, decision),
    ...(blockReason ? { blockReason } : {}),
    ...(human.reason ? { humanReason: human.reason } : {}),
  });

  return {
    ...decision,
    steps,
    gate,
    missCandidate:
      decision.missCandidate ||
      isMissCandidate(decision.resolution.downgrade.reason, decision.resolution.audit, steps),
    updatedAt: run.now().toISOString(),
  };
}
