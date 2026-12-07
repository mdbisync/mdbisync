// What the sync publishes on its branches and merges into the tracked branch by itself.
//
// The sync branch keeps commits a person or a CI job adds to it, and the App
// that merges the sync pull request may bypass the tracked branch's review
// rule. Before a push, the sync checks the complete proposed branch tree;
// before either lane merges, it also reads what the merge would
// change on the tracked branch, whoever made the commits: only documents and
// the asset types the sync writes, as regular files that keep their mode,
// under an annotated folder and outside any `.github` folder, and never a
// folder's Linear annotation. Any other change leaves the pull request to a person.

import { ANNOTATION_FILE, folderOf, nearestZone, readAnnotation, type Zone } from '../mapping/annotations.ts';
import { MARKDOWN_EXTENSION } from '../mapping/index.ts';
import { type Git, type Oid, readBlobs } from '../state/index.ts';
import { UPLOAD_EXTENSIONS } from './upload-type.ts';

/** Modes the sync merges a file in: a regular file, or none (removed). */
const MERGED_MODES = new Set(['100644', '100755', '000000']);
const NO_FILE = '000000';

/**
 * Whether a change from `before` to `after` keeps a regular file a regular
 * file with the same mode: an add, an edit or a removal. Removing or replacing
 * a symbolic link or a submodule, a type change and an executable-bit flip are
 * a person's to review.
 */
export function keepsRegularMode(before: string, after: string): boolean {
  if (!MERGED_MODES.has(before) || !MERGED_MODES.has(after)) return false;
  return before === after || before === NO_FILE || after === NO_FILE;
}

/**
 * Whether a file at `path` in `mode` is one the sync merges by itself, by its
 * path and that mode alone. A change between two trees also needs
 * `keepsRegularMode` for its old mode (see `unverifiedPaths`).
 */
export function isSyncedChange(path: string, mode: string, zones: ReadonlyMap<string, Zone>): boolean {
  if (!MERGED_MODES.has(mode)) return false;
  if (path.split('/').some((segment) => segment.toLowerCase() === '.github')) return false;
  // As the mapping and the asset writer spell them: lowercase, after a name.
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  if (extension !== MARKDOWN_EXTENSION && !UPLOAD_EXTENSIONS.has(extension)) return false;
  return nearestZone(zones, folderOf(path)) !== undefined;
}

/**
 * Whether a `README.md` change keeps its folder's annotation: the Linear team
 * and project its documents go to. A body edit from Linear keeps it; a change
 * that adds, edits or removes the annotation sends documents elsewhere and is
 * a person's to review.
 */
export function keepsAnnotation(path: string, before: string | null, after: string | null): boolean {
  const read = (text: string | null) => JSON.stringify(text === null ? { annotation: null } : readAnnotation(path, text));
  return read(before) === read(after);
}

/** At most this many files are named in a description or a message; the rest are counted. */
export const LISTED_UNVERIFIED = 20;

/**
 * A file name on one line: a control character in it, a line break among them, and the line and paragraph separators
 * a multiline regular expression's `^` and `$` also stop at become their percent code (`%0A`), as in names the sync
 * gives Linear's titles, so no name can start a hidden note and two names stay apart.
 */
export function oneLine(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, encodeURIComponent);
}

/**
 * One file name as code: someone else chose it, so a backtick or a line break in it cannot end the span or the line,
 * and a mention, an issue reference, a closing keyword or a link in it stays text. A backtick shows as `?`, which a
 * name the sync gives a Linear title never holds.
 */
export function codePath(path: string): string {
  return `\`${oneLine(path).replaceAll('`', '?')}\``;
}

const LISTED_PATHS = 200;

/** Limit the file list and count omitted paths. Keep each name on one line to protect the hidden notes. */
export function pullRequestPathLines(paths: readonly string[], budget = Infinity): string[] {
  return fittedLines(paths.slice(0, LISTED_PATHS).map((path) => `- ${codePath(path)}`), paths.length, budget);
}

