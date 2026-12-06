// Inputs at the content limit whose cost once grew with the square of their
// size in lint or fix. Each case runs in a child process with a parent
// timeout, and its time is measured against a parse of the same text, so a
// slow machine scales both.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { fixText, relativeFileBlocksAsLinks } from './fix.ts';
import { lintText } from './lint.ts';
import { parse, sameMarkdown } from './markdown.ts';
import { CONTENT_LIMIT } from './rules.ts';
import { runScaleScript } from '../scale-test-helpers.ts';

const modules = {
  merge: new URL('../merge/merge.ts', import.meta.url),
  rules: new URL('./rules.ts', import.meta.url),
  fix: new URL('./fix.ts', import.meta.url),
  lint: new URL('./lint.ts', import.meta.url),
  markdown: new URL('./markdown.ts', import.meta.url),
  sections: new URL('./sections.ts', import.meta.url),
};

type Timing = { parseMs: number; ms: number; length: number };

/** Builds the text in the child from `build` (`unit` repeated to the limit), then times `run` on it after a parse. */
function timed(build: string, run: string): Timing {
  return runScaleScript<Timing>(modules, `
    const fill = (unit, tail = '') => unit.repeat(Math.floor((rules.CONTENT_LIMIT - 20 - tail.length) / unit.length)) + tail;
    const text = ${build};
    let start = performance.now();
    markdown.parse(text);
    const parseMs = performance.now() - start;
    start = performance.now();
    ${run};
    console.log(JSON.stringify({ parseMs, ms: performance.now() - start, length: text.length }));
  `, 150_000);
}

function report({ parseMs, ms }: Timing): string {
  return `parse ${Math.round(parseMs)} ms, run ${Math.round(ms)} ms`;
}

describe('image labels', () => {
  // A code span in a label holds a bracket Markdown does not count; the label
  // search counted it, so it never closed and read the rest of the document
  // for every label.
  it('keep the full label when escaping literal brackets inside the image', () => {
    const source = '![a [b] c](x.png)\n';
    const fixed = fixText(source);
    assert.equal(fixed, '![a \\[b\\] c](x.png)');
    assert.ok(sameMarkdown(fixed, source));
    assert.deepEqual(lintText('a.md', '![a [b] c][r]\n\n[r]: x.png\n'), []);
  });

  it('stop at the end of the image when a code span holds a bracket', () => {
    const fixed = fixText('![`[`](x.png)\n\n![b](y.png)\n');
    assert.ok(fixed.includes('![b](y.png)'), fixed);
    assert.ok(!fixed.includes('![b](y.png)](x.png)'), fixed);
  });

  it('lint image references whose labels hold a bracket in code, at the content limit, in about the time of a parse', { timeout: 160_000 }, () => {
    const timing = timed(`fill('![\`[\`][r]\\n\\n', '[r]: x.png\\n')`, `lint.lintText('a.md', text)`);
    assert.ok(timing.ms < 2 * timing.parseMs + 2_000, report(timing));
  });

  it('fix inline images whose labels hold a bracket in code, at the content limit, in a few times a parse', { timeout: 160_000 }, () => {
    const timing = timed(`fill('![\`[\`](x.png)\\n\\n')`, `fix.fixText(text)`);
    assert.ok(timing.ms < 4 * timing.parseMs + 2_000, report(timing));
  });
});

describe('image destinations', () => {
  // The URL parser's reading trimmed spaces and controls at the end with an
  // unanchored pattern, so a long run of spaces inside a destination, as
  // written or percent-encoded, cost a rescan from every space.
  it('lint an image whose destination holds spaces to the content limit in about the time of a parse', { timeout: 160_000 }, () => {
    const timing = timed(`'![a](<x' + fill(' ', 'y>)\\n')`, `if (lint.lintText('a.md', text).length !== 0) throw new Error('unexpected findings')`);
    assert.ok(timing.ms < 2 * timing.parseMs + 2_000, report(timing));
  });

  it('lint an image whose destination holds encoded spaces to the content limit in about the time of a parse', { timeout: 160_000 }, () => {
    // Before the fix this took about 100 parses, so the bound leaves less room than the others.
    const timing = timed(`'![a](x' + fill('%20', 'y)\\n')`, `if (lint.lintText('a.md', text).length !== 0) throw new Error('unexpected findings')`);
    assert.ok(timing.ms < 2 * timing.parseMs + 500, report(timing));
  });
});

