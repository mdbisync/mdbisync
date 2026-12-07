// Runs one operation after its preflight: `check` stops there; an initial
// sync without `confirm` plans and reports what it would do. With `confirm`,
// from git to Linear it makes Linear equal to the tracked branch and records
// the state; from Linear it records the state and opens the pull request a
// person merges. `sync` runs one sync cycle.

import { type CaptureResult } from '../sync/capture.ts';
import { stagePullRepairs } from '../sync/pull-repairs.ts';
import {
  type ConfirmedResult,
  type PlanReport,
  type ReverseResult,
  confirmInitialSync,
  confirmLinearToGit,
  documentLinks,
  planFromRepository,
  planLinearToGitFromRepository,
  relativeFileBlocks,
  renderConfirmed,
  renderDryRun,
  renderReverseConfirmed,
  renderReverseDryRun,
  toPlanReport,
  toReversePlanReport,
  uploadsTransform,
} from '../initial-sync/index.ts';
import { rm } from 'node:fs/promises';
import { LinearReads } from '../linear/index.ts';
import { type CycleResult, capture, renderSync, runSyncCycle } from '../sync/index.ts';
import { type SecurityStep, answeringGate, readsFolder, stageNothing, stagingGate } from '../sync/staged.ts';
import { type RefRole, type RefusedPush, movedRefs, onlyOwnStateRefused, refusedPushes } from '../state/index.ts';
import { type InitialSyncInputs, type RunInputs } from './inputs.ts';
import { type Operation, type PreflightOptions, type PreflightOutcome, type RunContext, runPreflight } from './preflight.ts';
import { message } from '../messages.ts';
import { cell, placeLabel } from './summary.ts';

export interface OperationOutcome extends PreflightOutcome {
  /** The preflight passed, but the operation is not built yet; nothing was written. */
  notImplemented: boolean;
  /** The initial sync's plan. */
  plan?: PlanReport;
  /** What a confirmed initial sync from git to Linear wrote and recorded. */
  confirmed?: ConfirmedResult;
  /** What a confirmed initial sync from Linear recorded, and its pull request. */
  reverse?: ReverseResult;
  /** What a sync run wrote and recorded. */
  sync?: CycleResult;
  /** What a sync run's capture of Linear changes recorded. */
  captured?: CaptureResult;
  /**
   * Pushes refused for their leases: a ref had moved under this run, or the remote answered from before this run's
   * own last push (`ownState`, with how its further try ended).
   */
  refusedPushes: readonly RefusedPush[];
  /** The staged security steps' first step: how many sets of files it staged for the hooks. */
  staged?: { sets: number };
  /** What this run wrote, counted where each write succeeded. */
  writes: RunWrites;
}

/**
 * The writes one run made, by kind, each counted where it succeeded: a
 * refused, failed or unanswered write is never counted. Keys are sorted;
 * a kind the run did not write is absent.
 */
export interface RunWrites {
  /** Linear mutations by operation (`CreateDocument`, `UpdateDocument`, ...) and stored file uploads (`FileUpload`). */
  linear: Record<string, number>;
  /**
   * Refs moved by accepted pushes, by role: the `linear`, `ids` and `uploads`
   * state refs, `syncBranch`, `trackedBranch`, `other`. LFS objects uploaded
   * before a push are content, not a change: nothing refers to them until a
   * ref moves, so they are not counted.
   */
  git: Partial<Record<RefRole, number>>;
  /** Pull request calls GitHub accepted: `opened`, `updated`, `merged`, `closed`. */
  pullRequests: Record<string, number>;
}

function noWrites(): RunWrites {
  return { linear: {}, git: {}, pullRequests: {} };
}