/** GitHub's limit on a pull request's description, in characters. */
const BODY_LIMIT = 65_536;
const REPAIRS_HEADING = '\nImages converted to links or removed:\n';

/**
 * A sync pull request's description within GitHub's limit: `prefix`, the file list, the image notes (`repairs`, one
 * list line each) and `tail` (the hidden notes the sync reads back, kept whole). The file list, then the notes, take
 * the room left, and each keeps a count of what it leaves out.
 */
export function fittedDescription(prefix: string, paths: readonly string[], repairs: readonly string[], tail: string): string {
  // Room for the notes' heading and their count, so the file list never takes all of it.
  const reserved = repairs.length === 0 ? 0 : REPAIRS_HEADING.length + `- and ${repairs.length} more\n`.length;
  const listed = `${pullRequestPathLines(paths, BODY_LIMIT - prefix.length - 1 - reserved - tail.length).join('\n')}\n`;
  if (repairs.length === 0) return withinLimit(`${prefix}${listed}${tail}`);
  const noted = fittedLines(repairs, repairs.length, BODY_LIMIT - prefix.length - listed.length - REPAIRS_HEADING.length - 1 - tail.length);
  return withinLimit(`${prefix}${listed}${REPAIRS_HEADING}${noted.join('\n')}\n${tail}`);
}

/**
 * A description longer than GitHub takes even with its lists cut to their counts: the hidden notes the sync reads back
 * (the checks a head must pass) do not fit. They guard the merge, so they are never cut; a person shortens or reduces
 * the check names.
 */
export class DescriptionTooLong extends Error {
  /** The description's length with its lists cut to their counts. */
  readonly length: number;
  constructor(length: number) { super(String(length)); this.name = 'DescriptionTooLong'; this.length = length; }
}

/** The description `build` makes, or undefined when it does not fit: for a note the run can leave unwritten. */
export function fitting(build: () => string): string | undefined {
  try {
    return build();
  } catch (error) {
    if (error instanceof DescriptionTooLong) return undefined;
    throw error;
  }
}

function withinLimit(body: string): string {
  if (body.length > BODY_LIMIT) throw new DescriptionTooLong(body.length);
  return body;
}

/**
 * The first of `items` list lines that fit in `budget` characters (joined by line breaks), and `- and N more` for the
 * rest of `total`.
 */
export function fittedLines(items: readonly string[], total: number, budget = Infinity): string[] {
  const lines: string[] = [];
  for (const line of items) {
    const remaining = total - lines.length - 1;
    const countLength = remaining === 0 ? 0 : `\n- and ${remaining} more`.length;
    if (line.length + countLength > budget) break;
    lines.push(line);
    budget -= line.length + 1;
  }
  if (lines.length < total) lines.push(`- and ${total - lines.length} more`);
  return lines;
}

/** The files, quoted, the first `LISTED_UNVERIFIED` of them and a count of the rest. */
export function unverifiedList(paths: readonly string[]): string {
  const named = paths.slice(0, LISTED_UNVERIFIED).map(codePath).join(', ');
  return paths.length > LISTED_UNVERIFIED ? `${named} and ${paths.length - LISTED_UNVERIFIED} more` : named;
}

/**
 * The paragraph a sync pull request's description gets when the sync leaves its merge to a person; with `listed` false,
 * the count of the files without their names, for a description that has no room for them.
 */
export function unverifiedNote(paths: readonly string[], listed = true): string {
  return `The sync does not merge this pull request: it also changes files that are not synchronized documents or their assets (${paths.length})${listed ? `: ${unverifiedList(paths)}` : ''}. A person reviews and merges it, or removes those changes from this branch.`;
}

/**
 * Paths whose change from `before` to `after` (two trees: the tracked
 * branch, and the tracked branch with the head merged in) the sync does not
 * merge by itself, sorted; empty when it may merge.
 */
