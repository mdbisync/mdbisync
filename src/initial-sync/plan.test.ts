import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { LINEAR_FACTS, type LinearDocument } from '../linear/index.ts';
import { type Place, type RepositoryMapping, candidateFiles, collectAnnotations, mapFiles, resolveZones } from '../mapping/index.ts';
import { type TreeEntry } from '../state/objects.ts';
import { type PlaceDocuments, SEGMENT, annotatedPlaces, leaveOutAtWrite, newFolderPages, planInitialSync, plannedAdditions, provenancePlan } from './plan.ts';
import { renderDryRun, toPlanReport } from './summary.ts';
import { planLinearToGit } from './reverse.ts';
import { rebuildIds } from '../sync/rebuild.ts';

const CANARY = 'kx-0d1e2a3b';
/** Stands for a secret a Linear member put into a document title. */
const TITLE_TOKEN = 'tk-5f7c9e1a';

/** Maps an in-memory tree and keeps every mapped file's text, as `planFromRepository` reads them. */
function mapTree(files: Record<string, string>): { mapping: RepositoryMapping; texts: Map<string, string> } {
  const entries: TreeEntry[] = [];
  const blobs = new Map<string, Buffer>();
  for (const [path, text] of Object.entries(files)) {
    const bytes = Buffer.from(text);
    const oid = createHash('sha1').update(path).update(bytes).digest('hex');
    blobs.set(oid, bytes);
    entries.push({ path, mode: '100644', type: 'blob', oid, size: bytes.length });
  }
  const readmes = new Map(entries.filter((e) => /(^|\/)README\.md$/.test(e.path)).map((e) => [e.path, (blobs.get(e.oid) as Buffer).toString('utf8')]));
  const { annotations } = collectAnnotations(readmes);
  const { zones } = resolveZones(annotations);
  const wanted = new Set(candidateFiles(entries, zones).map((e) => e.oid));
  const mapping: RepositoryMapping = { annotations, zones, problems: [], ...mapFiles(entries, zones, new Map([...blobs].filter(([oid]) => wanted.has(oid)))) };
  return { mapping, texts: new Map([...mapping.documents, ...mapping.leftOut].map((d) => [d.path, files[d.path] as string])) };
}

