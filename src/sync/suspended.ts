// The suspended lane keeps its own merge bases: normal merges carry the
// failed batch's history with its tree set aside, so topology is insufficient.
import { checkedPullView, type RepairGate } from './pull-repairs.ts';
import { clearRelease, dropUnverifiedReleases, signRelease } from './release-provenance.ts';
import { randomUUID } from 'node:crypto';
import { splitFile } from '../format/index.ts';
import { MarkdownLimitError, withoutTrailingNewlines } from '../format/markdown.ts';
import { findFileLinks } from '../initial-sync/uploads.ts';
import { MARKDOWN_EXTENSION, isRegularFile } from '../mapping/index.ts';
import { MAPPING_BUDGET_BYTES, MAPPING_FILE_BYTES, MAPPING_TREE_BYTES, MappingBlobBudget, MappingBlobBudgetError, readableBlob } from '../mapping/blobs.ts';
import { destinationHolds, mergedHead, type MisplacedMerge, verifyMerge } from './merge-destination.ts';
import { checkPushScope, fittedLines, pullRequestPathLines, unverifiedNote, unverifiedPaths, withUnverifiedNote } from './head-check.ts';
import { PullRequestError, closePullRequestAtHead, ensurePullRequest, findOpenPullRequest, mergeInProgress, mergePullRequest, readChecks, waitForChecks, updatePullRequest, type GitHubRepository } from '../pull-request/index.ts';
import { type RunContext } from '../run/preflight.ts';
import { checkpoint } from '../test-hooks.ts';
import { GitOutputLimitError } from '../state/git.ts';
import { VERSION } from '../version.ts';
import { message } from '../messages.ts';
import { listPaths, readBlobs } from '../state/objects.ts';
import { branchRef, commitIds, commitTree, isAncestor, listTree, pushAtomic, readIds, readLaneBases, readReservedIds, readSupersededIds, readWrittenHashes, readWrittenMacs, showCommit, stateRef, suspendedBranch, type CommitIdentity, type Git, type IdMap, type LaneBases, type LaneBasesRecord, type Oid, type PushedKey, type PushedRecord, type StateConfig, type StateSnapshot, type SuspensionEpisode, type IdEntry } from '../state/index.ts';
import { knownIdLookup, mergeWithMarkers, takePaths, treeCommit } from './merge.ts';
import type { HoldFailure } from './hold.ts';
import type { CheckFailure, ExpectedCheck } from '../pull-request/index.ts';
import { DEFAULT_CHECK_DEADLINE_MINUTES, checkExpectation, checksAgain, checksAgainTrailer, checksMissing, codeNames, expectedChecks, headNote, headSince, pastDeadline, readMainVerdict, type RequiredCheck } from './deadline.ts';

export const SUSPENDED_TITLE = 'Suspended changes from Linear';
export const SET_ASIDE_MESSAGE = 'Set aside suspended changes';
export const LINEAR_INTAKE_MESSAGE = "Take Linear's changes to suspended documents";
/** A commit of the sync's own on a suspended head whose earlier checks are unknown: its push runs the checks again. */
export const SUSPENDED_CHECKS_AGAIN_MESSAGE = 'Run the checks again on suspended changes';

/** GitHub's limit on a pull request's description, in characters. */
const BODY_LIMIT = 65_536;
const REPAIRS_HEADING = '\nImages converted to links or removed:\n';

/**
 * Fits the file list, then the image notes (`repairs`, one list line each), between the introduction and the `tail`
 * (the hidden notes the sync reads back) in the GitHub description; each list keeps a count of what it leaves out.
 */
export function suspendedPullRequestBody(intro: string, paths: readonly string[], repairs: readonly string[], tail: string): string {
  const prefix = `${intro}\n\n`;
  // Room for the notes' heading and their count, so the file list never takes all of it.
  const reserved = repairs.length === 0 ? 0 : REPAIRS_HEADING.length + `- and ${repairs.length} more\n`.length;
  const listed = `${pullRequestPathLines(paths, BODY_LIMIT - prefix.length - 1 - reserved - tail.length).join('\n')}\n`;
  if (repairs.length === 0) return `${prefix}${listed}${tail}`;
  const noted = fittedLines(repairs, repairs.length, BODY_LIMIT - prefix.length - listed.length - REPAIRS_HEADING.length - 1 - tail.length);
  return `${prefix}${listed}${REPAIRS_HEADING}${noted.join('\n')}\n${tail}`;
}

export interface SuspendedResult {
  paths: string[];
  checks: string[];
  /** Checks still pending at the deadline: on the suspended head, or on the normal batch this run suspended. */
  timedOut?: string[];
  /**
   * Checks that failed on the suspended head and also on the tracked
   * branch's tip, with their runs there: the documents are not to blame, so
   * their comments are not rewritten for it.
   */
  redMain?: CheckFailure[];
  /** Checks that failed on the suspended head and still run on the tracked branch's tip: the comments wait for that result. */
  mainPending?: string[];
  /** The suspended head's failure this run read, with its check runs: what the suspended documents' comments describe. */
  failure?: HoldFailure;
  /** The failure of the normal batch this run suspended: it describes only that batch's documents. */
  batchFailure?: HoldFailure;

  pullRequest?: { number: number; url: string };
  released?: Oid;
  waiting?: boolean;
  /** Keep the set-aside head intact until GitHub shows it and the normal PR closes. */
  normalClosePending?: boolean;
  changed?: boolean;
  conflicts?: string[];
  code?: 'github-failed' | 'merge-refused' | 'merge-blocked' | 'checks-missing' | 'head-unverified' | 'merge-misplaced' | 'suspended-asset-discovery' | 'suspended-bases-unknown' | 'suspended-episode-unverified';
  /** For `checks-missing`: the expected checks never registered on the head; empty when it has no checks at all. */
  missing?: string[];
  /** For `suspended-episode-unverified`: the documents whose suspended state the sync did not sign. */
  episodes?: string[];
  /** For `head-unverified`: the files the merge would change that the sync does not merge by itself. */
  unverified?: string[];
  /** For `merge-misplaced`: the branch GitHub merged the suspended pull request into and its merge commit. */
  misplaced?: MisplacedMerge;
  status?: number;
  /** For `github-failed`: GitHub refused the request for its rate limit. */
  rateLimited?: true;
  reason?: string;
}