export async function unverifiedPaths(git: Git, before: Oid | string, after: Oid | string, zones: ReadonlyMap<string, Zone>): Promise<string[]> {
  const raw = (await git.run(['diff-tree', '-r', '-z', '--no-renames', '--raw', before, after])).stdout.toString('utf8');
  const fields = raw.split('\0');
  const paths: string[] = [];
  // A README's two versions, `null` where it is absent: told by its mode, which reads the same in any object format.
  const readmes: Array<{ path: string; from: string | null; to: string | null }> = [];
  // Each change is `:<old mode> <new mode> <old oid> <new oid> <status>` and its path.
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = '', newMode = '', from = '', to = ''] = (fields[index] as string).slice(1).split(' ');
    const path = fields[index + 1] as string;
    if (!keepsRegularMode(oldMode, newMode) || !isSyncedChange(path, newMode, zones)) paths.push(path);
    else if (path.split('/').at(-1) === ANNOTATION_FILE) {
      readmes.push({ path, from: oldMode === NO_FILE ? null : from, to: newMode === NO_FILE ? null : to });
    }
  }
  if (readmes.length > 0) {
    const blobs = await readBlobs(git, readmes.flatMap(({ from, to }) => [from, to].filter((oid) => oid !== null)));
    const text = (oid: string | null) => oid === null ? null : (blobs.get(oid) as Buffer).toString('utf8');
    for (const { path, from, to } of readmes) if (!keepsAnnotation(path, text(from), text(to))) paths.push(path);
  }
  return paths.sort();
}

/** Replace the previous scope notice rather than accumulating stale path lists. */
export function withUnverifiedNote(body: string, paths: readonly string[]): string {
  const kept = body.split('\n').filter(line => !line.startsWith('The sync does not merge this pull request:')).join('\n').trimEnd();
  const noted = (listed: boolean) => {
    const note = `\n\n${unverifiedNote(paths, listed)}\n`;
    return `${shortened(kept, BODY_LIMIT - note.length)}${note}`;
  };
  // Without room for the names, the note keeps their count: the run summary names them.
  const full = noted(true);
  return withinLimit(full.length <= BODY_LIMIT ? full : noted(false));
}

/**
 * A description cut to `room` characters by its list lines (a quoted name each), the last first: each list keeps a
 * `- and N more` count of what it leaves out. The hidden notes and the paragraphs stay whole; a description that still
 * does not fit (no list lines left, a long text someone wrote) keeps its hidden notes only. GitHub may have stored it
 * with CRLF line ends.
 */
function shortened(body: string, room: number): string {
  if (body.length <= room) return body;
  const lines = body.split('\n');
  let length = body.length;
  for (let at = lines.length - 1; at >= 0 && length > room; at -= 1) {
    if (!(lines[at] as string).startsWith('- `')) continue;
    const count = /^- and (\d+) more(\r?)$/.exec(lines[at + 1] ?? '');
    const before = (lines[at] as string).length + (count === null ? 0 : 1 + (lines[at + 1] as string).length);
    const end = count === null ? ((lines[at] as string).endsWith('\r') ? '\r' : '') : count[2] as string;
    const counted = `- and ${count === null ? 1 : Number(count[1]) + 1} more${end}`;
    lines.splice(at, count === null ? 1 : 2, counted);
    length += counted.length - before;
  }
  // Only lines that open and close a comment: an open one would hide the note after it.
  const closed = (line: string) => line.startsWith('<!--') && (line.endsWith('\r') ? line.slice(0, -1) : line).endsWith('-->');
  return length <= room ? lines.join('\n') : lines.filter(closed).join('\n');
}

/** A proposed branch tree must be in scope before it can start workflows on a push. */
export class UnverifiedHead extends Error {
  readonly paths: string[];
  constructor(paths: string[]) { super(unverifiedNote(paths)); this.paths = paths; }
}

export async function checkPushScope(git: Git, tracked: Oid, next: Oid, zones: ReadonlyMap<string, Zone>): Promise<void> {
  const paths = await unverifiedPaths(git, tracked, next, zones);
  if (paths.length > 0) throw new UnverifiedHead(paths);
}
