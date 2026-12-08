// Checks after a scenario: the invariants I1 to I9 of every scenario and the
// scenario's own assertions. A check reports what failed in words and paths,
// never document content.

import { engineRequestCount, remoteRequests, isDocumentWrite, REQUESTS_PER_DOCUMENT, REQUESTS_PER_RUN } from './request-accounting.ts';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { LinearClient, LinearDocument } from '../../../src/linear/index.ts';
import type { Definition, Image, Link, Nodes } from 'mdast';
import { fixText } from '../../../src/format/fix.ts';
import { parse, splitFile, visit } from '../../../src/format/markdown.ts';
import { lintText } from '../../../src/format/lint.ts';
import { LINT_RULE_BLOCKS, NOT_IN_LINEAR_EXPORT } from '../../../src/format/rules.ts';
import { sameText } from '../../format/text-and-places.ts';
import { readKeptAnnotations } from '../../../src/initial-sync/confirm.ts';
import { UPLOAD_TOO_LARGE, UPLOAD_UNREADABLE } from '../../../src/initial-sync/uploads.ts';
import type { RunReport } from '../../../src/run/finish.ts';
import { observedBlobs } from '../../../src/sync/recorded.ts';
import { type ParentFolder, type ZoneNesting, nestZone } from '../../../src/mapping/nesting.ts';
import { IDS_FILE, PushedKey, readIds, readUploads, resolveStateConfig, stateRef, type Git, type IdMap, type Oid } from '../../../src/state/index.ts';
import { evidenceSecrets, type RunContext } from './context.ts';
import { annotatedFolders, annotationPath, heldBack, owningFolder, type Folder } from './corpus.ts';
import { maskSecrets, type EngineResult } from './engine.ts';
import { ownedDocuments } from './ownership.ts';
import { pullTracked } from './person-git.ts';
import { HarnessGapError, NotImplementedError, ProductError, type CheckOutcome } from './results.ts';
import { zoneConcurrent } from './concurrency.ts';
import { RUN_ID_PATTERN } from './isolation.ts';
import { INVARIANTS, type Assertion, type InvariantId } from './spec.ts';
import { comparesTypedText } from './ui-checklist.ts';
import { redactUploadUrls } from './comparison-evidence.ts';
import { conflictMarks, encodeTitlePath, expectedPlace, placeOf, refreshView, resolveSubject, shortSegment } from './subjects.ts';

// --- pure helpers ----------------------------------------------------------

/**
 * The body of a file as the engine sends it to Linear: without a byte order
 * mark, front matter and the blank lines after it, by the engine's own rule.
 */
export function bodyOf(text: string): string {
  return splitFile(text).body;
}

/** Where a mapped id's document is: in use, in the trash, archived (with its project), or gone. */
export function documentState(document: Pick<LinearDocument, 'trashed' | 'archivedAt'> | undefined): 'active' | 'trashed' | 'archived' | 'missing' {
  if (document === undefined) return 'missing';
  if (document.trashed) return 'trashed';
  return document.archivedAt === null || document.archivedAt === undefined ? 'active' : 'archived';
}

/** The Linear title of a synchronized file: its path below its annotated folder, without `.md`. */
/** A document Linear still shows: not in the trash and not archived. */
export function isLive(document: LinearDocument | undefined): document is LinearDocument {
  return document !== undefined && !document.trashed && document.archivedAt === null;
}

/**
 * Two live documents with the same key are duplicates: the same title under the same parent in the same
 * place (a project, else a team zone). The title is the key's last part.
 */
export function duplicateKey(document: LinearDocument): string {
  return `${document.projectId ?? document.teamId}:${document.parentId ?? ''}:${document.title}`;
}

export function titleOf(path: string, folderOfPath: string): string {
  const relative = folderOfPath === '' ? path : path.slice(folderOfPath.length + 1);
  return relative.replace(/\.md$/, '');
}

/**
 * Whether a file name below its annotated folder (`titleOf`'s result) is one
 * the documented path rule gives the document with this title and id: the
 * title as it is (an existing git spelling the rule keeps), its encoded path
 * (`encodeTitlePath`), or its collision name directly in the folder: the
 * encoded title (cut like a long name, hashing the title, past 180 bytes), `~`,
 * the first twelve hex digits of
 * SHA-256(document id) and an optional `-` and digits. A collision name made
 * from another document's id, or one placed in a subfolder, does not fit.
 * Whether the folder is the document's own place is I7's separate check.
 */