export interface LaneOptions {
  config: StateConfig;
  identity?: CommitIdentity;
  state: StateSnapshot;
  github: GitHubRepository;
  mergeGraceSeconds?: number | undefined;
  checkDeadlineMinutes?: number | undefined;
  /** Check names every head must pass before it merges, besides those registered on it. */
  requiredChecks?: readonly RequiredCheck[] | undefined;
  /** A head with no checks at all may merge. */
  mergeWithoutChecks?: boolean | undefined;
  /** Answers whether the hooks pass a stored repair's text. */
  security: RepairGate;
  /**
   * Suspended paths this run's capture read again for its version and found to be what the tracked branch holds. Such a
   * path converges though this intake does not change it: an older version may have recorded the same reading already,
   * while the lane still holds what it merged then.
   */
  rereadAsTracked?: readonly string[] | undefined;
}

const treeOf = (git: Git, commit: Oid) => git.revParse(`${commit}^{tree}`);
const laneRef = (options: LaneOptions) => branchRef(suspendedBranch(options.config));

export class LaneMoved extends Error {}
export class LaneConflict extends Error {
  readonly paths: string[];
  constructor(message: string, paths: string[] = []) { super(message); this.paths = paths; }
}
/** The suspended branch's head is not one the sync recorded bases for: a person rebuilds the lane (`suspended-bases-unknown`). */
export class LaneBasesUnknown extends LaneConflict {}
/**
 * A suspended document's episode is not one the sync signed for the lane, while the suspended branch exists: a person
 * rebuilds the lane (`suspended-episode-unverified`). `paths` are those documents.
 */
export class LaneEpisodesUnverified extends LaneConflict {}

/**
 * The episodes of the ids this run read that the sync signed, those it starts in this run, and those it takes over
 * when it builds a deleted lane again: its lane push signs these, and no other (see `trustSignedEpisodes`).
 */
const ownEpisodes = new WeakSet<SuspensionEpisode>();

/** Whether the sync signed `entry`'s episode for the lane `ref` (see `PushedKey.episodeMac`). */
function verifiedEpisode(key: PushedKey, ref: string, entry: IdEntry): boolean {
  return entry.suspended !== undefined && key.verifiesEpisode(ref, entry.id, entry.suspended);
}

/**
 * The episodes of `ids` (read from the ids commit `idsCommit`) the sync signed for the lane as it last pushed it. A
 * signature alone does not date an episode: one copied back from the history of the ids ref still verifies. Every push
 * signs its episodes for the head it records with the signed lane bases (see `push`), so an episode for any other head
 * is an old copy, and not the sync's.
 */
export async function signedEpisodes(context: RunContext, config: StateConfig, idsCommit: Oid | null, ids: IdMap): Promise<Set<SuspensionEpisode>> {
  const ref = branchRef(suspendedBranch(config));
  const lane = context.pushedKey.verifiedLaneBases(ref, await readLaneBases(context.git, idsCommit));
  const signed = new Set<SuspensionEpisode>();
  if (lane === undefined) return signed;
  for (const entry of ids.values()) {
    if (entry.suspended?.head === lane.head && verifiedEpisode(context.pushedKey, ref, entry)) signed.add(entry.suspended);
  }
  return signed;
}

/**
 * Notes the episodes the sync signed as its own. An episode the sync did not sign (someone else's, one an earlier
 * version wrote, one signed under another secret, or an older copy) stops the lane while the suspended branch exists:
 * the paths it lists stay held, and nothing else of it is used. Without a signed bases record no episode can be the
 * sync's: the branch's head is then what is unknown (`suspended-bases-unknown`).
 *
 * Once a person deletes the branch, the run takes every episode over: it builds the lane again from the tracked branch
 * and Linear, and signs them with its push. Of an episode it did not sign, it keeps the paths it holds and the record
 * of the last push (whose own signature is checked where it is used), and starts the rest afresh: a new notice, no
 * check names and no edit marks, which described a branch that is gone. No field the sync cannot vouch for is signed.
 */
async function trustSignedEpisodes(context: RunContext, options: LaneOptions, ids: IdMap): Promise<void> {
  const signed = await signedEpisodes(context, options.config, options.state.ids, ids);
  const unsigned = [...ids].filter(([, entry]) => entry.suspended !== undefined && !signed.has(entry.suspended));
  if (unsigned.length > 0 && (context.fetched.suspended ?? null) !== null) {
    if (context.pushedKey.verifiedLaneBases(laneRef(options), await readLaneBases(context.git, options.state.ids)) === undefined) {
      throw new LaneBasesUnknown('The suspended branch has no bases the sync recorded for its head');
    }
    throw new LaneEpisodesUnverified('The sync did not sign the suspended state of these documents', unsigned.map(([path]) => path).sort());
  }
  for (const [, entry] of unsigned) {
    const { paths, head, pushed, pushedMac } = entry.suspended!;
    entry.suspended = { noticeId: randomUUID(), ...(head === undefined ? {} : { head }), ...(pushed === undefined ? {} : { pushed }), ...(pushedMac === undefined ? {} : { pushedMac }), paths: [...paths], checks: [] };
  }
  for (const entry of ids.values()) if (entry.suspended !== undefined) ownEpisodes.add(entry.suspended);
}

export function suspendedPaths(ids: IdMap): Set<string> {
  return new Set([...ids].flatMap(([path, entry]) => entry.suspended === undefined ? [] : [path, ...entry.suspended.paths]));
}

const commit = (context: RunContext, options: LaneOptions, tree: Oid, parents: Oid[], message: string) => commitTree(context.git, {
  base: tree, changes: new Map(), parents, message, identity: options.identity ?? context.identity, skipIfUnchanged: false,
});
const note = (tracked: Oid, linear: Oid, view?: Oid) => `\n\nTracked-base: ${tracked}\nLinear-base: ${linear}\n${view === undefined || view === linear ? '' : `Linear-view: ${view}\n`}`;

