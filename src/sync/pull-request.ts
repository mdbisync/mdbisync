// Step 2 of a sync run: Linear's changes towards the tracked branch, through
// the one sync pull request.
//
// The sync branch follows `linear` by fast-forwards and merge commits, never
// by a force push. An ordinary unmerged branch keeps its pending edits even
// when its pull request is closed. A merged branch or an abandoned initial
// snapshot starts again from Linear. Pending edits that change the same lines
// as a later Linear capture or tracked-branch edit are merged with the sync's
// conflict markers, both versions kept, so the pull request still merges and
// the conflict travels like any text. The branch moves for Linear only when
// `linear` brings the tracked branch something the branch does not bring yet:
// `linear` gains a merge of the tracked branch on every run that writes to
// Linear (step 5), and moving the branch for those would restart the checks on
// every run. A new head or pull request gets a bounded grace period for
// checks; if they pass, this run merges with a merge commit. Otherwise a later
// run reads them again. An existing head with passing registered checks gets
// a merge attempt before fresh captures join it, unless it needs reconciliation
// or must recover from a refused merge. Fresh captures stay on `linear`.
//
// A head that git merges only by pairing a rename with an edit of the old
// path gets the tracked branch merged in: GitHub's merge does not pair them
// and refuses such a head as conflicting.
//
// A merge GitHub refuses is noted in the pull request's description, with
// the head, the tracked branch and GitHub's reason. A later run reads the note
// back. When GitHub refused the head as conflicting and the head lacks the
// tracked branch's tip, it merges the tracked branch in. Otherwise the same
// refusal on the same head and tracked branch is a setup error: nothing will
// change until a person does.

import { checkedPullView, type RepairGate } from './pull-repairs.ts';
import { securityGate, type SecurityGate } from './security.ts';
import { INITIAL_RECORD_SUBJECTS } from '../initial-sync/index.ts';
import {
  type CheckExpectation,
  type CheckFailure,
  type CheckState,
  type ExpectedCheck,
  type GitHubRepository,
  PullRequestError,
  ensurePullRequest,
  findOpenPullRequest,
  mergeInProgress,
  mergePullRequest,
  readChecks,
  waitForChecks,
  updatePullRequest,
} from '../pull-request/index.ts';
import { type RunContext } from '../run/preflight.ts';
import {
  type CommitIdentity,
  type Git,
  type IdMap,
  initialRecordChangesParent,
  unmergedInitialRecords,
  type Oid,
  type StateConfig,
  type PushResult,
  type RefUpdate,
  type StateSnapshot,
  branchRef,
  pushAtomic,
  listTree,
  placeEntries,
  readIds,
  readSyncPushed,
  stateRef,
  commitTree,
  showCommit,
  isAncestor,
} from '../state/index.ts';
import { HOLD_MARK_LIMIT, type HoldMarksResult, type HoldWriteFailure, LINEAR_MESSAGE_LENGTH, linkTarget, singleLine } from './hold.ts';
import { CHECKS_MISSING_ADVICE, DEFAULT_CHECK_DEADLINE_MINUTES, checkExpectation, checksAgain, checksAgainTrailer, checksMissing, codeNames, expectedChecks, headNote, missingText, headSince, pastDeadline, readMainVerdict, readRedMainNote, redMainNote, type RedMainHold, type RequiredCheck } from './deadline.ts';
import { LaneBasesUnknown, LaneEpisodesUnverified, LaneMoved, LaneConflict, commitLaneIds, maintainSuspended, suspendBatch, suspendedPaths, type SuspendedResult } from './suspended.ts';
import { dropUnverifiedReleases } from './release-provenance.ts';
import { cleanMergeAfterHookFixes, knownIdLookup, mergeBaseOf, mergeWithMarkers, takePaths, treeCommit } from './merge.ts';
import { onlyHookFixes } from './fix-hooks.ts';
import { destinationHolds, mergedHead, type MisplacedMerge, verifyMerge } from './merge-destination.ts';
import { checkPushScope, codePath, DescriptionTooLong, UnverifiedHead, fittedDescription, fitting, oneLine, unverifiedList, unverifiedNote, unverifiedPaths, withUnverifiedNote } from './head-check.ts';
import { message } from '../messages.ts';
import { recordsUnmergedMove } from './tracked-places.ts';
import { type PullRequestCode } from '../codes.ts';

export const DEFAULT_MERGE_GRACE_SECONDS = 60;

export const SYNC_PULL_REQUEST_TITLE = 'Changes from Linear';
/** The message of a merge of `linear` into the sync branch. */
export const SYNC_BRANCH_MERGE_MESSAGE = "Merge Linear's latest changes";
/** The message of a merge of the tracked branch into the sync branch, made when pending edits there conflict with it. */
export const TRACKED_MERGE_MESSAGE = 'Merge the tracked branch into the sync branch';
/** A commit of the sync's own on a head whose earlier checks are unknown: its push runs the checks again. */
export const CHECKS_AGAIN_MESSAGE = 'Run the checks again on the sync branch';
/** GitHub's reason for a merge it refuses because the head conflicts with the base ("Pull Request has merge conflicts"). */
const CONFLICT_REFUSAL = /merge conflict/i;

export interface PullRequestOptions {
  config: StateConfig;
  /** The state refs after capture. */
  state: StateSnapshot;
  github: GitHubRepository;
  identity?: CommitIdentity;
  mergeGraceSeconds?: number | undefined;
  /** Minutes a head's checks may stay pending before its batch is suspended; `DEFAULT_CHECK_DEADLINE_MINUTES` when absent. */
  checkDeadlineMinutes?: number | undefined;
  /** Check names every head must pass before it merges, besides those registered on it. */
  requiredChecks?: readonly RequiredCheck[] | undefined;
  /** A head with no checks at all may merge; otherwise it waits for one, and past the deadline it is a setup error. */
  mergeWithoutChecks?: boolean | undefined;
  /** Answers whether the hooks pass a stored repair's text; the tracked branch's hooks, run in this process, by default. */
  security?: RepairGate | undefined;
  /** Suspended paths this run's capture read again and found to be what the tracked branch holds (`LaneOptions`). */
  rereadAsTracked?: readonly string[] | undefined;
}

export interface PullRequestResult {
  suspended?: SuspendedResult;
  /** The suspended marks the run set, edited and cleared in Linear after the lane's push. */
  holdMarks?: HoldMarksResult;
  /** Merging `linear` would change the tracked branch. */
  needed: boolean;
  /** The open sync pull request after this step; null when there is none. */
  pullRequest: { number: number; url: string; opened: boolean } | null;
  /** This run moved the sync branch. */
  branchMoved: boolean;
  /** The checks on the head; null when this run did not read them. */
  checks: CheckState | null;
  /**
   * Red tracked branch: checks that failed (or did not finish in time) on the
   * head and also failed on the tracked branch's tip, with their runs there.
   * The pull request is held: nothing is suspended or marked.
   */
  redMain?: CheckFailure[];
  /** Checks that failed on the head and still run on the tracked branch's tip: the decision waits for them. */
  mainPending?: string[];
  /** The head's checks passed, but it merges only after the suspended pull request, whose checks still run. */
  waitsForSuspended?: boolean;
  /** The merge commit on the tracked branch when this run merged the pull request. */
  merged: Oid | null;
  /** Files the pull request changes on the tracked branch. */
  paths: string[];
  /**
   * Documents whose pending sync-branch edits changed the same lines as a
   * later Linear or tracked-branch edit: this run's merge into the sync
   * branch, pushed by this run, keeps both versions between conflict markers.
   */
  marked: string[];
  /**
   * Documents whose pending delete or rename met a later edit or rename on the
   * other side: this run's merge into the sync branch decided them by the
   * structural conflict rules (an edit keeps the document).
   */
  decided: string[];
  /**
   * Why the step did not do all it could this run. Waiting for checks is not
   * one: a later run merges.
   * - `conflict`: `linear` and the tracked branch change the same lines, which the write step merges with markers for the next run; or a conflicting file on the sync branch is no document, so it cannot hold markers and a person merges it.
   * - `merge-refused`: GitHub would not merge (the head moved, the pull request cannot be merged now, or an earlier merge of it is still in progress); a later run tries again.
   * - `merge-blocked`: GitHub refused the merge for the same reason as an earlier run, on the same head and tracked branch; a setup error, a person must change what blocks it.
   * - `checks-missing`: past the deadline, the head still lacks an expected check, or has no checks while the sync may not merge without them; a setup error, a person must make the checks run.
   * - `initial-pull-request-pending`: the sync branch holds the record of an initial sync from Linear that a person has not merged.
   * - `state-moved`: the sync branch moved while this run worked, or the pull request's base or the tracked branch changed after the sync checked the merge.
   * - `github-failed`: GitHub refused or failed a request, or no answer came; `status` is its HTTP status, absent when no answer came.
   * - `push-rejected`: the remote refused the push to the sync branch for a reason other than a moved ref (a rule, a hook); `reason` holds git's words. A setup error: a person lets the App push to it.
   * - `head-unverified`: the merge would change files other than synchronized documents and their assets (`unverified`); the sync leaves the pull request to a person.
   * - `suspended-asset-discovery`: the sync could not safely collect a suspended batch's assets and leaves the batch in place.
   * - `suspended-bases-unknown`: the suspended branch's head is not one the sync recorded its bases for; a setup error, a person rebuilds the lane.
   * - `suspended-episode-unverified`: a suspended document's state is not one the sync signed while the suspended branch exists; a setup error, a person rebuilds the lane.
   * - `description-too-long`: the hidden notes of a pull request's description, which name the checks its head must pass, do not fit in GitHub's limit even with the file lists cut to their counts. The sync never cuts them; a setup error, a person shortens or reduces the check names.
   * - `merge-misplaced`: GitHub merged the pull request somewhere other than on the tracked branch commit the sync checked (`misplaced`): its base or the tracked branch changed between the sync's last read and the merge. A setup error: a person checks the branch that took the merge.
   */
  code?: PullRequestCode;
  /** For `head-unverified`: the files the merge would change that the sync does not merge by itself. */
  unverified?: string[];
  /** For `merge-misplaced`: the branch GitHub merged the pull request into and its merge commit. */
  misplaced?: MisplacedMerge;
  /** GitHub's HTTP status for `merge-refused`, `merge-blocked` and `github-failed`. */
  status?: number;
  /** For `github-failed`: GitHub refused the request for its rate limit (a 403 or 429 that says so). */
  rateLimited?: true;
  /** The reason for a merge refusal, a rejected push or suspended asset discovery hold, on one line. */
  reason?: string;
}

