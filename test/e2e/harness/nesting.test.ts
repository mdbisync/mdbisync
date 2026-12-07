import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expectedPageOf, isFolderHeading, lostIds, nestingProblems, readmesAdded, type Page } from './nesting.ts';

const folders = [{ folder: 'docs', team: 'ENG', project: 'Field notes' }];

const page = (id: string, title: string, parentId: string | null, content = 'Body\n'): Page =>
  ({ id, title, content, parentId, projectId: 'p', teamId: null, trashed: false, archived: false });

const ids = (entries: Record<string, string>) => new Map(Object.entries(entries).map(([path, id]) => [path, { id }]));

describe('the nesting oracle', () => {
  it('places files with the product mapping: folders as parents, a README as its folder, a deep rest in the title', () => {
    const files = new Set(['docs/README.md', 'docs/plans/README.md', 'docs/plans/q3/notes.md', 'docs/a/b/c/d/e/f/deep.md']);
    assert.equal(expectedPageOf('docs/README.md', folders, files), null);
    assert.deepEqual(expectedPageOf('docs/plans/README.md', folders, files), { chain: [], title: 'plans', folder: 'plans' });
    assert.deepEqual(expectedPageOf('docs/plans/q3/notes.md', folders, files), { chain: ['plans', 'q3'], title: 'notes' });
    assert.deepEqual(expectedPageOf('docs/a/b/c/d/e/f/deep.md', folders, files), { chain: ['a', 'b', 'c', 'd'], title: 'e › f › deep' });
    assert.equal(expectedPageOf('elsewhere/x.md', folders, files), null);
  });

  it('finds no problem in a tree that matches, and names each place that does not', () => {
    const files = new Set(['docs/README.md', 'docs/plans/README.md', 'docs/plans/q3/notes.md']);
    const map = ids({ 'docs/plans/README.md': 'plans', 'docs/plans/q3/notes.md': 'notes' });
    const tree = new Map([page('plans', 'plans', null), page('q3', 'q3', 'plans', '# q3\n'), page('notes', 'notes', 'q3')].map((node) => [node.id, node]));
    assert.deepEqual(nestingProblems(files, map, tree, folders, expectedPageOf, isFolderHeading), []);

    // As a title-path release writes it: one document at the top, its folders in its title.
    const flat = new Map([page('plans', 'plans', null), page('notes', 'plans/q3/notes', null)].map((node) => [node.id, node]));
    assert.deepEqual(nestingProblems(files, map, flat, folders, expectedPageOf, isFolderHeading), [
      'docs/plans/q3/notes.md: titled "plans/q3/notes", not "notes"',
      'docs/plans/q3/notes.md: under the top level, not plans › q3',
    ]);

    // A folder page with text that git does not have, and a page without a file.
    const extra = new Map([page('plans', 'plans', null), page('q3', 'q3', 'plans', '# q3\n\nA note.\n'), page('notes', 'notes', 'q3'), page('loose', 'Checklist', 'notes')].map((node) => [node.id, node]));
    assert.deepEqual(nestingProblems(files, map, extra, folders, expectedPageOf, isFolderHeading), [
      'folder docs/plans/q3 has no text in git, but its page holds more than the generated heading',
      'page "Checklist" under "notes" has no file',
    ]);
  });

  it('reports a page deeper than its place once, without taking its parents for folders', () => {
    const files = new Set(['docs/README.md', 'docs/a.md', 'docs/b.md']);
    const map = ids({ 'docs/a.md': 'a', 'docs/b.md': 'b' });
    // `a` belongs at the top level but sits under `b` and a stray page.
    const tree = new Map([page('b', 'b', null), page('stray', 'Stray', 'b'), page('a', 'a', 'stray')].map((node) => [node.id, node]));
    assert.deepEqual(nestingProblems(files, map, tree, folders, expectedPageOf, isFolderHeading), [
      'docs/a.md: under b › Stray, not the top level',
      'page "Stray" under "b" has no file',
    ]);
  });

  for (const [zone, title] of [['', '-draft'], ['docs', '%2Ddraft']] as const) {
    it(`matches a parent in ${zone || 'the root'} with the title ${title}`, () => {
      const prefix = zone === '' ? '' : `${zone}/`;
      const readme = `${prefix}%2Ddraft/README.md`;
      const notes = `${prefix}%2Ddraft/notes.md`;
      const files = new Set([`${prefix}README.md`, readme, notes]);
      const map = ids({ [readme]: 'draft', [notes]: 'notes' });
      const tree = new Map([page('draft', title, null), page('notes', 'notes', 'draft')].map((node) => [node.id, node]));
      assert.deepEqual(nestingProblems(files, map, tree, [{ ...folders[0]!, folder: zone }], expectedPageOf, isFolderHeading), []);
    });
  }

  it('rejects a page titled with the encoded spelling of its folder', () => {
    const readme = 'docs/ops%2Frunbook/README.md';
    const child = 'docs/ops%2Frunbook/agenda.md';
    const files = new Set(['docs/README.md', readme, child]);
    const map = ids({ [readme]: 'ops', [child]: 'agenda' });
    const children = page('agenda', 'agenda', 'ops');
    const correct = new Map([['ops', page('ops', 'ops/runbook', null)], ['agenda', children]]);
    assert.deepEqual(nestingProblems(files, map, correct, folders, expectedPageOf, isFolderHeading), []);
    const wrong = new Map([['ops', page('ops', 'ops%2Frunbook', null)], ['agenda', children]]);
    assert.deepEqual(nestingProblems(files, map, wrong, folders, expectedPageOf, isFolderHeading), [
      `${readme}: titled "ops%2Frunbook", not "ops/runbook"`,
      `${child}: under ops%2Frunbook, not ops/runbook`,
    ]);
  });

  it('reports ids that lost their live document, and READMEs the sync added', () => {
    const tree = new Map([page('a', 'a', null), { ...page('b', 'b', null), trashed: true }].map((node) => [node.id, node]));
    assert.deepEqual(lostIds(ids({ 'docs/a.md': 'a', 'docs/b.md': 'b', 'docs/c.md': 'c' }), ids({ 'docs/a.md': 'a', 'docs/b.md': 'b' }), tree), ['docs/b.md', 'docs/c.md']);
    assert.deepEqual(readmesAdded(new Set(['docs/README.md']), new Set(['docs/README.md', 'docs/x/README.md', 'docs/y/README.md']), new Set(['docs/y/README.md'])), ['docs/x/README.md']);
  });
});