/**
 * The bases the trailers of `head`'s first-parent history name. Anyone who may push to the branch can write these: only
 * for a commit the sync proves it pushed itself (state of an earlier version), or to tell the lane from an unrelated branch.
 */
async function recordedBases(git: Git, head: Oid): Promise<LaneBases> {
  // First-parent history ignores the batches joined as second parents and
  // also permits a person's ordinary commit at the tip of this branch.
  const log = await git.text(['log', '--first-parent', '-1', '--all-match', '--grep=^Tracked-base:', '--grep=^Linear-base:', '--format=%B', head]);
  const tracked = /^Tracked-base: ([0-9a-f]{40,64})$/m.exec(log)?.[1];
  const linear = /^Linear-base: ([0-9a-f]{40,64})$/m.exec(log)?.[1];
  if (tracked === undefined || linear === undefined) throw new LaneConflict('The suspended branch has no recorded bases');
  const view = /^Linear-view: ([0-9a-f]{40,64})$/m.exec(log)?.[1];
  return { tracked, linear, ...(view === undefined ? {} : {view}) };
}

/**
 * The lane's bases as the sync last recorded them, signed, with the head they were recorded for. State of an earlier
 * version has no such record: the trailers of the sync's own last push stand in, once its signature proves the sync
 * pushed that commit. None when neither is there.
 */
async function laneBases(context: RunContext, options: LaneOptions, ids: IdMap): Promise<{ head: Oid; bases: LaneBases } | undefined> {
  const signed = context.pushedKey.verifiedLaneBases(laneRef(options), await readLaneBases(context.git, options.state.ids));
  if (signed !== undefined) return signed;
  const pushed = lastPushed(context, options, ids);
  return pushed === undefined || !(await present(context.git, pushed)) ? undefined : { head: pushed, bases: await recordedBases(context.git, pushed) };
}

/**
 * `commit` is `tip` or below it. A commit this clone does not have, such as the head of a branch someone has since
 * replaced, is not: the record of it names nothing the lane holds.
 */
async function holds(git: Git, tip: Oid, commit: Oid): Promise<boolean> {
  return commit === tip || (await present(git, commit) && await isAncestor(git, commit, tip));
}

/**
 * This clone has `commit`: a record may name one no fetched ref holds. A shallow clone (or one with grafts) may lack it
 * though the tracked branch holds it, and then nothing tells a merged lane from one never merged: the run stops rather
 * than rebuild a merged lane over the tracked branch.
 */
async function present(git: Git, commit: Oid): Promise<boolean> {
  if ((await git.objectInfo(commit))?.type === 'commit') return true;
  if (await git.rewritesHistory()) throw new Error(message('state.shallow-lane-head', { commit }));
  return false;
}

/**
 * The bases of the lane at `lane` (see `laneBases`), when they were recorded for that head or one below it. Bases of a
 * head the lane no longer holds (a branch reset below a Linear intake) would skip that intake: the lane is then not the
 * sync's to continue.
 */
async function requireLaneBases(context: RunContext, options: LaneOptions, ids: IdMap, lane: Oid): Promise<LaneBases> {
  const recorded = await laneBases(context, options, ids);
  if (recorded === undefined || !(await holds(context.git, lane, recorded.head))) {
    throw new LaneBasesUnknown('The suspended branch has no bases the sync recorded for its head');
  }
  return { ...recorded.bases };
}

async function mergeTree(git: Git, linear: Oid, other: Oid, base: Oid | undefined, ids: IdMap, idsTip: Oid | null): Promise<Oid> {
  const merged = await mergeWithMarkers(git, linear, other, ids, knownIdLookup(git, idsTip, ids), base);
  if (merged.resolved.unresolved.length > 0) throw new LaneConflict('A suspended file needs a manual merge', merged.resolved.unresolved);
  return merged.resolved.tree;
}

/**
 * The paths whose reading this intake changed (from `base`) to the tracked branch's text, and those of `reread` whose
 * reading is that text: the same Markdown body, whatever front matter or final newlines either side writes.
 */
async function convergedPaths(git: Git, intake: Oid, base: Oid, tracked: Oid, paths: ReadonlySet<string>, reread: ReadonlySet<string>): Promise<Set<string>> {
  if (paths.size === 0) return new Set();
  const list = [...paths];
  const [read, before, held] = await Promise.all([intake, base, tracked].map(async (commit) => new Map((await listPaths(git, commit, list)).filter((entry) => entry.type === 'blob').map((entry) => [entry.path, entry.oid]))));
  const candidates = list.filter((path) => read!.has(path) && held!.has(path) && (read!.get(path) !== before!.get(path) || reread.has(path)));
  const blobs = await readBlobs(git, [...new Set(candidates.flatMap((path) => [read!.get(path)!, held!.get(path)!]))]);
  const body = (oid: Oid) => withoutTrailingNewlines(splitFile(blobs.get(oid)!.toString('utf8')).body);
  return new Set(candidates.filter((path) => body(read!.get(path)!) === body(held!.get(path)!)));
}

async function changedPaths(git: Git, before: Oid, after: Oid): Promise<string[]> {
  return (await git.text(['diff', '--name-only', '--no-renames', '-z', before, after])).split('\0').filter(Boolean);
}

