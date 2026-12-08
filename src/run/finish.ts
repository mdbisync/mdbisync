// The run's machine-readable report: what the job summary says, as JSON,
// for tests and tooling. Names, paths and states only, no content.

import { type ContainerCapacity } from './capacity.ts';
import { type CaptureResult } from '../sync/capture.ts';
import { type ConfirmedResult, type PlanReport, type ReverseResult, UPLOAD_TOO_LARGE, type WriteStop } from '../initial-sync/index.ts';
import { type PullRequestResult, type SyncRecord, type WriteResult } from '../sync/index.ts';
import { type FormatProblemsResult } from '../sync/format-problems.ts';
import { PATH_RULE } from '../sync/paths.ts';
import { type ExitStatus, runEnding } from './exit.ts';
import { cell, nameCell } from './summary.ts';
import { writeReportFile } from './output.ts';
import { type OperationOutcome, type RunWrites } from './operation.ts';
import { type PreflightOutcome } from './preflight.ts';
import { type RecordLeftOutRule } from '../codes.ts';
import { type RefusedPush, landedRefs, refusalStands } from '../state/index.ts';
import { type ConflictNotices } from '../sync/marks.ts';

export interface RunReport {
  capacity: ContainerCapacity[];
  operation: PreflightOutcome['operation'];
  ok: boolean;
  /**
   * Why the run stopped before writing, or why a confirmed initial sync or a
   * sync run did not finish: the action's `code` output, null when it is empty.
   */
  code: string | null;
  /** `warning` for a partial run (it recorded what it finished; the next run goes on), `failure` when it could not run. */
  exitStatus: ExitStatus;
  /** Why Linear stopped the run, with the rate-limit headers of the answer that stopped it; null when it did not stop. */
  stop: WriteStop | null;
  /**
   * The run finished its work: a confirmed initial sync recorded the state,
   * or a sync run made every change and recorded it with a merge commit.
   * When false, another run with the same inputs goes on.
   */
  complete: boolean;
  /** The run wrote to Linear or moved a state ref; false when it found nothing to do. */
  changed: boolean;
  setupChecks: Array<{ name: string; state: string; detail: string }>;
  securityHooks: string[] | null;
  /** The preflight passed, but the operation is not built yet; nothing was written. */
  notImplemented: boolean;
  /** An initial sync's plan: what its job summary lists, as data. */
  summary: PlanReport | null;
  /** A confirmed initial sync's writes, by path; null for other runs. */
  initialSync: ConfirmedReport | null;
  /** A sync run's writes to Linear, by path; null for other runs. */
  sync: SyncReport | null;
  /** A sync run's step 2, the sync pull request; null for other runs and when capture stopped before it. */
  pullRequest: PullRequestResult | null;
  /** A sync run's step 6, the format problems pull request; null for other runs and when the run stopped before it. */
  formatProblems: FormatProblemsResult | null;
  capture: Pick<CaptureResult, 'ok' | 'changed' | 'removed' | 'heldRemovals' | 'blocked' | 'leftOut' | 'writeBackWarnings' | 'stopped' | 'rebuiltIds'> | null;
  /** Documents created or overwritten in Linear by this run. */
  writtenCount: number;
  /** Documents an unfinished earlier run had written, skipped by this one. */
  skippedCompletedCount: number;
  /** Files over the upload limit, by repository path; the documents that link them are left out. */
  oversizeFiles: string[];
  /**
   * The rules of the job summary's "Left out" table, sorted, each once. A
   * sync run lists them for the files of its merge result (the `linear` tip
   * when nothing is new) on every run that reaches its write step, a run
   * with nothing new to write included. Documents capture leaves out of git
   * are in `capture.leftOut`, not here. Null when the run stopped before it
   * looked at the files: a refused preflight, a capture that did not
   * finish, or a sync pull request that held the run.
   */
  leftOutRules: string[] | null;
  /**
   * How the run names a file for a document read from Linear (a sync's
   * capture, an initial sync from Linear); null for a run that names none.
   */
  paths: { rule: typeof PATH_RULE } | null;
  /** The run continued an unfinished initial sync, or a sync went on from a partial record an earlier run left. */
  resumed: boolean;
  /** Documents created or overwritten in Linear by this run (the same as `writtenCount`). */
  writtenDocuments: number;
  /** Writes the run tried after Linear stopped it (rate limit, low budget); each was refused without a request. */
  writesAfterLimit: number;
  /** A document whose write failed or was rejected is among those recorded as written; never true for a correct run. */
  failedWriteRecorded: boolean;
  /** The job summary gives Linear's endpoint rate-limit headers of the answer that stopped the run. */
  endpointLimitHeadersPresent: boolean;
  /** A document Linear rejected (an error answer, not a lost request) is named in the job summary. */
  rejectedDocumentNamed: boolean;
  /** The run stopped writing before it finished (rate limit, low budget, test threshold). */
  stoppedEarly: boolean;
  /** Every document this run wrote has its id in the `ids` state ref. */
  progressRecorded: boolean;
  /**
   * The `linear` record this run made: an initial sync from git to Linear's,
   * or a sync run's step 5 (a merge of the tracked branch, or an ordinary
   * commit when documents were skipped or left); null when it made none (a
   * run from Linear reports its record under `linearToGit`).
   */
  record: {
    kind: 'initial' | 'merge' | 'ordinary';
    commit: string;
    hasTrackedParent: boolean;
    /** An initial sync's: whether the record moved `linear`, and how many files it took in Linear's form. */
    moved?: boolean;
    reformattedCount?: number;
  } | null;
  /**
   * A push of this run was refused because a ref had moved under it, and no further try of it went through
   * (`refusalStands`).
   */
  atomicPushRefused: boolean;
  /**
   * Refs of refused pushes that the remote holds at the value pushed (`landedRefs`); 0 expected, since every
   * push is atomic. A ref git reported updated while the remote kept another value is not counted, nor is any
   * ref when the remote holds the push's whole result (another run pushed identical commits).
   */
  partialRefUpdates: number;
  /** Each push refused for its leases, with git's output, the values sent, the remote's refs and any further try. */
  refusedPushes: RefusedPush[];
  /** A sync run skipped a document because it changed in Linear after the capture. */
  skippedConcurrentDocument: boolean;
  /**
   * The tracked branch's commit a sync run fetched at its start; null for other runs. A run that merges the sync pull
   * request takes in that merge too, which this does not name: the merge's own push run names it.
   */
  capturedTrackedTip: string | null;
  /** A sync run's longest time from a document's re-read to its write's answer, in milliseconds; null when it wrote none. */
  rereadWindowMs: number | null;
  /** A confirmed initial sync from Linear: what it took and the pull request it left for a person; null for other runs. */
  linearToGit: ReverseReport | null;
  /**
   * What this run wrote, by kind, counted where each write succeeded:
   * Linear mutations by operation and stored uploads, refs its accepted
   * pushes moved by role, pull request calls GitHub accepted. A refused,
   * failed or unanswered write is never counted; a run that wrote nothing
   * has three empty objects.
   */
  writes: RunWrites;
  /**
   * Documents whose conflict notice comment this run posted (`set`) or
   * resolved (`resolved`), by path, once each time it did: capture's marks,
   * then the write step's or a confirmed initial sync's. Each costs up to two
   * Linear requests, which the request budget allows for.
   */
  conflictNotices: ConflictNotices;
}

