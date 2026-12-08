import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { SHARED_REVISIONS, kept } from './cache.ts';

function folder(t: { after(fn: () => void): void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'corpus-cache-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('builds a missing copy once, then reads it back as a fresh object each call', (t) => {
  const directory = folder(t);
  let builds = 0;
  const build = () => { builds += 1; return { files: [{ path: 'a.md', content: Buffer.from('text') }] }; };
  const first = kept(directory, 'key', build);
  const second = kept(directory, 'key', build);
  assert.equal(builds, 1);
  assert.deepEqual(second, first);
  assert.ok(Buffer.isBuffer(second.files[0]!.content));
  second.files.pop();
  assert.equal(kept(directory, 'key', build).files.length, 1);
  assert.equal(builds, 1);
  kept(directory, 'other', build);
  assert.equal(builds, 2);
  assert.ok(!existsSync(join(directory, 'key.bin.lock')));
});

test('keeps only the newest copies', (t) => {
  const directory = folder(t);
  for (let i = 0; i < 6; i += 1) {
    kept(directory, `key-${i}`, () => i);
    // The copy just written stays, whatever the times of the others.
    assert.ok(existsSync(join(directory, `key-${i}.bin`)));
  }
  assert.equal(readdirSync(directory).filter((name) => name.endsWith('.bin')).length, 4);
});

test('takes over the lock of a process that is gone', (t) => {
  const directory = folder(t);
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(join(directory, 'key.bin.lock'), String(gone));
  assert.equal(kept(directory, 'key', () => 'built', 60_000), 'built');
  assert.ok(!existsSync(join(directory, 'key.bin.lock')));
});

test('waits for the copy a live process builds instead of building it again', async (t) => {
  const directory = folder(t);
  const copy = join(directory, 'key.bin');
  const lock = `${copy}.lock`;
  // Another process holds the lock and writes its copy a moment later.
  const script = `
    const { writeFileSync, renameSync, rmSync } = require('node:fs');
    writeFileSync(${JSON.stringify(lock)}, String(process.pid));
    process.stdout.write('locked\\n');
    setTimeout(() => {
      writeFileSync(${JSON.stringify(`${copy}.tmp`)}, Buffer.from(${JSON.stringify([...serialize('theirs')])}));
      renameSync(${JSON.stringify(`${copy}.tmp`)}, ${JSON.stringify(copy)});
      rmSync(${JSON.stringify(lock)});
    }, 500);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(kept(directory, 'key', () => 'ours', 60_000), 'theirs');
  await exited;
});

test('takes over a live lock that outlasts the wait, and keeps the copy it builds', (t) => {
  const directory = folder(t);
  writeFileSync(join(directory, 'key.bin.lock'), String(process.pid));
  assert.equal(kept(directory, 'key', () => 'ours', 300), 'ours');
  assert.equal(existsSync(join(directory, 'key.bin.lock')), false);
  assert.equal(kept(directory, 'key', () => assert.fail('built again'), 300), 'ours');
});

// The scan sees revisions written out at the call (a 40-character string, or one character repeated 40
// times), not one passed through a constant, and counts a shared helper module as one reader of its own.
test('the revisions kept before the tests are the ones that more than one test file reads the corpus with', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const readers = new Map<string, Set<string>>();
  for (const file of globSync(['src/**/*.ts', 'test/**/*.ts'], { cwd: root })) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const match of source.matchAll(/cachedCorpus\(\s*(['"])([0-9a-f]{40})\1|cachedCorpus\(\s*(['"])([0-9a-f])\3\.repeat\(40\)/g)) {
      const revision = match[2] ?? (match[4] as string).repeat(40);
      readers.set(revision, (readers.get(revision) ?? new Set<string>()).add(file));
    }
  }
  const shared = [...readers].filter(([, files]) => files.size > 1).map(([revision]) => revision).sort();
  assert.deepEqual(shared, [...SHARED_REVISIONS].sort());
});

test('takes over at once a lock that has named no process for a while', (t) => {
  const directory = folder(t);
  const lock = join(directory, 'key.bin.lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const started = Date.now();
  assert.equal(kept(directory, 'key', () => 'ours', 60_000), 'ours');
  assert.ok(Date.now() - started < 10_000, 'waited for a lock no process holds');
  assert.equal(kept(directory, 'key', () => assert.fail('built again'), 300), 'ours');
});