let created = 0;
function doc(title: string, extra: Partial<LinearDocument> = {}): LinearDocument {
  created += 1;
  return {
    id: `doc-${title}-${created}`,
    title,
    slugId: `s${created}`,
    icon: null,
    color: null,
    documentContentId: null,
    projectId: null,
    teamId: null, parentId: null,
    trashed: false,
    archivedAt: null,
    createdAt: `2026-01-01T00:00:${String(created).padStart(2, '0')}Z`,
    updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

const ENG: Place = { kind: 'team', team: 'ENG' };
const NOTES: Place = { kind: 'project', team: 'ENG', project: 'Field notes' };
const HANDBOOK: Place = { kind: 'project', team: 'DOCS', project: 'Handbook' };

/** A file name stored decomposed (as macOS writes it); Linear's title is composed. */
const NFD_PATH = 'eng/backend/cafe\u0301.md';
const LFS_POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 2048\n`;

const TREE = {
  'README.md': `# Top\n\n${CANARY}\n`,
  'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
  'eng/backend/notes.md': `# Notes\n\n${CANARY}\n`,
  'eng/backend/old.md': `# Old\n\n${CANARY}\n`,
  'eng/notes/README.md': `---\nlinear-project: Field notes\n---\n\n# Field notes\n\n${CANARY}\n`,
  'eng/notes/plan.md': `# Plan\n\n${CANARY}\n`,
  'eng/notes/sources.md': `# Sources\n\nA claim.[^1]\n\n[^1]: A source. ${CANARY}\n`,
  'combined/README.md': `---\nlinear-team: DOCS\nlinear-project: Handbook\n---\n\n# Handbook\n\n${CANARY}\n`,
  'combined/Guide.md': `# Guide\n\nWater is wet.[^1] ${CANARY}\n\n[^1]: A note.\n`,
  [NFD_PATH]: `# Caf\u00e9\n\n${CANARY}\n`,
  'eng/backend/big.md': LFS_POINTER,
  'combined/guide.md': `# guide\n\n${CANARY}\n`,
  [`combined/${'t'.repeat(513)}.md`]: `# Long\n\n${CANARY}\n`,
};

describe('annotatedPlaces', () => {
  it('lists each project and each team zone once, with its folder; a team and project in one folder makes no team zone', () => {
    const { mapping } = mapTree(TREE);
    assert.deepEqual(annotatedPlaces(mapping.zones), [
      { place: HANDBOOK, folder: 'combined' },
      { place: ENG, folder: 'eng' },
      { place: NOTES, folder: 'eng/notes' },
    ]);
  });
});

describe('planInitialSync', () => {
  const { mapping, texts } = mapTree(TREE);
  // The page of the folder `eng/backend`, and the documents under it.
  const backend = doc('backend', { teamId: 'team-eng' });
  const underBackend = { teamId: 'team-eng', parentId: backend.id };
  const backendNotes = doc('notes', underBackend);
  const backendNotesLater = doc('notes', underBackend);
  const onlyInLinear = doc('retired', underBackend);
  const archived = doc('old', { ...underBackend, archivedAt: '2026-01-02T00:00:00Z' });
  const caseOnly = doc('Notes', underBackend);
  const sources = doc('sources', { projectId: 'project-notes' });
  const guide = doc('Guide', { projectId: 'project-handbook' });
  const cafe = doc('caf\u00e9', underBackend);
  const big = doc('big', underBackend);
  const places: PlaceDocuments[] = [
    { place: ENG, documents: [backend, backendNotesLater, backendNotes, onlyInLinear, archived, caseOnly, cafe, big] },
    { place: NOTES, documents: [sources] },
    { place: HANDBOOK, documents: [guide] },
  ];
  const plan = planInitialSync({ mapping, texts, places });

  it('overwrites the oldest document whose title equals the path (in NFC, with case), and trashes the others', () => {
    assert.deepEqual(plan.overwrite, [
      { path: NFD_PATH, title: 'backend/cafe\u0301', place: ENG, documentId: cafe.id },
      { path: 'eng/backend/notes.md', title: 'backend/notes', place: ENG, documentId: backendNotes.id },
    ]);
    assert.deepEqual(
      plan.trash.map((entry) => [entry.path, entry.documentId]),
      [
        ['eng/backend/notes.md', backendNotesLater.id],
        [`eng/${caseOnly.id}.md`, caseOnly.id],
        [`eng/${onlyInLinear.id}.md`, onlyInLinear.id],
      ],
    );
  });

  it('names a document without a file by its id, never by a title from Linear alone', () => {
    const folder = doc('backend', { teamId: 'team-eng' });
    const under = { teamId: 'team-eng', parentId: folder.id };
    const secret = doc(TITLE_TOKEN, { ...under, id: 'linear-only' });
    const moved = doc(`${TITLE_TOKEN}-renamed`, { ...under, id: 'renamed-during-run' });
    const notes = doc('notes', under);
    const planned = planInitialSync({
      mapping,
      texts,
      places: [{ place: ENG, documents: [folder, notes, secret, moved] }],
      changed: new Map([[moved.id, { ...moved, title: `${TITLE_TOKEN}-now` }]]),
    });
    assert.deepEqual(planned.trash.map((entry) => entry.path), [`eng/${secret.id}.md`]);
    assert.ok(planned.leftOut.some((entry) => entry.path === `eng/${moved.id}.md` && entry.rules.includes('changed-during-run')));
    const report = JSON.stringify(toPlanReport(planned, 'git-to-linear', false));
    for (const text of [renderDryRun(planned), report]) assert.ok(!text.includes(TITLE_TOKEN), 'a Linear title reached the summary or the report');
    // A file's own title keeps its path: the newer duplicate of a file is named after the file.
    const duplicate = doc('notes', under);
    const withDuplicate = planInitialSync({ mapping, texts, places: [{ place: ENG, documents: [folder, notes, duplicate] }] });
    assert.deepEqual(withDuplicate.trash.map((entry) => entry.path), ['eng/backend/notes.md']);
    // An id that names a file of the tree takes another path, so the reports never mix the document with the file.
    const named = doc('elsewhere', { id: 'backend/old', teamId: 'team-eng' });
    const [entry] = planInitialSync({ mapping, texts, places: [{ place: ENG, documents: [named] }] }).trash;
    // A `/` in it is a character of the one name, so it never reaches the file `eng/backend/old.md`.
    assert.equal(entry?.path, 'eng/backend%2Fold.md');
  });

  it('creates every synchronized file without a document, annotation README bodies included; archived documents are ignored', () => {
    assert.deepEqual(
      plan.create.map((entry) => [entry.path, entry.title]),
      [
        ['combined/README', 'README'],
        ['eng/README', 'README'],
        ['eng/backend/old', 'backend/old'],
        ['eng/notes/README', 'README'],
        ['eng/notes/plan', 'plan'],
      ].map(([path, title]) => [`${path}.md`, title]),
    );
    assert.ok(!plan.trash.some((entry) => entry.documentId === archived.id));
  });

  it('leaves out lint errors, both colliding files (with their own lint rules), too-long titles and files kept in LFS, and keeps their documents as they are', () => {
    assert.deepEqual(plan.leftOut, [
      { path: 'combined/Guide.md', rules: ['duplicate-title', 'footnote'], lines: [3, 5], collidesWith: ['combined/guide.md'], documentId: guide.id },
      { path: 'combined/guide.md', rules: ['duplicate-title'], lines: [], collidesWith: ['combined/Guide.md'] },
      { path: `combined/${'t'.repeat(513)}.md`, rules: ['title-too-long'], lines: [] },
      { path: 'eng/backend/big.md', rules: ['stored-in-lfs'], lines: [], documentId: big.id },
      { path: 'eng/notes/sources.md', rules: ['footnote'], lines: [3, 5], documentId: sources.id },
    ]);
    const touched = [...plan.overwrite, ...plan.trash].map((entry) => entry.documentId);
    for (const kept of [guide, sources, big]) assert.ok(!touched.includes(kept.id), kept.title);
  });

  it('keeps the page of a folder whose README is left out, and reads a slash in a top-level title as a character', () => {
    const tree = mapTree({
      'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
      'eng/guides/README.md': `# Guides\n\nA claim.[^1]\n\n[^1]: A source. ${CANARY}\n`,
    });
    const page = doc('guides', { teamId: 'team-eng' });
    const flat = doc('guides/README', { teamId: 'team-eng' });
    const kept = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [page, flat] }] });
    assert.deepEqual(kept.leftOut.map((entry) => [entry.path, entry.rules]), [['eng/guides/README.md', ['footnote']]]);
    // The nested page is the left-out file's document and stays; `guides/README` at the top level names no file.
    assert.ok(!kept.trash.some((entry) => entry.documentId === page.id), JSON.stringify(kept.trash));
    assert.deepEqual(kept.trash.map((entry) => entry.documentId), [flat.id]);
    assert.deepEqual(kept.overwrite, []);
  });

  it('measures the title Linear would get: a deep tail title over the limit, though its path is under it', () => {
    // Ten names of 49 characters below the fourth folder: a 507-character path stem, a 517-character tail title.
    const deep = `eng/a/b/c/d/${Array.from({ length: 10 }, (_, index) => String(index).repeat(49)).join('/')}.md`;
    const short = `eng/a/b/c/d/${'s'.repeat(49)}.md`;
    const tree = mapTree({ 'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`, [deep]: `# Deep\n\n${CANARY}\n`, [short]: `# Short\n\n${CANARY}\n` });
    const planned = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(planned.leftOut.map((entry) => [entry.path, entry.rules]), [[deep, ['title-too-long']]]);
    assert.ok(planned.create.some((entry) => entry.path === short));
  });

  it('reports paths and rules only: no content in the summary or the report', () => {
    const report = toPlanReport(plan, 'git-to-linear', false);
    assert.deepEqual(report.collisionPaths, ['combined/Guide.md', 'combined/guide.md']);
    assert.deepEqual(report.plan.paths, [...new Set([...report.plan.create, ...report.plan.overwrite, ...report.plan.trash])].sort());
    assert.equal(report.plan.paths.filter((path) => path === 'eng/backend/notes.md').length, 1);
    assert.deepEqual(report.leftOut, plan.leftOut.map((entry) => entry.path));
    const summary = renderDryRun(plan);
    for (const text of [summary, JSON.stringify(report)]) assert.ok(!text.includes(CANARY), 'content leaked');
    assert.match(summary, /^- create 5 documents;$/m);
    assert.match(summary, /^- move 3 documents without a file to Linear's trash/m);
    assert.ok(summary.includes(`| \`eng/backend/notes.md\` | \`team "ENG"\` | \`${backendNotesLater.id}\` |`), 'the duplicate is named by its id');
    assert.match(summary, /^\| `eng\/notes\/sources\.md` \| footnote \| 3, 5 \|  \|$/m);
  });
});

describe('planInitialSync: images', () => {
  it('leaves out a document whose image is not a file of the tree, and plans one whose image is', () => {
    const { mapping, texts } = mapTree({
      'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
      'eng/figure.md': `# Figure\n\n![Diagram](media/diagram.png)\n\n${CANARY}\n`,
      'eng/shared.md': `# Shared\n\n![Logo](../assets/logo.png)\n\n${CANARY}\n`,
      'eng/gone.md': `# Gone\n\nText first.\n\n![Gone](media/gone.png)\n\n${CANARY}\n`,
      'eng/media/diagram.png': 'diagram bytes',
      'assets/logo.png': 'logo bytes',
    });
    const plan = planInitialSync({ mapping, texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(plan.leftOut, [{ path: 'eng/gone.md', rules: ['image-file-missing'], lines: [5] }]);
    assert.deepEqual(plan.create.map((entry) => entry.path), ['eng/README.md', 'eng/figure.md', 'eng/shared.md']);
  });
});

describe('planInitialSync: a table too large to pad', () => {
  it('leaves out a file whose ragged table fix would pad past the limits, and plans its neighbor', () => {
    const ragged = `${'|a'.repeat(30_000)}|\n${'|-'.repeat(30_000)}|\n${'|x|\n'.repeat(30_000)}`;
    const { mapping, texts } = mapTree({
      'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
      'eng/table.md': `# Table\n\n${ragged}`,
      'eng/small.md': `# Small\n\n| A | B |\n| -- | -- |\n| 1 |\n`,
    });
    const plan = planInitialSync({ mapping, texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(plan.leftOut, [{ path: 'eng/table.md', rules: ['markdown-complexity'], lines: [3] }]);
    assert.deepEqual(plan.create.map((entry) => entry.path), ['eng/README.md', 'eng/small.md']);
  });
});

describe('renderDryRun', () => {
  it('escapes pipes in paths so a row stays one row', () => {
    const summary = renderDryRun({ create: [{ path: 'a|b.md', title: 'a|b', place: ENG }], overwrite: [], trash: [], leftOut: [] });
    assert.match(summary, /^\| `a\\\|b\.md` \| `team "ENG"` \|$/m);
    assert.match(summary, /### Overwrite \(0\)\n\nNone\./);
  });

  it('names a few files of a larger title collision and counts the rest, in the summary and the report', () => {
    const names = ['Guide', 'guide', 'GUIDE', 'gUide', 'guIde', 'guiDe'];
    const { mapping, texts } = mapTree({ 'eng/README.md': '---\nlinear-team: ENG\n---\n', ...Object.fromEntries(names.map((name) => [`eng/${name}.md`, name])) });
    const plan = planInitialSync({ mapping, texts, places: [{ place: ENG, documents: [] }] });
    const entry = plan.leftOut.find((left) => left.path === 'eng/guIde.md');
    assert.deepEqual(entry, { path: 'eng/guIde.md', rules: ['duplicate-title'], lines: [], collidesWith: ['eng/GUIDE.md', 'eng/Guide.md', 'eng/guide.md'], collidesWithMore: 2 });
    assert.match(renderDryRun(plan), /^\| `eng\/guIde\.md` \| duplicate-title \|  \| `eng\/GUIDE\.md`, `eng\/Guide\.md`, `eng\/guide\.md`, and 2 more \|$/m);
    const reported = toPlanReport(plan, 'git-to-linear', false).leftOutFiles.find((left) => left.path === 'eng/guIde.md');
    assert.equal(reported?.collidesWithMore, 2);
  });
});

let made = 0;
function listed(id: string, title: string, extra: Partial<LinearDocument> = {}): LinearDocument {
  made += 1;
  return { id, title, slugId: `s${made}`, icon: null, color: null, documentContentId: null, projectId: null, teamId: 'team-eng', parentId: null, trashed: false, archivedAt: null,
    createdAt: `2026-01-01T00:00:${String(made).padStart(2, '0')}Z`, updatedAt: '2026-01-01T00:00:00Z', content: '', ...extra };
}
const ENG_ZONE = { 'eng/README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n' };

describe('planInitialSync: nested title paths', () => {
  it('a page titled a/b and the page b under a stay apart: each in place, neither is created nor trashed', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/a/b/c.md': '# C1\n', 'eng/a%2Fb/c.md': '# C2\n' });
    const documents = [listed('a', 'a'), listed('b', 'b', { parentId: 'a' }), listed('c1', 'c', { parentId: 'b' }), listed('ab', 'a/b'), listed('c2', 'c', { parentId: 'ab' })];
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }] });
    assert.deepEqual({ create: plan.create.map((entry) => entry.path).filter((path) => path !== 'eng/README.md'), trash: plan.trash.map((entry) => entry.documentId) }, { create: [], trash: [] });
  });

  it('a folder holding only a left-out file plans no new page', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/x/bad.md': '# Bad\n\nA claim.[^1]\n\n[^1]: A source.\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(plan.newPages, []);
  });

  it('a folder whose README is left out, with a file that is not, plans its page with only its heading', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/guides/README.md': '# Guides\n\nA claim.[^1]\n\n[^1]: A source.\n', 'eng/guides/setup.md': '# Setup\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(plan.newPages?.map((page) => page.folder), ['eng/guides']);
  });

  it('a resumed plan matches no other file to a document recorded for a file, while it has the title of that file', () => {
    // A stopped run left `eng/0/A.md`'s document at the top level, where its title is `eng/A.md`'s too.
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const documents = [listed('child', 'A'), listed('renamed', 'README')];
    const resumedIds = new Map([['eng/0/A.md', 'child'], ['eng/A.md', 'root'], ['eng/0/README.md', 'renamed']]);
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }], resumedIds });
    // The child is left to the confirmed run, which takes it by its id; a document a person gave another file's title
    // is that title's, as without a record.
    assert.deepEqual(plan.overwrite.map((entry) => [entry.path, entry.documentId]), [['eng/README.md', 'renamed']]);
    assert.deepEqual(plan.create.map((entry) => entry.path), ['eng/0/A.md', 'eng/0/README.md', 'eng/A.md']);
    assert.deepEqual(plan.trash, []);
    // Without the record, the title decides.
    const titled = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }] });
    assert.equal(titled.overwrite.find((entry) => entry.documentId === 'child')?.path, 'eng/A.md');
  });

  it('a resumed plan matches no other document to the file of a held recorded one: that one is its file\'s duplicate', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    // Since the stop, a person made the page `0` and a document `A` under it.
    const documents = [listed('child', 'A'), listed('zero', '0'), listed('other', 'A', { parentId: 'zero' })];
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }], resumedIds: new Map([['eng/0/A.md', 'child']]) });
    assert.ok(plan.create.some((entry) => entry.path === 'eng/0/A.md'));
    // The person's document stays: the run writes the file into the waiting one, and may yet leave the file out.
    assert.deepEqual(plan.trash, []);
    assert.equal([...plan.overwrite, ...plan.trash].some((entry) => entry.documentId === 'child' || entry.documentId === 'other'), false);
  });

  it('a resumed plan holds the waiting document of a folder text by the folder\'s title', () => {
    // The folder text of `eng/0/%61ssets/` is titled `assets`, as the folder; `eng/assets.md` has that title too.
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/%61ssets.md': '# Assets\n', 'eng/0/%61ssets/x.md': '# X\n', 'eng/0/README.md': '# Zero\n', 'eng/assets.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('staged', 'assets')] }],
      resumedIds: new Map([['eng/0/%61ssets.md', 'staged']]) });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/%61ssets.md', documentId: 'staged' }]);
    assert.equal(plan.overwrite.some((entry) => entry.documentId === 'staged'), false);
  });

  it('a resumed plan leaves out a file whose recorded document changed during the read, so it gets no second document', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const child = listed('child', 'A');
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [child] }],
      resumedIds: new Map([['eng/0/A.md', 'child']]), changed: new Map([['child', { ...child, content: 'Edited.' }]]) });
    assert.deepEqual(plan.leftOut.find((entry) => entry.path === 'eng/0/A.md'), { path: 'eng/0/A.md', rules: ['changed-during-run'], lines: [] });
    assert.equal(plan.create.some((entry) => entry.path === 'eng/0/A.md'), false);
    // The other file of its title is not touched by it.
    assert.ok(plan.create.some((entry) => entry.path === 'eng/A.md'));
    assert.equal(plan.leftOut.some((entry) => entry.path === 'eng/A.md'), false);
  });

  // The child's file now fails a lint rule, or collides with a new `eng/0/a.md`.
  for (const [why, files] of [
    ['fails a lint rule', { 'eng/0/A.md': '# Child\n\nA claim.[^1]\n\n[^1]: A source.\n' }],
    ['collides with another file', { 'eng/0/A.md': '# Child\n', 'eng/0/a.md': '# Other\n' }],
  ] as const) it(`a resumed plan gives no other file the recorded document of a file that ${why}`, () => {
    const tree = mapTree({ ...ENG_ZONE, ...files, 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }], resumedIds: new Map([['eng/0/A.md', 'child']]) });
    assert.ok(plan.leftOut.some((entry) => entry.path === 'eng/0/A.md'));
    assert.ok(plan.create.some((entry) => entry.path === 'eng/A.md'));
    assert.equal([...plan.overwrite, ...plan.trash, ...plan.leftOut].some((entry) => entry.documentId === 'child'), false);
    // The confirmed run keeps it for its file: reserved, and under its folder's page.
    assert.deepEqual(plan.waitingForLeftOut, [{ path: 'eng/0/A.md', documentId: 'child' }]);
    // With its file unchanged since the stop, only a collision marks it for the trash: a lint finding keeps it.
    const unchanged = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/A.md', 'child']]), resumedUnchanged: new Set(['eng/0/A.md']) });
    assert.deepEqual(unchanged.waitingForLeftOut, [{ path: 'eng/0/A.md', documentId: 'child', unchanged: true,
      ...(why === 'collides with another file' ? { trashIfUnchanged: true } : {}) }]);
  });

  it('a resumed plan never trashes a folder page the unfinished run recorded, renamed by a person since', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n' });
    const input = { mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('zero', 'Zero, renamed')] }], resumedIds: new Map<string, string>() };
    assert.ok(planInitialSync(input).trash.some((entry) => entry.documentId === 'zero'));
    assert.equal(planInitialSync({ ...input, resumedPages: new Map([['zero', 'eng/0']]) }).trash.some((entry) => entry.documentId === 'zero'), false);
  });

  // `B` waits at the top level as `eng/0/B`'s page; a top-level file `eng/B.md` holds that title too.
  it('a resumed plan matches a recorded folder page only by its own folder, not by another file of its title', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/B/x.md': '# X\n', 'eng/0/B/README.md': '# Bee\n', 'eng/B.md': '# Other\n' });
    const input = { mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('bee', 'B')] }], resumedIds: new Map<string, string>() };
    assert.ok(planInitialSync(input).overwrite.some((entry) => entry.path === 'eng/B.md' && entry.documentId === 'bee'));
    const plan = planInitialSync({ ...input, resumedPages: new Map([['bee', 'eng/0/B']]) });
    assert.equal([...plan.overwrite, ...plan.trash, ...(plan.pages ?? [])].some((entry) => entry.documentId === 'bee'), false);
    assert.ok(plan.create.some((entry) => entry.path === 'eng/B.md'));
  });

  it('a resumed plan counts a file whose recorded document it adopts as no new document', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }], resumedIds: new Map([['eng/0/A.md', 'child']]) });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/A.md', documentId: 'child' }]);
    assert.deepEqual(plannedAdditions(plan).length, plan.create.length - 1 + (plan.newPages?.length ?? 0));
  });

  it('a resumed plan keeps the guard of a changed recorded document at its own title path', () => {
    // The recorded document of `eng/A.md` is gone between the listing and the read; another `A` is still live.
    const tree = mapTree({ ...ENG_ZONE, 'eng/A.md': '# Root\n' });
    const recorded = listed('recorded', 'A');
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [recorded, listed('other', 'A')] }],
      resumedIds: new Map([['eng/A.md', 'recorded']]), changed: new Map([['recorded', null]]) });
    assert.ok(plan.leftOut.some((entry) => entry.path === 'eng/A.md' && entry.rules.includes('changed-during-run')));
    assert.deepEqual([...plan.overwrite, ...plan.trash].map((entry) => entry.documentId), []);
  });

  it('a resumed plan matches by its title a recorded document a person moved under a page', () => {
    // The stopped run wrote `eng/A.md` at the top level; a person moved it under the page `0`, where `eng/0/A.md` is.
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const documents = [listed('zero', '0'), listed('moved', 'A', { parentId: 'zero' })];
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }], resumedIds: new Map([['eng/A.md', 'moved']]) });
    assert.deepEqual(plan.overwrite.map((entry) => [entry.path, entry.documentId]), [['eng/0/A.md', 'moved'], ['eng/0/README.md', 'zero']]);
    assert.equal(plan.adopted, undefined);
  });

  it('a resumed plan keeps the guard of a changed recorded document a person renamed to another file\'s title', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/B.md': '# B\n' });
    const renamed = listed('renamed', 'B');
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [renamed] }],
      resumedIds: new Map([['eng/0/A.md', 'renamed']]), changed: new Map([['renamed', { ...renamed, content: 'Edited.' }]]) });
    assert.ok(plan.leftOut.some((entry) => entry.path === 'eng/B.md' && entry.rules.includes('changed-during-run')));
    assert.equal(plan.create.some((entry) => entry.path === 'eng/B.md'), false);
  });

  it('a resumed plan keeps the guard of a waiting document\'s new title when another waiting document had that title', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# A\n', 'eng/0/README.md': '# Zero\n', 'eng/1/B.md': '# B\n', 'eng/1/README.md': '# One\n', 'eng/B.md': '# Root\n' });
    // Both children wait at the top level. During the read, `A` is renamed to `B` and the waiting `B` is edited.
    const a = listed('a', 'A');
    const b = listed('b', 'B');
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('older', 'B'), a, b] }],
      resumedIds: new Map([['eng/0/A.md', 'a'], ['eng/1/B.md', 'b']]),
      changed: new Map([['a', { ...a, title: 'B' }], ['b', { ...b, content: 'Edited.' }]]) });
    assert.equal(plan.overwrite.some((entry) => entry.path === 'eng/B.md'), false);
    assert.equal(plan.trash.some((entry) => entry.documentId === 'older'), false);
  });

  it('a resumed plan gives no file the waiting document of a file deleted since the stop', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/A.md', 'child']]) });
    assert.ok(plan.create.some((entry) => entry.path === 'eng/A.md'));
    assert.equal([...plan.overwrite, ...plan.trash, ...plan.leftOut, ...(plan.parents ?? [])].some((entry) => entry.documentId === 'child'), false);
    assert.equal(plan.adopted, undefined);
  });

  it('a resumed plan gives no file the waiting document of a deleted file in another folder of the same place', () => {
    // `eng` and `eng2` both map to the team ENG; the deleted file was in `eng2`.
    const tree = mapTree({ ...ENG_ZONE, 'eng2/README.md': '---\nlinear-team: ENG\n---\n\n# Second\n', 'eng2/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng2/0/A.md', 'child']]) });
    assert.ok(plan.create.some((entry) => entry.path === 'eng/A.md'));
    assert.equal([...plan.overwrite, ...plan.trash, ...plan.leftOut].some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan gives the waiting document of a file renamed since the stop to the renamed file', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/B.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const input = { mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }], resumedIds: new Map([['eng/0/A.md', 'child']]) };
    const plan = planInitialSync({ ...input, resumedRenames: new Map([['eng/0/A.md', 'eng/0/B.md']]) });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/B.md', documentId: 'child', from: 'eng/0/A.md' }]);
    assert.equal([...plan.overwrite, ...plan.trash].some((entry) => entry.documentId === 'child'), false);
    // Without the rename known (the stopped run's commit is gone), it is no file's, and given to none.
    const moved = planInitialSync(input);
    assert.equal(moved.adopted, undefined);
    assert.equal(moved.overwrite.some((entry) => entry.documentId === 'child'), false);
  });

  // As the stopped run created the waiting document: titled `A` at the top level of ENG, for `eng/0/A.md`.
  const CREATED = new Map([['child', { title: `0${SEGMENT}A`, place: ENG }]]);

  it('a resumed plan gives a waiting document to its file renamed twice, the second time after a resume recorded it', () => {
    // `A.md` was renamed to `B.md`, a resume recorded the still-waiting `A` under `B.md` and stopped; then `B.md` became `C.md`.
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/C.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/B.md', 'child']]), resumedRenames: new Map([['eng/0/B.md', 'eng/0/C.md']]), resumedCreated: CREATED });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/C.md', documentId: 'child', from: 'eng/0/B.md' }]);
    assert.equal(plan.overwrite.some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan gives a waiting document to its file renamed back to the name it was created for', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/B.md', 'child']]), resumedRenames: new Map([['eng/0/B.md', 'eng/0/A.md']]), resumedCreated: CREATED });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/A.md', documentId: 'child', from: 'eng/0/B.md' }]);
    assert.equal(plan.overwrite.some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan gives no file the waiting document of a renamed file deleted after a resume recorded it', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/B.md', 'child']]), resumedCreated: CREATED });
    assert.ok(plan.create.some((entry) => entry.path === 'eng/A.md'));
    assert.equal([...plan.overwrite, ...plan.trash].some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan gives no file the waiting document of a deleted file whose zone went too', () => {
    // `ops` mapped to ENG as well; it is gone, with its file. `eng/A.md` has the waiting document's title.
    const tree = mapTree({ ...ENG_ZONE, 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['ops/0/A.md', 'child']]), resumedCreated: CREATED });
    assert.equal([...plan.overwrite, ...plan.trash].some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan matches by title the document of a file that sat at the top of a zone gone since', () => {
    // Created for `ops/A.md`, at the top of its zone: in place, not waiting. `eng/A.md` takes it by its title.
    const tree = mapTree({ ...ENG_ZONE, 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('top', 'A')] }],
      resumedIds: new Map([['ops/A.md', 'top']]), resumedCreated: new Map([['top', { title: 'A', place: ENG }]]) });
    assert.deepEqual(plan.overwrite.map((entry) => [entry.path, entry.documentId]), [['eng/A.md', 'top']]);
  });

  it('a resumed plan keeps a waiting document in the project it was created in when the project folder moved', () => {
    // The project folder moved out from under `eng`; the file's old path now lies in the team. The document waits in
    // the project, where a new top-level file `B.md` with its title must not take it.
    const NOTES: Place = { kind: 'project', team: 'ENG', project: 'Notes' };
    const tree = mapTree({ ...ENG_ZONE, 'notes/README.md': '---\nlinear-team: ENG\nlinear-project: Notes\n---\n\n# Notes\n', 'notes/A.md': '# A\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [] }, { place: NOTES, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/notes/0/A.md', 'child']]), resumedCreated: new Map([['child', { title: `0${SEGMENT}A`, place: NOTES }]]) });
    assert.equal([...plan.overwrite, ...plan.trash].some((entry) => entry.documentId === 'child'), false);
  });

  it('a resumed plan gives a renamed file its waiting document over an unused id recorded for the new path', () => {
    // `B.md` had an id recorded and was deleted before its create; `A.md` was renamed onto it since.
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/B.md': '# Child\n', 'eng/0/README.md': '# Zero\n', 'eng/A.md': '# Root\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }],
      resumedIds: new Map([['eng/0/A.md', 'child'], ['eng/0/B.md', 'unused']]), resumedRenames: new Map([['eng/0/A.md', 'eng/0/B.md']]), resumedCreated: CREATED });
    assert.deepEqual(plan.adopted, [{ path: 'eng/0/B.md', documentId: 'child', from: 'eng/0/A.md' }]);
  });

  it('a resumed plan checks the links of an adopted file as those of a file with a document', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/0/A.md': '# Child\n', 'eng/0/README.md': '# Zero\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('child', 'A')] }], resumedIds: new Map([['eng/0/A.md', 'child']]) });
    const provenance = provenancePlan(plan);
    assert.deepEqual(provenance.overwrite, [{ path: 'eng/0/A.md', documentId: 'child' }]);
    assert.equal(provenance.create.some((entry) => entry.path === 'eng/0/A.md'), false);
  });

  it('a folder whose only file the dry run leaves out at the write plans no new page; one whose README it leaves out does', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/scans/big.md': '# Big\n', 'eng/guides/README.md': '# Guides\n', 'eng/guides/setup.md': '# Setup\n' });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [] }] });
    assert.deepEqual(plan.newPages?.map((page) => page.folder), ['eng/scans']);
    const predicted = leaveOutAtWrite(plan, [
      { path: 'eng/scans/big.md', rule: 'upload-too-large', files: ['eng/scans/scan.bin'] },
      { path: 'eng/guides/README.md', rule: 'upload-too-large', files: ['eng/guides/logo.bin'] },
    ]);
    assert.deepEqual(newFolderPages(tree.mapping, predicted).map((page) => page.folder), ['eng/guides']);
  });

  it('a folder whose left-out README matched a page that changed during the read plans a new page, and counts it', () => {
    const tree = mapTree({ ...ENG_ZONE, 'eng/guide/README.md': '# Guide\n', 'eng/guide/child.md': '# Child\n' });
    const guide = listed('guide', 'guide');
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [guide] }],
      changed: new Map([['guide', { ...guide, content: 'Edited.' }]]) });
    assert.equal(plan.leftOut.find((entry) => entry.path === 'eng/guide/README.md')?.documentId, 'guide');
    assert.deepEqual(plan.newPages?.map((page) => page.folder), ['eng/guide']);
    assert.equal(plannedAdditions(plan).length, plan.create.length + 1);
  });

  it('a page whose pages git does not have goes to the trash with them', () => {
    const tree = mapTree({ ...ENG_ZONE });
    const plan = planInitialSync({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents: [listed('old', 'old'), listed('kid', 'kid', { parentId: 'old' })] }] });
    assert.equal(plan.parents, undefined);
    assert.deepEqual(plan.trash.map((entry) => entry.documentId).sort(), ['kid', 'old']);
  });
});

