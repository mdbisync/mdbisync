// `fix` is idempotent over the test corpus: a second run changes nothing.
// The corpus files are already in Linear's form, so each is also checked
// with a bare URL added at its end: one ending in a backslash, a line that
// once made `fix` copy the document into the link on every run, and one
// holding characters that are inline syntax in a link's text, which once
// turned part of the link text into emphasis or strikethrough, and URLs
// the parser does not link but Markdown's search inside text does, which
// once made `fix` leave the whole file unformatted. The first run may only
// turn each such URL into one link whose text reads as the URL, with any
// surrounding literal brackets escaped.
//
// The check parses every corpus file many times and takes minutes, so it
// runs in parts, one test file each (`idempotence-1.test.ts` and on), which
// the test runner can run at the same time. Each corpus file is checked by
// exactly one part, and every part checks that this holds.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { fixText, linkedFileCheck, lintText } from '../../src/format/index.ts';
import { cachedCorpus } from '../corpus/cache.ts';

const corpus = cachedCorpus('0'.repeat(40));
const paths = new Set(corpus.files.map((file) => file.path));
const markdown = corpus.files.filter((file) => file.synced && file.kind === 'markdown');

const URL_LINES: ReadonlyArray<readonly [string, string]> = [
  ['https://example.com/a\\\nNext line.', '[https://example.com/a\\\\](<https://example.com/a%5C>)\nNext line.'],
  ['https://example.com/a?k=1\\_2\\_\\_3&t=4~5~6*7*8', '[https://example.com/a?k=1\\\\\\_2\\\\\\_\\\\\\_3&t=4\\~5\\~6\\*7\\*8](<https://example.com/a?k=1%5C_2%5C_%5C_3&t=4~5~6*7*8>)'],
  ['Site:www.example.com, "www.example.com" and [https://example.com].', 'Site:www.example.com, "[www.example.com](<http://www.example.com>)" and \\[[https://example.com](<https://example.com>)\\].'],
];

/** The number of test files the check is split into. */
export const PARTS = 8;

/** The corpus files part `part` (1 to PARTS) checks: every PARTS-th one, starting at that one. */
function partFiles(part: number): typeof markdown {
  return markdown.filter((_, index) => index % PARTS === part - 1);
}

/** Registers the check for part `part` (1 to PARTS). */
export function checkIdempotence(part: number): void {
  const files = partFiles(part);
  describe(`fix is idempotent over the corpus (part ${part} of ${PARTS})`, () => {
    it(`holds for ${files.length} of ${markdown.length} corpus files, each also with bare URLs that end in a backslash, hold inline syntax or sit inside other text`, () => {
      assert.ok(files.length > 0, `part ${part} of ${PARTS} has no corpus files`);
      checkFiles(files);
    });
    // Every part checks this, so it still runs when one part's file is gone.
    it(`has one test file for each of the ${PARTS} parts, so the parts check every corpus file`, () => {
      const partFile = (n: number) => new URL(`./idempotence-${n}.test.ts`, import.meta.url);
      for (let n = 1; n <= PARTS; n += 1) {
        assert.ok(existsSync(partFile(n)), `idempotence-${n}.test.ts is missing`);
        assert.match(readFileSync(partFile(n), 'utf8'), new RegExp(`^checkIdempotence\\(${n}\\);$`, 'm'), `idempotence-${n}.test.ts does not check part ${n}`);
      }
      assert.ok(!existsSync(partFile(PARTS + 1)), `idempotence-${PARTS + 1}.test.ts is past the last part`);
    });
    // One part checks the split itself: the parts are cut from the same list by the same rule.
    if (part === 1) {
      it(`checks each of the ${markdown.length} synced Markdown corpus files in exactly one of the ${PARTS} parts`, () => {
        const checked = Array.from({ length: PARTS }, (_, index) => partFiles(index + 1)).flat().map((file) => file.path);
        assert.equal(new Set(checked).size, checked.length, 'a corpus file is checked by more than one part');
        assert.deepEqual(checked.sort(), markdown.map((file) => file.path).sort());
        assert.ok(markdown.length > 0, 'the corpus has no synced Markdown files');
      });
    }
  });
}

function checkFiles(files: typeof markdown): void {
  for (const file of files) {
    const options = { linkedFileExists: linkedFileCheck(file.path, (target) => paths.has(target)) };
    const source = file.content.toString('utf8');
    const once = fixText(source, options);
    assert.equal(fixText(once, options), once, `${file.path}: a second fix changes nothing`);

    for (const [line, linked] of URL_LINES) {
      const variant = `${source}\n\n${line}\n`;
      const fixed = fixText(variant, options);
      const name = `${file.path} with ${JSON.stringify(line)}`;
      assert.equal(fixText(fixed, options), fixed, `${name}: a second fix changes nothing`);
      // Either fix leaves the file (a lint finding), or the URL becomes one link and nothing grows.
      if (lintText(file.path, variant, options).length === 0) assert.notEqual(fixed, variant, `${name}: fix writes the link`);
      if (fixed !== variant) {
        assert.ok(fixed.endsWith(linked), `${name}: the URL becomes one link`);
        assert.ok(fixed.length <= variant.length + linked.length, `${name}: fix grew ${variant.length} characters to ${fixed.length}`);
        const count = (text: string): Map<string, number> => {
          const counts = new Map<string, number>();
          for (const { rule } of lintText(file.path, text, options)) counts.set(rule, (counts.get(rule) ?? 0) + 1);
          return counts;
        };
        const before = count(variant);
        const added = [...count(fixed)].filter(([rule, n]) => n > (before.get(rule) ?? 0));
        assert.deepEqual(added, [], `${name}: lint finds nothing new after fix`);
      }
    }
  }
}