export interface ReverseReport {
  complete: boolean;
  overwritten: string[];
  created: string[];
  skippedCompleted: string[];
  removed: string[];
  leftOutAtRecord: Array<{ path: string; rule: RecordLeftOutRule }>;
  notAttempted: string[];
  stopped: WriteStop | null;
  progressPushes: number;
  /** The record commit, which is also the pull request's head. */
  record: { commit: string; moved: boolean; hasTrackedParent: boolean; changesTracked: boolean } | null;
  pullRequest: { number: number; url: string; opened: boolean; updated: boolean } | null;
  /** An earlier run's pull request this run closed, because the tracked branch already equals Linear. */
  closedPullRequest: number | null;
}

/** A sync run's writes to Linear, by path. */
export interface SyncReport {
  complete: boolean;
  updated: string[];
  relocated: WriteResult['relocated'];
  created: string[];
  adopted: string[];
  restored: string[];
  trashed: string[];
  /** Documents whose merged text holds conflict marker paragraphs. */
  conflicts: string[];
  /** Cases the structural conflict rules decided: paths, rule codes and summary lines, never content. */
  decided: WriteResult['decided'];
  skipped: WriteResult['skipped'];
  leftOut: WriteResult['leftOut'];
  leftOutAtWrite: WriteResult['leftOutAtWrite'];
  failed: WriteResult['failed'];
  notAttempted: string[];
  stopped: WriteStop | null;
  /** The `linear` commit this run recorded: a merge of the tracked branch, or an ordinary commit when changes are left; null when it recorded none. */
  record: SyncRecord | null;
}

