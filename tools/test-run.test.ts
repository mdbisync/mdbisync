import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_PARTS, PART_MS, entryOf, longestFirst, orderedFiles, partCount, plan, recordedDurations, shardUnits, splittable, unitsOf, wholeDurations, type Unit } from './test-run.ts';

const runner = fileURLToPath(new URL('./test-run.ts', import.meta.url));

test('takes the options it supports in --name=value form, and leaves the rest to node --test', () => {
  assert.deepEqual(plan(['--test-concurrency=3', '--test-name-pattern=a', '--test-name-pattern=b', '--test-skip-pattern=c', '--test-timeout=500', 'src/**/*.test.ts'], ''), {
    patterns: ['src/**/*.test.ts'], concurrency: 3, namePatterns: ['a', 'b'], skipPatterns: ['c'],
    reporters: [{ name: 'spec', destination: 'stdout' }], timeout: 500, shard: undefined,
  });
  assert.equal(plan(['x.test.ts'], '')?.concurrency, availableParallelism());
  assert.equal(plan(['x.test.ts'], '')?.shard, undefined);
  assert.deepEqual(plan(['--test-shard=2/4', 'x.test.ts'], '')?.shard, { index: 2, total: 4 });
  for (const shard of ['0/4', '5/4', '1/0', 'a/b', '2']) assert.equal(plan([`--test-shard=${shard}`, 'x.test.ts'], ''), undefined, shard);
  assert.equal(plan(['--test-shard=1/2', '--test-shard=2/2', 'x.test.ts'], ''), undefined);
  assert.deepEqual(plan(['--test-reporter=dot', '--test-reporter=junit', '--test-reporter-destination=stdout', '--test-reporter-destination=out.xml', 'x.test.ts'], '')?.reporters,
    [{ name: 'dot', destination: 'stdout' }, { name: 'junit', destination: 'out.xml' }]);
  for (const args of [
    ['--experimental-test-coverage', 'x.test.ts'], ['--test-only', 'x.test.ts'], ['--test-concurrency', '3', 'x.test.ts'],
    ['--test-concurrency=0', 'x.test.ts'], ['--test-reporter=dot', '--test-reporter=tap', 'x.test.ts'],
    ['--test-reporter=dot', '--test-reporter=tap', '--test-reporter-destination=a', 'x.test.ts'],
    ['--test-reporter=./my-reporter.mjs', 'x.test.ts'], ['--test-concurrency=2'],
  ]) assert.equal(plan(args, ''), undefined, args.join(' '));
  assert.equal(plan(['x.test.ts'], '--test-shard=2/2'), undefined);
  assert.equal(plan(['x.test.ts'], '--experimental-test-isolation=none'), undefined);
  assert.equal(plan(['x.test.ts'], '--max-old-space-size=4096 --experimental-test-module-mocks'), undefined);
  assert.notEqual(plan(['x.test.ts'], '--max-old-space-size=4096'), undefined);
});

test('orders files by their last duration, longest first, by name otherwise, and never under node_modules', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'test-run-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['a/one.test.ts', 'a/two.test.ts', 'b/three.test.ts', 'b/four.test.ts', 'node_modules/dep/five.test.ts']) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), '');
  }
  const at = (name: string) => relative(process.cwd(), join(root, name));
  assert.deepEqual(orderedFiles([join(root, '**/*.test.ts')], {}), ['a/one.test.ts', 'a/two.test.ts', 'b/four.test.ts', 'b/three.test.ts'].map(at));
  assert.deepEqual(orderedFiles([join(root, '**/*.test.ts'), join(root, 'b/*.test.ts')], { [at('b/three.test.ts')]: 50, [at('a/two.test.ts')]: 10 }),
    ['b/three.test.ts', 'a/two.test.ts', 'a/one.test.ts', 'b/four.test.ts'].map(at));
});

test('exits as node --test does: a failing todo test passes, a failing test fails, a pattern that matches nothing passes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'test-run-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'todo.test.mjs'), "import { test } from 'node:test'; test('later', { todo: true }, () => { throw new Error('not yet'); });");
  writeFileSync(join(root, 'fails.test.mjs'), "import { test } from 'node:test'; test('fails', () => { throw new Error('expected failure'); });");
  // As a run of its own, not a test of this one.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const status = (...args: string[]) => spawnSync(process.execPath, [runner, ...args], { cwd: root, env, encoding: 'utf8' }).status;
  assert.equal(status('todo.test.mjs'), 0);
  assert.equal(status('fails.test.mjs'), 1);
  assert.equal(status('todo.test.mjs', 'fails.test.mjs'), 1);
  assert.equal(status('none/**/*.test.mjs'), 0);
});

