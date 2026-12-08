// The confirmed initial sync from git to Linear through the command line,
// against a local git remote and a fake GitHub and Linear: what it writes,
// what it records, how it resumes and how it recovers.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runCli } from '../cli.ts';
import { assertWritesMatchWorld, markWorld } from '../run/test-helpers.ts';
import { INCOMPLETE_EXIT_CODE, NO_STATE_EXIT_CODE } from '../commands.ts';
import { type RunReport } from '../run/finish.ts';
import { environmentName, readInputs } from '../run/inputs.ts';
import { runPreflight } from '../run/preflight.ts';
import { Git, type IdEntry, NEUTRAL_IDENTITY, commitIds, readIds as readIdMap, readWrittenHashes, readWrittenMacs } from '../state/index.ts';
import { observedDigest } from '../sync/recorded.ts';
import { type LinearDocument, LinearClient, LinearResponseLimitError } from '../linear/index.ts';
import { type FakeDocument, type FakeWorld, GITHUB_API, LINEAR_API, fakeFetch, fakeWorld, touch, virtualCheckClock } from '../setup/test-helpers.ts';
import { type Fixture, createFixture } from '../state/test-helpers.ts';
import { type ConfirmedResult, FINAL_IDS_MESSAGE, PROGRESS_MESSAGE, confirmInitialSync, holdsBody } from './confirm.ts';
import { type BodyTransform, LeaveOutError } from './transform.ts';

const CANARY = 'kx-3c9e51d7';
const PRE_COMMIT = `repos:
  - repo: https://github.com/example/mdbisync
    rev: 0123456789abcdef0123456789abcdef01234567
    hooks:
      - id: linear-format
`;

const TREE: Record<string, string> = {
  'README.md': `# Repository\n\n${CANARY}\n`,
  'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}`,
  'eng/backend/notes.md': `# Notes\n\n${CANARY}`,
  'eng/notes/README.md': `---\nlinear-project: Field notes\n---\n\n# Field notes\n\n${CANARY}`,
  'eng/notes/plan.md': `# Plan\n\nSteps. ${CANARY}`,
  'eng/notes/formula.md': `# Formula\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
  'combined/README.md': `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\n${CANARY}`,
  'combined/Guide.md': `# Guide\n\n${CANARY}`,
  'combined/guide.md': `# guide\n\n${CANARY}`,
  '.pre-commit-config.yaml': PRE_COMMIT,
};

/** Synchronized files: their bodies, without front matter, by Linear title and place. */
const SYNCED = {
  'combined/README.md': { title: 'README', projectId: 'project-handbook', body: `# Handbook\n\n${CANARY}` },
  'eng/README.md': { title: 'README', teamId: 'team-eng', body: `# Engineering\n\n${CANARY}` },
  // Under the page of its folder, which has no text: created at the top level, then moved there.
  'eng/backend/notes.md': { title: 'notes', teamId: 'team-eng', body: `# Notes\n\n${CANARY}` },
  'eng/notes/README.md': { title: 'README', projectId: 'project-api', body: `# Field notes\n\n${CANARY}` },
  'eng/notes/plan.md': { title: 'plan', projectId: 'project-api', body: `# Plan\n\nSteps. ${CANARY}` },
} as const;
const SYNCED_PATHS = Object.keys(SYNCED).sort();
/** The pages of folders without a text: `eng/backend/`. */
const FOLDER_PAGES = 1;
/** The writes that nest a fresh initial sync's documents: the page of `eng/backend/`, created before its document. */
const NESTING_WRITES = 1;