export function pathFitsTitle(stem: string, title: string, id: string): boolean {
  const encoded = encodeTitlePath(title);
  if (stem === title || stem === encoded) return true;
  const collision = `${shortSegment(encoded.replaceAll('/', '%2F'), title)}~${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
  return stem === collision || (stem.startsWith(`${collision}-`) && /^\d+$/.test(stem.slice(collision.length + 1)));
}


/**
 * The repository file a relative link destination points to, with its
 * fragment; undefined for an external URL, an anchor in the same document, a
 * query, or a path above the repository. A leading `/` is the repository root.
 */
export function linkedFile(fromPath: string, destination: string): { path: string; fragment: string | undefined } | undefined {
  if (destination === '' || destination.startsWith('#') || destination.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(destination)) return undefined;
  const hash = destination.indexOf('#');
  const target = hash === -1 ? destination : destination.slice(0, hash);
  if (target === '' || target.includes('?')) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return undefined;
  }
  const path = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(fromPath), decoded));
  if (path === '.' || path === '..' || path.startsWith('../') || path.endsWith('/')) return undefined;
  return { path, fragment: hash === -1 ? undefined : destination.slice(hash + 1) };
}

/** What a file's links become in Linear. */
export interface LinkTargets {
  /** Every tracked file's SHA-256 by path, and the upload URL of each uploaded hash. */
  hashes: ReadonlyMap<string, string>;
  uploadsByHash: ReadonlyMap<string, string>;
  /** Synchronized documents by path, and the URL prefix their links use. */
  ids?: ReadonlyMap<string, { id: string }>;
  documentUrlBase?: string;
}

/** A link, image or definition destination in a Markdown body. */
export interface Destination {
  /** Offsets of the raw destination, angle brackets included. */
  from: number;
  to: number;
  /** The destination as the parser reads it (escapes and entities resolved). */
  url: string;
  /** An image, or a definition only images use. */
  image: boolean;
}

/** Where a node's destination sits: after the `](` that ends its text, or after a definition's `]:`. */
function destinationSpan(body: string, node: Link | Image | Definition): { from: number; to: number } | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return undefined;
  let at: number;
  if (node.type === 'definition') {
    let close = start + 1;
    while (close < end && body[close] !== ']') close += body[close] === '\\' ? 2 : 1;
    if (body[close + 1] !== ':') return undefined;
    at = close + 2;
  } else {
    // Autolinks and bare URLs have no `](`.
    if (body[end - 1] !== ')') return undefined;
    const textEnd = node.type === 'link' ? (node.children.at(-1)?.position?.end.offset ?? start + 1) : start + 2;
    const open = body.indexOf('](', textEnd);
    if (open === -1 || open >= end) return undefined;
    at = open + 2;
  }
  while (at < end && /[ \t\r\n]/.test(body[at] as string)) at += 1;
  if (body[at] === '<') {
    let close = at + 1;
    while (close < end && body[close] !== '>') close += body[close] === '\\' ? 2 : 1;
    return close < end ? { from: at, to: close + 1 } : undefined;
  }
  let to = at;
  let depth = 0;
  while (to < end) {
    const char = body[to] as string;
    if (char === '\\') to += 2;
    else if (/[ \t\r\n]/.test(char)) break;
    else if (char === '(') {
      depth += 1;
      to += 1;
    } else if (char === ')') {
      if (depth === 0) break;
      depth -= 1;
      to += 1;
    } else to += 1;
  }
  return to > at ? { from: at, to } : undefined;
}

/**
 * Every link, image and definition destination of a Markdown body, in text
 * order, as the Markdown parser finds them: nothing inside code, and labels
 * of any form.
 */
export function linkDestinations(body: string): Destination[] {
  const tree = parse(body);
  const imageLabels = new Set<string>();
  const linkLabels = new Set<string>();
  visit(tree, (node: Nodes) => {
    if (node.type === 'imageReference') imageLabels.add(node.identifier);
    if (node.type === 'linkReference') linkLabels.add(node.identifier);
  });
  const found: Destination[] = [];
  visit(tree, (node: Nodes) => {
    if (node.type !== 'link' && node.type !== 'image' && node.type !== 'definition') return;
    const span = destinationSpan(body, node);
    if (span === undefined) return;
    const image = node.type === 'image' || (node.type === 'definition' && imageLabels.has(node.identifier) && !linkLabels.has(node.identifier));
    found.push({ ...span, url: node.url, image });
  });
  return found.sort((a, b) => a.from - b.from);
}

/** What a fragment cannot hold as it is in a link destination, percent-encoded. */
export function encodeFragment(fragment: string): string {
  return fragment.replace(/[^A-Za-z0-9\-._~!$'*+,;=:@/?%]/g, (char) => encodeURIComponent(char));
}

/** Replaces destinations by offset; `replace` returns the new raw destination, or undefined to keep it. */
export function rewriteDestinations(body: string, replace: (destination: Destination) => string | undefined): string {
  let result = '';
  let at = 0;
  for (const destination of linkDestinations(body)) {
    const next = replace(destination);
    if (next === undefined) continue;
    result += body.slice(at, destination.from) + next;
    at = destination.to;
  }
  return result + body.slice(at);
}

/**
 * A file's text as Linear should hold it, link by link:
 * - a link (not an image) to a synchronized document, itself included,
 *   becomes that document's URL by id in angle brackets, `<base>/<id>`, with
 *   its fragment kept (links between documents);
 * - a link or image to a file whose bytes were uploaded becomes the upload's
 *   URL; only the path changes, so a destination in angle brackets keeps them;
 * - everything else stays as written, code included.
 * Each occurrence is mapped on its own, so two links to equal bytes at
 * different paths each keep their own place.
 */
export function linearLinks(text: string, documentPath: string, targets: LinkTargets): string {
  return rewriteDestinations(text, (destination) => {
    const file = linkedFile(documentPath, destination.url);
    if (file === undefined) return undefined;
    const document = destination.image ? undefined : targets.ids?.get(file.path);
    if (document !== undefined && targets.documentUrlBase !== undefined) {
      return `<${targets.documentUrlBase}/${document.id}${file.fragment === undefined ? '' : `#${encodeFragment(file.fragment)}`}>`;
    }
    const hash = targets.hashes.get(file.path);
    const url = hash === undefined ? undefined : targets.uploadsByHash.get(hash);
    if (url === undefined) return undefined;
    return text[destination.from] === '<' ? `<${url}>` : url;
  });
}

/**
 * The way back for a comparison: document URLs of synchronized documents
 * become relative links (in angle brackets, as the engine writes a link the
 * file did not have) and upload URLs the paths of the files they hold.
 */
export function gitLinks(content: string, documentPath: string, targets: Required<Pick<LinkTargets, 'ids' | 'documentUrlBase'>> & { uploads: ReadonlyMap<string, string> }): string {
  const paths = new Map([...targets.ids].map(([path, entry]) => [entry.id, path]));
  const prefix = `${targets.documentUrlBase}/`;
  return rewriteDestinations(content, (destination) => {
    if (destination.url.startsWith(prefix)) {
      const rest = destination.url.slice(prefix.length);
      const hash = rest.indexOf('#');
      const path = paths.get(hash === -1 ? rest : rest.slice(0, hash));
      if (path === undefined) return undefined;
      const relative = posix.relative(posix.dirname(documentPath), path).split('/').map((segment) => encodeURIComponent(segment)).join('/');
      return `<${relative}${hash === -1 ? '' : rest.slice(hash)}>`;
    }
    const path = targets.uploads.get(destination.url);
    if (path === undefined) return undefined;
    const relative = posix.relative(posix.dirname(documentPath), path) || path;
    return content[destination.from] === '<' ? `<${relative}>` : relative;
  });
}

/**
 * Whether a document holds exactly its file's text in Linear's terms (I1 for one file). The sync writes text it
 * takes from Linear in the form the `linear-format` hook leaves unchanged, and does not write a re-spelling of the
 * same Markdown back to Linear: the file holds the document or that form of it.
 */
export function sameAsFile(text: string, content: string, path: string, sides: LinkTargets): boolean {
  const expected = expectedDocumentText(text, path, sides);
  return expected === content || expected === fixText(content);
}

/**
 * Whether a document differs from its file only by formatting Linear drops: the file has a construct Linear's
 * export never holds (`NOT_IN_LINEAR_EXPORT`), and the document keeps its text, URLs and their places.
 */
export function formattingLinearDrops(text: string, content: string, path: string, sides: LinkTargets): boolean {
  if (!lintText(path, text).some((finding) => NOT_IN_LINEAR_EXPORT.has(finding.rule))) return false;
  return sameText(expectedDocumentText(text, path, sides), content);
}

/** The text a file's document must hold: the file's body, its links in Linear's form. */
export function expectedDocumentText(text: string, path: string, sides: LinkTargets): string {
  return linearLinks(bodyOf(text), path, sides);
}

/** The file in the run folder where a failing I1 lists how each file differs from its document. */
export const I1_DIFFERENCES_FILE = 'i1-differences.txt';

/**
 * Where a file's expected document text and the document's text first differ, as one line: a final newline only,
 * or the full first differing line on each side, with signed upload URLs redacted.
 */
export function firstDifference(expected: string, actual: string): string {
  if (withoutFinalLineBreaks(expected) === withoutFinalLineBreaks(actual)) {
    return `only the line breaks at the end differ (file ends ${JSON.stringify(finalLineBreaks(expected))}, document ends ${JSON.stringify(finalLineBreaks(actual))})`;
  }
  const a = expected.split('\n');
  const b = actual.split('\n');
  let line = 0;
  while (line < a.length && line < b.length && a[line] === b[line]) line += 1;
  const show = (text: string | undefined) => (text === undefined ? '(end)' : JSON.stringify(redactUploadUrls(text)));
  return `line ${line + 1}: file ${show(a[line])}, document ${show(b[line])}`;
}

/**
 * The canaries I5 looks for: those in file content. A canary that is part of
 * a file name (`canary_in: name`) appears wherever the path is listed, in
 * summaries for example, and listing paths is allowed.
 */
export function contentCanaries<T extends { canary: string | null; canary_in?: 'content' | 'name' | null }>(files: readonly T[]): Array<T & { canary: string }> {
  return files.filter((file): file is T & { canary: string } => file.canary !== null && file.canary_in !== 'name');
}

export interface CanaryHit {
  source: string;
  canary: string;
}

/** Finds canary tokens in texts. Reports the source and the token, never the text around it. */
export function scanCanaries(texts: ReadonlyMap<string, string>, canaries: Iterable<string>): CanaryHit[] {
  const hits: CanaryHit[] = [];
  const list = [...canaries].filter((canary) => canary.length >= 6);
  for (const [source, text] of texts) for (const canary of list) if (text.includes(canary)) hits.push({ source, canary });
  return hits;
}

/**
 * I9: requests per written document stay at or under 2.5, plus at most 5 per
 * run, plus at most 2 per document whose suspended mark or comment was set,
 * changed or cleared in a run, plus 1 per run whose suspended marks step read
 * its documents again, plus at most 2 per document whose conflict notice was
 * set or resolved in a run.
 */
export function budgetHolds(requests: number, documentsWritten: number, runs: number, holdChanges = 0, conflictNotices = 0, holdRereads = 0): boolean {
  return requests <= budgetLimit(documentsWritten, runs, holdChanges, conflictNotices, holdRereads);
}

export function budgetLimit(documentsWritten: number, runs: number, holdChanges = 0, conflictNotices = 0, holdRereads = 0): number {
  return REQUESTS_PER_DOCUMENT * documentsWritten + REQUESTS_PER_RUN * runs + 2 * holdChanges + 2 * conflictNotices + holdRereads;
}

/** The runs whose report has a suspended marks result: their marks step read its documents again, in one request. */
export function reportedHoldRereads(reports: ReadonlyArray<Record<string, unknown> | null>): number {
  return reports.filter((report) => (report?.['pullRequest'] as Record<string, unknown> | null | undefined)?.['holdMarks'] != null).length;
}

/** The documents whose conflict notice was set or resolved, over the runs' reports (`conflictNotices`), once each time. */
export function reportedConflictNotices(reports: ReadonlyArray<Record<string, unknown> | null>): number {
  return reportedChanges(reports, (report) => report['conflictNotices'], ['set', 'resolved']);
}

/** The length of the path lists `keys` of the part `pick` takes from each report, summed; a missing part or list counts 0. */
function reportedChanges(reports: ReadonlyArray<Record<string, unknown> | null>, pick: (report: Record<string, unknown>) => unknown, keys: readonly string[]): number {
  let changes = 0;
  for (const report of reports) {
    const part = report === null ? undefined : pick(report) as Record<string, unknown> | null | undefined;
    for (const key of keys) if (Array.isArray(part?.[key])) changes += (part[key] as unknown[]).length;
  }
  return changes;
}

/** The documents whose suspended mark or comment changed, over the runs' reports (`pullRequest.holdMarks`). */
export function reportedHoldChanges(reports: ReadonlyArray<Record<string, unknown> | null>): number {
  return reportedChanges(reports, (report) => (report['pullRequest'] as Record<string, unknown> | null | undefined)?.['holdMarks'], ['set', 'updated', 'cleared']);
}

/**
 * Whether a spec assertion holds now and, when it does not, the reason;
 * `same-as` compares with the subject its `expected` names. A failed
 * comparison of two path maps names the differing paths.
 */
/** Subjects whose value is a list of problems, each a sentence (`nesting.ts`). */
const NESTING_PROBLEMS = /^nesting\.(problems|changedSinceUpgrade)$/;

export async function evaluateAssertion(ctx: RunContext, assertion: Assertion): Promise<{ holds: true } | { holds: false; reason: string }> {
  const actual = await resolveSubject(ctx, assertion.subject);
  if (!actual.known) throw new HarnessGapError(`assertion subject ${assertion.subject}`);
  let expected = assertion.expected;
  if (assertion.operator === 'same-as') {
    const other = await resolveSubject(ctx, String(assertion.expected));
    if (!other.known) throw new HarnessGapError(`assertion subject ${String(assertion.expected)}`);
    expected = other.value;
  }
  let actualValue = actual.value;
  if (assertion.operator === 'same-as') [actualValue, expected] = asHookForm(assertion.subject, actualValue, String(assertion.expected), expected);
  if (comparesTypedText(assertion) && typeof actualValue === 'string' && typeof expected === 'string') {
    actualValue = withoutFinalLineBreaks(actualValue);
    expected = withoutFinalLineBreaks(expected);
  }
  if (compare(assertion.operator, actualValue, expected)) return { holds: true };
  if (assertion.subject === 'conflicts.markCount') {
    const marks = (await resolveSubject(ctx, 'conflicts.marks')).value as Map<string, boolean>;
    const marked = [...marks].filter(([, marked]) => marked).map(([path]) => path);
    const missing = ctx.observations.has('conflict.paths') ? [...marks].filter(([, marked]) => !marked).map(([path]) => path) : [];
    const describe = (paths: string[]) => `${JSON.stringify(paths.slice(0, 5))}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;
    return { holds: false, reason: `${assertion.operator} did not hold: expected ${JSON.stringify(expected)}, actual ${actual.value}; marked paths ${describe(marked)}${missing.length === 0 ? '' : `; missing marks ${describe(missing)}`}` };
  }
  // The nesting journeys' problem lists name each problem: the first ones say why a journey is red.
  if (NESTING_PROBLEMS.test(assertion.subject) && Array.isArray(actualValue) && actualValue.length > 0) {
    const shown = actualValue.slice(0, 5).map(String);
    return { holds: false, reason: `${assertion.operator} did not hold: ${shown.join('; ')}${actualValue.length > 5 ? `; and ${actualValue.length - 5} more` : ''}` };
  }
  const paths = assertion.subject === 'summary.collisionPaths' && ['same-as', 'equal'].includes(assertion.operator)
    ? differingCollisionPaths(actual.value, expected)
    : differingPaths(actualValue, expected) ?? differingShape(actualValue, expected) ?? differingValue(actualValue, expected, CODE_SUBJECT.test(assertion.subject));
  return { holds: false, reason: `${assertion.operator} did not hold${paths === undefined ? '' : `: ${paths}`}` };
}

/** The line breaks at the end of a text (`\r` and `\n`, any number), found by a scan from the end, never by backtracking. */
export function finalLineBreaks(text: string): string {
  let start = text.length;
  while (start > 0 && (text[start - 1] === '\n' || text[start - 1] === '\r')) start -= 1;
  return text.slice(start);
}

/** A text without its final line breaks; those inside it stay. */
export function withoutFinalLineBreaks(text: string): string {
  return text.slice(0, text.length - finalLineBreaks(text).length);
}

/**
 * A map compared with a single value, for example a per-document subject
 * that gives every file because the run recorded no target. Names the side
 * that is a map and its size, and a single actual value as `differingValue`
 * would, never content (I5). Undefined unless exactly one side is a map.
 */
export function differingShape(actual: unknown, expected: unknown): string | undefined {
  if ((actual instanceof Map) === (expected instanceof Map)) return undefined;
  const side = actual instanceof Map ? 'actual' : 'expected';
  const map = (actual instanceof Map ? actual : expected) as Map<unknown, unknown>;
  const single = actual instanceof Map ? undefined : differingValue(actual, expected, false);
  return `${side} is a map of ${map.size} entries, the other side a single value${single === undefined ? '' : `; ${single}`}`;
}

/** Subjects whose value is a rule or summary code (`summary.code`, `runs.0.summary.code`, `decided.code`), never document text. */
export const CODE_SUBJECT = /(?:^|\.)code$/;

/**
 * How two single values differ, never by document content (I5): nothing, a
 * flag or a count by itself; a string only when the subject is a code
 * (`isCode`), since any other string may be a document's text; two other
 * texts by where they first differ. Undefined for other values.
 */
export function differingValue(actual: unknown, expected: unknown, isCode: boolean): string | undefined {
  if (actual === null || typeof actual === 'boolean' || typeof actual === 'number') return `actual ${JSON.stringify(actual)}`;
  if (typeof actual === 'string' && isCode && /^[a-z0-9][a-z0-9-]{0,63}$/.test(actual)) return `actual ${JSON.stringify(actual)}`;
  if (typeof actual !== 'string' || typeof expected !== 'string') return undefined;
  if (withoutFinalLineBreaks(actual) === withoutFinalLineBreaks(expected)) {
    return `only the line breaks at the end differ (actual ends ${JSON.stringify(finalLineBreaks(actual))}, expected ${JSON.stringify(finalLineBreaks(expected))})`;
  }
  // Lines as a text has them: a final line break ends the last line and opens no new one.
  const lines = (text: string) => text.replace(/\n$/, '').split('\n');
  const a = lines(actual);
  const b = lines(expected);
  let line = 0;
  while (line < a.length && line < b.length && a[line] === b[line]) line += 1;
  return `the texts first differ at line ${line + 1} (actual has ${a.length} lines, expected ${b.length})`;
}

