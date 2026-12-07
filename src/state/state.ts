// The sync's state in git: the tracked branch it reads, and three commit
// chains under the state-ref prefix (`linear`, `ids`, `uploads`). Every
// change to the remote is one atomic push with an expected old value per
// ref, so of two runs that started from the same state exactly one wins and
// the other changes nothing.

import { setTimeout as delay } from 'node:timers/promises';
import { type StateConfig, STORES, type Store, branchRef, localRef, stateRef, suspendedBranch, formatProblemsBranch } from './config.ts';
import { ancestorWithin, showCommit } from './commit-format.ts';
import { type Git, GitError, GitOutputLimitError, type Oid, mapLimit } from './git.ts';
import { type LfsPointer, type LfsReadResult, lfsReader, lfsRemote, parseLfsPointer } from './lfs.ts';
import { type CommitIdentity, type CommitSpec, type TreeEntry, commitTree, listTree, readBlobs } from './objects.ts';
import { message } from '../messages.ts';
import { PUSHED_MAC, type LaneBasesRecord, type PushedKey, type PushedRecord } from './pushed.ts';
import { hasFormatTrailer } from './observation.ts';

/** The state refs as last fetched from the remote; null when a ref does not exist. */
export type StateSnapshot = Record<Store, Oid | null>;

export interface FetchedState {
  /** The tracked branch's commit. */
  tracked: Oid;
  /** The sync branch's commit, null when it does not exist. */
  sync: Oid | null;
  suspended?: Oid | null;
  /** The format problems branch's commit, null when it does not exist. */
  formatProblems?: Oid | null;
  state: StateSnapshot;
}

/**
 * Fetches the tracked branch, the sync branch and the state refs in one
 * call and returns their values. These values are the expected old values
 * of the next push. LFS content is not downloaded.
 */
export async function fetchState(git: Git, config: StateConfig): Promise<FetchedState> {
  const tracked = branchRef(config.trackedBranch);
  const sync = branchRef(config.syncBranch);
  const suspended = branchRef(suspendedBranch(config));
  const formatProblems = branchRef(formatProblemsBranch(config));
  const advertised = await lsRemote(git, config.remote, [tracked, sync, suspended, formatProblems, ...STORES.map((store) => stateRef(config, store))]);
  if (!advertised.has(tracked)) {
    throw new Error(message('state.tracked-missing', { branch: config.trackedBranch, remote: config.remote }));
  }

  // Fetch only refs that exist (a missing one would fail the fetch), and
  // forget local copies of refs that are gone.
  const present = [...advertised.keys()];
  const refspecs = present.map((ref) => `+${ref}:${localRef(config, ref)}`);
  await git.run(['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', config.remote, ...refspecs]);
  const read = async (ref: string): Promise<Oid | null> => {
    const local = localRef(config, ref);
    if (advertised.has(ref)) return (await git.objectInfo(`${local}^{commit}`))?.oid ?? git.text(['rev-parse', '--verify', `${local}^{commit}`]);
    gone.push(local);
    return null;
  };

  const gone: string[] = [];
  const state = {} as StateSnapshot;
  for (const store of STORES) state[store] = await read(stateRef(config, store));
  const fetched = { tracked: (await read(tracked)) as Oid, sync: await read(sync), suspended: await read(suspended), formatProblems: await read(formatProblems), state };
  // One call forgets them all, as `update-ref -d` does for each: a ref that is not there is no error.
  if (gone.length > 0) await git.run(['update-ref', '--stdin'], { input: gone.map((ref) => `delete ${ref}\n`).join('') });
  return fetched;
}

