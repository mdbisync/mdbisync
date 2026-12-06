// The suspended mark in Linear: every document of a suspended batch shows
// the red cross with one comment that says which check failed, links to its
// run and quotes the check's annotations on that document's file. The mark
// is set after the push that records the episodes, its comment is edited
// when a later failure reads differently, and both clear at release.
//
// Linear's request budget is the scarce one: the capture lists the documents,
// saved comments need an ownership read before any mutation, and the
// documents to change are read again together right before the first one.
// At most `HOLD_MARK_LIMIT` documents change per run.

import { createHash } from 'node:crypto';
import { LinearError, LinearGraphQLError, LinearHttpError, LinearStoppedError, describeLinearError, isTransientLinearError, type LinearClient, type LinearDocument } from '../linear/index.ts';
import { type CheckAnnotation, type CheckFailure, type GitHubRepository, PullRequestError, readAnnotations } from '../pull-request/index.ts';
import { type RunContext } from '../run/preflight.ts';
import { type HoldNotice, type IdEntry, type Oid, type StateConfig, type StateSnapshot, listTree, pushAtomic, readIds, stateRef } from '../state/index.ts';
import { MARKS, resolveHold } from './marks.ts';
import { commitLaneIds, signedEpisodes } from './suspended.ts';
import { dropUnverifiedReleases } from './release-provenance.ts';
import { message } from '../messages.ts';

/** The most documents whose suspended mark or comment changes in one run; the rest follow in later runs. */
export const HOLD_MARK_LIMIT = 50;
/** The most annotations quoted per check; the rest are counted. */
export const ANNOTATIONS_PER_CHECK = 10;
/** The longest annotation line, title and message together. */
export const ANNOTATION_LENGTH = 200;
/** A message holding this many characters of the document's own text in a row is not quoted. */
export const QUOTE_RUN = 12;

export const HOLD_FAILED = 'Changes to this document are on hold: a check failed on the pull request that brings them to Git. Other documents keep syncing.';
export const HOLD_TIMED_OUT = 'Changes to this document are on hold: a check did not finish in time on the pull request that brings them to Git. Other documents keep syncing.';
export const HOLD_UNNAMED = 'The checks of this change have not passed yet; this comment names them once they finish.';
export const HOLD_FOOTER = 'The failure may come from another document of the same change. If a line above names this document, edit it here to try again; the hold also clears when the check is fixed in Git.';

/** What a head's checks said: the failed commit, its failed checks and the ones past the deadline. */
export interface HoldFailure {
  head: Oid;
  /** For a batch's failure: the paths that batch changed, the only documents it describes. */
  paths?: string[];
  checks: CheckFailure[];
  /** Checks still pending at the deadline; the check deadline sets them. */
  timedOut?: string[];
}

export type HoldClient = Pick<LinearClient, 'getDocuments' | 'updateDocument' | 'ensureDocumentComment' | 'updateDocumentComment' | 'resolveComment' | 'documentCommentIds'>;


export interface HoldMarksOptions {
  config: StateConfig;
  /** The state refs as the lane left them; `ids` moves with this step's pushes. */
  state: StateSnapshot;
  /** The capture's documents by id: metadata for every listed document. */
  documents: ReadonlyMap<string, LinearDocument>;
  github: GitHubRepository;
  /** The suspended head's own failure, when this run read one: it describes every suspended document. */
  failure?: HoldFailure | undefined;
  /** The failure of a normal batch this run suspended: it describes only that batch's documents. */
  batchFailure?: HoldFailure | undefined;
  linear: HoldClient;
  limit?: number;
}

