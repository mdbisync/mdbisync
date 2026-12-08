import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type LinearDocument } from '../linear/index.ts';
import { type Place } from '../mapping/index.ts';
import { MARKUP_TEXTS, tableRows } from '../run/summary-test-helpers.ts';
import { noConflictNotices } from '../sync/marks.ts';
import { type ConfirmedResult, type FailedWrite } from './confirm.ts';
import { type InitialSyncPlan } from './plan.ts';
import { renderConfirmed, renderDryRun, toPlanReport } from './summary.ts';

// A path in a table cell may hold Markdown or HTML: a file's title is free
// text too, and a newer Linear duplicate of it is listed at that file's path.
// Each must render as its own text.

const ENG: Place = { kind: 'team', team: 'ENG' };

function document(title: string, index: number): LinearDocument {
  return {
    id: `doc-${index}`,
    title,
    slugId: `s${index}`,
    icon: null,
    color: null,
    documentContentId: null,
    projectId: null,
    teamId: 'team-eng', parentId: null,
    trashed: false,
    archivedAt: null,
    createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`,
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

/**
 * A plan with one document per title in the team folder `eng`, each going to trash at its title's path: the newer
 * duplicate of a file is listed at the path of the file's title (a document from Linear alone is named by its id).
 */
function planOfTitles(): InitialSyncPlan {
  const trash = MARKUP_TEXTS.map((title, index) => ({ path: `eng/${title}.md`, title, place: ENG, documentId: `doc-${index}` }));
  return { create: [], overwrite: [], leftOut: [], trash: trash.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

function confirmedResult(trashed: string[], failed: FailedWrite[]): ConfirmedResult {
  return {
    complete: true,
    resumed: false,
    created: [],
    createdPages: [],
    overwritten: [],
    unchanged: [],
    skippedCompleted: [],
    trashed,
    trashedForLeftOut: [],
    leftOutAtWrite: [],
    failed,
    notAttempted: [],
    progressPushes: 0,
    progressRecorded: true,
    conflictNotices: noConflictNotices(),
    record: null,
  };
}

describe('initial-sync summaries show paths that hold markup as their own text', () => {
  const plan = planOfTitles();
  const paths = MARKUP_TEXTS.map((title) => `eng/${title}.md`).sort();

  it('keeps URL-like Linear names inert in dry-run and confirmed tables', () => {
    const title = 'Agenda www.example.test https://example.test/notes';
    const path = `eng/${title}.md`;
    const plan: InitialSyncPlan = {
      create: [], overwrite: [], leftOut: [], trash: [{ path, title, place: ENG, documentId: 'doc-1' }],
    };
    for (const summary of [renderDryRun(plan), renderConfirmed(plan, confirmedResult([path], []))]) {
      assert.ok(tableRows(summary, { allowLinks: false }).some((row) => row[0] === path));
    }
  });

  it('dry run: one row per trashed document, with its path and id as written', () => {
    const rows = tableRows(renderDryRun(plan)).filter((row) => row.length === 3 && row[1] === 'team "ENG"');
    assert.deepEqual(rows.map((row) => row[0]).sort(), paths);
    assert.deepEqual(rows.map((row) => row[2]).sort(), plan.trash.map((entry) => entry.documentId).sort());
  });

  it('confirmed run: every trashed path and every failure as written', () => {
    const failed = MARKUP_TEXTS.map((title, index) => ({ path: `eng/${title}.md`, operation: 'trash', error: `LinearGraphQLError ${title} ${index}` }));
    const rows = tableRows(renderConfirmed(plan, confirmedResult(plan.trash.map((entry) => entry.path), failed)));
    for (const path of paths) assert.ok(rows.some((row) => row.length === 1 && row[0] === path), path);
    for (const entry of failed) assert.ok(rows.some((row) => row.join('\u0000') === [entry.path, entry.operation, entry.error].join('\u0000')), entry.path);
  });
});

const DIRECTION = 'git-to-linear' as const;

describe('initial-sync summaries report the documents a resumed run keeps apart from new ones', () => {
  const plan: InitialSyncPlan = {
    create: [{ path: 'eng/0/A.md', title: 'A', place: ENG }, { path: 'eng/A.md', title: 'A', place: ENG }],
    overwrite: [], leftOut: [], trash: [],
    adopted: [{ path: 'eng/0/A.md', documentId: 'child' }],
  };

  it('dry run: counts and lists the kept document apart from the created one', () => {
    const summary = renderDryRun(plan);
    assert.match(summary, /^- create 1 document;$/m);
    assert.match(summary, /^- keep 1 document an unfinished run created for its file, by its id;$/m);
    assert.deepEqual(tableRows(summary).filter((row) => row[0] === 'eng/0/A.md'), [['eng/0/A.md', 'team "ENG"', 'child']]);
    assert.deepEqual(tableRows(summary).filter((row) => row[0] === 'eng/A.md'), [['eng/A.md', 'team "ENG"']]);
  });

  it('plan report: lists the kept file under adopt, not create', () => {
    const report = toPlanReport(plan, 'git-to-linear', false).plan;
    assert.deepEqual([report.create, report.adopt], [['eng/A.md'], ['eng/0/A.md']]);
    assert.equal('adopt' in toPlanReport({ ...plan, adopted: [] }, 'git-to-linear', false).plan, false);
  });

  it('plan report: an adopted file the dry run leaves out at the write is no adoption', () => {
    const report = toPlanReport({ ...plan, create: plan.create.filter((entry) => entry.path !== 'eng/0/A.md') }, DIRECTION, false).plan;
    assert.deepEqual([report.create, 'adopt' in report], [['eng/A.md'], false]);
  });

  it('dry run and plan report: count the documents kept for files left out now', () => {
    const leftOut: InitialSyncPlan = { create: [], overwrite: [], trash: [], leftOut: [{ path: 'eng/0/A.md', rules: ['footnote'], lines: [] }],
      waitingForLeftOut: [{ path: 'eng/0/A.md', documentId: 'child' }] };
    assert.match(renderDryRun(leftOut), /^- keep 1 document an unfinished run created for a file left out now, for that file;$/m);
    assert.deepEqual(toPlanReport(leftOut, DIRECTION, false).plan.keepForLeftOut, ['eng/0/A.md']);
  });

  it('dry run and plan report: name the document of a colliding file that may go to the trash, not as kept', () => {
    const colliding: InitialSyncPlan = { create: [], overwrite: [], trash: [], leftOut: [{ path: 'eng/0/A.md', rules: ['duplicate-title'], lines: [] }],
      waitingForLeftOut: [{ path: 'eng/0/A.md', documentId: 'child', unchanged: true, trashIfUnchanged: true }] };
    const shown = renderDryRun(colliding);
    assert.doesNotMatch(shown, /^- keep \d+ document/m);
    assert.match(shown, /^- move the document an unfinished run created for `eng\/0\/A\.md` to Linear's trash if it still holds only that run's write/m);
    const report = toPlanReport(colliding, DIRECTION, false).plan;
    assert.deepEqual(['keepForLeftOut' in report, report.trashForLeftOut], [false, ['eng/0/A.md']]);
  });
});

describe('initial-sync summaries count the folder pages a run to Linear creates', () => {
  const plan: InitialSyncPlan = {
    create: [{ path: 'eng/guides/setup.md', title: 'setup', place: ENG }],
    overwrite: [], leftOut: [], trash: [],
    newPages: [{ folder: 'eng/guides', place: ENG }],
  };

  it('dry run: counts and lists the folder pages next to the documents', () => {
    const summary = renderDryRun(plan);
    assert.match(summary, /^- create 1 document, and 1 folder page holding only its folder's name;$/m);
    assert.deepEqual(tableRows(summary).filter((row) => row[0] === 'eng/guides'), [['eng/guides', 'team "ENG"']]);
  });

  it('plan report: lists the folders that get a page', () => {
    assert.deepEqual(toPlanReport(plan, 'git-to-linear', false).plan.folderPages, ['eng/guides']);
    assert.deepEqual(toPlanReport({ ...plan, newPages: [] }, 'git-to-linear', false).plan.folderPages, []);
  });

  it('confirmed run: counts the folder pages it created', () => {
    const result = { ...confirmedResult([], []), created: ['eng/guides/setup.md'], createdPages: ['eng/guides'] };
    assert.match(renderConfirmed(plan, result), /^- created 1 document, and 1 folder page holding only its folder's name;$/m);
  });
});

describe('initial-sync summary of a run whose record a state ref refused', () => {
  const plan: InitialSyncPlan = { create: [], overwrite: [], leftOut: [], trash: [] };
  const moved: ConfirmedResult = { ...confirmedResult([], []), complete: false, code: 'state-moved' };

  it('names another run when one may have moved a state ref', () => {
    const summary = renderConfirmed(plan, moved);
    assert.match(summary, /A state ref moved while this run was writing, so it recorded nothing more\. Another run may be working on this repository/);
  });

  it('names no other run when the remote held only this run\'s own state, and says to run again', () => {
    const summary = renderConfirmed(plan, moved, true);
    assert.doesNotMatch(summary, /Another run/);
    assert.match(summary, /refused this run's push of the sync state twice, though no other run had moved the state refs, so it recorded nothing more\. Run initial sync again with the same inputs/);
  });
});
