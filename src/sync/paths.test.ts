import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TAIL_SEPARATOR, documentPath, tailNames, tailTitle, titleFile, titlePath } from './paths.ts';
import { nestingOf } from '../mapping/nesting.ts';
import { runScaleScript } from '../scale-test-helpers.ts';

describe('Title paths', () => {
  it('encode only the dots and spaces that end a segment', () => {
    assert.equal(titlePath('a . b'), 'a . b');
    assert.equal(titlePath('a. .'), 'a%2E%20%2E');
    assert.equal(titlePath('notes ./x. '), 'notes .%2Fx%2E%20');
  });

  it('keep a slash as a character of one name at every level', () => {
    assert.equal(titlePath('ops/runbook'), 'ops%2Frunbook');
    assert.equal(titleFile('eng/notes', 'ops/runbook'), 'eng/notes/ops%2Frunbook.md');
    assert.equal(titleFile('eng/notes', '/rooted'), 'eng/notes/%2Frooted.md');
    assert.equal(titleFile('eng/notes', 'a//b'), 'eng/notes/a%2F%2Fb.md');
    assert.equal(titleFile('eng/notes', 'a/'), 'eng/notes/a%2F.md');
    assert.equal(titleFile('', '../x'), '..%2Fx.md');
    // A file git holds at the slash-free spelling of the title is not that title's: it names folders.
    assert.equal(documentPath('eng/notes', 'ops/runbook', 'id-1', new Set(), 'eng/notes/ops/runbook.md'), 'eng/notes/ops%2Frunbook.md');
    // Nor is a name that encodes another title: `ops%2Frunbook.md` reads as `ops/runbook`, so the literal title moves.
    assert.equal(documentPath('eng/notes', 'ops%2Frunbook', 'id-1', new Set(), 'eng/notes/ops%2Frunbook.md'), 'eng/notes/ops%252Frunbook.md');
    assert.equal(documentPath('eng/notes', 'Plan', 'id-1', new Set(), 'eng/notes/Plan.md'), 'eng/notes/Plan.md');
    // A name of encoded spaces only reads as itself (`nestingOf`), so its file keeps that name.
    assert.equal(documentPath('eng', '%20', 'id-1', new Set(), 'eng/%20.md'), 'eng/%20.md');
    assert.equal(documentPath('eng', '%20%20', 'id-1', new Set(), 'eng/%20%20.md'), 'eng/%20%20.md');
    // Every name of a tail reads as a file name does (`nestingOf`): `%61ssets` there is no folder `assets`.
    assert.equal(nestingOf('a/b/c/d/%61ssets/notes.md').title, '%61ssets › notes');
    assert.equal(documentPath('eng/a/b/c/d', '%61ssets › notes', 'id-1', new Set(), 'eng/a/b/c/d/%61ssets/notes.md', undefined, true), 'eng/a/b/c/d/%61ssets/notes.md');
  });
});

describe('The depth tail', () => {
  const names = [
    ['e', 'f', 'g'],
    ['x \u203a y'],
    ['e', 'x \u203a y', 'z'],
    ['x \\\u203a y', '\u203a', '\u203a lead', 'trail \u203a', 'a \u203a \u203a b'],
    ['x\u203ay', 'a \u203ab', 'a\u203a b', '\\'],
    ['a ', ' b', 'c  '],
    ['ops/runbook', 'q: why?'],
  ];

  it('joins names with " \u203a " and escapes a spaced \u203a in a name', () => {
    assert.equal(TAIL_SEPARATOR, ' \u203a ');
    assert.equal(tailTitle(['e', 'f', 'g']), 'e \u203a f \u203a g');
    assert.equal(tailTitle(['x \u203a y']), 'x \\\u203a y');
    assert.equal(tailTitle(['x \\\u203a y']), 'x \\\\\u203a y');
    // A name's edge next to the separator counts as a space; the title's own start and end do not.
    assert.equal(tailTitle(['x \u203a', 'e']), 'x \\\u203a \u203a e');
    assert.equal(tailTitle(['e', '\u203a x']), 'e \u203a \\\u203a x');
    assert.equal(tailTitle(['\u203a', 'e']), '\u203a \u203a e');
    assert.equal(tailTitle(['e', 'x \u203a']), 'e \u203a x \u203a');
    assert.equal(tailTitle(['x\u203ay']), 'x\u203ay');
  });

  it('keeps a title the split keeps whole as it is: the title\'s own start and end are no separator', () => {
    for (const title of ['\u203a', '\u203a x', 'x \u203a', ' \u203a x', 'e \u203a ', '\\\u203a']) {
      assert.deepEqual(tailNames(title), [title], JSON.stringify(title));
      assert.equal(tailTitle([title]), title, JSON.stringify(title));
    }
  });

  it('reads every joined title back to its names', () => {
    for (const parts of names) assert.deepEqual(tailNames(tailTitle(parts)), parts, JSON.stringify(parts));
  });

  it('reads a title that would give an empty name as one name', () => {
    assert.deepEqual(tailNames('e \u203a '), ['e \u203a ']);
    assert.deepEqual(tailNames(' \u203a e'), [' \u203a e']);
    assert.deepEqual(tailNames('e \u203a  \u203a f'), ['e \u203a  \u203a f']);
  });

  it('gives a fifth-level file the path its title came from', () => {
    for (const parts of names) {
      const path = `a/b/c/d/${parts.map(titlePath).join('/')}.md`;
      const { parent, title } = nestingOf(path);
      assert.equal(parent, 'a/b/c/d');
      assert.equal(titleFile('a/b/c/d', title, true), path, JSON.stringify(parts));
      assert.equal(documentPath('a/b/c/d', title, 'id-1', new Set(), undefined, undefined, true), path);
    }
    // A git spelling the encoding would change is kept while it reads as the title.
    assert.equal(documentPath('a/b/c/d', 'e \u203a q: why?', 'id-1', new Set(), 'a/b/c/d/e/q: why?.md', undefined, true), 'a/b/c/d/e/q: why?.md');
    // A page created at the fifth level in Linear opens folders by its title.
    assert.equal(titleFile('a/b/c/d', 'e \u203a f', true), 'a/b/c/d/e/f.md');
    assert.equal(titleFile('a/b/c/d', 'e \u203a f', false), 'a/b/c/d/e \u203a f.md');
  });
});

describe('Long title paths', () => {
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
