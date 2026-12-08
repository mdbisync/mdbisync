// The corpus as `buildCorpus` makes it, kept on disk between processes.
// Building it takes about half a minute of CPU, and many test files (and
// each part of one, see `tools/test-parts.ts`) need the same corpus; reading
// a kept copy takes milliseconds. The copy is keyed by everything the build
// reads: its arguments, the files of the generator, of the fixture bank and
// of `src/` (the corpus is written through `fix`), and the Node version. A
// change to any of them builds the corpus again. The generator's own tests
// (`generate.test.ts`) build it directly.
//
// Processes that start at once and miss the same copy build it once: the
// first takes a lock file and builds, the others wait for its copy.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { buildCorpus, type Corpus, DEFAULT_BANK, DEFAULT_SEED } from './generate.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const CACHE = join(ROOT, 'node_modules/.cache/test-corpus');
/** Copies kept; older ones are removed when a new one is written. */
const KEEP = 4;
/** How long a process waits for another one's build before it builds the corpus itself. */
const WAIT_MS = 10 * 60_000;
/** How long a lock may name no process before it counts as left over. */
const UNNAMED_MS = 10_000;
/**
 * The hook revisions most test files build their corpus with (default seed and bank), which
 * `tools/test-corpus-prebuild.ts` keeps before the tests start.
 */
export const SHARED_REVISIONS = ['a'.repeat(40), '0'.repeat(40)] as const;

/** Hashes the files under `dir` (sorted by path, with their paths) that `include` takes. */
function hashTree(hash: ReturnType<typeof createHash>, dir: string, include: (path: string) => boolean): void {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(include)
    .sort();
  for (const path of paths) {
    const content = readFileSync(path);
    hash.update(`${relative(dir, path)}\0${content.length}\0`).update(content);
  }
}

function keyOf(hookRevision: string, seed: string, bankDir: string): string {
  const hash = createHash('sha256').update(JSON.stringify([process.version, hookRevision, seed, resolve(bankDir)]));
  hash.update('\0corpus\0');
  hashTree(hash, here, () => true);
  hash.update('\0bank\0');
  hashTree(hash, bankDir, () => true);
  hash.update('\0src\0');
  // Every file the product reads, data such as the vendored emoji table included; its tests do not change the corpus.
  hashTree(hash, join(ROOT, 'src'), (path) => !path.endsWith('.test.ts'));
  // The installed versions of the libraries the formatter runs on.
  hash.update('\0lock\0').update(readFileSync(join(ROOT, 'package-lock.json')));
  return hash.digest('hex').slice(0, 32);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** Waits without leaving this synchronous call: callers build the corpus when their module loads. */
const sleep = (ms: number) => Atomics.wait(pause, 0, 0, ms);

function read<T>(file: string): T | undefined {
  try {
    return deserialize(readFileSync(file)) as T;
  } catch {
    return undefined;
  }
}

/** Writes a copy whole, then keeps only the newest copies of the folder. */
function write(directory: string, file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}`;
  writeFileSync(temporary, serialize(value));
  renameSync(temporary, file);
  // Another process may remove a copy between the listing and its stat: such a copy is simply gone.
  const others = readdirSync(directory)
    .filter((name) => name.endsWith('.bin'))
    .map((name) => join(directory, name))
    .filter((path) => path !== file)
    .flatMap((path) => {
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat === undefined ? [] : [{ path, mtimeMs: stat.mtimeMs }];
    });
  others.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of others.slice(KEEP - 1)) rmSync(old.path, { force: true });
}

/**
 * The process id a lock names (NaN when it names none yet) and its age, both from one open handle, so they
 * describe the same lock file even when another process replaces it meanwhile; undefined when there is no lock.
 */
function lockState(lock: string): { owner: number; age: number } | undefined {
  let handle: number;
  try {
    handle = openSync(lock, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return {
      owner: Number(readFileSync(handle, 'utf8').trim() || Number.NaN),
      age: Date.now() - fstatSync(handle).mtimeMs,
    };
  } finally {
    closeSync(handle);
  }
}

/**
 * `build()`, from the copy kept in `directory` under `key` when there is
 * one: a fresh object each call. One process at a time builds a missing
 * copy; the others wait up to `waitMs` for it, and take over the lock of a
 * process that is gone.
 */
export function kept<T>(directory: string, key: string, build: () => T, waitMs = WAIT_MS): T {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${key}.bin`);
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    // No copy, or one cut short, reads as none.
    const copy = read<T>(file);
    if (copy !== undefined) return copy;
    let handle: number | undefined;
    try {
      handle = openSync(lock, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (handle !== undefined) {
      try {
        writeFileSync(handle, String(process.pid));
        closeSync(handle);
        const value = build();
        write(directory, file, value);
        return value;
      } finally {
        rmSync(lock, { force: true });
      }
    }
    // Another process builds it. A lock is left over from a build that was cut short when its process is gone, when
    // it names no process well after it was made (its maker writes its id right away), or when it outlasts the wait
    // (its process id may belong to another process by now): then this process takes it over and builds the copy.
    const held = lockState(lock);
    // The build finished in the meantime: the next round reads its copy.
    if (held === undefined) continue;
    const stale = Number.isInteger(held.owner) ? !alive(held.owner) : held.age > UNNAMED_MS;
    if (stale || Date.now() > deadline) rmSync(lock, { force: true });
    else sleep(100);
  }
}

/** `buildCorpus(hookRevision, seed, bankDir)`, from the kept copy when there is one: a fresh object each call. */
export function cachedCorpus(hookRevision: string, seed: string = DEFAULT_SEED, bankDir: string = DEFAULT_BANK): Corpus {
  return kept(CACHE, keyOf(hookRevision, seed, bankDir), () => buildCorpus(hookRevision, seed, bankDir));
}
