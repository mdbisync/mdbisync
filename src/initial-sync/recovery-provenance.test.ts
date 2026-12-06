// An initial sync that rebuilds the state, from git or from Linear, keeps the
// provenance of plain links that came from Linear: a repository path a Linear
// member wrote as an image, repaired into a plain link, never uploads the file.

import assert from 'node:assert/strict';
import { join, posix } from 'node:path';
import { describe, it } from 'node:test';
import { pullRequestHarness } from '../sync/pull-request-test-helpers.ts';
import { mergeOnGitHub, signTip } from '../state/test-helpers.ts';
import { INITIAL_SYNC_PROGRESS, NEUTRAL_IDENTITY, commitIds, readIds } from '../state/index.ts';
import { UPLOADS_HOST } from '../setup/test-helpers.ts';
import { CAPTURE_MESSAGE } from '../sync/capture.ts';
import { isGeneratedHeading } from '../mapping/index.ts';

const PLAN = 'eng/notes/plan.md';
const ITEM = 'eng/notes/item-0.md';
const SECRET = 'records.csv';
const PUBLIC = 'public.csv';

describe('an initial sync keeps plain-link provenance', () => {
  const h = pullRequestHarness();

  /** A Linear member's image of a repository file, repaired into a plain link and merged; a repository-authored plain link beside it. */
  async function repairedLink() {
    await h.editRef('refs/heads/main', SECRET, 'name,value\nExample,42\n');
    await h.editRef('refs/heads/main', PUBLIC, 'name,value\nShared,7\n');
    await h.gitEdit(ITEM, '# Item 0\n\n[Shared data](../../public.csv)\n');
    await h.settle();
    assert.match((await h.documentOf(ITEM)).content!, /uploads\.linear\.app/, 'a repository-authored plain link should upload');
    await h.editInLinear(PLAN, `# Plan\n\n![Report](../../${SECRET})\n`);
    await h.settle();
    assert.doesNotMatch((await h.documentOf(PLAN)).content!, /uploads\.linear\.app/);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'the repaired link uploaded before recovery');
  }

  const initialSync = (extra: Record<string, string> = {}) => h.cli('initial-sync', { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', ...extra });
  const deleteRef = (name: string) => h.fixture.remote.run(['update-ref', '-d', `refs/mdbisync/${name}`]);

  async function assertProvenanceKept() {
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'recovery uploaded the file a Linear member linked');
    const document = await h.documentOf(PLAN);
    assert.match(document.content!, /records\.csv/);
    assert.doesNotMatch(document.content!, /uploads\.linear\.app/);
    const ids = await h.ids() as Record<string, { id: string; plainFiles?: string[] }>;
    assert.deepEqual(ids[PLAN]?.plainFiles, [SECRET]);
    const record = await h.fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/linear']);
    assert.match(record, new RegExp(`^Plain-link: ${ids[PLAN]!.id} ${SECRET}$`, 'm'));
    // Later ordinary writes keep it too.
    await h.editInLinear(PLAN, `${document.content}\nAnother paragraph.\n`);
    await h.settle();
    await h.gitEdit(PLAN, `${await h.show(`refs/heads/main:${PLAN}`)}\nA repository edit.\n`);
    await h.settle();
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'a sync after recovery uploaded the file');
  }

  /** An initial sync from Linear, its pull request merged when it opened one. */
  async function initialSyncFromLinear() {
    const run = await h.cli('initial-sync', { MDBISYNC_DIRECTION: 'linear-to-git', MDBISYNC_CONFIRM: 'true' });
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.equal(run.report.linearToGit?.complete, true, JSON.stringify(run.report.linearToGit));
    for (const pr of h.world.github.pullRequests.filter((pr) => pr.state === 'open' && pr.head === 'mdbisync/linear')) {
      const head = await h.fixture.remote.text(['rev-parse', `refs/heads/${pr.head}`]);
      assert.ok('sha' in await mergeOnGitHub(h.fixture, pr, head.trim()));
      Object.assign(pr, { state: 'closed', merged: true });
    }
    h.start = (await h.fixture.remote.text(['rev-parse', 'refs/heads/main'])).trim();
  }

  /** A later change in git to the document and to the file it links: neither uploads the file. */
  async function assertNoUploadAfterGitChanges() {
    await h.settle();
    await h.gitEdit(PLAN, `${await h.show(`refs/heads/main:${PLAN}`)}\nA repository edit.\n`);
    await h.settle();
    await h.gitEdit(SECRET, 'name,value\nExample,43\n');
    await h.settle();
    await h.gitEdit(PLAN, `${await h.show(`refs/heads/main:${PLAN}`)}\nAnother repository edit.\n`);
    await h.settle();
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    await h.settle();
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'a sync after the initial sync from Linear uploaded the file');
    assert.doesNotMatch((await h.documentOf(PLAN)).content!, /uploads\.linear\.app/);
  }

  /** The ids and the record of the initial sync from Linear name the plain link. */
  async function assertRecordedByLinearToGit() {
    const ids = await h.ids() as Record<string, { id: string; plainFiles?: string[] }>;
    assert.deepEqual(ids[PLAN]?.plainFiles, [SECRET]);
    const record = await h.fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/linear']);
    assert.match(record, /^Initial sync from Linear/);
    assert.match(record, new RegExp(`^Plain-link: ${ids[PLAN]!.id} ${SECRET}$`, 'm'));
  }

  it('through an initial sync from Linear and later changes in git', async () => {
    await repairedLink();
    await initialSyncFromLinear();
    await assertRecordedByLinearToGit();
    // A repository-authored link has no provenance to keep.
    assert.equal((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles, undefined);
    await assertNoUploadAfterGitChanges();
  });

  it('through an initial sync from Linear with the ids ref deleted', async () => {
    await repairedLink();
    await deleteRef('ids');
    await initialSyncFromLinear();
    await assertRecordedByLinearToGit();
    await assertNoUploadAfterGitChanges();
  });

  it('through an initial sync from Linear: an upload with the bytes of a file a Linear member linked is not bound to it', async () => {
    // A Linear member's image of a repository file, repaired into a plain link and recorded; the state stays.
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"></svg>\n';
    await h.editRef('refs/heads/main', 'chart.svg', svg);
    await h.editInLinear(PLAN, '# Plan\n\n![Chart](../../chart.svg)\n');
    await h.settle();
    assert.deepEqual((await h.ids() as Record<string, { plainFiles?: string[] }>)[PLAN]?.plainFiles, ['chart.svg']);
    // Linear's text then holds an upload with the same bytes beside the plain link.
    const url = `${UPLOADS_HOST}/member/chart`;
    h.world.linear.uploads.push({ filename: 'chart', contentType: 'image/svg+xml', size: Buffer.byteLength(svg), assetUrl: url, bytes: Buffer.from(svg) });
    const plan = await h.documentOf(PLAN);
    plan.content = `${plan.content}\n[Copy](${url})\n`;
    await initialSyncFromLinear();
    // The upload gets a capture of its own, with its bytes; the member's link keeps its path and stays plain.
    const text = await h.show(`refs/heads/main:${PLAN}`);
    const captured = /\[Copy\]\(<?(assets\/[0-9a-f]{64}\.svg)>?\)/.exec(text);
    assert.ok(captured !== null, text);
    assert.equal(await h.show(`refs/heads/main:${posix.join(posix.dirname(PLAN), captured[1]!)}`), svg);
    assert.match(text, /\[Chart\]\(<?\.\.\/\.\.\/chart\.svg>?\)/);
    const ids = await h.ids() as Record<string, { id: string; plainFiles?: string[] }>;
    assert.deepEqual(ids[PLAN]?.plainFiles, ['chart.svg']);
    const record = await h.fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/linear']);
    assert.match(record, /^Initial sync from Linear/);
    assert.ok(record.split('\n').includes(`Plain-link: ${ids[PLAN]!.id} chart.svg`), record);
    // Later changes in git to the document and the file upload neither.
    await h.gitEdit('chart.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="6" height="6"></svg>\n');
    await h.gitEdit(PLAN, `${await h.show(`refs/heads/main:${PLAN}`)}\nA repository edit.\n`);
    await h.settle();
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === 'chart.svg'), 'a sync uploaded the file a Linear member linked');
    assert.match((await h.documentOf(PLAN)).content!, /A repository edit\./);
  });

  /**
   * With every state ref deleted, a Linear member's plain link to a repository file in a document's Linear text
   * and in its tracked text that no trailer names (a capture merged by squash): the run cannot tell it from yours.
   */
  async function unrecordedLink() {
    const item = await h.documentOf(ITEM);
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    item.content = `${item.content}\n[Records](<../../${SECRET}>)\n`;
    await h.editRef('refs/heads/main', ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\n[Records](../../${SECRET})\n`);
  }

  /**
   * The document of unknown provenance keeps the member's link plain and its own link as it was; later changes
   * in git to the document and the file upload nothing. The capture holds the document until the member's link is
   * repaired, so the runs are counted rather than settled.
   */
  async function assertUnknownKeptPlain(ownLink = true) {
    const ids = await h.ids() as Record<string, { id: string; plainFiles?: string[] }>;
    assert.deepEqual(ids[ITEM]?.plainFiles, [SECRET]);
    // The link written in git, which Linear holds as an upload, keeps its path and stays uploadable.
    if (ownLink) assert.match(await h.show(`refs/mdbisync/linear:${ITEM}`), /\]\(<?\.\.\/\.\.\/public\.csv>?\)/);
    assert.match(await h.fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/linear']), new RegExp(`^Plain-link: ${ids[ITEM]!.id} ${SECRET}$`, 'm'));
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    await h.gitEdit(SECRET, 'name,value\nExample,43\n');
    for (let run = 0; run < 3; run += 1) assert.equal((await h.sync()).result.exitCode, 0);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'a sync after the initial sync from Linear uploaded the file');
  }

  it('through an initial sync from Linear with every state ref deleted: a document of unknown provenance keeps its plain links plain', async () => {
    await repairedLink();
    await unrecordedLink();
    await initialSyncFromLinear();
    await assertRecordedByLinearToGit();
    await assertUnknownKeptPlain();
  });

  it('through an initial sync from Linear after an earlier one merged by squash, with every state ref deleted', async () => {
    // The squash merge kept Linear's text, with a Linear member's link, but not its record's trailers.
    await h.editRef('refs/heads/main', SECRET, 'name,value\nExample,42\n');
    const link = `[Records](../../${SECRET})`;
    await h.editRef('refs/heads/main', ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\n${link}\n`, 'Initial sync from Linear (#7)');
    const item = await h.documentOf(ITEM);
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    item.content = `${item.content}\n[Records](<../../${SECRET}>)\n`;
    await initialSyncFromLinear();
    await assertUnknownKeptPlain(false);
  });

  /**
   * With every state ref deleted, a Linear member's plain link to a repository file that a capture took into the
   * tracked text, while Linear's text now holds an upload with that file's bytes in its place: the upload may not
   * bind the document to the file.
   */
  async function plantedLinkReplacedByUpload(file: string, bytes: string, contentType: string) {
    await repairedLink();
    if (file !== SECRET) await h.editRef('refs/heads/main', file, bytes);
    const item = await h.documentOf(ITEM);
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    await h.editRef('refs/heads/main', ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\n[Copy](../../${file})\n`, CAPTURE_MESSAGE);
    const url = `${UPLOADS_HOST}/member/copy`;
    h.world.linear.uploads.push({ filename: 'copy', contentType, size: Buffer.byteLength(bytes), assetUrl: url, bytes: Buffer.from(bytes) });
    item.content = `${item.content}\n[Copy](${url})\n`;
  }

  /** The tracked text links `file` only where git wrote it; later changes in git to the document and the file upload none of it. */
  async function assertUploadNotBound(file: string, edited: string) {
    const text = await h.show(`refs/heads/main:${ITEM}`);
    assert.match(text, /\]\(<?\.\.\/\.\.\/public\.csv>?\)/, 'the link written in git lost its path');
    assert.equal((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles?.includes(PUBLIC) ?? false, false, 'the link written in git was marked plain');
    await h.gitEdit(file, edited);
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    for (let run = 0; run < 3; run += 1) assert.equal((await h.sync()).result.exitCode, 0);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === file), 'a sync after the initial sync from Linear uploaded the file');
  }

  it('through an initial sync from Linear with every state ref deleted: an upload with the bytes of a file only a taken-in link names is not bound to it', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>\n';
    await plantedLinkReplacedByUpload('chart.svg', svg, 'image/svg+xml');
    await initialSyncFromLinear();
    // The document takes Linear's text, with the upload in its own `assets/` folder.
    const text = await h.show(`refs/heads/main:${ITEM}`);
    assert.doesNotMatch(text, /chart\.svg/);
    assert.match(text, /\[Copy\]\(<?assets\/[0-9a-f]{64}\.svg>?\)/);
    await assertUploadNotBound('chart.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>\n');
  });

  it('through an initial sync from Linear with every state ref deleted: a file that keeps its tracked text records a taken-in link plain', async () => {
    // The upload has no type a capture keeps, so the document keeps its tracked text, the member's link with it.
    await plantedLinkReplacedByUpload(SECRET, 'name,value\nExample,42\n', 'text/csv');
    await initialSyncFromLinear();
    assert.match(await h.show(`refs/heads/main:${ITEM}`), /\[Copy\]\(<?\.\.\/\.\.\/records\.csv>?\)/);
    assert.deepEqual((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles, [SECRET]);
    await assertUploadNotBound(SECRET, 'name,value\nExample,43\n');
  });

  it('through an initial sync from Linear with every state ref deleted: an upload a capture took in keeps its file', async () => {
    await repairedLink();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"></svg>\n';
    const url = `${UPLOADS_HOST}/member/picture`;
    h.world.linear.uploads.push({ filename: 'picture', contentType: 'image/svg+xml', size: Buffer.byteLength(svg), assetUrl: url, bytes: Buffer.from(svg) });
    await h.editInLinear(ITEM, `${(await h.documentOf(ITEM)).content}\n[Picture](${url})\n`);
    await h.settle();
    const captured = /assets\/[0-9a-f]{64}\.svg/.exec(await h.show(`refs/heads/main:${ITEM}`))?.[0];
    assert.ok(captured !== undefined, 'the capture did not take the upload in');
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    await initialSyncFromLinear();
    assert.match(await h.show(`refs/heads/main:${ITEM}`), new RegExp(`\\[Picture\\]\\(<?${captured}>?\\)`));
    assert.equal((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles, undefined);
  });

  it('through an initial sync from Linear with every state ref deleted: an upload whose capture a path link of Linear\'s text names gets its own capture', async () => {
    await repairedLink();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>\n';
    const url = `${UPLOADS_HOST}/member/drawing`;
    h.world.linear.uploads.push({ filename: 'drawing', contentType: 'image/svg+xml', size: Buffer.byteLength(svg), assetUrl: url, bytes: Buffer.from(svg) });
    await h.editInLinear(ITEM, `${(await h.documentOf(ITEM)).content}\n[Drawing](${url})\n`);
    await h.settle();
    const captured = /assets\/([0-9a-f]{64})\.svg/.exec(await h.show(`refs/heads/main:${ITEM}`));
    assert.ok(captured !== null, 'the capture did not take the upload in');
    // A Linear member links the capture's file as a repository path beside the upload; the state is lost.
    const item = await h.documentOf(ITEM);
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    item.content = `${item.content}\n[Copy](${captured[0]})\n`;
    const run = await h.cli('initial-sync', { MDBISYNC_DIRECTION: 'linear-to-git', MDBISYNC_CONFIRM: 'true' });
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.deepEqual(run.report.linearToGit?.leftOutAtRecord, []);
    // The upload takes a capture of its own; the member's link stays plain and keeps its path.
    const text = await h.show(`refs/mdbisync/linear:${ITEM}`);
    assert.match(text, new RegExp(`\\[Drawing\\]\\(<?assets/${captured[1]}-1\\.svg>?\\)`));
    assert.match(text, new RegExp(`\\[Copy\\]\\(<?assets/${captured[1]}\\.svg>?\\)`));
    assert.equal(await h.show(`refs/mdbisync/linear:eng/notes/assets/${captured[1]}-1.svg`), svg);
    assert.deepEqual((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles, [`eng/notes/${captured[0]}`]);
    // Later runs keep the document syncing, and the member's link never uploads its file.
    for (const pr of h.world.github.pullRequests.filter((pr) => pr.state === 'open' && pr.head === 'mdbisync/linear')) {
      const head = await h.fixture.remote.text(['rev-parse', `refs/heads/${pr.head}`]);
      assert.ok('sha' in await mergeOnGitHub(h.fixture, pr, head.trim()));
      Object.assign(pr, { state: 'closed', merged: true });
    }
    h.start = (await h.fixture.remote.text(['rev-parse', 'refs/heads/main'])).trim();
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await h.sync()).result.exitCode, 0);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === `${captured[1]}.svg`), 'a sync uploaded the file a Linear member linked');
    assert.match((await h.documentOf(ITEM)).content!, /A repository edit\./);
  });

  /**
   * Live documents a Linear-to-git run writes as files: a page of a folder without a text (a parent holding only its
   * generated heading) is not among them.
   */
  const listedFiles = async () => {
    const live = h.world.linear.documents.filter((document) => document.trashed !== true && document.archivedAt === undefined);
    const page = (document: (typeof live)[number]) => live.some((child) => child.parentDocumentId === document.id) && isGeneratedHeading(document.title, document.content ?? '');
    return live.filter((document) => !page(document)).length;
  };

  it('through an initial sync from Linear with every state ref deleted, stopped after the document and resumed', async () => {
    await repairedLink();
    await unrecordedLink();
    // The first run stops before the last document, with the item's id in its progress commit.
    const listed = await listedFiles();
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(h.fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(listed - 1) };
    Object.assign(process.env, hooks);
    try {
      const stopped = await h.cli('initial-sync', { MDBISYNC_DIRECTION: 'linear-to-git', MDBISYNC_CONFIRM: 'true' });
      assert.equal(stopped.report.linearToGit?.complete, false, JSON.stringify(stopped.report.linearToGit));
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    const progress = await h.ids() as Record<string, { id: string }>;
    assert.ok(progress[ITEM] !== undefined, JSON.stringify(Object.keys(progress)));
    await initialSyncFromLinear();
    await assertRecordedByLinearToGit();
    await assertUnknownKeptPlain();
  });

  it('in a normal confirmed run', async () => {
    await repairedLink();
    const run = await initialSync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    await assertProvenanceKept();
  });

  for (const legacy of [false, true]) it(`leaves unknown links out when a git-to-Linear run follows ${legacy ? 'directionless' : 'Linear-to-git'} progress`, async () => {
    await repairedLink();
    await unrecordedLink();
    const listed = await listedFiles();
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(h.fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: String(listed - 1) };
    Object.assign(process.env, hooks);
    try {
      const stopped = await h.cli('initial-sync', { MDBISYNC_DIRECTION: 'linear-to-git', MDBISYNC_CONFIRM: 'true' });
      assert.equal(stopped.report.linearToGit?.complete, false, JSON.stringify(stopped.report.linearToGit));
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.ok((await h.ids() as Record<string, unknown>)[ITEM] !== undefined, 'the stopped run did not record the item');
    if (legacy) {
      const git = h.fixture.remote;
      const ref = 'refs/mdbisync/ids';
      const tip = await git.revParse(ref);
      const tracked = await git.revParse('refs/heads/main');
      const legacyProgress = await commitIds(git, null, await readIds(git, tip), NEUTRAL_IDENTITY, {
        message: `${INITIAL_SYNC_PROGRESS}\n\nTracked: ${tracked}`,
      });
      await git.run(['update-ref', ref, legacyProgress, tip]);
    }

    const dry = await initialSync({ MDBISYNC_CONFIRM: 'false' });
    assert.ok(dry.report.summary?.leftOutFiles.some(({ path, rules }) => path === ITEM && rules.includes('link-provenance-unknown')));

    // A partial run in the new direction carries the old ids forward in its own progress commit.
    await h.editRef('refs/heads/main', 'combined/extra-0.md', '# Extra 0\n\nDraft.\n');
    await h.editRef('refs/heads/main', 'combined/extra-1.md', '# Extra 1\n\nDraft.\n');
    Object.assign(process.env, { ...hooks, MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '1' });
    try {
      const stopped = await initialSync();
      assert.equal(stopped.report.initialSync?.complete, false, JSON.stringify(stopped.report.initialSync));
      assert.ok((stopped.report.initialSync?.progressPushes ?? 0) > 0, 'the stopped run did not record new progress');
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.ok((await h.ids() as Record<string, unknown>)[ITEM] !== undefined, 'the newer progress did not carry the item');

    const resumed = await initialSync();
    assert.equal(resumed.result.exitCode, 0, resumed.result.stderr);
    assert.equal(resumed.report.resumed, true);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'the resumed run uploaded a file linked from Linear');
    assert.ok(resumed.report.initialSync?.leftOutAtWrite.some(({ path, rule }) => path === ITEM && rule === 'link-provenance-unknown'));
  });

  it('in a run resumed after a stop', async () => {
    await repairedLink();
    // Two documents to write before the plan, so the first run stops between them.
    for (const page of ['combined/page-0.md', 'combined/page-1.md']) await h.editRef('refs/heads/main', page, `# ${page}\n\nRevised.\n`);
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(h.fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '1' };
    Object.assign(process.env, hooks);
    let stopped;
    try {
      stopped = await initialSync();
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.equal(stopped.report.initialSync?.complete, false, JSON.stringify(stopped.report.initialSync));
    const resumed = await initialSync();
    assert.equal(resumed.result.exitCode, 0, resumed.result.stderr);
    assert.equal(resumed.report.resumed, true);
    await assertProvenanceKept();
  });

  it('with the ids and uploads refs deleted, and still uploads a repository-authored link', async () => {
    await repairedLink();
    await deleteRef('ids');
    await deleteRef('uploads');
    const before = h.world.linear.uploads.length;
    const dry = await initialSync({ MDBISYNC_CONFIRM: 'false' });
    assert.deepEqual(dry.report.summary?.leftOutFiles ?? [], []);
    const run = await initialSync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.deepEqual(run.report.initialSync?.leftOutAtWrite, []);
    assert.deepEqual(h.world.linear.uploads.slice(before).map((upload) => upload.filename), [PUBLIC]);
    await assertProvenanceKept();
  });

  it('with every state ref deleted: the dry run and the confirmed run leave out a plain link of unknown provenance', async () => {
    await repairedLink();
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    const before = h.world.linear.uploads.length;
    const expected = [{ path: ITEM, rule: 'link-provenance-unknown', files: [PUBLIC] }];
    const dry = await initialSync({ MDBISYNC_CONFIRM: 'false' });
    assert.equal(dry.result.exitCode, 0, dry.result.stderr);
    assert.deepEqual(dry.report.summary?.leftOutFiles.map(({ path, rules, files }) => ({ path, rule: rules.join(','), files })), expected);
    const run = await initialSync();
    assert.deepEqual(run.report.initialSync?.leftOutAtWrite, expected);
    // The repaired link's provenance comes back from the tracked branch's history.
    assert.equal(h.world.linear.uploads.length, before, 'recovery uploaded a file');
    assert.doesNotMatch((await h.documentOf(PLAN)).content!, /uploads\.linear\.app/);
    assert.deepEqual((await h.ids() as Record<string, { plainFiles?: string[] }>)[PLAN]?.plainFiles, [SECRET]);
    // The record keeps the document's provenance unknown: running the recovery again leaves it out again.
    const again = await initialSync({ MDBISYNC_CONFIRM: 'false' });
    assert.deepEqual(again.report.summary?.leftOutFiles.map(({ path, rules, files }) => ({ path, rule: rules.join(','), files })), expected);
    const confirmed = await initialSync();
    assert.deepEqual(confirmed.report.initialSync?.leftOutAtWrite, expected);
    assert.equal(h.world.linear.uploads.length, before, 'a second recovery uploaded the left-out link');
    // Once the link no longer needs provenance (written as an image), the document is written and stays known.
    await h.editRef('refs/heads/main', ITEM, '# Item 0\n\n![Shared data](../../public.csv)\n');
    const fixed = await initialSync();
    assert.deepEqual(fixed.report.initialSync?.leftOutAtWrite, []);
    assert.equal(h.world.linear.uploads.length, before + 1);
    assert.match((await h.documentOf(ITEM)).content!, /uploads\.linear\.app/);
  });

  /** With every state ref deleted, a confirmed initial sync leaves the document out: its provenance is unknown. */
  async function leftOutForUnknownProvenance() {
    await repairedLink();
    await unrecordedLink();
    const run = await initialSync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.ok(run.report.initialSync?.leftOutAtWrite.some(({ path, rule }) => path === ITEM && rule === 'link-provenance-unknown'), JSON.stringify(run.report.initialSync?.leftOutAtWrite));
    assert.equal((await h.ids() as Record<string, unknown>)[ITEM], undefined, 'the left-out document has an ids entry');
    assert.ok(trailerLines(await linearMessage()).includes(`Provenance-unknown-path: ${encodeURIComponent(ITEM)}`));
  }

  async function gitDelete(path: string) {
    const base = await h.rev('refs/heads/main');
    const next = (await h.commitFile(base, path, null)).trim();
    await h.fixture.remote.run(['update-ref', 'refs/heads/main', next, base]);
    h.start = next;
  }

  const linearMessage = () => h.fixture.remote.text(['log', '-1', '--format=%B', 'refs/mdbisync/linear']);
  const trailerLines = (message: string) => message.split('\n');

  /** Ordinary syncs leave `path` out for unknown provenance, and upload nothing the member linked. */
  async function assertHeld(path: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const sync = await h.sync();
      assert.equal(sync.result.exitCode, 0, sync.result.stderr);
      assert.ok(sync.report.sync?.leftOutAtWrite.some((left) => left.path === path && left.rule === 'link-provenance-unknown'), JSON.stringify(sync.report.sync?.leftOutAtWrite));
    }
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'an ordinary sync uploaded the file a Linear member linked');
    assert.equal(h.world.linear.documents.filter((document) => /A repository edit\./.test(document.content ?? '')).length, 0, 'an ordinary sync wrote the held document');
  }

  it('with every state ref deleted: later syncs hold the document left out for unknown provenance until its links need none', async () => {
    await leftOutForUnknownProvenance();
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    await h.gitEdit(SECRET, 'name,value\nExample,43\n');
    await assertHeld(ITEM);
    // Once its links no longer need provenance (written as an image), the document is written and the hold released.
    await h.gitEdit(ITEM, '# Item 0\n\n![Shared data](../../public.csv)\n\nA repository edit.\n');
    const fixed = await h.sync();
    assert.equal(fixed.result.exitCode, 0, fixed.result.stderr);
    assert.deepEqual(fixed.report.sync?.leftOutAtWrite, []);
    assert.ok((await h.ids() as Record<string, unknown>)[ITEM] !== undefined, 'the document did not join the sync');
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET));
    const released = await h.fixture.remote.text(['log', '--format=%B', '--grep=^Provenance-known-path:', 'refs/mdbisync/linear']);
    assert.ok(trailerLines(released).includes(`Provenance-known-path: ${encodeURIComponent(ITEM)}`), released);
    // A new file git later writes at that path is not held: its own links upload.
    await gitDelete(ITEM);
    // The capture holds the unmapped document Linear kept until a person resolves it, so the runs are counted.
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await h.sync()).result.exitCode, 0);
    await h.gitEdit(ITEM, '# Item 0\n\n[Shared data](../../public.csv)\n');
    const reused = await h.sync();
    assert.equal(reused.result.exitCode, 0, reused.result.stderr);
    assert.deepEqual(reused.report.sync?.leftOutAtWrite, []);
    assert.match((await h.documentOf(ITEM)).content!, /uploads\.linear\.app/);
  });

  it('with every state ref deleted: the hold follows the left-out document where git moves it', async () => {
    await leftOutForUnknownProvenance();
    const MOVED = 'eng/notes/item-moved.md';
    await gitDelete(ITEM);
    await h.gitEdit(MOVED, `${await h.show(`refs/mdbisync/linear:${ITEM}`)}\nA repository edit.\n`);
    await assertHeld(MOVED);
    assert.ok(trailerLines(await h.fixture.remote.text(['log', '--format=%B', 'refs/mdbisync/linear'])).includes(`Provenance-unknown-path: ${encodeURIComponent(MOVED)}`));
  });

  it('with every state ref deleted: the hold follows the left-out document through moves synced in between', async () => {
    await leftOutForUnknownProvenance();
    const MOVED = 'eng/notes/item-moved.md';
    await gitDelete(ITEM);
    await h.gitEdit(MOVED, `${await h.show(`refs/mdbisync/linear:${ITEM}`)}\nA repository edit.\n`);
    await assertHeld(MOVED);
    // A second move, from a path the record never held.
    const AGAIN = 'eng/notes/item-again.md';
    const text = await h.show(`refs/heads/main:${MOVED}`);
    await gitDelete(MOVED);
    await h.gitEdit(AGAIN, text);
    await assertHeld(AGAIN);
  });

  for (const gone of ['absent', 'a symbolic link'] as const) it(`with every state ref deleted: a held document written while a file it links is ${gone} keeps that link plain`, async () => {
    await leftOutForUnknownProvenance();
    // The file the member linked is gone, or is no regular file, and the other link is now an image: nothing holds
    // the document back.
    if (gone === 'absent') await gitDelete(SECRET);
    else {
      const base = await h.rev('refs/heads/main');
      const target = await h.fixture.remote.text(['hash-object', '-w', '--stdin'], { input: 'public.csv' });
      const next = (await h.commitFile(base, SECRET, target.trim(), undefined, 'Edit', '120000')).trim();
      await h.fixture.remote.run(['update-ref', 'refs/heads/main', next, base]);
      h.start = next;
    }
    await h.gitEdit(ITEM, '# Item 0\n\n![Shared data](../../public.csv)\n\n[Records](../../records.csv)\n');
    const written = await h.sync();
    assert.equal(written.result.exitCode, 0, written.result.stderr);
    assert.deepEqual(written.report.sync?.leftOutAtWrite, []);
    assert.deepEqual((await h.ids() as Record<string, { plainFiles?: string[] }>)[ITEM]?.plainFiles, [SECRET]);
    // A regular file comes back after the hold is released: a later sync does not upload it.
    await h.gitEdit(SECRET, 'name,value\nExample,44\n');
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await h.sync()).result.exitCode, 0);
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'a sync uploaded the file once it came back');
  });

  it('with every state ref deleted: a record that names the left-out document only by its id still holds it', async () => {
    await leftOutForUnknownProvenance();
    // An earlier version's record: the document's id only.
    const git = h.fixture.remote;
    const tip = await git.revParse('refs/mdbisync/linear');
    const [tree, ...parents] = (await git.text(['show', '-s', '--format=%T %P', tip])).trim().split(' ');
    const message = (await linearMessage()).split('\n').filter((line) => !line.startsWith('Provenance-unknown-path:') && !line.startsWith('Sync-signature:')).join('\n').trimEnd();
    assert.match(message, /^Provenance-unknown: /m);
    const identity = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
    const legacy = await git.text(['commit-tree', '--no-gpg-sign', tree!, ...parents.flatMap((parent) => ['-p', parent]), '-m', message], { env: identity });
    await git.run(['update-ref', 'refs/mdbisync/linear', legacy.trim(), tip]);
    await signTip(git);
    await h.gitEdit(ITEM, `${await h.show(`refs/heads/main:${ITEM}`)}\nA repository edit.\n`);
    await assertHeld(ITEM);
  });

  it('with every state ref deleted, stopped after creating a document from git and resumed: the created document stays known', async () => {
    await repairedLink();
    const NEW = 'combined/new.md';
    await h.editRef('refs/heads/main', NEW, '# New\n\n[Shared data](../public.csv)\n');
    for (const name of ['ids', 'uploads', 'linear']) await deleteRef(name);
    const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(h.fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '1' };
    Object.assign(process.env, hooks);
    try {
      assert.equal((await initialSync()).report.initialSync?.complete, false);
    } finally {
      for (const name of Object.keys(hooks)) delete process.env[name];
    }
    assert.ok((await h.ids() as Record<string, unknown>)[NEW] !== undefined, 'the stopped run did not create the document');
    const resumed = await initialSync();
    assert.equal(resumed.result.exitCode, 0, resumed.result.stderr);
    assert.equal(resumed.report.resumed, true);
    assert.ok(!(resumed.report.initialSync?.leftOutAtWrite ?? []).some(({ path }) => path === NEW), JSON.stringify(resumed.report.initialSync?.leftOutAtWrite));
    assert.ok((await h.ids() as Record<string, unknown>)[NEW] !== undefined);
  });

  it('with the ids ref deleted and the document renamed in Linear, so the run creates it anew', async () => {
    await repairedLink();
    const document = await h.documentOf(PLAN);
    document.title = 'Plan renamed';
    await deleteRef('ids');
    const run = await initialSync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.ok(run.report.initialSync?.created.includes(PLAN), JSON.stringify(run.report.initialSync));
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'recovery uploaded the file into the new document');
    assert.doesNotMatch((await h.documentOf(PLAN)).content!, /uploads\.linear\.app/);
  });

  for (const resumed of [false, true]) it(`with the ids ref deleted and the document replaced in Linear by another with its title (resumed ${resumed})`, async () => {
    await repairedLink();
    const original = await h.documentOf(PLAN);
    original.trashed = true;
    original.archivedAt = new Date().toISOString();
    const { archivedAt: _archived, ...kept } = original;
    const replacement = { ...kept, id: 'replacement-plan', trashed: false, content: '# Plan\n\nDraft.\n', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    h.world.linear.documents.push(replacement);
    await deleteRef('ids');
    if (resumed) {
      // A first run stops after writing one document before the plan: its progress commit holds ids again.
      for (const page of ['combined/page-0.md', 'combined/page-1.md']) await h.editRef('refs/heads/main', page, `# ${page}\n\nRevised.\n`);
      const hooks = { MDBISYNC_TEST_HOOKS: '1', MDBISYNC_TEST_HOOKS_DIR: join(h.fixture.root, 'hooks'), MDBISYNC_TEST_STOP_AFTER_DOCUMENTS: '1' };
      Object.assign(process.env, hooks);
      try {
        assert.equal((await initialSync()).report.initialSync?.complete, false);
      } finally {
        for (const name of Object.keys(hooks)) delete process.env[name];
      }
    }
    const run = await initialSync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.equal(run.report.resumed, resumed);
    assert.ok(run.report.initialSync?.overwritten.includes(PLAN), JSON.stringify(run.report.initialSync));
    assert.ok(!h.world.linear.uploads.some((upload) => upload.filename === SECRET), 'recovery uploaded the file into the replacement');
    assert.doesNotMatch(replacement.content ?? '', /uploads\.linear\.app/);
  });
});
