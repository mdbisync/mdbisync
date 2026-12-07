import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type Fixture, createFixture, IDENTITY } from '../state/test-helpers.ts';
import { fetchState, resolveStateConfig, commitIds, commitUploads, commitTree, pushAtomic, stateRef, readIds, listTree, PushedKey } from '../state/index.ts';
import { readFolders } from '../state/state.ts';
import { loadMapping } from '../mapping/index.ts';
import { LinearClient } from '../linear/index.ts';
import { type FakeDocument, fakeWorld, fakeFetch, LINEAR_API } from '../setup/test-helpers.ts';
import { resolveTargets } from '../setup/linear.ts';
import { capture } from './capture.ts';

const TREE = {
  'docs/README.md': '---\nlinear-team: ENG\nlinear-project: Field notes\n---\n\n# Notes\n',
  'docs/plan.md': 'Original.\n',
};

describe('capture of nested Linear documents', () => {
  let fixture: Fixture;
  const config = resolveStateConfig({});
  let world: ReturnType<typeof fakeWorld>;
  let context: Parameters<typeof capture>[0];
  let clock = 0;
  const later = () => `2026-02-01T00:00:${String(++clock).padStart(2, '0')}Z`;
  beforeEach(async () => {
    clock = 0;
    fixture = await createFixture();
    await fixture.seed(TREE);
    const git = await fixture.clone('capture-nesting');
    const fetched = await fetchState(git, config);
    const mapping = await loadMapping(git, fetched.tracked);
    world = fakeWorld();
    world.linear.documents.push({ id: 'plan', title: 'plan', content: 'Original.\n', projectId: 'project-api', createdAt: '2026-01-01T00:00:00Z' });
    const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
    const { targets } = await resolveTargets(linear, mapping.zones.values());
    assert.ok(targets);
    const initial = {
      linear: await commitTree(git, { parents: [fetched.tracked], base: fetched.tracked, changes: new Map(), message: 'Initial state', identity: IDENTITY }),
      ids: await commitIds(git, null, new Map([['docs/plan.md', { id: 'plan' }]]), IDENTITY),
      uploads: await commitUploads(git, null, new Map(), IDENTITY, new PushedKey('client-secret', 'owner/repo')),
    };
    assert.equal((await pushAtomic(git, config, Object.entries(initial).map(([store, next]) => ({ ref: stateRef(config, store as 'ids' | 'linear' | 'uploads'), expected: null, next })))).ok, true);
    context = { git, fetched: await fetchState(git, config), mapping, targets, linear, identity: IDENTITY, pushedKey: new PushedKey('client-secret', 'owner/repo') };
  });
  afterEach(() => fixture.cleanup());

  const run = async () => {
    const result = await capture(context, { config, state: context.fetched.state, identity: IDENTITY });
    assert.equal(result.ok, true, result.summary);
    context.fetched = await fetchState(context.git, config);
    return result;
  };
  const doc = (id: string) => world.linear.documents.find((document) => document.id === id)!;
  const add = (document: Omit<FakeDocument, 'projectId' | 'createdAt'>) => world.linear.documents.push({ projectId: 'project-api', createdAt: later(), ...document });
  const edit = (id: string, change: Partial<FakeDocument>) => Object.assign(doc(id), change, { updatedAt: later() });
  const files = async () => (await listTree(context.git, context.fetched.state.linear!)).filter((entry) => entry.type === 'blob').map((entry) => entry.path).sort();
  const text = async (path: string) => (await context.git.text(['show', `${context.fetched.state.linear}:${path}`]));
  const idsOf = async () => new Map([...await readIds(context.git, context.fetched.state.ids)].map(([path, entry]) => [entry.id, path]));
  const foldersOf = async () => new Map([...await readFolders(context.git, context.fetched.state.ids)].map(([folder, entry]) => [entry.id, folder]));

  it('turns a plain file that gets a page into its folder\'s README and puts the page in the folder', async () => {
    add({ id: 'setup', title: 'Setup', content: 'Steps.\n', parentDocumentId: 'plan' });
    await run();
    assert.deepEqual(await files(), ['docs/README.md', 'docs/plan/README.md', 'docs/plan/Setup.md']);
    assert.match(await text('docs/plan/README.md'), /Original\./);
    const ids = await idsOf();
    // The same document, moved: not a removal and a new file.
    assert.equal(ids.get('plan'), 'docs/plan/README.md');
    assert.equal(ids.get('setup'), 'docs/plan/Setup.md');
  });

  it('moves a page\'s file when it moves to another parent, and when an ancestor moves', async () => {
    add({ id: 'a', title: 'a', content: 'Folder a.\n' });
    add({ id: 'b', title: 'b', content: 'Folder b.\n' });
    add({ id: 'p', title: 'page', content: 'Page.\n', parentDocumentId: 'a' });
    await run();
    assert.equal((await idsOf()).get('p'), 'docs/a/page.md');

    edit('p', { parentDocumentId: 'b' });
    await run();
    let ids = await idsOf();
    assert.equal(ids.get('p'), 'docs/b/page.md');
    assert.equal(ids.get('b'), 'docs/b/README.md');
    // A folder page keeps its README after its last page leaves.
    assert.equal(ids.get('a'), 'docs/a/README.md');
    assert.ok(!(await files()).includes('docs/a/page.md'));

    // Only the moved parent's update time changes in Linear: its page moves with it all the same.
    edit('b', { parentDocumentId: 'a' });
    await run();
    ids = await idsOf();
    assert.equal(ids.get('b'), 'docs/a/b/README.md');
    assert.equal(ids.get('p'), 'docs/a/b/page.md');
    assert.equal(await text('docs/a/b/page.md'), 'Page.');
  });

  it('writes a generated parent\'s README only while its text is more than the heading', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    assert.deepEqual(await files(), ['docs/README.md', 'docs/guides/Install.md', 'docs/plan.md']);
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    assert.equal((await idsOf()).has('g'), false);

    edit('g', { content: '# guides\n\nHow we write guides.\n' });
    await run();
    assert.match(await text('docs/guides/README.md'), /How we write guides\./);
    assert.equal((await idsOf()).get('g'), 'docs/guides/README.md');
    assert.equal((await foldersOf()).has('g'), false);

    edit('g', { content: '# guides\n' });
    await run();
    assert.ok(!(await files()).includes('docs/guides/README.md'));
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    assert.equal((await idsOf()).has('g'), false);
    assert.ok((await files()).includes('docs/guides/Install.md'));
  });

  it('gives a document titled like another parent\'s folder its own name, never that folder\'s text', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'c', title: 'Setup', content: 'Set it up.\n', parentDocumentId: 'g' });
    add({ id: 'leaf', title: 'guides', content: 'A page of its own.\n' });
    await run();
    const path = (await idsOf()).get('leaf') as string;
    assert.ok(path !== 'docs/guides.md' && path !== 'docs/guides/README.md' && path.startsWith('docs/guides~'), path);
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    assert.equal((await idsOf()).get('c'), 'docs/guides/Setup.md');
  });

  it('keeps a parent\'s README while the hooks have not passed its folder name', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n\nMore.\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    edit('g', { content: '# guides\n' });
    // The hooks refuse the folder's name, read as a title.
    const security = { configured: true, check: async (files: ReadonlyMap<string, unknown>) => [...files.values()].some((text) => text === 'guides\n') ? [{ hook: 'names', line: 0 }] : [] };
    const result = await capture(context, { config, state: context.fetched.state, identity: IDENTITY, security });
    assert.equal(result.ok, true, result.summary);
    context.fetched = await fetchState(context.git, config);
    assert.equal((await idsOf()).get('g'), 'docs/guides/README.md');
    assert.ok((await files()).includes('docs/guides/README.md'));
    assert.equal((await foldersOf()).has('g'), false);
    assert.deepEqual(result.blocked.map(({id}) => id), ['g']);
  });

  it('holds the cursor for a parent whose folder name the hooks have not seen', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n\nMore.\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    edit('g', { content: '# guides\n' });
    edit('c', { content: 'Install it now.\n' });
    const security = { configured: true, check: async (files: ReadonlyMap<string, unknown>) => [...files.values()].some((text) => text === 'guides\n') ? null : [] };
    const result = await capture(context, { config, state: context.fetched.state, identity: IDENTITY, security });
    assert.equal(result.ok, true, result.summary);
    context.fetched = await fetchState(context.git, config);
    assert.ok(result.leftOut.some(({id, rule}) => id === 'g' && rule === 'security-unchecked'));
    assert.equal((await idsOf()).get('g'), 'docs/guides/README.md');
    // The next run, with the hooks answering, takes the folder in.
    await run();
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    assert.ok(!(await files()).includes('docs/guides/README.md'));
  });

  it('keeps a held parent\'s folder from another parent that takes its title', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    // `g` gets a name the hooks refuse; a new text-less parent takes the old name.
    edit('g', { title: 'secret', content: '# secret\n' });
    add({ id: 'h', title: 'guides', content: '# guides\n' });
    add({ id: 'd', title: 'Deploy', content: 'Deploy it.\n', parentDocumentId: 'h' });
    const security = { configured: true, check: async (files: ReadonlyMap<string, unknown>) => [...files.values()].some((text) => String(text).includes('secret')) ? [{ hook: 'names', line: 0 }] : [] };
    const result = await capture(context, { config, state: context.fetched.state, identity: IDENTITY, security });
    assert.equal(result.ok, true, result.summary);
    context.fetched = await fetchState(context.git, config);
    const folders = await foldersOf();
    assert.equal(folders.get('g'), 'docs/guides');
    assert.equal(folders.has('h'), false);
    assert.ok(result.leftOut.some(({id}) => id === 'h'));
  });

  it('splits a fifth-level title at ` › ` into folders, and keeps a `/` in a title as a character', async () => {
    add({ id: 'l1', title: 'l1', content: '# l1\n' });
    add({ id: 'l2', title: 'l2', content: '# l2\n', parentDocumentId: 'l1' });
    add({ id: 'l3', title: 'l3', content: '# l3\n', parentDocumentId: 'l2' });
    add({ id: 'l4', title: 'l4', content: '# l4\n', parentDocumentId: 'l3' });
    add({ id: 'l5', title: 'e \u203a f/x \u203a g', content: 'Deep.\n', parentDocumentId: 'l4' });
    add({ id: 'l5-own', title: 'a \\\u203a b', content: 'One name.\n', parentDocumentId: 'l4' });
    add({ id: 'old', title: 'notes/2025/review', content: 'A slash title.\n' });
    add({ id: 'root', title: '/rooted', content: 'Rooted.\n' });
    add({ id: 'double', title: 'a//b', content: 'Double.\n' });
    add({ id: 'end', title: 'a/', content: 'End.\n' });
    await run();
    const ids = await idsOf();
    assert.equal(ids.get('l5'), 'docs/l1/l2/l3/l4/e/f%2Fx/g.md');
    // An escaped separator is part of the name.
    assert.equal(ids.get('l5-own'), 'docs/l1/l2/l3/l4/a \u203a b.md');
    assert.equal(ids.get('old'), 'docs/notes%2F2025%2Freview.md');
    assert.equal(ids.get('root'), 'docs/%2Frooted.md');
    assert.equal(ids.get('double'), 'docs/a%2F%2Fb.md');
    assert.equal(ids.get('end'), 'docs/a%2F.md');
    assert.ok(!(await files()).some((path) => path.includes('%00')));
    // Captured again with nothing changed, every file stays where it is.
    await run();
    assert.deepEqual(await idsOf(), ids);
  });

  it('nests a page under a page whose title holds `/` in one folder of that title', async () => {
    add({ id: 'p', title: 'briefs/equipment', content: 'Equipment.\n' });
    add({ id: 'c', title: 'Checklist', content: 'Check it.\n' });
    await run();
    assert.equal((await idsOf()).get('p'), 'docs/briefs%2Fequipment.md');
    assert.equal((await idsOf()).get('c'), 'docs/Checklist.md');
    edit('c', { parentDocumentId: 'p' });
    await run();
    const ids = await idsOf();
    assert.equal(ids.get('p'), 'docs/briefs%2Fequipment/README.md');
    assert.equal(ids.get('c'), 'docs/briefs%2Fequipment/Checklist.md');
    assert.ok(!(await files()).some((path) => path.startsWith('docs/briefs/')));
  });

  it('keeps git\'s text, to the last byte, for a page that only moved under a parent', async () => {
    add({ id: 'a', title: 'a', content: 'Folder a.\n' });
    await run();
    // `docs/plan.md` was written in git; Linear spells the same text without its final newline.
    Object.assign(doc('plan'), { content: 'Original.' });
    edit('plan', { parentDocumentId: 'a' });
    await run();
    assert.equal((await idsOf()).get('plan'), 'docs/a/plan.md');
    // The bytes as git holds them: `text` drops a final newline.
    const bytes = (await context.git.run(['show', `${context.fetched.state.linear}:docs/a/plan.md`])).stdout.toString('utf8');
    assert.equal(bytes, 'Original.\n');
  });

  it('puts a Linear edit of a folder page on the README git holds without a document, never in a second file', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    // The write left git's README out: the record holds it, with no document.
    const state = context.fetched.state;
    const linear = await commitTree(context.git, { parents: [state.linear!], base: state.linear!, changes: new Map([['docs/guides/README.md', 'From git.\n']]), message: 'Left out', identity: IDENTITY });
    assert.equal((await pushAtomic(context.git, config, [{ ref: stateRef(config, 'linear'), expected: state.linear, next: linear }])).ok, true);
    context.fetched = await fetchState(context.git, config);
    edit('g', { content: '# guides\n\nFrom Linear.\n' });
    await run();
    const ids = await idsOf();
    assert.equal(ids.get('g'), 'docs/guides/README.md');
    assert.equal((await foldersOf()).has('g'), false);
    assert.match(await text('docs/guides/README.md'), /From Linear\./);
    // Linear never had git's text: the merge meets the two as added on both sides.
    assert.equal((await readIds(context.git, context.fetched.state.ids)).get('docs/guides/README.md')?.overLeftOut, true);
    // The mark stays with later Linear edits: only the writer drops it, once the merge settled the file.
    edit('g', { content: '# guides\n\nFrom Linear, again.\n' });
    await run();
    assert.equal((await readIds(context.git, context.fetched.state.ids)).get('docs/guides/README.md')?.overLeftOut, true);
    assert.deepEqual((await files()).filter((path) => path.startsWith('docs/guides')), ['docs/guides/Install.md', 'docs/guides/README.md']);
  });

  it('keeps a parent\'s README name free for its text when a page is titled README', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'r', title: 'README', content: 'A page.\n', parentDocumentId: 'g' });
    await run();
    assert.notEqual((await idsOf()).get('r'), 'docs/guides/README.md');
    edit('g', { content: '# guides\n\nMore.\n' });
    await run();
    assert.equal((await idsOf()).get('g'), 'docs/guides/README.md');
  });

  it('holds a text-less parent Linear no longer has over a blank answer, then drops it so the cursor moves on', async () => {
    add({ id: 'g', title: 'guides', content: '# guides\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    // Linear answers nothing at all: the parent is held, as a file's removal is.
    const all = world.linear.documents.splice(0);
    await run();
    assert.equal((await foldersOf()).get('g'), 'docs/guides');
    assert.match(await context.git.text(['log', '-1', '--format=%B', context.fetched.state.ids!]), /^Removal-held: g$/m);
    // The place answers again without the parent: it leaves, nothing stays held, and the cursor can advance.
    world.linear.documents.push(...all.filter(({id}) => id === 'plan'));
    edit('plan', { content: 'Later.\n' });
    await run();
    assert.equal((await foldersOf()).has('g'), false);
    assert.doesNotMatch(await context.git.text(['log', '-1', '--format=%B', context.fetched.state.ids!]), /Removal-held/);
    await run();
    assert.doesNotMatch(await context.git.text(['log', '-1', '--format=%B', context.fetched.state.ids!]), /Removal-held/);
  });

  it('gives a parent whose folder name a file takes a suffixed folder, never its pages at the zone root', async () => {
    // Git holds a file (not a document) named like the parent's folder.
    const state = context.fetched.state;
    const linear = await commitTree(context.git, { parents: [state.linear!], base: state.linear!, changes: new Map([['docs/guide', 'Not a document.\n']]), message: 'A file', identity: IDENTITY });
    assert.equal((await pushAtomic(context.git, config, [{ ref: stateRef(config, 'linear'), expected: state.linear, next: linear }])).ok, true);
    context.fetched = await fetchState(context.git, config);
    add({ id: 'g', title: 'guide', content: 'The guide.\n' });
    add({ id: 'c', title: 'child', content: 'A child.\n', parentDocumentId: 'g' });
    await run();
    const ids = await idsOf();
    const folder = posix.dirname(ids.get('c')!);
    assert.match(folder, /^docs\/guide~[0-9a-f]{12}$/);
    assert.equal(ids.get('g'), `${folder}/README.md`);
    assert.ok((await files()).includes('docs/guide'));
  });

  it('moves a parent\'s folder when its new title is the literal encoding of its old one', async () => {
    add({ id: 'p', title: 'ops/runbook', content: '# ops/runbook\n' });
    add({ id: 'c', title: 'Steps', content: 'Do it.\n', parentDocumentId: 'p' });
    await run();
    assert.equal((await foldersOf()).get('p'), 'docs/ops%2Frunbook');
    assert.equal((await idsOf()).get('c'), 'docs/ops%2Frunbook/Steps.md');
    edit('p', { title: 'ops%2Frunbook', content: '# ops%2Frunbook\n' });
    await run();
    // The old folder reads as `ops/runbook`: the renamed parent's folder spells its new title.
    assert.equal((await foldersOf()).get('p'), 'docs/ops%252Frunbook');
    assert.equal((await idsOf()).get('c'), 'docs/ops%252Frunbook/Steps.md');
  });

  it('keeps a fifth-level tail document\'s path when its title is cleared', async () => {
    add({ id: 'l1', title: 'a', content: '# a\n' });
    add({ id: 'l2', title: 'b', content: '# b\n', parentDocumentId: 'l1' });
    add({ id: 'l3', title: 'c', content: '# c\n', parentDocumentId: 'l2' });
    add({ id: 'l4', title: 'd', content: '# d\n', parentDocumentId: 'l3' });
    add({ id: 't', title: 'e › f', content: 'Deep.\n', parentDocumentId: 'l4' });
    await run();
    assert.equal((await idsOf()).get('t'), 'docs/a/b/c/d/e/f.md');
    edit('t', { title: '' });
    await run();
    assert.equal((await idsOf()).get('t'), 'docs/a/b/c/d/e/f.md');
  });

  it('removes a trashed parent\'s subtree', async () => {
    add({ id: 'g', title: 'guides', content: 'Guides.\n' });
    add({ id: 'c', title: 'Install', content: 'Install it.\n', parentDocumentId: 'g' });
    await run();
    edit('g', { trashed: true, archivedAt: later() });
    doc('c').archivedAt = doc('g').archivedAt!;
    const result = await run();
    assert.deepEqual(result.removed.sort(), ['docs/guides/Install.md', 'docs/guides/README.md']);
    assert.deepEqual(await files(), ['docs/README.md', 'docs/plan.md']);
  });
});