describe('planLinearToGit: names an import keeps', () => {
  const reverse = (files: Record<string, string>, documents: LinearDocument[]) => {
    const tree = mapTree(files);
    return planLinearToGit({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }], treePaths: new Set(Object.keys(files)), read: new Map(documents.map((document) => [document.id, document])) });
  };

  it('a folder README stays its page\'s file: a child page titled README does not take it', () => {
    const files = { ...ENG_ZONE, 'eng/guides/README.md': '# Guides\n', 'eng/guides/setup.md': '# Setup\n' };
    const documents = [listed('guides', 'guides', { content: '# Guides\n' }), listed('setup', 'setup', { parentId: 'guides', content: '# Setup\n' }),
      listed('child', 'README', { parentId: 'guides', content: '# Child\n' })];
    const plan = reverse(files, documents);
    const at = (id: string) => [...plan.overwrite, ...plan.create].filter((entry) => entry.documentId === id).map((entry) => entry.path);
    assert.deepEqual(at('guides'), ['eng/guides/README.md']);
    assert.ok(!at('child').includes('eng/guides/README.md'), JSON.stringify(at('child')));
  });

  it('a suffixed git name outside a page\'s folder is no candidate: a parent that is a regular file in git plans', () => {
    const files = { ...ENG_ZONE, 'eng/catalog': 'not Markdown', 'eng/old~copy.md': '# Old\n' };
    const documents = [listed('catalog', 'catalog', { content: '# Catalog\n' }), listed('kid', 'kid', { parentId: 'catalog', content: '# Kid\n' })];
    assert.doesNotThrow(() => reverse(files, documents));
  });
});

