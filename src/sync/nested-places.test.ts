import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type NestedDocument, nestedPlaces } from './nested-places.ts';

interface Setup {
  docs: Array<Omit<NestedDocument, 'zone'> & { zone?: string }>;
  paths?: Record<string, string>;
  folders?: Record<string, string>;
  texts?: Record<string, boolean>;
  record?: string[];
  refused?: string[];
}

function place({docs, paths = {}, folders = {}, texts = {}, record = [], refused = []}: Setup) {
  const documents = new Map(docs.map((doc) => [doc.id, {zone: 'docs', ...doc}]));
  return nestedPlaces({
    documents,
    recordedPath: (id) => paths[id],
    recordedFolder: (id) => folders[id],
    hasText: (id) => texts[id],
    folderInRecord: (folder) => record.some((path) => path.startsWith(`${folder}/`)),
    allowsFolder: (_id, folder) => !refused.includes(folder),
  });
}

describe('nestedPlaces', () => {
  it('puts a page in its parent\'s folder and the parent\'s text in its README', () => {
    const at = place({
      docs: [{id: 'g', title: 'guides', parentId: null}, {id: 'p', title: 'Setup', parentId: 'g'}],
      paths: {g: 'docs/guides/README.md'},
    });
    assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/guides'});
    assert.deepEqual(at('g'), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
  });

  it('follows a moved parent chain whatever the pages\' own update times say', () => {
    const at = place({
      docs: [
        {id: 'a', title: 'a', parentId: null}, {id: 'b', title: 'b', parentId: 'a'},
        {id: 'c', title: 'c', parentId: 'b'}, {id: 'p', title: 'page', parentId: 'c'},
      ],
      // `b` was top level when recorded; Linear moved it under `a`.
      folders: {a: 'docs/a', b: 'docs/b', c: 'docs/b/c'},
    });
    assert.deepEqual(at('b'), {kind: 'folder', folder: 'docs/a/b'});
    assert.deepEqual(at('c'), {kind: 'folder', folder: 'docs/a/b/c'});
    assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/a/b/c'});
  });

  it('moves a plain file that gets a page to the folder\'s README, keeping it as the parent', () => {
    const at = place({docs: [{id: 'x', title: 'x', parentId: null}, {id: 'p', title: 'page', parentId: 'x'}], paths: {x: 'docs/x.md'}});
    assert.deepEqual(at('x'), {kind: 'text', folder: 'docs/x', path: 'docs/x/README.md'});
    assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/x'});
  });

  it('gives a recorded file that gets a page the suffixed folder when a file holds its name', () => {
    const at = place({
      docs: [{id: 'g', title: 'guide', parentId: null}, {id: 'c', title: 'child', parentId: 'g'}],
      paths: {g: 'docs/guide.md'}, refused: ['docs/guide'],
    });
    const folder = at('c')!.folder;
    assert.match(folder, /^docs\/guide~[0-9a-f]{12}$/);
    assert.deepEqual(at('g'), {kind: 'text', folder, path: `${folder}/README.md`});
  });

  it('keeps a sibling text while git has the folder', () => {
    const at = place({
      docs: [{id: 'x', title: 'x', parentId: null}, {id: 'p', title: 'page', parentId: 'x'}],
      paths: {x: 'docs/x.md', p: 'docs/x/page.md'}, record: ['docs/x.md', 'docs/x/page.md'],
    });
    assert.deepEqual(at('x'), {kind: 'text', folder: 'docs/x', path: 'docs/x.md'});
  });

  it('gives a generated parent no file until its text grows, and takes the file away when it shrinks back', () => {
    const docs = [{id: 'g', title: 'guides', parentId: null}, {id: 'p', title: 'Setup', parentId: 'g'}];
    assert.deepEqual(place({docs, folders: {g: 'docs/guides'}})('g'), {kind: 'folder', folder: 'docs/guides'});
    assert.deepEqual(place({docs, folders: {g: 'docs/guides'}, texts: {g: true}})('g'), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
    assert.deepEqual(place({docs, paths: {g: 'docs/guides/README.md'}, texts: {g: false}})('g'), {kind: 'folder', folder: 'docs/guides'});
    // A new parent read in this run.
    assert.deepEqual(place({docs, texts: {g: false}})('g'), {kind: 'folder', folder: 'docs/guides'});
    assert.deepEqual(place({docs, texts: {g: true}})('g'), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
  });

  describe('a folder whose recorded text took the place of the page the folders store names there', () => {
    // Git renamed a file of `guides` to its README; the generated page it replaced is not trashed yet.
    const setup = (text: string, page: string, under: string, written: boolean) => place({
      docs: [
        {id: text, title: 'guides', parentId: null}, {id: page, title: 'guides', parentId: null},
        {id: 'p', title: 'Install', parentId: under}, {id: 'q', title: 'Upgrade', parentId: text},
      ],
      paths: {[text]: 'docs/guides/README.md', p: 'docs/guides/install.md', q: 'docs/guides/upgrade.md'}, folders: {[page]: 'docs/guides'},
      texts: {[page]: written}, record: ['docs/guides/README.md', 'docs/guides/install.md', 'docs/guides/upgrade.md'],
    });

    it('gives the folder to the text, whatever the ids', () => {
      for (const [text, page] of [['a', 'z'], ['z', 'a']] as const) {
        const at = setup(text, page, text, false);
        assert.deepEqual(at(text), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
        assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/guides'});
        assert.deepEqual(at(page), {kind: 'folder', folder: 'docs/guides'});
      }
    });

    it('keeps the pages still under the old page in the folder: the writer moves them, git sees no rename', () => {
      for (const [text, page] of [['a', 'z'], ['z', 'a']] as const) {
        const at = setup(text, page, page, false);
        assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/guides'});
        assert.deepEqual(at('q'), {kind: 'file', folder: 'docs/guides'});
        assert.deepEqual(at(page), {kind: 'folder', folder: 'docs/guides'});
      }
    });

    it('gives no such precedence to a plain file whose name matches the folder only in letter case', () => {
      // `Guides.md` is left out beside `guides/` and keeps its document; the folder's page has a text now.
      const at = place({
        docs: [{id: 'a', title: 'guides', parentId: null}, {id: 'z', title: 'Guides', parentId: null}, {id: 'p', title: 'Install', parentId: 'a'}],
        paths: {z: 'docs/Guides.md', p: 'docs/guides/install.md'}, folders: {a: 'docs/guides'}, texts: {a: true},
        record: ['docs/Guides.md', 'docs/guides/install.md'],
      });
      assert.deepEqual(at('a'), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
      assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/guides'});
    });

    it('gives an old page someone wrote in a folder of its own, so its text gets a README there', () => {
      for (const [text, page] of [['a', 'z'], ['z', 'a']] as const) {
        const at = setup(text, page, text, true);
        assert.deepEqual(at(text), {kind: 'text', folder: 'docs/guides', path: 'docs/guides/README.md'});
        assert.equal(at(page)?.kind, 'text');
        assert.notEqual(at(page)?.folder, 'docs/guides');
      }
    });
  });

  it('keeps a folder page\'s README before it has pages', () => {
    // Its pages were moved away in Linear; it is still the folder's page.
    const at = place({docs: [{id: 'd', title: 'dir', parentId: null}], paths: {d: 'docs/dir/README.md'}});
    assert.deepEqual(at('d'), {kind: 'text', folder: 'docs/dir', path: 'docs/dir/README.md'});
  });

  it('reads a slash in a title as a character, never as folders', () => {
    const at = place({
      docs: [
        {id: 't', title: 'a/b/c', parentId: null}, {id: 'r', title: '/rooted', parentId: null},
        {id: 'o', title: 'ops/runbook', parentId: null}, {id: 'p', title: 'page', parentId: 'o'},
      ],
      paths: {t: 'docs/a%2Fb%2Fc.md'},
    });
    assert.deepEqual(at('t'), {kind: 'file', folder: 'docs'});
    assert.deepEqual(at('r'), {kind: 'file', folder: 'docs'});
    assert.deepEqual(at('o'), {kind: 'text', folder: 'docs/ops%2Frunbook', path: 'docs/ops%2Frunbook/README.md'});
    assert.deepEqual(at('p'), {kind: 'file', folder: 'docs/ops%2Frunbook'});
  });

  it('keeps a git-authored folder spelling and renames a folder whose parent was renamed', () => {
    const docs = [{id: 'g', title: 'Getting started', parentId: null}, {id: 'p', title: 'p', parentId: 'g'}];
    assert.equal(place({docs, folders: {g: 'docs/Getting started'}})('p')?.folder, 'docs/Getting started');
    assert.equal(place({docs, folders: {g: 'docs/old name'}})('p')?.folder, 'docs/Getting started');
  });

  it('places a level-five page with a joined title in the fourth folder', () => {
    const at = place({docs: [
      {id: 'a', title: 'a', parentId: null}, {id: 'b', title: 'b', parentId: 'a'},
      {id: 'c', title: 'c', parentId: 'b'}, {id: 'd', title: 'd', parentId: 'c'},
      {id: 'e', title: 'e \u203a f \u203a g', parentId: 'd'},
    ]});
    assert.deepEqual(at('e'), {kind: 'file', folder: 'docs/a/b/c/d'});
  });

  it('places a page whose parent is not live at the top of its zone', () => {
    const at = place({docs: [{id: 'p', title: 'page', parentId: 'gone'}]});
    assert.deepEqual(at('p'), {kind: 'file', folder: 'docs'});
  });

  it('encodes a slash in a parent\'s title into one folder name', () => {
    const at = place({docs: [{id: 'g', title: 'Q1/Q2', parentId: null}, {id: 'p', title: 'p', parentId: 'g'}], folders: {g: 'docs/x'}});
    assert.equal(at('p')?.folder, 'docs/Q1%2FQ2');
  });

  it('places documents of the repository root zone', () => {
    const at = place({docs: [{id: 'g', title: 'g', parentId: null, zone: ''}, {id: 'p', title: 'p', parentId: 'g', zone: ''}], paths: {g: 'g.md'}});
    assert.deepEqual(at('g'), {kind: 'text', folder: 'g', path: 'g/README.md'});
    assert.deepEqual(at('p'), {kind: 'file', folder: 'g'});
  });

  it('moves a root folder when its page title changes from a dash to literal %2D', () => {
    const at = place({
      docs: [{id: 'g', title: '%2Dnotes', parentId: null, zone: ''}, {id: 'p', title: 'p', parentId: 'g', zone: ''}],
      folders: {g: '%2Dnotes'},
      record: ['%2Dnotes/p.md'],
    });
    assert.equal(at('p')?.folder, '%252Dnotes');
  });

  it('gives no folder to a document at the last level, also one with a recorded folder', () => {
    const at = place({docs: [
      {id: 'a', title: 'a', parentId: null}, {id: 'b', title: 'b', parentId: 'a'},
      {id: 'c', title: 'c', parentId: 'b'}, {id: 'd', title: 'd', parentId: 'c'},
      {id: 'x', title: 'x', parentId: 'd'},
    ], paths: {x: 'docs/x/README.md'}});
    assert.deepEqual(at('x'), {kind: 'file', folder: 'docs/a/b/c/d'});
  });

  it('never keeps a recorded name the title encoding would change', () => {
    const at = place({docs: [{id: 'x', title: 'assets', parentId: null}, {id: 'p', title: 'p', parentId: 'x'}], paths: {x: 'docs/assets.md'}});
    assert.deepEqual(at('x'), {kind: 'text', folder: 'docs/%61ssets', path: 'docs/%61ssets/README.md'});
    const dot = place({docs: [{id: 'x', title: '..', parentId: null}, {id: 'p', title: 'p', parentId: 'x'}], folders: {x: 'docs/..'}});
    assert.notEqual(dot('p')?.folder, 'docs/..');
  });

  it('keeps a recorded folder git holds in its own spelling while it reads as the title', () => {
    const docs = [{id: 'g', title: '.github', parentId: null}, {id: 't', title: 'pull_request_template', parentId: 'g'}];
    const tracked = place({docs, folders: {g: 'docs/.github'}, paths: {t: 'docs/.github/pull_request_template.md'}, record: ['docs/.github/pull_request_template.md']});
    assert.equal(tracked('t')?.folder, 'docs/.github');
    // Not a folder git holds: the title's encoded name.
    const untracked = place({docs, folders: {g: 'docs/.github'}});
    assert.equal(untracked('t')?.folder, 'docs/%2Egithub');
    // Never `assets`, whatever git holds.
    const assets = place({docs: [{id: 'a', title: 'assets', parentId: null}, {id: 'p', title: 'p', parentId: 'a'}], folders: {a: 'docs/assets'}, record: ['docs/assets/p.md']});
    assert.equal(assets('p')?.folder, 'docs/%61ssets');
  });

  it('puts a new page under a tracked `.github` page in the tracked folder, for a person to review', () => {
    // A page made in Linear under it is a change to the tracked folder, as an edit of a tracked template is: the sync
    // pull request's head check refuses `.github` paths and waits for a person. An encoded `%2Egithub` beside it would
    // read as the same title and take the page from the tracked folder.
    const at = place({
      docs: [{id: 'g', title: '.github', parentId: null}, {id: 't', title: 'pull_request_template', parentId: 'g'}, {id: 'n', title: 'new', parentId: 'g'}],
      folders: {g: 'docs/.github'}, paths: {t: 'docs/.github/pull_request_template.md'}, record: ['docs/.github/pull_request_template.md'],
    });
    assert.deepEqual(at('n'), {kind: 'file', folder: 'docs/.github'});
  });

  it('makes a slash title that gets a page one folder, in the repository root zone too', () => {
    const at = place({
      docs: [{id: 'p', title: 'briefs/equipment', parentId: null, zone: ''}, {id: 'c', title: 'Checklist', parentId: 'p', zone: ''}],
      paths: {p: 'briefs%2Fequipment.md', c: 'Checklist.md'}, record: ['briefs%2Fequipment.md', 'Checklist.md'],
    });
    assert.deepEqual(at('p'), {kind: 'text', folder: 'briefs%2Fequipment', path: 'briefs%2Fequipment/README.md'});
    assert.deepEqual(at('c'), {kind: 'file', folder: 'briefs%2Fequipment'});
  });

  it('makes a slash title that gets a page one folder, never the folders its slashes would name', () => {
    const at = place({
      docs: [{id: 'p', title: 'briefs/equipment', parentId: null}, {id: 'c', title: 'Checklist', parentId: 'p'}],
      paths: {p: 'docs/briefs%2Fequipment.md', c: 'docs/Checklist.md'}, record: ['docs/briefs%2Fequipment.md', 'docs/Checklist.md'],
    });
    assert.deepEqual(at('p'), {kind: 'text', folder: 'docs/briefs%2Fequipment', path: 'docs/briefs%2Fequipment/README.md'});
    assert.deepEqual(at('c'), {kind: 'file', folder: 'docs/briefs%2Fequipment'});
  });

  it('gives two parents with one title under one parent their own folders', () => {
    const docs = [
      {id: 'g1', title: 'guides', parentId: null}, {id: 'p1', title: 'one', parentId: 'g1'},
      {id: 'g2', title: 'Guides', parentId: null}, {id: 'p2', title: 'two', parentId: 'g2'},
    ];
    const at = place({docs, folders: {g2: 'docs/Guides'}});
    assert.equal(at('p2')?.folder, 'docs/Guides');
    assert.match(at('p1')?.folder ?? '', /^docs\/guides~[0-9a-f]{12}$/);
    // The same answer whichever document is asked about first.
    const again = place({docs, folders: {g2: 'docs/Guides'}});
    assert.equal(again('p1')?.folder, at('p1')?.folder);
    // The next run, with both folders recorded, moves neither.
    const next = place({docs, folders: {g2: 'docs/Guides', g1: at('p1')!.folder}});
    assert.equal(next('p2')?.folder, 'docs/Guides');
    assert.equal(next('p1')?.folder, at('p1')?.folder);
  });

  it('never lets a renamed parent take an unchanged parent\'s folder, whichever page is placed first', () => {
    const at = place({
      docs: [
        // Renamed from `old` to `guides`; its page sorts before the parent that owns `docs/guides`.
        {id: 'r', title: 'guides', parentId: null}, {id: 'a-child', title: 'a', parentId: 'r'},
        {id: 'z-incumbent', title: 'guides', parentId: null}, {id: 'z-page', title: 'z', parentId: 'z-incumbent'},
      ],
      paths: {'a-child': 'docs/old/a.md', 'z-page': 'docs/guides/z.md'},
      folders: {r: 'docs/old', 'z-incumbent': 'docs/guides'},
    });
    assert.equal(at('z-page')?.folder, 'docs/guides');
    assert.match(at('a-child')?.folder ?? '', /^docs\/guides~[0-9a-f]{12}$/);
  });

  it('keeps a renamed parent without pages a folder with its README', () => {
    const at = place({docs: [{id: 'g', title: 'manual', parentId: null}], paths: {g: 'docs/guide/README.md'}});
    assert.deepEqual(at('g'), {kind: 'text', folder: 'docs/manual', path: 'docs/manual/README.md'});
  });

  it('puts the text of a fourth-level parent in its README under a zone folder', () => {
    const at = place({docs: [
      {id: 'a', title: 'a', parentId: null}, {id: 'b', title: 'b', parentId: 'a'},
      {id: 'c', title: 'c', parentId: 'b'}, {id: 'd', title: 'd', parentId: 'c'},
      {id: 'e', title: 'e', parentId: 'd'},
    ], texts: {d: true}});
    assert.deepEqual(at('d'), {kind: 'text', folder: 'docs/a/b/c/d', path: 'docs/a/b/c/d/README.md'});
  });

  it('keeps a plain file whose name a folder of title paths shares until it has pages', () => {
    const at = place({docs: [{id: 'n', title: 'notes', parentId: null}], paths: {n: 'docs/notes.md'}, texts: {n: false}, record: ['docs/notes.md', 'docs/notes/2025/review.md']});
    assert.deepEqual(at('n'), {kind: 'file', folder: 'docs'});
  });
});
