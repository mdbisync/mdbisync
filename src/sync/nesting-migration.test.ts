import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nestZone } from '../mapping/nesting.ts';
import { type ListedDocument, type MigrationStep, type ZoneMigrationInput, MIGRATION_STEPS_PER_RUN, migrationCounts, migrationSummaryLine, planZoneMigration } from './nesting-migration.ts';

/** The files of a zone, each with its document id. */
const FILES = [
  'README.md',
  'notes.md',
  'guides/README.md',
  'guides/install.md',
  'guides/setup/run.md',
  'x.md',
  'x/y.md',
  'q.md',
  'q/README.md',
  'q/z.md',
  'a/b/c/d/e/f/g.md',
];

const idOf = (path: string) => `id:${path}`;

/** A zone whose documents are all at the top level of its place, each titled with its path below the zone. */
function flatWorld(files: readonly string[] = FILES): ZoneMigrationInput {
  const ids = new Map(files.map((path) => [path, idOf(path)]));
  const listed = new Map<string, ListedDocument>(files.map((path) => [idOf(path), { id: idOf(path), title: path.slice(0, -'.md'.length), parentId: null, removed: false, asRecorded: true }]));
  return { nesting: nestZone(files), zoneFolder: 'docs', ids, folders: new Map(), listed };
}

function counter(): () => string {
  let next = 0;
  return () => `new:${++next}`;
}

/** Linear after the steps ran: what the next run's capture lists. */
function apply(world: ZoneMigrationInput, steps: readonly MigrationStep[], reserve: ReadonlyMap<string, string>, failed: ReadonlySet<string> = new Set()): ZoneMigrationInput {
  const listed = new Map(world.listed);
  const done = new Set<string>();
  for (const step of steps) {
    if (failed.has(step.id) || step.after.some((id) => !done.has(id))) continue;
    if (step.kind === 'create') listed.set(step.id, { id: step.id, title: step.title, parentId: step.parentId, removed: false, asRecorded: true });
    else listed.set(step.id, { ...listed.get(step.id)!, parentId: step.parentId, title: step.title });
    done.add(step.id);
  }
  return { ...world, folders: new Map([...world.folders, ...reserve]), listed };
}

/** Each document's place as `parent title › title`, by path or folder. */
function tree(world: ZoneMigrationInput): Map<string, string> {
  const titles = new Map([...world.listed.values()].map((document) => [document.id, document]));
  const result = new Map<string, string>();
  for (const document of world.listed.values()) {
    const chain = [document.title];
    for (let parent = document.parentId; parent !== null; parent = titles.get(parent)!.parentId) chain.unshift(titles.get(parent)!.title);
    result.set(document.id, chain.join(' › '));
  }
  return result;
}

function migrate(world: ZoneMigrationInput, limit = MIGRATION_STEPS_PER_RUN, newId = counter()) {
  let current = world;
  const runs = [];
  for (let run = 0; run < 50; run += 1) {
    const plan = planZoneMigration(current, limit, newId);
    if (plan.steps.length === 0) return { world: current, runs, last: plan };
    runs.push(plan);
    current = apply(current, plan.steps, plan.reserve);
  }
  throw new Error('the migration did not settle');
}