export interface ConfirmedReport {
  complete: boolean;
  created: string[];
  /** Folders without a text the run gave a new page. */
  createdPages: string[];
  overwritten: string[];
  unchanged: string[];
  skippedCompleted: string[];
  trashed: string[];
  /** Left-out files whose waiting document, the unfinished run's write only, went to Linear's trash. */
  trashedForLeftOut: string[];
  leftOutAtWrite: ConfirmedResult['leftOutAtWrite'];
  failed: ConfirmedResult['failed'];
  notAttempted: string[];
  stopped: WriteStop | null;
  progressPushes: number;
  reformatted: string[];
}

export function toRunReport(outcome: OperationOutcome): RunReport {
  if (outcome.sync?.write !== undefined) return toSyncRunReport(outcome, outcome.sync.write);
  const confirmed = outcome.confirmed;
  const reverse = outcome.reverse;
  return {
    capacity: outcome.plan?.capacity ?? [],
    operation: outcome.operation,
    ok: outcome.ok,
    ...endingOf(outcome),
    stop: outcome.stopped ?? outcome.captured?.stopped ?? confirmed?.stopped ?? reverse?.stopped ?? null,
    complete: outcome.sync?.complete ?? confirmed?.complete ?? reverse?.complete ?? false,
    changed: (outcome.writes.linear['CreateProject'] ?? 0) > 0 || (
      outcome.sync?.changed ??
      ((confirmed !== undefined && (confirmed.created.length + confirmed.overwritten.length + confirmed.trashed.length > 0 || confirmed.record?.moved === true)) ||
        (reverse !== undefined &&
          (reverse.record?.moved === true || reverse.progressPushes > 0 || reverse.pullRequest?.opened === true || reverse.pullRequest?.updated === true || reverse.closedPullRequest !== undefined)))),
    setupChecks: (outcome.setup?.checks ?? []).map(({ name, state, detail }) => ({ name, state, detail })),
    securityHooks: outcome.setup?.securityHooks ?? null,
    notImplemented: outcome.notImplemented,
    summary: outcome.plan ?? null,
    initialSync: confirmed === undefined ? null : toConfirmedReport(confirmed),
    capture: captureReport(outcome.captured),
    pullRequest: outcome.sync?.pullRequest ?? null,
    formatProblems: outcome.sync?.formatProblems ?? null,
    sync: null,
    writtenCount: confirmed === undefined ? 0 : confirmed.created.length + confirmed.overwritten.length,
    skippedCompletedCount: confirmed?.skippedCompleted.length ?? reverse?.skippedCompleted.length ?? 0,
    // A confirmed run finds them at the write; a dry run, before it, and lists them in its plan.
    oversizeFiles: [
      ...new Set(
        confirmed !== undefined
          ? confirmed.leftOutAtWrite.filter((entry) => entry.rule === UPLOAD_TOO_LARGE).flatMap((entry) => entry.files ?? [])
          : (outcome.plan?.leftOutFiles ?? []).filter((entry) => entry.rules.includes(UPLOAD_TOO_LARGE)).flatMap((entry) => entry.files ?? []),
      ),
    ].sort(),
    leftOutRules:
      outcome.plan === undefined
        ? null
        : ruleList([
            ...outcome.plan.leftOutFiles.flatMap((entry) => entry.rules),
            ...(confirmed?.leftOutAtWrite ?? []).map((entry) => entry.rule),
            ...(reverse?.leftOutAtRecord ?? []).map((entry) => entry.rule),
          ]),
    paths: pathsOf(outcome),
    resumed: confirmed?.resumed ?? reverse?.resumed ?? false,
    ...faultFacts(outcome, outcome.stopped ?? outcome.captured?.stopped ?? confirmed?.stopped ?? reverse?.stopped, confirmed?.failed ?? [], [...(confirmed?.created ?? []), ...(confirmed?.overwritten ?? [])]),
    stoppedEarly: confirmed?.stopped !== undefined || reverse?.stopped !== undefined || outcome.stopped !== undefined || outcome.captured?.stopped !== undefined,
    // A stopped run pushes the ids it has before it ends; only a state ref that moved under it prevents that.
    progressRecorded: confirmed?.progressRecorded ?? (reverse !== undefined && reverse.code !== 'state-moved'),
    record:
      confirmed?.record == null
        ? null
        : {
            kind: 'initial',
            commit: confirmed.record.linear,
            moved: confirmed.record.moved,
            hasTrackedParent: confirmed.record.hasTrackedParent,
            reformattedCount: confirmed.record.reformatted.length,
          },
    linearToGit: reverse === undefined ? null : toReverseReport(reverse),
    ...raceFacts(outcome),
    writes: outcome.writes,
    conflictNotices: conflictNoticesOf(outcome, confirmed?.conflictNotices),
  };
}

