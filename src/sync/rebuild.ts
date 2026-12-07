// A lost `ids` ref, rebuilt by matching titles to paths: each synchronized
// file of the `linear` record gets the document whose title is that file's
// title under its folder's page in the file's place, pages before
// the pages below them. A document still at the top level with its 1.0.x
// title path matches by that path. A page that matches a folder without a
// text goes back into `folders.json`. Live documents come first, the oldest of them
// as in initial sync; a trashed or archived document is matched only when
// no live one has the title, so capture records its removal instead of the
// write step creating it again. A file the sync leaves out now (lint
// findings, a title Linear refuses) keeps the document it had, as an ongoing
// run keeps it untouched: it is matched by the title and place of its last
// synchronized version since the latest initial sync. One left out ever since
// was never mapped, and stays git-only. A file capture named (an encoded
// title, a collision suffix) is matched by the path capture gives that
// document, as the write step checks it. A file with no such document stays
// unmapped; a document with no file is captured as new.
// What the map alone held is lost: renames made in Linear since the last
// run (the document comes back under its new title as a new file), the ids
// reserved for documents not created yet, and a marked document's own icon
// and color.

import { lintRecorded } from '../format/index.ts';
import { type DocumentPlace, type LinearClient, type LinearFacts, lengthRefusal } from '../linear/index.ts';
import { type MappedDocument, type Nesting, type Place, childFolder, folderTitle } from '../mapping/index.ts';
import { type PlaceCheck } from './tracked-places.ts';
import { INITIAL_RECORD_SUBJECTS } from '../initial-sync/index.ts';
import { placeId } from '../initial-sync/plan.ts';
import { type ResolvedTargets } from '../setup/index.ts';
import { resolveTargets } from '../setup/linear.ts';
import { type FolderIds, type Git, type IdMap, type Oid, isAncestor } from '../state/index.ts';
import { type Side, lastSynchronized } from './merge.ts';
import { documentPath, fileTitle } from './paths.ts';
import { suffixedFolder } from './placement.ts';

export interface RebuildInput {
  git: Git;
  /** The `linear` record the documents are read from. */
  record: Oid;
  linear: LinearClient;
  facts: LinearFacts;
  targets: ResolvedTargets;
  /** Whether a file's document may be read from a place the record gives it. */
  allowedPlace: PlaceCheck;
  /** The synchronized files of the `linear` record, with their text. */
  documents: ReadonlyArray<MappedDocument & { text: string }>;
  /** The regular files of the `linear` record's tree, which images must name (`RepositoryMapping.files`). */
  files: ReadonlySet<string>;
  /** The record's Markdown files that are not documents: a title another file has, or outside annotated folders. */
  unmapped: readonly string[];
}

export interface RebuiltIds {
  ids: IdMap;
  /** The pages of folders without a text, by repository folder. */
  folders: FolderIds;
}

/** A folder name with capture's collision suffix: `~` and 12 hex characters of a hash of its page's id. */
const SUFFIXED = /~[0-9a-f]{12}$/;

