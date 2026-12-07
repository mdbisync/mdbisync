// The initial sync from Linear to git: Linear is the model, and one pull
// request makes the synchronized folders of the tracked branch equal to it.
// Nothing is written to Linear.
//
// 1. Plan with the same matching as the other direction (a document matches
//    the file whose path its title names): a matched file gets Linear's text,
//    a document without a file becomes a new file, and a synchronized file
//    without a document is removed. A folder's annotation file is never
//    removed, since the folder's mapping depends on it.
// 2. Take the documents in path order and record their ids in the `ids`
//    state ref as the run goes, in progress commits, so a stopped run
//    resumes with the same inputs and skips what it recorded.
// 3. Download the files the documents embed from Linear's upload host (a
//    file the tracked tree already holds, by content hash, is linked
//    instead), next to their documents, stored as `.gitattributes` decides.
// 4. Record: one atomic push of the final `ids`, `uploads` (created when
//    missing), `linear` and the sync branch. `linear` is one commit whose
//    parent is the tracked branch, whose tree is the tracked tree with
//    every synchronized file replaced by what Linear holds; the sync branch
//    points at it.
// 5. Open the pull request from the sync branch to the tracked branch, or
//    find the one a previous run opened. A person merges it: it can remove
//    files. The sync refuses to run until it is merged.

import { type FileContent, contentBytes, ContentSpool } from '../state/content.ts';
import { checkPushScope, codePath } from '../sync/head-check.ts';
import { posix } from 'node:path';
import { fixLinearText, joinFile, linkedFileCheck, splitFile } from '../format/index.ts';
import { MarkdownLimitError, linearMarkersAsText, markdownBaseline } from '../format/markdown.ts';
import { LinearError, type LinearDocument } from '../linear/index.ts';
import { ANNOTATION_FILE, folderOf, nearestZone } from '../mapping/annotations.ts';
import { isGeneratedHeading } from '../mapping/nesting.ts';
import { MAX_LEVELS, type MappedDocument, type Place, type RepositoryMapping, levelUnder, loadMapping, nestingOf } from '../mapping/index.ts';
import {
  type GitHubRepository,
  type PullRequest,
  PullRequestError,
  closePullRequest,
  ensurePullRequest,
  findOpenPullRequest,
} from '../pull-request/index.ts';
import { type RunContext } from '../run/preflight.ts';
import {
  type CommitIdentity,
  type IdMap,
  type Oid,
  type RefUpdate,
  type StateConfig,
  type StateSnapshot,
  type UploadMap,
  INITIAL_SYNC_FROM_LINEAR_RECORD,
  INITIAL_SYNC_FROM_LINEAR_TITLE,
  NEUTRAL_IDENTITY,
  branchRef,
  GitLfsMissingError,
  parseLfsPointer,
  isAncestor,
  commitIds,
  readFolders,
  commitTree,
  commitUploads,
  initialSyncProgressMessage,
  lfsPush,
  lfsRemote,
  listTree,
  pushAtomic,
  readIds,
  readInitialSyncProgress,
  readUploads,
  stateRef,
  signIdsTrailers,
  signObservation,
  showCommit,
} from '../state/index.ts';
import { createAssetCapture, uploadAccessProbe, AttachmentBudgetError, ImageBlockedError, withNewUploadUrls } from '../sync/assets.ts';
import { checkImageRepairSize, ImageRepairBudgetError } from '../sync/image-links.ts';
import { cursorTime, linkVariants, prepareLfs } from '../sync/capture.ts';
import { captureCursorTrailer, observedBlobs, observedFields, readCaptureCursor } from '../sync/recorded.ts';
import { type SecurityFinding, type SecurityGate, checkTitle, securityGate } from '../sync/security.ts';
import { type NestedDocument, nestedPlaces } from '../sync/nested-places.ts';
import { conflictsIn, documentPath, pathKey } from '../sync/paths.ts';
import { testStopAfterDocuments } from '../test-hooks.ts';
import { FINAL_IDS_MESSAGE, PROGRESS_BATCH, type WriteStop, keptAnnotationTrailer, readKeptAnnotations } from './confirm.ts';
import { type LeftOutEntry, type PageEntry, type PlanInput, SEGMENT, annotatedPlaces, listedTitleChains, listedTitlePaths, pathTitleChain, placeKey, planInitialSync, titleChainFolder, titleChainPath, touchedTitles } from './plan.ts';
import { linksTakenInFromLinear, pathLinks, readPlainLinkProvenance } from './provenance.ts';
import { readPlanSources } from './run.ts';
import { checkFileTargets, FileTargetsAddedError } from './uploads.ts';
import { createPendingProjects } from '../setup/linear.ts';
import { type LinkMap, type LinkSpellings, documentUrlBase, linksFromLinear, linksLinearDocuments, linksToLinear, workspaceUrlKey } from './links.ts';
import { type BodyTransform, restoreBody } from './transform.ts';
import { message } from '../messages.ts';
import { type RecordCode, type RecordLeftOutRule, type TitleLeftOutRule } from '../codes.ts';

/**
 * The subject of a `linear` record made by an initial sync from Linear to
 * git. The sync refuses to run while such a record is not merged into the
 * tracked branch: its pull request is a person's to merge.
 */
export const REVERSE_RECORD_MESSAGE = INITIAL_SYNC_FROM_LINEAR_RECORD;

export const PULL_REQUEST_TITLE = INITIAL_SYNC_FROM_LINEAR_TITLE;

/** Why a confirmed run leaves out a planned file once its text is known (`ReverseResult.leftOutAtRecord`). */
export { RECORD_LEFT_OUT_RULES, type RecordLeftOutRule } from '../codes.ts';

/** A document and the file it is, or becomes. */
export interface ReverseEntry {
  path: string;
  title: string;
  place: Place;
  documentId: string;
  /** The folder a new file supplies the text for, if it represents a parent page. */
  folder?: string;
  /**
   * The title the file's path gives it: the document's title, or its encoded
   * form when the title is not a path as it is.
   */
  fileTitle: string;
}

export interface ReversePlan {
  /** Files whose text Linear's replaces (same path, front matter kept). */
  overwrite: ReverseEntry[];
  /** New files, one per document without a file. */
  create: ReverseEntry[];
  /** Synchronized files without a document; the pull request removes them. */
  remove: string[];
  /** Synchronized files without a document that stay, and why. */
  kept: Array<{ path: string; reason: 'annotation' }>;
  /** Files left out on the git side, and documents left out on the Linear side (`path` is where their file would be). */
  leftOut: LeftOutEntry[];
  /** Pages of folders without a text: they keep no file, and their ids go to `folders.json`. */
  pages: PageEntry[];
}

export interface ReversePlanInput extends PlanInput {
  /** Every path of the tracked tree, so a new file never lands on an existing one. */
  treePaths: ReadonlySet<string>;
  /** The documents as read with their text, by id: absent in the dry run, which lists them without it. */
  read?: ReadonlyMap<string, LinearDocument>;
}

/**
 * Builds the plan. A new file is named by the rule the sync's capture uses
 * (`documentPath`): the title's path, with characters a path cannot hold
 * percent-encoded; a name that would land on another file (in a
 * case-insensitive file system too), or in a folder another annotation
 * owns, gets a suffix made from the document's id instead. Titles in Linear
 * stay as they are.
 */
