import type { Nodes } from 'mdast';
import { isCallout, isCalloutComment, parse, splitFile, lineCount, visit } from '../format/markdown.ts';

export const MARKERS = {
  git: '**Sync conflict: git version**',
  linear: '**Sync conflict: Linear version**',
  end: '**Sync conflict: end**',
} as const;

/**
 * A marker as the sync writes it: its own one-line warning callout, which
 * Linear shows with an exclamation icon. The comment directly above the
 * callout gives it the color of a callout made in Linear's editor; Linear
 * and `fix` both write it this way.
 */
export const CALLOUT_COMMENT = '<!-- linear:callout color=#f2c94c -->';

export function markerCallout(marker: string): string {
  return `${CALLOUT_COMMENT}\n> [!WARNING]\n> ${marker}`;
}

/** One-based, inclusive source lines. Incomplete marker sets remain conflicts. */
export interface Conflict {
  startLine: number;
  endLine: number;
  git?: string;
  linear?: string;
}

/**
 * A marker line and the lines its marker block spans: the marker line
 * alone, or for a marker in a callout, the callout and the color comment
 * before it.
 */
export interface MarkerLine {
  value: string;
  startLine: number;
  endLine: number;
  /** For a marker in a callout, the callout's first line. */
  calloutLine?: number;
}

export function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function lineText(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/** A line of a top-level quote or callout without its quote prefix. */
function unquote(text: string): string {
  return text.replace(/^ {0,3}> ?/, '');
}

/**
 * Exact visible marker lines, excluding literal code and quoted examples.
 * A marker counts on a line of its own (the first form of the mark) or as
 * a line of a top-level callout: the one the sync writes, whatever its
 * alert kind or color, so a callout changed in Linear stays a conflict.
 * Markers in code, inline code, HTML, a plain quote, or a callout inside
 * another block are examples.
 */
export function findMarkerLines(text: string): Map<number, MarkerLine> {
  const { head, body } = splitFile(text);
  const offset = lineCount(head);
  const tree = parse(body);
  const source = lines(body);
  const callout = (node: Nodes, ancestors: readonly Nodes[]) => ancestors.length === 1 && isCallout(node, body);
  // Each line is looked up once, so the search is linear in lines and nodes.
  // Excluded ranges can nest: count the ranges open at each line, adding one
  // where a range starts and taking one away after it ends.
  const opened = new Int32Array(source.length + 2);
  visit(tree, (node, ancestors) => {
    if (['code', 'inlineCode', 'html', 'blockquote'].includes(node.type) && !callout(node, ancestors) && node.position) {
      opened[Math.min(node.position.start.line, source.length + 1)]!++;
      opened[Math.min(node.position.end.line + 1, source.length + 1)]!--;
    }
  });
  // Top-level callouts: [first line, last line, first line of the block with
  // its color comment]. They do not overlap, so each line is in at most one.
  const quotes: [number, number, number][] = [];
  const quoteAt = new Int32Array(source.length + 1).fill(-1);
  tree.children.forEach((node, index) => {
    if (!callout(node, [tree]) || !node.position) return;
    const previous = tree.children[index - 1];
    const first = node.position.start.line;
    const last = node.position.end.line;
    for (let line = first; line <= Math.min(last, source.length); line++) quoteAt[line] = quotes.length;
    quotes.push([first, last, isCalloutComment(previous) ? previous!.position!.start.line : first]);
  });
  const values: readonly string[] = Object.values(MARKERS);
  const found = new Map<number, MarkerLine>();
  let open = 0;
  source.forEach((text, i) => {
    const line = i + 1;
    open += opened[line]!;
    if (open > 0) return;
    const quote = quotes[quoteAt[line]!];
    const value = quote ? unquote(lineText(text)) : lineText(text);
    if (!values.includes(value)) return;
    found.set(line + offset, quote
      ? { value, startLine: quote[2] + offset, endLine: quote[1] + offset, calloutLine: quote[0] + offset }
      : { value, startLine: line + offset, endLine: line + offset });
  });
  // Markers pasted into one callout bound each other: the callout's head goes
  // with the first, its tail with the last, and each other marker is its own line.
  const inCallout = [...found].filter(([, marker]) => marker.calloutLine !== undefined);
  inCallout.forEach(([line, marker], index) => {
    const previous = inCallout[index - 1]?.[1];
    const next = inCallout[index + 1]?.[1];
    if (previous?.calloutLine === marker.calloutLine) marker.startLine = line;
    if (next?.calloutLine === marker.calloutLine) marker.endLine = line;
  });
  return found;
}

/** The marker value at each marker line. */
export function markerLines(text: string): Map<number, string> {
  return new Map([...findMarkerLines(text)].map(([number, { value }]) => [number, value]));
}

/**
 * The text between two marker blocks, without the blank lines next to them:
 * the lines of `source` strictly between the one-based lines `after` and `before`.
 */
export function conflictVersion(source: readonly string[], after: number, before: number): string {
  // Move both ends past the blank lines and slice once, so a long blank run costs one pass.
  let start = after;
  let end = before - 1;
  while (start < end && lineText(source[start]!) === '') start++;
  while (end > start && lineText(source[end - 1]!) === '') end--;
  return source.slice(start, end).join('').replace(/\r?\n$/, '');
}

/**
 * Conflict state comes only from the text, including partially removed
 * markers. A conflict spans its marker blocks: callouts and color comments
 * included.
 */
export function detectConflicts(text: string): Conflict[] {
  const source = lines(text);
  const found: Conflict[] = [];
  let start: MarkerLine | undefined;
  let middle: MarkerLine | undefined;
  for (const marker of findMarkerLines(text).values()) {
    if (marker.value === MARKERS.git) {
      if (start !== undefined) found.push({ startLine: start.startLine, endLine: marker.startLine - 1 });
      start = marker;
      middle = undefined;
    } else if (marker.value === MARKERS.linear && start !== undefined && middle === undefined) {
      middle = marker;
    } else if (marker.value === MARKERS.end && start !== undefined) {
      found.push(middle === undefined
        ? { startLine: start.startLine, endLine: marker.endLine }
        : { startLine: start.startLine, endLine: marker.endLine, git: conflictVersion(source, start.endLine, middle.startLine), linear: conflictVersion(source, middle.endLine, marker.startLine) });
      start = undefined;
      middle = undefined;
    } else if (start === undefined) {
      found.push({ startLine: marker.startLine, endLine: marker.endLine });
    }
  }
  if (start !== undefined) found.push({ startLine: start.startLine, endLine: source.length });
  return found.sort((a, b) => a.startLine - b.startLine);
}