async function includeCapturedAssets(git: Git, linear: Oid, ids: IdMap, paths: Set<string>): Promise<SuspendedResult | undefined> {
  const hold = (reason: string): SuspendedResult => ({ paths: [...paths].sort(), checks: [], code: 'suspended-asset-discovery', reason });
  try {
    const entries = new Map((await listTree(git, linear, MAPPING_TREE_BYTES)).map((entry) => [entry.path, entry]));
    const documents = [...ids].filter(([, entry]) => entry.suspended !== undefined)
      .map(([path]) => entries.get(path)).filter((entry) => entry !== undefined).filter(isRegularFile);
    if (documents.some((entry) => !readableBlob(entry))) {
      return hold(`A suspended document has no usable blob size or exceeds the ${MAPPING_FILE_BYTES}-byte file limit.`);
    }
    const texts = await new MappingBlobBudget().read(git, documents);
    const assets = new Set<string>();
    for (const document of documents) {
      const body = splitFile(texts.get(document.oid)!.toString('utf8')).body;
      for (const link of findFileLinks(document.path, body, (path) => {
        const entry = entries.get(path);
        return entry !== undefined && isRegularFile(entry);
      })) if (!link.target.endsWith(MARKDOWN_EXTENSION)) assets.add(link.target);
    }
    for (const asset of assets) paths.add(asset);
  } catch (error) {
    if (error instanceof MappingBlobBudgetError) return hold(`The suspended documents exceed the ${MAPPING_BUDGET_BYTES}-byte Markdown budget.`);
    if (error instanceof GitOutputLimitError) return hold(`A Git read during asset discovery exceeded its ${error.bytes}-byte output limit.`);
    if (error instanceof MarkdownLimitError) return hold(`A suspended document exceeds the Markdown ${error.limit} limit.`);
    return hold('The recorded tree or its document links could not be read safely.');
  }
}

async function persistIds(context: RunContext, options: LaneOptions, ids: IdMap, syncPushed?: PushedRecord, laneBases?: LaneBasesRecord | null): Promise<Oid> {
  return commitLaneIds(context, options.state.ids, ids, 'Sync: suspended document ids', options.identity, syncPushed, laneBases);
}

/**
 * Commits the id map on `parent`, keeping its other state files (reserved ids and the like); with `syncPushed`, as the
 * head the sync pushes on the sync branch together with this commit, signed; with `laneBases`, the suspended lane's
 * signed bases (see `push`), or null to drop them. Left out, either record `parent` holds is kept.
 */
export async function commitLaneIds(context: RunContext, parent: Oid | null, ids: IdMap, message: string, identity?: CommitIdentity, syncPushed?: PushedRecord, laneBases?: LaneBasesRecord | null): Promise<Oid> {
  const {git} = context;
  return commitIds(git, parent, ids, identity ?? context.identity, { message, reserved: await readReservedIds(git, parent), superseded: await readSupersededIds(git, parent), written: await readWrittenHashes(git, parent), writtenMacs: await readWrittenMacs(git, parent), ...(syncPushed === undefined ? {} : { syncPushed }), ...(laneBases === undefined ? {} : { laneBases }) });
}

/**
 * Pushes the ids state with the lane's `head` and, with `bases`, the bases that head merged from, signed: the lane
 * reads them from the state on its next run (see `laneBases`). A release passes none, moves the lane no further and
 * drops the record: its lane is done.
 */
async function push(context: RunContext, options: LaneOptions, ids: IdMap, head: Oid, expected: Oid | null, bases: LaneBases | undefined, normal?: { expected: Oid | null; next: Oid }, updateLane = true, tracked = context.fetched.tracked): Promise<boolean> {
  if (updateLane) await checkPushScope(context.git, tracked, head, context.mapping.zones);
  if (normal !== undefined) await checkPushScope(context.git, tracked, normal.next, context.mapping.zones);
  // Keep one copy of the complete lane path set, rather than N copies in a batch of N documents.
  const paths = suspendedPaths(ids);
  // Only a push that moves the suspended branch is the sync's own head; a run that finds someone else's commit there
  // keeps the earlier one, as it was recorded. The sync signs the heads it pushes (see `PushedKey`).
  const own = updateLane && head !== expected ? context.pushedKey.record(branchRef(suspendedBranch(options.config)), head) : recordedPushed(ids, true);
  let first = true;
  for (const [path, entry] of ids) if (entry.suspended !== undefined) {
    entry.suspended.paths = first ? [...paths].sort() : [path];
    entry.suspended.head = head;
    delete entry.suspended.pushed;
    delete entry.suspended.pushedMac;
    if (own !== undefined) entry.suspended.pushed = own.head;
    if (own?.mac !== undefined) entry.suspended.pushedMac = own.mac;
    delete entry.suspended.mac;
    if (ownEpisodes.has(entry.suspended)) entry.suspended.mac = context.pushedKey.episodeMac(laneRef(options), entry.id, entry.suspended);
    first = false;
  }
  // A normal head this push moves the sync branch to is the sync's own, recorded with it.
  const idsTip = await persistIds(context, options, ids, normal === undefined ? undefined : context.pushedKey.record(branchRef(options.config.syncBranch), normal.next),
    !updateLane ? null : bases === undefined ? undefined : context.pushedKey.laneBases(laneRef(options), head, bases));
  const updates = [
    { ref: stateRef(options.config, 'ids'), expected: options.state.ids, next: idsTip },
    { ref: stateRef(options.config, 'linear'), expected: options.state.linear, next: options.state.linear as Oid },
  ];
  if (updateLane) updates.push({ ref: branchRef(suspendedBranch(options.config)), expected, next: head });
  if (normal !== undefined) updates.push({ ref: branchRef(options.config.syncBranch), ...normal });
  const pushed = await pushAtomic(context.git, options.config, updates);
  if (!pushed.ok) throw new LaneMoved();
  options.state.ids = idsTip;
  if (updateLane) context.fetched.suspended = head;
  if (normal !== undefined) context.fetched.sync = normal.next;
  return pushed.updated.length > 0;
}

/**
 * The last head the sync itself pushed on the suspended branch, as its episodes record it, with its signature. With
 * `own`, as the episodes the sync signed record it, when there are any: a record the sync signs again into its own
 * episodes is never taken from someone else's.
 */
function recordedPushed(ids: IdMap, own = false): PushedRecord | undefined {
  const recording = [...ids.values()].filter((entry) => entry.suspended?.pushed !== undefined);
  const trusted = own ? recording.filter((entry) => ownEpisodes.has(entry.suspended!)) : [];
  const episode = (trusted.length > 0 ? trusted : recording)[0]?.suspended;
  if (episode?.pushed === undefined) return undefined;
  // A signature in any other form is no signature (`PushedKey.verified` also checks its form).
  const mac: unknown = episode.pushedMac;
  return typeof mac === 'string' ? { head: episode.pushed, mac } : { head: episode.pushed };
}

