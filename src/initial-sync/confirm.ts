// The confirmed initial sync from git to Linear: makes Linear equal to the
// tracked branch and records the starting state.
//
// 1. Plan as the dry run does, listing documents with their content.
// 2. Write, in path order: a matched document gets the file's body (same
//    document, so its id, comments and history stay); a file without a
//    document gets a new one. A document that already holds the body is
//    not written. Ids are pushed to the `ids` state ref as the run goes, in
//    progress commits. A document whose text holds a conflict gets the
//    conflict mark and its comment, as the sync's write step gives it.
// 3. Move the documents without a file to Linear's trash.
//    Before an overwrite or a trash, the document is read again (a batch of
//    the next ones per request): one that moved, was trashed or was edited
//    since the plan read it is left out (`changed-during-run`).
// 4. Record: one atomic push of the final `ids`, `uploads` (created when
//    missing) and `linear`, a commit whose parent is the tracked branch and
//    whose tree is the tracked tree with each synchronized file's body
//    replaced by what Linear stored.
//
// A run that stops (rate limit, low budget, a rejected write) records no
// `linear`. Run again with the same inputs: while the `ids` tip is a
// progress commit, recorded documents are skipped. A file's recorded document
// left at the top level to wait for its folder's page, with the title the run
// gives the file, is never another file's by its title there: it stays its
// file's (its id is pushed before it is created). A document created
// just before a crash, before its id was pushed, is matched by its title
// like any other. One recorded and since renamed, moved out of the places or
// trashed stays its file's document, neither trashed nor created again; the
// first sync takes the change in. Run again after the state is lost and the
// refs are rebuilt, without duplicates.

import { assessCapacity, capacityBlocked, containerKey, readContainerDocuments } from '../run/capacity.ts';
import { emptyPlacementRun, planPlacement, runPlacement } from '../sync/placement.ts';
import { createHash, randomUUID } from 'node:crypto';
import { fixText, joinFile, sameAsLinear, splitFile } from '../format/index.ts';
import {
  DocumentTooLongError,
  type LinearDocument,
  LinearCreateEditedError,
  LinearError,
  LinearReadBackError,
  LinearStoppedError,
  type StopReason, describeLinearError } from '../linear/index.ts';
import { type RunContext } from '../run/preflight.ts';
import {
  type CommitIdentity,
  type FolderIds,
  type Git,
  type IdEntry,
  type IdMap,
  type Oid,
  type RefUpdate,
  type StateConfig,
  type StateSnapshot,
  INITIAL_SYNC_FROM_LINEAR_RECORD,
  INITIAL_SYNC_PROGRESS,
  commitIds,
  initialSyncProgressMessage,
  readInitialSyncProgress,
  readReservedIds,
  readWrittenHashes,
  readWrittenMacs,
  commitTree,
  commitUploads,
  pushAtomic,
  readFolders,
  readIds,
  readUploads,
  stateRef,
  signIdsTrailers,
  signObservation,
  showCommit,
} from '../state/index.ts';
import { type Checkpoint, checkpoint as testCheckpoint, testStopAfterDocuments } from '../test-hooks.ts';
import { type CreateEntry, type InitialSyncPlan, type OverwriteEntry, SEGMENT, annotatedPlaces, listedTitlePaths, pathTitleChain, placeId, placeKey, planInitialSync, plannedAdditions, provenancePlan } from './plan.ts';
import { type Place, generatedHeading } from '../mapping/index.ts';
import { readPlanSources, resumedIds, unchangedSince } from './run.ts';
import { provenanceUnknownTrailer, readPlainLinkProvenance } from './provenance.ts';
import { provenanceUnknownPathTrailer } from '../sync/pull-repairs.ts';
import { LINK_PROVENANCE_UNKNOWN } from './uploads.ts';
import { type BodyTransform, LeaveOutError, restoreBody, restoreWrittenBody, sameLinkDestinations, transformBody } from './transform.ts';
import { MarkdownLimitError, parse } from '../format/markdown.ts';
import { detectConflicts } from '../merge/index.ts';
import { type ConflictNotices, MARKS, noConflictNotices, reconcileDocumentMark } from '../sync/marks.ts';
import { matchesObservedBody, observedBlobs, observedDigest, observedFields, withRecorded } from '../sync/recorded.ts';
import { stableId } from '../sync/stable-id.ts';
import { createPendingProjects } from '../setup/linear.ts';
import { message } from '../messages.ts';
import { type LeftOutAtWriteRule, type WriteCode } from '../codes.ts';

/** The subject of an `ids` commit made while an initial sync is still writing. */
export const PROGRESS_MESSAGE = INITIAL_SYNC_PROGRESS;
export const FINAL_IDS_MESSAGE = 'Initial sync: document ids';

const KEPT_ANNOTATION = /^Kept-annotation: (".*")$/gm;

/**
 * The trailer of an initial sync's final `ids` commit that names a folder's
 * README it kept, body included, without a document: Linear has none for it.
 */
export function keptAnnotationTrailer(path: string): string {
  return `Kept-annotation: ${JSON.stringify(path)}`;
}

/**
 * The trailer of a sync's `ids` commit that records the kept READMEs anew,
 * after the tracked branch moved one (its folder renamed): the
 * `Kept-annotation:` trailers of that commit are the whole set.
 */
export const KEPT_ANNOTATIONS_RECORDED = 'Kept-annotations: recorded';

/** The trailers that record `kept` as the whole set of kept READMEs, in path order. */
export function keptAnnotationsTrailers(kept: Iterable<string>): string[] {
  return [KEPT_ANNOTATIONS_RECORDED, ...[...kept].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(keptAnnotationTrailer)];
}

/**
 * The READMEs kept without a document: named by the latest initial sync's
 * final `ids` commit, or by a later sync's `ids` commit that recorded the set
 * after one moved.
 */
export async function readKeptAnnotations(git: Git, ids: Oid | null): Promise<Set<string>> {
  if (ids === null) return new Set();
  const log = await git.text(['log', '--format=%B', '--fixed-strings', `--grep=${FINAL_IDS_MESSAGE}`, `--grep=${KEPT_ANNOTATIONS_RECORDED}`, '-1', ids]);
  const lines = log.split('\n');
  if (lines[0] !== FINAL_IDS_MESSAGE && !lines.includes(KEPT_ANNOTATIONS_RECORDED)) return new Set();
  return new Set([...log.matchAll(KEPT_ANNOTATION)].map((match) => JSON.parse(match[1] as string) as string));
}
export const RECORD_MESSAGE = "Initial sync: Linear's state";
/** The subjects of an initial sync's record, in either direction. */
export const INITIAL_RECORD_SUBJECTS: ReadonlySet<string> = new Set([RECORD_MESSAGE, INITIAL_SYNC_FROM_LINEAR_RECORD]);
export const UPLOADS_MESSAGE = 'Initial sync: upload cache';

/** Documents written between two progress pushes of `ids`. */
export const PROGRESS_BATCH = 25;

export interface ConfirmOptions {
  documentCap?: number | undefined;
  config: StateConfig;
  transforms?: readonly BodyTransform[];
  identity?: CommitIdentity;
  progressBatch?: number;
  /** Stop after this many written documents, as if the budget ran low; the test hook's value by default. */
  stopAfterDocuments?: number | undefined;
  checkpoint?: (name: Checkpoint) => Promise<void>;
  /** The client-chosen id of a new document, so a retried create cannot make a duplicate. */
  newId?: () => string;
}

/** Why the run stopped writing: the Linear client stopped, or a test threshold. */
export type WriteStop = StopReason | { kind: 'test-threshold'; documents: number };

/** A file a transform left out while writing: its rule, and the files that caused it when there are any. */
export interface LeftOutAtWrite {
  path: string;
  rule: LeftOutAtWriteRule;
  files?: string[];
}

export interface FailedWrite {
  path: string;
  operation: string;
  /** The error's class and Linear's code; never content. */
  error: string;
}