describe('code spans', () => {
  it('fix a paragraph of 5,000 code spans whose fences shrink in a few times a parse', { timeout: 160_000 }, () => {
    // Every block is searched for a backtick outside text and code, by a walk
    // beside its sorted code spans. Many more spans in one paragraph pass the
    // inline limit, which lint reports as markdown-complexity.
    const timing = timed(`'\`\`c\`\` '.repeat(5_000)`, `fix.fixText(text)`);
    assert.ok(timing.ms < 4 * timing.parseMs + 2_000, report(timing));
  });
});

describe('tables that ending another exposes', () => {
  // A table, a line without a pipe and the next table, with no blank line
  // between them: ending each table exposed the next one, and every round
  // parsed the whole body again.
  const limited = `let limit; try { fix.fixText(text); } catch (error) { limit = error.limit; } if (limit !== 'tables') throw new Error('expected the tables limit, got ' + limit)`;

  it('stop with the tables limit for 3,000 of them in a few times a parse', { timeout: 160_000 }, () => {
    // Four parses of the body and 100,000 characters more: seven parses here.
    const timing = timed(`'| A |\\n| -- |\\ntext\\n'.repeat(3_000)`, limited);
    assert.ok(timing.ms < 10 * timing.parseMs + 2_000, report(timing));
  });

  it('stop with the tables limit at the content limit in a few times a parse', { timeout: 160_000 }, () => {
    const timing = timed(`fill('| A |\\n| -- |\\ntext\\n')`, limited);
    assert.ok(timing.ms < 6 * timing.parseMs + 2_000, report(timing));
  });

  it('end a chain of three of them below text near the content limit', { timeout: 160_000 }, () => {
    const chain = '| A | B |\\n| -- | -- |\\n| 1 | 2 |\\nNote one\\n| C |\\n| -- |\\nNote two\\n| D |\\n| -- |\\nNote three';
    const ended = '| A | B |\\n| -- | -- |\\n| 1 | 2 |\\n\\nNote one\\n\\n| C |\\n| -- |\\n\\nNote two\\n\\n| D |\\n| -- |\\n\\nNote three';
    timed(`fill('Plain words in a paragraph of a long document.\\n\\n', '${chain}')`, `if (!fix.fixText(text).endsWith('${ended}')) throw new Error('the chain did not end')`);
  });

  it('end a chain of ten of them below text near the content limit: later rounds parse from the chain on', { timeout: 160_000 }, () => {
    const timing = timed(`(() => {
      const chain = Array.from({ length: 10 }, (_, n) => '| T' + n + ' |\\n| -- |\\nNote ' + n + '\\n').join('');
      return fill('Plain words in a paragraph of a long document.\\n\\n', chain);
    })()`, `if (!fix.fixText(text).endsWith('| T9 |\\n| -- |\\n\\nNote 9')) throw new Error('the chain did not end')`);
    assert.ok(timing.ms < 6 * timing.parseMs + 2_000, report(timing));
  });
});

describe('space references at the inner edge of marks', () => {
  // Every `**&#32;x**` checked its move by parsing the whole paragraph
  // again, so a long paragraph of them took the square of its length.
  const spans = `'Intro ' + ('word '.repeat(20) + '**&#32;x** ').repeat(1_400)`;

  it('move out of 1,400 marks in one long paragraph in a few times a parse', { timeout: 160_000 }, () => {
    const timing = timed(`${spans} + 'end.'`, `if (fix.fixText(text) !== text.replaceAll('**&#32;x**', ' **x**')) throw new Error('the spaces did not move')`);
    assert.ok(timing.length > 150_000, 'the paragraph is near the content limit');
    assert.ok(timing.ms < 10 * timing.parseMs + 2_000, report(timing));
  });

  it('check the same edits of a paragraph near the content limit once, however often the writer is tried again', { timeout: 160_000 }, () => {
    // The italic changes its marks and the backtick in a destination keeps fences: the
    // writer writes the paragraph again for each, and the bold after it for the escapes.
    const build = `'Intro a&#32;b _italic_ ' + 'word '.repeat(46_000) + 'end. [Reference](https://example.test/a\`b)\\n\\ncost**~$5**\\n'`;
    const timing = timed(build, `if (!fix.fixText(text).startsWith('Intro a b *italic* word')) throw new Error('the space did not move')`);
    assert.ok(timing.length > 230_000, 'the paragraph is near the content limit');
  });

  it('stop with the space-checks limit when they must be checked one by one, within a bound', { timeout: 160_000 }, () => {
    // The first reference would make a hard line break, so the moves are not
    // kept together. The budget is eight readings of the body and 1,000,000
    // characters more, each check costing about a parse of the paragraph.
    const limited = `let limit; try { fix.fixText(text); } catch (error) { limit = error.limit; } if (limit !== 'space-checks') throw new Error('expected the space-checks limit, got ' + limit)`;
    const timing = timed(`'a&#32;&#32;\\nb ' + ${spans} + 'end.'`, limited);
    assert.ok(timing.ms < 30 * timing.parseMs + 2_000, report(timing));
  });
});

