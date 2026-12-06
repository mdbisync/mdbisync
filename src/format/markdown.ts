// Parsing helpers for the format module: the Markdown tree with source
// positions, and the split between front matter and the body.

import { isDeepStrictEqual } from 'node:util';
import type { List, ListItem, Nodes, Paragraph, Parent, PhrasingContent, Root, Text, Table, TableRow } from 'mdast';
import { fromMarkdown, type Extension, type Transform } from 'mdast-util-from-markdown';
import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { EditMap } from 'micromark-util-edit-map';
import { normalizeUri } from 'micromark-util-sanitize-uri';
import { posix } from 'node:path';
import { domainToASCII } from 'node:url';
import { bareDomains, httpUrlEnd } from './bare-domain.ts';
import { emojiShortcodes, escaped, sameFlanking } from './shortcodes.ts';

type ParserEvent = Parameters<EditMap['consume']>[0][number];

/**
 * The parser applies the edits of each container it closes, such as a block
 * quote that a blank line ends, to the whole event list of the document:
 * `EditMap.consume` copies every event before the first edit and pushes it
 * back. A document of many separate block quotes then takes time that grows
 * with the square of its length, minutes at `CONTENT_LIMIT`.
 *
 * Loading this module replaces `consume` for every parse in the process, not
 * only `parse`. The replacement applies the same edits and gives the same
 * list, but leaves the events before the first edit where they are, so each
 * close costs only the events after it. It is written for
 * micromark-util-edit-map 1.0.0, the version pinned in `package.json`;
 * `markdown.test.ts` checks that pin, that the parser imports this copy, and
 * that the result equals the original's.
 */
EditMap.prototype.consume = function consume(this: EditMap, events: ParserEvent[]): undefined {
  this.map.sort((a, b) => a[0] - b[0]);
  // From the last edit back: keep what follows each edit, then its additions.
  const pieces: ParserEvent[][] = [];
  for (let index = this.map.length - 1; index >= 0; index--) {
    const [at, remove, add] = this.map[index]!;
    pieces.push(events.slice(at + remove), add);
    events.length = at;
  }
  for (let piece = pieces.pop(); piece !== undefined; piece = pieces.pop()) {
    for (const event of piece) events.push(event);
  }
  this.map.length = 0;
  this.index.clear();
};

/** A file split into the part that never goes to Linear and the body that does. */
export interface SplitFile {
  /** Byte order mark, front matter and the blank lines after it; kept as they are. */
  readonly head: string;
  readonly body: string;
}

const BOM = '﻿';
// A leading `---` line, any lines, and a closing `---` line.
const FRONT_MATTER = /^---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/;
const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/;

/**
 * Splits off what the sync never sends to Linear: front matter and
 * the blank lines after it. A byte order mark is kept with the head too.
 */
export function splitFile(text: string): SplitFile {
  const bom = text.startsWith(BOM) ? BOM : '';
  const rest = text.slice(bom.length);
  const match = FRONT_MATTER.exec(rest);
  if (!match) return { head: bom, body: rest };
  const afterBlock = rest.slice(match[0].length);
  const blank = LEADING_BLANK_LINES.exec(afterBlock)?.[0] ?? '';
  return { head: bom + match[0] + blank, body: afterBlock.slice(blank.length) };
}

/**
 * Joins a head and a body so that `splitFile` gives the body back as the
 * body. Linear spells a thematic break `---`, so a body that opens with one
 * and has another later would read as front matter under a head without
 * its own block: that text would stop going to Linear, and in a folder's
 * `README.md` it would become the folder's annotation. Such a body opens
 * with `***` instead, the same rule in Markdown, which Linear reads back
 * as `---` and `sameMarkdown` takes as no change.
 */
export function joinFile(head: string, body: string): string {
  if (FRONT_MATTER.test(head.startsWith(BOM) ? head.slice(BOM.length) : head)) {
    // A file that ends right after its closing fence needs a line break before the body, in the head's own style.
    if (body === '' || head.endsWith('\n')) return head + body;
    return head + (head.includes('\r\n') ? '\r\n' : '\n') + body;
  }
  // Without a block of its own the head is empty or a byte order mark: read the text as `splitFile` does.
  const text = head + body;
  const at = text.startsWith(BOM) ? BOM.length : 0;
  if (!FRONT_MATTER.test(text.slice(at))) return text;
  return text.slice(0, at) + '***' + text.slice(at + '---'.length);
}

/** Number of line breaks in a text: the line offset of what follows it. */
export function lineCount(text: string): number {
  let count = 0;
  for (const char of text) if (char === '\n') count++;
  return count;
}

// Keep downstream renderers and structural comparisons within a safe depth,
// and cap work even for a shallow document with many small nodes.
export const MARKDOWN_MAX_DEPTH = 128;
export const MARKDOWN_MAX_NODES = 500_000;

/**
 * The parser's inline step can take time that grows with the square of an
 * inline run (a paragraph, heading or table cell): from each place where
 * the run's text can split (inline punctuation, a line break, the start of
 * a word) some of its steps walk back over the run's tokens so far (a `]`
 * looking for its opener, an autolink check for an unclosed `[`), and the
 * text between other constructs is merged with one array splice of the
 * run's tokens each.
 * `parse` adds up the run's tokens so far at every such place and refuses
 * the body over this budget, which ordinary documents stay far below.
 */
export const INLINE_WORK_LIMIT = 250_000_000;

/**
 * For every lazy line (a line that continues a paragraph in a block quote
 * or list item without the container's prefix), the parser's document step
 * walks back over the events of the open container's blocks (the flow) to
 * the latest token that spans the line's start, usually the paragraph's own
 * (micromark 4.0.3, `writeToChild` in `lib/initialize/document.js`). A list
 * item followed by many lazy lines then takes time that grows with the
 * square of their number, tens of minutes at `CONTENT_LIMIT`. The walk sits
 * inside a closure of the document tokenizer, so it cannot be replaced the
 * way `EditMap.consume` is. `parse` adds up, over the document's lazy lines,
 * the most that walk can visit, and refuses the body over this budget. An
 * ordinary document stays far below it: for a lazy line inside a paragraph
 * that is that paragraph's events so far, and such paragraphs are short.
 */
export const LAZY_WORK_LIMIT = 20_000_000;

export class MarkdownLimitError extends Error {
  readonly limit: 'depth' | 'nodes' | 'inline' | 'lazy' | 'widening' | 'merge-marker' | 'merge-output' | 'tables' | 'space-checks' | 'nested-list-definitions';
  constructor(limit: MarkdownLimitError['limit']) {
    super(`Markdown exceeds the ${limit} limit.`);
    this.name = 'MarkdownLimitError';
    this.limit = limit;
  }
}

