// Where capture puts a Linear document of a nested tree. A document with pages is a folder: its text is the
// folder's `README.md` (or the sibling `dir.md` git already holds), and a text that is only the generated heading
// has no file at all. A document without pages is a file in its parent's folder, named by its title; a `/` in a title
// is a character of that one name (`%2F`).
//
// A document's folder follows Linear's parent chain, never the `updatedAt` of the documents in it: a move changes
// only the moved document's time. Recorded spellings are kept where they still name the same parent and title.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { ANNOTATION_FILE } from '../mapping/annotations.ts';
import { childFolder, folderTitle, isParentFolder } from '../mapping/nesting.ts';
import { isGitDirectoryName } from '../state/objects.ts';
import { pathKey, titleFolder } from './paths.ts';

/** A parent folder's text file; the folder is a repository path, so its depth is the zone's business. */
const folderTextPath = (folder: string): string => `${folder}/${ANNOTATION_FILE}`;

/** A live document in one of the run's places, as capture listed it. */
export interface NestedDocument {
  id: string;
  title: string;
  parentId: string | null;
  /** The repository folder of its zone: the project folder, or the team folder for a team document. */
  zone: string;
}

export interface NestingInputs {
  /** The live documents of the run's places, by id. A parent missing here (trashed, archived, elsewhere) is none. */
  documents: ReadonlyMap<string, NestedDocument>;
  /** A document's file in the ids state. */
  recordedPath: (id: string) => string | undefined;
  /** A text-less parent's folder in the folders state. */
  recordedFolder: (id: string) => string | undefined;
  /** Whether a parent's Linear text is more than its generated heading; undefined when this run did not read it. */
  hasText: (id: string) => boolean | undefined;
  /** Whether the record holds a file below this repository folder. */
  folderInRecord: (folder: string) => boolean;
  /** Whether to move recorded root folders to their leading-dash escape during capture. */
  encodeRecordedRootDash?: boolean;
  /** Whether a document's pages may go in this repository folder: not one another annotation maps. */
  allowsFolder?: (id: string, folder: string) => boolean;
}

export type NestedPlace =
  /** A file in `folder`, named by its title (see `documentPath`). */
  | { kind: 'file'; folder: string }
  /** A parent whose text is the file `path`. */
  | { kind: 'text'; folder: string; path: string }
  /** A parent whose text is only its generated heading: a folder, no file. */
  | { kind: 'folder'; folder: string };

const relative = (zone: string, path: string): string => zone === '' ? path : path.slice(zone.length + 1);
const inZone = (zone: string, path: string): boolean => zone === '' || path.startsWith(`${zone}/`);
const join = (zone: string, path: string): string => zone === '' ? path : `${zone}/${path}`;
const dirname = (path: string): string => { const folder = posix.dirname(path); return folder === '.' ? '' : folder; };
/** The repository folder of a recorded folder text: `dir` of `dir/README.md`, or of a sibling `dir.md`. */
function textFolder(zone: string, path: string, sibling: boolean): string | undefined {
  if (!inZone(zone, path)) return undefined;
  if (posix.basename(path) === ANNOTATION_FILE) {
    const folder = dirname(path);
    return folder === zone || !inZone(zone, folder) || !isParentFolder(relative(zone, folder)) ? undefined : folder;
  }
  if (!sibling || !path.endsWith('.md')) return undefined;
  const folder = path.slice(0, -'.md'.length);
  return isParentFolder(relative(zone, folder)) ? folder : undefined;
}

/**
 * Whether a recorded folder name still reads as the title: its own spelling, or the one a title gets. A spelling the
 * title encoding would change is kept only for a folder git holds files in (a tracked `.github` stays where git has
 * it, as files there do), and never one no document may sit in (`.`, `..`, the Git directory, `assets`), nor one git
 * reads as another title (`ops%2Frunbook` is the folder of `ops/runbook`, not of the title `ops%2Frunbook`).
 */