describe('file blocks', () => {
  it('join each file block onto its item line', () => {
    assert.equal(relativeFileBlocksAsLinks('-\n  [a](a.pdf)\n-\n  [b](b.pdf)\n\ntext\n'), '- [a](a.pdf)\n- [b](b.pdf)\n\ntext\n');
    assert.equal(relativeFileBlocksAsLinks('> - \t\r\n>   [a](a.pdf)'), '> - [a](a.pdf)');
  });

  it('handles long padding before CR and CRLF within a bound', () => {
    const result = runScaleScript<{ unchanged: boolean; joined: boolean; elapsedMs: number }>({ fix: modules.fix, markdown: modules.markdown }, `
      const padding = '-' + ' '.repeat(100_000);
      const link = '[a](a.pdf)';
      const bareCr = padding + '\\r  ' + link;
      const paragraph = markdown.parse(bareCr).children[0]?.children[0]?.children[0];
      if (paragraph?.type !== 'paragraph' || paragraph.children[0]?.type !== 'link') {
        throw new Error('expected a list item with an attachment link');
      }
      const start = performance.now();
      const unchanged = fix.relativeFileBlocksAsLinks(bareCr) === bareCr;
      const elapsedMs = performance.now() - start;
      const joined = fix.relativeFileBlocksAsLinks(padding + '\\r\\n  ' + link) === '- ' + link;
      console.log(JSON.stringify({ unchanged, joined, elapsedMs }));
    `, 10_000);
    assert.equal(result.unchanged, true);
    assert.equal(result.joined, true);
    assert.ok(result.elapsedMs < 1_000, `File block scan took ${result.elapsedMs} ms`);
  });
});

describe('nested quotes', () => {
  it('keep the space on a blank code line of the quote that holds the code, at every depth', () => {
    const text = '> ```\n> a\n>\n> b\n> ```\n>\n> > ```\n> > c\n> >\n> > d\n> > ```\n';
    const fixed = fixText(text);
    assert.equal(fixed, '> ```\n> a\n> \n> b\n> ```\n>\n> > ```\n> > c\n> > \n> > d\n> > ```');
    assert.ok(sameMarkdown(fixed, text));
  });

  // Every quote level parsed its written content again to find its code lines.
  it('holding a code block at each of 30 levels are fixed at the content limit in a few times a parse', { timeout: 160_000 }, () => {
    const timing = timed(`(() => {
      let head = '';
      for (let depth = 1; depth <= 30; depth++) head += '> '.repeat(depth) + '\`\`\`\\n' + '> '.repeat(depth) + '\`\`\`\\n';
      const line = '> '.repeat(30) + 'x\\n';
      return head + line.repeat(Math.floor((rules.CONTENT_LIMIT - 20 - head.length) / line.length));
    })()`, `fix.fixText(text)`);
    assert.ok(timing.ms < 4 * timing.parseMs + 2_000, report(timing));
  });

  // Its fence once took the longest run from every run passed as an argument.
  it('holding a code block of backtick runs up to the content limit are fixed with a fence longer than the longest run', () => {
    const prefix = '> '.repeat(100);
    const tail = '`````';
    const runs = '`a'.repeat(Math.floor((CONTENT_LIMIT - 4 * prefix.length - tail.length - 20) / 2));
    const text = `${prefix}~~~\n${prefix}${runs}${tail}\n${prefix}~~~\n`;
    assert.ok(text.length > CONTENT_LIMIT - 1_000);
    assert.equal(fixText(text), `${prefix}\`\`\`\`\`\`\n${prefix}${runs}${tail}\n${prefix}\`\`\`\`\`\``);
  });
});