export function parse(body: string, mdastExtensions: Extension[] = [], linearDomains = false, extraSyntax: MicromarkExtension[] = []): Root {
  // GFM's tree transforms (its search for bare URLs inside text) run here,
  // after the parse, so the nodes they make get source positions.
  const gfmExtensions = gfmFromMarkdown();
  const transforms = gfmExtensions.flatMap((extension) => extension.transforms ?? []);
  const untransformed = gfmExtensions.map(({ transforms: _transforms, ...extension }) => extension);
  // Linear uses double tildes for strikethrough. A single tilde remains
  // literal when shortening an autolink exposes it to the inline parser.
  const syntax = gfm({ singleTilde: !linearDomains });
  if (linearDomains && syntax.text) {
    // Treat www. like any other bare host in Linear mode. Prevent the
    // tokenizer from splitting the source of an unsupported www. name.
    for (const code of [87, 119]) {
      const constructs = syntax.text[code];
      if (Array.isArray(constructs)) syntax.text[code] = constructs.filter((construct) => construct.name !== 'wwwAutolink');
    }
  }
  // The parser counts source offsets after one leading BOM.
  const source = body.startsWith('\uFEFF') ? body.slice(1) : body;
  const literals = new WeakMap<Text, LiteralText>();
  const placement = TEXT_LINK_HINT.test(source) ? [literalText(literals)] : [];
  const tree = fromMarkdown(body, { extensions: [syntax, ...extraSyntax, inlineBudget(), indentedCodeEnds(), lazyBudget()], mdastExtensions: [...untransformed, ...placement, ...mdastExtensions] });
  taskChecksBelowMarkerLines(tree, source);
  placeTextLinks(tree, source, transforms, linearDomains, literals);
  if (linearDomains && /https?:\/\//i.test(source)) placeLinearHttpEnds(tree, source);
  if (linearDomains && BARE_DOMAIN_HINT.test(source)) placeLinearDomains(tree, source);
  if (linearDomains && source.includes(')*** ')) placeLinkedBoldItalicSuffixes(tree, source);
  // Validate before returning the tree to any recursive renderer or comparer.
  visit(tree, () => {});
  return tree;
}

/** A spaced bold italic suffix immediately after a marked link. */
export const LINKED_BOLD_ITALIC_SUFFIX = /^\*{3}( (?:\\[^\r\n]|[^*\\\r\n])+)\*{3}(?!\*)/;

/** Linear can write a leading space inside the bold italic text immediately after a marked link. */
function placeLinkedBoldItalicSuffixes(tree: Root, source: string): void {
  const points = new PointIndex(source);
  visit(tree, (node) => {
    if (!('children' in node)) return;
    node.children = (node.children as Nodes[]).flatMap((text, index, children): Nodes[] => {
      const link = children[index - 1];
      if (link?.type !== 'link' || link.position === undefined || link.children.length !== 1
        || link.children[0]?.type !== 'emphasis' || link.children[0].children.length !== 1
        || link.children[0].children[0]?.type !== 'strong') return [text];
      if (text.type !== 'text' || text.position === undefined || end(link) !== start(text)) return [text];
      const from = start(text);
      if (!text.value.startsWith('*** ')) return [text];
      const match = LINKED_BOLD_ITALIC_SUFFIX.exec(source.slice(from, end(text)));
      if (!match) return [text];
      const decoded = decodeTextLiteral(match[0]);
      if (!text.value.startsWith(decoded)) return [text];
      const to = from + match[0].length;
      const position = (start: number, end: number) => ({ start: points.at(start), end: points.at(end) });
      const marked: Nodes = {
        type: 'emphasis', position: position(from, to), children: [{
          type: 'strong', position: position(from + 1, to - 1),
          children: [{ type: 'text', value: decodeTextLiteral(match[1]!), position: position(from + 3, to - 3) }],
        }],
      };
      if (to === end(text)) return [marked];
      return [marked, { ...text, value: text.value.slice(decoded.length), position: { ...text.position, start: points.at(to) } }];
    }) as Parent['children'];
  });
}

/** Adjust GFM's bare HTTP links without crossing any parsed inline markup. */
function placeLinearHttpEnds(tree: Root, source: string): void {
  const points = new PointIndex(source);
  visit(tree, (node) => {
    if (!('children' in node)) return;
    const children = node.children as Nodes[];
    const adjusted: Nodes[] = [];
    for (let index = 0; index < children.length; index++) {
      const link = children[index]!;
      adjusted.push(link);
      if (link.type !== 'link' || link.position === undefined || !/^https?:\/\//i.test(link.url)) continue;
      const from = start(link);
      if (!/[hH]/.test(source[from] ?? '')) continue;
      const originalEnd = end(link);
      const raw = source.slice(from, originalEnd);
      const next = children[index + 1];
      const following = next?.type === 'text' && next.position !== undefined && start(next) === originalEnd ? next : undefined;
      const suffix = following === undefined ? ''
        : /^[_.~:#?!,;)\]}'"]+/.exec(source.slice(originalEnd, end(following)))?.[0] ?? '';
      const candidate = raw + suffix;
      if (!/^https?:\/\/[^/?#]+[/?#]/i.test(candidate)) {
        if (source[from - 1] !== '[' && following?.value.startsWith('_') && /^\\?_/.test(source.slice(originalEnd, originalEnd + 2))) {
          // An underscore attached directly to the host prevents Linear from linking it.
          adjusted[adjusted.length - 1] = {
            type: 'text', value: decodeTextLiteral(raw.replace(/\\$/, '')) + following.value,
            position: { start: link.position.start, end: following.position!.end },
          };
          index++;
        }
        continue;
      }
      const length = httpUrlEnd(candidate);
      const written = candidate.slice(0, length);
      if (length === raw.length && !/[\[\]]/.test(written)) continue;
      const to = from + length;
      const consumed = to > originalEnd ? decodeTextLiteral(source.slice(originalEnd, to)) : '';
      if (consumed !== '' && !following?.value.startsWith(consumed)) continue;
      const url = normalizeUri(written).replace(/\[/g, '%5B').replace(/\]/g, '%5D');
      const position = { start: link.position.start, end: points.at(to) };
      adjusted[adjusted.length - 1] = { ...link, url, position, children: [{ type: 'text', value: written, position }] };
      if (to < originalEnd) {
        const remainder = decodeTextLiteral(source.slice(to, originalEnd));
        adjusted.push({ type: 'text', value: remainder, position: { start: position.end, end: link.position.end } });
      } else if (to > originalEnd && following !== undefined) {
        index++;
        if (consumed.length < following.value.length) {
          adjusted.push({ ...following, value: following.value.slice(consumed.length), position: { ...following.position!, start: position.end } });
        }
      }
    }
    node.children = adjusted as Parent['children'];
  });
}

function placeLinearDomains(tree: Root, source: string): void {
  const points = new PointIndex(source);
  visit(tree, (node, ancestors) => {
    if (!('children' in node) || node.type === 'link' || node.type === 'linkReference'
      || ancestors.some((ancestor) => ancestor.type === 'link' || ancestor.type === 'linkReference')) return;
    let demoted = false;
    const children = (node.children as Nodes[]).map((child, index, parts): Nodes => {
      if (child.type !== 'link' || child.position === undefined || !child.url.startsWith('mailto:')) return child;
      const opening = source[start(child)];
      if (opening === '[' || opening === '<') return child;
      if (!insideBareDomain(parts[index - 1], child, source)) return child;
      const raw = source.slice(start(child), end(child));
      demoted = true;
      return { type: 'text', value: decodeTextLiteral(raw), position: child.position };
    });
    node.children = (demoted ? joinUnlinkedText(children) : children)
      .flatMap((child) => child.type === 'text' && child.position !== undefined ? linkBareDomains(child, source, points) : [child]) as Parent['children'];
  });
}

/** A bare address can include an email that GFM identified separately. */
function insideBareDomain(before: Nodes | undefined, link: Nodes, source: string): boolean {
  if (before?.type !== 'text' || before.position === undefined || end(before) !== start(link) || !/[/?#]/.test(before.value)) return false;
  const raw = source.slice(start(before), end(link));
  const boundary = start(link) - start(before);
  for (const { from, to } of bareDomains(raw)) {
    if (from < boundary && to === raw.length) return true;
  }
  return false;
}

/** Join adjoining text after an email becomes part of a bare address. */
function joinUnlinkedText(children: Nodes[]): Nodes[] {
  const joined: Nodes[] = [];
  let run: Text[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const first = run[0]!;
    const last = run.at(-1)!;
    const value = run.map((text) => text.value).join('');
    joined.push({ type: 'text', value, position: { start: first.position!.start, end: last.position!.end } });
    run = [];
  };
  for (const child of children) {
    if (child.type === 'text' && child.position !== undefined) {
      const previous = run.at(-1);
      if (previous && end(previous) !== start(child)) flush();
      run.push(child);
    } else {
      flush();
      joined.push(child);
    }
  }
  flush();
  return joined;
}

/** What the bare-URL search can find in a text: a URL with a scheme, `www.`, or an email address. */
const TEXT_LINK_HINT = /https?:\/\/|www\.|@/i;
const BARE_DOMAIN_HINT = /[\p{L}\p{M}\p{N}\p{Extended_Pictographic}]\.[\p{L}\p{M}\p{N}]/u;

/**
 * Runs `transforms`, the GFM search for bare URLs that the parser did not
 * link (`"www.example.com"` in quotes, `[https://example.com]`), on each text
 * node, and gives the links it makes and the text around them the source
 * offsets they come from. The writer copies text by those offsets; the search
 * itself leaves its nodes without positions. A link that cannot be placed for
 * certain (its URL spelled with an escape or a character reference) keeps its
 * nodes without positions, and lint reports it (`unplaced-link`).
 *
 * The search works on one text node at a time, never inside a link, so
 * running it per node gives the tree it gives on the whole document; text
 * nodes next to each other are merged.
 */
function placeTextLinks(tree: Root, source: string, transforms: readonly Transform[], linearDomains: boolean, literals: WeakMap<Text, LiteralText>): void {
  if (transforms.length === 0) return;
  const found = new Map<Parent, Text[]>();
  visit(tree, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type !== 'text' || parent === undefined || !('children' in parent) || !TEXT_LINK_HINT.test(node.value)) return;
    if (ancestors.some((ancestor) => ancestor.type === 'link' || ancestor.type === 'linkReference')) return;
    const texts = found.get(parent);
    if (texts === undefined) found.set(parent, [node]);
    else texts.push(node);
  });
  if (found.size === 0) return;
  for (const [parent, texts] of found) {
    const replaced = new Map<Nodes, PhrasingContent[]>();
    for (const node of texts) {
      const paragraph: Paragraph = { type: 'paragraph', children: [{ type: 'text', value: node.value }] };
      for (const transform of transforms) transform({ type: 'root', children: [paragraph] });
      const parts = mergedText(linearDomains ? paragraph.children.flatMap((part) => {
        if (part.type === 'link' && /^http:\/\/www\./i.test(part.url) && part.children[0]?.type === 'text' && /^www\./i.test(part.children[0].value)) {
          return part.children;
        }
        return [part];
      }) : paragraph.children);
      if (parts.length === 1 && parts[0]!.type === 'text') continue;
      placeParts(parts, node, source, literals.get(node));
      replaced.set(node, parts);
    }
    if (replaced.size > 0) parent.children = parent.children.flatMap((child) => replaced.get(child) ?? [child]) as Parent['children'];
  }
}

function linkBareDomains(text: Text, source: string, points: PointIndex): PhrasingContent[] {
  if (!BARE_DOMAIN_HINT.test(text.value)) return [text];
  const offset = start(text);
  const raw = source.slice(offset, end(text));
  const position = (from: number, to: number) => ({ start: points.at(offset + from), end: points.at(offset + to) });
  const parts: PhrasingContent[] = [];
  const rawRanges: Array<{ from: number; to: number }> = [];
  let at = 0;
  let decoded = '';
  const addText = (from: number, to: number) => {
    const value = decodeTextLiteral(raw.slice(from, to));
    decoded += value;
    parts.push({ type: 'text', value, position: position(from, to) });
  };
  for (const { from, to, url } of bareDomains(raw)) {
    // The end of a character reference can split a word in the source.
    if (raw[from - 1] === ';' && /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});$/.test(raw.slice(Math.max(0, from - 34), from))) continue;
    if (from > at) addText(at, from);
    const value = raw.slice(from, to);
    const range = position(from, to);
    decoded += value;
    parts.push({ type: 'link', url, title: null, position: range, children: [{ type: 'text', value, position: range }] });
    rawRanges.push({ from, to });
    at = to;
  }
  if (at === 0) return [text];
  if (at < raw.length) addText(at, raw.length);
  if (decoded === text.value) return parts;

  // Continuation prefixes can appear between the node's source endpoints.
  // Pair the literal domains in source order with those in the logical text.
  const valueRanges = [...bareDomains(text.value)];
  if (valueRanges.length !== rawRanges.length) return [text];
  const logical: PhrasingContent[] = [];
  at = 0;
  let sourceAt = 0;
  for (const [index, { from, to, url }] of valueRanges.entries()) {
    const { from: rawFrom, to: rawTo } = rawRanges[index]!;
    const value = text.value.slice(from, to);
    if (raw.slice(rawFrom, rawTo) !== value) return [text];
    if (from > at) logical.push({ type: 'text', value: text.value.slice(at, from), position: position(sourceAt, rawFrom) });
    const range = position(rawFrom, rawTo);
    logical.push({ type: 'link', url, title: null, position: range, children: [{ type: 'text', value, position: range }] });
    at = to;
    sourceAt = rawTo;
  }
  if (at < text.value.length) logical.push({ type: 'text', value: text.value.slice(at), position: position(sourceAt, raw.length) });
  return logical;
}

/** Adjacent text nodes as one: the search can return a URL's trailing punctuation as a text node of its own. */
function mergedText(nodes: readonly PhrasingContent[]): PhrasingContent[] {
  const merged: PhrasingContent[] = [];
  for (const node of nodes) {
    const last = merged.at(-1);
    if (node.type === 'text' && last?.type === 'text') last.value += node.value;
    else merged.push(node);
  }
  return merged;
}

/** A backslash escape or a character reference: source that can read as other characters. */
const DECODED = /\\[!-/:-@[-`{-~]|&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|([A-Za-z][A-Za-z0-9]{1,31}));/g;

/** Decode the source between domains. The parser's text value checks the result. */
function decodeTextLiteral(raw: string): string {
  return raw.replace(DECODED, (reference: string, name: string | undefined) => {
    if (reference[0] === '\\') return reference[1]!;
    if (name !== undefined) return decodeNamedCharacterReference(name) || reference;
    const hex = reference[2]?.toLowerCase() === 'x';
    const point = Number.parseInt(reference.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return point > 0 && point <= 0x10FFFF ? String.fromCodePoint(point) : reference;
  });
}

/**
 * Gives `parts`, the search's split of `text`, the source offsets they come
 * from, or leaves them all without positions when that is not certain.
 *
 * Both the parts and the spans advance in value order. A link must fit in a
 * literal span and match the source there. Gaps in the spans are decoded
 * text or line endings, which never give a link a literal source range.
 */
function placeParts(parts: PhrasingContent[], text: Text, source: string, literal: LiteralText | undefined): void {
  if (text.position === undefined || literal === undefined) return;
  const { spans } = literal;
  const positions: NonNullable<Text['position']>[] = [];
  let spanIndex = 0;
  // Both GFM and the task-check correction can trim literal text from
  // the start of a paragraph after the parser has recorded its spans.
  let valueAt = start(text) - literal.start;
  for (const part of parts) {
    if (part.type === 'text') {
      valueAt += part.value.length;
      continue;
    }
    if (part.type !== 'link' || part.children.length !== 1 || part.children[0]!.type !== 'text') return;
    const label = part.children[0].value;
    const valueEnd = valueAt + label.length;
    while (spans[spanIndex] !== undefined && spans[spanIndex]!.to <= valueAt) spanIndex++;
    const span = spans[spanIndex];
    if (span === undefined || valueAt < span.from || valueEnd > span.to) return;
    const { line, column, offset } = span.point;
    const within = valueAt - span.from;
    if (!source.startsWith(label, offset + within)) return;
    positions.push({
      start: { line, column: column + within, offset: offset + within },
      end: { line, column: column + within + label.length, offset: offset + within + label.length },
    });
    valueAt = valueEnd;
  }
  let link = 0;
  let at = text.position.start;
  for (const part of parts) {
    if (part.type === 'link') {
      const position = positions[link++]!;
      part.position = position;
      part.children[0]!.position = position;
      at = position.end;
      continue;
    }
    const next = positions[link]?.start ?? text.position.end;
    part.position = { start: at, end: next };
    at = next;
  }
}

interface LiteralSpan {
  from: number;
  to: number;
  point: { line: number; column: number; offset: number };
}

interface LiteralText {
  start: number;
  spans: LiteralSpan[];
}

/** Record the literal parts of each text node as the compiler appends them. */
function literalText(literals: WeakMap<Text, LiteralText>): Extension {
  return { afterExit(token) {
    if (token.type !== 'data' || token.start.line !== token.end.line) return;
    const parent = this.stack.at(-1);
    if (parent === undefined || !('children' in parent)) return;
    const text = parent.children.at(-1);
    if (text?.type !== 'text' || text.position?.end.offset !== token.end.offset) return;
    const { line, column, offset } = token.end;
    const to = text.value.length;
    // A tab partly consumed by indentation can leave virtual spaces at the
    // start of the token. Only the suffix backed by source offsets is literal.
    const length = Math.min(this.sliceSerialize(token).length, offset - token.start.offset);
    if (length === 0) return;
    const point = { line, column: column - length, offset: offset - length };
    const literal = literals.get(text);
    const previous = literal?.spans.at(-1);
    if (previous !== undefined && previous.to === to - length && previous.point.line === line
      && previous.point.offset + previous.to - previous.from === point.offset) {
      previous.to = to;
    } else {
      const span = { from: to - length, to, point };
      if (literal === undefined) literals.set(text, { start: start(text), spans: [span] });
      else literal.spans.push(span);
    }
  } };
}

type Point = NonNullable<Text['position']>['start'];

/** Line and column of source offsets, as the parser counts them: a line ends at CR LF, CR or LF. */
class PointIndex {
  private readonly lineStarts: number[] = [0];

  constructor(source: string) {
    for (const match of source.matchAll(/\r\n?|\n/g)) this.lineStarts.push(match.index + match[0].length);
  }

  at(offset: number): Point {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.lineStarts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - this.lineStarts[low]! + 1, offset };
  }
}

// Parser extension types, from the GFM extension's own.
export type MicromarkExtension = ReturnType<typeof gfm>;
type Construct = Exclude<NonNullable<MicromarkExtension['text']>[number], unknown[] | undefined | null>;
type TokenizeContext = ThisParameterType<NonNullable<Construct['previous']>>;

const isAsciiAlphanumeric = (code: number | null): boolean =>
  code !== null && ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122));
// Where a run's text can split: inline punctuation (`! & * < [ \\ ] _ \` ~`) and
// line breaks (the parser's codes -5 to -3), and the characters an email,
// www or protocol autolink can start with, at the start of a word.
const SPLIT_CODES = [33, 38, 42, 60, 91, 92, 93, 95, 96, 126, -5, -4, -3];
const WORD_CODES = [43, 45, 46];
for (let code = 48; code <= 122; code++) if (isAsciiAlphanumeric(code)) WORD_CODES.push(code);

/**
 * A parser extension that counts the inline work of one parse and throws
 * `MarkdownLimitError` past `INLINE_WORK_LIMIT`. It only watches: its guard
 * runs before the other constructs at each place a run can split, adds the
 * run's tokens so far, and declines, so the parse itself is unchanged.
 */
function inlineBudget(): MicromarkExtension {
  let work = 0;
  // Runs with a `[`: only there can an autolink check walk back further than its previous one.
  const bracketed = new WeakSet<TokenizeContext>();
  const count = function (this: TokenizeContext): boolean {
    work += this.events.length;
    if (work > INLINE_WORK_LIMIT) throw new MarkdownLimitError('inline');
    return false;
  };
  const split: Construct = { name: 'inlineBudget', tokenize: (_effects, _ok, nok) => nok, previous: count };
  const bracket: Construct = {
    ...split,
    previous(this: TokenizeContext): boolean {
      bracketed.add(this);
      return count.call(this);
    },
  };
  const word: Construct = {
    ...split,
    previous(this: TokenizeContext, previous: number | null): boolean {
      return bracketed.has(this) && !isAsciiAlphanumeric(previous) ? count.call(this) : false;
    },
  };
  const text: Record<number, Construct> = {};
  for (const code of SPLIT_CODES) text[code] = split;
  for (const code of WORD_CODES) text[code] = word;
  text[91] = bracket;
  return { text };
}

type Parser = TokenizeContext['parser'];

/**
 * A parser extension that lets indented code end like any other block that
 * is not a paragraph. micromark reads the block after indented code as if it
 * interrupted a paragraph, even after blank lines, so an ordered list that
 * starts above 1 or an empty item there was text (`    code` / `2. b`).
 * CommonMark and Linear read a list. The document step reads that state
 * from the flow's construct still open (indented code waits for its next
 * line) unless the flow carries micromark's own flag for a block that may
 * be interrupted, which this construct sets while the code runs. It wraps
 * micromark's indented code construct, so it reads the same code.
 */
function indentedCodeEnds(): MicromarkExtension {
  const construct: Construct = {
    name: 'indentedCodeEnds',
    tokenize(this: TokenizeContext, effects, ok, nok) {
      const code = [this.parser.constructs.flowInitial?.[32]].flat().find((candidate) => candidate?.name === 'codeIndented');
      if (code === undefined || code === null) return nok;
      const settled = (next: typeof ok): typeof ok => (character) => {
        this._gfmTableDynamicInterruptHack = false;
        return next(character);
      };
      this._gfmTableDynamicInterruptHack = true;
      return code.tokenize.call(this, effects, settled(ok), settled(nok));
    },
  };
  return { flowInitial: { [-2]: construct, [-1]: construct, [32]: construct } };
}

/**
 * GFM reads a task checkbox at the start of an item's first text also when
 * that text starts on the line below the marker, and so does Linear.
 * micromark misses it when the marker's line holds spaces or tabs after the
 * marker (`-␠␠` / `␠␠[ ] Pack`), and finds it without them. The item gets
 * the tree micromark gives it without them: the check, and the text and its
 * paragraph starting after the check and the space or tab after it. Only a
 * check with text after it on its line: a check alone on its line is left
 * as text. A `[x]` that a definition makes a link stays a link (Linear
 * checks the item and keeps the link, which no Markdown reading gives).
 */
function taskChecksBelowMarkerLines(tree: Root, source: string): void {
  visit(tree, (node) => {
    if (node.type !== 'listItem' || (node.checked !== null && node.checked !== undefined)) return;
    const [paragraph] = node.children;
    if (paragraph?.type !== 'paragraph' || line(paragraph) === line(node)) return;
    const check = /^\[([ xX])\][ \t]+[^\s]/.exec(source.slice(start(paragraph), end(paragraph)));
    const [head] = paragraph.children;
    if (check === null || head?.type !== 'text' || start(head) !== start(paragraph) || !head.value.startsWith(check[0].slice(0, 4))) return;
    const from = paragraph.position!.start;
    const after = { line: from.line, column: from.column + 4, offset: from.offset! + 4 };
    node.checked = check[1] !== ' ';
    head.value = head.value.slice(4);
    if (head.value === '') paragraph.children.shift();
    else head.position!.start = { ...after };
    paragraph.position!.start = { ...after };
  });
}

type FlowTokenizer = ReturnType<Parser['flow']>;

/**
 * A parser extension that counts the lazy-line work of one parse and throws
 * `MarkdownLimitError` past `LAZY_WORK_LIMIT`. It only watches: its
 * constructs read nothing and decline, so the parse itself is unchanged.
 *
 * The document step creates each flow's tokenizer with `parser.flow` once
 * its container checks at the start of a line have failed, so a container
 * construct that every such check tries can wrap `parser.flow` first. The
 * wrapper notes the line of each chunk the document step writes to the flow:
 * `defineSkip` gets the chunk's start right before `write`. Closing a flow
 * writes without one, and no walk follows. A flow construct tried first at
 * the start of every block (except a blank line) notes where the block's
 * events begin.
 *
 * After the write of a lazy line, the walk stops at the latest token that
 * started before the line and is still open or ends after its start. A
 * block that began on an earlier line and is still open (the flow's
 * `currentConstruct`) has such a token at or after its first event, so the
 * walk visits at most the events since then. Otherwise (the block ended or
 * began on this line, or the line is blank) the walk may go back to the
 * flow's first event, so the budget counts them all; that walk then closes
 * the containers the line left out.
 */
function lazyBudget(): MicromarkExtension {
  let work = 0;
  let watching = false;
  // The flow being written, for the block construct.
  let writing: FlowTokenizer | undefined;
  // Where the latest block of each flow began: its first event and its line.
  const blocks = new WeakMap<FlowTokenizer, { from: number; line: number }>();
  const watch = (parser: Parser): void => {
    watching = true;
    const create = parser.flow;
    parser.flow = (from) => {
      const flow = create(from);
      const { defineSkip, write } = flow;
      let line: number | undefined;
      flow.defineSkip = (point) => {
        line = point.line;
        return defineSkip(point);
      };
      flow.write = (slice) => {
        const chunkLine = line;
        line = undefined;
        writing = flow;
        let events;
        try {
          events = write(slice);
        } finally {
          writing = undefined;
        }
        if (chunkLine !== undefined && parser.lazy[chunkLine]) {
          const block = blocks.get(flow);
          const open = flow.currentConstruct !== undefined && block !== undefined && block.line < chunkLine;
          work += flow.events.length - (open ? block.from : 0);
          if (work > LAZY_WORK_LIMIT) throw new MarkdownLimitError('lazy');
        }
        return events;
      };
      return flow;
    };
  };
  const container: Construct = {
    name: 'lazyBudget',
    partial: true,
    tokenize(this: TokenizeContext, _effects, _ok, nok) {
      if (!watching) watch(this.parser);
      return nok;
    },
  };
  const block: Construct = {
    name: 'lazyBudgetBlock',
    partial: true,
    tokenize(this: TokenizeContext, _effects, _ok, nok) {
      if (writing !== undefined) blocks.set(writing, { from: this.events.length, line: this.now().line });
      return nok;
    },
  };
  // Also under the characters indented code is tried for, so it comes before that construct.
  return { document: { null: container }, flowInitial: { null: block, [-2]: block, [-1]: block, [32]: block } };
}

/** An old accepted body can be too complex to use as a comparison baseline. */
export function markdownBaseline(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  try {
    parse(body);
    return body;
  } catch (error) {
    if (!(error instanceof MarkdownLimitError)) throw error;
    return undefined;
  }
}

/**
 * Whether two bodies are the same document: equal text, or text that
 * Markdown reads as the same tree. Linear can return a body it stored in a
 * spelling of its own (a final newline, `\-6` for `-6` at the start of a
 * table cell, `*` for `_`, a code span on one line), which changes nothing
 * in the document; the sync keeps the file's spelling for those.
 */
export function sameMarkdown(a: string, b: string, options: { linearNumberSpacing?: boolean; linearBoldForms?: boolean; ignoreBold?: boolean; linearShortcodes?: boolean } = {}): boolean {
  if (a === b) return true;
  return isDeepStrictEqual(comparable(a, options), comparable(b, options));
}

/**
 * Whether Linear's `content` is the same document as `body`, a text of the
 * repository: `sameMarkdown` with Linear's content read as Linear holds it
 * (`linearMarkersAsText`).
 */
export function sameAsLinear(content: string, body: string): boolean {
  if (content === body) return true;
  // Read Linear's shortcodes as emoji first: a block start in Linear's text
  // is restored by the file's spelling of the same block.
  const restored = linearMarkersAsText(linearShortcodesAsEmoji(content), body);
  if (sameMarkdown(restored, body, { linearShortcodes: true })) return true;
  // A bare closing +++ after an escaped title can be exported as its own
  // paragraph. Compare that legacy spelling with the blank line Linear added.
  return body.includes('\\+++') && sameMarkdown(restored, linearSectionEnd(body), { linearShortcodes: true });
}

/**
 * The text with each emoji shortcode Linear knows read as its emoji, where
 * Markdown reads it as text (not in code, a URL or HTML, and not escaped).
 * Linear can export an emoji added in its editor as the shortcode
 * (`:spiral_calendar_pad:`), while the same emoji written through the API
 * is text it exports as is, with or without U+FE0F, in link text too:
 * one emoji, two spellings.
 */
function linearShortcodesAsEmoji(body: string): string {
  if (!/:[a-z0-9_+-]+:/.test(body)) return body;
  // Offsets count from after a byte order mark, as the parser reads the text.
  const bom = body.startsWith(BOM) ? 1 : 0;
  const parts: string[] = [];
  let done = 0;
  visit(parse(body, [], true), (node, ancestors) => {
    if (node.type !== 'text') return;
    // An autolink's text is its address: it stays as written.
    const parent = ancestors.at(-1);
    if (parent?.type === 'link' && body[start(parent) + bom] !== '[') return;
    const from = start(node) + bom;
    const raw = body.slice(from, end(node) + bom);
    // Only where `fix` would write the emoji: not escaped, and no emphasis run next to it reads otherwise.
    for (const { index, length, emoji } of emojiShortcodes(raw)) {
      const at = from + index;
      if (escaped(raw, index) || !sameFlanking(body, at, at + length, emoji)) continue;
      parts.push(body.slice(done, at), emoji);
      done = at + length;
    }
  });
  parts.push(body.slice(done));
  return parts.join('');
}

/**
 * Whether a `+++` line ends a section with a list going on right below it,
 * in the section's item or an item around it, as Linear writes a list
 * after a section in an item: Markdown reads a marker numbered other than
 * 1, or an empty item's marker, as text of the `+++` paragraph. Only the
 * markers Linear writes (`1.`, `*`, `-`) count.
 */
function closesAboveList(lines: readonly string[], index: number, last: number): boolean {
  if (last <= index) return false;
  const next = lines[index + 1]!;
  const prefix = LINE_PREFIX.exec(next)![0];
  return lines[index]!.startsWith(prefix) && /^(?:\d{1,9}\.[ \t]|[*-][ \t]*$)/.test(next.slice(prefix.length));
}

function linearSectionEnd(body: string): string {
  const lines = body.split(LINE_END);
  const closing = new Set<number>();
  visit(parse(body), (node) => {
    if (node.type !== 'paragraph') return;
    const first = line(node) - 1;
    const last = (node.position?.end.line ?? first + 1) - 1;
    const column = (node.position?.start.column ?? 1) - 1;
    if (last > first && lines[first]!.slice(column).startsWith('\\+++ ') && linearLineText(lines[last]!) === '+++') {
      closing.add(last);
    }
  });
  return lines.flatMap((row, index) => closing.has(index) ? [LINE_PREFIX.exec(row)![0].trimEnd(), row] : [row]).join('\n');
}

// A bullet or number marker Linear never writes for a list of its own.
const NOT_LINEAR_MARKER = /^(?:\+|\d{1,9}\))/;
const LINEAR_BLOCK_START = /^(?:[ \t>]|(?:[*+-]|\d{1,9}[.)])(?=[ \t]))*(?:\+{1,2}(?:[ \t\r]|$)|\+{3}|\d{1,9}\)(?:[ \t\r]|$)|\$\$|<|\||(?:-+|=+)[ \t]*\r?$)/m;
const LINE_END = /\r\n?|\n/;
const LINE_PREFIX = /^[ \t>]*/;
const CONFLICT_START = /^<{7}(?: |$)/;
const DIV_START = /^<div(?:[ \t][^>\n]*)?>/i;
const DIV_END = /<\/div[ \t]*>/i;
const DIV_END_START = /^<\/div[ \t]*>/i;
const SECTION_TITLE = /^\+{3}[ \t]/;
const LONG_PLUS_RUN = /^\+{4}/;
const ESCAPED_BLOCK_START = /^\\(?=<|\|[- \t:]|\$\$|\+{3})/;
// Plus signs with text right after them at a line's start: no section title.
const PLAIN_PLUS_TEXT = /^\+{3,}[^+\s]/;