describe('confirmed initial sync from git to Linear', () => {
  let fixture: Fixture;
  let cwd: string;
  const reportFile = () => join(fixture.root, 'report.json');
  const summaryFile = () => join(fixture.root, 'summary.md');

  beforeEach(async () => {
    fixture = await createFixture();
    await fixture.seed(TREE);
    cwd = (await fixture.clone('work')).dir;
  });
  afterEach(() => fixture.cleanup());

  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    MDBISYNC_LINEAR_CLIENT_ID: 'client-id',
    MDBISYNC_LINEAR_CLIENT_SECRET: 'client-secret',
    MDBISYNC_LINEAR_API_URL: LINEAR_API,
    MDBISYNC_GITHUB_TOKEN: 'gh-token',
    MDBISYNC_GITHUB_API_URL: GITHUB_API,
    MDBISYNC_REPOSITORY: 'owner/repo',
    MDBISYNC_REPORT_FILE: reportFile(),
    MDBISYNC_DIRECTION: 'git-to-linear',
    MDBISYNC_CONFIRM: 'true',
    GITHUB_STEP_SUMMARY: summaryFile(),
    ...extra,
  });

  const run = async (world: FakeWorld, extra: Record<string, string> = {}, wrap: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch = (fetch) => fetch) => {
    await rm(reportFile(), { force: true });
    await rm(summaryFile(), { force: true });
    const requestsBefore = world.requests.length;
    const mark = await markWorld(world, fixture);
    const result = await runCli(['initial-sync'], { env: env(extra), cwd, fetch: wrap(fakeFetch(world)), checkClock: virtualCheckClock() });
    assert.ok(!result.stdout.includes(CANARY) && !result.stderr.includes(CANARY), 'the output holds content');
    const summary = await readFile(summaryFile(), 'utf8').catch(() => '');
    assert.ok(!summary.includes(CANARY), 'the job summary holds content');
    const report = JSON.parse(await readFile(reportFile(), 'utf8')) as RunReport;
    assert.ok(!JSON.stringify(report).includes(CANARY), 'the report holds content');
    await assertWritesMatchWorld(world, fixture, mark, report.writes, { faults: false });
    const graphql = world.requests.slice(requestsBefore).filter((request) => request === `POST ${LINEAR_API}/graphql`).length;
    return { result, report, summary, graphql };
  };

  const refs = async () => {
    const text = await fixture.remote.text(['for-each-ref', '--format=%(refname) %(objectname)']);
    return Object.fromEntries(text.split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]));
  };
  const show = (spec: string) => fixture.remote.text(['show', spec]);
  const readIds = async () => JSON.parse(await show('refs/mdbisync/ids:ids.json')) as Record<string, IdEntry>;
  const live = (world: FakeWorld) => world.linear.documents.filter((d) => d.trashed !== true && d.archivedAt === undefined);

  it('puts a folder\'s documents under the page its left-out README matched, with that page\'s text untouched', async () => {
    await fixture.seed({
      'eng/guide/README.md': `# Guide\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
      'eng/guide/child.md': `# Child\n\n${CANARY}`,
    });
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide in Linear. ${CANARY}` }];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.summary?.leftOut.includes('eng/guide/README.md'));
    const guides = live(world).filter((d) => d.title === 'guide' && d.teamId === 'team-eng');
    assert.deepEqual(guides.map((d) => d.id), ['doc-guide'], 'a second guide page');
    assert.equal(guides[0]?.content, `Guide in Linear. ${CANARY}`);
    const childId = (await readIds())['eng/guide/child.md']?.id;
    const child = world.linear.documents.find((d) => d.id === childId);
    assert.equal(child?.parentDocumentId, 'doc-guide');
    // Recorded as the page of a folder without a text, as the sync keeps a folder whose text is left out.
    const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>;
    assert.equal(folders['eng/guide']?.id, 'doc-guide');
  });

  it('does not take a page the left-out README matched when it moved away before the run read it', async () => {
    await fixture.seed({
      'eng/guide/README.md': `# Guide\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
      'eng/guide/child.md': `# Child\n\n${CANARY}`,
    });
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide in Linear. ${CANARY}` }];
    const guide = world.linear.documents[0]!;
    world.linear.beforeQuery = (operation) => {
      if (operation !== 'GetDocuments') return;
      delete world.linear.beforeQuery;
      delete guide.teamId;
      guide.projectId = 'project-api';
      touch(guide);
    };
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const childId = (await readIds())['eng/guide/child.md']?.id;
    const child = world.linear.documents.find((d) => d.id === childId);
    assert.notEqual(child?.parentDocumentId, 'doc-guide');
    const page = world.linear.documents.find((d) => d.id === child?.parentDocumentId);
    assert.equal(page?.teamId, 'team-eng');
    assert.equal(page?.title, 'guide');
    assert.equal(guide.content, `Guide in Linear. ${CANARY}`);
  });

  it('plans and counts the new page of a folder whose left-out README matched a page edited before the run read it', async () => {
    await fixture.seed({
      'eng/guide/README.md': `# Guide\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
      'eng/guide/child.md': `# Child\n\n${CANARY}`,
    });
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide in Linear. ${CANARY}` }];
    const guide = world.linear.documents[0]!;
    world.linear.beforeQuery = (operation) => {
      if (operation !== 'GetDocuments') return;
      delete world.linear.beforeQuery;
      guide.content = `Guide edited. ${CANARY}`;
      touch(guide);
    };
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.initialSync?.createdPages.includes('eng/guide'), 'no replacement page for eng/guide');
    assert.ok(report.summary?.plan.folderPages.includes('eng/guide'), 'the plan does not show the replacement page');
    const eng = report.summary?.capacity.find((entry) => entry.place.kind === 'team' && entry.place.team === 'ENG');
    const made = live(world).filter((d) => d.teamId === 'team-eng' && d.id !== 'doc-guide' && d.createdAt > '2026-01-01T00:00:01Z').length;
    assert.equal(eng?.planned, made, 'the capacity check does not count every new document');
  });

  it('plans no new page for a folder whose recorded page a left-out README matched and a person edited before the run read it', async () => {
    const world = fakeWorld();
    assert.equal((await run(world)).result.exitCode, 0);
    const recorded = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend']?.id;
    const page = world.linear.documents.find((d) => d.id === recorded)!;
    await fixture.seed({
      'eng/backend/README.md': `# Backend\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
      'eng/backend/later.md': `# Later\n\n${CANARY}`,
    });
    world.linear.beforeQuery = (operation) => {
      if (operation !== 'GetDocuments') return;
      delete world.linear.beforeQuery;
      page.content = `Edited. ${CANARY}`;
      touch(page);
    };
    const before = world.linear.documents.length;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.createdPages, []);
    assert.equal(report.summary?.plan.folderPages.includes('eng/backend'), false, 'the plan shows a page the run does not make');
    const laterId = (await readIds())['eng/backend/later.md']?.id;
    assert.equal(world.linear.documents.find((d) => d.id === laterId)?.parentDocumentId, recorded);
    const eng = report.summary?.capacity.find((entry) => entry.place.kind === 'team' && entry.place.team === 'ENG');
    assert.equal(eng?.planned, world.linear.documents.length - before, 'the capacity check counts a page the run does not make');
  });

  for (const [change, apply] of [
    ['moved to another project', (page: FakeDocument) => { delete page.teamId; page.projectId = 'project-api'; }],
    ['trashed', (page: FakeDocument) => { page.trashed = true; }],
  ] as const) {
    it(`gives a new file a new folder page when the recorded one was ${change} before the run read it`, async () => {
      const world = fakeWorld();
      assert.equal((await run(world)).result.exitCode, 0);
      const recorded = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend']?.id;
      const page = world.linear.documents.find((d) => d.id === recorded)!;
      await fixture.seed({ 'eng/backend/later.md': `# Later\n\n${CANARY}` });
      world.linear.beforeQuery = (operation) => {
        if (operation !== 'GetDocuments') return;
        delete world.linear.beforeQuery;
        apply(page);
        touch(page);
      };
      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.initialSync?.failed, []);
      const laterId = (await readIds())['eng/backend/later.md']?.id;
      const parent = world.linear.documents.find((d) => d.id === world.linear.documents.find((d) => d.id === laterId)?.parentDocumentId);
      assert.notEqual(parent?.id, recorded);
      assert.equal(parent?.teamId, 'team-eng');
      assert.equal(parent?.trashed, undefined);
    });
  }

  it('puts a folder\'s documents under the page its README matched when the run leaves that README out while writing', async () => {
    await fixture.seed({ 'eng/guide/README.md': `# Guide\n\n${CANARY}`, 'eng/guide/child.md': `# Child\n\n${CANARY}` });
    const world = fakeWorld();
    const nested = '> '.repeat(130) + CANARY;
    world.linear.documents = [{ id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: nested }];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.initialSync?.leftOutAtWrite.some((entry) => entry.path === 'eng/guide/README.md' && entry.rule === 'markdown-complexity'));
    assert.deepEqual(live(world).filter((d) => d.title === 'guide').map((d) => d.id), ['doc-guide'], 'a second guide page');
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-guide')?.content, nested);
    const childId = (await readIds())['eng/guide/child.md']?.id;
    assert.equal(world.linear.documents.find((d) => d.id === childId)?.parentDocumentId, 'doc-guide');
  });

  it('a README added to a folder recorded in folders.json takes its page over on a second run', async () => {
    const world = fakeWorld();
    assert.equal((await run(world)).result.exitCode, 0);
    const page = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend']?.id;
    await fixture.seed({ 'eng/backend/README.md': `# Backend\n\nThe backend. ${CANARY}` });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.overwritten, ['eng/backend/README.md']);
    assert.equal((await readIds())['eng/backend/README.md']?.id, page);
    const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json').catch(() => '{}')) as Record<string, { id: string }>;
    assert.equal(folders['eng/backend'], undefined);
  });

  it('leaves an over-nested matched document out while initializing valid neighbors', async () => {
    const world = fakeWorld();
    const nested = '> '.repeat(130) + CANARY;
    world.linear.documents.push({id: 'deep', title: 'plan', projectId: 'project-api', content: nested, createdAt: '2026-01-01T00:00:00Z'});
    const {report} = await run(world);
    assert.ok(report.initialSync?.leftOutAtWrite.some((entry) => entry.path === 'eng/notes/plan.md' && entry.rule === 'markdown-complexity'));
    assert.equal(world.linear.documents.find((document) => document.id === 'deep')!.content, nested);
    assert.ok(world.linear.documents.some((document) => document.title === 'notes' && document.parentDocumentId !== undefined));
  });

  /** Every synchronized file has exactly one live document holding its body, in its place, under its title. */
  const assertConverged = async (world: FakeWorld) => {
    const ids = await readIds();
    assert.deepEqual(Object.keys(ids).sort(), SYNCED_PATHS);
    for (const [path, expected] of Object.entries(SYNCED)) {
      const document = world.linear.documents.find((d) => d.id === ids[path]?.id);
      assert.ok(document !== undefined && document.trashed !== true, `${path} has no live document`);
      assert.equal(document.title, expected.title);
      assert.equal(document.content, expected.body, `${path}: content`);
      assert.equal(document.projectId, 'projectId' in expected ? expected.projectId : undefined);
      assert.equal(document.teamId, 'teamId' in expected ? expected.teamId : undefined);
    }
    const keys = live(world).map((d) => `${d.projectId ?? d.teamId}/${d.parentDocumentId ?? ''}/${d.title}`);
    assert.equal(new Set(keys).size, keys.length, 'duplicate documents');
    // The folder without a text has its page, recorded in `folders.json`, and its file's document is under it.
    const backend = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend'];
    const page = world.linear.documents.find((d) => d.id === backend?.id);
    assert.deepEqual([page?.title, page?.teamId, page?.trashed], ['backend', 'team-eng', undefined]);
    assert.equal(world.linear.documents.find((d) => d.id === ids['eng/backend/notes.md']?.id)?.parentDocumentId, page?.id);
    // A document under its folder's page has its update time recorded too, so the first capture need not read it.
    assert.match(await fixture.remote.text(['show', '-s', '--format=%B', 'refs/mdbisync/ids']), new RegExp(`Document-recorded: ${ids['eng/backend/notes.md']?.id} `));
  };

  it('leaves out a file whose reference links would be too large written inline, and initializes the rest', { timeout: 120_000 }, async () => {
    // A few kilobytes of references to one long definition: `fix` would write the destination once per reference.
    const path = 'eng/notes/references.md';
    await fixture.seed({ [path]: `# References\n\n${'[a][r] '.repeat(2_000)}\n\n[r]: https://example.com/${'x'.repeat(1_000)}\n` });
    const world = fakeWorld();
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.summary?.leftOut, ['combined/Guide.md', 'combined/guide.md', 'eng/notes/formula.md', path]);
    assert.ok(report.leftOutRules?.includes('markdown-complexity'), JSON.stringify(report.leftOutRules));
    assert.equal(live(world).length, SYNCED_PATHS.length + FOLDER_PAGES, 'not every other file was written');
    assert.ok(!live(world).some((d) => d.title === 'notes/references'), 'the left-out file reached Linear');
  });

  it('L1-04 and L1-06: creates a document per synchronized file, without front matter, and records the state', async () => {
    const world = fakeWorld();
    const { result, report, summary, graphql } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);

    await assertConverged(world);
    assert.ok(live(world).every((d) => !(d.content ?? '').startsWith('---')), 'front matter reached Linear');
    assert.equal(live(world).length, SYNCED_PATHS.length + FOLDER_PAGES, 'a left-out file reached Linear');

    const after = await refs();
    const tracked = after['refs/heads/main'] as string;
    // `linear` is one commit whose parent is the tracked branch; Linear kept every body, so its tree is the tracked tree.
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@']), tracked);
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^{tree}']), await fixture.remote.text(['rev-parse', `${tracked}^{tree}`]));
    assert.equal(await show('refs/mdbisync/linear:eng/README.md'), TREE['eng/README.md']);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/ids']), FINAL_IDS_MESSAGE);
    assert.equal(await show('refs/mdbisync/uploads:uploads.json'), '{}');
    assert.equal(after['refs/heads/mdbisync/linear'], undefined, 'a sync branch was pushed');

    assert.equal(report.writtenCount, SYNCED_PATHS.length);
    assert.deepEqual(report.initialSync?.created, SYNCED_PATHS);
    // The page of `eng/backend/`, counted apart from the documents (the dry run counts it the same way).
    assert.deepEqual(report.initialSync?.createdPages, ['eng/backend']);
    assert.deepEqual(report.summary?.plan.folderPages, ['eng/backend']);
    assert.match(summary, /^- created 5 documents, and 1 folder page holding only its folder's name;$/m);
    assert.equal(report.record?.hasTrackedParent, true);
    assert.equal(report.record?.reformattedCount, 0);
    assert.deepEqual(report.summary?.leftOut, ['combined/Guide.md', 'combined/guide.md', 'eng/notes/formula.md']);
    assert.match(summary, /Linear now equals the tracked branch/);

    // This create-only run needs no final rereads and stays within the lower budget.
    assert.ok(graphql <= 1.5 * SYNCED_PATHS.length + 5, `${graphql} requests`);
  });

  it('L1-14: a matched document keeps its id and gets the text; an archived one is ignored; a Linear-only one goes to trash', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-plan', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: 'Old text.' },
      { id: 'doc-retired', title: 'backend/retired', teamId: 'team-eng', createdAt: '2026-01-01T00:00:02Z', content: 'Retired.' },
      { id: 'doc-archived', title: 'backend/notes', teamId: 'team-eng', createdAt: '2026-01-01T00:00:03Z', archivedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-formula', title: 'formula', projectId: 'project-api', createdAt: '2026-01-01T00:00:04Z', content: 'Kept.' },
    ];
    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);

    await assertConverged(world);
    assert.equal((await readIds())['eng/notes/plan.md']?.id, 'doc-plan');
    assert.deepEqual(report.initialSync?.overwritten, ['eng/notes/plan.md']);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-retired')?.trashed, true);
    assert.deepEqual(report.initialSync?.trashed, ['eng/doc-retired.md']);
    assert.match(summary, /^\| `eng\/doc-retired\.md` \|$/m);
    const archived = world.linear.documents.find((d) => d.id === 'doc-archived');
    assert.equal(archived?.trashed, undefined);
    assert.equal(archived?.content, undefined);
    // A left-out file's document is neither overwritten nor trashed.
    const formula = world.linear.documents.find((d) => d.id === 'doc-formula');
    assert.equal(formula?.content, 'Kept.');
    assert.equal(formula?.trashed, undefined);
  });

  it('leftovers of an earlier sync: trashed and archived documents with a file\'s title stay as they are, and the file gets a document of its own', async () => {
    const world = fakeWorld();
    // The oldest of each title is a leftover, so a match by age alone would take it.
    world.linear.documents = [
      { id: 'doc-plan-trashed', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: 'Old plan.', trashed: true, archivedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-plan-archived', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:02Z', content: 'Older plan.', archivedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-notes-trashed', title: 'backend/notes', teamId: 'team-eng', createdAt: '2026-01-01T00:00:03Z', content: 'Old notes.', trashed: true, archivedAt: '2026-01-02T00:00:00Z' },
    ];
    const leftovers = structuredClone(world.linear.documents);
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    await assertConverged(world);
    const ids = await readIds();
    for (const path of ['eng/notes/plan.md', 'eng/backend/notes.md']) assert.ok(!leftovers.some((d) => d.id === ids[path]?.id), `${path} took a leftover document`);
    assert.deepEqual(report.initialSync?.overwritten ?? [], []);
    assert.deepEqual(report.initialSync?.trashed ?? [], []);
    for (const leftover of leftovers) assert.deepEqual(world.linear.documents.find((d) => d.id === leftover.id), leftover, `${leftover.id} changed`);
    assert.equal(live(world).filter((d) => d.title === 'plan' && d.projectId === 'project-api').length, 1, 'live documents titled plan');
    // The next sync leaves the leftovers alone too, and writes no document. (It opens the format problems pull
    // request for this tree's lint errors, as it does without leftovers.)
    const writes = world.writes.length;
    const next = await runCli(['sync'], { env: { ...env(), MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '', MDBISYNC_REPORT_FILE: '' }, cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.equal(next.exitCode, 0, next.stderr);
    assert.deepEqual(world.writes.slice(writes), ['POST /pulls']);
    assert.deepEqual(world.github.pullRequests.map((pr) => pr.title), ['Fix Markdown format problems']);
    for (const leftover of leftovers) assert.deepEqual(world.linear.documents.find((d) => d.id === leftover.id), leftover, `${leftover.id} changed`);
  });

  /** Changes the document the next query after the read of every text, as a person can while the run plans. */
  const afterTextRead = (world: FakeWorld, change: () => void) => {
    let read = false;
    world.linear.beforeQuery = (operation) => {
      if (read) {
        delete world.linear.beforeQuery;
        change();
      } else if (operation === 'GetDocuments') read = true;
    };
  };
  /**
   * The only document these runs could overwrite is `doc-plan`; the others are created. A move under a folder's page
   * that sends no text is not an overwrite.
   */
  const updates = (world: FakeWorld) => world.updates.filter((update) => 'content' in update.input).map(() => 'UpdateDocument');

  for (const [label, change] of [
    ['moved to another project', (world: FakeWorld) => { world.linear.documents.find((d) => d.id === 'doc-plan')!.projectId = 'project-handbook'; }],
    ['trashed', (world: FakeWorld) => { const d = world.linear.documents.find((d) => d.id === 'doc-plan')!; d.trashed = true; touch(d); }],
    ['edited', (world: FakeWorld) => { const d = world.linear.documents.find((d) => d.id === 'doc-plan')!; d.content = `Edited. ${CANARY}`; touch(d); }],
    ['deleted', (world: FakeWorld) => { world.linear.documents = world.linear.documents.filter((d) => d.id !== 'doc-plan'); }],
  ] as const) it(`leaves out a matched document ${label} between the listing and the read of its text, and its file`, async () => {
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-plan', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: `Old text. ${CANARY}` }];
    world.linear.beforeQuery = (operation) => {
      if (operation !== 'GetDocuments') return;
      delete world.linear.beforeQuery;
      change(world);
    };
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.summary?.leftOut.includes('eng/notes/plan.md'), JSON.stringify(report.summary?.leftOut));
    assert.ok(report.leftOutRules?.includes('changed-during-run'));
    assert.ok(!report.initialSync?.overwritten.includes('eng/notes/plan.md') && !report.initialSync?.created.includes('eng/notes/plan.md'));
    assert.deepEqual(updates(world), []);
    const plan = world.linear.documents.find((d) => d.id === 'doc-plan');
    if (label === 'deleted') assert.equal(plan, undefined);
    else assert.equal(plan?.content, label === 'edited' ? `Edited. ${CANARY}` : `Old text. ${CANARY}`);
    assert.ok(!live(world).some((d) => d.title === 'plan' && d.id !== 'doc-plan'), 'a second plan document');
    assert.equal((await readIds())['eng/notes/plan.md'], undefined);
    // The other files are written as usual.
    assert.ok(report.initialSync?.created.includes('eng/backend/notes.md'));
  });

  // A title with a `/` is one name: its file and its duplicate are matched by the same title.
  for (const [title, path] of [['plan', 'eng/notes/plan.md'], ['ops/plan', 'eng/notes/ops%2Fplan.md']] as const) it(`trashes no duplicate of a title whose matched document is gone before its write (${title})`, async () => {
    if (title !== 'plan') await fixture.seed({ [path]: `# Plan\n\nSteps. ${CANARY}` });
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-plan', title, projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: `Old text. ${CANARY}` },
      { id: 'doc-plan-copy', title, projectId: 'project-api', createdAt: '2026-01-01T00:00:02Z', content: `Copy. ${CANARY}` },
    ];
    afterTextRead(world, () => { world.linear.documents = world.linear.documents.filter((d) => d.id !== 'doc-plan'); });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(updates(world), []);
    const copy = world.linear.documents.find((d) => d.id === 'doc-plan-copy');
    assert.equal(copy?.trashed, undefined, 'the only document left for the file was trashed');
    assert.deepEqual(report.initialSync?.trashed, []);
    assert.deepEqual(report.initialSync?.leftOutAtWrite.map((entry) => [entry.path, entry.rule]), [[path, 'changed-during-run']]);
  });

  it('neither overwrites nor trashes a document that moves after the plan read it', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-plan', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: `Old text. ${CANARY}` },
      { id: 'doc-retired', title: 'backend/retired', teamId: 'team-eng', createdAt: '2026-01-01T00:00:02Z', content: `Retired. ${CANARY}` },
    ];
    afterTextRead(world, () => {
      for (const d of world.linear.documents) if (d.id === 'doc-plan' || d.id === 'doc-retired') {
        delete d.teamId;
        d.projectId = 'project-handbook';
      }
    });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(updates(world), []);
    const plan = world.linear.documents.find((d) => d.id === 'doc-plan');
    assert.equal(plan?.content, `Old text. ${CANARY}`);
    const retired = world.linear.documents.find((d) => d.id === 'doc-retired');
    assert.equal(retired?.trashed, undefined);
    assert.deepEqual(report.initialSync?.trashed, []);
    const leftOut = report.initialSync?.leftOutAtWrite.filter((entry) => entry.rule === 'changed-during-run').map((entry) => entry.path).sort();
    assert.deepEqual(leftOut, ['eng/doc-retired.md', 'eng/notes/plan.md']);
    assert.ok(report.initialSync?.created.includes('eng/backend/notes.md'));
  });

  it('trashes a page without a file only after its pages, and keeps it with a page edited since the plan read it', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide. ${CANARY}` },
      { id: 'doc-page', title: 'child', teamId: 'team-eng', parentDocumentId: 'doc-guide', createdAt: '2026-01-01T00:00:02Z', content: `Child. ${CANARY}` },
    ];
    const child = world.linear.documents[1]!;
    afterTextRead(world, () => { child.content = `Edited. ${CANARY}`; touch(child); });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(child.trashed, undefined, 'the edited page went to the trash');
    assert.equal(child.archivedAt, undefined, 'the edited page was archived with its parent');
    assert.equal(child.content, `Edited. ${CANARY}`);
    const guide = world.linear.documents.find((d) => d.id === 'doc-guide');
    assert.equal(guide?.trashed, undefined, 'the page holding an edited page went to the trash');
    assert.deepEqual(report.initialSync?.trashed, []);
    assert.deepEqual(report.initialSync?.leftOutAtWrite.map((entry) => [entry.path, entry.rule]), [['eng/doc-page.md', 'changed-during-run'], ['eng/doc-guide.md', 'changed-during-run']]);
  });

  it('trashes the pages of a page without a file before the page, each on its own', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide. ${CANARY}` },
      { id: 'doc-page', title: 'child', teamId: 'team-eng', parentDocumentId: 'doc-guide', createdAt: '2026-01-01T00:00:02Z', content: `Child. ${CANARY}` },
    ];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.trashed, ['eng/doc-guide.md', 'eng/doc-page.md']);
    // Each in the trash on its own, so each restores on its own.
    for (const id of ['doc-guide', 'doc-page']) assert.equal(world.linear.documents.find((d) => d.id === id)?.trashed, true, id);
  });

  it('keeps a page without a file when a page arrives under it after the plan', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      { id: 'doc-guide', title: 'guide', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Guide. ${CANARY}` },
      { id: 'doc-page', title: 'child', teamId: 'team-eng', parentDocumentId: 'doc-guide', createdAt: '2026-01-01T00:00:02Z', content: `Child. ${CANARY}` },
    ];
    world.linear.writes.reject = (name) => {
      if (name === 'CreateDocument' && !world.linear.documents.some((d) => d.id === 'doc-new')) {
        world.linear.documents.push({ id: 'doc-new', title: 'new', teamId: 'team-eng', parentDocumentId: 'doc-guide', createdAt: '2026-01-01T00:00:03Z', content: `New. ${CANARY}` });
      }
      return false;
    };
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.trashed, ['eng/doc-page.md']);
    const guide = world.linear.documents.find((d) => d.id === 'doc-guide');
    assert.equal(guide?.trashed, undefined);
    assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path: 'eng/doc-guide.md', rule: 'changed-during-run' }]);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-new')?.archivedAt, undefined);
  });

  it('keeps a document without a file that got its first page after the plan', async () => {
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-leaf', title: 'leaf', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Leaf. ${CANARY}` }];
    let attached = false;
    world.linear.writes.reject = (name) => {
      if (name === 'CreateDocument' && !attached) {
        attached = true;
        world.linear.documents.push({ id: 'doc-new', title: 'new', teamId: 'team-eng', parentDocumentId: 'doc-leaf', createdAt: '2026-01-01T00:00:03Z', content: `New. ${CANARY}` });
      }
      return false;
    };
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(attached);
    assert.deepEqual(report.initialSync?.trashed, []);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-leaf')?.trashed, undefined);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-new')?.archivedAt, undefined);
  });

  it('keeps a document without a file that got its first page right before its read in the trash loop', async () => {
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-leaf', title: 'leaf', teamId: 'team-eng', createdAt: '2026-01-01T00:00:01Z', content: `Leaf. ${CANARY}` }];
    let written = false;
    let attached = false;
    const { result, report } = await run(world, {}, (fetch) => async (input, init) => {
      const call = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: Record<string, unknown> } : undefined;
      if (call?.operationName === 'CreateDocument') written = true;
      // Once the writes are done, right before the document's own read in the trash loop.
      if (call?.operationName === 'GetDocument' && call.variables?.id === 'doc-leaf' && written && !attached) {
        attached = true;
        world.linear.documents.push({ id: 'doc-new', title: 'new', teamId: 'team-eng', parentDocumentId: 'doc-leaf', createdAt: '2026-01-01T00:00:03Z', content: `New. ${CANARY}` });
      }
      return fetch(input, init);
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(attached);
    assert.deepEqual(report.initialSync?.trashed, []);
    assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path: 'eng/doc-leaf.md', rule: 'changed-during-run' }]);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-leaf')?.trashed, undefined);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-new')?.archivedAt, undefined);
  });

  it('lists nothing before the trash, and a failed read right before a trash is a write failure with a summary', async () => {
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-retired', title: 'retired', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: 'Retired.' }];
    let written = false;
    let listedAfterWrites = false;
    const failing = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const call = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: Record<string, unknown> } : undefined;
      if (call?.operationName === 'CreateDocument') written = true;
      if (call?.operationName === 'ListDocuments' && written) listedAfterWrites = true;
      if (call?.operationName === 'GetDocument' && call.variables?.id === 'doc-retired' && written) {
        return new Response(JSON.stringify({ errors: [{ message: 'Read failed', extensions: { code: 'INTERNAL_SERVER_ERROR' } }], data: null }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input, init);
    };
    const first = await run(world, {}, failing);
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
    assert.equal(first.report.code, 'write-failed');
    assert.equal(listedAfterWrites, false);
    assert.deepEqual(first.report.initialSync?.failed.map((entry) => [entry.path, entry.operation]), [['eng/notes/doc-retired.md', 'GetDocument']]);
    assert.match(first.summary, /^\| `eng\/notes\/doc-retired\.md` \| GetDocument \|/m);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-retired')?.trashed, undefined);
    assert.equal((await refs())['refs/mdbisync/linear'], undefined);

    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.deepEqual(second.report.initialSync?.trashed, ['eng/notes/doc-retired.md']);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-retired')?.trashed, true);
  });

  for (const operation of ['UpdateDocument', 'TrashDocument'] as const) {
    it(`skips a later document moved to another project during the first ${operation}`, async () => {
      const world = fakeWorld();
      const overwrite = operation === 'UpdateDocument';
      const backend = { id: 'doc-backend', title: 'backend', teamId: 'team-eng', createdAt: '2026-01-01T00:00:00Z', content: '# backend\n' };
      const first = { id: 'doc-first', title: overwrite ? 'notes' : 'retired-first', teamId: 'team-eng',
        ...(overwrite ? { parentDocumentId: backend.id } : {}), createdAt: '2026-01-01T00:00:01Z', content: 'First text.' };
      const later = { id: 'doc-later', title: overwrite ? 'plan' : 'retired-later', projectId: 'project-api',
        createdAt: '2026-01-01T00:00:02Z', content: 'Later text.', trashed: false };
      world.linear.documents = overwrite ? [backend, first, later] : [first, later];
      let moved = false;
      world.linear.writes.reject = (name, variables) => {
        if (name === operation && variables.id === first.id) {
          later.projectId = 'project-handbook';
          touch(later);
          moved = true;
        }
        return false;
      };

      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(moved, 'the earlier document reached its write');
      const path = overwrite ? 'eng/notes/plan.md' : 'eng/notes/doc-later.md';
      assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);
      assert.equal(later.content, 'Later text.');
      assert.equal(later.trashed, false);
      assert.equal(later.projectId, 'project-handbook');
      // The one write of text or trash; the overwritten document's move under its folder's page sends no text.
      assert.equal(overwrite ? updates(world).length : world.writes.filter((name) => name === operation).length, 1);
    });
  }

  it('L1-18: run again with nothing changed writes nothing and leaves the refs as they are', async () => {
    const world = fakeWorld();
    assert.equal((await run(world)).result.exitCode, 0);
    const before = await refs();
    const documents = structuredClone(world.linear.documents);
    const writes = world.linear.writes.count;

    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(await refs(), before);
    assert.deepEqual(world.linear.documents, documents);
    assert.equal(world.linear.writes.count, writes);
    assert.equal(report.writtenCount, 0);
    assert.deepEqual(report.initialSync?.unchanged, SYNCED_PATHS);
    assert.equal(report.record?.moved, false);
  });

  it('L1-19: with the state refs deleted, a new run rebuilds them without duplicates', async () => {
    const world = fakeWorld();
    assert.equal((await run(world)).result.exitCode, 0);
    const idsBefore = await readIds();
    for (const store of ['linear', 'ids', 'uploads']) await fixture.remote.run(['update-ref', '-d', `refs/mdbisync/${store}`]);

    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const after = await refs();
    for (const store of ['linear', 'ids', 'uploads']) assert.ok(after[`refs/mdbisync/${store}`] !== undefined, `${store} was not rebuilt`);
    assert.deepEqual(await readIds(), idsBefore);
    assert.equal(world.linear.documents.length, SYNCED_PATHS.length + FOLDER_PAGES);
    assert.equal(report.writtenCount, 0);
    await assertConverged(world);
  });

  it('L1-15: a run stopped after some documents records them; the next run skips them and records the state once', async () => {
    const world = fakeWorld();
    // The engine reads its test hooks from its own process environment.
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
    Object.assign(process.env, hooks);
    let first;
    try {
      first = await run(world);
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
    assert.equal(first.report.code, 'stopped');
    assert.equal(first.report.writtenCount, 2);
    assert.equal(first.report.stoppedEarly, true);
    assert.equal(first.report.progressRecorded, true);
    assert.match(first.summary, /Run initial sync again with the same inputs/);
    const after = await refs();
    assert.equal(after['refs/mdbisync/linear'], undefined, 'a stopped run recorded linear');
    const progressMessage = await fixture.remote.text(['show', '-s', '--format=%B', 'refs/mdbisync/ids']);
    assert.equal(progressMessage.split('\n')[0], PROGRESS_MESSAGE);
    assert.match(progressMessage, /^Direction: git-to-linear$/m);
    // The progress commit holds the written documents' ids and the ids chosen for the ones still to create.
    const progress = await readIds();
    assert.deepEqual(Object.keys(progress).sort(), SYNCED_PATHS);
    for (const path of SYNCED_PATHS.slice(0, 2)) assert.ok(live(world).some((d) => d.id === progress[path]?.id), `${path} is not written`);

    // The sync does not run on a half-written id map.
    const sync = await runCli(['sync'], { env: { ...env(), MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }, cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.equal(sync.exitCode, NO_STATE_EXIT_CODE, sync.stderr);
    assert.match(sync.stdout, /An initial sync stopped before it finished/);

    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    // The resumed run creates the rest with the ids chosen before the stop, so links to them stay right.
    const completed = await readIds();
    assert.deepEqual(Object.keys(completed).sort(), SYNCED_PATHS);
    for (const path of SYNCED_PATHS) {
      assert.equal(completed[path]?.id, progress[path]?.id);
      assert.match(completed[path]?.observedDigest ?? '', /^[0-9a-f]{64}$/);
      if (progress[path]?.observedDigest !== undefined) assert.equal(completed[path]?.observedDigest, progress[path].observedDigest);
    }
    assert.equal(second.report.resumed, true);
    assert.equal(second.report.skippedCompletedCount, 2);
    assert.equal(second.report.writtenCount, SYNCED_PATHS.length - 2);
    assert.equal(await fixture.remote.text(['rev-list', '--count', 'refs/mdbisync/linear', '^refs/heads/main']), '1');
    await assertConverged(world);
  });

  it('a resumed run skips what the stopped run wrote, whatever form Linear stored it in', async () => {
    const world = fakeWorld();
    // A form the format module does not predict, as for some links to attachments.
    world.linear.store = (content) => `${content}\n\nStored.`;
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const written = JSON.parse(await show('refs/mdbisync/ids:written.json')) as Record<string, string>;
    assert.deepEqual(Object.keys(written).sort(), SYNCED_PATHS.slice(0, 2));
    // Each receipt carries the sync's signature: Linear's form alone does not show the document holds the text.
    const macs = JSON.parse(await show('refs/mdbisync/ids:written-macs.json')) as Record<string, string>;
    assert.deepEqual(Object.keys(macs).sort(), SYNCED_PATHS.slice(0, 2));

    delete world.linear.writes.rateLimitAt;
    const writes = world.linear.writes.count;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.skippedCompletedCount, 2);
    assert.equal(world.linear.writes.count - writes, SYNCED_PATHS.length - 2 + NESTING_WRITES);
    // The finished state keeps no progress files.
    assert.equal((await fixture.remote.run(['cat-file', '-e', 'refs/mdbisync/ids:written.json'], { okCodes: [0, 128] })).code, 128);
    assert.equal((await fixture.remote.run(['cat-file', '-e', 'refs/mdbisync/ids:written-macs.json'], { okCodes: [0, 128] })).code, 128);
  });

  it('a resumed run writes again a document a member edited since the stop, so the edit is never recorded unchecked', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const [edited, untouched] = SYNCED_PATHS as [string, string];
    const progress = await readIds();
    const document = world.linear.documents.find((d) => d.id === progress[edited]?.id);
    assert.ok(document !== undefined, `${edited} was not written by the first run`);
    const added = 'unchecked-edit-5f1c08';
    document.content = `${document.content ?? ''}\n\n${added}`;
    touch(document);

    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.resumed, true);
    assert.ok(report.initialSync?.overwritten.includes(edited), `${edited} was skipped with its edit`);
    assert.deepEqual(report.initialSync?.skippedCompleted, [untouched]);
    assert.equal(report.record?.reformattedCount, 0);
    await assertConverged(world);

    // Neither the record nor any other pushed ref holds the edit, and the next sync proposes nothing.
    const holding = async () => {
      const all = Object.keys(await refs());
      const found = await fixture.remote.run(['grep', '-l', '-F', added, ...all], { okCodes: [0, 1] });
      return found.stdout.toString().trim();
    };
    assert.equal(await holding(), '');
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^{tree}']), await fixture.remote.text(['rev-parse', 'refs/heads/main^{tree}']));
    const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.equal(sync.exitCode, 0, sync.stderr);
    assert.deepEqual(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems'), [], 'a sync pull request was opened');
    assert.equal(await holding(), '');
  });

  it('a resumed run does not trust a write receipt the sync did not sign, so a forged one never records a body unchecked', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const [forged, untouched] = SYNCED_PATHS as [string, string];
    // The stopped run signed the receipts of what it wrote.
    const git = fixture.remote;
    const tip = await git.revParse('refs/mdbisync/ids');
    assert.deepEqual([...(await readWrittenMacs(git, tip)).keys()].sort(), [forged, untouched]);

    // Someone who may push the state and edit the document puts another body in it and rewrites the progress
    // commit so its receipt matches the document as it is now: same text hash, the new observed digest, the old signatures.
    const ids = await readIdMap(git, tip);
    const document = world.linear.documents.find((d) => d.id === ids.get(forged)?.id);
    assert.ok(document !== undefined, `${forged} was not written by the first run`);
    const added = 'forged-body-7d2e41';
    document.content = `# Handbook\n\n${added}`;
    touch(document);
    ids.set(forged, { ...(ids.get(forged) as IdEntry), observedDigest: observedDigest({ ...document, updatedAt: document.updatedAt ?? document.createdAt } as unknown as LinearDocument) });
    const forgedTip = await commitIds(git, tip, ids, NEUTRAL_IDENTITY, {
      message: await git.text(['show', '-s', '--format=%B', tip]),
      always: true,
      written: await readWrittenHashes(git, tip),
      writtenMacs: await readWrittenMacs(git, tip),
    });
    await git.run(['update-ref', 'refs/mdbisync/ids', forgedTip, tip]);

    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.resumed, true);
    assert.ok(report.initialSync?.overwritten.includes(forged), `${forged} was trusted on the forged receipt`);
    assert.deepEqual(report.initialSync?.skippedCompleted, [untouched]);
    assert.equal(document.content, SYNCED[forged as keyof typeof SYNCED].body);
    await assertConverged(world);
    // No pushed ref holds the forged body: it was neither recorded nor signed.
    const all = Object.keys(await refs());
    assert.equal((await fixture.remote.run(['grep', '-l', '-F', added, ...all], { okCodes: [0, 1] })).stdout.toString().trim(), '');
  });

  it('a resume from progress without signatures or a direction writes again what it cannot compare', async () => {
    const world = fakeWorld();
    // A form the format module does not predict: the document cannot show it holds the file's text.
    world.linear.store = (content) => `${content}\n\nStored.`;
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const git = fixture.remote;
    const tip = await git.revParse('refs/mdbisync/ids');
    const unsigned = await commitIds(git, tip, await readIdMap(git, tip), NEUTRAL_IDENTITY, {
      message: (await git.text(['show', '-s', '--format=%B', tip])).replace(/^Direction: git-to-linear\n?/m, ''),
      always: true,
      written: await readWrittenHashes(git, tip),
    });
    assert.deepEqual(await readWrittenMacs(git, unsigned), new Map());
    await git.run(['update-ref', 'refs/mdbisync/ids', unsigned, tip]);

    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.resumed, true);
    assert.deepEqual(report.initialSync?.skippedCompleted, []);
    for (const path of SYNCED_PATHS.slice(0, 2)) assert.ok(report.initialSync?.overwritten.includes(path), `${path} was skipped on an unsigned receipt`);
  });

  it('a document found holding a newer text drops the stopped write, so a file that goes back to the written text is written again', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const [first] = SYNCED_PATHS as [string];
    const original = TREE[first] as string;
    const revised = `# Handbook\n\nRevised. ${CANARY}`;
    const firstId = (await readIds())[first]?.id;
    const document = world.linear.documents.find((d) => d.id === firstId);
    assert.ok(document !== undefined, `${first} was not written by the first run`);
    // Git and Linear both move to the same new text; the next run finds the document holding it and stops again.
    await fixture.seed({ [first]: `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n${revised}` });
    document.content = revised;
    touch(document);
    world.linear.writes.rateLimitAt = world.linear.writes.count + 2;
    const second = await run(world);
    assert.equal(second.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.ok(second.report.initialSync?.unchanged.includes(first), `${first} was not found holding its text`);

    // The file goes back to the text the first run wrote: Linear still holds the newer one, so it is written again.
    await fixture.seed({ [first]: original });
    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.initialSync?.overwritten.includes(first), `${first} was skipped holding the newer text`);
    assert.equal(report.record?.reformattedCount, 0);
    assert.equal(document.content, SYNCED[first as keyof typeof SYNCED].body);
    await assertConverged(world);
  });

  it('a run that stops while only trashing still marks the initial sync unfinished, so the sync waits', async () => {
    const world = fakeWorld();
    assert.equal((await run(world)).result.exitCode, 0);
    world.linear.documents.push({ id: 'doc-extra', title: 'extra', projectId: 'project-api', createdAt: '2026-01-03T00:00:00Z', content: 'Extra.' });
    world.linear.writes.rateLimitAt = world.linear.writes.count + 1;

    const { result, report } = await run(world);
    assert.equal(result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(report.writtenCount, 0);
    assert.equal(report.stoppedEarly, true);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/ids']), PROGRESS_MESSAGE);
    const sync = await runCli(['sync'], { env: { ...env(), MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }, cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.equal(sync.exitCode, NO_STATE_EXIT_CODE, sync.stderr);
  });

  const changesSinceStop: { name: string; change: (document: FakeWorld['linear']['documents'][number]) => void }[] = [
    { name: 'renamed', change: (document) => { document.title = 'Renamed in Linear'; } },
    { name: 'moved out of the synchronized places', change: (document) => { document.teamId = 'team-docs'; } },
    { name: 'trashed', change: (document) => { document.trashed = true; document.archivedAt = new Date().toISOString(); } },
  ];
  for (const { name, change } of changesSinceStop) {
    it(`a resumed run keeps a document the stopped run created and a person ${name} since; the first sync takes the change in`, async () => {
      const world = fakeWorld();
      world.linear.writes.rateLimitAt = 5;
      assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
      const path = 'eng/backend/notes.md';
      const id = (await readIds())[path]?.id as string;
      const document = world.linear.documents.find((d) => d.id === id);
      assert.ok(document !== undefined && document.content === SYNCED[path].body, `${path} was not written by the first run`);
      change(document);
      touch(document);
      const changed = structuredClone(document);

      delete world.linear.writes.rateLimitAt;
      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(report.resumed, true);
      assert.ok(report.initialSync?.skippedCompleted.includes(path), JSON.stringify(report.initialSync));
      assert.ok(!report.initialSync?.created.includes(path) && !report.initialSync?.trashed.some((trashed) => trashed.includes(id)));
      assert.deepEqual(report.initialSync?.leftOutAtWrite, []);
      // One document holds the file's text, left as the person changed it.
      assert.deepEqual(world.linear.documents.filter((d) => d.content === SYNCED[path].body).map((d) => d.id), [id]);
      assert.deepEqual(world.linear.documents.find((d) => d.id === id), changed);
      assert.equal((await readIds())[path]?.id, id);

      const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
      assert.equal(sync.exitCode, 0, sync.stderr);
      assert.deepEqual(world.linear.documents.filter((d) => d.content === SYNCED[path].body).map((d) => d.id), [id]);
      assert.deepEqual(world.linear.documents.find((d) => d.id === id), changed);
      assert.equal((await fixture.remote.run(['cat-file', '-e', `refs/mdbisync/linear:${path}`], { okCodes: [0, 128] })).code, 128);
      // A renamed document's file follows it; a moved or trashed one leaves the synchronized files.
      const at = Object.entries(await readIds()).filter(([, entry]) => entry.id === id).map(([mapped]) => mapped);
      assert.deepEqual(at, name === 'renamed' ? ['eng/backend/Renamed in Linear.md'] : []);
    });
  }

  for (const edit of ['edited in Linear', 'changed in git'] as const) {
    it(`a resumed run leaves out a document the stopped run created that a person renamed since and that was ${edit}; the first sync keeps one document`, async () => {
      const world = fakeWorld();
      world.linear.writes.rateLimitAt = 5;
      assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
      const path = 'eng/backend/notes.md';
      const id = (await readIds())[path]?.id as string;
      const document = world.linear.documents.find((d) => d.id === id);
      assert.ok(document !== undefined);
      document.title = 'Renamed in Linear';
      if (edit === 'edited in Linear') document.content = `${document.content ?? ''}\n\nTyped in Linear.`;
      else await fixture.seed({ [path]: `# Notes\n\nRevised. ${CANARY}` });
      touch(document);
      const changed = structuredClone(document);

      delete world.linear.writes.rateLimitAt;
      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);
      assert.deepEqual(report.initialSync?.trashed, []);
      assert.ok(!report.initialSync?.created.includes(path));
      // Neither overwritten, trashed nor duplicated; its id stays reserved for the path.
      assert.deepEqual(world.linear.documents.find((d) => d.id === id), changed);
      assert.equal(world.linear.documents.filter((d) => d.title === 'notes').length, 0);
      assert.equal((await readIds())[path], undefined);
      assert.equal((JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>)[path], id);

      // The sync takes the document in at its new title as Linear holds it, and creates no document for the file,
      // on the first run or the next.
      for (let syncs = 0; syncs < 2; syncs += 1) {
        const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
        assert.equal(sync.exitCode, 0, sync.stderr);
      }
      assert.deepEqual(world.linear.documents.filter((d) => d.content?.includes('# Notes') === true).map((d) => d.id), [id]);
      assert.deepEqual(world.linear.documents.find((d) => d.id === id), changed);
      const at = Object.entries(await readIds()).filter(([, entry]) => entry.id === id).map(([mapped]) => mapped);
      assert.deepEqual(at, ['eng/backend/Renamed in Linear.md']);
    });
  }

  it('a resumed run that Linear rate limits while it reads the stopped run\'s documents stops and runs again', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 5;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const path = 'eng/backend/notes.md';
    const id = (await readIds())[path]?.id as string;
    const document = world.linear.documents.find((d) => d.id === id);
    assert.ok(document !== undefined);
    document.trashed = true;
    touch(document);
    delete world.linear.writes.rateLimitAt;

    let limited = false;
    const wrap = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const request = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { ids?: string[] } } : undefined;
      if (!limited && request?.operationName === 'GetDocuments' && request.variables?.ids?.includes(id) === true) {
        limited = true;
        return new Response(JSON.stringify({ errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input, init);
    };
    const stopped = await run(world, {}, wrap);
    assert.ok(limited, 'the fault never fired');
    assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
    assert.equal(stopped.report.code, 'stopped');

    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.initialSync?.skippedCompleted.includes(path));
    assert.deepEqual(world.linear.documents.filter((d) => d.content?.includes('# Notes') === true).map((d) => d.id), [id]);
  });

  it('a resumed run does not keep a document the stopped run created that a person gave another file\'s title: it is that title\'s newer duplicate', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 5;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const path = 'eng/backend/notes.md';
    const id = (await readIds())[path]?.id as string;
    const document = world.linear.documents.find((d) => d.id === id);
    assert.ok(document !== undefined);
    // Out from under the page of `eng/backend/`, to the top level, with the title of `eng/README.md`.
    delete document.parentDocumentId;
    document.title = 'README';
    touch(document);

    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.initialSync?.trashed.includes('eng/README.md'), JSON.stringify(report.initialSync));
    assert.ok(report.initialSync?.created.includes(path));
    assert.notEqual((await readIds())[path]?.id, id);
    await assertConverged(world);
  });

  it('a resumed run writes again a document whose file changed after the stop', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 3;
    assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
    const [changed] = SYNCED_PATHS as [string];
    assert.ok(live(world).some((d) => d.content === SYNCED[changed as keyof typeof SYNCED].body), `${changed} was not written by the first run`);
    await fixture.seed({ [changed]: `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\nRevised. ${CANARY}` });

    delete world.linear.writes.rateLimitAt;
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.resumed, true);
    assert.ok(report.initialSync?.overwritten.includes(changed), `${changed} was skipped`);
    const id = (await readIds())[changed]?.id;
    assert.equal(world.linear.documents.find((d) => d.id === id)?.content, `# Handbook\n\nRevised. ${CANARY}`);
    assert.equal(report.record?.reformattedCount, 0);
  });

  it('L1-17: a document created before its id was pushed is adopted by its title, not created again', async () => {
    const world = fakeWorld();
    // What a run killed right after creating the document leaves behind: the document, and no state.
    world.linear.documents = [{ id: 'doc-orphan', title: 'plan', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: SYNCED['eng/notes/plan.md'].body }];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal((await readIds())['eng/notes/plan.md']?.id, 'doc-orphan');
    assert.deepEqual(report.initialSync?.unchanged, ['eng/notes/plan.md']);
    await assertConverged(world);
  });

  // `eng/0/A.md` comes before its folder's text `eng/0/README.md` in path order: it is written before its folder's
  // page, at the top level, with the title `A` that the root file `eng/A.md` has too.
  describe('a run stopped in the nested write order', () => {
    const NESTED = {
      'eng/0/A.md': `# Child\n\nUnder zero. ${CANARY}`,
      'eng/0/README.md': `# Zero\n\nThe folder. ${CANARY}`,
      'eng/A.md': `# Root\n\nAt the root. ${CANARY}`,
    };
    const PATHS = [...SYNCED_PATHS, ...Object.keys(NESTED)].sort();
    const body = (path: keyof typeof NESTED) => NESTED[path];

    /** Each file has one live document, the one its id names, with its body, title and parent. */
    const assertNested = async (world: FakeWorld) => {
      const ids = await readIds();
      assert.deepEqual(Object.keys(ids).sort(), PATHS);
      const document = (path: string) => world.linear.documents.find((d) => d.id === ids[path]?.id && d.trashed !== true);
      const zero = document('eng/0/README.md');
      assert.deepEqual([zero?.title, zero?.teamId, zero?.parentDocumentId, zero?.content], ['0', 'team-eng', undefined, body('eng/0/README.md')]);
      const child = document('eng/0/A.md');
      assert.deepEqual([child?.title, child?.teamId, child?.parentDocumentId, child?.content], ['A', 'team-eng', zero?.id, body('eng/0/A.md')]);
      const root = document('eng/A.md');
      assert.deepEqual([root?.title, root?.teamId, root?.parentDocumentId, root?.content], ['A', 'team-eng', undefined, body('eng/A.md')]);
      const keys = live(world).map((d) => `${d.projectId ?? d.teamId}/${d.parentDocumentId ?? ''}/${d.title}`);
      assert.equal(new Set(keys).size, keys.length, 'duplicate documents');
    };

    for (let stopAfter = 1; stopAfter < PATHS.length; stopAfter += 1) {
      it(`keeps each file's document when it resumes after ${stopAfter} documents`, async () => {
        await fixture.seed(NESTED);
        const world = fakeWorld();
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(stopAfter) };
        Object.assign(process.env, hooks);
        let first;
        try {
          first = await run(world);
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
        assert.equal(first.report.code, 'stopped', first.result.stderr);
        const progress = await readIds();
        // The dry run plans what the resumed run does: no written document goes to another file or to the trash.
        const dry = await run(world, { MDBISYNC_CONFIRM: 'false' });
        const written = PATHS.filter((path) => live(world).some((d) => d.id === progress[path]?.id));
        assert.deepEqual(dry.report.summary?.plan.overwrite.filter((path) => !written.includes(path)), []);
        assert.deepEqual(dry.report.summary?.plan.trash, []);

        const second = await run(world);
        assert.equal(second.result.exitCode, 0, second.result.stderr);
        assert.equal(second.report.resumed, true);
        await assertNested(world);
        // Every document keeps the id the stopped run chose for its file: none moves to another file.
        const completed = await readIds();
        for (const path of PATHS) assert.equal(completed[path]?.id, progress[path]?.id, path);
      });
    }

    it('leaves out a document the stopped run wrote that a person moved to the top level and edited since', async () => {
      const world = fakeWorld();
      world.linear.writes.rateLimitAt = 5;
      assert.equal((await run(world)).result.exitCode, INCOMPLETE_EXIT_CODE);
      const path = 'eng/backend/notes.md';
      const id = (await readIds())[path]?.id as string;
      const document = world.linear.documents.find((d) => d.id === id);
      assert.ok(document?.parentDocumentId !== undefined && document.content === SYNCED[path].body, `${path} was not written under its page`);
      delete document.parentDocumentId;
      document.content = `${document.content ?? ''}\n\nTyped in Linear.`;
      touch(document);
      const changed = structuredClone(document);

      delete world.linear.writes.rateLimitAt;
      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);
      assert.deepEqual(world.linear.documents.find((d) => d.id === id), changed);
    });

    it('keeps each file\'s document when the run is killed right after it created the child at the top level', async () => {
      await fixture.seed(NESTED);
      const world = fakeWorld();
      const values = env();
      const inputs = readInputs((name) => values[environmentName(name) as keyof typeof values] ?? '');
      const stateRefs = async () => Object.fromEntries(Object.entries(await refs()).filter(([ref]) => ref.startsWith('refs/mdbisync/')));
      // What a killed process leaves: the state refs as they were when the child was created, and nothing pushed after.
      let left: Record<string, string> | undefined;
      const killed = new Error('killed');
      const checkpoint = async (name: string) => {
        if (name !== 'document-created-before-ids-push' || left !== undefined) return;
        if (!world.linear.documents.some((d) => d.content === body('eng/0/A.md'))) return;
        left = await stateRefs();
        throw killed;
      };
      await assert.rejects(runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
        await confirmInitialSync(context, { config: inputs.state, stopAfterDocuments: undefined, checkpoint });
      }), (error) => error === killed);
      assert.ok(left !== undefined, 'the child was not created');
      const now = await stateRefs();
      for (const ref of Object.keys(now)) if (left[ref] === undefined) await fixture.remote.run(['update-ref', '-d', ref]);
      for (const [ref, oid] of Object.entries(left)) await fixture.remote.run(['update-ref', ref, oid]);
      const child = world.linear.documents.find((d) => d.content === body('eng/0/A.md'));

      const { result } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      await assertNested(world);
      assert.equal((await readIds())['eng/0/A.md']?.id, child?.id);
    });

    it('gives the child\'s waiting document the new text of a file changed since the stop', async () => {
      await fixture.seed(NESTED);
      const world = fakeWorld();
      const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
      Object.assign(process.env, hooks);
      try {
        assert.equal((await run(world)).report.code, 'stopped');
      } finally {
        for (const name of Object.keys(hooks)) delete process.env[name];
      }
      const child = (await readIds())['eng/0/A.md']?.id as string;
      const revised = `# Child\n\nRevised. ${CANARY}`;
      await fixture.seed({ 'eng/0/A.md': revised });

      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.initialSync?.leftOutAtWrite, []);
      assert.ok(report.initialSync?.overwritten.includes('eng/0/A.md'));
      const ids = await readIds();
      const zero = world.linear.documents.find((d) => d.id === ids['eng/0/README.md']?.id);
      const document = world.linear.documents.find((d) => d.id === child);
      assert.deepEqual([ids['eng/0/A.md']?.id, document?.content, document?.parentDocumentId], [child, revised, zero?.id]);
      assert.notEqual(ids['eng/A.md']?.id, child);
    });

    for (const change of ['deleted', 'renamed', 'renamed and edited'] as const) {
      it(`keeps the child's document out of another file when the child's file was ${change} in git before the resume`, async () => {
        // Long enough for git to see a small edit as a rename.
        const original = `# Child\n\n${['Under zero.', 'A second line.', 'A third line.', 'A fourth line.'].join('\n')} ${CANARY}\n`;
        await fixture.seed({ ...NESTED, 'eng/0/A.md': original });
        const world = fakeWorld();
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
        Object.assign(process.env, hooks);
        try {
          assert.equal((await run(world)).report.code, 'stopped');
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
        const child = (await readIds())['eng/0/A.md']?.id as string;
        assert.equal(world.linear.documents.find((d) => d.id === child)?.parentDocumentId, undefined, 'the child does not wait');
        // Edited a little, it is still a rename to git; an edit git sees as a new file leaves it as for a deleted one.
        const renamed = change === 'renamed and edited' ? `${original}More.\n` : original;
        await fixture.seed(change === 'deleted' ? {} : { 'eng/0/B.md': renamed }, { remove: ['eng/0/A.md'] });

        const { result, report } = await run(world);
        assert.equal(result.exitCode, 0, result.stderr);
        const ids = await readIds();
        const root = world.linear.documents.find((d) => d.id === ids['eng/A.md']?.id);
        assert.deepEqual([root?.id === child, root?.content], [false, body('eng/A.md')]);
        const document = world.linear.documents.find((d) => d.id === child);
        assert.deepEqual([document?.content, document?.trashed ?? false, report.initialSync?.trashed], [change === 'deleted' ? original : renamed, false, []]);
        if (change !== 'deleted') {
          const zero = world.linear.documents.find((d) => d.id === ids['eng/0/README.md']?.id);
          assert.deepEqual([ids['eng/0/B.md']?.id, document?.parentDocumentId, document?.title], [child, zero?.id, 'B']);
        } else {
          assert.equal(Object.values(ids).some((entry) => entry.id === child), false);
        }
      });
    }

    it('keeps a renamed child\'s document across a second stop before it is moved and retitled', async () => {
      await fixture.seed(NESTED);
      const world = fakeWorld();
      const stopAfter = async (documents: number) => {
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(documents) };
        Object.assign(process.env, hooks);
        try {
          assert.equal((await run(world)).report.code, 'stopped');
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
      };
      await stopAfter(2);
      const child = (await readIds())['eng/0/A.md']?.id as string;
      await fixture.seed({ 'eng/0/B.md': body('eng/0/A.md') }, { remove: ['eng/0/A.md'] });
      // The resumed run takes the renamed file's document in (it holds the text), writes one more and stops, before the
      // placement pass moves and retitles the document.
      await stopAfter(1);
      assert.deepEqual([(await readIds())['eng/0/B.md']?.id, world.linear.documents.find((d) => d.id === child)?.title], [child, 'A']);

      const { result } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      const ids = await readIds();
      const zero = world.linear.documents.find((d) => d.id === ids['eng/0/README.md']?.id);
      const document = world.linear.documents.find((d) => d.id === child);
      assert.deepEqual([ids['eng/0/B.md']?.id, document?.title, document?.parentDocumentId, document?.content], [child, 'B', zero?.id, body('eng/0/A.md')]);
      const root = world.linear.documents.find((d) => d.id === ids['eng/A.md']?.id);
      assert.deepEqual([root?.id === child, root?.content], [false, body('eng/A.md')]);
    });

    // After the second stop, the renamed `B.md` is edited, deleted, or renamed back to `A.md` in git.
    for (const after of ['edited', 'deleted', 'renamed back'] as const) {
      it(`keeps a renamed child's document across a second stop when its file is then ${after}`, async () => {
        await fixture.seed(NESTED);
        const world = fakeWorld();
        const stopAfter = async (documents: number) => {
          const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(documents) };
          Object.assign(process.env, hooks);
          try {
            assert.equal((await run(world)).report.code, 'stopped');
          } finally {
            for (const name of Object.keys(hooks)) delete process.env[name];
          }
        };
        await stopAfter(2);
        const child = (await readIds())['eng/0/A.md']?.id as string;
        await fixture.seed({ 'eng/0/B.md': body('eng/0/A.md') }, { remove: ['eng/0/A.md'] });
        await stopAfter(1);
        assert.equal((await readIds())['eng/0/B.md']?.id, child);
        const edited = `${body('eng/0/A.md')}\n\nOne more line.`;
        if (after === 'edited') await fixture.seed({ 'eng/0/B.md': edited });
        if (after === 'deleted') await fixture.seed({}, { remove: ['eng/0/B.md'] });
        if (after === 'renamed back') await fixture.seed({ 'eng/0/A.md': body('eng/0/A.md') }, { remove: ['eng/0/B.md'] });

        const { result, report } = await run(world);
        assert.equal(result.exitCode, 0, result.stderr);
        const ids = await readIds();
        const zero = world.linear.documents.find((d) => d.id === ids['eng/0/README.md']?.id);
        const document = world.linear.documents.find((d) => d.id === child);
        const root = world.linear.documents.find((d) => d.id === ids['eng/A.md']?.id);
        assert.deepEqual([root?.id === child, root?.content], [false, body('eng/A.md')]);
        if (after === 'edited') {
          // Nobody edited the document in Linear: it gets the new text, as the stopped run's own write.
          assert.deepEqual(report.initialSync?.leftOutAtWrite ?? [], []);
          assert.deepEqual([ids['eng/0/B.md']?.id, document?.title, document?.parentDocumentId, document?.content], [child, 'B', zero?.id, edited]);
        } else if (after === 'deleted') {
          assert.deepEqual([Object.values(ids).some((entry) => entry.id === child), document?.title, document?.content], [false, 'A', body('eng/0/A.md')]);
        } else {
          assert.deepEqual([ids['eng/0/A.md']?.id, document?.title, document?.parentDocumentId, document?.content], [child, 'A', zero?.id, body('eng/0/A.md')]);
        }
      });
    }

    it('takes a left-out child\'s waiting document as its file\'s, with no copy, when git still holds what the run wrote', async () => {
      const child = `# Child\n\n![Pic](pic.png) Under zero. ${CANARY}`;
      await fixture.seed({ ...NESTED, 'eng/0/A.md': child, 'eng/0/pic.png': 'pic bytes' });
      const world = fakeWorld();
      const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
      Object.assign(process.env, hooks);
      try {
        assert.equal((await run(world)).report.code, 'stopped');
      } finally {
        for (const name of Object.keys(hooks)) delete process.env[name];
      }
      const id = (await readIds())['eng/0/A.md']?.id as string;
      const written = world.linear.documents.find((d) => d.id === id)?.content;
      // The image goes; the child's text does not change, but now fails a lint rule, so the resumed run leaves it out.
      await fixture.seed({}, { remove: ['eng/0/pic.png'] });

      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.initialSync?.leftOutAtWrite ?? [], []);
      const resumed = await readIds();
      const zero = world.linear.documents.find((d) => d.id === resumed['eng/0/README.md']?.id);
      assert.deepEqual([resumed['eng/0/A.md']?.id, world.linear.documents.find((d) => d.id === id)?.parentDocumentId], [id, zero?.id]);
      for (let syncs = 0; syncs < 2; syncs += 1) {
        const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
        assert.equal(sync.exitCode, 0, sync.stderr);
      }
      // No copy in git: the file keeps its document, and its text; the document keeps what the run wrote.
      const ids = await readIds();
      assert.deepEqual(Object.entries(ids).filter(([, entry]) => entry.id === id).map(([path]) => path), ['eng/0/A.md']);
      assert.equal((await show('main:eng/0/A.md')).trimEnd(), child);
      assert.equal(world.linear.documents.find((d) => d.id === id)?.content, written);
    });

    // The stopped run wrote the folder's README; before the resume it fails a lint rule in git, or a person renames and edits its
    // document in Linear (the run leaves the README out as changed during the run). Left out in git, its document stays
    // the folder's one page and leaves the README's ids. One a person renamed is theirs: it keeps its title, is not the
    // folder's page, and stays reserved for the README.
    for (const change of ['left out in git', 'renamed and edited in Linear'] as const) {
      const renamed = change === 'renamed and edited in Linear';
      it(`${renamed ? 'leaves' : 'keeps'} a written README's document ${renamed ? 'to the first sync' : "as its folder's only page"} when the README is ${change} on resume`, async () => {
        await fixture.seed(NESTED);
        const world = fakeWorld();
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '3' };
        Object.assign(process.env, hooks);
        try {
          assert.equal((await run(world)).report.code, 'stopped');
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
        const page = (await readIds())['eng/0/README.md']?.id as string;
        assert.ok(world.linear.documents.some((d) => d.id === page), 'the README was not written');
        if (change === 'left out in git') await fixture.seed({ 'eng/0/README.md': `# Zero\n\nThe folder.[^1] ${CANARY}\n\n[^1]: A source.\n` });
        else {
          const document = world.linear.documents.find((d) => d.id === page)!;
          document.title = 'Zero, renamed';
          document.content = `Edited. ${CANARY}`;
          touch(document);
        }

        const { result } = await run(world);
        assert.equal(result.exitCode, 0, result.stderr);
        const ids = await readIds();
        const reserved = Object.values(JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>);
        const folderPage = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/0']?.id;
        const live = world.linear.documents.filter((d) => d.trashed !== true);
        assert.equal(Object.values(ids).some((entry) => entry.id === page), false);
        if (renamed) {
          assert.deepEqual([reserved.includes(page), folderPage === page], [true, false]);
          assert.deepEqual(live.filter((d) => d.id === page).map((d) => d.title), ['Zero, renamed']);
          assert.equal(live.find((d) => d.id === ids['eng/0/A.md']?.id)?.parentDocumentId, folderPage);
          return;
        }
        assert.equal(reserved.includes(page), false);
        assert.equal(folderPage, page);
        assert.deepEqual(live.filter((d) => d.title === '0' || d.id === page).map((d) => d.id), [page]);
        assert.equal(live.find((d) => d.id === ids['eng/0/A.md']?.id)?.parentDocumentId, page);
      });
    }

    // The stopped run wrote a nested folder's README at the top level, waiting for its parent's page (one the run makes
    // later, or the parent README's older document); before the resume a person makes its document too complex for the
    // run to read, so the run leaves the README out while writing. The document it created stays the folder's one page,
    // and the folder's files go under it. One a person renamed too is theirs: it stays reserved for the README.
    for (const [parent, renamed] of [['made later', false], ['an older document', false], ['made later', true]] as const) {
      it(`${renamed ? 'leaves a renamed' : 'keeps a'} created README document ${renamed ? 'reserved for the README' : "as its folder's only page"} when the resumed run leaves the README out while writing, its parent's page ${parent}`, async () => {
        await fixture.seed({ ...NESTED, 'eng/0/B/README.md': `# Bee\n\nThe folder. ${CANARY}`, 'eng/0/B/x.md': `# X\n\nUnder bee. ${CANARY}` });
        const world = fakeWorld();
        if (parent === 'an older document') world.linear.documents.push({ id: 'zero', title: '0', teamId: 'team-eng', createdAt: '2025-01-01T00:00:00Z', content: `Old zero. ${CANARY}` });
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '3' };
        Object.assign(process.env, hooks);
        try {
          assert.equal((await run(world)).report.code, 'stopped');
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
        const page = (await readIds())['eng/0/B/README.md']?.id as string;
        const written = world.linear.documents.find((d) => d.id === page)!;
        const waited = written.parentDocumentId === undefined;
        if (parent === 'made later') assert.ok(waited, 'the README was not written at the top level');
        const nested = '> '.repeat(130) + CANARY;
        written.content = nested;
        if (renamed) written.title = 'Bee, renamed';
        touch(written);

        const { result, report } = await run(world);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.ok(report.initialSync?.leftOutAtWrite.some((entry) => entry.path === 'eng/0/B/README.md' && entry.rule === 'markdown-complexity'));
        const ids = await readIds();
        const folderPage = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/0/B']?.id;
        const reserved = Object.values(JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>);
        const live = world.linear.documents.filter((d) => d.trashed !== true);
        assert.equal(Object.values(ids).some((entry) => entry.id === page), false);
        assert.equal(live.find((d) => d.id === page)?.content, nested);
        if (renamed) {
          assert.deepEqual([folderPage === page, reserved.includes(page)], [false, true]);
          assert.equal(live.find((d) => d.id === page)?.title, 'Bee, renamed');
          return;
        }
        assert.deepEqual([folderPage, reserved.includes(page)], [page, false]);
        assert.deepEqual(live.filter((d) => d.title === 'B').map((d) => d.id), [page], 'a second B page');
        assert.equal(live.find((d) => d.id === ids['eng/0/B/x.md']?.id)?.parentDocumentId, page);
      });
    }

    // A folder at the top of its zone: its README's document belongs at the top level, with nothing to wait for. The
    // stopped run created it, lost the answer, and a person edited it before the read back; on resume the README is
    // left out as changed during the run, and the document stays the folder's one page.
    it('keeps a top-level folder\'s README document, created with a lost answer and edited, as its folder\'s only page on resume', async () => {
      await fixture.seed(NESTED);
      const world = fakeWorld();
      const fault = { dropped: undefined as string | undefined };
      const wrap = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
        const request = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { input?: { id?: string; title?: string } } } : undefined;
        if (fault.dropped === undefined && request?.operationName === 'CreateDocument' && request.variables?.input?.title === '0') {
          fault.dropped = request.variables.input.id;
          await fetch(input, init);
          const document = world.linear.documents.find((d) => d.id === fault.dropped)!;
          document.content = `${document.content ?? ''}\n\nTyped in Linear.`;
          touch(document);
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
        }
        return fetch(input, init);
      };
      const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '3' };
      Object.assign(process.env, hooks);
      try {
        assert.equal((await run(world, {}, wrap)).report.code, 'stopped');
      } finally {
        for (const name of Object.keys(hooks)) delete process.env[name];
      }
      const page = fault.dropped as string;
      assert.ok(page !== undefined, 'the fault never fired');
      assert.equal(world.linear.documents.find((d) => d.id === page)?.parentDocumentId, undefined);

      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(report.initialSync?.leftOutAtWrite.some((entry) => entry.path === 'eng/0/README.md' && entry.rule === 'changed-during-run'));
      const ids = await readIds();
      assert.equal((JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/0']?.id, page);
      const live = world.linear.documents.filter((d) => d.trashed !== true);
      assert.deepEqual(live.filter((d) => d.title === '0').map((d) => d.id), [page], 'a second 0 page');
      assert.equal(live.find((d) => d.id === ids['eng/0/A.md']?.id)?.parentDocumentId, page);
      assert.match(live.find((d) => d.id === page)?.content ?? '', /Typed in Linear\./);
    });

    // A folder `eng/0/A/` added beside `eng/0/A.md` gives its page the child's title: the child is left out, and its
    // waiting document cannot go under the folder's page.
    // Only one that holds nothing but the stopped run's write goes: an edit, a comment or a page under it keeps it.
    // A person's own document (one the unfinished run overwrote) is never this app's to trash.
    for (const side of ['unchanged', 'edited in Linear', 'commented on in Linear', 'given a page under it in Linear', 'created by a person'] as const) {
      it(`${side === 'unchanged' ? 'trashes' : 'keeps'} a colliding child's waiting document when it is ${side} since the stop`, async () => {
        await fixture.seed(NESTED);
        const world = fakeWorld();
        const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
        Object.assign(process.env, hooks);
        try {
          assert.equal((await run(world)).report.code, 'stopped');
        } finally {
          for (const name of Object.keys(hooks)) delete process.env[name];
        }
        const child = (await readIds())['eng/0/A.md']?.id as string;
        await fixture.seed({ 'eng/0/A/README.md': `# A folder\n\nCollides. ${CANARY}` });
        if (side === 'edited in Linear') {
          const document = world.linear.documents.find((d) => d.id === child)!;
          document.content = `Edited. ${CANARY}`;
          touch(document);
        }
        if (side === 'created by a person') world.linear.documents.find((d) => d.id === child)!.creatorId = 'a-person';
        if (side === 'commented on in Linear') world.linear.comments.set('a-reader', { documentContentId: `content-${child}`, body: 'A question.', userId: 'a-person' });
        // A person adds a page under it after the run's listing, as the run reads it once more before the trash.
        let added = false;
        const addPage = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
          let request: { operationName?: string; variables?: { childParents?: string[] } } = {};
          try {
            request = JSON.parse(String(init?.body ?? '{}')) as typeof request;
          } catch {
            // Not a GraphQL request (the token request is a form).
          }
          const { operationName, variables } = request;
          if (side === 'given a page under it in Linear' && !added && operationName === 'GetDocument' && variables?.childParents?.includes(child) === true) {
            added = true;
            const document = world.linear.documents.find((d) => d.id === child)!;
            world.linear.documents.push({ id: 'under-child', title: 'Notes', teamId: document.teamId as string, parentDocumentId: child, createdAt: '2026-01-01T00:00:03Z', content: `Notes. ${CANARY}` });
          }
          return fetch(input, init);
        };

        const dry = await run(world, { MDBISYNC_CONFIRM: 'false' });
        assert.equal(dry.result.exitCode, 0, dry.result.stderr);
        assert.deepEqual((dry.report as { summary?: { plan: { trashForLeftOut?: string[] } } }).summary?.plan.trashForLeftOut, ['eng/0/A.md']);
        const { result, report } = await run(world, {}, addPage);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(added, side === 'given a page under it in Linear');
        const trashed = world.linear.documents.find((d) => d.id === child)?.trashed === true;
        assert.deepEqual([trashed, report.initialSync?.trashedForLeftOut ?? []], side === 'unchanged' ? [true, ['eng/0/A.md']] : [false, []]);
        if (side === 'unchanged') assert.match(await readFile(summaryFile(), 'utf8'), /`eng\/0\/A\.md`.*Linear's trash/);
        if (side !== 'unchanged' && side !== 'edited in Linear') return;
        for (let syncs = 0; syncs < 2; syncs += 1) {
          const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
          assert.equal(sync.exitCode, 0, sync.stderr);
        }
        // Unchanged, no copy comes back to git; edited, the document's text is kept in a file of its own.
        const at = Object.entries(await readIds()).filter(([, entry]) => entry.id === child).map(([path]) => path);
        if (side === 'unchanged') assert.deepEqual(at, []);
        else assert.match(at[0] ?? '', /~[0-9a-f]+\.md$/);
        assert.equal((await show('main:eng/0/A.md')).trimEnd(), body('eng/0/A.md'));
      });
    }

    it('keeps the child\'s document out of another file when the child\'s file is left out on resume', async () => {
      await fixture.seed(NESTED);
      const world = fakeWorld();
      const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };
      Object.assign(process.env, hooks);
      try {
        assert.equal((await run(world)).report.code, 'stopped');
      } finally {
        for (const name of Object.keys(hooks)) delete process.env[name];
      }
      const child = (await readIds())['eng/0/A.md']?.id as string;
      assert.equal(world.linear.documents.find((d) => d.id === child)?.content, body('eng/0/A.md'), 'the child was not written');
      // The child's file now fails a lint rule, so the resumed run leaves it out.
      await fixture.seed({ 'eng/0/A.md': `# Child\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n` });

      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      const ids = await readIds();
      assert.equal(ids['eng/0/A.md'], undefined);
      const root = world.linear.documents.find((d) => d.id === ids['eng/A.md']?.id);
      assert.deepEqual([root?.id === child, root?.content, root?.parentDocumentId], [false, body('eng/A.md'), undefined]);
      assert.deepEqual([world.linear.documents.find((d) => d.id === child)?.content, report.initialSync?.trashed], [body('eng/0/A.md'), []]);
      // Its id stays reserved for its file, under its folder's page, where the first sync finds it.
      const zero = world.linear.documents.find((d) => d.id === ids['eng/0/README.md']?.id);
      assert.equal(world.linear.documents.find((d) => d.id === child)?.parentDocumentId, zero?.id);
      assert.equal((JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>)['eng/0/A.md'], child);

      // git's file at the path is not the document's (edited since), so the first sync takes the document in beside
      // it, in its folder, as for any document left out with its id reserved; git's text stays. Linear keeps one
      // document for each file, on the first sync or the next.
      for (let syncs = 0; syncs < 2; syncs += 1) {
        const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
        assert.equal(sync.exitCode, 0, sync.stderr);
      }
      const at = Object.entries(await readIds()).filter(([, entry]) => entry.id === child).map(([mapped]) => mapped);
      assert.equal(at.length, 1);
      assert.match(at[0] as string, /^eng\/0\/A~[0-9a-f]+\.md$/);
      assert.match(await show('main:eng/0/A.md'), /A claim\.\[\^1\]/);
      assert.equal(world.linear.documents.filter((d) => d.title === 'A' && d.trashed !== true).length, 2);
    });
  });

  it('a resumed run gives a document renamed to another file\'s title to that file, and the record holds its id once', async () => {
    await fixture.seed({ 'eng/A.md': `# A\n\nFirst. ${CANARY}`, 'eng/B.md': `# B\n\nSecond. ${CANARY}` });
    const world = fakeWorld();
    // Stop right after `eng/A.md`, before `eng/B.md`.
    const stopAfter = [...SYNCED_PATHS, 'eng/A.md', 'eng/B.md'].sort().indexOf('eng/A.md') + 1;
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(stopAfter) };
    Object.assign(process.env, hooks);
    try {
      assert.equal((await run(world)).report.code, 'stopped');
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    const first = (await readIds())['eng/A.md']?.id as string;
    assert.equal(world.linear.documents.find((d) => d.content?.includes('Second.')), undefined, '`eng/B.md` was written');
    // A person renames it to `B`, and `eng/A.md` now fails a lint rule.
    const renamed = world.linear.documents.find((d) => d.id === first);
    assert.ok(renamed !== undefined);
    renamed.title = 'B';
    touch(renamed);
    await fixture.seed({ 'eng/A.md': `# A\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n` });

    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const ids = await readIds();
    assert.deepEqual([ids['eng/A.md'], ids['eng/B.md']?.id], [undefined, first]);
  });

  it('a resumed run gives a document renamed to a folder\'s title to that folder, and its file gets a document of its own', async () => {
    const FILES = { 'eng/0/A.md': `# A\n\nWaiting. ${CANARY}`, 'eng/0/README.md': `# Zero\n\nThe folder. ${CANARY}`, 'eng/1/x.md': `# X\n\nIn one. ${CANARY}` };
    await fixture.seed(FILES);
    const world = fakeWorld();
    const stopAfter = [...SYNCED_PATHS, ...Object.keys(FILES)].sort().indexOf('eng/0/A.md') + 1;
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(stopAfter) };
    Object.assign(process.env, hooks);
    try {
      assert.equal((await run(world)).report.code, 'stopped');
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    const first = (await readIds())['eng/0/A.md']?.id as string;
    const renamed = world.linear.documents.find((d) => d.id === first);
    assert.ok(renamed !== undefined);
    // A person renames it to `1`, the title of the folder `eng/1/`, which has no text of its own.
    renamed.title = '1';
    touch(renamed);

    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const ids = await readIds();
    const x = world.linear.documents.find((d) => d.id === ids['eng/1/x.md']?.id);
    assert.equal(x?.parentDocumentId, first);
    assert.notEqual(ids['eng/0/A.md']?.id, first);
    assert.equal(world.linear.documents.find((d) => d.id === ids['eng/0/A.md']?.id)?.content, FILES['eng/0/A.md']);
  });

  // `eng/0/1/README.md` and `eng/0/1/x.md` come before `eng/0/README.md`: the page `1` waits at the top level, where the
  // folder `eng/1` has its page `1` with its own `x`.
  it('a file under a folder text that waits at the top level waits there too, and a killed run resumes with its document', async () => {
    const DEEP = {
      'eng/0/1/README.md': `# One\n\nThe folder. ${CANARY}`,
      'eng/0/1/x.md': `# X\n\nDeep. ${CANARY}`,
      'eng/0/README.md': `# Zero\n\nThe folder. ${CANARY}`,
      'eng/1/x.md': `# X\n\nShallow. ${CANARY}`,
    } as const;
    await fixture.seed(DEEP);
    const world = fakeWorld();
    const values = env();
    const inputs = readInputs((name) => values[environmentName(name) as keyof typeof values] ?? '');
    const stateRefs = async () => Object.fromEntries(Object.entries(await refs()).filter(([ref]) => ref.startsWith('refs/mdbisync/')));
    let left: Record<string, string> | undefined;
    const killed = new Error('killed');
    const checkpoint = async (name: string) => {
      if (name !== 'document-created-before-ids-push' || left !== undefined) return;
      if (!world.linear.documents.some((d) => d.content === DEEP['eng/0/1/x.md'])) return;
      left = await stateRefs();
      throw killed;
    };
    await assert.rejects(runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
      await confirmInitialSync(context, { config: inputs.state, stopAfterDocuments: undefined, checkpoint });
    }), (error) => error === killed);
    assert.ok(left !== undefined, 'the deep file was not created');
    // Not under the page `1` that waits at the top level, where its title path would be `eng/1/x.md`'s.
    const deep = world.linear.documents.find((d) => d.content === DEEP['eng/0/1/x.md']);
    assert.equal(deep?.parentDocumentId, undefined);
    const now = await stateRefs();
    for (const ref of Object.keys(now)) if (left[ref] === undefined) await fixture.remote.run(['update-ref', '-d', ref]);
    for (const [ref, oid] of Object.entries(left)) await fixture.remote.run(['update-ref', ref, oid]);

    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const ids = await readIds();
    const document = (path: string) => world.linear.documents.find((d) => d.id === ids[path]?.id && d.trashed !== true);
    const zero = document('eng/0/README.md');
    const one = document('eng/0/1/README.md');
    assert.deepEqual([zero?.title, zero?.parentDocumentId, one?.title, one?.parentDocumentId], ['0', undefined, '1', zero?.id]);
    assert.deepEqual([document('eng/0/1/x.md')?.id, document('eng/0/1/x.md')?.parentDocumentId, document('eng/0/1/x.md')?.content], [deep?.id, one?.id, DEEP['eng/0/1/x.md']]);
    const shallow = document('eng/1/x.md');
    const page = world.linear.documents.find((d) => d.id === shallow?.parentDocumentId);
    assert.deepEqual([shallow?.content, page?.title, page?.parentDocumentId], [DEEP['eng/1/x.md'], '1', undefined]);
    const keys = live(world).map((d) => `${d.projectId ?? d.teamId}/${d.parentDocumentId ?? ''}/${d.title}`);
    assert.equal(new Set(keys).size, keys.length, 'duplicate documents');
  });

  it('a run killed after it pushes a new waiting child\'s id keeps the receipt of a child the run before wrote', async () => {
    const FILES = { 'eng/0/B.md': `# B\n\nWritten first. ${CANARY}`, 'eng/0/README.md': `# Zero\n\nThe folder. ${CANARY}` };
    await fixture.seed(FILES);
    const world = fakeWorld();
    // Stop right after `eng/0/B.md`, which waits at the top level for the page `0`.
    const stopAfter = [...SYNCED_PATHS, ...Object.keys(FILES)].sort().indexOf('eng/0/B.md') + 1;
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(stopAfter) };
    Object.assign(process.env, hooks);
    try {
      assert.equal((await run(world)).report.code, 'stopped');
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    const b = (await readIds())['eng/0/B.md']?.id as string;
    assert.equal(world.linear.documents.find((d) => d.id === b)?.content, FILES['eng/0/B.md'], '`eng/0/B.md` was not written');

    // A new child before it: the resumed run pushes its id before it creates it, and is killed just after.
    const added = `# A\n\nAdded. ${CANARY}`;
    await fixture.seed({ 'eng/0/A.md': added });
    const values = env();
    const inputs = readInputs((name) => values[environmentName(name) as keyof typeof values] ?? '');
    const stateRefs = async () => Object.fromEntries(Object.entries(await refs()).filter(([ref]) => ref.startsWith('refs/mdbisync/')));
    let left: Record<string, string> | undefined;
    const killed = new Error('killed');
    const checkpoint = async (name: string) => {
      if (name !== 'document-created-before-ids-push' || left !== undefined) return;
      if (!world.linear.documents.some((d) => d.content === added)) return;
      left = await stateRefs();
      throw killed;
    };
    await assert.rejects(runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
      await confirmInitialSync(context, { config: inputs.state, stopAfterDocuments: undefined, checkpoint });
    }), (error) => error === killed);
    assert.ok(left !== undefined, 'the new child was not created');
    const now = await stateRefs();
    for (const ref of Object.keys(now)) if (left[ref] === undefined) await fixture.remote.run(['update-ref', '-d', ref]);
    for (const [ref, oid] of Object.entries(left)) await fixture.remote.run(['update-ref', ref, oid]);

    // Only the git text of `eng/0/B.md` changed since: its waiting document gets it.
    const revised = `# B\n\nRevised. ${CANARY}`;
    await fixture.seed({ 'eng/0/B.md': revised });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.leftOutAtWrite, []);
    const ids = await readIds();
    assert.deepEqual([ids['eng/0/B.md']?.id, world.linear.documents.find((d) => d.id === b)?.content], [b, revised]);
  });

  it('a rate limit stops the run; what it wrote is recorded and the next run finishes', async () => {
    const world = fakeWorld();
    world.linear.writes.rateLimitAt = 3;
    const first = await run(world);
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(first.report.code, 'stopped');
    assert.equal(first.report.writtenCount, 2);
    const progress = await readIds();
    for (const path of SYNCED_PATHS.slice(0, 2)) assert.ok(live(world).some((d) => d.id === progress[path]?.id), `${path} is not recorded`);
    // The client stops at the 429 and sends nothing after it.
    assert.equal(world.linear.writes.count, 3);

    delete world.linear.writes.rateLimitAt;
    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    await assertConverged(world);
  });

  for (const applied of [false, true]) {
    it(`L1-08: a create whose connection drops ${applied ? 'after' : 'before'} Linear applies it is completed in the same run, once`, async () => {
      const world = fakeWorld();
      let dropped: string | undefined;
      // The first CreateDocument for one file loses its connection; every other request is answered.
      const wrap = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
        const request = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { input?: { id?: string; title?: string } } } : undefined;
        if (dropped === undefined && request?.operationName === 'CreateDocument' && request.variables?.input?.title === 'notes') {
          dropped = request.variables.input.id;
          if (applied) await fetch(input, init);
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
        }
        return fetch(input, init);
      };
      const { result, report } = await run(world, {}, wrap);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(dropped !== undefined, 'the fault never fired');
      assert.deepEqual(report.initialSync?.failed, []);
      assert.deepEqual(report.initialSync?.created, SYNCED_PATHS);
      assert.equal((await readIds())['eng/backend/notes.md']?.id, dropped, 'the document keeps the id of the lost create');
      // One create per file, and the page of `eng/backend/`.
      assert.equal(report.writes.linear['CreateDocument'], SYNCED_PATHS.length + FOLDER_PAGES);
      await assertConverged(world);
    });
  }

  /** A fetch wrapper: the first CreateDocument of `backend/notes` is applied, its answer is lost, and a person edits the new document before the client reads it back. */
  const editedLostCreate = (world: FakeWorld) => {
    const fault = { dropped: undefined as string | undefined, wrap: (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const request = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { input?: { id?: string; title?: string } } } : undefined;
      if (fault.dropped === undefined && request?.operationName === 'CreateDocument' && request.variables?.input?.title === 'notes') {
        fault.dropped = request.variables.input.id;
        await fetch(input, init);
        const document = world.linear.documents.find((d) => d.id === fault.dropped);
        assert.ok(document !== undefined);
        document.content = `${document.content ?? ''}\n\nTyped in Linear.`;
        touch(document);
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      }
      return fetch(input, init);
    } };
    return fault;
  };

  it('a resumed run leaves out a document the stopped run created and found edited, and does not overwrite it', async () => {
    const world = fakeWorld();
    const path = 'eng/backend/notes.md';
    const fault = editedLostCreate(world);
    // The write after the edited create is rate limited: the run stops before it records anything final.
    world.linear.writes.rateLimitAt = 5;
    const first = await run(world, {}, fault.wrap);
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
    assert.equal(first.report.code, 'stopped');
    assert.ok(fault.dropped !== undefined, 'the fault never fired');
    assert.deepEqual(first.report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);

    delete world.linear.writes.rateLimitAt;
    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(second.report.resumed, true);
    assert.deepEqual(second.report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);
    assert.ok(!second.report.initialSync?.overwritten.includes(path));
    assert.match(world.linear.documents.find((d) => d.id === fault.dropped)?.content ?? '', /Typed in Linear\./, 'the edit was overwritten');
    assert.equal(world.linear.documents.filter((d) => d.title === 'notes' && d.trashed !== true).length, 1);
    assert.equal((await readIds())[path], undefined);
    // Its id stays reserved for the path, as when the run had not stopped: links written to it stay right.
    assert.equal((JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>)[path], fault.dropped);
  });

  it('a create whose lost answer is read back after a person edited the document is not recorded as written', async () => {
    const world = fakeWorld();
    const path = 'eng/backend/notes.md';
    const fault = editedLostCreate(world);
    const { result, report } = await run(world, {}, fault.wrap);
    const { dropped } = fault;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(dropped !== undefined, 'the fault never fired');
    assert.deepEqual(report.initialSync?.failed, []);
    assert.deepEqual(report.initialSync?.created, SYNCED_PATHS.filter((synced) => synced !== path));
    assert.deepEqual(report.initialSync?.leftOutAtWrite, [{ path, rule: 'changed-during-run' }]);
    // Created once and not sent again; the person's text stays in Linear.
    assert.equal(world.linear.documents.filter((d) => d.title === 'notes').length, 1);
    assert.match(world.linear.documents.find((d) => d.id === dropped)?.content ?? '', /Typed in Linear\./);
    // Not recorded as this run's write: the path has no id, and the id stays reserved for it.
    assert.equal((await readIds())[path], undefined);
    assert.equal((JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>)[path], dropped);

    // The first sync takes the document in as a change made in Linear, with the person's text: git's file at the
    // path is not the document's, so it comes in at a path of its own. Linear keeps one document.
    const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.equal(sync.exitCode, 0, sync.stderr);
    const taken = Object.entries(await readIds()).find(([, entry]) => entry.id === dropped);
    assert.ok(taken !== undefined && taken[0] !== path, JSON.stringify(taken));
    assert.match(await show(`refs/mdbisync/linear:${taken[0]}`), /Typed in Linear\./);
    assert.equal(world.linear.documents.filter((d) => d.title === 'notes').length, 1);
  });

  /** A fetch wrapper: the first CreateDocument of `backend/notes` is applied, its answer is lost, and `change` runs on the new document before the client reads it back. */
  const changedLostCreate = (world: FakeWorld, change: (document: FakeWorld['linear']['documents'][number]) => void) => {
    const fault = { dropped: undefined as string | undefined, wrap: (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
      const request = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { input?: { id?: string; title?: string } } } : undefined;
      if (fault.dropped === undefined && request?.operationName === 'CreateDocument' && request.variables?.input?.title === 'notes') {
        fault.dropped = request.variables.input.id;
        await fetch(input, init);
        const document = world.linear.documents.find((d) => d.id === fault.dropped);
        assert.ok(document !== undefined);
        change(document);
        touch(document);
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      }
      return fetch(input, init);
    } };
    return fault;
  };

  const changesBeforeRead: { name: string; change: Parameters<typeof changedLostCreate>[1] }[] = [
    { name: 'renamed', change: (document) => { document.title = 'Renamed in Linear'; } },
    { name: 'moved out of the synchronized places', change: (document) => { document.teamId = 'team-docs'; } },
    { name: 'trashed', change: (document) => { document.trashed = true; document.archivedAt = new Date().toISOString(); } },
  ];
  for (const { name, change } of changesBeforeRead) {
    it(`a create whose lost answer is read back after a person ${name} the document is the file's; the first sync takes the change in`, async () => {
      const world = fakeWorld();
      const path = 'eng/backend/notes.md';
      const fault = changedLostCreate(world, change);
      const { result, report } = await run(world, {}, fault.wrap);
      const { dropped } = fault;
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(dropped !== undefined, 'the fault never fired');
      assert.deepEqual(report.initialSync?.failed, []);
      assert.deepEqual(report.initialSync?.leftOutAtWrite, []);
      assert.deepEqual(report.initialSync?.created, SYNCED_PATHS);
      assert.equal((await readIds())[path]?.id, dropped);
      const before = structuredClone(world.linear.documents.find((d) => d.id === dropped));

      const sync = await runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
      assert.equal(sync.exitCode, 0, sync.stderr);
      // One document, left as the person changed it; Linear's side no longer holds the file at its first path.
      assert.deepEqual(world.linear.documents.filter((d) => d.content?.includes('# Notes') === true).map((d) => d.id), [dropped]);
      assert.deepEqual(world.linear.documents.find((d) => d.id === dropped), before);
      assert.equal((await fixture.remote.run(['cat-file', '-e', `refs/mdbisync/linear:${path}`], { okCodes: [0, 128] })).code, 128);
      // A renamed document's file follows it; a moved or trashed one leaves the synchronized files.
      const at = Object.entries(await readIds()).filter(([, entry]) => entry.id === dropped).map(([mapped]) => mapped);
      assert.deepEqual(at, name === 'renamed' ? ['eng/backend/Renamed in Linear.md'] : []);
    });
  }

  it('a rejected write is named; the rest are written, but nothing is trashed or recorded until it succeeds', async () => {
    const world = fakeWorld();
    world.linear.documents = [{ id: 'doc-retired', title: 'retired', projectId: 'project-api', createdAt: '2026-01-01T00:00:01Z', content: 'Retired.' }];
    world.linear.writes.reject = (operation, variables) =>
      operation === 'CreateDocument' && (variables.input as { title: string }).title === 'notes';
    const first = await run(world);
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(first.report.code, 'write-failed');
    assert.deepEqual(first.report.initialSync?.failed.map((entry) => entry.path), ['eng/backend/notes.md']);
    assert.match(first.summary, /^\| `eng\/backend\/notes\.md` \| CreateDocument \| LinearGraphQLError/m);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-retired')?.trashed, undefined);
    assert.equal((await refs())['refs/mdbisync/linear'], undefined);

    delete world.linear.writes.reject;
    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-retired')?.trashed, true);
    await assertConverged(world);
  });

  for (const [again, gone] of [[true, 'trashed'], [false, 'trashed'], [false, 'moved to another project']] as const) it(`a resumed run puts a folder's documents under ${again ? 'a live page of its title' : 'a new page'} when the page the stopped run made was ${gone}`, async () => {
    const world = fakeWorld();
    world.linear.writes.reject = (operation, variables) =>
      operation === 'CreateDocument' && (variables.input as { title: string }).title === 'notes';
    const first = await run(world);
    assert.equal(first.report.code, 'write-failed');
    const made = (JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend']?.id;
    const page = world.linear.documents.find((d) => d.id === made)!;
    if (gone === 'trashed') {
      page.trashed = true;
      page.archivedAt = '2026-02-01T00:00:00Z';
    } else {
      delete page.teamId;
      page.projectId = 'project-api';
    }
    touch(page);
    if (again) world.linear.documents.push({ id: 'doc-backend-again', title: 'backend', teamId: 'team-eng', createdAt: '2026-02-02T00:00:00Z', content: '# backend\n' });

    delete world.linear.writes.reject;
    const second = await run(world);
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(second.report.resumed, true);
    const backend = live(world).filter((d) => d.title === 'backend' && d.teamId === 'team-eng');
    assert.equal(backend.length, 1, 'one live backend page');
    if (again) assert.equal(backend[0]?.id, 'doc-backend-again');
    else assert.notEqual(backend[0]?.id, made);
    const notesId = (await readIds())['eng/backend/notes.md']?.id;
    assert.equal(world.linear.documents.find((d) => d.id === notesId)?.parentDocumentId, backend[0]?.id);
    const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>;
    assert.equal(folders['eng/backend']?.id, backend[0]?.id);
  });

  it('runs each body through the transforms before writing, and their inverses before recording', async () => {
    const world = fakeWorld();
    const values = env();
    const inputs = readInputs((name) => values[environmentName(name) as keyof typeof values] ?? '');
    let preparedIds: Map<string, string> | undefined;
    let writesAtPrepare = -1;
    const marker: BodyTransform = {
      name: 'marker',
      prepare: async (context) => {
        preparedIds = new Map(context.documentIds);
        writesAtPrepare = world.linear.writes.count;
      },
      apply: async ({ path, body }) => `${body}\n\n(from ${path})`,
      restore: ({ path, body }) => body.replace(`\n\n(from ${path})`, ''),
    };
    const leaveOut: BodyTransform = {
      name: 'leave-out',
      apply: async ({ path, body }) => {
        if (path === 'eng/notes/plan.md') throw new LeaveOutError('upload-too-large', 'an embedded file is over the upload limit');
        // A body a transform makes longer than Linear accepts is left out, not sent.
        if (path === 'eng/README.md') return body + 'x'.repeat(250_001);
        return body;
      },
      restore: ({ body }) => body,
    };
    let result: ConfirmedResult | undefined;
    const outcome = await runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
      result = (await confirmInitialSync(context, { config: inputs.state, transforms: [marker, leaveOut], stopAfterDocuments: undefined })).result;
    });
    assert.equal(outcome.ok, true);
    assert.equal(result?.complete, true);
    assert.deepEqual(result?.leftOutAtWrite, [
      { path: 'eng/README.md', rule: 'content-too-long' },
      { path: 'eng/notes/plan.md', rule: 'upload-too-large' },
    ]);
    assert.deepEqual(result?.failed, []);
    const notesId = (await readIds())['eng/backend/notes.md']?.id;
    const notes = world.linear.documents.find((d) => d.id === notesId);
    assert.equal(notes?.content, `${SYNCED['eng/backend/notes.md'].body}\n\n(from eng/backend/notes.md)`);
    assert.equal(world.linear.documents.some((d) => d.title === 'plan'), false);
    // Restored, the recorded files equal the tracked ones; the left-out file keeps the tracked version.
    assert.deepEqual(result?.record?.reformatted, []);
    assert.equal(await show('refs/mdbisync/linear:eng/backend/notes.md'), TREE['eng/backend/notes.md']);
    assert.equal((await readIds())['eng/notes/plan.md'], undefined);
    // Before the first write, the transforms knew the id every new document was then created with.
    assert.equal(writesAtPrepare, 0);
    assert.deepEqual([...(preparedIds ?? new Map()).keys()].sort(), SYNCED_PATHS);
    for (const [path, entry] of Object.entries(await readIds())) assert.equal(entry.id, preparedIds?.get(path), path);

    // The left-out new documents keep their ids beside the id map, so links to them do not change from run to run.
    const reserved = JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>;
    assert.deepEqual(reserved, { 'eng/README.md': preparedIds?.get('eng/README.md'), 'eng/notes/plan.md': preparedIds?.get('eng/notes/plan.md') });
    const firstIds = preparedIds;
    const refsBefore = await refs();
    const writes = world.linear.writes.count;
    await runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
      result = (await confirmInitialSync(context, { config: inputs.state, transforms: [marker, leaveOut], stopAfterDocuments: undefined })).result;
    });
    assert.equal(result?.complete, true);
    assert.deepEqual(preparedIds, firstIds);
    assert.equal(world.linear.writes.count, writes, 'the second run wrote to Linear');
    assert.deepEqual(await refs(), refsBefore);
  });

  it('stops before any write when the bodies of the documents already in Linear are over the body budget', async () => {
    const world = fakeWorld();
    for (let i = 0; i < 3; i += 1) world.linear.documents.push({ id: `old-${i}`, title: `Old ${i}`, projectId: 'project-api', content: 'x'.repeat(20_000), createdAt: '2026-01-01T00:00:00Z' });
    const values = env();
    const inputs = readInputs((name) => values[environmentName(name) as keyof typeof values] ?? '');
    const before = await refs();
    const writes = world.linear.writes.count;
    let refused: unknown;
    await runPreflight('initial-sync', inputs, { git: new Git(cwd), warn: () => undefined, log: () => undefined, fetch: fakeFetch(world) }, async (context) => {
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world), limits: { bodyBytes: 30_000 } });
      refused = await confirmInitialSync({ ...context, linear }, { config: inputs.state }).then(() => undefined, (error: unknown) => error);
    });
    assert.ok(refused instanceof LinearResponseLimitError, String(refused));
    assert.equal(refused.code, 'linear-body-budget');
    assert.match(refused.message, /30000-byte budget/);
    assert.equal(world.linear.writes.count, writes);
    assert.deepEqual(await refs(), before);
  });

  it("records Linear's form of a file it reformatted, with the file's front matter, and leaves the tracked branch alone", async () => {
    const world = fakeWorld();
    world.linear.store = (content) => content.replace('# Engineering', '# Engineering team');
    const tracked = (await refs())['refs/heads/main'];
    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.record?.reformattedCount, 1);
    assert.deepEqual(report.initialSync?.reformatted, ['eng/README.md']);
    assert.match(summary, /Linear stores 1 file in a different form/);
    assert.equal(await show('refs/mdbisync/linear:eng/README.md'), `---\nlinear-team: ENG\n---\n\n# Engineering team\n\n${CANARY}`);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/formula.md'), TREE['eng/notes/formula.md']);
    assert.equal((await refs())['refs/heads/main'], tracked);
  });

  it('records the file as it is when Linear stores it in a form past the Markdown limits, and records the rest', async () => {
    const world = fakeWorld();
    // A chain of tables `fix` cannot end within its budget: putting Linear's form into the file's form would stop.
    world.linear.store = (content) => (content.startsWith('# Engineering') ? `${content}\n\n${'| A |\n| -- |\ntext\n'.repeat(2_000)}` : content);
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.initialSync?.reformatted, []);
    assert.equal(await show('refs/mdbisync/linear:eng/README.md'), TREE['eng/README.md']);
    const ids = await readIds();
    assert.deepEqual(Object.keys(ids).sort(), SYNCED_PATHS);
    assert.match(ids['eng/README.md']?.observedMac ?? '', /^[0-9a-f]{64}$/);
    const sync = () => runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    // Until someone edits it, the sync leaves it alone: nothing written, recorded or left out.
    const writes = world.linear.writes.count;
    const linear = (await refs())['refs/mdbisync/linear'];
    const quiet = await sync();
    assert.equal(quiet.exitCode, 0, quiet.stderr);
    const quietReport = JSON.parse(await readFile(reportFile(), 'utf8')) as RunReport;
    assert.deepEqual(quietReport.capture?.leftOut, []);
    assert.equal(world.linear.writes.count, writes);
    assert.equal((await refs())['refs/mdbisync/linear'], linear);
    // An edit in Linear since: the capture leaves the one document out.
    const document = world.linear.documents.find((d) => d.id === ids['eng/README.md']?.id)!;
    document.content = `${document.content}\nEdited.\n`;
    touch(document);
    const edited = await sync();
    assert.equal(edited.exitCode, 0, edited.stderr);
    const next = JSON.parse(await readFile(reportFile(), 'utf8')) as RunReport;
    assert.deepEqual(next.capture?.leftOut, [{ id: ids['eng/README.md']?.id, rule: 'markdown-complexity' }]);
    assert.equal(await show('refs/mdbisync/linear:eng/README.md'), TREE['eng/README.md']);
  });

  describe("Linear's own spelling of the same document", () => {
    // Shapes Linear was seen to return for documents a confirmed initial sync
    // wrote from a lint-clean corpus: a final newline the file does not have,
    // and a backslash before a `-` that opens a table cell.
    const TABLE = `# Readings\n\n| Day | Change |\n| -- | -- |\n| Monday | -6 |\n| Tuesday | +2 |\n\n${CANARY}`;
    const respell = (content: string) => `${content.replace(/\| -(?=\d)/g, '| \\-')}\n`;
    let world: FakeWorld;
    const sync = () => runCli(['sync'], { env: env({ MDBISYNC_DIRECTION: '', MDBISYNC_CONFIRM: '' }), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    const document = async (path: string) => {
      const ids = await readIds();
      return world.linear.documents.find((d) => d.id === ids[path]?.id) as FakeWorld['linear']['documents'][number];
    };
    const respellAll = () => {
      for (const each of live(world)) {
        each.content = respell(each.content ?? '');
        touch(each);
      }
    };

    beforeEach(async () => {
      await fixture.seed({ 'eng/notes/readings.md': TABLE });
      world = fakeWorld();
    });

    /** No sync pull request, no write to Linear, and `linear` still holds the tracked files. */
    const assertQuiet = async () => {
      const writes = world.linear.writes.count;
      const result = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems'), [], 'a sync pull request was opened');
      assert.equal(world.linear.writes.count, writes, 'the sync wrote to Linear');
      assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^{tree}']), await fixture.remote.text(['rev-parse', 'refs/heads/main^{tree}']));
    };

    it('stored so at the write: the record keeps the files and the first sync opens no pull request', async () => {
      world.linear.store = respell;
      const { result, report } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal((await document('eng/notes/readings.md')).content, respell(TABLE));
      assert.deepEqual(report.initialSync?.reformatted ?? [], []);
      await assertQuiet();
      await assertQuiet();
    });

    it('spelled so later: the sync captures nothing, while a real edit is still captured', async () => {
      assert.equal((await run(world)).result.exitCode, 0);
      respellAll();
      await assertQuiet();

      const readings = await document('eng/notes/readings.md');
      readings.content = (readings.content ?? '').replace('| Tuesday | +2 |', '| Tuesday | +3 |');
      touch(readings);
      const edited = await sync();
      assert.equal(edited.exitCode, 0, edited.stderr);
      assert.equal(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems').length, 1, 'the edit opened no sync pull request');
      const changed = await fixture.remote.text(['diff', '--name-only', 'refs/heads/main', 'refs/mdbisync/linear']);
      assert.equal(changed.trim(), 'eng/notes/readings.md');
    });

    it('a file changed in git is written although Linear holds its earlier version in its own spelling', async () => {
      assert.equal((await run(world)).result.exitCode, 0);
      respellAll();
      await fixture.seed({ 'eng/notes/readings.md': TABLE.replace('| Tuesday | +2 |', '| Tuesday | +4 |') });
      const synced = await sync();
      assert.equal(synced.exitCode, 0, synced.stderr);
      assert.match((await document('eng/notes/readings.md')).content ?? '', /\| Tuesday \| \+4 \|/);
      await assertQuiet();
    });
  });
});

describe('holdsBody', () => {
  it('matches a shortcode in the file with its emoji in Linear only where Linear converts it', () => {
    assert.ok(holdsBody('Due \u{1F5D3}\u{FE0F} soon', 'Due :spiral_calendar_pad: soon\n'));
    assert.ok(holdsBody('[\u{1F5D3}\u{FE0F} plan](<https://example.com/a>)', '[:spiral_calendar_pad: plan](<https://example.com/a>)\n'));
    assert.ok(holdsBody('Flag \u{1F1E6}\u{1F1F1}', 'Flag :flag-al:\n'));
    // Linear keeps a GitHub-only name as text, so its emoji is another document.
    assert.ok(!holdsBody('Trip \u{1F1E6}\u{1F1F1}', 'Trip :albania:\n'));
  });
});
