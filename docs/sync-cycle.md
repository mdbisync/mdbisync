# How the sync works

After the initial sync (from [git to Linear](initial-sync-git-to-linear.md)
or from [Linear to git](initial-sync-linear-to-git.md)), the sync workflow
keeps git and Linear equal: an edit made on either side reaches the other
side by itself. This page follows one run step by step, shows how a change
travels each way, what people see in GitHub and in Linear, how long it
takes, and what every line of a run's summary means.

In this page, "git" means the tracked branch (`main` by default), "the sync
pull request" is the normal pull request the sync opens and merges itself, and
"the run summary" is the summary of a sync workflow run in the Actions tab.
How to set up the workflows, the folder mapping and the setup check are in
[usage.md](usage.md); what happens when both sides change the same document
is in [conflicts.md](conflicts.md), and what to do about each code and
warning is in [troubleshooting.md](troubleshooting.md).

## Overview

![A sync run: Linear's edits are captured through your hooks into the state refs and reach main through the sync pull request; main is merged with Linear's record and written back to Linear.](images/architecture.svg)

Changes from Linear reach the tracked branch only through the sync pull
request, which merges itself once your checks pass; a batch that fails them
waits in a suspended pull request
([suspension and release](#suspension-and-release)). Changes on the tracked
branch reach Linear in the next run, usually within a minute or two
([how long it takes](#how-long-it-takes)).

## One run

The sync workflow runs on every push to the tracked branch and on every
dispatch, by hand or from your own scheduler ([workflows](usage.md#workflows)). Runs of one
repository share a concurrency group in the supplied workflows
([overlapping runs](#overlapping-runs)). Each run makes these steps, in this order:

0. **Setup check.** The run checks its tokens, the repository settings and
   the folder annotations, and stops before any write when one fails
   ([setup check](usage.md#setup-check)).
1. **Capture.** The run reads the documents that changed in Linear since the
   last capture, turns them into files, runs the repository's security
   hooks on them, and commits the files that pass to the sync's own record
   of Linear, the ref `refs/mdbisync/linear`. A document that fails a hook
   is not committed and gets the [blocked mark](#the-blocked-mark).
2. **Linear to git.** When Linear's record holds something the tracked
   branch lacks, the run opens the sync pull request, or adds the new
   changes to the open one, and merges it once its checks pass. A failed
   batch moves to the suspended lane; a red tracked branch holds it, and
   pending suspended checks take priority
   ([the sync pull request](usage.md#the-sync-pull-request)).
3. **Git to Linear, computed.** The run merges the tracked branch into
   Linear's record in its own working copy, with git's three-way merge:
   the branch as the run found it, or with the sync pull request this run
   merged in step 2. Nothing is pushed yet.
4. **Write.** For each document where the merge result differs from what
   Linear holds, the run reads the document again. If nobody changed it
   since step 1, the run writes the new text, renames or moves it, creates
   or trashes it. A document someone edited in the meantime is skipped this
   run, and so is a folder's page someone renamed, put under another page or
   moved to another project or team: both are reported as `edited-in-linear`.
5. **Record.** The run reads back what it wrote and commits Linear's answer
   to `refs/mdbisync/linear`, so the next run starts from what Linear
   really holds.
6. **Format problems.** While a file is left out for its Markdown, the run
   keeps the [format problems pull request](#the-format-problems-pull-request)
   open and up to date, and closes it once no such file is left.

The sync's state lives in three refs under `refs/mdbisync/` (Linear's
record, the map of files to Linear document ids, and the cache of uploaded
images) and in the normal branch `mdbisync/linear`, the suspended branch
`mdbisync/suspended` and the format problems branch
`mdbisync/format-problems`, each created when first needed. The suspended branch can
stay after release unless GitHub automatically deletes merged branches.
A plain clone does not
fetch the refs, and the sync writes nothing of its own into your files.

The first capture after upgrading from a version that stored unsigned capture
checkpoints rereads the synchronized documents. After a complete capture,
incremental reads resume using the signed checkpoint. Capture uses a restored
checkpoint only when its observation belongs to the current Linear record's
history. After upgrading from unsigned body digests, capture rereads previously
synchronized documents in batches. This lets the write step verify them if the
upload cache is unavailable.

## A change made in Linear

1. Someone edits, creates, renames, moves, trashes or restores a document
   in a synchronized team or project.
2. The next run captures it (step 1): the text becomes the file's new text,
   with the file's front matter kept from git; a new title moves the file
   (one rule turns titles into file names, see
   [file names for titles](usage.md#file-names-for-titles)); a move to
   another project moves the file to that project's folder; a page
   (a document under another document) is the file in its parent's
   folder, so moving a page to another parent moves its file there; a
   document that gets its first page becomes a folder, its text moving
   from `x.md` to `x/README.md`; a parent whose text is only its folder
   heading (`# x`) has no `README.md`, and one appears once more text is
   written; a trashed document, or one moved out of the synchronized
   projects, removes the file, and a trashed parent removes the files of
   its pages too; a restored one brings it back. If capture is blocked, the restored
   document stays live in Linear with a finding until you fix the problem.
   Images and files the document
   embeds from Linear are downloaded into the `assets/` folder beside it.
   A document moved to another folder takes copies of the files it linked
   in its old folder's `assets/`.
3. The same run takes the change towards git (step 2): it opens the sync
   pull request **Changes from Linear**, or adds the change to the open
   one, and waits a short grace period for its checks.
4. When every check on the pull request's head has passed, the sync reads
   the pull request again and merges it with a merge commit, only while it
   still targets the tracked branch and that branch is still at the
   commit the sync checked the merge against; otherwise a later run checks
   it again. The tracked branch now holds the change.
5. That merge is a push to the tracked branch, so it starts another run.
   That run finds Linear and git equal and writes nothing.

An edit to a document's icon, color or comments changes no file and makes
no commit.

## A change made in git

1. Someone merges a change to a synchronized file into the tracked branch,
   through a pull request or a push.
2. The push starts a run. Steps 3 to 5 write the change to Linear: a new
   text updates the document in place (Linear applies only the difference,
   so its comments and history stay); a renamed or moved file renames the
   document or moves it under its new folder's page, or to another project
   or team, as git's rename detection finds it. Linear holds five levels of
   pages and refuses a move that would take any page below them, even for a
   moment. So before a folder's page moves deeper (in its project or team or
   to another, or as Linear restores it from the trash with its pages), the
   pages that would end too deep go to the top level, and after it each goes
   where git has it; the page of a folder git no longer has goes to the
   trash. The run records each page it takes to the top level before it
   moves it, so if it stops before the page is back, the next run reads the
   page where git has it, not as moved in Linear, and puts it back. A new or
   copied file creates a document; a removed
   file moves its document to Linear's trash, from which it can be
   restored. Images the file links are uploaded once and reused.
3. The run records what Linear returned and opens no pull request: the
   tracked branch already holds the change.

A change to a folder annotation that moves the folder to another
project or team is the one exception. The next run opens a sync pull
request that changes no file, and the sync merges it with a merge commit
once its checks pass, as for Linear's changes, so the tracked branch
holds the sync's record of the move. Until that pull request is merged,
the sync still accepts a state ref that names the folder's previous
place; after it, the sync reads only the new place. If a person
squash-merges that pull request, the record is still missing from the
tracked branch, so the next run opens the pull request again.

A file Linear cannot hold as it is, such as Markdown that Linear would
corrupt ([which rules hold a file back](linear-format.md#which-rules-hold-a-file-back)),
or an image over Linear's upload limit, is left out: it stays in git, and
the run summary lists it under **Left out** with the rule that stopped it,
until it is fixed. A file whose Markdown only loses formatting in Linear is
written; the loss comes back as a change in the sync pull request.

A new document linking an LFS object the remote confirms is absent
(404/410) is also left out, so the other changes can be recorded. The
summary names the document and linked file with `upload-unreadable`.
After pushing the object, commit an edit to the document or linked file
to retry it. Transient read failures and changes to existing documents
remain pending and retry on the next run.

When both sides changed the same document between two runs, git merges the
two edits. Edits of different paragraphs both arrive on both sides; edits
of the same lines become a conflict, written into the document on both
sides ([conflicts.md](conflicts.md)).

## Editing while sync runs

Keep editing in Linear and pushing or merging into the tracked branch while
ongoing sync runs. You do not need to wait for a run to finish:

- Changes on both sides use the three-way merge described above. Different
  paragraphs merge; competing changes to the same paragraph keep both
  versions with [conflict markers](conflicts.md).
- If an already tracked document changes in Linear between capture and its
  final re-read, the run skips that document. The next run captures the newer text and
  tries again; other documents keep syncing.
- That window includes the run's wait for its sync pull request's checks,
  up to `merge-grace-seconds`. A document that has a git change from
  before the run started and is edited in Linear during that wait is
  skipped, so the git change reaches Linear one run later. When the run
  merged its sync pull request, that merge starts the next run.
- A run that skipped or left out a document records Linear's answer
  without the tracked branch as a parent. Until a later run records that
  merge, the sync pull request's diff on GitHub, counted from an older
  merge base, can also list git changes to other documents that this run
  wrote to Linear. The tracked branch already holds them.
- A run that stops after creating a document but before recording its id
  leaves the document in Linear. If you edit that document, nothing
  overwrites your edit: a later run takes the document over only if it
  still holds the text the run would write. Otherwise the next run captures
  it as a new document at the file's path. The two texts have no earlier
  version in common, so every part where the document and the file in git
  differ becomes a [conflict](conflicts.md) that keeps both versions.
- A push that arrives after the run read the tracked branch is picked up by
  a later run. Commits on the sync branch are kept too, including changes
  from a person or CI. Closing its pull request causes a later run to open
  a replacement from the same branch.

Incremental sync and confirmed initial sync reread each existing document
by ID immediately before writing its content, changing its title or
location, or moving it to the trash. A change
detected by that reread leaves the document alone. Linear's `documentUpdate`
and `documentDelete` mutations accept no version condition, so an edit
saved between the final read and the mutation can still be lost. This is
[an accepted risk](../security/accepted-risks.md#ar-005-a-linear-edit-saved-between-the-final-read-and-write).

The incremental run's `rereadWindowMs` measurement in the JSON report
([`report-file`](configuration.md#action-inputs)) is the longest interval
from receiving the individual read response to receiving the successful
write response. It includes retries. The race begins earlier, when Linear
reads the document.

In earlier tests using batch reads, the live test harness deliberately paused
sync after the read while 100 edit markers were written. The held intervals
were **82,077 ms** and **88,471 ms**, with all 100 markers lost in each test.
Tests with a local fake service and no pause measured 4.4–12.9 ms across six
runs. The held intervals show the effect of the pause, and the unpaused
timings measure the local fake service.

Separate live checks kept three edits to different paragraphs from two
Linear editors and git. A burst targeting 15 minutes generated 750 Linear
edits and 15 git pushes: after editing stopped and sync settled, all 765
edit markers were present in both git and Linear, with no lost marker and
no content difference. These results show convergence for those runs;
they do not remove the re-read-to-write race or establish a sustained-load
limit. For a critical edit where that residual risk is unacceptable, stop
ongoing sync, wait for the active run to finish, edit, then enable it again.

In Linear's editor itself, checks in a browser lost no typed character
while sync runs that wrote nothing to the document read and captured it:
neither with one person typing, nor with two people typing at the same
place. Text typed after a run captured the document reaches git with the
next run. These checks do not cover a run writing into the document being
typed in: that is the race above.

A run sees an edit only once Linear has saved it, and Linear saves some
edits late:

- An image pasted or dropped into a document showed at once, but the
  editor kept it unsaved for about two and a half minutes (the browser
  warned of unsaved changes when leaving the page). A run in that time
  found nothing to capture; the first run after Linear saved it captured
  the document and the image.
- Opening a document that holds a table can make the editor save it once,
  without changing its text. The sync compares text, so it records no
  change for it and does not skip the document.

## Overlapping runs

The supplied sync and initial-sync workflows use the same repository-scoped
group, `concurrency: { group: mdbisync, cancel-in-progress: false }`.
Keep that shared group when adapting the workflows. GitHub allows one
running and one pending run in the group: a new arrival replaces an older
pending run, and does not cancel the running one. This is not a FIFO queue
that executes every trigger. A later ongoing-sync run reads the current
state, so replacing a pending trigger does not discard the edits it would
have read. A live check using pushes and manual dispatches observed at
most one active run, at least one replaced pending run, and all edits
preserved.

The group serializes these workflows in one repository. It does not lock
Linear editors, another repository, or a CLI run outside Actions. State-ref
pushes also use atomic updates with leases: if another writer moved a ref,
the push is refused rather than partly overwriting state. The next run
can read the newer state and retry; this does not close the Linear write
race above. Avoid running an independent writer against the same documents.

Add the ongoing-sync workflow only after the first initial sync. Before a
later initial sync or recovery, disable it, stop your own dispatch timer if
you run one, and wait for its active run to finish. Otherwise a newly queued ongoing-sync run can replace the pending
initial-sync run. Follow the initial-sync direction's instructions before
confirming its writes.

## What people see

### In GitHub

- **One normal sync pull request** at a time, titled **Changes from Linear**, from
  the branch `mdbisync/linear` to the tracked branch. It is opened, updated
  and merged by the sync's GitHub App (`<your app>[bot]`), so your
  repository's CI runs on it like on any other pull request. Its
  description lists the files it changes, by path. A second pull request,
  **Suspended changes from Linear** from `mdbisync/suspended`, holds failing
  batches until they pass ([suspension and release](#suspension-and-release)).
- **Merge commits** on the tracked branch, made by the App, one for each
  merged sync pull request. The repository must allow merge commits.
- The commits the sync makes itself, on the sync branch and its refs, have
  the App's bot account (`<your app>[bot]`) as author and committer, with
  the address GitHub links to the App, so GitHub shows them as the App's.
  They have fixed messages such as `Capture Linear changes`, name no person
  and quote no content. A commit a CI job adds to the sync branch keeps the
  name that job gives it.
- The branch `mdbisync/linear` is never force-pushed. Commits a person or a
  CI job adds to it are kept; closing the pull request does not drop them,
  and the next run opens a replacement from the same branch.
- The sync merges a pull request (from either branch) only when the merge
  changes nothing but synchronized documents and their assets on the
  tracked branch: `.md` files and the image, video and PDF types the sync
  writes, as regular files, under a folder with a Linear annotation, and
  none inside a `.github` folder. A `README.md` may change, but not the
  Linear team or project it names for its folder. It reads what the merge would change,
  not who made the commits, so a CI fix to a document merges as before.
  Any other change, by anyone, even one that only restores an older
  version of a file, leaves the pull request open: its description lists
  those files, the run ends with `head-unverified` (exit code 3), and a
  person reviews and merges it or removes those changes from the branch.
  Linear's changes keep joining the pull request meanwhile.
- **The format problems pull request**, titled **Fix Markdown format
  problems**, from `mdbisync/format-problems`, while a file is left out for
  its Markdown ([the format problems pull request](#the-format-problems-pull-request)).
  The sync never merges it.
- Nothing else: the sync never pushes to the tracked branch directly.

### The format problems pull request

A file with Markdown that Linear would lose or alter is left out: it stays
in git only, and its document in Linear keeps its old text
([files left out](troubleshooting.md#files-left-out)). The `linear-format`
hook and the `Pre-commit` workflow catch such a file before it reaches the
tracked branch; this pull request shows one that got there anyway, by a
direct push, an edit on the web or a merge with a red check.

- Its commit holds what `mdbisync fix` writes for the files it can rewrite.
  Review it and merge it; the next run writes the fixed files to Linear.
- Its description lists, by file, line and rule, each finding `fix` leaves
  to a person, and whether it holds the file back. File names appear as
  inline code, so URL-like names stay plain text. Fix those findings on
  the tracked branch.
- Every run brings it up to date with the tracked branch and closes it when
  no file is left out for its Markdown. Its branch only moves forward. When
  the tracked branch moves, the run builds the branch's files again from the
  tracked branch, so a commit added to the branch lasts only until then.
- Closed without merging, it stays closed until the tracked branch changes.
- When the run cannot bring it up to date (its branch moved, or GitHub
  refused or failed a request), the run is
  [partial](troubleshooting.md#partial-sync-runs) and the next run tries
  again.
- The sync never merges it: nothing reaches the tracked branch, or Linear,
  without a person seeing it.

### In Linear

- Documents change only where git changed them. The sync writes through
  your Linear OAuth app, so its edits come from the app, not from a person.
- A document's icon and color are its owner's. The sync changes them in three
  cases, and puts the owner's back exactly when the case clears:

  | Mark | Meaning | Who acts |
  | --- | --- | --- |
  | Red `Alert` (exclamation mark) | **Blocked**: a security hook rejected the document, so it is not synchronized | its author, by fixing the finding in Linear |
  | Red `Alert` (exclamation mark) | **Suspended**: a check failed or did not finish in time on the batch's pull request | fix the document in Linear or fix CI in git |
  | Orange `Alert` | **Conflict**: the document holds both versions between conflict markers | anyone, on either side ([conflicts.md](conflicts.md)) |

  Blocked and suspended differ from the conflict mark by color only. A
  document that still shows the red `Cross` of earlier versions gets the red
  exclamation mark when the sync next reconciles its mark: a blocked document
  on its next run, suspended documents within the limit of 50 mark changes
  per run.

### The blocked mark

When a repository security hook (a hook marked `alias: security`, see
[workflows](usage.md#workflows)) rejects a document's new text in step 1:

- the text is not committed anywhere: not to the sync's refs, the sync
  branch, the sync pull request or the logs. The file in git keeps its last
  synchronized text;
- the document's icon becomes the red exclamation mark (`Alert`); its own
  icon and color are saved by the sync;
- the sync adds one comment, which names the hook and the line, never what
  it found:

  > Security checks rejected this document. Fix the listed findings and
  > sync again.
  >
  > - Hook `gitleaks`, line 12.

  When the findings change, the same comment is edited to the new list.

The hooks also check a document's title, as text, before the title names
a new file. A finding there reads `Hook \`gitleaks\`, in the title.`, and
until the title passes, the document keeps its last synchronized file, or,
when it has none yet, the run's state and summary name it by its id
(`<folder>/<document id>.md`), never by its title.

Fix it by editing the document in Linear. The next run checks the new text;
when the hooks pass, it synchronizes the document and puts its own icon and
color back. The comment is not resolved: it stays open as the record of what
the checks rejected, and you can resolve it yourself. The marks take
precedence in this order: blocked, suspended, conflict. All share the one
saved icon and color; clearing one still leaves any other applicable mark.

The comments follow the marks:

| Change | Conflict comment | Blocked comment |
| --- | --- | --- |
| conflict cleared | resolved | none |
| conflict, then blocked | resolved | added |
| blocked fixed, no markers | none | stays open |
| blocked fixed, markers remain | a new one is added | stays open |

Without any security hook, the sync pushes Linear's content unchecked, and
every run summary says so.

## Suspension and release

A failed pull request check suspends its whole batch, even if only one
file caused it. Checks GitHub reports as pending or queued past
`check-deadline-minutes` (default 60, range 10–1440) count as failed too.
This deadline starts at the head's push, recorded in a hidden HTML note
in the pull request description; it is separate from the short merge
grace period. A new head starts a new deadline. The sync never reruns a
check. Configure flaky-check retries in the repository's CI; a rerun by a
person or CI counts by its latest result. No Actions permission is needed.
The deadline covers only checks GitHub has registered on the head. The
sync does not read the branch's list of required checks: branch
protection's list needs an App permission the sync does not ask for
(only rulesets are readable without it), and a required check that never
registers is a repository setting, not a fault of the batch's documents.
The sync expects, besides the checks registered on a head, every check
registered on the pull request's earlier heads and every check in
`required-checks` from its configured publisher, and it merges no head with no checks at all unless
`merge-without-checks` is `true`. A check expected from an earlier head
counts only from the publisher that registered it there (the same GitHub
App for a check run, the same account for a commit status), so a
same-name check from anyone else does not satisfy it. A head that lacks
an expected check, or has none, waits. When someone else pushed that head
(a formatter's fix pushed with a workflow's own token starts no other
workflow), and five minutes after the sync first saw it nothing on it is
pending or failed but an expected check never registered, the sync pushes
a commit of its own on top, with the same files: its push starts the
repository's whole CI. That commit must pass every check the head below it
waited for, and the pull request merges once they pass, without waiting
for a Linear change. The sync never does this on a head it pushed itself,
nor again on a head pushed on such a commit of its own, and the new commit
starts a new deadline. Past the deadline a head that still lacks an
expected check makes the run
report the setup error
`checks-missing`, and nothing is suspended or marked in Linear. A check
only GitHub's branch rules require lets the sync try the merge: if GitHub
refuses it, the run reports `merge-refused`; a later run that meets the
same refusal on the same head, with the tracked branch unmoved, reports
the setup error `merge-blocked`. Nothing is suspended or marked in Linear.
Check workflow filters and the required-check names if this happens.

Right before it merges, the sync reads the pull request and the tracked
branch again: a pull request someone retargeted to another branch, or a
tracked branch that moved since the sync checked the merge, is not
merged, and a later run checks again. A change in the moment between
that read and GitHub's merge cannot be stopped, since GitHub's merge
names no branch: the sync then checks where the merge commit landed, and
when it is not on the tracked branch on top of the commit it checked,
the run reports the setup error `merge-misplaced` with the branch that
took the merge. A suspended batch stays suspended. See
[keep the App's bypass to `main`](quickstart.md#keep-the-apps-bypass-to-main)
for the rules that keep such a merge from reaching another protected
branch.

The batch joins the one **Suspended changes from Linear** pull request.
The normal branch records `Set aside suspended changes` and its pull
request closes once GitHub shows the empty set-aside head. The sync waits
up to five seconds for that update, then leaves closure to a later run if
necessary. New normal batches and suspended release wait for that close;
later changes to other documents then use the normal lane.
Security hooks still run before any push and keep their separate blocked
mark. Suspension is a successful run, not a setup error.

When restoring a suspended branch or taking later Linear edits into it,
the sync checks recorded Markdown sizes and reads within a byte budget.
If it cannot safely collect all linked assets, it reports
`suspended-asset-discovery` with the reason and stops before publishing
either batch or writing to Linear. For an oversized blob already in the
`linear` state ref, shortening the document in Linear cannot replace the
unreadable record. Restore the affected paths from a trusted state with a
forward commit on that ref, keeping the other paths and the suspension
records intact. If the stored state cannot be trusted, see
[Recovery with initial sync](troubleshooting.md#recovery-with-initial-sync).

The suspended lane works from the merge bases the sync recorded, signed,
for the branch's head, never from what commits on the branch claim. When
the branch's head is not one the sync recorded them for (someone reset or
replaced the branch, or `linear-client-secret` changed), the run reports
the setup error `suspended-bases-unknown` and the documents stay
suspended. Delete the suspended branch; the next run builds it again from
the tracked branch and Linear
([`suspended-bases-unknown`](troubleshooting.md#the-sync-pull-request)).

The sync also signs the record of each suspended document. When a record
is not one the sync signed for the branch's current head (a version before
1.1.0 wrote it, someone edited the sync's state, or `linear-client-secret`
changed), the run reports the setup error `suspended-episode-unverified`
naming those documents. They stay suspended, with every path the record
lists: the tracked branch does not overwrite their Linear text, and
nothing else of the record is used.
Delete the suspended branch; the next run builds it again and signs it
([`suspended-episode-unverified`](troubleshooting.md#the-sync-pull-request)).

Each suspended document shows a red exclamation mark (`Alert`) and one
comment, for example:

> Changes to this document are on hold: a check failed on the pull request that brings them to Git. Other documents keep syncing.
>
> - Check `build`: [run](https://github.com/example/handbook/actions/runs/123)
>   - Line 12: Unsupported heading.
>
> The failure may come from another document of the same change. If a line above names this document, edit it here to try again; the hold also clears when the check is fixed in Git.

For a timeout the opening is:

> Changes to this document are on hold: a check did not finish in time on the pull request that brings them to Git. Other documents keep syncing.

and its check line says:

> - Check `build` did not finish in time.

Only annotations on this document's path are quoted: at most ten per
check, each shortened to 200 characters. Text that repeats document
content is omitted; raw CI logs are never copied. When the failure
changes, the same comment is edited. At most 50 documents have their
suspended mark or comment changed per run; the rest follow in later runs.
Documents in Linear's trash or archived, or outside the configured places,
have no mark. The sync reads each document again just before it changes
its mark or comment: one moved, trashed, restored or edited in Linear
(its icon or color included) since the run's capture keeps what it shows,
and a later run reads it anew.

A suspended document is frozen both ways: later Linear edits go only to
the suspended pull request, and tracked-branch edits are not written to
that document in Linear. Edit the document in Linear to fix an annotated
problem, or fix CI on the tracked branch. Either change updates the
suspended lane and its new head gets checks. Once the suspended head
contains the current tracked tip and its checks pass, the sync merges it,
resolves the comments and clears the suspended marks. Linear refuses to
resolve a comment on a document in its trash: such a comment stays open,
and the run summary names the document once. Any remaining
blocked or conflict mark still applies. The normal three-way merge
resumes using the recorded base, so changes waiting on either side meet
without dropping an edit; overlapping edits can still create a conflict.

After an upgrade, the sync reads each suspended document from Linear once
more, though Linear reports no change: an older version may have read it
differently. It compares Linear's text with the tracked branch's file.
When the two are the same document, the lane takes the tracked branch's
file, any conflict notice there included, and the document no longer
differs in the suspended pull request. The same holds when a Linear edit
makes a suspended document read as the tracked branch's file. Its mark
clears when the lane merges. A document whose Linear text still differs
stays suspended. A document someone edited by a commit on the suspended
branch keeps that edit, even after the sync has pushed over that commit;
the edit reaches the tracked branch when the lane merges. When the sync
cannot prove which head it last pushed there, or the branch was rewritten,
every document on the branch counts as edited.

The suspended lane goes first: while its head's checks are pending before
the deadline, the normal lane may collect changes but cannot merge. A
failed or timed-out suspended head lets the normal lane proceed.

### When the tracked branch is red

If the same check also fails on the tracked branch's tip (`main` by
default), the normal pull request is held open instead of suspending its
batch. No document gets a mark or comment for this failure, and no alert
is written to Linear. Git-to-Linear writes continue for documents that
are not suspended. The run summary names the check and links to its run
on the tracked tip. A hidden HTML note in the normal pull request's
description records the hold.

If the check still runs on the tracked tip, the initial decision waits
up to the deadline. An already recorded red-main hold waits until the
held checks have actually run and passed on that tip. When they pass,
the sync merges a new tracked tip into the normal branch and checks the
new head. If the held head already contains that tip and still fails,
it is suspended: the sync does not restart CI for an unchanged head.
Existing suspended documents keep their comments unchanged while the
same check also fails on the tracked tip.

## How long it takes

- **Git to Linear:** a push to the tracked branch starts a run at once, so
  the change is in Linear when that run finishes, usually within a minute
  or two. If another run is going, the new one waits for it. A document
  edited in Linear while the run waits for its sync pull request's checks
  gets the change one run later
  ([editing while sync runs](#editing-while-sync-runs)).
- **Linear to git:** the next run captures the edit. Between pushes that
  is a run from your own timer or a run by hand. With a timer that is
  within its interval plus the run ([own scheduler](own-scheduler.md)). The
  same run merges the sync pull request when its checks pass within the
  grace period (`merge-grace-seconds`, default 60 seconds); slower checks
  leave the merge to a later run, one more interval. Run the workflow by
  hand to take a Linear edit in sooner.
- **A conflict** adds no delay: both versions arrive on both sides in the
  same runs that would have carried either edit.
- **A failing check** moves the batch to **Suspended changes from Linear**
  on `mdbisync/suspended`. Other documents keep syncing. Suspended documents
  are frozen until the suspended pull request passes its checks and merges.
  Later Linear edits go only to that lane; tracked-branch edits wait for release.

## The run summary

Each run writes a job summary in the Actions tab. It names paths, rules,
counts and states, never document content. It starts with the setup check
([setup check](usage.md#setup-check)) and goes on with a **Sync** section
in the order of the steps; a part the run did not reach is missing. The run
ends with a last line and, for the command line, an exit code. Every code,
warning and last line, with what to do about it, is in
[troubleshooting.md](troubleshooting.md); this section shows what an
ordinary run says.

### Capture

The first line counts what step 1 took from Linear:

> Captured 3 files; removed 1; blocked 0; left out 0.

*Captured* files were changed, created, renamed, moved or restored in
Linear; *removed* paths are files whose documents were trashed in Linear or
moved out of the synchronized projects, and the old paths of documents
renamed or moved in Linear (a rename counts once as captured and once as
removed); *blocked* documents got the
[blocked mark](#the-blocked-mark); *left out* documents were not taken this
run (`markdown-complexity`, `attachment-budget`, `image-repair-budget`, `blob-too-large`, `capture-translation`, `download-retry`, `security-unchecked` or `changed-during-run`,
[files left out](troubleshooting.md#files-left-out)). Lines that follow
only when they apply:

| Line | Where it is explained |
| --- | --- |
| `attachment-budget: "<document id>"` | Attachment count or bytes exceeded the document or run limit. The document stays unchanged and the cursor holds; reduce or split attachments and rerun. See [files left out](troubleshooting.md#files-left-out). |
| `image-repair-budget: "<document id>"` | Image or link repair exceeded the document limit. The document stays unchanged and the cursor holds. Simplify or split the document and rerun. See [files left out](troubleshooting.md#files-left-out). |
| `blob-too-large: "<document id>"` | The recorded or newly rendered Markdown file exceeds the byte limit. Any previous file and its mapping stay in place and the cursor holds. See [files left out](troubleshooting.md#files-left-out). |
| `download-retry: "<document id>"` | [Files left out](troubleshooting.md#files-left-out); an upload download failed temporarily and the next run retries it without marking the document. |
| `changed-during-run: "<document id>"` | [Files left out](troubleshooting.md#files-left-out); the document left the place the run read it in, or was trashed or archived, before the run marked it or gave back its decoration. The run leaves its decoration as it is, and the next run reads it again. |
| Removal held for N files | [`removal-held`](troubleshooting.md#partial-sync-runs) |
| The document id map was lost | [Recovery with initial sync](troubleshooting.md#recovery-with-initial-sync) |
| Capture partial, will continue | [`stopped` and `linear-failed`](troubleshooting.md#partial-sync-runs) |
| Content is pushed unchecked | [The blocked mark](#the-blocked-mark) and the `security-hooks` warning of the [setup check](troubleshooting.md#setup-check) |
| `linear-content-too-large-to-write-back` | [Other summary lines](troubleshooting.md#other-summary-lines) |
| Capture did not finish; no tracked-branch changes were written. | The run stopped in step 1. Either Linear stopped it or failed a request (the lines above say so), or another run moved the state refs while this one captured ([`state-moved`](troubleshooting.md#partial-sync-runs)). |

### Linear to the tracked branch

What step 2 did with the sync pull request. An ordinary run says one of
these (the first words of each line):

| Line | What it means |
| --- | --- |
| Merged the sync pull request with a merge commit | Every check on its head passed; the tracked branch now holds Linear's changes. |
| The tracked branch already holds every change from Linear | No pull request is needed. |
| Opened the sync pull request | Opened this run. It names the checks still running at the end of the grace period; a later run merges it. |
| Added new Linear changes to the sync pull request | New captures joined the open pull request. |
| The sync pull request `<link>` waits for `<check names>`; a later run merges it. | Its checks are still running, and a later run merges it. |

An existing head with passing registered checks gets a merge attempt before
fresh captures join the branch. Captures remain on Linear's state ref for
the next batch; a successful merge can therefore leave newer changes pending.

The suspended lane and its marks add these lines when applicable:

| Line or beginning | What it means |
| --- | --- |
| Suspended changes | Links the suspended pull request and lists its paths. |
| The normal pull request is waiting for GitHub to show its empty head | A later run retries the close; new normal batches and suspended release wait for it. |
| Released the suspended batch. | Its head passed and merged; the freeze ends. |
| GitHub refused the suspended merge | A merge refusal on that lane; `merge-refused` and `merge-blocked` apply to either lane. |
| The suspended pull request also changes files | Its merge would change files other than synchronized documents and their assets; `head-unverified` applies to either lane. |
| A GitHub request for the suspended lane failed; the normal lane still runs. | A later run retries that lane. |
| Suspended files waiting for a manual merge | The named files could not be merged automatically. This can include documents whose merge exceeds a Markdown work limit. See [troubleshooting](troubleshooting.md#the-sync-pull-request). |
| Failed checks: | Names the failed checks on the suspended head or joining batch. |
| Checks that did not finish in time: | Names checks reported as pending past the deadline. |
| The suspended documents' comments in Linear stay as they are: | The same check failed on the tracked tip; its failure must not rewrite document comments. |
| The suspended documents' comments in Linear wait: | A check failed on the suspended head but still runs on the tracked tip; the comments wait for that result. |
| Suspended documents in Linear: | Counts documents marked, comments updated and marks cleared. |
| more suspended documents get their mark or comment in a later run | Counts deferred documents, at most 50 changed per run. |
| Suspended documents changed in Linear during this run, whose mark or comment waits for the next run: | Lists documents moved, trashed, restored or edited in Linear after the run read them; the next run reads them again. |
| Suspended documents in Linear's trash, archived or outside the configured places, without a mark: | Lists documents that cannot receive a mark. |
| GitHub did not give the annotations of | Comments name those checks without annotations; a later run can retry. |
| The suspended marks did not finish | Gives the stopping code and, for a failed write, its operation, the document's path, the error's class, Linear's code and HTTP status, and Linear's message on one line; the report's `pullRequest.holdMarks.failure` also keeps Linear's request id. A message that repeats the comment the request sent is withheld, and a failed read of the documents keeps none. A later run goes on. |

A red tracked branch has a held-pull-request line naming and linking to
its failing checks. A line saying a check “failed on the sync pull request”
and “still runs on the tracked branch's tip” means the sync waits for that
result before suspending anything. A normal head waiting for the suspended
head says “it merges after the suspended pull request, whose checks still run.”

Any other line stands for one of the codes (`conflict`, `merge-refused`,
`merge-blocked`, `merge-misplaced`, `checks-missing`,
`initial-pull-request-pending`, `state-moved`, `github-failed`,
`head-unverified`, `push-rejected`, `description-too-long`), explained in
[the sync pull request](troubleshooting.md#the-sync-pull-request). The
section also counts the files the pull request changes, and names the
documents where pending edits on the sync branch met later edits
([conflicts.md](conflicts.md)).

### Tracked branch to Linear

What steps 3 to 5 did. A run with nothing to do says "Linear already holds
the tracked branch: nothing to write." Otherwise it gives one outcome:

| Outcome | What it means |
| --- | --- |
| Linear now holds the tracked branch. | Every change was written and recorded. |
| Some documents were not written; the next run writes them. | Some were skipped, failed or left out; the rest were written and recorded. |
| A state ref moved while this run was writing | [`state-moved`](troubleshooting.md#partial-sync-runs) |
| Nothing was written. | [`container-cap`](troubleshooting.md#container-cap) |

Then it counts the documents written with the file's new text, renamed or
moved, created, restored (Linear had removed them while git changed them),
written with conflict markers, moved to Linear's trash, skipped, and the
files left out. Tables follow, each only when it has rows. File paths appear
as inline code, so URL-like names stay plain text.

| Table | What it lists |
| --- | --- |
| Failed | Writes Linear refused or failed, with the operation and the error ([`write-failed`](troubleshooting.md#partial-sync-runs)). |
| Skipped | Documents not written this run, with why ([skipped documents](troubleshooting.md#skipped-documents)). |
| Conflict markers | Documents this run wrote with conflict markers ([conflicts.md](conflicts.md)). |
| Decided by the conflict rules | Deletes and renames that met an edit or another rename ([the rules](troubleshooting.md#decided-by-the-conflict-rules)). |
| Renamed or moved | Documents renamed or moved, from and to. |
| Moved to trash | Documents whose files were removed in git. |
| Left out | Files that stay in git only, with their rules ([files left out](troubleshooting.md#files-left-out)). Below it, a line links the [format problems pull request](#the-format-problems-pull-request), or says the run closed it. |
| CI fixes not written | Files left out before writing by format or mapping checks, with their CI fixing commit's hook ids and the rules that prevent writing them to Linear. |

The current pre-commit workflow records modifying hook ids in `Pre-commit-fix`
commit trailers. The summary lists the configured hooks on the latest commit
that changed each left-out file. A commit can contain fixes from several hooks;
the table lists those hooks together. Older workflows without these trailers
still deliver supported fixes and report left-out rules, without hook names.

When Linear stopped the run part way, the section says why, with Linear's
rate-limit headers, and how many items are not written yet. A **Container
document capacity** table follows when a team or project holds 90% of its
document cap or more ([`container-cap`](troubleshooting.md#container-cap)).

### How the run ends

A finished run succeeds, also when the sync pull request meets a conflict
or a refused merge that a later run takes up (`conflict`, `merge-refused`).
A partial run ends with a warning, `sync: partial, will continue (<code>)`:
Linear stopped it, a request to Linear or a write failed, a state ref moved
while it captured or wrote, a removal is held, or the sync pull request
step stopped on a moved ref or on a GitHub request that may pass next time
(`state-moved`, `github-failed`). It kept what it could record, and the next run goes on
from there. A run fails when it needs a person: the setup check failed, GitHub refuses
a merge again (`merge-blocked`), expected checks never started on the sync
pull request (`checks-missing`), the sync pull request changes files that
are not synchronized documents (`head-unverified`), its description cannot
hold the checks its head must pass (`description-too-long`), GitHub merged a sync
pull request where the sync had not checked it (`merge-misplaced`),
GitHub refused the push to the sync branch (`push-rejected`) or refused a
request for the sync pull request itself (`github-failed` with an HTTP 4xx
status other than 408, 429 and a rate-limit 403), an
initial sync from Linear is not merged yet, the sync has no state yet
(`initial-sync-required`), a container is full (`container-cap`), or the
assets of a suspended batch cannot be collected safely
(`suspended-asset-discovery`; in a run that is also partial on Linear's
side, it yields to the partial ending). An initial sync from Linear stays pending until a person merges its
pull request or a new initial sync replaces it; closing the pull request or
deleting its branch does not cancel it
([`initial-pull-request-pending`](troubleshooting.md#sync-state)).
[Last lines](troubleshooting.md#last-lines) gives every last line and exit
code.