function linearLineText(row: string): string {
  return row.replace(LINE_PREFIX, '').trimEnd();
}

function tableKey(header: string, delimiter: string): string {
  const text = linearLineText(header).replace(/^(?:[*+-]|\d{1,9}[.)])[ \t]+/, '');
  return text + '\n' + delimiter;
}

function tableRowsKey(lines: readonly string[], from: number, to: number): string {
  const rows: string[] = [];
  for (let index = from; index < to; index++) {
    const row = linearLineText(lines[index]!);
    if (!row.startsWith('|')) break;
    rows.push(row);
  }
  return rows.join('\n');
}

function blockLineKey(text: string, startsParagraph: boolean): string {
  return (startsParagraph ? 'first:' : 'next:') + text;
}

/** A line of literal text in the accepted body is evidence for an ambiguous export. */
function acceptedBlockStarts(previous: string) {
  const escapes = new Set<string>();
  const tables = new Set<string>();
  const tableHeaders = new Set<string>();
  const html = new Set<string>();
  if (!/\\[<|$+]|<div\b|^[ \t>]*\|/im.test(previous)) return { escapes, tables, tableHeaders, html };
  const lines = previous.split(LINE_END);
  const plain = new Set<string>();
  visit(parse(previous), (node, ancestors) => {
    const first = line(node) - 1;
    if (node.type === 'table') {
      const key = tableKey(lines[first]!, linearLineText(lines[first + 1] ?? ''));
      tableHeaders.add(key);
      tables.add(key + '\n' + tableRowsKey(lines, first + 2, node.position?.end.line ?? first + 2));
      return;
    }
    if (node.type === 'html' && ancestors.at(-1)?.type !== 'paragraph') {
      html.add(previous.slice(start(node), end(node)));
      return;
    }
    if (node.type !== 'text' || ancestors.at(-1)?.type !== 'paragraph') return;
    const column = (node.position?.start.column ?? 1) - 1;
    for (let index = first; index < (node.position?.end.line ?? 0); index++) {
      const row = lines[index]!;
      const raw = linearLineText(index === first ? row.slice(column) : row);
      const paragraph = ancestors.at(-1)!;
      // Only where the line starts in this text, not after an inline mark.
      const lineStart = index > first || (paragraph as Paragraph).children[0] === node;
      if (lineStart && PLAIN_PLUS_TEXT.test(raw)) plain.add(blockLineKey(raw, index === line(paragraph) - 1));
      if (!ESCAPED_BLOCK_START.test(raw)) continue;
      const literal = raw.slice(1);
      if (literal.startsWith('|')) {
        const key = tableKey(lines[index - 1] ?? '', literal);
        escapes.add(key);
        escapes.add(key + '\n' + tableRowsKey(lines, index + 1, paragraph.position?.end.line ?? index + 1));
      } else {
        escapes.add(blockLineKey(literal, index === line(paragraph) - 1));
        if (SECTION_TITLE.test(literal) && line(paragraph) === index + 1 && paragraph.position?.end.line === index + 1) {
          escapes.add('section:' + literal);
        }
      }
    }
  });
  // A line of plus signs and text that the body writes both with and
  // without its escape is no evidence for either spelling.
  for (const key of plain) escapes.delete(key);
  return { escapes, tables, tableHeaders, html };
}