/** A merge GitHub refused, as noted in the pull request's description. */
interface MergeRefusal {
  head: Oid;
  /** The tracked branch's head at the time. */
  base: Oid;
  status: number;
  reason: string;
}

/**
 * How a run ends because of step 2; null when step 2 leaves the run successful (waiting for checks, a conflict, a
 * refused merge) or partial (`pullRequestPartialCode`).
 */
export interface PullRequestFailure {
  /** `setup`: a repeatedly refused merge; `no-state`: an initial sync from Linear waits for a person; `incomplete`: a suspended batch's repair. */
  kind: 'setup' | 'no-state' | 'incomplete';
  code: NonNullable<PullRequestResult['code']>;
  message: string;
}

const EPISODE_UNVERIFIED_ADVICE = "The sync did not sign the suspended state of these documents: it was written by a version before the sync signed it, by someone else, or under another `linear-client-secret`. They stay suspended, with every path that state lists, and nothing else of it is used. Delete the suspended branch; the next run builds it again from the tracked branch and Linear, and signs it.";
const DESCRIPTION_TOO_LONG_ADVICE = "GitHub takes 65,536 characters, and the sync keeps the name and publisher of each check in a hidden note there, as the merge depends on them. Use fewer or shorter check names (a matrix job's name holds each of its values). The names that ran on earlier heads stay expected until the sync pushes on a head where only the new names ran; each push of the sync takes a Linear change or the tracked branch merged in.";
const BASES_UNKNOWN_ADVICE = "The suspended branch's head is not one the sync recorded its merge bases for: someone reset or replaced the branch, the state was written by a version before the sync signed its pushes, or `linear-client-secret` changed. Its documents stay suspended. Delete the suspended branch; the next run builds it again from the tracked branch and Linear.";

export function pullRequestFailure(result: PullRequestResult | undefined): PullRequestFailure | null {
  // A merge that landed where the sync did not check it comes first: it already changed a branch.
  const misplaced = result?.misplaced ?? result?.suspended?.misplaced;
  if (misplaced !== undefined) return { kind: 'setup', code: 'merge-misplaced', message: message('pull-request.merge-misplaced', { code: 'merge-misplaced', where: misplacedText(misplaced) }) };
  if (result?.suspended?.code === 'merge-blocked') return {kind:'setup', code:'merge-blocked', message:message('pull-request.merge-blocked', {code:'merge-blocked', refusal:refusalText(result.suspended)})};
  if (result?.suspended?.code === 'checks-missing') return { kind: 'setup', code: 'checks-missing', message: message('pull-request.checks-missing', { code: 'checks-missing', checks: missingText(result.suspended.missing ?? []) }) };
  if (result?.code === 'checks-missing') return { kind: 'setup', code: result.code, message: message('pull-request.checks-missing', { code: result.code, checks: missingText(result.checks?.missing ?? []) }) };
  if (result?.code === 'merge-blocked') return { kind: 'setup', code: result.code, message: message('pull-request.merge-blocked', { code: result.code, refusal: refusalText(result) }) };
  if (result?.code === 'initial-pull-request-pending') return { kind: 'no-state', code: result.code, message: message('pull-request.initial-pending', { code: result.code }) };
  // Either lane's head that waits for a person, after the endings above and before a lane that only needs another run.
  const unverified = result?.unverified ?? result?.suspended?.unverified;
  if (unverified !== undefined) return {kind:'setup', code:'head-unverified', message:message('pull-request.head-unverified', {code:'head-unverified', files:unverifiedList(unverified)})};
  if (result?.code === 'suspended-episode-unverified' || result?.suspended?.code === 'suspended-episode-unverified') return { kind: 'setup', code: 'suspended-episode-unverified', message: message('pull-request.suspended-episode-unverified', { code: 'suspended-episode-unverified', documents: unverifiedList(result.suspended?.episodes ?? []) }) };
  if (result?.code === 'suspended-bases-unknown' || result?.suspended?.code === 'suspended-bases-unknown') return { kind: 'setup', code: 'suspended-bases-unknown', message: message('pull-request.suspended-bases-unknown', { code: 'suspended-bases-unknown' }) };
  if (result?.code === 'description-too-long' || result?.suspended?.code === 'description-too-long') return { kind: 'setup', code: 'description-too-long', message: message('pull-request.description-too-long', { code: 'description-too-long' }) };
  if (result?.code === 'push-rejected') return { kind: 'setup', code: result.code, message: message('pull-request.push-rejected', { code: result.code, reason: result.reason ?? '' }) };
  if (result?.code === 'github-failed' && !transientGitHubFailure(result)) {
    return { kind: 'setup', code: result.code, message: message('pull-request.github-refused', { code: result.code, status: String(result.status) }) };
  }
  if (result?.code === 'suspended-asset-discovery') return { kind: 'incomplete', code: result.code, message: message('pull-request.suspended-asset-discovery', { code: result.code, reason: result.reason ?? '' }) };
  return null;
}

/**
 * Why step 2 stopped part way with nothing for a person to do, or undefined: a state ref moved under it, or a GitHub
 * request failed in a way that passes (`transientGitHubFailure`). The next run repeats the step, so the run is
 * partial, not failed.
 */
export function pullRequestPartialCode(result: PullRequestResult | undefined): 'state-moved' | 'github-failed' | undefined {
  if (result?.code === 'state-moved') return result.code;
  return result?.code === 'github-failed' && transientGitHubFailure(result) ? result.code : undefined;
}

/**
 * Whether a failed GitHub request passes on its own: no answer came, GitHub failed it (5xx), timed it out (408) or
 * limited the rate (429, or a 403 that says so). Any other answer refuses the request itself, and the next run sends
 * the same one.
 */
function transientGitHubFailure(failure: { status?: number | undefined; rateLimited?: true | undefined }): boolean {
  const { status } = failure;
  return status === undefined || status >= 500 || status === 408 || status === 429 || failure.rateLimited === true;
}

export async function syncPullRequest(context: RunContext, options: PullRequestOptions): Promise<PullRequestResult> {
  if (options.security !== undefined) return pullRequestStep(context, { ...options, security: options.security });
  // Started only when a repair needs an answer: most runs have none.
  let own: Promise<SecurityGate> | undefined;
  const security: RepairGate = { check: async (files) => (await (own ??= securityGate(context.git, context.fetched.tracked))).check(files) };
  try { return await pullRequestStep(context, { ...options, security }); }
  finally { if (own !== undefined) await (await own).close?.(); }
}

