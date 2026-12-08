// One sync run, in the order of its steps:
//
// 1. Capture: Linear's changes onto the `linear` state ref.
// 2. The sync pull request: `linear`'s changes towards the tracked branch.
// 3-5. The tracked branch's changes to Linear (write.ts).
// 6. The format problems pull request: the files left out for their Markdown (format-problems.ts).
//
// Each step takes the state refs as the previous step left them and returns
// them as it leaves them, so every push leases the values it expects.

import { capture, type CaptureResult } from './capture.ts';
import { checkpoint } from '../test-hooks.ts';
import { type BodyTransform } from '../initial-sync/transform.ts';
import { type GitHubRepository } from '../pull-request/index.ts';
import { type RunContext } from '../run/preflight.ts';
import { type StateConfig } from '../state/index.ts';
import { type SecurityGate } from './security.ts';
import { type PullRequestResult, syncPullRequest } from './pull-request.ts';
import { type RequiredCheck } from './deadline.ts';
import { type WriteResult, writeTrackedToLinear } from './write.ts';
import { holdChanges, reconcileHoldMarks } from './hold.ts';
import { type FormatProblemsResult, formatProblemsPullRequest } from './format-problems.ts';

export interface CycleOptions {
  documentCap?: number | undefined;
  mergeGraceSeconds?: number | undefined;
  checkDeadlineMinutes?: number | undefined;
  requiredChecks?: readonly RequiredCheck[] | undefined;
  mergeWithoutChecks?: boolean | undefined;
  config: StateConfig;
  /** The repository the sync pull request is in, with the token the run acts as. */
  github: GitHubRepository;
  fetch?: typeof fetch;
  /** Makes the body transforms (uploads, links); see `WriteOptions.transforms`. */
  transforms?: () => readonly BodyTransform[];
  /** The capture's security gate; the tracked branch's hooks, run in this process, by default. */
  security?: SecurityGate;
}

export interface CycleResult {
  /** Every step finished its work; a later run has nothing left over from this one. */
  complete: boolean;
  /** Something was written to Linear or to a ref. */
  changed: boolean;
  /** The tracked branch's commit fetched at the run's start: a later push waits for the next run. The write step takes in this run's own merge of the sync pull request instead, when there is one. */
  trackedTip: string;
  capture: CaptureResult;
  /** Absent when capture stops before step 2. */
  pullRequest?: PullRequestResult;
  /** Absent when capture stops before the write step. */
  write?: WriteResult;
  /** Absent when the run stops before step 6. */
  formatProblems?: FormatProblemsResult;
}

export async function runSyncCycle(context: RunContext, options: CycleOptions): Promise<CycleResult> {
  const state = { ...context.fetched.state };
  const trackedTip = context.fetched.tracked;
  const captured = await capture(context, {config:options.config, state, ...(options.security ? {security:options.security} : {}), ...(options.fetch ? {fetch:options.fetch} : {})});
  // Also when the capture ended early: the steps after it never take an answer kept by the stage step.
  context.linear.transport.reads?.end();
  const changed = captured.changed.length > 0 || captured.removed.length > 0 || captured.blocked.length > 0;
  if (!captured.ok) return {complete:false, changed, trackedTip, capture:captured};
  await checkpoint('after-capture-push-before-pr');
  // Pending checks and suspended batches still allow steps 3 to 5 for other documents.
  const pullRequest = await syncPullRequest(context, { config: options.config, state: captured.state, github: options.github, mergeGraceSeconds: options.mergeGraceSeconds, checkDeadlineMinutes: options.checkDeadlineMinutes, requiredChecks: options.requiredChecks, mergeWithoutChecks: options.mergeWithoutChecks, security: options.security, ...(captured.rereadAsTracked === undefined ? {} : { rereadAsTracked: captured.rereadAsTracked }) });
  // A pending initial pull request needs the current state intact until it merges.
  // Incomplete asset discovery also keeps state intact until the held files are known.
  if (pullRequest.code === 'initial-pull-request-pending' || pullRequest.code === 'suspended-asset-discovery') return { complete: false, changed, trackedTip, capture: captured, pullRequest };
  // The suspended marks follow the lane's push: set for new episodes, edited for a new failure, cleared at release.
  if (pullRequest.code !== 'state-moved') {
    const marks = await reconcileHoldMarks(context, { config: options.config, state: captured.state, documents: captured.documents, github: options.github, failure: pullRequest.suspended?.failure, batchFailure: pullRequest.suspended?.batchFailure, linear: context.linear });
    if (holdChanges(marks) > 0 || marks.deferred > 0 || marks.changed !== undefined || marks.removed.length > 0 || marks.code !== undefined) pullRequest.holdMarks = marks;
  }
  const marksDone = pullRequest.holdMarks === undefined || (pullRequest.holdMarks.code === undefined && pullRequest.holdMarks.deferred === 0 && pullRequest.holdMarks.changed === undefined);
  const moved = holdChanges(pullRequest.holdMarks) > 0 || pullRequest.suspended?.changed === true || pullRequest.branchMoved || pullRequest.merged !== null || pullRequest.pullRequest?.opened === true;
  const createSyncBranch = context.fetched.sync === null && !pullRequest.branchMoved;
  const write = await writeTrackedToLinear(context, { config: options.config, documentCap: options.documentCap, containers: captured.containers, createSyncBranch, state:captured.state, captured:captured.documents, blockedIds: new Set(captured.blocked.map(({id}) => id)), unacceptedIds: new Set([...captured.blocked, ...captured.leftOut].map(({id}) => id)), ...(options.transforms ? { transforms: options.transforms } : {}) });
  // The run's mapping holds the tracked branch while it is where the run found it.
  const formatProblems = await formatProblemsPullRequest(context, { config: options.config, github: options.github, ...(context.fetched.tracked === trackedTip ? { mapping: context.mapping } : {}) });
  const formatMoved = formatProblems.branchMoved || formatProblems.closed !== null || formatProblems.pullRequest?.opened === true || formatProblems.pullRequest?.updated === true;
  // A held removal waits for the next run to confirm it.
  return {complete:write.complete && marksDone && pullRequest.code === undefined && captured.heldRemovals.length === 0 && formatProblems.code === undefined, changed:changed || moved || write.changed || formatMoved, trackedTip, capture:captured, pullRequest, write, formatProblems};
}