/** Blank lines can split an HTML div across sibling Markdown nodes. */
function divsClosedInAnotherBlock(tree: Root, source: string): Set<Nodes> {
  const paired = new Set<Nodes>();
  if (!DIV_END.test(source)) return paired;
  const open = new Map<Nodes, Nodes[]>();
  visit(tree, (node, ancestors) => {
    if (node.type !== 'html') return;
    const parent = ancestors.at(-1)!;
    if (parent.type === 'paragraph') return;
    if (DIV_END_START.test(node.value)) {
      const opening = open.get(parent)?.pop();
      if (opening !== undefined) paired.add(opening);
    } else if (DIV_START.test(node.value) && !DIV_END.test(node.value)) {
      const siblings = open.get(parent) ?? [];
      siblings.push(node);
      open.set(parent, siblings);
    }
  });
  return paired;
}

/**
 * Linear's content with the block-start escapes it drops put back. For
 * export forms shared by a block and literal text, an accepted body can
 * supply the escape. A new document uses Linear's canonical block spelling
 * to resolve those cases.
 */
export function linearMarkersAsText(content: string, previous = ''): string {
  if (!LINEAR_BLOCK_START.test(content)) return content;
  const accepted = acceptedBlockStarts(previous);
  let text = content;
  // Restoring an escape can expose another block. Bound the reparses as
  // for Markdown's nested containers.
  for (let pass = 0; pass <= MARKDOWN_MAX_DEPTH; pass++) {
    const escapes = new Set<number>();
    const escapedItems = new Set<Nodes>();
    const lines = text.split(LINE_END);
    const offsets = [0];
    for (const match of text.matchAll(/\r\n?|\n/g)) offsets.push(match.index + match[0].length);
    const lineEnd = (index: number) => offsets[index]! + lines[index]!.length;
    const rowAt = (index: number) => linearLineText(lines[index] ?? '');
    const sections = new Map<Nodes, Array<{ at: number; literal: boolean; itemText: boolean }>>();
    const rowStart = (index: number) => offsets[index]! + LINE_PREFIX.exec(lines[index]!)![0].length;
    const tree = parse(text);
    const pairedDivs = divsClosedInAnotherBlock(tree, text);
    visit(tree, (node, ancestors) => {
      if (ancestors.some((ancestor) => escapedItems.has(ancestor))) return;
      const at = start(node);
      const index = line(node) - 1;
      if (node.type === 'listItem') {
        const marker = NOT_LINEAR_MARKER.exec(text.slice(at, at + 11));
        if (marker === null) return;
        escapedItems.add(node);
        escapes.add(at + marker[0].length - 1);
      } else if (node.type === 'table') {
        const delimiter = rowAt(index + 1);
        if (!delimiter.startsWith('|')) return;
        // A real table gets a canonical delimiter and a final newline.
        // Inside a document its export can also be identical to paragraph text.
        const canonical = /^\|(?: -- \|)+$/.test(delimiter);
        const key = tableKey(lines[index]!, delimiter);
        const table = key + '\n' + tableRowsKey(lines, index + 2, node.position?.end.line ?? index + 2);
        if (accepted.tables.has(table)) return;
        const knownLiteral = accepted.tableHeaders.has(key) ? accepted.escapes.has(table) : accepted.escapes.has(key);
        const literal = knownLiteral ||
          !canonical || end(node) === text.length ||
          ancestors.at(-1)?.type === 'listItem' && at > rowStart(index);
        if (literal) escapes.add(rowStart(index + 1));
      } else if (node.type === 'html' && ancestors.at(-1)?.type !== 'paragraph') {
        // Linear can export an HTML block as text. Preserve complete HTML
        // when the export and a file containing HTML share the same spelling.
        const raw = text.slice(at, end(node));
        const first = text.slice(at, lineEnd(index)).trimEnd();
        if (pairedDivs.has(node) || accepted.html.has(raw) && !CONFLICT_START.test(raw)) return;
        const completeDiv = DIV_START.test(first) && DIV_END.test(raw);
        const literal = accepted.escapes.has(blockLineKey(first, true)) || accepted.escapes.has(blockLineKey(first, false));
        const incompleteDiv = DIV_START.test(first) && !completeDiv;
        if (CONFLICT_START.test(raw) || literal || incompleteDiv) {
          escapes.add(at);
          // Several tag starts can be parsed as a single HTML node. Restore
          // its literal starts together, skipping apparent starts in code.
          const spans = codeSpans(text, at, end(node));
          let span = 0;
          const last = (node.position?.end.line ?? index + 1) - 1;
          for (let row = index + 1; row <= last; row++) {
            const offset = rowStart(row);
            while (span < spans.length && spans[span]![1] <= offset) span++;
            if (span < spans.length && spans[span]![0] <= offset) continue;
            const rowText = rowAt(row);
            if (accepted.escapes.has(blockLineKey(rowText, false)) || incompleteDiv && DIV_START.test(rowText)) escapes.add(offset);
          }
        }
      } else if (node.type === 'heading' && (node.position?.end.line ?? index + 1) - 1 > index) {
        // Linear writes every heading with `#`, and keeps the escape of a
        // line of `-` or `=` at its text's column. Indented past that
        // column, the line is text it holds, written without its escape.
        // An underline at the text's column stays the author's heading.
        const underline = (node.position?.end.line ?? index + 1) - 1;
        if (rowStart(underline) - offsets[underline]! > at - offsets[index]!) escapes.add(rowStart(underline));
      } else if (node.type === 'paragraph') {
        const rawFirst = text.slice(at, lineEnd(index));
        const first = rawFirst.trimEnd();
        const last = (node.position?.end.line ?? index + 1) - 1;
        const literal = accepted.escapes.has(blockLineKey(first, true));
        if (CONFLICT_START.test(first) || literal && first !== '+++' && !SECTION_TITLE.test(rawFirst)) escapes.add(at);
        // Linear writes a section's title line with three signs. A longer
        // run is text it holds, with the paragraph's next lines after a
        // break; without its escape, it would open a section. Signs with
        // text right after them (`+++Tip`) are text too: `fix` escapes them.
        if (LONG_PLUS_RUN.test(first) && last > index) escapes.add(at);
        if (first === '$$' && last > index + 1 && rowAt(last) === '$$') escapes.add(at);
        // Linear writes a blank line after a real section's title. Pair
        // standalone markers within their container to keep its closer.
        const parent = ancestors.at(-1)!;
        if (SECTION_TITLE.test(rawFirst)) {
          if (last > index) {
            escapes.add(at);
            if (rowAt(last) === '+++') escapes.add(rowStart(last));
          } else {
            const open = sections.get(parent) ?? [];
            // A title line that is a list item's only text is text, and
            // Linear writes it so, without an escape.
            const itemText = parent.type === 'listItem' && (parent as Parent).children.length === 1;
            open.push({ at, literal: accepted.escapes.has('section:' + first) && accepted.escapes.has(blockLineKey('+++', true)), itemText });
            sections.set(parent, open);
          }
        } else if (first === '+++' && (last === index || closesAboveList(lines, index, last))) {
          const open = sections.get(parent)?.pop();
          if (open?.literal) {
            escapes.add(open.at);
            escapes.add(at);
          } else if (open === undefined && literal) {
            escapes.add(at);
          }
        }
      } else if (node.type === 'text' && ancestors.at(-1)?.type === 'paragraph') {
        for (let row = index; row < (node.position?.end.line ?? 0); row++) {
          const offset = rowStart(row);
          if (offset < at || offset >= end(node)) continue;
          const raw = rowAt(row);
          if (row === line(ancestors.at(-1)!) - 1) continue;
          if (CONFLICT_START.test(raw) || accepted.escapes.has(blockLineKey(raw, false)) || LONG_PLUS_RUN.test(raw)) escapes.add(offset);
        }
      }
    });
    for (const open of sections.values()) for (const section of open) if (!section.itemText || section.literal) escapes.add(section.at);
    if (escapes.size === 0) return text;
    const parts: string[] = [];
    let at = 0;
    for (const escape of [...escapes].sort((a, b) => a - b)) {
      parts.push(text.slice(at, escape), '\\');
      at = escape;
    }
    parts.push(text.slice(at));
    text = parts.join('');
  }
  throw new MarkdownLimitError('depth');
}