/** The run's conflict notice changes: capture's first, then those of the step that wrote. */
function conflictNoticesOf(outcome: OperationOutcome, written: ConflictNotices | undefined): ConflictNotices {
  const captured = outcome.captured?.conflictNotices;
  return {
    set: [...(captured?.set ?? []), ...(written?.set ?? [])],
    resolved: [...(captured?.resolved ?? []), ...(written?.resolved ?? [])],
  };
}

function toReverseReport(result: ReverseResult): ReverseReport {
  return {
    complete: result.complete,
    overwritten: result.overwritten,
    created: result.created,
    skippedCompleted: result.skippedCompleted,
    removed: result.removed,
    leftOutAtRecord: result.leftOutAtRecord,
    notAttempted: result.notAttempted,
    stopped: result.stopped ?? null,
    progressPushes: result.progressPushes,
    record:
      result.record === null
        ? null
        : { commit: result.record.linear, moved: result.record.moved, hasTrackedParent: result.record.hasTrackedParent, changesTracked: result.record.changesTracked },
    pullRequest:
      result.pullRequest === null
        ? null
        : { number: result.pullRequest.number, url: result.pullRequest.url, opened: result.pullRequest.opened, updated: result.pullRequest.updated },
    closedPullRequest: result.closedPullRequest ?? null,
  };
}

function toSyncRunReport(outcome: OperationOutcome, write: WriteResult): RunReport {
  return {
    capacity: write.capacity ?? [],
    operation: outcome.operation,
    ok: outcome.ok,
    ...endingOf(outcome),
    stop: write.stopped ?? null,
    complete: outcome.sync!.complete,
    changed: outcome.sync!.changed,
    setupChecks: (outcome.setup?.checks ?? []).map(({ name, state, detail }) => ({ name, state, detail })),
    securityHooks: outcome.setup?.securityHooks ?? null,
    notImplemented: false,
    summary: null,
    initialSync: null,
    capture: captureReport(outcome.captured),
    pullRequest: outcome.sync?.pullRequest ?? null,
    formatProblems: outcome.sync?.formatProblems ?? null,
    sync: {
      complete: write.complete,
      updated: write.updated,
      relocated: write.relocated,
      created: write.created,
      adopted: write.adopted,
      restored: write.restored,
      trashed: write.trashed,
      conflicts: write.conflicts,
      decided: write.decided,
      skipped: write.skipped,
      leftOut: write.leftOut,
      leftOutAtWrite: write.leftOutAtWrite,
      failed: write.failed,
      notAttempted: write.notAttempted,
      stopped: write.stopped ?? null,
      record: write.record,
    },
    writtenCount: new Set([...write.updated, ...write.created, ...write.restored, ...write.relocated.map((entry) => entry.to)]).size,
    skippedCompletedCount: 0,
    oversizeFiles: [...new Set(write.leftOutAtWrite.filter((entry) => entry.rule === UPLOAD_TOO_LARGE).flatMap((entry) => entry.files ?? []))].sort(),
    leftOutRules: ruleList([...write.leftOut.flatMap((entry) => entry.rules), ...write.leftOutAtWrite.map((entry) => entry.rule)]),
    paths: pathsOf(outcome),
    resumed: write.resumed,
    ...faultFacts(outcome, write.stopped, write.failed, [...write.updated, ...write.created, ...write.relocated.map((entry) => entry.to)]),
    stoppedEarly: write.stopped !== undefined,
    progressRecorded: write.code !== 'state-moved',
    record: write.record === null ? null : { kind: write.record.kind, commit: write.record.commit, hasTrackedParent: write.record.parents.length > 1 },
    linearToGit: null,
    ...raceFacts(outcome),
    writes: outcome.writes,
    conflictNotices: conflictNoticesOf(outcome, write.conflictNotices),
  };
}