async function pullRequestStep(context: RunContext, options: PullRequestOptions & { security: RepairGate }): Promise<PullRequestResult> {
  const { git, fetched } = context;
  const { config, github } = options;
  let suspended: SuspendedResult | undefined;
  try { suspended = await maintainSuspended(context, options); }
  catch (error) {
    if (error instanceof UnverifiedHead) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], code: 'head-unverified', unverified: error.paths };
    const code = error instanceof LaneMoved ? 'state-moved' : error instanceof LaneConflict ? 'conflict' : error instanceof PullRequestError ? 'github-failed' : undefined;
    if (error instanceof PullRequestError) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], code: 'github-failed', ...(error.status === undefined ? {} : {status:error.status}), ...(error.rateLimited ? { rateLimited: true as const } : {}) };
    else if (error instanceof LaneEpisodesUnverified) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], code: 'suspended-episode-unverified', episodes: error.paths };
    else if (error instanceof LaneBasesUnknown) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], code: 'suspended-bases-unknown' };
    else if (error instanceof LaneConflict) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], conflicts: error.paths };
    else if (error instanceof DescriptionTooLong) suspended = { paths: [...suspendedPaths(await readIds(git, options.state.ids))].sort(), checks: [], code: 'description-too-long' };
    else if (code === undefined && !(error instanceof UnverifiedHead)) throw error;
    else if (code !== undefined) return { needed: false, pullRequest: null, branchMoved: false, checks: null, merged: null, paths: [], marked: [], decided: [], code };
  }
  const tracked = fetched.tracked;
  const sync = fetched.sync;
  let linear = options.state.linear;
  const result: PullRequestResult = { needed: false, pullRequest: null, branchMoved: false, checks: null, merged: null, paths: [], marked: [], decided: [] };
  if (suspended !== undefined) result.suspended = suspended;
  // The suspended lane's `checks-missing` and `merge-misplaced` are its own: `pullRequestFailure` and the summary read
  // them from `suspended`.
  if (suspended?.code !== undefined && suspended.code !== 'checks-missing' && suspended.code !== 'merge-misplaced') result.code = suspended.code;
  if (suspended?.status !== undefined) result.status = suspended.status;
  if (suspended?.rateLimited === true) result.rateLimited = true;
  if (suspended?.reason !== undefined) result.reason = suspended.reason;
  if (linear === null || suspended?.normalClosePending === true) return result;
  // Without the full asset set, the normal lane cannot tell which files belong to the suspended batch.
  if (suspended?.code === 'suspended-asset-discovery') return result;
  // A suspended merge that landed where the sync did not check it stops this run's pull request step: a person looks
  // first, and the next run checks the sync's changes again.
  if (suspended?.code === 'merge-misplaced') return result;

  const ids = await readIds(git, options.state.ids);
  const frozen = suspendedPaths(ids);
  const view = await checkedPullView(git, linear, ids, context.mapping.zones, options.identity ?? context.identity, options.security, context.pushedKey, sync ?? tracked);
  const rewriteNotes = view.notes;
  linear = view.commit;
  // Mask before merging, so frozen paths cannot conflict or restart normal checks.
  const laneLinear = frozen.size === 0 ? linear : await treeCommit(git, await takePaths(git, linear, sync ?? tracked, frozen), linear);
  const trackedTree = await git.revParse(`${tracked}^{tree}`);
  // A CI fix of Linear's earlier text that a later capture changed again is no conflict: the capture's text is wanted.
  const wanted = await cleanMergeAfterHookFixes(git, laneLinear, tracked);
  if (wanted === null) return { ...result, needed: true, code: 'conflict' };
  result.needed = wanted !== trackedTree;

  // A sync branch the tracked branch has not merged is the open pull request's head, or will be.
  const pending = sync !== null && !(await isAncestor(git, sync, tracked));
  // A folder's move changes no file, but its record must reach the tracked branch: until it does, a state ref moved
  // back to before the move may read the folder's previous place. A squash merge leaves it off, so it comes again.
  const linearMerged = await isAncestor(git, linear, tracked);
  const setAside = fetched.suspended ?? null;
  const recordMove = !result.needed && !linearMerged && (await recordsUnmergedMove(git, tracked, linear, context.mapping.zones))
    // While a suspended batch waits, the record waits too: the lane closes a normal pull request on its set-aside head.
    && (setAside === null || (await isAncestor(git, setAside, tracked)));
  if (!result.needed && !pending && !recordMove) {
    // A sync branch is made by the first sync pull request and stays. Once `linear` holds more than initial sync's
    // record and the tracked branch, a missing branch was deleted by a person: it comes back at `linear`.
    if (sync !== null || linearMerged || (await isInitialRecord(git, linear))) return result;
    const needsTrackedTree = frozen.size > 0 || (await unverifiedPaths(git, tracked, linear, context.mapping.zones)).length > 0;
    const next = needsTrackedTree ? await commitTree(git, {base: wanted, changes: new Map(), parents: [linear, tracked], message: SYNC_BRANCH_MERGE_MESSAGE, identity: options.identity ?? context.identity}) : linear;
    const unverified = await unverifiedPaths(git, tracked, next, context.mapping.zones);
    if (unverified.length > 0) return {...result, code: 'head-unverified', unverified};
    const pushed = await pushSyncBranch(context, options, null, next);
    if (pushed.ok) return { ...result, branchMoved: true };
    // A refusal that is not a lease (a rule on branch names, missing rights) leaves the branch to the run that needs it.
    return pushed.reason === 'stale' ? { ...result, code: 'state-moved' } : result;
  }

  try {
    const open = sync === null ? null : await findOpenPullRequest(github, config.syncBranch, config.trackedBranch);
    // That record can remove files from the tracked branch: a person merges its pull request, and nothing else may ride along.
    if (open !== null && pending && (await holdsInitialRecord(git, sync as Oid, tracked, await ownPushed(context, options)))) return { ...result, code: 'initial-pull-request-pending' };

    const identity = options.identity ?? context.identity;
    const noted = open === null ? null : readRefusal(open.body);
    /** A hold on a red tracked branch that this pull request's description notes. */
    const held = open === null ? null : readRedMainNote(open.body);
    // The id map is read only when a merge has documents to resolve.
    const merger = markedMerger(git, options.state.ids, identity, frozen);
    /** What this run's merges into the sync branch resolved; reported only once the branch has moved to them. */
    const resolved: Resolution = { marked: [], decided: [] };
    // A head whose earlier checks the history does not show is never kept: the sync's next push (Linear's changes, or
    // a commit that runs the checks again, below) is what lets it merge again.
    const checkedExpectation = async () => {
      const known = await expectedChecks(github, sync as Oid, options.requiredChecks ?? [], { body: open?.body, git, base: tracked, pushed: await ownPushed(context, options) });
      return known.complete ? checkExpectation(options, known.checks) : null;
    };
    const keepCheckedHead = open !== null && pending && suspended?.waiting !== true && noted === null
      && await mergedTree(git, tracked, sync as Oid) !== null
      && !(await needsTrackedMerge(git, tracked, sync as Oid, noted))
      && await checkedHeadReady(github, sync as Oid, await checkedExpectation());
    let head: Oid | null = sync;
    /** The pending branch still carries an initial snapshot that changes tracked files, which only a person merges. */
    const heldSnapshot = open === null && pending && (await holdsInitialRecord(git, sync as Oid, tracked, await ownPushed(context, options)));
    if (open === null && (!pending || heldSnapshot)) {
      // A merged branch can start again from Linear. An older initial
      // sync record left on this branch is also left out: its destructive
      // snapshot needs a person's approval. Ordinary unmerged changes stay on the branch,
      // including a person's edits and CI fixes after a pull request closes.
      // A move's record never brings that snapshot back with it.
      if (!result.needed && (heldSnapshot || !recordMove)) return result;
      head = await restart(git, sync, linear, wanted, identity, frozen.size > 0);
    } else if (!keepCheckedHead) {
      const advanced = await advance(git, merger, sync as Oid, linear, frozen.size > 0);
      if (advanced === null) return { ...result, code: 'conflict' };
      if (advanced.head !== sync) {
        const now = await mergedTree(git, tracked, sync as Oid);
        const next = await mergedTree(git, tracked, advanced.head);
        // A head that changes no file still moves when only `linear` carries the move's record.
        if (next === null || next !== now || (recordMove && !(await recordsUnmergedMove(git, tracked, sync as Oid, context.mapping.zones)))) {
          head = advanced.head;
          addResolution(resolved, advanced);
        }
      }
    }
    if (head === null) return { ...result, code: 'conflict' };

    // The hold covers the branch as it came into this run, also when Linear's changes joined it below: the new head
    // still lacks the tracked branch's fix until it is merged in.
    let hold = held !== null && held.head === sync ? held : null;
    let headTree = await mergedTree(git, tracked, head);
    // A held head takes in the tracked tip only once that tip passes (below), never for GitHub's sake.
    // Linear's text for a folder page whose README git left out (`overLeftOut`) meets git's README as a conflict on
    // this branch, so the pull request never takes it in place of git's text. Only while the branch holds Linear's
    // text as captured: once it holds the conflict, it merges as any other file.
    const overLeftOut = options.state.ids === null ? new Map<string, Guarded>() : await overLeftOutProposed(git, await readIds(git, options.state.ids), head, linear, tracked);
    if (headTree === null || (hold === null && (overLeftOut.size > 0 || await needsTrackedMerge(git, tracked, head, noted)))) {
      // Pending edits on the sync branch and a later tracked-branch edit change
      // the same lines: the tracked branch is merged into the sync branch, both
      // versions between conflict markers, so the pull request can merge. The
      // same when only rename detection merges them, or GitHub refused this
      // head as conflicting: the merge commit pairs the rename, so GitHub's
      // merge is trivial.
      const merged = await merger(head, tracked, [head, tracked], TRACKED_MERGE_MESSAGE, overLeftOut);
      // A conflicting file that cannot hold markers (it is no document) waits for a person.
      if (merged === null) return { ...result, code: 'conflict' };
      head = merged.head;
      addResolution(resolved, merged);
      headTree = await git.revParse(`${head}^{tree}`);
    }
    // A held branch: once the tracked branch's tip no longer fails those checks (a fix, or a person's rerun there),
    // the sync branch merges it, so the checks run again on a head that holds that tip.
    if (hold !== null && !(await isAncestor(git, tracked, head))) {
      const verdict = await readMainVerdict(github, tracked, hold.checks);
      // Only a tip that ran those checks and passed them: one whose CI has not registered them yet proves nothing.
      if (verdict.state === 'clear' && verdict.passed) {
        // The same READMEs as above, which the hold kept from that merge.
        const merged = await merger(head, tracked, [head, tracked], TRACKED_MERGE_MESSAGE, overLeftOut);
        if (merged === null) return { ...result, code: 'conflict' };
        head = merged.head;
        addResolution(resolved, merged);
        headTree = await git.revParse(`${head}^{tree}`);
        hold = null;
      }
    }
    if (open === null && !result.needed && !recordMove && headTree === trackedTree) return result;
    // A head whose earlier checks the branch's history does not show, or one someone else pushed whose expected checks
    // never started, gets a commit of the sync's own on top, with the same files (see `checksAgain`). Its push starts
    // the repository's whole CI and is recorded, so the pull request can merge without waiting for a Linear change.
    /** The checks the head below still waited for, which the sync's commit on it must pass too. */
    let carried: ExpectedCheck[] = [];
    if (head === sync && sync !== null && pending && options.state.ids !== null) {
      const again = await checksAgain(github, sync, options.requiredChecks ?? [], { body: open?.body, git, base: tracked, pushed: await ownPushed(context, options) },
        { ...options, againMessage: CHECKS_AGAIN_MESSAGE, verified: async () => (await unverifiedPaths(git, tracked, sync, context.mapping.zones)).length === 0 });
      if (again !== null) {
        carried = again.carried;
        const message = again.from === undefined ? CHECKS_AGAIN_MESSAGE : `${CHECKS_AGAIN_MESSAGE}\n\n${checksAgainTrailer(again.from)}`;
        // The head's own files: the tracked branch's changes join only through a merge that records them.
        head = await commitTree(git, { base: await git.revParse(`${sync}^{tree}`), changes: new Map(), parents: [sync], message, identity, skipIfUnchanged: false });
      }
    }

    let pushUnverified = await unverifiedPaths(git, tracked, head, context.mapping.zones);
    // An older Linear snapshot may lack files added on the tracked branch.
    // Carry that branch's files forward when the proposed merge is in scope.
    if (head !== sync && hold === null && pushUnverified.length > 0 && headTree !== null
      && (await unverifiedPaths(git, tracked, headTree, context.mapping.zones)).length === 0) {
      head = await commitTree(git, {base: headTree, changes: new Map(), parents: [head, tracked], message: TRACKED_MERGE_MESSAGE, identity});
      pushUnverified = [];
    }
    if (head !== sync && pushUnverified.length > 0) {
      if (sync !== null) {
        // A description that cannot hold the note is not sent: the head waits for a person either way.
        const body = fitting(() => withUnverifiedNote(open?.body ?? '', pushUnverified));
        if (body !== undefined) {
          const {pullRequest, opened} = await ensurePullRequest(github, {head: config.syncBranch, base: config.trackedBranch, title: SYNC_PULL_REQUEST_TITLE, body});
          result.pullRequest = {number: pullRequest.number, url: pullRequest.url, opened};
        }
      }
      return {...result, code: 'head-unverified', unverified: pushUnverified};
    }
    if (head !== sync) {
      const pushed = await pushSyncBranch(context, options, sync, head);
      // A lost lease is another run's move; any other refusal (a rule, a hook) repeats until a person acts.
      if (!pushed.ok) return pushed.reason === 'stale' ? { ...result, code: 'state-moved' } : { ...result, code: 'push-rejected', reason: oneLine(pushed.refs.map((ref) => ref.message).join('; ')) };
      result.branchMoved = true;
      result.marked = [...new Set(resolved.marked)].sort();
      result.decided = [...new Set(resolved.decided)].sort();
    }
    result.paths = (await git.text(['diff', '--name-only', '--no-renames', trackedTree, headTree])).split('\n').filter(Boolean);

    // An earlier refusal stays noted while it still applies: the same head on the same tracked branch.
    const earlier = noted !== null && noted.head === head && noted.base === tracked ? noted : null;
    // The deadline runs from the push of this head, noted in the description; a new head starts it now.
    const since = headSince(open?.body, head, new Date());
    // Checks that ran on the pull request's earlier heads must pass on this one too; the description notes them.
    // A head this run pushed expects what the head it was pushed on registered (see `expectedChecks`).
    const expected = await expectedChecks(github, head, options.requiredChecks ?? [], result.branchMoved ? { pushedFrom: sync === null ? [] : [sync], carried } : { body: open?.body, git, base: tracked, pushed: await ownPushed(context, options) });
    const stillHeld = hold === null ? null : { ...hold, head };
    // Whoever added commits to the sync branch, the sync merges only changes to synchronized documents and their assets.
    const unverified = await unverifiedPaths(git, trackedTree, headTree, context.mapping.zones);
    const { pullRequest, opened } = await ensurePullRequest(github, {
      head: config.syncBranch,
      base: config.trackedBranch,
      title: SYNC_PULL_REQUEST_TITLE,
      body: pullRequestBody(result.paths, earlier, { head, since, held: stillHeld, checks: expected.observed, unverified, rewriteNotes, recordMove }),
    });
    result.pullRequest = { number: pullRequest.number, url: pullRequest.url, opened };
    if (unverified.length > 0) return { ...result, code: 'head-unverified', unverified };
    const fresh = result.branchMoved || opened || suspended?.released !== undefined;
    const grace = options.mergeGraceSeconds ?? DEFAULT_MERGE_GRACE_SECONDS;
    if (fresh && grace === 0) return result;
    const expectation = checkExpectation(options, expected.checks);
    result.checks = fresh ? await waitForChecks(github, head, grace, expectation) : await readChecks(github, head, expectation);
    const expired = pastDeadline(since, options.checkDeadlineMinutes ?? DEFAULT_CHECK_DEADLINE_MINUTES, new Date());
    // A check still pending, queued or never started at the deadline counts as failed.
    const timedOut = result.checks.state === 'pending' && expired ? result.checks.pending : [];
    if (result.checks.state === 'failed' || timedOut.length > 0) {
      const failures = result.checks.state === 'failed' ? result.checks.failures ?? result.checks.failed.map((name) => ({ name })) : [];
      // The same check failing on the tracked branch's tip is not this batch's fault: the pull request is held.
      const verdict = await readMainVerdict(github, tracked, [...failures.map(({ name }) => name), ...timedOut]);
      if (verdict.state === 'red') {
        result.redMain = verdict.checks;
        const hold: RedMainHold = { head, main: tracked, checks: verdict.checks.map(({ name }) => name) };
        // A hold note that no longer fits is not written, as one GitHub refused.
        const body = fitting(() => pullRequestBody(result.paths, earlier, { head, since, held: hold, checks: expected.observed, rewriteNotes, recordMove }));
        try {
          if (body !== undefined && body !== pullRequest.body) await updatePullRequest(github, pullRequest.number, { title: SYNC_PULL_REQUEST_TITLE, body });
        } catch (error) {
          // The hold is what this run reports; an unrecorded note is written again by the next run.
          if (!(error instanceof PullRequestError)) throw error;
        }
        return result;
      }
      // While such a check still runs there, the decision waits, up to the deadline; a held head waits for it.
      if (verdict.state === 'pending' && (!expired || stillHeld !== null)) {
        result.mainPending = verdict.checks;
        return result;
      }
      // A held head waits for a tip that has not run those checks yet (its CI has not registered them): no result there
      // proves the documents are to blame.
      if (verdict.state === 'clear' && !verdict.passed && stillHeld !== null) {
        result.mainPending = stillHeld.checks;
        return result;
      }
      const lane = result.suspended;
      result.suspended = await suspendBatch(context, options, head, pullRequest.number, failures, timedOut);
      if (lane !== undefined) {
        // The suspended head's own failure still describes the documents suspended before this batch; the report names
        // both heads' checks.
        const joined = result.suspended;
        if (lane.failure !== undefined) joined.failure = lane.failure;
        if (lane.redMain !== undefined) joined.redMain = lane.redMain;
        if (lane.mainPending !== undefined) joined.mainPending = lane.mainPending;
        joined.checks = [...new Set([...lane.checks, ...joined.checks])].sort();
        const late = [...new Set([...(lane.timedOut ?? []), ...(joined.timedOut ?? [])])].sort();
        if (late.length > 0) joined.timedOut = late;
      }
      result.pullRequest = null;
      result.branchMoved = true;
      return result;
    }
    if (result.checks.state === 'pending') {
      // Only expected checks that never registered are left: nothing ran to blame the documents, a person must make them run.
      if (expired && checksMissing(result.checks, expectation)) return { ...result, code: 'checks-missing' };
      return result;
    }
    // The suspended lane goes first: while its head's checks run, a normal merge would move the tracked branch under it.
    if (suspended?.waiting === true) {
      result.waitsForSuspended = true;
      return result;
    }
    // Earlier checks the branch's history does not show within the bound may not have run: wait for the sync's next push.
    if (!expected.complete) return result;
    // Read again right before the merge: a pull request retargeted since the check, or a tracked branch that moved,
    // is checked again by a later run.
    if (!(await destinationHolds(git, config, github, pullRequest.number, tracked))) return { ...result, code: 'state-moved' };
    const merge = await mergePullRequest(github, pullRequest.number, head);
    if (!merge.merged) {
      const refusal: MergeRefusal = { head, base: tracked, status: merge.status, reason: merge.reason };
      const refused = { ...result, status: merge.status, reason: merge.reason };
      // GitHub still runs an earlier merge of this pull request, one it answered with a server error: no refusal of
      // this head. It is not noted, so a later run that meets it again does not take it for a repeated refusal.
      if (mergeInProgress(merge)) return { ...refused, code: 'merge-refused' };
      if (earlier !== null && earlier.status === refusal.status && earlier.reason === refusal.reason) return { ...refused, code: 'merge-blocked' };
      // A refusal note that no longer fits is not written, as one GitHub refused.
      const body = fitting(() => pullRequestBody(result.paths, refusal, { head, since, held: stillHeld, checks: expected.observed, rewriteNotes, recordMove }));
      try {
        if (body !== undefined) await updatePullRequest(github, pullRequest.number, { title: SYNC_PULL_REQUEST_TITLE, body });
      } catch (error) {
        // The refusal is what this run reports; an unrecorded note only means a later run notes it again.
        if (!(error instanceof PullRequestError)) throw error;
      }
      return { ...refused, code: 'merge-refused' };
    }
    // A change between that read and the merge is found here; the merge cannot be taken back, so a person is told.
    const misplaced = await verifyMerge(git, config, github, pullRequest.number, tracked, merge.sha);
    if (misplaced !== null) return { ...result, code: 'merge-misplaced', misplaced };
    // A merge an earlier run asked for may have merged an older head: a later run takes in what it left.
    if (merge.late === true && !(await mergedHead(git, merge.sha, head))) return { ...result, code: 'state-moved' };
    result.merged = merge.sha;
    result.pullRequest = null;
    // The rest of the run takes in the tracked branch at this merge, as the suspended lane does at its own: Linear's
    // state then holds the merged head, and the next sync branch shares one merge base with the tracked branch.
    context.fetched.tracked = merge.sha;
    return result;
  } catch (error) {
    if (error instanceof UnverifiedHead) return { ...result, code: 'head-unverified', unverified: error.paths, ...(result.suspended === undefined ? {} : {suspended: {...result.suspended, code: 'head-unverified', unverified: error.paths}}) };
    if (error instanceof LaneMoved) return { ...result, code: 'state-moved' };
    // A failed batch cannot join a lane whose bases the sync does not know: the normal pull request keeps it.
    if (error instanceof LaneBasesUnknown) return { ...result, code: 'suspended-bases-unknown' };
    if (error instanceof LaneEpisodesUnverified) return { ...result, code: 'suspended-episode-unverified', suspended: { ...(result.suspended ?? { paths: [], checks: [] }), code: 'suspended-episode-unverified', episodes: error.paths } };
    if (error instanceof LaneConflict) return { ...result, code: 'conflict' };
    if (error instanceof DescriptionTooLong) return { ...result, code: 'description-too-long' };
    if (error instanceof PullRequestError) return { ...result, code: 'github-failed', ...(error.status === undefined ? {} : { status: error.status }), ...(error.rateLimited ? { rateLimited: true as const } : {}) };
    throw error;
  }
}