// Escapes of characters that open Linear's own syntax, which Markdown reads
// as text either way: `$$` math and `+++` collapsible sections.
const LINEAR_SYNTAX_ESCAPES: Readonly<Record<string, string>> = { '\\$': '', '\\+': '' };

/**
 * For each `\+` of the body, whether Markdown reads it as a plain escape
 * in Linear's grammar too: outside a run of three or more plus signs
 * (escaped or not; sections need three), or in a run that text follows
 * right away (`\+++Tip`; Linear writes a section's title after a space).
 * Each run is read once, for its first `\+`.
 */
function plainPlusEscapes(text: string): (at: number) => boolean {
  let runEnd = -1;
  let plain = false;
  return (at) => {
    if (at < runEnd) return plain;
    let from = at;
    while (from > 0 && text[from - 1] === '+') from--;
    let signs = 0;
    let end = from;
    for (;;) {
      if (text[end] === '+') end++;
      else if (text[end] === '\\' && text[end + 1] === '+') end += 2;
      else break;
      signs++;
    }
    runEnd = end;
    const after = text[end];
    plain = signs < 3 || (after !== undefined && !/\s/.test(after));
    return plain;
  };
}

/** Mark file block openings without treating a lone plus in paragraph text as an item. */
function markFileBlockStarts(body: string): string {
  let plusItems: Set<number> | undefined;
  return body.replace(/^([ \t>]*(?:[*+-]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?)[ \t]*$/gm, (line, marker: string, at: number) => {
    if (marker.endsWith('+')) {
      if (plusItems === undefined) {
        const starts = new Set<number>();
        const bom = body.startsWith(BOM) ? 1 : 0;
        visit(parse(body), (node) => {
          if (node.type !== 'listItem' || body[start(node) + bom] !== '+') return;
          starts.add(body.lastIndexOf('\n', start(node) + bom - 1) + 1);
        });
        plusItems = starts;
      }
      if (!plusItems.has(at)) return line;
    }
    return marker + ' ';
  });
}

type ComparableNode = { type: Nodes['type']; value?: string; children?: ComparableNode[] };

/** Consecutive spans of the same style render as one. */
function appendComparable(children: ComparableNode[], child: ComparableNode): void {
  const previous = children.at(-1);
  if (child.type === 'text' && previous?.type === 'text') {
    previous.value += child.value!;
  } else if ((child.type === 'strong' || child.type === 'emphasis') && previous?.type === child.type) {
    for (const part of child.children!) appendComparable(previous.children!, part);
  } else {
    children.push(child);
  }
}

/** A bold span and its link can exchange wrappers, as can coextensive styles. */
function comparableBold(node: ComparableNode, children: ComparableNode[]): ComparableNode {
  const [only] = children;
  if (children.length !== 1) return { ...node, children };
  if (node.type === 'emphasis' && only?.type === 'link' && only.children?.length === 1 && only.children[0]?.type === 'strong') {
    return { ...only, children: [{ ...node, children: only.children }] };
  }
  if (node.type !== 'strong') return { ...node, children };
  if (only?.type === 'emphasis' || only?.type === 'delete') {
    return comparableBold(only, [comparableBold(node, only.children!)]);
  }
  if (only?.type === 'link') {
    const label: ComparableNode[] = [];
    for (const part of only.children!) {
      for (const child of part.type === 'strong' ? part.children! : [part]) appendComparable(label, child);
    }
    return { ...only, children: [comparableBold(node, label)] };
  }
  return { ...node, children };
}

/** Linear writes inline wrappers on each side of a break independently. */
function comparableLines(node: ComparableNode, children: ComparableNode[]): ComparableNode[] {
  const parts: ComparableNode[] = [];
  let line: ComparableNode[] = [];
  const separate = (breakNode: ComparableNode): void => {
    if (line.length > 0) parts.push(comparableBold(node, line));
    parts.push(breakNode);
    line = [];
  };
  for (const child of children) {
    if (child.type === 'break') separate(child);
    else if (child.type === 'text' && /[\r\n]/.test(child.value!)) {
      let at = 0;
      const value = child.value!;
      for (const newline of value.matchAll(/\r\n?|\n/g)) {
        let from = newline.index;
        let to = from + newline[0].length;
        // Non-ASCII whitespace next to a line break stays outside the marks.
        while (from > at && /[^\S\r\n \t]/u.test(value[from - 1]!)) from--;
        while (/[^\S\r\n \t]/u.test(value[to] ?? '')) to++;
        if (from > at) appendComparable(line, { type: 'text', value: value.slice(at, from) });
        separate({ type: 'text', value: value.slice(from, to) });
        at = to;
      }
      if (at < value.length) appendComparable(line, { type: 'text', value: value.slice(at) });
    } else if (child.type === 'link' && (node.type === 'strong'
      || (node.type === 'emphasis' && child.children?.length === 1 && child.children[0]?.type === 'strong'))) {
      if (line.length > 0) parts.push(comparableBold(node, line));
      parts.push(comparableBold(node, [child]));
      line = [];
    } else appendComparable(line, child);
  }
  if (line.length > 0) parts.push(comparableBold(node, line));
  return parts.length > 0 ? parts : [{ ...node, children }];
}

function containsStrong(node: ComparableNode): boolean {
  return node.type === 'strong' || (node.children?.some(containsStrong) ?? false);
}

function comparableBoldForms(node: ComparableNode, insideStrong = false): ComparableNode[] {
  if (node.children === undefined) return [node];
  if (node.type === 'strong' || node.type === 'emphasis') node = coextensiveBoldForms(node);
  const children: ComparableNode[] = [];
  for (const child of node.children!) {
    for (const part of comparableBoldForms(child, insideStrong || node.type === 'strong')) appendComparable(children, part);
  }
  switch (node.type) {
    case 'strong':
      return comparableLines(node, children);
    case 'emphasis':
    case 'link':
    case 'delete':
      if (insideStrong || children.some(containsStrong)) return comparableLines(node, children);
      break;
  }
  return [{ ...node, children }];
}

/** A pair of outer stars around simple italic spans separated by whitespace. */
export function hasOuterStars(body: string, node: Nodes): boolean {
  if (node.type !== 'emphasis' || node.position === undefined) return false;
  const { children } = node;
  return body.slice(start(node), start(node) + 2) === '**' && body.slice(end(node) - 2, end(node)) === '**'
    && children.length >= 3 && children.length % 2 === 1 && children.every((child, index) => index % 2 === 0
      ? child.type === 'emphasis' && child.children.every((part) => part.type === 'text')
      : child.type === 'text' && /^[ \t]+$/.test(child.value));
}

/** Apply coextensive marks once, in the same order on either side of a comparison. */
function coextensiveBoldForms(node: ComparableNode): ComparableNode {
  let inner = node;
  let strong = false;
  let emphasis = false;
  for (;;) {
    strong ||= inner.type === 'strong';
    emphasis ||= inner.type === 'emphasis';
    const child = inner.children![0];
    if (inner.children!.length !== 1 || (child?.type !== 'strong' && child?.type !== 'emphasis')) break;
    inner = child;
  }
  if (strong && emphasis) return { type: 'emphasis', children: [{ type: 'strong', children: inner.children! }] };
  return inner;
}

/** The text without its trailing line breaks, scanned from the end so a long run inside costs nothing. */
export function withoutTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end--;
  return end === text.length ? text : text.slice(0, end);
}

