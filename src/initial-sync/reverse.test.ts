import { contentBytes, type FileContent } from '../state/content.ts';
// The initial sync from Linear to the tracked branch through the command
// line, against a local git remote and a fake GitHub and Linear: the dry run,
// the pull request left for a person, the refusal of the sync until it is
// merged, resume and recovery.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixText } from '../format/index.ts';
import { hookRun } from '../format/test-helpers.ts';
import { MarkdownLimitError } from '../format/markdown.ts';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runCli } from '../cli.ts';
import { assertWritesMatchWorld, markWorld } from '../run/test-helpers.ts';
import { COMMANDS, INCOMPLETE_EXIT_CODE, NO_STATE_EXIT_CODE } from '../commands.ts';
import { type RunReport } from '../run/finish.ts';
import { FAKE_APP_IDENTITY, FAKE_APP_SLUG, type FakeDocument, type FakeWorld, GITHUB_API, LINEAR_API, UPLOADS_HOST, fakeFetch, fakeWorld, virtualCheckClock } from '../setup/test-helpers.ts';
import { type Fixture, createFixture, seededFixture } from '../state/test-helpers.ts';
import { LinearClient } from '../linear/index.ts';
import { loadMapping } from '../mapping/index.ts';
import { resolveTargets } from '../setup/linear.ts';
import { NEUTRAL_IDENTITY, PushedKey } from '../state/index.ts';
import { Git, commitTree, fetchState, resolveStateConfig } from '../state/index.ts';
import { isGitDirectoryName } from '../state/objects.ts';
import { type SecurityGate } from '../sync/security.ts';
import { LINK_VARIANT_LINKS, capture } from '../sync/capture.ts';
import { SYNC_BRANCH_MERGE_MESSAGE } from '../sync/pull-request.ts';
import { candidateKey } from '../sync/staged.ts';
import { FINAL_IDS_MESSAGE, PROGRESS_MESSAGE } from './confirm.ts';
import { destinations, resolveTarget } from './uploads.ts';
import { planInitialSync } from './plan.ts';
import { type ReversePlan, type ReversePlanInput, PULL_REQUEST_TITLE, REVERSE_RECORD_MESSAGE, confirmLinearToGit, planLinearToGit, planLinearToGitFromRepository, pullRequestBody } from './reverse.ts';
import { renderReverseConfirmed } from './summary.ts';
import { MARKS } from '../sync/marks.ts';
import { nestZone } from '../mapping/nesting.ts';

const CANARY = 'kx-7d20b4e1';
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
  'eng/notes/plan.md': `---\nowner: platform\n---\n\n# Plan\n\nOld steps. ${CANARY}`,
  'eng/notes/formula.md': `# Formula\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.`,
  'eng/notes/diagram.png': 'not really a picture',
  'combined/README.md': `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\n${CANARY}`,
  'combined/Guide.md': `# Guide\n\n${CANARY}`,
  'combined/guide.md': `# guide\n\n${CANARY}`,
  '.pre-commit-config.yaml': PRE_COMMIT,
};

let clock = 0;
const doc = (id: string, title: string, place: { projectId: string } | { teamId: string }, content: string): FakeDocument => ({
  id,
  title,
  ...place,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, (clock += 1))).toISOString(),
  content,
});

/** Linear's side: the team zone's README, a matched plan, a project README, two documents only in Linear, and one unsafe title. */
const linearDocuments = (): FakeDocument[] => [
  doc('doc-eng-readme', 'README', { teamId: 'team-eng' }, `# Engineering\n\nThe team's home. ${CANARY}`),
  doc('doc-notes-readme', 'README', { projectId: 'project-api' }, `# Field notes\n\n${CANARY}`),
  doc('doc-plan', 'plan', { projectId: 'project-api' }, `# Plan\n\nNew steps. ${CANARY}`),
  doc('doc-handbook', 'README', { projectId: 'project-handbook' }, `# Handbook\n\n${CANARY}`),
  doc('doc-runbook', 'ops/runbook', { teamId: 'team-eng' }, `# Runbook\n\nRestart it. ${CANARY}`),
  doc('doc-faq', 'faq', { projectId: 'project-api' }, `# FAQ\n\n${CANARY}`),
  doc('doc-unsafe', 'Q3: plans?', { projectId: 'project-api' }, `# Q3\n\n${CANARY}`),
];

const OVERWRITE = ['combined/README.md', 'eng/README.md', 'eng/notes/README.md', 'eng/notes/plan.md'];
const UNSAFE = 'eng/notes/Q3%3A plans%3F.md';
const CREATE = [UNSAFE, 'eng/notes/faq.md', 'eng/ops%2Frunbook.md'];
const REMOVE = ['eng/backend/notes.md'];
const IDS = {
  'combined/README.md': 'doc-handbook',
  'eng/README.md': 'doc-eng-readme',
  [UNSAFE]: 'doc-unsafe',
  'eng/notes/README.md': 'doc-notes-readme',
  'eng/notes/faq.md': 'doc-faq',
  'eng/notes/plan.md': 'doc-plan',
  'eng/ops%2Frunbook.md': 'doc-runbook',
};

