import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runZoneDocuments } from './linear-world.ts';

type Doc = { id: string; title: string; trashed: boolean; archivedAt: string | null };

const doc = (id: string, title: string, state: 'live' | 'trashed' | 'archived' = 'live'): Doc =>
  ({ id, title, trashed: state === 'trashed', archivedAt: state === 'live' ? null : '2026-12-06T00:00:00.000Z' });

const ids = (found: Array<{ id: string; runId: string }>) => found.map((document) => `${document.id}:${document.runId}`);

describe('runZoneDocuments', () => {
  it('finds title-path documents and the pages below them', () => {
    const documents = [doc('a', '4f1a9c/guides'), doc('b', 'Checklist'), doc('c', 'elsewhere')];
    const parents = new Map([['a', null], ['b', 'a'], ['c', null]]);
    assert.deepEqual(ids(runZoneDocuments(documents, parents, new Set(), false)), ['a:4f1a9c', 'b:4f1a9c']);
  });

  it('takes a bare run id only as the top-level page of a known run, with its subtree, parents first', () => {
    const documents = [doc('page', 'install'), doc('folder', 'guides'), doc('root', '4f1a9c'), doc('other', 'facade')];
    const parents = new Map([['page', 'folder'], ['folder', 'root'], ['root', null], ['other', null]]);
    assert.deepEqual(ids(runZoneDocuments(documents, parents, new Set(['4f1a9c']), false)), ['root:4f1a9c', 'folder:4f1a9c', 'page:4f1a9c']);
    // Six hex characters alone are no evidence: an unknown id, or a page that is not at the top level.
    assert.deepEqual(ids(runZoneDocuments(documents, parents, new Set(), false)), []);
    const nested = [doc('root', '4f1a9c'), doc('child', 'facade')];
    assert.deepEqual(ids(runZoneDocuments(nested, new Map([['root', null], ['child', 'root']]), new Set(['facade']), false)), []);
  });

  it('lists trash, and pages archived below a trashed page, only with the trash', () => {
    const documents = [doc('root', '4f1a9c', 'trashed'), doc('folder', 'guides', 'archived'), doc('alone', 'notes', 'trashed'), doc('old', 'drafts', 'archived')];
    const parents = new Map([['root', null], ['folder', 'root'], ['alone', 'folder'], ['old', null]]);
    const roots = new Set(['4f1a9c']);
    assert.deepEqual(ids(runZoneDocuments(documents, parents, roots, true)), ['root:4f1a9c', 'folder:4f1a9c', 'alone:4f1a9c']);
    assert.deepEqual(ids(runZoneDocuments(documents, parents, roots, false)), []);
  });
});
