// Lint rules: Markdown that formatting or sync would lose or alter. `fix` never rewrites
// a file with one of these, except the FIXED_RULES it writes in Linear's form; the
// author decides what to keep. A rewrite can still take a file past the content limit:
// `fix` saves it, and content-too-long reports it. Each message says what Linear does
// and what the author can do about it.

import { CONTENT_LIMIT } from '../linear/facts.ts';

export { CONTENT_LIMIT };

export const LINT_RULES = {
  footnote: 'Footnotes are dropped.',
  subscript: 'Tilde subscript is dropped.',
  'table-escaped-pipe': 'A pipe in a plain table cell, escaped or written as a character reference, comes back from Linear unescaped, which splits the row. Put the cell text in inline code, or rephrase it without the pipe.',
  'table-hash-cell': 'A table body cell starting with # becomes a heading.',
  'table-list-cell': 'A table body cell starting with -, + or * and a space, or with a number and ), becomes a list, which Linear writes with * or a number and a dot. Put a backslash before the -, + or *, or reword the cell.',
  'table-quote-cell': 'A table body cell starting with > becomes a quote, and Linear drops the >; a cell starting with >> can take the rows and text below it into the cell. Run fix to write it as \\>, or put a backslash before the > yourself.',
  'image-in-link': 'The link around an image is dropped.',
  'content-too-long': "This document exceeds Linear's 250,000-character content limit. Linear refuses the whole document, so the sync leaves the file out until it fits. The author must decide how to shorten or split it.",
  'markdown-complexity': 'Markdown trees over 128 levels deep or 500,000 nodes are rejected, as are tables whose short rows, padded to the header width, would add over 250,000 characters or take the tree over that node limit, reference links whose destinations, each written in full, would take the text over 250,000 characters, paragraphs whose inline syntax, or whose many lines continued without their quote or list prefix, would take too long to parse, long chains of tables that each end at a line without a pipe right above the next table, nested lists that take too much work to format with reference links, and paragraphs with many space references (`&#32;`) where one of them cannot become a space.',
  'duplicate-title': 'Two or more files map to one document title.',
  'table-alignment': 'Table column alignment is dropped. Remove the colons from the separator row to accept that.',
  'link-scheme': 'Links must use http, https, mailto, a path or a fragment. Change the destination, or write the address as inline code.',
  'link-without-text': 'Linear drops a link without text, and its URL with it. Run fix to write the URL as the link text, or write the text yourself; a link with neither text nor URL needs text or removal.',
  'link-title': 'A link title is dropped. Remove the title, or move its text into the link text.',
  'image-title': 'An image title is dropped from the Markdown. Remove the title, or move its text into the alt text.',
  'code-in-emphasis': 'Bold or italic around inline code is dropped from the code. Write the code without emphasis, or emphasize the words around it.',
  'hard-break-backslash': 'A backslash line break becomes a plain line break. Run fix to write it as Linear does; where fix leaves it, put the text on one line or start a new paragraph.',
  'setext-heading-lines': 'Linear keeps only the first line of a heading underlined with = or - as the heading; the lines after it become a paragraph. Put the heading text on one line.',
  'table-header-pipe': 'A table whose header row has no | is plain text in Linear. Write the header row between pipes, as | Total |.',
  'code-span-padding': 'Linear drops a space at each end of inline code that starts and ends with a space, or that holds only three spaces or more, so the code reads differently. Remove the spaces at the ends of the code, or keep a space at one end only; write code of spaces alone as one or two spaces.',
  'hard-break-in-heading': 'A hard line break in a setext heading is lost when the heading is written as one line. Put the heading on one line, or move the text after the break below it.',
  'number-paragraph': 'A paragraph that is only a number and a dot or parenthesis, such as 7\\., comes back from Linear without the backslash, which reads as an empty numbered list item. Add text after the number, or remove the line.',
  'tab-reference-layout': 'Linear writes tab character references as literal tabs. Fix leaves this document as-is because a tab would change how Markdown reads it. Reword the text or use ordinary spacing.',
  'space-reference-edge': 'Linear stores a space character reference at the start or end of a paragraph, heading or list item as a space, and drops that space the next time the document is written, so no form of this text stays the same in Linear. Fix leaves this document as-is. Remove the reference, or keep the space inside the text.',
  'git-conflict-marker': 'Git conflict marker lines are rewritten as headings, quotes or collapsible sections. Resolve the conflict.',
  'section-opener': 'A line starting with >>> opens a collapsible section in Linear, which fix cannot write here: a section line without a title would open a section inside another one, or a >>> line without a title follows a +++ line that closed its sections, or a ++++ line, code or HTML would take in a closing line, or two >>> lines start on one line (>>> >>> Notes). Close a >>> section with a >>> line and a +++ section with a +++ line, or start the line with \\>.',
  'url-in-html': 'A URL inside raw HTML is turned into a Markdown link.',
  'unplaced-link': 'A web address Markdown finds inside other text, such as "www.example.com" in quotes, cannot be matched to its text in the source, for example because an escape or a character reference spells it, so fix cannot write it as a link. Write it in angle brackets or as a link.',
  'list-after-item-text': 'In a list item, Linear writes a list on the line right below the text or the list of another kind before it. When its first item is empty, starts with a list, or is numbered other than 1, Markdown reads that marker as part of the text above. Start the list with an item of text, numbered 1 in a numbered list.',
  'list-number-too-long': 'An ordered list numbered past 999999999: Linear numbers its items on from the first number, and Markdown reads a number of more than nine digits as text of the item above it. Start the list at a smaller number.',
  'block-first-in-list-item': 'A list item that starts with a heading, code, a quote, a collapsible section or another block is written in a form Markdown reads as an empty item. Start the item with a line of text and put the block below it.',
  'section-marker-text': 'A line that starts with +++ and text right after it (+++Plan) is text, but Linear opens a collapsible section from it when more of its list item, quote or document follows. Run fix to write it as \\+++Plan, or put a space after +++ to make it a section.',
  'plus-line-in-item': "A line of only + right below a list item's first line is text of the item in Markdown, but Linear reads it as an empty list item and the text after it moves. Run fix to write it as + followed by a no-break space, which Linear keeps as text, or remove the line.",
  'tab-indentation': 'A tab in the indentation of a list item, a quote or a code block, or after a list, heading or quote marker, is laid out differently by Linear, and text moves or is lost. Run fix to write the indentation with spaces, or replace the tabs with spaces yourself.',
  'ordered-task-list': 'An ordered task list becomes a bullet task list. Use a bullet task list, or an ordered list without checkboxes.',
  'image-not-in-repository': 'An image must be a relative path to a file of the repository, not a URL, an absolute path or a path outside it. Add the file to the repository and link it by its relative path, or run fix to write an HTTP(S) image as a link.',
  'image-file-missing': 'An image must name a file that exists in the repository, not a folder or a Markdown document.',
  'upload-file-refused': 'A file named as the sync names a captured upload fails the upload check: documents that link it are blocked when they change in Linear.',
  'document-in-assets-folder': 'A Markdown document cannot be inside a folder named assets, which holds the files documents embed.',
} as const;