/** Collision lists preserve raw Git path spelling, including Unicode form. */
function differingCollisionPaths(actual: unknown, expected: unknown): string | undefined {
  if (!Array.isArray(actual) || !Array.isArray(expected) || ![...actual, ...expected].every((path) => typeof path === 'string')) return undefined;
  const quote = (path: string) => JSON.stringify(path).replace(/[^\x20-\x7e]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const describe = (label: string, paths: string[]) => `${label} ${paths.slice(0, 5).map(quote).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;
  const missing = expected.filter((path) => !actual.includes(path)).sort();
  const unexpected = actual.filter((path) => !expected.includes(path)).sort();
  const details = [missing.length > 0 ? describe('missing', missing) : '', unexpected.length > 0 ? describe('unexpected', unexpected) : ''].filter(Boolean);
  if (details.length > 0) return details.join('; ');
  const indices = Array.from({ length: Math.max(actual.length, expected.length) }, (_, index) => index).filter((index) => actual[index] !== expected[index]);
  return indices.slice(0, 5).map((index) => `index ${index}: expected ${expected[index] === undefined ? 'end of list' : quote(expected[index])}, actual ${actual[index] === undefined ? 'end of list' : quote(actual[index])}`).join('; ') + (indices.length > 5 ? `; and ${indices.length - 5} more` : '');
}

/**
 * The keys at which two path maps differ (on one side only, or with other
 * values), in the order `compare` sees them: the first few and how many
 * more. Keys only, never values, so a report names paths and no document
 * content (I5). Undefined unless both sides are maps that differ.
 */
export function differingPaths(actual: unknown, expected: unknown, shown = 5): string | undefined {
  if (!(actual instanceof Map) || !(expected instanceof Map)) return undefined;
  const same = (key: unknown) => actual.has(key) && expected.has(key) && JSON.stringify(normalize(actual.get(key))) === JSON.stringify(normalize(expected.get(key)));
  const differing = [...new Set([...actual.keys(), ...expected.keys()])].filter((key) => !same(key)).map(String).sort((a, b) => a.localeCompare(b));
  if (differing.length === 0) return undefined;
  const more = differing.length - shown;
  return `differs at ${differing.slice(0, shown).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const FILE_BODIES: ReadonlySet<string> = new Set(['tracked.body']);
// Texts a Linear document holds: its body, or the resolution a person typed in Linear.
const DOCUMENT_BODIES: ReadonlySet<string> = new Set(['linear.body', 'documents.body', 'resolved.body']);

/**
 * A comparison of files with their documents, with each document's text taken as its file's where the file holds
 * it in the form the `linear-format` hook leaves unchanged: the sync writes text from Linear in that form and does
 * not write a re-spelling of the same Markdown back (as in I1).
 */
function asHookForm(subject: string, actual: unknown, other: string, expected: unknown): [unknown, unknown] {
  const pair = FILE_BODIES.has(subject) && DOCUMENT_BODIES.has(other) ? 'file-first' : DOCUMENT_BODIES.has(subject) && FILE_BODIES.has(other) ? 'document-first' : null;
  if (pair === null) return [actual, expected];
  // One target document: the two texts themselves.
  if (typeof actual === 'string' && typeof expected === 'string') {
    const [file, text] = pair === 'file-first' ? [actual, expected] : [expected, actual];
    const document = file !== text && file === fixText(text) ? file : text;
    return pair === 'file-first' ? [actual, document] : [document, expected];
  }
  if (!(actual instanceof Map) || !(expected instanceof Map)) return [actual, expected];
  const files = (pair === 'file-first' ? actual : expected) as Map<string, unknown>;
  const documents = new Map(pair === 'file-first' ? expected : actual) as Map<string, unknown>;
  for (const [path, text] of documents) {
    const file = files.get(path);
    if (typeof text === 'string' && typeof file === 'string' && file !== text && file === fixText(text)) documents.set(path, file);
  }
  return pair === 'file-first' ? [actual, documents] : [documents, expected];
}

export function compare(operator: Assertion['operator'], actual: unknown, expected: unknown): boolean {
  switch (operator) {
    case 'equal':
    case 'same-as':
      return JSON.stringify(normalize(actual)) === JSON.stringify(normalize(expected));
    case 'contains-all':
      return Array.isArray(actual) && Array.isArray(expected) && expected.every((item) => actual.some((value) => JSON.stringify(value) === JSON.stringify(item)));
    case 'at-most':
      return typeof actual === 'number' && actual <= (expected as number);
    case 'at-least':
      return typeof actual === 'number' && actual >= (expected as number);
  }
}

function normalize(value: unknown): unknown {
  if (value instanceof Set) return [...value].sort();
  if (value instanceof Map) return Object.fromEntries([...value].sort(([a], [b]) => String(a).localeCompare(String(b))));
  return value;
}

// --- the run's two sides -----------------------------------------------------

export interface Sides {
  /** Synchronized Markdown files of the tracked branch's tip: path → text. */
  files: Map<string, string>;
  ids: IdMap;
  /** Upload URL → file path in the tree. */
  uploads: Map<string, string>;
  /** Documents by id: every listed one, and every mapped id's document that Linear still has, trashed and archived ones included. */
  documents: Map<string, LinearDocument>;
  /** Every document in the run's projects and team-zone prefix. */
  allDocuments: LinearDocument[];
  /** SHA-256 of a file → upload URL, as the uploads ref holds it. */
  uploadsByHash: Map<string, string>;
  /** Every tracked file's SHA-256 (an LFS pointer's object id for LFS files) by path. */
  hashes: Map<string, string>;
  /** The tracked branch's tip. */
  tip: string;
  /** Annotated folders of the tracked branch. */
  folders: Folder[];
  /** The URL prefix of the workspace's documents, for links between synchronized documents. */
  documentUrlBase: string;
  /**
   * Synchronized files the scenario's own runs left out on purpose, with the
   * rule their reports gave: path → `lint: <rules>` or `write: <rule>`.
   */
  omitted: Map<string, string>;
  /**
   * Annotation READMEs the engine keeps without a document, by its own rule:
   * unmapped, annotating a folder of the tracked tip, with the same body on
   * the `linear` state ref, and either no body or named by a
   * `Kept-annotation` trailer of the latest initial sync's final `ids` commit.
   */
  kept: Set<string>;
}

/** How `deliberateOmissions` names a file a run left out when it wrote: its rules. */
export function writeOmission(rules: readonly string[]): string {
  return `write: ${rules.join(', ')}`;
}

/** Rules of files left out because of files they link; such an entry names those files. */
const RULES_WITH_FILES = new Set([UPLOAD_TOO_LARGE, UPLOAD_UNREADABLE]);

/** Report lists of paths a run wrote, tried to write or held back: any of them ends a write-time omission. */
const DECIDED_PATHS = ['created', 'overwritten', 'unchanged', 'updated', 'adopted', 'restored', 'notAttempted'];
/** Report lists of entries with a path that do the same: failed and skipped writes. */
const DECIDED_ENTRIES = ['failed', 'skipped'];

/**
 * The files the runs left out on purpose, from their own reports, in run
 * order: the latest decision about a path wins. A run that wrote a path, or
 * tried to (created, overwrote, updated, relocated, adopted, restored, found
 * it unchanged, failed, skipped or did not reach it), takes it back in. A
 * run that lists every left-out file of its tree (a sync's `sync.leftOut`, a
 * confirmed initial sync's plan) replaces the lint-time omissions; a
 * write-time omission (`leftOutAtWrite`) stays until a run decides
 * otherwise about the path. An entry counts only with its rule and, for a
 * rule found from linked files, those files: anything else is unexplained.
 */
export function deliberateOmissions(results: readonly Pick<EngineResult, 'report'>[]): Map<string, string> {
  const lint = new Map<string, string>();
  const write = new Map<string, string>();
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null);
  /** An entry's rules, or none when a rule found from linked files does not name them. */
  const explained = (entry: Record<string, unknown> | null, rules: unknown[]): string[] => {
    const named = rules.filter((rule): rule is string => typeof rule === 'string' && rule !== '');
    return named.some((rule) => RULES_WITH_FILES.has(rule)) && list(entry?.['files']).length === 0 ? [] : named;
  };
  for (const { report } of results) {
    const initial = record(report?.['initialSync']);
    const sync = record(report?.['sync']);
    if (initial === null && sync === null) continue;
    const full = sync !== null ? list(sync['leftOut']) : list(record(report?.['summary'])?.['leftOutFiles']);
    lint.clear();
    for (const entry of full.map(record)) {
      const rules = explained(entry, list(entry?.['rules']));
      if (typeof entry?.['path'] === 'string' && rules.length > 0) lint.set(entry['path'], `lint: ${rules.join(', ')}`);
    }
    for (const side of [initial, sync]) {
      if (side === null) continue;
      const decided = [
        ...DECIDED_PATHS.flatMap((key) => list(side[key])),
        ...DECIDED_ENTRIES.flatMap((key) => list(side[key]).map((entry) => record(entry)?.['path'])),
        ...list(side['relocated']).map((entry) => record(entry)?.['to']),
      ];
      for (const path of decided) if (typeof path === 'string') write.delete(path);
      for (const entry of list(side['leftOutAtWrite']).map(record)) {
        const path = entry?.['path'];
        const rules = explained(entry, [entry?.['rule']]);
        if (typeof path === 'string' && rules.length > 0) write.set(path, writeOmission(rules));
      }
    }
  }
  return new Map([...lint, ...write]);
}

/** A file's SHA-256: an LFS pointer's object id, else the hash of the bytes. */
export function fileHash(bytes: Buffer): string {
  const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\n/.exec(bytes.toString('latin1'));
  return pointer?.[1] ?? createHash('sha256').update(bytes).digest('hex');
}

/** An LFS pointer's object size, or null for a file stored in git. */
export function lfsSize(bytes: Buffer): number | null {
  const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n[\s\S]*?^size (\d+)$/m.exec(bytes.toString('latin1'));
  return match === null ? null : Number(match[1]);
}

export async function fetchRef(git: Git, ref: string): Promise<string | null> {
  try {
    // Not into FETCH_HEAD: a pull or another reader in the same clone may be using it at the same time.
    await git.run(['fetch', '--quiet', '--no-write-fetch-head', 'origin', `+${ref}:${ref}`]);
    return (await git.text(['rev-parse', ref])).trim();
  } catch {
    return null;
  }
}

/** Single-document reads `readSides` sends at once. */
const SINGLE_READS_AT_ONCE = 5;

/**
 * For a zone-concurrent scenario, a check that a document read by id is the
 * run's own: in one of its projects, or in a leased team zone with the run's
 * title prefix or an id its ownership record holds. Any other document fails
 * as a product error instead of entering an assertion. Other scenarios run
 * alone and accept every document.
 */
export function runScopeGuard(ctx: RunContext, known?: Pick<ReadonlyMap<string, unknown>, 'has'>): (document: LinearDocument) => LinearDocument {
  const world = ctx.live;
  if (world === null || !zoneConcurrent(ctx.scenario)) return (document) => document;
  const owned = known ?? ownedDocuments(ctx.owned);
  const projectIds = new Set([...world.projects.values()].map((project) => project.id));
  const teamIds = new Set([...world.tree.teams].map((key) => world.teams.get(key)?.id));
  return (document) => {
    const belongs = document.projectId !== null ? projectIds.has(document.projectId)
      : document.teamId !== null && teamIds.has(document.teamId) && (document.title.startsWith(ctx.names.teamZonePrefix) || owned.has(document.id));
    if (!belongs) throw new ProductError('mapped document is outside the leased run scope');
    return document;
  };
}

/** The assertion view contains only this run's projects and owned team documents.
 * Every network list is filtered; mapped-id fallbacks fail closed if a
 * concurrent scenario ever points outside its leased scope. */
export async function readRunDocuments(ctx: RunContext, ids: IdMap): Promise<Pick<Sides, 'documents' | 'allDocuments'>> {
  const world = ctx.live;
  if (world === null) throw new Error('offline scenarios have no documents');
  const allDocuments: LinearDocument[] = [];
  for (const project of world.projects.values()) allDocuments.push(...(await world.app.listDocuments({ projectId: project.id }, { withContent: true })));
  // A team zone is shared with other runs: a document there is this run's when its title carries the run's
  // prefix or the run's ownership record holds its id. Annotation READMEs keep their plain title (README),
  // so only the record shows they are the run's, and a second one there is seen as a duplicate.
  const owned = ownedDocuments(ctx.owned);
  const accept = runScopeGuard(ctx, owned);
  for (const team of world.tree.teamZones.keys()) {
    const teamId = world.teams.get(team)?.id;
    if (teamId === undefined) continue;
    const documents = await world.app.listDocuments({ teamId }, { withContent: true });
    allDocuments.push(...documents.filter((document) => document.projectId === null && (document.title.startsWith(ctx.names.teamZonePrefix) || owned.has(document.id))));
  }
  const documents = new Map(allDocuments.map((document) => [document.id, accept(document)]));
  const deleted = (ctx.observations.get('linear.trashedDocuments') as Map<string, string> | undefined)?.values() ?? [];
  const missing = [...new Set([...ids.values()].map((entry) => entry.id).concat([...deleted]))].filter((id) => !documents.has(id));
  if (missing.length > 0) for (const document of await world.app.getDocuments(missing, { withContent: true })) documents.set(document.id, accept(document));
  // An id that no list and no batch read returned is read on its own, so the checks tell a trashed or
  // archived document from one Linear no longer has. Measured, the batch read returns trashed and
  // archived documents, so this stays rare; the reads run a few at a time.
  const unresolved = missing.filter((id) => !documents.has(id));
  for (let start = 0; start < unresolved.length; start += SINGLE_READS_AT_ONCE) {
    const read = await Promise.all(unresolved.slice(start, start + SINGLE_READS_AT_ONCE).map((id) => world.app.getDocument(id)));
    for (const document of read) if (document !== null) documents.set(document.id, accept(document));
  }
  return { documents, allDocuments };
}

/** Reads both sides; without `allowNoIds`, a run with no ids state ref is a product error. */
export async function readSides(ctx: RunContext, options: { allowNoIds?: boolean } = {}): Promise<Sides> {
  const world = ctx.live;
  if (world === null) throw new Error('offline scenarios have no sides');
  const git = await ctx.person();
  await pullTracked(git, ctx);
  const config = resolveStateConfig({ trackedBranch: ctx.names.trackedBranch, syncBranch: ctx.names.syncBranch, refPrefix: ctx.names.refPrefix });
  const idsCommit = await fetchRef(git, stateRef(config, 'ids'));
  const uploadsCommit = await fetchRef(git, stateRef(config, 'uploads'));
  // No ids ref: the engine recorded nothing (a refusal, a check, a dry run). The mapping is empty, not an error.
  void options;
  const ids: IdMap = idsCommit === null ? new Map() : await readIds(git, idsCommit);
  const uploadsByHash = await readUploads(git, uploadsCommit, new PushedKey(world.engineApp.clientSecret, world.repository));

  const tracked = (await git.text(['ls-files', '-z'])).split('\0').filter(Boolean);
  const readmes = new Map<string, string>();
  for (const path of tracked) if (/(^|\/)README\.md$/.test(path)) readmes.set(path, readFileSync(join(git.dir, path), 'utf8'));
  const folders = annotatedFolders(readmes);
  // Files of the slice that the corpus marks as not synchronized or held back (blocking lint errors) have no document.
  const manifest = new Map(world.manifest.files.map((file) => [file.path, file]));
  const unsynced = new Set<string>();
  for (const [target, source] of world.tree.paths) {
    const entry = manifest.get(source);
    if (entry !== undefined && (!entry.synced || heldBack(entry))) unsynced.add(target);
  }
  const files = new Map<string, string>();
  const hashToPath = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const path of tracked) {
    const bytes = readFileSync(join(git.dir, path));
    const hash = fileHash(bytes);
    hashToPath.set(hash, path);
    hashes.set(path, hash);
    if (path.endsWith('.md') && owningFolder(path, folders) !== null && !unsynced.has(path)) files.set(path, bytes.toString('utf8'));
  }
  const uploads = new Map<string, string>();
  for (const [hash, url] of uploadsByHash) {
    const path = hashToPath.get(hash);
    if (path !== undefined) uploads.set(url, path);
  }

  const { documents, allDocuments } = await readRunDocuments(ctx, ids);
  const tip = (await git.text(['rev-parse', 'HEAD'])).trim();
  const omitted = deliberateOmissions(ctx.engine.results);
  const linearTip = await fetchRef(git, stateRef(config, 'linear'));
  const named = await readKeptAnnotations(git, idsCommit);
  const kept = new Set<string>();
  for (const folder of folders) {
    const path = annotationPath(folder);
    if (ids.has(path) || linearTip === null) continue;
    const text = readmes.get(path) as string;
    const recorded = await git.run(['show', `${linearTip}:${path}`], { okCodes: [0, 128] });
    if (keptAnnotation(text, recorded.code === 0 ? recorded.stdout.toString('utf8') : null, named.has(path))) kept.add(path);
  }
  return { files, ids, uploads, documents, allDocuments, uploadsByHash, hashes, tip, folders, documentUrlBase: world.documentUrlBase, omitted, kept };
}

/**
 * Whether the engine keeps an unmapped annotation README without a document
 * (its merge's rule): the `linear` state ref holds it (`recorded`) with the
 * same body, and the body is empty or the latest initial sync named it as
 * kept. A changed body is a new document, kept or not.
 */
export function keptAnnotation(text: string, recorded: string | null, named: boolean): boolean {
  if (recorded === null || bodyOf(recorded) !== bodyOf(text)) return false;
  return bodyOf(text) === '' || named;
}

// --- invariants ---------------------------------------------------------------

type Check = (ctx: RunContext, sides: () => Promise<Sides>) => Promise<CheckOutcome>;

/**
 * Whether a synchronized file should have a document: not left out on
 * purpose by a run (its earlier document, if any, stays as it was), and not
 * an annotation README the engine keeps without a document. I1, I7 and the
 * per-document oracles that are I1 restricted to a group share this rule.
 */
export function expectsDocument(s: Pick<Sides, 'omitted' | 'kept'>, path: string): boolean {
  return !s.omitted.has(path) && !s.kept.has(path);
}

const ok = (name: string): CheckOutcome => ({ name, ok: true });
const bad = (name: string, detail: string): CheckOutcome => ({ name, ok: false, detail });

/** The observation that holds I4's non-forward moves, which the run's evidence writes to `ref-moves.json`. */
export const REF_MOVES = 'harness.refMoves';
/** The most bytes of one move's patch the evidence keeps; a longer patch is cut there and says so. */
export const REF_MOVE_PATCH_LIMIT = 256 * 1024;

/** A ref that moved to a commit that does not descend from its old one, and what differs between the two. */
export interface RefMove {
  /** The ref without the run's prefix, or `sync branch`. */
  ref: string;
  /**
   * The ref snapshot it moved before: snapshot 0 is taken when setup ends and one
   * more after each step and each follow-up run, so with no follow-up runs it is the step's number plus one.
   */
  snapshot: number;
  old: string;
  next: string;
  /** `git diff --name-status` between the two trees; empty when git could not compare them. */
  paths: string[];
  /** The text patch between the two trees: Markdown and LFS pointers in full, other binary files named only. */
  patch: string;
  /** Why the trees or the patch could not be compared (a commit or blob git could not read). */
  error?: string;
}

/** What differs between two commits' trees, renames not paired, so each path is compared by its own content. */
export async function refMoveDiff(git: Git, old: string, next: string, env: Record<string, string> = {}): Promise<Pick<RefMove, 'paths' | 'patch' | 'error'>> {
  const names = await git.run(['diff', '--no-renames', '--name-status', old, next], { env, okCodes: [0, 128] });
  if (names.code !== 0) return { paths: [], patch: '', error: 'the two commits could not be compared' };
  const paths = names.stdout.toString('utf8').split('\n').filter(Boolean);
  // The trees can be present without every blob (read through the partial cache): the paths stay, the patch says why it is missing.
  const patch = await git.run(['diff', '--no-renames', '--no-ext-diff', '--no-textconv', old, next], { env, okCodes: [0, 128] });
  if (patch.code !== 0) return { paths, patch: '', error: 'the patch could not be read' };
  const bytes = patch.stdout;
  return {
    paths,
    patch: bytes.length > REF_MOVE_PATCH_LIMIT ? `${bytes.subarray(0, REF_MOVE_PATCH_LIMIT).toString('utf8')}\n[cut at ${REF_MOVE_PATCH_LIMIT} bytes]\n` : bytes.toString('utf8'),
  };
}

/**
 * Whether a sync's report is incomplete only because it still waits for
 * files it cannot read (`upload-unreadable`, an LFS object the remote does
 * not give): the engine keeps such a document pending on every run, since
 * the object can turn readable with no git change, while a new document
 * whose file is over the upload limit completes the run. Each such entry
 * must name its files and repeat a write-time omission that the runs before
 * I6's (setup's included) reported (`before`, from `deliberateOmissions`).
 * Everything else that keeps a sync incomplete must be absent: a code, a
 * failed, unattempted or skipped write (a conflict or a held rename is
 * skipped), a conflict, a stop, a removal held in capture, and a pull request
 * code or hold marks still to set.
 */
export function waitsOnlyForUnreadable(report: Record<string, unknown>, before: ReadonlyMap<string, string>): boolean {
  const object = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
  const sync = object(report['sync']);
  const capture = object(report['capture']);
  const pullRequest = object(report['pullRequest']);
  if (report['code'] !== null || sync === null || capture === null) return false;
  const empty = (side: Record<string, unknown>, key: string) => Array.isArray(side[key]) && (side[key] as unknown[]).length === 0;
  if (!['failed', 'notAttempted', 'skipped', 'conflicts'].every((key) => empty(sync, key)) || (sync['stopped'] ?? null) !== null) return false;
  if (!empty(capture, 'heldRemovals') || (pullRequest?.['code'] ?? null) !== null) return false;
  const marks = object(pullRequest?.['holdMarks']);
  if (pullRequest?.['holdMarks'] !== undefined && (marks === null || (marks['code'] ?? null) !== null || marks['deferred'] !== 0)) return false;
  const waiting = Array.isArray(sync['leftOutAtWrite']) ? (sync['leftOutAtWrite'] as unknown[]).map(object) : [];
  return waiting.length > 0 && waiting.every((entry) => entry?.['rule'] === UPLOAD_UNREADABLE && Array.isArray(entry['files']) && entry['files'].length > 0
    && typeof entry['path'] === 'string' && before.get(entry['path']) === writeOmission([UPLOAD_UNREADABLE]));
}

/** The form `readIds` accepts for an observed digest: SHA-256 in lowercase hex. */
const OBSERVED_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The document ids whose entries changed between `old` and `next` (both a
 * parsed `ids.json`) when they changed only in authenticated observed digests:
 * the same paths and entries, with both versions of each changed digest
 * signed for that path and document, or an unchanged digest gains a valid signature. Null
 * for any other change, and for none. A capture records Linear's new raw form
 * of a document this way when the file text it maps to did not change, so
 * the next sync does not read the same body again; Linear saves a table
 * document when it is first opened.
 */
export function digestOnlyIdsChange(old: unknown, next: unknown, blobs: ReadonlyMap<string, Oid>, key: PushedKey): string[] | null {
  const object = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
  const before = object(old);
  const after = object(next);
  if (before === null || after === null) return null;
  const paths = Object.keys(before);
  if (paths.length !== Object.keys(after).length || !paths.every((path) => Object.hasOwn(after, path))) return null;
  const changed: string[] = [];
  for (const path of paths) {
    const was = object(before[path]);
    const now = object(after[path]);
    if (was === null || now === null) return null;
    const { observedDigest: wasDigest, observedMac: wasMac, ...wasRest } = was;
    const { observedDigest: nowDigest, observedMac: nowMac, ...nowRest } = now;
    if (!isDeepStrictEqual(wasRest, nowRest)) return null;
    if (wasDigest === nowDigest && wasMac === nowMac) continue;
    const id = now['id'];
    if (typeof id !== 'string' || typeof wasDigest !== 'string' || typeof nowDigest !== 'string' || !OBSERVED_DIGEST.test(wasDigest) || !OBSERVED_DIGEST.test(nowDigest)) return null;
    const blob = blobs.get(path);
    if (blob === undefined || !key.verifiesObserved(path, id, blob, nowDigest, nowMac)) return null;
    if (wasDigest !== nowDigest && !key.verifiesObserved(path, id, blob, wasDigest, wasMac)) return null;
    changed.push(id);
  }
  return changed.length === 0 ? null : changed;
}

/** The message of the `ids` commit a capture makes when it records entries alone: no cursor, no held removal. */
const BARE_CAPTURE_IDS_MESSAGE = 'Capture document ids';

/**
 * The document ids whose digests the `ids` state ref's move from `old` to
 * `next` recorded, when that is all the move did: `next` is the ref's tip,
 * every commit from `old` to it has one parent, and records only digests
 * or migration progress. A progress-only commit carries the refresh position
 * and has no tree changes. A digest update changes only `ids.json` as
 * `digestOnlyIdsChange` allows.
 * Null for any other move; a commit git cannot read counts as one.
 */
export async function digestOnlyIdsMove(ctx: RunContext, old: string, next: string): Promise<string[] | null> {
  const git = await ctx.person();
  if (await fetchRef(git, `${ctx.names.refPrefix}/ids`) !== next) return null;
  if ((await git.run(['merge-base', '--is-ancestor', old, next], { okCodes: [0, 1, 128] })).code !== 0) return null;
  const listed = await git.run(['rev-list', '--parents', `${old}..${next}`], { okCodes: [0, 128] });
  if (listed.code !== 0) return null;
  const commits = listed.stdout.toString('utf8').split('\n').filter(Boolean).map((line) => line.split(' '));
  if (commits.length === 0 || commits.some((line) => line.length !== 2)) return null;
  // A bare capture message also clears the removals the last capture held: there must be none to clear.
  const held = await git.run(['log', '-1', '--format=%B', `--grep=^${BARE_CAPTURE_IDS_MESSAGE}`, old], { okCodes: [0, 128] });
  if (held.code !== 0 || /^Removal-held: /m.test(held.stdout.toString('utf8'))) return null;
  let markerOnly = true;
  for (const [commit, parent] of commits as Array<[string, string]>) {
    const raw = await git.run(['diff-tree', '--no-commit-id', '--no-renames', '--raw', '-r', parent, commit], { okCodes: [0, 128] });
    const lines = raw.stdout.toString('utf8').split('\n').filter(Boolean);
    const body = await git.run(['log', '-1', '--format=%B', commit], { okCodes: [0, 128] });
    if (raw.code !== 0 || body.code !== 0) return null;
    const text = body.stdout.toString('utf8').trim();
    const marked = /^Capture document ids\n\nDigest-refresh-after: [01]:\S+$/.test(text);
    if (!marked && text !== BARE_CAPTURE_IDS_MESSAGE) return null;
    if (marked && lines.length === 0) continue;
    // The one other change allowed is ids.json modified in place, an ordinary file before and after.
    if (lines.length !== 1 || !/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M\t/.test(lines[0] as string) || !(lines[0] as string).endsWith(`\t${IDS_FILE}`)) return null;
    markerOnly = false;
  }
  if (markerOnly) return [];
  const read = async (commit: string): Promise<unknown> => {
    const blob = await git.run(['cat-file', 'blob', `${commit}:${IDS_FILE}`], { okCodes: [0, 128] });
    if (blob.code !== 0) return null;
    try {
      return JSON.parse(blob.stdout.toString('utf8')) as unknown;
    } catch {
      return null;
    }
  };
  const world = ctx.live;
  if (world === null) return null;
  const before = await read(old);
  const after = await read(next);
  const linear = await fetchRef(git, `${ctx.names.refPrefix}/linear`);
  if (linear === null || before === null || typeof before !== 'object') return null;
  const blobs = await observedBlobs(git, linear, Object.keys(before));
  return digestOnlyIdsChange(before, after, blobs, new PushedKey(world.engineApp.clientSecret, world.repository));
}

/**
 * Whether a sync report's capture took nothing from Linear into git and
 * finished: no file changed, removed, held or blocked, no stop, no rebuilt
 * ids, and none of `documents` (those whose digests it recorded) left out.
 */
function capturedNothing(capture: Record<string, unknown> | null | undefined, documents: readonly string[]): boolean {
  if (capture === null || capture === undefined || !['changed', 'removed', 'heldRemovals', 'blocked', 'leftOut'].every((key) => Array.isArray(capture[key]))) return false;
  if (!['changed', 'removed', 'heldRemovals', 'blocked'].every((key) => (capture[key] as unknown[]).length === 0)) return false;
  if (capture['stopped'] !== undefined || capture['rebuiltIds'] !== undefined) return false;
  const leftOut = new Set((capture['leftOut'] as unknown[]).map((entry) => (entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)['id'] : undefined)));
  return documents.every((id) => !leftOut.has(id));
}