function namesTitle(folder: string, title: string, id: string, held: boolean, encodeRecordedRootDash: boolean): boolean {
  const name = posix.basename(folder);
  const atRoot = dirname(folder) === '';
  if (encodeRecordedRootDash && atRoot && name.startsWith('-')) return false;
  const encoded = titleFolder(title, atRoot);
  if (name === encoded || name === suffixed(encoded, id)) return true;
  if (name.normalize('NFC') !== title.normalize('NFC')) return false;
  if (atRoot && folderTitle(name, true) !== folderTitle(name)) return false;
  // A name git reads as another title is no spelling of this one.
  if (folderTitle(name, atRoot) !== name) return false;
  return titleFolder(name, atRoot) === name || (held && !unsafeName(name));
}
const unsafeName = (name: string): boolean => name === '.' || name === '..' || isGitDirectoryName(name) || name.toLowerCase() === 'assets';
/** The folder name a parent gets when another parent took its title's name first. */
const suffixed = (folder: string, id: string): string => `${folder}~${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
const segmentCount = (folder: string): number => folder === '' ? 0 : folder.split('/').length;

/** Places the documents of a run's places by their parent chains. */
export function nestedPlaces(inputs: NestingInputs): (id: string) => NestedPlace | undefined {
  const {documents, encodeRecordedRootDash = false} = inputs;
  const pages = new Set<string>();
  for (const doc of documents.values()) {
    const parent = doc.parentId === null ? undefined : documents.get(doc.parentId);
    if (parent !== undefined && parent.zone === doc.zone) pages.add(parent.id);
  }
  const folders = new Map<string, string | null>();
  const visiting = new Set<string>();
  // Folders taken so far, by their case-insensitive key: two parents with one title under one parent get two folders.
  const claimed = new Map<string, string>();
  // Recorded folders that still name their parents' titles, reserved before any is placed: a page placed first, which
  // places its parent first, never lets a renamed parent take an unchanged parent's folder.
  const reserved = new Map<string, string>();
  const ownerOf = (key: string): string | undefined => claimed.get(key) ?? reserved.get(key);

  /** The repository folder a document's pages go in, or null when it cannot hold pages (too deep, a cycle). */
  const folderOf = (id: string): string | null => {
    if (folders.has(id)) return folders.get(id)!;
    const doc = documents.get(id)!;
    if (visiting.has(id)) return null;
    visiting.add(id);
    const parent = parentFolder(doc);
    visiting.delete(id);
    const under = parent === doc.zone ? null : relative(doc.zone, parent);
    // Under the fourth folder a document is at the last level: it cannot hold pages.
    if (under !== null && !isParentFolder(`${under}/x`)) {
      folders.set(id, null);
      return null;
    }
    const recorded = recordedFolderOf(doc);
    const keeps = recorded !== undefined && dirname(recorded) === parent && namesTitle(recorded, doc.title, id, inputs.folderInRecord(recorded), encodeRecordedRootDash);
    // A recorded folder this document no longer keeps (its parent went to another folder) is free for the page its
    // parent and title name there now.
    if (recorded !== undefined && !keeps && reserved.get(pathKey(recorded)) === id) reserved.delete(pathKey(recorded));
    const base = join(doc.zone, childFolder(under, doc.title, doc.zone === ''));
    let folder = keeps ? recorded! : base;
    const owner = ownerOf(pathKey(folder));
    // A page the folders store names where git now has the folder's text, read as the folder's README: git renamed a
    // file to that text, and the writer has yet to move the folder's pages under it and trash this page. Its pages
    // stay in the folder (no git rename) while it holds only its heading; one someone wrote in gets a folder of its own.
    if (keeps && owner !== undefined && owner !== id && inputs.recordedFolder(id) === recorded && inputs.hasText(id) !== true && textOwners.get(recorded!) === owner) {
      folders.set(id, recorded!);
      return recorded!;
    }
    const allows = (name: string): boolean => segmentCount(relative(doc.zone, name)) <= 4 && inputs.allowsFolder?.(id, name) !== false && (ownerOf(pathKey(name)) ?? id) === id;
    // A name another parent took, or one the caller refuses (a file git holds there), gives way to the suffixed name:
    // the pages keep their parent, never flattened into the parent's own folder.
    if ((owner !== undefined && owner !== id) || (!allows(folder) && folder !== suffixed(base, id))) folder = suffixed(folder, id);
    const allowed = allows(folder);
    folders.set(id, allowed ? folder : null);
    if (allowed) claimed.set(pathKey(folder), id);
    return allowed ? folder : null;
  };
  /** The repository folder a document lies in: its parent's folder, or its zone at the top level. */
  const parentFolder = (doc: NestedDocument): string => {
    const parent = doc.parentId === null ? undefined : documents.get(doc.parentId);
    if (parent === undefined || parent.zone !== doc.zone) return doc.zone;
    return folderOf(parent.id) ?? doc.zone;
  };
  const recordedFolderOf = (doc: NestedDocument): string | undefined => {
    const folder = inputs.recordedFolder(doc.id);
    if (folder !== undefined) return inZone(doc.zone, folder) ? folder : undefined;
    const path = inputs.recordedPath(doc.id);
    if (path === undefined || !inZone(doc.zone, path)) return undefined;
    // A plain file's name is the folder it becomes when it gets pages.
    return textFolder(doc.zone, path, false) ?? (path.endsWith('.md') ? path.slice(0, -'.md'.length) : undefined);
  };
  /** The folder whose `README.md` the record names as a document's file. */
  const readmeFolderOf = (doc: NestedDocument): string | undefined => {
    const path = inputs.recordedFolder(doc.id) === undefined ? inputs.recordedPath(doc.id) : undefined;
    return path === undefined ? undefined : textFolder(doc.zone, path, false);
  };
  /** The recorded folder of a recorded parent whose folder still names the same parent and title. */
  const keptParent = (doc: NestedDocument): string | undefined => {
    const stored = inputs.recordedFolder(doc.id);
    const path = inputs.recordedPath(doc.id);
    // Only a README or a folders entry: a sibling `x.md` beside a folder of other documents' files is no parent until
    // it has pages.
    const recorded = stored ?? (path === undefined ? undefined : textFolder(doc.zone, path, false));
    if (recorded === undefined || !inZone(doc.zone, recorded)) return undefined;
    // A recorded parent stays one when it is renamed or moved: its folder follows its title and parent.
    return folderOf(doc.id) ?? undefined;
  };

  // Folders are claimed in a fixed order, those with a recorded folder first, so a run's answer does not depend on
  // which document it asks about first.
  const order = [...documents.values()].filter((doc) => pages.has(doc.id) || recordedFolderOf(doc) !== undefined)
    .map((doc) => {
      // A recorded folder that still names the title (its own suffixed spelling included) keeps it before any new one.
      // A folder's recorded README keeps it before a page the folders store still names there: git renamed a file to
      // the README, and the writer has yet to trash the page it replaced.
      const recorded = recordedFolderOf(doc);
      const kept = recorded !== undefined && namesTitle(recorded, doc.title, doc.id, inputs.folderInRecord(recorded), encodeRecordedRootDash);
      return {id: doc.id, rank: !kept ? 2 : readmeFolderOf(doc) !== undefined ? 0 : 1};
    })
    .sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  /** Recorded READMEs that keep their folders, by folder as recorded: the documents that hold them. */
  const textOwners = new Map<string, string>();
  for (const {id, rank} of order) {
    const recorded = recordedFolderOf(documents.get(id)!) ?? '';
    const key = pathKey(recorded);
    if (rank < 2 && !reserved.has(key)) {
      reserved.set(key, id);
      if (rank === 0) textOwners.set(recorded, id);
    }
  }
  for (const {id} of order) folderOf(id);

  return (id) => {
    const doc = documents.get(id);
    if (doc === undefined) return undefined;
    const parent = parentFolder(doc);
    const text = inputs.hasText(id);
    const path = inputs.recordedPath(id);
    if (!pages.has(id) || folderOf(id) === null) {
      // A folder page keeps its folder while it names it, also before it has pages: its `dir/README.md` never turns
      // into `dir.md`.
      const kept = keptParent(doc);
      if (kept === undefined || folderOf(id) === null) return { kind: 'file', folder: parent };
      if (text === false || (text === undefined && path === undefined)) return { kind: 'folder', folder: kept };
      return { kind: 'text', folder: kept, path: path !== undefined && textFolder(doc.zone, path, true) === kept ? path : folderTextPath(kept) };
    }
    const folder = folderOf(id)!;
    if (text === false || (text === undefined && path === undefined && inputs.recordedFolder(id) !== undefined)) return { kind: 'folder', folder };
    // A sibling `dir.md` stays the folder's text while git has the folder; a plain file that gets pages moves in.
    const sibling = path === `${folder}.md` && inputs.folderInRecord(folder);
    return { kind: 'text', folder, path: path === folderTextPath(folder) || sibling ? path! : folderTextPath(folder) };
  };
}
