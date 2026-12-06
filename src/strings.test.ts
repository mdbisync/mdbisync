import assert from 'node:assert/strict';
import test from 'node:test';
import { runScaleScript } from './scale-test-helpers.ts';
import { trimTrailingSlashes } from './strings.ts';

test('trimTrailingSlashes removes only final slashes', () => {
  assert.equal(trimTrailingSlashes('https://example.test/a//b///'), 'https://example.test/a//b');
  assert.equal(trimTrailingSlashes('https://example.test/a//b'), 'https://example.test/a//b');
  assert.equal(trimTrailingSlashes('https://example.test/a/\n'), 'https://example.test/a/\n');
  assert.equal(trimTrailingSlashes('///'), '');
  assert.equal(trimTrailingSlashes(''), '');
});

test('trimTrailingSlashes handles a long internal slash run within one second', () => {
  const result = runScaleScript<{ unchanged: boolean; elapsedMs: number }>({ strings: new URL('./strings.ts', import.meta.url) }, `
    const base = 'https://example.test/' + '/'.repeat(100_000) + 'path';
    const start = performance.now();
    const trimmed = strings.trimTrailingSlashes(base);
    const elapsedMs = performance.now() - start;
    console.log(JSON.stringify({ unchanged: trimmed === base, elapsedMs }));
  `, 10_000);
  assert.equal(result.unchanged, true);
  assert.ok(result.elapsedMs < 1_000, `URL trimming took ${result.elapsedMs} ms`);
});
