import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { message } from '../messages.ts';
import { type PathRule } from '../codes.ts';
import { isGitDirectoryName } from '../state/objects.ts';
import { inAssetsFolder } from '../format/lint.ts';
import { ASSETS_FOLDER } from './upload-type.ts';

/**
 * The name of the rule `titlePath` and `documentPath` follow, as run
 * reports give it: a document read from Linear gets the same file name in a
 * sync's capture and in an initial sync from Linear.
 */
export const PATH_RULE = 'percent-encode-unsafe-segments' satisfies PathRule;

const escapeFirst = (text: string) => text === '' ? '%00' : `%${text.charCodeAt(0).toString(16).toUpperCase()}${text.slice(1)}`;

/**
 * Keeps a name below common file-system byte limits: a longer one becomes its first 40 characters and a hash of
 * `source`. The shortened name is checked again, since without the code points HFS+ ignores, `git` and a hash of
 * digits read as the Git directory's short name `git~<n>`.
 */
function shorten(name: string, source: string): string {
  if (Buffer.byteLength(name) <= 180) return name;
  const short = `${[...name].slice(0, 40).join('')}~${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
  return isGitDirectoryName(short) ? escapeFirst(short) : short;
}

/**
 * The file name a title gives: one name, `/` included (`ops/runbook` names `ops%2Frunbook`), with unsafe characters
 * encoded so a name allows no traversal or platform alias.
 */
export function titlePath(title: string): string {
  return safeName(title.normalize('NFC'), UNSAFE_IN_NAME);
}

/**
 * Linear nests five levels. Below the fourth folder the names of a deeper path are joined into the fifth-level
 * page's title with this separator (space, U+203A, space), and only a fifth-level title is split at it.
 */
export const TAIL_SEPARATOR = ' › ';

/**
 * A `›` with a space on both sides, with the backslashes directly before it: in a tail name it gets one more
 * backslash, so the title never splits there. A name's edge next to another name counts as a space, as the
 * separator puts one there; the title's own start and end do not, so a title like `›` needs no backslash.
 */
const SPACED_ANGLE = / (\\*)›(?= )/g;
const ESCAPED_ANGLE = / \\(\\*)›(?= )/g;

/** Applies `change` to a tail name with a space for each edge it shares with another name. */
function atSeparators(name: string, index: number, count: number, change: (padded: string) => string): string {
  const before = index > 0 ? ' ' : '';
  const after = index < count - 1 ? ' ' : '';
  const changed = change(`${before}${name}${after}`);
  return changed.slice(before.length, changed.length - after.length);
}

/**
 * A fifth-level page's title for the names of its path below the fourth folder: `e › f › g`. A single name that
 * `tailNames` keeps whole as it is, such as `›` or ` › x`, is the title as it is.
 */
export function tailTitle(names: readonly string[]): string {
  const [only] = names;
  if (names.length === 1 && only !== undefined) {
    const back = tailNames(only);
    if (back.length === 1 && back[0] === only) return only;
  }
  return names.map((name, index) => atSeparators(name, index, names.length, (padded) => padded.replace(SPACED_ANGLE, ' \\$1›'))).join(TAIL_SEPARATOR);
}

/**
 * The names a fifth-level page's title gives: split at each separator, each name unescaped. A title that would give
 * an empty name is one name, as at any other level.
 */
export function tailNames(title: string): string[] {
  const names = title.split(TAIL_SEPARATOR);
  if (names.length > 1 && names.some((name) => name === '')) return [title];
  return names.map((name, index) => atSeparators(name, index, names.length, (padded) => padded.replace(ESCAPED_ANGLE, ' $1›')));
}

/** A title's path below its folder: one name, or the folders and file name of a fifth-level page's tail. */
function titleNames(title: string, tail: boolean): string {
  return tail ? tailNames(title.normalize('NFC')).map((name) => safeName(name, UNSAFE_IN_NAME)).join('/') : titlePath(title);
}

/**
 * One file name for a whole title, `/` included: the folder a parent document's pages go to. `assets` is escaped
 * too, since no document sits in an `assets` folder.
 */
export function titleFolder(title: string, atRoot = false): string {
  const name = safeName(fileTitle(title).normalize('NFC'), UNSAFE_IN_NAME);
  if (name === ASSETS_FOLDER) return escapeFirst(name);
  return atRoot ? rootName(name) : name;
}

const UNSAFE_IN_NAME = /[%\\/\u0000-\u001f\u007f:*?"<>|]/g;

function safeName(part: string, unsafe: RegExp): string {
  let safe = part.replace(unsafe, (char) => char === '*' ? '%2A' : encodeURIComponent(char));
  if (safe === '' || safe === '.' || safe === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = escapeFirst(safe);
  // Trailing dots and spaces, found from the end so a long run inside the name costs no rescans.
  let end = safe.length;
  while (end > 0 && (safe[end - 1] === '.' || safe[end - 1] === ' ')) end--;
  safe = safe.slice(0, end) + [...safe.slice(end)].map((char) => char === '.' ? '%2E' : '%20').join('');
  // Checked after the trailing dots and spaces are encoded, so `.git.` keeps its earlier name `.git%2E`.
  if (isGitDirectoryName(safe) || safe.toLowerCase() === '.github') safe = escapeFirst(safe);
  return shorten(safe, part);
}

/** A path at the repository root must not start with a command-line option prefix. */
export function rootName(name: string): string { return name.startsWith('-') ? escapeFirst(name) : name; }

function inFolder(folder: string, name: string): string {
  return posix.join(folder, folder === '' ? rootName(name) : name);
}

/** The name a document with an empty title gets: Linear keeps a new document untitled until one is typed. */
export const UNTITLED = 'Untitled';

/** Whether a title is empty or only white space, and so names no file of its own. */
export function isUntitled(title: string): boolean { return title.normalize('NFC').trim() === ''; }

/** The title a document's file is named after: `Untitled` for an empty one. */
export function fileTitle(title: string): string { return isUntitled(title) ? UNTITLED : title; }

/**
 * The file a title names in a folder, before any collision suffix. `tail`: the document is at the fifth level, so its
 * title is split at the separator into folders and a file name.
 */
export function titleFile(folder: string, title: string, tail = false): string { return `${inFolder(folder, titleNames(fileTitle(title), tail))}.md`; }

export function pathKey(path: string): string { return path.normalize('NFC').toLowerCase(); }

/** Whether a path lands on an occupied path, its ancestor or descendant, an `assets` folder, or an invalid place. */
export function conflictsIn(folder: string, occupied: ReadonlySet<string>, invalid: (path: string) => boolean): (path: string) => boolean {
  const keys = [...occupied].map(pathKey);
  // A title must not place its document inside an `assets` folder below the annotated folder: the sync keeps
  // embedded files there, and lint refuses documents in it. Such a title is flattened like a taken one.
  const inAssets = (path: string) => inAssetsFolder(folder === '' ? path : path.slice(folder.length + 1));
  return (path) => inAssets(path) || invalid(path) || keys.some((key) => key === pathKey(path) || key.startsWith(`${pathKey(path)}/`) || pathKey(path).startsWith(`${key}/`));
}

/** A path that would be read as an option or names the Git directory. */
const unsafe = (folder: string, path: string) => (folder === '' && path.startsWith('-')) || path.split('/').some(isGitDirectoryName);

/** The name earlier versions gave a document with an empty title: `%00.md`, or that name with a collision suffix. */
const ENCODED_EMPTY = /^%00(?:~[0-9a-f]{12}(?:-\d+)?)?\.md$/;

/**
 * The path a document whose title was cleared keeps: an empty title names no file, so the file it has stays, unless
 * that path is no longer safe or free, or is the encoded empty name earlier versions gave untitled documents.
 */
export function keptPath(folder: string, occupied: ReadonlySet<string>, previous: string, invalid: (path: string) => boolean = () => false): string | undefined {
  if (conflictsIn(folder, occupied, invalid)(previous) || unsafe(folder, previous) || ENCODED_EMPTY.test(posix.basename(previous))) return undefined;
  return previous;
}

/** Whether a file already represents its document's title, including a retained name for an untitled document. */
export function titleNamesFile(folder: string, title: string, id: string, path: string, tail: boolean): boolean {
  const occupied = new Set<string>();
  return (isUntitled(title) && keptPath(folder, occupied, path) === path)
    || documentPath(folder, title, id, occupied, path, undefined, tail) === path;
}

/**
 * Never overwrite an existing file, directory, or case-insensitive alias. `tail`: the document is at the fifth level
 * (see `titleFile`).
 */
/** Whether `name` is exactly how `encode` writes another title, so a capture reads it as that title. */
function encodesAnother(name: string, encode: (title: string) => string, atRoot: boolean): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return false;
  }
  // As `decodedName` reads names: encoded spaces only, or a control character, encode no other title.
  if (decoded === name || decoded.trim() === '' || /[\u0000-\u001f\u007f]/.test(decoded)) return false;
  const encoded = encode(decoded);
  return encoded === name || (atRoot && rootName(encoded) === name);
}

export function documentPath(folder: string, documentTitle: string, id: string, occupied: ReadonlySet<string>, previous?: string, invalid: (path: string) => boolean = () => false, tail = false): string {
  const title = fileTitle(documentTitle);
  const conflicts = conflictsIn(folder, occupied, invalid);
  let candidate = titleFile(folder, title, tail);
  // An existing git-originated spelling already represents this title,
  // unless it would be read as an option or names the Git directory.
  const names = tail ? tailNames(title.normalize('NFC')) : [title];
  // A name that is the encoding of another title reads as that title: `ops%2Frunbook` is not the raw spelling of the
  // title `ops%2Frunbook`. Every name of a tail reads as a file name does (`nestingOf`), its folders' too.
  const readsAsItself = names.every((name, index) => !name.includes('/')
    && !encodesAnother(name, titlePath, folder === '' && index === 0));
  const raw = readsAsItself ? `${folder === '' ? '' : `${folder}/`}${names.join('/')}.md` : undefined;
  if (raw !== undefined && previous === raw && !conflicts(previous) && !unsafe(folder, previous)) return previous;
  const suffix = createHash('sha256').update(id).digest('hex').slice(0, 12);
  // A conflicting ancestor may be a file, or a folder of a tail taken: the title becomes one name then.
  const flattened = titleNames(title, tail).replaceAll('/', '%2F');
  const flat = shorten(flattened, title);
  if (previous !== undefined && !conflicts(previous)) {
    const prefix = inFolder(folder, `${flat}~${suffix}`);
    if (previous === `${prefix}.md` || (previous.startsWith(`${prefix}-`) && /^\d+\.md$/.test(previous.slice(prefix.length + 1)))) return previous;
  }
  if (!conflicts(candidate)) return candidate;
  for (let index = 0; ; index += 1) {
    candidate = inFolder(folder, `${flat}~${suffix}${index === 0 ? '' : `-${index}`}.md`);
    if (!conflicts(candidate)) return candidate;
    if (index > occupied.size + 1) throw new Error(message('sync.no-safe-path'));
  }
}