/**
 * That head, once its signature proves the sync recorded it; none for a record someone else wrote (the state's refs
 * are open to anyone who may push) or one written before records were signed: the earlier checks are then unknown.
 */
function lastPushed(context: RunContext, options: LaneOptions, ids: IdMap): Oid | undefined {
  return context.pushedKey.verified(branchRef(suspendedBranch(options.config)), recordedPushed(ids));
}

/** The paths of this lane a person edited (see `noteEdits`): the edited documents under their current names, and other files. */
function editedPaths(ids: IdMap): Set<string> {
  return new Set([...ids].flatMap(([path, entry]) => [...(entry.suspended?.edited === true ? [path] : []), ...(entry.suspended?.editedFiles ?? [])]));
}

/**
 * Notes the lane paths someone else's commits changed since the sync's last push there, before the sync pushes over
 * them and so hides whose edit they hold. Where the sync cannot prove its last push, or that push is not below the
 * branch's head (a rewritten branch), every lane path counts as edited.
 */
async function noteEdits(context: RunContext, options: LaneOptions, ids: IdMap, previous: Oid, paths: ReadonlySet<string>): Promise<void> {
  const { git } = context;
  const pushed = lastPushed(context, options, ids);
  const below = pushed !== undefined && (pushed === previous || (await git.run(['merge-base', '--is-ancestor', pushed, previous], { okCodes: [0, 1, 128] })).code === 0);
  const edited = !below ? [...paths] : pushed === previous ? [] : await changedPaths(git, pushed, previous);
  const known = editedPaths(ids);
  // A document's own mark stays with its entry, whatever name it takes later; other files are noted on the anchor.
  const anchor = [...ids.values()].find((entry) => entry.suspended !== undefined)?.suspended;
  for (const path of edited) if (!known.has(path)) {
    const own = ids.get(path)?.suspended;
    if (own !== undefined) own.edited = true;
    else if (anchor !== undefined) (anchor.editedFiles ??= []).push(path);
  }
}

async function addEpisodes(context: RunContext, options: LaneOptions, ids: IdMap, paths: ReadonlySet<string>, checks: string[], timedOut: string[] = []): Promise<void> {
  // A normal batch can delete a document: capture has already removed its
  // live id entry, but its episode still needs the historical identity.
  const knownId = knownIdLookup(context.git, options.state.ids, ids);
  for (const path of paths) if (!ids.has(path)) {
    const id = await knownId(path);
    if (id !== undefined && ![...ids.values()].some((entry) => entry.id === id)) ids.set(path, { id });
  }
  for (const [path, entry] of ids) if (paths.has(path) && entry.suspended === undefined) {
    entry.suspended = { noticeId: randomUUID(), paths: [path], checks: [...checks], ...(timedOut.length > 0 ? { timedOut: [...timedOut] } : {}) };
    ownEpisodes.add(entry.suspended);
    // The batch was read by the running version: its next run has nothing to read again.
    entry.capturedWith = VERSION;
    clearRelease(entry);
  }
}

