// The sync's git → Linear direction through the command line, against a
// local git remote and a fake GitHub and Linear: after a confirmed initial
// sync, a person commits to the tracked branch and the sync takes the change
// to Linear and records it on `linear`.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runCli } from '../cli.ts';
import { INCOMPLETE_EXIT_CODE } from '../commands.ts';
import { type RunReport } from '../run/finish.ts';
import { Git, PushedKey, commitTree, type IdEntry } from '../state/index.ts';
import { CONTENT_LIMIT, fixText } from '../format/index.ts';
import { markerCallout, MARKERS } from '../merge/index.ts';
import { type FakeDocument, type FakeWorld, GITHUB_API, LINEAR_API, UPLOADS_HOST, copyWorld, fakeFetch, fakeWorld, touch } from '../setup/test-helpers.ts';
import { type Fixture, IDENTITY, copyFixture, createFixture, fakeLfsServer, mergeOnGitHub, signTip } from '../state/test-helpers.ts';
import { matchesVerifiedObservedBody, observedDigest } from './recorded.ts';
import { mergeLocally } from './merge.ts';
import { MERGE_RECORD_MESSAGE, PARTIAL_RECORD_MESSAGE } from './write.ts';
import { GIT_CONFLICT_COMMENT, MARKS } from './marks.ts';

it('requires a signature for the active file before comparing a matching body digest', () => {
  const key = new PushedKey('client-secret', 'owner/repo');
  const path = 'docs/note.md';
  const document = {id: 'note', content: 'Meeting notes.', updatedAt: '2026-01-01T00:00:00.000Z'};
  const blob = 'a'.repeat(40);
  const digest = observedDigest(document)!;
  const entry = {id: document.id, observedDigest: digest};
  assert.equal(matchesVerifiedObservedBody(key, path, blob, entry, document), false);
  const signed = {...entry, observedMac: key.observedMac(path, document.id, blob, digest)};
  assert.equal(matchesVerifiedObservedBody(key, path, blob, signed, document), true);
  assert.equal(matchesVerifiedObservedBody(key, path, 'b'.repeat(40), signed, document), false);
});

const CANARY = 'kx-5b1e0a94';
const PRE_COMMIT = `repos:
  - repo: https://github.com/example/mdbisync
    rev: 0123456789abcdef0123456789abcdef01234567
    hooks:
      - id: linear-format
`;

const TREE: Record<string, string> = {
  'README.md': `# Repository\n\n${CANARY}\n`,
  'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
  'eng/backend/notes.md': `# Notes\n\nFirst paragraph.\n\nSecond paragraph. ${CANARY}\n`,
  'eng/notes/README.md': `---\nlinear-project: Field notes\n---\n\n# Field notes\n\n${CANARY}\n`,
  'eng/notes/plan.md': `---\nowner: example\n---\n\n# Plan\n\nSteps one and two. ${CANARY}\n`,
  'eng/notes/review.md': `# Review\n\nFindings of the review. ${CANARY}\n`,
  'combined/README.md': `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\n${CANARY}\n`,
  'combined/guide.md': `# Guide\n\nHow to start. ${CANARY}\n`,
  'eng/media/diagram.png': Buffer.from('first diagram bytes').toString('latin1'),
  'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nWhat it shows. ${CANARY}\n`,
  '.pre-commit-config.yaml': PRE_COMMIT,
};