/**
 * Give a head that passed between runs a chance to merge before fresh captures
 * replace it. Captures are already durable on `linear`; the next batch takes
 * them in. An empty check list does not establish completed CI here.
 * Tracked-branch reconciliation and the final exact-head check still run.
 */
async function checkedHeadReady(github: GitHubRepository, head: Oid, expectation: CheckExpectation | null): Promise<boolean> {
  if (expectation === null) return false;
  const checks = await readChecks(github, head, expectation);
  return checks.hasChecks && checks.state === 'passed';
}

/** Whether `commit` is an initial sync's record, in either direction. */
async function isInitialRecord(git: Git, commit: Oid): Promise<boolean> {
  const [subject] = (await showCommit(git, '%s', commit)).split('\n');
  return INITIAL_RECORD_SUBJECTS.has(subject ?? '');
}

/**
 * Whether pending history still carries an initial snapshot that changes
 * tracked files. Review commits do not approve it. A record is left behind
 * only below a merge the sync itself made into this branch: `restart` gave
 * that merge a tree without the snapshot. The sync's signed record of its own
 * last head (`own`) proves which merges it made; a commit with the same
 * subject that someone else pushed proves nothing, so the search goes on
 * through it and through every parent.
 */
async function holdsInitialRecord(git: Git, sync: Oid, tracked: Oid, own: Oid | undefined): Promise<boolean> {
  let chosen: Oid | undefined;
  // A head the clone no longer has (the branch was rewritten since) proves nothing either.
  if (own !== undefined && await git.objectInfo(`${own}^{commit}`) !== null) {
    const made = new Set((await git.text(['rev-list', own, '--not', tracked])).split('\n'));
    const commits = (await git.text(['log', '--first-parent', '--format=%H %s', `${tracked}..${sync}`])).split('\n');
    for (const line of commits) {
      const separator = line.indexOf(' ');
      const commit = line.slice(0, separator);
      if (line.slice(separator + 1) === SYNC_BRANCH_MERGE_MESSAGE && made.has(commit)) {
        chosen = commit;
        break;
      }
    }
  }
  for (const record of await unmergedInitialRecords(git, sync, tracked, chosen === undefined ? [] : [chosen])) {
    if (await initialRecordChangesParent(git, record)) return true;
  }
  return false;
}

