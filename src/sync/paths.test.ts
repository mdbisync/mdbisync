import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { titlePath } from './paths.ts';
import { runScaleScript } from '../scale-test-helpers.ts';

describe('Title paths', () => {
  it('encode only the dots and spaces that end a segment', () => {
    assert.equal(titlePath('a . b'), 'a . b');
    assert.equal(titlePath('a. .'), 'a%2E%20%2E');
    assert.equal(titlePath('notes ./x. '), 'notes%20%2E/x%2E%20');
  });

  // The trailing dots and spaces were found by a pattern not anchored at its
  // start, which rescanned a long run inside a segment from every character.
  it('encode a segment holding a long run of dots and spaces in a fraction of a second', { timeout: 160_000 }, () => {
    const timings = runScaleScript<Array<{ ms: number; path: string }>>({ paths: new URL('./paths.ts', import.meta.url) }, `
      const timings = [];
      for (const run of ['.', ' ', '. ']) {
        const title = 'a' + run.repeat(250000 / run.length) + 'b';
        const start = performance.now();
        const path = paths.titlePath(title);
        timings.push({ ms: performance.now() - start, path });
      }
      console.log(JSON.stringify(timings));
    `, 150_000);
    for (const { ms, path } of timings) {
      // A name this long keeps its first 40 characters and a hash.
      assert.match(path, /^a.{39}~[0-9a-f]{16}$/su);
      assert.ok(ms < 1_000, `titlePath ${Math.round(ms)} ms`);
    }
  });
});