describe('section lines', () => {
  // Each `>>>` line was added to its container's group by copying the
  // group, and the edits that write them were each applied to the whole text.
  it('in one quote up to the content limit are linted in a bounded multiple of a parse', { timeout: 160_000 }, () => {
    const timing = timed(`fill('>>>\\n')`, `lint.lintText('a.md', text)`);
    assert.ok(timing.ms < 20 * timing.parseMs + 10_000, report(timing));
  });

  // Each closing `>>>` line searched all the open `+++` sections, and each
  // `+++` line was checked against every `>>>` title.
  it('closing among many open `+++` sections up to the content limit are written in a bounded multiple of a parse', { timeout: 160_000 }, () => {
    const timing = timed(`(() => {
      const head = '+++ t\\n\\n'.repeat(Math.floor(rules.CONTENT_LIMIT / 2 / '+++ t\\n\\n'.length));
      const unit = '>>> a\\n\\n>>>\\n\\n';
      return head + unit.repeat(Math.floor((rules.CONTENT_LIMIT - 20 - head.length) / unit.length));
    })()`, `sections.sectionOpenersAsLinear(text)`);
    assert.ok(timing.ms < 6 * timing.parseMs + 2_000, report(timing));
  });

  it('opening many sections up to the content limit are linted and written as Linear writes them', { timeout: 160_000 }, () => {
    const result = runScaleScript<{ count: number; rules: string[]; written: boolean }>(modules, `
      const count = Math.floor((rules.CONTENT_LIMIT - 20) / '>>> x\\n\\n'.length);
      const text = '>>> x\\n\\n'.repeat(count);
      const fixed = fix.fixText(text);
      const written = fixed === '+++ x\\n\\n'.repeat(count) + '+++\\n\\n'.repeat(count - 1) + '+++';
      console.log(JSON.stringify({ count, rules: lint.lintText('a.md', text).map(({ rule }) => rule), written }));
    `, 150_000);
    assert.ok(result.count > 35_000, 'many section lines');
    assert.deepEqual(result.rules, []);
    assert.ok(result.written);
  });
});

describe('lazy continuation lines', () => {
  // Lines that continue a paragraph in a quote or list item without its
  // prefix: the parser walked back over the paragraph for each of them.
  it('keep the trees of quotes and list items with lazy lines', () => {
    const texts = [
      '- a\nb\nc\n',
      '> a\nb\n> c\nd\n',
      '1. a\n   b\nc\n\n   d\n',
      '> - a\nb\n\n> 1. c\n>    d\ne\n',
      '> ```\n> a\nb\n',
      '- a\n' + 'b\n'.repeat(2_000),
      '> a\n' + '> b\nc\n'.repeat(1_000),
    ];
    for (const text of texts) {
      assert.deepEqual(parse(text), fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }), JSON.stringify(text.slice(0, 40)));
    }
  });

  // The walk stops at the open paragraph, so only its own events count, not
  // the blocks before it in the same quote or item.
  it('in many short paragraphs of one long quote or list item are accepted', () => {
    const fence = '```';
    const texts = [
      '> p\n> q\nlazy\n>\n'.repeat(12_000),
      '1. a\n\n' + '   p\n  lazy\n\n'.repeat(15_000),
      `- intro\n\n  ${fence}\n${'  a\n'.repeat(15_000)}  ${fence}\n\n${'  first\nsecond\n\n'.repeat(700)}`,
      `- intro\n\n  ${fence}\n${'  a\n'.repeat(15_000)}  ${fence}\n\n${'  first\nsecond\n\n'.repeat(321)}  first\nsecond\n`,
    ];
    for (const text of texts) assert.deepEqual(lintText('a.md', text), [], JSON.stringify(text.slice(0, 20)));
  });

  it('up to the content limit are linted, fixed and merged within a bound', { timeout: 70_000 }, () => {
    const result = runScaleScript<{ rules: string[][]; fixed: boolean; merge: string }>(modules, `
      const fill = (head, unit) => head + unit.repeat(Math.floor((rules.CONTENT_LIMIT - 20 - head.length) / unit.length));
      const texts = [fill('- a\\n', 'b\\n'), fill('> a\\n', '    b\\n'), fill('- a\\n', '  b\\nc\\n'), fill('> - > 1. a\\n', 'b\\n')];
      const lints = texts.map((text) => lint.lintText('a.md', text).map(({ rule }) => rule));
      const fixed = texts.every((text) => fix.fixText(text) === text);
      const merged = await merge.mergeMarkdown(texts[0], 'x\\n\\n' + texts[0], texts[0] + '\\ny\\n').then(() => 'merged', (error) => error.message);
      console.log(JSON.stringify({ rules: lints, fixed, merge: merged }));
    `, 60_000);
    assert.deepEqual(result, { rules: Array(4).fill(['markdown-complexity']), fixed: true, merge: 'Markdown exceeds the lazy limit.' });
  });
});