/**
 * The code of a code span's text between its fences on one line, as
 * Markdown reads it: one space at each end goes when both ends are spaces
 * and the text is not only spaces.
 */
export function codeSpanText(inner: string): string {
  return inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner) ? inner.slice(1, -1) : inner;
}

/**
 * Whether Linear writes this code (as Markdown reads it) in a form that
 * reads as other code: code without a backtick that starts and ends with a
 * space around other text loses the padding that keeps those spaces, and
 * three spaces or more alone read as two fewer.
 */
export function linearDropsCodeSpaces(code: string): boolean {
  if (code.includes('`')) return false;
  return /^ {3,}$/.test(code) || (code.length > 2 && code.startsWith(' ') && code.endsWith(' '));
}

/** The tree without source positions, destinations as Markdown renders them (`<a b.png>` is `a%20b.png`). */
function comparable(body: string, { linearNumberSpacing, linearBoldForms, ignoreBold, linearShortcodes }: NonNullable<Parameters<typeof sameMarkdown>[2]>): unknown {
  // Keep those escapes apart from the plain characters, so `\$$` and `$$` differ.
  // A `\+` outside a run of three signs (a bare `+` item text that `fix`
  // escapes, `\++`) cannot be part of `+++`. Markdown reads it as a regular escape.
  // A list marker (with a task checkbox, if any) alone on its line opens a file block
  // in Linear (`* \n  [a](a.pdf)`), which Markdown reads as `* [a](a.pdf)`: keep that line apart too.
  const nested = nestedFileBlocksOnItemLine(body);
  const plainPlus = plainPlusEscapes(nested);
  const escapes = markFileBlockStarts(nested
    .replace(/\\[$+]/g, (escape, at: number) => (escape === '\\+' && plainPlus(at) ? escape : LINEAR_SYNTAX_ESCAPES[escape]!)));
  const marked = linearShortcodes ? linearShortcodesAsEmoji(escapes) : escapes;
  const tree = parse(marked, [], true);
  // Linear returns a top-level code block with one blank line fewer before
  // its closing fence each time it is written, and `fix` writes none: those
  // blank lines are a spelling, not content the sync compares.
  for (const child of tree.children) if (child.type === 'code') child.value = withoutTrailingNewlines(child.value);
  // A section line that is a list item's only text stays text, so its
  // escape is a spelling: Linear writes it escaped (`* \+++ Tip`).
  const escapedPlus = LINEAR_SYNTAX_ESCAPES['\\+']!;
  visit(tree, (node) => {
    if (node.type !== 'listItem' || node.children.length !== 1) return;
    const [paragraph] = node.children;
    if (paragraph?.type !== 'paragraph' || paragraph.position?.start.line !== paragraph.position?.end.line) return;
    const [text] = paragraph.children;
    if (text?.type === 'text' && text.value.startsWith(escapedPlus) && SECTION_TITLE.test('+' + text.value.slice(1))) {
      text.value = '+' + text.value.slice(1);
    }
  });
  const strip = (node: Nodes, paragraphLine?: boolean): ComparableNode => {
    const { position: _position, ...rest } = node;
    if ('url' in rest) rest.url = normalizeUri(rest.url);
    // A line ending in a code span reads as a space; Linear writes the span on one line.
    if (node.type === 'inlineCode') return { ...rest, value: node.value.replace(/\r\n?|\n/g, ' ') };
    if (linearNumberSpacing && node.type === 'text' && paragraphLine !== undefined) {
      // Linear substitutes one space after a literal number's dot (for a tab
      // or whitespace outside ASCII). This is
      // only a re-spelling in a paragraph, after the parser resolved blocks.
      const separator = paragraphLine ? /(^|\n)([ \t]*\d+\.)[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g : /(\n)([ \t]*\d+\.)[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
      return { ...rest, value: node.value.replace(separator, '$1$2 ') };
    }
    if ('children' in node) {
      const children: ComparableNode[] = [];
      for (const [index, child] of node.children.entries()) {
        const startsLine = node.type === 'paragraph' ? index === 0 || node.children[index - 1]?.type === 'break' : undefined;
        const part = strip(child, startsLine);
        // Nested strong is redundant. For adjacent bold rewrites compare everything except bold.
        if (((ignoreBold || node.type === 'strong') && part.type === 'strong')
          || (linearBoldForms && hasOuterStars(marked, child))) {
          for (const nested of part.children!) appendComparable(children, nested);
        } else {
          appendComparable(children, part);
        }
      }
      return { ...rest, children };
    }
    return rest;
  };
  const comparableTree = strip(tree);
  return linearBoldForms ? comparableBoldForms(comparableTree)[0] : comparableTree;
}

/**
 * The quote prefix of a line, ` {0,3}>[ ]?` repeated: `end` is where it
 * ends, with the one space after its last `>`, and `lastQuote` is where that
 * last `>` ends (0 without one). One pass: a regular expression for the
 * prefix can give the space between two `>` to either of them, and on a
 * line of many `> ` that does not match it tries every split.
 */
function quotePrefix(line: string): { end: number; lastQuote: number } {
  let end = 0;
  let lastQuote = 0;
  for (;;) {
    let at = end;
    while (at - end < 3 && line[at] === ' ') at++;
    if (line[at] !== '>') return { end, lastQuote };
    lastQuote = at + 1;
    end = line[lastQuote] === ' ' ? lastQuote + 1 : lastQuote;
  }
}

// A bullet or number marker alone on the rest of its line, after spaces.
const MARKER_REST = /^( *)([*+-]|\d{1,9}[.)])[ \t]*\r?$/;

/** A bullet or number marker alone on its line, after any quote prefix: its prefix, spaces and marker, or null. */
function bareMarker(line: string): { prefix: string; spaces: string; bullet: string } | null {
  const { end } = quotePrefix(line);
  const marker = MARKER_REST.exec(line.slice(end));
  return marker === null ? null : { prefix: line.slice(0, end), spaces: marker[1]!, bullet: marker[2]! };
}

/** Whether a line holds any quote prefix, at least one space, then `[`. */
function opensIndentedBracket(line: string): boolean {
  let at = quotePrefix(line).lastQuote;
  if (line[at] !== ' ') return false;
  while (line[at] === ' ') at++;
  return line[at] === '[';
}

/** Whether a nonblank line is followed by a bare marker line, then by an indented line opening with `[`. */
function maybeNestedBlock(lines: readonly string[]): boolean {
  for (let index = 1; index + 1 < lines.length; index++) {
    if (/\S/.test(lines[index - 1]!) && opensIndentedBracket(lines[index + 1]!) && bareMarker(lines[index]!) !== null) return true;
  }
  return false;
}

/** The line without the spaces, tabs and carriage returns at its end. */
function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t' || line[end - 1] === '\r')) end--;
  return line.slice(0, end);
}

