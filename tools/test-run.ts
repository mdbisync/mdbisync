// Runs test files as `node --test` does, with three changes that keep a full
// run short:
//
// - Files start longest first, a file per CPU. `node --test` sorts its files
//   by name, so a long file whose name sorts late starts when most others are
//   done and the run waits for it alone.
// - A file whose tests take long one after another runs as several parts side
//   by side (`tools/test-parts.ts`): one file alone would otherwise outlast
//   the rest of the run.
// - `--test-shard=i/n` splits the files and parts by their recorded
//   durations, so the shards take about as long as each other. `node --test`
//   deals out the files by name, one shard after another, whatever their
//   length.
//
// The recorded durations (`test/durations.json`, committed) decide the parts
// and the shards, so every machine and every shard of a CI run splits the
// same way. The durations of the last runs on this machine, kept next to the
// compile cache, order the files of a run; with neither, files run in name
// order. `--save-durations` records the last runs' durations.
//
// Usage: node tools/test-run.ts [options] <file patterns>. `plan` says
// whether it takes the arguments; `tools/test-temp-cleanup.ts` runs
// `node --test` itself for any it does not.
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import * as reporters from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Options this runner takes, in their `--name=value` form, as `node --test` reads them. */
const SUPPORTED = ['--test-concurrency', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-timeout', '--test-shard'];

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** This machine's durations of the last runs, by file. */
export const DURATIONS_FILE = join(ROOT, 'node_modules/.cache/test-durations.json');
/** The recorded durations that decide parts and shards, by file. */
export const RECORDED_FILE = join(ROOT, 'test/durations.json');
/** Where the entry files of parts are written. */
const PARTS_DIRECTORY = join(ROOT, 'node_modules/.cache/test-parts');

/** A file runs as one part per this much of its recorded duration. */
export const PART_MS = 45_000;
/** No file runs as more parts than this: each part starts a process and runs the file's suite hooks again. */
export const MAX_PARTS = 16;

export interface Plan {
  patterns: string[];
  concurrency: number;
  namePatterns: string[];
  skipPatterns: string[];
  reporters: { name: string; destination: string }[];
  timeout: number | undefined;
  /** Shard `index` (from 1) of `total`, as `--test-shard` gives it. */
  shard: { index: number; total: number } | undefined;
}

/**
 * The run these arguments ask for, or undefined when `node --test` must run
 * them: an option this runner does not take, a reporter that is not built
 * in, or test runner options in `NODE_OPTIONS`.
 */
export function plan(args: readonly string[], nodeOptions = process.env.NODE_OPTIONS ?? ''): Plan | undefined {
  // Test options there, experimental ones included (`--experimental-test-isolation`), change how `node --test` runs.
  if (/(^|\s)--(experimental-)?test/.test(nodeOptions)) return undefined;
  // A file per CPU: `node --test` leaves one CPU to its own process, and this one only passes events on.
  const result: Plan = { patterns: [], concurrency: availableParallelism(), namePatterns: [], skipPatterns: [], reporters: [], timeout: undefined, shard: undefined };
  const names: string[] = [];
  const destinations: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith('-')) {
      result.patterns.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (equals < 0 || !SUPPORTED.includes(name)) return undefined;
    const value = arg.slice(equals + 1);
    if (name === '--test-concurrency') {
      if (!/^[1-9][0-9]*$/.test(value)) return undefined;
      result.concurrency = Number(value);
    } else if (name === '--test-timeout') {
      if (!/^[0-9]+$/.test(value)) return undefined;
      result.timeout = Number(value);
    } else if (name === '--test-shard') {
      const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value);
      if (match === null || Number(match[1]) > Number(match[2]) || result.shard !== undefined) return undefined;
      result.shard = { index: Number(match[1]), total: Number(match[2]) };
    } else if (name === '--test-name-pattern') result.namePatterns.push(value);
    else if (name === '--test-skip-pattern') result.skipPatterns.push(value);
    else if (name === '--test-reporter') names.push(value);
    else destinations.push(value);
  }
  if (names.some((name) => !Object.hasOwn(reporters, name))) return undefined;
  // As `node --test`: reporters and destinations pair in order; a single reporter needs no destination.
  if ((names.length > 1 || destinations.length > 0) && destinations.length !== names.length) return undefined;
  result.reporters = (names.length > 0 ? names : ['spec']).map((name, index) => ({ name, destination: destinations[index] ?? 'stdout' }));
  return result.patterns.length > 0 ? result : undefined;
}

