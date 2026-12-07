// Folders as nested Linear documents. Below the folder a zone maps to (the
// project folder, or the team folder for team documents), each folder is a
// parent document and each file a document under its folder's parent. Linear
// nests documents five levels deep, counting the top one, so the first four
// folders are parents and the names of a deeper path are joined into the
// fifth-level title with " › " (`tailTitle`). A `/` in a title is an ordinary
// character, written `%2F` in names. A folder's `README.md` is the parent's
// text; a folder without one gets a generated heading that lives only in
// Linear.
//
// Every path here is relative to the zone folder. The functions are pure: they
// read no tree and call no API. A name that is exactly the encoding of a title
// reads as that title; any other name is the title as it is. The sync never
// renames a document only because its file or folder name encodes the title
// differently.

import { message } from '../messages.ts';
import { isGitDirectoryName } from '../state/objects.ts';
import { rootName, tailTitle, titleFolder, titlePath } from '../sync/paths.ts';
import { ANNOTATION_FILE } from './annotations.ts';
import { isMarkdownPath } from './mapping.ts';

/** The most levels Linear nests documents, counting the top one. */
export const MAX_LEVELS = 5;

/** The deepest folder that is a parent: its documents sit at the last level. */
const PARENT_DEPTH = MAX_LEVELS - 1;

const EXTENSION = '.md';

/** Where a document sits in its zone. */
export interface Nesting {
  /** The folder of its parent document; `null` at the top level of the zone. */
  parent: string | null;
  title: string;
}

/** A folder that is a parent document. */
export interface ParentFolder extends Nesting {
  folder: string;
  /** The file that holds its text, `dir/README.md` or a sibling `dir.md`; none for a generated heading. */
  text?: string;
}

/**
 * A file that is not synchronized because a parent folder takes its place: a sibling `dir.md` beside
 * `dir/README.md` (`by` is the README), or a file whose title equals a folder's under the same parent once
 * Unicode-normalized and lower-cased (`by` is the folder).
 */
export interface DisplacedFile {
  path: string;
  by: string;
}

export interface ZoneNesting {
  /** Every parent folder, parents before their pages. */
  folders: ParentFolder[];
  /** Each file that is a document of its own, by path. Folder texts and displaced files are not here. */
  documents: Map<string, Nesting>;
  displaced: DisplacedFile[];
}

function segments(path: string): string[] {
  return path === '' ? [] : path.split('/');
}

function parentOf(parts: readonly string[]): string | null {
  return parts.length === 0 ? null : parts.join('/');
}

/** Whether a folder is a parent document: one to four folders deep. */
export function isParentFolder(folder: string): boolean {
  const depth = segments(folder).length;
  return depth >= 1 && depth <= PARENT_DEPTH;
}

/** The level of a document whose parent is `parent`: 1 at the top of the zone. */
export function levelUnder(parent: string | null): number {
  return parent === null ? 1 : segments(parent).length + 1;
}

/** Where a parent folder's document sits: under its own parent folder, titled with its name. */
export function folderNesting(folder: string, rootZone = false): Nesting {
  if (!isParentFolder(folder)) throw new Error(message('mapping.not-parent-folder', { folder }));
  const parts = segments(folder);
  const name = parts.pop() as string;
  const title = folderTitle(name, rootZone && parts.length === 0);
  return { parent: parentOf(parts), title };
}

/**
 * A folder's page title: the title whose folder (`childFolder`) is that name, so a capture names the folder as git
 * does. `%2Egithub` is titled `.github`; a name no title is written as keeps its spelling.
 */
export function folderTitle(name: string, atRoot = false): string {
  return decodedName(name, titleFolder, atRoot);
}

/**
 * A file's document title: the title whose file name (`titlePath`) is that name, so `ops%2Frunbook` is titled
 * `ops/runbook` and `Q3%3A goals` is `Q3: goals`. Any other name is the title as it is.
 */
export function fileNameTitle(name: string, atRoot = false): string {
  return decodedName(name, titlePath, atRoot);
}