test('runs a file as one part per PART_MS of its recorded duration, up to MAX_PARTS', () => {
  assert.equal(partCount(undefined), 1);
  assert.equal(partCount(0), 1);
  assert.equal(partCount(PART_MS), 1);
  assert.equal(partCount(PART_MS + 1), 2);
  assert.equal(partCount(PART_MS * MAX_PARTS * 3), MAX_PARTS);
  assert.deepEqual(unitsOf(['a.test.ts', 'b.test.ts', 'c.test.ts'], { 'a.test.ts': PART_MS * 2.5, 'b.test.ts': 10 }, () => ''), [
    { file: 'a.test.ts', index: 0, count: 3 }, { file: 'a.test.ts', index: 1, count: 3 }, { file: 'a.test.ts', index: 2, count: 3 },
    { file: 'b.test.ts', index: 0, count: 1 }, { file: 'c.test.ts', index: 0, count: 1 },
  ]);
});

test('orders units by their share of the file duration, longest first, keeping the order of the rest', () => {
  const units: Unit[] = [{ file: 'a', index: 0, count: 1 }, { file: 'b', index: 0, count: 2 }, { file: 'b', index: 1, count: 2 }, { file: 'c', index: 0, count: 1 }];
  assert.deepEqual(longestFirst(units, { a: 30, b: 100 }).map((unit) => `${unit.file}${unit.index}`), ['b0', 'b1', 'a0', 'c0']);
});

test('splits the units into shards of about the same recorded time, each unit in exactly one shard, the same way every time', () => {
  const recorded: Record<string, number> = {};
  const files: string[] = [];
  // Durations like the suite's: a few long files and many short ones, and two files with no recorded duration.
  for (let i = 0; i < 60; i += 1) {
    const file = `f${String(i).padStart(2, '0')}.test.ts`;
    files.push(file);
    if (i < 58) recorded[file] = i < 4 ? 400_000 / (i + 1) : 1000 + (i * 7919) % 20_000;
  }
  const units = unitsOf(files, recorded, () => '');
  const shards = [1, 2, 3, 4].map((index) => shardUnits(units, recorded, index, 4));
  const key = (unit: Unit) => `${unit.file}#${unit.index}`;
  assert.deepEqual(shards.flat().map(key).sort(), units.map(key).sort());
  assert.equal(new Set(shards.flat().map(key)).size, units.length);
  const load = (shard: Unit[]) => shard.reduce((sum, unit) => sum + (recorded[unit.file] ?? 0) / unit.count, 0);
  const loads = shards.map(load);
  assert.ok(Math.max(...loads) <= Math.min(...loads) * 1.05, `loads ${loads.join(', ')}`);
  // The order the files come in changes nothing.
  assert.deepEqual(shardUnits([...units].reverse(), recorded, 3, 4).map(key).sort(), shards[2]!.map(key).sort());
});

test('records the last durations of the matched files in whole seconds, by name', () => {
  assert.deepEqual(recordedDurations(['b.test.ts', 'a.test.ts', 'c.test.ts'], { 'a.test.ts': 1499, 'b.test.ts': 2501, 'c.test.ts': 12, 'gone.test.ts': 5000 }),
    { 'a.test.ts': 1000, 'b.test.ts': 3000, 'c.test.ts': 1000 });
  assert.deepEqual(Object.keys(recordedDurations(['b.test.ts', 'a.test.ts'], { 'a.test.ts': 1, 'b.test.ts': 1 })), ['a.test.ts', 'b.test.ts']);
});

test("keeps a file whole that registers its tests through node:test's default export, which parts cannot choose from", () => {
  assert.equal(splittable("import { describe, it } from 'node:test';\nimport test2 from './other.ts';"), true);
  for (const source of [
    "import test from 'node:test';",
    'import test, { describe } from "node:test";',
    "const test = require('node:test');",
  ]) assert.equal(splittable(source), false, source);
  const sources: Record<string, string> = { 'named.test.ts': "import { test } from 'node:test';", 'default.test.ts': "import test from 'node:test';" };
  const units = unitsOf(Object.keys(sources), { 'named.test.ts': PART_MS * 2.5, 'default.test.ts': PART_MS * 2.5 }, (file) => sources[file] ?? '');
  assert.deepEqual(units.map((unit) => `${unit.file}#${unit.index}/${unit.count}`), ['named.test.ts#0/3', 'named.test.ts#1/3', 'named.test.ts#2/3', 'default.test.ts#0/1']);
});