export interface ConfirmedResult {
  /** Every document written, every extra one trashed and the state recorded. */
  complete: boolean;
  /** Why not complete. */
  code?: WriteCode;
  /** The run continued an unfinished one: documents it had recorded were skipped. */
  resumed: boolean;
  created: string[];
  /** Folders without a text this run gave a new page, in repository paths. */
  createdPages: string[];
  overwritten: string[];
  /** Matched documents that already held the body. */
  unchanged: string[];
  /** Recorded by the unfinished run this one continued; not read or written again. */
  skippedCompleted: string[];
  /** The plan's paths of the documents without a file (`TrashEntry.path`); the documents are in Linear's trash. */
  trashed: string[];
  /**
   * Left-out files whose waiting document the run moved to Linear's trash: one the unfinished run created that could
   * not go under its folder's page, holding only that run's write of git's file, both unchanged since.
   */
  trashedForLeftOut: string[];
  /**
   * Files a transform left out while writing, with its rule; and documents
   * that changed since the plan read them (`changed-during-run`), at the
   * path of their file or, without one, at the path named by their id
   * (`TrashEntry.path`), neither written nor trashed.
   */
  leftOutAtWrite: LeftOutAtWrite[];
  failed: FailedWrite[];
  /** Paths not written because the run stopped first, the interrupted one included. */
  notAttempted: string[];
  stopped?: WriteStop;
  /** `ids` pushes while writing. */
  progressPushes: number;
  /** Every document this run wrote has its id in the `ids` ref (false only when a ref moved under the run). */
  progressRecorded: boolean;
  /** Documents whose conflict notice this run's marks set or resolved. */
  conflictNotices: ConflictNotices;
  record: RecordResult | null;
}

export interface RecordResult {
  linear: Oid;
  /** False when the `linear` ref already held this record (nothing changed). */
  moved: boolean;
  /** Synchronized files whose recorded text differs from the tracked branch: Linear reformatted them. */
  reformatted: string[];
  /** The record commit's parents, as read back from git. */
  parents: Oid[];
  /** Its one parent is the tracked commit the run wrote from. */
  hasTrackedParent: boolean;
}

class StateMovedError extends Error {
  constructor() {
    super(message('initial-sync.state-moved'));
    this.name = 'StateMovedError';
  }
}

type Work = { kind: 'create'; entry: CreateEntry } | { kind: 'overwrite'; entry: OverwriteEntry };

