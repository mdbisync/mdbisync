import { OWN_STATE_REFUSED, cell, nameCell, placeLabel } from '../run/summary.ts';
// The initial sync's job summary and its machine-readable form: paths,
// places and rule names only, never document content.

import { type ContainerCapacity, renderCapacity } from '../run/capacity.ts';
import { describeStop } from '../linear/index.ts';
import { type ConfirmedResult } from './confirm.ts';
import { type InitialSyncPlan, type LeftOutEntry, newDocuments } from './plan.ts';
import { type ReversePlan, type ReverseResult } from './reverse.ts';
import type { Direction } from '../state/index.ts';

export { DIRECTIONS, type Direction } from '../state/index.ts';

/** The plan in the run report; every path list is sorted. */
export interface PlanReport {
  projectsToCreate?: Array<{ name: string; team: string }>;
  capacity: ContainerCapacity[];
  direction: Direction;
  confirm: boolean;
  plan: {
    create: string[];
    /**
     * Files whose document an unfinished initial sync to Linear created and a resumed run keeps by its id: neither
     * created nor counted as new. Present only when there are any.
     */
    adopt?: string[];
    /**
     * Left-out files whose document an unfinished initial sync to Linear created: a resumed run keeps it beside the
     * file, with its id reserved for it. Present only when there are any.
     */
    keepForLeftOut?: string[];
    /**
     * Left-out files whose title collides under their folder's page, whose document an unfinished run created: the
     * confirmed run moves it to Linear's trash if it still holds only that run's write. Present only when there are any.
     */
    trashForLeftOut?: string[];
    overwrite: string[];
    trash: string[];
    /** Files an initial sync from Linear would remove from the tracked branch. */
    remove: string[];
    /** Every path the run would write, trash or remove, each once (a duplicate document's trash entry shares its file's path). */
    paths: string[];
    /** Folders without a text that an initial sync to Linear would give a new page. */
    folderPages: string[];
  };
  /** Paths of the left-out files. */
  leftOut: string[];
  leftOutFiles: LeftOutEntry[];
  /** Paths of the files left out because their titles collide. */
  collisionPaths: string[];
}

export function toPlanReport(plan: InitialSyncPlan, direction: Direction, confirm: boolean): PlanReport {
  const paths = (entries: Array<{ path: string }>) => entries.map((entry) => entry.path);
  const adopt = paths(stillAdopted(plan)).sort(compare);
  const keepForLeftOut = paths(keptForLeftOut(plan)).sort(compare);
  const trashForLeftOut = paths(trashedForLeftOut(plan)).sort(compare);
  return {
    capacity: plan.capacity ?? [],
    direction,
    confirm,
    plan: {
      create: paths(newDocuments(plan)),
      ...(adopt.length === 0 ? {} : { adopt }),
      ...(keepForLeftOut.length === 0 ? {} : { keepForLeftOut }),
      ...(trashForLeftOut.length === 0 ? {} : { trashForLeftOut }),
      overwrite: paths(plan.overwrite),
      trash: paths(plan.trash),
      remove: [],
      paths: [...new Set([...paths(plan.create), ...paths(plan.overwrite), ...paths(plan.trash)])].sort(compare),
      folderPages: (plan.newPages ?? []).map((page) => page.folder),
    },
    leftOut: paths(plan.leftOut),
    leftOutFiles: plan.leftOut,
    collisionPaths: plan.leftOut.filter((entry) => entry.rules.includes('duplicate-title')).map((entry) => entry.path),
  };
}

/** The files whose document a resumed run adopts and still writes: not those it now leaves out at the write. */
function stillAdopted(plan: InitialSyncPlan): NonNullable<InitialSyncPlan['adopted']> {
  const created = new Set(plan.create.map((entry) => entry.path));
  return (plan.adopted ?? []).filter((entry) => created.has(entry.path));
}

/** The waiting documents of left-out files a resumed run keeps, and those it may move to the trash. */
function keptForLeftOut(plan: InitialSyncPlan): NonNullable<InitialSyncPlan['waitingForLeftOut']> {
  return (plan.waitingForLeftOut ?? []).filter((entry) => entry.trashIfUnchanged !== true);
}
function trashedForLeftOut(plan: InitialSyncPlan): NonNullable<InitialSyncPlan['waitingForLeftOut']> {
  return (plan.waitingForLeftOut ?? []).filter((entry) => entry.trashIfUnchanged === true);
}

