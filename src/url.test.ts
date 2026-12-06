import assert from 'node:assert/strict';
import test from 'node:test';
import { runScaleScript } from './scale-test-helpers.ts';
import { trimTrailingSlashes } from './url.ts';

test('trimTrailingSlashes removes only final slashes', () => {
  assert.equal(trimTrailingSlashes('https://example.test/a//b///'), 'https://example.test/a//b');
  assert.equal(trimTrailingSlashes('https://example.test/a//b'), 'https://example.test/a//b');
  assert.equal(trimTrailingSlashes('https://example.test/a/\n'), 'https://example.test/a/\n');
  assert.equal(trimTrailingSlashes('///'), '');
  assert.equal(trimTrailingSlashes(''), '');
});

test('trimTrailingSlashes handles a long internal slash run within one second', () => {
  const unchanged = runScaleScript<boolean>({ url: new URL('./url.ts', import.meta.url) }, `
    const base = 'https://example.test/' + '/'.repeat(100_000) + 'path';
    console.log(JSON.stringify(url.trimTrailingSlashes(base) === base));
  `, 1_000);
  assert.equal(unchanged, true);
});