describe('planZoneMigration', () => {
  it('uses the literal leading %2D as the title of a folder below the repository root', () => {
    const readme = '%2Dnotes/README.md';
    const child = '%2Dnotes/agenda.md';
    const world = flatWorld([readme, child]);
    const listed = new Map(world.listed);
    listed.set(idOf(readme), { ...listed.get(idOf(readme))!, title: '-notes' });
    listed.set(idOf(child), { ...listed.get(idOf(child))!, title: 'agenda', parentId: idOf(readme) });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps.map(({ id, title }) => [id, title]), [[idOf(readme), '%2Dnotes']]);
  });

  it('nests a flat zone under its folders, keeping every id', () => {
    const { world, runs, last } = migrate(flatWorld());
    assert.equal(runs.length, 1);
    assert.equal(last.remaining, 0);
    assert.deepEqual(last.blocked, []);
    const placed = tree(world);
    // Every document is still there under its own id.
    for (const path of FILES) assert.ok(placed.has(idOf(path)), path);
    assert.equal(placed.get(idOf('README.md')), 'README');
    assert.equal(placed.get(idOf('notes.md')), 'notes');
    assert.equal(placed.get(idOf('guides/README.md')), 'guides');
    assert.equal(placed.get(idOf('guides/install.md')), 'guides › install');
    assert.equal(placed.get(idOf('guides/setup/run.md')), 'guides › setup › run');
    assert.equal(placed.get(idOf('x.md')), 'x');
    assert.equal(placed.get(idOf('x/y.md')), 'x › y');
    assert.equal(placed.get(idOf('q/README.md')), 'q');
    assert.equal(placed.get(idOf('q/z.md')), 'q › z');
    assert.equal(placed.get(idOf('a/b/c/d/e/f/g.md')), 'a › b › c › d › e › f › g');
  });

  it('creates one parent for each folder without a text, and nothing else', () => {
    const { runs } = migrate(flatWorld());
    const creates = runs.flatMap((plan) => plan.steps).filter((step) => step.kind === 'create');
    assert.deepEqual(creates.map((step) => step.kind === 'create' && [step.folder, step.title, step.text]), [
      ['a', 'a', '# a\n'],
      ['a/b', 'b', '# b\n'],
      ['guides/setup', 'setup', '# setup\n'],
      ['a/b/c', 'c', '# c\n'],
      ['a/b/c/d', 'd', '# d\n'],
    ]);
    assert.deepEqual([...runs[0]!.reserve.keys()].sort(), ['a', 'a/b', 'a/b/c', 'a/b/c/d', 'guides/setup']);
  });

  it('leaves a shadowed sibling text and a document already in place alone', () => {
    const { runs } = migrate(flatWorld());
    const moved = new Set(runs.flatMap((plan) => plan.steps).map((step) => step.id));
    assert.ok(!moved.has(idOf('q.md')));
    assert.ok(!moved.has(idOf('README.md')));
    assert.ok(!moved.has(idOf('notes.md')));
    assert.ok(!moved.has(idOf('x.md')));
  });

  it('sends each document its parent and title in one step, after its parent', () => {
    const plan = planZoneMigration(flatWorld(), MIGRATION_STEPS_PER_RUN, counter());
    const position = new Map(plan.steps.map((step, index) => [step.id, index]));
    for (const [index, step] of plan.steps.entries()) {
      for (const parent of step.after) assert.ok(position.get(parent)! < index, `${step.id} after ${parent}`);
      if (step.parentId !== null && position.has(step.parentId)) assert.deepEqual(step.after, [step.parentId]);
    }
    const install = plan.steps.find((step) => step.id === idOf('guides/install.md'));
    assert.deepEqual(install && { parentId: install.parentId, title: install.title }, { parentId: idOf('guides/README.md'), title: 'install' });
  });

  it('finds nothing to do once the zone is nested', () => {
    const { world } = migrate(flatWorld());
    const plan = planZoneMigration(world, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.remaining, 0);
  });

  it('spreads over runs at the limit and ends in the same tree', () => {
    const whole = migrate(flatWorld());
    const spread = migrate(flatWorld(), 3);
    assert.ok(spread.runs.length > 2);
    for (const plan of spread.runs) assert.ok(plan.steps.length <= 3);
    assert.equal(spread.runs[0]!.remaining > 0, true);
    assert.deepEqual([...tree(spread.world).values()].sort(), [...tree(whole.world).values()].sort());
    assert.equal(spread.world.listed.size, whole.world.listed.size);
  });

  it('adopts a parent reserved by a run that stopped instead of creating a second one', () => {
    const world = flatWorld(['guides/setup/run.md']);
    const first = planZoneMigration(world, MIGRATION_STEPS_PER_RUN, counter());
    // The run recorded the ids and stopped before any step.
    const stopped = { ...world, folders: new Map(first.reserve) };
    const again = planZoneMigration(stopped, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(again.steps.filter((step) => step.kind === 'create').map((step) => step.kind === 'create' && [step.folder, step.id, step.reserved]),
      [['guides', first.reserve.get('guides'), true], ['guides/setup', first.reserve.get('guides/setup'), true]]);
    assert.equal(again.reserve.size, 0);
    // The run created the first parent and stopped: the next one moves it into place, creating none of it again.
    const halfway = apply(stopped, first.steps.slice(0, 1), new Map());
    const third = planZoneMigration(halfway, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(third.steps.map((step) => [step.kind, step.id]), [['create', first.reserve.get('guides/setup')], ['move', idOf('guides/setup/run.md')]]);
  });

  it('keeps a README parent whose pages have not moved yet', () => {
    const world = flatWorld(['guides/README.md', 'guides/install.md']);
    const plan = planZoneMigration(world, 1, counter());
    assert.deepEqual(plan.steps.map((step) => [step.id, step.title, step.parentId]), [[idOf('guides/README.md'), 'guides', null]]);
    const next = planZoneMigration(apply(world, plan.steps, plan.reserve), MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(next.steps.map((step) => [step.id, step.title, step.parentId, step.after]), [[idOf('guides/install.md'), 'install', idOf('guides/README.md'), []]]);
  });

  it('waits for a document edited in Linear since the capture, while its pages move under it by id', () => {
    const world = flatWorld(['guides/README.md', 'guides/install.md', 'notes/a.md']);
    const listed = new Map(world.listed);
    listed.set(idOf('guides/README.md'), { ...listed.get(idOf('guides/README.md'))!, asRecorded: false });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.ok(!plan.steps.some((step) => step.id === idOf('guides/README.md')));
    assert.deepEqual(plan.steps.filter((step) => step.id === idOf('guides/install.md')).map((step) => [step.parentId, step.after]), [[idOf('guides/README.md'), []]]);
    assert.ok(plan.steps.some((step) => step.id === idOf('notes/a.md')));
    assert.equal(plan.remaining, 1);
    // The folder is named as deferred: the writer keeps its files' moves and its record until the page is corrected.
    assert.deepEqual(plan.deferred, ['guides']);
  });

  it('counts only what differs below a folder whose own correction waits', () => {
    const { world } = migrate(flatWorld(['guides/README.md', 'guides/install.md', 'guides/run.md']));
    const listed = new Map(world.listed);
    listed.set(idOf('guides/README.md'), { ...listed.get(idOf('guides/README.md'))!, title: 'guides/README', asRecorded: false });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.remaining, 1);
    assert.deepEqual(plan.deferred, ['guides']);
  });

  it('leaves a file whose create a stopped run reserved to the ordinary writer', () => {
    const world = flatWorld(['guides/install.md']);
    const ids = new Map([...world.ids, ['guides/new.md', 'reserved:1']]);
    const plan = planZoneMigration({ ...world, ids, nesting: nestZone(['guides/install.md', 'guides/new.md']), reservedIds: new Set(['reserved:1']) }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.blocked, []);
    assert.ok(!plan.steps.some((step) => step.id === 'reserved:1'));
  });

  it('gives a new folder text the parent the folder has, not a second one', () => {
    const { world } = migrate(flatWorld(['guides/install.md']));
    const parent = world.folders.get('guides')!;
    const ids = new Map([...world.ids, ['guides/README.md', 'reserved:2']]);
    const plan = planZoneMigration({ ...world, ids, nesting: nestZone(['guides/install.md', 'guides/README.md']), reservedIds: new Set(['reserved:2']) }, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(plan.steps, []);
    assert.deepEqual([...plan.reserveTexts], [['guides/README.md', parent]]);
  });

  it('reserves a folder text under the parent id a stopped run reserved for its folder', () => {
    const world = flatWorld(['guides/install.md']);
    const plan = planZoneMigration({ ...world, folders: new Map([['guides', 'reserved:3']]), nesting: nestZone(['guides/install.md', 'guides/README.md']) }, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(plan.steps[0] && plan.steps[0].kind === 'create' && [plan.steps[0].id, plan.steps[0].textPath, plan.steps[0].reserved], ['reserved:3', 'guides/README.md', true]);
    assert.deepEqual([...plan.reserveTexts], [['guides/README.md', 'reserved:3']]);
  });

  it('keeps the Unicode form of a file name\'s title', () => {
    const world = flatWorld(['guides/Café.md']);
    const plan = planZoneMigration(world, MIGRATION_STEPS_PER_RUN, counter());
    assert.equal(plan.steps.find((step) => step.id === idOf('guides/Café.md'))?.title, 'Café');
  });

  it('never moves anything under a removed parent, and reports it', () => {
    const world = flatWorld(['guides/README.md', 'guides/install.md', 'guides/setup/run.md']);
    const listed = new Map(world.listed);
    listed.set(idOf('guides/README.md'), { ...listed.get(idOf('guides/README.md'))!, removed: true });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps, []);
    assert.deepEqual(plan.blocked.sort(), ['guides', 'guides/install.md', 'guides/setup', 'guides/setup/run.md']);
  });

  it('leaves new files to the ordinary writer, after creating their folders', () => {
    const world = flatWorld(['guides/install.md']);
    const plan = planZoneMigration({ ...world, nesting: nestZone(['guides/install.md', 'guides/new.md', 'fresh/README.md', 'fresh/page.md']) }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps.map((step) => step.kind === 'create' ? [step.folder, step.textPath] : [step.id]), [['fresh', 'fresh/README.md'], ['guides', undefined], [idOf('guides/install.md')]]);
    // A folder with a new text has its id reserved under the text, one without under the folder.
    assert.deepEqual([...plan.reserveTexts], [['fresh/README.md', 'new:1']]);
    assert.deepEqual([...plan.reserve], [['guides', 'new:2']]);
  });

  it('creates a folder text reserved by a stopped run under its reserved id', () => {
    const world = flatWorld(['fresh/page.md']);
    const ids = new Map([...world.ids, ['fresh/README.md', 'reserved:1']]);
    const plan = planZoneMigration({ ...world, ids, nesting: nestZone(['fresh/README.md', 'fresh/page.md']), reservedIds: new Set(['reserved:1']) }, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(plan.steps.map((step) => [step.kind, step.id]), [['create', 'reserved:1'], ['move', idOf('fresh/page.md')]]);
    assert.equal(plan.reserveTexts.size, 0);
  });

  it('keeps the parent a folder has when it gains a text', () => {
    const { world } = migrate(flatWorld(['guides/install.md']));
    const parent = world.folders.get('guides')!;
    const plan = planZoneMigration({ ...world, nesting: nestZone(['guides/install.md', 'guides/README.md']) }, MIGRATION_STEPS_PER_RUN, () => assert.fail('no new id'));
    assert.deepEqual(plan.steps, []);
    assert.equal(world.listed.get(idOf('guides/install.md'))!.parentId, parent);
  });

  it('keeps a title its file name encodes differently, and still re-parents it', () => {
    const world = flatWorld(['guides/q%3F why.md', 'guides/raw?.md']);
    const listed = new Map(world.listed);
    listed.set(idOf('guides/q%3F why.md'), { ...listed.get(idOf('guides/q%3F why.md'))!, title: 'q? why' });
    // A spelling git authored that names the title as it is.
    listed.set(idOf('guides/raw?.md'), { ...listed.get(idOf('guides/raw?.md'))!, title: 'raw?' });
    const nested = migrate({ ...world, listed });
    assert.equal(tree(nested.world).get(idOf('guides/q%3F why.md')), 'guides › q? why');
    assert.equal(tree(nested.world).get(idOf('guides/raw?.md')), 'guides › raw?');
    // A title with a `/` is one name, never a path: it names neither file, which gives the title.
    const other = new Map(world.listed);
    other.set(idOf('guides/q%3A why%3F.md'), { id: idOf('guides/q%3A why%3F.md'), title: 'guides/q: why?', parentId: null, removed: false, asRecorded: true });
    const slashed = flatWorld(['guides/q%3A why%3F.md']);
    const plan = planZoneMigration({ ...slashed, listed: other }, MIGRATION_STEPS_PER_RUN, counter());
    assert.equal(plan.steps.find((step) => step.id === idOf('guides/q%3A why%3F.md'))?.title, 'q: why?');
    const once = migrate(flatWorld(['guides/q%3A why%3F.md']));
    const kept = new Map(once.world.listed);
    kept.set(idOf('guides/q%3A why%3F.md'), { ...kept.get(idOf('guides/q%3A why%3F.md'))!, title: 'q: why?' });
    assert.deepEqual(planZoneMigration({ ...once.world, listed: kept }, MIGRATION_STEPS_PER_RUN, counter()).steps, []);
  });

  it('retitles a renamed file, in a later run too when the limit held it back', () => {
    const { world } = migrate(flatWorld(['guides/install.md']));
    const ids = new Map([['guides/setup.md', idOf('guides/install.md')]]);
    const renamed = { ...world, ids, nesting: nestZone(['guides/setup.md']) };
    const held = planZoneMigration(renamed, 0, counter());
    assert.deepEqual(held.steps, []);
    assert.equal(held.remaining, 1);
    const plan = planZoneMigration(renamed, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps.map((step) => [step.id, step.title]), [[idOf('guides/install.md'), 'setup']]);
  });

  it('gives a title that does not name the file the file\'s title', () => {
    const world = flatWorld(['guides/install.md']);
    const listed = new Map(world.listed);
    listed.set(idOf('guides/install.md'), { ...listed.get(idOf('guides/install.md'))!, title: 'guides/Quick start' });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.equal(plan.steps.find((step) => step.id === idOf('guides/install.md'))?.title, 'install');
  });

  it('makes a page wait for an ancestor that moves, through a folder already in place', () => {
    const { world } = migrate(flatWorld(['a/README.md', 'a/b/c.md']));
    const listed = new Map(world.listed);
    // The folder `a` was moved away in Linear and back in git; `a/b` still sits under it, and `c` is new there.
    listed.set(idOf('a/README.md'), { ...listed.get(idOf('a/README.md'))!, parentId: 'elsewhere' });
    listed.set(idOf('a/b/c.md'), { ...listed.get(idOf('a/b/c.md'))!, parentId: null, title: 'a/b/c' });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps.map((step) => [step.id, step.after]), [[idOf('a/README.md'), []], [idOf('a/b/c.md'), [idOf('a/README.md')]]]);
  });

  it('keeps a folder page whose title holds a `/`, named as one folder', () => {
    const world = flatWorld(['x%2Fy/page.md']);
    const listed = new Map(world.listed);
    listed.set('parent', { id: 'parent', title: 'x/y', parentId: null, removed: false, asRecorded: true });
    listed.set(idOf('x%2Fy/page.md'), { ...listed.get(idOf('x%2Fy/page.md'))!, parentId: 'parent', title: 'page' });
    const plan = planZoneMigration({ ...world, listed, folders: new Map([['x%2Fy', 'parent']]) }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps, []);
    // A folder page whose title no longer names its folder takes the title that folder name is written for.
    listed.set('parent', { ...listed.get('parent')!, title: 'other' });
    const renamed = planZoneMigration({ ...world, listed, folders: new Map([['x%2Fy', 'parent']]) }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(renamed.steps.map((step) => [step.id, step.title]), [['parent', 'x/y']]);
  });

  it('keeps a folder page whose folder name ends in `.md`', () => {
    const world = flatWorld(['notes.md/page.md']);
    const listed = new Map(world.listed);
    listed.set('parent', { id: 'parent', title: 'notes.md', parentId: null, removed: false, asRecorded: true });
    listed.set(idOf('notes.md/page.md'), { ...listed.get(idOf('notes.md/page.md'))!, parentId: 'parent', title: 'page' });
    const plan = planZoneMigration({ ...world, listed, folders: new Map([['notes.md', 'parent']]) }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps, []);
  });

  it('keeps a title cleared in Linear while its file stays, also when the document moves', () => {
    const world = flatWorld(['plan.md', 'guides/plan.md', '%00.md']);
    const listed = new Map(world.listed);
    for (const path of ['plan.md', 'guides/plan.md', '%00.md']) listed.set(idOf(path), { ...listed.get(idOf(path))!, title: '' });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.ok(!plan.steps.some((step) => step.id === idOf('plan.md')));
    assert.deepEqual(plan.steps.filter((step) => step.id === idOf('guides/plan.md')).map((step) => [step.parentId === null, step.title]), [[false, '']]);
    // The encoded empty name earlier versions gave an untitled document is not kept: capture names it again.
    assert.deepEqual(plan.steps.filter((step) => step.id === idOf('%00.md')).map((step) => step.title), ['%00']);
  });

  it('puts back a page moved to the top level and retitled while git kept its file', () => {
    const { world } = migrate(flatWorld(['guides/install.md']));
    const listed = new Map(world.listed);
    listed.set(idOf('guides/install.md'), { ...listed.get(idOf('guides/install.md'))!, parentId: null, title: 'guides/install' });
    const plan = planZoneMigration({ ...world, listed }, MIGRATION_STEPS_PER_RUN, counter());
    assert.deepEqual(plan.steps.map((step) => [step.kind, step.id, step.title]), [['move', idOf('guides/install.md'), 'install']]);
  });
});

describe('migrationCounts', () => {
  it('counts what ran and what is left', () => {
    const plan = planZoneMigration(flatWorld(), 6, counter());
    const done = new Set(plan.steps.slice(0, 5).map((step) => step.id));
    const counts = migrationCounts([plan], done);
    const ran = plan.steps.slice(0, 5);
    assert.equal(counts.parentsCreated, ran.filter((step) => step.kind === 'create').length);
    assert.equal(counts.moved, ran.filter((step) => step.kind === 'move').length);
    assert.equal(counts.parentsFromText, ran.filter((step) => step.kind === 'move' && step.folderText).length);
    assert.equal(counts.remaining, plan.remaining + 1);
  });
});

describe('migrationSummaryLine', () => {
  it('says nothing when the pass had nothing to do', () => {
    assert.equal(migrationSummaryLine({ moved: 0, parentsCreated: 0, parentsFromText: 0, remaining: 0, blocked: 0 }), undefined);
  });

  it('gives the counts', () => {
    assert.equal(migrationSummaryLine({ moved: 12, parentsCreated: 3, parentsFromText: 2, remaining: 40, blocked: 0 }),
      '- nested 12 documents under their folders, 2 of them folder texts; created 3 folder pages; 40 remain for the next run.');
    assert.equal(migrationSummaryLine({ moved: 1, parentsCreated: 1, parentsFromText: 0, remaining: 0, blocked: 0 }),
      '- nested 1 document under its folder; created 1 folder page.');
    assert.equal(migrationSummaryLine({ moved: 0, parentsCreated: 0, parentsFromText: 0, remaining: 0, blocked: 2 }),
      '- nested 0 documents under their folders; created 0 folder pages; 2 wait under a folder page that is in the trash, archived or missing.');
  });
});
