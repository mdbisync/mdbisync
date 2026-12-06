import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { rm } from 'node:fs/promises';
import { type Git, FOLDERS_FILE, commitIds, readFolders, readIds } from './index.ts';
import { type Fixture, IDENTITY, createFixture } from './test-helpers.ts';

describe('folders.json beside ids.json', () => {
  let fixture: Fixture;
  let git: Git;
  before(async () => {
    fixture = await createFixture();
    git = await fixture.clone('folders');
  });
  after(() => rm(fixture.root, { recursive: true, force: true }));

  it('is absent until a folder needs it, and empty to read then', async () => {
    const commit = await commitIds(git, null, new Map([['notes/a.md', { id: 'doc-a' }]]), IDENTITY);
    assert.equal(await git.readBlob(`${commit}:${FOLDERS_FILE}`), null);
    assert.deepEqual(await readFolders(git, commit), new Map());
    assert.deepEqual(await readFolders(git, null), new Map());
  });

  it('is written in the ids commit, kept when left out, and dropped when emptied', async () => {
    const ids = new Map([['notes/guides/a.md', { id: 'doc-a' }]]);
    const first = await commitIds(git, null, ids, IDENTITY, { folders: new Map([['notes/guides', { id: 'doc-guides' }]]) });
    assert.deepEqual(await readFolders(git, first), new Map([['notes/guides', { id: 'doc-guides' }]]));
    const kept = await commitIds(git, first, new Map([...ids, ['notes/b.md', { id: 'doc-b' }]]), IDENTITY);
    assert.deepEqual(await readFolders(git, kept), new Map([['notes/guides', { id: 'doc-guides' }]]));
    assert.equal((await readIds(git, kept)).size, 2);
    // The folder gains a README: its parent's id moves into ids.json in the same commit.
    const moved = await commitIds(git, kept, new Map([...ids, ['notes/guides/README.md', { id: 'doc-guides' }]]), IDENTITY, { folders: new Map() });
    assert.equal(await git.readBlob(`${moved}:${FOLDERS_FILE}`), null);
    assert.equal((await readIds(git, moved)).get('notes/guides/README.md')?.id, 'doc-guides');
  });

  it('refuses an id that is in both stores, or twice in one', async () => {
    const ids = new Map([['notes/guides/README.md', { id: 'doc-guides' }]]);
    await assert.rejects(commitIds(git, null, ids, IDENTITY, { folders: new Map([['notes/guides', { id: 'doc-guides' }]]) }));
    await assert.rejects(commitIds(git, null, new Map(), IDENTITY, { folders: new Map([['a', { id: 'doc-x' }], ['b', { id: 'doc-x' }]]) }));
  });
});