/** The report's code and exit status: the run's ending, as the command line and the action give it. */
function endingOf(outcome: OperationOutcome): Pick<RunReport, 'code' | 'exitStatus'> {
  const ending = runEnding(outcome);
  return { code: ending.code === '' ? null : ending.code, exitStatus: ending.status };
}

function ruleList(rules: readonly string[]): string[] {
  return [...new Set(rules)].sort();
}

/** The naming rule, when the run named files for documents read from Linear: a sync's capture ran, or an initial sync from Linear planned. */
function pathsOf(outcome: OperationOutcome): RunReport['paths'] {
  return outcome.captured !== undefined || outcome.plan?.direction === 'linear-to-git' ? { rule: PATH_RULE } : null;
}

/** What a run met from other runs and from people while it worked. */
function raceFacts(outcome: OperationOutcome) {
  const write = outcome.sync?.write;
  return {
    atomicPushRefused: outcome.refusedPushes.some(refusalStands),
    partialRefUpdates: outcome.refusedPushes.reduce((sum, push) => sum + landedRefs(push).length, 0),
    refusedPushes: [...outcome.refusedPushes],
    skippedConcurrentDocument: write?.skipped.some((entry) => entry.reason === 'edited-in-linear' || entry.reason === 'missing-in-linear') ?? false,
    capturedTrackedTip: outcome.sync?.trackedTip ?? null,
    rereadWindowMs: write?.rereadWindowMs ?? null,
  };
}

/**
 * What the run did about Linear's faults, read from its results and its
 * job summary: the summary is what a person reads, so a fact about it is
 * checked in its text.
 */
/** The requests that write a document; a failed read is never a rejection of a document. */
const WRITES = new Set(['CreateDocument', 'UpdateDocument', 'TrashDocument']);

function faultFacts(outcome: OperationOutcome, stop: WriteStop | undefined, failed: ReadonlyArray<{ path: string; operation: string; error: string }>, written: readonly string[]) {
  const recorded = new Set(written);
  const limits = stop === undefined || stop.kind === 'test-threshold' ? {} : (stop.limits ?? {});
  const endpointHeaders = Object.keys(limits).filter((name) => name.startsWith('x-ratelimit-endpoint-'));
  // A rejection is Linear's error answer to the write; a lost request or a server error is not.
  const rejected = failed.filter((entry) => WRITES.has(entry.operation) && entry.error.startsWith('LinearGraphQLError') && !/HTTP 5\d\d/.test(entry.error));
  return {
    writtenDocuments: recorded.size,
    writesAfterLimit: outcome.writesAfterStop ?? 0,
    failedWriteRecorded: failed.some((entry) => recorded.has(entry.path)),
    endpointLimitHeadersPresent: endpointHeaders.length > 0 && endpointHeaders.every((name) => outcome.summary.includes(`| ${cell(name)} |`)),
    rejectedDocumentNamed: rejected.length > 0 && rejected.every((entry) => outcome.summary.includes(`| ${nameCell(entry.path)} |`)),
  };
}

function toConfirmedReport(result: ConfirmedResult): ConfirmedReport {
  return {
    complete: result.complete,
    created: result.created,
    createdPages: result.createdPages,
    overwritten: result.overwritten,
    unchanged: result.unchanged,
    skippedCompleted: result.skippedCompleted,
    trashed: result.trashed,
    trashedForLeftOut: result.trashedForLeftOut,
    leftOutAtWrite: result.leftOutAtWrite,
    failed: result.failed,
    notAttempted: result.notAttempted,
    stopped: result.stopped ?? null,
    progressPushes: result.progressPushes,
    reformatted: result.record?.reformatted ?? [],
  };
}

/** Write the run's report as JSON to `path`; `checkout` is the repository the run worked in. */
export async function writeRunReport(path: string, outcome: OperationOutcome, checkout: string): Promise<void> {
  await writeReportFile(path, `${JSON.stringify(toRunReport(outcome), null, 2)}\n`, checkout);
}

function captureReport(captured: CaptureResult | undefined): RunReport['capture'] {
  return captured === undefined ? null : {ok:captured.ok, changed:captured.changed, removed:captured.removed, heldRemovals:captured.heldRemovals, blocked:captured.blocked, leftOut:captured.leftOut, writeBackWarnings:captured.writeBackWarnings, ...(captured.stopped ? {stopped:captured.stopped} : {}), ...(captured.rebuiltIds ? {rebuiltIds:captured.rebuiltIds} : {})};
}
