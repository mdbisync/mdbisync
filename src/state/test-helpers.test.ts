import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Git } from './index.ts';
import { copyFixture, createFixture, seededFixture } from './test-helpers.ts';

/** Every byte value, so a copy that reads a binary file as text cannot keep it. */
const BINARY = Buffer.from(Array.from({ length: 256 }, (_, index) => index));

test('a copied fixture is a repository of its own, whole, also under a folder named logs', async (t) => {
  // A temporary folder below a `logs` folder: only the git folder's own `logs` holds text to rewrite.
  const base = mkdtempSync(join(tmpdir(), 'copy-fixture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // The process's fixture template stays in the usual temporary folder, where later tests find it.
  await (await createFixture()).cleanup();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = join(base, 'logs');
  mkdirSync(process.env.TMPDIR);
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });

  const fixture = await createFixture();
  await fixture.seed({ 'docs/a.md': 'A\n', 'assets/all-bytes.bin': BINARY });
  const work = await fixture.clone('work');
  await work.run(['fetch', '--quiet', 'origin']);
  const copy = await copyFixture(fixture);
  t.after(() => copy.cleanup());
  await fixture.cleanup();

  assert.notEqual(copy.root, fixture.root);
  const copied = new Git(join(copy.root, 'work'));
  await copied.run(['fsck', '--full', '--strict']);
  await copy.remote.run(['fsck', '--full', '--strict']);
  assert.equal(await copied.text(['config', 'remote.origin.url']), copy.url);
  assert.deepEqual((await copied.run(['show', 'origin/main:assets/all-bytes.bin'])).stdout, BINARY);
  for (const file of ['FETCH_HEAD', 'logs/HEAD']) {
    const text = readFileSync(join(copy.root, 'work', '.git', file), 'utf8');
    assert.ok(!text.includes(fixture.root) && !text.includes(pathToFileURL(fixture.root).href), `${file} names the old fixture: ${text}`);
  }
  // The copy fetches from and pushes to its own remote.
  await copy.seed({ 'docs/b.md': 'B\n' });
  await copied.run(['fetch', '--quiet', 'origin']);
  assert.equal(await copied.text(['show', 'origin/main:docs/b.md']), 'B');
});

test('a seeded fixture is built once per name, and each later call gets a copy of it as it was built', async (t) => {
  let builds = 0;
  const build = async () => {
    builds += 1;
    const fixture = await createFixture();
    await fixture.seed({ 'docs/a.md': 'A\n' });
    return fixture;
  };
  const first = await seededFixture('copy-fixture test', build);
  t.after(() => first.cleanup());
  // A change to the first fixture after it was built is not in the copies.
  await first.seed({ 'docs/b.md': 'B\n' });
  const second = await seededFixture('copy-fixture test', build);
  t.after(() => second.cleanup());
  assert.equal(builds, 1);
  assert.notEqual(second.root, first.root);
  assert.equal(await second.remote.text(['show', 'main:docs/a.md']), 'A');
  await assert.rejects(second.remote.run(['show', 'main:docs/b.md']));
});