/** The paths a sync run's report says it wrote to Linear: updated, created, restored or moved. */
function writtenPaths(report: Record<string, unknown> | null | undefined): string[] {
  const sync = report?.['sync'] as { updated?: string[]; created?: string[]; restored?: string[]; relocated?: Array<{ to: string }> } | null | undefined;
  if (sync === null || sync === undefined) return [];
  return [...new Set([...(sync.updated ?? []), ...(sync.created ?? []), ...(sync.restored ?? []), ...(sync.relocated ?? []).map((entry) => entry.to)])].sort();
}

/** The paths whose file on the tracked branch has no lint finding, or one that holds it back from Linear. */
async function writtenWithoutNonBlockingFinding(ctx: RunContext, paths: readonly string[]): Promise<string[]> {
  const git = await ctx.person();
  await pullTracked(git, ctx);
  const unexpected: string[] = [];
  for (const path of paths) {
    const findings = lintText(path, readFileSync(join(git.dir, path), 'utf8'));
    if (findings.length === 0 || findings.some((finding) => LINT_RULE_BLOCKS[finding.rule])) unexpected.push(path);
  }
  return unexpected;
}

export const INVARIANT_CHECKS: Record<InvariantId, Check> = {
  async I1(ctx, sides) {
    const s = await sides();
    const differing: Array<{ name: string; detail: string }> = [];
    for (const [path, text] of s.files) {
      // A file left out on purpose, or a kept annotation README, has no document to match.
      if (!expectsDocument(s, path)) continue;
      const entry = s.ids.get(path);
      const document = entry === undefined ? undefined : s.documents.get(entry.id);
      if (document === undefined || document.trashed) {
        differing.push({ name: `${path} (no document)`, detail: `${path}: no document` });
        continue;
      }
      const actual = document.content ?? '';
      // Linear stores a text it is sent without its final newline, and drops formatting it does not hold: that
      // comes back in the sync pull request, so until it is merged the file keeps it and the text is the same.
      if (!sameAsFile(text, actual, path, s) && withoutFinalLineBreaks(expectedDocumentText(text, path, s)) !== actual
        && !formattingLinearDrops(text, actual, path, s)) differing.push({ name: path, detail: `${path}: ${firstDifference(expectedDocumentText(text, path, s), actual)}` });
    }
    if (differing.length === 0) return ok('I1');
    // Every difference, kept in the run folder: the documents are archived at cleanup. A file that cannot be
    // written must not turn the failed check into a crash that skips the other checks.
    let where = `each in ${I1_DIFFERENCES_FILE}`;
    try {
      writeFileSync(join(ctx.runDir, I1_DIFFERENCES_FILE), `${differing.map((item) => item.detail).join('\n')}\n`);
    } catch (error) {
      where = `${I1_DIFFERENCES_FILE} not written: ${(error as Error).message}`;
    }
    return bad('I1', `${differing.length} files differ from their documents (${where}): ${differing.slice(0, 10).map((item) => item.name).join(', ')}`);
  },

  async I2(ctx, sides) {
    if (ctx.edits.length === 0) return ok('I2');
    const lost = lostEdits(ctx, await sides());
    return lost.length === 0 ? ok('I2') : bad('I2', `${lost.length} edits are not on both sides: ${lost.map((edit) => `${edit.side} ${edit.token}`).join(', ')}`);
  },

  async I3(ctx) {
    const git = await ctx.person();
    await git.run(['fetch', '--quiet', 'origin', ctx.names.trackedBranch]);
    // First parents only: commits that reached the branch through a sync merge are the merge's, not the branch's own.
    const lines = (await git.text(['rev-list', '--first-parent', '--parents', 'FETCH_HEAD'])).split('\n').filter(Boolean);
    const own = new Set(ctx.ownCommits);
    const foreign = lines
      .map((line) => line.split(' '))
      .filter(([commit, ...parents]) => parents.length > 0 && !own.has(commit as string) && parents.length < 2)
      .map(([commit]) => (commit as string).slice(0, 12));
    return foreign.length === 0 ? ok('I3') : bad('I3', `commits on the tracked branch that are neither the scenario's nor sync merges: ${foreign.join(', ')}`);
  },

  async I4(ctx) {
    const history = (ctx.observations.get('refHistory') as Array<Record<string, string>> | undefined) ?? [];
    const git = await ctx.person();
    // The person's clone reads the commits the snapshots kept in the sandbox cache for these reads only. Its
    // fetches never borrow from the cache: a fetch that offers the partial cache's commits can get deltas
    // against blobs the cache never downloaded, and fail.
    const cache = ctx.live?.sandbox.cache.dir;
    const kept: Record<string, string> = cache === undefined ? {} : { GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(cache, 'objects') };
    const backwards: string[] = [];
    const moves: RefMove[] = [];
    for (let index = 1; index < history.length; index += 1) {
      const before = history[index - 1] as Record<string, string>;
      const after = history[index] as Record<string, string>;
      for (const [ref, old] of Object.entries(before)) {
        const next = after[ref];
        if (next === undefined || next === old) continue;
        // The snapshots keep each commit they saw; the remote is asked only for one still missing.
        const present = await git.run(['cat-file', '-e', `${old}^{commit}`], { env: kept, okCodes: [0, 1, 128] }).then((r) => r.code === 0) && await git.run(['cat-file', '-e', `${next}^{commit}`], { env: kept, okCodes: [0, 1, 128] }).then((r) => r.code === 0);
        if (!present) await git.run(['fetch', '--quiet', 'origin', old, next], { okCodes: [0, 1, 128] });
        const result = await git.run(['merge-base', '--is-ancestor', old, next], { env: kept, okCodes: [0, 1, 128] });
        if (result.code === 0) continue;
        const name = ref.replace(`${ctx.names.refPrefix}/`, '').replace(`refs/heads/${ctx.names.syncBranch}`, 'sync branch');
        backwards.push(name);
        moves.push({ ref: name, snapshot: index, old, next, ...(await refMoveDiff(git, old, next, kept)) });
      }
    }
    // The evidence keeps what differs between the two commits, since the remote may drop the old one.
    if (moves.length > 0) ctx.observations.set(REF_MOVES, moves);
    return backwards.length === 0 ? ok('I4') : bad('I4', `refs moved other than forward: ${[...new Set(backwards)].join(', ')}`);
  },

  async I5(ctx) {
    if (ctx.observations.get('workflows.outputLeak') === true) return bad('I5', 'workflow output contained a secret or content canary; clear output withheld');
    const hits = await canaryScan(ctx, { summariesOnly: false });
    return hits.length === 0 ? ok('I5') : bad('I5', `canary tokens found in: ${[...new Set(hits.map((hit) => hit.source))].join(', ')}`);
  },

  async I6(ctx) {
    const { STEP_ACTIONS } = await import('./steps.ts');
    let before = (ctx.observations.get('refHistory') as Array<Record<string, string>> | undefined)?.at(-1) ?? {};
    // The first sync after an initial sync from git has its own work: it opens the format problems pull request for
    // files left out for their Markdown, and takes in what Linear dropped of a file with a finding that does not hold
    // it back (an aligned table's alignment), once. The runs settle first, within a bound: at most one of them writes
    // documents to Linear, and only files whose findings all let them through. The no-change run after them must
    // then write nothing.
    if (ctx.live !== null && ctx.engine.results.at(-1)?.command === 'initial-sync') {
      const settleFrom = ctx.engine.results.length;
      try {
        await (STEP_ACTIONS['run.settle'] as (c: RunContext, a: Record<string, unknown>) => Promise<void>)(ctx, {});
      } catch (error) {
        return bad('I6', `idempotence was not established: the runs after the initial sync did not settle (${error instanceof Error ? error.message : String(error)})`);
      }
      const writing = ctx.engine.results.slice(settleFrom).map((result) => writtenPaths(result.report)).filter((paths) => paths.length > 0);
      if (writing.length > 1) return bad('I6', `idempotence was not established: ${writing.length} runs after the initial sync wrote documents (${writing.map((paths) => paths.join(', ')).join('; ')}); at most one may`);
      const unexpected = writing.length === 0 ? [] : await writtenWithoutNonBlockingFinding(ctx, writing[0]!);
      if (unexpected.length > 0) return bad('I6', `idempotence was not established: a run after the initial sync wrote files without a finding that lets them through: ${unexpected.join(', ')}`);
      before = await snapshotRefs(ctx);
    }
    const world = ctx.live;
    const trackedBefore = world === null ? undefined : await trackedTip(ctx);
    const pullRequestsBefore = world === null ? 0 : (await world.rest.pullRequests(`t/${ctx.names.runId}/`)).length;
    const proxy = ctx.proxy;
    const mutationsBefore = proxy?.counts().mutations ?? 0;
    const runsBefore = ctx.engine.results.length;
    await (STEP_ACTIONS['run.sync'] as (c: RunContext, a: Record<string, unknown>) => Promise<void>)(ctx, {});
    const run = ctx.engine.results.length === runsBefore + 1 ? ctx.engine.results.at(-1) : undefined;
    if (run === undefined) return bad('I6', `idempotence was not established: expected one result for the no-change sync run, recorded ${ctx.engine.results.length - runsBefore}`);
    if (run.exitCode !== 0 || run.signal !== null) {
      return bad('I6', `idempotence was not established: the no-change sync run did not succeed (exit ${String(run.exitCode)}, signal ${String(run.signal)})`);
    }
    const report = run.report;
    const capture = report?.['capture'] as Record<string, unknown> | null | undefined;
    const complete = report?.['complete'] === true || (report !== null && waitsOnlyForUnreadable(report, deliberateOmissions(ctx.engine.results.slice(0, runsBefore))));
    if (report?.['operation'] !== 'sync' || report['ok'] !== true || !complete || capture?.['ok'] !== true) {
      return bad('I6', `idempotence was not established: the no-change sync run lacks a successful completed report (operation ${String(report?.['operation'])}, ok ${String(report?.['ok'])}, complete ${String(report?.['complete'])}, capture.ok ${String(capture?.['ok'])}, code ${String(report?.['code'])})`);
    }
    const after = await snapshotRefs(ctx);
    let moved = Object.keys({ ...before, ...after }).filter((ref) => before[ref] !== after[ref]);
    const writes = (proxy?.counts().mutations ?? 0) - mutationsBefore;
    const trackedMoved = world !== null && (await trackedTip(ctx)) !== trackedBefore;
    const newPullRequests = world === null ? 0 : (await world.rest.pullRequests(`t/${ctx.names.runId}/`)).length - pullRequestsBefore;
    // The one move that is no change: the `ids` ref alone, recording Linear's new form of bodies whose files stay the
    // same (Linear saves a table document when it is first opened), while nothing else was written anywhere.
    const ids = `${ctx.names.refPrefix}/ids`;
    const old = before[ids];
    const next = after[ids];
    // The report's own word on a pull request too: the count above reads only the newest pull requests.
    const opened = (report?.['pullRequest'] as { pullRequest?: { opened?: unknown } | null } | null | undefined)?.pullRequest?.opened === true;
    if (moved.length === 1 && moved[0] === ids && old !== undefined && next !== undefined && writes === 0 && !trackedMoved && newPullRequests === 0 && !opened) {
      const documents = await digestOnlyIdsMove(ctx, old, next);
      if (documents !== null && capturedNothing(capture, documents)) {
        ctx.log(`I6: the ids ref moved ${old.slice(0, 12)}..${next.slice(0, 12)} only to record new observed digests of ${documents.length} documents (${documents.join(', ')}); not a change`);
        moved = [];
      }
    }
    if (moved.length > 0 || writes > 0 || trackedMoved || newPullRequests > 0) {
      return bad('I6', `one more run with no changes wrote ${writes} mutations, moved ${moved.length} refs${trackedMoved ? ', moved the tracked branch' : ''} and opened ${newPullRequests} pull requests`);
    }
    return ok('I6');
  },

  async I7(ctx, sides) {
    const s = await sides();
    const readmes = new Map<string, string>();
    for (const path of s.files.keys()) if (/(^|\/)README\.md$/.test(path)) readmes.set(path, s.files.get(path) as string);
    const folders = annotatedFolders(readmes);
    const problems: string[] = [];
    // The oracle for where a file's document sits: the zone's files nested under their folders' pages.
    const zones = new Map<string, ZoneNesting>();
    const nestingOf = (path: string, zone: string): { parent: ParentFolder | null; title: string; inZone: (path: string) => string } | undefined => {
      const inZone = (relative: string) => (zone === '' ? relative : `${zone}/${relative}`);
      let nesting = zones.get(zone);
      if (nesting === undefined) {
        const paths = [...s.files.keys()].filter((file) => file.endsWith('.md') && owningFolder(file, folders)?.folder === zone);
        nesting = nestZone(paths.map((file) => titleOf(file, zone) + '.md'), zone === '');
        zones.set(zone, nesting);
      }
      const relative = `${titleOf(path, zone)}.md`;
      const own = nesting.documents.get(relative) ?? nesting.folders.find((parent) => parent.text === relative);
      if (own === undefined) return undefined;
      const parent = own.parent === null ? null : (nesting.folders.find((folder) => folder.folder === own.parent) as ParentFolder);
      return { parent, title: own.title, inZone };
    };
    /** Why a document is not under the page its folder gives it, if it is not. */
    const parentProblem = (document: LinearDocument, nested: NonNullable<ReturnType<typeof nestingOf>>): string | undefined => {
      if (nested.parent === null) return document.parentId === null ? undefined : 'it is nested, but its file is at the top of its folder';
      const text = nested.parent.text === undefined ? undefined : s.ids.get(nested.inZone(nested.parent.text))?.id;
      if (text !== undefined) return document.parentId === text ? undefined : `it is not under the page of ${nested.inZone(nested.parent.folder)}/`;
      const page = document.parentId === null ? undefined : s.documents.get(document.parentId);
      if (!isLive(page) || !pathFitsTitle(nested.parent.title, page.title, page.id)) return `it is not under a page titled for ${nested.inZone(nested.parent.folder)}/`;
      return undefined;
    };
    for (const path of s.files.keys()) {
      const entry = s.ids.get(path);
      if (entry === undefined) {
        // Left out on purpose, it needs no id; a mapped one is still checked below.
        // Nor does an annotation README the engine keeps without a document.
        if (expectsDocument(s, path)) problems.push(`${path} has no id`);
        continue;
      }
      const document = s.documents.get(entry.id);
      const folder = owningFolder(path, folders);
      const state = documentState(document);
      const nested = folder === null ? undefined : nestingOf(path, folder.folder);
      const rawTitle = folder === null ? undefined : titleOf(path, folder.folder);
      const rootDash = folder?.folder === '' && rawTitle?.startsWith('%2D') === true
        && nested?.parent === null && nested.title.startsWith('-');
      // A document still at the top level with its 1.0.x title path is in its place until the writer moves it:
      // capture keeps such a document at its path.
      const legacy = state === 'active' && rawTitle !== undefined && !rootDash && (document as LinearDocument).parentId === null
        && pathFitsTitle(rawTitle, (document as LinearDocument).title, entry.id);
      const parentWrong = state !== 'active' || nested === undefined || legacy ? undefined : parentProblem(document as LinearDocument, nested);
      if (state !== 'active') problems.push(`${path}: its document is ${state === 'missing' ? 'not in Linear' : state === 'trashed' ? "in Linear's trash" : 'archived'}`);
      else if (nested !== undefined && !legacy && !pathFitsTitle(nested.title, (document as LinearDocument).title, entry.id)) problems.push(`${path}: title differs from its path`);
      else if (parentWrong !== undefined) problems.push(`${path}: ${parentWrong}`);
      else if (folder !== null) {
        // Live only: offline there is no world to name the document's place.
        const place = placeOf(ctx, document);
        const expected = expectedPlace(folders, path)?.place;
        if (place !== null && place !== expected) problems.push(`${path}: its document is in ${place}, not in its folder's ${expected}`);
      }
    }
    const withoutFiles = [...s.ids].filter(([path]) => !s.files.has(path));
    if (withoutFiles.length > 0) {
      const capture = ctx.engine.results.map(({report}) => report?.['capture'] as RunReport['capture'])
        .findLast((capture) => capture?.ok === true);
      const blocked = new Map(capture?.blocked.map(({path, id}) => [path, id]));
      for (const [path, {id}] of withoutFiles) {
        // A live blocked document can have an id entry to retain its mark before it has a file.
        if (blocked.get(path) !== id || !isLive(s.documents.get(id))) problems.push(`${path} is mapped but not a synchronized file`);
      }
    }
    return problems.length === 0 ? ok('I7') : bad('I7', `${problems.length} problems: ${problems.slice(0, 10).join('; ')}`);
  },

  async I8(_ctx, sides) {
    const s = await sides();
    const seen = new Map<string, number>();
    for (const document of s.allDocuments) {
      if (!isLive(document)) continue;
      const key = duplicateKey(document);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const duplicates = [...seen].filter(([, count]) => count > 1).map(([key]) => key.split(':').slice(2).join(':'));
    return duplicates.length === 0 ? ok('I8') : bad('I8', `duplicate titles: ${duplicates.slice(0, 10).join(', ')}`);
  },

  async I9(ctx) {
    const proxy = ctx.proxy;
    const missing = ctx.engine.results.some((result) => result.remote !== undefined && result.remote.linearEngine !== false && result.remote.requests.length === 0 && ['sync', 'initial-sync', 'check'].includes(result.command));
    if (missing) return bad('I9', 'remote request diagnostics are missing; request cost is unknown');
    const remote = remoteRequests(ctx);
    const requests = engineRequestCount(ctx, remote);
    const written = (proxy?.requests.filter(isDocumentWrite).length ?? 0) + remote.filter(({ entry }) => isDocumentWrite(entry)).length;
    const runs = ctx.engine.results.length;
    const reports = ctx.engine.results.map((result) => result.report);
    const holds = reportedHoldChanges(reports);
    const notices = reportedConflictNotices(reports);
    const rereads = reportedHoldRereads(reports);
    return budgetHolds(requests, written, runs, holds, notices, rereads)
      ? ok('I9')
      : bad('I9', `${requests} requests for ${written} written documents, ${holds} suspended mark changes and ${notices} conflict notice changes in ${runs} runs (limit ${budgetLimit(written, runs, holds, notices, rereads)})`);
  },
};

/** All tracked files' text, and all documents' text that are not trashed: where an edit's token is looked for. */
function sideTexts(sides: Pick<Sides, 'files' | 'documents'>): { gitText: string; linearText: string } {
  return {
    gitText: [...sides.files.values()].join('\n'),
    linearText: [...sides.documents.values()].filter((document) => !document.trashed).map((document) => document.content ?? '').join('\n'),
  };
}

/**
 * Whether the text holds this edit token as a whole token. A token's sequence
 * number grows past its padding (`<run>-999`, then `<run>-1000`), so `<run>-100`
 * is a prefix of `<run>-1000`: a digit right after a match is another token.
 */
export function holdsToken(text: string, token: string): boolean {
  for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
    if (!/[0-9]/.test(text.charAt(at + token.length))) return true;
  }
  return false;
}