/** The tree of `into` with `from` merged in; null on a conflict. */
async function mergedTree(git: Git, into: Oid, from: Oid): Promise<string | null> {
  const merged = await git.run(['merge-tree', '--write-tree', '--no-messages', into, from], { okCodes: [0, 1] });
  if (merged.code !== 0) return null;
  return merged.stdout.toString('utf8').split('\n')[0] as string;
}

/**
 * A README `overLeftOutProposed` guards: its path on the tracked branch, and the side whose file moves to the other's
 * path when one side renamed its folder (`linear`: the sync branch's file to the tracked path, git renamed the folder;
 * `git`: the tracked branch's file to the sync branch's path, Linear renamed the folder page). Null when the paths are
 * the same, or both sides renamed it: then both paths merge as added on both sides and neither text is lost.
 */
interface Guarded {
  tracked: string;
  move: 'linear' | 'git' | null;
}

/**
 * The READMEs capture took a folder page's Linear text into over git's left-out one (`overLeftOut`) that `head`
 * proposes as captured (`linear`'s text, also as the hooks formatted it since: no person's resolution) in place of
 * the tracked branch's, by their path on `head`, with their path on the tracked branch: where either side renamed the
 * folder since their merge base, the path it renamed the README from or to.
 */
async function overLeftOutProposed(git: Git, ids: IdMap, head: Oid, linear: Oid, tracked: Oid): Promise<Map<string, Guarded>> {
  const proposed = new Map<string, Guarded>();
  let renames: Promise<{ git: Map<string, string>; linear: Map<string, string> }> | undefined;
  const renamed = () => (renames ??= mergeBaseOf(git, head, tracked).then(async (base) => {
    const [ofGit, ofLinear] = await Promise.all([renamesSince(git, base, tracked), renamesSince(git, base, head)]);
    return { git: ofGit, linear: new Map([...ofLinear].map(([from, to]) => [to, from])) };
  }));
  const inTracked = async (path: string) => (await git.objectInfo(`${tracked}:${path}`))?.oid;
  for (const [path, entry] of ids) {
    if (entry.overLeftOut !== true || entry.suspended !== undefined) continue;
    const [atHead, captured] = await Promise.all([head, linear].map(async (commit) => (await git.objectInfo(`${commit}:${path}`))?.oid));
    if (atHead === undefined || captured === undefined || (atHead !== captured && !(await onlyHookFixes(git, linear, head, path)))) continue;
    let guarded: Guarded | undefined = (await inTracked(path)) === undefined ? undefined : { tracked: path, move: null };
    if (guarded === undefined) {
      const { git: ofGit, linear: ofLinear } = await renamed();
      const from = ofLinear.get(path);
      const to = ofGit.get(path) ?? (from === undefined ? undefined : ofGit.get(from));
      if (ofGit.has(path)) guarded = { tracked: to as string, move: 'linear' };
      else if (from !== undefined && (await inTracked(from)) !== undefined) guarded = { tracked: from, move: 'git' };
      else if (to !== undefined) guarded = { tracked: to, move: null };
    }
    const inGit = guarded === undefined ? undefined : await inTracked(guarded.tracked);
    if (guarded !== undefined && inGit !== undefined && atHead !== inGit) proposed.set(path, guarded);
  }
  return proposed;
}