/** The title `encode` gives `name` back for; a title with a control character keeps its encoded spelling. */
function decodedName(name: string, encode: (title: string) => string, atRoot: boolean): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return name;
  }
  // A name of encoded spaces only is no blank title: `%20.md` keeps its spelling.
  if (decoded === name || decoded.trim() === '' || /[\u0000-\u001f\u007f]/.test(decoded)) return name;
  const encoded = encode(decoded);
  return encoded === name || (atRoot && rootName(encoded) === name) ? decoded : name;
}

/**
 * Where a file's document sits, by its path alone: under the parent of its folder, or, at the fifth level and below,
 * under the fourth folder with the names past it joined into a tail title. A `README.md` of a parent folder is that
 * folder's text and gets the folder's place. A sibling `dir.md` that is a folder's text needs the whole zone:
 * see `nestZone`.
 */
export function nestingOf(path: string, rootZone = false): Nesting {
  if (!isMarkdownPath(path)) throw new Error(message('mapping.not-markdown-path', { path }));
  const parts = segments(path);
  const name = parts.pop() as string;
  if (name === ANNOTATION_FILE && isParentFolder(parts.join('/'))) return folderNesting(parts.join('/'), rootZone);
  const file = name.slice(0, -EXTENSION.length);
  if (parts.length < PARENT_DEPTH) return { parent: parentOf(parts), title: fileNameTitle(file, rootZone && parts.length === 0) };
  return { parent: parts.slice(0, PARENT_DEPTH).join('/'), title: tailTitle([...parts.slice(PARENT_DEPTH), file].map((name) => fileNameTitle(name))) };
}