/** Maintain and, when green over the current tracked tip, release the second lane. */
export async function maintainSuspended(context: RunContext, options: LaneOptions): Promise<SuspendedResult | undefined> {
  const { git } = context;
  const linear = options.state.linear;
  if (linear === null) return undefined;
  const ids = await readIds(git, options.state.ids);
  // The lane writes these ids back: a release the sync cannot vouch for is not carried along.
  await dropUnverifiedReleases(git, ids, context.pushedKey, context.fetched.tracked);
  const paths = suspendedPaths(ids);
  // Finish a deferred close (or a crash after the atomic push) before release
  // can replace the set-aside head. The normal lane must preserve it too.
  if (context.fetched.sync !== null && await showCommit(git, '%s', context.fetched.sync) === SET_ASIDE_MESSAGE) {
    const pending: SuspendedResult = { paths: [...paths].sort(), checks: [], normalClosePending: true };
    try {
      const normal = await findOpenPullRequest(options.github, options.config.syncBranch, options.config.trackedBranch);
      if (normal !== null && !await closePullRequestAtHead(options.github, normal.number, context.fetched.sync)) {
        const held = await findOpenPullRequest(options.github, suspendedBranch(options.config), options.config.trackedBranch);
        if (held !== null) pending.pullRequest = { number: held.number, url: held.url };
        return pending;
      }
    } catch (error) {
      if (!(error instanceof PullRequestError)) throw error;
      return { ...pending, code: 'github-failed', ...(error.status === undefined ? {} : { status: error.status }), ...(error.rateLimited ? { rateLimited: true as const } : {}) };
    }
  }
  // After a deferred close: the normal lane keeps the set-aside head until it is done, whatever the episodes hold.
  await trustSignedEpisodes(context, options, ids);
  const tracked = context.fetched.tracked;
  const previous = context.fetched.suspended ?? null;
  // A batch containing only CI/non-document files still has a lane to finish.
  if (paths.size === 0) {
    if (previous === null || await isAncestor(git, previous, tracked)) return undefined;
    for (const path of await changedPaths(git, tracked, previous)) paths.add(path);
  }
  const view = await checkedPullView(git, linear, ids, context.mapping.zones, options.identity ?? context.identity, options.security, context.pushedKey, previous ?? tracked, paths);
  const intake = view.commit;
  let head = previous;
  let bases: LaneBases;
  if (head === null) {
    // GitHub may delete the branch once it merged: the sync's own record of the lane, not the episodes' unsigned head,
    // says what merged and from which Linear base.
    const recorded = await laneBases(context, options, ids);
    if (recorded !== undefined && await holds(git, tracked, recorded.head)) {
      return release(context, options, ids, paths, recorded.head, recorded.bases.linear, tracked);
    }
    const hold = await includeCapturedAssets(git, intake, ids, paths);
    if (hold !== undefined) return hold;
    head = await commit(context, options, await takePaths(git, tracked, intake, paths), intake === linear ? [tracked] : [tracked, intake], 'Restore suspended changes' + note(tracked, linear, intake));
    bases = { tracked, linear, view: intake };
  } else {
    const lane = head;
    bases = await requireLaneBases(context, options, ids, lane);
    // Heal a run that died after GitHub merged but before the atomic state update.
    if (await isAncestor(git, head, tracked)) return release(context, options, ids, paths, head, bases.linear, tracked);
    if (bases.tracked !== tracked) {
      head = await commit(context, options, await mergeTree(git, head, tracked, bases.tracked, ids, options.state.ids), [head, tracked], 'Merge the tracked branch into suspended changes' + note(tracked, bases.linear, bases.view));
      bases.tracked = tracked;
    }
    // Discover documents a person's/CI's changes on this branch added to the batch.
    for (const path of await changedPaths(git, tracked, head)) paths.add(path);
    await addEpisodes(context, options, ids, paths, []);
    await noteEdits(context, options, ids, lane, paths);
    // A repair the hooks pass after the lane took in its observation changes the view, not the Linear ref.
    const reread = new Set((options.rereadAsTracked ?? []).filter((path) => paths.has(path)));
    if (bases.linear !== linear || reread.size > 0 || await treeOf(git, intake) !== await treeOf(git, bases.view ?? bases.linear)) {
      const hold = await includeCapturedAssets(git, intake, ids, paths);
      if (hold !== undefined) return hold;
      // The intake never carries paths outside this lane. Mask them before
      // the merge, so their unrelated image/config conflicts cannot hold it.
      const input = await treeCommit(git, await takePaths(git, head, intake, paths), linear);
      const base = await treeCommit(git, await takePaths(git, head, bases.view ?? bases.linear, paths), bases.linear);
      const tree = await mergeTree(git, input, head, base, ids, options.state.ids);
      const linearChanged = await takePaths(git, head, linear, paths) !== await takePaths(git, head, bases.linear, paths);
      // A document this intake now reads as what the tracked branch holds is held no more: the lane takes the tracked
      // file, conflict notices of an older reading included, so it no longer differs there. Only where the sync alone
      // wrote the lane: a path someone else's commit there changed during this episode, even one the sync has pushed
      // over since, keeps that person's edit as merged.
      const edited = editedPaths(ids);
      const converged = await convergedPaths(git, intake, bases.view ?? bases.linear, tracked, new Set([...paths].filter((path) => !edited.has(path))), reread);
      const selected = await takePaths(git, await takePaths(git, head, tree, paths), tracked, converged);
      // The reading is the running version's now: the version is noted with this lane's push, never before it. Also where
      // the lane does not know its last push and keeps the path as merged: a later push of its own would hide whose
      // edit the path holds.
      for (const path of reread) { const entry = ids.get(path); if (entry !== undefined) entry.capturedWith = VERSION; }
      if (linearChanged || selected !== await git.revParse(`${head}^{tree}`)) {
        head = await commit(context, options, selected, intake === linear ? [head] : [head, intake], LINEAR_INTAKE_MESSAGE + note(tracked, linear, intake));
        bases.linear = linear;
        bases.view = intake;
      }
    }
  }
  // A head whose earlier checks the branch's history does not show, or one someone else pushed whose expected checks
  // never started, gets a commit of the sync's own on top, with the same files, as on the normal lane (see
  // `checksAgain`): its push runs the checks again and is recorded.
  /** The checks the head below still waited for, which the sync's commit on it must pass too. */
  let carried: ExpectedCheck[] = [];
  if (head === previous) {
    const unchanged = head;
    // The branch exists while its head is unchanged. The lane reads the pull request again after its push.
    const waiting = await findOpenPullRequest(options.github, suspendedBranch(options.config), options.config.trackedBranch);
    const again = await checksAgain(options.github, unchanged, options.requiredChecks ?? [], { body: waiting?.body, git, base: tracked, pushed: lastPushed(context, options, ids) },
      { ...options, againMessage: SUSPENDED_CHECKS_AGAIN_MESSAGE, verified: async () => (await unverifiedPaths(git, tracked, unchanged, context.mapping.zones)).length === 0 });
    if (again !== null) {
      carried = again.carried;
      const trailer = again.from === undefined ? '' : checksAgainTrailer(again.from);
      head = await commit(context, options, await git.revParse(`${unchanged}^{tree}`), [unchanged], SUSPENDED_CHECKS_AGAIN_MESSAGE + note(bases.tracked, bases.linear, bases.view) + trailer);
    }
  }
  const anchor = [...ids.values()].find((entry) => entry.suspended !== undefined);
  if (anchor?.suspended !== undefined) anchor.suspended.paths = [...paths].sort();
  const pushUnverified = await unverifiedPaths(git, tracked, head, context.mapping.zones);
  if (pushUnverified.length > 0) {
    const open = await findOpenPullRequest(options.github, suspendedBranch(options.config), options.config.trackedBranch);
    const pr = previous === null ? undefined : (await ensurePullRequest(options.github, {head: suspendedBranch(options.config), base: options.config.trackedBranch, title: SUSPENDED_TITLE, body: withUnverifiedNote(open?.body ?? '', pushUnverified)})).pullRequest;
    return {paths: [...paths].sort(), checks: [], code: 'head-unverified', unverified: pushUnverified, ...(pr === undefined ? {} : {pullRequest: {number: pr.number, url: pr.url}})};
  }
  const changed = await push(context, options, ids, head, previous, bases);
  const result: SuspendedResult = { paths: [...paths].sort(), checks: [], changed };
  const open = await findOpenPullRequest(options.github, suspendedBranch(options.config), options.config.trackedBranch);
  const old = /^<!-- suspended merge refused: head=([0-9a-f]+) base=([0-9a-f]+) status=(\d+) reason=([^\s]*) -->\r?$/m.exec(open?.body ?? '');
  const earlier = old?.[1] === head && old?.[2] === tracked ? old : null;
  // The deadline runs from the push of this head, noted in the description; a new head starts it now.
  const since = headSince(open?.body, head, new Date());
  // Checks that ran on the pull request's earlier heads must pass on this one too; the description notes them.
  // A head this run pushed expects what the head it was pushed on registered (see `expectedChecks`). The episodes record
  // the last head the sync pushed on this branch, also a single-parent commit (a Linear intake): the history stops there.
  const expected = await expectedChecks(options.github, head, options.requiredChecks ?? [], head !== previous ? { pushedFrom: previous === null ? [] : [previous], carried } : { body: open?.body, git, base: tracked, pushed: lastPushed(context, options, ids) });
  // As in the normal lane: whoever added commits to this branch, the sync merges only synchronized documents and their
  // assets. Read before the checks, so a head the sync will not merge neither holds the normal lane nor marks documents.
  const unverified = await isAncestor(git, tracked, head) ? await unverifiedPaths(git, tracked, head, context.mapping.zones) : [];
  const held = unverified.length === 0 ? '' : `\n${unverifiedNote(unverified)}\n`;
  const intro = 'Changes on hold until their checks pass.';
  const tail = `${held}${earlier === null ? '' : `\n${earlier[0]}\n`}\n${headNote(head, since, expected.observed)}\n`;
  const { pullRequest, opened } = await ensurePullRequest(options.github, {
    head: suspendedBranch(options.config), base: options.config.trackedBranch, title: SUSPENDED_TITLE,
    body: suspendedPullRequestBody(intro, result.paths, view.notes, tail),
  });
  result.pullRequest = { number: pullRequest.number, url: pullRequest.url };
  if (unverified.length > 0) return { ...result, code: 'head-unverified', unverified };
  const fresh = head !== previous || opened;
  const grace = options.mergeGraceSeconds ?? 60;
  if (fresh && grace === 0) return { ...result, waiting: true };
  const expectation = checkExpectation(options, expected.checks);
  const checks = fresh ? await waitForChecks(options.github, head, grace, expectation) : await readChecks(options.github, head, expectation);
  result.checks = checks.failed;
  const expired = pastDeadline(since, options.checkDeadlineMinutes ?? DEFAULT_CHECK_DEADLINE_MINUTES, new Date());
  // A check still pending at the deadline counts as failed; the lane no longer holds the normal one for it.
  const timedOut = checks.state === 'pending' && expired ? checks.pending : [];
  if (timedOut.length > 0) result.timedOut = timedOut;
  if (checks.state === 'failed' || timedOut.length > 0) {
    const failures = checks.state === 'failed' ? checks.failures ?? checks.failed.map((name) => ({ name })) : [];
    // The same check failing on the tracked branch's tip is not the documents' fault: their comments stay as they are.
    // While it still runs there, the comments wait for that result, up to the deadline.
    const verdict = await readMainVerdict(options.github, tracked, [...failures.map(({ name }) => name), ...timedOut]);
    if (verdict.state === 'red') result.redMain = verdict.checks;
    else if (verdict.state === 'pending' && !expired) result.mainPending = verdict.checks;
    else if (verdict.state === 'clear' || expired) result.failure = { head, checks: failures, ...(timedOut.length > 0 ? { timedOut } : {}) };
  }
  result.waiting = checks.state === 'pending' && timedOut.length === 0;
  // Only expected checks that never registered are left: nothing ran to blame the documents, a person must make them run.
  if (checks.state === 'pending' && expired && checksMissing(checks, expectation)) return { ...result, code: 'checks-missing', missing: checks.missing ?? [] };
  if (checks.state !== 'passed') return result;
  if (!(await isAncestor(git, tracked, head))) return result;
  // Earlier checks the branch's history does not show within the bound may not have run: wait for the sync's next push.
  if (!expected.complete) return { ...result, waiting: true };
  // Read again right before the merge: a pull request retargeted since the check, or a tracked branch that moved, waits
  // for a later run to check it again.
  if (!(await destinationHolds(git, options.config, options.github, pullRequest.number, tracked))) return { ...result, waiting: true };
  const merged = await mergePullRequest(options.github, pullRequest.number, head);
  if (!merged.merged) {
    // GitHub still runs an earlier merge of this pull request: no refusal of this head, and not noted (see the normal lane).
    // The lane still waits, so the normal lane does not move the tracked branch under a merge that may yet land.
    if (mergeInProgress(merged)) return { ...result, code: 'merge-refused', status: merged.status, reason: merged.reason, waiting: true };
    const repeated = earlier !== null && Number(earlier[3]) === merged.status && earlier[4] === encodeURIComponent(merged.reason);
    const code = repeated ? 'merge-blocked' : 'merge-refused';
    if (!repeated) await updatePullRequest(options.github, pullRequest.number, {
      title: SUSPENDED_TITLE,
      body: suspendedPullRequestBody(intro, result.paths, view.notes, `${tail}\n<!-- suspended merge refused: head=${head} base=${tracked} status=${merged.status} reason=${encodeURIComponent(merged.reason)} -->\n`),
    });
    return { ...result, code, status: merged.status, reason: merged.reason };
  }
  // A change between that read and the merge is found here: the documents stay suspended and a person is told.
  const misplaced = await verifyMerge(git, options.config, options.github, pullRequest.number, tracked, merged.sha);
  if (misplaced !== null) return { ...result, code: 'merge-misplaced', misplaced };
  // A merge an earlier run asked for may have merged an older head: the documents stay suspended for a later run.
  if (merged.late === true && !(await mergedHead(git, merged.sha, head))) return { ...result, waiting: true };
  return release(context, options, ids, paths, head, bases.linear, merged.sha);
}