/** How many of these edits each side shows, counted on its own: the burst's report of edits found (L4-12). */
export function editsFound(edits: RunContext['edits'], sides: Pick<Sides, 'files' | 'documents'>): { git: number; linear: number } {
  const { gitText, linearText } = sideTexts(sides);
  return {
    git: edits.filter((edit) => holdsToken(gitText, edit.token)).length,
    linear: edits.filter((edit) => holdsToken(linearText, edit.token)).length,
  };
}

/**
 * Edits that are not on both sides (or, for a removal, still on a side). A
 * git edit of a file the runs left out on purpose (`Sides.omitted`, the rule
 * I1 and I7 honor) has no document to reach: it must still be in git.
 */
export function lostEdits(ctx: RunContext, sides: Pick<Sides, 'files' | 'documents'> & Partial<Pick<Sides, 'omitted'>>): RunContext['edits'] {
  const { gitText, linearText } = sideTexts(sides);
  return ctx.edits.filter((edit) => {
    if (edit.retired === true) return false;
    if (edit.side === 'git' && edit.removal !== true && sides.omitted?.has(edit.path) === true) return !holdsToken(gitText, edit.token);
    // An explicit user deletion supersedes earlier edits only after both sides
    // show that deletion. A restore removes this intent and checks the edits again.
    const deletedId = (ctx.observations.get('linear.trashedDocuments') as Map<string, string> | undefined)?.get(edit.path);
    if (deletedId !== undefined && (ctx.observations.get('linear.editsBeforeTrash') as Map<string, Set<string>> | undefined)?.get(edit.path)?.has(edit.token) === true && !sides.files.has(edit.path) && sides.documents.get(deletedId)?.trashed === true) return false;
    const inGit = holdsToken(gitText, edit.token);
    const inLinear = holdsToken(linearText, edit.token);
    return edit.removal === true ? inGit || inLinear : !(inGit && inLinear);
  });
}