export async function confirmInitialSync(context: RunContext, options: ConfirmOptions): Promise<{ plan: InitialSyncPlan; result: ConfirmedResult }> {
  const { git, fetched, targets, linear } = context;
  const transforms = options.transforms ?? [];
  const identity = options.identity ?? context.identity;
  const batch = Math.max(1, options.progressBatch ?? PROGRESS_BATCH);
  const stopAfter = 'stopAfterDocuments' in options ? options.stopAfterDocuments : testStopAfterDocuments();
  const checkpoint = options.checkpoint ?? ((name: Checkpoint) => testCheckpoint(name));
  const newId = options.newId ?? randomUUID;

  const expected: StateSnapshot = { ...fetched.state };
  const resumed = (await readInitialSyncProgress(git, expected.ids)) !== null;
  const previous = await readIds(git, expected.ids);
  const sources = await readPlanSources(context, { withContent: true });
  // A resumed run keeps the stopped run's documents by the ids it recorded, as the dry run plans it.
  const plan = planInitialSync({ ...sources.input, ...(await resumedIds(context)) });
  const texts = sources.input.texts;
  /** The pages of folders without a text: a resumed run keeps those the stopped run made. */
  const folders: FolderIds = await readFolders(git, expected.ids);
  // A page already in Linear for a folder without a text keeps that folder; a recorded one stays as recorded while it
  // is live in its folder's place by the latest read (`livePage`).
  /** Folder pages this run created: its own, though Linear's listing before the writes does not hold them. */
  const madePages = new Map<string, LinearDocument>();
  // A folder whose text is left out is a folder without a text for the run: the page that text matched is its page,
  // kept as Linear holds it.
  const textFolders = new Map<string, string>();
  /** Each parent folder's place, in repository paths. */
  const folderPlaces = new Map<string, Place>();
  const placeOfZone = new Map(annotatedPlaces(sources.input.mapping.zones).map(({ place, folder }) => [folder, place]));
  for (const [zone, nesting] of sources.input.mapping.nesting) {
    const inZone = (relative: string) => (zone === '' ? relative : `${zone}/${relative}`);
    const place = placeOfZone.get(zone);
    for (const parent of nesting.folders) {
      if (place !== undefined) folderPlaces.set(inZone(parent.folder), place);
      if (parent.text !== undefined) textFolders.set(inZone(parent.text), inZone(parent.folder));
    }
  }
  /**
   * Whether a page is live in its folder's team or project: listed there by the plan and, when the read after the
   * listing returned it changed (`PlanInput.changed`), still live in that same place by that read. A folder the
   * mapping no longer holds is judged by the whole listing.
   */
  const livePage = (folder: string, id: string) => {
    const place = folderPlaces.get(folder);
    const listed = place === undefined ? sources.documents.get(id) : sources.containers.get(containerKey(context, place))?.find((document) => document.id === id);
    const now = sources.input.changed?.has(id) === true ? sources.input.changed.get(id) : listed;
    return listed !== undefined && now != null && !now.trashed && now.archivedAt === null
      && now.projectId === listed.projectId && now.teamId === listed.teamId;
  };
  /** A page the run newly takes as a folder's: live there, and not changed since the plan listed it (`PlanInput.changed`). */
  const usablePage = (folder: string, id: string) => livePage(folder, id) && sources.input.changed?.has(id) !== true;
  const leftOutTexts = new Set(plan.leftOut.map((entry) => entry.path));
  const leftOutPages = plan.leftOut.flatMap((entry) => {
    const folder = textFolders.get(entry.path);
    return folder === undefined || entry.documentId === undefined ? [] : [{ folder, documentId: entry.documentId }];
  });
  // A recorded page that is not live in its folder's place (trashed, archived, moved away or never made) is not the
  // folder's page: the page the plan matched now takes its place, or the run makes one, so no document waits for it.
  for (const [folder, entry] of folders) if (!livePage(folder, entry.id)) folders.delete(folder);
  for (const page of [...(plan.pages ?? []), ...leftOutPages]) {
    if (usablePage(page.folder, page.documentId) && !folders.has(page.folder) && ![...folders.values()].some((entry) => entry.id === page.documentId)) folders.set(page.folder, { id: page.documentId });
  }
  /**
   * A folder text the run leaves out while writing (a transform or Linear's limits refuse it) keeps the page it matched
   * as its folder's page, as a text the plan leaves out does: no second page for the folder's documents.
   */
  const keepMatchedPage = (path: string, documentId: string) => {
    const folder = textFolders.get(path);
    if (folder === undefined || folders.has(folder) || [...folders.values()].some((entry) => entry.id === documentId)
      || !usablePage(folder, documentId)) return;
    leftOutTexts.add(path);
    folders.set(folder, { id: documentId });
    // The folder's page now, no file's document: it leaves `ids` before the next push.
    for (const [recorded, entry] of ids) if (entry.id === documentId) ids.delete(recorded);
  };
  // A page git now gives a file (a README added to its folder) is that file's document: its folder entry goes.
  const filed = new Set(plan.overwrite.map((entry) => entry.documentId));
  for (const [folder, entry] of folders) if (filed.has(entry.id)) folders.delete(folder);
  // A folder that keeps a page (one recorded, or one the plan matched) gets no new one: the preview and the count show
  // the pages the run makes.
  plan.newPages = (plan.newPages ?? []).filter((page) => !folders.has(page.folder));
  plan.capacity = assessCapacity(context, sources.containers, plannedAdditions(plan), options.documentCap);
  // Which links came from Linear, rebuilt by document identity before anything is uploaded, and kept in the ids recorded.
  const provenance = await readPlainLinkProvenance(git, expected, fetched.tracked, provenancePlan(plan), 'git-to-linear');
  const withPlainFiles = (path: string, entry: IdEntry): IdEntry => {
    const plain = provenance.plainFiles.get(path);
    return plain === undefined ? entry : { ...entry, plainFiles: [...plain].sort(compare) };
  };
  /** What the stopped run sent, by path, when this run resumes it; and what this run has sent. */
  const writtenBefore = resumed ? await readWrittenHashes(git, expected.ids) : new Map<string, string>();
  const sentHashes = new Map(writtenBefore);
  // The receipts live in a ref anyone who may push can rewrite: a resumed run trusts what Linear returned to the
  // stopped run only for a receipt the sync signed, for this document, this text and that digest.
  const writtenMacs = resumed ? await readWrittenMacs(git, expected.ids) : new Map<string, string>();
  const signedBefore = (path: string): boolean => {
    const entry = previous.get(path);
    const hash = writtenBefore.get(path);
    return entry?.observedDigest !== undefined && hash !== undefined
      && context.pushedKey.verifiesWritten(path, entry.id, hash, entry.observedDigest, writtenMacs.get(path));
  };
  /** The paths whose write receipt the sync signs: its own writes, and the stopped run's it checked. */
  const vouched = new Set([...writtenBefore.keys()].filter(signedBefore));
  const ids: IdMap = resumed ? new Map(previous) : new Map();
  const uploads = await readUploads(git, expected.uploads, context.pushedKey);
  const uploadsAtStart = uploads.size;
  /** What Linear stores for each synchronized path, and the text this run sent or would send for it. */
  const stored = new Map<string, string>();
  const sent = new Map<string, string>();

  const result: ConfirmedResult = {
    complete: false,
    resumed,
    created: [],
    createdPages: [],
    overwritten: [],
    unchanged: [],
    skippedCompleted: [],
    trashed: [],
    trashedForLeftOut: [],
    leftOutAtWrite: [],
    failed: [],
    notAttempted: [],
    progressPushes: 0,
    progressRecorded: true,
    conflictNotices: noConflictNotices(),
    record: null,
  };

  if (capacityBlocked(plan.capacity)) {
    result.code = 'container-cap';
    result.notAttempted = [...plan.create, ...plan.overwrite, ...plan.trash].map((entry) => entry.path).sort();
    return { plan, result };
  }
  await createPendingProjects(linear, targets);

  /** Each remembered document, as Linear returned it or listed it. */
  const rememberedDocuments = new Map<string, LinearDocument>();
  /** Left-out files whose waiting document this run records as theirs (see the placement pass). */
  const keptForFile = new Set<string>();
  /** Written under a path git renamed it to: the old path no longer holds its document. */
  const leaveRecordedPath = (path: string) => {
    if (recordedFor(path) !== path) ids.delete(recordedFor(path));
  };
  const remember = (path: string, document: LinearDocument) => {
    leaveRecordedPath(path);
    const before = previous.get(path);
    const saved = before?.id === document.id ? before.saved : undefined;
    ids.set(path, withPlainFiles(path, { id: document.id, observedDigest: observedDigest(document), ...(saved === undefined ? {} : {saved}) }));
    stored.set(path, document.content ?? '');
    rememberedDocuments.set(path, document);
  };

  let unpushed = 0;
  /** Each path's id as the `ids` ref holds it: what a run killed now would leave for the next run to match by. */
  let pushedIds = recordedIds(resumed ? previous : new Map());
  /** The upload cache's size at the last push; uploads made since are recorded even when no document was. */
  let uploadsPushed = uploads.size;
  const pushProgress = async () => {
    const updates: RefUpdate[] = [];
    const macs = new Map<string, string>();
    for (const [path, hash] of sentHashes) {
      const entry = ids.get(path);
      if (vouched.has(path) && entry?.observedDigest !== undefined) macs.set(path, context.pushedKey.writtenMac(path, entry.id, hash, entry.observedDigest));
      // A receipt of the stopped run's, for a path not written yet this run, stays as it was signed.
      else if (!vouched.has(path) && entry !== undefined && entry.id === previous.get(path)?.id && entry.observedDigest === previous.get(path)?.observedDigest
        && hash === writtenBefore.get(path) && writtenMacs.has(path)) macs.set(path, writtenMacs.get(path) as string);
    }
    const idsCommit = await commitIds(git, expected.ids, ids, identity, {
      message: initialSyncProgressMessage(fetched.tracked, 'git-to-linear'),
      always: true,
      folders,
      written: sentHashes,
      writtenMacs: macs,
    });
    updates.push({ ref: stateRef(options.config, 'ids'), expected: expected.ids, next: idsCommit });
    if (uploads.size !== uploadsAtStart || expected.uploads !== null) {
      const uploadsCommit = await commitUploads(git, expected.uploads, uploads, identity, context.pushedKey);
      updates.push({ ref: stateRef(options.config, 'uploads'), expected: expected.uploads, next: uploadsCommit });
    }
    const pushed = await pushAtomic(git, options.config, updates);
    if (!pushed.ok) throw new StateMovedError();
    expected.ids = idsCommit;
    pushedIds = recordedIds(ids);
    if (updates.length > 1) expected.uploads = (updates[1] as RefUpdate).next;
    result.progressPushes += 1;
    unpushed = 0;
    uploadsPushed = uploads.size;
  };

  /**
   * Sets or clears a synchronized document's status mark from the text Linear
   * stores, as the sync's write step does: conflict markers show the conflict
   * mark and its one comment, after the document's own icon and color are
   * pushed in `ids`. A document without a conflict and without a saved icon
   * costs no request. The comment's id follows from the document and the text
   * sent, so a run again after the state is lost finds the comment it posted
   * instead of adding a second one.
   */
  const reconcileMark = async (path: string, document: LinearDocument, hash: string, listed: LinearDocument = document) => {
    const entry = ids.get(path);
    if (entry === undefined || entry.id !== document.id || document.content === undefined) return;
    // Without a saved icon (the state was lost) a conflict mark Linear showed on a conflicted text before this run
    // wrote it (`listed`) is this tool's, not the document's own. On a text that held no conflict it is the
    // document's own icon, and it stays, even when this run writes a conflict into it.
    const shown = entry.saved === undefined && listed.icon === MARKS.conflict.icon && listed.color === MARKS.conflict.color
      && detectConflicts(listed.content ?? '').length > 0;
    const outcome = await reconcileDocumentMark({
      document,
      entry: shown ? { ...entry, saved: { icon: null, color: null } } : entry,
      linear,
      includeUpdatedBody: true,
      noticeId: (state) => stableId('initial-sync', state, document.id, hash),
      onConflictNotice: (change) => result.conflictNotices[change].push(path),
      persistEntry: async (next) => {
        ids.set(path, next);
        await pushProgress();
      },
    });
    const updated = outcome.updatedDocument;
    if (updated !== undefined && matchesObservedBody(updated, document)) {
      ids.set(path, {...outcome.entry, observedDigest: observedDigest(updated)});
      rememberedDocuments.set(path, updated);
    }
  };

  /** Titles, by place, of an overwrite left out as changed: no document of them is trashed. */
  const skippedTitles = new Set<string>();
  /** Paths whose document a stopped run created and this resumed run leaves out: their ids stay reserved like a new document's. */
  const createdBefore = new Set<string>();
  const titleKey = (place: Place, title: string) => `${placeKey(place)}\0${title.normalize('NFC')}`;
  // The plan's matching key: the titles of a file's folders and its own, or of a document's parents and its own.
  const placeFolders = new Map(annotatedPlaces(sources.input.mapping.zones).map(({ place, folder }) => [placeKey(place), folder]));
  const fileKey = (place: Place, path: string) => titleKey(place, pathTitleChain(placeFolders.get(placeKey(place)) ?? '', path).join(SEGMENT));
  const documentKeys = new Map<string, string>();
  for (const { place, documents } of sources.input.places) {
    const titles = listedTitlePaths(documents, SEGMENT);
    for (const document of documents) documentKeys.set(document.id, titleKey(place, titles(document)));
  }
  // Each file's place under its folders' pages, and each folder's text file, in repository paths.
  const nestingOf = new Map(sources.input.mapping.documents.map((document) => [document.path, document.nesting]));
  const folderTexts = new Map<string, string>();
  /** Pages of folders without a text that this run created. */
  const createdPages = new Set<string>();
  const parentFolders = new Map<string, { parent: string | null; title: string; place: Place }>();
  const zonePlaces = new Map(annotatedPlaces(sources.input.mapping.zones).map(({ place, folder }) => [folder, place]));
  for (const [zone, nesting] of sources.input.mapping.nesting) {
    const place = zonePlaces.get(zone);
    if (place === undefined) continue;
    const inZone = (relative: string) => (zone === '' ? relative : `${zone}/${relative}`);
    for (const parent of nesting.folders) {
      parentFolders.set(inZone(parent.folder), { parent: parent.parent === null ? null : inZone(parent.parent), title: parent.title, place });
      if (parent.text !== undefined) folderTexts.set(inZone(parent.folder), inZone(parent.text));
    }
  }
  // In path order, a folder's text (`README.md`, or `dir.md` beside `dir/`) mostly comes before the files under it;
  // a file written before its parent goes to the top level, and the placement pass moves it.
  const work: Work[] = [
    ...plan.overwrite.map((entry): Work => ({ kind: 'overwrite', entry })),
    ...plan.create.map((entry): Work => ({ kind: 'create', entry })),
  ].sort((a, b) => compare(a.entry.path, b.entry.path));

  // Every synchronized path's document id, known before the first write, so
  // a transform can link to a document this run has yet to create. A new
  // document's id is chosen here; a resumed run reuses the id its unfinished
  // run chose (kept in the progress commits), so links written before the
  // stop stay right.
  const documentIds = new Map<string, string>();
  for (const entry of plan.overwrite) documentIds.set(entry.path, entry.documentId);
  // A file left out while writing on an earlier run keeps the id reserved for it then.
  const reserved = await readReservedIds(git, expected.ids);
  const saved = new Map<string, string>();
  // A document the stopped run created or wrote for a path the plan creates: someone renamed it, moved it out of the
  // places or trashed it since, so the plan found no document with its title. It stays the path's document (no
  // second one, and it is not trashed); the first sync takes the change in. Not when it now has another file's
  // title: then the plan made it that file's document, a left-out file's, or a newer duplicate of that title.
  const filePaths = new Set([...plan.create, ...plan.overwrite, ...plan.leftOut].map((entry) => entry.path));
  /** Files whose document waits for its folder's page, as the stopped run created it (`InitialSyncPlan.adopted`). */
  const adoptedIds = new Map((plan.adopted ?? []).map((entry) => [entry.path, entry.documentId]));
  /** The path the stopped run recorded each adopted file's document for: another one when git renamed the file since. */
  const recordedFor = (path: string) => plan.adopted?.find((entry) => entry.path === path)?.from ?? path;
  /** The id the stopped run recorded for a path: under the path itself, or under a path git renamed to it since. */
  const recordedId = (path: string) => adoptedIds.get(path) ?? previous.get(path)?.id;
  const claimed = new Set([
    ...plan.overwrite.map((entry) => entry.documentId),
    ...(plan.pages ?? []).map((entry) => entry.documentId),
    ...plan.leftOut.flatMap((entry) => (entry.documentId === undefined ? [] : [entry.documentId])),
    ...plan.trash.filter((entry) => filePaths.has(entry.path)).map((entry) => entry.documentId),
  ]);
  const stoppedRunIds = new Map<string, string>();
  for (const entry of plan.create) {
    const before = resumed ? recordedId(entry.path) : undefined;
    const chosen = before ?? reserved.get(entry.path);
    if (chosen === undefined) continue;
    if (!sources.documents.has(chosen)) saved.set(entry.path, chosen);
    if (before !== undefined && !claimed.has(before)) stoppedRunIds.set(entry.path, before);
  }
  // An id absent from the listed containers may still exist elsewhere in
  // Linear. Check before reusing it: create refuses an existing id. The
  // stopped run's documents are read with their content, to compare with the
  // file, unless the plan read it already (a live one in its places; the
  // listing holds none for trashed or archived ones).
  const inPlace = (id: string) => sources.documents.get(id)?.content !== undefined;
  const withContent = new Set([...stoppedRunIds.values()].filter((id) => !inPlace(id)));
  const withoutContent = new Set([...saved.values()].filter((id) => !withContent.has(id)));
  let read: LinearDocument[];
  try {
    read = [
      ...(withContent.size > 0 ? await linear.getDocuments([...withContent], { withContent: true }) : []),
      ...(withoutContent.size > 0 ? await linear.getDocuments([...withoutContent]) : []),
    ];
  } catch (error) {
    if (!(error instanceof LinearStoppedError)) throw error;
    // Nothing written yet: run again, as after any stop.
    result.stopped = error.reason;
    result.code = 'stopped';
    result.notAttempted = [...plan.create, ...plan.overwrite, ...plan.trash].map((entry) => entry.path).sort();
    return { plan, result };
  }
  const found = new Map(read.map((document) => [document.id, document]));
  for (const id of stoppedRunIds.values()) {
    const listed = sources.documents.get(id);
    if (listed !== undefined && inPlace(id)) found.set(id, listed);
  }
  const taken = new Set(read.map((document) => document.id));
  const createdElsewhere = new Map<string, LinearDocument>();
  for (const [path, id] of stoppedRunIds) {
    const document = found.get(id);
    if (document !== undefined) createdElsewhere.set(path, document);
  }
  /** The ids of those documents: no trash entry of the plan takes them. */
  const keptElsewhere = new Set([...createdElsewhere.values()].map((document) => document.id));
  for (const entry of plan.create) {
    const chosen = saved.get(entry.path);
    const kept = createdElsewhere.get(entry.path)?.id;
    documentIds.set(entry.path, kept ?? (chosen !== undefined && !taken.has(chosen) ? chosen : newId()));
    // A path that keeps its recorded id keeps the stopped run's receipt in every progress commit until it is written.
    // A file git renamed since keeps its document under the old path, with the stopped run's receipt, until it is
    // written: a run that stops before then leaves the next one the same rename to find.
    if (recordedFor(entry.path) !== entry.path) continue;
    if (ids.get(entry.path)?.id !== documentIds.get(entry.path)) ids.set(entry.path, withPlainFiles(entry.path, { id: documentIds.get(entry.path) as string }));
  }
  // A document the stopped run recorded for one file that the plan gives another file or a folder (a person renamed it
  // to that title) is no longer the first file's: each id stays on one path in every progress commit.
  const planned = new Map<string, string>([...(plan.pages ?? []).map((entry) => [entry.documentId, ''] as const),
    // A left-out text's document its folder keeps as its page (above) is no file's.
    ...[...folders.values()].map((entry) => [entry.id, ''] as const),
    ...[...plan.overwrite, ...(plan.adopted ?? []).filter((entry) => entry.from === undefined)].map((entry) => [entry.documentId, entry.path] as const)]);
  for (const [path, entry] of ids) {
    const owner = planned.get(entry.id);
    if (owner !== undefined && owner !== path) ids.delete(path);
  }

  try {
    for (const transform of transforms) {
      await transform.prepare?.({ git, tracked: fetched.tracked, linear, plan, uploads, documentIds, plainFiles: provenance.plainFiles, unknownProvenance: provenance.unknown });
    }

    let written = 0;
    let beforeWriteReached = false;
    for (let index = 0; index < work.length; index += 1) {
      const item = work[index] as Work;
      const { path } = item.entry;
      const stop = linear.stopped ?? (stopAfter !== undefined && written >= stopAfter ? { kind: 'test-threshold' as const, documents: stopAfter } : undefined);
      if (stop !== undefined) {
        result.stopped = stop;
        result.notAttempted = work.slice(index).map((rest) => rest.entry.path);
        break;
      }

      const document = item.kind === 'overwrite' ? sources.documents.get(item.entry.documentId) : createdElsewhere.get(path);
      const elsewhere = item.kind === 'create' && document !== undefined;
      // Out of its places, trashed or archived, its mark waits for the first sync.
      const unmarked = elsewhere && !inPlace(document.id);
      if (item.kind === 'overwrite' && document === undefined) throw new Error(message('initial-sync.document-not-listed', { path }));

      try {
        if (document !== undefined) parse(document.content ?? '');
        const source = splitFile(texts.get(path) as string).body;
        const body = await transformBody(transforms, path, source);
        const hash = sha256(body);
        sent.set(path, body);
        // A document already holding the body, as sent or in the form Linear
        // stores it, is not written again: files are often not in Linear's
        // form, and writing them again would change nothing but the
        // document's history. Linear's form can depend on what a transform
        // wrote (a link to an uploaded file is stored as a file), so the
        // content is also compared after the transforms' inverses, with the
        // file's own body. Normalize the restored text too: restoring document
        // links can put back their original spelling in otherwise formatted text.
        // That inverse comparison alone also accepts seeded relative links:
        // require stored destinations to match what was sent before using it.
        // Computed once, and only when asked: a resumed run skips most documents on the digest alone.
        const holdsText = (content: string) => holdsBody(content, body) || (
          sameLinkDestinations(content, body)
          && holdsBody(fixText(restoreBody(transforms, path, content, body, sources.input.mapping.files), { linearExport: true }), source)
        );
        let held: boolean | undefined;
        const holds = () => (held ??= document !== undefined && holdsText(document.content ?? ''));
        // A resumed run skips what the stopped run wrote, as long as the text
        // to send is the same and the document still holds what was written:
        // as Linear returned it to the stopped run, by a receipt the sync
        // signed, or the body itself. A document edited since the stop is
        // written again, so its text is never recorded unchecked; a file
        // changed since is written again too, and so is a document whose
        // receipt is not the sync's own and that does not hold the body.
        // A file git renamed since is judged by the receipt of the path the stopped run wrote it under: the same text
        // under the new name is still that write, and its receipt goes with it.
        const before = previous.get(recordedFor(path));
        if (document !== undefined && resumed && before?.id === document.id && writtenBefore.get(recordedFor(path)) === hash
          && ((signedBefore(recordedFor(path)) && observedDigest(document) === before.observedDigest) || holds())) {
          result.skippedCompleted.push(path);
          sentHashes.set(path, hash);
          vouched.add(path);
          remember(path, document);
          // The stopped run may have stopped between the write and the mark.
          if (!unmarked) await reconcileMark(path, document, hash);
          continue;
        }
        if (document !== undefined && holds()) {
          result.unchanged.push(path);
          // A write receipt of the stopped run is for another text: kept next to this document's digest, a
          // resume after the file goes back to that text would skip the document while it holds this one.
          sentHashes.delete(path);
          vouched.delete(path);
          remember(path, document);
          if (!unmarked) await reconcileMark(path, document, hash);
          continue;
        }
        // The stopped run chose this document's id for the path and created it, but never recorded what it holds:
        // its lost answer was read back edited, or the read-back failed. Text other than the body is someone's edit
        // since, so it is left out as when the stopped run saw it, never overwritten.
        // So is one the stopped run created that someone renamed, moved or trashed and that no longer holds the text
        // to send (edited, or the file changed), or one it created for a file git renamed since that does not hold its
        // text: the first sync takes it in as Linear holds it.
        // One that waits for its folder's page as the stopped run left it (its signed receipt, unchanged since) is this
        // run's own document still: a file changed since gets its new text.
        const left = previous.get(recordedFor(path));
        const waitingAsLeft = adoptedIds.has(path) && document !== undefined && left?.id === document.id
          && signedBefore(recordedFor(path)) && observedDigest(document) === left.observedDigest;
        if (document !== undefined && resumed && recordedId(path) === document.id && !waitingAsLeft
          && (elsewhere || (before?.observedDigest === undefined && !writtenBefore.has(path)))) {
          result.leftOutAtWrite.push({ path, rule: 'changed-during-run' });
          skippedTitles.add(fileKey(item.entry.place, path));
          createdBefore.add(path);
          // A folder's text keeps that document as its folder's page, as on every other leave-out: no second page. Only
          // one that still waits as the stopped run left it, at the top level with its folder's title: one a person
          // renamed or moved is theirs as it is, kept reserved for the text, and the first sync takes it in where it is.
          const own = parentFolders.get(textFolders.get(path) ?? '');
          const above = own?.parent ?? null;
          const abovePage = above === null ? undefined : folders.get(above)?.id ?? ids.get(folderTexts.get(above) ?? '')?.id;
          if (own !== undefined && document.title.normalize('NFC') === own.title.normalize('NFC')
            // At the top level only while its parent folder has no page: it waits there as the stopped run left it. One
            // a person moved up from under that page is theirs.
            && (document.parentId === null ? abovePage === undefined : document.parentId === abovePage)) keepMatchedPage(path, document.id);
          continue;
        }
        if (!beforeWriteReached) {
          beforeWriteReached = true;
          await checkpoint('before-write');
        }
        if (item.kind === 'create' && !waitingAsLeft) {
          // Under its folder's page when that page is in place, else at the top level, for the placement pass to move;
          // its title is its own name either way. Matching compares titles in NFC; a new title is written in that
          // form too, so the next run matches it.
          const parentId = await parentIdOf(path);
          const title = (nestingOf.get(path)?.title ?? item.entry.title).normalize('NFC');
          const id = documentIds.get(path) as string;
          // At the top level, its title can be another file's there until the placement pass moves it: its id is
          // pushed first, so a run that resumes after a crash matches it by that id, not by its title.
          if (parentId === undefined && pushedIds.get(path) !== id) await pushProgress();
          let changedBeforeRead = false;
          const input = { id, title, content: body, ...(parentId === undefined || parentId === null ? {} : { parentDocumentId: parentId }) };
          const created = await linear.createDocument(placeId(targets, item.entry.place), input, { sameContent: holdsText }).catch((error: unknown) => {
            // Renamed, moved or trashed before the lost answer was read back, still with this run's body: the create
            // is the file's document, as if the change came just after the answer. The first sync takes the change in;
            // until then it gets no mark, which could land outside the configured places.
            if (!(error instanceof LinearCreateEditedError) || !error.contentAsSent) throw error;
            changedBeforeRead = true;
            return error.document;
          });
          remember(path, created);
          sentHashes.set(path, hash);
          vouched.add(path);
          result.created.push(path);
          await checkpoint('document-created-before-ids-push');
          written += 1;
          unpushed += 1;
          if (!changedBeforeRead) await reconcileMark(path, created, hash);
        } else {
          // The document may have moved, been trashed or edited since the plan read it: write only the one planned.
          const target = item.kind === 'overwrite' ? item.entry.documentId : (document as LinearDocument).id;
          const current = await linear.getDocument(target);
          if (current === null || !unchangedSince(current, document as LinearDocument)) {
            result.leftOutAtWrite.push({ path, rule: 'changed-during-run' });
            // A folder's text edited since the plan read it is still the folder's page, while it is live where it was.
            // One a person renamed is theirs, as on the created document's leave-out.
            const listedAs = document as LinearDocument;
            if (current !== null && !current.trashed && current.archivedAt === null && current.projectId === listedAs.projectId
              && current.teamId === listedAs.teamId && current.parentId === listedAs.parentId
              && current.title.normalize('NFC') === listedAs.title.normalize('NFC')) keepMatchedPage(path, target);
            // Its title's other documents stay too: one of them may be the only match left.
            skippedTitles.add(fileKey(item.entry.place, path));
            continue;
          }
          const updated = await linear.updateDocument(target, { content: body });
          remember(path, updated);
          sentHashes.set(path, hash);
          vouched.add(path);
          result.overwritten.push(path);
          written += 1;
          unpushed += 1;
          await reconcileMark(path, updated, hash, document);
        }
      } catch (error) {
        if (error instanceof MarkdownLimitError) {
          result.leftOutAtWrite.push({path, rule: 'markdown-complexity'});
          if (item.kind === 'overwrite') keepMatchedPage(path, item.entry.documentId);
          continue;
        }
        if (error instanceof LeaveOutError) {
          result.leftOutAtWrite.push(error.files.length > 0 ? { path, rule: error.rule, files: [...error.files] } : { path, rule: error.rule });
          if (item.kind === 'overwrite') keepMatchedPage(path, item.entry.documentId);
          continue;
        }
        if (error instanceof DocumentTooLongError) {
          // Refused before any request: the body grew past Linear's limit in a transform.
          result.leftOutAtWrite.push({ path, rule: 'content-too-long' });
          if (item.kind === 'overwrite') keepMatchedPage(path, item.entry.documentId);
          continue;
        }
        if (error instanceof LinearStoppedError) {
          // The write may have been applied; the next run matches it by title.
          result.stopped = error.reason;
          result.notAttempted = work.slice(index).map((rest) => rest.entry.path);
          break;
        }
        if (error instanceof LinearCreateEditedError) {
          // Created, but edited before its lost answer was read back: the text is not this run's write. The
          // path keeps its reserved id, and the first sync takes the document in as Linear holds it.
          result.leftOutAtWrite.push({ path, rule: 'changed-during-run' });
          continue;
        }
        if (error instanceof LinearReadBackError) {
          // Written, but what Linear stored is unknown: keep the id, and let the next run read the content.
          leaveRecordedPath(path);
          ids.set(path, withPlainFiles(path, { id: error.document.id }));
          unpushed += 1;
        }
        if (error instanceof LinearError) {
          result.failed.push({ path, operation: error.operation, error: describeLinearError(error) });
          continue;
        }
        throw error;
      }
      if (unpushed >= batch) await pushProgress();
    }

    const writesDone = result.stopped === undefined && result.failed.length === 0;
    if (writesDone) {
      // Pages before the page they are under, so each goes to the trash on its own: trashing a parent archives every
      // page still under it, whatever the run decided for that page.
      const trash = deepestFirst(plan.trash, sources.documents);
      // The live pages under each document, as Linear lists them once the writes are done: a page someone put under a
      // document without a file since the plan keeps it, and so does a page this run leaves in place (changed,
      // skipped, failed). The pages this run trashes leave the list as they go. One listing for the whole loop.
      const pagesUnder = new Map<string, Set<string>>();
      const parentNow = new Map<string, string>();
      if (trash.length > 0) {
        try {
          for (const document of [...(await readContainerDocuments(context)).values()].flat()) {
            if (document.parentId === null || document.trashed || document.archivedAt !== null) continue;
            pagesUnder.set(document.parentId, (pagesUnder.get(document.parentId) ?? new Set()).add(document.id));
            parentNow.set(document.id, document.parentId);
          }
        } catch (error) {
          if (!(error instanceof LinearStoppedError)) throw error;
          result.stopped = error.reason;
          result.notAttempted = trash.map((entry) => entry.path);
        }
      }
      for (let index = 0; index < trash.length && result.stopped === undefined; index += 1) {
        const entry = trash[index] as (typeof trash)[number];
        if (linear.stopped !== undefined) {
          result.stopped = linear.stopped;
          result.notAttempted = trash.slice(index).map((rest) => rest.path);
          break;
        }
        try {
          if (skippedTitles.has(documentKeys.get(entry.documentId) ?? '') || keptElsewhere.has(entry.documentId)) continue;
          // Trashing it would archive those pages with it: it stays, as the plan keeps such a page, and is reported.
          if ((pagesUnder.get(entry.documentId)?.size ?? 0) > 0) {
            if (!work.some((planned) => planned.entry.path === entry.path)) result.leftOutAtWrite.push({ path: entry.path, rule: 'changed-during-run' });
            continue;
          }
          // Trash only the document the plan read in its place, unchanged since. One that shares its would-be
          // path with a planned file is not reported: that file is written as planned.
          const listed = sources.documents.get(entry.documentId);
          const current = await linear.getDocument(entry.documentId);
          if (listed === undefined || current === null || !unchangedSince(current, listed)) {
            if (!work.some((planned) => planned.entry.path === entry.path)) result.leftOutAtWrite.push({ path: entry.path, rule: 'changed-during-run' });
            continue;
          }
          await linear.trashDocument(entry.documentId);
          result.trashed.push(entry.path);
          const parentId = parentNow.get(entry.documentId);
          if (parentId !== undefined) pagesUnder.get(parentId)?.delete(entry.documentId);
        } catch (error) {
          if (error instanceof LinearStoppedError) {
            result.stopped = error.reason;
            result.notAttempted = trash.slice(index).map((rest) => rest.path);
            break;
          }
          if (error instanceof LinearError) {
            result.failed.push({ path: entry.path, operation: error.operation, error: describeLinearError(error) });
            continue;
          }
          throw error;
        }
      }
    }

    // The documents go under their folders' pages, and folders without a text get pages: the world a sync expects.
    if (result.stopped === undefined && result.failed.length === 0) await nestWritten();
    if (result.stopped === undefined && result.failed.length === 0) await trashUnplacedWaiting();
    result.trashed.sort(compare);
    result.createdPages.sort(compare);

    if (result.stopped !== undefined || result.failed.length > 0) {
      // Always leave a progress commit: even a run that only trashed
      // documents has changed Linear, and the sync must not run on the old
      // state until initial sync finishes.
      if (unpushed > 0 || uploads.size !== uploadsPushed || (await readInitialSyncProgress(git, expected.ids)) === null) await pushProgress();
      result.code = result.stopped !== undefined ? 'stopped' : 'write-failed';
      return { plan, result };
    }

    await checkpoint('after-write-before-record');
    const recorded = await record();
    if (recorded === null) {
      result.code = 'state-moved';
      result.progressRecorded = unpushed === 0;
      return { plan, result };
    }
    result.record = recorded;
    result.complete = true;
    return { plan, result };
  } catch (error) {
    if (error instanceof StateMovedError) {
      result.code = 'state-moved';
      result.progressRecorded = unpushed === 0;
      return { plan, result };
    }
    // A bug or a git failure: keep what was written before giving up.
    if (unpushed > 0 || uploads.size !== uploadsPushed) await pushProgress().catch(() => undefined);
    throw error;
  }

  /**
   * The placement pass of the sync over what this run wrote, on Linear's listing after the writes. The ids
   * of the pages it creates are recorded first, so a run stopped after a create adopts that page when it resumes.
   */
  async function nestWritten(): Promise<void> {
    // Only documents with the title this run gives them, at the top level or under their page: one a person renamed
    // or moved since a stopped run wrote it is the first sync's to take in, where it is.
    const nested = new Map(sources.input.mapping.documents.map((document) => [document.path, document.nesting.title.normalize('NFC')]));
    const asGiven = (path: string) => {
      const title = rememberedDocuments.get(path)?.title.normalize('NFC');
      return title !== undefined && title === nested.get(path);
    };
    // So is a waiting document the plan adopts: it has the title the stopped run gave it, also one of a file git
    // renamed since (the plan adopts no other), and takes its file's title as it moves.
    const synced = new Set([...result.created, ...result.overwritten, ...result.unchanged, ...result.skippedCompleted]
      .filter((path) => asGiven(path) || adoptedIds.has(path)));
    // A document an unfinished run left waiting for a file this run leaves out goes under its folder's page too, where
    // the first sync takes it in beside the file (its id stays reserved for it); no folder gets a page for it alone,
    // and it is not retitled (the file's title may be what is left out). Not a folder's text: its folder gets a page of
    // its own. Only a file the zone's nesting holds (one that fails a lint rule): a colliding or not-text file has no
    // title path there, and its document keeps its reserved id where it waits.
    const listedNow = new Map([...sources.containers.values()].flat().map((document) => [document.id, document]));
    const waitingLeftOut = new Map((plan.waitingForLeftOut ?? []).filter(({ path, documentId }) => !textFolders.has(path)
      && nested.has(path) && listedNow.get(documentId)?.title.normalize('NFC') === nested.get(path))
      .map(({ path, documentId }) => [path, documentId]));
    // One whose file git holds as the unfinished run wrote it from, and that still holds that write (its signed receipt,
    // its digest unchanged), is the file's document: recorded for it as for any left-out file with a document, so the
    // first sync finds nothing to take in. Else a person's change is on one side, and the first sync keeps both.
    const candidates = (plan.waitingForLeftOut ?? []).filter(({ path, documentId, unchanged }) => unchanged === true && waitingLeftOut.has(path)
      && previous.get(path)?.id === documentId && signedBefore(path));
    // Unread (Linear stopped or failed), it keeps its reserved id: the first sync takes it in beside the file.
    const withText = candidates.length === 0 ? [] : await linear.getDocuments(candidates.map(({ documentId }) => documentId), { withContent: true })
      .catch((error: unknown) => {
        if (error instanceof LinearError) return [];
        throw error;
      });
    for (const { path, documentId } of candidates) {
      const document = withText.find((read) => read.id === documentId);
      if (document === undefined || observedDigest(document) !== previous.get(path)?.observedDigest) continue;
      keptForFile.add(path);
      rememberedDocuments.set(path, document);
    }
    try {
      // Linear's listing before the writes, with each document as this run's write or read left it: no second listing.
      const written = new Map([...rememberedDocuments.values()].map((document) => [document.id, document]));
      const listing = new Map<string, LinearDocument[]>();
      for (const [key, documents] of sources.containers) listing.set(key, documents.map((document) => written.get(document.id) ?? document));
      const listed = new Set([...sources.containers.values()].flat().map((document) => document.id));
      for (const document of written.values()) {
        if (listed.has(document.id) || (document.projectId === null && document.teamId === null)) continue;
        const key = JSON.stringify(document.projectId !== null ? { projectId: document.projectId } : { teamId: document.teamId });
        listing.set(key, [...(listing.get(key) ?? []), document]);
      }
      const placement = planPlacement({
        zones: sources.input.mapping.zones,
        nesting: sources.input.mapping.nesting,
        ids: new Map([...[...ids].filter(([path]) => synced.has(path)).map(([path, entry]) => [path, entry.id] as const), ...waitingLeftOut]),
        folders,
        // A folder text this run left out (too long, a refused upload) gets a page with only its heading.
        synchronized: synced,
        listed: (place) => listing.get(containerKey(context, place)) ?? [],
        reservedIds: new Set(),
        newId,
        limit: Number.MAX_SAFE_INTEGER,
      });
      if (placement.steps.length === 0) return;
      for (const [folder, id] of placement.reserve) folders.set(folder, { id });
      await pushProgress();
      const run = emptyPlacementRun();
      // Pages it created count even when Linear stops the pass after them.
      const countPages = () => {
        for (const [folder, id] of placement.reserve) if (run.done.has(id) && !result.createdPages.includes(folder)) result.createdPages.push(folder);
        result.createdPages.sort(compare);
      };
      try {
        await runPlacement(placement, {
        linear,
        where: (place) => placeId(targets, place),
        textBody: async (path) => transformBody(transforms, path, splitFile(texts.get(path) as string).body),
        describe: describeLinearError,
        listed: (id) => madePages.get(id) ?? [...listing.values()].flat().find((document) => document.id === id),
        // Nothing to park: the record below takes each page where the pass left it (`run.moved`), the top level too.
        park: async () => {},
        }, run);
      } finally {
        countPages();
      }
      result.failed.push(...run.failed);
      for (const path of run.held) result.leftOutAtWrite.push({ path, rule: 'changed-during-run' });
      // A move changes the document's update time, not its text: what the record keeps of it follows.
      for (const [path, document] of [...rememberedDocuments]) {
        const moved = run.moved.get(document.id);
        const entry = ids.get(path);
        if (moved === undefined || entry === undefined) continue;
        const now = { ...document, title: moved.title, parentId: moved.parentId, updatedAt: moved.updatedAt };
        rememberedDocuments.set(path, now);
        const digest = observedDigest(now);
        ids.set(path, { ...entry, ...(digest === undefined ? {} : { observedDigest: digest }) });
      }
    } catch (error) {
      if (error instanceof LinearStoppedError) result.stopped = error.reason;
      else if (error instanceof LinearError) result.failed.push({ path: '', operation: error.operation, error: describeLinearError(error) });
      else throw error;
    }
  }

  /**
   * The id of the page a new file's document goes under: null at the top level of its place, undefined when that page
   * is not in place (its folder's text is left out or not written), and the document waits for the placement pass.
   * A folder without a text gets its page here, before the first document under it; its id is recorded in
   * `folders.json`, and a resumed run finds the page by its title path.
   */
  async function parentIdOf(path: string): Promise<string | null | undefined> {
    const parent = nestingOf.get(path)?.parent ?? null;
    return parent === null ? null : pageOf(parent);
  }

  async function pageOf(folder: string): Promise<string | undefined> {
    const text = folderTexts.get(folder);
    // A left-out text's folder has the page that text matched, when it has one (see `leftOutPages`).
    if (text !== undefined && !(leftOutTexts.has(text) && folders.has(folder))) {
      const written = rememberedDocuments.get(text);
      if (written === undefined || !(result.created.includes(text) || result.overwritten.includes(text) || result.unchanged.includes(text) || result.skippedCompleted.includes(text))) return undefined;
      // A text that itself waits at the top level for its folder's page is not in place: its pages wait too.
      const above = await parentIdOf(text);
      return above !== undefined && written.parentId === above ? written.id : undefined;
    }
    // A recorded page this run created, or one live in the folder's place; another is a later run's to sort out.
    const recorded = folders.get(folder);
    if (recorded !== undefined) return createdPages.has(recorded.id) || livePage(folder, recorded.id) ? recorded.id : undefined;
    const own = parentFolders.get(folder);
    if (own === undefined) return undefined;
    const above = own.parent === null ? null : await pageOf(own.parent);
    if (above === undefined) return undefined;
    // Recorded once created: a run stopped before its record finds the page by its title path.
    const page = await linear.createDocument(placeId(targets, own.place), { id: newId(), title: own.title.normalize('NFC'), content: generatedHeading(own.title), ...(above === null ? {} : { parentDocumentId: above }) });
    createdPages.add(page.id);
    result.createdPages.push(folder);
    madePages.set(page.id, page);
    folders.set(folder, { id: page.id });
    return page.id;
  }

  /**
   * A left-out file's waiting document that cannot go under its folder's page, because the file's title collides there
   * (`trashIfUnchanged`), goes to Linear's trash when nothing but the unfinished run's write is in it: that run's signed
   * receipt and the document's digest (its content and update time) show it holds that write, git's file is unchanged
   * at every run's tracked commit, no page was under it in the plan's listing, and, read right before the trash, this
   * app created it, and it is live at the top level with the title, team and project the plan listed it with, and with
   * no comment and no page under it. A fresh run would have left the
   * file out with no document; the trash keeps it restorable, and it leaves `ids` at once, so a run stopped after it
   * never takes it for its file. Else it stays, and the first sync takes it in at a path of its own.
   */
  async function trashUnplacedWaiting(): Promise<void> {
    const pages = new Set([...folders.values()].map((entry) => entry.id));
    const listedDocuments = sources.input.places.flatMap(({ documents }) => documents);
    const listed = new Map(listedDocuments.map((document) => [document.id, document]));
    // A page under it when the plan read it may since have gone to the trash with the plan's other unmatched documents.
    const parentedBefore = new Set(listedDocuments.flatMap((document) => (document.parentId === null ? [] : [document.parentId])));
    const candidates = (plan.waitingForLeftOut ?? []).filter(({ path, documentId, trashIfUnchanged }) => trashIfUnchanged === true
      && !keptForFile.has(path) && !pages.has(documentId) && !parentedBefore.has(documentId) && previous.get(path)?.id === documentId
      && signedBefore(path));
    for (const { path, documentId } of candidates) {
      try {
        const document = await linear.getDocument(documentId, { withContent: true, withLiveChildren: true, withComments: true, withCreator: true });
        const listedAs = listed.get(documentId);
        if (document === null || listedAs === undefined || document.createdByViewer !== true
          || document.trashed || document.archivedAt !== null || document.parentId !== null
          || document.title.normalize('NFC') !== listedAs.title.normalize('NFC')
          || document.teamId !== listedAs.teamId || document.projectId !== listedAs.projectId
          || document.hasLiveChildren !== false || document.hasComments !== false
          || observedDigest(document) !== previous.get(path)?.observedDigest) continue;
        try {
          await linear.trashDocument(documentId);
        } catch (error) {
          // An answer lost after Linear applied it: the document is in the trash all the same.
          if (!(error instanceof LinearError) || error instanceof LinearStoppedError || (await linear.getDocument(documentId))?.trashed !== true) throw error;
        }
        ids.delete(path);
        sentHashes.delete(path);
        vouched.delete(path);
        result.trashedForLeftOut.push(path);
      } catch (error) {
        if (error instanceof LinearStoppedError) {
          // The run stops; the next run reads the rest again.
          result.stopped = error.reason;
          break;
        }
        // Not read or not trashed: it keeps its reserved id, and the first sync takes it in.
        if (!(error instanceof LinearError)) throw error;
      }
    }
    result.trashedForLeftOut.sort(compare);
  }

  /** Builds `linear`, the final `ids` and `uploads`, and pushes them together. Null when a ref moved. */
  async function record(): Promise<RecordResult | null> {
    const synced = new Set([...result.created, ...result.overwritten, ...result.unchanged, ...result.skippedCompleted]);
    const finalIds: IdMap = new Map([...ids].filter(([path]) => synced.has(path) || keptForFile.has(path)));
    const changes = new Map<string, string>();
    const reformatted: string[] = [];
    const restored = new Set<string>();
    for (const path of [...synced].sort(compare)) {
      const text = texts.get(path) as string;
      const body = restoreWrittenBody(transforms, path, stored.get(path) ?? '', sent.get(path) as string, sources.input.mapping.files);
      if (body === undefined) continue;
      restored.add(path);
      const file = joinFile(splitFile(text).head, body);
      if (file !== text) {
        changes.set(path, file);
        reformatted.push(path);
      }
    }
    const tracked = fetched.tracked;
    // The record carries the plain links' provenance too, so a sync that rebuilds lost ids keeps it.
    // A document left out for unknown provenance stays unknown: a later recovery (by its id) and a later sync, which
    // has no ids entry for it (by its path), leave it out again.
    const unproven = result.leftOutAtWrite.flatMap(({ path, rule }) => {
      const id = documentIds.get(path);
      return rule === LINK_PROVENANCE_UNKNOWN && id !== undefined ? [provenanceUnknownTrailer(id), provenanceUnknownPathTrailer(path)] : [];
    });
    const plainTrailers = [
      ...[...finalIds.values()].flatMap((entry) => (entry.plainFiles ?? []).map((target) => `Plain-link: ${encodeURIComponent(entry.id)} ${encodeURIComponent(target)}`)),
      ...unproven,
    ].sort(compare);
    const recordMessage = RECORD_MESSAGE + (plainTrailers.length === 0 ? '' : `\n\n${plainTrailers.join('\n')}`);
    let linearCommit = await commitTree(git, { parents: [tracked], base: tracked, changes, message: recordMessage, identity, skipIfUnchanged: false, sign: signObservation(context.pushedKey) });
    if (expected.linear !== null && (await sameRecord(expected.linear, linearCommit))) linearCommit = expected.linear;

    // A confirmed write or verified resume receipt binds the response to the text sent,
    // even if Linear stores the response in a form past the parser limits.
    const evidenced = [...finalIds.keys()].filter((path) => restored.has(path) || vouched.has(path) || keptForFile.has(path));
    const blobs = await observedBlobs(git, linearCommit, evidenced);
    for (const [path, entry] of finalIds) {
      const document = rememberedDocuments.get(path);
      if (!restored.has(path) && !vouched.has(path) && !keptForFile.has(path)) finalIds.set(path, {...entry, observedDigest: undefined, observedMac: undefined});
      else if (document?.id === entry.id) finalIds.set(path, {...entry, ...observedFields(context.pushedKey, path, blobs.get(path), document)});
    }

    // New documents left out while writing keep their chosen ids, which other documents may link to.
    const created = new Set([...plan.create.map((entry) => entry.path), ...createdBefore]);
    const stillReserved = new Map([
      ...result.leftOutAtWrite.filter(({ path }) => created.has(path)).map(({ path }) => [path, documentIds.get(path) as string] as const),
      // So do the documents an unfinished run left waiting for files this run leaves out.
      ...(plan.waitingForLeftOut ?? []).filter(({ path }) => !keptForFile.has(path) && !result.trashedForLeftOut.includes(path))
        .map(({ path, documentId }) => [path, documentId] as const),
    // A left-out folder text's document its folder keeps as its page is recorded there, not reserved for the text.
    ].filter(([, id]) => ![...folders.values()].some((entry) => entry.id === id)));
    // The record holds what Linear returned for each document written or found holding its body: the first
    // capture need not read those again when the title and place are the file's too. One a resumed run skipped
    // was not read, so it is read again.
    const entries = new Map<string, CreateEntry | OverwriteEntry>([...plan.create, ...plan.overwrite].map((entry) => [entry.path, entry]));
    const recorded = new Map(
      [...result.created, ...result.overwritten, ...result.unchanged].flatMap((path) => {
        const document = rememberedDocuments.get(path);
        const entry = entries.get(path);
        if (document === undefined || entry === undefined) return [];
        const where = placeId(targets, entry.place);
        const placed = 'projectId' in where ? document.projectId === where.projectId : document.projectId === null && document.teamId === where.teamId;
        // Its title as the run wrote it.
        const title = (nestingOf.get(path)?.title ?? entry.title).normalize('NFC');
        return placed && document.title.normalize('NFC') === title ? [[document.id, document.updatedAt] as const] : [];
      }),
    );
    const idsCommit = await commitIds(git, expected.ids, finalIds, identity, {
      reserved: stillReserved,
      folders,
      message: withRecorded(FINAL_IDS_MESSAGE, recorded),
      ...(recorded.size === 0 ? {} : { sign: signIdsTrailers(context.pushedKey, linearCommit) }),
      always: (recorded.size > 0 && linearCommit !== expected.linear) || (await readInitialSyncProgress(git, expected.ids)) !== null,
    });
    const uploadsCommit = await commitUploads(git, expected.uploads, uploads, identity, context.pushedKey);
    const updates: RefUpdate[] = [
      { ref: stateRef(options.config, 'ids'), expected: expected.ids, next: idsCommit },
      { ref: stateRef(options.config, 'uploads'), expected: expected.uploads, next: uploadsCommit },
      // Initial sync replaces `linear`: its new record does not descend from an earlier one.
      { ref: stateRef(options.config, 'linear'), expected: expected.linear, next: linearCommit, replace: true },
    ];
    const pushed = await pushAtomic(git, options.config, updates);
    if (!pushed.ok) return null;
    const parents = (await showCommit(git, '%P', linearCommit)).split(' ').filter(Boolean);
    const hasTrackedParent = parents.length === 1 && parents[0] === tracked;
    return { linear: linearCommit, moved: linearCommit !== expected.linear, reformatted, parents, hasTrackedParent };
  }

  /** Whether two record commits have the same tree, parents and message, so the newer one adds nothing. */
  async function sameRecord(a: Oid, b: Oid): Promise<boolean> {
    const describe = (oid: Oid) => showCommit(git, '%T %P%n%B', oid);
    return (await describe(a)) === (await describe(b));
  }
}

/** The document id of each path of an id map. */
function recordedIds(ids: IdMap): Map<string, string> {
  return new Map([...ids].map(([path, entry]) => [path, entry.id]));
}

/** Trash entries with the deepest listed page first; entries of one depth keep their order. */
function deepestFirst<T extends { documentId: string }>(entries: readonly T[], listed: ReadonlyMap<string, LinearDocument>): T[] {
  const depth = (id: string) => {
    let levels = 0;
    const seen = new Set([id]);
    for (let parent = listed.get(id)?.parentId ?? null; parent !== null && !seen.has(parent); parent = listed.get(parent)?.parentId ?? null) {
      seen.add(parent);
      levels += 1;
    }
    return levels;
  };
  return entries.map((entry) => ({ entry, depth: depth(entry.documentId) })).sort((a, b) => b.depth - a.depth).map(({ entry }) => entry);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Whether Linear's content is the body: the same document in any spelling,
 * or the body in the form Linear stores (as the format module writes it).
 */
export function holdsBody(content: string, body: string): boolean {
  return sameAsLinear(content, body) || content === fixText(body);
}


function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