/** The files the patterns match, as `node --test` finds them (never under `node_modules`), relative to the working folder, in name order. */
export function matchedFiles(patterns: readonly string[]): string[] {
  const found = globSync([...patterns], { exclude: (entry: string) => entry.split(/[\\/]/).at(-1) === 'node_modules' });
  return [...new Set(found.map((file) => relative(process.cwd(), resolve(file))))].sort();
}

/**
 * The files the patterns match, longest last time first and in name order
 * otherwise.
 */
export function orderedFiles(patterns: readonly string[], durations: Readonly<Record<string, number>>): string[] {
  // A stable sort keeps name order among files of the same duration, and files with none last.
  return matchedFiles(patterns).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0));
}

/** A file, or one part of it, as the run starts it. */
export interface Unit {
  file: string;
  /** Part `index` (from 0) of `count`; a file of one part runs as it is. */
  index: number;
  count: number;
}

/** How many parts a file of this recorded duration runs as. */
export function partCount(recordedMs: number | undefined): number {
  return recordedMs === undefined ? 1 : Math.min(MAX_PARTS, Math.max(1, Math.ceil(recordedMs / PART_MS)));
}

/**
 * Whether a test file's tests can run as parts: `tools/test-parts.ts` chooses among the tests a file registers
 * through the `it` and `test` of `node:test`'s exports, which the default import (`import test from 'node:test'`)
 * and `require('node:test')` pass by, so every part would run all of such a file's tests.
 */