export type LintRule = keyof typeof LINT_RULES;

/**
 * Whether a rule's finding holds its file back from Linear in the sync.
 * A rule blocks when Linear refuses the document, or would move, drop or
 * split its text: a lost URL, a split table row, text moving out of a list
 * item or into a collapsible section; or when Linear shows the text
 * differently while its export writes the same Markdown, so the change never
 * comes back (a table cell's `#` as a heading, tildes around a subscript
 * that the sync reads as the same Markdown in Linear's escaped form). It does not block when only
 * formatting is lost and the text stays where it was, or when Linear's own
 * export writes the construct: the sync writes such a file, and the loss
 * comes back from Linear as a change in the sync pull request.
 * `test/format/blocking.test.ts` holds each rule's evidence from the
 * fixture bank's recorded Linear forms.
 */
export const LINT_RULE_BLOCKS: { readonly [R in LintRule]: boolean } = {
  footnote: true,
  subscript: true,
  'table-escaped-pipe': true,
  'table-hash-cell': true,
  'table-list-cell': false,
  'table-quote-cell': false,
  'image-in-link': true,
  'content-too-long': true,
  'markdown-complexity': true,
  'duplicate-title': true,
  'table-alignment': false,
  'link-scheme': true,
  'link-without-text': true,
  'link-title': false,
  'image-title': false,
  'code-in-emphasis': false,
  'hard-break-backslash': false,
  'setext-heading-lines': false,
  'table-header-pipe': false,
  'code-span-padding': false,
  'hard-break-in-heading': false,
  'number-paragraph': false,
  'tab-reference-layout': false,
  'space-reference-edge': false,
  'git-conflict-marker': true,
  'section-opener': true,
  'url-in-html': true,
  'unplaced-link': false,
  'list-after-item-text': false,
  'list-number-too-long': false,
  'block-first-in-list-item': true,
  'section-marker-text': true,
  'plus-line-in-item': true,
  'tab-indentation': true,
  'ordered-task-list': false,
  'image-not-in-repository': true,
  'image-file-missing': true,
  'upload-file-refused': false,
  'document-in-assets-folder': true,
};