/** The parent folders a file lies in: its first four folders. */
function foldersOf(path: string): string[] {
  const parts = segments(path).slice(0, -1).slice(0, PARENT_DEPTH);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** Two titles under one parent that Linear users cannot tell apart: equal once NFC-normalized and lower-cased. */
function placeKey({ parent, title }: Nesting): string {
  return `${parent ?? ''}\0${title.normalize('NFC').toLowerCase()}`;
}

function byDepthThenPath(a: string, b: string): number {
  return segments(a).length - segments(b).length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Places every file of a zone. A folder is a parent while a file lies below it. Its text is `dir/README.md`, or a
 * sibling `dir.md` with exactly the folder's name when there is no README; with both, the sibling is displaced.
 * A file whose title equals a folder's under the same parent is displaced too: the folder holds files and stays.
 * Collisions between files are the caller's, as for every document title.
 */
export function nestZone(paths: Iterable<string>, rootZone = false): ZoneNesting {
  const files = [...new Set(paths)].filter(isMarkdownPath);
  const folderSet = new Set(files.flatMap(foldersOf));
  const texts = new Map<string, string>();
  const displaced: DisplacedFile[] = [];
  for (const path of files) {
    const parts = segments(path);
    const name = parts.pop() as string;
    const folder = parts.join('/');
    if (name === ANNOTATION_FILE && folderSet.has(folder)) texts.set(folder, path);
  }
  const readmes = new Set(texts.values());
  const candidates: string[] = [];
  for (const path of files) {
    if (readmes.has(path)) continue;
    const sibling = path.slice(0, -EXTENSION.length);
    if (!folderSet.has(sibling)) {
      candidates.push(path);
    } else {
      const readme = texts.get(sibling);
      if (readme === undefined) texts.set(sibling, path);
      else displaced.push({ path, by: readme });
    }
  }
  // Two folders under one parent whose pages Linear users cannot tell apart (`%2Egithub` and `%2EGitHub`, both
  // `.github`): the first by path keeps its page; the other folder's files are displaced by it, as a file is by a
  // folder of its title.
  const folderKeys = new Map<string, string>();
  const shadowed = new Map<string, string>();
  const folders: ParentFolder[] = [];
  for (const folder of [...folderSet].sort(byDepthThenPath)) {
    const above = [...shadowed].find(([gone]) => folder.startsWith(`${gone}/`));
    if (above !== undefined) {
      shadowed.set(folder, above[1]);
      continue;
    }
    const text = texts.get(folder);
    const parent: ParentFolder = { folder, ...folderNesting(folder, rootZone), ...(text === undefined ? {} : { text }) };
    const taken = folderKeys.get(placeKey(parent));
    if (taken !== undefined) {
      shadowed.set(folder, taken);
      continue;
    }
    folderKeys.set(placeKey(parent), folder);
    folders.push(parent);
  }
  const shadowedBy = (path: string) => [...shadowed].find(([gone]) => path.startsWith(`${gone}/`) || texts.get(gone) === path)?.[1];
  // Every folder text, a sibling `dir.md` too: a hidden folder's text goes with its files.
  for (const path of new Set(texts.values())) {
    const by = shadowedBy(path);
    if (by !== undefined) displaced.push({ path, by });
  }
  const documents = new Map<string, Nesting>();
  for (const path of candidates) {
    const by = shadowedBy(path);
    if (by !== undefined) {
      displaced.push({ path, by });
      continue;
    }
    const nesting = nestingOf(path, rootZone);
    const folder = folderKeys.get(placeKey(nesting));
    if (folder === undefined) documents.set(path, nesting);
    else displaced.push({ path, by: folder });
  }
  return { folders, documents, displaced };
}

/** The file that holds a parent folder's text. */
export function folderTextPath(folder: string): string {
  if (!isParentFolder(folder)) throw new Error(message('mapping.not-parent-folder', { folder }));
  return `${folder}/${ANNOTATION_FILE}`;
}

/** A file's name that cannot name a folder of documents: `.`, a Git directory, `.github` or `assets`. */
function unsafeFolderName(name: string): boolean {
  return name === '.' || name === '..' || isGitDirectoryName(name) || name.toLowerCase() === '.github' || name === 'assets';
}

/**
 * Where a plain file `x.md` goes when its document gets pages in Linear: `x/README.md`. The file must be able to
 * become a parent (at most three folders deep). A name no folder of documents may have (`..md`, `.git.md`,
 * `assets.md`) is escaped as file names from titles are; any other keeps its spelling.
 */
export function asFolderText(path: string): string {
  if (!isMarkdownPath(path)) throw new Error(message('mapping.not-plain-document', { path }));
  const parts = segments(path.slice(0, -EXTENSION.length));
  const name = parts.pop() as string;
  if (name === 'README' && isParentFolder(parts.join('/'))) throw new Error(message('mapping.not-plain-document', { path }));
  return folderTextPath([...parts, unsafeFolderName(name) ? titleFolder(name) : name].join('/'));
}

/**
 * The folder of the parent document titled `title` under `parent`, for a parent read from Linear. The whole title
 * is one folder name, `/` included, encoded as file names from titles are.
 */
export function childFolder(parent: string | null, title: string, rootZone = false): string {
  if (parent === null) return titleFolder(title, rootZone);
  const name = titleFolder(title);
  const folder = `${parent}/${name}`;
  if (!isParentFolder(folder)) throw new Error(message('mapping.no-deeper-parent', { folder: parent }));
  return folder;
}

/** Markdown characters escaped in a generated heading, so the folder name reads as plain text. */
const MARKDOWN = /[\\`*_[\]<>#|~!&]/g;

/** The text a parent folder without a text gets in Linear: its title as a level-1 heading. */
export function generatedHeading(title: string): string {
  return `# ${title.replace(MARKDOWN, '\\$&')}\n`;
}

/** Markdown escapes before ASCII punctuation, as a generated heading or Linear's export writes them. */
const ESCAPED = /\\([!-/:-@[-`{-~])/g;

/** The plain text of a text that is one level-1 heading line, or `undefined` for any other text. */
function headingText(text: string): string | undefined {
  const line = text.normalize('NFC').trim();
  if (!line.startsWith('# ') || line.includes('\n')) return undefined;
  return line.slice(2).trim().replace(ESCAPED, '$1');
}

/**
 * Whether a parent's text is only its generated heading, so the folder has no text in git. White space around it
 * and Markdown escapes of punctuation are ignored; any other text, an empty one included, is a text.
 */
export function isGeneratedHeading(title: string, text: string): boolean {
  const read = headingText(text);
  return read !== undefined && read === headingText(generatedHeading(title));
}