/** The remote's values of exactly these refs; a ref the remote lacks is absent. */
export async function lsRemote(git: Git, remote: string, refs: readonly string[]): Promise<Map<string, Oid>> {
  const output = await git.text(['ls-remote', '--refs', remote, ...refs]);
  const wanted = new Set(refs);
  const result = new Map<string, Oid>();
  for (const line of output.split('\n')) {
    const [oid, ref] = line.split('\t');
    // ls-remote matches patterns by suffix; keep exact names only.
    if (oid !== undefined && ref !== undefined && wanted.has(ref)) result.set(ref, oid);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pushing

export interface RefUpdate {
  /** The full ref name on the remote. */
  ref: string;
  /** The value the remote must still hold; null means the ref must not exist yet. */
  expected: Oid | null;
  /** The new value. */
  next: Oid;
  /**
   * Allows a new value that does not descend from the expected one. Only
   * recovery (initial sync replacing lost or drifted state) sets it.
   */
  replace?: boolean;
}

export type PushResult =
  | { ok: true; updated: string[] }
  | { ok: false; reason: 'stale' | 'rejected'; refs: { ref: string; message: string }[] };

/**
 * A push refused for its leases, and any of its refs git reported as updated
 * anyway (none expected: the push is atomic). The record keeps the evidence
 * to tell a real partial update from a misreport, and a ref another writer
 * moved from a remote that answered with refs older than this run's last
 * push: git's output for the push, the value it sent for each ref, and where
 * the remote held each ref right after (`landedRefs`).
 */
export interface RefusedPush {
  refs: string[];
  moved: string[];
  /** git's output for the push, its porcelain lines and then its errors; empty when nothing was sent. */
  output: string[];
  /** Each ref of the push, with the value it sent (or, when nothing was sent, would have sent) for it. */
  pushed: Record<string, Oid>;
  /**
   * Each ref of the push, as the remote held it after the refusal (null: the
   * ref is absent); null when the remote could not be read.
   */
  remoteAfter: Record<string, Oid | null> | null;
  /**
   * Whether the remote, read after the refusal, held only this run's own
   * state: each ref at the value this run expected, or, where this run's own
   * earlier push set that value, at an earlier commit of it or absent (a
   * remote answering for a moment from before that push). No other writer
   * shows, so a first such refusal is tried once more (`retry`).
   */
  ownState: boolean;
  /**
   * How the one further push after this refusal ended: `pushed`; `refused`
   * again for its leases (logged as a refusal of its own); `rejected` for
   * another reason; or `failed` with an error. Absent when none was made.
   */
  retry?: 'pushed' | 'refused' | 'rejected' | 'failed';
}

/** How long a push refused with only this run's own state on the remote waits before its one further try. */
export const LEASE_RETRY_DELAY_MS = 3000;

/**
 * Whether a refusal counts as a lost lease of the run: one not tried again,
 * or whose further try was refused for its leases too. A further try that
 * went through, or ended for another reason, leaves no lost lease.
 */
export function refusalStands(push: RefusedPush): boolean {
  return push.retry === undefined || push.retry === 'refused';
}

/**
 * The refs of a refused push that did update: those git reported updated
 * whose value on the remote after the refusal is the one this push sent.
 * git can report a ref of a refused push as updated while the remote kept
 * another run's value; such a ref did not move and is left out.
 *
 * When the remote holds every ref of the push at the value this push sent,
 * none counts: the winning run pushed the very same commits (two runs that
 * take in the same changes build identical commits), and the remote holds
 * one push's whole result, which no partial update can be told from or
 * leave behind. A partial update shows only as a mix: a reported ref at
 * this push's value while another ref of the push holds something else.
 * So a partial update hidden behind identical commits is not counted; the
 * state it leaves is the same consistent one the winning run wrote.
 *
 * Nothing that cannot be ruled out is left out: when the remote could not
 * be read, every reported ref counts; a record that lacks the value sent
 * for any ref is never read as the push's whole result; and a reported ref
 * whose sent value the record lacks counts.
 */
export function landedRefs(push: RefusedPush): string[] {
  const after = push.remoteAfter;
  if (after === null) return [...push.moved];
  const recorded = (ref: string) => Object.hasOwn(push.pushed, ref);
  const wholePush =
    [...push.refs, ...push.moved].every(recorded) && Object.entries(push.pushed).every(([ref, value]) => after[ref] === value);
  if (wholePush) return [];
  return push.moved.filter((ref) => !recorded(ref) || after[ref] === push.pushed[ref]);
}

const refusals = new WeakMap<Git, RefusedPush[]>();

/** The pushes refused so far through this working copy: one run's lost leases. */
export function refusedPushes(git: Git): readonly RefusedPush[] {
  return refusals.get(git) ?? [];
}

/**
 * Whether the last push refused through this working copy, the one that
 * ended the run's writing, stands and met only this run's own state on the
 * remote: no other writer showed.
 */
export function onlyOwnStateRefused(git: Git): boolean {
  const last = refusedPushes(git).at(-1);
  return last !== undefined && refusalStands(last) && last.ownState;
}

const ownPushes = new WeakMap<Git, Map<string, Oid>>();

/** The value this working copy's last accepted push set for a ref, if it pushed one. */
function ownPush(git: Git, ref: string): Oid | undefined {
  return ownPushes.get(git)?.get(ref);
}

/** What a moved ref is to the sync: one of the state refs, the sync branch or the tracked branch. */
export type RefRole = Store | 'suspendedBranch' | 'syncBranch' | 'formatProblemsBranch' | 'trackedBranch' | 'other';

const moves = new WeakMap<Git, Map<RefRole, number>>();

/**
 * The refs moved so far by pushes through this working copy that the
 * remote accepted, by role; a copy. A refused push moves none and is not
 * counted.
 */
export function movedRefs(git: Git): Map<RefRole, number> {
  return new Map(moves.get(git) ?? []);
}

function refRole(config: StateConfig, ref: string): RefRole {
  const store = STORES.find((name) => stateRef(config, name) === ref);
  if (store !== undefined) return store;
  if (ref === branchRef(suspendedBranch(config))) return 'suspendedBranch';
  if (ref === branchRef(config.syncBranch)) return 'syncBranch';
  if (ref === branchRef(formatProblemsBranch(config))) return 'formatProblemsBranch';
  return ref === branchRef(config.trackedBranch) ? 'trackedBranch' : 'other';
}

function logMoves(git: Git, config: StateConfig, refs: readonly string[]): void {
  const log = moves.get(git) ?? new Map<RefRole, number>();
  for (const ref of refs) {
    const role = refRole(config, ref);
    log.set(role, (log.get(role) ?? 0) + 1);
  }
  moves.set(git, log);
}

export class NotFastForwardError extends Error {
  constructor(ref: string) {
    super(message('state.not-fast-forward', { ref }));
    this.name = 'NotFastForwardError';
  }
}

/**
 * Pushes all updates in one `git push --atomic`, each with
 * `--force-with-lease=<ref>:<expected>`. Either every ref moves or none
 * does. A lease that no longer holds returns `{ ok: false, reason: 'stale' }`
 * and leaves the remote and the local copies unchanged. Other failures
 * (network, rights) throw.
 *
 * A remote can answer for a moment with refs older than a push it already
 * took, so git refuses a lease this run's own last push made true. When the
 * remote, read after such a refusal, holds only this run's own state (no
 * other writer shows), the push is tried once more after `retryDelayMs`.
 * A ref another writer moved ends the push at once.
 */
export async function pushAtomic(
  git: Git,
  config: StateConfig,
  updates: readonly RefUpdate[],
  options: { retryDelayMs?: number } = {},
): Promise<PushResult> {
  if (new Set(updates.map((update) => update.ref)).size !== updates.length) {
    throw new Error(message('state.same-ref-twice'));
  }
  const changing = updates.filter((update) => update.next !== update.expected);
  if (changing.length === 0) return { ok: true, updated: [] };

  // Refs that keep their value still go into the push with their lease, so
  // a run whose view of them is stale is refused as a whole. git checks
  // those leases against the remote's advertisement; only the changing refs
  // reach the remote's atomic transaction, so a move of an unchanged ref in
  // the moment between the advertisement and that transaction is not seen.
  // Runs of one repository share a concurrency group, which closes it.
  for (const update of changing) {
    if (update.expected !== null && update.replace !== true) {
      if (!await isAncestor(git, update.expected, update.next)) throw new NotFastForwardError(update.ref);
    }
  }

  const first = await pushOnce(git, config, updates, changing);
  if (first.refusal === undefined) return first.result;
  if (!first.refusal.ownState) {
    logRefusal(git, first.refusal);
    return first.result;
  }
  // Logged before the further try, so a failure there still leaves this refusal in the run's report.
  const refusal: RefusedPush = { ...first.refusal, retry: 'failed' };
  logRefusal(git, refusal);
  await delay(options.retryDelayMs ?? LEASE_RETRY_DELAY_MS);
  const second = await pushOnce(git, config, updates, changing);
  refusal.retry = second.result.ok ? 'pushed' : second.refusal !== undefined ? 'refused' : 'rejected';
  if (second.refusal !== undefined) logRefusal(git, second.refusal);
  return second.result;
}

/** One push of `pushAtomic`, and the record of its refusal for its leases, if it was refused for them. */
async function pushOnce(
  git: Git,
  config: StateConfig,
  updates: readonly RefUpdate[],
  changing: readonly RefUpdate[],
): Promise<{ result: PushResult; refusal?: RefusedPush }> {
  const sent = updates.map((update) => update.ref);
  const pushed = Object.fromEntries(updates.map((update) => [update.ref, update.next]));
  const held = (remote: Map<string, Oid> | null) => (remote === null ? null : Object.fromEntries(sent.map((ref) => [ref, remote.get(ref) ?? null])));

  // git treats a ref that already holds the new value as up to date and
  // skips its lease, so the other refs would still move. Such a ref has
  // moved away from what this run saw: refuse the push before sending it.
  const before = await lsRemote(git, config.remote, sent);
  const skipped = updates.filter((update) => update.next !== update.expected && before.get(update.ref) === update.next);
  if (skipped.length > 0) {
    // Nothing was sent, so nothing moved; a ref already at this run's new value is not this run's own state.
    return {
      result: { ok: false, reason: 'stale', refs: skipped.map((update) => ({ ref: update.ref, message: 'already at the new value, not at the expected one' })) },
      refusal: { refs: changing.map((update) => update.ref), moved: [], output: [], pushed, remoteAfter: held(before), ownState: false },
    };
  }

  const args = ['push', '--atomic', '--porcelain', '--no-verify', config.remote];
  for (const update of updates) args.push(`--force-with-lease=${update.ref}:${update.expected ?? ''}`);
  for (const update of updates) args.push(`${update.next}:${update.ref}`);

  const result = await git.run(args, { okCodes: [0, 1] });
  const stdout = result.stdout.toString('utf8');
  const lines = parsePorcelain(stdout);

  if (result.code === 0) {
    // The local copies are only a record of the last value seen; if they
    // cannot be written the remote still moved, and the next lease built
    // from a stale copy is refused, so the push is still reported as done.
    const input = changing.map((update) => `update ${localRef(config, update.ref)} ${update.next}\n`).join('');
    await git.run(['update-ref', '--stdin'], { input, okCodes: [0, 1, 128] });
    // A ref git reports up to date ('=') already held the new value: another run moved it, not this push.
    const unchanged = new Set(lines.filter((line) => line.flag === '=').map((line) => line.ref));
    logMoves(git, config, changing.map((update) => update.ref).filter((ref) => !unchanged.has(ref)));
    const own = ownPushes.get(git) ?? new Map<string, Oid>();
    for (const update of changing) own.set(update.ref, update.next);
    ownPushes.set(git, own);
    return { result: { ok: true, updated: changing.map((update) => update.ref) } };
  }

  const rejected = lines.filter((line) => line.flag === '!');
  if (rejected.length === 0) throw new GitError(args, result.code, result.stderr);
  // The client refuses a lease it can see is stale ("stale info"); when two
  // pushes pass that check at the same time, the remote's own compare refuses
  // the later one ("atomic transaction failed"). Either way a ref has moved
  // away from its expected value; any other refusal (a hook, missing rights)
  // leaves them where they were. The remote's refs are read after either:
  // they tell another writer's move from a remote that answered git with refs
  // older than this run's last push. The evidence must not turn a lost lease
  // into a failed run: a remote that cannot be read is recorded as null.
  const clientRefused = rejected.some((line) => line.summary.includes('stale info'));
  const remote = clientRefused
    ? await lsRemote(git, config.remote, sent).catch(() => null)
    : await lsRemote(git, config.remote, sent);
  const stale = clientRefused || updates.some((update) => ((remote as Map<string, Oid>).get(update.ref) ?? null) !== update.expected);
  const refused: PushResult = { ok: false, reason: stale ? 'stale' : 'rejected', refs: rejected.map((line) => ({ ref: line.ref, message: line.summary })) };
  if (!stale) return { result: refused };
  // What git reports it updated in the refused push. A ref the remote holds at another value did not move and is
  // not counted (`landedRefs`); nor is any ref when the remote holds every ref of the push at this push's value,
  // since another run that took in the same changes makes the same commits. A push that reports a ref updated is
  // not tried again: its evidence is for a person to read.
  const moved = lines.filter((line) => line.flag !== '!' && line.flag !== '=').map((line) => line.ref);
  return {
    result: refused,
    refusal: {
      refs: changing.map((update) => update.ref),
      moved,
      output: outputLines(stdout, result.stderr),
      pushed,
      remoteAfter: held(remote),
      ownState: moved.length === 0 && (await onlyOwnState(git, updates, remote)),
    },
  };
}

/**
 * Whether the remote holds only this run's own state for every ref of a
 * push: the value this run expected; or, where this working copy's own
 * last push set that value, an earlier commit of it or no ref, as a remote
 * answers for a moment from before that push. Anything else (a ref this run
 * did not push moved back or deleted, a ref moved on), or a remote that could
 * not be read, is another writer's.
 */
async function onlyOwnState(git: Git, updates: readonly RefUpdate[], remote: Map<string, Oid> | null): Promise<boolean> {
  if (remote === null) return false;
  for (const update of updates) {
    const held = remote.get(update.ref) ?? null;
    if (held === update.expected) continue;
    if (update.expected === null || ownPush(git, update.ref) !== update.expected) return false;
    if (held === null) continue;
    // A commit this working copy never had is another writer's; asking about it fails.
    if (!(await isAncestor(git, held, update.expected).catch(() => false))) return false;
  }
  return true;
}

function logRefusal(git: Git, refusal: RefusedPush): void {
  const log = refusals.get(git) ?? [];
  log.push(refusal);
  refusals.set(git, log);
}

/** A push's output as lines: standard output (the porcelain report), then standard error. */
function outputLines(stdout: string, stderr: string): string[] {
  return [...stdout.split('\n'), ...stderr.split('\n')].map((line) => line.trimEnd()).filter((line) => line !== '');
}

interface PorcelainLine {
  flag: string;
  ref: string;
  summary: string;
}

function parsePorcelain(output: string): PorcelainLine[] {
  const lines: PorcelainLine[] = [];
  for (const line of output.split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 3 || (parts[0] as string).length !== 1) continue;
    const refs = parts[1] as string;
    lines.push({ flag: parts[0] as string, ref: refs.slice(refs.lastIndexOf(':') + 1), summary: parts.slice(2).join('\t') });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The `ids` and `uploads` stores

export const IDS_FILE = 'ids.json';
export const UPLOADS_FILE = 'uploads.json';

/**
 * The state's format, in every commit of the `ids` ref: `{ "version": 2 }` since 1.1.0, where folders are pages and
 * a `/` in a title is a character. Version 1.0.x wrote no such file: its documents sit at the top level of their
 * places, titled with their folders' paths, and this version does not read them that way.
 */
export const FORMAT_FILE = 'format.json';
export const STATE_FORMAT = 2;

/**
 * Whether version 1.0.x wrote the state: the `ids` commit has no format file, or, with the `ids` ref lost, the
 * `linear` commit has no format trailer (`FORMAT_TRAILER`).
 */
export async function writtenBy10(git: Git, ids: Oid | null, linear: Oid | null = null): Promise<boolean> {
  if (ids !== null) return (await git.objectInfo(`${ids}:${FORMAT_FILE}`))?.type !== 'blob';
  return linear !== null && !await hasFormatTrailer(git, linear);
}
const UPLOAD_MACS_FILE = 'upload-macs.json';

export interface MarkNotice {
  /** The id of the single comment for this marked episode. */
  id: string;
  kind: 'conflict' | 'blocked';
  /** Hash of the neutral notice text, not document content. */
  bodyHash: string;
  posted: boolean;
}

export interface SuspensionEpisode {
  /** Chosen before the atomic suspension push; the notice writer uses it later. */
  noticeId: string;
  /**
   * Last durable head, as written. The lane reads its bases, and the head they were recorded for, from the signed
   * `LANE_BASES_FILE`; that head stands in for the branch only once GitHub deleted it after merging.
   */
  head?: Oid;
  /**
   * The last head the sync itself pushed on the suspended branch; unlike `head`, a commit someone else pushed there
   * never takes its place. The checks expected of a later head are read down to it, once `pushedMac` proves the sync
   * recorded it (see `PushedKey`).
   */
  pushed?: Oid;
  /** The sync's signature of `pushed` on the suspended branch; a value in any other form is no signature. */
  pushedMac?: string;
  /** Paths of this episode; one entry also holds former names and assets for the lane. */
  paths: string[];
  checks: string[];
  /** Checks of the suspended batch that did not finish in time: a comment written from the episode alone says so. */
  timedOut?: string[];
  /**
   * Someone else's commit on the suspended branch changed this document before the sync pushed over it. Until the
   * episode ends, a reading that converges on the tracked branch's file keeps the document as merged, so that person's
   * edit is not lost. The mark stays with the entry when the document is renamed.
   */
  edited?: true;
  /** The same for other files of the lane, those without an entry of their own (assets): on the lane's first episode. */
  editedFiles?: string[];
  /**
   * The sync's signature of this episode for its document (`PushedKey.episodeMac`), renewed with every lane push. An
   * episode without a valid one (written by someone else, by an earlier version or under another secret) stops the
   * lane while the suspended branch exists; once a person deletes the branch, the sync starts it afresh, keeping only
   * its paths and the record of the last push, and signs that. A value in any other form is no signature. It vouches that the sync wrote the episode
   * as it stands with that push, not where each value came from: the first episode's `paths` hold the whole lane's,
   * those of episodes the sync could not verify included.
   */
  mac?: string;
}

export interface IdEntry {
  /** The Linear document id. */
  id: string;
  /** SHA-256 of the raw Linear content and update time of the recorded version. */
  observedDigest?: string | undefined;
  /** The sync's signature of the observed digest, for this path, document and file version. */
  observedMac?: string | undefined;
  /** Targets introduced as path images in Linear; ordinary links to them must never upload files. */
  plainFiles?: string[];
  /**
   * A checked pull repair, bound to the exact recorded file; Linear still holds the source. `mac` is the sync's
   * signature of it (`PushedKey.repairMac`): a repair without a valid one, in any form, is not the sync's and is never applied.
   */
  pullRewrite?: { source?: Oid; hash: string; observedHash: string; replacement: string; images: Array<{image: number; total: number; line: number}>; mac?: string };
  /**
   * The mdbisync version whose pull last read a suspended document's text from Linear. It is read again when this
   * differs, so a lane an older version captured takes a newer reading.
   */
  capturedWith?: string;
  /** The active hold; retained across renames and captured removals. */
  suspended?: SuspensionEpisode;
  /**
   * First write after release must use this Linear commit as the merge base of `releasePaths`. Used only with
   * `releaseMac`, the sync's signature of the release (`PushedKey.releaseMac`), while `releaseHead`, the tracked head
   * the suspended batch merged as, is on the tracked branch (`release-provenance.ts`).
   */
  releaseBase?: Oid;
  releasePaths?: string[];
  releaseHead?: Oid;
  /** A value in any other form than the sync's signature reads as none. */
  releaseMac?: string;
  /** The document's own decoration while the sync shows a mark. */
  saved?: { icon: string | null; color: string | null; notice?: MarkNotice; hold?: HoldNotice };
  /**
   * Capture took a folder page's Linear text into a `README.md` the record held without a document (left out when it
   * was written): Linear never had git's text, so the merge meets the two as added on both sides, never as a Linear
   * edit of git's. The writer drops it once git's text or a person's resolution is the file's.
   */
  overLeftOut?: true;
  /**
   * With `overLeftOut`: the tracked branch's `README.md` holds conflict markers, which the page cannot show, so the page
   * shows the conflict mark. The writer sets and drops it from the tracked branch's text.
   */
  gitConflict?: true;
}

/**
 * The comment of a suspension episode, beside a conflict or blocked notice:
 * its id is the episode's `noticeId`, and it is resolved when the episode
 * ends, whatever other mark the document shows by then.
 */
export interface HoldNotice {
  id: string;
  /** Hash of the comment text, which names checks and the repository's annotations. */
  bodyHash: string;
  posted: boolean;
  /** Hash of the failure the text describes (its checks and their runs); another failure is read before the text changes. */
  failure?: string;
}

/** Path → Linear document. */
export type IdMap = Map<string, IdEntry>;
/** SHA-256 of a file (lowercase hex) → Linear upload URL. */
export type UploadMap = Map<string, string>;

export async function readIds(git: Git, commit: Oid | null): Promise<IdMap> {
  const data = await readJsonFile(git, commit, IDS_FILE);
  const map: IdMap = new Map();
  for (const [path, value] of Object.entries(data)) {
    if (!isIdEntry(value)) throw new Error(message('state.invalid-path-entry', { file: IDS_FILE }));
    if (typeof value.observedMac !== 'string' || !PUSHED_MAC.test(value.observedMac)) delete value.observedMac;
    map.set(path, value);
  }
  checkUniqueDocumentIds(map);
  return map;
}

function checkUniqueDocumentIds(ids: IdMap, folders: ReadonlyMap<string, FolderEntry> = new Map()): void {
  const seen = new Set<string>();
  for (const [file, entries] of [[IDS_FILE, ids.values()], [FOLDERS_FILE, folders.values()]] as const) {
    for (const entry of entries) {
      if (seen.has(entry.id)) throw new Error(file === FOLDERS_FILE && [...ids.values()].some((other) => other.id === entry.id)
        ? message('state.folder-id-in-ids', {file, ids: IDS_FILE})
        : message('state.duplicate-document-id', {file}));
      seen.add(entry.id);
    }
  }
}

export async function readUploads(git: Git, commit: Oid | null, key: PushedKey): Promise<UploadMap> {
  // A cache written before signing has no MACs. Re-upload its files when needed.
  const [data, macs] = await Promise.all([
    readJsonFile(git, commit, UPLOADS_FILE),
    readJsonFile(git, commit, UPLOAD_MACS_FILE, { optional: true }),
  ]);
  const map: UploadMap = new Map();
  for (const [hash, url] of Object.entries(data)) {
    if (!/^[0-9a-f]{64}$/.test(hash) || typeof url !== 'string') throw new Error(message('state.invalid-entry', { file: UPLOADS_FILE }));
    if (!/^https:\/\/uploads\.linear\.app\//i.test(url) || /[<>\\\s\x00-\x1f\x7f]/u.test(url)) continue;
    if (!key.verifiesUpload(hash, url, macs[hash])) continue;
    map.set(hash, url);
  }
  return map;
}

/**
 * The subject of an `ids` commit made while an initial sync is still
 * writing. Its body names the tracked commit and the sync direction. The
 * sync does not run while `ids` is at such a commit: the map may hold only
 * part of the documents.
 */
export const INITIAL_SYNC_PROGRESS = 'Initial sync in progress: document ids';
export const DIRECTIONS = ['git-to-linear', 'linear-to-git'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export function initialSyncProgressMessage(tracked: Oid, direction: Direction): string {
  return `${INITIAL_SYNC_PROGRESS}\n\nTracked: ${tracked}\nDirection: ${direction}\n`;
}

/** Older progress commits have no direction. */
export function parseInitialSyncProgress(message: string): { tracked: Oid | null; direction: Direction | null } | null {
  const [subject, ...lines] = message.split('\n');
  if (subject !== INITIAL_SYNC_PROGRESS) return null;
  const directions = lines.filter((line) => line.startsWith('Direction:'));
  const direction = directions.length === 1 ? DIRECTIONS.find((value) => directions[0] === `Direction: ${value}`) : undefined;
  return {
    tracked: /^Tracked: ([0-9a-f]{40,64})$/m.exec(message)?.[1] ?? null,
    direction: direction ?? null,
  };
}

/**
 * The progress recorded by an unfinished initial sync, when `commit` records it. Version 1.0.x's progress is none:
 * its documents are titled with their folders' paths, so an initial sync starts over instead of resuming it.
 */
export async function readInitialSyncProgress(git: Git, commit: Oid | null): Promise<ReturnType<typeof parseInitialSyncProgress>> {
  if (commit === null) return null;
  const progress = parseInitialSyncProgress(await showCommit(git, '%B', commit));
  return progress === null || await writtenBy10(git, commit) ? null : progress;
}

/**
 * The subject of a `linear` record made by an initial sync from Linear. That
 * record is the head of a pull request a person merges, since it can remove
 * files; the sync does not run until it is merged.
 */
export const INITIAL_SYNC_FROM_LINEAR_RECORD = "Initial sync from Linear: Linear's state";
/** The title of an initial sync from Linear's pull request, and the subject of its squash merge (with ` (#<n>)`). */
export const INITIAL_SYNC_FROM_LINEAR_TITLE = 'Initial sync from Linear';

/**
 * Whether `commit` is `of` or one of its ancestors, as
 * `git merge-base --is-ancestor` answers: read from the commits through the
 * object reader where it can be, from git otherwise.
 */
export async function isAncestor(git: Git, commit: Oid, of: Oid): Promise<boolean> {
  return await ancestorWithin(git, commit, of) ?? (await git.run(['merge-base', '--is-ancestor', commit, of], { okCodes: [0, 1] })).code === 0;
}

/**
 * An initial record from Linear that changed its parent's tree needs a
 * person's merge. Closing its pull request, deleting its branch or moving
 * that branch elsewhere does not cancel the unmerged record. A record with
 * its parent's tree needed no pull request, so it never waits.
 */
export async function initialPullRequestPending(git: Git, state: { linear: Oid | null; tracked: Oid }): Promise<boolean> {
  return (await pendingInitialRecord(git, state)) !== null;
}

/**
 * The newest initial record from Linear that `linear` holds and the tracked
 * branch has not merged, when it changed its parent's tree; otherwise null.
 * See `pendingInitialRecords`.
 */
export async function pendingInitialRecord(git: Git, state: { linear: Oid | null; tracked: Oid }): Promise<Oid | null> {
  return (await pendingInitialRecords(git, state))[0] ?? null;
}

/**
 * The initial records from Linear that `linear` holds and the tracked branch
 * has not merged, and that changed their parent's tree, newest first. They are
 * found by their place in the history, not by the tip's subject: anyone who
 * may push can add commits to the state refs, so every commit after a record
 * is read, whoever wrote it. Only a merge into the tracked branch, or a new
 * initial sync (whose record starts again from the tracked branch), takes a
 * record out of that history.
 */
export async function pendingInitialRecords(git: Git, state: { linear: Oid | null; tracked: Oid }): Promise<Oid[]> {
  const { linear, tracked } = state;
  if (linear === null) return [];
  const records: Oid[] = [];
  for (const record of await unmergedInitialRecords(git, linear, tracked)) {
    if (await initialRecordChangesParent(git, record)) records.push(record);
  }
  return records;
}

/**
 * The initial records from Linear in the history of `head`, on every parent,
 * that neither the tracked branch nor any of `excluded` holds, newest first.
 */
export async function unmergedInitialRecords(git: Git, head: Oid, tracked: Oid, excluded: readonly Oid[] = []): Promise<Oid[]> {
  const log = await git.text(['log', '--format=%H %s', '--fixed-strings', `--grep=${INITIAL_SYNC_FROM_LINEAR_RECORD}`, head, '--not', tracked, ...excluded]);
  const records: Oid[] = [];
  for (const line of log.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0 && line.slice(space + 1) === INITIAL_SYNC_FROM_LINEAR_RECORD) records.push(line.slice(0, space));
  }
  return records;
}

/** A parentless initial record also needs a person's approval. */
export async function initialRecordChangesParent(git: Git, record: Oid): Promise<boolean> {
  const parent = await git.run(['rev-parse', '--verify', '--quiet', `${record}^1`], { okCodes: [0, 1] });
  if (parent.code !== 0) return true;
  return (await git.run(['diff', '--quiet', parent.stdout.toString('utf8').trim(), record], { okCodes: [0, 1] })).code === 1;
}

export interface CommitStateOptions {
  /** The commit message; a reader can tell a run's progress commits from its final one by it. */
  message?: string;
  /** Commit even when the file is unchanged, so the new message is recorded. */
  always?: boolean;
}

/**
 * Ids chosen for documents not created yet, by path: a file left out while
 * writing keeps the id other documents already link to, so the next run
 * creates it under that id. Kept beside `ids.json`, never in it: every
 * entry there is a synchronized path with a document.
 */
export const RESERVED_IDS_FILE = 'reserved-ids.json';
export type ReservedIds = Map<string, string>;

export function readReservedIds(git: Git, commit: Oid | null): Promise<ReservedIds> {
  return readStringMap(git, commit, RESERVED_IDS_FILE);
}

/**
 * Ids a path's document did not get, by id: the id reserved for a new
 * document that Linear already gave another one (its create landed with the
 * answer lost, and a person then trashed, archived or retitled it), so the
 * document was created under a new id. Documents written before may still
 * link the old id. Kept until every document that links the path has been
 * written with the new one.
 */
export const SUPERSEDED_IDS_FILE = 'superseded-ids.json';
export type SupersededIds = Map<string, string>;

export function readSupersededIds(git: Git, commit: Oid | null): Promise<SupersededIds> {
  return readStringMap(git, commit, SUPERSEDED_IDS_FILE);
}

/**
 * Pages a run took to the top level of their place, out of the way of a deeper move, by id, with the parent each
 * had: recorded before the move, so the next capture reads such a page, while it is still at the top level, as
 * under that parent, never as moved by a person. The run that puts a page back drops its entry.
 */
export const PARKED_FILE = 'parked.json';
export type ParkedPages = Map<string, string>;

export function readParked(git: Git, commit: Oid | null): Promise<ParkedPages> {
  return readStringMap(git, commit, PARKED_FILE);
}

/**
 * Parent documents of folders without a text, by repository folder path (no trailing slash). A folder with a
 * `README.md` (or a sibling `dir.md`) keeps its parent's id in `ids.json` under that file; one without gets a
 * parent whose text Linear alone holds, so its id lives here. Kept beside `ids.json`, never in it: every entry
 * there is a file. A document id is in one of the two at most.
 */
export const FOLDERS_FILE = 'folders.json';

export interface FolderEntry {
  /** The Linear document id of the folder's parent document. */
  id: string;
}

/** Repository folder path → its parent document. */
export type FolderIds = Map<string, FolderEntry>;

/** The folders' parent documents; empty when the commit does not have the file. */
export async function readFolders(git: Git, commit: Oid | null): Promise<FolderIds> {
  const folders: FolderIds = new Map();
  // A malformed file is damaged state: reading it as empty would forget the folders' parents and create them again.
  const data = await readJsonFile(git, commit, FOLDERS_FILE, { missingAsEmpty: true });
  for (const [folder, value] of Object.entries(data)) {
    const id = (value as { id?: unknown } | null)?.id;
    if (!isFolderPath(folder) || typeof id !== 'string' || id === '') throw new Error(message('state.invalid-entry', { file: FOLDERS_FILE }));
    folders.set(folder, { id });
  }
  checkUniqueDocumentIds(new Map(), folders);
  return folders;
}

/** A relative repository folder path: no leading or trailing `/`, no empty, `.` or `..` part, no backslash. */
function isFolderPath(folder: string): boolean {
  return folder !== '' && !folder.includes('\\') && !folder.includes('\0') && folder.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** A JSON object of non-empty strings beside `ids.json`; empty when the commit does not have the file. */
async function readStringMap(git: Git, commit: Oid | null, file: string): Promise<Map<string, string>> {
  if (commit === null) return new Map();
  if (await git.readBlob(`${commit}:${file}`) === null) return new Map();
  const data = await readJsonFile(git, commit, file);
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== 'string' || value === '') throw new Error(message('state.invalid-entry', { file }));
    map.set(key, value);
  }
  return map;
}

/**
 * In a progress commit only: for each document the unfinished initial sync
 * wrote, the SHA-256 (lowercase hex) of the text it sent. A resumed run
 * skips a document whose text has the same hash, whatever form Linear
 * stored it in, when `WRITTEN_MACS_FILE` holds a valid signature of that
 * receipt; without one, only when the document holds the text.
 */
export const WRITTEN_FILE = 'written.json';

/**
 * In a progress commit only: by path, the sync's signature of the write
 * receipt (`PushedKey.writtenMac`), checked where it is used. A receipt
 * without a valid one is not the sync's own.
 */
export const WRITTEN_MACS_FILE = 'written-macs.json';

/** The signatures as written; an entry or file in any other form counts as none, so its receipts are only unsigned. */
export async function readWrittenMacs(git: Git, commit: Oid | null): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const read = commit === null ? null : await git.readBlob(`${commit}:${WRITTEN_MACS_FILE}`);
  if (read === null) return map;
  let data: unknown;
  try {
    data = JSON.parse(read.toString('utf8'));
  } catch {
    return map;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return map;
  for (const [path, mac] of Object.entries(data)) if (typeof mac === 'string' && PUSHED_MAC.test(mac)) map.set(path, mac);
  return map;
}

export async function readWrittenHashes(git: Git, commit: Oid | null): Promise<Map<string, string>> {
  if (commit === null) return new Map();
  if (await git.readBlob(`${commit}:${WRITTEN_FILE}`) === null) return new Map();
  const data = await readJsonFile(git, commit, WRITTEN_FILE);
  const map = new Map<string, string>();
  for (const [path, hash] of Object.entries(data)) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(message('state.invalid-entry', { file: WRITTEN_FILE }));
    map.set(path, hash);
  }
  return map;
}

/**
 * The last head the sync itself pushed on the sync branch, kept beside
 * `ids.json` with the sync's signature (see `PushedKey`). Only the sync's own
 * push sets it, so a commit someone else pushed there never takes its place:
 * the checks expected of a later head are read down to it.
 */
export const SYNC_PUSHED_FILE = 'sync-pushed.json';

/**
 * The record `SYNC_PUSHED_FILE` holds, as written: its signature is checked
 * where it is used (`PushedKey.verified`). None when the commit does not have the file.
 */
export async function readSyncPushed(git: Git, commit: Oid | null): Promise<PushedRecord | undefined> {
  if (commit === null) return undefined;
  const read = await git.readBlob(`${commit}:${SYNC_PUSHED_FILE}`);
  if (read === null) return undefined;
  let data: { head?: unknown; mac?: unknown } | null;
  try {
    data = JSON.parse(read.toString('utf8')) as { head?: unknown; mac?: unknown } | null;
  } catch {
    throw new Error(message('state.invalid-json', { file: SYNC_PUSHED_FILE, commit }));
  }
  const head = data?.head;
  if (typeof head !== 'string' || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error(message('state.invalid-entry', { file: SYNC_PUSHED_FILE }));
  // A signature in any other form is no signature: the record counts as none where it is used.
  const mac = data?.mac;
  return typeof mac === 'string' && PUSHED_MAC.test(mac) ? { head, mac } : { head };
}

/**
 * The suspended lane's merge bases for its head, kept beside `ids.json` with the sync's signature
 * (`PushedKey.laneBases`). Only the sync's own lane push sets it; the lane reads its bases from here, never from the
 * trailers of commits on the branch, which anyone who may push there can write.
 */
export const LANE_BASES_FILE = 'lane-bases.json';

const STATE_OID = /^[0-9a-f]{40,64}$/;
const LANE_BASES_BYTES = 4096;

/**
 * The record `LANE_BASES_FILE` holds, as written: its signature is checked where it is used
 * (`PushedKey.verifiedLaneBases`). None when the commit does not have the file, or holds it in any other form.
 */
export async function readLaneBases(git: Git, commit: Oid | null): Promise<LaneBasesRecord | undefined> {
  let data: unknown;
  try {
    // A record is a few hundred bytes: a larger file is no record, and is never read whole.
    const read = commit === null ? null : await git.readBlob(`${commit}:${LANE_BASES_FILE}`, LANE_BASES_BYTES);
    if (read === null) return undefined;
    data = JSON.parse(read.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof GitOutputLimitError) return undefined;
    throw error;
  }
  const record = data as { head?: unknown; bases?: { tracked?: unknown; linear?: unknown; view?: unknown } | null; mac?: unknown } | null;
  const oid = (value: unknown): value is Oid => typeof value === 'string' && STATE_OID.test(value);
  if (record === null || typeof record !== 'object' || !oid(record.head)) return undefined;
  const bases = record.bases;
  if (bases === null || typeof bases !== 'object' || !oid(bases.tracked) || !oid(bases.linear) || (bases.view !== undefined && !oid(bases.view))) return undefined;
  return {
    head: record.head,
    bases: { tracked: bases.tracked, linear: bases.linear, ...(bases.view === undefined ? {} : { view: bases.view }) },
    ...(typeof record.mac === 'string' ? { mac: record.mac } : {}),
  };
}

/**
 * Commits the id map (and, when there are any, the reserved ids, the
 * superseded ids, the written hashes and their signatures, and the sync branch's pushed head) on
 * top of `parent`. Returns `parent` when nothing changed, unless `always`.
 * `syncPushed` records the head the sync pushes on the sync branch together
 * with this commit, signed; left out, the record `parent` holds is kept as it is. `laneBases` does the same for the
 * suspended lane's bases (`LANE_BASES_FILE`); null drops them. `folders` replaces the folders' parent documents
 * (`FOLDERS_FILE`), empty drops the file; left out, the folders `parent` holds are kept. A document id may be in
 * `ids` or in `folders`, never both: a writer that moves a folder's id into `ids` (the folder gained a text) passes
 * `folders` without it in the same call.
 */
export async function commitIds(
  git: Git,
  parent: Oid | null,
  ids: IdMap,
  identity: CommitIdentity,
  options: CommitStateOptions & { sign?: CommitSpec['sign']; reserved?: ReadonlyMap<string, string>; superseded?: ReadonlyMap<string, string>; written?: ReadonlyMap<string, string>; writtenMacs?: ReadonlyMap<string, string>; syncPushed?: PushedRecord; laneBases?: LaneBasesRecord | null; folders?: ReadonlyMap<string, FolderEntry>; parked?: ReadonlyMap<string, string> } = {},
): Promise<Oid> {
  const folders = options.folders ?? await readFolders(git, parent);
  const parked = options.parked ?? await readParked(git, parent);
  // Written only in the form `readFolders` reads back, so a later commit that keeps them does not fail.
  for (const [folder, entry] of folders) if (!isFolderPath(folder) || entry.id === '') throw new Error(message('state.invalid-entry', { file: FOLDERS_FILE }));
  checkUniqueDocumentIds(ids, folders);
  const entries = [...ids.entries()].sort(([a], [b]) => compareStrings(a, b));
  const data = Object.fromEntries(entries.map(([path, entry]) => [path, entry]));
  const files = new Map<string, unknown>([[IDS_FILE, data], [FORMAT_FILE, { version: STATE_FORMAT }]]);
  const sorted = (map: ReadonlyMap<string, string>) => Object.fromEntries([...map.entries()].sort(([a], [b]) => compareStrings(a, b)));
  if (options.reserved !== undefined && options.reserved.size > 0) files.set(RESERVED_IDS_FILE, sorted(options.reserved));
  if (options.superseded !== undefined && options.superseded.size > 0) files.set(SUPERSEDED_IDS_FILE, sorted(options.superseded));
  if (options.written !== undefined && options.written.size > 0) files.set(WRITTEN_FILE, sorted(options.written));
  if (options.writtenMacs !== undefined && options.writtenMacs.size > 0) files.set(WRITTEN_MACS_FILE, sorted(options.writtenMacs));
  if (parked.size > 0) files.set(PARKED_FILE, sorted(parked));
  if (folders.size > 0) files.set(FOLDERS_FILE, Object.fromEntries([...folders.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([folder, entry]) => [folder, { id: entry.id }])));
  const syncPushed = options.syncPushed ?? await readSyncPushed(git, parent);
  if (syncPushed !== undefined) files.set(SYNC_PUSHED_FILE, syncPushed.mac === undefined ? { head: syncPushed.head } : { head: syncPushed.head, mac: syncPushed.mac });
  const laneBases = options.laneBases === undefined ? await readLaneBases(git, parent) : options.laneBases;
  if (laneBases !== undefined && laneBases !== null) files.set(LANE_BASES_FILE, laneBases);
  return commitJsonFiles(git, parent, files, options.message ?? 'Update document ids', identity, options.always === true, options.sign);
}

/**
 * The upload cache was lost and is being filled again: the sync writes every
 * document that links a file with fresh uploads until a run has done them
 * all. The cache's commit messages carry it, so a run that stops partway
 * leaves it to the next: the latest of these two subjects says which.
 */
export const UPLOADS_REBUILDING = 'Upload cache lost: uploading again';
export const UPLOADS_REBUILT = 'Upload cache uploaded again';

/** Whether the upload cache is being filled again: it does not exist, or its latest rebuild mark is the start. */
export async function uploadsRebuilding(git: Git, commit: Oid | null): Promise<boolean> {
  if (commit === null) return true;
  const subject = await git.text(['log', '-1', '--format=%s', '--fixed-strings', `--grep=${UPLOADS_REBUILDING}`, `--grep=${UPLOADS_REBUILT}`, commit]);
  return subject.trim() === UPLOADS_REBUILDING;
}

/** Commits the upload cache on top of `parent`. Returns `parent` when nothing changed, unless `always`. */
export function commitUploads(git: Git, parent: Oid | null, uploads: UploadMap, identity: CommitIdentity, key: PushedKey, options: CommitStateOptions = {}): Promise<Oid> {
  const entries = [...uploads.entries()].sort(([a], [b]) => compareStrings(a, b));
  const data = Object.fromEntries(entries);
  const macs = Object.fromEntries(entries.map(([hash, url]) => [hash, key.uploadMac(hash, url)]));
  const files = new Map([[UPLOADS_FILE, data]]);
  if (entries.length > 0) files.set(UPLOAD_MACS_FILE, macs);
  return commitJsonFiles(git, parent, files, options.message ?? 'Update upload cache', identity, options.always === true);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isIdEntry(value: unknown): value is IdEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== 'string' || entry.id === '') return false;
  if (entry.observedDigest !== undefined && (typeof entry.observedDigest !== 'string' || !/^[0-9a-f]{64}$/.test(entry.observedDigest))) return false;
  if (entry.plainFiles !== undefined && (!Array.isArray(entry.plainFiles) || !entry.plainFiles.every(path => typeof path === 'string'))) return false;
  if (entry.releasePaths !== undefined && (!Array.isArray(entry.releasePaths) || !entry.releasePaths.every((path) => typeof path === 'string'))) return false;
  if (entry.capturedWith !== undefined && typeof entry.capturedWith !== 'string') return false;
  if (entry.overLeftOut !== undefined && entry.overLeftOut !== true) return false;
  if (entry.gitConflict !== undefined && entry.gitConflict !== true) return false;
  if (entry.releaseBase !== undefined && (typeof entry.releaseBase !== 'string' || !/^[0-9a-f]{40,64}$/.test(entry.releaseBase))) return false;
  if (entry.suspended !== undefined) {
    const episode = entry.suspended as SuspensionEpisode | null;
    if (episode === null || typeof episode !== 'object' || typeof episode.noticeId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(episode.noticeId)
      || (episode.head !== undefined && (typeof episode.head !== 'string' || !/^[0-9a-f]{40,64}$/.test(episode.head)))
      || (episode.pushed !== undefined && (typeof episode.pushed !== 'string' || !/^[0-9a-f]{40,64}$/.test(episode.pushed)))
      || !Array.isArray(episode.paths) || !episode.paths.every((path) => typeof path === 'string')
      || !Array.isArray(episode.checks) || !episode.checks.every((name) => typeof name === 'string')
      || (episode.timedOut !== undefined && (!Array.isArray(episode.timedOut) || !episode.timedOut.every((name) => typeof name === 'string')))
      || (episode.edited !== undefined && episode.edited !== true)
      || (episode.editedFiles !== undefined && (!Array.isArray(episode.editedFiles) || !episode.editedFiles.every((path) => typeof path === 'string')))) return false;
  }
  if (entry.pullRewrite !== undefined) {
    const repair = entry.pullRewrite as IdEntry['pullRewrite'];
    if (repair === null || typeof repair !== 'object' || !/^[0-9a-f]{64}$/.test(repair.hash)
      || (repair.source !== undefined && (typeof repair.source !== 'string' || !/^[0-9a-f]{40,64}$/.test(repair.source)))
      || !/^[0-9a-f]{64}$/.test(repair.observedHash)
      || typeof repair.replacement !== 'string'
      || !Array.isArray(repair.images) || !repair.images.every(image => image !== null && typeof image === 'object' && [image.image, image.total, image.line].every(value => Number.isSafeInteger(value) && value > 0))) return false;
  }
  if (entry.saved === undefined) return true;
  const saved = entry.saved as Record<string, unknown> | null;
  return (
    typeof saved === 'object' &&
    saved !== null &&
    (saved.icon === null || typeof saved.icon === 'string') &&
    (saved.color === null || typeof saved.color === 'string') &&
    (saved.notice === undefined || isMarkNotice(saved.notice)) &&
    (saved.hold === undefined || isHoldNotice(saved.hold))
  );
}

function isHoldNotice(value: unknown): value is HoldNotice {
  if (typeof value !== 'object' || value === null) return false;
  const notice = value as Record<string, unknown>;
  return typeof notice.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(notice.id)
    && typeof notice.bodyHash === 'string' && /^[0-9a-f]{64}$/.test(notice.bodyHash)
    && typeof notice.posted === 'boolean'
    && (notice.failure === undefined || (typeof notice.failure === 'string' && /^[0-9a-f]{64}$/.test(notice.failure)));
}

function isMarkNotice(value: unknown): value is MarkNotice {
  if (typeof value !== 'object' || value === null) return false;
  const notice = value as Record<string, unknown>;
  return typeof notice.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(notice.id)
    && (notice.kind === 'conflict' || notice.kind === 'blocked')
    && typeof notice.bodyHash === 'string' && /^[0-9a-f]{64}$/.test(notice.bodyHash)
    && typeof notice.posted === 'boolean';
}

/**
 * A state file as a JSON object. `optional` reads a missing or malformed file as empty; `missingAsEmpty` reads only
 * a missing one as empty and refuses a malformed one, for a file whose loss would make the sync forget ids.
 */
async function readJsonFile(git: Git, commit: Oid | null, file: string, options: { optional?: boolean; missingAsEmpty?: boolean } = {}): Promise<Record<string, unknown>> {
  if (commit === null) return {};
  // A state commit without its file is damaged state, not an empty map:
  // reading it as empty would make the sync forget every id.
  const blob = await git.readBlob(`${commit}:${file}`);
  if (blob === null) {
    if (options.optional || options.missingAsEmpty) return {};
    throw new Error(message('state.file-missing', { file, commit }));
  }
  let data: unknown;
  try {
    data = JSON.parse(blob.toString('utf8'));
  } catch {
    if (options.optional) return {};
    throw new Error(message('state.invalid-json', { file, commit }));
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    if (options.optional) return {};
    throw new Error(message('state.not-object', { file, commit }));
  }
  return data as Record<string, unknown>;
}

/** Commits a tree of exactly these JSON files. */
function commitJsonFiles(
  git: Git,
  parent: Oid | null,
  files: ReadonlyMap<string, unknown>,
  message: string,
  identity: CommitIdentity,
  always = false,
  sign?: CommitSpec['sign'],
): Promise<Oid> {
  return commitTree(git, {
    parents: parent === null ? [] : [parent],
    base: null,
    changes: new Map([...files].map(([file, data]) => [file, `${JSON.stringify(data, null, 2)}\n`])),
    message,
    identity,
    skipIfUnchanged: !always,
    ...(sign === undefined ? {} : { sign }),
  });
}

// ---------------------------------------------------------------------------
// Reading files of a commit

export type FileRead =
  | { ok: true; content: Buffer; lfs: boolean }
  | { ok: false; reason: string };

/**
 * Reads files of `commit` by path. Files stored in LFS are downloaded, and
 * only those asked for. A file that is missing, not a regular file, or whose
 * LFS object cannot be read gets `ok: false` with the reason; the others are
 * still read. On a host where git-lfs does not run, a read from LFS throws
 * `GitLfsMissingError` instead (`lfsReader`).
 */
export async function readFiles(git: Git, config: StateConfig, commit: Oid, paths: readonly string[]): Promise<Map<string, FileRead>> {
  const wanted = new Set(paths);
  const entries = new Map<string, TreeEntry>();
  for (const entry of await listTree(git, commit)) if (wanted.has(entry.path)) entries.set(entry.path, entry);

  const result = new Map<string, FileRead>();
  const blobs = await readBlobs(
    git,
    [...entries.values()].filter((entry) => entry.type === 'blob').map((entry) => entry.oid),
  );
  const pointers = new Map<string, { pointer: LfsPointer; path: string }>();
  for (const path of wanted) {
    const entry = entries.get(path);
    if (entry === undefined) {
      result.set(path, { ok: false, reason: 'not in the tree' });
      continue;
    }
    if (entry.type !== 'blob' || entry.mode === '120000') {
      result.set(path, { ok: false, reason: 'not a regular file' });
      continue;
    }
    const blob = blobs.get(entry.oid) as Buffer;
    const pointer = parseLfsPointer(blob);
    if (pointer === null) result.set(path, { ok: true, content: blob, lfs: false });
    else if (!pointers.has(entry.oid)) pointers.set(entry.oid, { pointer, path });
  }

  // Keyed by the pointer file itself, so files with identical pointers share
  // one read and any pointer that differs (size, extensions) is checked on
  // its own. Objects already downloaded are read from the local LFS store.
  const lfs = new Map<Oid, LfsReadResult>();
  if (pointers.size > 0) {
    const read = await lfsReader(git, lfsRemote(config));
    const items = [...pointers.entries()];
    const results = await mapLimit(items, 4, ([, item]) => read(item.pointer, item.path));
    items.forEach(([pointerBlob], index) => lfs.set(pointerBlob, results[index] as LfsReadResult));
  }
  for (const path of wanted) {
    if (result.has(path)) continue;
    const read = lfs.get((entries.get(path) as TreeEntry).oid) as LfsReadResult;
    result.set(path, read.ok ? { ok: true, content: read.content, lfs: true } : read);
  }
  return new Map([...wanted].map((path) => [path, result.get(path) as FileRead]));
}