/**
 * The body with each file block Markdown reads as text written on its
 * item's line. Linear writes a nested item holding an uploaded file right
 * after its parent's text as the marker alone, then the link at the item's
 * content indent (`* Parent\n  * \n    [a](a.csv)`). An empty item cannot
 * interrupt a paragraph, so Markdown reads both lines as the parent's text
 * (`Parent\n*\n[a](a.csv)`), while Linear holds a nested item with the
 * file: the same document as `* Parent\n  * [a](a.csv)`, the form `fix`
 * writes. Only the first such block of a paragraph is joined: once it is an
 * item, the blocks after it are items of its list, which Markdown reads as
 * file blocks already. A file block Markdown reads as an item stays as it is.
 */
export function nestedFileBlocksOnItemLine(body: string): string {
  const lines = body.split('\n');
  if (!maybeNestedBlock(lines)) return body;
  // Line indexes (0-based) of the marker lines to join with the link line after them.
  const joins = new Map<number, number>();
  visit(parse(body), (node) => {
    if (node.type !== 'paragraph') return;
    for (const [index, link] of node.children.entries()) {
      const before = node.children[index - 1];
      if (link.type !== 'link' || before?.type !== 'text') continue;
      const linkLine = link.position!.start.line - 1;
      const markerLine = linkLine - 1;
      // The marker line is the paragraph's own text, not its first line.
      if (markerLine < node.position!.start.line || before.position!.start.line - 1 > markerLine) continue;
      const marker = bareMarker(lines[markerLine]!);
      if (marker === null) continue;
      const { prefix, spaces, bullet } = marker;
      const column = prefix.length + spaces.length + bullet.length + 1;
      const line = lines[linkLine]!;
      // The link alone on its line, at the item's content indent.
      if (link.position!.start.column - 1 !== column || line.slice(0, column) !== prefix + ' '.repeat(column - prefix.length)) continue;
      if (link.position!.end.line - 1 !== linkLine || line.slice(link.position!.end.column - 1).trim() !== '') continue;
      joins.set(markerLine, column);
      break;
    }
  });
  if (joins.size === 0) return body;
  const result: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const column = joins.get(index);
    if (column === undefined) {
      result.push(lines[index]!);
      continue;
    }
    result.push(`${trimLineEnd(lines[index]!)} ${lines[index + 1]!.slice(column)}`);
    index++;
  }
  return result.join('\n');
}

/** A color comment Linear writes directly above a callout whose color is not its alert's default. */
export function isCalloutComment(node: Nodes | undefined): boolean {
  return node?.type === 'html' && /^<!--\s*linear:callout\b[^]*?-->$/.test(node.value);
}

/** The first line of a callout, without its quote prefix: `[!WARNING]` or another alert kind. */
export const ALERT = /^\[!\w+\][ \t]*$/;

// The lines of the last source `isCallout` read: callers ask about every
// quote of one document in turn, and a document can hold many quotes.
let calloutSource: { source: string; lines: string[] } | undefined;

/** Whether a top-level block quote of `source` is a callout: its first line is an alert. */
export function isCallout(node: Nodes, source: string): boolean {
  if (node.type !== 'blockquote' || !node.position) return false;
  if (calloutSource?.source !== source) calloutSource = { source, lines: source.split('\n') };
  const first = calloutSource.lines[node.position.start.line - 1] ?? '';
  return ALERT.test(first.replace(/\r$/, '').replace(/^ {0,3}> ?/, ''));
}

/**
 * The text as the content of a block quote, the way Linear writes one: each
 * line after `> `, a blank line as a bare `>`, except a blank line of a
 * code block's content, which keeps the space (`> `). `codeLines` holds the
 * lines (1-based) of the code blocks directly in the quote; a nested quote
 * has already written its blank code lines as `> `, and Linear's form of
 * code in a list is unrecorded.
 */
export function quoteLines(text: string, codeLines: ReadonlySet<number>): string {
  return text
    .split('\n')
    .map((line, index) => (line === '' && !codeLines.has(index + 1) ? '>' : `> ${line}`))
    .join('\n');
}

export function start(node: Nodes): number {
  return node.position?.start.offset ?? 0;
}

/** The column after `char`, from `column`: a tab runs to the next multiple of four. */
export function advanceColumn(column: number, char: string): number {
  return char === '\t' ? column + 4 - (column % 4) : column + 1;
}

export function end(node: Nodes): number {
  return node.position?.end.offset ?? 0;
}

/** Item text CommonMark and Linear read as a nested list: a marker followed by text, or a lone bullet or number and dot. */
const NESTED_MARKER_TEXT = /^(?:(?:[*+-]|\d{1,9}[.)])[ \t]+\S|(?:[*+-]|\d{1,9}\.)[ \t]*$)/;

/**
 * Whether the item's text starts with a list marker that Linear, like
 * CommonMark, reads as a list nested in the item (`1. 2. a`). The parser
 * reads it as text where the item's list interrupts a paragraph (`Note` /
 * `1. 3. plum`, `* x` / `  1. 2. a`); an escaped marker stays text in both.
 */
export function nestsMarkerText(body: string, item: ListItem): boolean {
  const [first] = item.children;
  if (item.checked != null || first?.type !== 'paragraph' || first.children[0]?.type !== 'text') return false;
  if (body.slice(start(item), start(first)).includes('\n')) return false;
  return NESTED_MARKER_TEXT.test(body.slice(start(first), end(first)));
}

/**
 * The first body row of a table whose line has no `|`. Linear ends the table
 * there and reads that line, and the lines after it, as a paragraph; GFM
 * reads them as rows.
 */
export function endingRow(body: string, table: Table): TableRow | undefined {
  return table.children.slice(1).find((row) => !body.slice(start(row), end(row)).includes('|'));
}

export function line(node: Nodes): number {
  return node.position?.start.line ?? 1;
}

/** Visits a node and all its descendants, parents before children, with their ancestors. */
export function visit(node: Nodes, enter: (node: Nodes, ancestors: readonly Nodes[]) => void, ancestors: Nodes[] = []): void {
  const parents = [...ancestors];
  const stack: Array<{ node: Nodes; next: number }> = [];
  let count = 0;
  for (;;) {
    if (parents.length > MARKDOWN_MAX_DEPTH) throw new MarkdownLimitError('depth');
    if (++count > MARKDOWN_MAX_NODES) throw new MarkdownLimitError('nodes');
    enter(node, parents);
    if ('children' in node && node.children.length > 0) {
      stack.push({ node, next: 1 });
      parents.push(node);
      node = node.children[0]!;
      continue;
    }
    // Keep one frame per ancestor, rather than queueing every sibling.
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      if ('children' in frame.node && frame.next < frame.node.children.length) {
        node = frame.node.children[frame.next++]!;
        break;
      }
      stack.pop();
      parents.pop();
    }
    if (stack.length === 0) return;
  }
}