export interface HoldMarksResult {
  /** Documents whose suspended mark or comment changed in Linear this run. */
  set: string[];
  updated: string[];
  cleared: string[];
  /** Documents left for a later run by the limit. */
  deferred: number;
  /**
   * Documents moved, trashed, restored or edited in Linear (their icon or color included) since the capture read
   * them: their mark or comment waits for the next run, whose capture reads them anew.
   */
  changed?: string[];
  /** Suspended documents in Linear's trash, archived or outside the configured places: they hold no mark. */
  removed: string[];
  /**
   * Released documents whose comment Linear refused to resolve (it is gone, or Linear will not change it), with
   * Linear's error class and code: the comment stays as it is, and no later run tries again.
   */
  unresolved?: Array<{ path: string; error: string }>;
  /** How the step stopped short, as a write step would: the run ends partial with it. */
  code?: 'state-moved' | 'stopped' | 'write-failed';
  failure?: HoldWriteFailure;
  /** Failed checks whose annotations could not be read: their comment names them without annotations. */
  unreadAnnotations?: string[];
}

/**
 * The write that stopped the step: its operation and document, and Linear's answer. `message` is Linear's own
 * text as one plain line, left out when Linear sent none and replaced by `MESSAGE_WITHHELD` when it repeats the
 * comment the request sent, so the report never quotes it.
 */
export interface HoldWriteFailure {
  operation: string;
  /** The document whose mark or comment was being written; absent only when the failure came before any document. */
  path?: string;
  /** The error's class, Linear's code and the HTTP status, as other write failures report them. */
  error: string;
  code?: string;
  status?: number;
  request?: string;
  message?: string;
}

/** Stands for a Linear message that repeated the request's comment. */
export const MESSAGE_WITHHELD = 'withheld: it repeats the comment the request sent';
/** The longest Linear message a report keeps. */
export const LINEAR_MESSAGE_LENGTH = 300;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** A failure's identity: its checks, their runs and the ones past the deadline. A new run of a check is a new failure. */
const failureKey = (failure: HoldFailure) => sha256(JSON.stringify({ checks: failure.checks, timedOut: failure.timedOut ?? [] }));