async function release(context: RunContext, options: LaneOptions, ids: IdMap, paths: Set<string>, head: Oid, linearBase: Oid, tracked: Oid): Promise<SuspendedResult> {
  const { git } = context;
  let first = true;
  for (const [path, entry] of ids) if (entry.suspended !== undefined) {
    delete entry.suspended;
    delete entry.capturedWith;
    // Signed: the ids ref is taken as any writer left it, and this base decides which side the next merge keeps.
    signRelease(context.pushedKey, entry, linearBase, first ? [...paths].sort() : [path], tracked);
    first = false;
  }
  const normal = context.fetched.sync;
  let nextNormal = normal;
  if (normal !== null && !(await isAncestor(git, normal, tracked))) {
    // Normal never carried these paths; its set-aside tree is not a revert.
    const side = await treeCommit(git, await takePaths(git, normal, tracked, paths), normal);
    const tree = await mergeTree(git, side, tracked, undefined, ids, options.state.ids);
    nextNormal = await commit(context, options, await takePaths(git, tree, tracked, paths), [normal, tracked], 'Take released changes from the tracked branch');
    // The batch has already merged. Release its episodes even if an unrelated
    // normal-branch edit prevents publishing a replacement normal head.
    if ((await unverifiedPaths(git, tracked, nextNormal, context.mapping.zones)).length > 0) nextNormal = normal;
  }
  await push(context, options, ids, head, context.fetched.suspended ?? null, undefined,
    normal === null || nextNormal === normal ? undefined : { expected: normal, next: nextNormal as Oid }, false, tracked);
  context.fetched.tracked = tracked;
  const advertised = await git.text(['ls-remote', '--refs', options.config.remote, branchRef(suspendedBranch(options.config))]);
  context.fetched.suspended = advertised === '' ? null : advertised.split('\t')[0] as Oid;
  return { paths: [...paths].sort(), checks: [], released: tracked, changed: true };
}