/**
 * Rules whose construct Linear's export never holds: Linear drops the
 * formatting, so a version with one was never what Linear held. Releases
 * before 1.0.2 held a file back for them, and their record of the `linear`
 * chain can still hold such a version of a file left out; the sync reads it
 * as left out there (`lintRecorded`), so the file is written now.
 */
export const NOT_IN_LINEAR_EXPORT: ReadonlySet<LintRule> = new Set<LintRule>(['code-in-emphasis', 'hard-break-backslash', 'image-title', 'link-title', 'ordered-task-list', 'table-alignment']);

/**
 * Warnings: text that may read differently from what its author meant, which
 * formatting and sync keep as it is. `lint` and `fix` print them, but they
 * never fail a command, a hook or CI, and never leave a file out.
 */
export const LINT_WARNINGS = {
  'image-made-link': 'fix wrote an image from a URL as a link to it, or as the text of the link around it: Linear shows no image. To show the image, add the file to the repository and link it by its relative path.',
  'link-text-from-url': 'fix wrote the URL of a link without text as its text: Linear drops a link without text. To show other words, replace the text.',
  'list-number-as-text': "A line in a list item starts with a number that Markdown reads as text of the item, though it looks like a nested numbered list: a nested list numbered other than 1 cannot follow the item's text, and a list indented four or more columns past the item's text is part of it. To make it a list, renumber its first item to 1., move it one level up, or remove a doubled number such as 14. 13. in the line above, and remove the backslash fix writes after each of its numbers (2\\.).",
} as const;

export type LintWarningRule = keyof typeof LINT_WARNINGS;

export interface Warning {
  readonly file: string;
  /** 1-based line in the file, front matter included. */
  readonly line: number;
  readonly rule: LintWarningRule;
  readonly message: string;
}

/**
 * Rules whose construct `fix` rewrites into Linear's form without changing
 * what the Markdown says: `lint` reports them until it has, and neither
 * `fixText` nor the `fix` command stops at them. Whether the sync writes
 * such a file before it is fixed is the rule's LINT_RULE_BLOCKS flag. A
 * backslash line break becomes a two-space break, which Linear keeps; where
 * that would change the document (a break in a heading, which `fix` writes
 * on one line, or a line that reads differently without its backslash),
 * `fixText` leaves the text as it is. A `>` that starts a table body cell
 * gets a backslash, the form Linear writes for that text. A link without
 * text gets its URL as the text; one without a URL stays with its author.
 * A line of plus signs with text right after them that Linear would read
 * as a section's title gets a backslash (`\+++Plan`). A lone `+` right
 * below an item's first line gets a no-break space after it, and the
 * indentation a tab takes in the Markdown structure is written with spaces.
 */
export const FIXED_RULES: ReadonlySet<LintRule> = new Set<LintRule>(['hard-break-backslash', 'link-without-text', 'plus-line-in-item', 'section-marker-text', 'tab-indentation', 'table-quote-cell']);

/**
 * Rules about where an image's file is, not about what Linear loses. The
 * sync rewrites a document's images into upload URLs before it brings the
 * text into Linear's form, so `fixText` does not stop at these; the `fix`
 * command still leaves a file with any finding to its author.
 */
export const IMAGE_PLACE_RULES: ReadonlySet<LintRule> = new Set<LintRule>(['image-not-in-repository', 'image-file-missing']);

export interface Finding {
  readonly file: string;
  /** 1-based line in the file, front matter included. */
  readonly line: number;
  readonly rule: LintRule;
  readonly message: string;
}