/** A link target that cannot close its Markdown link or start another: parentheses, brackets and the like percent-encoded. */
export function linkTarget(url: string): string {
  return url.replace(/[()[\]<>!\s"'`\\]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/** One line of text, control characters and runs of white space turned into one space, cut at `limit` code points. */
export function singleLine(text: string, limit: number): string {
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const points = [...line];
  return points.length > limit ? `${points.slice(0, limit - 1).join('')}…` : line;
}

/** One line of plain text, Markdown's own characters escaped, so a check cannot add links or images. */
export function plainLine(text: string, limit: number): string {
  return singleLine(text, limit).replace(/[\\`*_[\]<>|~!]/g, (character) => `\\${character}`);
}

function checkName(name: string): string {
  const points = [...name.replace(/[`\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()];
  return points.length > 100 ? `${points.slice(0, 99).join('')}…` : points.join('') || 'unnamed check';
}

const collapse = (text: string) => text.replace(/\s+/g, ' ');

/** Whether `text` repeats a run of `QUOTE_RUN` characters of the document, compared with white space collapsed. */
export function quotesDocument(text: string, runs: ReadonlySet<string>): boolean {
  const points = [...collapse(text)];
  for (let start = 0; start + QUOTE_RUN <= points.length; start += 1) {
    if (runs.has(points.slice(start, start + QUOTE_RUN).join(''))) return true;
  }
  return false;
}

/** Every run of `QUOTE_RUN` characters of a document's text. */
export function documentRuns(text: string): Set<string> {
  const points = [...collapse(text)];
  const runs = new Set<string>();
  for (let start = 0; start + QUOTE_RUN <= points.length; start += 1) runs.add(points.slice(start, start + QUOTE_RUN).join(''));
  return runs;
}

/** One annotation as a comment line: its line and text, or only its line (and title) when the text quotes the document. */
function annotationLine(annotation: CheckAnnotation, runs: ReadonlySet<string>): string {
  const title = annotation.title !== undefined && !quotesDocument(annotation.title, runs) ? annotation.title : undefined;
  const message = quotesDocument(annotation.message, runs) ? undefined : annotation.message;
  const text = [title, message].filter((part) => part !== undefined).join(': ');
  const where = annotation.line > 0 ? `Line ${annotation.line}` : 'File';
  return text === '' ? `${where}.` : `${where}: ${plainLine(text, ANNOTATION_LENGTH)}`;
}

/**
 * The comment of a suspended document. `annotations` are the failed check
 * runs' annotations on this document's path; `text` is the file the check
 * read, for the quote rule.
 */
export function holdComment(checks: readonly CheckFailure[], timedOut: readonly string[], annotations: ReadonlyMap<string, readonly CheckAnnotation[]>, text: string): string {
  let runs: Set<string> | undefined;
  const lines: string[] = [];
  for (const check of checks) {
    const name = `Check \`${checkName(check.name)}\``;
    lines.push(check.url === undefined ? `- ${name}.` : `- ${name}: [run](${linkTarget(check.url)})`);
    const own = annotations.get(check.name) ?? [];
    if (own.length > 0) runs ??= documentRuns(text);
    for (const annotation of own.slice(0, ANNOTATIONS_PER_CHECK)) lines.push(`  - ${annotationLine(annotation, runs as Set<string>)}`);
    if (own.length > ANNOTATIONS_PER_CHECK) lines.push(`  - and ${own.length - ANNOTATIONS_PER_CHECK} more.`);
  }
  for (const name of timedOut) lines.push(`- Check \`${checkName(name)}\` did not finish in time.`);
  // A batch a person's commit brought into the lane, before its checks have answered: no check to name yet.
  if (lines.length === 0) lines.push(`- ${HOLD_UNNAMED}`);
  const lead = checks.length === 0 && timedOut.length > 0 ? HOLD_TIMED_OUT : HOLD_FAILED;
  return `${lead}\n\n${lines.join('\n')}\n\n${HOLD_FOOTER}`;
}

type Work =
  /**
   * `document` is absent for one in Linear's trash, archived or gone: its comment is resolved, its decoration left
   * alone, and `seen` keeps the capture's copy of one in the trash or archive, to check before the comment changes.
   * `unplaced` is one the capture did not find in a configured place (gone, or outside them): the sync changes
   * nothing in Linear for it, and only forgets the hold.
   */
  | { kind: 'clear'; path: string; entry: IdEntry; document?: LinearDocument; seen?: LinearDocument; unplaced?: true }
  | { kind: 'repaint'; path: string; entry: IdEntry; document: LinearDocument }
  | { kind: 'set'; path: string; entry: IdEntry; document: LinearDocument; body?: string; failure?: string; previous?: HoldNotice }
  | { kind: 'update'; path: string; entry: IdEntry; document: LinearDocument; body: string; failure?: string };

/**
 * Set, edit and clear the suspended marks the id map asks for. Runs after
 * the lane's push: a suspended episode's `noticeId` is durable before its
 * comment is posted, and the saved icon is pushed before the mark replaces
 * it. Runs that stop part way leave the rest to the next run.
 */
export async function reconcileHoldMarks(context: RunContext, options: HoldMarksOptions): Promise<HoldMarksResult> {
  const { git } = context;
  const result: HoldMarksResult = { set: [], updated: [], cleared: [], deferred: 0, removed: [] };
  const ids = await readIds(git, options.state.ids);
  // A release the sync cannot vouch for keeps no entry here and is not written back with the marks.
  await dropUnverifiedReleases(git, ids, context.pushedKey, context.fetched.tracked);
  // An episode the sync did not sign stops the lane (`suspended-episode-unverified`): it gets no mark or comment either.
  const signed = await signedEpisodes(context, options.config, options.state.ids, ids);
  const limit = options.limit ?? HOLD_MARK_LIMIT;
  const failure = options.failure;
  const batchFailure = options.batchFailure;
  const batch = new Set(batchFailure?.paths ?? []);
  // A batch's failure describes only its own documents, never one an earlier episode left unmarked: those take the
  // suspended head's failure, or their episode's check names while it is still checking.
  const failureFor = (path: string) => (batch.has(path) ? batchFailure : failure);

  // Annotations are read once per failed check run, and only when a comment is to be written.
  const annotations = new Map<HoldFailure, Map<string, CheckAnnotation[]>>();
  const readAll = async (described: HoldFailure): Promise<Map<string, CheckAnnotation[]>> => {
    const known = annotations.get(described);
    if (known !== undefined) return known;
    const read = new Map<string, CheckAnnotation[]>();
    annotations.set(described, read);
    for (const check of described.checks) {
      if (check.checkRunId === undefined) continue;
      try {
        read.set(check.name, await readAnnotations(options.github, check.checkRunId));
      } catch (error) {
        // A run whose annotations GitHub will not give (deleted, another app's) is named without them, so it never stalls the marks.
        if (!(error instanceof PullRequestError)) throw error;
        result.unreadAnnotations = [...new Set([...(result.unreadAnnotations ?? []), check.name])];
      }
    }
    return read;
  };
  const bodyOf = async (path: string, entry: IdEntry, described = failureFor(path)): Promise<{ body: string; failure?: string }> => {
    if (described === undefined) {
      // No failure read this run (the head is still checking): the episode's check names, without links.
      const checks = (entry.suspended?.checks ?? []).map((name) => ({ name }));
      return { body: holdComment(checks, entry.suspended?.timedOut ?? [], new Map(), '') };
    }
    const failure = described;
    const all = await readAll(failure);
    const own = new Map([...all].map(([name, list]) => [name, list.filter((annotation) => annotation.path === path)] as const));
    const needsText = [...own.values()].some((list) => list.length > 0);
    const shown = needsText ? await git.showBlob(`${failure.head}:${path}`, { okCodes: [0, 128] }) : undefined;
    const text = shown?.code === 0 ? shown.stdout.toString('utf8') : '';
    // A file the check read but this commit lacks cannot be compared: its messages are not quoted.
    if (needsText && shown?.code !== 0) for (const [name, list] of own) own.set(name, list.map(({ message: _message, ...rest }) => ({ ...rest, message: '' })));
    return { body: holdComment(failure.checks, failure.timedOut ?? [], own, text), failure: failureKey(failure) };
  };

  const work: Work[] = [];
  const quiet: Array<{ path: string; entry: IdEntry }> = [];
  for (const [path, entry] of ids) {
    const hold = entry.saved?.hold;
    const episode = entry.suspended;
    if (hold === undefined && episode === undefined) continue;
    const document = options.documents.get(entry.id);
    if (document === undefined || document.trashed || document.archivedAt !== null) {
      if (episode !== undefined) result.removed.push(path);
      // Released while in the trash: its comment is resolved (or Linear's refusal reported) before the write step may drop the entry.
      else work.push({ kind: 'clear', path, entry, ...(document === undefined ? { unplaced: true as const } : { seen: document }) });
      continue;
    }
    if (episode === undefined) {
      work.push({ kind: 'clear', path, entry, document });
      continue;
    }
    if (!signed.has(episode)) continue;
    if (hold?.id !== episode.noticeId || !hold.posted) {
      // An earlier episode's comment that was never cleared (released and suspended again in between) is resolved first.
      const previous = hold !== undefined && hold.id !== episode.noticeId && hold.posted ? { previous: hold } : {};
      work.push({ kind: 'set', path, entry, document, ...previous });
      continue;
    }
    // The mark was taken off (the document came back from the trash, or a person changed its icon): put it back.
    const repaint = document.icon !== MARKS.suspended.icon || document.color !== MARKS.suspended.color;
    // Only the suspended head's own failure edits a posted comment.
    if (failure === undefined || hold.failure === failureKey(failure)) {
      if (repaint) work.push({ kind: 'repaint', path, entry, document });
      continue;
    }
    const next = await bodyOf(path, entry, failure);
    if (sha256(next.body) === hold.bodyHash) quiet.push({ path, entry: withHold(entry, { ...hold, ...(next.failure === undefined ? {} : { failure: next.failure }) }) });
    else work.push({ kind: 'update', path, entry, document, ...next });
  }
  // Clearing first: a released batch's documents get their own icons back before new holds take the budget.
  const order = { clear: 0, set: 1, update: 2, repaint: 3 } as const;
  work.sort((a, b) => order[a.kind] - order[b.kind]);
  const chosen = work.slice(0, limit);
  result.deferred = work.length - chosen.length;
  // Comments are written only for the chosen documents: the rest read nothing this run.
  for (const item of chosen) if (item.kind === 'set') Object.assign(item, await bodyOf(item.path, item.entry));
  // A notice without a saved receipt is created before its decoration changes.
  // Create cannot overwrite an existing id; recovery checks its remote owner.
  const creating = new Set<Work>(chosen.filter((item) => item.kind === 'set' && item.entry.saved?.hold === undefined));

  let expected = options.state.ids;
  const persist = async () => {
    const next = await commitLaneIds(context, expected, ids, 'Sync: suspended document marks');
    if (next === expected) return true;
    const pushed = await pushAtomic(git, options.config, [{ ref: stateRef(options.config, 'ids'), expected, next }]);
    if (!pushed.ok) return false;
    expected = next;
    options.state.ids = next;
    return true;
  };

  // The saved decoration and the pending comment are durable before any mark replaces them.
  for (const { path, entry } of quiet) ids.set(path, entry);
  // An earlier episode's comment id stays recorded until that comment is resolved (below). A new hold whose document
  // turns out changed (below) takes its entry back as it was, so no decoration it saved outlives this run.
  const before = new Map<Work, IdEntry>();
  for (const item of chosen) if (item.kind === 'set') {
    before.set(item, item.entry);
    item.entry = withHold(item.entry, newHold(item), item.document);
    if (item.previous === undefined) ids.set(item.path, item.entry);
  }
  if (!(await persist())) return { ...result, code: 'state-moved' };

  const { linear } = options;
  // The `linear` tip's paths, listed once and only when a removed document's entry may go.
  let tipPaths: Set<string> | undefined;
  const inLinearTip = async (path: string) => {
    tipPaths ??= new Set(options.state.linear === null ? [] : (await listTree(git, options.state.linear)).map((entry) => entry.path));
    return tipPaths.has(path);
  };
  let current: Work | undefined;
  let checkedAll = false;
  try {
    const expected = new Map<string, string>();
    const expect = (id: string, documentId: string) => {
      if (expected.has(id) && expected.get(id) !== documentId) throw new LinearError('FindComments', message('linear.comment-mismatch'));
      expected.set(id, documentId);
    };
    for (const item of chosen) {
      if (!creating.has(item) && !(item.kind === 'clear' && item.unplaced)) expect((item.entry.saved?.hold as HoldNotice).id, item.entry.id);
      if (item.kind === 'set' && item.previous !== undefined) expect(item.previous.id, item.entry.id);
    }
    const found = await linear.documentCommentIds(expected);
    // The capture read these documents before the pull request step, which may wait a long time for checks. They are
    // read again right before the first change: one moved, trashed, restored or edited since (its icon or color
    // included) is left as it is for the next run, whose capture reads it anew. The others change from this read.
    const capturedOf = (item: Work) => item.document ?? (item.kind === 'clear' ? item.seen : undefined);
    const rereading = chosen.flatMap((item) => capturedOf(item)?.id ?? []);
    const reread = rereading.length === 0 ? new Map<string, LinearDocument>() : new Map((await linear.getDocuments(rereading)).map((document) => [document.id, document]));
    checkedAll = true;
    for (const item of [...chosen]) {
      const then = capturedOf(item);
      if (then === undefined) continue;
      const now = reread.get(then.id);
      if (now !== undefined && unchangedSince(now, then)) {
        if (item.document !== undefined) item.document = now;
        continue;
      }
      chosen.splice(chosen.indexOf(item), 1);
      (result.changed ??= []).push(item.path);
      const entry = before.get(item);
      if (entry !== undefined) ids.set(item.path, entry);
    }
    // The batch is fully authorized before its first mutation. Resolutions
    // reuse those checked results instead of repeating one read per comment.
    const checked = {
      commentExists: async (id: string, documentId: string) => {
        if (expected.get(id) !== documentId) throw new LinearError('FindComments', message('linear.comment-mismatch'));
        return found.has(id);
      },
      resolveComment: (id: string) => linear.resolveComment(id),
    };
    for (const item of chosen) {
      current = item;
      const { document, path } = item;
      if (item.kind === 'clear') {
        // A document the capture did not place is not the sync's to change: its comment is left as it is.
        const resolved = item.unplaced ? undefined : await resolveCleared(checked, item.entry.saved?.hold as HoldNotice, item.entry.id);
        const { hold: _hold, ...saved } = item.entry.saved as NonNullable<IdEntry['saved']>;
        // A conflict or blocked notice still stands: its own mark comes back. Otherwise the document's own decoration.
        const mark = saved.notice === undefined ? { icon: saved.icon, color: saved.color } : MARKS[saved.notice.kind];
        if (document !== undefined && (document.icon !== mark.icon || document.color !== mark.color)) await linear.updateDocument(document.id, mark);
        const { saved: _saved, ...rest } = item.entry;
        // An entry kept only for this comment (its release recorded, its file gone) goes with it.
        if (document === undefined && item.entry.releaseBase === undefined && !(await inLinearTip(path))) ids.delete(path);
        else ids.set(path, saved.notice === undefined ? rest : { ...rest, saved });
        if (resolved === true) result.cleared.push(path);
        else if (resolved !== undefined) (result.unresolved ??= []).push({ path, error: resolved });
        continue;
      }
      if (document === undefined) continue;
      const hold = item.entry.saved?.hold as HoldNotice;
      if (item.kind === 'repaint') {
        await linear.updateDocument(document.id, MARKS.suspended);
        result.updated.push(path);
        continue;
      }
      if (item.kind === 'set' && item.previous !== undefined) {
        await resolveHold(checked, item.previous, item.entry.id);
        ids.set(path, item.entry);
      }
      if (!document.documentContentId) continue;
      if (item.kind === 'set') {
        // The id was chosen before the suspension's push and never posted by this sync: create it directly,
        // and a refused duplicate checks its document and author before updating it.
        await linear.ensureDocumentComment(document.documentContentId, item.body as string, hold.id, true, true);
        const mark = MARKS.suspended;
        if (document.icon !== mark.icon || document.color !== mark.color) await linear.updateDocument(document.id, mark);
        ids.set(path, withHold(item.entry, { ...hold, posted: true }));
        result.set.push(path);
      } else {
        if (document.icon !== MARKS.suspended.icon || document.color !== MARKS.suspended.color) await linear.updateDocument(document.id, MARKS.suspended);
        await linear.updateDocumentComment(hold.id, item.body);
        ids.set(path, withHold(item.entry, { ...hold, bodyHash: sha256(item.body), ...(item.failure === undefined ? {} : { failure: item.failure }) }));
        result.updated.push(path);
      }
    }
  } catch (error) {
    if (!(error instanceof LinearError)) throw error;
    result.code = error instanceof LinearStoppedError ? 'stopped' : 'write-failed';
    result.failure = writeFailure(error, current?.path, current !== undefined && 'body' in current ? current.body : undefined);
    // Stopped before the documents were checked: no new hold keeps the decoration the capture saw.
    if (!checkedAll) for (const [item, entry] of before) ids.set(item.path, entry);
  }
  if (!(await persist())) result.code = 'state-moved';
  return result;
}

/**
 * Resolves a released document's comment. Linear's refusal of that one comment (a person deleted it, or its
 * document is in the trash) is its last word: the error's description comes back instead, and the hold is
 * forgotten, so it never stalls the step run after run. An outage, a stop, or a refusal of the token, its scope
 * or the rate still ends the step, and a later run tries again.
 */
async function resolveCleared(linear: Pick<LinearClient, 'resolveComment' | 'commentExists'>, hold: HoldNotice, documentId: string): Promise<true | string> {
  try {
    await resolveHold(linear, hold, documentId);
    return true;
  } catch (error) {
    if (!refusesComment(error)) throw error;
    return describeLinearError(error);
  }
}

/** Codes that are not about the comment: the token, its scope, the rate, or a server failure Linear reports with HTTP 200. */
const NOT_ABOUT_THE_COMMENT = new Set(['AUTHENTICATION_ERROR', 'FORBIDDEN', 'RATELIMITED', 'INTERNAL_SERVER_ERROR', 'INTERNAL_ERROR', 'DEADLOCK_DETECTED']);

/** Linear answered with a code and refused the request itself, for reasons that asking again does not change. */
function refusesComment(error: unknown): error is LinearGraphQLError {
  return error instanceof LinearGraphQLError && error.code !== undefined && !isTransientLinearError(error) && ![401, 403, 429].includes(error.httpStatus) && !NOT_ABOUT_THE_COMMENT.has(error.code);
}

/** Reads whose Linear message a report never keeps. */
const UNQUOTED_READS = new Set(['GetDocuments']);

/** The requests that send a comment's text. */
const COMMENT_WRITES = new Set(['CommentOnDocument', 'UpdateDocumentComment']);

/** Text with JSON's and Markdown's escapes taken out: `\n`, `\uXXXX`, a backslash before a character, and quotes. */
const unescaped = (text: string) => text.replace(/\\u[0-9a-fA-F]{4}|\\[nrt]/g, ' ').replace(/[\\"]/g, '');

/** What a failed write reports: the document it was for and Linear's answer, its message only when it quotes nothing sent. */
export function writeFailure(error: LinearError, path: string | undefined, sent: string | undefined): HoldWriteFailure {
  const failure: HoldWriteFailure = { operation: error.operation, ...(path === undefined ? {} : { path }), error: describeLinearError(error) };
  if (error instanceof LinearGraphQLError) {
    if (error.code !== undefined) failure.code = error.code;
    failure.status = error.httpStatus;
    if (error.requestId !== undefined) failure.request = error.requestId;
    const detail = error.detail === undefined ? '' : singleLine(error.detail, LINEAR_MESSAGE_LENGTH);
    // Linear may echo a request's input in its message: one that repeats the comment's text is not kept. Only a
    // comment write sent it, and the echo may be JSON-escaped, so both sides are compared without escapes.
    // A read of documents sent nothing of the comment's; its message may still echo the request: it is not kept.
    if (error.detail !== undefined && detail !== '' && !UNQUOTED_READS.has(error.operation)) {
      const echoes = sent !== undefined && COMMENT_WRITES.has(error.operation) && quotesDocument(unescaped(error.detail), documentRuns(unescaped(sent)));
      failure.message = echoes ? MESSAGE_WITHHELD : detail;
    }
  } else if (error instanceof LinearHttpError) {
    failure.status = error.httpStatus;
    if (error.requestId !== undefined) failure.request = error.requestId;
  }
  return failure;
}

/** Whether a document is where, and as, the capture read it: its place, trash and archive, version and decoration. */
function unchangedSince(now: LinearDocument, then: LinearDocument): boolean {
  const place = (document: LinearDocument) => (document.projectId !== null ? `project:${document.projectId}` : `team:${document.teamId}`);
  return place(now) === place(then) && now.trashed === then.trashed && (now.archivedAt === null) === (then.archivedAt === null)
    && now.updatedAt === then.updatedAt && now.icon === then.icon && now.color === then.color;
}

/** The pending comment of a new episode, its id chosen before the suspension's push. */
function newHold(item: { entry: IdEntry; body?: string; failure?: string }): HoldNotice {
  return { id: (item.entry.suspended as NonNullable<IdEntry['suspended']>).noticeId, bodyHash: sha256(item.body as string), posted: false, ...(item.failure === undefined ? {} : { failure: item.failure }) };
}

/** The entry with this hold; a document without a saved decoration saves its own icon and color first. */
function withHold(entry: IdEntry, hold: HoldNotice, document?: LinearDocument): IdEntry {
  const saved = entry.saved ?? { icon: document?.icon ?? null, color: document?.color ?? null };
  return { ...entry, saved: { ...saved, hold } };
}

/** The number of documents whose suspended mark or comment changed (I9). */
export function holdChanges(result: HoldMarksResult | undefined): number {
  return result === undefined ? 0 : result.set.length + result.updated.length + result.cleared.length + (result.unresolved?.length ?? 0);
}
