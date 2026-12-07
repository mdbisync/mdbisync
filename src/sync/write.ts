// Steps 3 to 5 of a sync run: the tracked branch's changes go to Linear.
//
// 3. Merge the tracked branch into the `linear` tip locally (merge.ts).
// 4. Write: for each document the merge result changes, read it again; if
//    Linear still holds what the `linear` tip says it holds, write the
//    change (content, title, project or team in one request), create the
//    new documents and trash the removed ones. A document a person changed
//    since the capture is skipped: the next run captures that edit and
//    merges again.
// 5. Record: commit what Linear returned. When every change was made, the
//    commit merges the tracked branch (parents: `linear` tip, tracked
//    branch), so the merge base moves forward; otherwise it is an ordinary
//    commit on the `linear` tip that keeps the skipped documents as Linear
//    holds them. `linear`, `ids` and `uploads` move in one atomic push.
//
// A run that stops (rate limit, low budget, a rejected write) records what
// it wrote in an ordinary commit; the next run merges again and writes the
// rest. A run that dies after writing and before recording heals itself:
// the next capture reads the written documents, whose text equals the
// tracked branch, and a document created without its id recorded is
// adopted by its title.

import { type ContainerCapacity, assessCapacity, capacityBlocked, containerKey, readContainerDocuments } from '../run/capacity.ts';
import { createPendingProjects } from '../setup/linear.ts';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { documentPath, isUntitled, keptPath, titleFolder, titleNamesFile } from './paths.ts';
import { fixText, joinFile, sameAsLinear, splitFile } from '../format/index.ts';
import { MarkdownLimitError } from '../format/markdown.ts';
import { type DocumentPatch, type LinearClient, type LinearDocument, DocumentTooLongError, LinearCreateEditedError, LinearError, LinearStoppedError, describeLinearError, lengthRefusal } from '../linear/index.ts';
import { MAX_LEVELS, type Place, generatedHeading, isGeneratedHeading, levelUnder, nearestZone, placeOf } from '../mapping/index.ts';
import { PageTree } from './depth.ts';
import { type RunContext } from '../run/preflight.ts';
import { projectKey } from '../setup/index.ts';
import { type FailedWrite, type InitialSyncPlan, type LeftOutAtWrite, type WriteStop, keptAnnotationsTrailers, placeId, readKeptAnnotations } from '../initial-sync/index.ts';
import { unchangedSince } from '../initial-sync/run.ts';
import { type BodyTransform, LeaveOutError, restoreWrittenBody, transformBody } from '../initial-sync/transform.ts';
import { linkDestinations, resolveRelative } from '../initial-sync/links.ts';
import { UPLOAD_TOO_LARGE, UPLOAD_UNREADABLE } from '../initial-sync/uploads.ts';
import { unverifiedPaths } from './head-check.ts';
import {
  type CommitIdentity,
  type FolderIds,
  type Git,
  type IdEntry,
  type IdMap,
  type Oid,
  type PushedRecord,
  type RefUpdate,
  type StateConfig,
  type StateSnapshot,
  commitIds,
  commitTree,
  commitUploads,
  pushAtomic,
  listTree,
  readBlobs,
  readFolders,
  readIds,
  isAncestor,
  readParked,
  readReservedIds,
  readSupersededIds,
  readUploads,
  UPLOADS_REBUILT,
  uploadsRebuilding,
  stateRef,
  branchRef,
  signIdsTrailers,
  signObservation,
} from '../state/index.ts';
import { type Checkpoint, checkpoint as testCheckpoint, testPlacementLimit, testStopAfterDocuments } from '../test-hooks.ts';
import { nameFixingHooks } from './fix-hooks.ts';
import { type CreateChange, type Decided, type DocumentChange, type KeepChange, type SideFile, type TrashChange, alreadyMerged, changePath, mergedInitialRecord, filesOf, knownIdLookup, lastSynchronized, renamesBetween, tipLeftOut, mergeLocally } from './merge.ts';
import { addRecordedPlainFiles, provenanceKnownTrailers, provenanceUnknownPathTrailer, readProvenanceHolds, signRepair, signedRepair, signedRepairs } from './pull-repairs.ts';
import { clearRelease, dropUnverifiedReleases } from './release-provenance.ts';
import { type ConflictNotices, type MarkOptions, heldGitConflict, noConflictNotices, reconcileDocumentMark, releasedHold } from './marks.ts';
import { stableId } from './stable-id.ts';
import { listPaths } from '../state/objects.ts';
import { pathLinks } from '../initial-sync/provenance.ts';
import { suspendedPaths } from './suspended.ts';
import { matchesObservedBody, matchesVerifiedObservedBody, observedBlobs, observedDigest, observedFields, recordedTrailers, verifiedObservedDigest } from './recorded.ts';
import { message } from '../messages.ts';
import { MIGRATION_STEPS_PER_RUN, type MigrationCounts, migrationCounts } from './nesting-migration.ts';
import { type PlacementRun, emptyPlacementRun, planPlacement, runPlacement, sameAsCaptured, suffixedFolder } from './placement.ts';
import { type FileLeftOutRule, type SkipReason, type WriteCode } from '../codes.ts';

export const MERGE_RECORD_MESSAGE = "Sync: Linear's state after taking in the tracked branch";
export const PARTIAL_RECORD_MESSAGE = "Sync: Linear's state, part of the tracked branch taken in";
export const IDS_MESSAGE = 'Sync: document ids';

export interface WriteOptions {
  documentCap?: number | undefined;
  /**
   * The containers' documents as this run's capture listed them, by
   * `containerKey`. Used only for the capacity report of a run that can
   * write nothing: one whose tracked branch already holds `linear`, or one
   * that `writesNothing` finds (its merge result is the tree Linear holds
   * already, and no upload rebuild, hold release or relink is due). Every
   * other run lists the containers again.
   */
  containers?: Map<string, LinearDocument[]> | undefined;
  config: StateConfig;
  /**
   * The sync branch does not exist after step 2: the record creates it at the new `linear` tip, in the same push, so
   * it follows `linear` from the first record on (a missing branch then means a person deleted it).
   */
  createSyncBranch?: boolean;
  /** The state refs after capture: the expected old values of this step's push. */
  state: StateSnapshot;
  /**
   * Makes fresh body transforms. The write set turns the merge result's
   * files into what is written. Comparison sets detect linked file changes
   * and changes in Linear since capture, without uploading.
   */
  transforms?: () => readonly BodyTransform[];
  identity?: CommitIdentity;
  /** Stop after this many written documents, as if the budget ran low; the test hook's value by default. */
  stopAfterDocuments?: number | undefined;
  checkpoint?: (name: Checkpoint) => Promise<void>;
  /** The client-chosen id of a new document. */
  newId?: () => string;
  /** The documents as this run's capture read them, by id: a removed document changed since then is not restored. */
  captured?: ReadonlyMap<string, LinearDocument>;
  /** Documents capture could not take into Git. */
  blockedIds?: ReadonlySet<string>;
  /** Documents capture left out or blocked this run: Git does not hold them as Linear does, so they are not corrected. */
  unacceptedIds?: ReadonlySet<string>;
}

export type { SkipReason } from '../codes.ts';

export interface WriteResult {
  capacity?: ContainerCapacity[];
  /** Every change was made (or, for a new document, left out for an oversized file or a confirmed missing LFS object) and recorded with a merge commit, or there was nothing to take in. */
  complete: boolean;
  /** Something was written to Linear or a state ref moved. */
  changed: boolean;
  /** The run went on from a partial record that an earlier run left on `linear`. */
  resumed: boolean;
  code?: WriteCode;
  /** Content written to existing documents (a rename or move may come with it). */
  updated: string[];
  /** Documents renamed (new title) or moved to another project or team: from → to. */
  relocated: Array<{ from: string; to: string }>;
  created: string[];
  /** Documents of removed files, now in Linear's trash. */
  trashed: string[];
  /** Created by an earlier run that stopped before recording the id; found by title and written. */
  adopted: string[];
  /** Documents Linear removed while git changed their files: restored with the same id and the git text. */
  restored: string[];
  /** Documents whose merged text holds conflict marker paragraphs. */
  conflicts: string[];
  /** Cases the structural conflict rules decided. */
  decided: Decided[];
  skipped: Array<{ path: string; reason: SkipReason }>;
  /** Synchronized files the sync leaves out (lint, title, collisions); their documents stay as they were. */
  leftOut: Array<{ path: string; rules: FileLeftOutRule[]; hooks?: string[] }>;
  /** Left out by a transform while writing. */
  leftOutAtWrite: LeftOutAtWrite[];
  failed: FailedWrite[];
  notAttempted: string[];
  stopped?: WriteStop;
  /**
   * The longest time, in milliseconds, between a document's re-read and the
   * answer to its write (an upper bound: the write lands inside it, after
   * any retry); an edit made in Linear inside it can be overwritten (Linear
   * takes writes without a version). Null when no document that was read
   * again was written.
   */
  rereadWindowMs: number | null;
  /** Documents whose conflict notice this step's marks set or resolved. */
  conflictNotices: ConflictNotices;
  /** The placement pass: documents nested under their folders' pages, pages created, what waits. */
  placement?: MigrationCounts;
  record: SyncRecord | null;
  /** The state refs after this step. */
  state: StateSnapshot;
}

export interface SyncRecord {
  commit: Oid;
  kind: 'merge' | 'ordinary';
  parents: Oid[];
}

class StopWriting extends Error {}

/** A state ref moved while the run was writing: another run records first, this one records nothing. */
class StateMovedError extends Error {}