export async function rebuildIds({ git, record, linear, facts, targets, allowedPlace, documents, files: treeFiles, unmapped }: RebuildInput): Promise<RebuiltIds> {
  const placeKeyOf = (place: DocumentPlace) => ('projectId' in place ? `project:${place.projectId}` : `team:${place.teamId}`);
  /** A title under a parent folder (`null` at the top level) in a place. */
  const keyOf = (place: DocumentPlace, parent: string | null, title: string) => `${placeKeyOf(place)}\0${parent ?? ''}\0${title.normalize('NFC')}`;
  /** A 1.0.x title path at the top level of a place. */
  const legacyKeyOf = (place: DocumentPlace, title: string) => `${placeKeyOf(place)}\0${title.normalize('NFC')}`;
  const files = new Map<string, string>();
  const legacyFiles = new Map<string, string>();
  /** Folders without a text, by their own place, parent folder and title. */
  const folderSlots = new Map<string, string>();
  /** Folders whose page is a text file's document, by that file. */
  const textFolders = new Map<string, string>();
  /** Folders named `<title>~<hash of the page's id>`, by their own name, with their text file if they have one. */
  const suffixedSlots = new Map<string, { folder: string; text?: string }>();
  const places = new Map<string, DocumentPlace>();
  /** Files by place, for the paths capture gives: the zone folder, the parent folder, and the path. */
  const byPlace = new Map<string, Array<{ zone: string; parent: string | null; path: string }>>();
  const added: Array<{ path: string; title: string; nesting: Nesting; place: DocumentPlace }> = [];
  // A synchronized file comes first: a left-out file's last title does not take its document.
  const add = (path: string, title: string, nesting: Nesting, place: DocumentPlace) => {
    if (files.has(keyOf(place, nesting.parent, nesting.title))) return;
    places.set(placeKeyOf(place), place);
    files.set(keyOf(place, nesting.parent, nesting.title), path);
    if (!legacyFiles.has(legacyKeyOf(place, title))) legacyFiles.set(legacyKeyOf(place, title), path);
    const zone = path.slice(0, -(title.length + '.md'.length)).replace(/\/$/, '');
    const inPlace = byPlace.get(placeKeyOf(place));
    if (inPlace === undefined) byPlace.set(placeKeyOf(place), [{ zone, parent: nesting.parent, path }]);
    else inPlace.push({ zone, parent: nesting.parent, path });
    added.push({ path, title, nesting, place });
  };
  // A file left out now gets the document of its last synchronized version, with the title and place Linear was given
  // then. Several such files walk the same commits of the chain: each commit is read once.
  let initial: Promise<Oid | undefined> | undefined;
  const sides = new Map<Oid, Promise<Side>>();
  const leftOut: string[] = [...unmapped];
  for (const document of documents) {
    if (lintRecorded(document.path, document.text, treeFiles).length > 0 || lengthRefusal({ title: document.title }, facts) !== undefined) {
      leftOut.push(document.path);
      continue;
    }
    if (!await allowedPlace(document.path, document.place)) continue;
    let place: DocumentPlace;
    try {
      place = placeId(targets, document.place);
    } catch {
      continue;
    }
    add(document.path, document.title, document.nesting, place);
  }
  for (const path of leftOut) {
    initial ??= latestInitialRecord(git, record);
    const oldest = await lifetimeStart(git, record, path, await initial);
    const last = oldest === undefined ? null : await lastSynchronized(git, record, path, facts, sides, oldest);
    if (last === null || !await allowedPlace(path, last.file.place)) continue;
    const place = await lastPlace(linear, targets, last.file.place);
    if (place !== undefined) add(path, last.file.title, last.file.nesting, place);
  }
  const allPaths = new Set(documents.map((document) => document.path));
  // The folders the files lie in, each with its own parent folder and title in its place: a folder's text file has
  // that same place, so its page is the text's document; any other folder's page goes to `folders.json`.
  for (const { path, title, nesting, place } of added) {
    const zone = path.slice(0, -(title.length + '.md'.length)).replace(/\/$/, '');
    for (let folder = nesting.parent; folder !== null;) {
      const slash = folder.lastIndexOf('/');
      const above = slash < 0 || folder.slice(0, slash) === zone || folder.slice(0, slash).length < zone.length ? null : folder.slice(0, slash);
      const name = folder.slice(slash + 1);
      // A folder name is the title it is written for (`%2Ddraft` for `-draft`).
      const key = keyOf(place, above, folderTitle(name));
      const text = files.get(key);
      if (text !== undefined) textFolders.set(text, folder);
      else if (!folderSlots.has(key)) folderSlots.set(key, folder);
      // A folder capture named for a page whose title another page took first: matched by the page's id below.
      if (SUFFIXED.test(name)) suffixedSlots.set(keyOf(place, above, name), { folder, ...(text === undefined ? {} : { text }) });
      folder = above;
    }
  }

  const ids: IdMap = new Map();
  const folders: FolderIds = new Map();
  const listed = await linear.listDocumentsInPlaces([...places.values()], { includeArchived: true });
  const gone = (document: (typeof listed)[number]) => document.trashed || document.archivedAt !== null;
  // Parents before their pages: a page's parent folder is known once its parent is matched.
  const byId = new Map(listed.map((document) => [document.id, document]));
  const depth = (document: (typeof listed)[number]): number => {
    let level = 0;
    for (let at = document; at.parentId !== null && level <= listed.length; level += 1) {
      const parent = byId.get(at.parentId);
      if (parent === undefined) return listed.length + 1;
      at = parent;
    }
    return level;
  };
  const order = listed.sort((a, b) => depth(a) - depth(b) || Number(gone(a)) - Number(gone(b)) || compare(a.createdAt, b.createdAt) || compare(a.id, b.id));
  /** The folder each matched page stands for, by document id. */
  const pageFolders = new Map<string, string>();
  const unmatched: Array<{ document: (typeof listed)[number]; place: DocumentPlace; parent: string | null }> = [];
  const mapFile = (path: string, id: string) => {
    ids.set(path, { id });
    const folder = textFolders.get(path);
    if (folder !== undefined) pageFolders.set(id, folder);
  };
  for (const document of order) {
    if (document.projectId === null && document.teamId === null) continue;
    const place: DocumentPlace = document.projectId !== null ? { projectId: document.projectId } : { teamId: document.teamId as string };
    const parent = document.parentId === null ? null : pageFolders.get(document.parentId);
    if (parent === undefined) continue;
    const key = keyOf(place, parent, fileTitle(document.title));
    const suffixed = suffixedSlots.get(keyOf(place, parent, suffixedFolder(childFolder(null, document.title), document.id)));
    // The folder suffixed with this page's own id is its, before a plain one another page of its title may hold.
    const path = suffixed !== undefined ? suffixed.text : files.get(key) ?? (parent === null ? legacyFiles.get(legacyKeyOf(place, fileTitle(document.title))) : undefined);
    const folder = suffixed !== undefined ? suffixed.folder : folderSlots.get(key);
    if (path !== undefined && !ids.has(path)) mapFile(path, document.id);
    else if (folder !== undefined && !folders.has(folder)) {
      // A page in trash or archived is no folder's page any more, but its pages still name its folder: their files
      // get their ids, so the next capture takes their removal in.
      if (!gone(document)) folders.set(folder, { id: document.id });
      pageFolders.set(document.id, folder);
    } else unmatched.push({ document, place, parent });
  }
  // Only what plain titles left over: a document and a file under its parent whose path is the one capture gives it.
  const leftFiles = new Map([...byPlace].map(([place, list]) => [place, list.filter(({ path }) => !ids.has(path))]));
  const taken = new Set([...ids.values(), ...folders.values()].map((entry) => entry.id));
  for (const { document, place, parent } of unmatched) {
    const candidates = leftFiles.get(placeKeyOf(place)) ?? [];
    if (taken.has(document.id) || candidates.length === 0) continue;
    const occupied = (path: string) => new Set([...allPaths].filter((other) => other !== path));
    const names = ({ zone, parent: own, path }: { zone: string; parent: string | null; path: string }) =>
      (own === parent && documentPath(own ?? zone, document.title, document.id, occupied(path), path) === path)
      || (parent === null && documentPath(zone, document.title, document.id, occupied(path), path) === path);
    const index = candidates.findIndex(names);
    if (index < 0) continue;
    mapFile((candidates[index] as { path: string }).path, document.id);
    taken.add(document.id);
    candidates.splice(index, 1);
  }
  return { ids, folders };
}