/**
 * The files `side` renamed since `base`, from their path at `base` to their path on `side`: the renames one
 * comparison of `base` with `side` finds (also a move made as an add and a later removal), and each commit's renames,
 * chained, so a file edited in one commit and moved in another (a capture of a Linear edit, then of the page's
 * rename) is found though its text at `base` and on `side` differ too much for that comparison to pair them.
 */
async function renamesSince(git: Git, base: Oid, side: Oid): Promise<Map<string, string>> {
  const fields = (await git.text(['log', '--reverse', '--no-merges', '-M', '--diff-filter=R', '--name-status', '-z', '--format=', `${base}..${side}`])).split('\0');
  /** By current path, the path at `base`. */
  const origin = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 1) {
    if (!/^R\d*$/.test(fields[index]?.trim() ?? '')) continue;
    const [from, to] = [fields[index + 1] as string, fields[index + 2] as string];
    const start = origin.get(from) ?? from;
    origin.delete(from);
    origin.set(to, start);
    index += 2;
  }
  const renames = new Map([...origin].filter(([to, from]) => to !== from).map(([to, from]) => [from, to]));
  const whole = (await git.text(['diff', '--name-status', '-z', '-M', '--diff-filter=R', base, side])).split('\0');
  for (let index = 0; index + 2 < whole.length; index += 3) {
    const [from, to] = [whole[index + 1] as string, whole[index + 2] as string];
    if (!renames.has(from) && !origin.has(to)) renames.set(from, to);
  }
  return renames;
}

/**
 * Whether a head that git merges cleanly into the tracked branch still needs
 * the tracked branch merged into it first. GitHub's merge does not pair a
 * rename on one side with an edit of the old path on the other, so it
 * refuses such a head as conflicting. A head GitHub already refused as
 * conflicting gets the merge too, also after the tracked branch moved, so a
 * conflict GitHub sees and git does not never becomes a setup error. A head
 * that holds the tracked branch's tip merges trivially.
 */
async function needsTrackedMerge(git: Git, tracked: Oid, head: Oid, noted: MergeRefusal | null): Promise<boolean> {
  if (await isAncestor(git, tracked, head)) return false;
  if (noted !== null && noted.head === head && CONFLICT_REFUSAL.test(noted.reason)) return true;
  // More than one merge base (a criss-cross: the tracked branch merged an older head after the branch took in an
  // older tracked commit) is a conflict for GitHub, though git merges it, and GitHub runs no pull request checks on it.
  if ((await git.text(['merge-base', '--all', tracked, head])).split('\n').filter(Boolean).length > 1) return true;
  // `merge.renames` rather than `-X no-renames`, which merge-tree does not take in every supported Git release.
  const plain = await git.run(['-c', 'merge.renames=false', 'merge-tree', '--write-tree', '--no-messages', tracked, head], { okCodes: [0, 1] });
  return plain.code !== 0;
}


/**
 * The last head the sync's state records it pushed on the sync branch, once the record's signature proves the sync
 * wrote it; none for a record someone else wrote (the state's refs are open to anyone who may push) or one written
 * before records were signed. Without it a head's earlier checks are unknown, and the sync pushes a commit of its own.
 */
async function ownPushed(context: RunContext, options: PullRequestOptions): Promise<Oid | undefined> {
  return context.pushedKey.verified(branchRef(options.config.syncBranch), await readSyncPushed(context.git, options.state.ids));
}

/**
 * Pushes `next` to the sync branch together with the id state that records it as the sync's own head, both or neither:
 * the checks expected of a later head are read down to it (see `expectedChecks`), and a commit someone else pushed
 * never takes its place.
 */
async function pushSyncBranch(context: RunContext, options: PullRequestOptions, expected: Oid | null, next: Oid): Promise<PushResult> {
  const { git } = context;
  await checkPushScope(git, context.fetched.tracked, next, context.mapping.zones);
  const ids = options.state.ids;
  const updates: RefUpdate[] = [{ ref: branchRef(options.config.syncBranch), expected, next }];
  let idsTip: Oid | null = null;
  if (ids !== null) {
    const entries = await readIds(git, ids);
    // A release the sync cannot vouch for is not written back with the record of this head.
    await dropUnverifiedReleases(git, entries, context.pushedKey, context.fetched.tracked);
    idsTip = await commitLaneIds(context, ids, entries, 'Sync: record the sync branch head', options.identity, context.pushedKey.record(branchRef(options.config.syncBranch), next));
  }
  if (idsTip !== null) updates.push({ ref: stateRef(options.config, 'ids'), expected: ids, next: idsTip });
  const pushed = await pushAtomic(git, options.config, updates);
  if (pushed.ok && idsTip !== null) options.state.ids = idsTip;
  return pushed;
}

/**
 * Restart a merged branch or an abandoned initial snapshot: `linear` when the
 * branch is new or `linear` descends from it; otherwise a merge commit of the
 * branch and `linear` whose tree is `wanted`, the tracked branch with
 * `linear` merged in, so nothing else the branch held is carried on.
 */
async function restart(git: Git, sync: Oid | null, linear: Oid, wanted: string, identity: CommitIdentity, masked = false): Promise<Oid> {
  if (masked) return commitTree(git, {base: wanted, changes: new Map(), parents: sync === null ? [linear] : [sync, linear], message: SYNC_BRANCH_MERGE_MESSAGE, identity});
  if (sync === null || (await isAncestor(git, sync, linear))) return linear;
  return commitMerge(git, wanted, [sync, linear], SYNC_BRANCH_MERGE_MESSAGE, identity);
}

/** Documents a merge into the sync branch resolved: with conflict markers, or by the structural rules (a delete or rename against an edit). */
interface Resolution {
  marked: string[];
  decided: string[];
}

/** A new head and what its merge resolved. */
interface Advanced extends Resolution {
  head: Oid;
}

function addResolution(into: Resolution, from: Resolution): void {
  into.marked.push(...from.marked);
  into.decided.push(...from.decided);
}

/**
 * A merge commit of `parents` whose tree merges `gitSide` into `linearSide`
 * as step 3 does: documents both change on the same lines hold both texts
 * between the conflict marker paragraphs, so neither version is lost and
 * the pull request carries the conflict to the tracked branch like any
 * text; deletes and renames against edits follow the structural rules.
 * Only the sync branch gets this commit; Linear's state ref keeps only what
 * Linear returned. Null when a conflicting file is no mapped document,
 * which cannot hold markers.
 */
type Merger = (linearSide: Oid, gitSide: Oid, parents: [Oid, Oid], message: string, absentBase?: ReadonlyMap<string, Guarded>) => Promise<Advanced | null>;

function markedMerger(git: Git, idsCommit: Oid | null, identity: CommitIdentity, frozen: ReadonlySet<string>): Merger {
  let lookup: Promise<{ ids: IdMap; knownId: (path: string) => Promise<string | undefined> }> | undefined;
  const idsOnce = () => (lookup ??= readIds(git, idsCommit).then((ids) => ({ ids, knownId: knownIdLookup(git, idsCommit, ids) })));
  return async (linearSide, gitSide, parents, message, absentBase = new Map()) => {
    if (frozen.size > 0) linearSide = await treeCommit(git, await takePaths(git, linearSide, gitSide, frozen), linearSide);
    // A README of `absentBase` whose folder one side renamed meets the other side's at one path: the other side's file
    // moves there too, unless that side holds something there already (a person's file, a folder, a file in place of
    // a folder above it). Then it stays where it is: both paths merge as added on both sides, so what is there meets
    // the moved README as a conflict, and the other text keeps its path for a person to place. Nothing is replaced.
    const relocated = async (side: Oid, moves: Array<[string, string]>): Promise<Oid> => {
      if (moves.length === 0) return side;
      const entries = new Map((await listTree(git, side)).map((entry) => [entry.path, entry]));
      const occupied = (to: string) => entries.has(to) || [...entries.keys()].some((path) => path.startsWith(`${to}/`))
        || to.split('/').slice(0, -1).some((_, index, parts) => entries.has(parts.slice(0, index + 1).join('/')));
      const placed = new Map(moves.filter(([, to]) => !occupied(to)).flatMap(([from, to]) => [[from, null], [to, entries.get(from) ?? null]] as const));
      return placed.size === 0 ? side : treeCommit(git, await placeEntries(git, side, placed), side);
    };
    const guarded = [...absentBase];
    linearSide = await relocated(linearSide, guarded.flatMap(([path, { tracked, move }]) => (move === 'linear' ? [[path, tracked] as [string, string]] : [])));
    gitSide = await relocated(gitSide, guarded.flatMap(([path, { tracked, move }]) => (move === 'git' ? [[tracked, path] as [string, string]] : [])));
    const absent = new Set(guarded.flatMap(([path, { tracked }]) => [path, tracked]));
    const clean = absent.size > 0 ? null : await mergedTree(git, linearSide, gitSide);
    if (clean !== null) return { head: await commitMerge(git, clean, parents, message, identity), marked: [], decided: [] };
    const { ids, knownId } = await idsOnce();
    const { resolved } = await mergeWithMarkers(git, linearSide, gitSide, ids, knownId, undefined, false, absent);
    if (resolved.unresolved.length > 0) return null;
    return { head: await commitMerge(git, resolved.tree, parents, message, identity), marked: resolved.marked, decided: resolved.decided.map((entry) => entry.path) };
  };
}