describe('sync: the tracked branch to Linear', () => {
  let fixture: Fixture;
  let cwd: string;
  let person: Git;
  let personDir: string;
  let world: FakeWorld;
  let fetchOverride: typeof fetch | undefined;
  const reportFile = () => join(fixture.root, 'report.json');
  const summaryFile = () => join(fixture.root, 'summary.md');

  /** The repositories and world right after the initial sync of `TREE`, which most tests start from: built once, copied for each. */
  let seeded: { fixture: Fixture; world: FakeWorld } | undefined;

  function start(next: Fixture, nextWorld: FakeWorld) {
    fixture = next;
    world = nextWorld;
    cwd = join(fixture.root, 'engine');
    personDir = join(fixture.root, 'person');
    person = new Git(personDir, {
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
    });
    fetchOverride = undefined;
  }

  async function seedWorld(tree: Record<string, string>) {
    if (tree === TREE && seeded !== undefined) {
      start(await copyFixture(seeded.fixture), copyWorld(seeded.world));
      return;
    }
    const created = await createFixture();
    await created.seed(tree);
    await created.clone('engine');
    await new Git(created.root).run(['clone', '--quiet', created.url, join(created.root, 'person')]);
    start(created, fakeWorld());
    world.linear.projects.push({ id: 'project-archive', name: 'Archive', teamIds: ['team-eng'] });
    const initial = await cli('initial-sync', { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true' });
    assert.equal(initial.result.exitCode, 0, initial.result.stderr);
    // An initial sync from git names no file from a title.
    assert.deepEqual(initial.report.leftOutRules, []);
    assert.equal(initial.report.paths, null);
    if (tree === TREE) seeded = { fixture: await copyFixture(fixture), world: copyWorld(world) };
  }
  beforeEach(() => seedWorld(TREE));
  afterEach(() => fixture.cleanup());

  const env = (extra: Record<string, string>) => ({
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    MDBISYNC_LINEAR_CLIENT_ID: 'client-id',
    MDBISYNC_LINEAR_CLIENT_SECRET: 'client-secret',
    MDBISYNC_LINEAR_API_URL: LINEAR_API,
    MDBISYNC_MERGE_GRACE_SECONDS: '0', MDBISYNC_MERGE_WITHOUT_CHECKS: 'true', MDBISYNC_GITHUB_TOKEN: 'gh-token',
    MDBISYNC_GITHUB_API_URL: GITHUB_API,
    MDBISYNC_REPOSITORY: 'owner/repo',
    MDBISYNC_REPORT_FILE: reportFile(),
    GITHUB_STEP_SUMMARY: summaryFile(),
    ...extra,
  });

  async function cli(command: string, extra: Record<string, string> = {}) {
    await rm(reportFile(), { force: true });
    await rm(summaryFile(), { force: true });
    const before = world.requests.length;
    const writesBefore = world.writes.length;
    const result = await runCli([command], { env: env(extra), cwd, fetch: fetchOverride ?? fakeFetch(world) });
    const summary = await readFile(summaryFile(), 'utf8').catch(() => '');
    const report = JSON.parse(await readFile(reportFile(), 'utf8')) as RunReport;
    for (const text of [result.stdout, result.stderr, summary, JSON.stringify(report)]) assert.ok(!text.includes(CANARY), 'content reached the output');
    const graphql = world.requests.slice(before).filter((request) => request === `POST ${LINEAR_API}/graphql`).length;
    return { result, report, summary, graphql, writes: world.writes.slice(writesBefore) };
  }

  // Mutate after the capture, before the next Linear request in write. The capture lists the documents, then reads
  // the content of those that changed since the record, if any: a run whose record holds them all reads none.
  const afterCapture = (change: () => void) => {
    let listed = false;
    let read = false;
    world.linear.beforeQuery = (operation, variables) => {
      if (!listed) listed = operation === 'ListDocuments';
      else if (!read && operation === 'GetDocuments' && variables.withContent === true) read = true;
      else { delete world.linear.beforeQuery; change(); }
    };
  };

  const sync = (extra: Record<string, string> = {}) => cli('sync', extra);

  /** Commits as a person: files to write (null removes) and moves, then pushes to the tracked branch. */
  async function commit(changes: Record<string, string | Buffer | null>, moves: Array<[string, string]> = []) {
    await person.run(['pull', '--quiet', '--ff-only']);
    for (const [from, to] of moves) {
      await mkdir(dirname(join(personDir, to)), { recursive: true });
      await rename(join(personDir, from), join(personDir, to));
    }
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) await rm(join(personDir, path));
      else {
        await mkdir(dirname(join(personDir, path)), { recursive: true });
        await writeFile(join(personDir, path), content);
      }
    }
    await person.run(['add', '--all']);
    await person.run(['commit', '--quiet', '-m', 'Edit']);
    await person.run(['push', '--quiet', 'origin', 'HEAD:main']);
  }

  /** A file's exact bytes, final newline included. */
  const show = async (spec: string) => (await fixture.remote.showBlob(spec)).stdout.toString('utf8');
  const rev = (spec: string) => fixture.remote.text(['rev-parse', spec]);
  const ids = async () => JSON.parse(await show('refs/mdbisync/ids:ids.json')) as Record<string, IdEntry>;
  const live = () => world.linear.documents.filter((d) => d.trashed !== true);
  /** `folders.json`: the pages of folders without a text, by folder. */
  const folderPages = async (): Promise<Record<string, { id: string }>> =>
    JSON.parse(await show('refs/mdbisync/ids:folders.json').catch(() => '{}')) as Record<string, { id: string }>;
  const pageOf = async (folder: string): Promise<FakeDocument> => {
    const id = (await folderPages())[folder]?.id;
    const document = world.linear.documents.find((d) => d.id === id);
    assert.ok(document !== undefined, `${folder}/ has no page`);
    return document;
  };
  const documentOf = async (path: string): Promise<FakeDocument> => {
    const id = (await ids())[path]?.id;
    const document = world.linear.documents.find((d) => d.id === id);
    assert.ok(document !== undefined, `${path} has no document`);
    return document;
  };
  const body = (path: string, text: string) => text.slice(text.indexOf(`# `));

  it('can update a synchronized document after correcting a setext heading with a hard break', async () => {
    const path = 'eng/notes/review.md';
    const document = await documentOf(path);
    const setext = 'Paper lanterns  \nAbove the gate\n================\n';
    document.content = setext;
    touch(document);
    await commit({ [path]: setext });
    const recorded = await sync();
    assert.equal(recorded.result.exitCode, 0, recorded.result.stderr);
    assert.match(await show(`refs/mdbisync/linear:${path}`), /Paper lanterns {2}\nAbove the gate/);

    const corrected = '# Paper lanterns above the gate\n';
    await commit({ [path]: corrected });
    const result = await sync();
    assert.deepEqual(result.writes, ['UpdateDocument']);
    assert.equal(document.content, corrected);
  });

  it('keeps an over-nested Linear document out of writes while updating a valid neighbor', async () => {
    const path = 'eng/notes/plan.md';
    const nested = '> '.repeat(130) + CANARY;
    const document = await documentOf(path);
    document.content = nested;
    touch(document);
    await commit({[path]: '# Plan\n\nGit update.\n', 'eng/notes/review.md': '# Review\n\nValid update.\n'});
    const {report} = await sync();
    assert.ok(report.sync?.leftOutAtWrite.some((entry) => entry.path === path && entry.rule === 'markdown-complexity'));
    assert.equal(document.content, nested);
    assert.equal((await documentOf('eng/notes/review.md')).content, '# Review\n\nValid update.\n');
  });

  it('leaves out a document whose rewritten links make it too long to send to Linear', async () => {
    const path = 'eng/notes/plan.md';
    const document = await documentOf(path);
    const original = document.content;
    const link = '\n\n[Review](<review.md>)';
    const text = 'x'.repeat(CONTENT_LIMIT - link.length - 1) + link;
    await commit({ [path]: text });

    const { result, report, summary, writes } = await sync();
    // A left-out file stays in git until it is fixed; the run itself succeeds.
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.leftOutAtWrite, [{ path, rule: 'content-too-long' }]);
    assert.match(summary, /\| `eng\/notes\/plan\.md` \| content-too-long \|/);
    assert.ok(!writes.includes('UpdateDocument'));
    assert.equal(document.content, original);
  });

  it('leaves out a new document whose rewritten links make it too long until git changes it', async () => {
    const path = 'eng/notes/big.md';
    const link = '\n\n[Review](<review.md>)';
    await commit({ [path]: 'x'.repeat(CONTENT_LIMIT - link.length - 1) + link });

    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.leftOutAtWrite, [{ path, rule: 'content-too-long' }]);
    assert.deepEqual(report.sync?.created, []);
    assert.ok(!writes.includes('CreateDocument'));
    // No later run can write it either, so it does not keep the run from completing.
    assert.equal(report.sync?.complete, true);
    const again = await sync();
    assert.deepEqual(again.report.sync?.leftOutAtWrite, []);
    assert.deepEqual(again.writes, []);
  });

  it('leaves a trashed document in the trash when its edited body is too long to send', async () => {
    const path = 'eng/notes/plan.md';
    const document = await documentOf(path);
    document.trashed = true;
    touch(document);
    const link = '\n\n[Review](<review.md>)';
    await commit({ [path]: 'x'.repeat(CONTENT_LIMIT - link.length - 1) + link });

    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.leftOutAtWrite, [{ path, rule: 'content-too-long' }]);
    assert.deepEqual(report.sync?.restored, []);
    assert.deepEqual(writes, []);
    assert.equal(document.trashed, true);
  });

  it('leaves an over-nested merge conflict unresolved while updating a valid neighbor', async () => {
    const path = 'eng/notes/plan.md';
    const document = await documentOf(path);
    document.content = '# Plan\n\nLinear update.\n';
    touch(document);
    await commit({[path]: '> '.repeat(130) + CANARY, 'eng/notes/review.md': '# Review\n\nValid update.\n'});
    const {report} = await sync();
    assert.ok(report.sync?.skipped.some((entry) => entry.path === path && entry.reason === 'conflict'));
    assert.equal(document.content, '# Plan\n\nLinear update.\n');
    assert.equal((await documentOf('eng/notes/review.md')).content, '# Review\n\nValid update.\n');
  });

  for (const limit of ['marker length', 'output size']) {
    it(`leaves a merge over the ${limit} limit unresolved while updating a valid neighbor`, async (t) => {
      const path = 'eng/notes/plan.md';
      const document = await documentOf(path);
      const linear = limit === 'marker length'
        ? ['# Plan', '', '```text', '='.repeat(8_192), '```'].join('\n')
        : '# Plan\n\nLinear update.\n';
      const tracked = '# Plan\n\nGit update.\n';
      document.content = linear;
      touch(document);
      await commit({[path]: tracked, 'eng/notes/review.md': '# Review\n\nValid update.\n'});

      const run = Git.prototype.run;
      let bodyMerges = 0;
      t.mock.method(Git.prototype, 'run', async function (this: Git, args: Parameters<Git['run']>[0], options?: Parameters<Git['run']>[1]) {
        if (!args.includes('merge-file')) return run.call(this, args, options);
        bodyMerges++;
        assert.ok(args.includes('ours'));
        assert.ok(options?.maxOutputBytes !== undefined && options.maxOutputBytes > 1 && options.maxOutputBytes < 10_000);
        // Use a small, ordinary diff to exercise the real output cutoff
        // without changing the byte budget passed by the merge.
        await writeFile(join(this.dir, 'empty'), '');
        await writeFile(join(this.dir, 'sample'), 'A status line.\n'.repeat(Math.ceil(options.maxOutputBytes / 15)));
        return run.call(this, ['diff', '--no-index', '--', 'empty', 'sample'], options);
      });

      const {report} = await sync();
      assert.equal(bodyMerges, limit === 'marker length' ? 0 : 1);
      assert.ok(report.sync?.skipped.some((entry) => entry.path === path && entry.reason === 'conflict'));
      assert.equal(document.content, linear);
      assert.equal(await show(`refs/heads/main:${path}`), tracked);
      assert.equal((await documentOf('eng/notes/review.md')).content, '# Review\n\nValid update.\n');
    });
  }

  /** Every live document holds its file's body; no title twice in a place. */
  async function assertConverged(options: { finalNewline?: boolean } = {}) {
    const same = (text: string | undefined) => (options.finalNewline === false ? text?.replace(/\n+$/, '') : text);
    const map = await ids();
    const tracked = await rev('refs/heads/main');
    for (const [path, entry] of Object.entries(map)) {
      const document = world.linear.documents.find((d) => d.id === entry.id);
      assert.ok(document !== undefined && document.trashed !== true, `${path}: no live document`);
      const text = await show(`${tracked}:${path}`);
      // Left-out files keep an older text; images are compared in their own tests.
      if (!text.includes('[^1]') && !text.includes('![')) assert.equal(same(document.content), same(body(path, text)), `${path}: content`);
    }
    const keys = live().map((d) => `${d.projectId ?? d.teamId}/${d.parentDocumentId ?? ''}/${d.title}`);
    assert.equal(new Set(keys).size, keys.length, 'duplicate documents under one parent');
  }

  /**
   * After a folder's move, which changes no file, the next run opens a sync pull request for the move's record and
   * the run after it merges that with a merge commit, so the record is on the tracked branch.
   */
  async function settleMoveRecord() {
    world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
    const record = await rev('refs/mdbisync/linear');
    const tracked = await rev('refs/heads/main');
    const opened = await sync();
    assert.equal(opened.result.exitCode, 0, opened.result.stderr);
    assert.deepEqual(opened.writes, ['POST /pulls']);
    const merged = await sync();
    assert.equal(merged.result.exitCode, 0, merged.result.stderr);
    const prs = world.github.pullRequests;
    assert.equal(prs.length, 1);
    assert.ok(prs[0]!.merged && prs[0]!.body.includes('Files changed: 0.'), 'the record of the move was not merged');
    assert.equal(await rev(`${prs[0]!.mergeCommit}^1`), tracked);
    assert.equal(await rev(`${prs[0]!.mergeCommit}^{tree}`), await rev(`${tracked}^{tree}`));
    assert.equal((await fixture.remote.run(['merge-base', '--is-ancestor', record, 'refs/heads/main'], { okCodes: [0, 1] })).code, 0);
    // The run after the merge records the tracked branch's merge commit and writes nothing; no pull request follows.
    const recorded = await sync();
    assert.equal(recorded.result.exitCode, 0, recorded.result.stderr);
    assert.deepEqual(recorded.writes, []);
    assert.equal(world.github.pullRequests.length, 1);
  }

  /**
   * Linear's page tree agrees with git and the records: each folder page of `folders.json` is live, titled after its
   * folder, under its parent folder's page (or at the top of its zone), in its zone's place, and holds its generated
   * heading unless named in `written`; each file's document is under its folder's page.
   */
  async function assertTree(written: readonly string[] = []) {
    const zones = ['eng/notes', 'combined', 'eng'];
    const folders = await folderPages();
    const map = await ids();
    const zoneOf = (path: string) => zones.find((zone) => path.startsWith(`${zone}/`)) as string;
    const pageIdOf = (folder: string) => folders[folder]?.id ?? map[`${folder}/README.md`]?.id ?? map[`${folder}.md`]?.id;
    const parentOf = (folder: string) => (zones.includes(folder) ? null : pageIdOf(folder));
    const at = (id: string | undefined) => world.linear.documents.find((d) => d.id === id);
    const check = (what: string, document: FakeDocument | undefined, parent: string | null | undefined, zone: string) => {
      assert.ok(document !== undefined && document.trashed !== true, `${what}: no live document`);
      assert.notEqual(parent, undefined, `${what}: its folder has no page`);
      assert.equal(document.parentDocumentId ?? null, parent, `${what}: parent`);
      const home = at(map[`${zone}/README.md`]?.id) as FakeDocument;
      assert.deepEqual([document.projectId ?? null, document.teamId ?? null], [home.projectId ?? null, home.teamId ?? null], `${what}: place`);
    };
    for (const [folder, { id }] of Object.entries(folders)) {
      const document = at(id);
      // A folder that shares its title with another under the same parent carries a `~<hash>` suffix its title has not.
      const name = folder.slice(folder.lastIndexOf('/') + 1).replace(/~[0-9a-f]{12}$/, '');
      check(`${folder}/`, document, parentOf(dirname(folder)), zoneOf(folder));
      assert.equal(document?.title, name, `${folder}/: title`);
      if (!written.includes(folder)) assert.equal(document?.content, `# ${name}\n`, `${folder}/: heading`);
    }
    for (const [path, { id }] of Object.entries(map)) {
      const zone = zoneOf(path);
      if (zone === undefined || path === `${zone}/README.md` || path.slice(zone.length + 1).split('/').length > 5) continue;
      const folder = path.endsWith('/README.md') ? dirname(dirname(path)) : dirname(path);
      check(path, at(id), parentOf(folder), zone);
    }
  }

  /** One more run changes nothing (I6). */
  async function assertIdempotent() {
    const before = await rev('refs/mdbisync/linear');
    const again = await sync();
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    assert.deepEqual(again.writes, []);
    assert.equal(again.report.changed, false);
    assert.equal(again.report.complete, true);
    assert.equal(await rev('refs/mdbisync/linear'), before);
  }

  /** The `linear` tip merges the tracked branch: parents (previous tip, tracked). */
  async function assertMergeRecord(previous: string) {
    const parents = (await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@'])).split('\n');
    assert.deepEqual(parents, [previous, await rev('refs/heads/main')]);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), MERGE_RECORD_MESSAGE);
  }

  it('with nothing new on the tracked branch the run writes nothing and records nothing', async () => {
    await assertIdempotent();
  });

  for (const [operation, change] of [
    ['update', '# Review\n\nUpdated in git.\n'],
    ['trash', null],
  ] as const) {
    for (const activity of ['edited', 'moved'] as const) it(`skips a later document's ${operation} when it is ${activity} in Linear during the first write`, async () => {
      const firstPath = 'eng/notes/plan.md';
      const laterPath = 'eng/notes/review.md';
      const first = await documentOf(firstPath);
      const later = await documentOf(laterPath);
      const edit = '# Review\n\nUpdated in Linear.\n';
      const expected = activity === 'edited' ? edit : later.content;
      await commit({ [firstPath]: '# Plan\n\nUpdated in git.\n', [laterPath]: change });
      let edited = false;
      world.linear.writes.reject = (name, variables) => {
        if (name === 'UpdateDocument' && variables.id === first.id) {
          if (activity === 'edited') later.content = edit;
          else later.projectId = 'project-archive';
          touch(later);
          edited = true;
        }
        return false;
      };

      const { result, report, writes } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(edited, 'the earlier document reached its write');
      assert.deepEqual(report.sync?.skipped, [{ path: laterPath, reason: 'edited-in-linear' }]);
      assert.deepEqual(report.sync?.updated, [firstPath]);
      assert.deepEqual(writes, ['UpdateDocument']);
      assert.equal(later.content, expected);
      if (activity === 'moved') assert.equal(later.projectId, 'project-archive');
      assert.notEqual(later.trashed, true);
    });
  }

  it('L2-01: an edited paragraph reaches its document in one request; the record is a merge commit', async () => {
    const previous = await rev('refs/mdbisync/linear');
    const before = await documentOf('eng/backend/notes.md');
    await commit({ 'eng/backend/notes.md': `# Notes\n\nFirst paragraph, edited.\n\nSecond paragraph. ${CANARY}\n` });
    const { result, report, writes, graphql } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['UpdateDocument']);
    assert.deepEqual(report.sync?.updated, ['eng/backend/notes.md']);
    assert.equal(report.complete, true);
    assert.equal(report.sync?.record?.kind, 'merge');
    assert.equal((await documentOf('eng/backend/notes.md')).id, before.id);
    assert.match((await documentOf('eng/backend/notes.md')).content ?? '', /edited/);
    await assertMergeRecord(previous);
    // The record holds the tracked tree: Linear kept the text.
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    // I9 includes the final read and write.
    const capacityLists = report.capacity.length;
    assert.equal(capacityLists, 3);
    assert.ok(graphql <= 1 * 1.5 + 5 + capacityLists, `requests: ${graphql}`);
    await assertConverged();
    await assertIdempotent();
  });

  it('L2-02: a new file becomes a document in its project and its id is recorded', async () => {
    await commit({ 'eng/notes/guides/setup.md': `# Setup\n\nInstall it. ${CANARY}\n`, 'eng/ops.md': `# Ops\n\nRun it. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The new folder gets its page first, with the generated heading; the file's document goes under it.
    assert.deepEqual(writes, ['CreateDocument', 'CreateDocument', 'CreateDocument']);
    assert.deepEqual(report.sync?.created, ['eng/notes/guides/setup.md', 'eng/ops.md']);
    const guides = await pageOf('eng/notes/guides');
    assert.deepEqual([guides.title, guides.content, guides.projectId, guides.parentDocumentId], ['guides', '# guides\n', 'project-api', undefined]);
    const setup = await documentOf('eng/notes/guides/setup.md');
    assert.equal(setup.title, 'setup');
    assert.equal(setup.parentDocumentId, guides.id);
    assert.equal(setup.projectId, 'project-api');
    const ops = await documentOf('eng/ops.md');
    assert.equal(ops.title, 'ops');
    assert.equal(ops.teamId, 'team-eng');
    assert.equal(ops.projectId, undefined);
    await assertConverged();
    await assertIdempotent();
  });

  it('L2-03: a removed file sends its document to the trash, from which it can be restored', async () => {
    const document = await documentOf('eng/notes/review.md');
    await commit({ 'eng/notes/review.md': null });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['TrashDocument']);
    assert.deepEqual(report.sync?.trashed, ['eng/notes/review.md']);
    assert.equal(document.trashed, true);
    assert.equal((await ids())['eng/notes/review.md'], undefined);
    assert.equal(report.sync?.record?.kind, 'merge');
    await assertConverged();
    await assertIdempotent();
  });

  it('keeps a restored document live when its file removal is already merged and its image blocks capture', async () => {
    const path = 'eng/notes/figure.md';
    const document = await documentOf(path);
    // The setup uploaded fixture bytes under an image name that cannot be captured as a new asset.
    world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
    document.trashed = true;
    touch(document);
    const removal = await sync();
    assert.equal(removal.result.exitCode, 0, removal.result.stderr);
    assert.deepEqual(removal.report.capture?.removed, [path]);
    const merged = await sync();
    assert.equal(merged.result.exitCode, 0, merged.result.stderr);
    assert.ok(merged.report.pullRequest?.merged);
    assert.equal((await ids())[path], undefined);

    document.trashed = false;
    touch(document);
    // A separate tracked change makes write plan the merge even though the figure's file is absent.
    await commit({ 'eng/notes/review.md': '# Review\n\nUpdated findings.\n' });
    const restored = await sync();
    assert.equal(restored.result.exitCode, 0, restored.result.stderr);
    assert.deepEqual(restored.report.capture?.blocked.map((entry) => entry.path), [path]);
    assert.deepEqual(restored.report.sync?.updated, ['eng/notes/review.md']);
    assert.deepEqual(restored.report.sync?.trashed, []);
    assert.deepEqual(restored.report.sync?.skipped, []);
    assert.equal(restored.report.sync?.complete, true);
    assert.ok(!restored.writes.includes('TrashDocument'));
    assert.equal(document.trashed, false);
    assert.equal((await ids())[path]?.id, document.id);
  });

  it('keeps a document live when Git deletes its file and capture reports a blocked image', async () => {
    const path = 'eng/notes/figure.md';
    const document = await documentOf(path);
    const image = 'https://uploads.linear.app/diagram.png';
    const bytes = Buffer.from('unsupported image bytes');
    world.linear.uploads.push({filename:'diagram.png', assetUrl:image, bytes, size:bytes.length, contentType:'image/png'});
    document.content = `# Figure\n\n![Diagram](${image})\n`;
    touch(document);
    await commit({[path]: null});

    const {report, writes} = await sync();
    assert.deepEqual(report.capture?.blocked.map((entry) => entry.path), [path]);
    assert.deepEqual(report.sync?.skipped, [{path, reason:'capture-blocked'}]);
    assert.deepEqual(report.sync?.trashed, []);
    assert.ok(!writes.includes('TrashDocument'));
    assert.notEqual(document.trashed, true);
  });

  it('still plans to trash documents when Git removes their folder mapping', async () => {
    const path = 'combined/guide.md';
    const {id} = await documentOf(path);
    await commit({'combined/README.md': null});
    const linearTip = await rev('refs/mdbisync/linear');
    const trackedTip = await rev('refs/heads/main');
    const plan = await mergeLocally(fixture.remote, linearTip, trackedTip, new Map(Object.entries(await ids())));
    assert.ok(plan.changes.some((change) => change.kind === 'trash' && change.path === path && change.id === id));
  });

  it('trashes a document when Git deletes its recorded path after substituting a symlink', async () => {
    const path = 'eng/notes/review.md';
    const document = await documentOf(path);
    await rm(join(personDir, path));
    await symlink('plan.md', join(personDir, path));
    await commit({});
    const replaced = await sync();
    assert.equal(replaced.result.exitCode, 0, replaced.result.stderr);
    assert.notEqual(document.trashed, true);

    await commit({[path]: null});
    const deleted = await sync();
    assert.equal(deleted.result.exitCode, 0, deleted.result.stderr);
    assert.deepEqual(deleted.report.sync?.trashed, [path]);
    assert.ok(deleted.writes.includes('TrashDocument'));
    assert.equal(document.trashed, true);
  });

  it('L2-04: a file moved inside its project renames its document; the id stays', async () => {
    const document = await documentOf('eng/notes/review.md');
    await commit({}, [['eng/notes/review.md', 'eng/notes/archive/review.md']]);
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The new folder's page first, then the document moves under it.
    assert.deepEqual(writes, ['CreateDocument', 'UpdateDocument']);
    assert.deepEqual(report.sync?.relocated, [{ from: 'eng/notes/review.md', to: 'eng/notes/archive/review.md' }]);
    assert.deepEqual(report.sync?.created, []);
    assert.equal(document.title, 'review');
    assert.equal(document.parentDocumentId, (await pageOf('eng/notes/archive')).id);
    assert.equal(document.trashed, undefined);
    assert.equal((await ids())['eng/notes/archive/review.md']?.id, document.id);
    assert.equal((await ids())['eng/notes/review.md'], undefined);
    await assertConverged();
    await assertIdempotent();
  });

  it('L2-05: a file moved to another team and project moves its document; the id stays', async () => {
    const document = await documentOf('eng/notes/review.md');
    const team = await documentOf('eng/backend/notes.md');
    const backend = await pageOf('eng/backend');
    await commit({}, [
      ['eng/notes/review.md', 'combined/review.md'],
      ['eng/backend/notes.md', 'eng/notes/backend-notes.md'],
    ]);
    const { result, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The emptied folder's page goes to the trash after its last page left it.
    assert.deepEqual(writes, ['UpdateDocument', 'UpdateDocument', 'TrashDocument']);
    assert.equal(backend.trashed, true);
    assert.equal((await folderPages())['eng/backend'], undefined);
    assert.equal(document.projectId, 'project-handbook');
    assert.equal(document.title, 'review');
    assert.equal(team.projectId, 'project-api');
    assert.equal(team.teamId, undefined);
    assert.equal(team.title, 'backend-notes');
    await assertConverged();
    await assertIdempotent();
  });

  it('L2-06: a move with a heavy rewrite creates a new document and trashes the old one', async () => {
    const old = await documentOf('eng/notes/review.md');
    await commit({ 'eng/notes/review.md': null, 'eng/notes/retro.md': `# Retro\n\nWhat went well, what did not, and what we change next time. ${CANARY}\n` });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.created, ['eng/notes/retro.md']);
    assert.deepEqual(report.sync?.trashed, ['eng/notes/review.md']);
    assert.equal(old.trashed, true);
    assert.notEqual((await documentOf('eng/notes/retro.md')).id, old.id);
    await assertConverged();
  });

  it('L2-07: a copied file is a new document; the original keeps its own', async () => {
    const original = await documentOf('eng/notes/review.md');
    await commit({ 'eng/notes/review-copy.md': TREE['eng/notes/review.md'] as string });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['CreateDocument']);
    assert.deepEqual(report.sync?.created, ['eng/notes/review-copy.md']);
    assert.equal((await documentOf('eng/notes/review.md')).id, original.id);
    await assertConverged();
  });

  it('a README that names another project moves the pages of its subfolders without a README too', async () => {
    await commit({ 'eng/notes/topics/one.md': `# One\n\nThe first. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/topics');
    await commit({ 'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n` });
    const moved = await sync();
    assert.deepEqual(moved.report.sync?.failed, []);
    assert.equal(page.projectId, 'project-archive');
    assert.equal((await documentOf('eng/notes/topics/one.md')).projectId, 'project-archive');
  });

  it('L2-08: a README that names another project moves all its documents there', async () => {
    const before = await Promise.all(['eng/notes/README.md', 'eng/notes/figure.md', 'eng/notes/plan.md', 'eng/notes/review.md'].map(documentOf));
    await commit({ 'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['UpdateDocument', 'UpdateDocument', 'UpdateDocument', 'UpdateDocument']);
    assert.deepEqual(report.sync?.updated, []);
    for (const document of before) assert.equal(document.projectId, 'project-archive');
    await assertConverged();
    await settleMoveRecord();
    await assertIdempotent();
  });

  it('a synced move reaches the tracked branch, so a state ref moved back cannot read the old project again', async () => {
    const before = await rev('refs/mdbisync/linear');
    await commit({ 'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n` });
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    // The move changes no file: the sync still opens a pull request for its record and merges it with a merge commit.
    await settleMoveRecord();
    await assertIdempotent();

    // Someone adds a document to the old project, and a writer of the repository moves the state ref back.
    world.linear.documents.push({ ...world.linear.documents.find((d) => d.projectId === 'project-archive')!, projectId: 'project-api', id: 'doc-old-place', title: 'Old place', content: `# Old place\n\nNot for git. ${CANARY}\n`, createdAt: '2026-03-01T00:00:00Z', updatedAt: '2026-03-01T00:00:00Z' });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', before]);
    const reads: string[] = [];
    world.linear.beforeQuery = (operation, variables) => { if (operation === 'ListDocuments' || operation === 'GetDocuments') reads.push(JSON.stringify(variables)); };
    await assert.rejects(sync(), /for eng\/notes\/ that is not a move the tracked branch made and the sync has not recorded yet/);
    assert.deepEqual(reads.filter((read) => read.includes('project-api') || read.includes('doc-old-place')), []);
    assert.equal(await rev('refs/mdbisync/linear'), before);
    assert.equal((await fixture.remote.run(['log', '--all', '--format=%H', '-S', 'Not for git'])).stdout.toString('utf8'), '');
  });

  it('a move after an earlier record left the sync branch unmerged brings its own record to the pull request', async () => {
    // A git edit is recorded, and the next run starts the sync branch at that record without a pull request.
    await commit({ 'eng/notes/review.md': `# Review\n\nEdited in git. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const started = await sync();
    assert.equal(started.result.exitCode, 0, started.result.stderr);
    assert.deepEqual(started.writes, []);
    assert.equal(world.github.pullRequests.length, 0);
    await commit({ 'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    await settleMoveRecord();
    await assertIdempotent();
  });

  it('a person who squash-merges the record of a move gets it again in a pull request the sync merges', async () => {
    await commit({ 'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const record = await rev('refs/mdbisync/linear');
    const opened = await sync();
    assert.deepEqual(opened.writes, ['POST /pulls']);
    // A person squash-merges it: the tracked branch gets the same tree, without the record.
    const tracked = await rev('refs/heads/main');
    const squash = await fixture.remote.text(['commit-tree', `${tracked}^{tree}`, '-p', tracked, '-m', 'Changes from Linear (#1)'], { env: { GIT_AUTHOR_NAME: 'Person', GIT_AUTHOR_EMAIL: 'person@example.test', GIT_COMMITTER_NAME: 'Person', GIT_COMMITTER_EMAIL: 'person@example.test' } });
    await fixture.remote.run(['update-ref', 'refs/heads/main', squash.trim(), tracked]);
    Object.assign(world.github.pullRequests[0]!, { state: 'closed', merged: true, mergeCommit: squash.trim() });
    world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
    const again = await sync();
    assert.equal(again.result.exitCode, 0, again.result.stderr);
    const merged = await sync();
    assert.equal(merged.result.exitCode, 0, merged.result.stderr);
    assert.equal(world.github.pullRequests.length, 2);
    assert.equal(world.github.pullRequests[1]!.merged, true);
    assert.equal((await fixture.remote.run(['merge-base', '--is-ancestor', record, 'refs/heads/main'], { okCodes: [0, 1] })).code, 0);
    assert.deepEqual((await sync()).writes, []);
    await assertIdempotent();
    assert.equal(world.github.pullRequests.length, 2);
  });

  it('L2-11: a change of front matter only writes nothing to Linear and is recorded', async () => {
    const previous = await rev('refs/mdbisync/linear');
    await commit({ 'eng/notes/plan.md': `---\nowner: someone-else\n---\n\n# Plan\n\nSteps one and two. ${CANARY}\n` });
    const { result, writes, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, []);
    assert.equal(report.complete, true);
    await assertMergeRecord(previous);
    assert.match(await show('refs/mdbisync/linear:eng/notes/plan.md'), /someone-else/);
    await assertIdempotent();
  });

  it('L2-12: a left-out file that is fixed joins: a document is created, and the format problems pull request closes', async () => {
    await commit({ 'eng/notes/draft.md': `# Draft\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n` });
    const held = await sync();
    assert.deepEqual(held.report.sync?.leftOut, [{ path: 'eng/notes/draft.md', rules: ['footnote'] }]);
    assert.deepEqual(held.writes, ['POST /pulls']);
    assert.equal(live().some((d) => d.title === 'draft'), false);
    await commit({ 'eng/notes/draft.md': `# Draft\n\nA claim. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.created, ['eng/notes/draft.md']);
    assert.deepEqual(writes, ['CreateDocument', 'PATCH /pulls/1']);
    assert.equal(world.github.pullRequests[0]?.state, 'closed');
    assert.equal(world.github.pullRequests[0]?.merged, false);
    await assertConverged();
  });

  it('a file with a lone + below an item or a tab in its indentation is left out until fix writes it; other files sync', async () => {
    const review = await documentOf('eng/notes/review.md');
    const content = review.content;
    const text = `# Review\n\n- Findings\n  +\n  more of the item\n- Next\n\t- Nested step ${CANARY}\n`;
    await commit({ 'eng/notes/review.md': text, 'combined/guide.md': `# Guide\n\nHow to start, again. ${CANARY}\n` });
    const { result, report, writes, summary } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['UpdateDocument', 'POST /pulls']);
    assert.match((await documentOf('combined/guide.md')).content ?? '', /again/);
    assert.deepEqual(report.sync?.leftOut.find((entry) => entry.path === 'eng/notes/review.md')?.rules, ['plus-line-in-item', 'tab-indentation']);
    assert.match(summary, /^\| `eng\/notes\/review\.md` \| plus-line-in-item, tab-indentation \|$/m);
    assert.equal(review.content, content);

    // What `fix` writes syncs.
    await commit({ 'eng/notes/review.md': fixText(text) });
    const fixed = await sync();
    assert.deepEqual(fixed.writes, ['UpdateDocument', 'PATCH /pulls/1']);
    assert.match(review.content ?? '', /Nested step/);
    assert.equal(fixed.report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/review.md'), false);
  });

  it('L2-13: a synchronized file that gains a footnote is left out and its document stays as it was', async () => {
    const document = await documentOf('eng/notes/review.md');
    const content = document.content;
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings.[^1] ${CANARY}\n\n[^1]: A note.\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // Nothing reaches Linear; the format problems pull request shows the file.
    assert.deepEqual(writes, ['POST /pulls']);
    assert.ok(report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/review.md' && entry.rules.includes('footnote')));
    assert.deepEqual(report.leftOutRules, ['footnote']);
    assert.equal(document.content, content);
    assert.equal(document.trashed, undefined);
    assert.equal((await ids())['eng/notes/review.md']?.id, document.id);
    assert.equal(report.complete, true);
    await assertIdempotent();

    // A run with nothing new still names the files that stay left out, and writes nothing.
    const quiet = await sync();
    assert.deepEqual(quiet.writes, []);
    assert.equal(quiet.report.changed, false);
    assert.equal(quiet.report.writtenDocuments, 0);
    assert.deepEqual(quiet.report.sync?.leftOut, [{ path: 'eng/notes/review.md', rules: ['footnote'] }]);
    assert.deepEqual(quiet.report.leftOutRules, ['footnote']);
    assert.match(quiet.summary, /^\| `eng\/notes\/review\.md` \| footnote \|$/m);
    assert.equal(document.content, content);

    // Fixed again: the same document gets the text.
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings, fixed. ${CANARY}\n` });
    const fixed = await sync();
    assert.deepEqual(fixed.writes, ['UpdateDocument', 'PATCH /pulls/1']);
    assert.match(document.content ?? '', /fixed/);
  });

  it('L2-14: a renamed folder renames every document in it; ids stay', async () => {
    const files = Array.from({ length: 12 }, (_, index) => `eng/notes/topics/topic-${String(index).padStart(2, '0')}.md`);
    await commit(Object.fromEntries(files.map((path, index) => [path, `# Topic ${index}\n\nThe text of topic number ${index}, long enough to be found again. ${CANARY}\n`])));
    assert.equal((await sync()).result.exitCode, 0);
    const before = Object.fromEntries(await Promise.all(files.map(async (path) => [path, (await documentOf(path)).id] as const)));
    await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
    const page = await pageOf('eng/notes/topics');
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The folder's page is renamed; its pages stay under it.
    assert.deepEqual(writes, ['UpdateDocument']);
    assert.equal(page.title, 'subjects');
    assert.equal((await pageOf('eng/notes/subjects')).id, page.id);
    assert.equal(report.sync?.relocated.length, files.length);
    for (const path of files) assert.equal((await documentOf(path.replace('/topics/', '/subjects/'))).id, before[path]);
    await assertTree();
    await assertConverged();
  });

  it('a file moved between folders without a text goes under the new folder\'s page; the old page keeps its other pages', async () => {
    await commit({
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
      'eng/notes/guides/upgrade.md': `# Upgrade\n\nRun the upgrade. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const document = await documentOf('eng/notes/guides/install.md');
    const guides = await pageOf('eng/notes/guides');
    assert.equal(document.parentDocumentId, guides.id);
    await commit({}, [['eng/notes/guides/install.md', 'eng/notes/howto/install.md']]);
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The new folder's page, then the move under it. (A folder whose every file moves is renamed instead: L2-14; an
    // emptied one goes to the trash: L2-05.)
    assert.deepEqual(writes, ['CreateDocument', 'UpdateDocument']);
    assert.deepEqual(report.sync?.relocated, [{ from: 'eng/notes/guides/install.md', to: 'eng/notes/howto/install.md' }]);
    const howto = await pageOf('eng/notes/howto');
    assert.deepEqual([howto.title, howto.parentDocumentId], ['howto', undefined]);
    assert.deepEqual([document.title, document.parentDocumentId, document.trashed], ['install', howto.id, undefined]);
    assert.deepEqual([guides.trashed, (await documentOf('eng/notes/guides/upgrade.md')).parentDocumentId], [undefined, guides.id]);
    await assertTree();
    await assertConverged();
    await assertIdempotent();
  });

  it('a file past the fifth level goes under its fourth folder\'s page, the rest of its path joined into its title', async () => {
    const path = 'eng/notes/a/b/c/d/e/f.md';
    await commit({ [path]: `# Deep\n\nFive folders down. ${CANARY}\n` });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.created, [path]);
    // Four pages, each under the one above it, at the levels one to four.
    let above: string | undefined;
    for (const folder of ['eng/notes/a', 'eng/notes/a/b', 'eng/notes/a/b/c', 'eng/notes/a/b/c/d']) {
      const page = await pageOf(folder);
      assert.deepEqual([page.title, page.parentDocumentId], [folder.slice(folder.lastIndexOf('/') + 1), above], folder);
      above = page.id;
    }
    const document = await documentOf(path);
    assert.deepEqual([document.title, document.parentDocumentId], ['e › f', above]);
    await assertConverged();
    await assertIdempotent();
  });

  it('a five-level tree git moves under a new folder flattens its deepest page first, then moves: nothing waits', async () => {
    const path = 'eng/notes/a/b/c/d/page.md';
    await commit({ [path]: `# Page\n\nFour folders down. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const a = await pageOf('eng/notes/a');
    const c = await pageOf('eng/notes/a/b/c');
    const page = await documentOf(path);

    await commit({}, [['eng/notes/a', 'eng/notes/x/a']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual(moved.report.sync?.failed ?? [], []);
    const x = await pageOf('eng/notes/x');
    const after = await documentOf('eng/notes/x/a/b/c/d/page.md');
    assert.equal(after.id, page.id);
    assert.deepEqual([after.title, after.parentDocumentId], ['d › page', c.id]);
    assert.deepEqual([(await pageOf('eng/notes/x/a')).id, (await pageOf('eng/notes/x/a')).parentDocumentId], [a.id, x.id]);
    await assertTree();
    await assertConverged();
    await assertIdempotent();
  });

  it('a five-level tree with a README git moves to another project under a new folder flattens its deepest page first, then moves', async () => {
    const path = 'eng/notes/a/b/c/d/page.md';
    await commit({ [path]: `# Page\n\nFour folders down. ${CANARY}\n`, 'eng/notes/a/README.md': `# a\n\nWhat a holds. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const a = await documentOf('eng/notes/a/README.md');
    const c = await pageOf('eng/notes/a/b/c');
    const page = await documentOf(path);

    await commit({}, [['eng/notes/a', 'combined/x/a']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual([moved.report.sync?.failed ?? [], moved.report.sync?.skipped ?? []], [[], []]);
    const handbook = (await documentOf('combined/guide.md')).projectId;
    const x = await pageOf('combined/x');
    const after = await documentOf('combined/x/a/b/c/d/page.md');
    assert.deepEqual([after.id, after.title, after.parentDocumentId, after.projectId], [page.id, 'd › page', c.id, handbook]);
    const text = await documentOf('combined/x/a/README.md');
    assert.deepEqual([text.id, text.parentDocumentId, text.projectId], [a.id, x.id, handbook]);
    await assertTree();
    await assertConverged();
    await assertIdempotent();
  });

  it('a folder page renamed in Linear to a name the hooks refuse stays when its folder empties: capture did not take it in', async () => {
    const refused = ['refused', 'name', '5c2e'].join('-');
    await commit({
      '.pre-commit-config.yaml': `${PRE_COMMIT}  - repo: local\n    hooks:\n      - id: name-check\n        alias: security\n        name: Name check\n        entry: node check.mjs\n        language: system\n`,
      'check.mjs': `import {readFileSync} from 'node:fs'; for (const file of process.argv.slice(2)) { const lines = readFileSync(file, 'utf8').split('\\n'); const line = lines.findIndex((text) => text.includes(['refused', 'name', '5c2e'].join('-'))); if (line >= 0) { console.log(file + ':' + (line + 1) + ': ' + lines[line]); process.exitCode = 1; } }\n`,
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
    });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    const pageId = (await pageOf('eng/notes/guides')).id;
    const page = world.linear.documents.find((document) => document.id === pageId)!;
    // Renamed in Linear, its heading with it: still a folder's page, under a name the hooks refuse.
    Object.assign(page, { title: refused, content: `# ${refused}\n`, updatedAt: new Date(Date.now() + 60_000).toISOString() });

    // Its only page goes to the trash in Linear: capture takes the removal in, and git's folder is gone.
    const install = world.linear.documents.find((document) => document.title === 'install' && document.parentDocumentId === pageId)!;
    Object.assign(install, { trashed: true, updatedAt: new Date(Date.now() + 60_000).toISOString() });
    // An unrelated change in git runs the writer.
    await commit({ 'eng/notes/other.md': `# Other\n\nAnother note. ${CANARY}\n` });
    const removed = await sync();
    assert.equal(removed.result.exitCode, 0, removed.result.stderr);
    assert.deepEqual(removed.report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'edited-in-linear' }]);
    const kept = world.linear.documents.find((document) => document.id === page.id)!;
    assert.deepEqual([kept.trashed ?? false, kept.title], [false, refused]);
  });

  it('a five-level tree without READMEs git moves to another project under a new folder flattens its deepest page first, then moves', async () => {
    const path = 'eng/notes/a/b/c/d/page.md';
    await commit({ [path]: `# Page\n\nFour folders down. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const a = await pageOf('eng/notes/a');
    const c = await pageOf('eng/notes/a/b/c');
    const page = await documentOf(path);

    await commit({}, [['eng/notes/a', 'combined/x/a']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual([moved.report.sync?.failed ?? [], moved.report.sync?.skipped ?? []], [[], []]);
    const handbook = (await documentOf('combined/guide.md')).projectId;
    const x = await pageOf('combined/x');
    const after = await documentOf('combined/x/a/b/c/d/page.md');
    assert.deepEqual([after.id, after.title, after.parentDocumentId, after.projectId], [page.id, 'd › page', c.id, handbook]);
    const folder = await pageOf('combined/x/a');
    assert.deepEqual([folder.id, folder.parentDocumentId, folder.projectId], [a.id, x.id, handbook]);
    await assertTree();
    await assertConverged();
    await assertIdempotent();
  });

  /** Trashing a parent archives all its pages; restoring it brings those pages back. */
  function trashFolder(page: FakeDocument) {
    const trashedAt = new Date(Date.now() + 60_000).toISOString();
    const below = new Set([page.id]);
    for (const id of below) {
      for (const document of world.linear.documents) {
        if (document.parentDocumentId === id && document.trashed !== true && document.archivedAt === undefined) below.add(document.id);
      }
    }
    Object.assign(page, { trashed: true, archivedAt: trashedAt, updatedAt: trashedAt });
    for (const document of world.linear.documents) {
      if (document.id !== page.id && below.has(document.id)) Object.assign(document, { archivedAt: trashedAt, archivedWith: page.id });
    }
  }

  for (const [folders, textKind] of [['b', 'README'], ['b/c/d', 'README'], ['b/c/d', 'heading'], ['b/c/d', 'sibling']] as const) {
    it(`keeps one folder page after git moves a trashed folder with ${folders} and ${textKind} text`, async () => {
      const from = 'eng/notes/a';
      const to = 'eng/notes/x/a';
      const path = `${from}/${folders}/page.md`;
      const suffix = textKind === 'sibling' ? '.md' : '/README.md';
      const source = from + suffix;
      const destination = to + suffix;
      const original = textKind === 'heading' ? '# a\n' : `---\nowner: example\n---\n\n# A\n\nThe folder's text. ${CANARY}\n\nCheck the inventory before sending the weekly order.\n\nAsk the site team about any items that have arrived since Monday.\n`;
      const leafText = `# Page\n\nA note in the folder. ${CANARY}\n`;
      await commit({ [source]: original, [path]: leafText });
      assert.equal((await sync()).result.exitCode, 0);
      const a = await documentOf(source);
      const page = await documentOf(path);
      const before = await folderPages();
      const beforeIds = await ids();

      trashFolder(a);
      const moves: Array<[string, string]> = [[from, to]];
      if (textKind === 'sibling') moves.push([source, destination]);
      const edited = textKind === 'sibling' ? original + '\nAn additional paragraph written in git.\n' : original;
      await commit(edited === original ? {} : { [destination]: edited }, moves);

      const restored = await sync();
      assert.equal(restored.result.exitCode, 0, restored.result.stderr);
      assert.deepEqual(restored.report.sync?.failed ?? [], []);
      assert.ok(restored.writes.includes('RestoreDocument'));
      assert.deepEqual(restored.report.sync?.restored, [destination]);
      assert.ok(restored.report.sync?.decided.some(({ path, summary }) => path === destination && summary.code === 'edit-wins-delete'));
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual(next.report.sync?.failed ?? [], []);
      assert.deepEqual(next.report.sync?.conflicts ?? [], []);

      const x = await pageOf('eng/notes/x');
      assert.deepEqual(live().filter((document) => document.parentDocumentId === x.id && document.title === 'a').map((document) => document.id), [a.id], JSON.stringify([restored.report.sync, next.report.sync]));
      assert.equal(next.report.sync?.complete, true);
      const state = await ids();
      assert.equal(state[`${to}/${folders}/page.md`]?.id, page.id);
      assert.deepEqual(
        Object.fromEntries(Object.entries(state).map(([path, { id }]) => [path, id])),
        Object.fromEntries(Object.entries(beforeIds).map(([path, { id }]) => [path === source ? destination : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path, id])),
      );
      const expected = Object.fromEntries(Object.entries(before).flatMap(([folder, entry]) => {
        if (!folder.startsWith(`${from}/`)) return [[folder, entry]];
        const moved = to + folder.slice(from.length);
        return moved === `${to}/b/c/d` ? [] : [[moved, entry]];
      }));
      assert.deepEqual(await folderPages(), { ...expected, 'eng/notes/x': { id: x.id } });
      const leaf = await documentOf(`${to}/${folders}/page.md`);
      const leafParent = await pageOf(folders === 'b' ? `${to}/b` : `${to}/b/c`);
      assert.equal(leaf.parentDocumentId, leafParent.id);
      assert.equal(leaf.archivedAt, undefined);
      await assertTree();
      await assertConverged();
      world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
      assert.equal((await sync()).result.exitCode, 0);
      assert.equal((await sync()).result.exitCode, 0);
      assert.ok(world.github.pullRequests.every((pr) => pr.merged));
      assert.equal(await show(`refs/heads/main:${destination}`), edited);
      await assertIdempotent();
    });
  }

  it('a page renamed in Linear after capture of a restored folder keeps its new title', async () => {
    const path = 'eng/notes/a/b/c/d/page.md';
    await commit({ 'eng/notes/a/README.md': `# a\n\nThe folder's text. ${CANARY}\n`, [path]: `# Page\n\nFour folders down. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const a = await documentOf('eng/notes/a/README.md');
    const page = await documentOf(path);
    trashFolder(a);
    await commit({}, [['eng/notes/a', 'eng/notes/x/a']]);
    const restored = await sync();
    assert.equal(restored.result.exitCode, 0, restored.result.stderr);
    assert.deepEqual(restored.report.sync?.failed ?? [], []);
    afterCapture(() => {
      page.title = 'Renamed';
      touch(page);
    });
    const moved = await sync();
    assert.deepEqual(moved.report.sync?.failed ?? [], []);
    assert.equal(page.title, 'Renamed');
  });

  for (const [label, to] of [['in its project', 'eng/notes/x/y/a'], ['to another project', 'combined/x/y/a']] as const) {
    it(`a five-level tree without READMEs git moves two levels deeper ${label} leaves its gone folders' pages first, then moves`, async () => {
      const path = 'eng/notes/a/b/c/d/page.md';
      await commit({ [path]: `# Page\n\nFour folders down. ${CANARY}\n` });
      assert.equal((await sync()).result.exitCode, 0);
      const a = await pageOf('eng/notes/a');
      const b = await pageOf('eng/notes/a/b');
      const c = await pageOf('eng/notes/a/b/c');
      const d = await pageOf('eng/notes/a/b/c/d');
      const page = await documentOf(path);

      await commit({}, [['eng/notes/a', to]]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.deepEqual([moved.report.sync?.failed ?? [], moved.report.sync?.skipped ?? []], [[], []]);
      // Below the fourth folder the rest of the path joins the title: `c` and `d` hold no page any more.
      const after = await documentOf(`${to}/b/c/d/page.md`);
      assert.deepEqual([after.id, after.title, after.parentDocumentId], [page.id, 'c › d › page', b.id]);
      const folder = await pageOf(to);
      assert.deepEqual([folder.id, folder.parentDocumentId], [a.id, (await pageOf(to.slice(0, -'/a'.length))).id]);
      const gone = world.linear.documents.filter((document) => document.id === c.id || document.id === d.id);
      assert.deepEqual(gone.map((document) => document.trashed === true), [true, true]);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });
  }

  it('a README added to a folder becomes the text of its page; removed while files remain, the page stays with its heading', async () => {
    await commit({ 'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/guides');
    const install = await documentOf('eng/notes/guides/install.md');

    await commit({ 'eng/notes/guides/README.md': `# Guides\n\nHow to do things. ${CANARY}\n` });
    const added = await sync();
    assert.equal(added.result.exitCode, 0, added.result.stderr);
    // The page is the README's document now: its id moves from folders.json to ids.json, and it gets the text.
    assert.equal((await ids())['eng/notes/guides/README.md']?.id, page.id);
    assert.equal((await folderPages())['eng/notes/guides'], undefined);
    assert.match(page.content ?? '', /How to do things\./);
    assert.deepEqual([page.title, page.trashed, install.parentDocumentId], ['guides', undefined, page.id]);
    await assertTree();
    await assertConverged();

    await commit({ 'eng/notes/guides/README.md': null });
    const removed = await sync();
    assert.equal(removed.result.exitCode, 0, removed.result.stderr);
    // Not trashed: its pages stay under it. Its text is the generated heading again, and its id is back in folders.json.
    assert.ok(!removed.writes.includes('TrashDocument'));
    assert.equal((await folderPages())['eng/notes/guides']?.id, page.id);
    assert.equal((await ids())['eng/notes/guides/README.md'], undefined);
    assert.deepEqual([page.content, page.trashed, install.parentDocumentId], ['# guides\n', undefined, page.id]);
    await assertConverged();
    await assertIdempotent();
  });

  it('a removed folder\'s page is not trashed while a page under it stays: its own trash waits', async () => {
    await commit({
      'eng/notes/guides/README.md': `# Guides\n\nHow to do things. ${CANARY}\n`,
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
      'eng/notes/guides/upgrade.md': `# Upgrade\n\nRun the upgrade. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await documentOf('eng/notes/guides/README.md');
    const upgrade = await documentOf('eng/notes/guides/upgrade.md');
    afterCapture(() => { upgrade.content = `# Upgrade\n\nTyped in Linear meanwhile. ${CANARY}`; touch(upgrade); });
    await commit({ 'eng/notes/guides/README.md': null, 'eng/notes/guides/install.md': null, 'eng/notes/guides/upgrade.md': null });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, [
      { path: 'eng/notes/guides/upgrade.md', reason: 'edited-in-linear' },
      { path: 'eng/notes/guides/README.md', reason: 'pages-remain' },
    ]);
    assert.deepEqual(report.sync?.trashed, ['eng/notes/guides/install.md']);
    assert.deepEqual([page.trashed, upgrade.trashed, upgrade.parentDocumentId], [undefined, undefined, page.id]);
  });

  it('a removed folder\'s page someone put a page under after the run listed them is not trashed with it', async () => {
    await commit({
      'eng/notes/guides/README.md': `# Guides\n\nHow to do things. ${CANARY}\n`,
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
      'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await documentOf('eng/notes/guides/README.md');
    const other = await documentOf('eng/notes/other.md');
    await commit({ 'eng/notes/guides/README.md': null, 'eng/notes/guides/install.md': null });
    // Someone moves a page under the folder's page while the run writes, after its listing, before its trash.
    world.linear.beforeQuery = (operation, variables) => {
      if (operation === 'GetDocument' && variables.id === page.id) {
        delete world.linear.beforeQuery;
        other.parentDocumentId = page.id;
      }
    };
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/README.md', reason: 'pages-remain' }]);
    assert.deepEqual([page.trashed, other.trashed], [undefined, undefined]);
  });

  it('a removed leaf document stays when a page moves under it during the write', async () => {
    const guidePath = 'eng/notes/guide.md';
    await commit({
      [guidePath]: `# Guide\n\nHow to do things. ${CANARY}\n`,
      'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const guide = await documentOf(guidePath);
    const other = await documentOf('eng/notes/other.md');
    await commit({ [guidePath]: null });
    world.linear.beforeQuery = (operation, variables) => {
      if (operation !== 'GetDocument' || variables.id !== guide.id) return;
      delete world.linear.beforeQuery;
      other.parentDocumentId = guide.id;
      touch(other);
    };
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(guide.trashed, undefined);
    assert.equal(other.archivedAt, undefined);
    assert.equal(other.parentDocumentId, guide.id);
    assert.ok(!writes.includes('TrashDocument'));
    assert.deepEqual(report.sync?.skipped, [{ path: guidePath, reason: 'pages-remain' }]);
    assert.equal((await ids())[guidePath]?.id, guide.id);

    delete other.parentDocumentId;
    touch(other);
    const retried = await sync();
    assert.equal(retried.result.exitCode, 0, retried.result.stderr);
    assert.deepEqual(retried.report.sync?.trashed, [guidePath]);
    assert.equal(guide.trashed, true);
    assert.equal(other.archivedAt, undefined);
  });

  /** A read of a document's body: by itself, or with others in one request. */
  const readsBody = (call: { operationName?: string; variables?: Record<string, unknown> } | undefined, id: string) =>
    call?.variables?.withContent === true && (call.operationName === 'GetDocument' ? call.variables.id === id : call.operationName === 'GetDocuments' && (call.variables.ids as string[]).includes(id));

  it('removing many documents reads their bodies together and stays within the request budget', async () => {
    const paths = Array.from({ length: 20 }, (_, index) => `eng/notes/note-${String(index).padStart(2, '0')}.md`);
    await commit(Object.fromEntries(paths.map((path, index) => [path, `# Note ${index}\n\nA note. ${CANARY}\n`])));
    assert.equal((await sync()).result.exitCode, 0);
    await commit(Object.fromEntries(paths.map((path) => [path, null])));
    const { result, report, graphql } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.trashed, paths);
    // Each trash: one read right before it, and the trash; the bodies in one request. The end-to-end limit is 2.5 per
    // written document plus 5 per run.
    assert.ok(graphql <= 2.5 * paths.length + 5, `${graphql} requests`);
  });

  it('a removed leaf document trashed in Linear after its body is read counts as gone', async () => {
    const guidePath = 'eng/notes/guide.md';
    await commit({ [guidePath]: `# Guide\n\nHow to do things. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const guide = await documentOf(guidePath);
    await commit({ [guidePath]: null });
    const request = fakeFetch(world);
    fetchOverride = async (input, init) => {
      const response = await request(input, init);
      const call = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) : undefined;
      if (readsBody(call, guide.id)) {
        guide.trashed = true;
        touch(guide);
      }
      return response;
    };
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(!writes.includes('TrashDocument'));
    assert.deepEqual(report.sync?.trashed, [guidePath]);
    assert.deepEqual(report.sync?.skipped, []);
    assert.equal((await ids())[guidePath], undefined);
  });

  it('a removed leaf document stays when a page moves under it after its body is read', async () => {
    const guidePath = 'eng/notes/guide.md';
    await commit({
      [guidePath]: `# Guide\n\nHow to do things. ${CANARY}\n`,
      'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const guide = await documentOf(guidePath);
    const other = await documentOf('eng/notes/other.md');
    await commit({ [guidePath]: null });
    const request = fakeFetch(world);
    fetchOverride = async (input, init) => {
      const response = await request(input, init);
      const call = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) : undefined;
      if (readsBody(call, guide.id)) {
        other.parentDocumentId = guide.id;
        touch(other);
      }
      return response;
    };
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(guide.trashed, undefined);
    assert.equal(other.archivedAt, undefined);
    assert.ok(!writes.includes('TrashDocument'));
    assert.deepEqual(report.sync?.skipped, [{ path: guidePath, reason: 'pages-remain' }]);
  });

  it('a removed folder README stays when a page moves under it after its body is read', async () => {
    const readme = 'eng/notes/guides/README.md';
    const install = 'eng/notes/guides/install.md';
    await commit({
      [readme]: `# Guides\n\nHow to do things. ${CANARY}\n`,
      [install]: `# Install\n\nRun the installer. ${CANARY}\n`,
      'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const guide = await documentOf(readme);
    const other = await documentOf('eng/notes/other.md');
    await commit({ [readme]: null, [install]: null });
    const request = fakeFetch(world);
    fetchOverride = async (input, init) => {
      const response = await request(input, init);
      const call = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) : undefined;
      if (readsBody(call, guide.id)) {
        other.parentDocumentId = guide.id;
        touch(other);
      }
      return response;
    };
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(guide.trashed, undefined);
    assert.equal(other.archivedAt, undefined);
    assert.deepEqual(report.sync?.skipped, [{ path: readme, reason: 'pages-remain' }]);
  });

  it('a removed generated page stays when a page moves under it during cleanup', async () => {
    await commit({
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
      'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const guide = await pageOf('eng/notes/guides');
    const other = await documentOf('eng/notes/other.md');
    await commit({ 'eng/notes/guides/install.md': null });
    world.linear.beforeQuery = (operation, variables) => {
      if (operation !== 'GetDocument' || variables.id !== guide.id) return;
      delete world.linear.beforeQuery;
      other.parentDocumentId = guide.id;
      touch(other);
    };
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.complete, true);
    assert.equal(guide.trashed, undefined);
    assert.equal(other.archivedAt, undefined);
    assert.equal(other.parentDocumentId, guide.id);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'pages-remain' }]);
    assert.deepEqual(report.sync?.trashed, ['eng/notes/guides/install.md']);
    assert.equal((await folderPages())['eng/notes/guides']?.id, guide.id);
  });

  for (const restored of [false, true]) {
    it(`a removed generated page reports a ${restored ? 'restored' : 'moved'} child seen during cleanup`, async () => {
      const installPath = 'eng/notes/guides/install.md';
      await commit({
        [installPath]: `# Install\n\nRun the installer. ${CANARY}\n`,
        'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n`,
      });
      assert.equal((await sync()).result.exitCode, 0);
      const guide = await pageOf('eng/notes/guides');
      const install = await documentOf(installPath);
      const child = restored ? install : await documentOf('eng/notes/other.md');
      await commit({ [installPath]: null });
      world.linear.beforeQuery = (operation) => {
        if (operation !== 'ListDocuments' || !install.trashed) return;
        delete world.linear.beforeQuery;
        delete child.trashed;
        delete child.archivedAt;
        child.parentDocumentId = guide.id;
        touch(child);
      };
      const { result, report } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(guide.trashed, undefined);
      assert.equal(child.archivedAt, undefined);
      assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'pages-remain' }]);
    });
  }

  it('a removed folder\'s page someone wrote in since it was made stays, for capture to take in', async () => {
    await commit({ 'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/guides');
    afterCapture(() => { page.content = `# guides\n\nNotes typed in Linear. ${CANARY}`; touch(page); });
    await commit({ 'eng/notes/guides/install.md': null });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.trashed, ['eng/notes/guides/install.md']);
    assert.equal(page.trashed, undefined);
    assert.equal((await folderPages())['eng/notes/guides']?.id, page.id);
  });

  describe('a file git renames to its folder\'s README', () => {
    /** `overview.md` and `install.md` in `guides`, synced: the folder's generated page and overview's document. */
    async function seed() {
      await commit({
        'eng/notes/guides/overview.md': `# Overview\n\nWhat the guides cover. ${CANARY}\n`,
        'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
      });
      assert.equal((await sync()).result.exitCode, 0);
      return { page: await pageOf('eng/notes/guides'), overview: await documentOf('eng/notes/guides/overview.md'), install: await documentOf('eng/notes/guides/install.md') };
    }

    /** Runs until one completes; at most three. */
    async function settleRuns() {
      const runs = [];
      for (let run = 0; run < 3; run += 1) {
        const ran = await sync();
        assert.ok(ran.result.exitCode === 0 || ran.result.exitCode === INCOMPLETE_EXIT_CODE, ran.result.stderr);
        assert.deepEqual(ran.report.sync?.failed ?? [], []);
        runs.push(ran);
        if (ran.report.complete) return runs;
      }
      assert.fail('the runs did not complete');
    }

    /** Runs until one writes nothing and records nothing, merging the sync's pull requests; at most six. */
    async function settleQuiet() {
      world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
      const trail: string[] = [];
      for (let run = 0; ; run += 1) {
        const ran = await sync();
        assert.equal(ran.result.exitCode, 0, ran.result.stderr);
        trail.push(JSON.stringify([ran.writes, ran.report.changed, ran.report.sync?.skipped]));
        if (ran.writes.length === 0 && !ran.report.changed) return;
        assert.ok(run < 5, trail.join(' | '));
      }
    }

    /** The folder has one live page, the README's document: the generated page is in the trash and out of the record. */
    async function assertOnePage(page: FakeDocument, overview: FakeDocument) {
      assert.equal((await ids())['eng/notes/guides/README.md']?.id, overview.id);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      assert.equal(page.trashed, true);
      assert.deepEqual(live().filter((document) => document.title === 'guides').map((document) => document.id), [overview.id]);
      assert.deepEqual([overview.title, overview.parentDocumentId ?? null], ['guides', null]);
    }

    it('the README\'s document becomes the folder\'s page and the generated page goes to the trash', async () => {
      const { page, overview, install } = await seed();
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      const [first] = await settleRuns();
      assert.ok(first!.report.sync?.trashed.includes('eng/notes/guides/'), JSON.stringify(first!.report.sync?.trashed));
      await assertOnePage(page, overview);
      assert.equal(install.parentDocumentId, overview.id);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });

    it('with other files added in the same change, those go under the README\'s document too', async () => {
      const { page, overview, install } = await seed();
      await commit({
        'eng/notes/guides/upgrade.md': `# Upgrade\n\nRun the upgrade. ${CANARY}\n`,
        'eng/notes/guides/advanced/tuning.md': `# Tuning\n\nTune it. ${CANARY}\n`,
      }, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      await settleRuns();
      await assertOnePage(page, overview);
      const upgrade = await documentOf('eng/notes/guides/upgrade.md');
      const advanced = await pageOf('eng/notes/guides/advanced');
      assert.deepEqual([install.parentDocumentId, upgrade.parentDocumentId, advanced.parentDocumentId], [overview.id, overview.id, overview.id]);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });

    it('a refused trash of the generated page is taken up by the next run, though git has nothing new', async () => {
      const { page, overview } = await seed();
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      world.linear.writes.reject = (name) => name === 'TrashDocument';
      const refused = await sync();
      delete world.linear.writes.reject;
      assert.notEqual(refused.report.complete, true);
      assert.equal(page.trashed, undefined);
      await settleRuns();
      await assertOnePage(page, overview);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });

    it('a refused move of a page under the README\'s document is retried; git sees no rename', async () => {
      const { page, overview, install } = await seed();
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      let refused = false;
      world.linear.writes.reject = (operation, variables) => {
        if (refused || operation !== 'UpdateDocument' || variables.id !== install.id) return false;
        refused = true;
        return true;
      };
      const once = await sync();
      delete world.linear.writes.reject;
      assert.ok(refused);
      assert.notEqual(once.report.complete, true);
      assert.deepEqual([install.parentDocumentId, page.trashed], [page.id, undefined]);
      await settleRuns();
      await assertOnePage(page, overview);
      assert.equal(install.parentDocumentId, overview.id);
      assert.deepEqual(world.github.pullRequests, []);
      assert.equal((await documentOf('eng/notes/guides/install.md')).id, install.id);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });

    it('the generated page is kept when someone puts a page under it while the run reads it', async () => {
      const { page } = await seed();
      await commit({ 'eng/notes/other.md': `# Other\n\nElsewhere. ${CANARY}\n` }, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== page.id) return;
        delete world.linear.beforeQuery;
        const other = live().find((document) => document.title === 'other');
        assert.ok(other !== undefined);
        other.parentDocumentId = page.id;
      };
      const { result, report } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'pages-remain' }]);
      assert.equal(page.trashed, undefined);
      assert.equal((await folderPages())['eng/notes/guides']?.id, page.id);
      // The next capture takes the move in (the page's file goes into the folder), and the runs after it move the page
      // under the README's document and trash the old page.
      await settleQuiet();
      const other = await documentOf('eng/notes/guides/other.md');
      assert.equal(other.parentDocumentId, (await documentOf('eng/notes/guides/README.md')).id);
      assert.equal(page.trashed, true);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    });

    it('the generated page is kept when someone moves a page back under it, after the run moved that page away', async () => {
      const { page, install } = await seed();
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== page.id) return;
        delete world.linear.beforeQuery;
        install.parentDocumentId = page.id;
      };
      const { result, report } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'pages-remain' }]);
      assert.deepEqual([page.trashed, install.trashed, install.archivedAt ?? null], [undefined, undefined, null]);
    });

    it('a generated page renamed in Linear since the capture, its heading with it, stays, reported edited in Linear', async () => {
      const { page } = await seed();
      afterCapture(() => { page.title = 'Archive'; page.content = '# Archive\n'; touch(page); });
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      const { result, report } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'edited-in-linear' }]);
      assert.equal(page.trashed, undefined);
      await settleQuiet();
      // The next capture reads it as a folder of its own name, with nothing in it: it stays, git gets no file.
      assert.equal(page.trashed, undefined);
      assert.equal(page.title, 'Archive');
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      assert.equal((await ids())['eng/notes/guides/README.md']?.id, (await documentOf('eng/notes/guides/README.md')).id);
      assert.ok(!Object.keys(await ids()).some((path) => path.includes('Archive')));
      await assertIdempotent();
    });

    it('a generated page someone wrote in since it was made stays, reported edited in Linear', async () => {
      const { page, overview, install } = await seed();
      afterCapture(() => { page.content = `# guides\n\nNotes typed in Linear. ${CANARY}`; touch(page); });
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      const { result, report } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/', reason: 'edited-in-linear' }]);
      assert.equal(page.trashed, undefined);
      assert.match(page.content ?? '', /Notes typed in Linear\./);
      // The folder's files still go under the README's document.
      assert.equal((await ids())['eng/notes/guides/README.md']?.id, overview.id);
      assert.equal(install.parentDocumentId, overview.id);
      // The next capture takes the page's text into git, as a file of its own (two pages titled `guides` collide), and
      // the folder's record goes: no text is lost, and nothing waits.
      await settleQuiet();
      assert.equal(page.trashed, undefined);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      const recorded = Object.entries(await ids());
      for (const document of [page, overview, install]) assert.ok(recorded.some(([, entry]) => entry.id === document.id), `${document.title}: no file`);
      const tracked = await rev('refs/heads/main');
      const [captured] = recorded.find(([, entry]) => entry.id === page.id) as [string, IdEntry];
      assert.match(await show(`${tracked}:${captured}`), /Notes typed in Linear\./);
      // The person's page keeps its title beside the folder's: two pages `guides` until a person renames one.
      assert.deepEqual(live().filter((document) => document.title === 'guides').map((document) => document.id).sort(), [page.id, overview.id].sort());
      await assertIdempotent();
    });
  });

  it('a folder git moves to another project with its README keeps its page: no second page is made', async () => {
    await commit({
      'eng/notes/guides/README.md': `# Guides\n\nHow to do things. ${CANARY}\n`,
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await documentOf('eng/notes/guides/README.md');
    const install = await documentOf('eng/notes/guides/install.md');
    const before = world.linear.documents.length;
    await commit({}, [['eng/notes/guides', 'combined/guides']]);
    const { result, writes, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(!writes.includes('CreateDocument'), writes.join(', '));
    assert.equal(world.linear.documents.length, before);
    assert.equal((await documentOf('combined/guides/README.md')).id, page.id);
    assert.deepEqual([page.projectId, page.parentDocumentId ?? null], [install.projectId, null]);
    assert.equal(install.parentDocumentId, page.id);
    await assertTree();
    await assertConverged();
  });

  it('a folder without a README that git moves to another project takes its page there: no second page is made', async () => {
    await commit({ 'eng/notes/topics/one.md': `# One\n\nThe first topic. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/topics');
    const one = await documentOf('eng/notes/topics/one.md');
    const before = world.linear.documents.length;
    await commit({}, [['eng/notes/topics', 'combined/topics']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.equal(world.linear.documents.length, before);
    assert.equal((await folderPages())['combined/topics']?.id, page.id);
    const handbook = (await documentOf('combined/guide.md')).projectId;
    assert.deepEqual([page.projectId, page.parentDocumentId ?? null, page.title], [handbook, null, 'topics']);
    assert.deepEqual([one.projectId, one.parentDocumentId], [handbook, page.id]);
    await assertTree();
    await assertConverged();
  });

  it('a folder without a README that git moves to another project with a new README takes its page there and fills it', async () => {
    await commit({ 'eng/notes/topics/one.md': `# One\n\nThe first topic. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/topics');
    const before = world.linear.documents.length;
    await commit({ 'combined/topics/README.md': `# topics\n\nWhat the topics cover. ${CANARY}\n` }, [['eng/notes/topics', 'combined/topics']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual(moved.report.sync?.skipped ?? [], []);
    assert.equal(world.linear.documents.length, before);
    const handbook = (await documentOf('combined/guide.md')).projectId;
    const filled = await documentOf('combined/topics/README.md');
    assert.deepEqual([filled.id, filled.projectId, filled.parentDocumentId ?? null], [page.id, handbook, null]);
    assert.match(filled.content ?? '', /What the topics cover/);
    await assertTree();
    await assertConverged();
  });

  it('a folder whose README is left out gets a page with only its heading; its files go under it', async () => {
    await commit({
      'eng/notes/guides/README.md': `# Guides\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n`,
      'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n`,
    });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/guides/README.md'));
    const page = await pageOf('eng/notes/guides');
    assert.deepEqual([page.title, page.content], ['guides', '# guides\n']);
    assert.equal((await documentOf('eng/notes/guides/install.md')).parentDocumentId, page.id);
    assert.equal((await ids())['eng/notes/guides/README.md'], undefined);
  });

  it('a file git renames whose document was moved under another page in Linear since the capture is not written', async () => {
    await commit({ 'eng/notes/guides/install.md': `# Install\n\nRun the installer. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const install = await documentOf('eng/notes/guides/install.md');
    afterCapture(() => { delete install.parentDocumentId; touch(install); });
    await commit({}, [['eng/notes/guides/install.md', 'eng/notes/guides/setup.md']]);
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/guides/setup.md', reason: 'edited-in-linear' }]);
    assert.deepEqual([install.title, install.parentDocumentId], ['install', undefined]);
  });

  /** Enough text that git still sees the changed README as moved. */
  const INNER_TEXT = 'Every page about the inner workings lives here, with the steps to follow and the reasons behind them.';

  it('a folder with a README moved to the top of its zone moves its page there, and takes the README\'s new text', async () => {
    await commit({
      'eng/notes/outer/inner/README.md': `# Inner\n\n${INNER_TEXT}\n\nThe inner folder. ${CANARY}\n`,
      'eng/notes/outer/inner/one.md': `# One\n\nThe first. ${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const inner = await documentOf('eng/notes/outer/inner/README.md');
    await commit({ 'eng/notes/inner/README.md': `# Inner\n\n${INNER_TEXT}\n\nThe inner folder, moved up. ${CANARY}\n` }, [['eng/notes/outer/inner', 'eng/notes/inner']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual(moved.report.sync?.skipped, []);
    assert.equal(inner.parentDocumentId ?? null, null);
    assert.match(inner.content ?? '', /moved up/);
    assert.equal((await ids())['eng/notes/inner/README.md']?.id, inner.id);
    await assertTree();
    await assertConverged();
  });

  it('a renamed folder without a README renames its page, whose heading follows; the next runs keep it a folder', async () => {
    await commit({ 'eng/notes/topics/one.md': `# One\n\nThe first topic. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/topics');
    await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
    const renamed = await sync();
    assert.equal(renamed.result.exitCode, 0, renamed.result.stderr);
    assert.deepEqual([page.title, page.content], ['subjects', '# subjects\n']);
    assert.equal((await folderPages())['eng/notes/subjects']?.id, page.id);
    // Capture still reads the page as a folder without a text: no README comes back to git.
    await assertTree();
    await assertConverged();
    assert.equal(await fixture.remote.text(['ls-tree', '--name-only', 'refs/heads/main', 'eng/notes/subjects/README.md']), '');
  });

  it('a removed tree of folders without READMEs sends every folder page to the trash in one run, deepest first', async () => {
    await commit({ 'eng/notes/deep/er/est/leaf.md': `# Leaf\n\nAt the bottom. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const pages = [await pageOf('eng/notes/deep'), await pageOf('eng/notes/deep/er'), await pageOf('eng/notes/deep/er/est')];
    await commit({ 'eng/notes/deep/er/est/leaf.md': null });
    const removed = await sync();
    assert.equal(removed.result.exitCode, 0, removed.result.stderr);
    assert.deepEqual(pages.map((document) => document.trashed === true), [true, true, true]);
    assert.deepEqual(Object.keys(await folderPages()).filter((folder) => folder.startsWith('eng/notes/deep')), []);
    await assertTree();
    await assertConverged();
  });

  it('a folder page whose trash fails is trashed by a later run though git has nothing new', async () => {
    await commit({ 'eng/notes/gone/one.md': `# One\n\nSoon removed. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/gone');
    world.linear.writes.reject = (operation, variables) => operation === 'TrashDocument' && variables.id === page.id;
    await commit({ 'eng/notes/gone/one.md': null });
    const failed = await sync();
    delete world.linear.writes.reject;
    assert.equal(failed.report.complete, false);
    assert.notEqual(page.trashed, true);
    const retried = await sync();
    assert.equal(retried.result.exitCode, 0, retried.result.stderr);
    assert.equal(page.trashed, true);
    assert.equal((await folderPages())['eng/notes/gone'], undefined);
    await assertTree();
    await assertConverged();
  });

  describe('the life of a folder page', () => {
    const file = (title: string) => `# ${title}\n\nThe text of ${title}, long enough to be found again after a move. ${CANARY}\n`;
    const readme = (title: string) => `# ${title}\n\nWhat the ${title} folder holds, long enough to be found again after a move. ${CANARY}\n`;
    const settled = async () => {
      await assertTree();
      await assertConverged();
      await assertIdempotent();
    };

    /** Runs until one writes nothing, opens or merges no pull request and records nothing new. */
    const settle = async () => {
      world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
      for (let run = 0; run < 6; run += 1) {
        const before = await rev('refs/mdbisync/linear');
        const pulls = world.github.pullRequests.length;
        const result = await sync();
        assert.ok(result.result.exitCode === 0 || result.result.exitCode === INCOMPLETE_EXIT_CODE, result.result.stderr);
        if (result.writes.length === 0 && result.report.complete && world.github.pullRequests.length === pulls && (await rev('refs/mdbisync/linear')) === before) return;
      }
      assert.fail('the runs did not settle');
    };
    /** Answers a request of an operation (for a document, or the nth one) as rate limited: the run stops there. */
    const stopAt = (operation: string, id: string | number) => {
      const request = fakeFetch(world);
      let stopped = false;
      let seen = 0;
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; ids?: string[] } } : undefined;
        if (!stopped && body?.operationName === operation && (typeof id === 'number' ? (seen += 1) === id : body.variables?.id === id || body.variables?.ids?.includes(id) === true)) {
          stopped = true;
          return new Response(JSON.stringify({ errors: [{ message: 'Limited', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers: { 'retry-after': '120' } });
        }
        return request(input, init);
      };
    };

    for (const title of ['Notes', '']) {
      it(`a plain git move keeps ${title === '' ? 'an empty Linear title' : 'the Linear title behind a collision suffix'}`, async () => {
        const originalPath = 'eng/notes/Notes.md';
        await commit({ [originalPath]: file('Notes') });
        assert.equal((await sync()).result.exitCode, 0);
        const original = await documentOf(originalPath);
        assert.ok(original.projectId !== undefined);
        const now = new Date().toISOString();
        const document = { id: 'moved-page', title, projectId: original.projectId, createdAt: now, updatedAt: now, content: file('Review notes') };
        world.linear.documents.push(document);
        await settle();
        const from = Object.entries(await ids()).find(([, entry]) => entry.id === document.id)?.[0];
        assert.ok(from !== undefined);
        assert.match(from, title === '' ? /^eng\/notes\/Untitled\.md$/ : /^eng\/notes\/Notes~[0-9a-f]{12}\.md$/);
        const to = `${title === '' ? 'combined' : 'eng/notes/archive'}/${posix.basename(from)}`;
        const before = await show(`refs/heads/main:${from}`);

        await commit({}, [[from, to]]);
        const moved = await sync();
        assert.equal(moved.result.exitCode, 0, moved.result.stderr);
        assert.equal(document.title, title);
        assert.equal((await ids())[to]?.id, document.id);
        const relocated = await documentOf(to);
        if (title === '') assert.equal(relocated.projectId, (await documentOf('combined/guide.md')).projectId);
        else assert.equal(relocated.parentDocumentId, (await pageOf('eng/notes/archive')).id);
        await settle();
        assert.equal(await show(`refs/heads/main:${to}`), before);
      });
    }

    it('a move from the repository root keeps a cleared title when decoding its filename differently', async () => {
      const from = '%2Ddraft.md';
      const to = `archive/${from}`;
      await fixture.cleanup();
      await seedWorld({
        '.pre-commit-config.yaml': PRE_COMMIT,
        'README.md': '---\nlinear-team: ENG\nlinear-project: Field notes\n---\n',
        [from]: file('Draft'),
      });
      const document = await documentOf(from);
      assert.equal(document.title, '-draft');
      document.title = '';
      touch(document);
      await settle();
      assert.equal((await ids())[from]?.id, document.id);
      await commit({}, [[from, to]]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal(document.title, '');
      assert.equal((await ids())[to]?.id, document.id);
      await commit({}, [[to, from]]);
      const returned = await sync();
      assert.equal(returned.result.exitCode, 0, returned.result.stderr);
      assert.equal(document.title, '');
      await commit({}, [[from, 'draft.md']]);
      const renamed = await sync();
      assert.equal(renamed.result.exitCode, 0, renamed.result.stderr);
      assert.equal(document.title, 'draft');
      assert.equal((await ids())['draft.md']?.id, document.id);
    });

    it('a depth-adjusted move keeps a cleared title when placement has to move the file first', async () => {
      const from = 'eng/notes/a/b/c/d/page.md';
      const to = 'eng/notes/x/a/b/c/page.md';
      await commit({ [from]: file('Page'), 'eng/notes/a/README.md': readme('a'), 'eng/notes/a/b/c/d/stay.md': file('Stay') });
      await settle();
      const document = await documentOf(from);
      document.title = '';
      touch(document);
      await settle();
      await commit({}, [['eng/notes/a', 'eng/notes/x/a'], ['eng/notes/x/a/b/c/d/page.md', to]]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal(document.title, '');
      assert.equal((await ids())[to]?.id, document.id);
    });

    it('a collision-suffixed folder with a README keeps its page title when moved across projects', async () => {
      await commit({ 'eng/notes/guides/one.md': file('First guide') });
      assert.equal((await sync()).result.exitCode, 0);
      const projectId = (await pageOf('eng/notes/guides')).projectId as string;
      const now = new Date().toISOString();
      const page = { id: 'other-guide', title: 'guides', projectId, createdAt: now, updatedAt: now, content: file('Other guide') };
      world.linear.documents.push(page, { id: 'other-guide-child', title: 'details', projectId, parentDocumentId: page.id, createdAt: now, updatedAt: now, content: file('Details') });
      await settle();
      const path = Object.entries(await ids()).find(([, entry]) => entry.id === page.id)?.[0];
      assert.ok(path !== undefined);
      assert.match(path, /^eng\/notes\/guides~[0-9a-f]{12}\/README\.md$/);
      const folder = posix.dirname(path);
      const to = `combined/${posix.basename(folder)}`;
      await commit({}, [[folder, to]]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal(page.title, 'guides');
      assert.equal(page.projectId, (await documentOf('combined/guide.md')).projectId);
      assert.equal((await ids())[`${to}/README.md`]?.id, page.id);
    });

    it('a folder page moved out of the synchronized projects is never moved back in: its files wait', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
      afterCapture(() => {
        page.projectId = 'project-archive';
        touch(page);
      });
      const refused = await sync();
      assert.equal(page.projectId, 'project-archive');
      assert.equal(page.title, 'topics');
      assert.equal(refused.report.complete, false);
      assert.deepEqual(refused.report.sync?.failed, [{ path: 'eng/notes/subjects', operation: 'CreateDocument', error: 'the page kept for eng/notes/subjects is outside the synchronized projects and teams' }]);
      assert.match(refused.summary, /the page kept for eng\/notes\/subjects is outside the synchronized projects and teams/);
      assert.ok(refused.report.sync?.skipped.some((entry) => entry.path === 'eng/notes/subjects/one.md' && entry.reason === 'parent-waiting'));
    });

    // `reserved-ids.json` is not signed: someone who can push the state refs may name any document's id for a new file.
    // The pass refuses a reserved folder page outside the synchronized places; the folder's text file, a sibling
    // `guide.md` that is not under the folder, must not fill that document either.
    it('a reserved id outside the synchronized places is never filled with a folder\'s sibling text', async () => {
      const foreign = { id: 'doc-foreign', title: 'Foreign', projectId: 'project-archive', createdAt: '2026-01-03T00:00:00.000Z', content: '# Foreign\n' };
      world.linear.documents.push(foreign);
      const entries = JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>;
      const parent = await rev('refs/mdbisync/ids');
      const forged = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
        changes: new Map([['reserved-ids.json', JSON.stringify({ ...entries, 'eng/notes/guide.md': foreign.id }, null, 2) + '\n']]), message: 'Reserve an id' });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', forged]);
      await commit({ 'eng/notes/guide.md': file('guide'), 'eng/notes/guide/one.md': file('one') });
      const refused = await sync();
      assert.equal(foreign.content, '# Foreign\n');
      assert.equal(refused.report.complete, false);
      assert.ok(refused.report.sync?.failed.some((entry) => entry.path === 'eng/notes/guide' && /outside the synchronized projects and teams/.test(entry.error)), JSON.stringify(refused.report.sync?.failed));
      assert.ok(refused.report.sync?.skipped.some((entry) => entry.path === 'eng/notes/guide.md' && entry.reason === 'parent-waiting'), JSON.stringify(refused.report.sync?.skipped));
    });

    it('a folder page the pass carried to another project and someone moved on from there is not filled with its new text', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const other = (await documentOf('combined/README.md')).projectId as string;
      assert.ok(other !== page.projectId);
      await commit({ 'combined/topics/README.md': readme('topics') }, [['eng/notes/topics/one.md', 'combined/topics/one.md']]);
      // Once the pass carried the page over, someone moves it on to a project the sync does not hold.
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== page.id || page.projectId !== other) return;
        delete world.linear.beforeQuery;
        page.projectId = 'project-archive';
        touch(page);
      };
      const run = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.projectId, 'project-archive');
      assert.equal(page.content, '# topics\n');
      assert.ok(run.report.sync?.skipped.some((entry) => entry.path === 'combined/topics/README.md' && entry.reason === 'edited-in-linear'), JSON.stringify(run.report.sync?.skipped));
    });

    // Inside the synchronized places too: a reserved id another folder's page holds is not the new folder's.
    it('a reserved id another folder\'s page holds does not make that page the new folder\'s', async () => {
      await commit({ 'eng/notes/other/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const other = await pageOf('eng/notes/other');
      const entries = JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>;
      const parent = await rev('refs/mdbisync/ids');
      const forged = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
        changes: new Map([['reserved-ids.json', JSON.stringify({ ...entries, 'eng/notes/guide.md': other.id }, null, 2) + '\n']]), message: 'Reserve an id' });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', forged]);
      await commit({ 'eng/notes/guide.md': file('guide'), 'eng/notes/guide/one.md': file('one') });
      const run = await sync();
      assert.equal(run.result.exitCode, 0, run.result.stderr);
      assert.deepEqual([other.title, other.content, other.trashed], ['other', '# other\n', undefined]);
      assert.equal((await folderPages())['eng/notes/other']?.id, other.id);
      const guide = await documentOf('eng/notes/guide.md');
      assert.ok(guide.id !== other.id);
      assert.equal((await documentOf('eng/notes/guide/one.md')).parentDocumentId, guide.id);
    });

    it('one reserved id for two new folders\' texts makes neither the other\'s page', async () => {
      await commit({ 'eng/notes/other/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const projectId = (await pageOf('eng/notes/other')).projectId as string;
      // A page the record does not name yet: an earlier run made it for one of the texts and stopped.
      const made = { id: 'doc-made', title: 'alpha', projectId, createdAt: '2026-01-03T00:00:00.000Z', content: '# alpha\n' };
      const entries = JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>;
      const parent = await rev('refs/mdbisync/ids');
      const forged = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
        changes: new Map([['reserved-ids.json', JSON.stringify({ ...entries, 'eng/notes/alpha.md': made.id, 'eng/notes/beta.md': made.id }, null, 2) + '\n']]), message: 'Reserve an id twice' });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', forged]);
      await commit({ 'eng/notes/alpha.md': file('alpha'), 'eng/notes/alpha/one.md': file('one'), 'eng/notes/beta.md': file('beta'), 'eng/notes/beta/three.md': file('three') });
      afterCapture(() => world.linear.documents.push(made));
      await sync();
      assert.deepEqual([made.title, made.content], ['alpha', '# alpha\n']);
      const alpha = await documentOf('eng/notes/alpha.md');
      const beta = await documentOf('eng/notes/beta.md');
      assert.ok(alpha.id !== made.id && beta.id !== made.id && alpha.id !== beta.id);
    });

    it('a folder page moved to another project after the run listed it stays there: the pass holds its move', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one'), 'eng/notes/archive/old.md': file('old') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const other = (await documentOf('combined/README.md')).projectId as string;
      assert.ok(other !== page.projectId);
      await commit({}, [['eng/notes/topics', 'eng/notes/archive/topics']]);
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== page.id) return;
        delete world.linear.beforeQuery;
        page.projectId = other;
        touch(page);
      };
      const held = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.projectId, other);
      assert.equal(page.parentDocumentId ?? null, null);
      assert.equal(held.report.complete, false);
      assert.deepEqual(held.report.sync?.skipped, [{ path: 'eng/notes/archive/topics', reason: 'edited-in-linear' }, { path: 'eng/notes/archive/topics/one.md', reason: 'parent-waiting' }]);
    });

    it('a folder page renamed in Linear after capture keeps its title when git moves its folder to another project', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const projectId = page.projectId;
      await commit({}, [['eng/notes/topics', 'combined/topics']]);
      afterCapture(() => {
        page.title = 'Subjects';
        page.content = '# Subjects\n';
        touch(page);
      });
      const held = await sync();
      assert.equal(page.title, 'Subjects');
      assert.equal(page.projectId, projectId);
      assert.equal(held.report.complete, false);
      assert.deepEqual(held.report.sync?.skipped, [{ path: 'combined/topics', reason: 'edited-in-linear' }, { path: 'combined/topics/one.md', reason: 'parent-waiting' }]);
    });

    it('a folder page moved out of the synchronized projects after the run listed it is not pulled back when git moves its folder', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'combined/topics']]);
      afterCapture(() => {
        world.linear.beforeQuery = (operation, variables) => {
          if (operation !== 'GetDocument' || variables.id !== page.id) return;
          delete world.linear.beforeQuery;
          page.projectId = 'project-archive';
          touch(page);
        };
      });
      const held = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.projectId, 'project-archive');
      assert.equal(page.title, 'topics');
      assert.equal(held.report.complete, false);
      assert.deepEqual(held.report.sync?.skipped, [{ path: 'combined/topics', reason: 'edited-in-linear' }, { path: 'combined/topics/one.md', reason: 'parent-waiting' }]);
    });

    it('the page of a removed folder moved in Linear after capture is not trashed', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const other = (await documentOf('combined/README.md')).projectId as string;
      await commit({ 'eng/notes/topics/one.md': null });
      afterCapture(() => {
        page.projectId = other;
        touch(page);
      });
      const kept = await sync();
      assert.equal(page.trashed ?? false, false);
      assert.equal(page.projectId, other);
      assert.ok(kept.report.sync?.skipped.some((entry) => entry.path === 'eng/notes/topics/' && entry.reason === 'edited-in-linear'), JSON.stringify(kept.report.sync?.skipped));
    });

    it('the page of a removed folder moved out of the synchronized projects after the cleanup listing is not trashed', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({ 'eng/notes/topics/one.md': null });
      afterCapture(() => {
        world.linear.beforeQuery = (operation, variables) => {
          if (operation !== 'GetDocument' || variables.id !== page.id) return;
          delete world.linear.beforeQuery;
          page.projectId = 'project-archive';
          touch(page);
        };
      });
      const kept = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.trashed ?? false, false);
      assert.equal(page.projectId, 'project-archive');
      assert.ok(kept.report.sync?.skipped.some((entry) => entry.path === 'eng/notes/topics/' && entry.reason === 'edited-in-linear'), JSON.stringify(kept.report.sync?.skipped));
    });

    it('a README added to a folder whose page moved out of the synchronized projects is not written there', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const heading = page.content;
      await commit({ 'eng/notes/topics/README.md': readme('topics') });
      afterCapture(() => {
        world.linear.beforeQuery = (operation, variables) => {
          if (operation !== 'GetDocument' || variables.id !== page.id) return;
          delete world.linear.beforeQuery;
          page.projectId = 'project-archive';
          touch(page);
        };
      });
      const held = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.projectId, 'project-archive');
      assert.equal(page.content, heading);
      assert.ok(held.report.sync?.skipped.some((entry) => entry.path === 'eng/notes/topics/README.md' && entry.reason === 'edited-in-linear'), JSON.stringify(held.report.sync?.skipped));
    });

    it('the page made for a folder whose README is left out is the folder\'s page: a rename renames it', async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, 'eng/notes/guides/one.md': file('one') });
      const first = await sync();
      assert.deepEqual(first.report.sync?.leftOutAtWrite.map((entry) => entry.path), ['eng/notes/guides/README.md']);
      const page = await pageOf('eng/notes/guides');
      assert.equal(page.content, '# guides\n');
      await commit({}, [['eng/notes/guides', 'eng/notes/subjects']]);
      await sync();
      assert.equal(page.title, 'subjects');
      assert.equal((await folderPages())['eng/notes/subjects']?.id, page.id);
      assert.deepEqual(live().filter((d) => d.title === 'guides' || d.title === 'subjects').map((d) => d.id), [page.id]);
      assert.equal((await documentOf('eng/notes/subjects/one.md')).parentDocumentId, page.id);
    });

    // Left out at write (an image over the upload limit) or by the merge itself (a footnote, which Linear cannot hold).
    for (const [kind, gits, resolvedLeftOut] of [
      ['left out at write', `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, `# Guides\n\nResolved, still left out.\n\n![Big](../../media/big.png)\n\n${CANARY}\n`],
      ['left out by the merge', `# Guides\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n`, `# Guides\n\nResolved, still left out.[^1] ${CANARY}\n\n[^1]: A source.\n`],
    ] as const) {
      it(`the page of a folder whose README ${kind} holds a conflict shows the conflict mark until git's text has none`, async () => {
        await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
        await commit({ 'eng/notes/guides/README.md': gits, 'eng/notes/guides/one.md': file('one') });
        assert.equal((await sync()).result.exitCode, 0);
        const page = await pageOf('eng/notes/guides');
        page.icon = 'Fire';
        page.color = '#123456';
        page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
        touch(page);
        // The sync pull request brings the conflict into git; the run that writes git's text to Linear marks the page,
        // though Linear cannot take that text, and the page keeps its own.
        await settle();
        assert.match(await show('refs/heads/main:eng/notes/guides/README.md'), /Sync conflict: git version/);
        assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
        // Its notice points to git, where the markers are.
        assert.deepEqual([...world.linear.comments.values()].map((comment) => comment.body), [GIT_CONFLICT_COMMENT]);
        assert.match(page.content ?? '', /Written in Linear\./);
        // The mark stays through a later Linear edit of the page, with its one notice.
        page.content = `# guides\n\nWritten again in Linear. ${CANARY}\n`;
        touch(page);
        await settle();
        assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
        assert.equal(world.linear.comments.size, 1);
        // git resolves it with a text Linear still cannot take: no conflict is left, so the mark and its notice go.
        await commit({ 'eng/notes/guides/README.md': resolvedLeftOut });
        await settle();
        assert.match(page.content ?? '', /Written again in Linear\./);
        assert.deepEqual({ icon: page.icon, color: page.color }, { icon: 'Fire', color: '#123456' });
        assert.ok([...world.linear.comments.values()].every((comment) => comment.resolved === true), 'the conflict notice is still open');
        // Written in Linear again, the page meets git's text as a conflict and is marked again.
        page.content = `# guides\n\nWritten a third time in Linear. ${CANARY}\n`;
        touch(page);
        await settle();
        assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
        // A person resolves it in git with a text Linear can take: the page takes it, and the mark and its notice go.
        await commit({ 'eng/notes/guides/README.md': `# Guides\n\nResolved. ${CANARY}\n` });
        await settle();
        assert.match(page.content ?? '', /Resolved\./);
        assert.deepEqual({ icon: page.icon, color: page.color }, { icon: 'Fire', color: '#123456' });
        assert.ok([...world.linear.comments.values()].every((comment) => comment.resolved === true), 'the conflict notice is still open');
        await settled();
        assert.equal((await ids())['eng/notes/guides/README.md']?.saved, undefined);
      });
    }

    it('the conflict mark of such a page comes back after a security finding on its text is fixed, and its observation follows the mark', async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/guides');
      page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
      touch(page);
      await settle();
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
      // A security hook this harness cannot run refuses every text: the page's next edit shows the blocked mark.
      await commit({ '.pre-commit-config.yaml': `${PRE_COMMIT}  - repo: local\n    hooks:\n      - id: text-check\n        alias: security\n        name: Text check\n        entry: node check.mjs\n        language: system\n` });
      page.content = `# guides\n\nWritten again in Linear. ${CANARY}\n`;
      touch(page);
      await settle();
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.blocked);
      // Without the hook capture takes the text in and sets the conflict mark again. That mark is the sync's own: the
      // page's observation follows the update time it leaves, so the next capture takes no edit of the page in.
      await commit({ '.pre-commit-config.yaml': PRE_COMMIT });
      assert.equal((await sync()).result.exitCode, 0);
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
      assert.equal((await ids())['eng/notes/guides/README.md']?.observedDigest, observedDigest({ content: page.content, updatedAt: page.updatedAt as string }));
      await settle();
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
      await settled();
    });

    it('the conflict mark of such a page set before a stop keeps its observation: the next run opens no new conflict', async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/guides');
      page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
      touch(page);
      // Linear takes the conflict icon, then rate limits the notice's comment: the run stops there.
      stopAt('CommentOnDocument', 1);
      world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
      let marked: Awaited<ReturnType<typeof sync>> | undefined;
      for (let run = 0; run < 6 && marked === undefined; run += 1) {
        const result = await sync();
        if (page.icon === MARKS.conflict.icon) marked = result;
      }
      fetchOverride = undefined;
      assert.notEqual(marked, undefined, 'the page was never marked');
      assert.equal(marked?.report.complete, false);
      assert.equal(world.linear.comments.size, 0);
      assert.equal((await ids())['eng/notes/guides/README.md']?.observedDigest, observedDigest({ content: page.content, updatedAt: page.updatedAt as string }));
      // The next runs post the notice and take no edit of the page in: no new pull request.
      const pulls = world.github.pullRequests.length;
      await settle();
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
      assert.deepEqual([...world.linear.comments.values()].map((comment) => comment.body), [GIT_CONFLICT_COMMENT]);
      assert.equal(world.github.pullRequests.length, pulls);
      await settled();
    });

    for (const refused of [undefined, 'clear', 'heading'] as const) it(`the conflict mark of such a page goes when git removes its README and the folder keeps its page${refused === undefined ? '' : `, after a refused ${refused}`}`, async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/guides');
      page.icon = 'Fire';
      page.color = '#123456';
      page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
      touch(page);
      await settle();
      assert.deepEqual({ icon: page.icon, color: page.color }, MARKS.conflict);
      // git resolves the conflict by removing the README: the page stays as the folder's, with its heading and own icon.
      await commit({ 'eng/notes/guides/README.md': null });
      if (refused !== undefined) {
        // Linear refuses the icon's restore, or the heading after it, once: the page keeps its text and its entry, and
        // the next run finishes. The observation follows what the clear did, so no run takes it for an edit.
        let once = false;
        world.linear.writes.reject = (operation, variables) => {
          const input = variables.input as { icon?: unknown; content?: unknown } | undefined;
          if (once || operation !== 'UpdateDocument' || variables.id !== page.id || (refused === 'clear' ? input?.icon : input?.content) === undefined) return false;
          once = true;
          return true;
        };
        const partial = await sync();
        delete world.linear.writes.reject;
        assert.equal(once, true);
        assert.equal(partial.report.complete, false);
        assert.match(page.content ?? '', /Written in Linear\./);
        const entry = (await ids())['eng/notes/guides/README.md'];
        if (refused === 'clear') assert.notEqual(entry?.saved, undefined);
        else assert.deepEqual({ icon: page.icon, color: page.color }, { icon: 'Fire', color: '#123456' });
        assert.equal(entry?.observedDigest, observedDigest({ content: page.content, updatedAt: page.updatedAt as string }));
        const pulls = world.github.pullRequests.length;
        await settle();
        assert.equal(world.github.pullRequests.length, pulls);
      }
      await settle();
      assert.equal(page.content, '# guides\n');
      assert.deepEqual({ icon: page.icon, color: page.color }, { icon: 'Fire', color: '#123456' });
      assert.ok([...world.linear.comments.values()].every((comment) => comment.resolved === true), 'the conflict notice is still open');
      assert.equal((await folderPages())['eng/notes/guides']?.id, page.id);
      await settled();
    });

    it('text written in Linear on the page of a folder whose README is left out meets git\'s README as a conflict', async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      const gits = `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`;
      await commit({ 'eng/notes/guides/README.md': gits, 'eng/notes/guides/one.md': file('one') });
      const first = await sync();
      assert.equal(first.result.exitCode, 0, first.result.stderr);
      const page = await pageOf('eng/notes/guides');
      assert.equal(page.content, '# guides\n');
      page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
      touch(page);
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      // Never Linear's text in place of git's README: the pull request carries both, between conflict markers.
      const proposed = await show('refs/heads/mdbisync/linear:eng/notes/guides/README.md');
      assert.match(proposed, /\*\*Sync conflict: git version\*\*[\s\S]*!\[Big\]\(\.\.\/\.\.\/media\/big\.png\)[\s\S]*\*\*Sync conflict: Linear version\*\*[\s\S]*Written in Linear\./);
      // And never a second document for the folder.
      assert.deepEqual(live().filter((d) => d.title === 'guides').map((d) => d.id), [page.id]);
      assert.equal((await documentOf('eng/notes/guides/README.md')).id, page.id);
      // The pull request merges the conflict into git. git's text still cannot reach Linear, so the run is done with the
      // README left out, and the flag stays.
      await settle();
      assert.match(await show('refs/heads/main:eng/notes/guides/README.md'), /Sync conflict: git version/);
      assert.equal((await ids())['eng/notes/guides/README.md']?.overLeftOut, true);
      // A later Linear edit of the page meets git's text as a conflict again: git's text is never dropped silently.
      page.content = `# guides\n\nWritten again in Linear. ${CANARY}\n`;
      touch(page);
      await settle();
      const readme = await show('refs/heads/main:eng/notes/guides/README.md');
      assert.match(readme, /!\[Big\]\(\.\.\/\.\.\/media\/big\.png\)/);
      assert.match(readme, /Written again in Linear\./);
      // A person resolves it in git: the page takes the resolution.
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\nResolved. ${CANARY}\n` });
      await settle();
      assert.match(page.content ?? '', /Resolved\./);
      await settled();
      assert.equal((await ids())['eng/notes/guides/README.md']?.overLeftOut, undefined);
    });

    // Left out at write (an image over the upload limit) or by the merge itself (a footnote, which Linear cannot hold).
    for (const [kind, gits, kept] of [
      ['left out at write', `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, /!\[Big\]/],
      ['left out by the merge', `# Guides\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n`, /\[\^1\]: A source\./],
    ] as const) {
      it(`a partial run keeps a README ${kind} where its record had it when git renamed its folder; the next run moves it`, async () => {
        await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
        await commit({ 'eng/notes/guides/README.md': gits, 'eng/notes/guides/one.md': file('one') });
        assert.equal((await sync()).result.exitCode, 0);
        const page = await pageOf('eng/notes/guides');
        page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
        touch(page);
        await settle();
        assert.equal((await ids())['eng/notes/guides/README.md']?.overLeftOut, true);
        // git renames the folder, and a new file's create fails: the run is partial.
        await commit({ 'eng/notes/other.md': file('other') }, [['eng/notes/guides', 'eng/notes/manuals']]);
        world.linear.writes.reject = (operation, variables) => operation === 'CreateDocument' && (variables.input as { title?: string } | undefined)?.title === 'other';
        const partial = await sync();
        delete world.linear.writes.reject;
        assert.equal(partial.report.complete, false);
        // The record keeps the README, and its id, where it had them: never an id without its file.
        const at = Object.entries(await ids()).find(([, entry]) => entry.id === page.id)?.[0];
        assert.equal(at, 'eng/notes/guides/README.md');
        assert.match(await show(`refs/mdbisync/linear:${at}`), /Sync conflict: git version/);
        await settle();
        const settledIds = await ids();
        assert.equal(settledIds['eng/notes/manuals/README.md']?.id, page.id);
        assert.equal(settledIds['eng/notes/manuals/README.md']?.overLeftOut, true);
        assert.equal(settledIds['eng/notes/guides/README.md'], undefined);
        assert.match(await show('refs/mdbisync/linear:eng/notes/manuals/README.md'), kept);
        assert.equal(page.title, 'manuals');
      });
    }

    it('text written in Linear on such a page while git renames its folder still meets git\'s README as a conflict', async () => {
      await commit({ 'eng/media/big.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n` });
      await commit({ 'eng/notes/guides/README.md': `# Guides\n\n![Big](../../media/big.png)\n\n${CANARY}\n`, 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/guides');
      // Before the next run, git renames the folder and the page is written in Linear.
      await commit({}, [['eng/notes/guides', 'eng/notes/manuals']]);
      page.content = `# guides\n\nWritten in Linear. ${CANARY}\n`;
      touch(page);
      await settle();
      const readme = await show('refs/heads/main:eng/notes/manuals/README.md');
      assert.match(readme, /\*\*Sync conflict: git version\*\*[\s\S]*!\[Big\]\(\.\.\/\.\.\/media\/big\.png\)[\s\S]*\*\*Sync conflict: Linear version\*\*[\s\S]*Written in Linear\./);
      assert.equal(await show('refs/heads/main:eng/notes/guides/README.md').catch(() => undefined), undefined);
      assert.deepEqual(live().filter((d) => d.id === page.id || d.title === 'guides' || d.title === 'manuals').map((d) => d.id), [page.id]);
      // No commit of git's history ever held the README with Linear's text alone.
      for (const commit of (await fixture.remote.text(['rev-list', 'refs/heads/main', '--', 'eng/notes/manuals/README.md'])).split('\n').filter(Boolean)) {
        assert.match(await show(`${commit}:eng/notes/manuals/README.md`), /!\[Big\]/, `${commit} dropped git's README`);
      }
    });

    it('a removed tree with generated pages above and below a README goes to the trash in one run', async () => {
      await commit({ 'eng/notes/manuals/guides/README.md': readme('guides'), 'eng/notes/manuals/guides/setup/install.md': file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const manuals = await pageOf('eng/notes/manuals');
      const guides = await documentOf('eng/notes/manuals/guides/README.md');
      const setup = await pageOf('eng/notes/manuals/guides/setup');
      await commit({ 'eng/notes/manuals/guides/README.md': null, 'eng/notes/manuals/guides/setup/install.md': null });
      const removed = await sync();
      assert.equal(removed.result.exitCode, 0, removed.result.stderr);
      assert.equal(removed.report.complete, true);
      assert.deepEqual(removed.report.sync?.skipped, []);
      assert.deepEqual([manuals.trashed, guides.trashed, setup.trashed], [true, true, true]);
      assert.equal((await folderPages())['eng/notes/manuals'], undefined);
      assert.equal((await folderPages())['eng/notes/manuals/guides/setup'], undefined);
      await settled();
    });

    it('a removed generated page edited in Linear clears its skip after the last child is trashed', async () => {
      const readmePath = 'eng/notes/manuals/guides/README.md';
      const leaf = 'eng/notes/manuals/guides/setup/install.md';
      await commit({ [readmePath]: readme('guides'), [leaf]: file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const manuals = await pageOf('eng/notes/manuals');
      const guides = await documentOf(readmePath);
      await commit({ [readmePath]: null, [leaf]: null });
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== manuals.id) return;
        delete world.linear.beforeQuery;
        manuals.content = readme('manuals');
        touch(manuals);
      };
      const removed = await sync();
      assert.equal(removed.result.exitCode, 0, removed.result.stderr);
      assert.deepEqual(removed.report.sync?.skipped, []);
      assert.equal(guides.trashed, true);
      assert.equal(manuals.trashed, undefined);
      assert.equal((await folderPages())['eng/notes/manuals']?.id, manuals.id);
    });

    it('a folder page renamed in Linear after the run listed it keeps that title: the pass holds its move', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
      // The pass reads the page again just before its move: Linear has it renamed by then.
      world.linear.beforeQuery = (operation, variables) => {
        if (operation !== 'GetDocument' || variables.id !== page.id) return;
        delete world.linear.beforeQuery;
        page.title = 'chosen in Linear';
        touch(page);
      };
      const held = await sync();
      delete world.linear.beforeQuery;
      assert.equal(page.title, 'chosen in Linear');
      assert.equal(held.report.complete, false);
      assert.deepEqual(held.report.sync?.skipped, [{ path: 'eng/notes/subjects', reason: 'edited-in-linear' }, { path: 'eng/notes/subjects/one.md', reason: 'parent-waiting' }]);
      assert.equal((await folderPages())['eng/notes/topics']?.id, page.id);
      // Git takes Linear's rename in; the page's text no longer reads as generated, so it becomes the folder's README
      // (capture writes it with a final newline Linear's text has not).
      await settle();
      await assertTree();
      await assertConverged({ finalNewline: false });
    });

    it('a README that fills its folder\'s page adds no document: a project at its cap takes it', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      const count = live().filter((d) => d.projectId === page.projectId).length;
      await commit({ 'eng/notes/topics/README.md': readme('topics') });
      const filled = await sync({ MDBISYNC_DOCUMENT_CAP: String(count) });
      assert.equal(filled.result.exitCode, 0, filled.result.stderr);
      assert.equal((await ids())['eng/notes/topics/README.md']?.id, page.id);
      assert.equal(live().filter((d) => d.projectId === page.projectId).length, count);
      await settled();
    });

    it('a folder with a README git moves to another project counts its page once in that project\'s capacity', async () => {
      await commit({ 'eng/notes/topics/README.md': readme('topics'), 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/topics/README.md');
      const handbook = world.linear.documents.find((d) => d.title === 'guide')!.projectId;
      await commit({}, [['eng/notes/topics', 'combined/topics']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      // The folder's page and its one document arrive there: two, not three.
      const planned = (moved.report.capacity as Array<{ place: { project?: string }; planned: number }>).find((c) => c.place.project === 'Handbook')?.planned;
      assert.deepEqual([page.projectId, planned], [handbook, 2]);
      await settled();
    });

    it('a README in a capture-suffixed folder goes to the trash when git removes that folder', async () => {
      await commit({ 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const projectId = (await pageOf('eng/notes/guides')).projectId as string;
      const now = new Date().toISOString();
      // A second page with the same title, made in Linear: capture gives it a suffixed folder.
      world.linear.documents.push({ id: 'second-guides', title: 'guides', projectId, createdAt: now, updatedAt: now, content: `# guides\n\nAnother page with the same title. ${CANARY}\n` });
      world.linear.documents.push({ id: 'second-child', title: 'child', projectId, parentDocumentId: 'second-guides', createdAt: now, updatedAt: now, content: `# child\n\nUnder the second page. ${CANARY}\n` });
      await settle();
      const suffixed = Object.keys(await ids()).find((path) => path.startsWith('eng/notes/guides~') && path.endsWith('/README.md'));
      assert.ok(suffixed !== undefined);
      await commit({ [suffixed]: null, [`${suffixed.slice(0, -'/README.md'.length)}/child.md`]: null });
      await settle();
      assert.deepEqual(world.linear.documents.filter((d) => d.id === 'second-guides' || d.id === 'second-child').map((d) => d.trashed ?? false), [true, true]);
    });

    it('a run killed after an ids push, before a removed README\'s page is rewritten, still rewrites it later', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('guides'), 'eng/notes/guides/install.md': file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/guides/README.md');
      // A new folder gives the pass a step: the ids are pushed before any write.
      await commit({ 'eng/notes/guides/README.md': null, 'eng/notes/other/x.md': file('x') });
      const refs = ['refs/mdbisync/ids', 'refs/mdbisync/linear', 'refs/heads/main'];
      const rev = (ref: string) => fixture.remote.text(['rev-parse', ref]).then((text) => text.trim());
      let snapshot: string[] | undefined;
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string } } : undefined;
        if (snapshot === undefined && body?.operationName === 'GetDocument' && body.variables?.id === page.id) snapshot = await Promise.all(refs.map(rev));
        // Killed at the page's re-read: Linear gets nothing more, and the state stays as it was pushed then.
        if (snapshot !== undefined && body !== undefined) return new Response(JSON.stringify({ errors: [{ message: 'Limited', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers: { 'retry-after': '120' } });
        return request(input, init);
      };
      await sync();
      fetchOverride = undefined;
      assert.ok(snapshot !== undefined, 'the run did not reach the page');
      for (const [index, ref] of refs.entries()) await fixture.remote.run(['update-ref', ref, snapshot[index]!]);
      assert.equal(page.content, readme('guides'));
      await settle();
      assert.equal(page.content, '# guides\n');
      assert.equal(await show('refs/heads/main:eng/notes/guides/README.md').catch(() => null), null);
      await settled();
    });

    it('a run stopped inside the placement pass still reports the pass\'s failed steps', async () => {
      await commit({ 'eng/notes/alpha/one.md': file('one'), 'eng/notes/beta/two.md': file('two') });
      world.linear.writes.reject = (operation, variables) => operation === 'CreateDocument' && (variables.input as { title?: string } | undefined)?.title === 'alpha';
      stopAt('CreateDocument', 2);
      const stopped = await sync();
      fetchOverride = undefined;
      delete world.linear.writes.reject;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.deepEqual(stopped.report.sync?.failed.map((entry) => entry.path), ['eng/notes/alpha']);
    });

    it('a run stopped after it took a page out of the way of a deeper move does not read it as moved; the next puts it back', async () => {
      const path = 'eng/notes/a/b/c/d/page.md';
      await commit({ [path]: file('page') });
      assert.equal((await sync()).result.exitCode, 0);
      const a = await pageOf('eng/notes/a');
      const page = await documentOf(path);
      await commit({}, [['eng/notes/a', 'eng/notes/x/a']]);
      // Stopped at the deeper move itself: the page waits at the top level.
      stopAt('UpdateDocument', a.id);
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.equal(page.parentDocumentId ?? null, null);
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [page.id]: (await pageOf('eng/notes/a/b/c/d')).id });
      // The next capture reads it where it was, not at the top level; the run puts it where git has it.
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual(next.report.sync?.failed ?? [], []);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      const after = await documentOf('eng/notes/x/a/b/c/d/page.md');
      assert.deepEqual([after.id, after.title, after.parentDocumentId], [page.id, 'd › page', (await pageOf('eng/notes/x/a/b/c')).id]);
      await settled();
    });

    it('a run stopped inside the depth detour of a folder page\'s move does not read it as moved; the next puts it back', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/p/three.md': file('three'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      const x = await pageOf('eng/notes/x');
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      // Linear refuses the move under `x` for depth, takes the page to the top level, and the run stops at the move
      // back under `x`.
      const request = fakeFetch(world);
      let moves = 0;
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          moves += 1;
          if (moves === 1) return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
          if (moves === 2) return new Response(JSON.stringify({ errors: [{ message: 'Limited', extensions: { code: 'RATELIMITED' } }] }), { status: 429, headers: { 'retry-after': '120' } });
        }
        return request(input, init);
      };
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.equal(moves, 2);
      assert.equal(topics.parentDocumentId ?? null, null);
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      // The next capture reads it where it was, not at the top level; the run puts it where git has it.
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual(next.report.sync?.failed ?? [], []);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      assert.equal(topics.parentDocumentId, x.id);
      assert.ok(await show('refs/heads/main:eng/notes/x/topics/one.md'));
      await settled();
    });

    it('a page left parked by a refused depth detour keeps its old folder\'s page until it is placed', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      const x = await pageOf('eng/notes/x');
      // `p` holds nothing else: git's move leaves its folder gone.
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        // Linear refuses every move of the page under a parent, before the detour and after it.
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      const refused = await sync();
      fetchOverride = undefined;
      assert.equal(refused.result.exitCode, INCOMPLETE_EXIT_CODE, refused.result.stderr);
      assert.equal(topics.parentDocumentId ?? null, null);
      assert.equal(p.trashed, undefined, 'the parked page\'s parent was trashed');
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      assert.equal(topics.parentDocumentId, x.id);
      assert.equal(p.trashed, true);
      await settled();
    });

    it('a page left parked by a refused depth detour keeps its old folder\'s README document until it is placed', async () => {
      await commit({ 'eng/notes/p/README.md': file('p'), 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await documentOf('eng/notes/p/README.md');
      const x = await pageOf('eng/notes/x');
      assert.equal(topics.parentDocumentId, p.id);
      // Git deletes `p`'s README with the move: its document goes through the trash of a file, not a folder's page.
      await commit({ 'eng/notes/p/README.md': null }, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      const refused = await sync();
      fetchOverride = undefined;
      assert.equal(refused.result.exitCode, INCOMPLETE_EXIT_CODE, refused.result.stderr);
      assert.equal(topics.parentDocumentId ?? null, null);
      assert.equal(p.trashed, undefined, 'the parked page\'s parent was trashed');
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      assert.equal(topics.parentDocumentId, x.id);
      assert.equal(p.trashed, true);
      await settled();
    });

    it('a parked page someone trashes in Linear no longer keeps its old folder\'s README document', async () => {
      await commit({ 'eng/notes/p/README.md': file('p'), 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await documentOf('eng/notes/p/README.md');
      await commit({ 'eng/notes/p/README.md': null }, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      assert.equal((await sync()).result.exitCode, INCOMPLETE_EXIT_CODE);
      fetchOverride = undefined;
      assert.equal(p.trashed, undefined);
      // Trashed at the top level: it holds no parent any more, and git's deleted README goes too.
      topics.trashed = true;
      touch(topics);
      for (let run = 0; run < 3 && p.trashed !== true; run += 1) assert.notEqual((await sync()).result.exitCode, 1);
      assert.equal(p.trashed, true, 'the README document of a gone folder stayed for a trashed parked page');
      await settled();
    });

    it('a parked page whose folder git then moves to the top level is not parked any more', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/p/three.md': file('three'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      const refused = await sync();
      fetchOverride = undefined;
      assert.equal(refused.result.exitCode, INCOMPLETE_EXIT_CODE, refused.result.stderr);
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      // To get past the refusal, the user puts the folder at the zone's top level, where its page already is.
      await commit({}, [['eng/notes/x/topics', 'eng/notes/topics']]);
      const placed = await sync();
      assert.equal(placed.result.exitCode, 0, placed.result.stderr);
      assert.deepEqual(await parked(), {});
      // The next capture reads the page where git has it: no move back under `p`.
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.equal(topics.parentDocumentId ?? null, null);
      assert.ok(await show('refs/heads/main:eng/notes/topics/one.md'));
      await settled();
    });

    it('a parked page whose folder git moves to the top level of another project stays parked until it is there', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/p/three.md': file('three'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      const home = topics.projectId;
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      assert.equal((await sync()).result.exitCode, INCOMPLETE_EXIT_CODE);
      fetchOverride = undefined;
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      // The user puts the folder at the top of another project's folder; Linear refuses the move there.
      await commit({}, [['eng/notes/x/topics', 'combined/topics']]);
      world.linear.writes.reject = (operation, variables) => operation === 'UpdateDocument' && variables.id === topics.id && (variables.input as { projectId?: string } | undefined)?.projectId !== undefined;
      const refused = await sync();
      delete world.linear.writes.reject;
      assert.equal(refused.report.complete, false);
      assert.equal(topics.projectId, home);
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      assert.ok(topics.projectId !== home);
      await settled();
    });

    /** Leaves `eng/notes/p/topics`'s page parked at the top level: Linear refuses every move of it under a parent. */
    const parkTopics = async (others: Record<string, string>, name = 'topics') => {
      await commit({ [`eng/notes/p/${name}/one.md`]: file('one'), 'eng/notes/x/two.md': file('two'), ...others });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf(`eng/notes/p/${name}`);
      const p = await pageOf('eng/notes/p');
      await commit({}, [[`eng/notes/p/${name}`, `eng/notes/x/${name}`]]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      assert.equal((await sync()).result.exitCode, INCOMPLETE_EXIT_CODE);
      fetchOverride = undefined;
      assert.deepEqual(JSON.parse(await show('refs/mdbisync/ids:parked.json')), { [topics.id]: p.id });
      return { topics, p };
    };

    it('a parked page whose folder git moves to the top level under a new name stays parked until it is renamed', async () => {
      const { topics, p } = await parkTopics({ 'eng/notes/p/three.md': file('three') });
      await commit({}, [['eng/notes/x/topics', 'eng/notes/subjects']]);
      world.linear.writes.reject = (operation, variables) => operation === 'UpdateDocument' && variables.id === topics.id && (variables.input as { title?: string } | undefined)?.title === 'subjects';
      const refused = await sync();
      delete world.linear.writes.reject;
      assert.equal(refused.report.complete, false);
      assert.equal(topics.title, 'topics');
      assert.deepEqual(JSON.parse(await show('refs/mdbisync/ids:parked.json')), { [topics.id]: p.id });
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual([topics.title, topics.parentDocumentId ?? null], ['subjects', null]);
      assert.equal(await show('refs/mdbisync/ids:parked.json').catch(() => null), null);
      await settled();
    });

    it('a parked page of a collision-suffixed folder git moves to the top level is not parked any more', async () => {
      await commit({ 'eng/notes/p/guides/one.md': file('First guide'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const p = await pageOf('eng/notes/p');
      const now = new Date().toISOString();
      const page = { id: 'other-guide', title: 'guides', projectId: p.projectId as string, parentDocumentId: p.id, createdAt: now, updatedAt: now, content: file('Other guide') };
      world.linear.documents.push(page, { id: 'other-guide-child', title: 'details', projectId: p.projectId as string, parentDocumentId: page.id, createdAt: now, updatedAt: now, content: file('Details') });
      await settle();
      const path = Object.entries(await ids()).find(([, entry]) => entry.id === page.id)?.[0];
      assert.ok(path !== undefined);
      assert.match(path, /^eng\/notes\/p\/guides~[0-9a-f]{12}\/README\.md$/);
      const name = posix.basename(posix.dirname(path));
      await commit({}, [[`eng/notes/p/${name}`, `eng/notes/x/${name}`]]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === page.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      assert.equal((await sync()).result.exitCode, INCOMPLETE_EXIT_CODE);
      fetchOverride = undefined;
      assert.deepEqual(JSON.parse(await show('refs/mdbisync/ids:parked.json')), { [page.id]: p.id });
      await commit({}, [[`eng/notes/x/${name}`, `eng/notes/${name}`]]);
      const top = await sync();
      assert.equal(top.result.exitCode, 0, top.result.stderr);
      assert.deepEqual([page.title, page.parentDocumentId ?? null], ['guides', null]);
      assert.equal(await show('refs/mdbisync/ids:parked.json').catch(() => null), null);
      const next = await sync();
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
    });

    it('a collision-suffixed folder moved to another folder in its place is recorded there, and its page keeps its title', async () => {
      await commit({ 'eng/notes/p/guides/one.md': file('First guide'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const p = await pageOf('eng/notes/p');
      const now = new Date().toISOString();
      const page = { id: 'other-guide', title: 'guides', projectId: p.projectId as string, parentDocumentId: p.id, createdAt: now, updatedAt: now, content: file('Other guide') };
      world.linear.documents.push(page, { id: 'other-guide-child', title: 'details', projectId: p.projectId as string, parentDocumentId: page.id, createdAt: now, updatedAt: now, content: file('Details') });
      await settle();
      const path = Object.entries(await ids()).find(([, entry]) => entry.id === page.id)?.[0] as string;
      const name = posix.basename(posix.dirname(path));
      await commit({}, [[`eng/notes/p/${name}`, `eng/notes/x/${name}`]]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal((await ids())[`eng/notes/x/${name}/README.md`]?.id, page.id, JSON.stringify(moved.report.sync?.skipped));
      const next = await sync();
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
    });

    it('a parked page whose folder name is its title as it stands goes to the top level and is not parked any more', async () => {
      const { topics } = await parkTopics({}, 'topics%');
      assert.equal(topics.title, 'topics%');
      await commit({}, [['eng/notes/x/topics%', 'eng/notes/topics%']]);
      const top = await sync();
      assert.equal(top.result.exitCode, 0, top.result.stderr);
      assert.deepEqual([topics.title, topics.parentDocumentId ?? null], ['topics%', null]);
      assert.equal(await show('refs/mdbisync/ids:parked.json').catch(() => null), null);
      const next = await sync();
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      await settled();
    });

    it('a parked page\'s old parent is trashed in the run that trashes the parked page', async () => {
      const { topics, p } = await parkTopics({});
      await commit({ 'eng/notes/x/topics/one.md': null });
      const removed = await sync();
      assert.equal(removed.result.exitCode, 0, removed.result.stderr);
      assert.deepEqual([topics.trashed, p.trashed], [true, true]);
      await settled();
    });

    it('a depth detour records the parent the page has now over an earlier record of another', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/p/three.md': file('three'), 'eng/notes/x/two.md': file('two'), 'eng/notes/q/four.md': file('four') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      const q = await pageOf('eng/notes/q');
      // An earlier run's record that the page no longer has: it was under `q` then.
      const parent = await rev('refs/mdbisync/ids');
      const stale = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
        changes: new Map([['parked.json', JSON.stringify({ [topics.id]: q.id }, null, 2) + '\n']]), message: 'Park a page' });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', stale]);
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      const request = fakeFetch(world);
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id && typeof body.variables.input?.parentDocumentId === 'string') {
          return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
        }
        return request(input, init);
      };
      const refused = await sync();
      fetchOverride = undefined;
      assert.equal(refused.result.exitCode, INCOMPLETE_EXIT_CODE, refused.result.stderr);
      assert.equal(topics.parentDocumentId ?? null, null);
      assert.deepEqual(JSON.parse(await show('refs/mdbisync/ids:parked.json')), { [topics.id]: p.id });
    });

    it('a depth detour Linear made without its answer reaching the run keeps the page parked', async () => {
      await commit({ 'eng/notes/p/topics/one.md': file('one'), 'eng/notes/p/three.md': file('three'), 'eng/notes/x/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const topics = await pageOf('eng/notes/p/topics');
      const p = await pageOf('eng/notes/p');
      const x = await pageOf('eng/notes/x');
      await commit({}, [['eng/notes/p/topics', 'eng/notes/x/topics']]);
      // Linear refuses the move under `x` for depth; it takes the page to the top level, but its answer is an error.
      const request = fakeFetch(world);
      let refused = false;
      fetchOverride = async (input, init) => {
        const body = String(input) === `${LINEAR_API}/graphql` ? JSON.parse(String(init?.body)) as { operationName?: string; variables?: { id?: string; input?: { parentDocumentId?: string | null } } } : undefined;
        if (body?.operationName === 'UpdateDocument' && body.variables?.id === topics.id) {
          if (!refused && typeof body.variables.input?.parentDocumentId === 'string') {
            refused = true;
            return new Response(JSON.stringify({ errors: [{ message: 'Page depth exceeded', extensions: { code: 'INPUT_ERROR' } }], data: null }), { status: 200 });
          }
          if (body.variables.input?.parentDocumentId === null) {
            await request(input, init);
            return new Response(JSON.stringify({ errors: [{ message: 'Lost', extensions: { code: 'INTERNAL_ERROR' } }], data: null }), { status: 200 });
          }
        }
        return request(input, init);
      };
      const failed = await sync();
      fetchOverride = undefined;
      assert.equal(failed.result.exitCode, INCOMPLETE_EXIT_CODE, failed.result.stderr);
      assert.equal(topics.parentDocumentId ?? null, null);
      const parked = async () => JSON.parse(await show('refs/mdbisync/ids:parked.json').catch(() => '{}')) as Record<string, string>;
      assert.deepEqual(await parked(), { [topics.id]: p.id });
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual([next.report.capture?.changed, next.report.capture?.removed], [[], []]);
      assert.deepEqual(await parked(), {});
      assert.equal(topics.parentDocumentId, x.id);
      await settled();
    });

    it('a run stopped at a folder page\'s rename keeps the folder\'s record at the old folder', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
      stopAt('UpdateDocument', page.id);
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.equal(page.title, 'topics');
      assert.equal((await folderPages())['eng/notes/topics']?.id, page.id);
      assert.equal((await folderPages())['eng/notes/subjects'], undefined);
      await settle();
      assert.equal(page.title, 'subjects');
      await settled();
    });

    it('a run stopped after a file renamed to its folder\'s README became the page, before its write, leaves one page', async () => {
      await commit({ 'eng/notes/guides/overview.md': file('overview'), 'eng/notes/guides/install.md': file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/guides');
      const overview = await documentOf('eng/notes/guides/overview.md');
      const install = await documentOf('eng/notes/guides/install.md');
      await commit({}, [['eng/notes/guides/overview.md', 'eng/notes/guides/README.md']]);
      // The pass makes overview's document the folder's page, and the run stops at the move of the page under it.
      stopAt('UpdateDocument', install.id);
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.deepEqual([overview.title, install.parentDocumentId, page.trashed], ['guides', page.id, undefined]);
      await settle();
      assert.equal((await ids())['eng/notes/guides/README.md']?.id, overview.id);
      assert.equal((await ids())['eng/notes/guides/install.md']?.id, install.id);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      assert.deepEqual([install.parentDocumentId, page.trashed], [overview.id, true]);
      assert.deepEqual(world.github.pullRequests, []);
      await settled();
    });

    it('a run stopped after the pass made a folder\'s page with its README takes that page next time', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('guides'), 'eng/notes/guides/A.md': file('A') });
      // The pass creates the page with the README's text; the run stops at the next create, before the README's own write.
      stopAt('CreateDocument', 2);
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.result.exitCode, INCOMPLETE_EXIT_CODE, stopped.result.stderr);
      assert.equal(live().filter((d) => d.title === 'guides').length, 1);
      const next = await sync();
      assert.deepEqual(next.report.sync?.conflicts, []);
      assert.ok(!next.writes.includes('CommentOnDocument'));
      await settle();
      assert.equal(live().filter((d) => d.title === 'guides').length, 1);
      await settled();
    });

    it('a partial run that wrote a folder\'s README records it: the next run marks no conflict on the page', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('guides'), 'eng/notes/guides/x.md': file('x'), 'eng/notes/guides/y.md': file('y') });
      // The README goes into the page the pass made; x is created; the run stops at y.
      stopAt('CreateDocument', 3);
      const stopped = await sync();
      fetchOverride = undefined;
      assert.equal(stopped.report.complete, false);
      const page = await documentOf('eng/notes/guides/README.md');
      const next = await sync();
      assert.equal(next.result.exitCode, 0, next.result.stderr);
      assert.deepEqual(next.report.sync?.conflicts, []);
      assert.deepEqual(next.writes, ['CreateDocument']);
      assert.deepEqual([page.content, live().filter((d) => d.title === 'guides').length], [readme('guides'), 1]);
      await settled();
    });

    it('a README removed while its folder keeps files keeps its record when its page is not rewritten', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('guides'), 'eng/notes/guides/install.md': file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/guides/README.md');
      await commit({ 'eng/notes/guides/README.md': null });
      world.linear.writes.reject = (operation, variables) => operation === 'UpdateDocument' && variables.id === page.id;
      const failed = await sync();
      delete world.linear.writes.reject;
      assert.equal(failed.report.complete, false);
      assert.equal((await ids())['eng/notes/guides/README.md']?.id, page.id);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      await settle();
      assert.equal((await folderPages())['eng/notes/guides']?.id, page.id);
      assert.equal(page.content, '# guides\n');
      await settled();
    });

    it('a folder moved to another project whose README stays behind keeps its files there too', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('guides'), 'eng/notes/guides/install.md': file('install') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/guides/README.md');
      const install = await documentOf('eng/notes/guides/install.md');
      const project = page.projectId;
      await commit({}, [['eng/notes/guides', 'combined/guides']]);
      world.linear.writes.reject = (operation, variables) => operation === 'UpdateDocument' && variables.id === page.id;
      const failed = await sync();
      delete world.linear.writes.reject;
      assert.equal(failed.report.complete, false);
      assert.ok(failed.report.sync?.skipped.some((entry) => entry.path === 'combined/guides/install.md' && entry.reason === 'parent-waiting'));
      assert.deepEqual([install.projectId, install.parentDocumentId], [project, page.id]);
      assert.equal((await ids())['eng/notes/guides/install.md']?.id, install.id);
      await settle();
      assert.notEqual(page.projectId, project);
      await settled();
    });

    it('a folder without a README moved under another folder takes its page under that folder\'s page', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one'), 'eng/notes/archive/old.md': file('old') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'eng/notes/archive/topics']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal((await pageOf('eng/notes/archive/topics')).id, page.id);
      await settled();
    });

    it('a nested folder without a README moved to the top of its zone takes its page there', async () => {
      await commit({ 'eng/notes/outer/topics/one.md': file('one'), 'eng/notes/outer/two.md': file('two') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/outer/topics');
      await commit({}, [['eng/notes/outer/topics', 'eng/notes/topics']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal((await pageOf('eng/notes/topics')).id, page.id);
      await settled();
    });

    it('a tree of folders without READMEs moved to another project takes its pages there', async () => {
      await commit({ 'eng/notes/outer/inner/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const pages = [await pageOf('eng/notes/outer'), await pageOf('eng/notes/outer/inner')];
      const before = world.linear.documents.length;
      await commit({}, [['eng/notes/outer', 'combined/outer']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal(world.linear.documents.length, before);
      assert.deepEqual([(await pageOf('combined/outer')).id, (await pageOf('combined/outer/inner')).id], pages.map((page) => page.id));
      await settled();
    });

    it('a folder without a README moved to another project under another folder takes its page under that folder\'s page', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one'), 'combined/guides/start.md': file('start') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'combined/guides/topics']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.deepEqual(moved.report.sync?.skipped, []);
      assert.equal((await pageOf('combined/guides/topics')).id, page.id);
      await settled();
    });

    it('a folder without a README renamed into another project takes its page there under the new title and heading', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({}, [['eng/notes/topics', 'combined/subjects']]);
      const moved = await sync();
      assert.equal(moved.result.exitCode, 0, moved.result.stderr);
      assert.equal((await pageOf('combined/subjects')).id, page.id);
      assert.deepEqual([page.title, page.content], ['subjects', '# subjects\n']);
      await settled();
    });

    it('a renamed folder with a README renames its page, which keeps its id and text', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('Guides'), 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/guides/README.md');
      const text = page.content;
      await commit({}, [['eng/notes/guides', 'eng/notes/manuals']]);
      const renamed = await sync();
      assert.equal(renamed.result.exitCode, 0, renamed.result.stderr);
      assert.equal((await documentOf('eng/notes/manuals/README.md')).id, page.id);
      assert.deepEqual([page.title, page.content], ['manuals', text]);
      await settled();
    });

    it('a folder renamed while it gains a README: the renamed page takes the README\'s text', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({ 'eng/notes/subjects/README.md': readme('Subjects') }, [['eng/notes/topics/one.md', 'eng/notes/subjects/one.md']]);
      const changed = await sync();
      assert.equal(changed.result.exitCode, 0, changed.result.stderr);
      assert.equal((await documentOf('eng/notes/subjects/README.md')).id, page.id);
      assert.equal(page.title, 'subjects');
      assert.equal((await folderPages())['eng/notes/subjects'], undefined);
      await settled();
    });

    it('a folder renamed while its README is removed: the README\'s document goes, and the new folder gets a heading page', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('Guides'), 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await documentOf('eng/notes/guides/README.md');
      await commit({ 'eng/notes/guides/README.md': null }, [['eng/notes/guides/one.md', 'eng/notes/manuals/one.md']]);
      const changed = await sync();
      assert.equal(changed.result.exitCode, 0, changed.result.stderr);
      // Git removed the text: its document goes to the trash, and the files go under the new folder's page.
      assert.equal(page.trashed, true);
      assert.notEqual((await pageOf('eng/notes/manuals')).id, page.id);
      await settled();
    });

    it('a removed folder with a README sends its page and its files to the trash', async () => {
      await commit({ 'eng/notes/guides/README.md': readme('Guides'), 'eng/notes/guides/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const documents = [await documentOf('eng/notes/guides/README.md'), await documentOf('eng/notes/guides/one.md')];
      await commit({ 'eng/notes/guides/README.md': null, 'eng/notes/guides/one.md': null });
      const removed = await sync();
      assert.equal(removed.result.exitCode, 0, removed.result.stderr);
      assert.deepEqual(documents.map((document) => document.trashed === true), [true, true]);
      assert.equal((await folderPages())['eng/notes/guides'], undefined);
      await settled();
    });

    it('a README added to a folder but left out keeps the page\'s heading; fixed, it becomes the page\'s text', async () => {
      await commit({ 'eng/notes/topics/one.md': file('one') });
      assert.equal((await sync()).result.exitCode, 0);
      const page = await pageOf('eng/notes/topics');
      await commit({ 'eng/notes/topics/README.md': `# Topics\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n` });
      const leftOut = await sync();
      assert.equal(leftOut.result.exitCode, 0, leftOut.result.stderr);
      assert.ok(leftOut.report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/topics/README.md'));
      assert.equal(page.content, '# topics\n');
      await assertTree();
      await commit({ 'eng/notes/topics/README.md': readme('Topics') });
      const fixed = await sync();
      assert.equal(fixed.result.exitCode, 0, fixed.result.stderr);
      assert.equal((await documentOf('eng/notes/topics/README.md')).id, page.id);
      await settled();
    });
  });

  it('a 1.0 document git renames in its folder goes under its folder\'s page with its new title', async () => {
    await commit({ 'eng/notes/guides/old.md': `# Old\n\nA guide. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const guides = await pageOf('eng/notes/guides');
    const document = await documentOf('eng/notes/guides/old.md');
    // Moved to the top of the project in Linear, under a title that holds a `/`.
    document.title = 'guides/old';
    delete document.parentDocumentId;
    await commit({}, [['eng/notes/guides/old.md', 'eng/notes/guides/new.md']]);
    const renamed = await sync();
    assert.equal(renamed.result.exitCode, 0, renamed.result.stderr);
    assert.equal(document.title, 'new');
    assert.equal(document.parentDocumentId, guides.id);
    await assertTree();
    await assertConverged();
  });

  it('a link written to the id reserved for a new folder README\'s page still names that page after a deferred pass', async () => {
    await commit({
      'eng/notes/alpha/one.md': `# One\n\nThe first. ${CANARY}\n`,
      'eng/notes/beta/README.md': `# Beta\n\nThe beta folder. ${CANARY}\n`,
      'eng/notes/beta/two.md': `# Two\n\nThe second. ${CANARY}\n`,
      'eng/notes/index.md': `# Index\n\nSee [beta](beta/README.md). ${CANARY}\n`,
    });
    // The pass makes one page this run: beta's waits, and index.md links to the id reserved for it.
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_PLACEMENT_LIMIT: '1' };
    Object.assign(process.env, hooks);
    try {
      assert.equal((await sync()).result.exitCode, 0);
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    const index = await documentOf('eng/notes/index.md');
    const linked = /document\/([^/)#?\s>]+)/.exec(index.content ?? '')?.[1];
    assert.equal((await ids())['eng/notes/beta/README.md'], undefined);
    for (let run = 0; run < 4; run += 1) await sync();
    const beta = await documentOf('eng/notes/beta/README.md');
    const now = /document\/([^/)#?\s>]+)/.exec(index.content ?? '')?.[1];
    assert.deepEqual([linked, now], [beta.id, beta.id]);
  });

  it('a placement pass cut by its limit keeps the record partial; the next run goes on though git has nothing new', async () => {
    await commit({
      'eng/notes/alpha/one.md': `# One\n\nThe first. ${CANARY}\n`,
      'eng/notes/beta/two.md': `# Two\n\nThe second. ${CANARY}\n`,
    });
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_PLACEMENT_LIMIT: '1' };
    Object.assign(process.env, hooks);
    let first;
    try {
      first = await sync();
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.deepEqual(first.writes, ['CreateDocument', 'CreateDocument']);
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal(first.report.complete, false);
    assert.deepEqual(first.report.sync?.skipped, [{ path: 'eng/notes/beta/two.md', reason: 'parent-waiting' }]);
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(second.report.complete, true);
    const beta = await pageOf('eng/notes/beta');
    assert.equal((await documentOf('eng/notes/beta/two.md')).parentDocumentId, beta.id);
    await assertTree();
    await assertConverged();
  });

  it('the moves out of the way of a deeper move count against the placement limit: the next run goes on', async () => {
    await commit({ 'eng/notes/a/b/c/d/p.md': `# P\n\nDeep. ${CANARY}\n`, 'eng/notes/e/b/c/d/q.md': `# Q\n\nDeep too. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const [a, e] = [await pageOf('eng/notes/a'), await pageOf('eng/notes/e')];
    await commit({}, [['eng/notes/a', 'eng/notes/x/a'], ['eng/notes/e', 'eng/notes/x/e']]);
    // Room for the three planned steps and one more: the first deeper move takes its page out of the way and back
    // (two more), so the second waits.
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_PLACEMENT_LIMIT: '4' };
    Object.assign(process.env, hooks);
    let first;
    try {
      first = await sync();
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal(first.report.complete, false);
    const x = await pageOf('eng/notes/x');
    assert.deepEqual([a.parentDocumentId, e.parentDocumentId ?? null], [x.id, null]);
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(second.report.complete, true);
    assert.equal(e.parentDocumentId, x.id);
    await assertTree();
    await assertConverged();
  });

  it('a folder rename the placement limit cuts keeps its files where the record had them; the next run renames it', async () => {
    await commit({ 'eng/notes/alpha/one.md': `# One\n\nThe first. ${CANARY}\n`, 'eng/notes/beta/two.md': `# Two\n\nThe second. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const [alpha, beta] = [await pageOf('eng/notes/alpha'), await pageOf('eng/notes/beta')];
    await commit({}, [['eng/notes/alpha', 'eng/notes/first'], ['eng/notes/beta', 'eng/notes/second']]);
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_PLACEMENT_LIMIT: '1' };
    Object.assign(process.env, hooks);
    let cut;
    try {
      cut = await sync();
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(cut.result.exitCode, 0, cut.result.stderr);
    assert.equal(cut.report.complete, false);
    // One rename ran; the other folder's files wait, and its page and records stay at the old folder.
    assert.deepEqual([alpha.title, beta.title], ['first', 'beta']);
    assert.deepEqual(cut.report.sync?.skipped, [{ path: 'eng/notes/second/two.md', reason: 'parent-waiting' }]);
    assert.equal((await folderPages())['eng/notes/beta']?.id, beta.id);
    assert.ok((await ids())['eng/notes/beta/two.md'] !== undefined);
    await assertTree();
    const next = await sync();
    assert.equal(next.result.exitCode, 0, next.result.stderr);
    assert.equal(next.report.complete, true);
    assert.equal(beta.title, 'second');
    await assertTree();
    await assertConverged();
  });

  it('a folder page whose rename failed keeps its files where the record had them; the next run renames it', async () => {
    await commit({ 'eng/notes/topics/one.md': `# One\n\nThe first topic. ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const page = await pageOf('eng/notes/topics');
    const one = await documentOf('eng/notes/topics/one.md');
    world.linear.writes.reject = (operation, variables) => operation === 'UpdateDocument' && (variables.input as { title?: string }).title === 'subjects';
    await commit({}, [['eng/notes/topics', 'eng/notes/subjects']]);
    const failed = await sync();
    delete world.linear.writes.reject;
    // The record keeps the old folder: the next capture does not read the old page title as a rename in Linear.
    assert.equal(failed.report.complete, false);
    assert.deepEqual(failed.report.sync?.skipped, [{ path: 'eng/notes/subjects/one.md', reason: 'parent-waiting' }]);
    assert.equal((await ids())['eng/notes/topics/one.md']?.id, one.id);
    assert.equal((await folderPages())['eng/notes/topics']?.id, page.id);
    const retried = await sync();
    assert.equal(retried.result.exitCode, 0, retried.result.stderr);
    assert.deepEqual(retried.writes, ['UpdateDocument']);
    assert.equal(page.title, 'subjects');
    assert.equal((await ids())['eng/notes/subjects/one.md']?.id, one.id);
    assert.equal((await folderPages())['eng/notes/subjects']?.id, page.id);
    assert.deepEqual([one.title, one.parentDocumentId], ['one', page.id]);
    await assertTree();
  });

  it('a document edited in Linear since the capture is not overwritten; the record is an ordinary commit', async () => {
    const document = await documentOf('eng/notes/review.md');
    afterCapture(() => { document.content = `# Review\n\nTyped in Linear meanwhile. ${CANARY}`; touch(document); });
    const previous = await rev('refs/mdbisync/linear');
    await commit({
      'eng/notes/review.md': `# Review\n\nEdited in git. ${CANARY}\n`,
      'eng/backend/notes.md': `# Notes\n\nOther edit. ${CANARY}\n`,
    });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['UpdateDocument']);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'edited-in-linear' }]);
    assert.equal(report.complete, false);
    assert.match(document.content ?? '', /Typed in Linear/);
    assert.equal(report.sync?.record?.kind, 'ordinary');
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@']), previous);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), PARTIAL_RECORD_MESSAGE);
    // The skipped document keeps what `linear` said before; the written one has its new text.
    assert.equal(await show('refs/mdbisync/linear:eng/notes/review.md'), TREE['eng/notes/review.md']);
    assert.match(await show('refs/mdbisync/linear:eng/backend/notes.md'), /Other edit/);
  });

  it('a rename in Linear after the capture, of a document that already holds the git text, reaches git', async () => {
    const document = await documentOf('eng/notes/review.md');
    const text = `# Review\n\nThe same words on both sides. ${CANARY}`;
    afterCapture(() => { Object.assign(document, { content: text, title: 'retro' }); touch(document); });
    await commit({ 'eng/notes/review.md': `${text}\n` });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    // The record keeps the old title: the document is not named as recorded at its new time.
    assert.doesNotMatch(await fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/ids']), new RegExp(`Document-recorded: ${document.id} ${document.updatedAt}`));
    const next = await sync();
    assert.equal(next.result.exitCode, 0, next.result.stderr);
    assert.match(await show('refs/mdbisync/linear:eng/notes/retro.md'), /The same words on both sides/);
  });

  it('L2-15: a run that stops partway records what it wrote; the next run writes the rest and merges', async () => {
    const files = Array.from({ length: 6 }, (_, index) => `combined/part-${index}.md`);
    await commit(Object.fromEntries(files.map((path, index) => [path, `# Part ${index}\n\nPart ${index}. ${CANARY}\n`])));
    const previous = await rev('refs/mdbisync/linear');
    // The engine reads its test hooks from its own process environment.
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '4' };
    Object.assign(process.env, hooks);
    let first;
    try {
      first = await sync();
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(first.report.complete, false);
    assert.equal(first.report.sync?.created.length, 4);
    assert.equal(first.report.sync?.record?.kind, 'ordinary');
    assert.equal(Object.keys(await ids()).filter((path) => path.startsWith('combined/part-')).length, 4);

    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.deepEqual(second.writes, ['CreateDocument', 'CreateDocument']);
    assert.equal(second.report.complete, true);
    // No file of the tree is left out through the stop and the resume.
    assert.deepEqual(first.report.leftOutRules, []);
    assert.equal(second.report.resumed, true);
    assert.deepEqual(second.report.leftOutRules, []);
    const parents = (await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@'])).split('\n');
    assert.equal(parents.length, 2);
    assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^^']), previous);
    await assertConverged();
    await assertIdempotent();
  });

  it('a document created by a run that died before recording its id is adopted by its title, not created twice', async () => {
    await commit({ 'combined/faq.md': `# FAQ\n\nAnswers. ${CANARY}\n` });
    afterCapture(() => world.linear.documents.push({ id: 'orphan', title: 'faq', projectId: 'project-handbook', createdAt: '2026-01-03T00:00:00.000Z', content: `# FAQ\n\nAnswers. ${CANARY}\n` }));
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, []);
    assert.deepEqual(report.sync?.adopted, ['combined/faq.md']);
    assert.equal((await ids())['combined/faq.md']?.id, 'orphan');
    await assertConverged();
  });

  const uploadUrls = (text: string | null | undefined) => [...(text ?? '').matchAll(/https:\/\/uploads\.linear\.app\/[^)\s]+/g)].map((match) => match[0]);
  /** Upload requests, single or batched, whatever the operation is called. */
  const isUpload = (write: string) => /^FileUpload/.test(write);
  const kinds = (writes: string[]) => writes.map((write) => (isUpload(write) ? 'upload' : write));

  for (const url of [
    'https://evil.example/x',
    'https://uploads.linear.app/workspace/diagram).png',
    'https://uploads.linear.app/workspace/diagram>.png',
    'https://uploads.linear.app/workspace/unrelated.png',
  ]) {
    it(`uploads the tracked attachment instead of reusing a modified cache URL (${url})`, async () => {
      const path = 'eng/media/diagram.png';
      const hash = createHash('sha256').update(TREE[path]!).digest('hex');
      const parent = await rev('refs/mdbisync/uploads');
      const forged = await commitTree(fixture.remote, {
        parents: [parent], base: parent, identity: IDENTITY, message: 'Update upload cache',
        changes: new Map([['uploads.json', JSON.stringify({ [hash]: url })]]),
      });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/uploads', forged, parent]);
      await commit({ 'eng/notes/figure.md': TREE['eng/notes/figure.md']!.replace('What it shows.', 'Edited.') });
      const { result, writes } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(kinds(writes), ['upload', 'UpdateDocument']);
      assert.deepEqual(uploadUrls((await documentOf('eng/notes/figure.md')).content), [world.linear.uploads.at(-1)?.assetUrl]);
      assert.ok(world.linear.documents.every(({content}) => !content?.includes(url)));
    });
  }

  it('a document with an image whose text changed is written; the image is not uploaded again', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const [url] = uploadUrls(figure.content);
    assert.ok(url !== undefined, 'the initial sync did not upload the image');
    const uploadsBefore = world.linear.uploads.length;
    await commit({ 'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nWhat it shows, edited. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, []);
    assert.deepEqual(writes, ['UpdateDocument']);
    assert.equal(world.linear.uploads.length, uploadsBefore);
    assert.deepEqual(uploadUrls(figure.content), [url]);
    assert.match(figure.content ?? '', /edited/);
    // `linear` keeps the relative link: its tree is the tracked tree.
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    await assertIdempotent();
  });

  it('an image in angle brackets that Linear stores without them is recorded as the file spells it; no sync pull request, the next run writes nothing', async () => {
    // Like Linear: the stored text is in Linear's form, a link to an uploaded file stored as a file.
    world.linear.store = (content) => fixText(content.replaceAll(`${UPLOADS_HOST}/`, 'uploaded/')).replaceAll('uploaded/', `${UPLOADS_HOST}/`);
    await commit({
      'eng/media/chart copy.png': Buffer.from('chart copy bytes').toString('latin1'),
      'eng/notes/spaced.md': `# Spaced\n\n![Chart](<../media/chart copy.png>)\n\n${CANARY}\n`,
    });
    const { result } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    const [url] = uploadUrls((await documentOf('eng/notes/spaced.md')).content);
    assert.equal((await documentOf('eng/notes/spaced.md')).content, `# Spaced\n\n![Chart](${url})\n\n${CANARY}`, 'Linear dropped the brackets');
    // Linear's spelling of the same image is no change: the record keeps the file, brackets and all.
    assert.equal(await show('refs/mdbisync/linear:eng/notes/spaced.md'), `# Spaced\n\n![Chart](<../media/chart copy.png>)\n\n${CANARY}\n`);
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    // Nothing to carry to the tracked branch, and nothing to write again.
    assert.deepEqual((await sync()).writes, []);
    await assertIdempotent();
  });

  it('records the file as it is when Linear stores a written document in a form past the Markdown limits, and records the rest', async () => {
    // A chain of tables `fix` cannot end within its budget: putting Linear's form into the file's form would stop.
    world.linear.store = (content) => (content.startsWith('# Plan') ? `${content}\n${'| A |\n| -- |\ntext\n'.repeat(2_000)}` : content);
    const plan = `---\nowner: example\n---\n\n# Plan\n\nStep three. ${CANARY}\n`;
    const review = `# Review\n\nMore findings. ${CANARY}\n`;
    await commit({ 'eng/notes/plan.md': plan, 'eng/notes/review.md': review });
    const { result } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), plan);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/review.md'), review);
    assert.equal((await documentOf('eng/notes/review.md')).content, `# Review\n\nMore findings. ${CANARY}\n`);
    // Until someone edits it, the document is not read, written or left out again.
    await assertIdempotent();
    assert.deepEqual((await sync()).report.sync?.leftOutAtWrite, []);
  });

  it('an update and a create Linear stores nested past the parser limits are recorded as written, not left out', async () => {
    // Quotes nested past the depth limit: reading the stored text for conflict markers would stop.
    const nested = `${'>'.repeat(200)} deep`;
    world.linear.store = (content) => (content.startsWith('# Plan') ? `${content}\n\n${nested}\n` : content);
    const plan = `# Plan\n\nStep four. ${CANARY}\n`;
    const next = `# Plan B\n\nStep one. ${CANARY}\n`;
    await commit({ 'eng/notes/plan.md': plan, 'eng/notes/plan-b.md': next });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.updated, ['eng/notes/plan.md']);
    assert.deepEqual(report.sync?.created, ['eng/notes/plan-b.md']);
    assert.deepEqual(report.sync?.leftOutAtWrite, []);
    for (const path of ['eng/notes/plan.md', 'eng/notes/plan-b.md']) {
      assert.ok((await documentOf(path)).content?.includes(nested), `Linear does not hold the nested text of ${path}`);
    }
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan.md'), plan);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/plan-b.md'), next);
    // The digest of what Linear stored is kept: the next run sees no change in Linear and writes nothing.
    await assertIdempotent();
    assert.deepEqual((await sync()).report.sync?.leftOutAtWrite, []);

    // A move changes only the document's update time; the digest follows it, so a later change in git is written.
    await commit({}, [['eng/notes/plan.md', 'eng/notes/archive/plan.md']]);
    const moved = await sync();
    assert.equal(moved.result.exitCode, 0, moved.result.stderr);
    assert.deepEqual(moved.report.sync?.relocated, [{ from: 'eng/notes/plan.md', to: 'eng/notes/archive/plan.md' }]);
    await commit({ 'eng/notes/archive/plan.md': `# Plan\n\nStep five. ${CANARY}\n` });
    const edited = await sync();
    assert.equal(edited.result.exitCode, 0, edited.result.stderr);
    assert.deepEqual(edited.report.sync?.leftOutAtWrite, []);
    assert.deepEqual(edited.report.sync?.updated, ['eng/notes/archive/plan.md']);
    assert.match((await documentOf('eng/notes/archive/plan.md')).content ?? '', /Step five/);
    await assertIdempotent();
  });

  it('a text Linear stores nested past the parser limits gets its conflict mark from the body sent; removing the markers clears it', async () => {
    const nested = `${'>'.repeat(200)} deep`;
    world.linear.store = (content) => (content.startsWith('# Review') ? `${content}\n\n${nested}\n` : content);
    const document = await documentOf('eng/notes/review.md');
    document.icon = 'Fire';
    document.color = '#123456';
    const conflicted = `# Review\n\n**Sync conflict: git version**\n\nOne way.\n\n**Sync conflict: Linear version**\n\nThe other way.\n\n**Sync conflict: end**\n\n${CANARY}\n`;
    await commit({ 'eng/notes/review.md': conflicted });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.report.sync?.updated, ['eng/notes/review.md']);
    assert.ok(document.content?.includes(nested), 'Linear does not hold the nested text');
    assert.deepEqual({ icon: document.icon, color: document.color }, MARKS.conflict);
    assert.equal(world.linear.comments.size, 1);

    await commit({ 'eng/notes/review.md': `# Review\n\nOne way. ${CANARY}\n` });
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.deepEqual(second.report.sync?.updated, ['eng/notes/review.md']);
    assert.deepEqual({ icon: document.icon, color: document.color }, { icon: 'Fire', color: '#123456' });
    assert.ok([...world.linear.comments.values()].every((comment) => comment.resolved === true), 'the conflict notice is still open');
    assert.equal(((await ids())['eng/notes/review.md'] as { saved?: unknown }).saved, undefined);
    await assertIdempotent();
  });

  it("a document Linear reformats into other Markdown is recorded in Linear's form; its sync pull request merged, the next run writes nothing", async () => {
    // Like Linear: a reference link is stored inline.
    world.linear.store = (content) => fixText(content);
    const file = `# Refs\n\nSee [the site][s].\n\n[s]: https://example.com\n\n${CANARY}\n`;
    await commit({ 'eng/notes/refs.md': file });
    const { result } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/refs.md'), fixText(file));
    assert.notEqual(fixText(file), file);
    world.github.merge = async (pr, sha) => {
      const base = await rev(`refs/heads/${pr.base}`);
      const tree = (await fixture.remote.text(['merge-tree', '--write-tree', base, sha])).split('\n')[0] as string;
      const commit = await fixture.remote.text(['commit-tree', tree, '-p', base, '-p', sha, '-m', `Merge pull request #${pr.number}`], {
        env: { GIT_AUTHOR_NAME: 'bot', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'bot', GIT_COMMITTER_EMAIL: 'bot@example.com' },
      });
      await fixture.remote.run(['update-ref', `refs/heads/${pr.base}`, commit, base]);
      return { sha: commit };
    };
    assert.deepEqual((await sync()).writes, ['POST /pulls']);
    assert.deepEqual((await sync()).writes, ['PUT /pulls/1/merge']);
    assert.equal(await show('refs/heads/main:eng/notes/refs.md'), fixText(file));
    // The run after the merge records it on `linear` and writes nothing to Linear; the next one changes nothing.
    assert.deepEqual((await sync()).writes, []);
    await assertIdempotent();
  });

  it('L2-09: a new image is uploaded once; a second document embedding it reuses the upload', async () => {
    const uploadsBefore = world.linear.uploads.length;
    await commit({
      'eng/media/chart.png': Buffer.from('chart bytes').toString('latin1'),
      'eng/notes/report.md': `# Report\n\n![Chart](../media/chart.png)\n\n${CANARY}\n`,
      'combined/summary.md': `# Summary\n\n![Chart](../eng/media/chart.png)\n\n${CANARY}\n`,
    });
    const { result, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(writes.filter(isUpload).length, 1, 'more than one upload request');
    assert.equal(world.linear.uploads.length, uploadsBefore + 1);
    const [report, summary] = await Promise.all([documentOf('eng/notes/report.md'), documentOf('combined/summary.md')]);
    assert.deepEqual(uploadUrls(report.content), uploadUrls(summary.content));
    assert.equal(uploadUrls(report.content).length, 1);
    const cache = JSON.parse(await show('refs/mdbisync/uploads:uploads.json')) as Record<string, string>;
    assert.ok(Object.values(cache).includes(uploadUrls(report.content)[0] as string));
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    await assertIdempotent();
  });

  it('L2-10: an image with new bytes at the same path is uploaded and its document gets the new URL', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const [before] = uploadUrls(figure.content);
    await commit({ 'eng/media/diagram.png': Buffer.from('second diagram bytes').toString('latin1') });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(kinds(writes), ['upload', 'UpdateDocument']);
    assert.deepEqual(report.sync?.updated, ['eng/notes/figure.md']);
    const [after] = uploadUrls(figure.content);
    assert.ok(after !== undefined && after !== before, 'the document kept the old image');
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    await assertIdempotent();
  });

  for (const failure of ['rejection', 'storage-http', 'storage-reset'] as const) {
    it(`L5-11: an image-only update with ${failure} keeps the old document, syncs other edits and retries`, async () => {
      const figure = await documentOf('eng/notes/figure.md');
      const before = figure.content;
      const recorded = await show('refs/mdbisync/linear:eng/media/diagram.png');
      const cacheBefore = await show('refs/mdbisync/uploads:uploads.json');
      await commit({
        'eng/media/diagram.png': 'replacement diagram bytes',
        'eng/notes/review.md': `# Review\n\nIndependent edit. ${CANARY}\n`,
      });
      if (failure === 'rejection') world.linear.writes.reject = (operation) => isUpload(operation);
      else {
        const base = fakeFetch(world);
        fetchOverride = async (input, init) => {
          if (init?.method === 'PUT' && String(input).startsWith(`${LINEAR_API}/storage/`)) {
            if (failure === 'storage-reset') throw new TypeError('connection reset');
            return new Response('', { status: 503 });
          }
          return base(input, init);
        };
      }
      const first = await sync();
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
      assert.equal(first.report.exitStatus, 'warning');
      assert.equal(first.writes.filter(isUpload).length, 1, 'only the write loop attempts the upload');
      assert.deepEqual(first.report.sync?.failed.map((entry) => entry.path), ['eng/notes/figure.md']);
      assert.deepEqual(first.report.sync?.updated, ['eng/notes/review.md']);
      assert.match(first.summary, /eng\/notes\/figure\.md/);
      assert.equal(figure.content, before, 'the complete previous document stays');
      assert.equal(await show('refs/mdbisync/linear:eng/media/diagram.png'), recorded);
      assert.equal(await show('refs/mdbisync/uploads:uploads.json'), cacheBefore, 'no failed upload URL cached');

      delete world.linear.writes.reject;
      fetchOverride = undefined;
      const second = await sync();
      assert.equal(second.result.exitCode, 0, second.result.stderr);
      assert.deepEqual(second.report.sync?.updated, ['eng/notes/figure.md']);
      assert.notEqual(figure.content, before);
      for (const url of uploadUrls(figure.content)) {
        assert.ok(world.linear.uploads.some((upload) => upload.assetUrl === url && upload.bytes?.equals(Buffer.from('replacement diagram bytes'))));
      }
      assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
      await assertIdempotent();
    });
  }

  it('L5-11: a failing shared image is attempted only in the write loop for each document', async () => {
    await commit({ 'eng/notes/shared.md': `# Shared\n\n![Diagram](../media/diagram.png)\n\n${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    const paths = ['eng/notes/figure.md', 'eng/notes/shared.md'];
    const before = await Promise.all(paths.map(async (path) => (await documentOf(path)).content));
    await commit({ 'eng/media/diagram.png': 'replacement shared diagram' });
    world.linear.writes.reject = (operation) => isUpload(operation);
    const failed = await sync();
    assert.equal(failed.result.exitCode, INCOMPLETE_EXIT_CODE, failed.result.stderr);
    assert.deepEqual(failed.report.sync?.failed.map((entry) => entry.path), paths);
    assert.equal(failed.writes.filter(isUpload).length, paths.length, 'no comparison uploads or automatic per-document retry');
    assert.deepEqual(await Promise.all(paths.map(async (path) => (await documentOf(path)).content)), before);
    delete world.linear.writes.reject;
    const recovered = await sync();
    assert.equal(recovered.result.exitCode, 0, recovered.result.stderr);
    assert.equal(recovered.writes.filter(isUpload).length, 1, 'the recovered shared image uploads once');
    assert.deepEqual(recovered.report.sync?.updated, paths);
    await assertIdempotent();
  });

  for (const create of [false, true]) {
    it(`L5-11: upload rejection leaves a ${create ? 'new' : 'changed'} document unwritten until the next run`, async () => {
      const path = create ? 'eng/notes/new-figure.md' : 'eng/notes/figure.md';
      const before = create ? undefined : (await documentOf(path)).content;
      const text = `# Figure\n\n![New](../media/new.png)\n\n${CANARY}\n`;
      await commit({ [path]: text, 'eng/media/new.png': 'new image bytes' });
      world.linear.writes.reject = (operation) => isUpload(operation);
      const first = await sync();
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
      assert.deepEqual(first.report.sync?.failed.map((entry) => entry.path), [path]);
      if (create) assert.equal((await ids())[path], undefined);
      else assert.equal((await documentOf(path)).content, before);
      delete world.linear.writes.reject;
      const second = await sync();
      assert.equal(second.result.exitCode, 0, second.result.stderr);
      assert.deepEqual(create ? second.report.sync?.created : second.report.sync?.updated, [path]);
      const url = uploadUrls((await documentOf(path)).content)[0];
      assert.ok(world.linear.uploads.some((upload) => upload.assetUrl === url && upload.bytes?.equals(Buffer.from('new image bytes'))));
      assert.equal(await show(`refs/mdbisync/linear:${path}`), text);
      await assertIdempotent();
    });
  }

  for (const imageOnly of [false, true]) {
    it(`L5-12: a missing LFS object leaves out its ${imageOnly ? 'unchanged' : 'new'} document while other edits sync`, async () => {
      const path = imageOnly ? 'eng/notes/figure.md' : 'eng/notes/new-figure.md';
      const before = imageOnly ? (await documentOf(path)).content : undefined;
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize 42\n`;
      await commit({
        [imageOnly ? 'eng/media/diagram.png' : 'eng/media/missing.png']: pointer,
        ...(!imageOnly ? { [path]: `# New figure\n\n![Missing](../media/missing.png)\n\n${CANARY}\n` } : {}),
        'eng/notes/review.md': `# Review\n\nIndependent edit. ${CANARY}\n`,
      });
      const first = await sync();
      assert.equal(first.result.exitCode, 0, first.result.stderr);
      // An unreadable file can turn readable with no git change: the document waits, and the run stays partial.
      assert.equal(first.report.complete, false);
      assert.deepEqual(first.report.sync?.leftOutAtWrite, [{ path, rule: 'upload-unreadable', files: [imageOnly ? 'eng/media/diagram.png' : 'eng/media/missing.png'] }]);
      assert.deepEqual(first.report.sync?.updated, ['eng/notes/review.md']);
      assert.match(first.summary, /upload-unreadable/);
      if (imageOnly) assert.equal((await documentOf(path)).content, before);
      else assert.equal(live().some((document) => document.title === 'new-figure'), false);
      const again = await sync();
      assert.equal(again.result.exitCode, 0, again.result.stderr);
      assert.equal(again.report.complete, false);
      assert.deepEqual(again.report.sync?.leftOutAtWrite, first.report.sync?.leftOutAtWrite);
      assert.deepEqual(again.report.sync?.updated, []);
    });
  }

  for (const create of [false, true]) for (const status of [404, 410, 503]) {
    it(`an LFS object refused with ${status} for a ${create ? 'new' : 'existing'} document ${!create || status === 503 ? 'retries' : 'allows the merge record'}`, async () => {
      const content = Buffer.from('recoverable diagram bytes');
      const oid = createHash('sha256').update(content).digest('hex');
      const server = await fakeLfsServer([content]);
      try {
        server.objectErrors.set(oid, status);
        await new Git(cwd).run(['config', 'lfs.url', server.url]);
        await new Git(cwd).run(['config', 'lfs.transfer.maxretries', '0']);
        const path = create ? 'eng/notes/new-figure.md' : 'eng/notes/figure.md';
        const before = create ? undefined : (await documentOf(path)).content;
        const leftOut = create && status !== 503;
        const text = `# New figure\n\n![Diagram](../media/new.png)\n`;
        await commit({
          [path]: text,
          'eng/media/new.png': `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`,
          'eng/notes/review.md': '# Review\n\nIndependent edit.\n',
        });
        const first = await sync();
        assert.equal(first.result.exitCode, 0, first.result.stderr);
        assert.equal(first.report.complete, leftOut);
        assert.deepEqual(first.report.sync?.leftOutAtWrite, [{ path, rule: 'upload-unreadable', files: ['eng/media/new.png'] }]);
        assert.deepEqual(first.report.sync?.updated, ['eng/notes/review.md']);
        assert.ok(first.summary.includes(`| \`${path}\` | upload-unreadable |`));
        if (create) assert.equal((await ids())[path], undefined);
        else assert.equal((await documentOf(path)).content, before);
        const reserved = create ? JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json'))[path] : undefined;
        if (create) assert.ok(reserved);
        if (leftOut) {
          assert.equal(await rev('refs/mdbisync/linear^2'), await rev('refs/heads/main'));
          assert.equal(await show(`refs/mdbisync/linear:${path}`), text);
          await assertIdempotent();
        } else if (create) {
          await assert.rejects(show(`refs/mdbisync/linear:${path}`));
        }
        server.objectErrors.clear();
        // A confirmed absence is left out until git changes; a transient refusal retries without a git edit.
        if (leftOut) await commit({ [path]: text + '\nAvailable now.\n' });
        const recovered = await sync();
        assert.equal(recovered.result.exitCode, 0, recovered.result.stderr);
        assert.equal(recovered.report.complete, true);
        assert.deepEqual(create ? recovered.report.sync?.created : recovered.report.sync?.updated, [path]);
        if (create) assert.equal((await documentOf(path)).id, reserved);
        await assertIdempotent();
      } finally {
        await server.close();
      }
    });
  }

  it('a sync whose only remaining change is a new document over the upload limit completes, and the document joins once fixed', async () => {
    const path = 'eng/notes/scan.md';
    const text = `# Scan\n\n![Scan](../media/scan.png)\n\n${CANARY}\n`;
    const oversize = `version https://git-lfs.github.com/spec/v1\noid sha256:${'cd'.repeat(32)}\nsize ${11 * 1024 * 1024}\n`;
    await commit({ [path]: text, 'eng/media/scan.png': oversize });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal(first.report.complete, true, 'a file left out at write does not keep the run incomplete');
    assert.deepEqual(first.report.sync?.leftOutAtWrite, [{ path, rule: 'upload-too-large', files: ['eng/media/scan.png'] }]);
    assert.deepEqual(first.report.sync?.created, []);
    assert.equal(first.writes.filter(isUpload).length, 0, 'nothing over the limit is uploaded');
    assert.match(first.summary, /\| `eng\/notes\/scan\.md` \| upload-too-large \|/);
    assert.equal(live().some((document) => document.title === 'scan'), false);
    // The record merges the tracked branch, with the left-out file as git has it, and keeps the id the document gets.
    assert.equal(await rev('refs/mdbisync/linear^2'), await rev('refs/heads/main'));
    assert.equal(await show(`refs/mdbisync/linear:${path}`), text);
    assert.equal((await ids())[path], undefined);
    const reserved = (JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json')) as Record<string, string>)[path];
    assert.ok(reserved !== undefined, 'the left-out document keeps its id');
    // A resume has nothing left to do: it does not try the upload again.
    await assertIdempotent();

    // Fixed in git, the file joins under the id it kept.
    await commit({ 'eng/media/scan.png': 'scan bytes within the limit' });
    const fixed = await sync();
    assert.equal(fixed.result.exitCode, 0, fixed.result.stderr);
    assert.equal(fixed.report.complete, true);
    assert.deepEqual(fixed.report.sync?.created, [path]);
    assert.deepEqual(fixed.report.sync?.leftOutAtWrite, []);
    assert.equal((await documentOf(path)).id, reserved);
    await assertIdempotent();
  });

  it('a new folder whose README links a file over the upload limit gets a heading page; its files are written, and the README waits', async () => {
    const readme = 'eng/notes/scans/README.md';
    const oversize = `version https://git-lfs.github.com/spec/v1\noid sha256:${'ce'.repeat(32)}\nsize ${11 * 1024 * 1024}\n`;
    await commit({
      [readme]: `# Scans\n\n![Scan](../../media/big.png)\n\n${CANARY}\n`,
      'eng/notes/scans/one.md': `# One\n\nThe first scan. ${CANARY}\n`,
      'eng/media/big.png': oversize,
    });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.report.sync?.leftOutAtWrite, [{ path: readme, rule: 'upload-too-large', files: ['eng/media/big.png'] }]);
    assert.equal(first.writes.filter(isUpload).length, 0, 'nothing over the limit is uploaded');
    const page = live().find((document) => document.title === 'scans');
    assert.ok(page !== undefined, 'the folder has its page');
    assert.equal(page.content, '# scans\n');
    assert.equal((await documentOf('eng/notes/scans/one.md')).parentDocumentId, page.id);

    // Fixed in git, the README becomes the page's text.
    await commit({ 'eng/media/big.png': 'scan bytes within the limit' });
    const fixed = await sync();
    assert.equal(fixed.result.exitCode, 0, fixed.result.stderr);
    assert.deepEqual(fixed.report.sync?.leftOutAtWrite, []);
    assert.equal((await documentOf(readme)).id, page.id);
    assert.match(page.content ?? '', /Scan/);
    await assertTree();
    await assertConverged();
  });

  it('a partial record keeps a new document over the upload limit as the tip has it', async () => {
    const path = 'eng/notes/scan.md';
    const text = `# Scan\n\n![Scan](../media/scan.png)\n\n${CANARY}\n`;
    const oversize = `version https://git-lfs.github.com/spec/v1\noid sha256:${'ef'.repeat(32)}\nsize ${11 * 1024 * 1024}\n`;
    await commit({ [path]: text, 'eng/media/scan.png': oversize, 'eng/notes/review.md': `# Review\n\nAnother edit. ${CANARY}\n` });
    world.linear.writes.reject = (operation) => operation === 'UpdateDocument';
    const first = await sync();
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE, first.result.stderr);
    assert.equal(first.report.complete, false);
    assert.deepEqual(first.report.sync?.failed.map((entry) => entry.path), ['eng/notes/review.md']);
    assert.deepEqual(first.report.sync?.leftOutAtWrite, [{ path, rule: 'upload-too-large', files: ['eng/media/scan.png'] }]);
    // The record does not take the tracked branch in, so it does not hold the left-out file either.
    await assert.rejects(show(`refs/mdbisync/linear:${path}`));
    delete world.linear.writes.reject;
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(second.report.complete, true);
    assert.deepEqual(second.report.sync?.updated, ['eng/notes/review.md']);
    assert.deepEqual(second.report.sync?.leftOutAtWrite, first.report.sync?.leftOutAtWrite);
    assert.equal(await show(`refs/mdbisync/linear:${path}`), text);
    await assertIdempotent();
  });

  it('a renamed project folder needs no write, and the id map follows the files', async () => {
    // The folder's files in the form the repository's linear-format hook keeps: the capture after the move writes the
    // same text, so the move opens no pull request and the next edit merges without a conflict. Linear holds the same
    // Markdown: no write.
    const notes = Object.keys(TREE).filter((path) => path.startsWith('eng/notes/'));
    await commit(Object.fromEntries(notes.map((path) => [path, fixText(TREE[path]!)])));
    assert.deepEqual((await sync()).writes, []);
    // Linear stores no final newline either.
    for (const path of notes) {
      const id = (await ids())[path]?.id;
      const document = world.linear.documents.find((d) => d.id === id);
      if (document?.content !== undefined) document.content = document.content.replace(/\n+$/, '');
    }
    const before = await documentOf('eng/notes/review.md');
    await commit({}, [['eng/notes', 'eng/fieldnotes']]);
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.writes, []);
    assert.equal((await ids())['eng/fieldnotes/review.md']?.id, before.id);
    assert.equal((await ids())['eng/notes/review.md'], undefined);
    // The next edit writes the same document; nothing is trashed or created.
    await commit({ 'eng/fieldnotes/review.md': `# Review\n\nLater edit. ${CANARY}` });
    const second = await sync();
    // Before its README came, eng/fieldnotes/ had the team place of eng/: that counts as a move, so its record also
    // goes to the tracked branch, in a pull request that changes no file.
    assert.deepEqual(second.writes, ['POST /pulls', 'UpdateDocument']);
    assert.match(before.content ?? '', /Later edit/);
    await assertConverged();
  });

  /** Long enough that git still sees the rename after the footnote is added. */
  const LONG_REVIEW = `# Review\n\n${Array.from({ length: 12 }, (_, index) => `Finding number ${index} of the review, with its context.`).join('\n\n')}\n\n${CANARY}\n`;

  /**
   * Syncs a long review, then renames it to `eng/notes/review-notes.md` and adds a footnote, which leaves the new
   * file out: the rename waits. Returns the document, its record before the rename and the run that held it.
   */
  async function heldReview() {
    await commit({ 'eng/notes/review.md': LONG_REVIEW });
    assert.equal((await sync()).result.exitCode, 0);
    const document = await documentOf('eng/notes/review.md');
    const recorded = await show('refs/mdbisync/linear:eng/notes/review.md');
    await commit({ 'eng/notes/review.md': null, 'eng/notes/review-notes.md': LONG_REVIEW.replace('Finding number 0', 'Finding number 0.[^1]') + '\n[^1]: A note.\n' });
    return { document, recorded, held: await sync() };
  }

  it('a file renamed to one that is left out keeps its document where it is; the run is not complete', async () => {
    const { document, recorded, held: { result, report, writes } } = await heldReview();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['POST /pulls']);
    assert.equal(document.trashed, undefined);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'renamed-to-unwritable' }]);
    assert.equal(report.complete, false);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/review.md'), recorded);
    assert.equal((await ids())['eng/notes/review.md']?.id, document.id);
  });

  it('a file moved so that its image no longer resolves is left out, and its document keeps the image it has', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const content = figure.content;
    const recorded = await show('refs/mdbisync/linear:eng/notes/figure.md');
    // From the new folder, `../media/diagram.png` names `eng/notes/media/diagram.png`, which the commit does not have.
    await commit({}, [['eng/notes/figure.md', 'eng/notes/old/figure.md']]);
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['POST /pulls']);
    assert.ok(report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/old/figure.md' && entry.rules.includes('image-file-missing')));
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/figure.md', reason: 'renamed-to-unwritable' }]);
    assert.equal(figure.content, content);
    assert.equal(await show('refs/mdbisync/linear:eng/notes/figure.md'), recorded);
    assert.equal((await ids())['eng/notes/figure.md']?.id, figure.id);
  });

  it('a file renamed to one that is left out and then fixed is written at its new path, not taken for a conflict', async () => {
    const { document, held } = await heldReview();
    assert.deepEqual(held.report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'renamed-to-unwritable' }]);
    const fixed = LONG_REVIEW.replace('Finding number 0', 'Finding number 0, fixed');
    await commit({ 'eng/notes/review-notes.md': fixed });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.updated, ['eng/notes/review-notes.md']);
    assert.deepEqual(report.sync?.skipped, []);
    assert.equal(report.complete, true);
    assert.equal(document.trashed, undefined);
    assert.equal(document.title, 'review-notes');
    assert.ok((document.content ?? '').includes('Finding number 0, fixed'));
    assert.deepEqual(report.sync?.conflicts, []);
    assert.doesNotMatch(document.content ?? '', /Sync conflict/);
    assert.equal((await ids())['eng/notes/review-notes.md']?.id, document.id);
    assert.equal((await ids())['eng/notes/review.md'], undefined);
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
  });

  it('a Linear edit of a document whose rename waits still conflicts with the fix in git', async () => {
    const { document, held } = await heldReview();
    assert.deepEqual(held.report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'renamed-to-unwritable' }]);
    document.content = (document.content ?? '').replace('Finding number 0 of the review', 'Finding number 0, typed in Linear');
    touch(document);
    await commit({ 'eng/notes/review-notes.md': LONG_REVIEW.replace('Finding number 0 of the review', 'Finding number 0, fixed in git') });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(report.capture?.changed.includes('eng/notes/review.md'));
    assert.deepEqual(report.sync?.conflicts, ['eng/notes/review-notes.md']);
    assert.equal((await ids())['eng/notes/review-notes.md']?.id, document.id);
    for (const text of [document.content ?? '', await show('refs/mdbisync/linear:eng/notes/review-notes.md')]) {
      assert.match(text, /<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: git version\*\*\n\nFinding number 0, fixed in git[^\n]+\n\n<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: Linear version\*\*\n\nFinding number 0, typed in Linear[^\n]+\n\n<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: end\*\*/);
    }
  });

  it('files left out next to a waiting rename are written once fixed, not taken for conflicts', async () => {
    const plan = await documentOf('eng/notes/plan.md');
    const figure = await documentOf('eng/notes/figure.md');
    // The move leaves the figure out, so its rename waits and the record is partial; in the same commit an
    // existing file and a new one gain a footnote and are left out as well.
    await commit(
      {
        'eng/notes/plan.md': `---\nowner: example\n---\n\n# Plan\n\nSteps one and two.[^1] ${CANARY}\n\n[^1]: A note.\n`,
        'eng/notes/extra.md': `# Extra\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n`,
      },
      [['eng/notes/figure.md', 'eng/notes/old/figure.md']],
    );
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.report.sync?.skipped, [{ path: 'eng/notes/figure.md', reason: 'renamed-to-unwritable' }]);
    await commit({
      'eng/notes/plan.md': `---\nowner: example\n---\n\n# Plan\n\nSteps one and two, fixed. ${CANARY}\n`,
      'eng/notes/extra.md': `# Extra\n\nA claim, fixed. ${CANARY}\n`,
    });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.conflicts, []);
    assert.deepEqual(report.sync?.updated, ['eng/notes/plan.md']);
    assert.deepEqual(report.sync?.created, ['eng/notes/extra.md']);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/figure.md', reason: 'renamed-to-unwritable' }]);
    assert.match(plan.content ?? '', /Steps one and two, fixed\./);
    assert.doesNotMatch(plan.content ?? '', /Sync conflict/);
    assert.equal(figure.trashed, undefined);
  });

  it('a file moved so that its image no longer resolves and then fixed is written at its new path, not taken for a conflict', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    await commit({}, [['eng/notes/figure.md', 'eng/notes/old/figure.md']]);
    assert.deepEqual((await sync()).report.sync?.skipped, [{ path: 'eng/notes/figure.md', reason: 'renamed-to-unwritable' }]);
    await commit({ 'eng/notes/old/figure.md': `# Figure\n\n![Diagram](../../media/diagram.png)\n\nWhat it shows. ${CANARY}\n` });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.updated, ['eng/notes/old/figure.md']);
    assert.deepEqual(report.sync?.skipped, []);
    assert.equal(report.complete, true);
    assert.equal(figure.trashed, undefined);
    assert.deepEqual(report.sync?.conflicts, []);
    assert.equal(uploadUrls(figure.content).length, 1);
    assert.match(figure.content ?? '', /What it shows\./);
    assert.doesNotMatch(figure.content ?? '', /Sync conflict/);
    assert.equal((await ids())['eng/notes/old/figure.md']?.id, figure.id);
    assert.equal((await ids())['eng/notes/figure.md'], undefined);
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
  });

  async function clearUploadCache() {
    const empty = await fixture.remote.text(['hash-object', '-w', '--stdin'], { input: '{}\n' });
    const tree = await fixture.remote.text(['mktree'], { input: `100644 blob ${empty}\tuploads.json\n` });
    const lost = await fixture.remote.text(['commit-tree', tree, '-p', 'refs/mdbisync/uploads', '-m', 'Cache lost'], {
      env: { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.com', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.com' },
    });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/uploads', lost]);
  }

  it('with the upload cache lost, a document that Linear still holds as captured takes a git edit', async () => {
    const path = 'eng/notes/figure.md';
    const figure = await documentOf(path);
    const previousUrl = uploadUrls(figure.content)[0]!;
    const uploadsBefore = world.linear.uploads.length;
    const legacyIds = await ids();
    const key = new PushedKey('client-secret', 'owner/repo');
    const blob = await rev(`refs/mdbisync/linear:${path}`);
    const before = legacyIds[path]!;
    assert.ok(key.verifiesObserved(path, before.id, blob, before.observedDigest!, before.observedMac));
    delete before.observedMac;
    const parent = await rev('refs/mdbisync/ids');
    const legacy = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
      changes: new Map([['ids.json', JSON.stringify(legacyIds, null, 2) + '\n']]), message: 'Record document ids' });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', legacy]);
    assert.equal((await sync()).result.exitCode, 0);
    const migrated = (await ids())[path]!;
    assert.equal(migrated.observedDigest, before.observedDigest);
    assert.ok(key.verifiesObserved(path, migrated.id, blob, migrated.observedDigest!, migrated.observedMac));
    await assertIdempotent();
    await clearUploadCache();
    await commit({ 'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nWhat it shows, edited. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, []);
    // The capture does not read the figure again: the record holds it as Linear does. Its image is not in the
    // cache, so it is uploaded once more, and the cache records the new upload.
    assert.deepEqual(kinds(writes), ['upload', 'UpdateDocument']);
    assert.equal(world.linear.uploads.length, uploadsBefore + 1);
    const [url] = uploadUrls(figure.content);
    assert.ok(url !== undefined && url !== previousUrl, 'the figure does not link the new upload');
    assert.ok((await show('refs/mdbisync/uploads:uploads.json')).includes(url));
    assert.ok((await show('refs/mdbisync/linear:eng/notes/figure.md')).includes('../media/diagram.png'));
  });

  for (const change of ['delete', 'edit'] as const) {
    it(`preserves a Linear edit after capture when git would ${change} a document whose attachment is uncached`, async () => {
      const path = 'eng/notes/figure.md';
      const figure = await documentOf(path);
      await clearUploadCache();
      const edited = `${figure.content}\n\nAdded in Linear. ${CANARY}\n`;
      afterCapture(() => { figure.content = edited; touch(figure); });
      await commit({ [path]: change === 'delete' ? null : `# Figure\n\nChanged in git. ${CANARY}\n` });

      const { result, report, writes } = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(writes, []);
      assert.deepEqual(report.sync?.skipped, [{ path, reason: 'edited-in-linear' }]);
      assert.equal(figure.trashed, undefined);
      assert.equal(figure.content, edited);
    });
  }

  for (const concurrentEdit of [false, true]) {
    it(`checks the document body returned when restoring its decoration (${concurrentEdit ? 'Linear edited' : 'body unchanged'})`, async () => {
      const path = 'eng/notes/figure.md';
      const figure = await documentOf(path);
      const entries = await ids();
      entries[path]!.saved = {icon: null, color: null};
      figure.icon = 'Fire';
      touch(figure);
      const parent = await rev('refs/mdbisync/ids');
      const marked = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
        changes: new Map([['ids.json', JSON.stringify(entries, null, 2) + '\n']]), message: 'Record saved decoration' });
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', marked]);
      await fixture.remote.run(['update-ref', '-d', 'refs/mdbisync/uploads']);
      await commit({[path]: null});
      const edited = `${figure.content}\n\nAdded in Linear. ${CANARY}\n`;
      if (concurrentEdit) world.linear.writes.reject = (operation) => {
        if (operation === 'UpdateDocument') { figure.content = edited; touch(figure); }
        return false;
      };

      const {result, report} = await sync();
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(figure.icon, null);
      assert.deepEqual(report.sync?.skipped, concurrentEdit ? [{path, reason: 'edited-in-linear'}] : []);
      assert.equal(figure.trashed, concurrentEdit ? undefined : true);
      if (concurrentEdit) assert.equal(figure.content, edited);
    });
  }

  it('a file removed in git trashes its document when Linear only re-spells it and its files are downloaded again', async () => {
    const path = 'eng/notes/figure.md';
    const figure = await documentOf(path);
    // Linear's spelling of the same document (a heading with trailing spaces, which `fix` trims), and no upload cache.
    figure.content = (figure.content ?? '').replace('# Figure', '# Figure  ');
    touch(figure);
    await fixture.remote.run(['update-ref', '-d', 'refs/mdbisync/uploads']);
    await commit({[path]: null});
    const {result, report} = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.decided, []);
    assert.equal(figure.trashed, true);
  });

  it('a write Linear rejects is listed, and the run exits to be run again', async () => {
    world.linear.writes.reject = (operation) => operation === 'UpdateDocument';
    await commit({ 'eng/notes/review.md': `# Review\n\nEdited. ${CANARY}\n` });
    const { result, report } = await sync();
    assert.equal(result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(report.code, 'write-failed');
    assert.deepEqual(report.sync?.failed.map((entry) => entry.path), ['eng/notes/review.md']);
    // Nothing was written, so `linear` stays where it was.
    assert.equal(report.sync?.record, null);
  });

  it('a caption edited in git after a partial run that changed its image reaches Linear', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const review = await documentOf('eng/notes/review.md');
    // The figure takes the new image; the review, edited in Linear meanwhile, is skipped: the record is partial and
    // keeps the old bytes.
    afterCapture(() => { review.content = `# Review\n\nTyped in Linear meanwhile. ${CANARY}`; touch(review); });
    await commit({
      'eng/media/diagram.png': await readFile(new URL('../../test/fixtures/assets/pixel.png', import.meta.url)),
      'eng/notes/review.md': `# Review\n\nEdited too. ${CANARY}\n`,
    });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.report.sync?.updated, ['eng/notes/figure.md']);
    assert.deepEqual(first.report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'edited-in-linear' }]);
    await commit({ 'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nA new caption. ${CANARY}\n` });
    for (let run = 0; run < 3 && !/A new caption/.test(figure.content ?? ''); run += 1) assert.equal((await sync()).result.exitCode, 0);
    assert.match(figure.content ?? '', /A new caption/);
  });

  it('an image update Linear rejects is tried again by the next run', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const [before] = uploadUrls(figure.content);
    world.linear.writes.reject = (operation) => operation === 'UpdateDocument';
    await commit({
      'eng/media/diagram.png': Buffer.from('second diagram bytes').toString('latin1'),
      'eng/notes/review.md': `# Review\n\nEdited too. ${CANARY}\n`,
    });
    const first = await sync();
    assert.equal(first.result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.deepEqual(uploadUrls(figure.content), [before]);
    delete world.linear.writes.reject;
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.notDeepEqual(uploadUrls(figure.content), [before]);
    assert.equal(second.report.complete, true);
    await assertIdempotent();
  });

  it('a document moved to another project in Linear since the capture is not moved or trashed by git', async () => {
    const document = await documentOf('eng/notes/review.md');
    afterCapture(() => { document.projectId = 'project-archive'; touch(document); });
    await commit({ 'eng/notes/review.md': null });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, []);
    assert.equal(document.trashed, undefined);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'edited-in-linear' }]);
  });

  it('an image whose name is percent-encoded in its link is found when its bytes change', async () => {
    await commit({
      'eng/media/part#1.png': Buffer.from('part bytes').toString('latin1'),
      'eng/notes/part.md': `# Part\n\n![Part](../media/part%231.png)\n\n${CANARY}\n`,
    });
    assert.equal((await sync()).result.exitCode, 0);
    const part = await documentOf('eng/notes/part.md');
    const [before] = uploadUrls(part.content);
    assert.ok(before !== undefined, 'the image was not uploaded');
    await commit({ 'eng/media/part#1.png': Buffer.from('new part bytes').toString('latin1') });
    const { result, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(kinds(writes), ['upload', 'UpdateDocument']);
    assert.notDeepEqual(uploadUrls(part.content), [before]);
  });

  it('a written text with conflict markers gets the conflict mark; removing them restores the icon', async () => {
    const document = await documentOf('eng/notes/review.md');
    document.icon = 'Fire';
    document.color = '#123456';
    const conflicted = `# Review\n\n**Sync conflict: git version**\n\nOne way.\n\n**Sync conflict: Linear version**\n\nThe other way.\n\n**Sync conflict: end**\n\n${CANARY}\n`;
    await commit({ 'eng/notes/review.md': conflicted });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.equal(document.icon, 'Alert');
    assert.equal(world.linear.comments.size, 1);
    assert.ok(![...world.linear.comments.values()].some((comment) => comment.body.includes(CANARY)), 'a comment holds content');
    const saved = (await ids())['eng/notes/review.md'] as { id: string; saved?: { icon: string | null; color: string | null } };
    assert.deepEqual({ icon: saved.saved?.icon, color: saved.saved?.color }, { icon: 'Fire', color: '#123456' });

    await commit({ 'eng/notes/review.md': `# Review\n\nOne way. ${CANARY}\n` });
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.equal(document.icon, 'Fire');
    assert.equal(document.color, '#123456');
    assert.equal(((await ids())['eng/notes/review.md'] as { saved?: unknown }).saved, undefined);
    await assertIdempotent();
  });

  it('a left-out file fixed in git does not overwrite an edit made in Linear after capture', async () => {
    const document = await documentOf('eng/notes/review.md');
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings.[^1] ${CANARY}\n\n[^1]: A note.\n` });
    assert.deepEqual((await sync()).writes, ['POST /pulls']);
    afterCapture(() => { document.content = `# Review\n\nTyped in Linear meanwhile. ${CANARY}\n`; touch(document); });
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings, fixed in git. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['PATCH /pulls/1']);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'edited-in-linear' }]);
    assert.match(document.content ?? '', /Typed in Linear meanwhile/);
  });

  it('an edit of an excluded file made before capture is recorded and conflicts with a different git fix', async () => {
    const document = await documentOf('eng/notes/review.md');
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings.[^1] ${CANARY}\n\n[^1]: A note.\n` });
    assert.deepEqual((await sync()).writes, ['POST /pulls']);
    document.content = `# Review\n\nTyped in Linear meanwhile. ${CANARY}\n`;
    touch(document);
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings, fixed in git. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // Both versions are written between the conflict markers, and the document gets the conflict mark and its notice.
    assert.deepEqual(writes, ['UpdateDocument', 'UpdateDocument', 'CommentOnDocument', 'PATCH /pulls/1']);
    assert.deepEqual(report.sync?.skipped, []);
    assert.deepEqual(report.sync?.conflicts, ['eng/notes/review.md']);
    assert.ok(report.capture?.changed.includes('eng/notes/review.md'));
    for (const text of [document.content ?? '', await show('refs/mdbisync/linear:eng/notes/review.md')]) {
      assert.match(text, /<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: git version\*\*\n\nFindings, fixed in git\. [^\n]+\n\n<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: Linear version\*\*\n\nTyped in Linear meanwhile\. [^\n]+\n\n<!-- linear:callout color=#f2c94c -->\n> \[!WARNING\]\n> \*\*Sync conflict: end\*\*/);
    }
  });

  it('a left-out file is compared with what Linear was given, not with a git version it never received', async () => {
    const document = await documentOf('eng/notes/review.md');
    // Two git commits between runs: a clean version Linear never receives, then one the linter leaves out.
    await commit({ 'eng/notes/review.md': `# Review\n\nA version Linear never sees. ${CANARY}\n` });
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings.[^1] ${CANARY}\n\n[^1]: A note.\n` });
    assert.deepEqual((await sync()).writes, ['POST /pulls']);
    await commit({ 'eng/notes/review.md': `# Review\n\nFindings, fixed in git. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, []);
    assert.deepEqual(writes, ['UpdateDocument', 'PATCH /pulls/1']);
    assert.match(document.content ?? '', /fixed in git/);
  });

  it('a link to another synchronized document is written as its Linear URL; `linear` keeps the relative link', async () => {
    const plan = await documentOf('eng/notes/plan.md');
    await commit({ 'eng/notes/review.md': `# Review\n\nSee [the plan](plan.md). ${CANARY}\n` });
    const { result, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, ['UpdateDocument']);
    const review = await documentOf('eng/notes/review.md');
    assert.ok((review.content ?? '').includes(plan.id) || (review.content ?? '').includes('linear.app'), 'the link was not written as a Linear URL');
    assert.ok(!(review.content ?? '').includes('](plan.md)'), 'the relative link reached Linear');
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    await assertIdempotent();
  });

  it('a refused reservation of another tracked file\'s id leaves links to that file as they are', async () => {
    const plan = await documentOf('eng/notes/plan.md');
    await commit({ 'eng/notes/review.md': `# Review\n\nSee [the plan](plan.md). ${CANARY}\n` });
    assert.equal((await sync()).result.exitCode, 0);
    // A reservation in the unsigned state names the plan's id for a new file.
    const entries = JSON.parse(await show('refs/mdbisync/ids:reserved-ids.json').catch(() => '{}')) as Record<string, string>;
    const parent = await rev('refs/mdbisync/ids');
    const forged = await commitTree(fixture.remote, { parents: [parent], base: parent, identity: IDENTITY,
      changes: new Map([['reserved-ids.json', JSON.stringify({ ...entries, 'eng/notes/fresh.md': plan.id }, null, 2) + '\n']]), message: 'Reserve another file\'s id' });
    await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', forged]);
    // The review still links the plan: its edit in git, with the new file, reaches its document.
    await commit({ 'eng/notes/fresh.md': '# Fresh\n\nA new document.\n', 'eng/notes/review.md': `# Review\n\nSee [the plan](plan.md) again. ${CANARY}\n` });
    const edited = await sync();
    assert.equal(edited.result.exitCode, 0, edited.result.stderr);
    assert.deepEqual(edited.report.sync?.skipped, []);
    assert.ok((await documentOf('eng/notes/fresh.md')).id !== plan.id);
    const review = await documentOf('eng/notes/review.md');
    assert.ok((review.content ?? '').includes('again'), 'the edit did not reach the review');
    assert.ok((review.content ?? '').includes(plan.id), 'the link no longer names the plan');
  });

  /** Leaves a file out with one commit, syncs, fixes it with another, syncs; the fix must reach the untouched document. */
  async function leftOutThenFixed(breaking: Record<string, string | null>, fixing: Record<string, string | null>, path: string) {
    const document = await documentOf(path);
    await commit(breaking);
    assert.equal((await sync()).result.exitCode, 0);
    await commit(fixing);
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, [], 'an untouched document was taken for a Linear edit');
    assert.equal(report.complete, true);
    return document;
  }

  it('a file left out for a title collision and then fixed reaches its untouched document', async () => {
    const document = await leftOutThenFixed(
      { 'eng/notes/review.md': `# Review\n\nAn edit made while colliding. ${CANARY}\n`, 'eng/notes/Review.md': `# Other\n\nSame title. ${CANARY}\n` },
      { 'eng/notes/Review.md': null, 'eng/notes/review.md': `# Review\n\nAfter the collision. ${CANARY}\n` },
      'eng/notes/review.md',
    );
    assert.match(document.content ?? '', /After the collision/);
  });

  it('a commit that skipped the hook with an image that is no file of the repository leaves its documents out until the image is committed', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const content = figure.content;
    const text = `# New figure\n\n![Missing](../media/missing.png)\n\n${CANARY}\n`;
    // The image of an existing document is removed, and a new document names one never committed.
    await commit({ 'eng/media/diagram.png': null, 'eng/notes/new-figure.md': text });
    const first = await sync();
    assert.equal(first.result.exitCode, 0, first.result.stderr);
    assert.deepEqual(first.writes, ['POST /pulls']);
    assert.deepEqual(first.report.sync?.leftOut, [
      { path: 'eng/notes/figure.md', rules: ['image-file-missing'] },
      { path: 'eng/notes/new-figure.md', rules: ['image-file-missing'] },
    ]);
    assert.deepEqual(first.report.leftOutRules, ['image-file-missing']);
    assert.equal(figure.content, content);
    assert.equal(live().some((document) => document.title === 'new-figure'), false);
    assert.ok(!world.linear.documents.some((document) => (document.content ?? '').includes('missing.png')), 'an unresolved image path reached Linear');

    // Both images committed: the new document is created with its upload, the other keeps its document.
    await commit({ 'eng/media/diagram.png': Buffer.from('first diagram bytes').toString('latin1'), 'eng/media/missing.png': 'missing image bytes' });
    const second = await sync();
    assert.equal(second.result.exitCode, 0, second.result.stderr);
    assert.deepEqual(second.report.sync?.created, ['eng/notes/new-figure.md']);
    assert.deepEqual(second.report.sync?.leftOut, []);
    assert.equal(uploadUrls((await documentOf('eng/notes/new-figure.md')).content).length, 1);
    assert.equal((await ids())['eng/notes/figure.md']?.id, figure.id);
    await assertIdempotent();
  });

  it('a document whose image is removed after an image-only update and then restored is not taken for a Linear edit', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    await commit({ 'eng/media/diagram.png': Buffer.from('second diagram bytes').toString('latin1') });
    assert.deepEqual(kinds((await sync()).writes), ['upload', 'UpdateDocument']);
    const content = figure.content;
    await commit({ 'eng/media/diagram.png': null });
    assert.deepEqual((await sync()).writes, ['POST /pulls']);
    // Restored with other bytes: the document gets the new image.
    await commit({ 'eng/media/diagram.png': Buffer.from('third diagram bytes').toString('latin1') });
    const { result, report } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(report.sync?.skipped, []);
    assert.deepEqual(report.sync?.updated, ['eng/notes/figure.md']);
    assert.equal(report.complete, true);
    assert.notEqual(figure.content, content);
    assert.ok(!report.sync?.leftOut.some((entry) => entry.path === 'eng/notes/figure.md'));
    await assertIdempotent();
  });

  it('a file left out for a missing image in the commit that moves its folder to another project is moved and written once fixed', async () => {
    const document = await leftOutThenFixed(
      {
        'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n`,
        'eng/notes/review.md': `# Review\n\n![Chart](chart.png)\n\nFindings. ${CANARY}\n`,
      },
      { 'eng/notes/chart.png': 'chart bytes', 'eng/notes/review.md': `# Review\n\n![Chart](chart.png)\n\nFindings, fixed. ${CANARY}\n` },
      'eng/notes/review.md',
    );
    assert.equal(document.projectId, 'project-archive');
    assert.match(document.content ?? '', /fixed/);
  });

  it('a file left out in the commit that moves its folder to another project is moved and written once fixed', async () => {
    const document = await leftOutThenFixed(
      {
        'eng/notes/README.md': `---\nlinear-project: Archive\n---\n\n# Field notes\n\n${CANARY}\n`,
        'eng/notes/review.md': `# Review\n\nFindings.[^1] ${CANARY}\n\n[^1]: A note.\n`,
      },
      { 'eng/notes/review.md': `# Review\n\nFindings, fixed. ${CANARY}\n` },
      'eng/notes/review.md',
    );
    assert.equal(document.projectId, 'project-archive');
    assert.match(document.content ?? '', /fixed/);
  });

  it('a file left out in the commit that changes its image is written with the new image once fixed', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const [before] = uploadUrls(figure.content);
    await leftOutThenFixed(
      {
        'eng/media/diagram.png': Buffer.from('second diagram bytes').toString('latin1'),
        'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nWhat it shows.[^1] ${CANARY}\n\n[^1]: A note.\n`,
      },
      { 'eng/notes/figure.md': `# Figure\n\n![Diagram](../media/diagram.png)\n\nWhat it shows, fixed. ${CANARY}\n` },
      'eng/notes/figure.md',
    );
    const [after] = uploadUrls(figure.content);
    assert.ok(after !== undefined && after !== before, 'the document kept the old image');
  });

  it('a file that stopped being text and became text again reaches its untouched document', async () => {
    const document = await leftOutThenFixed(
      { 'eng/notes/review.md': `# Review\n\nBroken\u0000bytes. ${CANARY}\n` },
      { 'eng/notes/review.md': `# Review\n\nText again. ${CANARY}\n` },
      'eng/notes/review.md',
    );
    assert.match(document.content ?? '', /Text again/);
  });

  it('a move that makes a relative link point at another image writes the other image', async () => {
    await commit({ 'eng/notes/media/diagram.png': Buffer.from('a different diagram').toString('latin1') });
    assert.equal((await sync()).result.exitCode, 0);
    const figure = await documentOf('eng/notes/figure.md');
    const [before] = uploadUrls(figure.content);
    // From eng/notes/sub/, `../media/diagram.png` is eng/notes/media/diagram.png.
    await commit({}, [['eng/notes/figure.md', 'eng/notes/sub/figure.md']]);
    const { result, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The new folder's page first; the document moves under it with its new image in one write.
    assert.deepEqual(kinds(writes), ['CreateDocument', 'upload', 'UpdateDocument']);
    const [after] = uploadUrls(figure.content);
    assert.ok(after !== undefined && after !== before, 'the moved document kept the old image');
    assert.equal(figure.title, 'figure');
    assert.equal(figure.parentDocumentId, (await pageOf('eng/notes/sub')).id);
  });

  it('a file renamed in the same commit that changes its image is written with the new image', async () => {
    const figure = await documentOf('eng/notes/figure.md');
    const [before] = uploadUrls(figure.content);
    await commit({ 'eng/media/diagram.png': Buffer.from('second diagram bytes').toString('latin1') }, [['eng/notes/figure.md', 'eng/notes/illustration.md']]);
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(kinds(writes), ['upload', 'UpdateDocument']);
    assert.equal(figure.title, 'illustration');
    const [after] = uploadUrls(figure.content);
    assert.ok(after !== undefined && after !== before, 'the renamed document kept the old image');
    assert.equal(report.complete, true);
    assert.equal(await rev('refs/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    await assertIdempotent();
  });

  /** What a capture does for an edit in Linear: the document's new text, committed onto `linear`. */
  async function captured(path: string, text: string) {
    const document = await documentOf(path);
    document.content = body(path, text);
    touch(document);
    await person.run(['fetch', '--quiet', 'origin', '+refs/mdbisync/linear:refs/captured']);
    await person.run(['checkout', '--quiet', '--detach', 'refs/captured']);
    await writeFile(join(personDir, path), text);
    await person.run(['commit', '--quiet', '-am', 'Captured']);
    await person.run(['push', '--quiet', 'origin', 'HEAD:refs/mdbisync/linear']);
    await signTip(fixture.remote);
    await person.run(['checkout', '--quiet', 'main']);
  }

  it('edits of different paragraphs on both sides merge, and the merged text is written', async () => {
    await captured('eng/backend/notes.md', `# Notes\n\nFirst paragraph.\n\nSecond paragraph, edited in Linear. ${CANARY}\n`);
    const previous = await rev('refs/mdbisync/linear');
    await commit({ 'eng/backend/notes.md': `# Notes\n\nFirst paragraph, edited in git.\n\nSecond paragraph. ${CANARY}\n` });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The Linear edit goes to the tracked branch through the sync pull request; the git edit goes to Linear.
    assert.deepEqual(writes, ['POST /pulls', 'UpdateDocument']);
    assert.equal((await documentOf('eng/backend/notes.md')).content, `# Notes\n\nFirst paragraph, edited in git.\n\nSecond paragraph, edited in Linear. ${CANARY}\n`);
    assert.equal(report.complete, true);
    await assertMergeRecord(previous);
  });

  it('edits of the same paragraph on both sides are written with conflict markers; the record is a merge commit', async () => {
    const linearText = `# Notes\n\nFirst paragraph, Linear's way.\n\nSecond paragraph. ${CANARY}\n`;
    await captured('eng/backend/notes.md', linearText);
    await commit({
      'eng/backend/notes.md': `# Notes\n\nFirst paragraph, git's way.\n\nSecond paragraph. ${CANARY}\n`,
      'eng/notes/review.md': `# Review\n\nAnother edit. ${CANARY}\n`,
    });
    const { result, report, writes } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    // The marked text, the conflict mark and its notice, then the other document.
    assert.deepEqual(writes, ['UpdateDocument', 'UpdateDocument', 'CommentOnDocument', 'UpdateDocument']);
    assert.deepEqual(report.sync?.skipped, []);
    assert.deepEqual(report.sync?.conflicts, ['eng/backend/notes.md']);
    const marked = `# Notes\n\n${markerCallout(MARKERS.git)}\n\nFirst paragraph, git's way.\n\n${markerCallout(MARKERS.linear)}\n\nFirst paragraph, Linear's way.\n\n${markerCallout(MARKERS.end)}\n\nSecond paragraph. ${CANARY}\n`;
    assert.equal((await documentOf('eng/backend/notes.md')).content, marked);
    assert.equal(report.sync?.record?.kind, 'merge');
    assert.equal(await show('refs/mdbisync/linear:eng/backend/notes.md'), marked);
    assert.match(await show('refs/mdbisync/linear:eng/notes/review.md'), /Another edit/);
  });

  it('a document trashed in Linear since the capture is not written; the run says so', async () => {
    const document = await documentOf('eng/notes/review.md');
    afterCapture(() => { document.trashed = true; touch(document); });
    await commit({ 'eng/notes/review.md': `# Review\n\nEdited in git. ${CANARY}\n` });
    const { result, report, writes, summary } = await sync();
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(writes, []);
    assert.deepEqual(report.sync?.skipped, [{ path: 'eng/notes/review.md', reason: 'missing-in-linear' }]);
    assert.match(summary, /eng\/notes\/review\.md/);
    assert.doesNotMatch(summary, /nothing to write/);
    assert.equal(report.complete, false);
  });

  it('a state ref that moves under the run makes it record nothing and exit to be run again', async () => {
    await commit({ 'eng/backend/notes.md': `# Notes\n\nEdited. ${CANARY}\n` });
    world.linear.writes.reject = () => {
      // Another run records first, between this run's write and its record.
      execFileSync('git', ['update-ref', 'refs/mdbisync/ids', 'refs/mdbisync/linear'], { cwd: fixture.remote.dir });
      return false;
    };
    const linearBefore = await rev('refs/mdbisync/linear');
    const { result, report } = await sync();
    assert.equal(result.exitCode, INCOMPLETE_EXIT_CODE);
    assert.equal(report.code, 'state-moved');
    assert.equal(report.complete, false);
    assert.equal(await rev('refs/mdbisync/linear'), linearBefore, 'linear moved although the push was refused');
  });

  /**
   * Deep moves: Linear holds five levels of pages, git paths go deeper. Each seed builds a tree one to seven folders
   * deep, with READMEs in some folders, and moves one of its folders deeper or shallower, in its project or to another.
   * The fake Linear refuses any step that would put a page below the fifth level, as Linear does: no write fails, the
   * runs complete, and the page tree agrees with git. CI runs fixed seeds; `MDBISYNC_DEPTH_SEEDS=first-last`
   * runs others.
   */
  describe('random deep moves', () => {
    const range = process.env.MDBISYNC_DEPTH_SEEDS?.match(/^(\d+)-(\d+)$/);
    const seeds = range === null || range === undefined
      ? [1, 2, 3, 4, 5, 6, 7, 8]
      : Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, index) => Number(range[1]) + index);
    /** A small seeded generator (mulberry32). */
    const generator = (seed: number) => {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    for (const seed of seeds) {
      it(`seed ${seed}`, async () => {
        const next = generator(seed);
        const below = (count: number) => Math.floor(next() * count);
        const chain = Array.from({ length: 1 + below(7) }, (_, index) => `n${index + 1}`);
        const folder = (count: number) => `eng/notes/${chain.slice(0, count).join('/')}`;
        const files: Record<string, string> = { [`${folder(chain.length)}/page.md`]: `# Page\n\nThe deepest page. ${CANARY}\n` };
        for (let level = 1; level <= chain.length; level += 1) {
          if (next() < 0.4) files[`${folder(level)}/README.md`] = `# ${chain[level - 1]}\n\nThe text of a folder. ${CANARY}\n`;
          if (next() < 0.3) files[`${folder(level)}/note${level}.md`] = `# Note\n\nA note on level ${level}. ${CANARY}\n`;
        }
        // One folder moves: to the top of a zone (shallower), or under up to three new folders (deeper).
        const moved = 1 + below(chain.length);
        const zone = next() < 0.5 ? 'eng/notes' : 'combined';
        const extra = next() < 0.3 ? [] : ['x', 'y', 'z'].slice(0, 1 + below(3));
        if (extra.length === 0 && zone === 'eng/notes' && moved === 1) extra.push('x');
        const to = [zone, ...extra, chain[moved - 1]].join('/');
        const label = `${chain.length} folders, ${Object.keys(files).filter((path) => path.endsWith('/README.md')).length} READMEs; ${folder(moved)} -> ${to}`;

        await commit(files);
        const first = await sync();
        assert.equal(first.result.exitCode, 0, `${label}: ${first.result.stderr}`);
        await commit({}, [[folder(moved), to]]);
        // A folder whose README goes to another project takes its page along in the writer: new folders below it get
        // their pages the next run. No run's write fails.
        const waits: string[] = [];
        for (let run = 0; ; run += 1) {
          const { result, report } = await sync();
          assert.ok(result.exitCode === 0 || result.exitCode === INCOMPLETE_EXIT_CODE, `${label}: ${result.stderr}`);
          assert.deepEqual(report.sync?.failed ?? [], [], label);
          if (report.complete) break;
          waits.push(JSON.stringify([report.sync?.skipped, report.sync?.notAttempted, report.sync?.leftOutAtWrite]));
          assert.ok(run < 2, `${label}: the runs did not complete: ${waits.join(' | ')}`);
        }
        await assertTree();
        await assertConverged();
        await assertIdempotent();
      });
    }
  });

  /**
   * Folder pages through random lives: a seeded sequence of git changes to folders across two projects and a team
   * (add, rename, move under another folder, to the top of a zone or to another zone, remove; a README added, edited,
   * removed, left out or linking a file over the upload limit), each synced in one of several ways (plainly, cut by
   * the placement limit, with one write refused, or with a Linear edit or trash alongside the git change).
   * After each change the runs settle, and the page tree, `folders.json` and `ids.json`
   * agree and one more run writes nothing. CI runs fixed seeds; `MDBISYNC_FOLDER_SEEDS=first-last` runs others.
   */
  describe('random folder lives', () => {
    const ZONES = ['eng/notes', 'combined', 'eng'];
    /** Folders the seed tree has that are not generated: left alone. */
    const FIXED = new Set(['eng/notes', 'combined', 'eng', 'eng/media', 'eng/backend']);
    const NAMES = ['alpha', 'beta', 'gamma', 'delta', 'omega'];
    const BIG = 'eng/media/big.png';
    const OVERSIZE = `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize ${11 * 1024 * 1024}\n`;
    const STEPS = 8;
    /** The READMEs a step adds: plain, left out by the lint (a footnote), or left out at write (an oversize link). */
    const README_KINDS: ReadonlyArray<'plain' | 'left-out' | 'oversize'> = ['plain', 'left-out', 'oversize'];

    const range = process.env.MDBISYNC_FOLDER_SEEDS?.match(/^(\d+)-(\d+)$/);
    const seeds = range === null || range === undefined
      // The last seven left a folder's README out for good, which kept every later run partial (MDS-033-14).
      ? [1, 2, 3, 4, 5, 6, 161, 36, 18, 76, 261, 246, 145]
      : Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, index) => Number(range[1]) + index);

    /** A small seeded generator (mulberry32). */
    const generator = (seed: number) => {
      let state = seed >>> 0;
      const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      return { next, pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T };
    };

    /** The tracked branch's files, as the person's clone has them after a pull. */
    async function trackedFiles(): Promise<string[]> {
      await person.run(['pull', '--quiet', '--ff-only']);
      return (await person.text(['ls-files'])).split('\n').filter((path) => path !== '');
    }

    /**
     * Runs until two runs in a row write nothing, open or merge no pull request and record nothing new: a change made
     * in Linear after one run's capture is read by the next.
     */
    async function settle(log: string[], marks = false) {
      let quiet = 0;
      for (let run = 0; run < 10; run += 1) {
        const before = await rev('refs/mdbisync/linear');
        const pulls = world.github.pullRequests.length;
        const result = await sync();
        assert.ok(result.result.exitCode === 0 || result.result.exitCode === INCOMPLETE_EXIT_CODE, `exit ${result.result.exitCode}: ${result.result.stderr}`);
        log.push(`  run: writes ${JSON.stringify(result.writes)} complete ${result.report.complete} skipped ${JSON.stringify(result.report.sync?.skipped ?? [])}`);
        // No edit is made on both sides: a conflict mark on a page would be the sync's own. Only a page written in
        // Linear while git's README for it is left out meets git's text as a conflict (`marks`), and shows its mark.
        assert.deepEqual(result.report.sync?.conflicts ?? [], [], 'a conflict no edit caused');
        assert.ok(marks || !result.writes.includes('CommentOnDocument'), 'a conflict mark no edit caused');
        // A README left out (a footnote, an upload over the limit) keeps the run partial until git changes it.
        const waitsForGit = !result.report.complete && (result.report.sync?.leftOutAtWrite.length ?? 0) > 0 && (result.report.sync?.skipped.length ?? 0) === 0 && (result.report.sync?.failed.length ?? 0) === 0
          && result.report.sync?.leftOutAtWrite.every((entry) => entry.path.endsWith('/README.md')) === true;
        quiet = result.writes.length === 0 && (result.report.complete || waitsForGit) && world.github.pullRequests.length === pulls && (await rev('refs/mdbisync/linear')) === before ? quiet + 1 : 0;
        if (quiet === 2) return;
      }
      assert.fail('the runs did not settle');
    }

    for (const seed of seeds) {
      it(`seed ${seed}`, async () => {
        world.github.merge = (pr, sha) => mergeOnGitHub(fixture, pr, sha);
        const random = generator(seed);
        const log: string[] = [];
        let counter = 0;
        try {
          await commit({ [BIG]: OVERSIZE });
          await settle(log);
          for (let step = 0; step < STEPS; step += 1) {
            const files = await trackedFiles();
            const folders = [...new Set(files.flatMap((path) => {
              const parts = path.split('/').slice(0, -1);
              return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
            }))].filter((folder) => !FIXED.has(folder) && ZONES.some((zone) => folder.startsWith(`${zone}/`)) && !folder.startsWith('eng/media') && !folder.startsWith('eng/backend'));
            const zoneOf = (folder: string) => ZONES.find((zone) => folder.startsWith(`${zone}/`)) as string;
            const depth = (folder: string) => folder.slice(zoneOf(folder).length + 1).split('/').length;
            const exists = (path: string) => files.some((file) => file === path || file.startsWith(`${path}/`));
            const inside = (folder: string) => files.filter((file) => file.startsWith(`${folder}/`));
            const readme = (folder: string) => `${folder}/README.md`;
            const text = (title: string) => `# ${title}\n\nThe text of ${title}, written for step ${step} and long enough to be found again after a move. ${CANARY}\n`;
            const freeName = (parent: string) => NAMES.filter((name) => !exists(`${parent}/${name}`) && !(parent === 'eng' && name === 'notes'));
            const targets = (folder: string) => [...ZONES, ...folders].filter((parent) => parent !== folder && !parent.startsWith(`${folder}/`) && parent !== dirname(folder)
              && (FIXED.has(parent) ? ZONES.includes(parent) : true) && freeName(parent).includes(folder.slice(folder.lastIndexOf('/') + 1))
              && (ZONES.includes(parent) ? 0 : depth(parent)) + 1 + Math.max(0, ...inside(folder).map((file) => file.split('/').length - folder.split('/').length - 1)) <= 4);

            type Op = { name: string; changes: Record<string, string | null>; moves: Array<[string, string]> };
            const ops: Array<() => Op | undefined> = [
              () => {
                const parent = random.pick([...ZONES, ...folders].filter((folder) => ZONES.includes(folder) || depth(folder) < 4));
                const sub = random.next() < 0.5 ? random.pick(freeName(parent).length > 0 ? freeName(parent) : ['']) : '';
                const folder = sub === '' ? parent : `${parent}/${sub}`;
                counter += 1;
                return { name: `add ${folder}/f${counter}.md`, changes: { [`${folder}/f${counter}.md`]: text(`F${counter}`) }, moves: [] };
              },
              () => {
                const candidates = files.filter((file) => folders.includes(dirname(file)) && !file.endsWith('/README.md'));
                if (candidates.length === 0) return undefined;
                const file = random.pick(candidates);
                return { name: `remove ${file}`, changes: { [file]: null }, moves: [] };
              },
              () => {
                const candidates = folders.filter((folder) => !files.includes(readme(folder)));
                if (candidates.length === 0) return undefined;
                const folder = random.pick(candidates);
                const kind = random.pick(README_KINDS);
                const content = kind === 'plain' ? text('Folder')
                  : kind === 'left-out' ? `# Folder\n\nA claim.[^1] ${CANARY}\n\n[^1]: A source.\n`
                  : `# Folder\n\n![Big](${posix.relative(folder, BIG)})\n\n${CANARY}\n`;
                return { name: `add ${kind} README to ${folder}`, changes: { [readme(folder)]: content }, moves: [] };
              },
              () => {
                // A file of a folder without a README renamed to it: its document becomes the folder's page.
                const candidates = files.filter((file) => folders.includes(dirname(file)) && !files.includes(readme(dirname(file))) && file !== BIG);
                if (candidates.length === 0) return undefined;
                const file = random.pick(candidates);
                return { name: `rename ${file} to its folder's README`, changes: {}, moves: [[file, readme(dirname(file))]] };
              },
              () => {
                const candidates = folders.filter((folder) => files.includes(readme(folder)));
                if (candidates.length === 0) return undefined;
                const folder = random.pick(candidates);
                return random.next() < 0.5
                  ? { name: `edit README of ${folder}`, changes: { [readme(folder)]: text('Folder edited') }, moves: [] }
                  : { name: `remove README of ${folder}`, changes: { [readme(folder)]: null }, moves: [] };
              },
              () => {
                if (folders.length === 0) return undefined;
                const folder = random.pick(folders);
                const names = freeName(dirname(folder));
                if (names.length === 0) return undefined;
                return { name: `rename ${folder}`, changes: {}, moves: [[folder, `${dirname(folder)}/${random.pick(names)}`]] };
              },
              () => {
                if (folders.length === 0) return undefined;
                const folder = random.pick(folders);
                const to = targets(folder);
                if (to.length === 0) return undefined;
                const parent = random.pick(to);
                return { name: `move ${folder} under ${parent}`, changes: {}, moves: [[folder, `${parent}/${folder.slice(folder.lastIndexOf('/') + 1)}`]] };
              },
              () => {
                if (folders.length === 0) return undefined;
                const folder = random.pick(folders);
                return { name: `remove ${folder}`, changes: Object.fromEntries(inside(folder).map((file) => [file, null])), moves: [] };
              },
            ];
            let op: Op | undefined;
            for (let tries = 0; op === undefined && tries < 20; tries += 1) op = random.pick(ops)();
            if (op === undefined) continue;
            let mode = random.pick(['plain', 'plain', 'limit', 'refuse', 'linear-before', 'linear-between', 'trash'] as const);
            // Some moves of folders with a text and a subfolder race a trash of the text page in Linear.
            const [move] = op.moves;
            if (mode === 'trash') {
              const from = move?.[0];
              const id = from === undefined || !folders.some((folder) => folder.startsWith(`${from}/`)) ? undefined : (await ids())[readme(from)]?.id;
              const page = live().find((document) => document.id === id);
              if (page === undefined) mode = 'plain';
              else trashFolder(page);
            }
            log.push(`step ${step}: ${op.name} (${mode})`);
            await commit(op.changes, op.moves);
            // Folders this step's git change touches: a text written in one of their pages meanwhile is an edit on both
            // sides, which waits for a person. Those pages are only touched (their update time moves).
            const touched = [...Object.keys(op.changes).map((path) => dirname(path)), ...op.moves.flatMap(([from, to]) => [from, to])];
            const near = (folder: string) => touched.some((path) => path === folder || path.startsWith(`${folder}/`) || folder.startsWith(`${path}/`));
            const pages = async () => Object.entries(await folderPages()).flatMap(([folder, { id }]) => {
              const page = world.linear.documents.find((d) => d.id === id);
              return page !== undefined && page.trashed !== true ? [{ folder, page }] : [];
            });
            const change = (folder: string, page: FakeDocument) => {
              if (!near(folder)) page.content = `${(page.content ?? '').trimEnd()}\n\nA line written in Linear.`;
              touch(page);
            };
            /** git's README texts that Linear never had (left out at write), for pages written in Linear this step. */
            const guarded: Array<{ path: string; text: string }> = [];
            const guard = async (folder: string) => {
              const path = readme(folder);
              const entry = (await ids())[path];
              if (near(folder) || (entry !== undefined && entry.overLeftOut !== true)) return;
              const text = await show(`refs/heads/main:${path}`).catch(() => undefined);
              if (text !== undefined) guarded.push({ path, text });
            };
            const writeIn = async () => {
              const all = await pages();
              if (all.length === 0) return;
              const { folder, page } = random.pick(all);
              await guard(folder);
              change(folder, page);
              log.push(`  linear: ${near(folder) ? 'touched' : 'wrote in'} ${page.title}`);
            };
            if (mode === 'limit') {
              const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(fixture.root, 'hooks'), MDBISYNC_TEST_PLACEMENT_LIMIT: '1' };
              Object.assign(process.env, hooks);
              try {
                const cut = await sync();
                log.push(`  cut run: writes ${JSON.stringify(cut.writes)} complete ${cut.report.complete}`);
              } finally {
                for (const name of Object.keys(hooks)) delete process.env[name];
              }
            } else if (mode === 'refuse') {
              const operation = random.pick(['CreateDocument', 'UpdateDocument', 'TrashDocument']);
              let refused = false;
              world.linear.writes.reject = (name) => {
                if (refused || name !== operation) return false;
                refused = true;
                return true;
              };
              const once = await sync();
              delete world.linear.writes.reject;
              log.push(`  refused ${refused ? operation : 'nothing'}: writes ${JSON.stringify(once.writes)} complete ${once.report.complete}`);
            } else if (mode === 'linear-before') await writeIn();
            else if (mode === 'linear-between') {
              const all = await pages();
              if (all.length > 0) {
                const { folder, page } = random.pick(all);
                await guard(folder);
                afterCapture(() => change(folder, page));
                log.push(`  linear: ${near(folder) ? 'touches' : 'writes in'} ${page.title} after the capture`);
              }
            }
            await settle(log, guarded.length > 0);
            delete world.linear.beforeQuery;
            // A Linear edit of a page whose README git left out yields a conflict, never Linear's text in place of git's.
            for (const { path, text } of guarded) {
              const now = await show(`refs/heads/main:${path}`);
              for (const line of text.split('\n').filter((line) => line.trim() !== '')) assert.ok(now.includes(line), `${path} lost git's line ${JSON.stringify(line)}:\n${now}`);
            }
            // A page shows the conflict mark exactly while git's README held over its text holds the conflict markers.
            for (const [path, entry] of Object.entries(await ids())) {
              const page = world.linear.documents.find((d) => d.id === entry.id);
              if (page === undefined || page.trashed === true) continue;
              const conflicted = entry.overLeftOut === true && /\*\*Sync conflict: git version\*\*/.test(await show(`refs/heads/main:${path}`).catch(() => ''));
              assert.equal(page.icon === MARKS.conflict.icon && page.color === MARKS.conflict.color, conflicted, `${path}: conflict mark ${page.icon}`);
            }
            await assertTree();
            await assertConverged();
          }
        } catch (error) {
          process.stderr.write(`# random folder lives: seed ${seed} failed after\n${log.map((line) => `#   ${line}`).join('\n')}\n`);
          throw error;
        }
      });
    }
  });
});