/** The path in a Markdown destination, decoded as a repository file name. */
export function decodedDestinationPath(url: string): string {
  const cut = url.search(/[?#]/);
  const path = cut === -1 ? url : url.slice(0, cut);
  try {
    return decodeURIComponent(path);
  } catch {
    // Not percent-encoded: the destination names the file as it is.
    return path;
  }
}

/**
 * `value` as the URL parser reads it: without leading and trailing spaces and controls, and without tabs and
 * newlines anywhere. So ` https://host/../file` is a URL to the parser, though a path as written. The ends are
 * scanned by character, so a long run of spaces inside the value costs no rescans.
 */
function urlParserReading(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end).replace(/[\t\n\r]/g, '');
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Whether the URL parser reads a destination as written with a scheme. */
export function readsWithScheme(url: string): boolean {
  return SCHEME.test(urlParserReading(url));
}

/**
 * Whether a decoded destination path reads with a scheme only once the URL parser drops what it drops:
 * `%20https://host/../file`, the link the pull writes for ` https://host/../file`. A plain `a%3Ab` stays a path.
 */
export function decodedReadsWithScheme(path: string): boolean {
  const reading = urlParserReading(path);
  return reading !== path && SCHEME.test(reading);
}

/**
 * The repository path a relative destination points to, or null for anything else. A destination with a
 * scheme as the URL parser reads it, as written or once decoded, names no repository file: a renderer or the
 * upload check reads it as a URL, and the link the pull writes for it encodes the characters the parser drops.
 */
export function resolveTarget(documentPath: string, url: string): string | null {
  const reading = urlParserReading(url);
  if (reading === '' || reading.startsWith('#') || reading.startsWith('/') || SCHEME.test(reading)) return null;
  const path = decodedDestinationPath(url);
  if (path === '' || decodedReadsWithScheme(path)) return null;
  const joined = posix.normalize(posix.join(posix.dirname(documentPath), path));
  if (joined === '.' || joined === '..' || joined.startsWith('../') || joined.endsWith('/')) return null;
  return joined;
}

/** Schemes accepted by synchronized links; paths and fragments have no scheme. */
export function allowedLink(url: string): boolean {
  // URL readers ignore ASCII whitespace and control characters in schemes.
  const normalized = url.replace(/[\u0000-\u0020\u007f]/g, '');
  return !/^[a-z][a-z\d+.-]*:/i.test(normalized) || /^(?:https?|mailto):/i.test(normalized);
}

/**
 * A destination as Markdown source for a decoded URL: spaces encoded, and
 * what Markdown would read back differently escaped (a backslash before
 * punctuation, an `&` that starts a character reference).
 */
function destination(url: string): string {
  return url
    .replace(/ /g, '%20')
    .replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\')
    .replace(/&(?=#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|([A-Za-z][A-Za-z0-9]{1,31});)/g,
      (ampersand, name: string | undefined) => name === undefined || decodeNamedCharacterReference(name) !== false ? '&amp;' : ampersand);
}

/**
 * A link destination as Linear writes it: in angle brackets, with characters that would end it encoded. Linear also
 * percent-encodes a backslash, `|`, `^`, `{` and `}` (recorded in the fixture bank); so does every renderer that
 * writes the link as HTML, so the link goes to the same place. A `%` that starts no escape is written `%25`, as those
 * renderers write it. A relative path that does not decode names its file as written (`decodedDestinationPath`), so
 * there every `%` is written `%25`: the destination decodes to that same file name.
 */
export function linkDestination(url: string): string {
  const cut = url.search(/[?#]/);
  const path = asciiHost(cut === -1 ? url : url.slice(0, cut));
  const rest = cut === -1 ? '' : url.slice(cut);
  const literal = !/^[a-z][a-z0-9+.-]*:/i.test(url) && !decodes(path);
  const encode = (text: string, percent: RegExp): string =>
    text
      .replace(new RegExp(`[<>\\r\\n\\\\|^{}]|${percent.source}`, 'g'), (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
      .replace(/[^\0-\x7f]/gu, (char) => [...UTF8.encode(char)].map((byte) => `%${byte.toString(16).toUpperCase()}`).join(''));
  const lone = /%(?![0-9A-Fa-f]{2})/;
  return `<${destination(encode(path, literal ? /%/ : lone) + encode(rest, lone))}>`;
}

const UTF8 = new TextEncoder();

/** A URL whose host has characters outside ASCII, with the host in its ASCII (Punycode) form, as Linear writes it. */
function asciiHost(path: string): string {
  // The host ends where a port, a path or a backslash (a path separator to a browser) begins.
  const match = /^([a-z][a-z0-9+.-]*:\/\/(?:[^/\\@]*@)?)([^/\\:]*)/i.exec(path);
  if (match === null || /^[\0-\x7f]*$/.test(match[2]!)) return path;
  const host = domainToASCII(match[2]!);
  return host === '' ? path : match[1]! + host + path.slice(match[0].length);
}

/** Whether `text` is valid percent-encoding: `decodeURIComponent` accepts it. */
function decodes(text: string): boolean {
  try {
    decodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}

/** Linear writes image and file destinations without angle brackets: characters that would end one are encoded. */
export function imageDestination(url: string): string {
  return destination(url).replace(/[<>()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The bracketed label that opens at `open` (a `[`) in `source`, as written,
 * without its brackets, or an empty string when it does not close before
 * `limit`, the end of its node. The search stays inside the node: brackets in
 * a code span of the label are not counted by Markdown, and an unclosed count
 * would otherwise scan the rest of the document for every label.
 */
export function bracketedLabel(source: string, open: number, limit: number): string {
  const end = Math.min(limit, source.length);
  const closing = (spans: ReadonlyMap<number, number>): number => {
    let depth = 0;
    for (let at = open; at < end; at++) {
      const char = source[at];
      if (char === '\\') at++;
      else if (spans.has(at)) at = spans.get(at)! - 1;
      else if (char === '[') depth++;
      else if (char === ']' && --depth === 0) return at;
    }
    return -1;
  };
  // A backtick in the destination of a link inside the label opens no code
  // span either. When skipping the code spans found no bracket that the node
  // goes on from (with its destination or reference, or at its end), every
  // bracket counts.
  let close = closing(new Map(codeSpans(source, open, end)));
  if (!(close !== -1 && (close === end - 1 || source[close + 1] === '(' || source[close + 1] === '['))) close = closing(new Map());
  return close === -1 ? '' : source.slice(open + 1, close);
}

/**
 * The code spans in `source` from `from` to `to`, as `[start, end)` pairs: a
 * run of backticks up to the next run of the same length. A backslash outside
 * a code span escapes the next character; inside one it is text. An autolink
 * or inline HTML that starts first holds its backticks: they open no code
 * span. The runs are indexed by length first, so each opening run finds its
 * closing run by a binary search instead of a scan.
 */
export function codeSpans(source: string, from: number, to: number): Array<[number, number]> {
  const htmlEnd = inlineHtmlEnds(source, from, to);
  const runEnd = (at: number): number => {
    while (at < to && source[at] === '`') at++;
    return at;
  };
  // The start of every run of backticks, by its length, in order.
  const runs = new Map<number, number[]>();
  for (let at = from; at < to;) {
    if (source[at] !== '`') {
      at++;
      continue;
    }
    const after = runEnd(at);
    const starts = runs.get(after - at) ?? [];
    starts.push(at);
    runs.set(after - at, starts);
    at = after;
  }
  const spans: Array<[number, number]> = [];
  for (let at = from; at < to;) {
    if (source[at] === '\\') {
      at += 2;
      continue;
    }
    if (source[at] === '<') {
      at = htmlEnd(at) ?? at + 1;
      continue;
    }
    if (source[at] !== '`') {
      at++;
      continue;
    }
    const open = runEnd(at);
    const width = open - at;
    const close = firstAtOrAfter(runs.get(width) ?? [], open);
    if (close === undefined) {
      at = open;
    } else {
      spans.push([at, close + width]);
      at = close + width;
    }
  }
  return spans;
}

// The autolinks and the inline HTML that has no closing marker to search
// for, matched at a `<`: a URI or email autolink, an opening or closing tag.
const AUTOLINK_OR_TAG = new RegExp([
  /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/.source,
  /<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/.source,
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/.source,
  /<\/[A-Za-z][A-Za-z0-9-]*\s*>/.source,
].join('|'), 'y');

// Inline HTML that runs to a closing marker: a comment, a processing
// instruction, a declaration and a CDATA section.
const HTML_UNTIL: ReadonlyArray<readonly [RegExp, string]> = [
  [/<!--(?:-?>)?/y, '-->'],
  [/<\?/y, '?>'],
  [/<![A-Za-z]/y, '>'],
  [/<!\[CDATA\[/y, ']]>'],
];

/**
 * Where the autolink or inline HTML that starts at a `<` of `source`
 * between `from` and `to` ends, before `to`; undefined when none starts
 * there. The search reads only that range, and each closing marker is
 * searched for once per position it can be found from, so many openings
 * before one marker, or with none, cost no rescans.
 */
function inlineHtmlEnds(source: string, from: number, to: number): (at: number) => number | undefined {
  let text: string | undefined;
  const next = new Map<string, number>();
  const closer = (marker: string, start: number): number => {
    let found = next.get(marker);
    if (found === undefined || (found !== -1 && found < start)) {
      found = text!.indexOf(marker, start);
      next.set(marker, found);
    }
    return found;
  };
  return (at) => {
    text ??= source.slice(from, to);
    const offset = at - from;
    for (const [open, marker] of HTML_UNTIL) {
      open.lastIndex = offset;
      const opened = open.exec(text);
      if (!opened) continue;
      // `<!-->` and `<!--->` are whole comments.
      if (opened[0].endsWith('>')) return at + opened[0].length;
      const close = closer(marker, offset + opened[0].length);
      return close === -1 ? undefined : from + close + marker.length;
    }
    AUTOLINK_OR_TAG.lastIndex = offset;
    const match = AUTOLINK_OR_TAG.exec(text);
    return match ? at + match[0].length : undefined;
  };
}

/** The first of the ascending `values` that is at least `min`. */
function firstAtOrAfter(values: readonly number[], min: number): number | undefined {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < min) low = middle + 1;
    else high = middle;
  }
  return values[low];
}

/** The kind of list Linear holds an item in: task items have their own list, without numbers. */
export function listKind(list: List, item: ListItem | undefined): 'task' | 'ordered' | 'bullet' {
  return item?.checked != null ? 'task' : list.ordered ? 'ordered' : 'bullet';
}

/**
 * Whether the list's first line, as `fix` writes it, can interrupt a
 * paragraph: its first item starts with text, and a number that starts it is 1.
 */
export function opensWithText(list: List): boolean {
  const [item] = list.children;
  return item !== undefined && item.children[0]?.type === 'paragraph' && (listKind(list, item) !== 'ordered' || (list.start ?? 1) === 1);
}

/** The largest list number Markdown reads: nine digits. */
export const MAX_LIST_NUMBER = 999_999_999;

/**
 * The parts Linear holds a list in: two blank lines after an empty item
 * start a new list. Each part after the first starts at the number its first
 * item has in the source, as Linear keeps it, unless its numbers would then
 * run past Markdown's nine digits: there it counts on from the part before.
 */
export function listParts(list: List, source: string): Array<{ items: ListItem[]; first: number }> {
  const parts: Array<{ items: ListItem[]; first: number }> = [];
  list.children.forEach((item, index) => {
    const previous = parts.at(-1);
    if (previous !== undefined && !splitsAfter(list.children[index - 1]!, item)) {
      previous.items.push(item);
      return;
    }
    const counted = previous === undefined ? list.start ?? 1 : previous.first + previous.items.length;
    const own = Number(/^\d+/.exec(source.slice(start(item)))?.[0] ?? counted);
    parts.push({ items: [item], first: previous === undefined ? counted : own + list.children.length - index - 1 <= MAX_LIST_NUMBER ? own : counted });
  });
  return parts;
}

/**
 * Whether Linear ends the list after an item: two blank lines after an
 * empty item start a new list, which Linear writes two blank lines below
 * it. Markdown reads the same list either way.
 */
function splitsAfter(item: ListItem, next: ListItem): boolean {
  return item.children.length === 0 && next.position!.start.line - item.position!.end.line > 2;
}