/**
 * The pending branch moved forward to hold `linear`: `linear` itself, the
 * branch as it is, or a merge of both. Edits on the branch that change the
 * same lines as `linear` are kept as the git version between conflict
 * markers, `linear`'s text as the Linear version. Null when a conflicting
 * file cannot hold markers.
 */
async function advance(git: Git, merge: Merger, sync: Oid, linear: Oid, masked = false): Promise<Advanced | null> {
  if (masked) return merge(linear, sync, [sync, linear], SYNC_BRANCH_MERGE_MESSAGE);
  if (await isAncestor(git, sync, linear)) return { head: linear, marked: [], decided: [] };
  if (await isAncestor(git, linear, sync)) return { head: sync, marked: [], decided: [] };
  return merge(linear, sync, [sync, linear], SYNC_BRANCH_MERGE_MESSAGE);
}

function commitMerge(git: Git, tree: string, parents: [Oid, Oid], message: string, identity: CommitIdentity): Promise<Oid> {
  return git.text(['commit-tree', '--no-gpg-sign', tree, '-p', parents[0], '-p', parents[1], '-m', message], {
    env: { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email },
  });
}

/** Names, counts and GitHub's reason for a refused merge, and the notes on its head; never document content. */
export function pullRequestBody(paths: readonly string[], refusal: MergeRefusal | null, notes: { head: Oid; since: Date; held: RedMainHold | null; checks: readonly ExpectedCheck[]; unverified?: readonly string[]; rewriteNotes?: readonly string[]; recordMove?: boolean }): string {
  const intro = [
    'Changes made in Linear, on their way to this branch.',
    '',
    'The sync merges this pull request with a merge commit once every check on its head has finished and passed, and adds later Linear changes while checks run. A head with passing checks gets a merge attempt before fresh captures join the next batch.',
    '',
    `Files changed: ${paths.length}.`,
  ];
  if (paths.length === 0 && notes.recordMove === true) intro.push('', 'It records that the sync took in a folder moved to another Linear place, so later syncs read only the new place.');
  const tail: string[] = [];
  if (refusal !== null) {
    tail.push(
      '',
      `GitHub refused to merge head \`${refusal.head.slice(0, 12)}\` (${refusalText(refusal)}). If it refuses this head again for the same reason, the sync reports a setup error.`,
      `<!-- merge refused: head=${refusal.head} base=${refusal.base} status=${refusal.status} reason=${encodeURIComponent(refusal.reason)} -->`,
    );
  }
  if (notes.unverified !== undefined && notes.unverified.length > 0) tail.push('', unverifiedNote(notes.unverified));
  if (notes.held !== null) {
    tail.push('', `Waiting: ${codeNames(notes.held.checks)} also failed on the tracked branch's tip, so this change is not to blame. The sync merges the tracked branch in once it passes there.`, redMainNote(notes.held));
  }
  tail.push('', headNote(notes.head, notes.since, notes.checks));
  // The file list and the image notes fit GitHub's limit around the hidden notes the sync reads back.
  return fittedDescription(`${intro.join('\n')}${paths.length > 0 ? '\n\n' : ''}`, paths, notes.rewriteNotes ?? [], `${tail.join('\n')}\n`);
}

/** The hidden note a refused merge leaves; the reason is URI-encoded, so it cannot end the comment. */
const REFUSAL_NOTE = /^<!-- merge refused: head=([0-9a-f]+) base=([0-9a-f]+) status=(\d+) reason=([^\s]*) -->\r?$/m;

/** The refusal noted in a pull request's description, or null. */
function readRefusal(body: string): MergeRefusal | null {
  const note = REFUSAL_NOTE.exec(body);
  if (note === null) return null;
  let reason: string;
  try {
    reason = decodeURIComponent(note[4] as string);
  } catch {
    return null;
  }
  return { head: note[1] as Oid, base: note[2] as Oid, status: Number(note[3]), reason };
}

/** The branch that took a misplaced merge, as code, and its merge commit; someone else named the branch. */
function misplacedText(misplaced: MisplacedMerge): string {
  const branch = misplaced.branch === null ? 'a branch GitHub did not name' : codePath(misplaced.branch);
  return `${branch} at \`${misplaced.commit.slice(0, 12)}\``;
}

function misplacedSummary(what: string, link: string, misplaced: MisplacedMerge | undefined): string {
  const where = misplaced === undefined ? 'another branch' : misplacedText(misplaced);
  return `GitHub merged ${what}${link} into ${where}, not onto the tracked branch commit the sync had checked: its base or the tracked branch changed between the sync's last look and the merge.`;
}

const MISPLACED_ADVICE = "A merge cannot be taken back by the sync. Check what reached that branch and revert it if it should not be there; keep the GitHub App's bypass to the tracked branch's ruleset, in its \"For pull requests only\" mode. The next run checks the sync's changes again.";

/**
 * `HTTP 405: reason`, or the status alone when GitHub gave no reason. The
 * reason is quoted as code, so Markdown, HTML and mentions in it do not render.
 */
function refusalText(refusal: { status?: number | undefined; reason?: string | undefined }): string {
  const reason = refusal.reason?.replace(/[`\r\n\u2028\u2029]/g, ' ');
  return `HTTP ${refusal.status ?? 0}${reason ? `: \`${reason}\`` : ''}`;
}

/** Why the suspended marks stopped: the code, then the write, its document and Linear's answer when one failed. */
function holdFailureText(code: string, failure: HoldWriteFailure | undefined): string {
  if (failure === undefined) return `\`${code}\``;
  // Linear's code and the path go in code spans; a backtick in them cannot close one.
  const span = (text: string) => `\`${text.replace(/[`\r\n\u2028\u2029]/g, "'")}\``;
  const where = failure.path === undefined ? '' : ` on ${span(failure.path)}`;
  // Linear's message can repeat a title: as code, a mention, an issue reference or a link in it stays text.
  const said = failure.message === undefined ? '' : `: ${span(singleLine(failure.message, LINEAR_MESSAGE_LENGTH))}`;
  return `${span(code)}, ${span(failure.operation)}${where}, ${span(failure.error)}${said}`;
}