describe('initial sync from Linear to the tracked branch', () => {
  let fixture: Fixture;
  let cwd: string;
  const reportFile = () => join(fixture.root, 'report.json');
  const summaryFile = () => join(fixture.root, 'summary.md');

  beforeEach(async () => {
    // The seeded remote and clone every test starts from: made once, copied for each later test.
    fixture = await seededFixture('initial sync from Linear', async () => {
      const seeded = await createFixture();
      await seeded.seed(TREE);
      await seeded.clone('work');
      return seeded;
    });
    cwd = join(fixture.root, 'work');
  });
  afterEach(() => fixture.cleanup());

  const env = (extra: Record<string, string>) => ({
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    MDBISYNC_LINEAR_CLIENT_ID: 'client-id',
    MDBISYNC_LINEAR_CLIENT_SECRET: 'client-secret',
    MDBISYNC_LINEAR_API_URL: LINEAR_API,
    MDBISYNC_GITHUB_TOKEN: 'gh-token',
    MDBISYNC_GITHUB_API_URL: GITHUB_API,
    MDBISYNC_REPOSITORY: 'owner/repo',
    MDBISYNC_REPORT_FILE: reportFile(),
    MDBISYNC_DIRECTION: 'linear-to-git',
    MDBISYNC_CONFIRM: 'true',
    GITHUB_STEP_SUMMARY: summaryFile(),
    ...extra,
  });

  const run = async (world: FakeWorld, extra: Record<string, string> = {}, command = 'initial-sync') => {
    await rm(reportFile(), { force: true });
    await rm(summaryFile(), { force: true });
    const mark = await markWorld(world, fixture);
    const result = await runCli([command], { env: env(extra), cwd, fetch: fakeFetch(world), checkClock: virtualCheckClock() });
    assert.ok(!result.stdout.includes(CANARY) && !result.stderr.includes(CANARY), 'the output holds content');
    const summary = await readFile(summaryFile(), 'utf8').catch(() => '');
    assert.ok(!summary.includes(CANARY), 'the job summary holds content');
    const report = JSON.parse(await readFile(reportFile(), 'utf8')) as RunReport;
    assert.ok(!JSON.stringify(report).includes(CANARY), 'the report holds content');
    for (const pr of world.github.pullRequests) assert.ok(!`${pr.title}\n${pr.body}`.includes(CANARY), 'a pull request holds content');
    await assertWritesMatchWorld(world, fixture, mark, report.writes, { faults: false });
    return { result, report, summary };
  };

  const refs = async () => {
    const text = await fixture.remote.text(['for-each-ref', '--format=%(refname) %(objectname)']);
    return Object.fromEntries(text.split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]));
  };
  const show = (spec: string) => fixture.remote.text(['show', spec]);
  const files = async (commit: string) => (await fixture.remote.text(['ls-tree', '-r', '--name-only', commit])).split('\n').filter(Boolean).sort();
  const readIds = async () => {
    const data = JSON.parse(await show('refs/mdbisync/ids:ids.json')) as Record<string, { id: string }>;
    return Object.fromEntries(Object.entries(data).map(([path, entry]) => [path, entry.id]));
  };
  const linearMutations = (world: FakeWorld) => world.writes.filter((write) => !write.includes(' '));

  it('keeps a deeply nested document out of initial import while recording valid neighbors', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    world.linear.documents.find((document) => document.id === 'doc-plan')!.content = '> '.repeat(130) + CANARY;
    world.linear.documents.push(doc('doc-deep', 'deep', {projectId: 'project-api'}, '> '.repeat(130) + CANARY));
    const {result, report} = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.linearToGit?.leftOutAtRecord.some(({path, rule}) => path === 'eng/notes/deep.md' && rule === 'markdown-complexity'));
    assert.equal(await show('refs/heads/mdbisync/linear:eng/notes/plan.md'), TREE['eng/notes/plan.md']);
    assert.match(await show('refs/heads/mdbisync/linear:eng/notes/faq.md'), /FAQ/);
    assert.ok(!(await files('refs/heads/mdbisync/linear')).includes('eng/notes/deep.md'));
    assert.deepEqual(linearMutations(world), []);
  });

  for (const [label, change] of [
    ['moved to another project or deleted', (world: FakeWorld) => {
      world.linear.documents.find((d) => d.id === 'doc-plan')!.projectId = 'project-handbook';
      world.linear.documents = world.linear.documents.filter((d) => d.id !== 'doc-faq');
    }],
    ['renamed or archived', (world: FakeWorld) => {
      world.linear.documents.find((d) => d.id === 'doc-plan')!.title = 'other';
      world.linear.documents.find((d) => d.id === 'doc-faq')!.archivedAt = '2026-01-02T00:00:00Z';
    }],
  ] as const) it(`imports no document ${label} between the listing and the read of its text, and writes no empty file`, async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    world.linear.beforeQuery = (operation) => {
      if (operation !== 'GetDocuments') return;
      delete world.linear.beforeQuery;
      change(world);
    };
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.leftOutRules?.includes('changed-during-run'));
    assert.ok(report.summary?.leftOut.includes('eng/notes/plan.md') && report.summary.leftOut.includes('eng/notes/doc-faq.md'), JSON.stringify(report.summary?.leftOut));
    // The tracked file stays as it is, and the document gone from its place gets no file, empty or not.
    assert.equal(await show('refs/heads/mdbisync/linear:eng/notes/plan.md'), TREE['eng/notes/plan.md']);
    assert.ok(!(await files('refs/heads/mdbisync/linear')).includes('eng/notes/faq.md'));
    const ids = await readIds();
    assert.equal(ids['eng/notes/plan.md'], undefined);
    assert.equal(ids['eng/notes/faq.md'], undefined);
    // The other documents are imported as usual.
    assert.match(await show('refs/heads/mdbisync/linear:eng/ops%2Frunbook.md'), /Restart it/);
    assert.deepEqual(linearMutations(world), []);
  });

  for (const folder of ['', 'eng/notes']) it(`encodes reserved GitHub title segments on import into ${folder || 'the root'}`, async () => {
    if (folder === '') await fixture.seed({
      'README.md': '---\nlinear-team: ENG\nlinear-project: Field notes\n---\n\n# Notes\n',
      'eng/README.md': '# Engineering\n',
      'eng/notes/README.md': '# Field notes\n',
      'combined/README.md': '# Handbook\n',
    });
    const world = fakeWorld();
    const project = { projectId: 'project-api' };
    const under = (parentDocumentId: string, document: FakeDocument): FakeDocument => ({ ...document, parentDocumentId });
    world.linear.documents.push(
      doc('page-lower', '.github', project, '# .github\n'),
      under('page-lower', doc('new-x', 'x', project, 'New page.\n')),
      doc('page-mixed', '.GitHub', project, '# .GitHub\n'),
      under('page-mixed', doc('new-notes', 'notes', project, 'New page.\n')),
      doc('new-slashed', 'nested/.GITHUB/page', project, 'New page.\n'),
      doc('new-ordinary', 'ordinary', project, 'New page.\n'),
      doc('new-alone', '.Github', project, 'New page.\n'),
    );
    const titles = world.linear.documents.map((document) => document.title);
    const imported = await run(world);
    assert.equal(imported.result.exitCode, 0, imported.result.stderr);
    const paths = await files('refs/heads/mdbisync/linear');
    assert.ok(!paths.some((path) => path.split('/').some((part) => part.toLowerCase() === '.github' || part.toLowerCase() === '.github.md')), paths.join(', '));
    const inFolder = (path: string) => `${folder ? `${folder}/` : ''}${path}.md`;
    // A `/` in a title is a character of the one name, so `.GITHUB` there is no folder.
    // `.github`, `.GitHub` and `.Github` differ only in case: the first by order keeps its name, the others get
    // the suffix of their ids, as any two names that differ only in case.
    const suffix = (id: string) => `~${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
    for (const path of ['%2Egithub/x', `%2EGitHub${suffix('page-mixed')}/notes`, 'nested%2F.GITHUB%2Fpage', 'ordinary', `%2EGithub${suffix('new-alone')}`]) {
      assert.ok(paths.includes(inFolder(path)), paths.join(', '));
    }
    assert.deepEqual(imported.report.linearToGit?.leftOutAtRecord, []);
    assert.deepEqual(world.linear.documents.map((document) => document.title), titles);
  });

  it('imports a title whose shortened segment would name the Git directory under an escaped name, beside an ordinary document', async () => {
    const world = fakeWorld();
    // HFS+ ignores U+200C, and the hash of this long segment starts with digits only: shortened, it would read as `git~9361948027816177`.
    const title = `git${'\u200c'.repeat(37)}${'x'.repeat(80)}31`;
    world.linear.documents = [
      ...linearDocuments(),
      doc('doc-long', title, { projectId: 'project-api' }, `# Long\n\n${CANARY}`),
      { ...doc('doc-shortened', 'note', { projectId: 'project-api' }, `# Note\n\n${CANARY}`), parentDocumentId: 'doc-long' },
    ];
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const paths = await files('refs/heads/mdbisync/linear');
    assert.ok(!paths.some((path) => path.split('/').some(isGitDirectoryName)), paths.join(', '));
    const ids = await readIds();
    assert.equal(ids[`eng/notes/%67it${'\u200c'.repeat(37)}~9361948027816177/note.md`], 'doc-shortened');
    assert.equal(ids['eng/notes/faq.md'], 'doc-faq');
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-long')?.title, title);
  });

  /** A person merges the pull request with a merge commit. */
  const merge = async (world: FakeWorld) => {
    const head = await fixture.remote.text(['rev-parse', 'refs/heads/mdbisync/linear']);
    const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    const commit = await fixture.remote.text(['commit-tree', `${head}^{tree}`, '-p', main, '-p', head, '-m', 'Merge the initial sync'], {
      env: { GIT_AUTHOR_NAME: 'A person', GIT_AUTHOR_EMAIL: 'person@example.com', GIT_COMMITTER_NAME: 'A person', GIT_COMMITTER_EMAIL: 'person@example.com' },
    });
    await fixture.remote.run(['update-ref', 'refs/heads/main', commit]);
    for (const pr of world.github.pullRequests) Object.assign(pr, { state: 'closed', merged: true });
  };

  /**
   * A person edits files on the tracked branch after the import, and the sync runs: it writes their texts to
   * Linear and changes no title or place there, nor makes or removes a document.
   */
  const editInGit = async (world: FakeWorld, changes: Record<string, string>) => {
    const places = () => world.linear.documents.map((d) => [d.id, d.title, d.parentDocumentId ?? null, d.teamId ?? null, d.projectId ?? null, d.trashed ?? false]);
    const before = places();
    const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    const next = await commitTree(fixture.remote, { parents: [main], base: main, changes: new Map(Object.entries(changes)), message: 'Edit in git', identity: { name: 'A person', email: 'person@example.com' } });
    await fixture.remote.run(['update-ref', 'refs/heads/main', next]);
    const edited = await run(world, {}, 'sync');
    assert.equal(edited.result.exitCode, 0, edited.result.stderr);
    assert.equal(edited.report.code, null);
    assert.deepEqual(places(), before, 'the sync changed a title or a place in Linear');
    return edited;
  };

  const zonePath = (zone: string, path: string) => zone === '' ? path : `${zone}/${path}`;
  const seedZone = async (zone: string, files: Record<string, string>) => {
    const annotation = '---\nlinear-team: ENG\n---\n\n# Engineering\n';
    const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    const changes = new Map(Object.entries({
      '.pre-commit-config.yaml': PRE_COMMIT,
      [zonePath(zone, 'README.md')]: annotation,
      ...Object.fromEntries(Object.entries(files).map(([path, text]) => [zonePath(zone, path), text])),
    }));
    const tip = await commitTree(fixture.remote, {
      parents: [main], base: null, changes, message: 'Set up the zone',
      identity: { name: 'A person', email: 'person@example.com' },
    });
    await fixture.remote.run(['update-ref', 'refs/heads/main', tip, main]);
  };

  for (const zone of ['', 'eng']) {
    const label = zone === '' ? 'the repository root' : 'a subfolder zone';
    const inZone = (path: string) => zonePath(zone, path);
    const place = { teamId: 'team-eng' };

    it(`round-trips leading dashes through git in ${label}`, async () => {
      await seedZone(zone, {});
      const world = fakeWorld();
      const parent = doc('doc-notes', '-notes', place, '# Notes\n\nMeeting notes.\n');
      world.linear.documents = [
        doc('doc-readme', 'README', place, '# Engineering\n'),
        doc('doc-draft', '-draft', place, '# Draft\n'),
        parent,
        { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: parent.id },
      ];
      const dash = zone === '' ? '%2D' : '-';
      const draft = inZone(`${dash}draft.md`);
      const notes = inZone(`${dash}notes/README.md`);
      const agenda = inZone(`${dash}notes/agenda.md`);
      const { result } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      const ids = await readIds();
      assert.deepEqual([ids[draft], ids[notes], ids[agenda]], ['doc-draft', 'doc-notes', 'doc-agenda']);
      await merge(world);
      await editInGit(world, { [draft]: '# Revised draft\n', [notes]: '# Revised notes\n' });
      assert.match(world.linear.documents.find(({ id }) => id === 'doc-draft')?.content ?? '', /Revised draft/);
      assert.match(world.linear.documents.find(({ id }) => id === 'doc-notes')?.content ?? '', /Revised notes/);
      const restarted = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
      assert.equal(restarted.result.exitCode, 0, restarted.result.stderr);
      assert.deepEqual(await readIds(), ids);
    });

    it(`reads leading %2D on initial sync from git in ${label}`, async () => {
      await seedZone(zone, {
        '%2Ddraft.md': '# Draft\n',
        '%2Dnotes/README.md': '# Notes\n\nMeeting notes.\n',
        '%2Dnotes/%2Dagenda.md': '# Agenda\n',
      });
      const world = fakeWorld();
      const { result } = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
      assert.equal(result.exitCode, 0, result.stderr);
      const ids = await readIds();
      const at = (path: string) => world.linear.documents.find(({ id }) => id === ids[inZone(path)]);
      const prefix = zone === '' ? '-' : '%2D';
      assert.deepEqual(
        [at('%2Ddraft.md')?.title, at('%2Dnotes/README.md')?.title, at('%2Dnotes/%2Dagenda.md')?.title],
        [`${prefix}draft`, `${prefix}notes`, '%2Dagenda'],
      );
      assert.equal(at('%2Dnotes/%2Dagenda.md')?.parentDocumentId, ids[inZone('%2Dnotes/README.md')]);
    });
  }

  it('imports new children beside matched files in a tracked leading-dash root folder', async () => {
    await seedZone('', { '-notes/agenda.md': '# Agenda\n' });
    const world = fakeWorld();
    const place = { teamId: 'team-eng' };
    world.linear.documents = [
      doc('doc-readme', 'README', place, '# Engineering\n'),
      doc('doc-notes', '-notes', place, '# -notes\n'),
      { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-notes' },
      { ...doc('doc-summary', 'summary', place, '# Summary\n'), parentDocumentId: 'doc-notes' },
      doc('doc-brief', 'brief', place, '# Brief\n'),
    ];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.created, ['-notes/summary.md', 'brief.md']);
    const ids = await readIds();
    assert.equal(ids['-notes/agenda.md'], 'doc-agenda');
    assert.equal(ids['-notes/summary.md'], 'doc-summary');
  });

  for (const [label, body] of [['without a README', '# -draft\n'], ['with a README', '# Draft\n\nWorking notes.\n']] as const) {
    it(`rebuilds lost IDs for a leading-dash root page ${label} without duplicating its subtree`, async () => {
      await seedZone('', {});
      const world = fakeWorld();
      const place = { teamId: 'team-eng' };
      world.linear.documents = [
        doc('doc-readme', 'README', place, '# Engineering\n'),
        doc('doc-draft', '-draft', place, body),
        { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-draft' },
      ];
      const imported = await run(world);
      assert.equal(imported.result.exitCode, 0, imported.result.stderr);
      await merge(world);
      const folders = () => show('refs/mdbisync/ids:folders.json').catch(() => undefined);
      const before = { ids: await readIds(), folders: await folders(), documents: structuredClone(world.linear.documents) };
      assert.equal(before.ids['%2Ddraft/agenda.md'], 'doc-agenda');
      if (label === 'with a README') assert.equal(before.ids['%2Ddraft/README.md'], 'doc-draft');
      else assert.deepEqual(JSON.parse(before.folders ?? '{}'), { '%2Ddraft': { id: 'doc-draft' } });
      await fixture.remote.run(['update-ref', '-d', 'refs/mdbisync/ids']);

      const rebuilt = await run(world, {}, 'sync');
      assert.equal(rebuilt.result.exitCode, 0, rebuilt.result.stderr);
      assert.ok(rebuilt.report.capture?.rebuiltIds);
      assert.deepEqual(await readIds(), before.ids);
      assert.equal(await folders(), before.folders);
      assert.deepEqual(world.linear.documents, before.documents);
      assert.equal(await fixture.remote.text(['diff', '--name-status', 'refs/heads/main', 'refs/mdbisync/linear']), '');
    });
  }

  it('L1R-01: a dry run lists the files to overwrite, create and remove, and writes nothing', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    const before = await refs();

    const { result, report, summary } = await run(world, { MDBISYNC_CONFIRM: '' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.summary?.plan.overwrite, OVERWRITE);
    assert.deepEqual(report.summary?.plan.create, CREATE);
    assert.deepEqual(report.summary?.plan.remove, REMOVE);
    assert.deepEqual(report.summary?.plan.trash, []);
    assert.deepEqual(report.summary?.plan.paths, [...OVERWRITE, ...CREATE, ...REMOVE].sort());
    // L1R-05: a title a path cannot hold gets a file by the naming rule, not left out.
    assert.deepEqual(report.summary?.leftOut, ['combined/Guide.md', 'combined/guide.md', 'eng/notes/formula.md']);
    assert.equal(report.summary?.direction, 'linear-to-git');
    assert.equal(report.linearToGit, null);

    assert.match(summary, /dry run/);
    assert.match(summary, /^\| `eng\/backend\/notes\.md` \|$/m);
    assert.match(summary, /^\| `eng\/ops%2Frunbook\.md` \| `team "ENG"` \| `doc-runbook` \|$/m);
    assert.deepEqual(await refs(), before);
    assert.deepEqual(world.writes, []);
    assert.deepEqual(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems'), []);
  });

  it('names the App as author and committer of every commit it makes, given the App slug', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    const { result } = await run(world, { MDBISYNC_APP_SLUG: FAKE_APP_SLUG });
    assert.equal(result.exitCode, 0, result.stderr);
    const made = await fixture.remote.text(['log', '--format=%an <%ae>%n%cn <%ce>', 'refs/mdbisync/ids', 'refs/mdbisync/uploads', 'refs/mdbisync/linear', 'refs/heads/mdbisync/linear', '--not', 'refs/heads/main']);
    const record = await fixture.remote.text(['log', '-1', '--format=%s', 'refs/heads/mdbisync/linear']);
    assert.ok(made.split('\n').length >= 6, made);
    assert.deepEqual(new Set(made.split('\n')), new Set([`${FAKE_APP_IDENTITY.name} <${FAKE_APP_IDENTITY.email}>`]));
    assert.equal(record, REVERSE_RECORD_MESSAGE);
  });

  it('L1R-02: confirmed, it records every id and opens one pull request a person merges', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    const documents = structuredClone(world.linear.documents);

    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(world.linear.documents, documents, 'Linear changed');
    assert.deepEqual(linearMutations(world), []);

    // One pull request from the sync branch, open, not merged.
    assert.equal(world.github.pullRequests.length, 1);
    const [pr] = world.github.pullRequests;
    assert.deepEqual({ head: pr?.head, base: pr?.base, title: pr?.title, state: pr?.state, merged: pr?.merged }, { head: 'mdbisync/linear', base: 'main', title: PULL_REQUEST_TITLE, state: 'open', merged: false });
    assert.match(pr?.body ?? '', /eng\/backend\/notes\.md/);
    assert.equal(report.linearToGit?.pullRequest?.number, 1);
    assert.equal(report.linearToGit?.pullRequest?.opened, true);
    assert.match(summary, /pull request #1 is open/);

    // `linear` is the pull request's head, one commit whose parent is the tracked branch.
    const after = await refs();
    const main = after['refs/heads/main'] as string;
    assert.equal(after['refs/heads/mdbisync/linear'], after['refs/mdbisync/linear']);
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@']), main);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), REVERSE_RECORD_MESSAGE);
    assert.equal(report.linearToGit?.record?.hasTrackedParent, true);
    assert.equal(after['refs/mdbisync/linear'], report.linearToGit?.record?.commit);

    // The synchronized folders equal Linear; front matter, left-out and unsynced files stay.
    const head = 'refs/mdbisync/linear';
    assert.equal(await show(`${head}:eng/notes/plan.md`), `---\nowner: platform\n---\n\n# Plan\n\nNew steps. ${CANARY}`);
    assert.equal(await show(`${head}:eng/README.md`), `---\nlinear-team: ENG\n---\n\n# Engineering\n\nThe team's home. ${CANARY}`);
    assert.equal(await show(`${head}:eng/ops%2Frunbook.md`), `# Runbook\n\nRestart it. ${CANARY}`);
    assert.equal(await show(`${head}:eng/notes/faq.md`), `# FAQ\n\n${CANARY}`);
    for (const kept of ['README.md', 'eng/notes/formula.md', 'combined/Guide.md', 'combined/guide.md', 'eng/notes/diagram.png']) {
      assert.equal(await show(`${head}:${kept}`), (TREE[kept] as string).replace(/\n$/, ''), kept);
    }
    const tree = await files(head);
    assert.ok(!tree.includes('eng/backend/notes.md'), 'the git-only file was not removed');
    assert.deepEqual(tree, [...Object.keys(TREE).filter((path) => path !== 'eng/backend/notes.md'), ...CREATE].sort());

    // `ids` records every document that has a file, in a final commit; `uploads` exists.
    assert.deepEqual(await readIds(), IDS);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/ids']), FINAL_IDS_MESSAGE);
    assert.equal(await show('refs/mdbisync/uploads:uploads.json'), '{}');
    assert.deepEqual(report.linearToGit?.removed, REMOVE);
    assert.equal(report.writtenCount, 0);
  });

  it('a rerun after a folder page recorded without a text gained one moves its id from folders.json to the README', async () => {
    const world = fakeWorld();
    const backend = doc('doc-backend', 'backend', { teamId: 'team-eng' }, '# backend\n');
    const notes = { ...doc('doc-backend-notes', 'notes', { teamId: 'team-eng' }, `# Notes\n\n${CANARY}`), parentDocumentId: 'doc-backend' };
    world.linear.documents = [...linearDocuments(), backend, notes];
    assert.equal((await run(world)).result.exitCode, 0);
    assert.equal((JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>)['eng/backend']?.id, 'doc-backend');
    // Someone writes text into the page before the pull request merges, and the import runs again.
    backend.content = `# Backend\n\nWhat the backend notes cover. ${CANARY}`;
    backend.updatedAt = new Date(Date.UTC(2026, 0, 2)).toISOString();
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.equal((await readIds())['eng/backend/README.md'], 'doc-backend');
    const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json').catch(() => '{}')) as Record<string, { id: string }>;
    assert.equal(folders['eng/backend'], undefined);
  });

  for (const authored of [true, false]) {
    it(authored ? 'imports the text of a folder\'s page as the folder\'s README' : 'keeps a folder\'s page that holds only its heading as the folder\'s page, without a file', async () => {
      const world = fakeWorld();
      const backend = doc('doc-backend', 'backend', { teamId: 'team-eng' }, authored ? `# Backend\n\nWhat the backend notes cover. ${CANARY}` : '# backend\n');
      const notes = { ...doc('doc-backend-notes', 'notes', { teamId: 'team-eng' }, `# Notes\n\n${CANARY}`), parentDocumentId: 'doc-backend' };
      world.linear.documents = [...linearDocuments(), backend, notes];
      const { result } = await run(world);
      assert.equal(result.exitCode, 0, result.stderr);
      const head = 'refs/mdbisync/linear';
      const ids = await readIds();
      assert.equal(ids['eng/backend/notes.md'], 'doc-backend-notes');
      const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json').catch(() => '{}')) as Record<string, { id: string }>;
      if (authored) {
        assert.equal(await show(`${head}:eng/backend/README.md`), `# Backend\n\nWhat the backend notes cover. ${CANARY}`);
        assert.equal(ids['eng/backend/README.md'], 'doc-backend');
        assert.equal(folders['eng/backend'], undefined);
      } else {
        assert.ok(!(await files(head)).includes('eng/backend/README.md'));
        assert.equal(folders['eng/backend']?.id, 'doc-backend');
      }
    });
  }

  it('imports new pages with pages where the sync keeps them: after the merge, the sync moves nothing and writes nothing', async () => {
    const world = fakeWorld();
    const parent = doc('doc-q', 'Q1/Q2', { teamId: 'team-eng' }, `# Q1/Q2\n\nThe quarter. ${CANARY}`);
    const page = { ...doc('doc-q-setup', 'Setup', { teamId: 'team-eng' }, `# Setup\n\n${CANARY}`), parentDocumentId: 'doc-q' };
    const readme = { ...doc('doc-q-readme', 'README', { teamId: 'team-eng' }, `# README\n\n${CANARY}`), parentDocumentId: 'doc-q' };
    const heading = doc('doc-h', 'plans', { teamId: 'team-eng' }, '# plans\n');
    const under = { ...doc('doc-h-next', 'next', { teamId: 'team-eng' }, `# Next\n\n${CANARY}`), parentDocumentId: 'doc-h' };
    world.linear.documents = [...linearDocuments(), parent, page, readme, heading, under];
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const ids = await readIds();
    const readmePath = Object.entries(ids).find(([, id]) => id === 'doc-q-readme')?.[0];
    assert.deepEqual([ids['eng/Q1%2FQ2/README.md'], ids['eng/Q1%2FQ2/Setup.md'], ids['eng/plans/next.md']], ['doc-q', 'doc-q-setup', 'doc-h-next']);
    assert.match(readmePath ?? '', /^eng\/Q1%2FQ2\/README~[0-9a-f]{12}\.md$/);
    const folders = JSON.parse(await show('refs/mdbisync/ids:folders.json')) as Record<string, { id: string }>;
    assert.equal(folders['eng/plans']?.id, 'doc-h');
    await merge(world);

    const mutationsBefore = linearMutations(world).length;
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.equal(after.report.writtenCount, 0);
    assert.equal(linearMutations(world).length, mutationsBefore, 'the sync wrote to Linear after the merge');
    assert.equal(await fixture.remote.text(['diff', '--name-status', 'refs/heads/main', 'refs/mdbisync/linear']), '');
    assert.deepEqual(await readIds(), ids);

    await editInGit(world, { 'eng/Q1%2FQ2/README.md': `# Q1/Q2\n\nEdited in git. ${CANARY}`, 'eng/Q1%2FQ2/Setup.md': `# Setup\n\nEdited in git. ${CANARY}` });
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-q')?.content, `# Q1/Q2\n\nEdited in git. ${CANARY}`);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-q-setup')?.content, `# Setup\n\nEdited in git. ${CANARY}`);
  });

  it('L1R-02: the sync refuses to run, writing nothing, until a person merges the pull request', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const before = await refs();
    const writes = world.writes.length;

    const refused = await run(world, {}, 'sync');
    assert.equal(refused.result.exitCode, NO_STATE_EXIT_CODE, refused.result.stderr);
    assert.equal(refused.report.code, 'initial-pull-request-pending');
    assert.match(refused.summary, /a person reviews and merges it/);
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);
    assert.equal(world.github.pullRequests[0]?.merged, false);

    await merge(world);

    // Running initial sync again with nothing new opens nothing and leaves the merged pull request's branch alone.
    const syncBranch = (await refs())['refs/heads/mdbisync/linear'];
    const rerun = await run(world);
    assert.equal(rerun.result.exitCode, 0, rerun.result.stderr);
    assert.equal(rerun.report.linearToGit?.pullRequest, null);
    assert.equal((await refs())['refs/heads/mdbisync/linear'], syncBranch);
    assert.equal(world.github.pullRequests.length, 1);

    // L1R-03: after the merge the sync runs, and finds nothing to write to Linear (I6).
    const mutationsBefore = linearMutations(world).length;
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.equal(after.report.code, null);
    assert.equal(after.report.writtenCount, 0);
    assert.equal(linearMutations(world).length, mutationsBefore, 'the sync wrote to Linear after the merge');
    // Merged, the tracked branch holds Linear's state, the document whose title is not a
    // path included (L1R-05): the capture finds its file, and no sync pull request opens.
    assert.equal(await fixture.remote.text(['diff', '--name-status', 'refs/heads/main', 'refs/mdbisync/linear']), '');
    assert.equal(after.report.pullRequest?.pullRequest?.opened ?? false, false);
    assert.equal(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems').length, 1);

    // An edit in git to the files whose titles a path cannot hold changes their texts in Linear, never their titles or places.
    await editInGit(world, { 'eng/ops%2Frunbook.md': `# Runbook\n\nEdited in git. ${CANARY}`, [UNSAFE]: `# Q3\n\nEdited in git. ${CANARY}` });
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-runbook')?.content, `# Runbook\n\nEdited in git. ${CANARY}`);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-unsafe')?.content, `# Q3\n\nEdited in git. ${CANARY}`);
  });

  it('the sync stops on a state version 1.0 wrote, and an initial sync starts over', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    await merge(world);
    // Version 1.0 wrote its ids commits without the format file.
    const ids = await fixture.remote.text(['rev-parse', 'refs/mdbisync/ids']);
    assert.match(await show(`${ids}:format.json`), /"version": 2/);
    const old = await commitTree(fixture.remote, { parents: [ids], base: ids, changes: new Map([['format.json', null]]), message: 'Record ids', identity: { name: 'mdbisync', email: 'mdbisync@example.com' } });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', old]);
    const before = await refs();
    const writes = world.writes.length;
    const documents = structuredClone(world.linear.documents);

    const refused = await run(world, {}, 'sync');
    assert.equal(refused.result.exitCode, NO_STATE_EXIT_CODE, refused.result.stderr);
    assert.equal(refused.report.code, 'state-from-1-0');
    assert.match(refused.result.stderr, /state-from-1-0/);
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);
    assert.deepEqual(world.linear.documents, documents);

    // With the ids ref lost, the linear commit tells: version 1.0 wrote no format trailer.
    const linear = await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear']);
    assert.match(await fixture.remote.text(['log', '-1', '--format=%B', linear]), /^Sync-format: 2$/m);
    const oldLinear = await commitTree(fixture.remote, { parents: [linear], base: linear, changes: new Map(), message: "Sync: Linear's state", identity: { name: 'mdbisync', email: 'mdbisync@example.com' }, skipIfUnchanged: false });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', oldLinear]);
    await fixture.remote.run(['update-ref', '-d', 'refs/mdbisync/ids']);
    const lost = await run(world, {}, 'sync');
    assert.equal(lost.result.exitCode, NO_STATE_EXIT_CODE, lost.result.stderr);
    assert.equal(lost.report.code, 'state-from-1-0');
    assert.match(lost.result.stderr, /refs\/mdbisync\/linear was written by mdbisync 1\.0/);
    assert.equal(world.writes.length, writes);

    // An initial sync is not refused: it records the state anew, in this version's format.
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.match(await show('refs/mdbisync/ids:format.json'), /"version": 2/);
  });

  for (const deleted of [false, true]) {
    it(`L1R-03: a kept folder annotation with a body stays in git, and the syncs after the merge write nothing and move no ref${deleted ? ' (head branch deleted on merge)' : ''}`, async () => {
      const world = fakeWorld();
      // Linear has no document for the Handbook folder's README; the others were edited after their creation.
      world.linear.documents = linearDocuments()
        .filter((d) => d.id !== 'doc-handbook')
        .map((d, index) => ({ ...d, updatedAt: new Date(Date.UTC(2026, 2, 1, 12, index, 7 * index + 3)).toISOString() }));
      const first = await run(world);
      assert.equal(first.result.exitCode, 0, first.result.stderr);
      assert.deepEqual(first.report.summary?.plan.remove, REMOVE);
      // The annotation and the body stay through the pull request.
      assert.equal(await show('refs/mdbisync/linear:combined/README.md'), TREE['combined/README.md']);
      // The record holds every listed document: the next capture starts after the latest update listed.
      const latest = world.linear.documents.map((d) => d.updatedAt as string).sort().at(-1);
      const message = await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']);
      assert.match(message, new RegExp(`^Capture-through: ${latest}$`, 'm'));
      assert.match(message, /^Kept-annotation: "combined\/README\.md"$/m);
      await merge(world);
      // GitHub can delete the head branch of a merged pull request.
      if (deleted) await fixture.remote.run(['update-ref', '-d', 'refs/heads/mdbisync/linear']);

      for (const pass of ['first', 'second']) {
        const before = await refs();
        const mutations = linearMutations(world).length;
        const documents = structuredClone(world.linear.documents);
        const after = await run(world, {}, 'sync');
        assert.equal(after.result.exitCode, 0, after.result.stderr);
        assert.equal(after.report.code, null, pass);
        assert.equal(after.report.writtenCount, 0, `${pass} sync wrote documents`);
        assert.equal(linearMutations(world).length, mutations, `${pass} sync wrote to Linear`);
        assert.deepEqual(world.linear.documents, documents, `${pass} sync changed Linear`);
        // The tree's left-out file has its format problems pull request, opened by the first pass.
        const synced = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).filter(([ref]) => ref !== 'refs/heads/mdbisync/format-problems'));
        assert.deepEqual(synced(await refs()), synced(before), `${pass} sync moved a ref`);
        assert.equal(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems').length, 1, `${pass} sync opened a pull request`);
      }
      assert.equal(await show('refs/heads/main:combined/README.md'), TREE['combined/README.md']);
      assert.ok(!world.linear.documents.some((d) => d.projectId === 'project-handbook'), 'a document was created for the kept README');
      await editInGit(world, { 'eng/ops%2Frunbook.md': `# Runbook\n\nEdited in git. ${CANARY}` });
      assert.equal(world.linear.documents.find((d) => d.id === 'doc-runbook')?.content, `# Runbook\n\nEdited in git. ${CANARY}`);

      // The tip stays the merge base: edits in git after the quiet runs reach Linear, the kept README's new body too.
      const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
      const edit = await commitTree(fixture.remote, {
        parents: [main],
        base: main,
        changes: new Map([
          ['combined/README.md', `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\nNow a document. ${CANARY}`],
          ['eng/notes/plan.md', `---\nowner: platform\n---\n\n# Plan\n\nEdited in git. ${CANARY}`],
        ]),
        message: 'Edit in git',
        identity: { name: 'A person', email: 'person@example.com' },
      });
      await fixture.remote.run(['update-ref', 'refs/heads/main', edit]);
      const edited = await run(world, {}, 'sync');
      assert.equal(edited.result.exitCode, 0, edited.result.stderr);
      assert.equal(world.linear.documents.find((d) => d.id === 'doc-plan')?.content, `# Plan\n\nEdited in git. ${CANARY}`);
      const handbook = world.linear.documents.filter((d) => d.projectId === 'project-handbook');
      assert.deepEqual(handbook.map((d) => [d.title, d.content]), [['README', `# Handbook\n\nNow a document. ${CANARY}`]]);
      assert.equal((await readIds())['combined/README.md'], handbook[0]?.id);
      // The record of those edits brings back a deleted sync branch.
      assert.notEqual((await refs())['refs/heads/mdbisync/linear'], undefined);
    });
  }

  it('a kept folder annotation with a body stays kept when its folder is renamed, until its body changes', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments().filter((d) => d.id !== 'doc-handbook');
    const first = await run(world);
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    await merge(world);
    const handbook = () => world.linear.documents.filter((d) => d.projectId === 'project-handbook');
    const person = { name: 'A person', email: 'person@example.com' };
    const commitOnMain = async (changes: Map<string, string | null>, message: string) => {
      const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
      const next = await commitTree(fixture.remote, { parents: [main], base: main, changes, message, identity: person });
      await fixture.remote.run(['update-ref', 'refs/heads/main', next]);
    };

    // The folder is renamed without an edit, and another file is edited in the same push.
    const moved = new Map<string, string | null>();
    for (const path of ['combined/README.md', 'combined/Guide.md', 'combined/guide.md']) {
      moved.set(path, null);
      moved.set(path.replace(/^combined\//, 'handbook/'), TREE[path] as string);
    }
    moved.set('eng/notes/plan.md', `---\nowner: platform\n---\n\n# Plan\n\nEdited in git. ${CANARY}`);
    await commitOnMain(moved, 'Rename a folder');
    const renamed = await run(world, {}, 'sync');
    assert.equal(renamed.result.exitCode, 0, renamed.result.stderr);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-plan')?.content, `# Plan\n\nEdited in git. ${CANARY}`);
    assert.deepEqual(handbook(), [], 'the rename created a document for the kept README');
    assert.equal(await show('refs/mdbisync/linear:handbook/README.md'), TREE['combined/README.md']);
    const message = await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']);
    assert.match(message, /^Kept-annotations: recorded$/m);
    assert.match(message, /^Kept-annotation: "handbook\/README\.md"$/m);
    assert.doesNotMatch(message, /^Kept-annotation: "combined\/README\.md"$/m);

    // The later runs leave it kept at its new path.
    await commitOnMain(new Map([['eng/notes/plan.md', `---\nowner: platform\n---\n\n# Plan\n\nEdited again. ${CANARY}`]]), 'Edit in git');
    const later = await run(world, {}, 'sync');
    assert.equal(later.result.exitCode, 0, later.result.stderr);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-plan')?.content, `# Plan\n\nEdited again. ${CANARY}`);
    assert.deepEqual(handbook(), [], 'a later run created a document for the kept README');
    const quiet = await run(world, {}, 'sync');
    assert.equal(quiet.result.exitCode, 0, quiet.result.stderr);
    assert.deepEqual(handbook(), [], 'a quiet run created a document for the kept README');

    // A body edit still makes it a document.
    await commitOnMain(new Map([['handbook/README.md', `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\nNow a document. ${CANARY}`]]), 'Edit the README');
    const edited = await run(world, {}, 'sync');
    assert.equal(edited.result.exitCode, 0, edited.result.stderr);
    assert.deepEqual(handbook().map((d) => [d.title, d.content]), [['README', `# Handbook\n\nNow a document. ${CANARY}`]]);
    assert.equal((await readIds())['handbook/README.md'], handbook()[0]?.id);
  });

  it('L1R-04: downloads the files documents embed into the assets folder beside them, stored as .gitattributes decides, linked relatively and cached', async (t) => {
    // The tracked plan links the diagram the branch already holds (committed before the LFS pattern).
    await fixture.seed({ '.gitattributes': '*.png filter=lfs diff=lfs merge=lfs -text\n', 'eng/notes/plan.md': `---\nowner: platform\n---\n\n# Plan\n\n![Diagram](diagram.png)\n` });
    const world = fakeWorld();
    const shot = await readFile(new URL('../../test/fixtures/assets/pixel.png', import.meta.url));
    const spec = Buffer.from('%PDF-1.4 a specification');
    // The same bytes as that linked file.
    const diagram = Buffer.from(TREE['eng/notes/diagram.png'] as string);
    const upload = (name: string, contentType: string, bytes: Buffer) => {
      const assetUrl = `${UPLOADS_HOST}/${world.linear.uploads.length}/${name}`;
      world.linear.uploads.push({ filename: name, contentType, size: bytes.length, assetUrl, bytes });
      return assetUrl;
    };
    const shotUrl = upload('shot.png', 'image/png', shot);
    const specUrl = upload('spec.pdf', 'application/pdf', spec);
    const diagramUrl = upload('diagram.png', 'image/png', diagram);
    const contents: Record<string, string> = {
      'doc-runbook': `# Runbook\n\n![Shot](${shotUrl})\n\nRead [the spec](${specUrl}#page=2).\n`,
      'doc-plan': `# Plan\n\n![Diagram](${diagramUrl})\n`,
    };
    world.linear.documents = linearDocuments().map((d) => (contents[d.id] === undefined ? d : { ...d, content: contents[d.id] as string }));
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    // The checkout's `.lfsconfig` names another LFS store; the objects still go to the remote's.
    const named = await createFixture();
    t.after(() => named.cleanup());
    const namedUrl = pathToFileURL(named.remote.dir).href;
    await writeFile(join(cwd, '.lfsconfig'), `[lfs]\n\turl = ${namedUrl}\n\tpushurl = ${namedUrl}\n[remote "origin"]\n\tlfsurl = ${namedUrl}\n`);

    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, []);
    const head = 'refs/mdbisync/linear';
    // Next to the document, named by content hash, linked relatively; a file the tracked text links is linked, not copied.
    assert.equal(await show(`${head}:eng/ops%2Frunbook.md`), `# Runbook\n\n![Shot](assets/${sha(shot)}.png)\n\nRead [the spec](<assets/${sha(spec)}.pdf#page=2>).`);
    assert.equal(await show(`${head}:eng/notes/plan.md`), `---\nowner: platform\n---\n\n# Plan\n\n![Diagram](diagram.png)`);
    const tree = await files(head);
    assert.deepEqual(tree.filter((path) => /\.(png|pdf)$/.test(path)), [`eng/notes/diagram.png`, `eng/assets/${sha(shot)}.png`, `eng/assets/${sha(spec)}.pdf`].sort());
    // `.gitattributes` routes PNG files to LFS: a pointer in git, the object in the remote's LFS store. The PDF is a plain file.
    const pointer = await show(`${head}:eng/assets/${sha(shot)}.png`);
    assert.equal(pointer, `version https://git-lfs.github.com/spec/v1\noid sha256:${sha(shot)}\nsize ${shot.length}`);
    const remoteDir = await fixture.remote.text(['rev-parse', '--absolute-git-dir']);
    assert.deepEqual(await readFile(join(remoteDir, 'lfs', 'objects', sha(shot).slice(0, 2), sha(shot).slice(2, 4), sha(shot))), shot);
    await assert.rejects(readdir(join(await named.remote.text(['rev-parse', '--absolute-git-dir']), 'lfs')), { code: 'ENOENT' });
    assert.deepEqual((await fixture.remote.run(['show', `${head}:eng/assets/${sha(spec)}.pdf`])).stdout, spec);
    // The upload cache maps each file's hash to its Linear URL.
    const uploads = JSON.parse(await show('refs/mdbisync/uploads:uploads.json')) as Record<string, string>;
    assert.equal(uploads[sha(shot)], shotUrl);
    assert.equal(uploads[sha(spec)], specUrl);
    assert.equal(uploads[sha(diagram)], diagramUrl);

    // Merged, the sync finds every file already in Linear: nothing is uploaded again, no document changes.
    await merge(world);
    const writes = world.writes.length;
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.equal(after.report.writtenCount, 0);
    assert.deepEqual(world.writes.slice(writes).filter((write) => !write.startsWith('GET ') && !write.includes('/pulls')), []);
    assert.equal(world.linear.uploads.length, 3, 'a file was uploaded again');
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-runbook')?.content, contents['doc-runbook']);

    // An edit in git to the file whose title holds `/` keeps its pictures, its title and its place.
    await editInGit(world, { 'eng/ops%2Frunbook.md': `# Runbook\n\n![Shot](assets/${sha(shot)}.png)\n\nRead [the spec](<assets/${sha(spec)}.pdf#page=2>).\n\nEdited in git.\n` });
    const runbook = world.linear.documents.find((d) => d.id === 'doc-runbook')?.content ?? '';
    assert.ok(runbook.includes('Edited in git.') && runbook.includes(shotUrl), runbook);
    assert.equal(world.linear.uploads.length, 3, 'a file was uploaded again');
  });

  it('keeps the tracked spelling of links to embedded files on a first run, so a replacement after abandoning it reuses the same record', async () => {
    // The tracked plan links its pictures as people write them: with `./`, and in angle brackets around a space.
    const wide = Buffer.from('a wide picture');
    const plan = `---\nowner: platform\n---\n\n# Plan\n\n![Diagram](./diagram.png)\n\n![Wide](<./my shots/wide shot.png>)\n`;
    await fixture.seed({ 'eng/notes/plan.md': plan, 'eng/notes/my shots/wide shot.png': wide.toString() });
    const world = fakeWorld();
    // Linear holds each picture as an upload of the same bytes; the upload cache is empty, as before any first run.
    const upload = (name: string, bytes: Buffer) => {
      const assetUrl = `${UPLOADS_HOST}/${world.linear.uploads.length}/${name}`;
      world.linear.uploads.push({ filename: name, contentType: 'image/png', size: bytes.length, assetUrl, bytes });
      return assetUrl;
    };
    const diagramUrl = upload('diagram.png', Buffer.from(TREE['eng/notes/diagram.png'] as string));
    const wideUrl = upload('wide.png', wide);
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n![Diagram](${diagramUrl})\n\n![Wide](${wideUrl})\n` } : d));

    const first = await run(world);
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    // The tracked path, in Linear's brackets: Linear returned none, so the space is encoded, as for a link the cache knows.
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), plan.trimEnd().replace('<./my shots/wide shot.png>', './my%20shots/wide%20shot.png'));
    assert.deepEqual((await files('refs/mdbisync/linear')).filter((path) => path.endsWith('.png')), ['eng/notes/diagram.png', 'eng/notes/my shots/wide shot.png']);
    const record = (await refs())['refs/mdbisync/linear'];

    // A person closes the pull request and deletes its branch; a new initial sync from Linear replaces the record.
    const initial = world.github.pullRequests[0];
    assert.ok(initial);
    initial.state = 'closed';
    await fixture.remote.run(['update-ref', '-d', 'refs/heads/mdbisync/linear']);
    const replaced = await run(world);
    assert.equal(replaced.result.exitCode, 0, replaced.result.stderr);
    // The same documents give the same record: the state ref stays where it was instead of moving to a sibling.
    assert.equal((await refs())['refs/mdbisync/linear'], record);
    assert.equal((await refs())['refs/heads/mdbisync/linear'], record);
  });

  it('stores a downloaded file over 1 KiB as the whole LFS object when its pointer is checked out at its path, so a replacement reuses the record', async () => {
    // A picture larger than an LFS pointer can be, stored in LFS on the tracked branch and linked by the plan.
    const pixel = await readFile(new URL('../../test/fixtures/assets/pixel.png', import.meta.url));
    const picture = Buffer.concat([pixel, Buffer.alloc(4096, 7)]);
    const plan = `---\nowner: platform\n---\n\n# Plan\n\n![Picture](../pictures/picture.png)\n`;
    await fixture.seed({ 'eng/notes/plan.md': plan, 'eng/pictures/picture.png': picture }, { lfs: ['*.png'] });
    const trackedPointer = await show('main:eng/pictures/picture.png');
    // The engine's working copy is checked out without LFS content, as a CI checkout leaves it: the
    // picture's path holds its pointer file, far smaller than the picture.
    const work = new Git(cwd);
    await work.run(['fetch', '--quiet', 'origin']);
    await work.run(['reset', '--quiet', '--hard', 'origin/main']);
    assert.equal(await readFile(join(cwd, 'eng/pictures/picture.png'), 'utf8'), `${trackedPointer}\n`);
    const world = fakeWorld();
    // Linear holds the picture as an upload of the same bytes; the upload cache is empty, as before any first run.
    const pictureUrl = `${UPLOADS_HOST}/0/picture.png`;
    world.linear.uploads.push({ filename: 'picture.png', contentType: 'image/png', size: picture.length, assetUrl: pictureUrl, bytes: picture });
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n![Picture](${pictureUrl})\n` } : d));

    const first = await run(world);
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    // The record holds the tracked pointer: the whole picture, not the first kilobyte the checked-out pointer's size suggests.
    assert.equal(await show('refs/mdbisync/linear:eng/pictures/picture.png'), trackedPointer);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), plan.trimEnd());
    const record = (await refs())['refs/mdbisync/linear'];

    // A person closes the pull request and deletes its branch; the replacement finds the picture in the upload cache.
    const initial = world.github.pullRequests[0];
    assert.ok(initial);
    initial.state = 'closed';
    await fixture.remote.run(['update-ref', '-d', 'refs/heads/mdbisync/linear']);
    const replaced = await run(world);
    assert.equal(replaced.result.exitCode, 0, replaced.result.stderr);
    // The same documents and bytes give the same record: the state ref does not move to a sibling.
    assert.equal((await refs())['refs/mdbisync/linear'], record);
  });

  it('maps links to synchronized documents back to relative links, keeping the tracked spelling', async () => {
    // The tracked plan already links the README in its own spelling; Linear holds the document URL.
    await fixture.seed({ 'eng/notes/plan.md': `---\nowner: platform\n---\n\n# Plan\n\nSee [the notes](<./README.md#top>). ${CANARY}` });
    const world = fakeWorld();
    const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
    const contents: Record<string, string> = {
      'doc-plan': `# Plan\n\nSee [the notes](${url('doc-notes-readme')}#top). ${CANARY}`,
      'doc-faq': `# FAQ\n\nRead [the plan](${url('doc-plan')}#steps) and [the runbook](${url('doc-runbook')}). Elsewhere: [a stranger](${url('doc-unknown')}).\n`,
    };
    world.linear.documents = linearDocuments().map((d) => (contents[d.id] === undefined ? d : { ...d, content: contents[d.id] as string }));
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), `---\nowner: platform\n---\n\n# Plan\n\nSee [the notes](<./README.md#top>). ${CANARY}`);
    assert.equal(
      await show('refs/mdbisync/linear:eng/notes/faq.md'),
      `# FAQ\n\nRead [the plan](<plan.md#steps>) and [the runbook](<../ops%252Frunbook.md>). Elsewhere: [a stranger](<${url('doc-unknown')}>).`,
    );
  });

  it('finds a link after a number whose escape Linear dropped, and maps it back to a relative link', async () => {
    // Read as Linear returns it, `4)` and five spaces open a list item holding code, which hides the link.
    const world = fakeWorld();
    const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-faq' ? { ...d, content: `4)     [the plan](${url('doc-plan')}) ${CANARY}\n` } : d));
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/faq.md'), `4\\)     [the plan](<plan.md>) ${CANARY}`);
  });

  it('keeps a link to a new document left out as its Linear URL', async () => {
    const world = fakeWorld();
    const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
    const contents: Record<string, string> = {
      'doc-faq': `---\nlinear-team: DOCS\n---\nLooks like metadata. ${CANARY}`,
      'doc-runbook': `# Runbook\n\nSee [the FAQ](${url('doc-faq')}).\n`,
    };
    world.linear.documents = linearDocuments().map((d) => (contents[d.id] === undefined ? d : { ...d, content: contents[d.id] as string }));
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{ path: 'eng/notes/faq.md', rule: 'front-matter-boundary' }]);
    assert.equal(await show('refs/mdbisync/linear:eng/ops%2Frunbook.md'), `# Runbook\n\nSee [the FAQ](<${url('doc-faq')}>).`);
  });

  it('writes each document in the form the linear-format hook leaves unchanged', async () => {
    // Linear can store a table cell with a trailing space (`| a  |`) and other spacing `fix` normalizes.
    const stored = `# Plan  \n\n| Step | State |\n| -- | -- |\n| Draft the outline  | tbd |\n\n* First item\n    continued with extra indentation\n\n<!-- linear:callout color=#f2c94c -->\n> [!WARNING]\n> Kept both versions.\n\n${CANARY}`;
    assert.notEqual(fixText(stored), stored);
    const world = fakeWorld();
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' || d.id === 'doc-faq' ? { ...d, content: stored } : d));
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    for (const path of ['eng/notes/plan.md', 'eng/notes/faq.md']) {
      const file = await show(`refs/mdbisync/linear:${path}`);
      assert.match(file, /^\| Draft the outline \| tbd \|$/m, path);
      assert.deepEqual(hookRun(path, file), { exitCode: 0, stdout: '', stderr: '' }, path);
    }
  });

  it('writes a list item linking a repository file Linear holds as a plain link in the hook\'s form', async () => {
    // The tracked file already links the picture, so the link is not new from Linear; Linear holds no upload of it.
    const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    const tracked = await commitTree(fixture.remote, {
      parents: [main],
      base: main,
      changes: new Map([['eng/notes/plan.md', `---\nowner: platform\n---\n\n# Plan\n\n* [Diagram](<diagram.png>)\n\n${CANARY}`]]),
      message: 'Link the diagram',
      identity: { name: 'A person', email: 'person@example.com' },
    });
    await fixture.remote.run(['update-ref', 'refs/heads/main', tracked]);
    const world = fakeWorld();
    const stored = `# Plan\n\n* [Diagram](<diagram.png>)\n\nNew steps. ${CANARY}`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: stored } : d));
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    const file = await show('refs/mdbisync/linear:eng/notes/plan.md');
    assert.equal(file, `---\nowner: platform\n---\n\n# Plan\n\n* \n  [Diagram](diagram.png)\n\nNew steps. ${CANARY}`);
    assert.deepEqual(hookRun('eng/notes/plan.md', file, { 'eng/notes/diagram.png': TREE['eng/notes/diagram.png']! }), { exitCode: 0, stdout: '', stderr: '' });
    assert.equal(world.linear.uploads.length, 0);
  });

  it('leaves an initial attachment budget overrun out without partial files or Linear writes', async () => {
    const world = fakeWorld();
    const body = Array.from({length: 33}, (_, i) => `[File](${UPLOADS_HOST}/file-${i})`).join('\n');
    world.linear.documents = linearDocuments().map((d) => d.id === 'doc-runbook' ? {...d, content: body} : d);
    const {result, report} = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{path:'eng/ops%2Frunbook.md', rule:'attachment-budget'}]);
    assert.ok(!(await files('refs/mdbisync/linear')).includes('eng/ops%2Frunbook.md'));
    assert.equal(world.linear.comments.size, 0);
    assert.equal(world.linear.uploads.length, 0);
  });

  it('leaves an initial image repair budget overrun out and imports another document', async () => {
    const world = fakeWorld();
    const references = '![Chart][image] '.repeat(300) + '\n\n[image]: ' + 'x'.repeat(4_000);
    world.linear.documents = linearDocuments().map((doc) => doc.id === 'doc-runbook' ? {...doc, content: references} : doc);
    const {result, report} = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{path:'eng/ops%2Frunbook.md', rule:'image-repair-budget'}]);
    const tree = await files('refs/mdbisync/linear');
    assert.ok(!tree.includes('eng/ops%2Frunbook.md'));
    assert.ok(tree.includes('eng/notes/faq.md'));
    assert.equal(world.linear.comments.size, 0);
  });

  it('leaves out a document whose nested block join would turn a code block\'s image into a live one', async () => {
    const world = fakeWorld();
    // Read as Linear's text, the image is indented code; joined onto the item's line, it is the item's paragraph.
    world.linear.documents = linearDocuments().map((doc) => doc.id === 'doc-runbook' ? {...doc, content: 'Parent\n*\n  [Site](https://example.com/a)\n\n    ![x](secret.png)\n'} : doc);
    const {result, report} = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{path:'eng/ops%2Frunbook.md', rule:'image-blocked'}]);
    const tree = await files('refs/mdbisync/linear');
    assert.ok(!tree.includes('eng/ops%2Frunbook.md'));
    assert.ok(tree.includes('eng/notes/faq.md'));
  });

  it('refuses unsupported attachment bytes equal to a removed Markdown page instead of linking that page', async () => {
    const world = fakeWorld();
    const bytes = Buffer.from(TREE['eng/backend/notes.md'] as string);
    const attachment = `${UPLOADS_HOST}/0/notes.txt`;
    world.linear.uploads.push({ filename: 'notes.txt', contentType: 'text/plain', size: bytes.length, assetUrl: attachment, bytes });
    world.linear.documents = linearDocuments().map((d) => d.id === 'doc-runbook' ? {...d, content:`# Runbook\n\n[Notes](${attachment}).\n`} : d);
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{path:'eng/ops%2Frunbook.md', rule:'image-blocked'}]);
    const tree = await files('refs/mdbisync/linear');
    assert.ok(!tree.includes('eng/ops%2Frunbook.md'));
    assert.ok(!tree.includes('eng/backend/notes.md'));
    assert.ok(!tree.some((path) => path.endsWith('.txt')));
  });

  it('a link to a new page the mapping leaves out (stored in LFS) stays its Linear URL in the record', async () => {
    // `.gitattributes` routes the new FAQ into LFS; the mapping does not synchronize such a file.
    await fixture.seed({ '.gitattributes': 'eng/notes/faq.md filter=lfs diff=lfs merge=lfs -text\n' });
    const world = fakeWorld();
    const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-runbook' ? { ...d, content: `# Runbook\n\nSee [the FAQ](${url('doc-faq')}).\n` } : d));
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.linearToGit?.leftOutAtRecord.some((entry) => entry.path === 'eng/notes/faq.md'), JSON.stringify(report.linearToGit?.leftOutAtRecord));
    assert.ok(!(await files('refs/mdbisync/linear')).includes('eng/notes/faq.md'));
    // A later build rewrote the runbook's link; the record holds that text, not the first build's.
    assert.equal(await show('refs/mdbisync/linear:eng/ops%2Frunbook.md'), `# Runbook\n\nSee [the FAQ](<${url('doc-faq')}>).`);
  });

  it('a dead upload keeps the tracked file, which stays its document', async () => {
    const world = fakeWorld();
    const gone = `![Gone](${UPLOADS_HOST}/9/gone.png)\n`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' || d.id === 'doc-faq' ? { ...d, content: `# Page\n\n${gone}` } : d));
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    // A new file is left out with its id; an existing one keeps the tracked text and its id.
    assert.deepEqual(report.linearToGit?.leftOutAtRecord.sort((a, b) => a.path.localeCompare(b.path)), [
      { path: 'eng/notes/faq.md', rule: 'image-blocked' },
      { path: 'eng/notes/plan.md', rule: 'image-blocked' },
    ]);
    assert.equal((await readIds())['eng/notes/faq.md'], undefined);
    assert.ok(!(await files('refs/mdbisync/linear')).includes('eng/notes/faq.md'));
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), (TREE['eng/notes/plan.md'] as string).replace(/\n$/, ''));
    assert.equal((await readIds())['eng/notes/plan.md'], 'doc-plan');
    // The record does not hold the plan's text from Linear: the next capture starts at its document, not after it.
    const planTime = world.linear.documents.find((d) => d.id === 'doc-plan')?.createdAt;
    const latest = world.linear.documents.map((d) => d.updatedAt ?? d.createdAt).sort().at(-1);
    assert.notEqual(planTime, latest);
    assert.match(await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']), new RegExp(`^Capture-through: ${planTime}$`, 'm'));
  });

  it('initial import defers image repairs to the ordinary capture after merge', async () => {
    const world = fakeWorld();
    const contents: Record<string, string> = {
      // An external URL a person typed in the editor, on a document whose file exists.
      'doc-plan': `# Plan\n\n![Chart](https://images.example.test/chart.png) ${CANARY}\n`,
      // A relative path, on a document that would be a new file.
      'doc-faq': `# FAQ\n\nText ${CANARY}.\n\n![Diagram](./diagram.png)\n`,
    };
    world.linear.documents = linearDocuments().map((d) => (contents[d.id] === undefined ? d : { ...d, content: contents[d.id] as string }));
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord.sort((a, b) => a.path.localeCompare(b.path)), [
      { path: 'eng/notes/faq.md', rule: 'image-blocked' },
      { path: 'eng/notes/plan.md', rule: 'image-blocked' },
    ]);
    // Nothing is fetched but Linear's own hosts, and the initial sync writes nothing to Linear.
    assert.ok(!world.requests.some((request) => request.includes('images.example.test')), 'the external image was fetched');
    assert.deepEqual(linearMutations(world), []);
    assert.ok(!(await files('refs/mdbisync/linear')).includes('eng/notes/faq.md'));
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), (TREE['eng/notes/plan.md'] as string).replace(/\n$/, ''));
    assert.equal((await readIds())['eng/notes/plan.md'], 'doc-plan');
    assert.equal((await readIds())['eng/notes/faq.md'], undefined);
    // The first sync after the merge reads both again: the plan by the cursor, which stays at its document,
    // and the FAQ as a document without an id.
    const plan = world.linear.documents.find((d) => d.id === 'doc-plan') as FakeDocument;
    assert.match(await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']), new RegExp(`^Capture-through: ${plan.updatedAt ?? plan.createdAt}$`, 'm'));

    await merge(world);
    const tracked = await files('refs/heads/main');
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.ok(!world.requests.some((request) => request.includes('images.example.test')), 'the external image was fetched');
    // Capture preserves the observed images and prepares the repaired ordinary sync branch.
    assert.deepEqual(after.report.capture?.blocked, []);
    for (const id of ['doc-plan', 'doc-faq']) {
      const doc = world.linear.documents.find(d => d.id === id);
      assert.notDeepEqual({ icon: doc?.icon ?? null, color: doc?.color ?? null }, MARKS.blocked);
    }
    assert.deepEqual(await files('refs/heads/main'), tracked);
    assert.match(await show('refs/mdbisync/linear:eng/notes/plan.md'), /!\[Chart\]/);
    assert.doesNotMatch(await show('refs/heads/mdbisync/linear:eng/notes/plan.md'), /!\[Chart\]/);
    assert.doesNotMatch(await show('refs/heads/mdbisync/linear:eng/notes/faq.md'), /!\[Diagram\]/);
    const beforeUploads = world.linear.uploads.length;
    await merge(world);
    await run(world, {}, 'sync');
    assert.equal(world.linear.uploads.length, beforeUploads, 'the repaired path uploaded a repository file');
    assert.match(world.linear.documents.find(d => d.id === 'doc-faq')!.content!, /\[Diagram\]/);

  });

  it('uploads no repository file for an upload URL the URL parser would rewrite, dead or repaired', async () => {
    await fixture.seed({'private/report.csv': 'account,balance\nexample,1000\n'});
    const world = fakeWorld();
    // The URL parser drops a leading space or control and removes tabs and newlines: an upload to it, a path
    // from the document to `private/report.csv` to a repository reader.
    const climb = 'https://uploads.linear.app/a/b/../../../../../../private/report.csv';
    const images = ['< ', '&#32;', '&#9;', '&#10;', '<\u0001'].map((lead, index) => `![Chart ${index}](${lead}${climb}${lead.startsWith('<') ? '>' : ''})`);
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n${images.join('\n\n')} ${CANARY}\n` } : d));
    const initial = await run(world);
    assert.equal(initial.result.exitCode, 0, initial.result.stderr);
    await merge(world);
    const captured = await run(world, {}, 'sync');
    assert.equal(captured.result.exitCode, 0, captured.result.stderr);
    const repaired = await show('refs/heads/mdbisync/linear:eng/notes/plan.md');
    assert.doesNotMatch(repaired, /!\[Chart/);
    const links = destinations(repaired).filter(({node}) => node.url.includes('report.csv'));
    assert.equal(links.length, images.length);
    for (const {node} of links) assert.equal(resolveTarget('eng/notes/plan.md', node.url), null, node.url);
    await merge(world);
    const written = await run(world, {}, 'sync');
    assert.equal(written.result.exitCode, 0, written.result.stderr);
    assert.equal(world.linear.uploads.length, 0, 'the repaired link uploaded a repository file');
    assert.ok(!world.requests.some((request) => request.includes('report.csv')), 'the rewritten URL was downloaded');
  });

  it('keeps shadowed image definitions out of initial import and the next capture', async () => {
    await fixture.seed({'private/report.csv': 'account,balance\nexample,1000\n'});
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    const plan = world.linear.documents.find((document) => document.id === 'doc-plan')!;
    plan.content = `# Plan\n\n![Chart][asset] ${CANARY}\n\n[asset]: https://uploads.linear.app/workspace/pixel.png\n[ASSET]: ../../private/report.csv\n`;
    const initial = await run(world);
    assert.equal(initial.result.exitCode, 0, initial.result.stderr);
    assert.deepEqual(initial.report.linearToGit?.leftOutAtRecord, [{path:'eng/notes/plan.md', rule:'image-blocked'}]);
    assert.doesNotMatch(await show('refs/mdbisync/linear:eng/notes/plan.md'), /private\/report\.csv/);
    await merge(world);
    plan.content = `# Plan\n\nSee [the report](../../private/report.csv). ${CANARY}\n`;
    plan.updatedAt = '2026-04-01T00:00:00Z';
    const captured = await run(world, {}, 'sync');
    assert.equal(captured.result.exitCode, 0, captured.result.stderr);
    assert.equal(captured.report.capture?.blocked.length, 1);
    assert.doesNotMatch(await show('refs/mdbisync/linear:eng/notes/plan.md'), /private\/report\.csv/);
    assert.equal(world.linear.uploads.length, 0);
  });

  it('keeps the tracked text of a document whose upload Linear refuses while the run access works, and records the rest', async () => {
    const world = fakeWorld();
    const refused = `${UPLOADS_HOST}/0/refused.png`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n![Chart](${refused}) ${CANARY}\n` } : d));
    world.linear.uploads.push({ filename: 'refused.png', contentType: 'image/png', size: 0, assetUrl: refused, status: 403 });
    const report = await run(world);
    assert.equal(report.result.exitCode, 0, report.result.stderr);
    assert.deepEqual(report.report.linearToGit?.leftOutAtRecord, [{ path: 'eng/notes/plan.md', rule: 'image-blocked' }]);
    assert.doesNotMatch(await show('refs/mdbisync/linear:eng/notes/plan.md'), /refused\.png/);
  });

  it('stops when Linear refuses the run access to an upload and the access probe fails, instead of leaving the document out', async () => {
    const world = fakeWorld();
    world.linear.uploadAccessStatus = 401;
    const refused = `${UPLOADS_HOST}/0/refused.png`;
    world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n![Chart](${refused}) ${CANARY}\n` } : d));
    const base = fakeFetch(world);
    const fetch: typeof globalThis.fetch = async (input, init) => (String(input) === refused ? new Response(null, { status: 403 }) : base(input, init));
    const before = await refs();
    await assert.rejects(runCli(['initial-sync'], { env: env({}), cwd, fetch }), (error: unknown) =>
      error instanceof Error && error.name === 'LinearHttpError' && (error as { httpStatus?: number }).httpStatus === 403 && !error.message.includes(CANARY));
    // Nothing is recorded: no record, no pull request.
    assert.equal((await refs())['refs/mdbisync/linear'], before['refs/mdbisync/linear']);
    assert.equal(world.github.pullRequests.length, 0);
  });

  it('a folder README an initial sync to Linear left out is created once its file can be uploaded, its body unchanged', async () => {
    await fixture.seed({
      'combined/missing.png': Buffer.alloc(10 * 1024 * 1024 + 1),
      'combined/README.md': `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\n![Diagram](missing.png) ${CANARY}`,
    });
    const world = fakeWorld();
    const first = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal((await readIds())['combined/README.md'], undefined);
    assert.ok(first.report.initialSync?.leftOutAtWrite?.some((entry) => entry.path === 'combined/README.md'));

    await fixture.seed({ 'combined/missing.png': 'a small picture' });
    const next = await run(world, {}, 'sync');
    assert.equal(next.result.exitCode, 0, next.result.stderr);
    const id = (await readIds())['combined/README.md'];
    assert.ok(id !== undefined, 'the README got no document');
    assert.equal(world.linear.documents.find((d) => d.id === id)?.title, 'README');
  });

  it('a rerun that now keeps a tracked file moves the capture cursor back to its document, with the same ids', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const cursor = async () => /^Capture-through: (\S+)$/m.exec(await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']))?.[1];
    const latest = world.linear.documents.map((d) => d.updatedAt ?? d.createdAt).sort().at(-1);
    assert.equal(await cursor(), latest);
    const ids = await readIds();

    // The plan's file now cannot be downloaded, while its update time stays before the recorded cursor.
    const plan = world.linear.documents.find((d) => d.id === 'doc-plan') as FakeDocument;
    plan.content = `# Page\n\n![Gone](${UPLOADS_HOST}/9/gone.png)\n`;
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.deepEqual(again.report.linearToGit?.leftOutAtRecord, [{ path: 'eng/notes/plan.md', rule: 'image-blocked' }]);
    assert.deepEqual(await readIds(), ids);
    assert.equal(await cursor(), plan.createdAt);
  });

  it('L1R-05: titles a path cannot hold become files by one rule, and stay unchanged in Linear', async () => {
    const world = fakeWorld();
    const project = { projectId: 'project-api' };
    const unsafe = [
      doc('doc-colon', 'Q4: goals', project, `# Goals\n\n${CANARY}`),
      doc('doc-star', 'a*b?', project, `# Star\n\n${CANARY}`),
      doc('doc-lead', '  indented', project, `# Indented\n\n${CANARY}`),
      doc('doc-trail', 'trailing. ', project, `# Trailing\n\n${CANARY}`),
      doc('doc-slash', 'guides/setup: v2', project, `# Setup\n\n${CANARY}`),
      doc('doc-root', '/rooted', project, `# Rooted\n\n${CANARY}`),
      doc('doc-double', 'a//b', project, `# Double\n\n${CANARY}`),
      doc('doc-end', 'a/', project, `# End\n\n${CANARY}`),
    ];
    world.linear.documents = [...linearDocuments(), ...unsafe];
    const titles = structuredClone(world.linear.documents.map((d) => [d.id, d.title]));
    const expected: Record<string, string> = {
      'doc-colon': 'eng/notes/Q4%3A goals.md',
      'doc-star': 'eng/notes/a%2Ab%3F.md',
      'doc-lead': 'eng/notes/  indented.md',
      'doc-trail': 'eng/notes/trailing%2E%20.md',
      // A `/` is a character of the title: no folder, and no `%00` for an empty name.
      'doc-slash': 'eng/notes/guides%2Fsetup%3A v2.md',
      'doc-root': 'eng/notes/%2Frooted.md',
      'doc-double': 'eng/notes/a%2F%2Fb.md',
      'doc-end': 'eng/notes/a%2F.md',
    };

    const dry = await run(world, { MDBISYNC_CONFIRM: '' });
    for (const path of Object.values(expected)) assert.ok(dry.report.summary?.plan.create.includes(path), path);
    assert.deepEqual(dry.report.paths, { rule: 'percent-encode-unsafe-segments' });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.paths, { rule: 'percent-encode-unsafe-segments' });
    const ids = await readIds();
    for (const [id, path] of Object.entries(expected)) {
      assert.equal(ids[path], id, path);
      assert.match(await show(`refs/mdbisync/linear:${path}`), /^# /, path);
    }

    // Merged, the sync and a second initial sync leave Linear, its titles and the tracked branch alone.
    await merge(world);
    const mutations = linearMutations(world).length;
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.equal(linearMutations(world).length, mutations, 'the sync wrote to Linear');
    assert.deepEqual(world.linear.documents.map((d) => [d.id, d.title]), titles);
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.equal(again.report.linearToGit?.pullRequest, null);
    assert.equal(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems').length, 1);
    assert.ok(!world.linear.documents.some((d) => d.title === '' || d.title === '%00'), 'a page was made for an empty name');
    // An edit in git reaches the documents' texts and nothing else.
    const changes = Object.fromEntries(Object.entries(expected).map(([id, path]) => [path, `# Edited ${id}\n\n${CANARY}`]));
    await editInGit(world, changes);
    for (const id of Object.keys(expected)) assert.equal(world.linear.documents.find((d) => d.id === id)?.content, `# Edited ${id}\n\n${CANARY}`, id);
  });

  it('runs again with nothing changed: refs stay, no second pull request', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const before = await refs();

    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(await refs(), before);
    assert.equal(world.github.pullRequests.length, 1);
    assert.equal(report.linearToGit?.pullRequest?.opened, false);
    assert.equal(report.linearToGit?.record?.moved, false);
  });

  it('L1R-06: a stopped run records the ids it took and resumes without duplicate files', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '2' };

    // The engine reads its test hooks from its own process environment.
    Object.assign(process.env, hooks);
    let stopped;
    try {
      stopped = await run(world);
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
    assert.equal(stopped.report.code, 'stopped');
    assert.equal(stopped.report.stoppedEarly, true);
    assert.deepEqual(Object.keys(await readIds()), ['combined/README.md', 'eng/README.md']);
    const progress = await fixture.remote.text(['show', '-s', '--format=%B', 'refs/mdbisync/ids']);
    assert.equal(progress.split('\n')[0], PROGRESS_MESSAGE);
    assert.match(progress, /^Direction: linear-to-git$/m);
    const afterStop = await refs();
    assert.equal(afterStop['refs/mdbisync/linear'], undefined);
    assert.equal(afterStop['refs/heads/mdbisync/linear'], undefined);
    assert.deepEqual(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems'), []);
    assert.match(stopped.summary, /Run initial sync again with the same inputs/);

    // The sync does not run on half a map.
    assert.equal((await run(world, {}, 'sync')).report.code, 'initial-sync-required');

    const resumed = await run(world);
    assert.equal(resumed.result.exitCode, 0, resumed.result.stderr);
    assert.equal(resumed.report.resumed, true);
    assert.deepEqual(resumed.report.linearToGit?.skippedCompleted, ['combined/README.md', 'eng/README.md']);
    assert.deepEqual([...(resumed.report.linearToGit?.overwritten ?? []), ...(resumed.report.linearToGit?.created ?? [])].sort(), [UNSAFE, 'eng/notes/README.md', 'eng/notes/faq.md', 'eng/notes/plan.md', 'eng/ops%2Frunbook.md']);
    assert.deepEqual(await readIds(), IDS);
    assert.equal(world.github.pullRequests.length, 1);
    // No duplicate files: exactly one file per document.
    const tree = await files('refs/mdbisync/linear');
    assert.deepEqual(tree.filter((path) => path.endsWith('runbook.md') || path.endsWith('faq.md') || path.includes('Q3')), CREATE);
  });

  it('a refused pull request leaves the state recorded; running again opens it', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    world.github.refusePullRequests = true;
    const failed = await run(world);
    assert.equal(failed.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(failed.report.code, 'pull-request-failed');
    assert.match(failed.summary, /HTTP 422/);
    const recorded = await refs();
    assert.ok(recorded['refs/mdbisync/linear'] !== undefined);

    world.github.refusePullRequests = false;
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.deepEqual(await refs(), recorded);
    assert.equal(world.github.pullRequests.length, 1);
  });

  it('a title that reads like a path into another annotated folder is a file of its own folder', async () => {
    const world = fakeWorld();
    // A team document titled like a path into the project folder `eng/notes`.
    world.linear.documents = [...linearDocuments(), doc('doc-stray', 'notes/stray', { teamId: 'team-eng' }, `# Stray\n\n${CANARY}`)];
    // Its slash is a character of its one name, so the file stays in the team folder; the dry run says so too.
    const stray = 'eng/notes%2Fstray.md';
    const dry = await run(world, { MDBISYNC_CONFIRM: '' });
    assert.ok((dry.report.summary?.plan.create ?? []).includes(stray));
    assert.ok(!(dry.report.summary?.plan.create ?? []).includes('eng/notes/stray.md'));
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, []);
    assert.ok(!(await files('refs/mdbisync/linear')).includes('eng/notes/stray.md'));
    assert.equal(await show(`refs/mdbisync/linear:${stray}`), `# Stray\n\n${CANARY}`);
    assert.equal((await readIds())[stray], 'doc-stray');
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-stray')?.title, 'notes/stray');

    // Merged, the sync finds the file is that document's and changes nothing in Linear, its title included.
    await merge(world);
    const mutations = linearMutations(world).length;
    const after = await run(world, {}, 'sync');
    assert.equal(after.result.exitCode, 0, after.result.stderr);
    assert.equal(linearMutations(world).length, mutations);
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-stray')?.title, 'notes/stray');
    await editInGit(world, { [stray]: `# Stray\n\nEdited in git. ${CANARY}` });
    assert.equal(world.linear.documents.find((d) => d.id === 'doc-stray')?.content, `# Stray\n\nEdited in git. ${CANARY}`);
  });

  it('keeps a folder annotation that has no document, and recovers after the state is lost', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments().filter((d) => d.id !== 'doc-handbook');
    const first = await run(world);
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal(await show('refs/mdbisync/linear:combined/README.md'), TREE['combined/README.md']);
    assert.ok(!(first.report.summary?.plan.remove ?? []).includes('combined/README.md'));

    for (const store of ['linear', 'ids', 'uploads']) await fixture.remote.run(['update-ref', '-d', `refs/mdbisync/${store}`]);
    const again = await run(world);
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.deepEqual(Object.keys(await readIds()).sort(), Object.keys(IDS).filter((path) => path !== 'combined/README.md'));
    assert.equal(world.github.pullRequests.length, 1, 'a second pull request was opened');
  });

  it('leaves out a document whose text would read as front matter, and keeps a header that ends the file', async () => {
    const world = fakeWorld();
    world.linear.documents = [
      ...linearDocuments(),
      doc('doc-fenced', 'fenced', { projectId: 'project-api' }, `---\nlinear-team: DOCS\n---\nLooks like metadata. ${CANARY}`),
      doc('doc-sub', 'sub', { teamId: 'team-eng' }, `---\nlinear-project: Handbook\n---\n${CANARY}`),
      { ...doc('doc-sub-page', 'page', { teamId: 'team-eng' }, `# Page\n\n${CANARY}`), parentDocumentId: 'doc-sub' },
    ];
    await fixture.seed({ 'eng/notes/README.md': '---\nlinear-project: Field notes\n---' });
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [
      { path: 'eng/notes/fenced.md', rule: 'front-matter-boundary' },
      { path: 'eng/sub/README.md', rule: 'front-matter-boundary' },
    ]);
    const tree = await files('refs/mdbisync/linear');
    assert.ok(!tree.includes('eng/notes/fenced.md') && !tree.includes('eng/sub/README.md'));
    assert.equal((await readIds())['eng/notes/fenced.md'], undefined);
    // The annotation-only README ended at its fence: the body starts on the next line.
    assert.equal(await show('refs/mdbisync/linear:eng/notes/README.md'), `---\nlinear-project: Field notes\n---\n# Field notes\n\n${CANARY}`);
    // The description counts only the files the pull request carries.
    // The page under the left-out README is new with its folder.
    assert.ok(tree.includes('eng/sub/page.md'));
    assert.match(world.github.pullRequests[0]?.body ?? '', /- 4 files are new/);
  });

  it('keeps an existing file and its document id when the document reads as front matter', async () => {
    const world = fakeWorld();
    // The tracked file has no front matter, so the document's fence would become one.
    world.linear.documents = [
      ...linearDocuments(),
      doc('doc-backend', 'backend', { teamId: 'team-eng' }, '# backend\n'),
      { ...doc('doc-notes', 'notes', { teamId: 'team-eng' }, `---\nstatus: draft\n---\nNotes. ${CANARY}`), parentDocumentId: 'doc-backend' },
    ];
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.linearToGit?.leftOutAtRecord, [{ path: 'eng/backend/notes.md', rule: 'front-matter-boundary' }]);
    assert.ok(!(report.linearToGit?.overwritten ?? []).includes('eng/backend/notes.md'));
    // The file keeps the tracked text, and stays the document's file.
    assert.equal(await show('refs/mdbisync/linear:eng/backend/notes.md'), TREE['eng/backend/notes.md']);
    assert.equal((await readIds())['eng/backend/notes.md'], 'doc-notes');
    assert.match(world.github.pullRequests[0]?.body ?? '', /- 4 files take Linear's text/);
  });

  it('a rerun that finds the tracked branch equal to Linear closes the earlier open pull request, and the sync runs', async () => {
    const world = fakeWorld();
    assert.equal((await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' })).result.exitCode, 0);
    for (const store of ['linear', 'ids', 'uploads']) await fixture.remote.run(['update-ref', '-d', `refs/mdbisync/${store}`]);
    const plan = world.linear.documents.find((d) => d.title === 'plan' && d.projectId === 'project-api') as FakeDocument;
    const original = plan.content as string;
    plan.content = `# Plan\n\nChanged in Linear. ${CANARY}`;
    assert.equal((await run(world)).result.exitCode, 0);
    assert.equal(world.github.pullRequests[0]?.state, 'open');
    const branch = (await refs())['refs/heads/mdbisync/linear'];

    plan.content = original;
    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.linearToGit?.closedPullRequest, 1);
    assert.equal(world.github.pullRequests[0]?.state, 'closed');
    assert.equal((await refs())['refs/heads/mdbisync/linear'], branch, 'the sync branch moved');
    assert.match(summary, /Pull request #1 of an earlier run had nothing left to carry and is closed/);
    const sync = await run(world, {}, 'sync');
    assert.equal(sync.result.exitCode, 0, sync.result.stderr);
  });

  it('records its own marker even when an earlier record from the other direction has the same tree', async () => {
    const world = fakeWorld();
    // Linear stores the text in a spelling of its own that `fix` keeps, so the record differs from the tracked branch.
    world.linear.store = (content) => content.replace('kx-', '&#107;x-');
    world.github.pullRequests = [];
    const gitToLinear = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(gitToLinear.result.exitCode, 0, gitToLinear.result.stderr);
    const { result } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), REVERSE_RECORD_MESSAGE);
    assert.equal(world.github.pullRequests.length, 1);
    assert.equal((await run(world, {}, 'sync')).report.code, 'initial-pull-request-pending');
  });

  for (const deleteBranch of [false, true]) {
    it(`refuses an abandoned initial pull request with the sync branch ${deleteBranch ? 'deleted' : 'kept'}, then allows a new initial sync`, async () => {
      const world = fakeWorld();
      world.linear.documents = linearDocuments();
      let mergeCalls = 0;
      world.github.merge = async (pr, head) => {
        mergeCalls += 1;
        const base = await fixture.remote.text(['rev-parse', `refs/heads/${pr.base}`]);
        const commit = await fixture.remote.text(['commit-tree', `${head}^{tree}`, '-p', base, '-p', head, '-m', 'Merge pull request'], {
          env: { GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'bot@example.com' },
        });
        await fixture.remote.run(['update-ref', `refs/heads/${pr.base}`, commit, base]);
        return { sha: commit };
      };
      assert.equal((await run(world)).result.exitCode, 0);
      const initial = world.github.pullRequests[0];
      assert.ok(initial);
      initial.state = 'closed';
      if (deleteBranch) await fixture.remote.run(['update-ref', '-d', 'refs/heads/mdbisync/linear']);
      const before = await refs();
      const writes = world.writes.length;
      const requests = structuredClone(world.github.pullRequests);

      const refused = await run(world, {}, 'sync');
      assert.equal(refused.result.exitCode, NO_STATE_EXIT_CODE, refused.result.stderr);
      assert.equal(refused.report.code, 'initial-pull-request-pending');
      assert.match(refused.summary, /Closing the pull request or deleting its branch does not cancel/);
      assert.deepEqual(await refs(), before, 'a remote ref moved');
      assert.equal(world.writes.length, writes, 'the run wrote to an API');
      assert.deepEqual(world.github.pullRequests, requests);
      assert.equal(mergeCalls, 0);
      assert.ok((await files('refs/heads/main')).includes('eng/backend/notes.md'));

      // Replace the abandoned record with a fresh initial snapshot.
      const plan = world.linear.documents.find((document) => document.id === 'doc-plan');
      assert.ok(plan);
      plan.content = `# Plan\n\nRevised steps. ${CANARY}`;
      const restarted = await run(world);
      assert.equal(restarted.result.exitCode, 0, restarted.result.stderr);
      assert.notEqual(restarted.report.linearToGit?.record?.commit, before['refs/mdbisync/linear']);
      assert.equal(world.github.pullRequests.length, 2);
      assert.equal(world.github.pullRequests[1]?.state, 'open');
      assert.equal((await run(world, {}, 'sync')).report.code, 'initial-pull-request-pending');
      assert.equal(mergeCalls, 0);
      await merge(world);
      const synced = await run(world, {}, 'sync');
      assert.equal(synced.result.exitCode, 0, synced.result.stderr);
      assert.equal(mergeCalls, 0);
    });
  }

  /** A commit anyone who may push can add, with `subject` and the tree of `tree` (by default `parents[0]`). */
  const forge = (parents: string[], subject: string, tree = parents[0]) => fixture.remote.text(['commit-tree', `${tree}^{tree}`, ...parents.flatMap((parent) => ['-p', parent]), '-m', subject], {
    env: { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com' },
  });

  for (const forged of ['state ref', 'state ref and sync branch', 'sync merge on both'] as const) {
    it(`a commit appended after the unmerged initial record (${forged}) does not let the sync merge it`, async () => {
      const world = fakeWorld();
      world.linear.documents = linearDocuments();
      let mergeCalls = 0;
      world.github.merge = async () => {
        mergeCalls += 1;
        return { status: 500 };
      };
      assert.equal((await run(world)).result.exitCode, 0);
      const record = await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear']);
      const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
      const appended = forged === 'sync merge on both'
        ? await forge([record, main], SYNC_BRANCH_MERGE_MESSAGE)
        : await forge([record], 'Sync: Linear changes');
      await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', appended]);
      if (forged !== 'state ref') await fixture.remote.run(['update-ref', 'refs/heads/mdbisync/linear', appended]);
      const before = await refs();
      const writes = world.writes.length;

      const refused = await run(world, {}, 'sync');
      assert.equal(refused.result.exitCode, NO_STATE_EXIT_CODE, refused.result.stderr);
      // The preflight refuses, before the run captures or writes anything: the sync did not sign the appended commit,
      // so the history it would read a pending record from is not its own.
      assert.equal(refused.report.code, 'initial-sync-required');
      assert.match(refused.summary, /is at a commit the sync did not sign/);
      assert.deepEqual(await refs(), before, 'a remote ref moved');
      assert.equal(world.writes.length, writes, 'the run wrote to an API');
      assert.equal(mergeCalls, 0);
      assert.ok((await files('refs/heads/main')).includes('eng/backend/notes.md'));
    });
  }

  it('an initial sync to Linear still waits for a branch that carries the record after a commit is appended to the state ref', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const record = await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear']);
    await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', await forge([record], 'Sync: Linear changes')]);
    const before = await refs();
    const writes = world.writes.length;
    const { result, report } = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(result.exitCode, NO_STATE_EXIT_CODE, result.stderr);
    assert.equal(report.code, 'initial-pull-request-pending');
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);
  });

  it('an initial sync to Linear waits for a branch that carries an older unmerged record than the state ref\'s newest', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const record = await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear']);
    const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    // A newer record that changes its parent, which the sync branch does not carry, joined with the older one.
    const newer = await forge([main], REVERSE_RECORD_MESSAGE, record);
    await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', await forge([newer, record], 'Sync: Linear changes')]);
    const before = await refs();
    const writes = world.writes.length;
    const { result, report } = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(result.exitCode, NO_STATE_EXIT_CODE, result.stderr);
    assert.equal(report.code, 'initial-pull-request-pending');
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);
  });

  it('refuses sync after the initial branch moves elsewhere, but lets a new initial sync to Linear replace the abandoned record', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const initial = world.github.pullRequests[0];
    assert.ok(initial);
    initial.state = 'closed';
    const tracked = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
    await fixture.remote.run(['update-ref', 'refs/heads/mdbisync/linear', tracked]);
    const before = await refs();
    const writes = world.writes.length;
    const refused = await run(world, {}, 'sync');
    assert.equal(refused.result.exitCode, NO_STATE_EXIT_CODE, refused.result.stderr);
    assert.equal(refused.report.code, 'initial-pull-request-pending');
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);

    await fixture.remote.run(['update-ref', '-d', 'refs/heads/mdbisync/linear']);
    const restarted = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(restarted.result.exitCode, 0, restarted.result.stderr);
    assert.notEqual((await refs())['refs/mdbisync/linear'], before['refs/mdbisync/linear']);
    assert.equal(initial.merged, false);
    const synced = await run(world, {}, 'sync');
    assert.equal(synced.result.exitCode, 0, synced.result.stderr);
    assert.notEqual(synced.report.code, 'initial-pull-request-pending');
  });

  it('opens no pull request when the tracked branch already equals Linear, and the sync then runs after other commits', async () => {
    const world = fakeWorld();
    assert.equal((await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' })).result.exitCode, 0);
    for (const store of ['linear', 'ids', 'uploads']) await fixture.remote.run(['update-ref', '-d', `refs/mdbisync/${store}`]);
    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.linearToGit?.record?.changesTracked, false);
    assert.equal(report.linearToGit?.pullRequest, null);
    assert.deepEqual(world.github.pullRequests.filter((pr) => pr.head !== 'mdbisync/format-problems'), []);
    assert.equal((await refs())['refs/heads/mdbisync/linear'], undefined);
    assert.match(summary, /no pull request is needed/);

    await fixture.seed({ 'src/app.txt': 'unrelated work\n' });
    const sync = await run(world, {}, 'sync');
    assert.equal(sync.result.exitCode, 0, sync.result.stderr);
    assert.notEqual(sync.report.code, 'initial-pull-request-pending');
  });

  it('does not overwrite commits a person pushed to the open pull request', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const head = await fixture.remote.text(['rev-parse', 'refs/heads/mdbisync/linear']);
    const fix = await fixture.remote.text(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'Fix a typo'], {
      env: { GIT_AUTHOR_NAME: 'A person', GIT_AUTHOR_EMAIL: 'person@example.com', GIT_COMMITTER_NAME: 'A person', GIT_COMMITTER_EMAIL: 'person@example.com' },
    });
    await fixture.remote.run(['update-ref', 'refs/heads/mdbisync/linear', fix]);
    world.linear.documents.push(doc('doc-later', 'later', { projectId: 'project-api' }, `# Later\n\n${CANARY}`));
    const before = await refs();

    const { result, report, summary } = await run(world);
    assert.equal(result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(report.code, 'sync-branch-changed');
    assert.match(summary, /holds commits this sync did not make/);
    assert.deepEqual(await refs(), before);
    // The pull request with the person's commit still waits for its merge.
    assert.equal((await run(world, {}, 'sync')).report.code, 'initial-pull-request-pending');
  });

  it('a rerun with the App slug takes a record made without it as its own and moves the pull request on', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    world.linear.documents = world.linear.documents.filter((d) => d.id !== 'doc-plan');
    const { result, report } = await run(world, { MDBISYNC_APP_SLUG: FAKE_APP_SLUG });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.notEqual(report.code, 'sync-branch-changed');
    assert.equal((await refs())['refs/heads/mdbisync/linear'], report.linearToGit?.record?.commit);
    assert.equal(await fixture.remote.text(['log', '-1', '--format=%ae', 'refs/heads/mdbisync/linear']), FAKE_APP_IDENTITY.email);
  });

  it('a rerun after Linear changed moves the pull request to the new record and rewrites its description', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    world.linear.documents = world.linear.documents.filter((d) => d.id !== 'doc-plan');
    const { result, report } = await run(world);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(world.github.pullRequests.length, 1);
    assert.equal(report.linearToGit?.pullRequest?.opened, false);
    assert.match(world.github.pullRequests[0]?.body ?? '', /eng\/notes\/plan\.md/);
    assert.equal((await refs())['refs/heads/mdbisync/linear'], report.linearToGit?.record?.commit);
    assert.ok(!(await files('refs/heads/mdbisync/linear')).includes('eng/notes/plan.md'));
  });

  it('an initial sync from git to Linear waits while that pull request is open', async () => {
    const world = fakeWorld();
    world.linear.documents = linearDocuments();
    assert.equal((await run(world)).result.exitCode, 0);
    const before = await refs();
    const writes = world.writes.length;
    const { result, report } = await run(world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(result.exitCode, NO_STATE_EXIT_CODE, result.stderr);
    assert.equal(report.code, 'initial-pull-request-pending');
    assert.deepEqual(await refs(), before);
    assert.equal(world.writes.length, writes);
    // Its dry run still shows what it would do.
    assert.equal((await run(world, { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: '' })).result.exitCode, 0);
  });
});