/** A document the canary scan read comments on, as `readSides` would place it. */
export type CommentedDocument = Pick<LinearDocument, 'id' | 'title' | 'teamId' | 'projectId' | 'trashed'> & { archived: boolean; bodies: string[] };

/**
 * What the canary evidence keeps about a scanned document, keyed by its id: where it was and why the scan
 * took it: a run project, the run's title prefix (asked for per team zone; such a document may since sit in a
 * project the run no longer lists), or the run's ownership record.
 */
export type ScannedDocument = Omit<CommentedDocument, 'id' | 'bodies'> & { reason: 'project' | 'run prefix' | 'ownership record' };

/** Canary tokens of the run's slice in run logs and summaries and, unless `summariesOnly`, in pull request texts and Linear comments; the run's credentials masked. */
export async function collectCanaryEvidence(ctx: RunContext, options: { summariesOnly: boolean }) {
  const world = ctx.live;
  const canaries = new Set<string>();
  if (world !== null) {
    const sources = new Set(world.tree.paths.values());
    // Content canaries only: a canary in a file name (canary_in: name) shows wherever paths are listed, which is allowed.
    for (const file of contentCanaries(world.manifest.files)) if (sources.has(file.path)) canaries.add(file.canary);
  }
  const texts = new Map<string, string>();
  const cleanupLog = ctx.observations.get('cleanup.output');
  if (!options.summariesOnly && typeof cleanupLog === 'string') texts.set('cleanup stdout/stderr', cleanupLog);
  ctx.engine.results.forEach((result, index) => {
    texts.set(`run ${index} summary`, result.summary);
    if (options.summariesOnly) return;
    texts.set(`run ${index} stdout`, result.stdout);
    texts.set(`run ${index} stderr`, result.stderr);
  });
  // Which document each `comments on <id>` text came from, and why the scan took it. No comment text here.
  let documents: Record<string, ScannedDocument> = {};
  const cached = ctx.observations.get('canary.remoteTexts') as Record<string, string> | undefined;
  if (!options.summariesOnly && cached !== undefined) {
    for (const [source, text] of Object.entries(cached)) texts.set(source, text);
    documents = (ctx.observations.get('canary.documents') as Record<string, ScannedDocument> | undefined) ?? {};
  } else if (world !== null && !options.summariesOnly) {
    for (const pr of await world.rest.pullRequests(`t/${ctx.names.runId}/`)) texts.set(`pull request #${pr.number}`, `${pr.title}\n${pr.body ?? ''}`);
    // Linear comments on the run's documents: project documents, and team-zone documents that carry the
    // run's prefix or that the run's ownership record holds, as `readSides` selects them. Annotation READMEs
    // keep their plain title, so only the record shows they are the run's; another run's README is not in it.
    // Every read takes trashed and archived documents with their archived comments: a comment stays on a
    // document the engine trashed, and Linear archives it with the document. Each document is read once.
    const scanned = new Map<string, ScannedDocument>();
    const take = (document: CommentedDocument, reason: ScannedDocument['reason']) => {
      const { bodies, id, ...place } = document;
      scanned.set(id, { ...place, reason });
      texts.set(`comments on ${id}`, bodies.join('\n'));
    };
    for (const project of world.projects.values()) {
      for (const document of await commentsOf(world.app, { project: { id: { eq: project.id } } })) take(document, 'project');
    }
    for (const team of world.tree.teamZones.keys()) {
      const teamId = world.teams.get(team)?.id;
      if (teamId === undefined) continue;
      for (const document of await commentsOf(world.app, { team: { id: { eq: teamId } }, title: { startsWith: ctx.names.teamZonePrefix } })) {
        // The prefix is the run's own, so a prefixed document in a project the run no longer lists is its too.
        if (!scanned.has(document.id)) take(document, 'run prefix');
      }
    }
    // Owned documents neither query returned, read by id. The ids are the run's own, so no team or project
    // filter is needed: a document the run created and then moved out of its places is still scanned.
    const unscanned = [...ownedDocuments(ctx.owned).keys()].filter((id) => !scanned.has(id));
    for (let start = 0; start < unscanned.length; start += OWNED_IDS_PER_COMMENT_QUERY) {
      const ids = unscanned.slice(start, start + OWNED_IDS_PER_COMMENT_QUERY);
      for (const document of await commentsOf(world.app, { id: { in: ids } })) take(document, 'ownership record');
    }
    documents = Object.fromEntries(scanned);
  }
  if (!options.summariesOnly && cached === undefined && world !== null) {
    ctx.observations.set('canary.remoteTexts', Object.fromEntries([...texts].filter(([source]) => source.startsWith('pull request #') || source.startsWith('comments on '))));
    ctx.observations.set('canary.documents', documents);
  }
  // The run's credentials are masked in every text kept; content canaries stay, so the night scan still finds them.
  const secrets = evidenceSecrets(ctx);
  const mask = (text: string) => maskSecrets(text, secrets);
  return {
    canaries: [...canaries],
    texts: Object.fromEntries([...texts].map(([source, text]) => [source, mask(text)])),
    documents: Object.fromEntries(Object.entries(documents).map(([id, document]) => [id, { ...document, title: mask(document.title) }])),
  };
}