export function splittable(source: string): boolean {
  return !/\bimport\s+[\w$]+\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"]node:test['"]|\brequire\(\s*['"]node:test['"]\s*\)/.test(source);
}

/** The files as the units they run as: each in as many parts as its recorded duration asks for, when it can run as parts. */
export function unitsOf(files: readonly string[], recorded: Readonly<Record<string, number>>, read = (file: string) => readFileSync(file, 'utf8')): Unit[] {
  return files.flatMap((file) => {
    const wanted = partCount(recorded[file]);
    const count = wanted > 1 && !splittable(read(file)) ? 1 : wanted;
    return Array.from({ length: count }, (_, index) => ({ file, index, count }));
  });
}

/** How long a unit should take: its file's duration shared evenly among the parts. */
function estimate(unit: Unit, durations: Readonly<Record<string, number>>): number | undefined {
  const whole = durations[unit.file];
  return whole === undefined ? undefined : whole / unit.count;
}

/** The units, longest first by these durations; units without one keep their order, last. */
export function longestFirst(units: readonly Unit[], durations: Readonly<Record<string, number>>): Unit[] {
  return [...units].sort((a, b) => (estimate(b, durations) ?? 0) - (estimate(a, durations) ?? 0));
}

/**
 * The units of shard `index` (from 1) of `total`. Each unit goes, longest
 * first, to the shard with the least recorded time so far, the first such
 * shard on a tie. A unit without a recorded duration counts as the median
 * unit. The same units and recorded durations give every shard the same
 * split.
 */
export function shardUnits(units: readonly Unit[], recorded: Readonly<Record<string, number>>, index: number, total: number): Unit[] {
  const known = units.map((unit) => estimate(unit, recorded)).filter((ms): ms is number => ms !== undefined).sort((a, b) => a - b);
  const fallback = known.length === 0 ? 1 : (known[Math.floor(known.length / 2)] as number);
  const sized = units.map((unit) => ({ unit, ms: estimate(unit, recorded) ?? fallback }));
  // Units of equal size keep their name order, so the split never depends on the order the files were found in.
  sized.sort((a, b) => b.ms - a.ms || a.unit.file.localeCompare(b.unit.file) || a.unit.index - b.unit.index);
  const loads = new Array<number>(total).fill(0);
  const chosen: Unit[] = [];
  for (const { unit, ms } of sized) {
    const target = loads.indexOf(Math.min(...loads));
    loads[target] = (loads[target] as number) + ms;
    if (target === index - 1) chosen.push(unit);
  }
  return chosen;
}

/** The path the run starts for a unit: the file itself, or an entry file that runs only its part. */
export function entryOf(unit: Unit): string {
  if (unit.count === 1) return unit.file;
  // One flat name per file, which stays inside the folder whatever the file's path.
  const entry = join(PARTS_DIRECTORY, `${encodeURIComponent(unit.file.split(sep).join('/'))}.part-${unit.index + 1}-of-${unit.count}.mjs`);
  const source = [
    `// Part ${unit.index + 1} of ${unit.count} of ${unit.file.split(sep).join('/')}, written by tools/test-run.ts.`,
    `import { selectPart } from ${JSON.stringify(pathToFileURL(join(ROOT, 'tools/test-parts.ts')).href)};`,
    `selectPart(${unit.index}, ${unit.count});`,
    `await import(${JSON.stringify(pathToFileURL(resolve(unit.file)).href)});`,
    '',
  ].join('\n');
  // Runs that start at once may write the same entry; each writes it whole and moves it into place.
  if (!existsSync(entry) || readFileSync(entry, 'utf8') !== source) {
    mkdirSync(dirname(entry), { recursive: true });
    const temporary = `${entry}.${process.pid}`;
    writeFileSync(temporary, source);
    renameSync(temporary, entry);
  }
  return entry;
}

function readDurations(file: string): Record<string, number> {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return typeof data === 'object' && data !== null ? data as Record<string, number> : {};
  } catch {
    return {};
  }
}

/** Keeps the durations for the next run's order; only an aid, so a failure to keep them changes nothing else. */
function writeDurations(durations: Record<string, number>): void {
  try {
    mkdirSync(dirname(DURATIONS_FILE), { recursive: true });
    const temporary = `${DURATIONS_FILE}.${process.pid}`;
    writeFileSync(temporary, JSON.stringify(durations, null, 1));
    renameSync(temporary, DURATIONS_FILE);
  } catch {
    // The next run orders by what it finds.
  }
}

/**
 * The recorded durations to commit: the last runs' durations, in whole
 * seconds of milliseconds, of the files the patterns match, by name.
 */