it('captures edits below a leading-dash root folder at the encoded path', async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.cleanup());
  await fixture.seed({
    'README.md': '---\nlinear-team: ENG\n---\n\n# Engineering\n',
    '-notes/agenda.md': 'Original.\n',
  });
  const git = await fixture.clone('capture-root-folder');
  const config = resolveStateConfig({});
  const fetched = await fetchState(git, config);
  const mapping = await loadMapping(git, fetched.tracked);
  const world = fakeWorld();
  world.linear.documents.push(
    { id: 'notes', title: '-notes', teamId: 'team-eng', content: '# -notes\n', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'agenda', title: 'agenda', teamId: 'team-eng', parentDocumentId: 'notes', content: 'Revised.\n', createdAt: '2026-01-01T00:00:00Z' },
  );
  const linear = new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) });
  const { targets } = await resolveTargets(linear, mapping.zones.values());
  assert.ok(targets);
  const pushedKey = new PushedKey('client-secret', 'owner/repo');
  const state = {
    linear: fetched.tracked,
    ids: await commitIds(git, null, new Map([['-notes/agenda.md', { id: 'agenda' }]]), IDENTITY, { folders: new Map([['-notes', { id: 'notes' }]]) }),
    uploads: await commitUploads(git, null, new Map(), IDENTITY, pushedKey),
  };
  assert.equal((await pushAtomic(git, config, Object.entries(state).map(([store, next]) => ({ ref: stateRef(config, store as 'ids' | 'linear' | 'uploads'), expected: null, next })))).ok, true);
  const context = { git, fetched: await fetchState(git, config), mapping, targets, linear, identity: IDENTITY, pushedKey };
  const checked: string[] = [];
  const result = await capture(context, {
    config, state: context.fetched.state, identity: IDENTITY,
    security: { configured: true, async check(files) { checked.push(...files.keys()); return []; } },
  });
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(result.blocked, []);
  assert.ok(checked.includes('%2Dnotes/agenda.md'));
  assert.ok(checked.every((path) => !path.startsWith('-')));
  assert.equal(await git.text(['show', `${result.state.linear}:%2Dnotes/agenda.md`]), 'Revised.');
  assert.equal((await readIds(git, result.state.ids)).get('%2Dnotes/agenda.md')?.id, 'agenda');
  assert.equal((await readFolders(git, result.state.ids)).get('%2Dnotes')?.id, 'notes');
  assert.ok(!(await listTree(git, result.state.linear!)).some(({ path }) => path.startsWith('-notes/')));
});