export async function canaryScan(ctx: RunContext, options: { summariesOnly: boolean }): Promise<CanaryHit[]> {
  const evidence = await collectCanaryEvidence(ctx, options);
  return scanCanaries(new Map(Object.entries(evidence.texts)), evidence.canaries);
}

async function trackedTip(ctx: RunContext): Promise<string | undefined> {
  const world = ctx.live;
  if (world === null) return undefined;
  return (await world.sandbox.runRefs()).find((ref) => ref.ref === `refs/heads/${ctx.names.trackedBranch}`)?.oid;
}

/**
 * Small pages keep a query under Linear's complexity limit: documents times
 * comments per document is what a query costs (250 × 50 was refused).
 */
export const COMMENT_DOCUMENTS_PER_PAGE = 25;
/** Owned document ids one comment query asks for by id. */
const OWNED_IDS_PER_COMMENT_QUERY = 50;
export const COMMENTS_PER_DOCUMENT = 50;

/**
 * The comment bodies of every document that matches `filter`, page by page:
 * trashed and archived documents included, and archived comments too, since
 * Linear archives a document's comments with it and hides archived nodes
 * from a connection unless it is asked for them.
 */
export async function commentsOf(
  client: Pick<LinearClient, 'request'>,
  filter: Record<string, unknown>,
): Promise<CommentedDocument[]> {
  const result: CommentedDocument[] = [];
  let after: string | null = null;
  for (;;) {
    const data: {
      documents: {
        nodes: Array<{
          id: string; title: string; trashed: boolean | null; archivedAt: string | null; team: { id: string } | null; project: { id: string } | null; comments: { nodes: Array<{ body: string }>; pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await client.request(
      'RunComments',
      'query',
      `query RunComments($filter: DocumentFilter, $after: String) {
        documents(first: ${COMMENT_DOCUMENTS_PER_PAGE}, after: $after, filter: $filter, includeArchived: true) {
          nodes { id title trashed archivedAt team { id } project { id } comments(first: ${COMMENTS_PER_DOCUMENT}, includeArchived: true) { nodes { body } pageInfo { hasNextPage endCursor } } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { filter, after },
    );
    for (const document of data.documents.nodes) {
      const bodies = document.comments.nodes.map((comment) => comment.body);
      let page = document.comments.pageInfo;
      while (page?.hasNextPage) {
        if (!page.endCursor) throw new Error('comment pagination has no cursor');
        const more = await client.request<{
          document: { comments: { nodes: Array<{ body: string }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
        }>('RunCommentPage', 'query', `query RunCommentPage($id: String!, $after: String!) {
          document(id: $id) { comments(first: ${COMMENTS_PER_DOCUMENT}, after: $after, includeArchived: true) {
            nodes { body } pageInfo { hasNextPage endCursor }
          } }
        }`, { id: document.id, after: page.endCursor });
        bodies.push(...more.document.comments.nodes.map((comment) => comment.body));
        page = more.document.comments.pageInfo;
      }
      result.push({
        id: document.id, title: document.title, teamId: document.team?.id ?? null, projectId: document.project?.id ?? null,
        trashed: document.trashed === true, archived: typeof document.archivedAt === 'string', bodies,
      });
    }
    if (!data.documents.pageInfo.hasNextPage) return result;
    after = data.documents.pageInfo.endCursor;
  }
}

/** The run's branches and state refs on the sandbox (ref → commit), and its tracked branch's commit apart, null when it has none. */
async function readRunRefs(ctx: RunContext): Promise<{ snapshot: Record<string, string>; tracked: string | null }> {
  const world = ctx.live;
  if (world === null) return { snapshot: {}, tracked: null };
  const own = (await world.sandbox.runRefs()).filter((ref) => ref.runId === ctx.names.runId);
  const trackedRef = `refs/heads/${ctx.names.trackedBranch}`;
  const snapshot = Object.fromEntries(own.filter((ref) => ref.ref !== trackedRef).map((ref) => [ref.ref, ref.oid]));
  const tracked = own.find((ref) => ref.ref === trackedRef)?.oid ?? null;
  // Evidence only: a commit not kept leaves I4 to fetch it as before, so a failure here never fails the run.
  await keepSeenCommits(world.sandbox, tracked === null ? snapshot : { ...snapshot, [trackedRef]: tracked }).catch((error: unknown) => ctx.log(`ref snapshot: commits not kept in the sandbox cache: ${(error as Error).message}`));
  return { snapshot, tracked };
}

/** The run's branches and state refs on the sandbox, without its tracked branch: ref → commit. */
export async function snapshotRefs(ctx: RunContext): Promise<Record<string, string>> {
  return (await readRunRefs(ctx)).snapshot;
}

/**
 * Beside each `refHistory` snapshot, when the harness began to read it (ms
 * since the epoch): a ref that differs between two snapshots moved between
 * those times, and only a run GitHub shows running then can have moved it.
 */
export const REF_HISTORY_TIMES = 'refHistory.times';

/**
 * Beside each `refHistory` snapshot, the tracked branch's commit read with
 * it, null when there was none. `refHistory` leaves the tracked branch out:
 * people's pushes move it, which I4 does not judge.
 */
export const REF_HISTORY_TRACKED = 'refHistory.tracked';

/** Starts `refHistory` (and `REF_HISTORY_TIMES` and `REF_HISTORY_TRACKED`) afresh with a snapshot taken now. */
export async function startRefHistory(ctx: RunContext): Promise<void> {
  ctx.observations.set('refHistory', []);
  ctx.observations.set(REF_HISTORY_TIMES, []);
  ctx.observations.set(REF_HISTORY_TRACKED, []);
  await recordRefs(ctx);
}

/** Adds a snapshot taken now to `refHistory`, with the time it was taken and the tracked branch's commit. */
export async function recordRefs(ctx: RunContext): Promise<void> {
  const at = Date.now();
  const { snapshot, tracked } = await readRunRefs(ctx);
  const history = (ctx.observations.get('refHistory') as Array<Record<string, string>> | undefined) ?? [];
  const times = (ctx.observations.get(REF_HISTORY_TIMES) as number[] | undefined) ?? [];
  const trackedTips = (ctx.observations.get(REF_HISTORY_TRACKED) as Array<string | null> | undefined) ?? [];
  // A history begun without tracked tips (a run held before they were recorded) keeps its pairs aligned.
  while (trackedTips.length < history.length) trackedTips.push(null);
  history.push(snapshot);
  times.push(at);
  trackedTips.push(tracked);
  ctx.observations.set('refHistory', history);
  ctx.observations.set(REF_HISTORY_TIMES, times);
  ctx.observations.set(REF_HISTORY_TRACKED, trackedTips);
}

/** The name of the standing check that every sync pull request head shares one merge base with the tracked branch. */
export const ONE_MERGE_BASE = 'standing.oneMergeBase';

/**
 * The standing check of every scenario: at each `refHistory` snapshot (after
 * every step and follow-up run), a sync branch the tracked branch has not
 * taken in yet shares exactly one merge base with the tracked branch. More
 * than one (a criss-cross) is a conflict for GitHub, though git merges it,
 * and GitHub runs no pull request checks on it, so the pull request waits
 * for good. A scenario that never had a sync branch passes it. A pair whose
 * commits the sandbox cache cannot read, even after fetching them again, is
 * logged and left out, as I4 leaves out moves it cannot read: a missing
 * commit never stops the other checks.
 */
export async function oneMergeBase(ctx: RunContext): Promise<CheckOutcome> {
  const world = ctx.live;
  if (world === null) return ok(ONE_MERGE_BASE);
  const history = (ctx.observations.get('refHistory') as Array<Record<string, string>> | undefined) ?? [];
  const trackedTips = (ctx.observations.get(REF_HISTORY_TRACKED) as Array<string | null> | undefined) ?? [];
  const syncRef = `refs/heads/${ctx.names.syncBranch}`;
  const git = world.sandbox.cache;
  const seen = new Set<string>();
  // Snapshot 0 is the one before the first step; one follows every step and every follow-up run.
  const where = (index: number) => `at ref snapshot ${index} of ${history.length - 1}`;
  for (const [index, snapshot] of history.entries()) {
    const head = snapshot[syncRef];
    const tracked = trackedTips[index];
    if (head === undefined || tracked === undefined || tracked === null || seen.has(`${head} ${tracked}`)) continue;
    seen.add(`${head} ${tracked}`);
    let bases: number;
    try {
      // Commits the snapshot could not keep are fetched again while the remote still has them.
      await keepSeenCommits(world.sandbox, { head, tracked }).catch(() => undefined);
      if ((await git.run(['merge-base', '--is-ancestor', head, tracked], { okCodes: [0, 1] })).code === 0) continue;
      // Exit 1 with no output: no common base at all, which GitHub cannot merge either.
      bases = (await git.run(['merge-base', '--all', tracked, head], { okCodes: [0, 1] })).stdout.toString('utf8').split('\n').filter(Boolean).length;
    } catch (error) {
      ctx.log(`${ONE_MERGE_BASE} ${where(index)}: the sync branch ${head} and the tracked branch ${tracked} could not be read, so this pair is left out: ${(error as Error).message}`);
      continue;
    }
    if (bases !== 1) return bad(ONE_MERGE_BASE, `${where(index)}: the sync branch ${head} has ${bases} merge bases with the tracked branch ${tracked}`);
  }
  return ok(ONE_MERGE_BASE);
}

/**
 * Fetches each commit a snapshot lists into the sandbox cache while the remote
 * still holds it. A later step can leave a commit without any ref on the
 * remote (an initial sync replacing its record after the sync branch was
 * deleted), and I4 then still compares it with its successor, reading the
 * person's clone with the cache's objects. The objects need no ref; the cache keeps
 * them until it prunes objects weeks old. Each commit is fetched on its own,
 * so one that has gone since the listing does not keep the others out.
 */
async function keepSeenCommits(sandbox: { cache: Git; url: string }, snapshot: Readonly<Record<string, string>>): Promise<void> {
  const oids = [...new Set(Object.values(snapshot))];
  if (oids.length === 0) return;
  const known = await sandbox.cache.run(['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` });
  const missing = oids.filter((oid) => !known.stdout.toString('utf8').includes(`${oid} commit `));
  for (const oid of missing) await sandbox.cache.run(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', sandbox.url, oid], { okCodes: [0, 1, 128] });
}

/** The placeholder that stands for the run's own id in isolation evidence. */
export const RUN_ID_PLACEHOLDER = '<run>';

/** A function that replaces every standalone occurrence of the run's own id with the placeholder.
 * An id inside a longer word (a commit hash, an upload key, `key_<id>`) is left alone, and so is any other run's id. */
export function withoutRunId(runId: string): (text: string) => string {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error(`run id must be six hex characters: ${runId}`);
  const own = new RegExp(`(?<![0-9A-Za-z_])${runId}(?![0-9A-Za-z_])`, 'g');
  return (text) => text.replace(own, RUN_ID_PLACEHOLDER);
}

/** Stable solo/parallel evidence. Only known resource identities are normalized:
 * document text is hashed after its own links are resolved to corpus paths, and
 * the run's own id becomes a placeholder in paths, titles and text, so two runs
 * that differ only by run id give the same snapshot. */
export function isolationSnapshot(ctx: RunContext, sides: Sides): unknown {
  const world = ctx.live;
  if (world === null) throw new Error('isolation evidence needs a live world');
  const own = withoutRunId(ctx.names.runId);
  const source = (path: string) => world.tree.paths.get(path) ?? path;
  const ids = new Map([...sides.ids].map(([path, entry]) => [source(path), entry]));
  const uploads = new Map([...sides.uploads].map(([url, path]) => [url, source(path)]));
  const projects = new Map([...world.projects].map(([placeholder, project]) => [project.id, placeholder]));
  const teams = new Map([...world.teams].map(([key, team]) => [team.id, key]));
  // Ordered by the normalized path, which is what two runs compare.
  return [...sides.files.keys()].map((path) => {
    const id = sides.ids.get(path)?.id;
    const doc = id === undefined ? undefined : sides.documents.get(id);
    if (doc === undefined) return { path: own(source(path)), document: null };
    const content = gitLinks(doc.content ?? '', source(path), { ids, uploads, documentUrlBase: sides.documentUrlBase });
    const title = doc.projectId === null && doc.title.startsWith(ctx.names.teamZonePrefix) ? doc.title.slice(ctx.names.teamZonePrefix.length) : doc.title;
    return { path: own(source(path)), title: own(title),
      place: doc.projectId === null ? teams.get(doc.teamId ?? '') : projects.get(doc.projectId), state: documentState(doc),
      contentHash: createHash('sha256').update(own(content)).digest('hex') };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

// --- assertions --------------------------------------------------------------

// Assertion subjects resolve in subjects.ts: observed, from the engine's report, or computed by the harness.
export { resolveSubject };

export async function runChecks(ctx: RunContext): Promise<CheckOutcome[]> {
  // The scenario's own runs and requests end here; I6's extra run is the check's, not the scenario's.
  ctx.observations.set('scenario.runsEnd', ctx.engine.results.length);
  ctx.observations.set('scenario.proxyEnd', ctx.proxy?.requests.length ?? 0);
  let cached: Promise<Sides> | undefined;
  const sides = () => (cached ??= readSides(ctx));
  const outcomes: CheckOutcome[] = [];
  // A check the product cannot satisfy yet (a "not implemented" command in I6, a value the report lacks) fails
  // on its own; every other check is still evaluated, so one missing command hides no other result.
  const productFailure = (error: unknown) => error instanceof ProductError || error instanceof NotImplementedError;
  // I5 sees I6's extra engine run too; its remote output can then be reused at cleanup.
  for (const id of [...INVARIANTS.filter((id) => id !== 'I5'), 'I5' as const]) {
    if (!ctx.scenario.checks.invariants[id].required) continue;
    try {
      outcomes.push(await INVARIANT_CHECKS[id](ctx, sides));
    } catch (error) {
      if (productFailure(error)) outcomes.push(bad(id, (error as Error).message));
      else throw error;
    }
  }
  // Every scenario, whatever invariants it declares: no sync branch ever waited with a criss-cross.
  outcomes.push(await oneMergeBase(ctx));
  // I6 ran the sync once more: assertions read the world as it is now.
  refreshView(ctx);
  for (const assertion of ctx.scenario.checks.assertions) {
    try {
      const result = await evaluateAssertion(ctx, assertion);
      outcomes.push(result.holds ? ok(assertion.subject) : bad(assertion.subject, result.reason));
    } catch (error) {
      if (productFailure(error)) outcomes.push(bad(assertion.subject, (error as Error).message));
      else throw error;
    }
  }
  if (zoneConcurrent(ctx.scenario)) ctx.observations.set('isolation.snapshot', isolationSnapshot(ctx, await readSides(ctx)));
  // The conflict marks of the world after I6, for the report only: a failed read never decides the result.
  if (ctx.live !== null) {
    try { ctx.observations.set('conflictMarks', await conflictMarks(ctx, await readSides(ctx))); }
    catch (error) { ctx.log(`conflict marks not recorded: ${(error as Error).message}`); }
  }
  return outcomes;
}
