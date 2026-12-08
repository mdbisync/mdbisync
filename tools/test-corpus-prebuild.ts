// Builds the kept copies of the generated corpus that most test files read
// (`test/corpus/cache.ts`), side by side, before the tests start. On a cold
// cache (every CI runner) the first test process that reads the corpus
// otherwise builds it while the others wait for it, which puts half a minute
// of CPU on whichever file happens to come first and leaves the waiting
// processes idle. Copies that are already kept are read, not built again.
//
// Usage: node tools/test-corpus-prebuild.ts
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { cachedCorpus, SHARED_REVISIONS } from '../test/corpus/cache.ts';

if (isMainThread) {
  const started = Date.now();
  await Promise.all(SHARED_REVISIONS.map((revision) => new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: revision });
    worker.once('error', reject);
    worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`The corpus for ${revision} was not built (exit code ${code})`))));
  })));
  console.log(`Kept the corpus for ${SHARED_REVISIONS.length} revisions in ${Math.round((Date.now() - started) / 1000)} s`);
} else {
  cachedCorpus(workerData as string);
}