/** Markdown for the job summary of a dry run. */
export function renderDryRun(plan: InitialSyncPlan): string {
  const lines = [
    '## Initial sync from git to Linear: dry run',
    '',
    'Nothing was written. Run again with `confirm` set to `true` to make Linear equal to the tracked branch:',
    '',
    `- create ${count(newDocuments(plan).length, 'document')}${folderPages(plan.newPages?.length ?? 0)};`,
    ...(stillAdopted(plan).length === 0 ? [] : [`- keep ${count(stillAdopted(plan).length, 'document')} an unfinished run created for its file, by its id;`]),
    ...(keptForLeftOut(plan).length === 0 ? [] : [`- keep ${count(keptForLeftOut(plan).length, 'document')} an unfinished run created for a file left out now, for that file;`]),
    ...trashedForLeftOut(plan).map(({ path }) => `- move the document an unfinished run created for ${nameCell(path)} to Linear's trash if it still holds only that run's write: the file is left out, its title colliding with another file's there;`),
    `- overwrite ${count(plan.overwrite.length, 'document')} with the file's text (same document, comments kept);`,
    `- move ${count(plan.trash.length, 'document')} without a file to Linear's trash, from which they can be restored;`,
    `- leave out ${count(plan.leftOut.length, 'file')}, which stay in git only until they are fixed.`,
    '',
  ];
  pushTable(lines, 'Create', ['Path', 'In Linear'], newDocuments(plan).map((entry) => [nameCell(entry.path), nameCell(placeLabel(entry.place))]), true);
  const adopted = new Map((plan.adopted ?? []).map((entry) => [entry.path, entry.documentId]));
  pushTable(lines, 'Keep from the unfinished run', ['Path', 'In Linear', 'Document'], plan.create.filter((entry) => adopted.has(entry.path))
    .map((entry) => [nameCell(entry.path), nameCell(placeLabel(entry.place)), nameCell(adopted.get(entry.path) as string)]), true);
  pushTable(lines, 'Create folder pages', ['Folder', 'In Linear'], (plan.newPages ?? []).map((page) => [nameCell(page.folder), nameCell(placeLabel(page.place))]), false);
  pushTable(lines, 'Overwrite', ['Path', 'In Linear', 'Document'], plan.overwrite.map((entry) => [nameCell(entry.path), nameCell(placeLabel(entry.place)), nameCell(entry.documentId)]), true);
  pushTable(lines, 'Move to trash', ['Path', 'In Linear', 'Document'], plan.trash.map((entry) => [nameCell(entry.path), nameCell(placeLabel(entry.place)), nameCell(entry.documentId)]), true);
  pushTable(lines, 'Left out', LEFT_OUT_HEAD, leftOutRows(plan.leftOut), true);
  return lines.join('\n') + renderCapacity(plan.capacity ?? []);
}