describe('planning an initial sync from Linear', () => {
  const suffix = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);
  const place = { kind: 'project', team: 'ENG', project: 'Field notes' } as const;
  const listed = (id: string, title: string, createdAt: string) => ({
    id,
    title,
    slugId: id,
    icon: null,
    color: null,
    content: '',
    documentContentId: null,
    projectId: 'project-api',
    teamId: null, parentId: null as string | null,
    trashed: false,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
  });
  const input = (documents: ReturnType<typeof listed>[], files: Record<string, string> = {}): ReversePlanInput => ({
    mapping: {
      annotations: [{ folder: 'notes', readme: 'notes/README.md', team: 'ENG', project: 'Field notes' }],
      zones: new Map([['notes', { team: 'ENG', project: 'Field notes', teamFolder: 'notes', projectFolder: 'notes' }]]) as never,
      problems: [],
      documents: Object.keys(files).map((path) => ({ path, oid: path, title: path.slice('notes/'.length, -3), place, nesting: { parent: null, title: path.slice('notes/'.length, -3) } })),
      nesting: new Map(),
      unsynced: [],
      leftOut: [],
      files: new Set(['notes/README.md', ...Object.keys(files)]),
    },
    texts: new Map(Object.entries(files)),
    places: [{ place, documents }],
    treePaths: new Set(['notes/README.md', ...Object.keys(files)]),
  });

  it('keeps the name beside a page\'s folder for that page: an older document of the same title takes another', () => {
    const leaf = listed('leaf', 'guides', '2026-01-01T00:00:00Z');
    const parent = listed('guides', 'guides', '2026-01-02T00:00:00Z');
    const child = { ...listed('setup', 'Setup', '2026-01-03T00:00:00Z'), parentId: 'guides' };
    const plan = planLinearToGit(input([leaf, parent, child]));
    const paths = new Map(plan.create.map((entry) => [entry.documentId, entry.path]));
    assert.equal(paths.get('guides'), 'notes/guides/README.md');
    assert.equal(paths.get('setup'), 'notes/guides/Setup.md');
    assert.equal(paths.get('leaf'), `notes/guides~${suffix('leaf')}.md`);
  });

  it('puts each page in its own parent\'s folder when two parents share a title', () => {
    const first = listed('first', 'guides', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guides', '2026-01-02T00:00:00Z');
    const setup = { ...listed('setup', 'Setup', '2026-01-03T00:00:00Z'), parentId: 'first' };
    const other = { ...listed('other', 'Other', '2026-01-04T00:00:00Z'), parentId: 'second' };
    const plan = planLinearToGit(input([first, second, setup, other]));
    const paths = new Map(plan.create.map((entry) => [entry.documentId, entry.path]));
    const folder = `notes/guides~${suffix('second')}`;
    assert.equal(paths.get('first'), 'notes/guides/README.md');
    assert.equal(paths.get('setup'), 'notes/guides/Setup.md');
    assert.equal(paths.get('second'), `${folder}/README.md`);
    assert.equal(paths.get('other'), `${folder}/Other.md`);
  });

  /** The input of a zone whose git files nest, as the mapping reads them. */
  const nested = (documents: ReturnType<typeof listed>[], files: Record<string, string>, extra: string[] = []): ReversePlanInput => {
    const base = input(documents, files);
    const zone = nestZone(Object.keys(files).map((path) => path.slice('notes/'.length)));
    const mapped = [...zone.documents].map(([relative, nesting]) => ({ path: `notes/${relative}`, oid: relative, title: nesting.title, place, nesting }));
    return { ...base, mapping: { ...base.mapping, documents: mapped, nesting: new Map([['notes', zone]]) }, treePaths: new Set([...base.treePaths, ...extra]) };
  };

  it('overwrites a page\'s file only in its own parent\'s folder when two parents share a title', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    // The child of the newer parent is the older child: it is the first a title match would take.
    const secondChild = { ...listed('second-child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const firstChild = { ...listed('first-child', 'child', '2026-01-04T00:00:00Z'), parentId: 'first' };
    const plan = planLinearToGit(nested([first, second, secondChild, firstChild], { 'notes/guide/child.md': '# child\n' }));
    const paths = new Map([...plan.overwrite, ...plan.create].map((entry) => [entry.documentId, entry.path]));
    const folder = `notes/guide~${suffix('second')}`;
    // A listing holds no text: the parent that keeps git's folder is planned as its page.
    assert.deepEqual(plan.pages, [{ folder: 'notes/guide', documentId: 'first' }]);
    assert.equal(paths.get('second'), `${folder}/README.md`);
    assert.equal(paths.get('first-child'), 'notes/guide/child.md');
    assert.deepEqual(plan.overwrite.map((entry) => entry.documentId), ['first-child']);
    assert.deepEqual(plan.remove, []);
    assert.equal(paths.get('second-child'), `${folder}/child.md`);
  });

  it('removes a file a title match gave a page placed in another folder, when no page of its folder has its name', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const child = { ...listed('child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const plan = planLinearToGit(nested([first, second, child], { 'notes/guide/child.md': '# child\n' }));
    assert.deepEqual(plan.overwrite, []);
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]).sort(), [
      ['child', `notes/guide~${suffix('second')}/child.md`], ['second', `notes/guide~${suffix('second')}/README.md`],
    ]);
    assert.deepEqual(plan.remove, ['notes/guide/child.md']);
  });

  it('keeps a matched file at the repository root where its document is placed', () => {
    const files = { '100%.md': '# Full\n' };
    const zone = nestZone(Object.keys(files));
    const plan = planLinearToGit({
      mapping: {
        annotations: [{ folder: '', readme: 'README.md', team: 'ENG', project: 'Field notes' }],
        zones: new Map([['', { team: 'ENG', project: 'Field notes', teamFolder: '', projectFolder: '' }]]) as never,
        problems: [],
        documents: [...zone.documents].map(([path, nesting]) => ({ path, oid: path, title: nesting.title, place, nesting })),
        nesting: new Map([['', zone]]),
        unsynced: [],
        leftOut: [],
        files: new Set(['README.md', ...Object.keys(files)]),
      },
      texts: new Map(Object.entries(files)),
      places: [{ place, documents: [listed('full', '100%', '2026-01-01T00:00:00Z')] }],
      treePaths: new Set(['README.md', ...Object.keys(files)]),
    });
    assert.deepEqual(plan.overwrite.map((entry) => [entry.documentId, entry.path]), [['full', '100%.md']]);
    assert.deepEqual([plan.create, plan.remove], [[], []]);
  });

  it('names again a page whose suffixed file a parent in another folder gave up', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const child = { ...listed('child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const other = { ...listed('other', 'child', '2026-01-04T00:00:00Z'), parentId: 'second' };
    const plan = planLinearToGit(nested([first, second, child, other], { [`notes/guide/child~${suffix('other')}.md`]: '# child\n', 'notes/guide/keep.md': '# keep\n' }));
    const folder = `notes/guide~${suffix('second')}`;
    const paths = new Map([...plan.overwrite, ...plan.create].map((entry) => [entry.documentId, entry.path]));
    assert.equal(paths.get('child'), `${folder}/child.md`);
    assert.equal(paths.get('other'), `${folder}/child~${suffix('other')}.md`);
  });

  it('keeps a file a title match gave up while the page placed there waits for a change', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const secondChild = { ...listed('second-child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const firstChild = { ...listed('first-child', 'child', '2026-01-04T00:00:00Z'), parentId: 'first' };
    const plan = planLinearToGit({ ...nested([first, second, secondChild, firstChild], { 'notes/guide/child.md': '# child\n' }), changed: new Map([['first', { ...first, updatedAt: '2026-01-09T00:00:00Z' }]]) as never });
    assert.deepEqual(plan.remove, []);
    assert.ok(plan.leftOut.some((entry) => entry.documentId === 'first-child'), JSON.stringify(plan.leftOut));
  });

  it('gives a released file to the page of its exact title, not an older one that differs in case', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const moved = { ...listed('moved', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const upper = { ...listed('upper', 'CHILD', '2026-01-04T00:00:00Z'), parentId: 'first' };
    const exact = { ...listed('exact', 'child', '2026-01-05T00:00:00Z'), parentId: 'first' };
    const plan = planLinearToGit(nested([first, second, moved, upper, exact], { 'notes/guide/child.md': '# child\n' }));
    assert.deepEqual(plan.overwrite.map((entry) => [entry.documentId, entry.path]), [['exact', 'notes/guide/child.md']]);
    assert.deepEqual(plan.remove, []);
  });

  it('places a matched folder page and its file under the parent its folder belongs to', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const secondChild = { ...listed('second-child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const firstChild = { ...listed('first-child', 'child', '2026-01-04T00:00:00Z'), parentId: 'first' };
    const secondGrand = { ...listed('second-grand', 'grand', '2026-01-05T00:00:00Z'), parentId: 'second-child' };
    const firstGrand = { ...listed('first-grand', 'grand', '2026-01-06T00:00:00Z'), parentId: 'first-child' };
    const plan = planLinearToGit(nested([first, second, secondChild, firstChild, secondGrand, firstGrand], { 'notes/guide/child/grand.md': '# grand\n' }));
    const paths = new Map([...plan.overwrite, ...plan.create].map((entry) => [entry.documentId, entry.path]));
    const folder = `notes/guide~${suffix('second')}`;
    assert.equal(paths.get('first-grand'), 'notes/guide/child/grand.md');
    assert.equal(paths.get('second-grand'), `${folder}/child/grand.md`);
    // A listing holds no texts: the folder page git's folder matched is planned as a page, the other with a README.
    assert.deepEqual(plan.pages.map((page) => [page.documentId, page.folder]).sort(), [['first', 'notes/guide'], ['second-child', `${folder}/child`]]);
    assert.equal(paths.get('first-child'), 'notes/guide/child/README.md');
    assert.deepEqual(plan.remove, []);
  });

  it('moves a matched folder page\'s README with its folder when its parent takes a suffixed folder', () => {
    const first = listed('first', 'guide', '2026-01-01T00:00:00Z');
    const second = listed('second', 'guide', '2026-01-02T00:00:00Z');
    const secondChild = { ...listed('second-child', 'child', '2026-01-03T00:00:00Z'), parentId: 'second' };
    const secondGrand = { ...listed('second-grand', 'grand', '2026-01-05T00:00:00Z'), parentId: 'second-child' };
    const documents = [first, second, secondChild, secondGrand];
    const read = new Map(documents.map((document) => [document.id, { ...document, content: document.id === 'second-child' ? 'Child text.\n' : `# ${document.title}\n` }]));
    const plan = planLinearToGit({ ...nested(documents, { 'notes/guide/child/grand.md': '# grand\n' }), read: read as never });
    const folder = `notes/guide~${suffix('second')}/child`;
    const readme = plan.create.find((entry) => entry.documentId === 'second-child');
    // The screen orders and holds back pages by this folder: it is the one the README is written in.
    assert.deepEqual([readme?.path, readme?.folder], [`${folder}/README.md`, folder]);
  });

  it('gives a parent whose folder name a file takes a suffixed folder, with its pages in it', () => {
    const parent = listed('guide', 'guide', '2026-01-01T00:00:00Z');
    const child = { ...listed('child', 'child', '2026-01-02T00:00:00Z'), parentId: 'guide' };
    const plan = planLinearToGit(nested([parent, child], {}, ['notes/guide']));
    const folder = `notes/guide~${suffix('guide')}`;
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]).sort(), [['child', `${folder}/child.md`], ['guide', `${folder}/README.md`]]);
  });

  it('reads a folder page\'s empty body as an empty text, as capture does', () => {
    const parent = listed('guides', 'guides', '2026-01-01T00:00:00Z');
    const child = { ...listed('setup', 'Setup', '2026-01-02T00:00:00Z'), parentId: 'guides' };
    const plan = planLinearToGit({
      ...nested([parent, child], { 'notes/guides/Setup.md': '# Setup\n' }),
      read: new Map([['guides', { ...parent, content: null }], ['setup', { ...child, content: '# Setup\n' }]]) as never,
    });
    assert.deepEqual(plan.pages, []);
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]), [['guides', 'notes/guides/README.md']]);
  });

  it('gives a page titled README under a parent another name: the folder\'s README is the parent\'s text', () => {
    const parent = listed('guides', 'guides', '2026-01-01T00:00:00Z');
    const readme = { ...listed('readme', 'README', '2026-01-02T00:00:00Z'), parentId: 'guides' };
    const setup = { ...listed('setup', 'Setup', '2026-01-03T00:00:00Z'), parentId: 'guides' };
    const plan = planLinearToGit(input([parent, readme, setup]));
    const paths = new Map(plan.create.map((entry) => [entry.documentId, entry.path]));
    assert.equal(paths.get('guides'), 'notes/guides/README.md');
    assert.equal(paths.get('setup'), 'notes/guides/Setup.md');
    assert.equal(paths.get('readme'), `notes/guides/README~${suffix('readme')}.md`);
  });

  it('names the pages of a parent that takes a file git holds inside that parent\'s folder, keeping its README name', () => {
    const parent = listed('guides', 'guides', '2026-01-01T00:00:00Z');
    const readme = { ...listed('readme', 'README', '2026-01-02T00:00:00Z'), parentId: 'guides' };
    const setup = { ...listed('setup', 'Setup', '2026-01-03T00:00:00Z'), parentId: 'guides' };
    const plan = planLinearToGit(input([parent, readme, setup], { 'notes/guides.md': '# guides\n\nOur guides.\n' }));
    assert.deepEqual(plan.overwrite.map((entry) => [entry.documentId, entry.path]), [['guides', 'notes/guides.md']]);
    const paths = new Map(plan.create.map((entry) => [entry.documentId, entry.path]));
    assert.equal(paths.get('setup'), 'notes/guides/Setup.md');
    assert.equal(paths.get('readme'), `notes/guides/README~${suffix('readme')}.md`);
  });

  it('names a page\'s folder as capture does: a slash and `assets` in its title are encoded into one folder name', () => {
    const slash = listed('q', 'Q1/Q2', '2026-01-01T00:00:00Z');
    const assets = listed('a', 'assets', '2026-01-02T00:00:00Z');
    const pages = [{ ...listed('p', 'p', '2026-01-03T00:00:00Z'), parentId: 'q' }, { ...listed('r', 'r', '2026-01-04T00:00:00Z'), parentId: 'a' }];
    const plan = planLinearToGit(input([slash, assets, ...pages]));
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]).sort(), [
      ['a', 'notes/%61ssets/README.md'], ['p', 'notes/Q1%2FQ2/p.md'], ['q', 'notes/Q1%2FQ2/README.md'], ['r', 'notes/%61ssets/r.md'],
    ]);
  });

  it('imports a page with pages under it, as well as its pages', () => {
    const child = { ...listed('setup', 'Setup', '2026-01-02T00:00:00Z'), parentId: 'guides' };
    const plan = planLinearToGit(input([listed('guides', 'guides', '2026-01-01T00:00:00Z'), child]));
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]).sort(), [['guides', 'notes/guides/README.md'], ['setup', 'notes/guides/Setup.md']]);
  });

  it('gives a title shared by two documents to the older one, and the newer a name with its id suffix', () => {
    const plan = planLinearToGit(input([listed('new', 'faq', '2026-01-02T00:00:00Z'), listed('old', 'faq', '2026-01-01T00:00:00Z')]));
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path, entry.title]), [
      ['old', 'notes/faq.md', 'faq'],
      ['new', `notes/faq~${suffix('new')}.md`, 'faq'],
    ]);
    assert.deepEqual(plan.leftOut, []);
  });

  it('does not create a file that differs from an existing one only in case', () => {
    const plan = planLinearToGit(input([listed('plan', 'plan', '2026-01-01T00:00:00Z'), listed('Plan', 'Plan', '2026-01-02T00:00:00Z')], { 'notes/plan.md': '# Plan\n' }));
    assert.deepEqual(plan.overwrite.map((entry) => entry.documentId), ['plan']);
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]), [['Plan', `notes/Plan~${suffix('Plan')}.md`]]);
    assert.deepEqual(plan.leftOut, []);
  });

  it('gives a name that differs only in case to the older document', () => {
    const plan = planLinearToGit(input([listed('newer', 'Plan', '2026-01-02T00:00:00Z'), listed('older', 'plan', '2026-01-01T00:00:00Z')]));
    assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]).sort(), [
      ['newer', `notes/Plan~${suffix('newer')}.md`],
      ['older', 'notes/plan.md'],
    ]);
  });

  it('gives an encoded name to the title it encodes, not to a title that reads as that name', () => {
    const files = { 'notes/Q3%3A goals.md': '# Goals\n', 'notes/Q3%253A goals.md': '# Literal\n' };
    const plan = planLinearToGit(input([listed('literal', 'Q3%3A goals', '2026-01-01T00:00:00Z'), listed('colon', 'Q3: goals', '2026-01-02T00:00:00Z')], files));
    assert.deepEqual(plan.overwrite.map((entry) => [entry.documentId, entry.path]).sort(), [
      ['colon', 'notes/Q3%3A goals.md'],
      ['literal', 'notes/Q3%253A goals.md'],
    ]);
    assert.deepEqual([plan.create, plan.remove], [[], []]);
  });

  describe('a document that changed during the run', () => {
    const changedOut = (plan: ReversePlan) => plan.leftOut.filter((entry) => entry.rules.includes('changed-during-run')).map((entry) => [entry.documentId, entry.path]).sort();
    const gone = (...ids: string[]) => new Map(ids.map((id) => [id, null]));

    it('is not imported, and the file its title names stays as it is', () => {
      const plan = planLinearToGit({ ...input([listed('plan', 'plan', '2026-01-01T00:00:00Z'), listed('faq', 'faq', '2026-01-02T00:00:00Z')], { 'notes/plan.md': '# Plan\n' }), changed: gone('plan', 'faq') });
      // `faq` has no file: its name is made from its id, here the same as its title.
      assert.deepEqual(changedOut(plan), [['faq', 'notes/faq.md'], ['plan', 'notes/plan.md']]);
      assert.deepEqual([plan.overwrite, plan.create, plan.remove], [[], [], []]);
    });

    it('keeps the file the naming rule gives it, by its plain encoded name or after another title took it', () => {
      const alone = planLinearToGit({ ...input([listed('colon', 'Q3: goals', '2026-01-01T00:00:00Z')], { 'notes/Q3%3A goals.md': '# Goals\n' }), changed: gone('colon') });
      assert.deepEqual(changedOut(alone), [['colon', 'notes/Q3%3A goals.md']]);
      assert.deepEqual([alone.overwrite, alone.create, alone.remove], [[], [], []]);

      const files = { 'notes/Q3%3A goals.md': '# Goals\n', 'notes/Q3%253A goals.md': '# Literal\n' };
      const plan = planLinearToGit({ ...input([listed('literal', 'Q3%3A goals', '2026-01-01T00:00:00Z'), listed('colon', 'Q3: goals', '2026-01-02T00:00:00Z')], files), changed: gone('colon') });
      assert.deepEqual(plan.overwrite.map((entry) => [entry.documentId, entry.path]), [['literal', 'notes/Q3%253A goals.md']]);
      assert.deepEqual(changedOut(plan), [['colon', 'notes/Q3%3A goals.md']]);
      assert.deepEqual([plan.create, plan.remove], [[], []]);
    });

    it('holds back the new pages under a page that changed, also one below the top level: their folder is not settled', () => {
      const top = listed('docs', 'docs', '2026-01-01T00:00:00Z');
      const page = { ...listed('guides', 'guides', '2026-01-02T00:00:00Z'), parentId: 'docs' };
      const child = { ...listed('setup', 'Setup', '2026-01-03T00:00:00Z'), parentId: 'guides' };
      const plan = planLinearToGit({ ...input([top, page, child]), changed: gone('guides') });
      assert.deepEqual(plan.create.map((entry) => [entry.documentId, entry.path]), [['docs', 'notes/docs/README.md']]);
      assert.deepEqual(changedOut(plan).map(([id]) => id), ['guides', 'setup']);
    });

    it('is reported without a file under a name made from its id, since no hook has seen its title', () => {
      const plan = planLinearToGit({ ...input([listed('colon', 'Q3: goals', '2026-01-01T00:00:00Z')]), changed: gone('colon') });
      assert.deepEqual(changedOut(plan), [['colon', 'notes/colon.md']]);
    });

    it('adds its rule to a file left out by another rule', () => {
      const base = input([listed('plan', 'plan', '2026-01-01T00:00:00Z')]);
      const mapping = { ...base.mapping, unsynced: [{ path: 'notes/plan.md', reason: 'stored-in-lfs', place, title: 'plan' }] } as never;
      const plan = planInitialSync({ ...base, mapping, changed: gone('plan') });
      assert.deepEqual(plan.leftOut.map((entry) => [entry.path, entry.rules, entry.documentId]), [['notes/plan.md', ['changed-during-run', 'stored-in-lfs'], 'plan']]);
    });

    it('keeps its title from every other document: an older changed one keeps its file, a newer one is neither imported nor trashed', () => {
      const encoded = planLinearToGit({ ...input([listed('older', 'Q3: goals', '2026-01-01T00:00:00Z'), listed('newer', 'Q3: goals', '2026-01-02T00:00:00Z')], { 'notes/Q3%3A goals.md': '# Goals\n' }), changed: gone('older') });
      assert.deepEqual(changedOut(encoded), [['older', 'notes/Q3%3A goals.md']]);
      assert.deepEqual([encoded.overwrite, encoded.create, encoded.remove], [[], [], []]);

      // The newer one's own file, named with its id, stays too.
      const both = { 'notes/Q3%3A goals.md': '# Goals\n', [`notes/Q3%3A goals~${suffix('newer')}.md`]: '# Newer\n' };
      const kept = planLinearToGit({ ...input([listed('older', 'Q3: goals', '2026-01-01T00:00:00Z'), listed('newer', 'Q3: goals', '2026-01-02T00:00:00Z')], both), changed: gone('older') });
      assert.deepEqual(changedOut(kept), [['newer', `notes/Q3%3A goals~${suffix('newer')}.md`], ['older', 'notes/Q3%3A goals.md']]);
      assert.deepEqual([kept.overwrite, kept.create, kept.remove], [[], [], []]);

      const input2 = { ...input([listed('older', 'plan', '2026-01-01T00:00:00Z'), listed('newer', 'plan', '2026-01-02T00:00:00Z')], { 'notes/plan.md': '# Plan\n' }), changed: gone('older') };
      const forward = planInitialSync(input2);
      assert.deepEqual([forward.overwrite, forward.create, forward.trash], [[], [], []]);
      assert.deepEqual(forward.leftOut.map((entry) => [entry.path, entry.rules, entry.documentId]), [['notes/plan.md', ['changed-during-run'], 'older']]);
      const plan = planLinearToGit(input2);
      assert.deepEqual([plan.overwrite, plan.create, plan.remove], [[], [], []]);
    });

    it('renamed or moved, also keeps the file its current title names', () => {
      const renamed = { ...listed('plan', 'other', '2026-01-01T00:00:00Z'), updatedAt: '2026-01-03T00:00:00Z' };
      const files = { 'notes/plan.md': '# Plan\n', 'notes/other.md': '# Other\n' };
      const forward = planInitialSync({ ...input([listed('plan', 'plan', '2026-01-01T00:00:00Z')], files), changed: new Map([['plan', renamed]]) });
      assert.deepEqual([forward.overwrite, forward.create, forward.trash], [[], [], []]);
      assert.deepEqual(forward.leftOut.map((entry) => [entry.path, entry.rules]), [['notes/other.md', ['changed-during-run']], ['notes/plan.md', ['changed-during-run']]]);
    });
  });

  it('removes a file without a document but keeps the folder annotation', () => {
    const plan = planLinearToGit(input([], { 'notes/README.md': '---\nlinear-team: ENG\nlinear-project: Field notes\n---\n', 'notes/old.md': '# Old\n' }));
    assert.deepEqual(plan.remove, ['notes/old.md']);
    assert.deepEqual(plan.kept, [{ path: 'notes/README.md', reason: 'annotation' }]);
  });

  it('names files for titles a path cannot hold by the rule the capture uses, and keeps the titles', () => {
    const titles = ['Q3: plans?', 'a*b', ' lead', 'guides/setup', '/root', 'a/../b', 'end.', '50%', 'CON', 'pipe|and\\slash', '--config=x', 'a/-b'];
    const plan = planLinearToGit(input(titles.map((title, index) => listed(`doc-${index}`, title, `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`))));
    const byId = new Map(plan.create.map((entry) => [entry.documentId, entry]));
    assert.deepEqual(
      titles.map((title, index) => [title, byId.get(`doc-${index}`)?.path]),
      [
        ['Q3: plans?', 'notes/Q3%3A plans%3F.md'],
        ['a*b', 'notes/a%2Ab.md'],
        [' lead', 'notes/ lead.md'],
        ['guides/setup', 'notes/guides%2Fsetup.md'],
        ['/root', 'notes/%2Froot.md'],
        ['a/../b', 'notes/a%2F..%2Fb.md'],
        ['end.', 'notes/end%2E.md'],
        ['50%', 'notes/50%25.md'],
        ['CON', 'notes/%43ON.md'],
        ['pipe|and\\slash', 'notes/pipe%7Cand%5Cslash.md'],
        ['--config=x', 'notes/--config=x.md'],
        ['a/-b', 'notes/a%2F-b.md'],
      ],
    );
    // The title stays the document's; the file's own title is its encoded path.
    assert.equal(byId.get('doc-0')?.title, 'Q3: plans?');
    assert.equal(byId.get('doc-0')?.fileTitle, 'Q3%3A plans%3F');
    assert.deepEqual(plan.leftOut, []);
  });
});

