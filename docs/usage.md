# Using mdbisync

How to set up and run mdbisync in a repository: how folders map to Linear,
the checks every run makes, the workflows, both directions of the initial sync (each has its own
page: [git to Linear](initial-sync-git-to-linear.md) and
[Linear to git](initial-sync-linear-to-git.md)), the sync pull request, and how to pin a release. The setup steps (the
Linear OAuth app, the GitHub App, the secrets and the workflows) are in the
[quickstart](quickstart.md), and every input with its default in the
[configuration reference](configuration.md). How Markdown is kept in
Linear's form is in [linear-format.md](linear-format.md), and conflicts, when
both sides change one document, in [conflicts.md](conflicts.md). How a change
travels each way after the initial sync, what people see, how long it takes
and what each run's summary says is in [sync-cycle.md](sync-cycle.md). What
each message means and how to recover is in
[troubleshooting.md](troubleshooting.md).

The engine requires Node.js 24.2 or later and [Git 2.40 or later](https://github.com/git/git/blob/master/Documentation/RelNotes/2.40.0.adoc).

## Generate repository files

The [quickstart](quickstart.md#repository-files) copies the workflows and
adds the hook by hand. `mdbisync init` does that file work in one command.
Run the released CLI at your repository root, through `npm exec` as the
[quickstart](quickstart.md#or-with-one-command-init) shows (the commands
below write `mdbisync` for short), with the full release commit SHA used by
the action and hook:

```sh
mdbisync init --release-sha <release-sha> --release-version vX.Y.Z \
  --no-security-hooks
```

`--release-version` is an optional workflow comment; the SHA determines
what runs. The command writes both sync workflows and `pre-commit.yml`
and adds the required `linear-format` hook with that same SHA, keeping
custom hooks. Commit `mdbisync.yml` only after the initial sync. Folder
annotations are yours to write ([folder mapping](#folder-mapping)).
Identical files are left unchanged on a rerun. Conflicting workflows or
hook pins cause an error before any file is written; reconcile those files
before retrying.

Use `--security-hooks` for two optional examples marked `alias: security`:
Gitleaks in a Docker image pinned by version and SHA-256 digest, and a
private-key pattern hook. Docker must be available wherever those hooks
run. Review these examples for your repository's privacy requirements;
without security hooks, runs warn that content is pushed unchecked.
The Gitleaks example runs with `--ignore-gitleaks-allow`: document text
comes from Linear, so an inline `gitleaks:allow` comment in it does not
exempt a line. The hook scans the whole tree, so such comments in the
repository's own files stop exempting their lines too. Record exceptions
in the repository's own `.gitleaks.toml` or `.gitleaksignore`, which a
change from Linear cannot edit. `check` and every run warn about a
Gitleaks security hook without that flag. To update a hook an earlier
release generated, add `--ignore-gitleaks-allow` before the final ` .`
of its `entry`; `init` does this itself when the repository's other
files match the release it is run with.

Use `--lfs` to add the [Git LFS](#git-lfs) lines to `.gitattributes`.
Lines already there are kept.

Flags work without a terminal. With a terminal attached, `init` asks for
missing setup choices. It changes local files only and prints the remaining
setup steps. See `mdbisync init --help` for the flags.

## Git LFS

To store images and files in Git LFS, install Git LFS, run
`git lfs install`, and add these lines to the repository's
`.gitattributes` (`mdbisync init --lfs` adds the same lines):

```text
*.png filter=lfs diff=lfs merge=lfs -text
*.jpg filter=lfs diff=lfs merge=lfs -text
*.jpeg filter=lfs diff=lfs merge=lfs -text
*.gif filter=lfs diff=lfs merge=lfs -text
*.webp filter=lfs diff=lfs merge=lfs -text
*.avif filter=lfs diff=lfs merge=lfs -text
*.pdf filter=lfs diff=lfs merge=lfs -text
*.mp4 filter=lfs diff=lfs merge=lfs -text
*.webm filter=lfs diff=lfs merge=lfs -text
*.svg filter=lfs diff=lfs merge=lfs -text
*.ico filter=lfs diff=lfs merge=lfs -text
**/assets/** filter=lfs diff=lfs merge=lfs -text
```

The lines by extension cover each type the sync takes from Linear, for
files you commit anywhere. The last line sends every file the sync writes
into an `assets/` folder to LFS, whatever its extension. It covers every
folder named `assets`, including a website's own; if one must stay out of
LFS, write narrower lines instead. Without such lines, your own
`.gitattributes` decides, as for any commit.

The sync uploads and reads LFS objects where git-lfs would for the tracked
branch: git's own configuration (`lfs.url`, `lfs.pushurl`,
`remote.<remote>.lfsurl`, `remote.<remote>.lfspushurl`) first, then the
tracked branch's `.lfsconfig`, then the remote's URL. The `.lfsconfig` of
the branch a run happens to check out is not read, so another branch
cannot send the attachments to a server of its choosing.

## Folder mapping

A folder maps to Linear through its `README.md` front matter:

```yaml
---
linear-team: ENG            # a team, by key or name
linear-project: Field notes # a project of that team
---
```

A folder names the team, a folder below it (or the same folder) names the
project, and every folder below inherits both. Files in folders between the
team folder and a project folder are team documents. Deeper folders become
pages, with their files' documents under them: `notes/guides/install.md`
under a project folder `notes/` is the document `install` under the page
`guides`. A folder's `README.md` is its page's text. Without one, a file
beside the folder with exactly its name is (`guides.md` beside `guides/`);
with both, the `README.md` is the text and the file beside it is left out and
reported. A folder with neither gets a page with only its name as a heading,
and the page goes to the trash when the folder is gone, or when a file
renamed to the folder's `README.md` brings its own document, which becomes
the page. Linear nests pages five levels deep, so a file
at the fifth level or deeper is a page under the fourth folder's page, titled
with the rest of its path joined by ` › `: `notes/a/b/c/d/e/f.md` is the page
`e › f` under `d`. Only titles of fifth-level pages are read this way; a ` › `
inside one of their names gets a backslash before the `›` (`x \› y`). Only `.md`
files with text content are synchronized; files above every annotated folder
are not. Two files whose titles under one page differ only in letter case or
Unicode normalization are both left out and reported, as are a name and the
encoding of the same title (`100%.md` and `100%25.md`), and so are the files of
a folder whose page would read like another's (`.github` and `.GitHub`).

A `/` in a title is a character of that title, never a folder: the document
`ops/runbook` is the file `ops%2Frunbook.md`
([file names for titles](#file-names-for-titles)). Version 1.1 does not
convert documents that version 1.0 synchronized, which have their folders in
their titles; a repository synchronized by 1.0 starts over
([`state-from-1-0`](troubleshooting.md#sync-state)).

## Setup check

Before it writes anything, every run checks that the Linear token works and
may write, that the GitHub token has contents, pull requests and workflows
write and checks and commit statuses read, that merge commits are allowed,
that `.pre-commit-config.yaml` has the `linear-format` hook, that every
annotation is valid and its targets resolve in Linear (a missing project
can be created with [`create-projects`](configuration.md#action-inputs)), and
whether pre-commit hooks marked `alias: security` exist (without them the run
goes on and says that content is pushed unchecked). Files left out by a title
collision are listed too, without stopping the run. The result goes to the
job summary as names and states, never document content. A failure names
what is missing and links the [quickstart](quickstart.md) section that fixes
it. `check` runs it alone.

The command line reads every input of the action except `operation` (the
command names it), `cleanup-tokens` and `security-step` from environment
variables: `MDBISYNC_LINEAR_CLIENT_ID` for `linear-client-id`, and so on
([configuration reference](configuration.md#action-inputs)).

## Workflows

The workflow templates are in [examples/](../examples/). Copy them into
`.github/workflows/`, each `mdbisync/mdbisync@…` pin naming your release
SHA, or let [`init`](#generate-repository-files) write them:

- `mdbisync-initial-sync.yml` runs the initial sync by hand from the Actions
  tab, with a `direction` and a `confirm` box (unchecked: a dry run).
- `mdbisync.yml` runs the sync on every push to `main` and through
  `workflow_dispatch`: by hand, or from [your own scheduler](own-scheduler.md)
  to pick up Linear edits between pushes. Add it after the initial sync:
  before that, each sync run writes nothing and fails with
  `initial-sync-required`.
- `pre-commit.yml` runs the hooks on every pull request, the sync's
  included ([in CI](linear-format.md#in-ci)).

The two sync workflows share the concurrency group `mdbisync`, so runs of one repository never
overlap. GitHub keeps one pending run per group and a newer one replaces it,
so a sync queued behind a running one can replace a pending initial sync.
Before a later initial sync (recovery), disable the sync workflow and stop
your own timer, and enable and start them again when the initial sync has
finished.

The two sync workflows install `pre-commit`, which the repository's security hooks need on
content from Linear (a workflow of your own must install it before the
mdbisync step; without it the run stops and marks no document as a security
failure), and run the hooks in a step of their own, between two
mdbisync steps:

1. `security-step: stage` reads Linear's changes into the runner's
   temporary directory, with Linear's answers to its reads, and writes
   nothing to git or Linear;
2. "Run the security hooks" runs the hooks marked `alias: security` on them
   and records their findings (hook and line, never the matched text). It
   holds no Linear secret or token and no App token, so a hook cannot read
   them, not even from another process's environment. Give this step only
   the keys your hooks need, in its `env:`;
3. `security-step: apply` runs the sync (or the initial sync) with those
   findings. It takes Linear's changes from the stage step's answers
   instead of reading them again, so a run reads Linear once and pushes
   what the hooks saw; a change made in Linear after the stage step waits
   for the next run. A document whose blocked or conflict mark may change
   is read again first, so a mark never overwrites an icon set in the
   meantime, and the rest of the run reads Linear itself. A
   change the hooks have not seen, because the hooks step did not run or
   the tracked branch moved, is not pushed; the next run checks it.

This keeps the secrets out of what a hook can read. It does not contain a
hook that attacks the runner: the hooks step shares the runner's disk with
the other steps, and a hook that rewrites files there can reach a later
step that holds the secrets. Use only hooks you trust. Each workflow first
checks that the run is on the tracked branch (`main` by default). If the
sync tracks another branch, update the workflow's trigger and branch
guard, the action's `tracked-branch` input and the `mdbisync` environment's
deployment branch rule. The branch's own copy of
the workflow controls the check. GitHub enforces credential access through
the [restricted environment](quickstart.md#sync-environment) once the
repository secret copies are removed.
Each workflow then mints the GitHub App's installation token with
`actions/create-github-app-token`, checks out without stored credentials,
and gives the App token and the Linear secrets to the mdbisync steps only.
The mdbisync steps also take the token step's output `app-slug`: the sync's
commits name the App's bot account as author and committer, read from
GitHub by that slug, so GitHub shows them as the App's.
Without `security-step` (as from the command line), the hooks run in a
child process of the mdbisync step with `PATH`, `HOME`, `LANG` and
mdbisync's hook settings. In both modes, mdbisync sets
`GIT_LITERAL_PATHSPECS=1` so Git commands in security hooks use the
candidate names as written.
The action revokes the run's Linear token when it ends, and its post step
revokes it again after a failed or cancelled run. A repository needs the
variables `MDBISYNC_APP_CLIENT_ID` and `MDBISYNC_LINEAR_CLIENT_ID` and the
environment secrets `MDBISYNC_APP_PRIVATE_KEY` and
`MDBISYNC_LINEAR_CLIENT_SECRET`.

## Initial sync from git to Linear

`initial-sync` with `direction: git-to-linear` makes Linear equal to the
tracked branch and records the sync's state. Without `confirm: true` it is a
dry run that lists by path what it would create, overwrite and move to
Linear's trash, and the files it leaves out, and writes nothing. With
`confirm: true`:

- a document whose title is a file's path keeps its id, comments and history
  and gets the file's text (front matter stays in git); a file without a
  document gets a new one; linked files are uploaded and links between
  synchronized documents point to Linear;
- the documents of the annotated projects and team zones that match no file
  are moved to Linear's trash, from which they can be restored;
- a run that stops early exits with code 5; run it again with the same
  inputs and it goes on without duplicates.

Every input, each table of the job summary, what is left out, resume and
recovery are in [initial-sync-git-to-linear.md](initial-sync-git-to-linear.md).

Before creating documents, the dry run and sync report containers at or above
90% of their document cap. Counts include live, trashed and archived documents
returned by Linear, plus planned additions; trashing documents frees no space.
Above the cap, a confirmed initial sync or `sync` stops before uploads,
document writes or state pushes and exits with code 5 (`container-cap`).
Set the `document-cap` action input or `MDBISYNC_DOCUMENT_CAP` environment
variable to a positive integer to override the default of 1,000.

## Initial sync from Linear to git

`initial-sync` with `direction: linear-to-git` makes the synchronized folders
of the tracked branch equal to Linear through one pull request, and writes
nothing to Linear. Without `confirm: true` it is a dry run that lists by path
the files it would overwrite, create and remove, and what it leaves out.
With `confirm: true` it downloads the files documents embed, records the
sync state and opens the pull request **Initial sync from Linear**.

**A person reviews and merges that pull request**, with a merge commit: it can
remove files (they stay in the history). The sync never merges it, and `sync`
refuses to run until it is merged. When to use this direction, what each run
writes, what is left out, and the review and merge steps are in
[initial-sync-linear-to-git.md](initial-sync-linear-to-git.md).

### File names for titles

A document's title stays as it is in Linear; its file name is made from it
by one rule, the same in the initial sync and in the sync:

- the title is one file name in the folder of the pages above it; only a
  fifth-level page's title is split at ` › ` into folders and a file name
  ([folder mapping](#folder-mapping));
- `%`, `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|` and control characters are
  percent-encoded (`Q3: plans?` becomes `Q3%3A plans%3F.md`, `ops/runbook`
  becomes `ops%2Frunbook.md`), and so are dots and spaces at the end of a
  name (`notes.` becomes `notes%2E.md`);
- `.`, `..`, `.git`, `.github` (case-insensitive) and
  names Windows reserves (`CON`, `NUL`, `COM1`, …) get their first character
  encoded (`%2E%2E`, `%43ON`); spaces at the start of a name are kept;
- directly at the repository root, a leading `-` is written as `%2D` in
  document file names and page folder names (`%2Ddraft.md` and `%2Dnotes/`
  read as `-draft` and `-notes` in Linear). Below the repository root, a
  leading `%2D` in a file or folder name stays literal. A root file or page
  folder with an unencoded leading `-` moves to its encoded name. The security check
  refuses paths that still start with `-`, such as one in a mapped folder
  whose own name starts with `-`;
- a name longer than 180 bytes is cut to 40 characters plus `~` and 16
  characters of its SHA-256 hash;
- a name that would land on another file (also one differing only in letter
  case), in a folder another annotation owns, or inside an `assets/` folder
  (where the sync keeps embedded files), gets `~` and 12 characters of the
  SHA-256 hash of the document's id (`stray~1a2b3c4d5e6f.md`).

The other way, a file or folder name that is exactly the encoding of a title
gets that title in Linear (`Q3%3A plans%3F.md` is titled `Q3: plans?`); any
other name is the title as it is. The `ids` state ref ties the file to its
document. Moving the file to another folder, project, or team keeps the
Linear title when it still names the file, including names with collision
suffixes and files for untitled documents.

Linear keeps a new document's title empty until one is typed. A document
whose title is empty or only white space gets the file `Untitled.md` in its
folder (a second one, or a document titled `Untitled`, gets the suffix
above), and moves to its title's file once it has a title. A document that
already has a file keeps it when its title is cleared, while that path stays
free and safe; a `%00.md` file that earlier versions made for an untitled
document moves to `Untitled.md`.

Existing tracked files inside `.github` keep their paths, so GitHub templates
stay in place. Changes to those files still require human review. Unsafe paths
from earlier captures that have not reached the tracked branch use encoded names.

## The sync pull request

Linear's changes reach the tracked branch through two lanes: the normal
pull request **Changes from Linear** from `mdbisync/linear`, and at most
one **Suspended changes from Linear** from `mdbisync/suspended` (default
branch names). The sync opens and merges both, acting as the deployer's
GitHub App so that CI runs on them. For a custom `sync-branch`, the last
path segment becomes `suspended` (`team/sync` → `team/suspended`). With
no slash, or a name already ending in `/suspended`, `-suspended` is
appended (`docs-sync` → `docs-sync-suspended`). The suspended branch may
remain after release; its presence alone does not mean a batch is on hold.

- A run opens the pull request when merging Linear's state would change the
  tracked branch. Changes made in git alone open none.
- Later Linear changes join the open pull request's branch by fast-forward or
  merge commit; the branch is never force-pushed. The branch moves only when
  Linear brings something new, so the checks on its head are not restarted by
  every run. When an existing head's registered checks have passed, a run
  tries to merge it before adding fresh captures, so ongoing edits cannot
  continually replace a checked head. Those captures remain saved for the
  next batch. A head needing reconciliation, recovering from a merge refusal,
  or waiting for the suspended lane can still take in new captures.
- After opening the pull request or moving its branch, a run waits up to
  `merge-grace-seconds` (default `60`, range `0`–`120`) for the head's check
  runs and commit statuses. When every check has finished and passed, it
  merges with a merge commit in the same run after at least 15 seconds for
  CI registration. A head with no checks at all does not merge: it waits for
  a check to register. For a repository without CI, set
  `merge-without-checks: true`; the sync then merges a head with no checks
  after 15 seconds of continuously absent checks, to allow CI to register
  first.
- Besides the checks registered on a head, the sync expects every check
  that was registered on the pull request's earlier heads, and every name in
  `required-checks`, each from its configured publisher. A head that
  lacks one of them waits for it, as for a pending check. A commit pushed with a workflow's own `GITHUB_TOKEN` (a
  formatter's fix, say) starts no other workflow, so without this rule it
  would carry only that workflow's check and merge past the others. A
  check expected from an earlier head counts only from the publisher that
  registered it there: a check run from the same GitHub App, or a commit
  status from the same account. A commit status or another App's check run
  under the same name does not stand in for it. Every workflow in the
  repository publishes its check runs as the same GitHub Actions App,
  whatever event started it (`pull_request`, `push`, `workflow_dispatch`),
  so a formatter fix can run its CI by dispatch. This tells your CI apart
  from other Apps and accounts, not one of your workflows from another: a
  workflow that may create check runs (`checks: write`) can post one under
  any name. Keep the workflows and actions your repository runs trusted,
  and keep dispatch jobs as strict as the corresponding push or
  pull-request jobs, including their inputs and conditions. A
  CI that posts statuses from a different account on each build (the
  pusher's token, say) never meets an expectation from the previous
  account, and a check whose publisher GitHub does not name (a deleted
  account) is never met either: both end in `checks-missing` until the
  sync pushes the branch again. A check in `required-checks`
  counts only from the publisher configured for it ([required
  checks](#required-checks)), also on a new branch with no earlier
  heads. The
  expected checks and their publishers are kept in a hidden HTML note in
  the pull request description. A person can edit that note, so it only
  adds checks: whatever it says, the sync also reads the checks registered
  on the branch's first-parent commits below the head, down to the last
  head the sync itself pushed there, which its state records, from git and
  GitHub. A commit someone else pushed never counts as the sync's, whatever
  its parents: a merge of the tracked branch made by hand does not end the
  history. The state's refs are open to anyone who may push, so the sync
  signs each record with a key derived from `linear-client-secret` and
  bound to the repository and the branch; a record without a valid
  signature counts as none. Each commit the sync records in the
  `linear` state ref is signed the same way, and the sync builds only on
  one it signed or one that holds exactly the files of a commit on the
  tracked branch's own history: otherwise it refuses
  with `initial-sync-required` ([troubleshooting](troubleshooting.md#sync-state)).
  Keep that secret where only the sync's
  workflow reads it. When that head is more than 50 commits below, no
  longer in the branch's history (the branch was rewritten), or not
  recorded yet (a branch the sync last pushed before it signed its
  records, or after `linear-client-secret` changed), the head does not
  merge: the sync adds a commit of its own with the same files, `Run the
  checks again on the sync branch` (on the suspended branch, `Run the
  checks again on suspended changes`), whose push runs the checks again.
  A head the sync pushes itself starts the repository's whole CI, so it
  expects only what the head it was pushed on registered, besides
  `required-checks`: a check that no longer runs (a renamed job) stays
  expected for at most one more push of the sync. A check removed from
  `required-checks` stops counting at once.
  Checks still running at the end of this grace period leave the merge to a later run.
  Grace periods of 15 seconds or less defer merging because they leave no
  time for a check observation after registration settles.
  Set `merge-grace-seconds: 0` to always defer a new head's merge to a later
  run. The CLI uses `MDBISYNC_MERGE_GRACE_SECONDS`. Later runs read an
  unchanged head's checks once, without waiting. A moved head cannot merge
  using the old head's checks.
- Checks GitHub reports as pending or queued `check-deadline-minutes`
  (default `60`, range `10`–`1440`) after the sync pushed a head count as
  failed. The CLI uses `MDBISYNC_CHECK_DEADLINE_MINUTES`. The sync never
  reruns a check; a check rerun on the same head counts by its latest result.
  Configure retries for flaky checks in your own CI. The App needs no
  Actions permission; its permissions remain those in the
  [quickstart](quickstart.md#github-app). The push time for each head is
  kept in a hidden HTML note in the pull request description; a new head
  starts a new deadline. An expected check that never registers, or a
  head that has no checks without `merge-without-checks`, does not suspend
  anything: past the deadline the run reports the setup error
  `checks-missing`, with nothing marked in Linear. A check that GitHub's
  branch rules require but that never registered and that the sync does not
  expect lets the sync try the merge; GitHub can refuse it, yielding
  `merge-refused` and then `merge-blocked`, with nothing suspended or marked
  in Linear. Fix the workflow filters or required-check names, or list the
  check in `required-checks`.
- A failed check counts at once. Unless that check also fails on the
  tracked branch's tip, the whole batch moves to the suspended lane, and
  the normal pull request closes once GitHub shows its empty set-aside head.
  The sync waits up to five seconds for that update; if it is still pending,
  a later run closes the pull request. New normal batches and suspended
  release wait for that close. This is a successful sync run, not a setup
  error. Other documents then continue in the normal lane. While the
  suspended head's checks are still pending before their deadline, the
  normal lane waits to merge so it cannot move the tracked branch under it.
- Every suspended document gets a red exclamation mark (`Alert`) and a
  comment naming the check, linking to its run when available, and quoting
  annotations on that document's path. Later Linear edits go only to the suspended lane;
  tracked-branch edits to those documents wait until release. A Linear
  edit or a new tracked-branch commit updates the suspended pull request.
  Its description lists up to 200 changed files and counts the rest.
  Once its head contains the current tracked tip and passes checks, it
  merges, the comments resolve and the marks clear. The normal three-way
  merge resumes ([suspension and release](sync-cycle.md#suspension-and-release)).
  After an upgrade, each suspended document is read from Linear once more;
  one that reads back as the tracked branch's file no longer differs in the
  suspended pull request, unless someone edited it on the suspended branch:
  that edit stays.
- If a check also fails under the same name on the tracked branch's tip
  (`main` by default), the normal pull request stays open and held. Nothing
  is suspended or marked for that failure; no alert is written to Linear.
  The run summary names the check and links to its run on the tracked tip.
  Git-to-Linear writes for other documents continue. The decision waits up
  to the deadline if the check is still running there; an already recorded
  red-main hold waits until those checks have actually run and passed on
  the tip. A hidden HTML note in the description records that hold.
  Fix CI on the tracked branch: once those checks pass there, a later run
  merges the new tip into the normal branch and checks the new head.
- After the merge, the next run finds nothing to write and opens no pull
  request.
- Until a person merges the pull request of an initial sync from Linear,
  `sync` refuses with `initial-pull-request-pending` and writes nothing.
  Closing that pull request or deleting its branch does not cancel the
  unmerged snapshot. To start over, close the pull request, delete the sync
  branch and run initial sync again to replace the snapshot.
- Closing an ordinary sync pull request opens a replacement from the same
  branch on the next run. Pending person edits and CI fixes are kept and new
  captures are merged into them, without force pushes.
- A pending edit on the sync branch that changes the same lines as a later
  Linear edit or tracked-branch edit is not dropped and does not hold the
  pull request. The next run merges the two into the sync branch with a
  merge commit, both versions between the usual conflict markers
  (the sync branch's edit is the git version against Linear, the Linear
  version against the tracked branch). The pull request carries the markers
  to the tracked branch and from there to Linear, like any other conflict,
  and the run summary names the documents. A CI fix alone is not such an
  edit: the other side's text wins without markers
  ([conflicts.md](conflicts.md#how-the-two-sides-are-merged)). Front matter changes from both
  sides are kept unless they change the same lines, where the git version's
  wins. A pending delete or rename that meets an edit follows the usual
  structural conflict rules (an edited document is kept), and the summary
  names it too. Resolve a conflict by editing the text on
  either side, or on the sync branch before the merge; a merge of your own
  on the sync branch is kept as it is. Only a conflicting file that is not a
  synchronized document, which cannot hold markers, still waits for you to
  merge the tracked branch into the sync branch.

### Required checks

`required-checks` lists, one per line, checks that every sync pull
request head must pass before the sync merges it. Anyone who may write
commit statuses in the repository can post one under any name, so each
line names the check together with the publisher it must come from.
The example sync workflow requires `pre-commit @ actions`, the check of
the `pre-commit` workflow that runs your security hooks in CI
([two layers of checks](quickstart.md#two-layers-of-checks)); keep it
when you add others:

```yaml
required-checks: |
  pre-commit @ actions
  test (ubuntu-latest, 24) @ actions
  security @ app:57789
  deploy-preview @ status:1234567
```

- `<name> @ actions`: a check run of that name from the GitHub Actions
  App, as every workflow job publishes, on GitHub.com or another GitHub
  server. The name is the job's name as GitHub shows it on the pull
  request, without the workflow's name, so two workflows with a job of the
  same name meet one line together: give jobs you require separately
  distinct names. Any workflow in the repository that may create check
  runs can post one under that name, so keep the repository's workflows
  trusted.
- `<name> @ app:<App id>`: a check run of the GitHub App with that id
  (`gh api apps/<app slug> --jq .id`). Use `actions` for GitHub Actions;
  the GitHub Actions App's id is refused here.
- `<name> @ status:<account id>`: a commit status of that context
  created by the account with that id (`gh api users/<login> --jq .id`),
  usually your CI service's bot or token owner. The `github-actions[bot]`
  account posts the statuses of every workflow's `GITHUB_TOKEN`, so its
  id is refused here too.

A check from anyone else under the same name does not count, also on a
new sync branch that has no earlier heads, and also when it is the
latest status of that context. A line without a publisher stops the run
with an input error, for the initial sync too. A check that never comes from its publisher keeps
the head waiting; past the check deadline the run reports
`checks-missing`.

## Release builds and pins

Maintainers dispatch **Build release** on `main`, supplying a new
pre-release tag such as `v0.1.0-rc.1` and a full source SHA already on `main`.
The workflow tests and bundles that source, verifies the CLI can install
offline, and atomically pushes the `releases` branch and a new annotated tag
pointing to its release commit. Each release follows the previous release
and records the exact source commit as its second parent (the first release
has only its source parent). Its summary prints the release SHA. No generated files are added to
`main`, no existing tag is replaced, and no GitHub Release is published.
A failed build leaves existing pins unchanged.

A release commit cannot name its own SHA, so the workflow templates in
[`examples/`](../examples) and the copy `init` writes move to a final
release after it is tagged: the workflow then commits them, pinned to the
new release, on the branch `release-pins-<version>` cut from `main`, and
pushes that branch. A pre-release never moves them, and neither does a
release older than the one they pin; the run's summary says why. `main`
changes only when the pull request from that branch passes its checks and
is merged, so a copy of the templates from `main` pins the release of the
last pins pull request that merged. Until the first final release, that is
the pre-release the templates were last moved to.

The workflow opens that pull request itself and turns on auto-merge
(squash) when the variable `RELEASE_PINS_APP_CLIENT_ID` and the secret
`RELEASE_PINS_APP_PRIVATE_KEY` of the `release-pins` environment hold the
client ID and a private key of a GitHub App: a pull request opened with the
workflow's own token would run its checks only after someone approves them.
Create that environment before the next final release, limit its
deployment branches to `main` and give it no required reviewers, so a
release asks for no second approval; only the job that moves the pins uses
it. Store both values only in that environment and remove any repository
variable or secret of the same name. Give the App the
repository permissions Contents and Pull requests, read and write, install
it on this repository only, and turn on
"Allow auto-merge" in the repository settings. The pull request merges once
its required checks pass and any review `main` requires is given. Without
the variable or the secret, or when the App cannot open the pull request,
the summary says so and links the branch: open the pull request from it by
hand. The release succeeds either way.

A final version such as `v1.0.0` is built the same way, but only after a
security gate passes. The gate refuses the build unless the source commit
has a `security-gate` commit status of `success` posted by the GitHub App
bot user whose id the workflow sets in `SECURITY_GATE_CREATOR_ID` (only the
newest status of that context counts: a later one from anyone else refuses
the release until the scan posts again), `main` has no open code
scanning alert of medium or higher severity (or of severity error), no open
Dependabot alert of medium or higher outside npm, and no open secret
scanning alert, the source commit's npm lock files have no known advisory
of moderate or higher severity (a dependency scan run just before the gate,
less the exceptions in
[`security/dependency-exceptions.json`](../security/dependency-exceptions.json)),
and CodeQL's latest analysis of each category on `main` succeeded and
includes the source commit. It names every reason it refuses. The workflow token cannot read
secret scanning alerts, so the gate reads them with `SECRET_SCANNING_READ_TOKEN`
in the `release` environment, a fine-grained token with read-only access to
secret scanning alerts. Limit that environment's deployment branches and tags
to the branch `main`, require the repository owner's review, turn off
"Prevent self-review", and set no wait timer. Store the token only as an
environment secret. Remove any repository secret of the same name. Only
the gate job uses this environment; without the token the gate refuses.
Pre-release builds do not run the gate. The source SHA of a final version
must be `main`'s head when the workflow is dispatched, because its build
provenance names the dispatched commit.

The `security-gate` status comes from a GitHub App installed on this
repository alone with one repository permission, **Commit statuses: read and
write**. Its private key, and any installation token made from it, can post
the status, so keep the key where only the scan that posts the status can
use it. `SECURITY_GATE_CREATOR_ID` holds the App's bot user id, not the App
id: read it with `gh api 'users/<app-slug>[bot]' --jq .id`. The gate also
requires that user to be a bot, so a person's account with the same number
never passes. A status posted before the setting changed does not count;
scan the source commit again.

Use the **release commit SHA**, which differs from the source SHA, in both
configuration files. Replace `<release-sha>` with the summary's 40-character
release SHA and `<version>` with its version, such as `v1.0.0`:

```yaml
# In a GitHub Actions workflow:
- uses: mdbisync/mdbisync@<release-sha> # <version>
```

```yaml
# In .pre-commit-config.yaml:
repos:
  - repo: https://github.com/mdbisync/mdbisync
    rev: <release-sha> # <version>
    hooks:
      - id: linear-format
```

The action runs its checked-in JavaScript bundles without installation.
The hooks use Node.js 24.2 or later and npm already installed on your machine
(`language_version: system`); no Node toolchain or registry dependencies are
downloaded when installing or running them. Use npm 11.16.0 or newer: npm
11.12.1 rejects pre-commit's local Git package installation. The release
package contains only bundled code and has no install scripts.

`linear-format` fixes Markdown into Linear's form and exits 1 when it changes
a file; a second run passes. `linear-format-check` reports changes without
writing them. Both refuse constructs Linear would lose, with a file, line and
rule, leaving the file unchanged. Every rule, what `fix` changes, and the CI
workflow that commits the fixes to pull requests ([examples/pre-commit.yml](../examples/pre-commit.yml))
are described in [linear-format.md](linear-format.md).

Enable Dependabot's
`github-actions` ecosystem in your repository to propose action SHA updates,
then copy the proposed release SHA into the hook's `rev` in the same change.
To update to a specific release, resolve its annotated tag and use the
first column as both pins:

```sh
git ls-remote https://github.com/mdbisync/mdbisync 'refs/tags/<version>^{}'
```

`pre-commit autoupdate` follows the default branch's source history and cannot
discover these release commits on `releases`. Keep the hook on an explicitly
resolved release SHA when updating it.

A release can also change the workflow templates in `examples/`. Your
workflows are copies of them, so a new pin does not bring those changes: when
you update, compare your workflows with the new release's templates and apply
their changes, keeping your own settings.

The action's bundles include third-party packages under their own licenses;
every release commit ships their license texts and notices in
`dist/THIRD_PARTY_NOTICES.txt`.

### Verify a release

Before a final version is tagged, the release workflow runs:
- the security gate above: the release scans of its source commit, CodeQL,
  Dependabot, the npm dependency scan and secret scanning;
- the full test suite;
- after the build, an offline install of the built CLI.

Pre-releases run the tests and the install check too.

After the tag is pushed, the workflow creates a draft GitHub Release. Once
a maintainer publishes it, the release carries:
- the security report (`security-report.md` and `security-summary.json`),
  which lists the scan results, every dismissed finding with its reason and
  the accepted risks;
- the SPDX SBOM of the bundled packages (`sbom.spdx.json`);
- the dependency scan at its build (`dependency-scan.json`). The "Dependency
  scan" workflow checks the latest release again every six hours and keeps
  the current result on the `security-status` branch, without changing the
  release.

Before the tag is pushed, the workflow signs two GitHub artifact
attestations for the release:
- a SLSA build provenance, which names the workflow, the repository and the
  source commit;
- the SBOM.

Each attestation lists every file of the release commit as a subject
(`action.yml`, `dist/`, `package.json` and the rest of its tree). A file
whose bytes do not change between releases is a subject of every release's
attestations. That is why the commands below verify `release.json`, which
names the version and its source commit, and also filter by that commit.

Pre-releases (any version with a hyphen, such as `v0.1.0-rc.1`) skip the
gate, the report, the SBOM and the attestations. So `verify` fails for them
by design.

To check a final release you need the GitHub CLI 2.68 or newer, signed in
(`gh auth login`; the attestation lookup needs a token even for this public
repository), `jq`, and `sha256sum` (`shasum -a 256` on macOS). The commands
use `v1.0.0` as the example version.

1. Check out the release without line-ending conversion, so the files keep
   the exact bytes that were signed, and read its source commit from the
   tag message (`Source: <sha>`):

   ```sh
   git clone -c core.autocrlf=false --branch v1.0.0 --depth 1 https://github.com/mdbisync/mdbisync mdbisync-v1.0.0
   cd mdbisync-v1.0.0
   git cat-file -p v1.0.0 | grep '^Source: '
   ```

2. Verify the build provenance, then check every file of the checkout
   against the paths and digests it signed. Put the source commit from the
   tag message in `--source-digest`:

   ```sh
   gh attestation verify release.json --repo mdbisync/mdbisync \
     --signer-workflow mdbisync/mdbisync/.github/workflows/release.yml \
     --source-ref refs/heads/main --source-digest <source-sha> \
     --format json > ../provenance.json &&
   jq -r '.[0].verificationResult.statement.subject[] | "\(.digest.sha256)  \(.name)"' \
     ../provenance.json > ../signed.sha256 &&
   sha256sum -c ../signed.sha256
   ```

   `release.json` names the version, so its digest is unique to this
   release. The last command prints `OK` for each signed file and fails on
   any file whose bytes differ from what was signed for that path.

3. Once the GitHub Release is published, check that its `sbom.spdx.json`
   is the SBOM that was signed for this release:

   ```sh
   gh attestation verify release.json --repo mdbisync/mdbisync \
     --signer-workflow mdbisync/mdbisync/.github/workflows/release.yml \
     --source-ref refs/heads/main --source-digest <source-sha> \
     --predicate-type https://spdx.dev/Document/v2.3 \
     --format json > ../sbom-attestation.json &&
   gh release download v1.0.0 --repo mdbisync/mdbisync --pattern sbom.spdx.json --dir .. &&
   jq -e --slurpfile sbom ../sbom.spdx.json \
     'any(.[]; .verificationResult.statement.predicate == $sbom[0])' ../sbom-attestation.json
   ```

   It prints `true` when the attached SBOM equals the signed one.

Each step stops with a non-zero exit when its check fails: the file was
changed, it was not built by this repository's release workflow on `main`,
or it was built from another commit.