function sortedCounts(counts: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries([...counts].filter(([, count]) => count > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The refs moved since `before`: the working copy may have served earlier runs. */
function movedSince(before: ReadonlyMap<RefRole, number>, after: ReadonlyMap<RefRole, number>): Map<RefRole, number> {
  return new Map([...after].map(([role, count]) => [role, count - (before.get(role) ?? 0)]));
}

/** The staged security steps: which one this run is, and the folder they share. */
export interface StagedSecurity {
  step: SecurityStep;
  folder: string;
}

export async function runOperation(
  operation: Operation,
  inputs: RunInputs,
  initialSync: InitialSyncInputs | undefined,
  options: PreflightOptions,
  security?: StagedSecurity,
): Promise<OperationOutcome> {
  if ((operation === 'initial-sync') !== (initialSync !== undefined)) {
    throw new Error(message('operation.initial-sync-inputs'));
  }
  // Only a sync and an initial sync from Linear take Linear's text or titles; nothing else has a set for the hooks.
  if (security?.step === 'stage' && operation === 'initial-sync' && initialSync?.direction !== 'linear-to-git') {
    await stageNothing(security.folder, null);
    return { operation, ok: true, notImplemented: false, refusedPushes: [], summary: renderStaged(0), staged: { sets: 0 }, writes: noWrites() };
  }
  let reads: LinearReads | null = null;
  try {
    // The stage step keeps Linear's answers to its reads; the apply step's capture takes them instead of reading again.
    reads = security?.step === 'stage' ? LinearReads.recording() : security?.step === 'apply' ? await LinearReads.replaying(readsFolder(security.folder)) : null;
    const outcome = await runWithSecurity(operation, inputs, initialSync, reads === null ? options : { ...options, reads }, security);
    if (security?.step !== 'stage' || !outcome.ok) return outcome;
    // The preflight passed without work to do (no annotated folder has a target): the hooks step still gets its command.
    const staged = outcome.staged === undefined ? { ...outcome, staged: { sets: 0 }, summary: `${outcome.summary.trimEnd()}\n\n${renderStaged(0)}` } : outcome;
    if (outcome.staged === undefined) await stageNothing(security.folder, null);
    await reads?.save(readsFolder(security.folder));
    return staged;
  } finally {
    reads?.close();
    // The folder holds document content; the apply step is its last reader.
    if (security?.step === 'apply') await rm(security.folder, { recursive: true, force: true });
  }
}

async function runWithSecurity(
  operation: Operation,
  inputs: RunInputs,
  initialSync: InitialSyncInputs | undefined,
  options: PreflightOptions,
  security: StagedSecurity | undefined,
): Promise<OperationOutcome> {
  let staged: { sets: number } | undefined;
  let plan: PlanReport | undefined;
  let confirmed: ConfirmedResult | undefined;
  let reverse: ReverseResult | undefined;
  let sync: CycleResult | undefined;
  let workSummary = '';
  const pullRequestWrites = new Map<string, number>();
  const refsBefore = movedRefs(options.git);

  // Uploads rewrite links to files that are not Markdown; document links, links to synchronized documents; a file
  // block left with a relative link is sent as Linear stores it.
  const transforms = () => [uploadsTransform({ config: inputs.state }), documentLinks(), relativeFileBlocks()];

  const gitToLinear = async (context: RunContext, confirm: boolean) => {
    if (confirm) {
      const run = await confirmInitialSync(context, { config: inputs.state, documentCap: inputs.documentCap, transforms: transforms() });
      plan = toPlanReport(run.plan, 'git-to-linear', true);
      confirmed = run.result;
      workSummary = renderConfirmed(run.plan, run.result, onlyOwnStateRefused(options.git));
    } else {
      const planned = await planFromRepository(context, { remote: inputs.state.remote, cap: inputs.documentCap });
      plan = toPlanReport(planned, 'git-to-linear', false);
      workSummary = renderDryRun(planned);
    }
  };
  const linearToGit = async (context: RunContext, confirm: boolean) => {
    if (confirm) {
      const github = { ...inputs.github, writes: pullRequestWrites, ...(options.fetch ? { fetch: options.fetch } : {}) };
      if (security?.step === 'stage') {
        const gate = await stagingGate(context.git, context.fetched.tracked, security.folder);
        const ended = gate.configured ? (await confirmLinearToGit(context, { config: inputs.state, github, security: gate, stageOnly: true })).result.code : undefined;
        staged = { sets: await gate.finish() };
        // Stopped before the documents reached the hooks: the apply step meets the same reason and reports it.
        workSummary = renderStaged(staged.sets) + (ended === undefined ? '' : `\n\nStaging stopped early (${ended}).`);
        return;
      }
      const gate = security?.step === 'apply' ? { security: await answeringGate(context.git, context.fetched.tracked, security.folder) } : {};
      const run = await confirmLinearToGit(context, { config: inputs.state, github, ...gate });
      plan = toReversePlanReport(run.plan, true);
      reverse = run.result;
      workSummary = renderReverseConfirmed(run.plan, run.result, onlyOwnStateRefused(options.git));
    } else {
      // A dry run writes nothing, but its summary and report name each new file after its title: the hooks read it first.
      if (security?.step === 'stage') {
        const gate = await stagingGate(context.git, context.fetched.tracked, security.folder);
        if (gate.configured) await planLinearToGitFromRepository(context, gate);
        staged = { sets: await gate.finish() };
        workSummary = renderStaged(staged.sets);
        return;
      }
      const planned = await planLinearToGitFromRepository(context, security?.step === 'apply' ? await answeringGate(context.git, context.fetched.tracked, security.folder) : undefined);
      plan = toReversePlanReport(planned, false);
      workSummary = renderReverseDryRun(planned);
    }
  };
  const syncCycle = async (context: RunContext) => {
    if (security?.step === 'stage') {
      const gate = await stagingGate(context.git, context.fetched.tracked, security.folder);
      let stopped = '';
      if (gate.configured) {
        const result = await capture(context, { config: inputs.state, state: { ...context.fetched.state }, security: gate, stageOnly: true, ...(options.fetch ? { fetch: options.fetch } : {}) });
        // Linear stopped the capture: it staged part of its sets, and the apply step leaves the rest out.
        if (!result.ok) stopped = `\n\n${result.summary}`;
        // The pull request step applies a stored repair only once the hooks have seen its text.
        await stagePullRepairs(context.git, context.fetched.state, context.mapping.zones, gate, context.pushedKey);
      }
      staged = { sets: await gate.finish() };
      workSummary = renderStaged(staged.sets) + stopped;
      return;
    }
    sync = await runSyncCycle(context, {
      ...(security?.step === 'apply' ? { security: await answeringGate(context.git, context.fetched.tracked, security.folder) } : {}),
      config: inputs.state,
      documentCap: inputs.documentCap,
      mergeGraceSeconds: inputs.mergeGraceSeconds,
      checkDeadlineMinutes: inputs.checkDeadlineMinutes,
      requiredChecks: inputs.requiredChecks,
      mergeWithoutChecks: inputs.mergeWithoutChecks,
      github: { ...inputs.github, writes: pullRequestWrites, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.checkClock ? { clock: options.checkClock } : {}) },
      transforms,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    workSummary = renderSync(sync, onlyOwnStateRefused(options.git));
  };

  const refusePending = initialSync?.direction === 'git-to-linear' && initialSync.confirm;
  const { linearWrites, ...preflight } = await runPreflight(
    operation,
    inputs,
    refusePending ? { ...options, refusePendingInitialPullRequest: true } : options,
    operation === 'sync'
      ? syncCycle
      : initialSync === undefined
        ? undefined
        : async (context) => {
          await (initialSync.direction === 'git-to-linear' ? gitToLinear : linearToGit)(context, initialSync.confirm);
          if (!initialSync.confirm && security?.step !== 'stage' && context.targets.pendingProjects?.size) {
            const projectsToCreate = [...context.targets.pendingProjects.values()].map(({ name, team }) => ({ name, team }));
            if (plan !== undefined) plan.projectsToCreate = projectsToCreate;
            const projects = projectsToCreate.map(({ name, team }) =>
              `- would create ${cell(placeLabel({ kind: 'project', team, project: name }))}`);
            workSummary = [workSummary.trimEnd(), '', '### Projects', '', ...projects, ''].join('\n');
          }
        },
  );
  const refused = refusedPushes(options.git);
  const writes: RunWrites = {
    linear: sortedCounts(linearWrites ?? new Map<string, number>()),
    git: sortedCounts(movedSince(refsBefore, movedRefs(options.git))),
    pullRequests: sortedCounts(pullRequestWrites),
  };
  if (!preflight.ok) return { ...preflight, notImplemented: false, refusedPushes: refused, writes };
  const outcome: OperationOutcome = { ...preflight, notImplemented: false, refusedPushes: refused, writes };
  if (plan !== undefined) outcome.plan = plan;
  if (workSummary !== '') outcome.summary = `${preflight.summary.trimEnd()}\n\n${workSummary}`;
  if (confirmed !== undefined) outcome.confirmed = confirmed;
  if (reverse !== undefined) outcome.reverse = reverse;
  if (sync !== undefined) {
    outcome.sync = sync;
    outcome.captured = sync.capture;
  }
  if (staged !== undefined) outcome.staged = staged;
  return outcome;
}

function renderStaged(sets: number): string {
  return sets === 0
    ? 'Nothing staged for the security hooks: none are configured, or Linear has no changes for them.'
    : `Staged ${sets} sets of files for the security hooks; nothing was written to the repository or Linear.`;
}
