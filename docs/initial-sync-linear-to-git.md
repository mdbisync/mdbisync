# Initial sync from Linear to git

The initial sync with `direction: linear-to-git` takes the documents your
team keeps in Linear into git. Linear is the model: one pull request makes
the synchronized folders of the tracked branch (`main` by default) equal to
Linear. Nothing in Linear changes, not even a title.

> **It can remove files.** A synchronized file that has no document in
> Linear is removed by the pull request. The sync never merges that pull
> request: a person reviews it and merges it, as described in
> [step 3](#step-3-a-person-reviews-and-merges-the-pull-request). Until then
> nothing changes on the tracked branch, and removed files stay in its
> history after the merge.

How to set up the repository is in the [quickstart](quickstart.md); how folders
map to Linear and what every run checks is in [usage.md](usage.md).

## When to use it

- Your documents live in Linear and you want to keep them in git from now
  on, with the sync keeping both sides equal afterwards.
- The sync's state was lost, or git and Linear drifted apart, and Linear
  holds the version you trust.

When git holds the version to keep, use `direction: git-to-linear` instead
([initial-sync-git-to-linear.md](initial-sync-git-to-linear.md)): it makes
Linear equal to git and moves Linear-only documents to Linear's trash.

## Before you start

- Finish the setup ([quickstart](quickstart.md)) and map each folder to its Linear team or project in the
  front matter of its `README.md`
  ([folder mapping](usage.md#folder-mapping)).
- In the repository settings, turn on **Allow merge commits**.
- Keep the sync workflow, `mdbisync.yml`, out of the repository until the
  pull request is merged. If it is already there (a later initial sync),
  disable it (Actions → *mdbisync* → **⋯** → **Disable workflow**), stop
  your own dispatch timer if you run one
  ([own scheduler](own-scheduler.md#stop-the-timer-during-an-initial-sync)),
  and keep both off until the merge. Both workflows share one queue, and a
  sync queued behind a running one can replace a waiting initial sync.

## Step 1: dry run

Run the initial sync workflow from the Actions tab with `direction:
linear-to-git` and **confirm** unchecked. It writes nothing to git or Linear.
Its job summary lists the changes by path and omits document content.
Paths, Linear names and document IDs appear as inline code.

| Table | What it means |
| --- | --- |
| Overwrite | A file whose path a document's title names. It will get the document's text; its front matter stays. |
| Create | A document without a file. It will become a new file at the path its title names. |
| Remove | A synchronized file without a document. The pull request will remove it. |
| Kept | A folder's annotation `README.md` without a document. It stays, since the folder's mapping depends on it. Shown only when there is one. |
| Left out | A file or document the run cannot take, with the rule that stops it. |

With [`create-projects`](configuration.md#action-inputs) enabled, the dry run also lists missing
projects. Each starts empty, so review which files the pull request would remove from those folders.

When the repository has security hooks (marked `alias: security`), the dry
run screens titles for new paths. It sends the document's title and its
ancestors' titles one per line. A folder already in git needs no folder-name
check during the dry run. When the confirmed run plans a new README, it
checks the page title before importing the README or its descendants. Affected documents are listed under **Left out** with
`security-hook` at names made from their IDs (`<folder>/<document id>.md`).
With `security-step`, the stage step stages these titles and the apply step
lists the plan; a title the hooks step did not
answer is listed the same way, with `security-unchecked`. Like a confirmed
run, a dry run that screens new paths needs pre-commit on
`PATH`; the workflow template installs it.

Read the **Remove** table carefully. If a file there should stay, create its
document in Linear under pages titled as its folders below the mapped
folder, with the file name without `.md` as its title
([file names for titles](#file-names-for-titles)), and run the dry run again.

## Step 2: confirmed run

Run the workflow again with the same direction and **confirm** checked.

What it writes to git:

- matched files get their document's text, keeping their front matter;
  documents without a file become new files; synchronized files without a
  document are removed, except annotation `README.md` files;
- images and other files a document embeds from Linear are downloaded into
  the `assets/` folder beside it, named by their content's SHA-256 hash
  (`assets/<hash>.png`, or `assets/<hash>-1.png` when that name is taken),
  and linked relatively. A file the tracked text
  already links, or such a capture already in that `assets/` folder, is linked
  instead of copied; another file with the same content never is, so a
  document never comes to link a file its text did not name. The repository's `.gitattributes` decides whether a file
  goes to Git LFS, as for a person's commit. The sync records where each file
  came from, so it never uploads it to Linear again. Images pass the same
  check as in every sync: a document with an image that is not an upload of
  the workspace (an external URL, a `data:` URI, a path), or with an upload
  that is gone, over 10 MB, redirected or not a supported type, stays out of
  the pull request (`image-blocked` below). The first sync after the pull request is merged reads
  that document again, marks it red and comments which images to fix;
- a link to another synchronized document's Linear URL becomes a relative
  link to that document's file;
- a plain link that came from Linear (a Linear member's image of a repository
  path, which the sync turned into a link) stays a link that never uploads the
  file, as in the [initial sync from git](initial-sync-git-to-linear.md).
  When the state cannot say where a document's links came from (the `linear`
  state ref is lost, the tracked branch took in Linear's text before and the
  `ids` state ref does not name the document, or an earlier recovery found its
  provenance unknown), a plain link that Linear's text holds as a repository
  path counts as a Linear member's: its file is never uploaded from that
  document. So does a link of the file's text that a capture or an initial
  sync from Linear added: an upload with that file's bytes is kept as its own
  copy in `assets/`, not linked to the file, and a file that keeps its text
  keeps that link from uploading the file. Other links Linear holds as
  uploads are not affected. Write the link as an image to share the file;
- state refs (under `refs/mdbisync/` by default) that tie each file to its
  document, and
  the sync branch (`mdbisync/linear` by default) with one commit on top of the
  tracked branch;
- a pull request titled **Initial sync from Linear** from the sync branch to
  the tracked branch. Its description counts the files it overwrites,
  creates and removes, and lists the first 100 removed files.

When the repository has security hooks (marked `alias: security`), they
check each document's text with the files it embeds before anything is
pushed. They screen titles for new paths before checking document text,
using the same title chain as the dry run. Documents whose paths are held
appear under names made from their IDs (`<folder>/<document id>.md`).
A link to another new document becomes a relative link to its file. When
that document is left out, the link stays its Linear URL, and documents
that link to it are checked again with that text. Without
the hooks, Linear's content reaches git unchecked, and the run's summary
says so.

### File names for titles

A document's title is its file name below the mapped folder, and a document
under another page goes in that page's folder: in a project mapped to
`notes/`, `install` under the page `guides` becomes
`notes/guides/install.md`, and the text of the page `guides` becomes that
folder's `notes/guides/README.md`. A `/` in a title is part of the name: the
top-level document `guides/install` becomes `notes/guides%2Finstall.md`. A page whose text is only its title
as a heading keeps no file: its folder holds its pages. Pages are placed by
the rule the sync uses afterwards, so the first sync after the import moves
nothing ([folder mapping](usage.md#folder-mapping)). When git already holds the
file `notes/guides.md` or the folder `notes/guides/`, the page keeps it. The
dry run reads no texts, so it does not count a `README.md` of a folder git
already holds among the new files. Of two pages with one title, the second
gets a suffixed folder, and its pages go in it; so does a page whose
folder name is a file git holds. A folder's `README.md` and
the file beside it (`notes/guides.md`) are its page's alone: another
document of that name, a page titled `README` under it included, gets a
suffixed name. A new page under a page that changed during the run waits
with it, and is left out as changed during the run. Characters a file name cannot hold, `/` included, are
percent-encoded (`Q3: plans?` becomes `Q3%3A plans%3F.md`, `ops/runbook` becomes `ops%2Frunbook.md`), and a name that
would land on another file gets a short suffix made from the document's id.
The title in Linear stays as it is. The full rule, the same one the sync uses
afterwards, is in [usage.md](usage.md#file-names-for-titles).

### What is left out

The job summary's **Left out** table names each file or document the run did
not take, and why.

The dry run already leaves out the files the sync cannot keep in Linear's
form: those with a finding of the `linear-format` linter (its rules are in
[linear-format.md](linear-format.md)), a title that collides with another
file's or is too long, or a file git does not store as text (in LFS,
binary). Such a file stays in git as it is, and the document whose title
names it is not taken. It also leaves out a document without a file whose
title the security hooks reject (`security-hook`) or did not see
(`security-unchecked`), as described under [Step 1](#step-1-dry-run).

The confirmed run can leave out more once it has each document's text, for
the rules below. A new file is left out of the pull request; an existing
file keeps the tracked branch's text and stays tied to its document.

| Rule | Why |
| --- | --- |
| `markdown-complexity` | The Markdown tree exceeds 128 levels or 500,000 nodes, padding a table's short rows to its header width would add over 250,000 characters or take it past that node limit, writing each reference link's destination in full would take the text over 250,000 characters, a paragraph's inline syntax, or its many lines continued without their quote or list prefix, would take too long to parse, a long chain of tables each ends at a line without a pipe right above the next table, or a paragraph has many space references (`&#32;`) where one of them cannot become a space. Reduce nesting, fill in or split the table, write fewer references to a long destination, split long paragraphs or write the quote or list prefix on each of their lines, put a blank line after each table, write such a reference as a plain space, or split the document; valid neighbors still import. |
| `image-blocked` | An image or file the document embeds is one the sync blocks: not an upload of the workspace (an external URL, a `data:` URI, a path), or an upload that is gone, over 10 MB, redirected or not a supported type. The first sync afterwards marks the document and comments which images to fix. It is also left out, with no mark or comment later, when writing its text in the `linear-format` hook's form would turn text Markdown reads as code into a link or image to a file. |
| `image-repair-budget` | The document exceeds the image and link repair budget. Simplify or split the document and rerun. |
| `attachment-budget` | More than 32 unique upload links or 32 MiB in one document, or 256 downloads or 256 MiB in the run. The document keeps its tracked text (or stays out if new). Reduce or split attachments and rerun. |
| `download-failed` | A file the document embeds could not be downloaded this time (a network error, Linear's rate limit or a server error) or placed in its `assets/` folder. The first sync afterwards reads the document again. |
| `front-matter-boundary` | The document's text starts with something that reads as front matter, so it would not stay the file's body. |
| `title-not-a-path` | The new file would map back to another document or another folder's team or project. |
| `security-hook` | A security hook reported a finding in the document's title, its text or its files, including the Linear URL of a linked document that was left out. |
| `security-unchecked` | The security hooks have not seen this text or title, for example because their step did not run. |
| `changed-during-run` | The document changed in Linear between the listing and the read of its text: it moved to another team or project, was renamed, trashed, archived or edited, or is gone. It is not imported, and the file its title names stays as it is. Run again. |

### A run that stops

A run that stops early (Linear's rate limit, another run moving the state)
exits with code 5; a run the job's time limit ends just stops. Run it again
with the same inputs: it skips the documents an earlier run recorded and
creates no duplicate files.
If the pull request could not be opened, running again opens it.

## Step 3: a person reviews and merges the pull request

The pull request waits for a person, because it can remove files. The sync
does not merge it and does not add to it.

1. Open the pull request **Initial sync from Linear**; the job summary of the
   confirmed run gives its number.
2. Read the **Removed files** list in its description, which shows the
   first 100, and the *Files changed* tab, which shows all of them. Each
   removed file had no document in Linear.
3. To keep a file the pull request removes, either create its document in
   Linear and run the confirmed initial sync again (the open pull request
   then shows the new result and its description is rewritten), or merge
   first and restore the file from history in an ordinary commit; the sync
   then creates its document in Linear.
4. Merge with **Create a merge commit**, not with squash or rebase. The pull
   request's head commit is the starting point the sync compares both sides
   against.
5. Add the sync workflow, or enable it again, and start your own dispatch
   timer ([own scheduler](own-scheduler.md)).

Until the merge, every sync run writes nothing and stops with exit code 4
and `initial-pull-request-pending`, and a confirmed initial sync from git to
Linear waits too. After the merge, when the confirmed run left nothing out,
the first sync finds nothing to write: it changes no document in Linear and
opens no pull request. Documents the run left out are read again by the
sync, which brings them in through an ordinary sync pull request. An annotation `README.md`
that was kept without a document becomes a document once you edit its body
in git. From then on the sync keeps both sides equal; what happens when both
sides change one document is in [conflicts.md](conflicts.md).

## Starting over instead of merging

If Linear changed after the confirmed run, run it again with the same
inputs: it moves the open pull request to the new result. If git and Linear
are already equal, a new run closes the pull request because it has nothing
left to carry.

To abandon the pull request:

1. Keep the sync workflow out of the repository, or disabled, for all of
   the following steps.
2. Close the pull request and delete its branch (`mdbisync/linear` by
   default).
3. Run a new initial sync, in either direction. For `linear-to-git`, its new
   pull request goes through step 3 again.
4. Add or enable the sync workflow, and start your own dispatch timer, only
   when that initial sync is in place.

Closing the pull request or deleting its branch does not cancel the
unmerged snapshot. Until a new initial sync replaces it, every `sync` run
still refuses with `initial-pull-request-pending` and writes nothing. It
never recreates and merges the abandoned snapshot.

If a person pushed commits to the pull request's branch, a new confirmed run
leaves them alone and stops: merge or close the pull request and delete the
branch first.
