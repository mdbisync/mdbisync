# Markdown in Linear's form: `lint` and `fix`

Linear stores documents in its own Markdown form and rewrites what it
receives: list bullets, emphasis markers, link destinations, tables and
more. When git holds a different but equivalent form, every sync would
rewrite whole documents, and git and Linear could keep reformatting each
other. Some constructs Linear does not rewrite but loses: a footnote, a link
title, a table's column alignment.

mdbisync keeps the synchronized branch in Linear's form:

- `fix` rewrites a file into the form Linear stores, so a round trip through
  Linear changes nothing;
- `lint` reports what Linear would lose or alter, and files that are not yet
  in Linear's form;
- neither of them rewrites a construct Linear would lose. A file with such a
  construct is left exactly as it is, and you decide what to keep.

The sync itself compares a document with its file by what the Markdown
says, not by its bytes. When Linear returns a document in a spelling of its
own that reads as the same Markdown (a final newline, a backslash before a
`-` that opens a table cell, `*` for `_`), the file keeps its text: no
change is recorded and no sync pull request is opened for it.

Text the sync takes from Linear goes through `fix` before the sync commits
it, so the `linear-format` hook finds nothing to change in it. Linear's own
text is not always in that form: it can store a table cell with a trailing
space (`| a  |`), which `fix` writes as `| a |`. The sync takes only such
re-spellings: a text that `fix` would change into another document (a
setext heading's two lines written as one) stays as Linear has it. A file
whose text Linear only re-spells keeps its own text, and a text with a lint
finding that `fix` leaves to the author stays as it is, as with `fix`
itself.

`fix` runs as the `linear-format` pre-commit hook, which every
synchronized repository needs, and `lint` as the optional
`linear-format-check` hook (see [Install the hook](#install-the-hook)).

The rules come from experiment, not documentation: every fixture of the test
bank (`test/fixtures/`) was written to Linear and read back, and the
recorded forms are the tests of `lint` and `fix` (`test/probe/README.md`).

## Commands

```sh
mdbisync lint [path ...]
mdbisync fix [path ...]
```

A path is a file or a folder; a folder is searched for `.md` files, skipping
`.git` and `node_modules` and not following symbolic links. A path that is a
symbolic link, or whose folders pass through one or differ in case from the
names on disk, is refused, so `fix` never rewrites a file outside the given
tree. Without a path, the current folder is searched.

| Exit code | `lint` | `fix` |
| --- | --- | --- |
| 0 | every file is in Linear's form and has no finding | nothing changed and nothing was found |
| 1 | a finding, or a file `fix` would change | a file changed, or a finding `fix` leaves to you |
| 2 | an unknown option, a path that does not exist, or a path refused for a symbolic link or its case | the same |

Each finding is one line, `file:line: rule: message`, with the line counted
from the top of the file, front matter included:

```text
notes/plan.md:12: footnote: Footnotes are dropped.
notes/setup.md: not in Linear's form; run fix
```

Both commands also print [warnings](#lint-warnings), as
`file:line: warning: rule: message`. A warning never changes the exit code.

Control characters in a printed file name, line breaks and tabs included, and
backslashes are written as `\uXXXX` escapes, so every finding stays on one
line. When a file
is replaced or turned into a symbolic link while `fix` runs, `fix` leaves it
alone and prints `file: moved while fix ran; left unchanged`.

What both commands leave alone:

- **YAML front matter**, between `---` lines at the top of the file. It never
  goes to Linear, so it is kept byte for byte, together with a byte order
  mark and the blank lines after it. Other front matter, such as TOML
  between `+++` lines, is not recognized: it is Markdown body like the rest.
- **Relative image and file paths.** The sync uploads the files and maps the
  paths; `fix` keeps the path as written, only encoding characters such as
  spaces. Every image must be such a path to a file of the repository (see
  [`image-not-in-repository`](#image-not-in-repository)); links to web
  pages and other URLs are fine. In Linear, a link typed as a relative
  path to a file other than a Markdown document is blocked (`image-blocked`):
  the sync would upload the file
  it names, so only the repository chooses which files reach Linear. A
  link the file already had stays allowed.
- **The sync's conflict markers.** A conflict the sync writes is three
  one-line warning callouts (`> **Sync conflict: git version**` and so on,
  each with Linear's color comment above it) around the two versions as
  ordinary text, and passes both commands unchanged, as do the bold marker
  paragraphs earlier versions wrote ([conflicts](conflicts.md) shows them
  and how to resolve them). Git's own conflict markers do not: see
  [`git-conflict-marker`](#git-conflict-marker).
- **Constructs Linear keeps as they are**, though it may show some as plain
  text: raw HTML without URLs, HTML comments, `<details>`, `<u>`, `<sub>`,
  `==highlight==`, `^superscript^`, definition lists, `> [!NOTE]` alerts,
  Mermaid and other code fences, two-space line breaks, and escapes that
  matter (`\*`, `\[`).
  [How documents look in Linear](#how-documents-look-in-linear) shows
  how Linear's editor displays some of them: alerts as callouts, Mermaid
  as diagrams, `<details>` as literal text.

## What `fix` changes

`fix` writes the block structure the way Linear writes it, and copies inline
text from the file with a few targeted rewrites. A second run changes
nothing.

Blocks:

- Line endings become LF, extra blank lines between blocks collapse to one,
  and the final line break goes. A document that ends with a table, also
  one at the end of a quote or list item, keeps one final line break, as
  Linear writes it.
- Setext headings (text underlined with `===` or `---`) become `#`
  headings, and closing hashes go: `## Summary ##` becomes `## Summary`.
  A setext heading whose text runs over several lines is left to you
  ([`setext-heading-lines`](#setext-heading-lines)).
- An empty heading or quote keeps a space after its marker, as Linear
  writes it: `##` becomes `## `, and `> >` becomes `> > `.
- Thematic breaks become `---`: `***` becomes `---`.
- Bullets become `*`: `- item` becomes `* item`.
- Loose lists become tight: the blank lines between items go, and a nested
  list follows its paragraph on the next line (where Markdown would read
  its first marker as text, see [`list-after-item-text`](#list-after-item-text)). In a list item, a list of
  another kind (bullet, numbered, task) follows the list before it on the
  next line too, where its first line can start a list there, and so does
  a list after code, a quote, a heading, a rule or a table.
- Two or more blank lines after an empty item end the list in Linear:
  `fix` keeps two there (`2. `, two blank lines, `3. c`). Elsewhere they
  collapse like other blank lines between items. The list after them
  starts at the number its first item has, as in Linear: `1. `, two blank
  lines, `1. b` stays as it is.
- A list that starts an item goes below the item's marker line, which
  keeps its space: `fix` writes `1. 2.` as `1. ` above `   2. `, and
  `* * a` as `* ` above `  * a`.
- Ordered lists use dots and count up from their start: `1) a` becomes
  `1. a`. Numbers are right-aligned to the widest one, and every item's
  content lines up past it: in a list of ten items, the first is written
  ` 1. a` above `10. j`.
- An empty item keeps a space after its marker: `*` becomes `* `.
- A lone `2.` or `*` on the line after an item's first line is the item's
  text, since an empty marker cannot interrupt a paragraph, but Linear reads
  it as an empty item nested in that item. `fix` writes it at the item's
  content with a space after it, as Linear does: `1. Plan` followed by
  `        2.` is written `1. Plan` and `   2. `. Spaces or a tab at the end of
  the item's first line go, as Linear drops them there. Indented four or
  more columns past the content, the line reads as indented code in Linear;
  `fix` writes the same form there. Numbered lines after it (`2. step`,
  `3. pack`, not `1.`) become the items of a list in Linear, nested in the
  empty item where they reach its content: `fix` writes them that way,
  unescaped, which still reads as the paragraph's text. A line of only its
  number becomes an empty item (`3. `), and text that starts with marks
  (`2. **Tip**`) stays an item's text; a heading or quote there would open
  a block in Linear's item, so such a line stays escaped text. Linear reads the
  line as text under a quote, after more lines of the paragraph, before
  other text or an ordered list in the item, and with `)` or `+`: there it
  stays as it is. After a line break at the end of the item's first line it
  stays as it is too.
- Task items use `-` and an uppercase `X`: `* [x] done` becomes
  `- [X] done`. A checkbox without a label keeps one space after it. Text
  right after the checkbox gets a backslash where Linear writes one: before
  a `-` or `>`, a `+` followed by a space, one to six `#` followed by a
  space or nothing, and a number's dot followed by a space or tab (which
  becomes a space): `- [ ] 2. a` becomes `- [ ] 2\. a`. A checkbox that
  starts the line below a bare marker, with text after it, makes a task
  item, as in Linear, also when spaces follow the marker: `-` and
  `  [ ] Pack` on the next line become `- [ ] Pack`.
- A list marker at the start of an item's text opens a list nested in the
  item, also where the item's list follows a paragraph: `Note` followed by
  `1. 3. plum` is written `Note`, a blank line, `1. ` and `   3. plum`. A
  marker with a backslash (`1. 3\. plum`) stays text. Inside a list item
  Linear writes such a list right below the item's text, which Markdown
  reads as text: that is the
  [`list-after-item-text`](#list-after-item-text) rule.
- A paragraph's text that starts like a list marker gets its marker
  escaped, so it stays text. Text split off at an image gets the same escape.
  A literal number followed by a dot and whitespace also gets its dot
  escaped when it starts a paragraph line. A tab or nonbreaking space
  immediately after that dot becomes a space. A number and dot alone on a
  paragraph line before its last get the escape when spaces follow the dot,
  as Linear writes them; in a list item a bare `2.` there is written
  `2\. `, which Linear keeps as text where it would otherwise end the
  paragraph with an empty item.
  Linear keeps such text but can return `4\) pear` and a lone `\+` without
  their escapes. The sync restores an escape where the text would read as
  a block. A lone `+` on a paragraph continuation line stays plain.
  As the second line of a list item's text, also as its last line, Linear
  reads a lone `+` as an empty item (four or more columns past the item's
  text, as code) and drops the backslash of `\+`: there
  `fix` writes `+` and a no-break space at the column of the item's text,
  which Linear keeps as text. Under a quote, and on later lines, the `+`
  stays as it is. Until then `lint` reports the plain `+` as
  [`plus-line-in-item`](#plus-line-in-item).
- A line that opens with three or more `>` signs is a collapsible section
  in Linear, not a nested quote, and `fix` writes it as Linear does: the
  rest of the line becomes the title of a `+++` line, and the section holds
  the blocks after it up to a `>>>` line without a title, or else to the
  end of the document, list item or quote it is in. A `+++` line closes it
  there. A line `>>> Plans` followed by `Some text` is written as three
  blocks, one blank line apart: `+++ Plans`, `Some text` and `+++`. A
  `>>>` line without a title closes every section still open there; with
  none open, it opens one without a title (`+++` and a space). With spaces
  between the signs (`> > >`), or when the first sign continues a quote
  above, it stays a quote. In a file that also has `+++` lines, Linear
  pairs the two kinds apart: a `+++` line without a title closes the
  innermost `+++` section, a `>>>` line without a title every `>>>`
  section, and closing a section closes the sections inside it. `fix`
  writes them so, with one `+++` line for each section closed. A section
  line without a title that would open a section inside another one, or a
  `>>>` line without a title after a `+++` line closed its sections, or
  two `>>>` lines on one line (`>>> >>> Notes`), is left to you
  (`section-opener`).
- A section marker is a run of `+` signs followed by a space, a tab or
  the line's end; Linear writes a section's title line as `+++ Title`.
  A run of more than three signs is a section marker too, and `fix`
  writes it with three: `++++ Tip` and a closing `++++` become `+++ Tip`
  and `+++`. A closing marker pairs only with an opener of its own width,
  so a list item, quote or document that mixes widths is left to you.
- Signs with text right after them (`+++Plan`, `++++Tip`) are text.
  Linear writes such text back without a backslash, but reads it as a
  section's title when more of its list item, quote or document follows,
  also on the next line. There `fix` escapes it (`1. \+++Plan` with a
  nested list below it), the
  [`section-marker-text`](#section-marker-text) rule. As the last line of
  a paragraph above it, Linear splits it off as a paragraph of its own, so
  `fix` escapes it there too. As the only line of the last paragraph of its
  container (`1. +++Plan` followed by the next item) it stays as you wrote
  it: Linear keeps it as text.
- A bare `+++` opens an untitled section when it has a body or a closing
  marker and there is no section open in the same document, list item or
  quote. `fix` writes that opener with one trailing space, as Linear does.
  A bare marker inside a section closes the innermost section and is written
  without trailing whitespace. A final bare marker with no section to close
  stays plain text.
- A section marker that starts a list item or quote opens a section when
  more of the item or quote follows it, also on the next line: Linear reads
  `1. +++ Plan` followed by `   first step` as a section titled `Plan`. In a
  quote `fix` writes it as Linear does. In a list item it is
  [`block-first-in-list-item`](#block-first-in-list-item). A marker that is
  the item's only text stays text.
- An empty list item followed by a blank line and a section is an empty
  item with the section after it, outside the item, as Linear reads it.
- Lazy quote lines get their `>`. A blank line between blocks in a quote
  is a bare `>`; a blank line inside a code block in a quote keeps the
  space (`> `), as Linear writes it. A lazy line of only `-` or `=` in a
  quote or list item gets its `>` or indent and a backslash, as Linear
  writes it (`> \--`), so it stays text and does not turn the line above
  into a heading. In a link label or an image's alt text that runs over
  lines, it is indented four spaces after its `>` or indent instead. Inside
  a code span it joins the line above, like every line of a code span.
- Linear's color comment of a callout (`<!-- linear:callout color=... -->`)
  stays directly above its callout, with no blank line between them.
- Tilde fences and indented code become backtick fences. A fence whose info
  string holds a backtick stays a tilde fence, since a backtick fence cannot
  carry one. A list right after indented code is a list, as in Linear, also
  when its first number is not 1 (`    code` and `2. b` below it).
- A code block outside a quote or list item loses the blank lines before
  its closing fence. Linear returns such a block with one of them fewer
  each time it is written, so only a block without them comes back
  unchanged. In a quote or list item the blank lines stay; in a list item
  a blank line inside a code block keeps the item's indentation, as Linear
  writes it.
- `$$` math becomes a `math` fence.
- Tables get outer pipes and short separators (`| -- | -- |`), and a row
  gets as many cells as the header. A line without `|` right after a table
  ends it, as in Linear: `fix` writes a blank line before it, and it and the
  lines below it become a paragraph (GFM reads them as rows). When those
  lines would form a block a lint rule reports, such as a table whose header
  row has no `|`, `fix` leaves the file to you. A cell containing only `#` is written
  as `\#`, preserving its text, and an escaped `#` that starts a cell keeps
  its escape (a bare one in a body cell is the
  [`table-hash-cell`](#table-hash-cell) rule). A `-` that starts a cell's
  text gets a backslash (`| \-1.5 |`), and an escaped `+` that starts a
  cell loses it unless a space, a tab, a backslash, a character reference,
  another `+` or the cell's end follows (`| +1 |`), as Linear writes them. A
  `>` that starts a body cell's text gets a backslash (`| \> Draft |`), the
  [`table-quote-cell`](#table-quote-cell) rule. In a header cell, a
  starting `>` gets a backslash too, and so do a `+` that a space and text
  follow and a number's dot that whitespace and text follow
  (`| \+ Plan | 1\. Step |`). A line break tag in a cell
  (`<br>`, `<br/>`, `<br />`) is written as `&#10;`, as Linear writes it.
  Linear shows it as a line break; GitHub shows it as a space. A body cell
  keeps a nonbreaking space around its text; a header cell loses it, as
  Linear writes them. A body cell of only a number and a dot gets a
  space after the dot (`| 12.  |`): Linear holds it as an empty numbered
  list. A body cell that starts with another list marker is the
  [`table-list-cell`](#table-list-cell) rule, and a table whose header row
  has no `|` the [`table-header-pipe`](#table-header-pipe) rule.
- An image does not share a paragraph with text: the text before and after
  it becomes its own paragraph. Where that text would start another block,
  a backslash escape keeps it text: in
  `Before ![a](x.png) # x`, the text after the image is written as `\# x`.
  Text that would be only a number and a dot (`3\.`) is the
  [`number-paragraph`](#number-paragraph) case: `fix` leaves the file to you.
  The same holds for a quote, rule, list marker, code fence, HTML tag,
  `[label]:` definition, `$$` or `+++` line, Git conflict marker, a `===`
  or `---` underline and a table's delimiter row. Linear drops some of
  these escapes from its export. A pull puts the escapes back for literal
  block starts. When a table or collapsible section exports the same Markdown
  as paragraph text, the sync uses the accepted file's escapes to tell them
  apart. A new document with the canonical block spelling keeps that block.
- A list item holding only a link to a relative file other than Markdown
  takes the form Linear uses for the uploaded file. A video (`.mp4`,
  `.mov`, `.webm`) in a bullet item stays on the marker's line without
  angle brackets. MP3 links in bullet and numbered items and WAV and Ogg
  links in bullet items stay on the marker's line with angle brackets,
  as in `* [Name](<path>)`. An MP3 link in a task item goes on the
  continuation line after the checkbox. The WAV and Ogg forms for numbered
  and task items are unconfirmed. Where the formatter uses a file block,
  the marker stands on its own line and the link goes below it. When the link
  does not name a file in the repository (the file is missing, the path is
  a folder, starts with `/` or leads outside the repository), the sync
  cannot upload it and Linear keeps a plain link, so `fix` writes
  `* [Name](<path>)`. `fix` resolves links from
  the folder it runs in, which for the hook is the repository's top
  folder. If `fix` uses a file block for a repository file that the sync
  did not upload, Git keeps the hook's file block and the sync sends
  Linear the plain link `* [Name](<path>)`.

Inline text:

- Underscore emphasis becomes asterisks: `__bold__ and _em_` becomes
  `**bold** and *em*`. Text that is both bold and italic throughout a
  span uses three asterisks, as in `***note***`.
- Asterisks that read as text are escaped. `**Birch****Pine**` becomes
  `**Birch\*\*\*\*Pine**`, and `**Inventory` becomes `\*\*Inventory`.
  Consecutive bold spans join when they can keep their formatting.
  Bold immediately inside another bold span is folded into the outer span.
  In a chain of four-asterisk boundaries such as `**a****b****c**`,
  Linear writes `**ab**c`.
  An empty bold run before a bold run, as in `****Plan**.**`, bolds only
  the text up to the next `**` in Linear: it becomes `**Plan**.`.
  Bold opened again inside bold ends at the first closing `**` in Linear;
  later bold runs inside stay bold and the outer closing `**` goes:
  `**Pack **tent** rope **map** food** water` becomes
  `**Pack tent** rope **map** food water`. So in `**(**notes**)**`, Linear
  leaves the closing punctuation outside, as `**(notes**)`. A pair of stars
  enclosing italic spans separated by spaces goes, so `**a* *b**`
  becomes `*a* *b*`.
- Adjacent links to the same destination become one link, since Linear
  holds a link as a mark on its text. Bold, italic or strikethrough around
  a part goes inside the label: `[Shop](https://a.test)**[Sale](https://a.test)**`
  becomes `[Shop**Sale**](<https://a.test>)`. A space, a line ending or
  another destination keeps links apart, and so does a `!` before them.
- Bold around a single link moves into the link label. For example,
  `**[Map](https://example.com)**` becomes `[**Map**](<https://example.com>)`.
  When the bold link is followed immediately by punctuation inside the
  same span, the punctuation gets its own bold marks. A leading bold italic
  link likewise carries its marks in the label, with separate marks for the
  text that follows it. When the text starts with a space, Linear writes
  `*** text***`. CommonMark renders those asterisks literally.
  When bold spans multiple lines, `fix` closes it and reopens it on each line.
- Link destinations go in angle brackets: `[a](https://example.com/x)`
  becomes `[a](<https://example.com/x>)`. A backslash, `|`, `^`, `{` and
  `}` in a destination are percent-encoded, as Linear writes them:
  `[a](https://example.com/a\b)` becomes
  `[a](<https://example.com/a%5Cb>)`. So are characters outside ASCII, as
  UTF-8: `[a](https://example.com/café)` becomes
  `[a](<https://example.com/caf%C3%A9>)`, and such a host is written in its
  ASCII form (for `café.example`, `xn--caf-dma.example`). The link text
  stays as written. A `%` that starts no escape becomes
  `%25`. In a relative path that is not valid percent-encoding, every `%` is
  written `%25`, so the link still names the same file.
- A code span that runs over lines is written on one line, as Linear
  writes it: each line ending becomes a space, and the next line's
  indentation past its quote or list prefix stays code text (a tab a list
  prefix takes in part leaves its other columns as spaces; one a quote's `>`
  takes in part stays a tab, as Linear reads it). `` `make `` on
  one line and `` all` `` on the next becomes `` `make all` ``. A code span
  in an image's alt text keeps its lines, and so does one whose joined line
  would hold a `|`, which could make it a table's head row.
- A code span is written between as few backticks as Linear uses: one,
  or one more than the longest run of backticks in the code, with a space
  inside each fence only when the code holds a backtick. ``` ``make`` ```
  becomes `` `make` ``, and the padding Markdown strips goes:
  `` ` make ` `` becomes `` `make` ``. Code whose outer spaces Linear
  would drop is reported as [`code-span-padding`](#code-span-padding).
- Reference links and images are written inline, and their definitions go.
- Literal square brackets in text are escaped, including those written as
  character references. For example, `# [Shelf] Inventory` becomes
  `# \[Shelf\] Inventory`. Linear callout markers such as `> [!TIP]` keep
  their brackets. A titled or folded Obsidian callout becomes an ordinary quote.
- Autolinks and bare URLs become links: `See https://example.com now.`
  becomes `See [https://example.com](<https://example.com>) now.` The link
  text reads exactly as the URL: backslashes are doubled, and characters
  that would be markup there are escaped:
  `https://example.com/a~b~c` becomes
  `[https://example.com/a\~b\~c](<https://example.com/a~b~c>)`.
  So do web addresses Markdown finds inside other text, where the bare URL
  rule does not apply: `Site: "www.example.com"` becomes
  `Site: "[www.example.com](<http://www.example.com>)"`.
  In a URL label, underscores between ASCII letters, digits or underscores
  stay plain, as in
  `[https://example.com/shelf_4](<https://example.com/shelf_4>)`.
  A trailing underscore in a URL path, query or fragment stays in the link.
  Matched parentheses can be part of the URL. An unmatched opening or
  closing parenthesis ends it. Outside paired delimiters, a run of periods
  before `*`, `~`, `_`, `,`, `;`, `!` or `?` ends the link before the
  periods. A run of trailing commas or semicolons leaves its last character
  outside the link.
- Bare addresses with recognized domain suffixes become HTTP links.
  `example.com/guide` becomes `[example.com/guide](<http://example.com/guide>)`.
  Relative paths, standalone Markdown filenames, and suffixes such as
  `.test` stay as text.
- Character references to characters outside ASCII become the characters,
  and so does `&amp;` unless a reference follows it:
  `Fish &amp; chips &mdash; &copy;` becomes `Fish & chips — ©`.
  `&nbsp;` becomes the nonbreaking space Linear stores for it, and other
  whitespace references such as `&ensp;` or `&#12288;` become their
  characters too. At the inner edge of bold, italic or strikethrough the
  character moves out of it, as Linear writes it: in `x **&nbsp;Tip** y`
  the nonbreaking space is written before `**Tip**`. Elsewhere
  next to `*`, `_` or `~`, a reference stays when its character would
  change what they mark. Such a space at the start or end of a paragraph,
  heading, item, quote or body cell stays, as Linear keeps it; spaces and
  tabs there go. Around a header cell's text it goes, since Linear drops it
  on its next write.
  Asterisk references such as `&#42;` become `\*`. Other ASCII references,
  such as `&lt;b&gt;`, `&quot;` and `&#65;`, stay as written.
- A space reference (`&#32;`, `&#x20;`) becomes a space, as Linear stores
  it; in a link label too. At the inner edge of bold, italic or
  strikethrough the space moves out of it: `x **&#32;Tip** y` becomes
  `x  **Tip** y`. Where a space would change what the text says (make a
  line break, a list item or HTML, or close a heading), the reference
  stays. At the start or end of a paragraph, heading, item or quote
  `fix` leaves the file to its author: see
  [`space-reference-edge`](#space-reference-edge). At the start or end of a
  table cell the space goes, since Linear drops it on its next write.
- A tab reference (`&#9;`, `&#x9;`) becomes a literal tab in inline
  text. At the inner edge of an emphasis mark it moves outside the mark.
  Where the tab would change how Markdown reads the text, `fix` leaves
  the file as written and reports [`tab-reference-layout`](#tab-reference-layout).
- Emoji shortcodes Linear knows become emoji, also in link text: `Done
  :tada:` becomes `Done 🎉`, and `:spiral_calendar_pad:` becomes `🗓️`.
  Linear knows Slack's names for emoji up to Unicode 14, one name per
  emoji. Other shortcodes stay text, in Linear and in the file: GitHub-only
  names such as `:albania:`, second names such as `:thumbsup:` (use
  `:+1:`), and newer emoji such as `:shaking_face:`. An escaped reference
  or shortcode (`\&amp;`, `\:tada:`) stays as written. Linear can
  read back an emoji added in its editor as the shortcode
  (`:spiral_calendar_pad:` for `🗓️`). The sync reads such a shortcode as
  its emoji: a file with the emoji is no change, and a pull writes the
  emoji.
- A backslash before anything but ASCII punctuation (a letter, a digit, a
  space) is a literal backslash, and it is doubled, as Linear doubles it:
  `$\pi$` becomes `$\\pi$`, and `C:\ 2026` becomes `C:\\ 2026`. So is a
  backslash that ends a paragraph, heading or item, where it breaks no
  line: `Path ends in \` becomes `Path ends in \\`.
- Redundant escapes inside a line go. `a \# b` becomes `a # b`, and
  `**\-10**` becomes `**-10**`.
  Text such as `\#tag` and `\+value` loses the escape when it cannot open a block.
  So does a line-start `\=`, except on a line of only `=` that would
  underline the paragraph above, and a `\-` or `\+` on a continuation
  line indented four or more columns past its list item or quote (`\-x`
  after any indentation).
  A `\-` before a space, a tab or the line's end, or a `\+` before a space
  or tab and text, that starts a continuation line one to three columns
  past where its list item's or quote's text starts (the line's start
  outside them) loses its escape in Linear and becomes a list item. `fix`
  writes that line at the column where that text starts, where Linear
  keeps the escape: under `1. Plan:`, a tab-indented `\- step` is written
  as `   \- step`.
  Escapes that keep text from becoming Markdown syntax or an emoji stay.
- A backslash line break (`\` at the end of a line) loses its backslash,
  as Linear writes it; spaces or a tab before it stay. Linear holds every
  line ending of a paragraph as a line break, so the break stays one there
  (see [`hard-break-backslash`](#hard-break-backslash)). The next line
  loses its own indentation, as in Linear, and its start is escaped as at
  a line's start: after `Run it \`, a line `  --flag` is written
  `\--flag`. A break written with two or more trailing spaces stays as it
  is.
- A `-` or `*` that starts a line of a paragraph as text gets a backslash,
  as Linear writes it: `-- a remark` becomes `\-- a remark`, and `*note`
  becomes `\*note`. After a continuation line's own indentation only the
  `*` gets one, and so does a `#` that would start a heading there: a
  continuation line `    # note` is written `    \# note`, and so is a
  `#` before a no-break space.
- A line whose text starts with a no-break space (or other whitespace
  outside ASCII) gets a backslash where Linear looks past that space: before
  a run of one to six `#` followed by whitespace or the line's end, and
  before the dot of a number followed by whitespace. A no-break space and
  `4. Rest` is written with `4\. Rest`. This holds in list items, quotes and
  body cells too; `-`, `+`, `>` and `4)` stay plain there.
- A literal `~` gets a backslash, as Linear writes it: `~$5` becomes
  `\~$5`. So does a literal `_`, unless the characters on both sides of it
  are ASCII letters, digits or `_`: `snake_case` and `a__b` stay, while
  `_note` becomes `\_note`, `value__ end` becomes `value_\_ end`, and
  `é_é` becomes `é\_é`. An escape the rule does not need goes:
  `file\_name` becomes `file_name`. Link text follows the same rule;
  strikethrough and code keep their characters.
- A backtick that opens no code span gets a backslash, as Linear writes it:
  ``a ` b`` becomes ``a \` b``.
- A continuation line of a paragraph keeps its own indentation, as Linear
  does: the quote's `>` or the item's indent is written in place of the
  source's, and spaces or tabs past it stay. A tab in the prefix itself,
  after a list, heading or quote marker, or in an indented code block's
  indentation is written as spaces; until then `lint` reports it as
  [`tab-indentation`](#tab-indentation). A tab that the item's indent
  covers only in part leaves its other columns as spaces: under `* item`, a
  line indented with one tab is written with four spaces. Later tabs stay
  tabs: under `1. Plan`, two tabs before `2. step` become four spaces and a
  tab before `2\. step`. Where `fix` writes a shorter prefix than the
  source's, a tab before text that could open a block becomes the spaces it
  spanned, except before an escaped number or a number with no space after
  its dot or parenthesis (`3.x`), which read as text anywhere. A lazy line,
  indented less than its item's content, whose text is such a number is
  written under the prefix alone: under `10.  Plan`, a tab before `2. step`
  becomes four spaces before `2\. step`.

## How documents look in Linear

A synchronized document is read and edited in Linear's editor. These
observations come from opening the documents of the test bank in that
editor after a sync and reading what it displays. They describe Linear's
display only: the text Linear stores and gives back is what the sections
above describe, so a construct that looks different here still round-trips.

| Construct | What Linear's editor shows |
| --- | --- |
| Headings, `#` and setext | Headings of the same level. |
| Bullet, nested and numbered lists | Lists with their nesting; a numbered list keeps its start number. |
| Task lists | Checkboxes with each item's checked state, also when nested or inside a quote. |
| Quotes | Quotes, including a quote inside a quote and a list inside a quote. |
| Code fence with a language | A code block labelled with that language. |
| Code fence without a language | A code block whose label Linear guesses from the content (one short sample was labelled "CSS"). The stored text has no language. |
| Mermaid fence | The rendered diagram, also several in one document and one inside a list item. A diagram Linear cannot parse shows its source with Linear's parse error. |
| Tables | Tables with all their rows and columns (30 columns checked), bold and strikethrough in cells, and images in cells. |
| Images | The image at its own size, served from Linear's upload storage: PNG, JPEG, animated GIF, WebP, SVG, BMP and ICO, also inside list items and table cells. An empty alt text stays empty. |
| Files (PDF, CSV, JSON, text, ZIP) | A link to the uploaded file; a list of such links shows as file cards with the name and size. |
| Unicode | Chinese, Arabic, emoji with joiners and flags as written; a shortcode Linear knows shows as its emoji. |
| `> [!NOTE]` and other alerts | A callout block. |
| `<details>` | Its HTML as literal text, not a collapsible section. |
| Right-to-left text | Paragraphs laid out left to right (checked with Arabic). |

Images and files show only when the sync could upload them: a document
that links a file over Linear's upload limit or a file the run cannot read
is left out (`upload-too-large`, `upload-unreadable`, see
[files left out](troubleshooting.md#files-left-out)). The sync also leaves
out a document whose image has a title, is not a file of the repository or
names a missing file, until the document or its image is fixed: see
[`image-title`](#image-title),
[`image-not-in-repository`](#image-not-in-repository) and
[`image-file-missing`](#image-file-missing).

## Lint rules

Each rule is a construct Linear would lose or alter, and its message says
what to do. `fix` never rewrites a file with a finding, so nothing is lost
silently; change the file yourself. The exceptions are
[`hard-break-backslash`](#hard-break-backslash),
[`plus-line-in-item`](#plus-line-in-item),
[`section-marker-text`](#section-marker-text),
[`tab-indentation`](#tab-indentation) and
[`table-quote-cell`](#table-quote-cell), which `fix` writes in a form
Linear keeps where it can, and HTTP(S) images, which `fix` writes as links
([`image-not-in-repository`](#image-not-in-repository)).

### Which rules hold a file back

The sync checks every file before it writes to Linear. A finding holds the
file back, and its document stays as it is, when Linear would refuse the
document or corrupt it: text that moves, is dropped or splits, a link
that loses its URL, or text Linear shows differently while its export
writes the same Markdown, so the change never comes back (a table cell's
`#`, a tilde subscript). Any other finding leaves the text in its place and
loses only formatting, or reports text Linear's own export writes: the sync
writes such a file, and what Linear drops comes back as a change in the
sync pull request. A file an earlier release held back for such a finding
is written on the next run. `upload-file-refused` is reported for a file
that is not a document, and the sync's upload check decides on it. When a
held-back file reaches the synchronized branch without the hook, the sync
opens the
[format problems pull request](sync-cycle.md#the-format-problems-pull-request)
with what `fix` writes for it and the findings left to you.

| Holds the file back | Written to Linear |
| --- | --- |
| `footnote`, `subscript`, `table-escaped-pipe`, `table-hash-cell`, `image-in-link`, `content-too-long`, `markdown-complexity`, `duplicate-title`, `link-scheme`, `link-without-text`, `git-conflict-marker`, `section-opener`, `url-in-html`, `block-first-in-list-item`, `section-marker-text`, `plus-line-in-item`, `tab-indentation`, `image-not-in-repository`, `image-file-missing`, `document-in-assets-folder` | `table-list-cell`, `table-quote-cell`, `table-alignment`, `link-title`, `image-title`, `code-in-emphasis`, `hard-break-backslash`, `setext-heading-lines`, `table-header-pipe`, `code-span-padding`, `hard-break-in-heading`, `number-paragraph`, `tab-reference-layout`, `space-reference-edge`, `unplaced-link`, `list-after-item-text`, `list-number-too-long`, `ordered-task-list` |

### `footnote`

Footnotes are dropped. Linear keeps the reference as plain text and drops
the note.

```markdown
The plan changed in May.[^1]

[^1]: After the budget review.
```

Instead, put the note in the text, in parentheses or in a section of notes.

### `subscript`

Tilde subscript is dropped. Linear keeps the letters and drops the
subscript.

```markdown
Water is H~2~O.
```

Instead, write `H<sub>2</sub>O` (kept as it is) or plain `H2O`. Double
tildes, `~~strikethrough~~`, are fine.

### `table-escaped-pipe`

A pipe in a plain table cell, escaped or written as a character reference,
comes back from Linear unescaped, which splits the row. Put the cell text in
inline code, or rephrase it without the pipe. Linear keeps `\|`, `&#124;`
and `&#x7C;` in the cell, but writes each back as a bare `|`. In inline code
(`` `a \| b` ``) the pipe is kept as it is.

```markdown
| Expression | Meaning |
| -- | -- |
| a \| b | either |
```

### `table-hash-cell`

A table body cell starting with # becomes a heading. Linear reads heading
syntax at the start of a body cell (`#` to `######`, alone or followed by a
space) as a heading: a lone `#` becomes an empty heading and the cell loses
its text. A header cell, or a `#` later in the cell or not followed by a
space (`Issue #`, `#5`), is not affected.

```markdown
| Name | No. |
| -- | -- |
| Example | # |
```

Instead, escape the first hash as `\#`, which keeps the text.

### `table-list-cell`

A table body cell starting with -, + or * and a space, or with a number and
), becomes a list, which Linear writes with * or a number and a dot. Put a
backslash before the -, + or *, or reword the cell. Linear holds the cell
as a list: `+ fee` comes back `* fee`, and `3)` comes back `3.`. A header
cell, an escaped marker (`\+ fee`), a marker without a space after it
(`+fee`) and a number with a dot (`12.`, `3. x`) keep their text. The rule
stops only `fix`: a list that someone adds to a cell in Linear is written
the same way, and the sync keeps such a document.

```markdown
| Item | Count |
| -- | -- |
| + fee | 3) |
```

### `table-quote-cell`

A table body cell starting with > becomes a quote, and Linear drops the >;
a cell starting with >> can take the rows and text below it into the cell.
Run fix to write it as \>, or put a backslash before the > yourself.
`| > Draft |` comes back `| Draft |`. A header cell, an escaped `\>`, a
`&gt;` and a `>` later in the cell keep their text. The sync sends such a
file as it is: Linear's own export starts a cell with `>` for an empty
quote inside a quote.

```markdown
| Item | Note |
| -- | -- |
| > Draft | Ready |
```

### `image-in-link`

The link around an image is dropped. A badge or a clickable picture loses
its link.

```markdown
[![Build status](images/build-status.svg)](https://example.com/builds)
```

Instead, put the image and the link side by side or on separate lines.
A badge served from another site is an image outside the repository:
`fix` writes it as text of the outer link
([`image-not-in-repository`](#image-not-in-repository)).

### `content-too-long`

This document exceeds Linear's 250,000-character content limit. Linear
refuses the whole document, so the sync leaves the file out until it fits.
The author must decide how to shorten or split it. The limit counts Unicode
code points of the text after the front matter. Such a document is not
checked further, so `content-too-long` is its only finding.

`fix` leaves a file already over the limit as it is. A rewrite can take a
file past the limit, for example when `fix` writes a bare URL as a link or
escapes a character as Linear does: `fix` saves the rewrite and reports
`content-too-long`, and `lint` and both hooks fail on the file until the
author shortens or splits it.

```text
A 260 KB log pasted into one Markdown file.
```

Instead, split the file into several documents.

### `markdown-complexity`

Markdown trees over 128 levels deep or 500,000 nodes are rejected, as are
tables whose short rows, padded to the header width, would add over 250,000
characters or take the tree over that node limit, reference links whose
destinations, each written in full, would take the text over 250,000
characters, paragraphs whose inline syntax, or whose many lines continued
without their quote or list prefix, would take too long to parse,
long chains of tables that each end at a line without a pipe right above
the next table, nested lists that take too much work to format with reference
links, and paragraphs with many space references (`&#32;`) where one of
them cannot become a space. This keeps traversal and formatting bounded independently
of the text length. `fix` writes every row of a table with as many cells as its
header, the form Linear stores, so a wide header over many short rows grows
far beyond its source. It also writes every reference link (`[text][ref]`)
inline with its own copy of the destination, so many short references to
one long definition grow the same way. The
parser's work on one paragraph, heading or table cell can grow with the
square of its size: many unresolved brackets, escapes or emphasis
markers, an unclosed `[` followed by many words, or tens of thousands of
short lines in one paragraph. The parser counts that work as it reads and
stops at a fixed budget that ordinary documents stay far below; split
such a paragraph with blank lines. The same holds for a paragraph in a
block quote or list item that goes on over thousands of lines without the
quote's `>` or the item's indent (lazy continuation lines): the parser
looks back over the paragraph for each such line, so it counts that work
too. Write the prefix on each line, or split the paragraph. `fix` ends a
table at its first row without a pipe, as Linear does, which can expose a
table in the lines below it; a chain of thousands of such tables would
take it minutes, so it stops at a budget. Put a blank line after each
table. `fix` writes a space reference as a space, moved out of the
marks around it (`**&#32;Tip**` becomes ` **Tip**`), where the block
still reads the same. When one of a paragraph's references would change
it (two before a line ending make a line break), `fix` checks each
reference by itself, reading the paragraph again for each, and stops at a
budget. Write that reference as a plain space or leave it out, or split
the paragraph.

A document with many nested list items using reference links and a large
set of link definitions can exceed the formatting limit. `lint` reports
`markdown-complexity`, `fix` leaves the file unchanged, and sync skips the
change for that document. Use inline links in nested lists or split the
document.

For example, this generates a document that exceeds the nesting limit:

```javascript
'> '.repeat(130) + 'Nested note.'
```

and this one a table whose padding is too large, from 2.4 KB of text:

```javascript
'|a'.repeat(300) + '|\n' + '|-'.repeat(300) + '|\n' + '|x|\n'.repeat(300)
```

and this one references whose destinations would be written 2,000 times:

```javascript
'[a][r] '.repeat(2000) + '\n\n[r]: https://example.com/' + 'x'.repeat(1000)
```

and this one a paragraph whose unresolved references take too long to parse, from 140 KB of text:

```javascript
'[a][r] '.repeat(20_000)
```

Reduce the nesting, fill in or split the table, write fewer references to a
long destination, split the paragraph, or split the document. `fix` leaves
the text unchanged.
Capture and initial import leave the document out of the current run,
preserve any previously accepted text, and continue with other documents.

### `duplicate-title`

Two or more files map to one document title. Their paths differ only in
letter case or Unicode normalization, and Linear cannot tell them apart.
Every such file is reported. Each finding names up to three of the other
files and counts the rest (`and 5 more`). The rule compares only the files a run is given: a commit hook
sees the staged files and the CI example checks the pull request's files, so
a new file that collides with one already committed is reported by
`pre-commit run --all-files` and by the sync, not at commit time or in a pull
request's CI run.

```text
guides/Install.md
guides/install.md
```

Instead, rename one of them.

### `table-alignment`

Table column alignment is dropped. Remove the colons from the separator row
to accept that. The separators are then plain: `| -- | -- |`.

```markdown
| Item | Price |
| :-- | --: |
| Tea | 3 |
```

### `link-scheme`

Links must use http, https, mailto, a path or a fragment. Change the
destination, or write the address as inline code. On pull, unsupported
links are removed together with their text.

```markdown
[Unsupported](javascript:alert%281%29)
```

### `link-without-text`

Linear drops a link without text, and its URL with it. Run fix to write the
URL as the link text, or write the text yourself; a link with neither text
nor URL needs text or removal. This holds for an inline link and a
reference link.

```markdown
See [](https://example.com/guide).
```

`fix` writes this as `See [https://example.com/guide](<https://example.com/guide>).`
and prints the [`link-text-from-url`](#link-text-from-url) warning. An
image without alt text (`![](images/logo.png)`) is not a link and is not
reported.

### `link-title`

A link title is dropped. Remove the title, or move its text into the link
text. This holds for an inline link and for a reference definition.

```markdown
See [the guide](https://example.com/guide "Install guide").
```

### `image-title`

An image title is dropped from the Markdown. Remove the title, or move its
text into the alt text.

```markdown
![Logo](logo.png "Company logo")
```

### `code-in-emphasis`

Bold or italic around inline code is dropped from the code. Write the code
without emphasis, or emphasize the words around it. Linear keeps the code
and loses the emphasis around it.

```markdown
Run **`npm test`** first.
```

### `hard-break-backslash`

A backslash line break becomes a plain line break. Run fix to write it as
Linear does; where fix leaves it, put the text on one line or start a new
paragraph. Linear keeps the break but drops the backslash: it holds every
line ending of a paragraph as a line break and writes it as a plain line
ending, which other Markdown renderers join into one line.

```markdown
First line\
Second line
```

`fix` writes this as `First line`, then `Second line` on the next line.
Spaces or a tab before the backslash stay. To keep the break for other
renderers too, end the line with two spaces instead: Linear keeps them.

`fix` leaves the file to you wherever dropping the backslash would change
the document:
in a setext heading, which it writes on one line (see
[`hard-break-in-heading`](#hard-break-in-heading)); where the backslash is
alone on its line, or right after a task checkbox; where the line would
read differently without its backslash (`#\`, `***\`, a `=` or `---`
underline, a table row, emphasis that the backslash lets close); and where
the break sits next to an image, which `fix` moves into a paragraph of its
own. There you can also end the line with two spaces or `<br>` yourself,
if the line still reads as you meant. A hook that trims trailing
whitespace in Markdown files removes those spaces, and with them the
break: exclude Markdown from it (see [Other fixing hooks](#other-fixing-hooks)).

### `setext-heading-lines`

Linear keeps only the first line of a heading underlined with = or - as the
heading; the lines after it become a paragraph. Put the heading text on one
line. `fix` would otherwise write the heading on one line, which is not what
Linear makes of it, so it leaves the file to you. Like
[`hard-break-in-heading`](#hard-break-in-heading), the rule stops only `fix`:
the sync sends such a file as it is, since Linear's own export of a rule,
text lines and another rule reads as such a heading. A line break inside a
code span is a space and keeps one heading.

```markdown
Plan
for May
========
```

### `table-header-pipe`

A table whose header row has no | is plain text in Linear. Write the header
row between pipes, as | Total |. Markdown reads a one-column table from a
header line without pipes over a delimiter row with them, but Linear keeps
all of its lines as text. The rule stops only `fix`; the sync sends such a
file as it is.

```markdown
Total
| --- |
| 5 |
```

### `code-span-padding`

Linear drops a space at each end of inline code that starts and ends with a
space, or that holds only three spaces or more, so the code reads
differently. Remove the spaces at the ends of the code, or keep a space at
one end only; write code of spaces alone as one or two spaces. Linear keeps the code itself, but writes it without the
padding that keeps its outer spaces: the example below comes back as
`` ` total ` ``, which reads as `total`. `lint` reports the line and `fix`
leaves the file as written; the sync sends it as it is.

```markdown
Run `  total  ` here.
```

### `hard-break-in-heading`

A hard line break in a setext heading is lost when the heading is written
as one line. Put the heading on one line, or move the text after the break
below it. Below the heading, that text becomes a paragraph.
`lint` reports the break's line and `fix` leaves the file as written.
Each `␠` below represents a trailing space.

```text
Paper lanterns␠␠
Above the gate
==============
```

A backslash break is reported as `hard-break-backslash`.

### `number-paragraph`

A paragraph that is only a number and a dot or parenthesis, such as 7\.,
comes back from Linear without the backslash, which reads as an empty
numbered list item. Add text after the number, or remove the line. Linear
keeps the paragraph as text but writes it as `7.`, and the next write turns
that into an empty item. The rule stops only `fix`; the sync sends such a
file as it is.

```markdown
Steps

7\.
```

### `tab-reference-layout`

Linear writes tab character references as literal tabs. Fix leaves this
document as-is because a tab would change how Markdown reads it. Reword the
text or use ordinary spacing.

In this example Markdown reads the tab as part of the list indentation.
The sync sends the file as written.

```markdown
1. &#9;Collect the seeds.
```

### `space-reference-edge`

Linear stores a space character reference at the start or end of
a paragraph, heading or list item as a space, and drops that
space the next time the document is written, so no form of this text stays
the same in Linear. Fix leaves this document as-is. Remove the reference,
or keep the space inside the text. The sync sends the file as written.

```markdown
1. Book the train&#32;
```

### `git-conflict-marker`

Git conflict marker lines are rewritten as headings, quotes or collapsible
sections. Resolve the conflict. An unresolved merge would reach Linear
mangled. Marker lines inside code (fences, indented code and inline code)
are text and pass.

```markdown
<<<<<<< ours
The meeting is on Monday.
=======
The meeting is on Tuesday.
>>>>>>> theirs
```

### `section-opener`

A line starting with >>> opens a collapsible section in Linear, which fix
cannot write here: a section line without a title would open a section
inside another one, or a >>> line without a title follows a +++ line that
closed its sections, or a ++++ line, code or HTML would take in a closing
line, or two >>> lines start on one line (>>> >>> Notes). Close a >>>
section with a >>> line and a +++ section with a +++ line, or start the
line with \>. Linear writes a section without a title as `+++ `, which
reads as a closing line when a section is open.

Elsewhere `fix` writes a `>>>` line as Linear's section (see
[What `fix` changes](#what-fix-changes)).

```markdown
+++ Earlier notes

Kept from last week.

>>>

Added today.

+++
```

### `url-in-html`

A URL inside raw HTML is turned into a Markdown link. That breaks the HTML:
`src="https://…"` becomes `src="[https://…](<https://…>)"`. The rule covers
any URL and any `src` or `href` attribute in an HTML block or tag.

```markdown
<img src="https://example.com/banner.png" alt="Banner" width="64">
```

Instead, use Markdown with an image file of the repository:
`![Banner](images/banner.png)`.

### `unplaced-link`

A web address Markdown finds inside other text, such as "www.example.com" in
quotes, cannot be matched to its text in the source, for example because an
escape or a character reference spells it, so fix cannot write it as a link.
Write it in angle brackets or as a link. For example,
`<https://www.example.com/a_b>` is a link `fix` writes. Until then, `fix`
leaves the file as it is; the sync sends it unchanged.
Lint can also flag adjacent addresses discovered in the same run of plain text.

```markdown
See "www.example.com/a\_b" for details.
```

### `list-after-item-text`

In a list item, Linear writes a list on the line right below the text or
the list of another kind before it. When its first item is empty, starts
with a list, or is numbered other than 1, Markdown reads that marker as
part of the text above. Start the list with an item of text, numbered 1 in
a numbered list. Linear keeps the list itself; only its written form reads
differently, so no form `fix` could write matches both. The rule stops
only `fix`; the sync sends such a file as it is.

```markdown
1. Plan

   2.
      * Call the team
```

### `list-number-too-long`

An ordered list numbered past 999999999: Linear numbers its items on from
the first number, and Markdown reads a number of more than nine digits as
text of the item above it. Start the list at a smaller number. Linear keeps
the items, so the rule stops only `fix`; the sync sends such a file as it
is.

```markdown
999999999. Pear
999999999. Plum
```

### `block-first-in-list-item`

A list item that starts with a heading, code, a quote, a collapsible
section or another block is written in a form Markdown reads as an empty
item. Start the item with a line of text and put the block below it.
Before such a block Linear adds an empty paragraph and writes the marker,
a blank line and the indented block, so the block falls out of the list.
Linear reads that form of a section the same way: the section moves out
of the item, and the rest of the item's list starts a new list after it.
`fix` cannot choose the text the item should start with, so it leaves the
file to you. A list that starts an item (`* * a`, `1. 2.`) is no finding:
`fix` writes it below the marker line, as Linear does.

```markdown
* ## Step one
  Install the tools.
1. +++ Notes
   Water daily.
   +++
```

### `section-marker-text`

A line that starts with +++ and text right after it (+++Plan) is text, but
Linear opens a collapsible section from it when more of its list item,
quote or document follows. Run fix to write it as \+++Plan, or put a space
after +++ to make it a section. Linear writes the text back without the
backslash; the sync reads it as text and writes it as `fix` does.

```markdown
1. Week
   1. +++Plan
      1. First step
```

### `plus-line-in-item`

A line of only + right below a list item's first line is text of the item
in Markdown, but Linear reads it as an empty list item and the text after
it moves. Run fix to write it as + followed by a no-break space, which
Linear keeps as text, or remove the line. The sync leaves the document out
until then.

```markdown
- Water the beds
  +
  in the morning
```

### `tab-indentation`

A tab in the indentation of a list item, a quote or a code block, or after
a list, heading or quote marker, is laid out differently by Linear, and
text moves or is lost. Run fix to write the indentation with spaces, or
replace the tabs with spaces yourself. A tab in the text of a line past
its indentation, or in a fenced code block's code, stays and is not
reported. The sync leaves the document out until then.

```markdown
- Spring
	- Sow the peas
```

### `ordered-task-list`

An ordered task list becomes a bullet task list. Use a bullet task list, or
an ordered list without checkboxes. Linear's task lists have no numbers, so
the items lose their order numbers; a task item anywhere in an ordered list
counts.

```markdown
1. [ ] Draft the outline
2. [x] Pick a date
```

### `image-not-in-repository`

An image must be a relative path to a file of the repository, not a URL,
an absolute path or a path outside it. Add the file to the repository and
link it by its relative path, or run fix to write an HTTP(S) image as a
link. The sync uploads the files a
document's images name; an image anywhere else would depend on the reader's
network and on what Linear does with it. Linear has kept such an image,
copied it to an upload of its own, and, most recently, kept only its alt
text and dropped the image from the text. The rule covers every
image: inline, reference-style and inside a link, with any URL (`https:`,
`data:`), any path that starts with `/` and any path that leaves the
repository. Plain links to URLs are not affected.

```markdown
![Revenue chart](https://example.com/charts/revenue.png)
```

Add the file in the same pull request, for example as
`![Revenue chart](images/revenue.png)`. A file stored with Git LFS counts
like any other.

`fix` writes an `http:` or `https:` image as a link to its URL, as a pull
repairs it, and prints the [`image-made-link`](#image-made-link) warning:
`[Revenue chart](<https://example.com/charts/revenue.png>)`. An empty alt
text uses the URL as the label, and an image inside a link keeps the outer
link. An image with a title ([`image-title`](#image-title)), `data:`
images, absolute paths and paths outside the repository stay findings for
you to fix.

### `image-file-missing`

An image must name a file that exists in the repository, not a folder or a
Markdown document. The path is resolved from the document's folder. `lint`
and `fix` check that the file is there, as the repository stores it: a
symbolic link does not count, and the case of each name must match. They
take the folder they run in as the repository's top folder, as the hook
does, so run them from there. The sync checks each commit it reads the same
way, the tracked branch and its own record of what Linear was given: a
document whose image is not a file of that commit stays out of Linear,
even when the commit skipped the hook, until the file is committed.
A file that is on disk but not committed passes the hook, so the sync is
where that one is found.

```markdown
![Logo](images/logo.md)
```

Instead, fix the path, or add the missing file in the same change.

### `upload-file-refused`

A file named as the sync names a captured upload fails the upload check:
documents that link it are blocked when they change in Linear. When the
sync captures a file uploaded in Linear, it names it by its content's
SHA-256 and the extension of its type (`<sha256>.png`, or `<sha256>-1.png`
when that name is taken). A later sync checks
such a file again before a document links it, and a file an earlier, weaker
check admitted, such as an SVG with HTML inside it, no longer passes. `lint`
reports every such file under the paths it checks, so `mdbisync lint` with
no path checks the whole repository; the `linear-format` hooks pass only
Markdown files and do not. Files with other names came through git and are
not checked. The sync never removes or rewrites the file itself.

```text
docs/assets/0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8.svg:1: upload-file-refused: …
```

Instead, remove the file, or replace it with a file the check admits, and
change the documents that link it.

### `document-in-assets-folder`

A Markdown document cannot be inside a folder named assets, which holds the
files documents embed. The sync writes each file it takes from Linear into
an `assets/` folder beside the document that embeds it, and a repository's
`**/assets/**` line in `.gitattributes` can store that whole folder in Git
LFS, so a document there would not stay text. The name is matched exactly:
`Assets` or `old-assets` is an ordinary folder.

```text
guides/assets/notes.md
```

Instead, move the document out of the `assets` folder.

## Lint warnings

A warning marks text that may not read as its author meant. `lint` and
`fix` print it; a warning never fails a command, a hook or CI, and never
leaves a file out of the sync.

### `image-made-link`

fix wrote an image from a URL as a link to it, or as the text of the link
around it: Linear shows no image. To show the image, add the file to the
repository and link it by its relative path. `fix` prints it for each image
it rewrote, with the image's line in the file before the fix
([`image-not-in-repository`](#image-not-in-repository)).

```markdown
Intro.

![Revenue chart](https://example.com/charts/revenue.png)
```

Line 3 is reported. An image of a repository file is not:

```markdown
![Revenue chart](images/revenue.png)
```

### `link-text-from-url`

fix wrote the URL of a link without text as its text: Linear drops a link
without text. To show other words, replace the text. `fix` prints it for
each line with such a link, with the line in the file before the fix
([`link-without-text`](#link-without-text)).

```markdown
Intro.

See [](https://example.com/guide).
```

Line 3 is reported. A link with text is not:

```markdown
See [the guide](https://example.com/guide).
```

### `list-number-as-text`

A line in a list item starts with a number that Markdown reads as text of
the item, though it looks like a nested numbered list: a nested list
numbered other than 1 cannot follow the item's text, and a list indented
four or more columns past the item's text is part of it. To make it a
list, renumber its first item to 1., move it one level up, or remove a
doubled number such as 14. 13. in the line above, and remove the backslash
fix writes after each of its numbers (2\.).

`fix` writes such a number escaped (`2\.`), so it stays text in Linear; the
warning finds it in either form. It covers numbers of up to three digits
followed by `.` or `)`, and a tab counts to the next multiple of four
columns. A numbered line right below another one at the same indentation
belongs to the same list and is not reported on its own. Inline code and
text in a quote are not checked.

```markdown
1. Plan
   2. Call the team
2. Review
       1\. Read the notes
3. 4. Ship
      2\. Pack
```

Lines 2, 4 and 6 are reported. Written as lists:

```text
1. Plan
   1. Call the team
2. Review
   1. Read the notes
3. Ship
   1. Pack
```

## Install the hook

The repository publishes two pre-commit hooks:

| Hook | Runs | On a file to change |
| --- | --- | --- |
| `linear-format` | `mdbisync fix` | writes the fix and exits 1; a second run passes unless a lint finding is left |
| `linear-format-check` | `mdbisync lint` | reports it without writing |

Both report lint findings with file, line and rule and leave those files
unchanged. They also print [warnings](#lint-warnings), which pass. Synchronization requires `linear-format`; `linear-format-check`
can follow it as an extra check. The hooks run one formatter process at a
time, and see the files pre-commit selects: use `--all-files` to check the
whole repository, existing files included.

Add the hook to `.pre-commit-config.yaml`, pinned to a release commit (see
[Release builds and pins](usage.md#release-builds-and-pins) for
how to find its SHA):

```yaml
repos:
  - repo: https://github.com/mdbisync/mdbisync
    rev: <release-sha> # <version>
    hooks:
      - id: linear-format
```

Then install it and check the files already in the repository:

```sh
pre-commit install --hook-type pre-commit --hook-type pre-push
pre-commit run --all-files
```

The hooks use Node.js 24.2 or later and npm already on your machine
(`language_version: system`; npm 11.16.0 or newer) and download no
toolchain or packages when they install or run.

### Other fixing hooks

A hook that rewrites the same Markdown in another way fights `fix`, and
the two never settle. The common ones are `end-of-file-fixer`, which adds
back the final line break `fix` removes, and `trailing-whitespace`, which
removes the two spaces of a line break, the indentation `fix` writes on
a blank line inside a code block in a list item, and the space after
`+++` that Linear stores on an untitled section opener. An editor that trims
trailing whitespace on save does the same. Keep them away from
synchronized Markdown files:

```yaml
  - repo: https://github.com/pre-commit/pre-commit-hooks
    rev: <sha> # v6.0.0
    hooks:
      - id: end-of-file-fixer
        exclude: \.md$
      - id: trailing-whitespace
        exclude: \.md$
```

Otherwise every run changes the files again, and the CI example's check
never passes.

### In CI

Copy [examples/pre-commit.yml](../examples/pre-commit.yml) to
`.github/workflows/pre-commit.yml` in the synchronized repository. On every
pull request it runs the whole pre-commit configuration on the files the
pull request changes, commits the fixes to the pull request branch and runs
the checks again on those files, so the branch reaches `main` in Linear's
form. Details:

- The files are those changed between the pull request's base and its head
  (`pre-commit run --from-ref <base> --to-ref HEAD`). A run started by hand
  on another branch compares it with the `base` commit given, or else with
  the default branch. Every file is checked (`--all-files`) when the branch
  changes `.pre-commit-config.yaml`, on a run started by hand on the default
  branch, and for a fork whose history lacks the base.
- Files the pull request does not change are left to the sync, which lints
  every mapped file before it writes to Linear. A finding in such a file
  caused by another file (an image the pull request deletes, a new title
  that collides with an existing one) shows up there, after the merge.

- The hooks are the pull request's own code, so they run in the
  `pre-commit hooks` job, which can only read the repository and holds no
  write token. A second job, `pre-commit fixes`, pushes the fix on a fresh
  runner: it runs none of the pull request's code and applies the fix only
  when it changes files the branch already tracks as regular files (no new,
  deleted, renamed or linked files, no mode changes), with a commit message
  that keeps only the hook ids. A fix outside those limits fails that job;
  apply it by hand.
- The `pre-commit` job passes only when the hooks passed and their fix, if
  any, passed its final hook check and was pushed: require `pre-commit` in the branch rules.
- A pull request from a fork cannot take a push: the hooks job fails and
  prints a ready-to-apply patch.
- The jobs use the exact head of the pull request; if the branch moves
  before the push, the push fails without overwriting the newer commits.
- It dispatches this workflow again on the fixing commit, with the pull
  request's base as its `base` input, so all three checks come from real
  jobs on that head and check the same files. It creates no check runs itself.
  Dispatch runs only verify the fixed head: if hooks change it again, the
  run fails with a patch instead of pushing or dispatching again. A pull
  request without fixes shows `pre-commit fixes` as skipped.
- Neither job uses a package-manager cache: a cache the hooks job saved
  would reach the job that pushes.
- On self-hosted runners, the jobs are kept apart only when each job gets a
  fresh runner (ephemeral runners); otherwise the hooks can leave files
  behind for the next job on that machine.
- A push with the workflow's token starts no other workflows, so the
  repository's other CI must be started on the fixing commit: give each of
  those workflows a `workflow_dispatch:` trigger and list their files in the
  repository variable `MDBISYNC_CI_WORKFLOWS` (for example
  `tests.yml lint.yml`, separated by spaces or commas). The job starts this
  workflow and the listed ones on the pull request's branch after it pushes a fix. Until those checks pass
  on the fixing commit, the sync does not merge its pull request: it expects
  every check that ran on the pull request's earlier heads
  ([the sync pull request](usage.md#the-sync-pull-request)).

Dispatch runs must enforce the same checks as pull-request runs; do not make
their tests optional through dispatch inputs or event conditions. The sync
counts a check by its name and the GitHub Actions App, whichever event ran
it ([the sync pull request](usage.md#the-sync-pull-request)).
Updating the formatter example requires enabling its `workflow_dispatch`
trigger on the default branch too.