/** Move a failed normal batch, its set-aside head, and episodes together or not at all. */
export async function suspendBatch(context: RunContext, options: LaneOptions, failed: Oid, normalNumber: number, failures: CheckFailure[], timedOut: string[] = []): Promise<SuspendedResult> {
  const checks = failures.map(({ name }) => name);
  const { git } = context;
  const tracked = context.fetched.tracked;
  const linear = options.state.linear as Oid;
  const ids = await readIds(git, options.state.ids);
  await trustSignedEpisodes(context, options, ids);
  await dropUnverifiedReleases(git, ids, context.pushedKey, tracked);
  const batchTree = await mergeTree(git, failed, tracked, undefined, ids, options.state.ids);
  const batch = await treeCommit(git, batchTree, failed);
  const paths = new Set(await changedPaths(git, tracked, batchTree));
  // The batch's own paths, before the lane's earlier ones join them: its failure describes only these.
  const batchPaths = [...paths].sort();
  const view = await checkedPullView(git, linear, ids, context.mapping.zones, options.identity ?? context.identity, options.security, context.pushedKey, failed, paths);
  const intake = view.commit;
  const previous = context.fetched.suspended ?? null;
  let head: Oid;
  // Never adopt an unrelated pre-existing branch, even when main contains it.
  if (previous !== null) await recordedBases(git, previous);
  const joins = previous !== null && !(await isAncestor(git, previous, tracked));
  const bases: LaneBases = { tracked, linear, view: intake };
  if (!joins) {
    head = await commit(context, options, batchTree, previous === null ? [failed, tracked, ...(intake === linear ? [] : [intake])] : [previous, failed, tracked, ...(intake === linear ? [] : [intake])], 'Suspend changes from Linear' + note(tracked, linear, intake));
  } else {
    const earlier = await requireLaneBases(context, options, ids, previous);
    const updated = earlier.tracked === tracked ? previous : await commit(context, options, await mergeTree(git, previous, tracked, earlier.tracked, ids, options.state.ids), [previous, tracked], 'Merge the tracked branch into suspended changes' + note(tracked, earlier.linear, earlier.view));
    head = await commit(context, options, await mergeTree(git, updated, batch, tracked, ids, options.state.ids), [updated, failed, ...(intake === linear ? [] : [intake])], 'Join suspended changes from Linear' + note(tracked, linear, intake));
  }
  for (const path of await changedPaths(git, tracked, head)) paths.add(path);
  // A comment written from the episode alone (a deferred mark) names the failed checks and the late ones apart.
  await addEpisodes(context, options, ids, paths, checks, timedOut);
  // The join is pushed over the lane's earlier head: a person's edits there are noted first.
  if (joins) await noteEdits(context, options, ids, previous, paths);
  const anchor = [...ids.values()].find((entry) => entry.suspended !== undefined);
  const sortedPaths = [...paths].sort();
  if (anchor?.suspended !== undefined) anchor.suspended.paths = [...sortedPaths];
  const normal = await commit(context, options, await git.revParse(`${tracked}^{tree}`), [failed, tracked], SET_ASIDE_MESSAGE);
  // Everything this suspension publishes is decided and nothing of it is published yet: a crash here leaves no trace.
  await checkpoint('before-suspension-push');
  await push(context, options, ids, head, previous, bases, { expected: failed, next: normal });
  const closed = await closePullRequestAtHead(options.github, normalNumber, normal);
  // The new head joins the failed batch and the earlier suspended head: it expects what both registered.
  const { observed } = await expectedChecks(options.github, head, [], { pushedFrom: previous === null ? [failed] : [previous, failed] });
  // A batch joining a suspended head that holds someone else's non-document change keeps it waiting for a person.
  const unverified = await isAncestor(git, tracked, head) ? await unverifiedPaths(git, tracked, head, context.mapping.zones) : [];
  const held = unverified.length === 0 ? '' : `${unverifiedNote(unverified)}\n\n`;
  const { pullRequest } = await ensurePullRequest(options.github, {
    head: suspendedBranch(options.config), base: options.config.trackedBranch, title: SUSPENDED_TITLE,
    body: suspendedPullRequestBody(`Changes on hold: ${codeNames([...checks, ...timedOut])}.`, sortedPaths, [], `\n${held}${headNote(head, new Date(), observed)}\n`),
  });
  const late = timedOut.length > 0 ? { timedOut } : {};
  return { paths: sortedPaths, checks, ...late, batchFailure: { head: failed, paths: batchPaths, checks: failures, ...late }, ...(!closed ? { normalClosePending: true } : {}), ...(unverified.length > 0 ? { code: 'head-unverified' as const, unverified } : {}), changed: true, pullRequest: { number: pullRequest.number, url: pullRequest.url } };
}