/** The job summary's section for step 2: names, numbers and states, no content. */
export function renderPullRequest(result: PullRequestResult): string[] {
  const lines = ['### Linear to the tracked branch', ''];
  if (result.suspended !== undefined) {
    const hold = result.suspended;
    const link = hold.pullRequest === undefined ? '' : ` [#${hold.pullRequest.number}](${hold.pullRequest.url})`;
    lines.push(hold.released ? 'Released the suspended batch.' : `Suspended changes${link}: ${hold.paths.map(codePath).join(', ')}.`, '');
    if (hold.code === 'head-unverified') lines.push(`The suspended pull request also changes files that are not synchronized documents or their assets: ${unverifiedList(hold.unverified ?? [])}. The sync does not merge it; a person reviews and merges it, or removes those changes from its branch.`, '');
    if (hold.code === 'merge-refused' || hold.code === 'merge-blocked') lines.push(`GitHub refused the suspended merge (${refusalText(hold)}).`, '');
    if (hold.code === 'merge-misplaced') lines.push(`Setup error: ${misplacedSummary('the suspended pull request', link, hold.misplaced)} Its documents stay suspended.`, MISPLACED_ADVICE, '');
    if (hold.code === 'checks-missing') lines.push(`Setup error: the suspended pull request has waited past the check deadline for checks that never started on its head (${missingText(hold.missing ?? [])}).`, CHECKS_MISSING_ADVICE, '');
    if (hold.code === 'suspended-asset-discovery') lines.push(`The batch stays suspended (${hold.code}). ${hold.reason ?? ''}`, '');
    if (hold.code === 'suspended-bases-unknown') lines.push(`Setup error: ${BASES_UNKNOWN_ADVICE}`, '');
    if (hold.code === 'description-too-long') lines.push(`Setup error: the suspended pull request's description cannot name every check its head must pass. ${DESCRIPTION_TOO_LONG_ADVICE}`, '');
    if (hold.code === 'suspended-episode-unverified') lines.push(`Setup error: ${unverifiedList(hold.episodes ?? [])}. ${EPISODE_UNVERIFIED_ADVICE}`, '');
    if (hold.normalClosePending === true) lines.push('The normal pull request is waiting for GitHub to show its empty head before closing; a later run retries. New normal batches and suspended release wait for that close.', '');
    if (hold.code === 'github-failed' && hold.normalClosePending !== true) lines.push('A GitHub request for the suspended lane failed; the normal lane still runs.', '');
    if (hold.conflicts !== undefined) lines.push(`Suspended files waiting for a manual merge: ${hold.conflicts.map(codePath).join(', ')}.`, '');
    if (hold.checks.length > 0) lines.push(`Failed checks: ${codeNames(hold.checks)}.`, '');
    if (hold.timedOut !== undefined && hold.timedOut.length > 0) lines.push(`Checks that did not finish in time: ${codeNames(hold.timedOut)}.`, '');
    if (hold.redMain !== undefined) lines.push(`The suspended documents' comments in Linear stay as they are: ${checkRuns(hold.redMain)} also failed on the tracked branch's tip.`, '');
    if (hold.mainPending !== undefined) lines.push(`The suspended documents' comments in Linear wait: ${codeNames(hold.mainPending)} failed on the suspended pull request and still runs on the tracked branch's tip.`, '');
  }
  const marks = result.holdMarks;
  if (marks !== undefined) {
    const counts = [[marks.set.length, 'marked'], [marks.updated.length, 'comments updated'], [marks.cleared.length, 'cleared']].filter(([count]) => (count as number) > 0).map(([count, what]) => `${count} ${what}`);
    if (counts.length > 0) lines.push(`Suspended documents in Linear: ${counts.join(', ')}.`, '');
    if (marks.deferred > 0) lines.push(`${marks.deferred} more suspended documents get their mark or comment in a later run (at most ${HOLD_MARK_LIMIT} per run).`, '');
    if (marks.changed !== undefined) lines.push(`Suspended documents changed in Linear during this run, whose mark or comment waits for the next run: ${marks.changed.map(codePath).join(', ')}.`, '');
    if (marks.removed.length > 0) lines.push(`Suspended documents in Linear's trash, archived or outside the configured places, without a mark: ${marks.removed.map(codePath).join(', ')}.`, '');
    if (marks.unresolved !== undefined) lines.push(`Linear refused to resolve the suspension comment of released documents: ${marks.unresolved.map(({ path, error }) => `${codePath(path)} (${codeNames([error])})`).join(', ')}. The comment stays as it is, and no later run tries again.`, '');
    if (marks.unreadAnnotations !== undefined) lines.push(`GitHub did not give the annotations of ${codeNames(marks.unreadAnnotations)}; the comments name those checks without them.`, '');
    if (marks.code !== undefined) lines.push(`The suspended marks did not finish (${holdFailureText(marks.code, marks.failure)}); a later run goes on.`, '');
  }
  const pr = result.pullRequest;
  const link = pr === null ? '' : `[#${pr.number}](${pr.url})`;
  const names = (list: readonly string[] | undefined) => codeNames(list ?? []);
  if (result.redMain !== undefined) {
    lines.push(`The sync pull request ${link} is held: ${checkRuns(result.redMain)} also failed on the tracked branch's tip, so the change is not to blame. Nothing is suspended and nothing is written to Linear about it; once the check passes on the tracked branch, the sync merges it into the sync branch and the checks run again.`);
  } else if (result.mainPending !== undefined) {
    lines.push(`${codeNames(result.mainPending)} failed on the sync pull request ${link} and still runs on the tracked branch's tip; the sync waits for that result before it suspends anything.`);
  } else if (result.waitsForSuspended === true) {
    lines.push(`Every check on the sync pull request ${link} passed; it merges after the suspended pull request, whose checks still run.`);
  }
  const explained = result.redMain !== undefined || result.mainPending !== undefined || result.waitsForSuspended === true || result.suspended?.normalClosePending === true;
  // A suspended head that waits for a person has its own line above; the normal lane's outcome still gets its line.
  const code = result.code === 'head-unverified' && result.unverified === undefined ? undefined : result.code;
  switch (code) {
    case 'suspended-asset-discovery':
      break; // The suspended section describes the hold.
    case 'suspended-bases-unknown':
      if (result.suspended?.code !== 'suspended-bases-unknown') lines.push(`Setup error: ${BASES_UNKNOWN_ADVICE}`);
      break;
    case 'suspended-episode-unverified':
      if (result.suspended?.code !== 'suspended-episode-unverified') lines.push(`Setup error: ${EPISODE_UNVERIFIED_ADVICE}`);
      break;
    case 'conflict':
      lines.push("Linear's latest changes and the tracked branch, or the sync pull request's branch, change the same lines. The sync branch is left as it is this run. When the conflicting files are documents, the sync merges them with conflict markers: this run into Linear's state, a later run into the sync branch. A conflicting file that is not a document waits: merge the tracked branch and Linear's state ref into the sync branch and resolve it there; the sync keeps those commits.");
      break;
    case 'merge-refused':
      lines.push(`GitHub did not merge the sync pull request ${link} (${refusalText(result)}); a later run tries again.`);
      break;
    case 'merge-misplaced':
      lines.push(`Setup error: ${misplacedSummary('the sync pull request', ` ${link}`, result.misplaced)}`, MISPLACED_ADVICE);
      break;
    case 'merge-blocked':
      lines.push(
        `Setup error: GitHub refused again to merge the sync pull request ${link}, on the same head and for the same reason as an earlier run (${refusalText(result)}).`,
        "Nothing changes until a person does: when GitHub names a required check that is expected, make that check run on the sync pull request (check workflow filters and the required check's name); otherwise let the sync's GitHub App merge into the tracked branch (for example, adjust the branch's rules). A later run merges.",
      );
      break;
    case 'checks-missing':
      lines.push(
        `Setup error: the sync pull request ${link} has waited past the check deadline for checks that never started on its head (${missingText(result.checks?.missing ?? [])}).`,
        CHECKS_MISSING_ADVICE,
      );
      break;
    case 'description-too-long':
      if (result.suspended?.code !== 'description-too-long') lines.push(`Setup error: the description of the sync pull request, or of the suspended one a failed batch would join, cannot name every check its head must pass. ${DESCRIPTION_TOO_LONG_ADVICE}`);
      break;
    case 'initial-pull-request-pending':
      lines.push('The sync branch holds an initial sync from Linear that a person has not merged yet. The sync adds nothing to it and writes nothing to Linear until it is merged.');
      break;
    case 'head-unverified':
      lines.push(`The sync pull request ${link} also changes files that are not synchronized documents or their assets: ${unverifiedList(result.unverified ?? [])}. The sync does not push or merge those changes; a person reviews and merges it, or removes those changes from the sync branch.`);
      break;
    case 'state-moved':
      lines.push('The sync branch moved while this run worked, or the sync pull request no longer targeted the tracked branch at the commit the sync checked right before its merge; the next run updates the sync pull request.');
      break;
    case 'github-failed':
      lines.push(
        result.status === undefined
          ? 'A request to GitHub for the sync pull request got no answer (the connection broke or timed out); the next run tries again.'
          : transientGitHubFailure(result)
            ? `GitHub ${result.rateLimited === true ? 'limited the rate of' : 'failed'} a request for the sync pull request (HTTP ${result.status}); the next run tries again.`
            : `Setup error: GitHub refused a request for the sync pull request (HTTP ${result.status}). The next run sends the same request: a person checks what GitHub refuses, for example a repository rule or the App's access.`,
      );
      break;
    case 'push-rejected':
      lines.push(`Setup error: GitHub refused the push to the sync branch (\`${(result.reason ?? '').replace(/[`\r\n\u2028\u2029]/g, ' ')}\`). Nothing reaches the sync pull request until a person lets the sync's GitHub App push to that branch, for example on the bypass list of the rule that refuses it.`);
      break;
    default:
      if (explained) break;
      if (result.merged !== null) lines.push('Merged the sync pull request with a merge commit: every check on its head passed.');
      else if (pr === null) lines.push('The tracked branch already holds every change from Linear: no pull request is needed.');
      else if (pr.opened) lines.push(`Opened the sync pull request ${link}. ${result.checks?.pending.length ? `Waiting for ${names(result.checks.pending)}; a later run merges it.` : 'A later run merges it when every check on its head has passed.'}`);
      else if (result.branchMoved) lines.push(`Added new Linear changes to the sync pull request ${link}. ${result.checks?.pending.length ? `Waiting for ${names(result.checks.pending)}; a later run merges it.` : 'A later run merges it when every check on its head has passed.'}`);
      else lines.push(`The sync pull request ${link} waits for ${names(result.checks?.pending) || 'its checks'}; a later run merges it.`);
  }
  if (result.paths.length > 0) lines.push('', `Files it changes on the tracked branch: ${result.paths.length}.`);
  if (result.marked.length > 0) {
    lines.push(
      '',
      `Pending edits on the sync branch and later edits change the same lines in ${result.marked.length === 1 ? '1 document' : `${result.marked.length} documents`}: ${result.marked.map(codePath).join(', ')}. Both versions are kept between conflict markers; edit the text on either side to resolve it.`,
    );
  }
  if (result.decided.length > 0) {
    lines.push(
      '',
      `Pending deletes or renames on the sync branch met later edits or renames in ${result.decided.length === 1 ? '1 document' : `${result.decided.length} documents`}: ${result.decided.map(codePath).join(', ')}. The sync decided them by its structural conflict rules, as for any other conflict: an edited document is kept.`,
    );
  }
  lines.push('');
  return lines;
}

/** Check names with links to their runs: `name` ([run](url)). */
function checkRuns(checks: readonly CheckFailure[]): string {
  return checks.map((check) => `${codeNames([check.name])}${check.url === undefined ? '' : ` ([run](${linkTarget(check.url)}))`}`).join(', ');
}