/** Markdown for the job summary of a confirmed run: counts, paths and rule names, never content. */
export function renderConfirmed(plan: InitialSyncPlan, result: ConfirmedResult, ownStateOnly = false): string {
  const outcome = result.complete
    ? 'Linear now equals the tracked branch, and the sync state is recorded.'
    : result.code === 'container-cap'
      ? 'Nothing was written. Reduce planned additions or increase document-cap after checking the container limit.'
    : result.code === 'state-moved'
      ? ownStateOnly
        ? `${OWN_STATE_REFUSED} so it recorded nothing more. Run initial sync again with the same inputs to go on; documents already written are skipped.`
        : 'A state ref moved while this run was writing, so it recorded nothing more. Another run may be working on this repository; run initial sync again when it is done.'
      : 'The run stopped before it finished, so the sync state is not recorded yet. Run initial sync again with the same inputs to go on; documents already written are skipped.';
  const lines = [
    '## Initial sync from git to Linear',
    '',
    outcome,
    '',
    `- created ${count(result.created.length, 'document')}${folderPages(result.createdPages.length)};`,
    `- overwrote ${count(result.overwritten.length, 'document')} with the file's text (same document, comments kept);`,
    `- left ${count(result.unchanged.length, 'document')} as they were: they already held the file's text;`,
    ...(result.resumed ? [`- skipped ${count(result.skippedCompleted.length, 'document')} written by the run this one continued;`] : []),
    `- moved ${count(result.trashed.length, 'document')} without a file to Linear's trash, from which they can be restored;`,
    ...result.trashedForLeftOut.map((path) => `- moved the document an unfinished run created for ${nameCell(path)} to Linear's trash: the file is left out, and the document held only that run's write of it, both unchanged since;`),
    `- left out ${count(plan.leftOut.length + result.leftOutAtWrite.length, 'file')}, which stay in git only until they are fixed.`,
    '',
  ];
  if (result.stopped !== undefined) {
    const why = result.stopped.kind === 'test-threshold' ? `the test threshold of ${result.stopped.documents} documents` : describeStop(result.stopped);
    lines.push(`Stopped: ${why}. Not written yet: ${count(result.notAttempted.length, 'item')}.`, '');
  }
  pushTable(lines, 'Failed', ['Path', 'Operation', 'Error'], result.failed.map((entry) => [nameCell(entry.path), cell(entry.operation), cell(entry.error)]), false);
  pushTable(lines, 'Moved to trash', ['Path'], result.trashed.map((path) => [nameCell(path)]), false);
  pushTable(
    lines,
    'Left out',
    ['Path', 'Rules', 'Lines', 'Collides with, or the files'],
    [...leftOutRows(plan.leftOut), ...result.leftOutAtWrite.map((entry) => [nameCell(entry.path), cell(entry.rule), '', (entry.files ?? []).map(nameCell).join(', ')])],
    false,
  );
  if (result.record !== null && result.record.reformatted.length > 0) {
    lines.push(
      `Linear stores ${count(result.record.reformatted.length, 'file')} in a different form than the tracked branch; the next sync proposes that form in its pull request.`,
      '',
    );
  }
  return lines.join('\n') + renderCapacity(plan.capacity ?? []);
}

/** The plan of an initial sync from Linear in the run report. */
export function toReversePlanReport(plan: ReversePlan, confirm: boolean): PlanReport {
  const paths = (entries: Array<{ path: string }>) => entries.map((entry) => entry.path);
  return {
    direction: 'linear-to-git',
    confirm,
    plan: {
      create: paths(plan.create),
      overwrite: paths(plan.overwrite),
      trash: [],
      remove: [...plan.remove],
      paths: [...new Set([...paths(plan.create), ...paths(plan.overwrite), ...plan.remove])].sort(compare),
      folderPages: [],
    },
    leftOut: paths(plan.leftOut),
    leftOutFiles: plan.leftOut,
    collisionPaths: plan.leftOut.filter((entry) => entry.rules.includes('duplicate-title')).map((entry) => entry.path),
    // Nothing is created in Linear, so no container comes closer to its document cap.
    capacity: [],
  };
}

/** Markdown for the job summary of a dry run from Linear. */
export function renderReverseDryRun(plan: ReversePlan): string {
  const lines = [
    '## Initial sync from Linear to the tracked branch: dry run',
    '',
    'Nothing was written. Run again with `confirm` set to `true` to open one pull request that makes the synchronized folders equal to Linear. A person merges it; the sync never does, because it removes files:',
    '',
    `- overwrite ${count(plan.overwrite.length, 'file')} with the document's text (front matter kept);`,
    `- create ${count(plan.create.length, 'file')}, one per document without a file;`,
    `- remove ${count(plan.remove.length, 'file')} without a document (they stay in the history);`,
    `- keep ${count(plan.kept.length, 'file')} without a document that hold a folder's annotation;`,
    `- leave out ${count(plan.leftOut.length, 'file or document', 'files or documents')}.`,
    '',
  ];
  pushTable(lines, 'Overwrite', ['Path', 'Document'], plan.overwrite.map((entry) => [nameCell(entry.path), nameCell(entry.documentId)]), true);
  pushTable(lines, 'Create', ['Path', 'From Linear', 'Document'], plan.create.map((entry) => [nameCell(entry.path), nameCell(placeLabel(entry.place)), nameCell(entry.documentId)]), true);
  pushTable(lines, 'Remove', ['Path'], plan.remove.map((path) => [nameCell(path)]), true);
  pushTable(lines, 'Kept', ['Path', 'Why'], plan.kept.map((entry) => [nameCell(entry.path), 'holds the annotation of its folder']), false);
  pushTable(lines, 'Left out', LEFT_OUT_HEAD, leftOutRows(plan.leftOut), true);
  return lines.join('\n');
}