export function recordedDurations(files: readonly string[], last: Readonly<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const file of [...files].sort()) {
    const ms = last[file];
    if (ms !== undefined) result[file.split(sep).join('/')] = Math.max(1000, Math.round(ms / 1000) * 1000);
  }
  return result;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === '--save-durations') {
    const recorded = recordedDurations(matchedFiles(args.slice(1)), readDurations(DURATIONS_FILE));
    writeFileSync(RECORDED_FILE, `${JSON.stringify(recorded, null, 1)}\n`);
    console.log(`Recorded the durations of ${Object.keys(recorded).length} files in ${relative(process.cwd(), RECORDED_FILE)}`);
    return;
  }
  const chosen = plan(args);
  if (chosen === undefined) {
    console.error('tools/test-run.ts: these arguments are for node --test');
    process.exitCode = 2;
    return;
  }
  const recorded = readDurations(RECORDED_FILE);
  const last = { ...recorded, ...readDurations(DURATIONS_FILE) };
  const files = matchedFiles(chosen.patterns);
  // No file found: `node --test` tells a pattern that matched nothing from a missing file.
  if (files.length === 0) {
    process.exitCode = spawnSync(process.execPath, ['--test', ...args], { stdio: 'inherit' }).status ?? 1;
    return;
  }
  let units = unitsOf(files, recorded);
  if (chosen.shard !== undefined) units = shardUnits(units, recorded, chosen.shard.index, chosen.shard.total);
  units = longestFirst(units, last);
  const fileOf = new Map(units.map((unit) => [resolve(entryOf(unit)), unit.file]));
  const abort = new AbortController();
  // The first interrupt stops the run, which then ends its test processes; later ones change nothing.
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const stream = run({
    files: [...fileOf.keys()],
    concurrency: chosen.concurrency,
    signal: abort.signal,
    ...(chosen.namePatterns.length > 0 ? { testNamePatterns: chosen.namePatterns } : {}),
    ...(chosen.skipPatterns.length > 0 ? { testSkipPatterns: chosen.skipPatterns } : {}),
    ...(chosen.timeout === undefined ? {} : { timeout: chosen.timeout }),
  });
  let success = false;
  const completed: Completion[] = [];
  // The run's own summary, the one without a file, says whether it passed, as `node --test` decides its exit code.
  stream.on('test:summary', (data: { file?: string; success: boolean }) => { if (data.file === undefined) success = data.success; });
  // Each process the run starts completes once as a whole, named by the path it ran, after its tests: that
  // completion holds the process's duration. The parts of a file add up to the file's duration.
  stream.on('test:complete', (data: { nesting: number; name: string; file?: string; details: { duration_ms: number; passed: boolean } }) => {
    if (data.nesting !== 0 || data.file === undefined || resolve(data.name) !== resolve(data.file)) return;
    const file = fileOf.get(resolve(data.file));
    if (file === undefined) return;
    completed.push({ file, ms: data.details.duration_ms, passed: data.details.passed });
  });
  // Every reporter reads all events: each gets its own copy.
  const copies = chosen.reporters.map(() => new PassThrough({ objectMode: true }));
  stream.on('data', (event) => { for (const copy of copies) copy.write(event); });
  stream.on('end', () => { for (const copy of copies) copy.end(); });
  await Promise.all(chosen.reporters.map(async ({ name, destination }, index) => {
    const reported = (copies[index] as PassThrough).compose((reporters as Record<string, unknown>)[name] as never) as Readable;
    if (destination === 'stdout' || destination === 'stderr') {
      const target = destination === 'stdout' ? process.stdout : process.stderr;
      for await (const chunk of reported) target.write(chunk);
      return;
    }
    mkdirSync(dirname(resolve(destination)), { recursive: true });
    await pipeline(reported, createWriteStream(resolve(destination)));
  }));
  // Only a whole run says how long a file takes: not one cut short or filtered.
  if (!abort.signal.aborted && chosen.namePatterns.length === 0 && chosen.skipPatterns.length === 0) {
    writeDurations({ ...readDurations(DURATIONS_FILE), ...wholeDurations(units, completed) });
  }
  process.exitCode = success && !abort.signal.aborted ? 0 : 1;
}

/** One test process of the run that completed: the file it ran a part of (or all of), how long it took, and whether it passed. */
export interface Completion {
  file: string;
  ms: number;
  passed: boolean;
}

/**
 * The durations a run measured of the files inside the repository that it ran whole: every part of the file
 * completed and passed. A file of which a shard ran only some parts, or a part failed, keeps its last duration.
 */
export function wholeDurations(units: readonly Unit[], completed: readonly Completion[]): Record<string, number> {
  const parts = new Map(units.map((unit) => [unit.file, unit.count]));
  const byFile = Map.groupBy(completed, (completion) => completion.file);
  const durations: Record<string, number> = {};
  for (const [file, runs] of byFile) {
    if (isAbsolute(file) || file.startsWith(`..${sep}`)) continue;
    if (runs.length !== parts.get(file) || runs.some((run) => !run.passed)) continue;
    durations[file] = runs.reduce((sum, run) => sum + run.ms, 0);
  }
  return durations;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