describe('the security gate of an initial sync from Linear', () => {
  for (const { refusal, expected } of [
    { refusal: 'the root title', expected: ['doc-agenda', 'doc-notes', 'doc-weekly'] },
    { refusal: 'the child title', expected: ['doc-agenda', 'doc-weekly'] },
    { refusal: 'the parent README path', expected: ['doc-agenda', 'doc-notes', 'doc-weekly'] },
  ]) {
    it(`keeps descendants out when a title check refuses ${refusal}`, async () => {
      const fixture = await createFixture();
      try {
        await fixture.seed({
          'README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n',
        });
        const config = resolveStateConfig({});
        const git = await fixture.clone('gate');
        const fetched = await fetchState(git, config);
        const mapping = await loadMapping(git, fetched.tracked);
        const world = fakeWorld();
        const place = { teamId: 'team-eng' };
        world.linear.documents = [
          doc('doc-readme', 'README', place, '# Engineering\n'),
          doc('doc-notes', '-notes', place, '# Notes\n\nMeeting notes.\n'),
          { ...doc('doc-weekly', '0', place, '# Weekly\n\nTeam notes.\n'), parentDocumentId: 'doc-notes' },
          { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-weekly' },
        ];
        const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
        const { targets } = await resolveTargets(linear, mapping.zones.values());
        assert.ok(targets);
        const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
        const security: SecurityGate = {
          configured: true,
          async check(files) {
            const refused = refusal === 'the parent README path' ? files.has('%2Dnotes/README.md')
              : [...files.values()].some((value) => contentBytes(value).toString().split('\n').includes(refusal === 'the root title' ? '-notes' : '0'));
            return refused ? [{ hook: 'title-check', line: 1 }] : [];
          },
        };

        const plan = await planLinearToGitFromRepository(context, security);
        assert.deepEqual(plan.leftOut.filter(({ rules }) => rules.includes('security-hook')).map(({ documentId }) => documentId).sort(), expected);
        const { result } = await confirmLinearToGit(context, {
          config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) },
          security, stopAfterDocuments: undefined,
        });
        assert.equal(result.complete, true, result.code);
        assert.deepEqual(result.leftOutAtRecord.filter(({ rule }) => rule === 'security-hook').map(({ path }) => path).sort(), expected.map((id) => `${id}.md`));
        assert.deepEqual(result.created, refusal === 'the child title' ? ['%2Dnotes/README.md'] : []);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it('plans tracked heading-only folders without constructing the security gate or checking their titles', async (t) => {
    const fixture = await createFixture();
    try {
      await fixture.seed({
        '.pre-commit-config.yaml': PRE_COMMIT + `  - repo: local
    hooks:
      - id: title-check
        alias: security
        name: Title check
        entry: 'true'
        language: system
`,
        'README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n',
        '%2Dnotes/agenda.md': '# Agenda\n',
      });
      const config = resolveStateConfig({});
      const git = await fixture.clone('gate');
      const fetched = await fetchState(git, config);
      const mapping = await loadMapping(git, fetched.tracked);
      const world = fakeWorld();
      const place = { teamId: 'team-eng' };
      world.linear.documents = [
        doc('doc-readme', 'README', place, '# Engineering\n'),
        doc('doc-notes', '-notes', place, '# -notes\n'),
        { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-notes' },
      ];
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
      const { targets } = await resolveTargets(linear, mapping.zones.values());
      assert.ok(targets);
      const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
      let closed = false;
      const security: SecurityGate = {
        configured: true,
        async check() { assert.fail('checked a folder already in Git'); },
        async close() { closed = true; },
      };
      const plan = await planLinearToGitFromRepository(context, security);
      assert.deepEqual(plan.create, []);
      assert.deepEqual(plan.pages, [{ folder: '%2Dnotes', documentId: 'doc-notes' }]);
      assert.equal(closed, true);
      const readBlob = git.readBlob.bind(git);
      t.mock.method(git, 'readBlob', (...args: Parameters<Git['readBlob']>) => {
        assert.ok(!args[0].endsWith(':.pre-commit-config.yaml'), 'constructed the security gate');
        return readBlob(...args);
      });
      assert.deepEqual(await planLinearToGitFromRepository(context), plan);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const [body, headingOnly] of [['# notes\n', true], ['# Notes\n\nWorking notes.\n', false]] as const) {
    it(`skips checking a provisional README for a tracked folder and checks it if written (${headingOnly ? 'heading only' : 'authored text'})`, async () => {
      const fixture = await createFixture();
      try {
        await fixture.seed({
          'README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n',
          'notes/reference.txt': 'Reference material.',
        });
        const config = resolveStateConfig({});
        const clone = await fixture.clone('gate');
        const git = new Git(clone.dir, { PATH: process.env.PATH });
        const fetched = await fetchState(git, config);
        const mapping = await loadMapping(git, fetched.tracked);
        const world = fakeWorld();
        const place = { teamId: 'team-eng' };
        world.linear.documents = [
          doc('doc-readme', 'README', place, '# Engineering\n'),
          doc('doc-notes', 'notes', place, body),
          { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-notes' },
        ];
        const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
        const { targets } = await resolveTargets(linear, mapping.zones.values());
        assert.ok(targets);
        const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
        const security: SecurityGate = {
          configured: true,
          async check(files) { return files.has('notes/README.md') ? [{ hook: 'title-check', line: 1 }] : []; },
        };
        const dry = await planLinearToGitFromRepository(context, security);
        assert.deepEqual(dry.leftOut, []);
        const { result } = await confirmLinearToGit(context, {
          config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) },
          security, stopAfterDocuments: undefined,
        });
        assert.equal(result.complete, true, result.code);
        assert.deepEqual(result.created, headingOnly ? ['notes/agenda.md'] : []);
        assert.deepEqual(result.leftOutAtRecord.map(({ path }) => path).sort(), headingOnly ? [] : ['doc-agenda.md', 'doc-notes.md']);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it('holds children when a folder page is screened at a fallback path', async () => {
    const fixture = await createFixture();
    try {
      await fixture.seed({
        'README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n',
        'notes/README.md/reference.txt': 'Reference material.',
      });
      const config = resolveStateConfig({});
      const clone = await fixture.clone('gate');
      const git = new Git(clone.dir, { PATH: process.env.PATH });
      const fetched = await fetchState(git, config);
      const mapping = await loadMapping(git, fetched.tracked);
      const world = fakeWorld();
      const place = { teamId: 'team-eng' };
      world.linear.documents = [
        doc('doc-readme', 'README', place, '# Engineering\n'),
        doc('doc-notes', 'notes', place, '# Notes\n\nWorking notes.\n'),
        { ...doc('doc-agenda', 'agenda', place, '# Agenda\n'), parentDocumentId: 'doc-notes' },
      ];
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
      const { targets } = await resolveTargets(linear, mapping.zones.values());
      assert.ok(targets);
      const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
      const checked: string[] = [];
      const security: SecurityGate = {
        configured: true,
        async check(files) {
          checked.push(...files.keys());
          return files.has('notes.md') ? [{ hook: 'title-check', line: 1 }] : [];
        },
      };
      const { result } = await confirmLinearToGit(context, {
        config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) },
        security, stopAfterDocuments: undefined,
      });
      assert.equal(result.complete, true, result.code);
      assert.equal(checked[0], 'notes.md');
      assert.ok(!checked.includes('notes/agenda.md'));
      assert.deepEqual(result.created, []);
      assert.deepEqual(result.leftOutAtRecord.map(({ path }) => path).sort(), ['doc-agenda.md', 'doc-notes.md']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('records no folder name the hooks refuse for a page with only its heading, nor the pages below it', async () => {
    const fixture = await createFixture();
    try {
      await fixture.seed(TREE);
      const config = resolveStateConfig({});
      const git = await fixture.clone('gate');
      const fetched = await fetchState(git, config);
      const mapping = await loadMapping(git, fetched.tracked);
      const world = fakeWorld();
      const SECRET = ['blocked', 'value', '731'].join('-');
      world.linear.documents = [
        ...linearDocuments(),
        doc('doc-secret-parent', SECRET, { projectId: 'project-api' }, `# ${SECRET}\n`),
        { ...doc('doc-secret-kid', 'kid', { projectId: 'project-api' }, `# Kid\n\n${CANARY}\n`), parentDocumentId: 'doc-secret-parent' },
      ];
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
      const { targets } = await resolveTargets(linear, mapping.zones.values());
      assert.ok(targets);
      // The hooks refuse the name wherever they see it: in a path or in a text.
      const security: SecurityGate = {
        configured: true,
        async check(files) {
          return [...files].some(([path, content]) => path.includes(SECRET) || contentBytes(content).toString().includes(SECRET)) ? [{ hook: 'secret-check', line: 1 }] : [];
        },
      };
      const { result } = await confirmLinearToGit(
        { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') },
        { config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) }, security, stopAfterDocuments: undefined },
      );
      assert.equal(result.complete, true, result.code);
      assert.ok(result.leftOutAtRecord.some((entry) => entry.rule === 'security-hook'));
      assert.ok(result.leftOutAtRecord.every((entry) => !entry.path.includes(SECRET)));
      const folders = await fixture.remote.text(['show', 'refs/mdbisync/ids:folders.json']).catch(() => '{}');
      assert.ok(!folders.includes(SECRET), `folders.json: ${folders}`);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps Linear's text and the files it embeds out of the record when a hook finds a secret", async () => {
    const fixture = await createFixture();
    try {
      await fixture.seed(TREE);
      const config = resolveStateConfig({});
      const git = await fixture.clone('gate');
      const fetched = await fetchState(git, config);
      const mapping = await loadMapping(git, fetched.tracked);
      const world = fakeWorld();
      const SECRET = ['blocked', 'value', '731'].join('-');
      const leak = `${UPLOADS_HOST}/0/env.pdf`;
      const bytes = Buffer.from(`%PDF-1.4 token: ${SECRET}\n`);
      world.linear.uploads.push({ filename: 'env.pdf', contentType: 'application/pdf', size: bytes.length, assetUrl: leak, bytes });
      world.linear.documents = linearDocuments().map((d) =>
        d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n[env](${leak})\n` } : d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n${SECRET}\n` } : d,
      );
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
      const { targets } = await resolveTargets(linear, mapping.zones.values());
      assert.ok(targets);
      const checked: string[][] = [];
      const security: SecurityGate = {
        configured: true,
        async check(files) {
          checked.push([...files.keys()]);
          return [...files.values()].some((content) => contentBytes(content).toString().includes(SECRET)) ? [{ hook: 'secret-check', line: 1 }] : [];
        },
      };
      const { result } = await confirmLinearToGit(
        { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') },
        { config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) }, security, stopAfterDocuments: undefined },
      );
      assert.equal(result.complete, true, result.code);
      assert.deepEqual(result.leftOutAtRecord.sort((a, b) => a.path.localeCompare(b.path)), [
        { path: 'eng/notes/faq.md', rule: 'security-hook' },
        { path: 'eng/notes/plan.md', rule: 'security-hook' },
      ]);
      // The hooks saw the downloaded file with its document.
      assert.ok(checked.some((paths) => paths.includes('eng/notes/plan.md') && paths.some((path) => path.endsWith('.pdf'))));
      const tree = (await fixture.remote.text(['ls-tree', '-r', '--name-only', 'refs/mdbisync/linear'])).split('\n');
      assert.ok(!tree.includes('eng/notes/faq.md') && !tree.some((path) => path.endsWith('.pdf')));
      // The existing file keeps the tracked text and stays its document's.
      const ids = JSON.parse(await fixture.remote.text(['show', 'refs/mdbisync/ids:ids.json'])) as Record<string, { id: string }>;
      assert.equal(ids['eng/notes/plan.md']?.id, 'doc-plan');
      assert.equal(ids['eng/notes/faq.md'], undefined);
      const objects = await fixture.remote.text(['cat-file', '--batch-all-objects', '--batch']);
      assert.ok(!objects.includes(SECRET), 'blocked bytes reached the remote');
    } finally {
      await fixture.cleanup();
    }
  });

  /** Whether a Markdown text has a link whose destination is on Linear's host, as a privacy hook might refuse. */
  const linksLinear = (text: string) =>
    [...text.matchAll(/\]\(([^)\s]+)\)/g)].some(([, destination]) => URL.canParse(destination as string) && new URL(destination as string).hostname === 'linear.app');

  /**
   * Runs the import with hooks that refuse `refused` text, in one step or in
   * the two steps (stage every set, run the hooks on them, apply from their
   * answers), and checks that the record holds only bytes the hooks passed.
   */
  const gated = async (fixture: Fixture, world: FakeWorld, refused: (text: string) => boolean, steps: 1 | 2, stagedCount?: { sets: number }, progressBatch?: number) => {
    const config = resolveStateConfig({});
    const git = await fixture.clone('gate');
    const fetched = await fetchState(git, config);
    const mapping = await loadMapping(git, fetched.tracked);
    const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
    const { targets } = await resolveTargets(linear, mapping.zones.values());
    assert.ok(targets);
    const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
    const github = { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) };
    const hooks = (files: ReadonlyMap<string, FileContent>) => ([...files.values()].some((content) => refused(contentBytes(content).toString())) ? [{ hook: 'privacy-check', line: 1 }] : []);
    const passed = new Map<string, Buffer[]>();
    const pass = (files: ReadonlyMap<string, FileContent>) => {
      for (const [path, content] of files) passed.set(path, [...(passed.get(path) ?? []), contentBytes(content)]);
    };
    let security: SecurityGate;
    if (steps === 1) {
      security = {
        configured: true,
        async check(files) {
          const findings = hooks(files);
          if (findings.length === 0) pass(files);
          return findings;
        },
      };
    } else {
      const staged = new Map<string, ReadonlyMap<string, Buffer | string>>();
      const staging: SecurityGate = {
        configured: true,
        async check(files) {
          staged.set(candidateKey(files), new Map([...files].map(([path, content]) => [path, contentBytes(content)])));
          return [];
        },
      };
      await confirmLinearToGit(context, { config, github, security: staging, stageOnly: true, stopAfterDocuments: undefined });
      if (stagedCount !== undefined) stagedCount.sets = staged.size;
      const answers = new Map([...staged].map(([key, files]) => [key, hooks(files)]));
      security = {
        configured: true,
        async check(files) {
          const findings = answers.get(candidateKey(files)) ?? null;
          if (findings?.length === 0) pass(files);
          return findings;
        },
      };
    }
    const { plan, result } = await confirmLinearToGit(context, { config, github, security, stopAfterDocuments: undefined, ...(progressBatch === undefined ? {} : { progressBatch }) });
    lastPlan = plan;
    assert.equal(result.complete, true, result.code);
    const changed = (await fixture.remote.text(['diff', '--name-only', 'refs/heads/main', 'refs/mdbisync/linear'])).split('\n').filter((path) => path.endsWith('.md'));
    for (const path of changed) {
      const read = await fixture.remote.run(['cat-file', 'blob', `refs/mdbisync/linear:${path}`], { okCodes: [0, 128] });
      if (read.code !== 0) continue;
      assert.ok((passed.get(path) ?? []).some((seen) => seen.equals(read.stdout)), `${path} was recorded with bytes the hooks never saw`);
    }
    return result;
  };

  let lastPlan: ReversePlan | undefined;

  for (const steps of [1, 2] as const) {
    const mode = steps === 1 ? 'in one step' : 'with staged hooks';

    it(`leaves out a new document whose title a hook refuses, under a name made from its id (${mode})`, async () => {
      const fixture = await createFixture();
      try {
        await fixture.seed(TREE);
        const world = fakeWorld();
        const TOKEN = ['title', 'canary', '6114'].join('-');
        world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-faq' ? { ...d, title: `faq ${TOKEN}` } : d));
        // A progress commit after every document: the ids reach the remote before the record.
        const result = await gated(fixture, world, (text) => text.includes(TOKEN), steps, undefined, 1);
        assert.deepEqual(result.leftOutAtRecord, [{ path: 'eng/notes/doc-faq.md', rule: 'security-hook' }]);
        assert.ok(result.progressPushes > 0);
        assert.ok(!result.created.some((path) => path.includes('faq')), result.created.join(', '));
        // A clean title keeps its path.
        assert.ok(result.created.includes('eng/ops%2Frunbook.md'));
        const objects = await fixture.remote.text(['cat-file', '--batch-all-objects', '--batch']);
        assert.ok(!objects.includes(TOKEN), 'the title reached the remote');
        const texts = [renderReverseConfirmed(lastPlan!, result), pullRequestBody(lastPlan!, result), ...[...world.github.pullRequests.values()].map((pr) => `${pr.title}\n${pr.body}`)];
        for (const text of texts) assert.ok(!text.includes(TOKEN), text);
      } finally {
        await fixture.cleanup();
      }
    });

    it(`checks a document again when a document it links is left out by a hook, and keeps the refused link out (${mode})`, async () => {
      const fixture = await createFixture();
      try {
        await fixture.seed(TREE);
        const world = fakeWorld();
        const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
        const SECRET = ['blocked', 'value', '904'].join('-');
        world.linear.documents = linearDocuments().map((d) =>
          d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n${SECRET}\n` } : d.id === 'doc-runbook' ? { ...d, content: `# Runbook\n\nSee [the FAQ](${url('doc-faq')}).\n` } : d,
        );
        // A privacy hook that refuses the secret and any Linear document URL.
        const result = await gated(fixture, world, (text) => text.includes(SECRET) || linksLinear(text), steps);
        assert.deepEqual(result.leftOutAtRecord.sort((a, b) => a.path.localeCompare(b.path)), [
          { path: 'eng/notes/faq.md', rule: 'security-hook' },
          { path: 'eng/ops%2Frunbook.md', rule: 'security-hook' },
        ]);
        const tree = (await fixture.remote.text(['ls-tree', '-r', '--name-only', 'refs/mdbisync/linear'])).split('\n');
        assert.ok(!tree.includes('eng/ops%2Frunbook.md') && !tree.includes('eng/notes/faq.md'));
        const objects = await fixture.remote.text(['cat-file', '--batch-all-objects', '--batch']);
        assert.ok(!objects.includes(url('doc-faq')), 'a refused link reached the remote');
      } finally {
        await fixture.cleanup();
      }
    });

    it(`records a document whose link to a refused document passes the hooks (${mode})`, async () => {
      const fixture = await createFixture();
      try {
        await fixture.seed(TREE);
        const world = fakeWorld();
        const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
        const SECRET = ['blocked', 'value', '905'].join('-');
        world.linear.documents = linearDocuments().map((d) =>
          d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n${SECRET}\n` } : d.id === 'doc-runbook' ? { ...d, content: `# Runbook\n\nSee [the FAQ](${url('doc-faq')}).\n` } : d,
        );
        const result = await gated(fixture, world, (text) => text.includes(SECRET), steps);
        // The runbook's text with the FAQ's URL was staged too: it has an answer, and is not left waiting for one.
        assert.deepEqual(result.leftOutAtRecord, [{ path: 'eng/notes/faq.md', rule: 'security-hook' }]);
        assert.equal(await fixture.remote.text(['show', 'refs/mdbisync/linear:eng/ops%2Frunbook.md']), `# Runbook\n\nSee [the FAQ](<${url('doc-faq')}>).`);
      } finally {
        await fixture.cleanup();
      }
    });

    it(`checks a document again when the mapping leaves out a document it links (${mode})`, async () => {
      const fixture = await createFixture();
      try {
        // `.gitattributes` routes the new FAQ into LFS; the mapping does not synchronize such a file.
        await fixture.seed({ ...TREE, '.gitattributes': 'eng/notes/faq.md filter=lfs diff=lfs merge=lfs -text\n' });
        const world = fakeWorld();
        const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
        world.linear.documents = linearDocuments().map((d) => (d.id === 'doc-runbook' ? { ...d, content: `# Runbook\n\nSee [the FAQ](${url('doc-faq')}).\n` } : d));
        const result = await gated(fixture, world, linksLinear, steps);
        assert.ok(result.leftOutAtRecord.some((entry) => entry.path === 'eng/notes/faq.md' && entry.rule === 'title-not-a-path'), JSON.stringify(result.leftOutAtRecord));
        assert.ok(result.leftOutAtRecord.some((entry) => entry.path === 'eng/ops%2Frunbook.md' && entry.rule === 'security-hook'), JSON.stringify(result.leftOutAtRecord));
        const objects = await fixture.remote.text(['cat-file', '--batch-all-objects', '--batch']);
        assert.ok(!objects.includes(url('doc-faq')), 'a refused link reached the remote');
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it('stages a bounded number of texts for densely linked new documents and records those that link a refused one', async () => {
    const fixture = await createFixture();
    try {
      await fixture.seed(TREE);
      const world = fakeWorld();
      const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
      const SECRET = ['blocked', 'value', '906'].join('-');
      const count = 16;
      const ids = Array.from({ length: count }, (_, i) => `doc-dense-${String(i).padStart(2, '0')}`);
      // In Linear's own form (links in angle brackets, no final newline), so the written text is Linear's.
      const dense = ids.map((id, i) => doc(id, `dense-${String(i).padStart(2, '0')}`, { projectId: 'project-api' }, `${i === 0 ? `${SECRET}\n\n` : ''}${ids.filter((other) => other !== id).map((other) => `[${other}](<${url(other)}>)`).join('\n')}`));
      world.linear.documents = [...linearDocuments(), ...dense];
      const staged = { sets: 0 };
      const result = await gated(fixture, world, (text) => text.includes(SECRET), 2, staged);
      // A set for each document, and at most a bounded number of texts with refused targets for each new one.
      const documents = world.linear.documents.length;
      assert.ok(staged.sets <= 2 * documents + count * (LINK_VARIANT_LINKS + 1), `${staged.sets} sets staged`);
      // Only the refused document is left out; the others were staged with its Linear URL and are recorded.
      assert.deepEqual(result.leftOutAtRecord.filter((entry) => entry.path.includes('dense-')), [{ path: 'eng/notes/dense-00.md', rule: 'security-hook' }]);
      for (let i = 1; i < count; i += 1) {
        assert.ok((await fixture.remote.text(['show', `refs/mdbisync/linear:eng/notes/dense-${String(i).padStart(2, '0')}.md`])).includes(url(ids[0]!)));
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('leaves densely linked new documents it could not check to the sync, which records them once the refused one is known', async () => {
    const fixture = await createFixture();
    try {
      await fixture.seed(TREE);
      const world = fakeWorld();
      const url = (id: string) => `https://linear.app/${world.linear.urlKey}/document/${id}`;
      const SECRET = ['blocked', 'value', '907'].join('-');
      const count = 16;
      const ids = Array.from({ length: count }, (_, i) => `doc-dense-${String(i).padStart(2, '0')}`);
      // The last document is refused: past the targets the first documents stage alone.
      const dense = ids.map((id, i) => doc(id, `dense-${String(i).padStart(2, '0')}`, { projectId: 'project-api' }, `${i === count - 1 ? `${SECRET}\n\n` : ''}${ids.filter((other) => other !== id).map((other) => `[${other}](${url(other)})`).join('\n')}\n`));
      world.linear.documents = [...linearDocuments(), ...dense];
      const refused = (files: ReadonlyMap<string, FileContent>) => [...files.values()].some((content) => contentBytes(content).toString().includes(SECRET));
      const result = await gated(fixture, world, (text) => text.includes(SECRET), 2);
      const waiting = result.leftOutAtRecord.filter((entry) => entry.path.includes('dense-') && entry.rule === 'security-unchecked');
      assert.ok(waiting.length > 0, JSON.stringify(result.leftOutAtRecord));
      // The sync reads every new document the record left out, whatever its cursor; the refused one gets its mark and is staged first next time.
      const config = resolveStateConfig({});
      const git = await fixture.clone('sync');
      const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
      const syncRun = async () => {
        const fetched = await fetchState(git, config);
        const mapping = await loadMapping(git, fetched.tracked);
        const { targets } = await resolveTargets(linear, mapping.zones.values());
        assert.ok(targets);
        const context = { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
        const staged = new Set<string>();
        await capture(context, { config, state: fetched.state, identity: NEUTRAL_IDENTITY, stageOnly: true, security: { configured: true, check: async (files) => { staged.add(candidateKey(files)); return []; } } });
        return capture(context, { config, state: fetched.state, identity: NEUTRAL_IDENTITY, security: { configured: true, check: async (files) => (!staged.has(candidateKey(files)) ? null : refused(files) ? [{ hook: 'privacy-check', line: 1 }] : []) } });
      };
      await syncRun();
      const second = await syncRun();
      assert.deepEqual(second.leftOut, []);
      for (let i = 0; i < count - 1; i += 1) {
        assert.ok((await fixture.remote.text(['show', `refs/mdbisync/linear:eng/notes/dense-${String(i).padStart(2, '0')}.md`])).includes(url(ids[count - 1]!)));
      }
    } finally {
      await fixture.cleanup();
    }
  });

  // The file itself is harmless: only its URL carries the value.
  const CHART = Buffer.from('%PDF-1.4 a chart\n');

  /**
   * An initial sync whose hook rejects `secret`, with one upload served at
   * `url`, Linear's documents changed by `edit` and tracked files from `seed`.
   */
  async function importUpload(name: string, secret: string, url: string, edit: (d: FakeDocument) => FakeDocument, seed: Record<string, string> = {}) {
    const fixture = await createFixture();
    await fixture.seed({ ...TREE, ...seed });
    const config = resolveStateConfig({});
    const git = await fixture.clone(name);
    const fetched = await fetchState(git, config);
    const mapping = await loadMapping(git, fetched.tracked);
    const world = fakeWorld();
    world.linear.uploads.push({ filename: 'chart.pdf', contentType: 'application/pdf', size: CHART.length, assetUrl: url, bytes: CHART });
    world.linear.documents = linearDocuments().map(edit);
    const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
    const { targets } = await resolveTargets(linear, mapping.zones.values());
    assert.ok(targets);
    const security: SecurityGate = {
      configured: true,
      async check(files) {
        return [...files.values()].some((content) => contentBytes(content).toString().includes(secret)) ? [{ hook: 'secret-check', line: 1 }] : [];
      },
    };
    const { result } = await confirmLinearToGit(
      { git, fetched, mapping, targets, linear, identity: NEUTRAL_IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') },
      { config, github: { repository: 'owner/repo', token: 'gh-token', apiUrl: GITHUB_API, fetch: fakeFetch(world) }, security, stopAfterDocuments: undefined },
    );
    assert.equal(result.complete, true, result.code);
    const objects = await fixture.remote.text(['cat-file', '--batch-all-objects', '--batch']);
    const ids = JSON.parse(await fixture.remote.text(['show', 'refs/mdbisync/ids:ids.json'])) as Record<string, { id: string }>;
    return { fixture, result, objects, ids };
  }

  it('keeps an upload URL whose query a hook finds out of the record and the upload cache', async () => {
    const secret = ['blocked', 'query', '904'].join('-');
    const url = `${UPLOADS_HOST}/0/chart.pdf?signature=${secret}`;
    const run = await importUpload('gate-url', secret, url, (d) => (d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n[chart](${url})\n` } : d));
    try {
      assert.deepEqual(run.result.leftOutAtRecord, [{ path: 'eng/notes/faq.md', rule: 'security-hook' }]);
      assert.ok(!run.objects.includes(secret), 'a blocked upload URL reached the remote');
    } finally {
      await run.fixture.cleanup();
    }
  });

  it('checks an upload URL as the cache stores it, after its escapes are decoded', async () => {
    const secret = ['blocked', 'query', '388'].join('-');
    const url = `${UPLOADS_HOST}/0/chart.pdf?signature=${secret}`;
    // Linear's text spells the value with a character reference: only the decoded URL holds it.
    const written = url.replace('query', 'q&#x75;ery');
    const run = await importUpload('gate-escaped', secret, url, (d) => (d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n[chart](${written})\n` } : d));
    try {
      assert.deepEqual(run.result.leftOutAtRecord, [{ path: 'eng/notes/faq.md', rule: 'security-hook' }]);
      assert.ok(!run.objects.includes(secret), 'a blocked upload URL reached the remote');
    } finally {
      await run.fixture.cleanup();
    }
  });

  it('checks a new upload URL even when its file is already in the repository and the text does not change', async () => {
    const secret = ['blocked', 'query', '517'].join('-');
    const url = `${UPLOADS_HOST}/0/chart.pdf?signature=${secret}`;
    const plan = `---\nowner: platform\n---\n\n# Plan\n\n[chart](chart.pdf)\n`;
    const run = await importUpload('gate-known', secret, url, (d) => (d.id === 'doc-plan' ? { ...d, content: `# Plan\n\n[chart](${url})\n` } : d), {
      'eng/notes/plan.md': plan,
      'eng/notes/chart.pdf': CHART.toString(),
    });
    try {
      assert.deepEqual(run.result.leftOutAtRecord, [{ path: 'eng/notes/plan.md', rule: 'security-hook' }]);
      assert.ok(!run.objects.includes(secret), 'a blocked upload URL reached the remote');
      // The existing file keeps the tracked text and stays its document's.
      assert.equal(run.ids['eng/notes/plan.md']?.id, 'doc-plan');
      assert.equal(await run.fixture.remote.text(['show', 'refs/mdbisync/linear:eng/notes/plan.md']), plan.trimEnd());
    } finally {
      await run.fixture.cleanup();
    }
  });

  it('records a new upload URL that the hooks pass in the upload cache', async () => {
    const url = `${UPLOADS_HOST}/0/chart.pdf?signature=plain-417`;
    const run = await importUpload('gate-pass', 'never-written', url, (d) => (d.id === 'doc-faq' ? { ...d, content: `# FAQ\n\n[chart](${url})\n` } : d));
    try {
      assert.deepEqual(run.result.leftOutAtRecord, []);
      const uploads = await run.fixture.remote.text(['show', 'refs/mdbisync/uploads:uploads.json']);
      assert.ok(uploads.includes(url), 'the passed URL is missing from the cache');
    } finally {
      await run.fixture.cleanup();
    }
  });

  it('leaves out a document whose text a left-out link target puts past the Markdown limits, before the hooks read it', async () => {
    // The runbook links the FAQ, a new document left out (its text reads as front matter): the link turns back into
    // its Linear URL. Tables `fix` ends one after another fit its budget with the relative link, not with that URL.
    const faq = `https://linear.app/example-team/document/doc-faq`;
    const chain = (count: number) => '| A |\n| -- |\ntext\n'.repeat(count);
    const runbook = (count: number, link: string) => `# Runbook\n\n${chain(count)}See [the FAQ](${link}).\n${chain(3)}`;
    const fits = (text: string) => { try { fixText(text); return true; } catch (error) { if (error instanceof MarkdownLimitError) return false; throw error; } };
    // The shortest chain that does not fit with the URL; it still fits with the relative link.
    let [low, count] = [0, 200];
    while (low < count) {
      const middle = (low + count) >> 1;
      if (fits(runbook(middle, `<${faq}>`))) low = middle + 1;
      else count = middle;
    }
    assert.ok(fits(runbook(count, '../notes/faq.md')) && !fits(runbook(count, `<${faq}>`)), 'no chain fits only with the relative link');
    const run = await importUpload('limit-after-left-out', 'never-written', `${UPLOADS_HOST}/0/chart.pdf`, (d) => (
      d.id === 'doc-faq' ? { ...d, content: `---\nlinear-team: DOCS\n---\nLooks like metadata. ${CANARY}` }
        : d.id === 'doc-runbook' ? { ...d, content: runbook(count, faq) } : d
    ));
    try {
      assert.deepEqual(run.result.leftOutAtRecord, [
        { path: 'eng/notes/faq.md', rule: 'front-matter-boundary' },
        { path: 'eng/ops%2Frunbook.md', rule: 'markdown-complexity' },
      ]);
    } finally {
      await run.fixture.cleanup();
    }
  });
});