/** Markdown for the job summary of a confirmed run from Linear: counts, paths and rule names, never content. */
export function renderReverseConfirmed(plan: ReversePlan, result: ReverseResult, ownStateOnly = false): string {
  const outcome = result.complete
    ? result.pullRequest === null
      ? `The tracked branch already equals Linear: no pull request is needed. The sync state is recorded.${result.closedPullRequest === undefined ? '' : ` Pull request #${result.closedPullRequest} of an earlier run had nothing left to carry and is closed.`}`
      : `The sync state is recorded and pull request #${result.pullRequest.number} ${result.pullRequest.opened ? 'is open' : 'was already open'}. A person reviews and merges it; the sync does not run until it is merged.`
    : result.code === 'state-moved'
      ? ownStateOnly
        ? `${OWN_STATE_REFUSED} so it recorded nothing more. Run initial sync again with the same inputs to go on; documents already taken are skipped.`
        : 'A state ref moved while this run was working, so it recorded nothing more. Another run may be working on this repository; run initial sync again when it is done.'
      : result.code === 'pull-request-failed'
        ? `The sync state is recorded, but the pull request could not be opened (${result.pullRequestStatus === undefined ? 'GitHub could not be reached' : `GitHub answered HTTP ${result.pullRequestStatus}`}). Run initial sync again with the same inputs to open it.`
        : result.code === 'sync-branch-changed'
          ? 'The sync branch holds commits this sync did not make, so nothing was recorded. Merge or close its pull request and delete the branch, then run initial sync again.'
        : 'The run stopped before it finished, so the sync state is not recorded yet. Run initial sync again with the same inputs to go on; documents already taken are skipped.';
  const lines = [
    '## Initial sync from Linear to the tracked branch',
    '',
    outcome,
    '',
    `- took ${count(result.overwritten.length, 'document')} into existing files and ${count(result.created.length, 'document')} into new files;`,
    ...(result.resumed ? [`- skipped ${count(result.skippedCompleted.length, 'document')} taken by the run this one continued;`] : []),
    `- ${result.record === null ? 'will remove' : 'removes'} ${count(plan.remove.length, 'file')} without a document;`,
    `- left out ${count(plan.leftOut.length + result.leftOutAtRecord.length, 'file or document', 'files or documents')}.`,
    '',
  ];
  if (result.stopped !== undefined) {
    const why = result.stopped.kind === 'test-threshold' ? `the test threshold of ${result.stopped.documents} documents` : describeStop(result.stopped);
    lines.push(`Stopped: ${why}. Not taken yet: ${count(result.notAttempted.length, 'document')}.`, '');
  }
  pushTable(lines, 'Remove', ['Path'], plan.remove.map((path) => [nameCell(path)]), false);
  pushTable(lines, 'Left out', LEFT_OUT_HEAD, [...leftOutRows(plan.leftOut), ...result.leftOutAtRecord.map((entry) => [nameCell(entry.path), cell(entry.rule), '', ''])], false);
  return lines.join('\n');
}

const LEFT_OUT_HEAD = ['Path', 'Rules', 'Lines', 'Collides with, or the files'];

function leftOutRows(entries: readonly LeftOutEntry[]): string[][] {
  return entries.map((entry) => {
    const named = (entry.collidesWith ?? entry.files ?? []).map(nameCell).join(', ');
    const others = entry.collidesWithMore === undefined ? named : `${named}, and ${entry.collidesWithMore} more`;
    return [nameCell(entry.path), cell(entry.rules.join(', ')), entry.lines.join(', '), others];
  });
}

/** Adds a table section; an empty one says "None." when `always`, and is skipped otherwise. */
function pushTable(lines: string[], title: string, head: string[], rows: string[][], always: boolean): void {
  if (rows.length === 0 && !always) return;
  lines.push(`### ${title} (${rows.length})`, '');
  if (rows.length === 0) {
    lines.push('None.', '');
    return;
  }
  lines.push(`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`);
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  lines.push('');
}

export { placeLabel };

/** The folder pages, holding only their folder's name, next to the documents a run to Linear creates; nothing when there are none. */
function folderPages(n: number): string {
  return n === 0 ? '' : `, and ${count(n, 'folder page')} holding only ${n === 1 ? "its folder's" : "their folders'"} name`;
}

function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}



function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