describe('two pages titled guides', () => {
  const idSuffix = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);
  const folder = `eng/guides~${idSuffix('second')}`;
  const files: Record<string, string> = { ...ENG_ZONE, 'eng/guides/README.md': '# Guides\n\nOne.\n', 'eng/guides/Setup.md': '# Setup\n', [`${folder}/README.md`]: '# Guides\n\nTwo.\n', [`${folder}/Other.md`]: '# Other\n' };

  it('an import from Linear run again neither creates nor removes the suffixed folder', () => {
    const tree = mapTree(files);
    const documents = [listed('first', 'guides', { content: '# Guides\n\nOne.\n' }), listed('second', 'guides', { content: '# Guides\n\nTwo.\n' }),
      listed('setup', 'Setup', { parentId: 'first', content: '# Setup\n' }), listed('other', 'Other', { parentId: 'second', content: '# Other\n' })];
    const plan = planLinearToGit({ mapping: tree.mapping, texts: tree.texts, places: [{ place: ENG, documents }], treePaths: new Set(Object.keys(files)), read: new Map(documents.map((document) => [document.id, document])) });
    const created = plan.create.map((entry) => entry.path);
    assert.deepEqual(plan.remove.filter((path) => created.includes(path)), []);
  });

  it('a rebuild gives the suffixed folder\'s README its page, not folders.json', async () => {
    const { mapping } = mapTree(files);
    const documents = [listed('eng-readme', 'README'), listed('first', 'guides'), listed('second', 'guides'), listed('setup', 'Setup', { parentId: 'first' }), listed('other', 'Other', { parentId: 'second' })];
    const { ids, folders } = await rebuildIds({ git: undefined as never, record: 'unused' as never, linear: { listDocumentsInPlaces: async () => documents } as never, facts: LINEAR_FACTS,
      targets: { teams: new Map([['ENG', { id: 'team-eng' }]]), projects: new Map() } as never, allowedPlace: async () => true,
      documents: mapping.documents.map((document) => ({ ...document, text: files[document.path] as string })), files: new Set(Object.keys(files)), unmapped: [] });
    assert.deepEqual({ readme: ids.get(`${folder}/README.md`)?.id, folders: [...folders.keys()] }, { readme: 'second', folders: [] });
  });
});