export function planLinearToGit(input: ReversePlanInput, chains = titleChains(input.places)): ReversePlan {
  const plan = planInitialSync(input);
  const annotations = new Set(input.mapping.annotations.map((annotation) => annotation.readme));
  const result: ReversePlan = { overwrite: plan.overwrite.map(entryOf), create: [], remove: [], kept: [], leftOut: [...plan.leftOut], pages: [] };
  const folders = new Map(annotatedPlaces(input.mapping.zones).map(({ place, folder }) => [placeKey(place), folder]));
  const invalid = (place: Place) => (candidate: string) => !landsInPlace(input.mapping, candidate, place);

  const folderOfPlace = (place: Place) => folders.get(placeKey(place)) ?? '';
  const chainOf = (entry: { documentId: string; title: string }) => chains.get(entry.documentId) ?? [entry.title];
  // A folder's page that holds a text of its own becomes the folder's README; one that holds only its generated
  // heading keeps no file. A listing holds no text (the dry run's): its pages are planned as pages.
  const listedWith = new Map(input.places.flatMap(({ place, documents }) => documents.map((document) => [document.id, { document, place }] as const)));
  // A read document's text, an empty one (`null`) as an empty text, as capture reads it; undefined when not read.
  const readText = (id: string): string | undefined => {
    const content = input.read?.get(id)?.content;
    return content === undefined ? undefined : content ?? '';
  };
  for (const page of plan.pages ?? []) {
    const found = listedWith.get(page.documentId);
    const content = readText(page.documentId);
    if (found === undefined || content === undefined || isGeneratedHeading(found.document.title, content)) {
      result.pages.push(page);
      continue;
    }
    const path = `${page.folder}/${ANNOTATION_FILE}`;
    const folder = folderOfPlace(found.place);
    const title = chains.get(page.documentId)?.join('/') ?? found.document.title;
    result.create.push({ path, title, place: found.place, documentId: page.documentId, folder: page.folder, fileTitle: posix.relative(folder, path).slice(0, -'.md'.length) });
  }
  const plainPath = (entry: { documentId: string; title: string; place: Place }) => titleChainPath(folderOfPlace(entry.place), chainOf(entry));
  const named = new Map<string, string>();

  // An encoded name belongs to the title it encodes: `Q3%3A goals.md` is the file of `Q3: goals`, even when
  // another document is titled `Q3%3A goals` (whose own name the rule encodes to `Q3%253A goals.md`).
  // A document that changed during the run, or shares a title with one, is never imported, and the file its name
  // gives it stays as it is. It takes part in the naming like any document without a file, in the same
  // oldest-first order.
  const created = new Map(input.places.flatMap(({ documents }) => documents.map((document) => [document.id, document.createdAt] as const)));
  const oldestFirst = <T extends { documentId: string }>(entries: T[]) => entries.sort((a, b) => compare(created.get(a.documentId) ?? '', created.get(b.documentId) ?? '') || compare(a.documentId, b.documentId));
  const touched = touchedTitles(input);
  // By title path, as the plan finds them: a page's own title is not its title.
  const changed = [...new Map(input.places.flatMap(({ place, documents }) => {
    const titlePath = listedTitlePaths(documents);
    const key = listedTitlePaths(documents, SEGMENT);
    return documents
      .filter((document) => !document.trashed && document.archivedAt === null && touched(place, key(document)))
      .map((document) => [document.id, { path: titleChainPath(folderOfPlace(place), chains.get(document.id)!), title: titlePath(document), place, documentId: document.id }] as const);
  })).values()];
  const changedIds = new Set(changed.map((entry) => entry.documentId));
  const keepForChanged = (path: string, documentId: string) => {
    result.leftOut = result.leftOut.filter((other) => other.documentId !== documentId || input.treePaths.has(other.path));
    result.leftOut.push({ path, rules: ['changed-during-run'], lines: [], documentId });
    named.set(documentId, path);
  };

  // Documents without a file, parents of other pages included: the other direction keeps those in Linear, this one
  // imports them.
  const trash = [...plan.trash, ...(plan.parents ?? [])];
  const overwriteByPath = new Map(result.overwrite.map((entry) => [entry.path, entry]));
  for (const entry of oldestFirst([...trash, ...changed])) {
    const plain = plainPath(entry);
    const other = overwriteByPath.get(plain);
    // A file already at its own document's name keeps it; a folder's README is its folder page's own file.
    if (other === undefined || placeKey(other.place) !== placeKey(entry.place) || other.path.endsWith(`/${ANNOTATION_FILE}`)
      || titleChainPath(folderOfPlace(other.place), pathTitleChain(folderOfPlace(other.place), other.path)) === plain) continue;
    result.overwrite = result.overwrite.filter((candidate) => candidate !== other);
    overwriteByPath.delete(plain);
    if (changedIds.has(entry.documentId)) keepForChanged(plain, entry.documentId);
    else {
      const claimed = { path: plain, title: entry.title, place: entry.place, documentId: entry.documentId, fileTitle: other.fileTitle };
      result.overwrite.push(claimed);
      overwriteByPath.set(plain, claimed);
      named.set(entry.documentId, plain);
    }
    // The other document now has no file: it is named like any document without one.
    trash.push({ path: plain, title: other.title, place: other.place, documentId: other.documentId });
  }

  // A file without a document by title can be one by the naming rule: the file an earlier run named for an encoded title.
  const gitOnly = new Map(plan.create.map((entry) => [entry.path, entry]));
  // Oldest first, as in the other direction: the older of two documents keeps the plain name.
  const documentsOldestFirst = oldestFirst([...trash, ...changed].filter((entry) => !named.has(entry.documentId)));
  for (const entry of documentsOldestFirst) {
    const folder = folderOfPlace(entry.place);
    const plain = plainPath(entry);
    // The folder its parents' titles name, and its own title there.
    const chain = chainOf(entry);
    const parentFolder = titleChainFolder(folder, chain.slice(0, -1));
    const own = chain.at(-1) as string;
    for (const [path, file] of gitOnly) {
      // Only the plain encoded name or a suffixed one (`~`) can be the rule's; `documentPath` decides.
      // A suffixed name lies in the folder its parents name.
      if (path !== plain && !(path.startsWith(parentFolder === '' ? '' : `${parentFolder}/`) && path.includes('~'))) continue;
      if (placeKey(file.place) !== placeKey(entry.place)) continue;
      const others = new Set([...input.treePaths].filter((other) => other !== path));
      if (documentPath(parentFolder, own, entry.documentId, others, path, invalid(entry.place), chain.length === MAX_LEVELS) !== path) continue;
      gitOnly.delete(path);
      if (changedIds.has(entry.documentId)) keepForChanged(path, entry.documentId);
      else {
        result.overwrite.push({ path, title: entry.title, place: entry.place, documentId: entry.documentId, fileTitle: file.title });
        named.set(entry.documentId, path);
      }
      break;
    }
  }
  // A changed document without a file is reported under a name made from its id: no security hook has seen its
  // title, which then reaches neither the job summary nor the report.
  for (const entry of changed) if (!named.has(entry.documentId)) {
    const reported = result.leftOut.find((other) => other.documentId === entry.documentId && !input.treePaths.has(other.path));
    if (reported !== undefined) reported.path = documentPath(folderOfPlace(entry.place), entry.documentId, entry.documentId, input.treePaths);
  }
  for (const entry of gitOnly.values()) {
    if (annotations.has(entry.path)) result.kept.push({ path: entry.path, reason: 'annotation' });
    else result.remove.push(entry.path);
  }

  const removed = new Set(result.remove);
  const occupied = new Set([...input.treePaths].filter((path) => !removed.has(path)));
  // Documents are placed by the rule capture places them by (`nestedPlaces`), so the first capture after the import
  // moves nothing: a page goes in its parent's folder; a page with pages is a folder whose text is its `README.md`,
  // or the file beside the folder (`dir.md`) when git already holds it; and a text that is only the generated
  // heading has no file. A folder's two text names are its own page's: any other document takes another name.
  const known = new Map<string, string>();
  for (const entry of [...result.overwrite, ...result.create]) known.set(entry.documentId, entry.path);
  for (const [id, path] of named) if (input.treePaths.has(path)) known.set(id, path);
  const pageFolders = new Map((plan.pages ?? []).map((page) => [page.documentId, page.folder]));
  for (const entry of result.create) occupied.add(entry.path);
  const occupiedKeys = new Set([...occupied].map(pathKey));
  const treeFolders = foldersOf(occupied);
  const live = new Map<string, NestedDocument>();
  for (const { document, place } of listedWith.values()) {
    if (!document.trashed && document.archivedAt === null) live.set(document.id, { id: document.id, title: document.title, parentId: document.parentId, zone: folderOfPlace(place) });
  }
  const placement = nestedPlaces({
    documents: live,
    recordedPath: (id) => known.get(id),
    recordedFolder: (id) => pageFolders.get(id),
    hasText: (id) => {
      const content = readText(id);
      return content === undefined ? undefined : !isGeneratedHeading(live.get(id)!.title, content);
    },
    folderInRecord: (folder) => treeFolders.has(folder),
    // Never a folder another annotation maps, one a file holds, or one outside the document's place.
    allowsFolder: (id, folder) => !input.mapping.zones.has(folder) && !occupiedKeys.has(pathKey(folder))
      && landsInPlace(input.mapping, `${folder}/${ANNOTATION_FILE}`, listedWith.get(id)!.place),
  });
  const parentFolders = new Map<string, string>();
  for (const id of live.keys()) {
    const at = placement(id);
    if (at !== undefined && at.kind !== 'file') parentFolders.set(id, at.folder);
  }
  // A folder page the title chain matched goes where its parent's folder puts it: of two parents with one title, the
  // one in the suffixed folder takes its pages' folders there too.
  const pageIds = new Set((plan.pages ?? []).map((page) => page.documentId));
  for (const page of result.pages) {
    const at = placement(page.documentId);
    if (at?.kind === 'folder') page.folder = at.folder;
  }
  for (const entry of result.create) {
    const at = placement(entry.documentId);
    if (!pageIds.has(entry.documentId) || at?.kind !== 'text' || at.path === entry.path) continue;
    const zone = folderOfPlace(entry.place);
    // Its folder moves too: the screen orders and holds back pages by it.
    Object.assign(entry, { path: at.path, folder: at.folder, title: posix.relative(zone, at.folder), fileTitle: posix.relative(zone, at.path).slice(0, -'.md'.length) });
  }
  const textNames = new Map<string, string>();
  for (const [id, folder] of parentFolders) for (const name of [`${folder}.md`, `${folder}/${ANNOTATION_FILE}`]) textNames.set(pathKey(name), id);
  // A page whose parent changed during the run waits with it: the folder it goes in is not settled.
  const waits = (id: string): boolean => {
    const seen = new Set([id]);
    for (let at = live.get(id)?.parentId ?? null; at !== null && !seen.has(at) && live.has(at); at = live.get(at)!.parentId) {
      if (changedIds.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  const dir = (path: string): string => { const folder = posix.dirname(path); return folder === '.' ? '' : folder; };
  /** Whether a planned file is where a document's placement puts it: in its folder, or its folder's text. */
  const inPlace = (documentId: string, zone: string, path: string): boolean => {
    const at = placement(documentId);
    if (at === undefined) return true;
    if (at.kind === 'text') return path === at.path || path === `${at.folder}.md`;
    if (at.kind === 'folder') return dir(path) === at.folder;
    const tail = levelUnder(at.folder === zone ? null : at.folder.slice(zone === '' ? 0 : zone.length + 1)) === MAX_LEVELS;
    return tail ? path.startsWith(`${at.folder}/`) : dir(path) === at.folder;
  };
  /** The title a tracked file is the document of, below its zone folder. */
  const fileTitleOf = (zone: string, path: string): string => nestingOf(zone === '' ? path : path.slice(zone.length + 1)).title.normalize('NFC');
  // A file matched by its title chain belongs to the page whose parent is placed in its folder. When two parents share
  // a title, one of them gets a suffixed folder: a page under it gives the file up and is named like a new one, and
  // the file goes to the page placed where it is with its title, stays while that page waits for a change, and is
  // removed when no page has it.
  const released = new Map<string, ReverseEntry>();
  for (const entry of [...result.overwrite]) {
    if (inPlace(entry.documentId, folderOfPlace(entry.place), entry.path)) continue;
    result.overwrite = result.overwrite.filter((other) => other !== entry);
    // A page whose parent changed during the run leaves the file as it is: which page it belongs to is not settled.
    if (waits(entry.documentId)) {
      result.leftOut.push({ path: entry.path, rules: ['changed-during-run'], lines: [], documentId: entry.documentId });
      continue;
    }
    released.set(entry.path, entry);
    named.delete(entry.documentId);
    if (!documentsOldestFirst.some((other) => other.documentId === entry.documentId)) {
      documentsOldestFirst.push({ path: entry.path, title: entry.title, place: entry.place, documentId: entry.documentId });
    }
  }
  oldestFirst(documentsOldestFirst);
  /** The released file a document's placement names: its folder's text, or a file in its folder with its title. */
  const releasedFor = (entry: { documentId: string; title: string; place: Place }): ReverseEntry | undefined => {
    const at = placement(entry.documentId);
    if (at === undefined || released.size === 0) return undefined;
    const zone = folderOfPlace(entry.place);
    const title = (live.get(entry.documentId)?.title ?? entry.title).normalize('NFC');
    for (const file of released.values()) {
      if (placeKey(file.place) !== placeKey(entry.place)) continue;
      if (at.kind === 'text' ? file.path === at.path : at.kind === 'folder' ? file.path === `${at.folder}/${ANNOTATION_FILE}`
        : inPlace(entry.documentId, zone, file.path) && posix.basename(file.path) !== ANNOTATION_FILE && fileTitleOf(zone, file.path) === title) return file;
    }
    return undefined;
  };
  for (const entry of documentsOldestFirst) {
    if (named.has(entry.documentId)) continue;
    const zone = folderOfPlace(entry.place);
    const file = releasedFor(entry);
    if (file !== undefined) {
      released.delete(file.path);
      // A page that waits for a change leaves its file as it is, for the next run to settle.
      if (!changedIds.has(entry.documentId) && !waits(entry.documentId)) {
        result.overwrite.push({ path: file.path, title: entry.title, place: entry.place, documentId: entry.documentId, fileTitle: file.fileTitle });
        continue;
      }
    }
    if (changedIds.has(entry.documentId)) continue;
    if (waits(entry.documentId)) {
      result.leftOut.push({ path: documentPath(zone, entry.documentId, entry.documentId, input.treePaths), rules: ['changed-during-run'], lines: [], documentId: entry.documentId });
      continue;
    }
    const at = placement(entry.documentId);
    if (at?.kind === 'folder') {
      result.pages.push({ folder: at.folder, documentId: entry.documentId });
      continue;
    }
    const taken = new Set([...occupied, ...[...textNames].filter(([, id]) => id !== entry.documentId).map(([name]) => name)]);
    let path: string | undefined;
    if (at?.kind === 'text' && !conflictsIn(at.folder, taken, invalid(entry.place))(at.path)) path = at.path;
    else {
      const folder = at === undefined ? zone : at.kind === 'file' ? at.folder : posix.dirname(at.folder) === '.' ? '' : posix.dirname(at.folder);
      const title = live.get(entry.documentId)?.title ?? entry.title;
      // A page at the fifth level: its title is split at the tail separator into folders and a file name.
      const tail = at?.kind === 'file' && levelUnder(folder === zone ? null : folder.slice(zone === '' ? 0 : zone.length + 1)) === MAX_LEVELS;
      path = documentPath(folder, title, entry.documentId, taken, undefined, invalid(entry.place), tail);
    }
    const folder = at?.kind === 'text' ? at.folder : undefined;
    result.create.push({ path, title: entry.title, place: entry.place, documentId: entry.documentId,
      ...(folder === undefined ? {} : { folder }), fileTitle: posix.relative(zone, path).slice(0, -'.md'.length) });
    occupied.add(path);
  }
  // A released file no page took has no document: it goes, as a file without one does.
  result.remove.push(...released.keys());
  // A path a document takes again (a suffixed folder of a page whose title another page has, from an earlier import)
  // is written, not removed: the record applies removals after the files.
  const written = new Set(result.create.map((entry) => entry.path));
  result.remove = result.remove.filter((path) => !written.has(path));
  result.overwrite.sort((a, b) => compare(a.path, b.path));
  result.create.sort((a, b) => compare(a.path, b.path));
  result.remove.sort(compare);
  result.leftOut.sort((a, b) => compare(a.path, b.path));
  return result;
}

function titleChains(places: PlanInput['places']): Map<string, string[]> {
  return new Map(places.flatMap(({ documents }) => {
    const chain = listedTitleChains(documents);
    return documents.map((document) => [document.id, chain(document)] as const);
  }));
}

function foldersOf(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let folder = posix.dirname(path); folder !== '.' && !folders.has(folder); folder = posix.dirname(folder)) folders.add(folder);
  }
  return folders;
}

/** Whether a file at `path` maps to `place`: a title can name a folder that another annotation owns. */
function landsInPlace(mapping: RepositoryMapping, path: string, place: Place): boolean {
  const zone = nearestZone(mapping.zones, folderOf(path));
  if (zone === undefined) return false;
  const zonePlace: Place = zone.project !== undefined ? { kind: 'project', team: zone.team, project: zone.project } : { kind: 'team', team: zone.team };
  return placeKey(zonePlace) === placeKey(place);
}

/** A dry-run README candidate for a tracked folder whose page text has not been read. */
function trackedReadme({ folder, path }: ReverseEntry, trackedFolders: ReadonlySet<string>): boolean {
  return folder !== undefined && path === `${folder}/${ANNOTATION_FILE}` && trackedFolders.has(folder);
}

/**
 * The dry run's plan: reads the files and lists the documents, without content. Each new file's title is screened
 * as in a confirmed run, so the job summary and the run report never hold a title the hooks refused or had no answer
 * for: such a document is listed among the left-out ones under the name made from its id. `security` is the gate,
 * the tracked branch's hooks by default.
 */
export async function planLinearToGitFromRepository(context: RunContext, security?: SecurityGate): Promise<ReversePlan> {
  const { input } = await readPlanSources(context);
  const treePaths = new Set((await listTree(context.git, context.fetched.tracked)).map((entry) => entry.path));
  const chains = titleChains(input.places);
  const plan = planLinearToGit({ ...input, treePaths }, chains);
  const trackedFolders = foldersOf(treePaths);
  if (plan.create.every((entry) => trackedReadme(entry, trackedFolders)) && plan.pages.every(({ folder }) => trackedFolders.has(folder))) {
    // No new file or folder name needs screening.
    await security?.close?.();
    return plan;
  }
  const gate = security ?? (await securityGate(context.git, context.fetched.tracked));
  let held;
  try {
    held = await screenNewTitles(context, plan, treePaths, trackedFolders, chains, gate, true);
  } finally {
    await gate.close?.();
  }
  if (held.length > 0) {
    plan.leftOut.push(...held.map(({ path, rule, documentId }) => ({ path, rules: [rule], lines: [], documentId })));
    plan.leftOut.sort((a, b) => compare(a.path, b.path));
  }
  return plan;
}

/**
 * Screens each new file and folder by its Linear titles, one name per line. A new folder is checked before any of
 * its descendants. Refused entries are reported under names made from their IDs.
 */
async function screenNewTitles(
  context: RunContext,
  plan: ReversePlan,
  treePaths: ReadonlySet<string>,
  trackedFolders: ReadonlySet<string>,
  chains: ReadonlyMap<string, readonly string[]>,
  gate: SecurityGate,
  dryRun = false,
): Promise<Array<{ path: string; rule: TitleLeftOutRule; documentId: string }>> {
  if (!gate.configured) return [];
  const zones = new Map(annotatedPlaces(context.mapping.zones).map(({ place, folder }) => [placeKey(place), folder]));
  const occupied = new Set([...treePaths, ...plan.overwrite.map((entry) => entry.path), ...plan.create.map((entry) => entry.path)]);
  const candidates = [
    ...plan.pages.map((page) => {
      const zone = nearestZone(context.mapping.zones, page.folder);
      return { ...page, path: `${page.folder}/${ANNOTATION_FILE}`, zone: zone?.projectFolder ?? zone?.teamFolder ?? '', tracked: trackedFolders.has(page.folder) };
    }),
    ...plan.create.map((entry) => ({ ...entry, zone: zones.get(placeKey(entry.place)) ?? '', tracked: dryRun && trackedReadme(entry, trackedFolders) })),
  ].sort((a, b) => compare(a.folder ?? a.path, b.folder ?? b.path));

  const refused = new Map<string, TitleLeftOutRule>();
  const held: Array<{ path: string; rule: TitleLeftOutRule; documentId: string }> = [];
  const heldIds = new Set<string>();
  for (const { documentId, path, folder, zone, tracked } of candidates) {
    const under = [...refused].find(([ancestor]) => (folder ?? path).startsWith(`${ancestor}/`));
    const titles = chains.get(documentId);
    const findings = under !== undefined || tracked ? [] : titles === undefined ? null : await checkTitle(gate, path, titles.join('\n'));
    if (under === undefined && findings?.length === 0) continue;
    const rule = under?.[1] ?? (findings === null ? 'security-unchecked' : 'security-hook');
    if (folder !== undefined) refused.set(folder, rule);
    const heldPath = documentPath(zone, documentId, documentId, occupied);
    occupied.add(heldPath);
    held.push({ path: heldPath, rule, documentId });
    heldIds.add(documentId);
  }
  plan.pages = plan.pages.filter(({ documentId }) => !heldIds.has(documentId));
  plan.create = plan.create.filter(({ documentId }) => !heldIds.has(documentId));
  return held;
}

export interface ReverseOptions {
  config: StateConfig;
  /** Where the pull request is opened, with the token the run acts as. */
  github: GitHubRepository;
  transforms?: readonly BodyTransform[];
  identity?: CommitIdentity;
  progressBatch?: number;
  /** The repository's security hooks; read from the tracked branch by default. */
  security?: SecurityGate;
  /**
   * The first of the staged security steps: take the documents and ask the
   * gate about them, then stop before the record. Nothing is written.
   */
  stageOnly?: boolean;
  /** Downloads files from Linear's upload host; the Linear client's authenticated request by default. */
  fetch?: typeof fetch;
  /** Stop after this many documents, as if the budget ran low; the test hook's value by default. */
  stopAfterDocuments?: number | undefined;
}

export interface ReverseResult {
  /** Every document taken, the state recorded and the pull request open (or not needed). */
  complete: boolean;
  /**
   * `sync-branch-changed`: the sync branch holds commits this sync did not
   * make (a person's, on the open pull request); nothing was recorded.
   */
  code?: RecordCode;
  /** The run continued an unfinished one. */
  resumed: boolean;
  overwritten: string[];
  created: string[];
  /** Recorded by the unfinished run this one continued. */
  skippedCompleted: string[];
  removed: string[];
  /**
   * Planned files left out once their text was known: `front-matter-boundary`
   * when the document's text would not stay the file's body (it starts with
   * what reads as front matter), `title-not-a-path` when the new tree maps the
   * file to another document, `image-blocked` when an image or file the
   * document embeds is one the capture blocks (not an upload of the
   * workspace, gone, over 10 MB, redirected, not a supported type),
   * `download-failed` when one could not be downloaded this run (a network
   * error, a rate limit, a server error) or placed. Such a file keeps the
   * tracked branch's version; an existing one also keeps its document's id
   * (`front-matter-boundary`, `image-blocked`, `download-failed`).
   */
  leftOutAtRecord: Array<{ path: string; rule: RecordLeftOutRule }>;
  notAttempted: string[];
  stopped?: WriteStop;
  progressPushes: number;
  record: ReverseRecord | null;
  /**
   * The pull request a person merges; null when the tracked branch already
   * equals Linear and no earlier pull request of this sync is open.
   * `updated`: an open one got a new title or description.
   */
  pullRequest: (PullRequest & { opened: boolean; updated: boolean }) | null;
  /** An earlier record's pull request this run closed, because the tracked branch already equals Linear. */
  closedPullRequest?: number;
  /** The HTTP status of a failed pull request request; absent when GitHub could not be reached. */
  pullRequestStatus?: number;
}

export interface ReverseRecord {
  linear: Oid;
  /** False when the refs already held this record. */
  moved: boolean;
  parents: Oid[];
  hasTrackedParent: boolean;
  /** Its tree differs from the tracked branch's, so a pull request carries it. */
  changesTracked: boolean;
  /** The sync branch points at this record, which changes the tracked branch: a pull request must show it. */
  needsPullRequest: boolean;
  /** The record changes nothing, and the sync branch holds an earlier record whose pull request may still be open. */
  closesPullRequest: boolean;
}

export async function confirmLinearToGit(context: RunContext, options: ReverseOptions): Promise<{ plan: ReversePlan; result: ReverseResult }> {
  const gate = options.security ?? (await securityGate(context.git, context.fetched.tracked));
  try {
    return await confirmWithGate(context, options, gate);
  } finally {
    // Also when the run ends before its record; closing again is harmless.
    await gate.close?.();
  }
}

async function confirmWithGate(context: RunContext, options: ReverseOptions, gate: SecurityGate): Promise<{ plan: ReversePlan; result: ReverseResult }> {
  const { git, fetched } = context;
  const transforms = options.transforms ?? [];
  const identity = options.identity ?? context.identity;
  const batch = Math.max(1, options.progressBatch ?? PROGRESS_BATCH);
  const stopAfter = 'stopAfterDocuments' in options ? options.stopAfterDocuments : testStopAfterDocuments();

  const { input, documents } = await readPlanSources(context, { withContent: true });
  /** A planned document's text, as read by id; a listing, which holds none, is never a body. */
  const contentOf = (entry: ReverseEntry): string => {
    const read = documents.get(entry.documentId);
    if (read?.content === undefined) throw new Error(message('initial-sync.document-not-read', { path: entry.path }));
    return read.content ?? '';
  };
  const treePaths = new Set((await listTree(git, fetched.tracked)).map((entry) => entry.path));
  const chains = titleChains(input.places);
  const plan = planLinearToGit({ ...input, treePaths, read: documents }, chains);
  // Which links came from Linear (a Linear member's path image, repaired into a plain link), rebuilt by document
  // identity as the initial sync from git does, before the progress commits replace the ids. The record keeps
  // them, so no later write uploads such a file.
  const provenance = await readPlainLinkProvenance(git, fetched.state, fetched.tracked, { create: [], overwrite: [...plan.overwrite, ...plan.create] }, 'linear-to-git');
  /**
   * With a document's provenance lost, the links of its tracked text that a commit taking in Linear's text added:
   * a Linear member's link the state no longer names may be one. Links written in git are not, so they stay as
   * they were. Each document's history is read once.
   */
  const takenIn = new Map<string, Promise<Set<string>>>();
  const takenInLinks = (path: string): Promise<Set<string>> => {
    let links = takenIn.get(path);
    if (links === undefined) {
      links = (async () => {
        const tracked = input.texts.get(path);
        if (tracked === undefined) return new Set<string>();
        let current: string[];
        try {
          current = pathLinks(path, splitFile(tracked).body);
        } catch (error) {
          // A tracked text past the Markdown limits: no write parses it to upload a link either.
          if (error instanceof MarkdownLimitError) return new Set<string>();
          throw error;
        }
        return linksTakenInFromLinear(git, fetched.tracked, path, current);
      })();
      takenIn.set(path, links);
    }
    return links;
  };

  const expected: StateSnapshot = { ...fetched.state };
  const resumed = (await readInitialSyncProgress(git, expected.ids)) !== null;
  const previous = await readIds(git, expected.ids);
  const ids: IdMap = resumed ? new Map(previous) : new Map();
  const result: ReverseResult = {
    complete: false,
    resumed,
    overwritten: [],
    created: [],
    skippedCompleted: [],
    removed: [],
    leftOutAtRecord: [],
    notAttempted: [],
    progressPushes: 0,
    record: null,
    pullRequest: null,
  };

  // A new file's name comes from its document's title, and the name reaches the progress commits, the record and
  // this run's report, also one that stops at the sync branch check below. The first capture after the record
  // reads a document left out here again.
  for (const { path, rule } of await screenNewTitles(context, plan, treePaths, foldersOf(treePaths), chains, gate)) result.leftOutAtRecord.push({ path, rule });

  let unpushed = 0;
  const pushProgress = async (): Promise<boolean> => {
    // Staging writes nothing; the apply step takes the same documents again.
    if (options.stageOnly === true) {
      unpushed = 0;
      return true;
    }
    // A folder page recorded without a text whose README this run took leaves folders.json (one id, one store).
    const filed = new Set([...ids.values()].map((entry) => entry.id));
    const folders = new Map([...(await readFolders(git, expected.ids))].filter(([, entry]) => !filed.has(entry.id)));
    const next = await commitIds(git, expected.ids, ids, identity, { message: initialSyncProgressMessage(fetched.tracked, 'linear-to-git'), always: true, folders });
    const pushed = await pushAtomic(git, options.config, [{ ref: stateRef(options.config, 'ids'), expected: expected.ids, next }]);
    if (!pushed.ok) return false;
    expected.ids = next;
    result.progressPushes += 1;
    unpushed = 0;
    return true;
  };

  // The sync branch is the pull request's head. Holding commits this sync did
  // not make that the tracked branch has not merged (a person's review, or the
  // cycle's open pull request), it is left as it is: stop before writing anything.
  if (fetched.sync !== null && !(await isOwnRecord(fetched.sync)) && !(await isAncestor(git, fetched.sync, fetched.tracked))) {
    result.code = 'sync-branch-changed';
    return { plan, result };
  }
  if (options.stageOnly !== true) await createPendingProjects(context.linear, context.targets);

  // Take the documents in path order. Each needs no request now; the order
  // and the progress commits are what a resumed run relies on.
  const work = [...plan.overwrite.map((entry) => ({ kind: 'overwrite' as const, entry })), ...plan.create.map((entry) => ({ kind: 'create' as const, entry }))].sort(
    (a, b) => compare(a.entry.path, b.entry.path),
  );
  const completed = (entry: ReverseEntry) => resumed && previous.get(entry.path)?.id === entry.documentId;
  let taken = 0;
  for (let index = 0; index < work.length; index += 1) {
    const { kind, entry } = work[index] as (typeof work)[number];
    if (completed(entry)) {
      result.skippedCompleted.push(entry.path);
      continue;
    }
    // Taking a document makes no request (the listing read every text), so
    // only the test threshold stops here, not a budget that ran low on the last page.
    if (stopAfter !== undefined && taken >= stopAfter) {
      result.stopped = { kind: 'test-threshold', documents: stopAfter };
      result.notAttempted = work.slice(index).filter((rest) => !completed(rest.entry)).map((rest) => rest.entry.path);
      break;
    }
    const before = previous.get(entry.path);
    ids.set(entry.path, before !== undefined && before.id === entry.documentId && before.saved !== undefined ? { id: entry.documentId, saved: before.saved } : { id: entry.documentId });
    (kind === 'overwrite' ? result.overwritten : result.created).push(entry.path);
    taken += 1;
    // An id the `ids` ref already holds needs no progress push: running again after a finished run moves no ref.
    if (before?.id !== entry.documentId) unpushed += 1;
    if (unpushed >= batch && !(await pushProgress())) return { plan, result: { ...result, code: 'state-moved' } };
  }
  if (result.stopped !== undefined) {
    if (unpushed > 0 && !(await pushProgress())) return { plan, result: { ...result, code: 'state-moved' } };
    result.code = 'stopped';
    return { plan, result };
  }

  const spool = new ContentSpool();
  let recorded: Awaited<ReturnType<typeof record>>;
  try { recorded = await record(); } finally { spool.close(); }
  if (recorded === 'staged') return { plan, result };
  if (recorded === 'sync-branch-changed') {
    result.code = 'sync-branch-changed';
    return { plan, result };
  }
  if (recorded === null) {
    result.code = 'state-moved';
    return { plan, result };
  }
  result.record = recorded;
  result.removed = [...plan.remove];

  try {
    if (recorded.needsPullRequest) {
      const { pullRequest, opened, updated } = await ensurePullRequest(options.github, {
        head: options.config.syncBranch,
        base: options.config.trackedBranch,
        title: PULL_REQUEST_TITLE,
        body: pullRequestBody(plan, result),
      });
      result.pullRequest = { ...pullRequest, opened, updated };
    } else if (recorded.closesPullRequest) {
      // The tracked branch already equals Linear: an earlier record's open pull request has nothing left to carry.
      const open = await findOpenPullRequest(options.github, options.config.syncBranch, options.config.trackedBranch);
      if (open !== null) {
        await closePullRequest(options.github, open.number);
        result.closedPullRequest = open.number;
      }
    }
  } catch (error) {
    // GitHub refused, timed out or could not be reached. The state is recorded;
    // running again with the same inputs changes no ref and finishes the pull request step.
    result.code = 'pull-request-failed';
    if (error instanceof PullRequestError && error.status !== undefined) result.pullRequestStatus = error.status;
    return { plan, result };
  }
  result.complete = true;
  return { plan, result };

  /**
   * Builds the record and pushes it with the final ids, the uploads and,
   * when the record changes the tracked branch, the sync branch. Null when a
   * ref moved.
   */
  async function record(): Promise<ReverseRecord | null | 'sync-branch-changed' | 'staged'> {
    // Each document's body once its embedded files are downloaded, the files, and their upload URLs by content hash.
    const bodies = new Map<string, { body: string; files: Map<string, FileContent>; uploads: UploadMap }>();
    const trackedBodies = new Map<string, string>();
    // Each document's text as Linear holds it, with the marker escapes it dropped put back.
    const readableContents = new Map<string, string>();
    // A link to another synchronized document's URL becomes a relative link to its file, as the capture does:
    // only to a file the record holds, so the links follow every file left out on the way.
    let linkBase: string | undefined;
    const documentOf = new Map([...plan.overwrite, ...plan.create].map((entry) => [entry.path, entry.documentId]));
    let linkMemo: { entries: readonly ReverseEntry[]; kept: number; map: LinkMap } | undefined;
    const linkMap = (base: string): LinkMap => {
      if (linkMemo?.entries !== entries || linkMemo.kept !== keptTracked.size) {
        const ids = new Map([...entries.map((entry): [string, string] => [entry.path, entry.documentId]), ...[...keptTracked].map((path): [string, string] => [path, documentOf.get(path) as string])]);
        linkMemo = { entries, kept: keptTracked.size, map: { base, ids } };
      }
      return linkMemo.map;
    };
    /** The document's body with its links; `ids` (path to document id) names the files a link may point to, the record's own by default. */
    const restored = (entry: ReverseEntry, ids?: ReadonlyMap<string, string>): string => {
      const { body } = bodies.get(entry.path) as { body: string };
      if (linkBase === undefined) return body;
      const map = ids === undefined ? linkMap(linkBase) : { base: linkBase, ids };
      // The tracked file's own spelling of each link comes back as it was.
      const seen: LinkSpellings = new Map();
      const tracked = trackedBodies.get(entry.path);
      if (tracked !== undefined) linksToLinear(tracked, entry.path, map, seen);
      return linksFromLinear(body, entry.path, map, seen);
    };
    /** The document's body under the tracked file's front matter, before `fix`. */
    const joinedOf = (entry: ReverseEntry, ids?: ReadonlyMap<string, string>): string => {
      const body = restored(entry, ids);
      const tracked = input.texts.get(entry.path);
      if (tracked === undefined) return body;
      return joinFile(splitFile(tracked).head, body);
    };
    // The file is written in the form the `linear-format` hook leaves as it is; a text is fixed once.
    const fixedTexts = new Map<string, string>();
    const textOf = (entry: ReverseEntry, ids?: ReadonlyMap<string, string>): string => {
      const joined = joinedOf(entry, ids);
      const key = `${entry.path}\0${joined}`;
      let text = fixedTexts.get(key);
      if (text === undefined) {
        text = fixLinearText(joined, readableContents.get(entry.path) ?? contentOf(entry), linkedFileCheck(entry.path, (file) => input.mapping.files.has(file)), trackedBodies.get(entry.path));
        fixedTexts.set(key, text);
      }
      return text;
    };
    const leaveOut = (paths: Iterable<string>, rule: RecordLeftOutRule) => {
      const out = new Set(paths);
      if (out.size === 0) return;
      for (const path of out) {
        result.leftOutAtRecord.push({ path, rule });
        ids.delete(path);
      }
      entries = entries.filter((entry) => !out.has(entry.path));
      result.created = result.created.filter((path) => !out.has(path));
      result.overwritten = result.overwritten.filter((path) => !out.has(path));
      result.skippedCompleted = result.skippedCompleted.filter((path) => !out.has(path));
    };

    let entries = [...plan.overwrite, ...plan.create];
    const uploads = await readUploads(git, expected.uploads, context.pushedKey);
    const download = createAssetCapture(git, options.config, fetched.tracked, options.fetch ?? ((url, init) => context.linear.transport.fetchUpload(String(url), init)), context.linear.transport.reads, spool, undefined, uploadAccessProbe(context.linear));
    const failed: string[] = [];
    const budget: string[] = [];
    const repairBudget: string[] = [];
    const imageBlocked: string[] = [];
    const complexity: string[] = [];
    let needsLinkBase = false;
    for (const entry of entries) {
      const content = contentOf(entry);
      const tracked = input.texts.get(entry.path);
      const trackedBody = markdownBaseline(tracked === undefined ? undefined : splitFile(tracked).body);
      if (trackedBody !== undefined) trackedBodies.set(entry.path, trackedBody);
      // Read before the download, so a failure to read the history ends the run instead of reading as one of the download.
      const takenInTargets = provenance.unknown.has(entry.path) ? await takenInLinks(entry.path) : new Set<string>();
      try {
        // Keep parsing and link discovery inside this document's boundary.
        checkImageRepairSize(content);
        // Links and files are found in the text as Linear holds it, with the marker escapes it dropped put back:
        // `4)     [a](b)` would otherwise read as a list item holding code, which hides the link.
        const readable = linearMarkersAsText(content, trackedBody);
        readableContents.set(entry.path, readable);
        if (linksLinearDocuments(readable)) needsLinkBase = true;
        // A file the tracked text links keeps its path; other uploads are downloaded next to the document.
        // An upload is never bound to a file a Linear member linked, as in the capture; with the document's
        // provenance lost, any file a plain link of its Linear text names may be one, and so may one the tracked
        // text took in from Linear: an upload with that file's bytes is downloaded instead.
        const plain = new Set(provenance.plainFiles.get(entry.path));
        if (provenance.unknown.has(entry.path)) {
          for (const target of pathLinks(entry.path, readable)) plain.add(target);
          for (const target of takenInTargets) plain.add(target);
        }
        const captured = await download(entry.path, restoreBody(transforms, entry.path, readable, readable, input.mapping.files), uploads, trackedBody, entry.path, plain);
        // Initial import records only observations and writes nothing to Linear.
        // Defer a repair to the next ordinary capture, whose PR also records its provenance.
        if (captured.observedBody !== undefined) { imageBlocked.push(entry.path); continue; }
        bodies.set(entry.path, captured);
      } catch (error) {
        // A stop, or Linear refusing the run's own access (a 401 or 403 on an upload with a failing probe), ends the run, as in the capture.
        if (error instanceof LinearError || error instanceof GitLfsMissingError) throw error;
        // An image that cannot be recorded here (a pending repair or a blocked upload): the
        // document's text does not enter git. This sync writes nothing to Linear, so the first sync
        // after the merge reads the document again and repairs or marks it there.
        if (error instanceof MarkdownLimitError) complexity.push(entry.path);
        else if (error instanceof AttachmentBudgetError) budget.push(entry.path);
        else if (error instanceof ImageRepairBudgetError) repairBudget.push(entry.path);
        else if (error instanceof ImageBlockedError) imageBlocked.push(entry.path);
        // Not downloaded this run (a network error, a rate limit, a server error, a file it could not place): the file keeps the tracked branch's version.
        else failed.push(entry.path);
      }
    }
    if (needsLinkBase) linkBase = documentUrlBase(await workspaceUrlKey(context.linear));
    const created = new Set(plan.create.map((entry) => entry.path));
    // A new file is left out; an existing one keeps the tracked text and its
    // document's id, so the document stays its document and is not adopted and overwritten later.
    const keptTracked = new Set<string>();
    const keepTracked = (paths: readonly string[], rule: RecordLeftOutRule) => {
      // Nothing left out keeps `entries` as it is, and with it the link map built for them.
      if (paths.length === 0) return;
      const kept = new Set(paths.filter((path) => !created.has(path)));
      for (const path of kept) {
        result.leftOutAtRecord.push({ path, rule });
        keptTracked.add(path);
      }
      entries = entries.filter((entry) => !kept.has(entry.path));
      result.overwritten = result.overwritten.filter((path) => !kept.has(path));
      leaveOut(paths.filter((path) => created.has(path)), rule);
    };
    keepTracked(budget, 'attachment-budget');
    keepTracked(repairBudget, 'image-repair-budget');
    keepTracked(failed, 'download-failed');
    keepTracked(imageBlocked, 'image-blocked');
    keepTracked(complexity, 'markdown-complexity');
    // The repository's security hooks see Linear's text and every downloaded file before any byte is pushed, as in the capture.
    // The text each document last passed the hooks with: a document is checked again only when its bytes change.
    const passed = new Map<string, string>();
    /**
     * Leaves out what may not be recorded, until a pass leaves out nothing.
     * A new document left out changes the links of the documents that point
     * to it (a relative link turns back into its Linear URL), so the rest are
     * checked again with their new text: the hooks' verdict is on the bytes
     * the record holds.
     */
    const screen = async () => {
      for (;;) {
        const before = entries.length;
        // The document's text must stay the file's body: text that reads as front
        // matter would become the file's metadata (or a folder's annotation).
        const tooComplex: string[] = [];
        const frontMatter: string[] = [];
        const addedTargets: string[] = [];
        for (const entry of entries) {
          try {
            if (splitFile(joinedOf(entry)).body !== restored(entry)) frontMatter.push(entry.path);
            // The asset checks read the restored body: the file may link or embed no file they did not see there.
            else checkFileTargets(entry.path, restored(entry), splitFile(textOf(entry)).body);
          } catch (error) {
            if (error instanceof FileTargetsAddedError) addedTargets.push(entry.path);
            else if (error instanceof MarkdownLimitError) tooComplex.push(entry.path);
            else throw error;
          }
        }
        keepTracked(tooComplex, 'markdown-complexity');
        keepTracked(frontMatter, 'front-matter-boundary');
        keepTracked(addedTargets, 'image-blocked');
        // A new document left out changes the links of the rest, and with them their texts: those are read again
        // above, where a text past the Markdown limits leaves its document out, before the hooks read any.
        if (entries.length !== before) continue;
        if (gate.configured) {
          const blocked: string[] = [];
          const unchecked: string[] = [];
          for (const entry of entries) {
            const { files, uploads: added } = bodies.get(entry.path) as { files: Map<string, FileContent>; uploads: UploadMap };
            const text = textOf(entry);
            if (passed.get(entry.path) === text) continue;
            const newUploads = [...added].some(([hash, url]) => uploads.get(hash) !== url);
            if (files.size === 0 && !newUploads && text === input.texts.get(entry.path)) continue;
            // Upload URLs also enter the cache ref. Scan Linear's text before
            // localization too, so it cannot hide a secret in a URL or its query.
            // That text does not depend on the links: a document checked again passed it already.
            const tracked = input.texts.get(entry.path);
            const content = contentOf(entry);
            const original = withNewUploadUrls(tracked === undefined ? content : joinFile(splitFile(tracked).head, content), added, uploads);
            let findings: SecurityFinding[] | null = [];
            if (original !== text && !passed.has(entry.path)) findings = await gate.check(new Map<string, FileContent>([[entry.path, original], ...files]));
            if (findings?.length === 0) findings = await gate.check(new Map<string, FileContent>([[entry.path, text], ...files]));
            // No answer: the hooks have not seen this text (the hooks step did not run, or the tracked branch moved).
            if (findings === null) unchecked.push(entry.path);
            else if (findings.length > 0) blocked.push(entry.path);
            else passed.set(entry.path, text);
          }
          keepTracked(blocked, 'security-hook');
          keepTracked(unchecked, 'security-unchecked');
        }
        if (entries.length === before) return;
      }
    };
    let lfsObjects: string[] = [];
    // What `.gitattributes` makes of each changed path, by the content it was given: a later build
    // reuses it only for the same bytes (a link can change when a document is left out).
    const stored = new Map<string, { input: FileContent | null; output: FileContent | null }>();
    const same = (a: FileContent | null, b: FileContent | null) =>
      a === null || b === null ? a === b : contentBytes(a).equals(contentBytes(b));
    let commit: Oid;
    /** The plain-link targets of each file the record holds, by path, as the last build recorded them. */
    let recordedPlain = new Map<string, string[]>();
    try {
      await screen();
      // The stage step stops here: the reads it kept end, and the rest of the run reads Linear itself.
      context.linear.transport.reads?.end();
      if (options.stageOnly === true) {
        // The staging gate passed every document. The apply step leaves some
        // new ones out (a hook's finding, the mapping), and the documents that
        // link to them are written with those targets' Linear URLs: stage
        // those texts too, or they would wait for an answer on every run.
        if (gate.configured && linkBase !== undefined) {
          const candidates = new Map(
            entries.map((entry) => [entry.path, { entry, path: entry.path, files: new Map<string, FileContent>([...(bodies.get(entry.path) as { files: Map<string, FileContent> }).files, [entry.path, textOf(entry)]]) }]),
          );
          const linkIds = linkMap(linkBase).ids;
          // Only a new document left out loses its file; an existing one keeps the tracked text and its links.
          const reset = (paths: ReadonlySet<string>, ids: Map<string, string>) => {
            for (const path of paths) if (created.has(path)) ids.delete(path);
          };
          for (const set of linkVariants(candidates, (candidate, ids) => textOf(candidate.entry, ids), reset, linkIds)) await gate.check(set);
        }
        return 'staged';
      }
      commit = await build(entries);
      // The new tree must map every file back to its document's title and place.
      // Each pass leaves out more: the misplaced new files (and new README files,
      // which can name a folder's team or project), then every new file. Without
      // new files the tree maps as the tracked one does, since text that reads as
      // front matter is already out; a mismatch then is a defect, not data.
      for (let attempt = 0; ; attempt += 1) {
        const misplaced = mismatches(await loadMapping(git, commit), entries);
        if (misplaced.length === 0) break;
        const newPaths = entries.filter((entry) => created.has(entry.path)).map((entry) => entry.path);
        if (attempt === 0) {
          const moved = misplaced.some((path) => !created.has(path));
          const newReadmes = moved ? newPaths.filter((path) => /(^|\/)README\.md$/.test(path)) : [];
          leaveOut([...misplaced.filter((path) => created.has(path)), ...newReadmes], 'title-not-a-path');
        } else if (attempt === 1 && newPaths.length > 0) {
          leaveOut(newPaths, 'title-not-a-path');
        } else {
          throw new Error(message('initial-sync.misplaced', { count: misplaced.length }));
        }
        // The documents left out change the links of the rest: they are checked again.
        await screen();
        commit = await build(entries);
      }
    } finally {
      await gate.close?.();
    }

    async function build(list: readonly ReverseEntry[]): Promise<Oid> {
      // The record carries the plain links' provenance, as the capture's and the initial sync from git's do.
      recordedPlain = new Map();
      const held = [
        ...list.map((entry) => ({ path: entry.path, id: entry.documentId, kept: false })),
        ...[...keptTracked].map((path) => ({ path, id: documentOf.get(path) as string, kept: true })),
      ];
      for (const { path, kept } of held) {
        const plain = new Set(provenance.plainFiles.get(path));
        // A document whose provenance is lost may hold a Linear member's link the state no longer names: a link
        // Linear's text holds as a repository path. A file that keeps its tracked text records only those the
        // tracked text holds too, so nothing of a text the run did not admit reaches the record, and those its
        // tracked text took in from Linear.
        if (provenance.unknown.has(path)) {
          // Read apart from Linear's text, which may be the one past the Markdown limits.
          if (kept) for (const target of await takenInLinks(path)) plain.add(target);
          try {
            const linear = pathLinks(path, readableContents.get(path) ?? '');
            const tracked = kept ? new Set(pathLinks(path, splitFile(input.texts.get(path) ?? '').body)) : undefined;
            for (const target of linear) if (tracked === undefined || tracked.has(target)) plain.add(target);
          } catch (error) {
            // A text past the Markdown limits: no write parses it to upload a link either.
            if (!(error instanceof MarkdownLimitError)) throw error;
          }
        }
        if (plain.size > 0) recordedPlain.set(path, [...plain].sort(compare));
      }
      const plainTrailers = held
        .flatMap(({ path, id }) => (recordedPlain.get(path) ?? []).map((target) => `Plain-link: ${encodeURIComponent(id)} ${encodeURIComponent(target)}`))
        .sort(compare);
      const recordMessage = REVERSE_RECORD_MESSAGE + (plainTrailers.length === 0 ? '' : `\n\n${plainTrailers.join('\n')}`);
      const changes = new Map<string, FileContent | null>();
      for (const entry of list) {
        for (const [path, bytes] of (bodies.get(entry.path) as { files: Map<string, FileContent> }).files) changes.set(path, bytes);
        changes.set(entry.path, textOf(entry));
      }
      for (const path of plan.remove) changes.set(path, null);
      // `.gitattributes` decides what is stored in LFS, as for a person's commit.
      const fresh = new Map([...changes].filter(([path, content]) => !same(stored.get(path)?.input ?? null, content) || !stored.has(path)));
      if (fresh.size > 0) for (const [path, output] of (await prepareLfs(git, fetched.tracked, fresh)).changes) stored.set(path, { input: fresh.get(path) as FileContent | null, output });
      const prepared = new Map([...changes.keys()].map((path) => [path, (stored.get(path) as { output: FileContent | null }).output]));
      lfsObjects = [
        ...new Set(
          [...changes.keys()]
            .map((path) => stored.get(path) as { input: FileContent | null; output: FileContent | null })
            .filter(({ input, output }) => output !== null && output !== input)
            .map(({ output }) => parseLfsPointer(contentBytes(output as FileContent))?.oid)
            .filter((oid): oid is string => oid !== undefined),
        ),
      ];
      return commitTree(git, { parents: [fetched.tracked], base: fetched.tracked, changes: prepared, message: recordMessage, identity, skipIfUnchanged: false, sign: signObservation(context.pushedKey) });
    }

    const trees = (await git.text(['show', '-s', '--format=%T', commit, fetched.tracked])).split('\n');
    const changesTracked = trees[0] !== trees[1];
    // Rerunning reuses an equal record (tree, parent and message), so nothing moves.
    for (const previousRecord of [expected.linear, fetched.sync]) {
      if (previousRecord !== null && (await sameRecord(previousRecord, commit))) {
        commit = previousRecord;
        break;
      }
    }
    // The sync branch moves to a record that changes the tracked branch; its open pull
    // request then shows the new record. A record that changes nothing leaves the branch,
    // and an earlier record's pull request still open is closed (it has nothing to carry).
    const syncOpen = fetched.sync !== null && fetched.sync !== commit && !(await isAncestor(git, fetched.sync, fetched.tracked));
    if (syncOpen && !(await isOwnRecord(fetched.sync as Oid))) return 'sync-branch-changed';
    const moveSync = fetched.sync !== commit && changesTracked;
    if (moveSync) await checkPushScope(git, fetched.tracked, commit, context.mapping.zones);

    const synced = new Set([...entries.map((entry) => entry.path), ...keptTracked]);
    const finalIds: IdMap = new Map([...ids].filter(([path]) => synced.has(path)));
    const blobs = await observedBlobs(git, commit, entries.map(({path}) => path));
    for (const {path, documentId} of entries) {
      const document = documents.get(documentId)!;
      finalIds.set(path, {...finalIds.get(path)!, ...observedFields(context.pushedKey, path, blobs.get(path), document)});
    }
    for (const [path, entry] of finalIds) {
      const plainFiles = recordedPlain.get(path);
      if (plainFiles !== undefined) finalIds.set(path, { ...entry, plainFiles });
    }
    // A new document left out has no id: the capture reads every such document on every run, whatever the cursor.
    const through = captureCursor([...keptTracked].map((path) => documentOf.get(path) as string));
    // The READMEs kept without a document are named, so the sync does not take them for new documents.
    const kept = plan.kept.map((entry) => entry.path);
    const trailers = [...(through === null ? [] : [captureCursorTrailer(through)]), ...kept.map(keptAnnotationTrailer)];
    // A cursor or a kept set that changed is recorded even when the ids did not (a rerun that now keeps a tracked file).
    const previousKept = await readKeptAnnotations(git, expected.ids);
    const markersMoved =
      (through !== null && through !== (await readCaptureCursor(git, expected.ids, commit, context.pushedKey))) || previousKept.size !== kept.length || kept.some((path) => !previousKept.has(path));
    // The pages of folders without a text are recorded as the folders' pages, as the other direction records them.
    const folders = await readFolders(git, expected.ids);
    // A page recorded with only its heading that has a text now is its README's document: its folder entry goes.
    const filed = new Set([...finalIds.values()].map((entry) => entry.id));
    for (const [folder, entry] of folders) if (filed.has(entry.id)) folders.delete(folder);
    for (const page of plan.pages) if (![...folders.values()].some((entry) => entry.id === page.documentId)) folders.set(page.folder, { id: page.documentId });
    const idsCommit = await commitIds(git, expected.ids, finalIds, identity, {
      folders,
      message: trailers.length === 0 ? FINAL_IDS_MESSAGE : `${FINAL_IDS_MESSAGE}\n\n${trailers.join('\n')}`,
      ...(through === null ? {} : { sign: signIdsTrailers(context.pushedKey, commit) }),
      always: markersMoved || (await readInitialSyncProgress(git, expected.ids)) !== null,
      // The sync branch moves to the record with this commit: the ids name it as the sync's own push.
      ...(moveSync ? { syncPushed: context.pushedKey.record(branchRef(options.config.syncBranch), commit) } : {}),
    });
    // The cache records each downloaded file, so the sync never uploads it again.
    const finalUploads: UploadMap = new Map(uploads);
    for (const entry of entries) for (const [hash, url] of (bodies.get(entry.path) as { uploads: UploadMap }).uploads) finalUploads.set(hash, url);
    const uploadsCommit = await commitUploads(git, expected.uploads, finalUploads, identity, context.pushedKey);
    // The objects reach the remote's LFS store before any ref points at their pointers.
    await lfsPush(git, lfsRemote(options.config), lfsObjects);
    const updates: RefUpdate[] = [
      { ref: stateRef(options.config, 'ids'), expected: expected.ids, next: idsCommit },
      { ref: stateRef(options.config, 'uploads'), expected: expected.uploads, next: uploadsCommit },
      // Initial sync replaces `linear`: its new record does not descend from an earlier one.
      { ref: stateRef(options.config, 'linear'), expected: expected.linear, next: commit, replace: true },
    ];
    if (moveSync) updates.push({ ref: branchRef(options.config.syncBranch), expected: fetched.sync, next: commit, replace: true });
    const pushed = await pushAtomic(git, options.config, updates);
    if (!pushed.ok) return null;
    const parents = (await showCommit(git, '%P', commit)).split(' ').filter(Boolean);
    return {
      linear: commit,
      moved: pushed.updated.length > 0,
      parents,
      hasTrackedParent: parents.length === 1 && parents[0] === fetched.tracked,
      changesTracked,
      needsPullRequest: changesTracked,
      closesPullRequest: !changesTracked && syncOpen,
    };
  }

  /**
   * Where the first capture after this record starts reading Linear again.
   * The record holds every listed document at least as it was listed (its
   * text was read after the whole listing), so the capture needs only what
   * changed since: the latest update time listed, as the capture itself sets
   * it. A document whose file kept the tracked branch's text (a download that
   * failed, a hook's finding) is not in the record: the cursor stays at its
   * listed update time, the earliest of them, so the capture reads it again.
   * Null when nothing was listed.
   */
  function captureCursor(pendingIds: readonly string[]): string | null {
    const listed = new Map(input.places.flatMap(({ documents: placed }) => placed.map((document): [string, string] => [document.id, cursorTime(document)])));
    if (pendingIds.length > 0) return pendingIds.map((id) => listed.get(id) as string).reduce((a, b) => (b < a ? b : a));
    return [...listed.values()].reduce<string | null>((a, b) => (a === null || b > a ? b : a), null);
  }

  /** Whether two commits have the same tree, parents and message (its signature included), so the newer one adds nothing. */
  async function sameRecord(a: Oid, b: Oid): Promise<boolean> {
    const describe = (oid: Oid) => showCommit(git, '%T %P%n%B', oid);
    return (await describe(a)) === (await describe(b));
  }

  /**
   * A record an initial sync from Linear made: its subject, one parent, and
   * the sync's identity, this run's or the neutral one, since the run that
   * made it may have had no App slug, or come from a release before it.
   */
  async function isOwnRecord(oid: Oid): Promise<boolean> {
    const [subject, email, parents] = (await showCommit(git, '%s%n%ae%n%P', oid)).split('\n');
    return subject === REVERSE_RECORD_MESSAGE && (email === identity.email || email === NEUTRAL_IDENTITY.email) && (parents ?? '').split(' ').filter(Boolean).length === 1;
  }
}

/** Paths whose file the mapping of the new tree does not give the entry's title and place. */
function mismatches(mapping: RepositoryMapping, entries: readonly ReverseEntry[]): string[] {
  const mapped = new Map<string, MappedDocument>(mapping.documents.map((document) => [document.path, document]));
  return entries
    .filter((entry) => {
      const file = mapped.get(entry.path);
      return file === undefined || placeKey(file.place) !== placeKey(entry.place) || file.title.normalize('NFC') !== entry.fileTitle.normalize('NFC');
    })
    .map((entry) => entry.path)
    .sort(compare);
}

/** The pull request's text: counts and paths, never content. */
export function pullRequestBody(plan: ReversePlan, result: ReverseResult): string {
  const out = new Set(result.leftOutAtRecord.map((entry) => entry.path));
  const overwritten = plan.overwrite.filter((entry) => !out.has(entry.path)).length;
  const created = plan.create.filter((entry) => !out.has(entry.path)).length;
  const lines = [
    'This pull request makes the synchronized folders equal to Linear, as an initial sync from Linear asked.',
    '',
    `- ${count(overwritten, 'file')} take Linear's text (front matter kept);`,
    `- ${count(created, 'file')} are new, one per document only in Linear;`,
    `- ${count(plan.remove.length, 'file')} are removed: they have no document in Linear.`,
    '',
    'Review it and merge it with a merge commit. The sync does not merge it, because it removes files, and it does not run until this pull request is merged. Removed files stay in the history.',
  ];
  if (plan.remove.length > 0) {
    lines.push('', '### Removed files', '');
    for (const path of plan.remove.slice(0, 100)) lines.push(`- ${codePath(path)}`);
    if (plan.remove.length > 100) lines.push(`- and ${plan.remove.length - 100} more`);
  }
  return `${lines.join('\n')}\n`;
}

function entryOf(entry: { path: string; title: string; place: Place; documentId: string }): ReverseEntry {
  return { path: entry.path, title: entry.title, place: entry.place, documentId: entry.documentId, fileTitle: entry.title };
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