export async function writeTrackedToLinear(context: RunContext, options: WriteOptions): Promise<WriteResult> {
  const { git, fetched, targets, linear } = context;
  const transforms = options.transforms?.() ?? [];
  const tipTransforms = options.transforms?.() ?? [];
  const identity = options.identity ?? context.identity;
  const stopAfter = 'stopAfterDocuments' in options ? options.stopAfterDocuments : testStopAfterDocuments();
  const checkpoint = options.checkpoint ?? ((name: Checkpoint) => testCheckpoint(name));
  const newId = options.newId ?? randomUUID;
  const placementLimit = testPlacementLimit() ?? MIGRATION_STEPS_PER_RUN;
  const expected: StateSnapshot = { ...options.state };
  const tracked = fetched.tracked;
  const linearTip = expected.linear;
  if (linearTip === null) throw new Error(message('sync.write-before-record'));

  const result: WriteResult = {
    complete: false,
    changed: false,
    resumed: await wentOnFromPartial(git, [context.fetched.state.linear, linearTip]),
    updated: [],
    relocated: [],
    created: [],
    trashed: [],
    adopted: [],
    restored: [],
    conflicts: [],
    decided: [],
    skipped: [],
    leftOut: [],
    leftOutAtWrite: [],
    failed: [],
    notAttempted: [],
    rereadWindowMs: null,
    conflictNotices: noConflictNotices(),
    record: null,
    state: { ...expected },
  };
  /** The containers' documents as Linear lists them now; undefined, with the result set, when the listing failed. */
  const readContainers = async (): Promise<Map<string, LinearDocument[]> | undefined> => {
    try {
      return await readContainerDocuments(context);
    } catch (error) {
      if (!(error instanceof LinearError)) throw error;
      result.notAttempted = context.mapping.documents.map((document) => document.path).sort();
      if (error instanceof LinearStoppedError) {
        result.code = 'stopped';
        result.stopped = error.reason;
      } else {
        result.code = 'write-failed';
        result.failed = result.notAttempted.map((path) => ({ path, operation: error.operation, error: describeLinearError(error) }));
      }
      return undefined;
    }
  };
  // The upload cache was lost (or never recorded): each document that links a file is written again with fresh
  // uploads, run after run, until one run has done them all and marks the cache complete.
  const cacheLost = await uploadsRebuilding(git, expected.uploads);
  // Nothing new either right after a person merged an initial sync from Linear unchanged: recording that merge
  // would move `linear` with nothing written (I6). A sync branch GitHub deleted on that merge comes back with the
  // next record, as a branch a person deleted does.
  const ids = await readIds(git, expected.ids);
  // The ids ref is taken as any writer left it: the plain files of the record's history always count.
  await addRecordedPlainFiles(git, ids, linearTip, context.pushedKey);
  // A release chooses the merge base of its paths: only one the sync signed, for a merge the tracked branch holds,
  // does, and no other is written back.
  await dropUnverifiedReleases(git, ids, context.pushedKey, tracked);
  // Only a repair the sync signed is one (`signedRepair`): it alone vouches for a held text or makes its document
  // wait for its merge. Capture, earlier in the run, reads the document of any other again and records its repair anew.
  const signedIds = signedRepairs(ids, context.pushedKey);
  const frozen = suspendedPaths(ids);
  const plainFiles = new Map([...ids].map(([path, entry]) => [path, new Set(entry.plainFiles ?? [])]));
  const holds = await readProvenanceHolds(git, linearTip, context.pushedKey);
  const releasing = [...ids.values()].some((entry) => entry.releaseBase !== undefined);
  for (const [path, entry] of ids) if (entry.suspended !== undefined) result.skipped.push({ path, reason: 'suspended' });
  const nothingNew = (await alreadyMerged(git, linearTip, tracked)) || (await mergedInitialRecord(git, linearTip, tracked));
  // A file an earlier release left out for a construct Linear drops is written now, though nothing else changed.
  const tip = nothingNew && !releasing ? await tipLeftOut(git, linearTip, linear.facts) : undefined;
  if (tip !== undefined && tip.writable.length === 0 && !cacheLost) {
    // Nothing to write, but the files left out stay left out: the report names them on every run, not only on
    // the run that first met them. The `linear` tip holds what a merge would give.
    result.leftOut = tip.leftOut;
    await nameFixingHooks(git, tracked, result.leftOut);
    // The capacity report can use this run's earlier listing.
    const containers = options.containers ?? await readContainers();
    if (containers === undefined) return result;
    result.capacity = assessCapacity(context, containers, [], options.documentCap);
    if (capacityBlocked(result.capacity)) {
      result.code = 'container-cap';
      return result;
    }
    result.changed = await createPendingProjects(linear, targets);
    result.complete = true;
    return result;
  }

  // Step 3.
  const reserved = await readReservedIds(git, expected.ids);
  const supersededBefore = await readSupersededIds(git, expected.ids);
  const knownId = knownIdLookup(git, expected.ids, ids);
  const keptAnnotations = await readKeptAnnotations(git, expected.ids);
  const merge = await mergeLocally(git, linearTip, tracked, signedIds, linear.facts, { knownId, keptAnnotations });
  // The tracked branch has nothing new: only the documents the cache rebuild relinks, and the files an earlier
  // release left out, are written.
  if (tip !== undefined) {
    const writable = new Set(tip.writable);
    const kept = merge.changes.filter((change) => (change.kind === 'keep' && writable.has(change.to)) || (change.kind === 'create' && writable.has(change.path)));
    merge.changes.splice(0, merge.changes.length, ...kept);
  }
  // Frozen paths remain exactly as capture left them, including deletes and renames.
  const pendingRepairs = new Set<string>();
  for (const [path, entry] of signedIds) {
    if (entry.pullRewrite?.source === undefined || frozen.has(path)) continue;
    if (!(await isAncestor(git, entry.pullRewrite.source, tracked)) || !(await repairMerged(git, entry.pullRewrite.source, tracked, path, entry.pullRewrite.replacement))) {
      pendingRepairs.add(path);
      result.skipped.push({path, reason: 'pull-repair-pending'});
    }
  }
  merge.changes = merge.changes.filter((change) => !pathsOf(change).some((path) => frozen.has(path) || pendingRepairs.has(path)));
  merge.unchanged = merge.unchanged.filter((change) => !frozen.has(change.from) && !frozen.has(change.to) && !pendingRepairs.has(change.from) && !pendingRepairs.has(change.to));
  result.leftOut = merge.leftOut;
  await nameFixingHooks(git, tracked, result.leftOut);
  // Anything from here may write (linked-file changes are found later too): capacity, adoption and
  // reserved ids are decided on the containers as Linear lists them now, not as capture saw them. A run
  // that can write nothing (`writesNothing`) takes capture's listing for its capacity report, as a run
  // with nothing new does.
  const containerListing = (await writesNothing() ? options.containers : undefined) ?? await readContainers();
  if (containerListing === undefined) return result;
  // A separate const: the hoisted `adoptableDocuments` below does not see the narrowing above.
  const containers: Map<string, LinearDocument[]> = containerListing;
  /** The documents Linear lists in the configured places now, trash and archive included. */
  const inPlaces = new Map([...containers.values()].flat().map((document) => [document.id, document]));
  // The placement pass is planned on that listing: which documents go under which folder's page, and the
  // pages to create for folders without a text. It runs before the ordinary writes.
  /** Each parent folder's text file, and back, in repository paths. */
  const folderTexts = new Map<string, string>();
  for (const [zone, nesting] of merge.resultNesting) {
    for (const parent of nesting.folders) if (parent.text !== undefined) folderTexts.set(inZoneOf(zone, parent.folder), inZoneOf(zone, parent.text));
  }
  const textFolders = new Map([...folderTexts].map(([folder, text]) => [text, folder]));
  const folders = await readFolders(git, expected.ids);
  const nextFolders: FolderIds = new Map(folders);
  /** The merge result's parent folders, with their text files, in repository paths. */
  const resultFolders = parentFolders(merge.resultNesting);
  /** A README that annotates its folder (maps it to a project or team), on either side: not a page's text. */
  const annotationReadme = (path: string) => {
    const folder = path === 'README.md' ? '' : path.endsWith('/README.md') ? path.slice(0, -'/README.md'.length) : undefined;
    return folder !== undefined && (merge.resultZones.has(folder) || merge.linearZones.has(folder));
  };
  /** The `linear` tip's folder text files, by path, with their folders. */
  const tipTexts = new Map([...parentFolders(merge.linearNesting)].flatMap(([folder, text]) => (text === undefined ? [] : [[text, folder] as const])));
  /** Folders whose `folders.json` entry followed git's rename, by new folder, with the old one. */
  const followed = new Map<string, string>();
  followMovedFolders();
  /** After capture of a restore, a restored page with only its heading may already be the folder's generated page. */
  const restoringTexts = new Set(merge.changes.flatMap((change) => {
    if (change.kind !== 'create' || change.restore === undefined) return [];
    const folder = textFolders.get(change.path);
    if (folder === undefined) return [];
    const id = nextFolders.get(folder)?.id;
    const page = id === change.restore.id ? inPlaces.get(id) : undefined;
    return page !== undefined && !page.trashed && page.archivedAt === null ? [] : [change.path];
  }));
  /**
   * Folder text files git removed while their folders still hold files: the page stays, with the generated heading,
   * and its id moves to `folders.json`, so its pages stay under it. It moves once the page holds the heading
   * (`keepPage`): a record pushed before then keeps the text's entry, so a run stopped there rewrites it next time.
   */
  const keptPages = new Map<string, string>();
  const keptFolders: FolderIds = new Map();
  for (const change of merge.changes) {
    const folder = change.kind === 'trash' ? tipTexts.get(change.path) : undefined;
    if (change.kind !== 'trash' || folder === undefined || !resultFolders.has(folder) || resultFolders.get(folder) !== undefined || nextFolders.has(folder)) continue;
    keptPages.set(change.path, folder);
    keptFolders.set(folder, { id: change.id });
  }
  // A folder text file left out this run whose document exists stays its folder's page: the pass places the folder's
  // pages under it and creates no other. It is not a `folders.json` entry; its file keeps its id.
  const leftOutTextPages: FolderIds = new Map();
  // Also one git renamed with its folder while it stays left out (a held rename): its document is still the page.
  const heldFrom = new Map(merge.held.map((entry) => [entry.to, entry.from]));
  for (const [folder, text] of resultFolders) {
    const entry = text === undefined || merge.result.has(text) ? undefined : ids.get(text) ?? ids.get(heldFrom.get(text) ?? '');
    if (entry !== undefined && !nextFolders.has(folder) && !keptFolders.has(folder)) leftOutTextPages.set(folder, { id: entry.id });
  }
  // `reserved-ids.json` is not signed: an id that `ids.json` gives another file, `folders.json` another folder's page,
  // or the record reserves for more than one path, is not a reservation of this path, and a new id replaces it. Links
  // to one no other file or page holds still go to this path's new document, as before (see `superseded`): it may name
  // the document an earlier run made for this path. An id another file or page holds stays theirs, links to it too.
  const heldReservations = new Map<string, string>();
  {
    const filed = new Map<string, string>();
    for (const [path, entry] of ids) filed.set(entry.id, path);
    const pages = new Map<string, string>();
    for (const [folder, entry] of [...nextFolders, ...keptFolders]) pages.set(entry.id, folder);
    const reservedFor = new Map<string, number>();
    for (const id of reserved.values()) reservedFor.set(id, (reservedFor.get(id) ?? 0) + 1);
    for (const [path, id] of [...reserved]) {
      const file = filed.get(id);
      const page = pages.get(id);
      if ((file !== undefined && file !== path) || (page !== undefined && page !== textFolders.get(path)) || (reservedFor.get(id) ?? 0) > 1) {
        reserved.delete(path);
        if ((file === undefined || file === path) && (page === undefined || page === textFolders.get(path))) heldReservations.set(path, id);
      }
    }
  }
  // A new folder text whose page an earlier run made with it, and stopped before recording: that page is the folder's,
  // and the text's write takes it over (its id was reserved for the text before the create).
  const madeTextPages: FolderIds = new Map();
  for (const change of merge.changes) {
    if (change.kind !== 'create') continue;
    const folder = textFolders.get(change.path);
    const id = folder === undefined ? undefined : reserved.get(change.path);
    const page = id === undefined ? undefined : inPlaces.get(id);
    if (folder !== undefined && page !== undefined && !page.trashed && page.archivedAt === null && !nextFolders.has(folder) && !keptFolders.has(folder)) madeTextPages.set(folder, { id: page.id });
  }
  /**
   * Recorded folder pages left in the place the tracked branch moved their folder from (an annotation names another
   * project): this run lists only the new places, so each is read by id and kept while Linear holds it as the
   * capture read it there. The pass carries it over, as it does a page of a folder git moved.
   */
  const leftBehind = new Map<string, LinearDocument>();
  {
    const wanted = new Map<string, LinearDocument>();
    for (const [folder, { id }] of [...nextFolders, ...keptFolders]) {
      const seen = options.captured?.get(id);
      if (inPlaces.has(id) || seen === undefined) continue;
      const before = nearestZone(merge.linearZones, folder);
      const now = nearestZone(merge.resultZones, folder);
      if (before === undefined || now === undefined || JSON.stringify(placeOf(before)) === JSON.stringify(placeOf(now))) continue;
      wanted.set(id, seen);
    }
    if (wanted.size > 0) {
      for (const document of await linear.getDocuments([...wanted.keys()])) {
        if (!document.trashed && document.archivedAt === null && sameAsCaptured(document, wanted.get(document.id))) leftBehind.set(document.id, document);
      }
    }
  }
  const placement = planPlacement({
    zones: merge.resultZones,
    nesting: merge.resultNesting,
    ids: placedIds(),
    movedFiles: movedPlainFiles(),
    folders: new Map([...nextFolders, ...keptFolders, ...leftOutTextPages, ...madeTextPages]),
    synchronized: new Set(merge.result.keys()),
    listed: (place) => containers.get(containerKey(context, place)) ?? [],
    ...(options.captured === undefined ? {} : { captured: options.captured }),
    ...(options.unacceptedIds === undefined ? {} : { unaccepted: options.unacceptedIds }),
    reservedIds: new Set(reserved.values()),
    reserved,
    restoringTexts,
    newId,
    limit: placementLimit,
  });
  for (const [folder, id] of placement.reserve) nextFolders.set(folder, { id });
  /** Folder text files whose document is their folder's page, made by the pass or kept from `folders.json`. */
  const intoParent = new Map(placement.reserveTexts);
  for (const [path, id] of intoParent) reserved.set(path, id);
  let placed: PlacementRun | undefined;
  /** This run's own moves, by id: the parent each write gave a document. */
  const parentsGiven = new Map<string, string | null>();
  /** Documents whose final reread found live children: their trash waits for the next run. */
  const pagesArrivedUnder = new Set<string>();
  /** Documents this run trashed, or found gone when it went to trash them. */
  const trashedIds = new Set<string>();
  /** Documents this run created or restored. */
  const madeIds = new Set<string>();
  /** Documents this run moved to another place. */
  const movedPlaces = new Set<string>();
  /** Folders whose page the pass did not make, rename or move this run. */
  const unplacedFolders = new Set<string>();
  /** Whether trashing the pages of removed folders failed or stopped this run. */
  let cleanupLeft = false;
  /** Whether a mark of a page held over a left-out README failed or stopped this run (see `markHeldOver`). */
  let marksLeft = false;
  /** Documents whose observation `markHeldOver` moved to the update time its mark left: `record` signs it anew. */
  const remarked = new Set<string>();
  /** Document trashes that wait for their children: retried once those go. */
  const waitingForPages = new Set<TrashChange>();
  await findGoneRestores();
  for (const path of merge.conflicts) if (merge.result.has(path) || merge.linear.has(path) || ids.has(path)) result.skipped.push({ path, reason: 'conflict' });
  /**
   * A README held over git's left-out one (`overLeftOut`) that git renamed (its folder moved) to a file still left out:
   * its document is its folder's page, which the pass moves, and Linear keeps its text, so the record follows the rename.
   */
  const heldOver = merge.held.filter((entry) => ids.get(entry.from)?.overLeftOut === true);
  for (const entry of merge.held) if (!heldOver.includes(entry)) result.skipped.push({ path: entry.from, reason: 'renamed-to-unwritable' });
  await checkpoint('after-local-merge-before-record');

  const uploads = await readUploads(git, expected.uploads, context.pushedKey);
  const resultFiles = await filesOf(git, merge.tree);
  const linearFiles = await filesOf(git, linearTip);
  const texts = merge.texts;
  const textOf = (file: SideFile) => (texts.get(file.oid) as Buffer).toString('utf8');

  // What the merge result holds, as a commit, so a transform reads the files it links to from it.
  const candidate = await git.text(['commit-tree', '--no-gpg-sign', merge.tree, '-p', linearTip, '-p', tracked, '-m', 'merge result'], {
    env: { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email },
  });

  const creates = merge.changes.filter((change): change is CreateChange => change.kind === 'create');
  // A document to restore keeps its own id; it is never adopted by title.
  const adoptable = await adoptableDocuments(creates.filter((change) => change.restore === undefined && !intoParent.has(change.path)));
  const { held, heldIds, movedFrom } = await heldDocuments(creates);
  // A held document's repository-file links leave it out rather than upload a file a Linear member may have linked.
  const unknownProvenance: ReadonlySet<string> = held;
  // A document restored where it already is (in that container's trash) adds nothing: the container counts it already.
  const restoresInPlace = (change: CreateChange) => {
    if (change.restore === undefined || change.restore.recreate !== undefined) return false;
    const destination = merge.result.get(change.path) as SideFile;
    return containers.get(containerKey(context, destination.place))?.some((document) => document.id === change.restore?.id) === true;
  };
  // A folder text that fills a page the folder already has adds none either; one the pass creates with it is counted here.
  const madeWithText = new Set(placement.steps.flatMap((step) => (step.kind === 'create' && step.textPath !== undefined ? [step.textPath] : [])));
  const fillsKept = (change: CreateChange) => intoParent.has(change.path) && !madeWithText.has(change.path);
  const additions: Array<{ place: Place }> = creates.filter((change) => !adoptable.has(change.path) && !restoresInPlace(change) && !fillsKept(change)).map((change) => merge.result.get(change.path) as SideFile);
  // The pages the pass creates for folders without a text are documents too (a text's page is its file's create).
  // A folder's text page the pass takes to another place (a reserved step) is that page's move, counted once.
  const passAdds = new Set<string>();
  for (const step of placement.steps) {
    if (step.kind !== 'create' || step.textPath !== undefined) continue;
    additions.push({ place: step.place });
    passAdds.add(step.id);
  }
  // Moves consume destination capacity too; do not subtract departures, since writes may arrive first.
  for (const change of merge.changes) {
    if (change.kind !== 'keep' || !change.place || passAdds.has(change.id)) continue;
    const destination = merge.result.get(change.to) as SideFile;
    const present = containers.get(containerKey(context, destination.place))?.some((document) => document.id === change.id);
    if (!present) additions.push(destination);
  }
  result.capacity = assessCapacity(context, containers, additions, options.documentCap);
  if (capacityBlocked(result.capacity)) {
    result.code = 'container-cap';
    result.notAttempted = merge.changes.map(changePath);
    return result;
  }
  result.changed = await createPendingProjects(linear, targets);
  /** Reserved ids that a document in Linear already has (archived, trashed or retitled since): Linear refuses to create a second one. */
  const taken = new Set<string>();
  /** The new documents that would use a reserved id. */
  const usingReserved = new Set(creates.filter((change) => !adoptable.has(change.path) && reserved.has(change.path)).map((change) => change.path));
  /** Why the reserved ids could not be checked: those creates could be refused or collide, so they wait for the next run. */
  let unchecked: LinearError | undefined;
  try {
    const parentIds = new Set(intoParent.values());
    const saved = [...new Set([...usingReserved].map((path) => reserved.get(path) as string))].filter((id) => !parentIds.has(id));
    for (const id of saved) if (inPlaces.has(id)) taken.add(id);
    // A document moved out of the targets is not in their listing.
    const unlisted = saved.filter((id) => !inPlaces.has(id));
    if (unlisted.length > 0) for (const document of await linear.getDocuments(unlisted, { withContent: false })) taken.add(document.id);
  } catch (error) {
    if (error instanceof LinearStoppedError) {
      // Stopped before any write or upload: nothing to record, and the next run starts again.
      result.stopped = error.reason;
      result.notAttempted = merge.changes.map(changePath);
      result.code = 'stopped';
      return result;
    }
    if (!(error instanceof LinearError)) throw error;
    unchecked = error;
  }
  const documentIds = new Map<string, string>();
  for (const [path, entry] of ids) documentIds.set(path, entry.id);
  for (const change of merge.changes) if (change.kind === 'keep') documentIds.set(change.to, change.id);
  // A new document gets its id before any write, so documents written in this run can link to it. A new document an
  // earlier run did not create (left out, failed, refused or stopped) keeps the id reserved for it then, since documents
  // written then may link to it; an id Linear already gives another document is not reused. A document to restore
  // keeps its own id, or gets the one derived from it when Linear no longer has it.
  for (const change of creates) {
    const saved = reserved.get(change.path);
    const restoreId = change.restore?.recreate ?? change.restore?.id;
    documentIds.set(change.path, restoreId ?? adoptable.get(change.path)?.id ?? (saved !== undefined && !taken.has(saved) ? saved : newId()));
  }

  /** What Linear stores now for each path whose document this run wrote, with the body sent for it. */
  const stored = new Map<string, { content: string; sent: string; document: LinearDocument }>();
  /** Folder texts restored in their original locations, awaiting placement after the next capture. */
  const restoredBeforeMove = new Map<string, { path: string; sent: string; document: LinearDocument }>();
  for (const change of [...merge.changes, ...merge.unchanged]) if (change.kind === 'keep' && change.from !== change.to) {
    const plain = plainFiles.get(change.from);
    if (plain !== undefined) {
      const relocated = [...plain].map(target => posix.normalize(posix.join(posix.dirname(change.to), posix.relative(posix.dirname(change.from), target))));
      plainFiles.set(change.to, new Set([...plain, ...relocated]));
    }
  }
  const nextIds: IdMap = new Map(ids);
  /** Carry the evidence for the same document to its new path only when it was valid at the old path. */
  const resigned = (from: string, to: string, entry: IdEntry): IdEntry => {
    const key = context.pushedKey;
    const repair = signedRepair(key, from, entry);
    const blob = linearFiles.get(from);
    const digest = verifiedObservedDigest(key, from, blob, entry);
    return {
      ...entry,
      ...(repair === undefined ? {} : {pullRewrite: signRepair(key, to, entry.id, repair)}),
      observedMac: digest === undefined || blob === undefined ? undefined : key.observedMac(to, entry.id, blob, digest),
    };
  };
  // A file that moved and kept its title, place and text (a renamed project folder): Linear needs nothing, the id map follows the file.
  for (const change of merge.unchanged) {
    if (change.from === change.to) continue;
    const entry = resigned(change.from, change.to, nextIds.get(change.from) as IdEntry);
    const plain = plainFiles.get(change.to);
    nextIds.set(change.to, plain === undefined || plain.size === 0 ? entry : {...entry, plainFiles: [...plain]});
    nextIds.delete(change.from);
    documentIds.set(change.to, change.id);
  }
  // Reserved ids of files still in the tree; a file that is gone frees its id. Every new document this run creates is
  // reserved until its id is in the map, so each ids push, also one in the middle of the run, keeps the ids the written
  // documents may link to. An adopted document is not reserved: its id is not ours to create with.
  const nextReserved = new Map([...reserved].filter(([path]) => resultFiles.has(path)));
  /** Pages taken to the top level out of the way of a deeper move, with the parent each had (see `parkedNow`). */
  const nextParked = await readParked(git, expected.ids);
  for (const change of creates) if (!adoptable.has(change.path)) nextReserved.set(change.path, documentIds.get(change.path) as string);
  /** Paths of the merge result whose changes were not made: the record keeps the `linear` tip's version. */
  const notDone: DocumentChange[] = [];
  /**
   * New documents left out while writing because a linked file is over the upload limit or confirmed absent, or
   * because the body, its links rewritten, is longer than Linear accepts.
   * Like a file the lint leaves out, each stays in git only until it is fixed there, so it does not keep the run from completing: a
   * later run cannot write it either. A merge record holds the merge result's version, so the file joins once git
   * changes it; a partial record keeps the tip's, as for every change not made.
   */
  const leftOutNew: CreateChange[] = [];
  /**
   * Updates of a folder README taken over git's left-out one (`overLeftOut`), left out for good again: the record holds
   * git's text (the conflict the pull request carried) and Linear keeps the text capture observed, so the run is done.
   * The flag stays, so a later Linear edit meets git's text as a conflict again, never as an edit of it.
   */
  const leftOutOver = new Set<string>();
  /**
   * Those git renamed (with their folder): the id follows to the new path, which a merge record holds. A partial
   * record keeps neither move nor text (see `record`), so the id goes back where the tip has the file.
   */
  const renamedOver: Array<{ from: string; to: string }> = [];
  const moveOver = (from: string, to: string) => {
    if (from !== to) {
      nextIds.set(to, nextIds.get(from)!);
      nextIds.delete(from);
      renamedOver.push({ from, to });
    }
    leftOutOver.add(to);
  };
  for (const {from, to} of heldOver) moveOver(from, to);
  /** Records such an update as done; the record holds git's text at its new path, so its id follows a rename there. */
  const keepOver = (change: KeepChange) => moveOver(change.from, change.to);
  const overLeftOutKept = (change: DocumentChange): boolean => change.kind === 'keep' && change.content && nextIds.get(change.from)?.overLeftOut === true;
  /**
   * Whether a change left out at write counts as done (see `leftOutNew`). A file over the upload limit or an
   * LFS object confirmed absent from the remote: the document joins after a git edit. Other unreadable files
   * can recover, so their documents wait for the next run. Only a document Linear does not hold yet: for an
   * existing one (an update, a restore, an adoption) a merge record would hold git's text while Linear holds the
   * old one, and a later Linear edit of it would then undo git's change. Not a README: a kept annotation README
   * recorded with its new body would count as kept and never be written.
   */
  const leftOutForGood = (change: DocumentChange, error: LeaveOutError): change is CreateChange =>
    (error.rule === UPLOAD_TOO_LARGE || (error.rule === UPLOAD_UNREADABLE && error.missingLfsObject)) && newDocument(change);
  /**
   * A document Linear does not hold yet, not an annotation README (see `leftOutForGood`). Links are written by
   * document id, so a body over the content limit stays over it until git changes the file. A folder's README is its
   * page's text: left out, the page keeps the generated heading (see `headingPages`), and an edit of the page in
   * Linear meanwhile is taken in over git's README as a conflict (`overLeftOut`), never in place of it.
   */
  const newDocument = (change: DocumentChange): change is CreateChange =>
    change.kind === 'create' && change.restore === undefined && !adoptable.has(change.path) && !annotationReadme(change.path);
  // The tip's side only computes what Linear should hold: it never uploads. It reads the cache as the run found it,
  // before any upload of this run (preparing may upload ahead of the writes), so this run's uploads never count as
  // what Linear held.
  // While the cache is filled again, the URLs it held are unknown. A write that needs those URLs for comparison
  // requires an exact match with the recorded Linear body and update time.
  const tipUploads = cacheLost ? new Map<string, string>() : new Map(uploads);
  // A new document whose reserved id Linear already gives another one is created under a new id, but the documents an
  // earlier run wrote link the reserved one. By superseded id, the path it named; kept from earlier runs until every
  // document that links the path is written with its new id.
  // A target git renamed since keeps its superseded ids under its new path.
  const movedTo = new Map([...merge.unchanged, ...merge.changes].flatMap((change) => (change.kind === 'keep' && change.from !== change.to ? [[change.from, change.to] as const] : [])));
  const superseded = new Map(
    [...supersededBefore].map(([id, path]) => [id, movedTo.get(path) ?? path] as const)
      .filter(([id, path]) => resultFiles.has(path) && documentIds.has(path) && documentIds.get(path) !== id),
  );
  for (const [path, id] of [...reserved, ...heldReservations]) if (documentIds.has(path) && documentIds.get(path) !== id) superseded.set(id, path);
  /** Documents whose text links a path with a superseded id, with those paths: each is written with the new id. */
  const relinks = new Map<string, Set<string>>();
  // Without transforms no link is written in Linear's form, so there is nothing to relink.
  if (superseded.size > 0 && transforms.length > 0) {
    const targets = new Set(superseded.values());
    /** Records under `path` the superseded paths that `text`, the file at `from`, links. */
    const linked = (path: string, text: string, from = path) => {
      let destinations: ReturnType<typeof linkDestinations>;
      try {
        destinations = linkDestinations(splitFile(text).body);
      } catch (error) {
        if (!(error instanceof MarkdownLimitError)) throw error;
        // Unknown links may still use any superseded id: retain them all.
        relinks.set(path, new Set(targets));
        return;
      }
      const found = destinations.flatMap((destination) => {
        const target = resolveRelative(from, destination.url)?.path;
        return target !== undefined && targets.has(target) ? [target] : [];
      });
      if (found.length === 0) return;
      const paths = relinks.get(path) ?? new Set<string>();
      for (const target of found) paths.add(target);
      relinks.set(path, paths);
    };
    const covered = new Set<string>();
    for (const change of [...merge.unchanged, ...merge.changes]) {
      if (change.kind === 'trash') {
        // Linear holds the document until the trash lands.
        covered.add(change.path);
        const tip = merge.linear.get(change.path);
        if (tip !== undefined) linked(change.path, textOf(tip));
      }
      if (change.kind !== 'keep') continue;
      covered.add(change.from);
      linked(change.to, textOf(merge.result.get(change.to) as SideFile));
      // Linear holds the tip's text until the write lands: a link git removed is still there if the write fails.
      const tip = merge.linear.get(change.from);
      if (tip !== undefined) linked(change.to, textOf(tip), change.from);
    }
    // A mapped document this run does not write (git could not merge its file, the sync leaves the file out, or its
    // rename waits) keeps the superseded id until a later run writes it.
    const rest = [...ids.keys()].flatMap((path) => {
      const oid = covered.has(path) ? undefined : (resultFiles.get(path) ?? linearFiles.get(path));
      return oid === undefined ? [] : [[path, oid] as const];
    });
    const blobs = await readBlobs(git, rest.map(([, oid]) => oid));
    for (const [path, oid] of rest) linked(path, (blobs.get(oid) as Buffer).toString('utf8'));
  }
  /** Superseded ids that a document this run left unmapped in Linear links (an edited one it did not take over). */
  const keptSuperseded = new Set<string>();
  /** The superseded ids to keep: a document that links the path was neither written with the new id nor trashed. */
  const nextSuperseded = () => new Map([...superseded].filter(([id, path]) => keptSuperseded.has(id) || [...relinks].some(([document, paths]) => paths.has(path) && !stored.has(document) && !result.trashed.includes(document))));

  let written = 0;
  /**
   * Sends a write to a document that was read again, and records how long
   * Linear was unwatched for it: from the re-read to the write's answer, so
   * a retry after a rate limit counts too. The write lands somewhere inside
   * that time, so this is the window's upper bound. A write that fails
   * records nothing.
   */
  /** The bodies of the documents the run removes, read once at the first trash (`trashBody`). */
  let trashBodies: Map<string, LinearDocument> | undefined;
  const timed = async <T>(write: () => Promise<T>, rereadAt: number): Promise<T> => {
    const done = await write();
    const window = Math.round((performance.now() - rereadAt) * 10) / 10;
    result.rereadWindowMs = Math.max(result.rereadWindowMs ?? 0, window);
    return done;
  };
  try {
    const plan = transformPlan();
    for (const transform of transforms) await transform.prepare?.({ git, tracked: candidate, linear, plan, uploads, documentIds, plainFiles, unknownProvenance });
    for (const transform of tipTransforms) await transform.prepare?.({ git, tracked: linearTip, linear: withoutUploads(linear), plan: { create: [], overwrite: [], trash: [], leftOut: [] }, uploads: tipUploads, documentIds, plainFiles });
    await findLinkedFileChanges();
    if (placement.steps.length > 0) {
      // The ids of pages to create are recorded before any create, so a run stopped after one adopts it next time;
      // so are the pages the pass takes out of the way, so a run stopped before it puts one back is not read as a
      // person's move.
      for (const step of placement.steps) if (step.kind === 'move' && step.aside === true) park(step.id);
      await pushIds();
      const run = emptyPlacementRun();
      placed = run;
      try {
        await runPlacement(placement, {
          linear,
          where: (place) => placeId(targets, place),
          textBody: async (path) => {
            try {
              return await transformBody(transforms, path, splitFile(textOf(merge.result.get(path) as SideFile)).body);
            } catch (error) {
              // Left out at write: the page holds its heading, and the text's own write reports it (see `fillPage`).
              if (error instanceof LeaveOutError || error instanceof MarkdownLimitError) return undefined;
              throw error;
            }
          },
          describe: describeLinearError,
          listed: (id) => inPlaces.get(id) ?? leftBehind.get(id),
          captured: (id) => options.captured?.get(id),
          park: async (id) => {
            if (park(id)) await pushIds();
          },
        }, run);
      } finally {
        // A stop inside the pass still reports what it did and what failed.
        run.counts = migrationCounts(placement.plans, run.done);
        result.failed.push(...run.failed);
        for (const path of run.held) skip(path, 'edited-in-linear');
        for (const id of run.relocated) movedPlaces.add(id);
        if (run.done.size > 0) result.changed = true;
      }
    }
    holdUnplaced();

    // A folder's text is removed after the folder's other files, deepest folders first: trashing a page takes its
    // pages with it, and each of them is trashed on its own first.
    // A folder's text moved to another place goes first, shallowest first: the files moved with it go under it there.
    const textTrash = (change: DocumentChange) => change.kind === 'trash' && tipTexts.has(change.path) && !keptPages.has(change.path);
    const textMove = (change: DocumentChange) => change.kind === 'keep' && change.place && textFolders.has(change.to);
    const order = (change: DocumentChange) => (textMove(change) ? 0 : textTrash(change) ? 2 : 1);
    const depth = (change: DocumentChange) => changePath(change).split('/').length;
    merge.changes.sort((a, b) => order(a) - order(b) || (textTrash(a) ? depth(b) - depth(a) : textMove(a) ? depth(a) - depth(b) : 0));
    const changes = merge.changes;
    /** Stops writing: the change at `from` and every later one are not attempted. */
    const stopAt = (from: number, reason: WriteStop): never => {
      result.stopped = reason;
      const rest = changes.slice(from);
      result.notAttempted = rest.map(changePath);
      notDone.push(...rest);
      throw new StopWriting();
    };
    // Before the first re-read: an edit made in Linear while the run waits here is seen by the re-read and skipped.
    if (changes.length > 0) await checkpoint('before-write');
    for (let index = 0; index < changes.length; index += 1) {
      const change = changes[index] as DocumentChange;
      // A folder's text that did not reach the folder's new place: the files git moved with it wait for it, as they
      // would land under it in the old place.
      for (const left of notDone) if (textMove(left)) unplacedFolders.add(textFolders.get((left as KeepChange).to) as string);
      const stop = linear.stopped ?? (stopAfter !== undefined && written >= stopAfter ? { kind: 'test-threshold' as const, documents: stopAfter } : undefined);
      if (stop !== undefined) stopAt(index, stop);
      const path = changePath(change);
      if (change.kind === 'create' && unchecked !== undefined && usingReserved.has(path)) {
        result.failed.push({ path, operation: unchecked.operation, error: describeLinearError(unchecked) });
        notDone.push(change);
        continue;
      }
      try {
        const done = await apply(change);
        if (done) written += 1;
        else notDone.push(change);
      } catch (error) {
        if (error instanceof MarkdownLimitError) {
          result.leftOutAtWrite.push({path, rule: 'markdown-complexity'});
          notDone.push(change);
          continue;
        }
        if (error instanceof DocumentTooLongError && error.field === 'content') {
          result.leftOutAtWrite.push({ path, rule: 'content-too-long' });
          if (newDocument(change)) leftOutNew.push(change);
          else if (overLeftOutKept(change)) keepOver(change as KeepChange);
          else notDone.push(change);
          continue;
        }
        if (error instanceof LeaveOutError) {
          result.leftOutAtWrite.push(error.files.length > 0 ? { path, rule: error.rule, files: [...error.files] } : { path, rule: error.rule });
          if (leftOutForGood(change, error)) leftOutNew.push(change);
          else if ((error.rule === UPLOAD_TOO_LARGE || (error.rule === UPLOAD_UNREADABLE && error.missingLfsObject)) && overLeftOutKept(change)) keepOver(change as KeepChange);
          else notDone.push(change);
          continue;
        }
        // The write may have been applied; the next run reads it again.
        if (error instanceof LinearStoppedError) stopAt(index, error.reason);
        if (error instanceof LinearError) {
          result.failed.push({ path, operation: error.operation, error: describeLinearError(error) });
          notDone.push(change);
          continue;
        }
        throw error;
      }
    }
    await markHeldOver();
    // Removed folders' generated pages go after the writes, deepest first. A folder text's page that waits for the
    // pages under it goes once they did, and the pages above it then: generated and text pages can nest either way.
    // The empty ones go in a partial run too: nothing git has goes under a removed folder, and a page left there
    // empty would read as a document of its own at the next capture.
    cleanup: for (;;) {
      try {
        await removeGoneFolders();
      } catch (error) {
        // The record stays partial, so a later run takes the cleanup up again though git has nothing new.
        cleanupLeft = true;
        if (error instanceof LinearStoppedError) result.stopped = error.reason;
        else if (error instanceof LinearError) result.failed.push({ path: '', operation: error.operation, error: describeLinearError(error) });
        else throw error;
        break;
      }
      if (!notDone.every((change) => change.kind === 'trash' && waitingForPages.has(change))) break;
      const ready = [...waitingForPages].filter((change) => !pagesRemain(change.id));
      if (ready.length === 0) break;
      for (const change of ready) {
        if (linear.stopped !== undefined) {
          result.stopped = linear.stopped;
          break cleanup;
        }
        waitingForPages.delete(change);
        notDone.splice(notDone.indexOf(change), 1);
        const at = result.skipped.findIndex((entry) => entry.path === change.path && entry.reason === 'pages-remain');
        if (at >= 0) result.skipped.splice(at, 1);
        try {
          if (await trash(change)) written += 1;
          else notDone.push(change);
        } catch (error) {
          notDone.push(change);
          if (error instanceof LinearStoppedError) {
            result.stopped = error.reason;
            break cleanup;
          }
          if (!(error instanceof LinearError)) throw error;
          result.failed.push({ path: change.path, operation: error.operation, error: describeLinearError(error) });
        }
      }
    }
  } catch (error) {
    if (error instanceof StateMovedError) {
      result.code = 'state-moved';
      return result;
    }
    if (error instanceof LinearStoppedError) {
      // Stopped before the writes (preparing the transforms; a stop inside the loop is a StopWriting): no change is
      // made. Uploads the preparation finished are still recorded, so the next run does not send them again.
      result.stopped = error.reason;
      result.notAttempted = merge.changes.map(changePath);
      notDone.splice(0, notDone.length, ...merge.changes);
    } else if (!(error instanceof StopWriting)) throw error;
  }
  if (written > 0) result.changed = true;
  result.placement = placed?.counts ?? migrationCounts(placement.plans, new Set());
  // Report only the conflicts and decided cases this run carried out.
  const undone = new Set([
    ...notDone.flatMap(pathsOf), ...result.notAttempted, ...result.skipped.map((entry) => entry.path),
    ...result.failed.map((entry) => entry.path), ...result.leftOutAtWrite.map((entry) => entry.path),
  ]);
  result.conflicts = merge.marked.filter((path) => !undone.has(path));
  result.decided = merge.decided.filter((entry) => !undone.has(entry.path) || (entry.summary.code === 'edit-wins-delete' && result.restored.includes(entry.path)));

  // Whatever stopped the run: a folder's entry names the folder its page has in Linear.
  holdUnplaced();
  // A page the pass made with its folder's text, whose text's write the run did not reach: the text has its document.
  for (const [path, document] of placed?.createdTexts ?? []) {
    if (stored.has(path)) continue;
    stored.set(path, { content: document.content ?? '', sent: placed?.sentTexts.get(path) ?? document.content ?? '', document });
    nextIds.set(path, { id: document.id });
    result.created.push(path);
    const left = notDone.findIndex((change) => change.kind === 'create' && change.path === path);
    if (left >= 0) notDone.splice(left, 1);
    const folder = textFolders.get(path);
    if (folder !== undefined && nextFolders.get(folder)?.id === document.id) nextFolders.delete(folder);
  }
  await checkpoint('after-write-before-record');
  // Placement left for the next run (a step that failed or did not run, or a pass cut by its limit) keeps the record
  // partial, so the next run plans the pass again though git has nothing new.
  const placementLeft = placement.steps.length >= placementLimit || placement.steps.some((step) => placed?.done.has(step.id) !== true) || unplacedFolders.size > 0;
  const allDone = notDone.length === 0 && merge.conflicts.length === 0 && merge.held.length === heldOver.length && pendingRepairs.size === 0 && !placementLeft && !cleanupLeft && !marksLeft;
  const recorded = await record(allDone);
  if (recorded === null) {
    result.code = 'state-moved';
    return result;
  }
  if (result.stopped !== undefined) result.code = 'stopped';
  else if (result.failed.length > 0) result.code = 'write-failed';
  result.complete = allDone;
  return result;

  // -------------------------------------------------------------------------

  /**
   * A document whose text stays can still need a write: a file it links to
   * changed (an image with new bytes gets a new upload URL). Each document
   * whose text names a file that differs between the tip and the merge
   * result is compared in Linear's form, and those that differ join the
   * changes. So does each document that links a path by a superseded id.
   */
  async function findLinkedFileChanges(): Promise<void> {
    if (transforms.length === 0) return;
    const changedNames = new Set<string>();
    for (const path of new Set([...linearFiles.keys(), ...resultFiles.keys()])) {
      if (!path.endsWith('.md') && linearFiles.get(path) !== resultFiles.get(path)) changedNames.add(path.slice(path.lastIndexOf('/') + 1));
    }
    // A moved document is always compared: a relative link may now point at another file.
    // Documents with the same text: those needing nothing, and those only renamed or moved (their write must
    // carry the new link too).
    const keptText = [...merge.unchanged, ...merge.changes.filter((change): change is KeepChange => change.kind === 'keep' && !change.content)];
    // A document that links a path by its superseded id is written with the new one. Linear may hold either (an
    // earlier run may have written it already): the write compares, and sends nothing when Linear holds the new text.
    for (const change of keptText) if (relinks.has(change.to)) markContent(change);
    const sameText = keptText.filter((change) => !relinks.has(change.to));
    /** While the cache is filled again: documents that link a cached file, with the text they get from it. */
    const relinked: Array<{ change: KeepChange; written: string }> = [];
    if (!cacheLost && changedNames.size === 0 && !sameText.some((change) => change.from !== change.to)) {
      sortChanges();
      return;
    }
    // Comparing forms must not upload: an uncached file already needs a
    // write. Only the write loop sends its bytes and handles its failures.
    const comparisonTransforms = options.transforms?.() ?? [];
    for (const transform of comparisonTransforms) await transform.prepare?.({ git, tracked: candidate, linear: withoutUploads(linear), plan: { create: [], overwrite: [], trash: [], leftOut: [] }, uploads, documentIds, plainFiles });
    for (const change of sameText) {
      const next = merge.result.get(change.to) as SideFile;
      const previous = merge.linear.get(change.from) as SideFile;
      const text = textOf(next);
      // A cheap filter first for documents that stay where they are: a link to a changed file names it.
      const moved = change.from !== change.to;
      if (!moved && !cacheLost && ![...changedNames].some((name) => text.includes(name) || text.includes(encodeURI(name)) || text.includes(encodeURIComponent(name)))) continue;
      let differs: boolean;
      try {
        const written = await transformBody(comparisonTransforms, change.to, splitFile(text).body);
        if (cacheLost && !moved) {
          // Every file it links is cached already (an uncached one throws above: a write). Whether it links one shows
          // in the tip's form, which has no cache to take URLs from.
          const links = await transformBody(tipTransforms, change.from, splitFile(textOf(previous)).body).then(() => false, (error: unknown) => error instanceof UploadRefusedError);
          if (links) relinked.push({ change, written });
          continue;
        }
        differs = written !== (await transformBody(tipTransforms, change.from, splitFile(textOf(previous)).body));
      } catch (error) {
        // Left out, uncached or over the Markdown limits: the write reports it, or stops before it.
        if (!(error instanceof LeaveOutError) && !(error instanceof LinearStoppedError) && !(error instanceof UploadRefusedError) && !(error instanceof MarkdownLimitError)) throw error;
        differs = true;
      }
      if (differs) markContent(change);
    }
    // A run that stopped partway already wrote some: only documents that do not hold their text with the cache's URLs
    // are written again, so the rebuild gets further every run.
    if (relinked.length > 0) {
      let held: Map<string, string | null | undefined> | undefined;
      try {
        held = new Map((await linear.getDocuments(relinked.map(({ change }) => change.id), { withContent: true })).map((document) => [document.id, document.content]));
      } catch (error) {
        // Not read: each is written, and the write's own read decides.
        if (!(error instanceof LinearError) || error instanceof LinearStoppedError) throw error;
      }
      for (const { change, written } of relinked) if (held?.get(change.id) !== written) markContent(change);
    }
    sortChanges();

    function markContent(change: KeepChange): void {
      if (merge.changes.includes(change)) change.content = true;
      else merge.changes.push({ ...change, content: true });
    }

    function sortChanges(): void {
      merge.changes.sort((a, b) => compare(changePath(a), changePath(b)));
    }
  }

  /**
   * The files held for unknown plain-link provenance (see `provenanceUnknownPathTrailer`): a held path, or where git
   * moved it; the file the ids give a held document id, or a new file with the title of a listed document of a held
   * id in its place. With the ids each hold came from, and the held paths each was moved from: those stay held too,
   * so a later move from whichever path the record holds is followed, until the document is written.
   */
  async function heldDocuments(changes: readonly CreateChange[]) {
    const held = new Set<string>();
    const heldIds = new Map<string, Set<string>>();
    const movedFrom = new Map<string, Set<string>>();
    if (holds.paths.size === 0 && holds.ids.size === 0) return { held, heldIds, movedFrom };
    const hold = (path: string, id?: string) => {
      held.add(path);
      if (id !== undefined) heldIds.set(path, (heldIds.get(path) ?? new Set()).add(id));
    };
    const moved = [...holds.paths].filter((path) => !merge.result.has(path));
    const heldAtRecord = moved.length === 0 ? [] : await listPaths(git, linearTip as Oid, moved);
    const renames = new Map<Oid, Map<string, string>>();
    /** Where git moved a held file: from the record, or from the last tracked commit that held it (a held file the record does not hold moved before). */
    const movedTo = async (path: string): Promise<string | undefined> => {
      let base = linearTip as Oid;
      if (!heldAtRecord.some((entry) => entry.path === path)) {
        const removed = (await git.text(['rev-list', '-1', candidate, '--', `:(top,literal)${path}`])).trim();
        if (removed === '') return undefined;
        base = (await git.text(['rev-parse', `${removed}^`])).trim() as Oid;
      }
      if (!renames.has(base)) renames.set(base, await renamesBetween(git, base, candidate));
      return renames.get(base)!.get(path);
    };
    for (const path of holds.paths) {
      if (merge.result.has(path)) {
        hold(path);
        continue;
      }
      const to = await movedTo(path);
      if (to !== undefined && merge.result.has(to)) {
        hold(to);
        movedFrom.set(to, (movedFrom.get(to) ?? new Set()).add(path));
      }
    }
    for (const [path, entry] of ids) if (holds.ids.has(entry.id)) hold(path, entry.id);
    for (const change of merge.changes) if (change.kind === 'keep' && change.from !== change.to && held.has(change.from)) hold(change.to, change.id);
    for (const change of changes) {
      const file = merge.result.get(change.path) as SideFile;
      const title = file.nesting.title.normalize('NFC');
      for (const document of containers.get(containerKey(context, file.place)) ?? []) {
        if (holds.ids.has(document.id) && document.title.normalize('NFC') === title) hold(change.path, document.id);
      }
    }
    return { held, heldIds, movedFrom };
  }

  /** Live, unmapped documents with the title of a new file in its place, from a run that created them and stopped. */
  async function adoptableDocuments(changes: readonly CreateChange[]): Promise<Map<string, LinearDocument>> {
    const found = new Map<string, LinearDocument>();
    if (changes.length === 0) return found;
    const mapped = new Set([...ids.values(), ...folders.values()].map((entry) => entry.id));
    const knownIds = new Map([...[...ids].map(([path, entry]) => [path, entry.id] as const), ...intoParent]);
    const byPlace = new Map<string, { place: Place; paths: string[] }>();
    for (const change of changes) {
      const file = merge.result.get(change.path) as SideFile;
      const key = containerKey(context, file.place);
      const group = byPlace.get(key) ?? { place: file.place, paths: [] };
      group.paths.push(change.path);
      byPlace.set(key, group);
    }
    for (const { place, paths } of byPlace.values()) {
      const listed = (containers.get(containerKey(context, place)) ?? []).filter((document) => !document.trashed && document.archivedAt === null);
      const oldestFirst = [...listed].sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.id, b.id));
      for (const path of paths) {
        const file = merge.result.get(path) as SideFile;
        const title = file.nesting.title.normalize('NFC');
        const parentId = parentIdOf(file.nesting.parent, knownIds);
        const fits = (candidate: LinearDocument) => !mapped.has(candidate.id) && candidate.title.normalize('NFC') === title && parentId !== undefined && candidate.parentId === parentId;
        // The document with the reserved id first: an earlier run created it and lost the answer, and documents may link to it.
        const document = oldestFirst.find((candidate) => candidate.id === reserved.get(path) && fits(candidate)) ?? oldestFirst.find(fits);
        if (document !== undefined) {
          mapped.add(document.id);
          found.set(path, document);
        }
      }
    }
    return found;
  }

  /**
   * Whether Linear still holds what the `linear` tip says: the capture has
   * seen the document as it is now. Compared in Linear's form: the tip's
   * file through the transforms (images become their cached upload URLs).
   */
  async function unchangedSinceCapture(held: LinearDocument, path: string): Promise<boolean> {
    if (held.trashed || held.archivedAt !== null) return false;
    const synchronized = merge.linear.get(path);
    if (synchronized !== undefined) {
      return holdsVersion(held, synchronized, textOf(synchronized), tipTransforms, ids.get(path));
    }
    // The tip does not synchronize the file (a lint finding, a collision, not text): it records the git text, and
    // Linear holds the version it was last given. Without one there is nothing to compare with, and the document is
    // not written.
    const baseline = await lastSynchronized(git, linearTip as Oid, path, linear.facts);
    if (baseline === null) return false;
    // That version's links resolve against its own tree: its images may have changed since.
    const baselineTransforms = options.transforms?.() ?? [];
    const plan: InitialSyncPlan = { create: [], overwrite: [], trash: [], leftOut: [] };
    for (const transform of baselineTransforms) {
      await transform.prepare?.({ git, tracked: baseline.commit, linear: withoutUploads(linear), plan, uploads: tipUploads, documentIds, plainFiles });
    }
    return holdsVersion(held, baseline.file, baseline.text, baselineTransforms);
  }

  /**
   * The document with each link by a superseded id read as the link by its
   * path's current id: written before the id was superseded, it is the same
   * text. Any mix of old and new ids in one document compares the same way.
   */
  function withCurrentIds(document: LinearDocument): LinearDocument {
    if (superseded.size === 0 || document.content == null) return document;
    const held = document.content;
    let content = '';
    let at = 0;
    for (const { from, to, id, path } of supersededLinks(held)) {
      content += held.slice(at, from) + held.slice(from, to).replace(id, documentIds.get(path) as string);
      at = to;
    }
    content += held.slice(at);
    return content === held ? document : { ...document, content };
  }

  /** The links in a text by a superseded id, with the path each id names. */
  function supersededLinks(text: string): Array<{ from: number; to: number; id: string; path: string }> {
    // Only link destinations: a URL quoted in code or prose is text, and stays as it is.
    return linkDestinations(text).flatMap(({ from, to, url }) => {
      const id = /^https:\/\/linear\.app\/[^/]+\/document\/([^/#?]+)/.exec(url)?.[1];
      const path = id === undefined ? undefined : superseded.get(id);
      return id === undefined || path === undefined ? [] : [{ from, to, id, path }];
    });
  }

  function fileTitleLocation(file: SideFile): { folder: string; tail: boolean } {
    const zone = file.path.slice(0, -(file.title.length + '.md'.length)).replace(/\/$/, '');
    const parent = file.nesting.parent;
    return { folder: parent ?? zone, tail: levelUnder(parent === null ? null : parent.slice(zone === '' ? 0 : zone.length + 1)) === MAX_LEVELS };
  }

  /** Whether a folder's name encodes the title or is the document's collision-suffixed name. */
  function titleNamesFolder(folder: string, document: LinearDocument): boolean {
    const name = posix.basename(folder);
    const encoded = titleFolder(document.title, !folder.includes('/'));
    return name === encoded || name === suffixedFolder(encoded, document.id);
  }

  function titleNamesDestination(document: LinearDocument, file: SideFile): boolean {
    const ownFolder = textFolders.get(file.path);
    if (ownFolder !== undefined) return titleNamesFolder(ownFolder, document);
    const { folder, tail } = fileTitleLocation(file);
    return titleNamesFile(folder, document.title, document.id, file.path, tail);
  }

  /**
   * Whether a document holds a version of its file: title, project or team,
   * and text in Linear's form. When the text cannot be put in Linear's form
   * (a file it links to is gone or not in the upload cache), the exact
   * observation can verify the current tip's version.
   */
  async function holdsVersion(held: LinearDocument, file: SideFile, text: string, through: readonly BodyTransform[], entry?: IdEntry): Promise<boolean> {
    const document = withCurrentIds(held);
    // Capture can encode a title or assign a stable collision suffix.
    const { folder, tail } = fileTitleLocation(file);
    const occupied = new Set([...linearFiles.keys()].filter((path) => path !== file.path));
    const named = (at: string) => documentPath(at, document.title, document.id, occupied, file.path, undefined, tail) === file.path;
    // A folder's text the result has, or one it removes: the tip's.
    const ownFolder = textFolders.get(file.path) ?? tipTexts.get(file.path);
    // A document the placement pass moved this run was as the capture read it when the pass planned the move: its
    // new title and parent are the pass's, not an edit. Its text is still compared below.
    const movedByPass = placed?.done.has(document.id) === true;
    if (!movedByPass && document.title.normalize('NFC') !== file.nesting.title.normalize('NFC')) {
      if (isUntitled(document.title)) {
        // An empty title names no file: the capture names it `Untitled`, or keeps the file the document has where it
        // still can. Only for a title the capture already saw empty: one cleared since is an edit in Linear.
        const capturedTitle = options.captured?.get(document.id)?.title;
        if (capturedTitle === undefined || !isUntitled(capturedTitle)) return false;
        if (!named(folder) && keptPath(folder, occupied, file.path) !== file.path) return false;
      } else if (ownFolder !== undefined) {
        // A folder's page names the folder as folder names encode titles, or as capture names a folder whose title
        // another page under the same parent took first (`guides~<hash of its id>`).
        if (!titleNamesFolder(ownFolder, document)) return false;
      } else if (!named(folder)) return false;
    }
    // Moved to another project or team in Linear: that move is the capture's to take in. A place the setup no longer
    // resolves (an annotation now names another project) cannot be checked. A page this run carried there, with a
    // page above it, is where the run put it.
    if (resolves(file.place) && !inPlace(document, file.place) && !carriedBy(document.id)) return false;
    const repair = signedIds.get(file.path)?.pullRewrite;
    if (repair !== undefined && createHash('sha256').update(text).digest('hex') === repair.hash) {
      return createHash('sha256').update(document.content ?? '').digest('hex') === repair.observedHash;
    }
    let expected: string;
    try {
      expected = await transformBody(through, file.path, splitFile(text).body);
    } catch (error) {
      if (!(error instanceof LeaveOutError) && !(error instanceof UploadRefusedError)) throw error;
      return matchesVerifiedObservedBody(context.pushedKey, file.path, file.oid, entry, held);
    }
    try {
      return sameAsLinear(document.content ?? '', expected);
    } catch (error) {
      // Past the Markdown limits only the observation tells: a text a run wrote and recorded is held. Any other
      // text (a person's edit) is left out, as before.
      if (error instanceof MarkdownLimitError && matchesVerifiedObservedBody(context.pushedKey, file.path, file.oid, entry, held)) return true;
      throw error;
    }
  }

  /** Whether Linear's text is the body; false when the text is past the Markdown limits and cannot be compared. */
  function storedAs(content: string, body: string): boolean {
    try {
      return sameAsLinear(content, body);
    } catch (error) {
      if (!(error instanceof MarkdownLimitError)) throw error;
      return false;
    }
  }

  function resolves(place: Place): boolean {
    return place.kind === 'project' ? targets.projects.has(projectKey(place.team, place.project)) : targets.teams.has(place.team);
  }

  /**
   * The parent this run gave a document (an update, or the placement pass's move; `null` is the top level), or
   * `otherwise` when the run gave it none.
   */
  function givenParent(id: string, otherwise: string | null | undefined): string | null | undefined {
    if (parentsGiven.has(id)) return parentsGiven.get(id);
    const moved = placed?.moved.get(id);
    return moved === undefined ? otherwise : moved.parentId;
  }

  /** Whether Linear moved a document since capture: to another place, or under another parent than this run gave it. */
  function movedSinceCapture(document: LinearDocument): boolean {
    const captured = options.captured?.get(document.id);
    if (captured === undefined) return false;
    const parentId = givenParent(document.id, captured.parentId);
    if (parentId !== undefined && document.parentId !== parentId) return true;
    // A page this run moved to another place is there, and so is a page under it: its parent took it along.
    const carried = carriedBy(document.id);
    return !carried && (captured.projectId !== document.projectId || captured.teamId !== document.teamId);
  }

  /** Whether this run moved a page, or a page above it, to another place. */
  function carriedBy(id: string): boolean {
    const seen = new Set<string>();
    for (let at: string | null | undefined = id; at !== null && at !== undefined && !seen.has(at); at = inPlaces.get(at)?.parentId) {
      if (movedPlaces.has(at)) return true;
      seen.add(at);
    }
    return false;
  }

  /**
   * Whether a page still has pages under it in Linear, as the listing showed them and this run moved or trashed them:
   * trashing it would take them along. A page parked at the top level still holds its recorded parent, as in
   * `removeGoneFolders`: the next run puts it back there.
   */
  function pagesRemain(id: string): boolean {
    if (pagesArrivedUnder.has(id)) return true;
    if ([...nextParked.values()].includes(id) && [...parkedNow().values()].includes(id)) return true;
    const parentOf = (document: LinearDocument) => givenParent(document.id, document.parentId);
    return [...inPlaces.values()].some((document) => !document.trashed && document.archivedAt === null && !trashedIds.has(document.id) && parentOf(document) === id)
      || [...parentsGiven].some(([child, parent]) => parent === id && !trashedIds.has(child));
  }

  /** Whether a document is in the project, or the team zone, of a place. */
  function inPlace(document: LinearDocument, place: Place): boolean {
    const where = placeId(targets, place);
    return 'projectId' in where ? document.projectId === where.projectId : document.projectId === null && document.teamId === where.teamId;
  }

  /**
   * A folder whose page the pass did not make, rename or move (or did not run to): the files git put in it wait, so
   * the record does not name a place Linear does not have yet (the next capture would read the old page back as a
   * Linear rename). So is a folder whose page's correction waits, as Linear changed the page since the capture.
   */
  function holdUnplaced(): void {
    headingPages();
    const unplaced = [
      ...placement.steps.filter((step) => placed?.done.has(step.id) !== true).map((step) => ({ folder: step.kind === 'create' ? step.folder : step.path, id: step.id as string | undefined })),
      ...placement.deferred.map((folder) => ({ folder, id: undefined })),
    ];
    for (const { folder, id } of unplaced) {
      if (!resultFolders.has(folder)) continue;
      unplacedFolders.add(folder);
      const old = followed.get(folder);
      const entry = nextFolders.get(folder);
      if (old !== undefined && entry !== undefined && (id === undefined || entry.id === id)) {
        nextFolders.delete(folder);
        nextFolders.set(old, entry);
      }
    }
  }

  /**
   * A page the pass made for a folder whose text it could not write (left out): the page holds the generated heading,
   * so it is the folder's page in `folders.json` until the text's write takes it over.
   */
  function headingPages(): void {
    for (const step of placement.steps) {
      if (step.kind !== 'create' || step.textPath === undefined || placed?.done.has(step.id) !== true || placed.createdTexts.has(step.textPath)) continue;
      if (![...nextIds.values()].some((entry) => entry.id === step.id)) nextFolders.set(step.folder, { id: step.id });
    }
  }

  /** Makes one change in Linear. False when it was skipped. */
  async function apply(change: DocumentChange): Promise<boolean> {
    if (change.kind === 'trash') return trash(change);
    const to = changePath(change);
    // A folder's text waits with its folder, a sibling `dir.md` too.
    if ((change.kind === 'create' || change.from !== change.to) && [...unplacedFolders].some((folder) => to.startsWith(`${folder}/`) || textFolders.get(to) === folder)) return skip(to, 'parent-waiting');
    if (change.kind === 'keep') return keep(change);
    return create(change);
  }

  /**
   * A removed document's body, read with the others in one request at the first trash: the comparison reads it, while
   * the read right before each trash checks only that the document is as read here, with no live page under it. Not
   * read, or tried again: each is read on its own.
   */
  async function trashBody(id: string): Promise<LinearDocument | null> {
    if (trashBodies === undefined) {
      const ids = merge.changes.flatMap((change) => (change.kind === 'trash' && !options.blockedIds?.has(change.id) ? [change.id] : []));
      try {
        trashBodies = new Map((await linear.getDocuments(ids, { withContent: true })).map((document) => [document.id, document]));
      } catch (error) {
        if (!(error instanceof LinearError) || error instanceof LinearStoppedError) throw error;
        trashBodies = new Map();
      }
    }
    // Once: a trash tried again (its pages moved away since) reads the document anew.
    const body = trashBodies.get(id);
    trashBodies.delete(id);
    return body ?? (await linear.getDocument(id, { withContent: true }));
  }

  async function trash(change: TrashChange): Promise<boolean> {
    if (options.blockedIds?.has(change.id)) return skip(change.path, 'capture-blocked');
    const kept = keptPages.get(change.path);
    if (kept !== undefined) {
      if (!(await keepPage(change))) return false;
      // The page holds the heading now: its id is the folder's (one id in both stores is refused).
      nextIds.delete(change.path);
      nextFolders.set(kept, { id: change.id });
      return true;
    }
    // A document whose pages did not all go (a move or trash of one was skipped or failed) waits for them.
    if (pagesRemain(change.id)) {
      waitingForPages.add(change);
      return skip(change.path, 'pages-remain');
    }
    const document = await trashBody(change.id);
    if (document !== null && !document.trashed && document.archivedAt === null) {
      if (movedSinceCapture(document) || !(await unchangedSinceCapture(document, change.path))) return skip(change.path, 'edited-in-linear');
      // The live pages are read after the comparison, which reads git and prepares transforms: a page attached during
      // it still holds its parent. This read decides the trash.
      const checked = await linear.getDocument(change.id, { withLiveChildren: true });
      const rereadAt = performance.now();
      // Gone since the first read: as if it was gone then.
      if (checked !== null && !checked.trashed && checked.archivedAt === null) {
        if (!sameAsCaptured(checked, document)) return skip(change.path, 'edited-in-linear');
        // Linear archives pages when their parent is trashed, even if they arrived after the run's listing.
        if (checked.hasLiveChildren) {
          pagesArrivedUnder.add(change.id);
          waitingForPages.add(change);
          return skip(change.path, 'pages-remain');
        }
        await checkpoint('after-reread-before-write');
        await timed(() => linear.trashDocument(change.id), rereadAt);
      }
    }
    trashedIds.add(change.id);
    // Forget the id whether the run trashed the document or found it already gone.
    forgetEntry(change.path);
    result.trashed.push(change.path);
    return true;
  }

  async function keep(change: KeepChange): Promise<boolean> {
    const file = merge.result.get(change.to) as SideFile;
    const patch: DocumentPatch = {};
    /** The document as Linear stores it after the content change, for its status mark. */
    let readBack: LinearDocument | undefined;
    /** The digest of a rename or move that kept the recorded text, at its new update time. */
    let refreshed: Pick<IdEntry, 'observedDigest' | 'observedMac'> | undefined;
    if (change.content) patch.content = await transformBody(transforms, change.to, splitFile(textOf(file)).body);
    // A plain file git renamed or moved gets its parent here. A folder's page is the placement pass's to move
    // within its place.
    const folderPage = textFolders.has(change.to);
    const changesPosition = change.place || (!folderPage && (change.title || change.parent));
    if (changesPosition) {
      const parentId = parentIdOf(file.nesting.parent, documentIds);
      if (parentId === undefined) return skip(change.to, 'parent-waiting');
      // A rename in its folder sends the parent too, so the document is where its file is.
      if (change.place) Object.assign(patch, parentId === null ? { ...placePatch(file.place), parentDocumentId: null } : { parentDocumentId: parentId });
      else patch.parentDocumentId = parentId;
    }
    const document = await linear.getDocument(change.id, { withContent: true });
    const rereadAt = performance.now();
    if (document === null || document.trashed || document.archivedAt !== null) return skip(change.to, 'missing-in-linear');
    if (movedSinceCapture(document)) return skip(change.to, 'edited-in-linear');
    const renamed = change.title && posix.basename(change.from) !== posix.basename(change.to);
    if (changesPosition && (renamed || !titleNamesDestination(document, file))) patch.title = file.nesting.title.normalize('NFC');
    // A renamed or moved file whose document the pass has not placed: the record keeps the old path until it is, so
    // the next capture does not read the old title back as a rename.
    if (folderPage && !change.place && (change.title || change.parent) && !placedAsFile(document, file)) return skip(change.to, 'parent-waiting');
    const holds =
      (patch.content === undefined || (document.content != null && storedAs(document.content, patch.content))) &&
      (patch.title === undefined || document.title.normalize('NFC') === patch.title) &&
      (patch.parentDocumentId === undefined || document.parentId === patch.parentDocumentId) &&
      (!resolves(file.place) || inPlace(document, file.place));
    if (holds) {
      // Linear already holds the change: written by a run that stopped before recording it, or kept back by a partial record.
      if (patch.content !== undefined) {
        stored.set(change.to, { content: document.content ?? '', sent: patch.content, document });
        readBack = document;
      }
    } else {
      if (!(await unchangedSinceCapture(document, change.from))) return skip(change.to, 'edited-in-linear');
      await checkpoint('after-reread-before-write');
      // A recorded observation of the text: a rename or move changes the update time it holds.
      const recorded = ids.get(change.from);
      const blob = linearFiles.get(change.from);
      const observed = blob !== undefined && matchesVerifiedObservedBody(context.pushedKey, change.from, blob, recorded, document);
      let written: LinearDocument | undefined;
      const write = async () => {
        written = await timed(() => linear.updateDocument(change.id, patch, observed), rereadAt);
      };
      // A folder's page taken to another place takes its pages along: they must still fit there.
      if (folderPage && change.place && typeof patch.parentDocumentId === 'string') {
        if (!(await moveFitting(change.id, patch.parentDocumentId, write))) return skip(change.to, 'parent-waiting');
      } else await write();
      const updated = written as LinearDocument;
      if (patch.parentDocumentId !== undefined) parentsGiven.set(change.id, patch.parentDocumentId);
      if (change.place) movedPlaces.add(change.id);
      // Without a content write the merge result's file stands: Linear holds its body already.
      if (patch.content !== undefined) {
        stored.set(change.to, { content: updated.content ?? '', sent: patch.content, document: updated });
        readBack = updated;
      } else if (observed && updated.id === document.id && updated.content !== undefined && updated.content === document.content) {
        refreshed = observedFields(context.pushedKey, change.to, blob, updated);
      }
    }
    // The structural rules set Linear's title back: say so where people see it. The comment id follows from the
    // document and the merge, so a run that repeats this merge after stopping finds its comment instead of adding one.
    if (change.comment !== undefined && document.documentContentId !== null) {
      await linear.ensureDocumentComment(document.documentContentId, change.comment, stableId('retitled', change.id, merge.base));
    }
    const entry = nextIds.get(change.from);
    nextIds.delete(change.from);
    let next: IdEntry = entry !== undefined && entry.id === change.id ? {...entry} : {id: change.id};
    if (change.content) {
      // Linear holds git's text now: a README taken over a left-out one merges as any other from here.
      delete next.overLeftOut;
      delete next.gitConflict;
      delete next.pullRewrite;
      delete next.observedDigest;
      delete next.observedMac;
    } else if (change.from !== change.to) next = resigned(change.from, change.to, next);
    // The same text at the new time: a text past the Markdown limits is known to be held by this observation only.
    if (refreshed !== undefined) next = {...next, ...refreshed};
    const plain = plainFiles.get(change.to);
    if (plain !== undefined && plain.size > 0) next.plainFiles = [...plain];
    nextIds.set(change.to, next);
    if (readBack !== undefined) await reconcileMark(change.to, readBack);
    if (change.content) result.updated.push(change.to);
    if (change.from !== change.to || change.title || change.place) result.relocated.push({ from: change.from, to: change.to });
    return true;
  }

  async function create(change: CreateChange): Promise<boolean> {
    const pageId = intoParent.get(change.path);
    if (pageId !== undefined && (change.restore === undefined || pageId === change.restore.id)) return fillPage(change, pageId);
    const file = merge.result.get(change.path) as SideFile;
    const parentId = parentIdOf(file.nesting.parent, documentIds);
    if (parentId === undefined) return skip(change.path, 'parent-waiting');
    const body = await transformBody(transforms, change.path, splitFile(textOf(file)).body);
    const id = documentIds.get(change.path) as string;
    const listed = adoptable.get(change.path);
    const restoreId = change.restore?.recreate ?? change.restore?.id;
    const restoreCandidate = restoreId === undefined ? null : await linear.getDocument(restoreId, { withContent: true });
    if (change.restore !== undefined && (change.restore.recreate === undefined || (restoreCandidate !== null && (restoreCandidate.trashed || restoreCandidate.archivedAt !== null)))) {
      return restore(change, file, body, restoreCandidate, performance.now());
    }
    const existing = restoreCandidate ?? (listed === undefined || listed.id === restoreId ? null : await linear.getDocument(listed.id, { withContent: true }));
    const rereadAt = performance.now();
    if (listed !== undefined && (existing === null || existing.trashed || existing.archivedAt !== null)) return skip(change.path, 'missing-in-linear');
    let document: LinearDocument;
    /** A lost create renamed, moved or trashed before its read-back. */
    let changedBeforeRead = false;
    if (existing !== null) {
      const adopted = existing;
      if (!inPlace(adopted, file.place) || adopted.parentId !== parentId || adopted.title.normalize('NFC') !== file.nesting.title.normalize('NFC')) return skip(change.path, 'edited-in-linear');
      // Only a document that already holds this run's text is taken over. The capture did not see it, so any other
      // text may be a person's edit made since an interrupted run created it: it is left for the next capture, which
      // takes it in as a new document at this path for the merge with git's file.
      const held = withCurrentIds(adopted);
      if (!sameAsLinear(held.content ?? '', body)) {
        // The next capture reads its links by superseded ids as links to their paths only while those ids are kept.
        for (const { id } of supersededLinks(adopted.content ?? '')) keptSuperseded.add(id);
        return skip(change.path, 'edited-in-linear');
      }
      // Equal only with its links by superseded ids read as current ones: the links are written with the current ids.
      document = adopted;
      if (held !== adopted) {
        await checkpoint('after-reread-before-write');
        document = await timed(() => linear.updateDocument(adopted.id, { content: body }), rereadAt);
      }
      if (restoreCandidate === null) result.adopted.push(change.path);
    } else {
      try {
        // A create whose answer was lost is read back by its id: its document is this write only while it holds
        // the body, compared as an adopted one is, or exactly in the form Linear stores it (a reference link inline).
        const sameContent = (stored: string, sent: string) => sameAsLinear(stored, sent) || stored === fixText(sent);
        const input = { id, title: file.nesting.title.normalize('NFC'), content: body, ...(parentId === null ? {} : { parentDocumentId: parentId }) };
        document = await linear.createDocument(placeId(targets, file.place), input, { sameContent });
      } catch (error) {
        if (!(error instanceof LinearCreateEditedError)) throw error;
        if (!error.contentAsSent) {
          // Edited before the read: the text is a person's, not this run's. Like an adopted document that holds
          // other text, it is left for the next capture, which finds it by its reserved id.
          for (const { id: superseded } of supersededLinks(error.document.content ?? '')) keptSuperseded.add(superseded);
          return skip(change.path, 'edited-in-linear');
        }
        // Renamed, moved or trashed before the read, with this run's text: the create is this path's document, as
        // if the person changed it just after the answer. The next capture takes the change in, as for any mapped one;
        // until then it gets no mark, which could land outside the configured places.
        document = error.document;
        changedBeforeRead = true;
      }
      await checkpoint('document-created-before-ids-push');
    }
    stored.set(change.path, { content: document.content ?? '', sent: body, document });
    nextIds.set(change.path, { id: document.id });
    madeIds.add(document.id);
    result.created.push(change.path);
    if (!changedBeforeRead) await reconcileMark(change.path, document);
    return true;
  }

  /**
   * The document Linear removed while git changed its file is restored with
   * the same id, so its comments stay; the run summary, not a comment, says
   * why. A document a person changed since the capture read it (restored,
   * moved or edited) is left: the next capture takes that in.
   */
  async function restore(change: CreateChange, file: SideFile, body: string, removed: LinearDocument | null, rereadAt: number): Promise<boolean> {
    if (removed === null) return skip(change.path, 'missing-in-linear');
    const seen = options.captured?.get(removed.id);
    // The id comes from the ids state, which anyone who can push its ref may write: only a document Linear places
    // in a configured place (its trash and archive included) is the sync's to restore. The capture placed it (also
    // in a place an annotation change left this run), or the configured containers list it now. Any other stays.
    const before = seen ?? inPlaces.get(removed.id);
    if (before === undefined) return skip(change.path, 'missing-in-linear');
    if ((seen === undefined && !removed.trashed && removed.archivedAt === null) || !unchangedSince(removed, before)) return skip(change.path, 'edited-in-linear');
    const parentId = parentIdOf(file.nesting.parent, documentIds);
    if (parentId === undefined) return skip(change.path, 'parent-waiting');
    if (removed.trashed || removed.archivedAt !== null) {
      // Linear would refuse the body only after the restore: refuse it before anything changes there.
      const refusal = lengthRefusal({ content: body }, linear.facts);
      if (refusal !== undefined) throw new DocumentTooLongError('UpdateDocument', refusal);
      await linear.restoreDocument(removed.id);
      result.changed = true;
      // Unarchiving changes status and may change the timestamp. The text and location should still be the same.
      const restored = await linear.getDocument(removed.id, { withContent: true });
      rereadAt = performance.now();
      if (restored === null || restored.trashed || restored.archivedAt !== null) return skip(change.path, 'missing-in-linear');
      if (restored.title !== removed.title || restored.projectId !== removed.projectId || restored.teamId !== removed.teamId
        || restored.parentId !== removed.parentId || restored.content !== removed.content) return skip(change.path, 'edited-in-linear');
      const source = change.restore?.from;
      const inTargetPlace = inPlace(restored, file.place);
      const contentMatches = storedAs(restored.content ?? '', body);
      if (source !== undefined && inPlaces.has(removed.id) && textFolders.has(change.path) && (inTargetPlace || contentMatches)
        && (restored.parentId !== parentId || restored.title.normalize('NFC') !== file.nesting.title.normalize('NFC') || !inTargetPlace)) {
        // The next capture sees the restored pages in their original tree. Placement can then move the whole tree
        // by id, including any generated folder pages that need to be moved out of the way of the depth limit.
        let document = restored;
        if (!contentMatches) {
          await checkpoint('after-reread-before-write');
          document = await timed(() => linear.updateDocument(restored.id, { content: body }), rereadAt);
        }
        restoredBeforeMove.set(source, { path: change.path, sent: body, document });
        result.restored.push(change.path);
        return skip(change.path, 'parent-waiting');
      }
    }
    // Setting only the project or team would take a page out from under its parent: the parent decides the place.
    const where = parentId === null ? { ...placePatch(file.place), parentDocumentId: null } : { parentDocumentId: parentId };
    await checkpoint('after-reread-before-write');
    let written: LinearDocument | undefined;
    const write = async () => {
      written = await timed(() => linear.updateDocument(removed.id, { content: body, title: file.nesting.title.normalize('NFC'), ...where }), rereadAt);
    };
    // A folder's page comes back with the pages Linear archived with it: moved where git put it, they must still fit.
    if (textFolders.has(change.path) && where.parentDocumentId !== null) {
      if (!(await moveFitting(removed.id, where.parentDocumentId, write))) return skip(change.path, 'parent-waiting');
    } else await write();
    const document = written as LinearDocument;
    parentsGiven.set(removed.id, where.parentDocumentId);
    result.restored.push(change.path);
    madeIds.add(document.id);
    stored.set(change.path, { content: document.content ?? '', sent: body, document });
    const previous = nextIds.get(change.path);
    const entry = previous?.id === document.id ? {...previous} : {id: document.id};
    delete entry.observedDigest;
    delete entry.observedMac;
    nextIds.set(change.path, entry);
    await reconcileMark(change.path, document);
    return true;
  }

  /**
   * Whether this run can write nothing to Linear: the merge result is the tree Linear holds already (no document
   * or linked file differs and nothing moved), no upload is rebuilt, no hold is released and no document must be
   * written again with a superseded id. So it is after the sync pull request's merge, which only moves `linear`.
   */
  async function writesNothing(): Promise<boolean> {
    if (merge.changes.length > 0 || cacheLost || releasing || supersededBefore.size > 0) return false;
    if ([...reserved].some(([path, id]) => ids.has(path) && ids.get(path)?.id !== id)) return false;
    return merge.tree === await git.revParse(`${linearTip}^{tree}`);
  }

  /**
   * Documents to restore that Linear no longer has at all are created again,
   * and the summary says their comments are lost. Decided before the
   * transforms run, so links to them carry the new id, which is derived from
   * the old one: a run that stops after creating it finds it again. When
   * Linear cannot be asked here, the write reads the documents again and
   * skips those it does not find.
   */
  async function findGoneRestores(): Promise<void> {
    const restoring = merge.changes.filter((change): change is CreateChange => change.kind === 'create' && change.restore !== undefined);
    if (restoring.length === 0) return;
    let found: LinearDocument[];
    try {
      found = await linear.getDocuments(restoring.map((change) => (change.restore as NonNullable<CreateChange['restore']>).id));
    } catch (error) {
      if (!(error instanceof LinearError)) throw error;
      return;
    }
    const present = new Set(found.map((document) => document.id));
    for (const change of restoring) {
      const restore = change.restore as NonNullable<CreateChange['restore']>;
      if (present.has(restore.id)) continue;
      change.restore = { ...restore, recreate: stableId('recreated', restore.id) };
      const entry = merge.decided.find((decided) => decided.path === change.path);
      if (entry !== undefined) entry.summary = restore.gone;
    }
  }

  /**
   * Sets or clears the document's status mark from the text Linear now
   * stores (conflict markers show the conflict mark), and records the
   * document's own icon and color in `ids` before the mark replaces them.
   * When Linear stores the text past the Markdown limits, the body this run
   * sent, which was within them, shows whether it holds conflict markers.
   */
  async function reconcileMark(path: string, document: LinearDocument): Promise<void> {
    const entry = nextIds.get(path);
    if (entry === undefined || entry.id !== document.id || document.content === undefined) return;
    const outcome = await reconcileDocumentMark({
      document,
      entry,
      linear,
      sentBody: stored.get(path)?.sent,
      includeUpdatedBody: true,
      onConflictNotice: (change) => result.conflictNotices[change].push(path),
      persistEntry: async (next) => {
        nextIds.set(path, next);
        await pushIds();
      },
    });
    const updated = outcome.updatedDocument;
    const written = stored.get(path);
    if (written !== undefined && updated !== undefined && matchesObservedBody(updated, document)) written.document = updated;
  }

  /**
   * A page whose README is held over git's left-out one (`overLeftOut`) keeps its own text, so its markers cannot
   * show git's conflict: the tracked branch's README does. Not the local merge result: a partial record before it can
   * hold the page's own text there. The entry records the answer (`gitConflict`), which capture marks by too, and the
   * page is read only when its mark would change. Writing git's text to the page drops both flags, and its write sets
   * the mark from the text sent (`reconcileMark`).
   * Capture knows the page's text only by its observation (the text and the update time it read). A mark's icon and
   * comment move the update time: the page is read again after them, and the observation follows when it still holds
   * the text observed (`remarked`).
   */
  async function markHeldOver(): Promise<void> {
    const over = [...nextIds].filter(([path, entry]) => entry.overLeftOut === true && !stored.has(path));
    if (over.length === 0) return;
    // Only a regular file is a README: a gitlink there is left out by the mapping and has no text.
    const gitFiles = new Map((await listTree(git, tracked)).filter((file) => file.type === 'blob').map((file) => [file.path, file.oid]));
    const held = over.filter(([path]) => gitFiles.has(path));
    const texts = await readBlobs(git, held.map(([path]) => gitFiles.get(path) as Oid));
    /** Where the `linear` tip has each document: its observation is signed for that file. */
    const tipPaths = new Map([...ids].map(([path, entry]) => [entry.id, path]));
    for (const [path, found] of held) {
      // A text past the Markdown limits cannot tell whether its markers are gone: the answer stays as it was.
      const gitConflict = heldGitConflict((texts.get(gitFiles.get(path) as Oid) as Buffer).toString('utf8')) ?? found.gitConflict === true;
      const entry: IdEntry = { ...found };
      if (gitConflict) entry.gitConflict = true;
      else delete entry.gitConflict;
      nextIds.set(path, entry);
      const notice = entry.saved?.notice;
      const marked = notice?.kind === 'conflict' && notice.posted;
      // A blocked mark is capture's: its findings on the page's text come first. A suspended page's mark follows its lane.
      if (entry.suspended !== undefined || notice?.kind === 'blocked' || (gitConflict ? marked : notice?.kind !== 'conflict')) continue;
      // Only a page in the places as capture left it: one moved out since, or one capture did not take in, is not marked.
      const listed = inPlaces.get(entry.id);
      if (listed === undefined || listed.trashed || listed.archivedAt !== null || options.unacceptedIds?.has(entry.id) === true) continue;
      let document: LinearDocument | null = null;
      try {
        document = await linear.getDocument(entry.id, { withContent: true });
        if (document === null || document.content === undefined || movedSinceCapture(document)
          || document.projectId !== listed.projectId || document.teamId !== listed.teamId) continue;
        await reconcileDocumentMark({
          document,
          entry,
          linear,
          gitConflict,
          ...decorationFollower(path, document, tipPaths.get(entry.id)),
          onConflictNotice: (change) => result.conflictNotices[change].push(path),
          persistEntry: persistMark(path),
        });
      } catch (error) {
        // A page whose own text is past the Markdown limits keeps its mark: whether it holds markers cannot be told.
        if (error instanceof MarkdownLimitError) continue;
        // The writes are done: a stop ends the marks and leaves them, as a failed request does, to the next run, which
        // the partial record brings back here.
        if (!(error instanceof LinearError)) throw error;
        marksLeft = true;
        if (error instanceof LinearStoppedError) {
          result.stopped = error.reason;
          return;
        }
        result.failed.push({ path, operation: error.operation, error: describeLinearError(error) });
      }
      if (document !== null && document.content !== undefined) await followObservation(path, document, tipPaths.get(entry.id));
    }
  }

  /**
   * A removed folder text's page kept as its folder's page is to hold the generated heading, which shows no conflict:
   * its mark goes first, while its entry still holds the page's own icon and color. A failed clear fails the change,
   * so the entry stays and the next run clears it; the page's observation follows what the clear did.
   */
  async function clearKeptMark(change: TrashChange, document: LinearDocument, heading: string): Promise<void> {
    const entry = nextIds.get(change.path);
    if (entry?.saved === undefined) return;
    let outcome: Awaited<ReturnType<typeof reconcileDocumentMark>>;
    try {
      outcome = await reconcileDocumentMark({
        // The mark is planned for the text the page is about to hold.
        document: { ...document, content: heading },
        entry,
        linear,
        ...decorationFollower(change.path, document, change.path),
        onConflictNotice: (notice) => result.conflictNotices[notice].push(change.path),
        persistEntry: persistMark(change.path),
      });
    } catch (error) {
      if (error instanceof LinearError && !(error instanceof LinearStoppedError)) await followObservation(change.path, document, change.path);
      throw error;
    }
    // Before the heading's write, which can still fail and leave the page as it is, with the update time the clear left.
    if (outcome.updated || outcome.commented) await followObservation(change.path, document, change.path);
  }

  /**
   * After a mark of a held-over page (done or failed part way), reads the page again: when it still holds the text
   * capture observed, the observation takes the update time the mark left, and `record` signs it for the file it records.
   */
  async function followObservation(path: string, before: LinearDocument, tipPath: string | undefined): Promise<void> {
    if (!followsObservation(before, tipPath)) return;
    let after: LinearDocument | null;
    try {
      after = await linear.getDocument(before.id, { withContent: true });
    } catch (error) {
      if (!(error instanceof LinearError)) throw error;
      marksLeft = true;
      if (error instanceof LinearStoppedError) result.stopped = error.reason;
      return;
    }
    if (after !== null) observe(path, before, after);
  }

  /** Saves a mark's entry, with the observation the page's decoration was followed to this run. */
  function persistMark(path: string): MarkOptions['persistEntry'] {
    return async (next) => {
      const current = nextIds.get(path);
      nextIds.set(path, remarked.has(next.id) && current !== undefined ? { ...next, observedDigest: current.observedDigest, observedMac: undefined } : next);
      await pushIds();
    };
  }

  /** Whether the page's recorded observation is the one capture verified for the tip's file: only that one follows. */
  function followsObservation(before: LinearDocument, tipPath: string | undefined): boolean {
    const tipBlob = tipPath === undefined ? undefined : linearFiles.get(tipPath);
    return tipPath !== undefined && tipBlob !== undefined && matchesVerifiedObservedBody(context.pushedKey, tipPath, tipBlob, ids.get(tipPath), before);
  }

  /** The observation takes the page's update time when the page still holds the observed text. */
  function observe(path: string, before: LinearDocument, after: LinearDocument): void {
    if (after.content === undefined || after.updatedAt === before.updatedAt || !matchesObservedBody(after, before)) return;
    nextIds.set(path, { ...(nextIds.get(path) as IdEntry), observedDigest: observedDigest(after), observedMac: undefined });
    remarked.add(before.id);
  }

  /**
   * The decoration's answer, with its text, as soon as Linear gives it: the observation follows it before the
   * notice's requests, so a stop or a failure between them leaves no update time the record does not know.
   */
  function decorationFollower(path: string, before: LinearDocument, tipPath: string | undefined): Pick<MarkOptions, 'includeUpdatedBody' | 'onDecorated'> {
    if (!followsObservation(before, tipPath)) return {};
    return { includeUpdatedBody: true, onDecorated: async (updated) => observe(path, before, updated) };
  }

  /**
   * Forgets the id of a document whose file is gone. A released episode's comment that the hold step has not
   * resolved yet (a failed write) keeps the entry: the hold step resolves that comment, then drops it.
   */
  function forgetEntry(path: string): void {
    const entry = nextIds.get(path);
    if (entry !== undefined && releasedHold(entry)) return;
    nextIds.delete(path);
  }

  /**
   * Records a page about to go to the top level with the parent it is under now; an earlier record of a page under a
   * parent now is replaced. True when the record changed.
   */
  function park(id: string): boolean {
    const parentId = givenParent(id, inPlaces.get(id)?.parentId);
    if (parentId === null || parentId === undefined || nextParked.get(id) === parentId) return false;
    nextParked.set(id, parentId);
    return true;
  }

  /**
   * The recorded pages that are still at the top level as this run leaves them, or may be (a move there not answered),
   * and live: the next run puts them back, and drops a record whose page it finds under its parent.
   */
  function parkedNow(): Map<string, string> {
    const top = topInGit();
    // A page someone trashed or archived in Linear is not live: it holds no parent, unless its detach is unanswered.
    const gone = (id: string) => { const page = inPlaces.get(id); return page !== undefined && (page.trashed || page.archivedAt !== null); };
    return new Map([...nextParked].filter(([id]) => !trashedIds.has(id) && (placed?.detaching.has(id) === true || (!gone(id) && givenParent(id, inPlaces.get(id)?.parentId) === null && !top.has(id)))));
  }

  /** The pages git puts at the top level of their place: one parked there is where git has it, and is not parked. */
  function topInGit(): Set<string> {
    const top = new Set<string>();
    // At the top level of git's place for it, in that place and with a title that names git's file or folder as this
    // run leaves it: a page whose move to another place, or whose rename, did not happen is still parked where it was.
    const there = (id: string, place: Place, named: (page: LinearDocument) => boolean) => {
      const page = placed?.moved.get(id) ?? inPlaces.get(id);
      if (page !== undefined && resolves(place) && inPlace(page, place) && named(page)) top.add(id);
    };
    for (const [path, file] of merge.result) {
      const id = documentIds.get(path);
      if (id !== undefined && file.nesting.parent === null) there(id, file.place, (page) => titledAsFile(page, file));
    }
    for (const [zone, nesting] of merge.resultNesting) {
      for (const folder of nesting.folders) {
        if (folder.parent !== null) continue;
        const path = inZoneOf(zone, folder.folder);
        const text = folderTexts.get(path);
        const id = text !== undefined && merge.result.has(text)
          ? documentIds.get(text)
          : (nextFolders.get(path) ?? keptFolders.get(path) ?? leftOutTextPages.get(path) ?? madeTextPages.get(path))?.id;
        const owner = nearestZone(merge.resultZones, path);
        if (id !== undefined && owner !== undefined) there(id, placeOf(owner), (page) => page.title.normalize('NFC') === folder.title.normalize('NFC') || titleNamesFolder(path, page));
      }
    }
    return top;
  }

  /** Pushes the id map on its own, with its lease, so a saved icon is durable before the mark replaces it. */
  async function pushIds(): Promise<void> {
    for (const path of nextIds.keys()) nextReserved.delete(path);
    const next = await commitIds(git, expected.ids, nextIds, identity, { message: IDS_MESSAGE, reserved: nextReserved, superseded: nextSuperseded(), folders: nextFolders, parked: nextParked });
    const pushed = await pushAtomic(git, options.config, [{ ref: stateRef(options.config, 'ids'), expected: expected.ids, next }]);
    if (!pushed.ok) throw new StateMovedError();
    expected.ids = next;
  }

  /** A removed folder text's document, kept as its folder's page: its text becomes the generated heading. */
  async function keepPage(change: TrashChange): Promise<boolean> {
    const document = await linear.getDocument(change.id, { withContent: true });
    const rereadAt = performance.now();
    if (document === null || document.trashed || document.archivedAt !== null) return skip(change.path, 'missing-in-linear');
    if (movedSinceCapture(document) || !(await unchangedSinceCapture(document, change.path))) return skip(change.path, 'edited-in-linear');
    const heading = generatedHeading(document.title);
    await clearKeptMark(change, document, heading);
    if (!isGeneratedHeading(document.title, document.content ?? '')) {
      await checkpoint('after-reread-before-write');
      await timed(() => linear.updateDocument(change.id, { content: heading }), rereadAt);
    }
    // Its file is gone; its page stays as the folder's, with the generated heading.
    result.updated.push(change.path);
    return true;
  }

  /** The parent folders of each zone's nesting, in repository paths, with each one's text file if it has one. */
  function parentFolders(nesting: ReadonlyMap<string, { folders: ReadonlyArray<{ folder: string; text?: string }> }>): Map<string, string | undefined> {
    const found = new Map<string, string | undefined>();
    for (const [zone, { folders: parents }] of nesting) {
      for (const parent of parents) found.set(inZoneOf(zone, parent.folder), parent.text === undefined ? undefined : inZoneOf(zone, parent.text));
    }
    return found;
  }

  /**
   * A folder git renamed keeps its page: an entry of `folders.json` whose folder is gone follows its files, when git
   * moved them all to one new folder without a text, or with a text Linear has no document for yet (a README added
   * with the rename, which then fills the page), so the placement pass renames the page and its pages stay.
   */
  function followMovedFolders(): void {
    const moves = [...merge.changes, ...merge.unchanged].filter((change): change is KeepChange => change.kind === 'keep' && change.from !== change.to);
    for (const [folder, entry] of [...nextFolders]) {
      if (resultFolders.has(folder)) continue;
      const targets = new Set<string>();
      for (const move of moves) {
        if (!move.from.startsWith(`${folder}/`)) continue;
        const rest = move.from.slice(folder.length + 1);
        targets.add(move.to.endsWith(`/${rest}`) ? move.to.slice(0, -(rest.length + 1)) : '\0');
      }
      const [target] = targets;
      const text = target === undefined ? undefined : resultFolders.get(target);
      if (targets.size !== 1 || target === undefined || !resultFolders.has(target) || (text !== undefined && ids.has(text)) || nextFolders.has(target)) continue;
      nextFolders.delete(folder);
      nextFolders.set(target, entry);
      followed.set(target, folder);
    }
  }

  /**
   * The document of a folder's text that Linear already has, when it is not the folder's recorded page: git renamed a
   * file of the folder (or moved one into it) to its text, so that document is the folder's page now, and the pass
   * placed the folder's pages under it.
   */
  function textPageOf(folder: string): string | undefined {
    const text = resultFolders.get(folder);
    if (text === undefined || !merge.result.has(text) || creates.some((change) => change.path === text)) return undefined;
    const id = documentIds.get(text);
    return id !== undefined && id !== nextFolders.get(folder)?.id && pageExists(id) ? id : undefined;
  }

  /**
   * The pages of folders git removed, and of folders whose text's document took their place (`textPageOf`), deepest
   * first, once nothing is left under them: each is trashed and leaves `folders.json`. A page that still has pages
   * (one a person added in Linear) stays, and so does its entry.
   */
  async function removeGoneFolders(): Promise<void> {
    // A folder whose move is waiting keeps its old entry until the next run.
    const held = new Set([...followed].filter(([to]) => unplacedFolders.has(to)).map(([, from]) => from));
    const gone = [...nextFolders.keys()].filter((folder) => !held.has(folder) && (!resultFolders.has(folder) || textPageOf(folder) !== undefined))
      .sort((a, b) => b.split('/').length - a.split('/').length || compare(a, b));
    if (gone.length === 0) return;
    const listing = await readContainerDocuments(context);
    const all = [...listing.values()].flat();
    /** Reports a kept page once a run, though the cleanup may pass over it again. */
    const kept = (folder: string, reason: SkipReason) => {
      if (!result.skipped.some((entry) => entry.path === `${folder}/` && entry.reason === reason)) skip(`${folder}/`, reason);
    };
    /** The pages parked as this run leaves them, with their parents: a parent's page is kept while one of them is live. */
    const parkedPages = [...parkedNow()];
    for (const folder of gone) {
      const id = (nextFolders.get(folder) as { id: string }).id;
      /** Whether git still has the folder: its text's document took this page's place. */
      const replaced = resultFolders.has(folder);
      const page = all.find((document) => document.id === id);
      // Pages this run trashed (deeper folders' pages first) no longer hold their parent: the listing predates them.
      // A page parked at the top level still holds its recorded parent: the next capture reads it there.
      const parkedUnder = parkedPages.some(([page, parent]) => parent === id && !trashedIds.has(page));
      if (page !== undefined && (parkedUnder || all.some((document) => document.parentId === id && !document.trashed && document.archivedAt === null && !trashedIds.has(document.id)))) {
        kept(folder, 'pages-remain');
        continue;
      }
      const path = `${folder}/`;
      const at = result.skipped.findIndex((entry) => entry.path === path && entry.reason === 'pages-remain');
      if (at >= 0) result.skipped.splice(at, 1);
      if (page !== undefined && !page.trashed && page.archivedAt === null) {
        // A page someone wrote in since it was made is kept. The next capture takes its text in: as the folder's README
        // when the folder is gone, or as the README of a suffixed folder of its own when the folder has its text.
        const read = await linear.getDocument(id, { withContent: true, withLiveChildren: true });
        if (read !== null && !read.trashed && read.archivedAt === null) {
          if (!isGeneratedHeading(read.title, read.content ?? '')) {
            if (replaced) kept(folder, 'edited-in-linear');
            continue;
          }
          // Renamed or moved since capture or since the listing (out of the synchronized places too): the page and
          // its entry stay for the next capture. A rename with its heading along still reads as a generated page.
          const seen = placed?.moved.get(id) ?? options.captured?.get(id);
          if (options.unacceptedIds?.has(id) === true || movedSinceCapture(read) || (seen !== undefined && read.title !== seen.title) || read.title !== page.title || read.parentId !== page.parentId || read.projectId !== page.projectId || read.teamId !== page.teamId) {
            kept(folder, 'edited-in-linear');
            continue;
          }
          // A page someone put under it since the listing would go with it (Linear archives a trashed page's pages).
          if (read.hasLiveChildren) {
            kept(folder, 'pages-remain');
            continue;
          }
          await linear.trashDocument(id);
          trashedIds.add(id);
          result.trashed.push(path);
        }
      }
      nextFolders.delete(folder);
    }
  }


  /** The id of a folder's page: its text file's document, or its own from `folders.json`; null at the top of the zone. */
  function parentIdOf(folder: string | null, textIds: ReadonlyMap<string, string>): string | null | undefined {
    if (folder === null) return null;
    const text = folderTexts.get(folder);
    const id = text !== undefined && merge.result.has(text) ? textIds.get(text) : nextFolders.get(folder)?.id ?? keptFolders.get(folder)?.id ?? leftOutTextPages.get(folder)?.id;
    // Only a page that is there: a reserved id whose create has not run (or failed) is no parent yet.
    return id !== undefined && pageExists(id) ? id : undefined;
  }

  /** Whether a page is live in Linear: listed so, or made or placed by this run, and not trashed by it. */
  function pageExists(id: string): boolean {
    if (trashedIds.has(id)) return false;
    if (madeIds.has(id) || placed?.done.has(id) === true) return true;
    const listed = inPlaces.get(id);
    return listed !== undefined && !listed.trashed && listed.archivedAt === null;
  }

  /** Whether a document already has the parent and title its file gives it, as the placement pass leaves it. */
  function placedAsFile(document: LinearDocument, file: SideFile): boolean {
    return document.parentId === parentIdOf(file.nesting.parent, documentIds) && titledAsFile(document, file);
  }

  /**
   * Whether a document has git's title for its file, or one that names the file: a capture-suffixed folder's page keeps
   * its Linear title. An untitled one counts only under the name git gives an untitled document, not under any kept
   * name, so a rename of it that Linear refused does not count as made.
   */
  function titledAsFile(document: LinearDocument, file: SideFile): boolean {
    if (document.title.normalize('NFC') === file.nesting.title.normalize('NFC')) return true;
    if (!isUntitled(document.title)) return titleNamesDestination(document, file);
    const ownFolder = textFolders.get(file.path);
    if (ownFolder !== undefined) return titleNamesFolder(ownFolder, document);
    const { folder, tail } = fileTitleLocation(file);
    return documentPath(folder, document.title, document.id, new Set(), file.path, undefined, tail) === file.path;
  }

  /** Ids of the merge result's files whose documents stay in their place: the documents the placement pass places. */
  function placedIds(): Map<string, string> {
    const kept = new Map<string, string>();
    for (const [path, entry] of ids) if (merge.result.has(path)) kept.set(path, entry.id);
    for (const change of [...merge.changes, ...merge.unchanged]) {
      if (change.kind !== 'keep') continue;
      // A file git moved to another place, or a plain file it renamed or moved in its place, moves with its own
      // write: one update with its text. Folder pages are the pass's, so their pages can follow them; a folder's
      // text moved to another place keeps its id, so the pass waits for its write instead of making another page.
      if ((change.place && !textFolders.has(change.to)) || ((change.title || change.parent) && !textFolders.has(change.to))) kept.delete(change.to);
      else kept.set(change.to, change.id);
    }
    for (const change of merge.changes) if (change.kind === 'create') kept.delete(change.path);
    return kept;
  }

  /**
   * Moves a page with its pages within Linear's five levels (see depth.ts): `move` makes the move. The pages that
   * would end below the fifth level go to the top level of their place first, and once it is made, each goes where git
   * puts it, the same way. A page of a folder git no longer has stays there: `removeGoneFolders` trashes it after the
   * writes. False, with nothing moved, when a page in the way has no place this run can give it (changed in Linear
   * since the capture, or its folder's page not in place).
   */
  async function moveFitting(id: string, parentId: string | null, move: () => Promise<void>): Promise<boolean> {
    const listing = [...(await readContainerDocuments(context)).values()].flat();
    const tree = new PageTree(listing.map((document) => ({ id: document.id, parentId: document.parentId, title: document.title, live: !document.trashed && document.archivedAt === null })));
    const ends = pageEnds(new Map(listing.map((document) => [document.id, document])));
    const fit = async (page: string, parent: string | null, apply: () => Promise<void>): Promise<boolean> => {
      const cut = tree.cut(page, tree.levelUnder(parent));
      if (cut.some((below) => !ends.has(below))) return false;
      // Every page in the way is recorded (`map`, so none is passed over), and pushed once when one changed.
      if (cut.map(park).some(Boolean)) await pushIds();
      for (const below of cut) {
        await linear.updateDocument(below, { parentDocumentId: null });
        parentsGiven.set(below, null);
        tree.put(below, null, tree.titleOf(below) as string);
      }
      await apply();
      tree.put(page, parent, tree.titleOf(page) ?? '');
      for (const below of cut) {
        const end = ends.get(below);
        if (end === undefined || end === 'gone') continue;
        const placed = await fit(below, end.parentId, async () => {
          await linear.updateDocument(below, { title: end.title, parentDocumentId: end.parentId });
          parentsGiven.set(below, end.parentId);
        });
        // Left at the top level: the run is not complete, and the next one puts it where git has it.
        if (!placed) skip(end.path, 'parent-waiting');
      }
      return true;
    };
    return fit(id, parentId, move);
  }

  /**
   * Where git puts each page as this run knows it, by id: its parent and title, or 'gone' for the page of a folder git
   * no longer has. Pages changed in Linear since the capture or since this run read them (`now`, a listing just
   * taken), or that capture did not take in, are not here.
   */
  function pageEnds(now: ReadonlyMap<string, LinearDocument>): Map<string, { parentId: string | null; title: string; path: string } | 'gone'> {
    const ends = new Map<string, { parentId: string | null; title: string; path: string } | 'gone'>();
    const settled = (id: string, title?: string) => {
      const page = now.get(id);
      if (page === undefined || page.trashed || page.archivedAt !== null || movedSinceCapture(page) || options.unacceptedIds?.has(id) === true) return false;
      // Renamed since: a title this run last saw (or the capture read), or the one git gives it.
      const seen = placed?.moved.get(id) ?? options.captured?.get(id) ?? inPlaces.get(id);
      const named = page.title.normalize('NFC');
      return named === title || seen === undefined || named === seen.title.normalize('NFC');
    };
    for (const [path, file] of merge.result) {
      const id = documentIds.get(path);
      const page = id === undefined ? undefined : now.get(id);
      const title = page !== undefined && titleNamesDestination(page, file) ? page.title : file.nesting.title.normalize('NFC');
      const parentId = id === undefined || !settled(id, title) ? undefined : parentIdOf(file.nesting.parent, documentIds);
      if (id !== undefined && parentId !== undefined) ends.set(id, { parentId, title, path });
    }
    for (const [zone, nesting] of merge.resultNesting) {
      const inZone = (folder: string) => (zone === '' ? folder : `${zone}/${folder}`);
      for (const folder of nesting.folders) {
        const id = nextFolders.get(inZone(folder.folder))?.id ?? keptFolders.get(inZone(folder.folder))?.id;
        const parentId = id === undefined || ends.has(id) || !settled(id, folder.title) ? undefined : parentIdOf(folder.parent === null ? null : inZone(folder.parent), documentIds);
        if (id !== undefined && parentId !== undefined) ends.set(id, { parentId, title: folder.title, path: `${inZone(folder.folder)}/` });
      }
    }
    for (const [folder, { id }] of nextFolders) if (!resultFolders.has(folder) && !ends.has(id) && settled(id)) ends.set(id, 'gone');
    return ends;
  }

  /** Plain files git moved or renamed, in their place or to another: their own writes move them (see `placedIds`). */
  function movedPlainFiles(): Map<string, string> {
    const moved = new Map<string, string>();
    for (const change of [...merge.changes, ...merge.unchanged]) {
      if (change.kind === 'keep' && (change.place || change.title || change.parent) && !textFolders.has(change.to)) moved.set(change.to, change.id);
    }
    return moved;
  }

  /**
   * A folder's new text file whose document is the folder's page: the pass created the page with the text, or the
   * page from `folders.json` takes the text now, while it still holds only its generated heading.
   */
  async function fillPage(change: CreateChange, id: string): Promise<boolean> {
    const file = merge.result.get(change.path) as SideFile;
    const body = await transformBody(transforms, change.path, splitFile(textOf(file)).body);
    let document = placed?.createdTexts.get(change.path);
    if (document !== undefined) result.created.push(change.path);
    else {
      // Only a page in the synchronized places, or one this run made or placed, is filled: a reserved id is repository
      // data and may name any document.
      if (!inPlaces.has(id) && placed?.moved.has(id) !== true && placed?.done.has(id) !== true && !madeIds.has(id)) return skip(change.path, 'parent-waiting');
      const page = await linear.getDocument(id, { withContent: true });
      const rereadAt = performance.now();
      if (page === null || page.trashed || page.archivedAt !== null) return skip(change.path, 'missing-in-linear');
      // Moved since capture or since the run listed it (as this run left it), out of the synchronized places too:
      // the text waits for the next capture.
      const listed = placed?.moved.get(id) ?? inPlaces.get(id);
      const carried = carriedBy(page.id);
      if (movedSinceCapture(page) || (listed !== undefined && (page.parentId !== listed.parentId || (!carried && (page.projectId !== listed.projectId || page.teamId !== listed.teamId))))) {
        return skip(change.path, 'edited-in-linear');
      }
      // Wherever the run read or left it, the page it fills is in the file's place now.
      if (!resolves(file.place) || !inPlace(page, file.place)) return skip(change.path, 'edited-in-linear');
      if (!storedAs(page.content ?? '', body)) {
        if (!isGeneratedHeading(page.title, page.content ?? '')) return skip(change.path, 'edited-in-linear');
        await checkpoint('after-reread-before-write');
        document = await timed(() => linear.updateDocument(id, { content: body }, true), rereadAt);
      } else document = page;
      result.adopted.push(change.path);
    }
    stored.set(change.path, { content: document.content ?? '', sent: body, document });
    nextIds.set(change.path, { id: document.id });
    const folder = textFolders.get(change.path);
    if (folder !== undefined && nextFolders.get(folder)?.id === document.id) nextFolders.delete(folder);
    await reconcileMark(change.path, document);
    return true;
  }

  /** A document's place as a patch: a project, or a team without a project. */
  function placePatch(place: Place): Pick<DocumentPatch, 'projectId' | 'teamId'> {
    const where = placeId(targets, place);
    return 'projectId' in where ? { projectId: where.projectId } : { teamId: where.teamId, projectId: null };
  }

  function skip(path: string, reason: SkipReason): false {
    result.skipped.push({ path, reason });
    return false;
  }

  /** The plan transforms are given: what this run overwrites and creates. */
  function transformPlan(): InitialSyncPlan {
    const plan: InitialSyncPlan = { create: [], overwrite: [], trash: [], leftOut: [] };
    for (const change of merge.changes) {
      if (change.kind === 'trash') continue;
      const path = changePath(change);
      const file = merge.result.get(path) as SideFile;
      if (change.kind === 'keep') plan.overwrite.push({ path, title: file.title, place: file.place, documentId: change.id });
      else plan.create.push({ path, title: file.title, place: file.place });
    }
    plan.leftOut = merge.leftOut.map((entry) => ({ path: entry.path, rules: entry.rules, lines: [] }));
    return plan;
  }

  /** Step 5: commits what Linear holds and pushes `linear`, `ids` and `uploads` together. Null when a ref moved. */
  async function record(merged: boolean): Promise<SyncRecord | null> {
    const changes = new Map<string, string | Buffer | null>();
    /** Paths the record takes from the `linear` tip, filled in after the written documents. */
    const fromTip = new Set<string>();
    const keepTip = (path: string) => fromTip.add(path);

    // Written documents: the merge result's front matter and what Linear stored.
    for (const [path, { content, sent }] of stored) {
      const file = merge.result.get(path) as SideFile;
      const body = restoreWrittenBody(transforms, path, content, sent, context.mapping.files);
      const text = body === undefined ? textOf(file) : joinFile(splitFile(textOf(file)).head, body);
      if (resultFiles.get(path) !== undefined && text === textOf(file)) continue;
      changes.set(path, text);
    }
    // Changes not made, and files git could not merge: as the `linear` tip has them.
    for (const change of notDone) for (const path of pathsOf(change)) keepTip(path);
    for (const path of merge.conflicts) keepTip(path);
    if (!merged) {
      // Files whose change shows only through documents (an image's bytes, an annotation that moves a folder) stay as
      // the tip has them, so the next run sees the change again; documents already updated then need no write. A
      // folder's README that is not an annotation is its page's text: it is recorded as written, as any document is.
      for (const path of new Set([...linearFiles.keys(), ...resultFiles.keys()])) {
        const derived = !path.endsWith('.md') || annotationReadme(path);
        if (derived && linearFiles.get(path) !== resultFiles.get(path)) keepTip(path);
      }
    }
    for (const entry of merge.held) if (!heldOver.includes(entry)) keepTip(entry.from);
    // A document waiting for its repair was not written: the record keeps Linear's text, which the repair matches.
    for (const path of pendingRepairs) keepTip(path);
    // Linear holds a left-out file as the tip has it. A partial record keeps the merge base, so recording the
    // merge result's version would make it an edit (or addition) of Linear's side, and its fix in git a conflict
    // with it in the next run. A held rename's new path is left out or in conflict, so it stays as the tip has it.
    if (!merged) for (const path of [...merge.leftOut.map((entry) => entry.path), ...leftOutNew.map((change) => change.path), ...leftOutOver]) keepTip(path);
    // A README taken over a left-out one that git renamed keeps its old path and id in a partial record, as the tip
    // has them: the next run sees the rename again.
    if (!merged) for (const {from, to} of renamedOver) {
      keepTip(from);
      const entry = nextIds.get(to);
      if (entry === undefined || nextIds.has(from)) continue;
      nextIds.set(from, entry);
      nextIds.delete(to);
    }
    const tipBlobs = await readBlobs(git, [...fromTip].flatMap((path) => (linearFiles.has(path) ? [linearFiles.get(path) as Oid] : [])));
    for (const path of fromTip) {
      const oid = linearFiles.get(path);
      changes.set(path, oid === undefined ? null : (tipBlobs.get(oid) as Buffer));
    }
    // Keep the text, front matter and id at the source until the folder moves. Capture then recognizes the restored
    // page as the same file, including when a sibling file supplies the folder's text.
    // A replacement already written at the source owns that record. Keep the restore's destination reservation so
    // the next run can still recognize the original page.
    const canRecordAtSource = (path: string, id: string) => (nextIds.get(path)?.id ?? id) === id;
    const restoresAtSource = [...restoredBeforeMove].filter(([source, { document }]) => canRecordAtSource(source, document.id));
    const restoredChildren = new Map<string, string>();
    for (const [source, { path, sent, document }] of restoresAtSource) {
      const file = merge.result.get(path) as SideFile;
      const body = restoreWrittenBody(transforms, path, document.content ?? '', sent, context.mapping.files);
      changes.set(source, body === undefined ? textOf(file) : joinFile(splitFile(textOf(file)).head, body));
      nextIds.set(source, { id: document.id });
      nextReserved.delete(path);
      const sourceFolder = source.endsWith('/README.md') ? posix.dirname(source) : source.slice(0, -'.md'.length);
      for (const change of notDone) {
        if (change.kind !== 'create' || change.restore === undefined || !change.restore.from.startsWith(`${sourceFolder}/`)) continue;
        if (!canRecordAtSource(change.restore.from, change.restore.id)) continue;
        const page = inPlaces.get(change.restore.id);
        // An independently trashed child stays in the trash. The next capture reads every other child as the same
        // file it was before Linear archived the subtree, with its Git front matter and path intact.
        if (page === undefined || page.trashed || page.archivedAt === null) continue;
        let parent = page.parentId;
        for (let level = 1; parent !== null && parent !== document.id && level < MAX_LEVELS; level += 1) {
          parent = inPlaces.get(parent)?.parentId ?? null;
        }
        if (parent !== document.id) continue;
        restoredChildren.set(change.restore.from, change.restore.id);
        nextReserved.delete(change.path);
      }
    }
    if (restoredChildren.size > 0) {
      const base = await filesOf(git, merge.base);
      const bodies = await readBlobs(git, [...restoredChildren.keys()].flatMap((path) => base.has(path) ? [base.get(path) as Oid] : []));
      for (const [path, id] of restoredChildren) {
        const oid = base.get(path);
        if (oid === undefined) continue;
        changes.set(path, bodies.get(oid) as Buffer);
        nextIds.set(path, { id });
      }
    }

    // A held document is written only when no plain link of it names a regular repository file now: each one it keeps
    // names a path that is absent or not a regular file, and keeps its provenance unknown, so the file stays plain
    // should one come back there after the hold is released.
    for (const path of held) {
      const entry = nextIds.get(path);
      const file = merge.result.get(path);
      if (!stored.has(path) || entry === undefined || file === undefined) continue;
      const unresolved = pathLinks(path, splitFile(textOf(file)).body);
      if (unresolved.length > 0) nextIds.set(path, {...entry, plainFiles: [...new Set([...entry.plainFiles ?? [], ...unresolved])]});
    }
    const parents = merged ? [linearTip as Oid, tracked] : [linearTip as Oid];
    // The ids ref can be rebuilt from this first-parent history. A move changes
    // which repository paths a repaired relative link protects, even when
    // Linear's body stays unchanged and capture has nothing new to commit.
    const previousPlain = new Map([...ids.values()].map(entry => [entry.id, new Set(entry.plainFiles ?? [])]));
    const plainTrailers = [...nextIds.values()].flatMap(entry => (entry.plainFiles ?? [])
      .filter(target => !previousPlain.get(entry.id)?.has(target))
      .map(target => `Plain-link: ${encodeURIComponent(entry.id)} ${encodeURIComponent(target)}`));
    // A hold stays until the document is written; it follows the file where git moved it, and is kept by path.
    const holdTrailers = [...held].sort(compare).flatMap((path) => stored.has(path)
      ? [...provenanceKnownTrailers(path, heldIds.get(path)), ...[...movedFrom.get(path) ?? []].sort(compare).flatMap((from) => provenanceKnownTrailers(from))]
      : holds.paths.has(path) ? [] : [provenanceUnknownPathTrailer(path)]);
    const recordTrailers = [...plainTrailers, ...holdTrailers];
    const message = (merged ? MERGE_RECORD_MESSAGE : PARTIAL_RECORD_MESSAGE)
      + (recordTrailers.length === 0 ? '' : `\n\n${recordTrailers.join('\n')}`);
    const commit = await commitTree(git, { parents, base: merge.tree, changes, message, identity, skipIfUnchanged: recordTrailers.length === 0, sign: signObservation(context.pushedKey) });
    if (merged) {
      for (const [path, entry] of nextIds) if (entry.releaseBase !== undefined) {
        clearRelease(entry);
        // A suspended Linear delete kept a tombstone until the lane released.
        if (!resultFiles.has(path) && !linearFiles.has(path)) forgetEntry(path);
      }
    }
    for (const path of nextIds.keys()) nextReserved.delete(path);
    // Keep the digest for each written document the record holds as Linear returned it. A partial record can retain
    // dependencies from the tip, such as an image's old bytes, so capture still reads those writes. A text restored
    // in place already has its file and identity recorded at the source, with the time of the restored document.
    const asWritten = new Map<string, string>();
    // A write that Linear accepted provides evidence for the file that was sent even if its returned
    // text exceeds the parser limits. Its exact returned body is still authenticated for that file.
    const remarkedPaths = [...nextIds].filter(([, entry]) => remarked.has(entry.id)).map(([path]) => path);
    const blobs = await observedBlobs(git, commit, [...stored.keys(), ...restoresAtSource.map(([source]) => source), ...(merged ? leftOutOver : []), ...remarkedPaths]);
    for (const [source, { document }] of restoresAtSource) {
      nextIds.set(source, { id: document.id, ...observedFields(context.pushedKey, source, blobs.get(source), document) });
      asWritten.set(document.id, document.updatedAt);
    }
    // A README update left out over git's left-out text: the record holds git's text, and the observation of Linear's
    // stays the one capture made, now for that file, so the next capture finds no Linear change.
    if (merged) for (const path of leftOutOver) {
      const entry = nextIds.get(path);
      const blob = blobs.get(path);
      if (entry?.observedDigest !== undefined && blob !== undefined) nextIds.set(path, {...entry, observedMac: context.pushedKey.observedMac(path, entry.id, blob, entry.observedDigest)});
    }
    // A page `markHeldOver` marked: its observation moved to the mark's update time, signed for the file recorded.
    for (const path of remarkedPaths) {
      const entry = nextIds.get(path) as IdEntry;
      const blob = blobs.get(path);
      nextIds.set(path, {...entry, observedMac: entry.observedDigest === undefined || blob === undefined ? undefined : context.pushedKey.observedMac(path, entry.id, blob, entry.observedDigest)});
    }
    for (const [path, {document}] of stored) {
      const file = merge.result.get(path);
      // Its file's title and place: under its folder's page.
      const titled = file === undefined ? false : placedAsFile(document, file);
      if (fromTip.has(path) || file === undefined || !titled || !inPlace(document, file.place)) continue;
      const entry = nextIds.get(path)!;
      nextIds.set(path, {...entry, ...observedFields(context.pushedKey, path, blobs.get(path), document)});
      if (merged) asWritten.set(document.id, document.updatedAt);
    }
    // A kept README the merge record holds at a new path (its folder renamed) stays kept there: the set is recorded
    // anew. A partial record keeps the tip's README where it was, and the next run follows the rename again.
    // Only READMEs the record still holds without a document stay in the recorded set.
    const keptMoved = merged && merge.keptMoves.size > 0;
    const kept = [...keptAnnotations].map((path) => merge.keptMoves.get(path) ?? path).filter((path) => merge.result.has(path) && !nextIds.has(path));
    const trailers = [...recordedTrailers(asWritten), ...(keptMoved ? keptAnnotationsTrailers(kept) : [])];
    const idsMessage = trailers.length === 0 ? IDS_MESSAGE : `${IDS_MESSAGE}\n\n${trailers.join('\n')}`;
    const createBranch = options.createSyncBranch === true && commit !== linearTip
      && (await unverifiedPaths(git, tracked, commit, context.mapping.zones)).length === 0;
    const idsOf = (syncPushed?: PushedRecord) => commitIds(git, expected.ids, nextIds, identity, {
      message: idsMessage, reserved: nextReserved, superseded: nextSuperseded(), folders: nextFolders, parked: parkedNow(), always: asWritten.size > 0 || keptMoved,
      ...(asWritten.size === 0 ? {} : { sign: signIdsTrailers(context.pushedKey, commit) }),
      ...(syncPushed === undefined ? {} : { syncPushed }),
    });
    // The ids record the branch's head as the sync's own push, only together with that push.
    let recordedIds = await idsOf(createBranch ? context.pushedKey.record(branchRef(options.config.syncBranch), commit) : undefined);
    // Only a run that went through every document finishes the rebuild: one that stopped (also while finding the
    // documents to relink, before they are changes) leaves the rest to the next run.
    const rebuilt = cacheLost && merged && result.stopped === undefined ? { message: UPLOADS_REBUILT, always: true } : {};
    const uploadsCommit = expected.uploads === null && uploads.size === 0 && !cacheLost ? null : await commitUploads(git, expected.uploads, uploads, identity, context.pushedKey, rebuilt);

    const updates = (ids: Oid): RefUpdate[] => [
      { ref: stateRef(options.config, 'linear'), expected: linearTip, next: commit },
      { ref: stateRef(options.config, 'ids'), expected: expected.ids, next: ids },
      ...(uploadsCommit === null ? [] : [{ ref: stateRef(options.config, 'uploads'), expected: expected.uploads, next: uploadsCommit }]),
    ];
    let pushed = await pushAtomic(git, options.config, createBranch ? [...updates(recordedIds), { ref: branchRef(options.config.syncBranch), expected: null, next: commit }] : updates(recordedIds));
    // The branch is optional: a refusal that is not a lease (a rule on branch names, missing rights) moved nothing,
    // and the record goes on without it.
    if (!pushed.ok && pushed.reason === 'rejected' && createBranch) {
      recordedIds = await idsOf();
      pushed = await pushAtomic(git, options.config, updates(recordedIds));
    }
    if (!pushed.ok) return null;
    if (pushed.updated.length > 0) result.changed = true;
    result.state = { linear: commit, ids: recordedIds, uploads: uploadsCommit };
    const recorded: SyncRecord = { commit, kind: merged ? 'merge' : 'ordinary', parents: commit === linearTip ? [] : parents };
    result.record = commit === linearTip ? null : recorded;
    return recorded;
  }
}

/**
 * A tip file links to a file that is not in the upload cache, so it cannot
 * be put in Linear's form without an upload. A `LinearError`, so a
 * transform that uploads ahead of time (and gives up quietly on a Linear
 * error) treats it as a failed upload.
 */
export class UploadRefusedError extends LinearError {
  constructor() {
    super('FileUpload', message('linear.not-in-upload-cache'));
  }
}

/**
 * The client with uploads refused: a transform that would upload throws
 * `UploadRefusedError` instead. Other calls go to the client itself.
 */
function withoutUploads(client: LinearClient): LinearClient {
  return new Proxy(client, {
    get(target, property) {
      if (property === 'uploadFile' || property === 'uploadFiles') {
        return async () => {
          throw new UploadRefusedError();
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * Whether the run goes on from a partial record an earlier run left: the
 * `linear` tip it found, before its capture added a commit, or the tip it
 * writes on.
 */
async function wentOnFromPartial(git: RunContext['git'], tips: ReadonlyArray<Oid | null>): Promise<boolean> {
  for (const tip of new Set(tips)) {
    if (tip !== null && (await git.text(['log', '-1', '--format=%s', tip])) === PARTIAL_RECORD_MESSAGE) return true;
  }
  return false;
}

/** A path relative to a zone folder, as a repository path. */
function inZoneOf(zone: string, path: string): string {
  return zone === '' ? path : `${zone}/${path}`;
}

/** The paths of the record a change touches. */
function pathsOf(change: DocumentChange): string[] {
  if (change.kind === 'keep') return change.from === change.to ? [change.to] : [change.from, change.to];
  return [change.path];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Whether the tracked branch took in a repair: a commit since its capture brought the replacement to the path. A
 * pull request that held the document (the hooks had not passed its replacement) still merges that capture, so the
 * capture being an ancestor alone does not say the repair arrived.
 */
async function repairMerged(git: Git, source: Oid, tracked: Oid, path: string, replacement: string): Promise<boolean> {
  const blob = await git.text(['hash-object', '--stdin'], { input: replacement });
  const commits = (await git.text(['log', '--format=%H', `--find-object=${blob}`, `${source}..${tracked}`])).split('\n').filter((line: string) => line !== '');
  for (const commit of commits) {
    if ((await git.objectInfo(`${commit}:${path}`))?.oid === blob) return true;
  }
  return false;
}