/**
 * The newest initial sync record on the `linear` chain (first parents). The
 * chain goes on into the tracked branch's history before it, where a file
 * was never synchronized.
 */
async function latestInitialRecord(git: Git, record: Oid): Promise<Oid | undefined> {
  const log = await git.text(['log', '--first-parent', '--format=%H %s', '--fixed-strings', ...[...INITIAL_RECORD_SUBJECTS].map((subject) => `--grep=${subject}`), record]);
  for (const line of log.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0 && INITIAL_RECORD_SUBJECTS.has(line.slice(space + 1))) return line.slice(0, space);
  }
  return undefined;
}

/**
 * The oldest commit on the `linear` chain where the file at `path` is the
 * one it is now: the latest initial record, or the commit that added it
 * again after that. A file removed in between had a document of its own,
 * which its removal trashed; the new file at its path never had it.
 */
async function lifetimeStart(git: Git, record: Oid, path: string, initial: Oid | undefined): Promise<Oid | undefined> {
  if (initial === undefined) return undefined;
  const added = (await git.text(['--literal-pathspecs', 'log', '--first-parent', '--diff-filter=A', '--format=%H', '-1', record, '--', path])).trim();
  return added !== '' && added !== initial && await isAncestor(git, initial, added) ? added : initial;
}

/**
 * The place a left-out file's last synchronized version had. An annotation
 * changed since names another place than the record's zones: it is looked
 * up, as capture does for that file's document.
 */
async function lastPlace(linear: LinearClient, targets: ResolvedTargets, place: Place): Promise<DocumentPlace | undefined> {
  try {
    return placeId(targets, place);
  } catch {
    const lookup = await resolveTargets(linear, [{ team: place.team, teamFolder: '', ...(place.kind === 'project' ? { project: place.project, projectFolder: '' } : {}) }]);
    return lookup.targets === undefined ? undefined : placeId(lookup.targets, place);
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