test('keeps the duration of a file only when every part of it ran and passed, adding up its parts', () => {
  const units: Unit[] = [
    { file: 'whole.test.ts', index: 0, count: 2 },
    { file: 'whole.test.ts', index: 1, count: 2 },
    { file: 'sharded.test.ts', index: 1, count: 3 },
    { file: 'failed.test.ts', index: 0, count: 1 },
    { file: 'single.test.ts', index: 0, count: 1 },
    { file: join('..', 'outside.test.ts'), index: 0, count: 1 },
  ];
  assert.deepEqual(wholeDurations(units, [
    { file: 'whole.test.ts', ms: 3000, passed: true },
    { file: 'whole.test.ts', ms: 4000, passed: true },
    { file: 'sharded.test.ts', ms: 9000, passed: true },
    { file: 'failed.test.ts', ms: 5000, passed: false },
    { file: 'single.test.ts', ms: 2000, passed: true },
    { file: join('..', 'outside.test.ts'), ms: 1000, passed: true },
  ]), { 'whole.test.ts': 7000, 'single.test.ts': 2000 });
});

test('the parts of a file run each of its tests exactly once and skip none', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'test-run-parts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'many.test.mjs');
  writeFileSync(file, [
    "import { describe, it, test } from 'node:test';",
    "test('t0', () => {});",
    "describe('group', () => { for (let i = 1; i <= 5; i += 1) it(`t${i}`, () => {}); describe('inner', () => { it('t6', () => {}); }); });",
    "test('t7', async (t) => { await t.test('t7 sub', () => {}); });",
    "it.todo('t8');",
    "test.skip('t9', () => {});",
    "test('t10', async () => { await test('t10 sub', () => {}); });",
    "test('t11', (t, done) => { t.diagnostic('callback'); setImmediate(done); });",
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const results = (path: string) => {
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path], { env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return [...child.stdout.matchAll(/^ *ok \d+ - (t\d+( sub)?)( # (SKIP|TODO))?$/gm)].map((match) => `${match[1]}${match[4] === undefined ? '' : ` ${match[4]}`}`);
  };
  const whole = results(file).sort();
  assert.deepEqual(whole, ['t0', 't1', 't10', 't10 sub', 't11', 't2', 't3', 't4', 't5', 't6', 't7', 't7 sub', 't8 TODO', 't9 SKIP']);
  const entries = [0, 1, 2].map((index) => entryOf({ file: relative(process.cwd(), file), index, count: 3 }));
  t.after(() => { for (const entry of entries) rmSync(entry, { force: true }); });
  const parts = entries.map(results);
  assert.deepEqual(parts.flat().sort(), whole);
  for (const part of parts) assert.ok(part.length >= 3, part.join(', '));
});

test("every part runs each suite's before and after, as the whole file does, and each test's own beforeEach and afterEach", (t) => {
  const root = mkdtempSync(join(tmpdir(), 'test-run-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'hooks.test.mjs');
  const hooks = (suite: string) => ['before', 'beforeEach', 'afterEach', 'after'].map((hook) => `${hook}(() => console.log('HOOK ${suite}-${hook}'));`).join(' ');
  writeFileSync(file, [
    "import { after, afterEach, before, beforeEach, describe, it } from 'node:test';",
    "before(() => console.log('HOOK file-before'));",
    `describe('a', () => { ${hooks('a')} it('a0', () => {}); it('a1', () => {}); });`,
    // A suite whose `after` cleans up what its body made, wherever the body ran.
    `describe('b', () => { ${hooks('b')} it('b0', () => {}); });`,
    `describe('c', () => { ${hooks('c')} describe('d', () => { it('d0', () => {}); }); });`,
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const ran = (path: string) => {
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path], { env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return [...child.stdout.matchAll(/HOOK (\S+)/g)].map((match) => match[1]).sort();
  };
  const suites = ['file-before', ...['a', 'b', 'c'].flatMap((suite) => [`${suite}-before`, `${suite}-after`])];
  const each = (suite: string, tests: number) => [...Array<string>(tests).fill(`${suite}-afterEach`), ...Array<string>(tests).fill(`${suite}-beforeEach`)];
  const entries = [0, 1, 2].map((index) => entryOf({ file: relative(process.cwd(), file), index, count: 3 }));
  t.after(() => { for (const entry of entries) rmSync(entry, { force: true }); });
  // The tests in file order are a0, a1, b0, d0: part 0 has a0 and d0, part 1 a1, part 2 b0.
  assert.deepEqual(entries.map(ran), [
    [...suites, ...each('a', 1), ...each('c', 1)].sort(),
    [...suites, ...each('a', 1)].sort(),
    [...suites, ...each('b', 1)].sort(),
  ]);
  assert.deepEqual(ran(file), [...suites, ...each('a', 2), ...each('b', 1), ...each('c', 1)].sort());
});
