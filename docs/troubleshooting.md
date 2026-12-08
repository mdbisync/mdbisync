# Troubleshooting

What each message of mdbisync means and what to do about it: how a run
ends, the setup check, the sync pull request, the initial sync, files left
out, input errors, request errors, and how to recover with an initial sync.
Setup and the workflows are described in [usage.md](usage.md); the `lint`
and `fix` messages of the `linear-format` hook are in
[linear-format.md](linear-format.md).

In the messages below, `<command>` is the command or action operation
(`sync`, `initial-sync` or `check`), and other words in angle brackets stand
for names, paths, numbers or GitHub's and Linear's own words.

## Where messages appear

Every run of the action or the command line gives the same information in
four places:

- **The last line.** The command line prints it to standard error; the
  action ends its step with it, as a failure or, for a partial run, as a
  warning. It names a code in parentheses, for example
  `sync: partial, will continue (stopped)`.
- **The job summary.** What the run did, by path and count, with tables of
  the files it failed, skipped or left out. It never holds document content.
- **The `code` output of the action**, for a later workflow step: the same
  code, or empty when the run succeeded.
- **The run report**, when the `report-file` input is set: the same facts
  as JSON, with `exitStatus` `success`, `warning` or `failure`.

The command line's exit code:

| Exit code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | An error that stopped the run: the message starts with `error:`. Look it up on this page; see [Errors found during the run](#errors-found-during-the-run) and [Errors that point to a bug](#errors-that-point-to-a-bug). |
| 2 | The command or its inputs are wrong. Nothing ran. See [Input errors](#input-errors). |
| 3 | A setup error. Either the setup check failed and nothing was written, or GitHub keeps refusing the merge (`merge-blocked`), or expected checks never started on the sync pull request's head (`checks-missing`): then the run kept Linear's changes in its state and on the sync branch, but wrote no tracked-branch changes to Linear. Or the sync's head, on either lane, would change files that are not synchronized documents or their assets (`head-unverified`); a person reviews it. Or the suspended branch's head is not one the sync recorded its merge bases for (`suspended-bases-unknown`), or a suspended document's record is not one the sync signed (`suspended-episode-unverified`). Or GitHub merged a sync pull request where the sync had not checked it (`merge-misplaced`); the rest of the run went on as usual. Or the checks a sync pull request's head must pass do not fit in its description (`description-too-long`). Or GitHub refused the push to the sync branch (`push-rejected`) or a request for the sync pull request (`github-failed` with an HTTP 4xx status other than 408, 429 and a rate-limit 403). |
| 4 | The sync has no state: run an initial sync, or merge the pull request of the one that ran. Nothing was written. |
| 5 | The run did not finish. A sync is partial and the next run goes on; an initial sync goes on when you run it again with the same inputs. Except `container-cap`: running again fails the same way until a person makes room (see [`container-cap`](#container-cap)); and `suspended-asset-discovery`, which needs the repair in [Suspension and release](sync-cycle.md#suspension-and-release). |
| 10 to 15 | `<command>: not implemented`: this build does not have the command. |

The action has no exit code: its step fails, or warns for a partial sync,
with the same last line. An error that stopped the run ends the action's
step with the bare message, without `error:`.

## Last lines

| Last line | Meaning and what to do |
| --- | --- |
| `<command>: stopped before any write (<code>): <detail>` | The setup check, or the sync's state, stopped the run before it wrote anything. The code is one of the [setup check codes](#setup-check) or [sync state codes](#sync-state). When the quickstart has a section that fixes it, the line ends with `. How to fix it: <link>`. |
| `warning: <command>: partial, will continue (<code>)` | A sync run did part of its work and recorded what it finished. The next sync run goes on from there; nothing to do unless it repeats. See [Partial sync runs](#partial-sync-runs). |
| `<command>: stopped by Linear before any write; run it again once the limit has reset` | Linear's rate limit stopped an initial sync or a check before it wrote anything. Wait for the reset time in the job summary and run it again. |
| `<command>: stopped by Linear while creating projects. Run it again once the limit has reset` | Wait for the reset time in the job summary, then run again. The run reuses projects already created. |
| `<command>: stopped before any write (container-cap); reduce additions or check document-cap` | See [`container-cap`](#container-cap). |
| `<command>: not finished (<code>); run it again with the same inputs` | An initial sync stopped part way. Run it again with the same direction and `confirm`; it skips what it already did. See [Initial sync](#initial-sync). |
| `<command>: not finished (sync-branch-changed); merge or close the pull request of the sync branch and delete the branch, then run it again` | See [`sync-branch-changed`](#initial-sync). |
| `<command>: setup error (merge-blocked): GitHub refuses again to merge the sync pull request (<reason>)` | See [`merge-blocked`](#the-sync-pull-request). |
| `<command>: setup error (merge-misplaced): GitHub merged a sync pull request into <branch> at <commit>, not onto the tracked branch commit the sync checked; a person checks that branch` | See [`merge-misplaced`](#the-sync-pull-request). |
| `<command>: setup error (push-rejected): GitHub refused the push to the sync branch (<reason>); let the sync's GitHub App push to it` | See [`push-rejected`](#the-sync-pull-request). |
| `<command>: setup error (github-failed): GitHub refused a request for the sync pull request (HTTP <status>); the job summary names it` | See [`github-failed`](#the-sync-pull-request). |
| `<command>: setup error (checks-missing): the sync pull request waited past the check deadline for checks that never started (<checks>)` | See [`checks-missing`](#the-sync-pull-request). |
| `<command>: setup error (description-too-long): the checks a sync pull request's head must pass do not fit in its description; GitHub takes 65,536 characters. Use fewer or shorter check names` | See [`description-too-long`](#the-sync-pull-request). |
| `<command>: waits for a person (head-unverified): the sync pull request also changes files that are not synchronized documents or their assets (<files>); a person reviews and merges it` | See [`head-unverified`](#the-sync-pull-request). |
| `<command>: waits for a person (suspended-bases-unknown): the suspended branch's head is not one the sync recorded its merge bases for; delete the suspended branch and the next run builds it again` | See [`suspended-bases-unknown`](#the-sync-pull-request). |
| `<command>: waits for a person (suspended-episode-unverified): the sync did not sign the suspended state of <documents>; delete the suspended branch and the next run builds it again` | See [`suspended-episode-unverified`](#the-sync-pull-request). |
| `<command>: stopped short (initial-pull-request-pending): an initial sync from Linear waits for a person to merge it` | See [`initial-pull-request-pending`](#sync-state). |
| `<command>: the batch stays suspended (suspended-asset-discovery). <reason>` | See [`suspended-asset-discovery`](#the-sync-pull-request). |
| `<command>: not implemented` | This build does not have the command. Use a release that has it. |
| `Run this workflow on <branch>, not on <ref>.` | The sync or initial sync workflow ran on a branch other than the tracked branch (main), for example a dispatch on a feature branch, and stopped before any step got a token or a secret. Run it on the tracked branch. If the sync tracks a branch other than main, name it in the workflow's first step (`BRANCH`). |
| `Set the MDBISYNC_APP_CLIENT_ID GitHub Actions variable.` or `Set the MDBISYNC_LINEAR_CLIENT_ID GitHub Actions variable.` | The workflow's **Check sync variables** step found the named variable empty and stopped before any step got a token. A variable of the `mdbisync` environment counts only when the job declares `environment: mdbisync` ([moving an existing installation](configuration.md#moving-an-existing-installation-to-the-environment)). Set it to the client ID of the corresponding app ([GitHub App](quickstart.md#github-app), [Linear OAuth app](quickstart.md#linear-oauth-app)). |
| `error: <message>` (the action: `<message>` alone) | An error stopped the run. Look the message up on this page. |

## Setup check

Every run checks its setup before it writes anything; `check` runs only
that. The job summary has one row per check, with the state `passed`,
`FAILED`, `warning` or `not checked` (an earlier failure made it impossible
to check); the run report gives them as `passed`, `failed`, `warning` and
`not-checked`. A failed row, the summary's first line and the run's last line
link the [quickstart](quickstart.md) section that fixes the failure, for
example [GitHub App](quickstart.md#github-app) for a missing permission:

| Check | What it checks |
| --- | --- |
| `linear-credentials` | The Linear app's token works and has the read and write scopes. |
| `github-access` | The GitHub token can read the repository and has the permissions the sync needs. |
| `github-app` | GitHub has the bot account of the App named by `app-slug`; the sync's commits name it as their author. |
| `merge-commits` | The repository allows merge commits. |
| `sync-branch-rules` | A warning when no ruleset restricts creating or deleting a sync branch, or when GitHub did not give the rules. The run goes on. It names updates on their own. |
| `linear-format-hook` | `.pre-commit-config.yaml` has the `linear-format` hook. |
| `annotations` | Every `linear-team` and `linear-project` in a `README.md` front matter is valid. |
| `annotation-targets` | Every annotated team and project exists in Linear, once. |
| `left-out-files` | A warning that lists files left out by a title collision; the run goes on. |
| `security-hooks` | A warning when no pre-commit hook is marked `alias: security`; the run goes on. |

A failed check stops the run with one of these codes (exit code 3). The
last line and the summary row give its detail, shown here:

| Code | Detail | Meaning | What to do |
| --- | --- | --- | --- |
| `linear-credential-failed` | `the Linear token lacks the scope <scopes>`, `Linear refused the OAuth app client credentials`, `Linear refused the token while reading teams`, or Linear's refusal of the token request | Linear refused the app's client ID or secret, or the token lacks a scope. | Check the `MDBISYNC_LINEAR_CLIENT_ID` variable and the `MDBISYNC_LINEAR_CLIENT_SECRET` secret, and that the Linear app has client credentials with read and write. |
| `github-credential-failed` | `the GitHub token was refused (HTTP 401)`, `the GitHub token cannot see the repository (HTTP <status>)` | The GitHub token cannot read the repository. | Check the GitHub App's installation on this repository and the `MDBISYNC_APP_CLIENT_ID` variable and `MDBISYNC_APP_PRIVATE_KEY` secret. |
| `missing-permission` | `the GitHub token lacks <permissions>`, perhaps with `(<permissions> not checked without it)` | The GitHub token lacks the permissions named. | Give the GitHub App contents, pull requests and workflows write, and checks and commit statuses read, then accept the new permissions on the installation. |
| `github-app-not-found` | `GitHub has no App account <slug>[bot]; give app-slug the App token step's output app-slug` | GitHub has no App with the slug the action was given. | Give the action's input `app-slug` the output `app-slug` of the step that mints the App token, as the example workflows do. |
| `merge-commits-required` | `merge commits are not allowed in the repository settings`, `GitHub did not show whether merge commits are allowed` | The repository does not allow merge commits, or GitHub did not say. | Turn on **Allow merge commits** in the repository settings. |
| `linear-format-hook-required` | `.pre-commit-config.yaml has no linear-format hook`, `.pre-commit-config.yaml is not valid YAML`, `.pre-commit-config.yaml has no "repos" list`, `.pre-commit-config.yaml is larger than <bytes> bytes` | The hook configuration is missing or broken. | Add the hook, pinned to a release (see [usage.md](usage.md#release-builds-and-pins)). A file larger than 1 MiB (1048576 bytes) is refused. |
| `invalid-annotation` | The problems, joined by `;` | A `README.md` front matter names a team or project in a way the run cannot use. | Fix the front matter; see [Annotation problems](#annotation-problems). |
| `no-annotations` | `no folder has linear-team or linear-project in its README.md front matter` | Nothing is mapped. | Annotate at least one folder (see [usage.md](usage.md#folder-mapping)). |
| `linear-teams-not-visible` | `the Linear app saw no team in two lookups, so none of the annotated teams (<teams>) can be found: check the app's team access in Linear` | The Linear app saw no team at all, twice. | In Linear, give the app access to the annotated teams. |
| `linear-document-schema-unsupported` | `Linear no longer accepts <field>, which this sync needs for documents. Check for a newer version of mdbisync.` or `Linear rejected the setup query during schema validation. Check for a newer version of mdbisync.` | Linear rejected the setup query because of an API schema change. | [Update the release pin](quickstart.md#linear-document-compatibility). |
| `annotation-target-not-found` | `not found in Linear: <names>` | An annotated team or project does not exist in Linear, or the app cannot see it. | Fix the name or key in the front matter, or give the app access to the team. |
| `annotation-target-ambiguous` | `more than one match in Linear: <names>` | More than one team or project in Linear matches an annotated name. | Name the team by its key, or rename one of the projects. |
| `annotation-target-shared` | `more than one folder maps to <names>` | More than one folder maps to the same team or project. | Map each team or project from one folder only. |

The setup check can also end with:

- `GitHub rate-limited the setup check while reading the repository (HTTP 403); run again later`
  or `GitHub rate-limited the setup check while checking <permission> (HTTP 403); run again later`
  or `GitHub rate-limited the setup check while reading the App's account (HTTP 403); run again later`
  or `GitHub rate-limited the setup check while reading the rules of <branch> (HTTP <status>); run again later`:
  wait and run again.
- `GitHub answered HTTP <status> while checking <permission>`,
  `GitHub answered HTTP <status> while reading the repository` or
  `GitHub answered HTTP <status> while reading the App's account`: GitHub failed
  a request; run again, and if it repeats, check GitHub's status.
- `more than 250 Linear projects share the annotated names`: name fewer
  projects with the same name, or rename them in Linear.

The warnings say:

- `<n> files left out, not synced: <path> (<rule>), …`: files with a title
  collision stay in git only. Rename one of each pair.
- `<branches>: creations <state>; deletions <state>; updates <state>; no
  ruleset keeps those who can push from creating or deleting a sync
  branch`, where each state is `restricted` or `not restricted on
  <branches>`: no active ruleset restricts creating or deleting a sync
  branch, so anyone who can push to it can add a document edit to the sync
  pull request. Add the ruleset in
  [Who may push to the sync branches](quickstart.md#who-may-push-to-the-sync-branches).
  The check reads rulesets only: classic branch protection rules do not
  count. When creations and deletions are restricted, the row passes and
  still says whether updates are.
- `GitHub rulesets are unavailable for this repository on its current plan. To restrict sync branch creation and deletion, use a plan that supports rulesets for this repository and configure an active ruleset.`
  See [Who may push to the sync branches](quickstart.md#who-may-push-to-the-sync-branches).
- `GitHub answered HTTP <status> while reading the rules of <branch>; the
  sync branches may not be kept to the App`: GitHub did not give the rules.
  The next run reads them again. If it repeats, check the repository's
  active rulesets in Settings → Rules → Rulesets.
- `no pre-commit hook marked "alias: security": content is pushed unchecked`:
  nothing checks what comes from Linear before it is pushed. Add hooks marked
  `alias: security` if you want that (`mdbisync init --security-hooks` adds
  two examples).
- `security hook {hooks} runs Gitleaks without {flag}, so an inline gitleaks:allow comment in a document from Linear exempts its line; add {flag} (init updates the hook it generated) and keep exceptions in .gitleaks.toml or .gitleaksignore`:
  a document from Linear can carry that comment, so a credential on its line
  would pass the hook. Add `--ignore-gitleaks-allow` to the hook's command
  (for the example `init` generated, before the final ` .` of its `entry`)
  and record exceptions in `.gitleaks.toml` or `.gitleaksignore`.

## Sync state

The sync needs the state an initial sync records. Without it the sync
writes nothing and ends with exit code 4:

| Code | Message | What to do |
| --- | --- | --- |
| `initial-sync-required` | `refs/mdbisync/linear does not exist: run initial sync first. The sync wrote nothing.` | No initial sync has run, or its state is lost. Run an initial sync (see [Recovery with initial sync](#recovery-with-initial-sync)). |
| `initial-sync-required` | `refs/mdbisync/linear is at a commit the sync did not sign: someone else pushed it, or the sync wrote it before it signed its records or under another linear-client-secret. Its files could reach the sync pull request unchecked. Run initial sync again to record the state anew. The sync wrote nothing.` | The sync signs each commit it records in `refs/mdbisync/linear` with a key derived from `linear-client-secret`. It builds only on a commit it signed, or on one whose files are exactly those of a commit on the tracked branch's own history (not a commit merged in from another branch). After an upgrade from a release that did not sign, or after a new `linear-client-secret`, a state that still holds Linear changes the tracked branch has no commit for is refused too. If nobody pushed to the ref, recover with an initial sync (see [Recovery with initial sync](#recovery-with-initial-sync)); otherwise find out who did first. |
| `initial-sync-required` | `An initial sync stopped before it finished: run it again with the same inputs first. The sync wrote nothing.` | Run the initial sync again with the same direction and `confirm: true`. |
| `state-from-1-0` | `refs/mdbisync/ids was written by mdbisync 1.0, which kept every document at the top level of its team or project with its folders in its title. This version keeps folders as pages and a / in a title as a character, and does not convert what 1.0 wrote. Start over: run the last sync on 1.0.4, empty the synchronized Linear teams and projects, then run an initial sync from git to Linear with this version. The sync wrote nothing.` | Start over from git: 1. with the workflows still pinned to 1.0.4, run the sync once more and merge its pull request, so git holds every change made in Linear; 2. disable the sync workflow; 3. in Linear, move every document of the synchronized teams and projects to the trash, or to a team or project no folder maps to; 4. pin the workflows to this version and run the [initial sync from git to Linear](initial-sync-git-to-linear.md) (dry run, then confirmed); 5. enable the sync workflow. The documents are new: comments and history stay with the old ones. |
| `initial-pull-request-pending` | `The pull request of the initial sync from Linear is not merged into <tracked branch> yet: a person reviews and merges it with a merge commit (it can remove files), then the sync runs. Closing the pull request or deleting its branch does not cancel this unmerged snapshot. To start over instead, close that pull request, delete the branch <sync branch> and run initial sync again to replace the snapshot. The sync wrote nothing.` | Review and merge that pull request with a merge commit. Closing it or deleting its branch alone leaves the snapshot pending. To start over, close it, delete the sync branch and run the initial sync again to replace the snapshot. |

## Partial sync runs

A partial sync run kept what it could record; the next run goes on from
there, so the job ends with a warning, not a failure. The summary says
which documents were written and which were not. The sync pull request
step's `state-moved`, and its `github-failed` when the request may pass
next time, end a run the same way (see
[The sync pull request](#the-sync-pull-request)). So do `state-moved` and
`github-failed` of the
[format problems pull request](sync-cycle.md#the-format-problems-pull-request):
its branch moved, or GitHub refused or failed a request or the push of its
branch. A refusal that repeats is usually a ruleset that keeps the sync's
App from creating or pushing that branch.

| Code | Meaning | What to do |
| --- | --- | --- |
| `stopped` | Linear's rate limit stopped the run, or a remaining-budget header ran low. The summary gives `Stopped: rate limited`, `Stopped: rate limited, retry after <n> s` or `Stopped: <header> is <n>, below <threshold>`, and Linear's rate-limit headers with their reset times. | Nothing; the next run goes on after the reset. If every run stops, run less often or sync fewer documents. |
| `linear-failed` | A request to Linear failed while the run read Linear's changes: `Capture partial, will continue: Linear failed <operation> (<error>).` | Nothing, unless it repeats; then see [Linear and GitHub request errors](#linear-and-github-request-errors). |
| `write-failed` | Linear failed or rejected some writes. The summary's **Failed** table names each path, the operation and the error. | Nothing for a passing failure. For one that repeats, look up the error below. |
| `state-moved` | A state ref moved while this run worked: another run, or a person, changed it. The run recorded nothing that the move could contradict. When GitHub refused the record although no other run had moved the state refs (it can answer for a moment with refs from before the run's own last push), the run tried once more a few seconds later; the summary then says GitHub refused its push of the sync state twice. | Nothing; the next run writes again what is still missing. Do not push to the `refs/mdbisync/` refs by hand. |
| `removal-held` | Linear did not return some documents while their place listed none, which is also how a blank answer looks: `Removal held for <n> files`. The files stay. | Nothing; the next run removes them if Linear still does not have them. |

## `container-cap`

A Linear project or team holds at most a set number of documents, 1,000 by
default. Live, trashed and archived documents all count, and moving a
document to trash frees no space. The summary's **Container document
capacity** table warns from 90% (status `warning`) and stops the run before
any write when the planned additions would pass the cap (status
`over-cap`): `Nothing was written. Reduce planned additions or increase
document-cap after checking the container limit.`

What to do: add fewer files to that folder, or, when your Linear plan allows
more, set the `document-cap` input (`MDBISYNC_DOCUMENT_CAP` on the command
line) to the limit you have.

## The sync pull request

A failed check, or one GitHub still reports as pending past `check-deadline-minutes`
(default 60, range 10–1440), moves the whole batch to **Suspended changes
from Linear** on `mdbisync/suspended` (default branch names; see
[custom branch names](usage.md#the-sync-pull-request)). The normal pull request closes;
other documents continue through **Changes from Linear** on
`mdbisync/linear`. The run succeeds. While the suspended head's checks
are pending before the deadline, the normal lane waits to merge.

Suspended documents show a red exclamation mark (`Alert`) and one comment
naming the failed check and linking to its run when available, with the check's
annotations for that file, or “did not finish in time”. Later failures edit that comment.
A blocked security-hook mark takes precedence over suspension, which
takes precedence over conflict. Suspended documents are frozen both ways:
Linear edits go only to the suspended lane; git edits wait for release.
Fix the document in Linear or fix CI on the tracked branch. Either change
updates that lane; when its head contains the current tracked tip and
passes, it merges, comments resolve, and suspended marks clear. Both
sides' edits then meet in the normal three-way merge.

The sync never reruns a check. Configure retries for flaky checks in your
repository's CI, or rerun them yourself; the latest result on the head
counts. The App needs no Actions permission. The deadline is separate
from `merge-grace-seconds` and starts again for a new head; its push time
is kept in a hidden HTML note in the pull request description. A check
that never registers is invisible to the deadline: GitHub can refuse the
merge for a missing required check instead (`merge-refused`, then
`merge-blocked`), and nothing is suspended or marked in Linear. Check
workflow filters and required-check names.

If the same check fails on the tracked branch's tip (`main` by default),
the normal pull request stays open and held instead: nothing is suspended,
no documents are marked for it, and no alert is written to Linear. The run
summary names the check and links to its run on that tip. Git-to-Linear
writes continue for other documents. Fix CI on the tracked branch. The
initial decision waits up to the deadline if the check still runs there;
a recorded red-main hold waits until the held checks have actually run
and passed there, then merges a new tip into the normal branch. If the
head already contains that tip and still fails, it is suspended without
restarting CI. Keep the hidden HTML notes in the description: they record
the head's deadline and the red-main hold. See
[suspension and release](sync-cycle.md#suspension-and-release) for the exact
comment text and mark limits.

Linear's changes reach the tracked branch through the sync pull request
(see [usage.md](usage.md#the-sync-pull-request)).

For **Suspended files waiting for a manual merge**, fix the listed
files on the suspended branch (`mdbisync/suspended` by
default), not the normal branch. For a conflict with the tracked branch,
setting those files to the tracked branch's current versions removes the
conflict. To keep a combined version, commit it on the tracked branch
first, then use that version on the suspended branch. For binary assets
changed in Linear as well, reconcile the source in Linear too. Keep the
sync's recorded-base commit history and use ordinary commits; the next
run retries the merge. Do not merge the entire Linear state ref into the
suspended branch: it carries other documents that belong in the normal
lane.

Its step reports the codes below. `merge-refused`, `merge-blocked`,
`merge-misplaced` and `checks-missing` apply to either lane; the summary
identifies a suspended merge refusal.

How each code ends the run, when nothing else in it does:

- `conflict` and `merge-refused` leave it successful: the sync goes on with
  them on its own.
- `state-moved`, and `github-failed` when GitHub gave no answer, HTTP
  5xx, 408 or 429, or a 403 for its rate limit, end it with a warning,
  `sync: partial, will continue (<code>)`: the next run repeats the step
  with nothing for a person to do.
- The other codes fail it: a person must act.

| Code | Meaning | What to do |
| --- | --- | --- |
| `merge-refused` | GitHub did not merge the sync pull request this time: `GitHub did not merge the sync pull request <link> (<reason>); a later run tries again.` When GitHub refused because of merge conflicts (`Pull Request has merge conflicts`), the next run first merges the tracked branch into the sync branch, unless the head already holds the tracked branch's latest commit. When GitHub answers `Merge already in progress` (HTTP 405), usually after it answered an earlier merge with a server error, the run reads the pull request again for up to a minute and counts a merge that lands meanwhile; otherwise a later run looks again. That answer never becomes `merge-blocked`. | Nothing; a later run tries again. |
| `merge-blocked` | GitHub refused to merge again, on the same head and for the same reason (exit code 3). A refusal for merge conflicts repeats only on a head that already holds the tracked branch's latest commit. | When GitHub names a required check that is expected, make that check run on the sync pull request: check workflow filters and the required check's name. Otherwise let the sync's GitHub App merge into the tracked branch, for example by adjusting the branch's rules. A later run merges. |
| `merge-misplaced` | GitHub merged the sync pull request (or the suspended one) somewhere other than on the tracked branch commit the sync had checked (exit code 3): its base branch, or the tracked branch, changed in the moment between the sync's last read and the merge. The run names the branch that took the merge and the merge commit; a suspended batch stays suspended. | Check what reached that branch and revert it if it should not be there. Keep the App's bypass to the ruleset of the tracked branch, in the **For pull requests only** mode ([keep the App's bypass to `main`](quickstart.md#keep-the-apps-bypass-to-main)). The next run checks the sync's changes again. |
| `suspended-asset-discovery` | The sync could not safely collect all linked assets for a suspended batch (exit code 5). The batch stays suspended and the run names the reason. | See [Suspension and release](sync-cycle.md#suspension-and-release) for recovery steps. |
| `suspended-bases-unknown` | The suspended branch's head is not one the sync recorded its merge bases for (exit code 3): someone reset or replaced the branch, the state was written by a version before the sync signed its pushes, or `linear-client-secret` changed. The suspended documents stay suspended, and a failed normal batch stays in its pull request. | Delete the suspended branch (`mdbisync/suspended` by default). The next run builds it again from the tracked branch and Linear, with Linear's current text of the suspended documents. Changes someone made on the old branch are not carried over: add them again from its history. |
| `suspended-episode-unverified` | The record of a suspended document is not one the sync signed for the suspended branch's head (exit code 3): a version before 1.1.0 wrote it, someone edited the sync's state, or `linear-client-secret` changed. The run names those documents. Every suspended document, and every path the record lists, stays suspended, so the tracked branch does not overwrite its Linear text; nothing else of the record is used, and a failed normal batch stays in its pull request. | Delete the suspended branch (`mdbisync/suspended` by default). The next run builds it again from the tracked branch and Linear, with Linear's current text of the suspended documents, and signs their records. Changes someone made on the old branch are not carried over: add them again from its history. |
| `checks-missing` | Past the check deadline, the head still lacks a check the sync expects, or has no checks at all (exit code 3). The sync expects the checks registered on the pull request's earlier heads, each from the App or account that published it there, and the checks in `required-checks`, each from its configured publisher. Nothing is suspended or marked in Linear. A head someone else pushed, on which nothing was pending and an expected check had not registered five minutes after the sync first saw it, first gets a commit of the sync's own with the same files, whose push starts the repository's CI and a new deadline; that commit still expects every check the head below it waited for. For such a head, this code means those checks did not start on that commit either. | Make the missing checks run on the pull request's head, published as before or as `required-checks` configures them: a commit status under the name of an expected check run, or a check from another App or account, does not count. A commit a workflow pushed with its own token starts no other workflow: for the pre-commit example, list your CI workflows in `MDBISYNC_CI_WORKFLOWS` ([In CI](linear-format.md#in-ci)). The sync workflow requires the `pre-commit` check: keep `pre-commit.yml`, enabled and with its `pre-commit` job. Remove a check that no longer exists from `required-checks`. A check that ran on an earlier head and no longer runs (a renamed job, a workflow that runs only when a pull request opens) stays expected for at most one more push of the sync to the branch, with a Linear change or the tracked branch merged in. For a repository without CI, set `merge-without-checks: true`. A later run merges. |
| `description-too-long` | The description of the sync pull request, or of the suspended one, cannot hold the checks its head must pass (exit code 3). The sync keeps each expected check's name and publisher in a hidden note there and never cuts it, as the merge depends on it; with the file lists cut to their counts, the note alone still exceeds GitHub's 65,536 characters. This takes hundreds of checks with long names, such as a large matrix. | Use fewer or shorter check names: a matrix job's name holds each of its values unless the job sets its own `name`. The names that ran on earlier heads stay expected until the sync pushes on a head where only the new names ran; each push of the sync takes a Linear change or the tracked branch merged in. |
| `conflict` | Linear's latest changes and the tracked branch, or the sync pull request's branch, change the same lines. For documents the sync merges with conflict markers: this run into Linear's state, a later run into the sync branch. | Resolve the markers on either side ([conflicts.md](conflicts.md#resolving-a-conflict)). A conflicting file that is not a document waits: merge both the tracked branch and the `linear` state ref (`refs/mdbisync/linear` by default) into the sync branch and resolve it there; the sync keeps those commits. |
| `initial-pull-request-pending` | The sync branch holds an initial sync from Linear that no one has merged yet (exit code 4). | Review and merge it with a merge commit. |
| `state-moved` | The sync branch moved while the run worked, or right before its merge the sync pull request no longer targeted the tracked branch, or the tracked branch had moved since the sync checked the merge. | Nothing; the next run updates the pull request. |
| `github-failed` | A GitHub request for the sync pull request failed or got no answer. With no answer, HTTP 5xx, 408 or 429, or a 403 that GitHub gives for its rate limit, the run warns and the next run tries again. With any other status GitHub refused the request itself, and the run fails (exit code 3): the next run sends the same request. | For a warning, nothing unless it repeats; then check GitHub's status. For a failure, the job summary gives the status; check the repository's rules and the App's access. |
| `push-rejected` | GitHub refused the push to the sync branch for a reason other than another run's move, such as a ruleset or a push rule (exit code 3). Linear's changes stay in the sync's state; none reach the sync pull request. | Let the sync's GitHub App push to the sync branch, for example on the bypass list of the rule that refuses it ([who may push to the sync branches](quickstart.md#who-may-push-to-the-sync-branches)). A later run pushes. |
| `head-unverified` | The sync pull request, or the suspended one, would also change files that are not synchronized documents or their assets: anything outside an annotated folder, inside a `.github` folder, of another type, or not a regular file, or a `README.md` change that adds, edits or removes a folder's Linear team or project (exit code 3). Someone added those changes to its branch; the sync does not merge them by itself. The description and the run summary list the files. | Review the changes. Merge the pull request yourself with a merge commit, or remove those changes from its branch with an ordinary commit (no force push); a later run merges what remains. To keep others from pushing to the sync branches, see [quickstart.md](quickstart.md#who-may-push-to-the-sync-branches). |

## Initial sync

An initial sync that stops part way records no state; the summary says what
it did. Run it again with the same direction and `confirm`: it skips what it
already wrote, and finds a document created just before a crash by its title
instead of creating it twice.

| Code | Meaning | What to do |
| --- | --- | --- |
| `stopped` | Linear's rate limit stopped it. | Run it again after the reset time in the summary. |
| `write-failed` | Linear failed or rejected a write; the **Failed** table names it. | Run it again; if the same document fails, look up its error. |
| `state-moved` | A state ref moved while it worked: another run is working on this repository. Or, when the summary says GitHub refused its push of the sync state twice though no other run had moved the state refs, GitHub answered with refs from before the run's own last push, and the run's one further try met the same. | Wait for the other run, then run the initial sync again. Keep the sync workflow out of the repository, or disabled, during an initial sync. When no other run moved the refs, run it again with the same inputs: it goes on from its recorded progress. |
| `container-cap` | See [`container-cap`](#container-cap). | |
| `pull-request-failed` | From Linear: the state is recorded, but the pull request could not be opened. | Run it again with the same inputs to open it. |
| `sync-branch-changed` | From Linear: the sync branch holds commits this initial sync did not make, so it recorded nothing. | Merge or close the sync branch's pull request and delete the branch, then run it again. |

## Skipped documents

The sync summary's **Skipped** table lists documents the run did not write
this time:

| Code | Meaning |
| --- | --- |
| `edited-in-linear` | Changed in Linear since it was read; the next run takes that change in and writes again. |
| `capture-blocked` | Capture reported a finding; its document stays live in Linear. |
| `missing-in-linear` | Not found in Linear, or in its trash; the next run takes that in. |
| `conflict` | Changed on both sides in a way git cannot merge; it is written when the conflict is resolved. |
| `pull-repair-pending` | Waiting for the pull request carrying its image or link repair to merge. |
| `suspended` | Waits for its suspended changes to reach the main branch. |
| `renamed-to-unwritable` | Its file was renamed to one that is in conflict or left out; the document stays as it is until that is fixed. |
| `parent-waiting` | Its folder's page in Linear is not in place yet; a later run writes it once the page is. |
| `pages-remain` | Pages are still under it in Linear, so it stays live. A later sync can trash it once the pages are gone. |

A removed folder's page also stays live while it has child pages. The sync
summary reports the folder path with a trailing `/` and `pages-remain`.

A skipped folder (`<folder>` or `<folder>/`) marked `edited-in-linear` is one
whose page was renamed, put under another page, or moved to another project
or team since the run read it. The run does not move, rename or trash that
page, and the folder's files wait until the next capture takes the change in.

When a file renamed to a folder's `README.md` brings its own document, that
document becomes the folder's page and the folder's files go under it. The
page the folder had until then goes to the trash, unless someone changed it
in Linear: then it stays and is reported as `<folder>/`, `edited-in-linear`
for a rename or text typed into it, and `pages-remain` while pages are still
under it. The next capture takes typed text into git as the `README.md` of a
folder of its own (`<folder>~<hash>/`). Rename or remove that page in Linear
if you do not need it.

None needs action unless the same document stays skipped.

A document that exceeds a Markdown merge limit is also reported as `conflict`.
If the document has no conflict markers, check both versions for very long
runs of `<`, `=` or `>` and resolve the differences manually. The sync keeps
both versions until the conflict is resolved.

## Decided by the conflict rules

When a file and its document change on both sides in ways that cannot both
apply, a rule decides, and the summary's **Decided by the conflict rules**
table says which. Its explanation appears as inline code to keep file names
in the explanation from becoming links.

| Code | What happened |
| --- | --- |
| `edit-wins-delete` | One side deleted, the other changed: the change wins. A document deleted in git but changed in Linear is kept, and its file comes back through the sync pull request. A document deleted in Linear but changed in git is restored with the git text; if Linear no longer has it at all, a new one is created and its old comments are lost. |
| `rename-and-edit` | Renamed on one side and edited on the other: both apply. |
| `git-path-wins` | Renamed differently on both sides: the git path wins, and the document gets the comment "The title was set back because the file was renamed in git at the same time. Rename it again to change it." |

Text changed on both sides in the same lines gets conflict markers, which
either side resolves by editing the text; [conflicts.md](conflicts.md)
shows how.

## Files left out

A file left out stays in git only, and its document stays as it is, until
the reason is fixed. The summaries list each with its rules. A file left
out for its Markdown (a lint rule below the table) is also in the
[format problems pull request](sync-cycle.md#the-format-problems-pull-request),
which holds what `mdbisync fix` writes for it and lists what is left to fix
by hand.

A folder's `README.md` that is left out does not keep the sync from
completing: the folder's page keeps its generated heading. Text written on
that page in Linear meanwhile never replaces the README: the sync pull
request brings it in as a [conflict](conflicts.md) on `README.md`, with
both texts. While git's README holds the conflict markers, the page shows
the [conflict mark](conflicts.md#in-linear) though its own text has none,
and its comment says to resolve the conflict in git's `README.md`. The mark
clears once git's README has no markers or is removed. Once the README can
be written, the page takes git's text again.

A file a resumed initial sync leaves out may already have a document: the
run it continued created one at the top level of the team or project, to
wait for its folder's page. When neither the file nor the document changed
since, the run keeps that document as the file's (under its folder's page),
or, when the file's title collides there (`duplicate-title`), moves it to
Linear's trash and names it in the job summary: a fresh run would have
given that file no document, and the trash keeps it restorable. The dry run
names each such document as one to move to the trash. The run reads the
document again right before the trash and keeps it when a person created it,
renamed or moved it, or put a comment or a page under it. When either side changed, the first sync takes the
document in at a path of its own beside the file, so neither text is lost.

A folder's `README.md` the stopped run wrote and a resumed run leaves out
keeps its document as the folder's page. A person who renamed or moved that
document since made it their own: it stays as it is, the folder gets a page
of its own, and the first sync takes the document in.

| Rule | Meaning | What to do |
| --- | --- | --- |
| `duplicate-title` | Two or more files map to one document title (their names differ only in letter case or Unicode normalization). | Rename all but one of them. |
| `title-too-long` | The title made from the file's path is longer than Linear accepts. | Use a shorter file name or folder path. |
| `content-too-long` | The body exceeds Linear's 250,000-character limit. This can happen after formatting, or when sync writes the file's links to other documents as Linear URLs, which are longer than the relative paths; `lint` does not see that growth. | Shorten or split the file, leaving room for its links' URLs, then sync again. See [the format rule](linear-format.md#content-too-long). |
| `markdown-complexity` | The Markdown tree exceeds 128 levels or 500,000 nodes, padding a table's short rows to its header width would add over 250,000 characters or take it past that node limit, writing each reference link's destination in full would take the text over 250,000 characters, a paragraph's inline syntax, or its many lines continued without their quote or list prefix, would take too long to parse, a long chain of tables each ends at a line without a pipe right above the next table, a nested list takes too much work to format with reference links, or a paragraph has many space references (`&#32;`) where one of them cannot become a space. | Reduce nesting, fill in or split the table, write fewer references to a long destination, split long paragraphs with blank lines or write the quote or list prefix on each of their lines, put a blank line after each table, use inline links in nested lists, write such a reference as a plain space, or split the file. |
| `changed-during-run` | An initial sync found the document changed in Linear while it ran: moved to another team or project, renamed, trashed, archived, edited or gone. The document and the file its title names are neither written, trashed nor imported. A document without a file is listed as `<folder>/<document id>.md`: find it by that id. In a sync, a document the run was about to mark, or to give its own icon and color back, was moved out of the place the run read it in (or trashed, archived or removed) first: the run does not mark, comment on or restore it, a blocked document's record stays as it was, and the capture cursor holds. | Run the initial sync again. For a new document a run created and someone edited before the run could confirm the create, or after that run stopped, run the sync instead once the initial sync has completed: it takes the edit in, while another initial sync would write the file over it. After a sync, nothing: the next run reads the document again. |
| `outside-annotations` | The file is above every annotated folder. | Move it into an annotated folder, or annotate a folder above it. |
| `not-a-regular-file` | The path is a symbolic link or another kind of file. | Replace it with a regular file. |
| `binary` | The `.md` file does not hold text. | Fix or rename the file. |
| `stored-in-lfs` | The Markdown file itself is stored in Git LFS. | Store Markdown files in git directly. |
| `blob-too-large` | The Markdown blob exceeds 1,000,000 bytes and is skipped before reading. If the file is a `README.md`, setup also reports that its folder annotation could not be checked. | Make the file smaller or split it. |
| `upload-too-large` | The document links a file over Linear's 10 MB upload limit. | Make the file smaller, or link it from somewhere else. |
| `upload-unreadable` | The document links a file the run cannot read, such as an LFS object stored with LFS extensions or one the LFS server does not have. | Store the file in git or plain LFS, or push its LFS object. For a new document left out after a confirmed missing object (404/410), also commit an edit to the document or linked file to retry it. |
| `link-provenance-unknown` | An initial sync from git found a plain link to a repository file in a document Linear already holds, while the `linear` and `ids` state refs that record which links Linear members wrote are lost. The run cannot tell your link from one a Linear member wrote, so it uploads nothing for that document and leaves it out. | Write the link as an image if the file is meant to be shared, or remove it, then run the initial sync again so the document keeps the one Linear holds. Until then every initial sync and every sync leaves the document out again, also after git moves the file. Other documents keep uploading the links written in git. |
| `image-blocked` | From Linear: an uploaded file cannot be read, is over 10 MB, redirects or has unsupported bytes; or a new ordinary link names a repository file other than a Markdown document by its relative path. The file keeps the tracked branch's text. | Upload the files in Linear instead of linking them. The first sync after the initial sync (once its pull request, if any, is merged) marks the document and comments which images to fix. After the fix the mark clears; the comment stays open as a record, and you can resolve it. |
| `download-failed` | From Linear: a file the document embeds could not be downloaded this time (a network error, Linear's rate limit or a server error) or placed in its `assets/` folder. The file keeps the tracked branch's text. | Nothing; the next sync reads the document again. If it repeats, check the run's log for the asset error. |
| `security-hook` | From Linear: a hook marked `alias: security` flagged the document's title, its text or a file it embeds. In an initial sync, that text can hold the Linear URL of a linked document that was left out. The file keeps the tracked branch's text. | Remove what the hook flagged from the document in Linear, or bring in the linked document. |
| `security-unchecked` | From Linear: the security hooks did not see this text, because their step did not run or the tracked branch moved after it. | Nothing; the next run checks it. If it repeats, check that the hooks step runs. |
| `title-not-a-path` | From Linear: the file the document's title names would map to a different document, for example because it lands in a folder another annotation owns. | Rename the document in Linear. |
| `front-matter-boundary` | From Linear: the document's text starts with something that reads as front matter, so it would not stay the file's body. | Change the start of the document in Linear. |
| `attachment-budget` | Attachment capture exceeded 32 unique links or 32 MiB per document, or 256 downloads or 256 MiB per run. Candidate files stay in bounded temporary storage. The document keeps its previous text and the capture cursor holds. | Reduce or split attachments and rerun. Other documents can still be captured; no budget rejection marks the document as unsafe. |
| `image-repair-budget` | Markdown exceeds the image repair budget. Repair limits the source, resolved destinations, replacement text, and output to 1,000,000 UTF-16 code units each. It allows up to eight rounds of escaping. The document keeps its previous text and the capture cursor holds. | Simplify or split the document and rerun. |
| `download-retry` | An upload download timed out, lost its connection, or returned 429 or a server error. The document stays out of this capture without a mark. | The next run retries automatically. |
| `link-scheme` | Links must use http, https, mailto, a path or a fragment. | Replace the unsupported destination. Pull removes unsupported links together with their text; push lint refuses them. |
| `capture-translation` | The run could not turn the document's text from Linear into the file's text, for example because writing it in the `linear-format` hook's form would turn text Markdown reads as code into a link or image to a file. | Check the document in Linear for unusual content, or report it as a bug. |

The `linear-format` hook's rules for text Linear would corrupt (text that
moves, is dropped or splits, a link that loses its URL, or text Linear
shows differently without the change ever coming back) leave a file out
too until it is fixed: `footnote`, `subscript`, `table-escaped-pipe`, `table-hash-cell`,
`image-in-link`, `link-without-text`, `git-conflict-marker`,
`section-opener`, `section-marker-text`, `plus-line-in-item`,
`tab-indentation`, `url-in-html`, `block-first-in-list-item`,
`image-not-in-repository`, `image-file-missing` and
`document-in-assets-folder`. Each is described, with its fix, in
[linear-format.md](linear-format.md#lint-rules). `fix` writes an HTTP(S)
image as a link and prints the
[`image-made-link`](linear-format.md#image-made-link) warning; it writes the
URL of a link without text as its text and prints the
[`link-text-from-url`](linear-format.md#link-text-from-url) warning. A list item that opens
with a collapsible section (`1. +++ Notes` with more of the item below
it) is `block-first-in-list-item`: put a line of text first in the item.
A file that reached the branch without the hook (an edit on the web, a
push without hooks) can hold a lone `+` below an item's first line
(`plus-line-in-item`) or tabs in its indentation (`tab-indentation`): merge
the format problems pull request, or run `mdbisync fix` on it and commit the
result, and the next run syncs it.

The other rules leave no file out: `table-list-cell`, `table-quote-cell`, `table-alignment`, `link-title`,
`image-title`, `code-in-emphasis`, `hard-break-backslash`,
`setext-heading-lines`, `table-header-pipe`, `code-span-padding`,
`hard-break-in-heading`, `number-paragraph`, `tab-reference-layout`,
`space-reference-edge`, `unplaced-link`, `list-after-item-text`,
`list-number-too-long` and `ordered-task-list`. With them the text stays
where it is and only formatting is lost, Linear's own export writes the
construct, or the finding is about what `fix` can write. The sync writes
such a file as it is, and what Linear drops comes back as a change in the
sync pull request
([which rules hold a file back](linear-format.md#which-rules-hold-a-file-back)).

`mdbisync lint` run on a folder also reports `upload-file-refused` for a
file an earlier sync captured from Linear (named `<sha256>.<ext>` or `<sha256>-<n>.<ext>`) that the
upload check now refuses. It leaves no file out; a document that links
the file again from Linear is blocked with a red mark and a comment. Remove
or replace the file
([linear-format.md](linear-format.md#upload-file-refused)).

The warning [`list-number-as-text`](linear-format.md#list-number-as-text),
a number in a list item that reads as text, leaves no file out either.

External http(s) and path images, and image uploads answering 404 or 410,
become ordinary links in the sync pull request. Empty and `data:` images are
removed. The pull request lists each image by place and line; after merge, the write
step puts the repaired text into Linear. These repairs do not cause an
`image-blocked` notice. Unsupported or oversized upload bytes remain blocked.
A repaired text enters the pull request only after the repository's security
hooks pass it. Until then the document stays out of the pull request, the
summary lists it as `pull-repair-pending`, and each run asks the hooks again.

The initial sync also lists:

- `<files>: over the upload limit of <n> bytes` for `upload-too-large`;
- `<files>: stored with LFS extensions, which are not supported` and
  `<file> cannot be read: <reason>` for `upload-unreadable`;
- `<files>: linked as a plain link from a document Linear holds, and the
  state that names the links Linear members wrote is lost` for
  `link-provenance-unknown`.

## Other summary lines

- `linear-content-too-large-to-write-back`, as
  `linear-content-too-large-to-write-back: "<path>" (<n> characters; limit 250000). Preserved in git; Linear will not accept it back if it is changed in git while still over the limit.`
  A document in Linear is longer than Linear accepts through its API. The
  sync keeps its text in git, but if the file changes in git while it is
  still that long, the write is refused and the file is left out with
  `content-too-long`. Shorten it in git or in Linear.
- `Content is pushed unchecked: no security hooks are configured.` See the
  `security-hooks` warning above.
- `Some documents that link other changed documents were staged only in part: if the hooks refuse a document they link, they wait for a later run.`
  The stage step stages each changed document's text also as it reads with
  some of the documents it links refused, within a limit per run (256 sets).
  Many changed documents that link each other went past it. If the hooks
  refuse one of them, a document whose text for that case was not staged is
  left out with `security-unchecked` and the cursor holds; documents the
  hooks refused are staged first on the next run, so the rest follow. No
  action is needed unless it repeats; then fix the refused document.
- `The document id map was lost: rebuilt by matching titles to paths`: see
  [Recovery with initial sync](#recovery-with-initial-sync).
- The run report's `paths` field names the file-name rule
  `percent-encode-unsafe-segments`: titles become file names as
  [usage.md](usage.md#file-names-for-titles) describes.

## Annotation problems

The `invalid-annotation` check names the `README.md` and the problem:

| Problem | Message | What to do |
| --- | --- | --- |
| `invalid-annotation` | `<readme>: the front matter with linear-team or linear-project is not valid YAML` | Fix the YAML. |
| `invalid-annotation` | `<readme>: <key> must be a non-empty name` | Give the key a team or project name. |
| `invalid-annotation` | `<readme>: cannot check the folder annotation because the blob exceeds <bytes> bytes` | Reduce the README to 1,000,000 bytes or fewer. |
| `project-without-team` | `<readme>: names a project, but neither it nor a folder above names a team` | Add `linear-team` to this folder or a folder above. |
| `nested-team` | `<readme>: names a team inside the folder of team "<team>" (<folder>)` | Map one team per folder tree; remove the inner `linear-team`. |
| `nested-project` | `<readme>: names a project inside the folder of project "<project>" (<folder>)` | Map one project per folder tree; remove the inner `linear-project`. |

## Input errors

These end the command with exit code 2 before anything runs; the action's
step fails with the same message:

| Message | What to do |
| --- | --- |
| `missing command`, `unknown command: <name>` | Run `mdbisync --help` for the commands. |
| `mdbisync requires Node.js 24.2 or later; install it and try again.` | Install Node.js 24.2 or later. |
| `the input <name> is required` | Set the input in the workflow, or its `MDBISYNC_*` environment variable on the command line. |
| `the input repository must be "owner/name" (it defaults to the workflow's repository)` | Give `repository` as `owner/name`, or leave it empty in a workflow. |
| `the input document-cap must be a positive safe integer` | Give a whole number above zero. |
| `the input create-projects must be true or false` | Use `true` to enable project creation or `false` to leave it off. |
| `the input merge-grace-seconds must be an integer from 0 to 120` | Give a whole number of seconds from 0 to 120. |
| `the input check-deadline-minutes must be an integer from 10 to 1440` | Give a whole number of minutes from 10 to 1440. |
| `` the input required-checks must name each check with the publisher it must come from, one per line, as `<name> @ actions` for a GitHub Actions job, `<name> @ app:<App id>` or `<name> @ status:<account id>`, with names of at most 255 characters; this line is not: … `` | Add the publisher to each line ([required checks](usage.md#required-checks)): `actions` for a GitHub Actions job, `app:` and the App's id for another App's check run, `status:` and the creating account's id for a commit status. A name alone is refused, because any account that may write commit statuses could post a check under that name. The GitHub Actions App's id is refused after `app:`: write `actions` instead. The `github-actions[bot]` account is refused after `status:`, because it posts the statuses of every workflow's token. List check names as GitHub shows them on a pull request, without control characters. |
| `the input merge-without-checks must be true or false` | Give `true` or `false`. |
| `the input app-slug is required: give it the App token step's output app-slug` | In the workflow, give the mdbisync steps `app-slug: ${{ steps.app-token.outputs.app-slug }}`, as the example workflows do. |
| `the input app-slug must be a GitHub App slug (letters, digits and hyphens)` | Give the App's slug, not its name or its bot login (`<slug>[bot]`); the token step's output `app-slug` is it. |
| `the input direction is required (initial sync never picks a direction itself)`, `the input direction must be one of git-to-linear, linear-to-git, not "<value>" (initial sync never picks a direction itself)` | Choose `git-to-linear` or `linear-to-git`. |
| `<trackedBranch or syncBranch> "<name>" is not a valid branch name: <problem>` (the problem can be `starts with "-"`) | Use a valid branch name in the `tracked-branch` or `sync-branch` input. |
| `the tracked branch and both sync lane branches must differ`, `one of the tracked branch and the sync branch is a folder of the other` | Choose two separate branch names, neither inside the other, such as `main` and `mdbisync/linear`. |
| `refPrefix "<prefix>" is not a valid ref prefix: <problem>`, `refPrefix "<prefix>" must start with "refs/" and name a folder under it`, `refPrefix "<prefix>" must not be under refs/heads, refs/tags or refs/remotes` | Set `state-ref-prefix` to a folder under `refs/` of its own, such as the default `refs/mdbisync/`. |

## Errors found during the run

These stop the run once it has started: the command line prints
`error: <message>` and exits with code 1, and the action's step fails with
the message. Most come from the workflow's configuration:

| Message | What to do |
| --- | --- |
| `mapping-blob-budget: Markdown blob reads exceed the <bytes>-byte budget` | Reduce the amount of Markdown in the tree being mapped to fit the 64 MiB read budget. |
| `linear-body-budget: <operation>: the Linear document bodies this run reads are over the <bytes>-byte budget` | One run reads at most 256 MiB of Linear answers that carry document text. The sync's capture and an initial sync read the text before they write, so the run stops without writing and the capture cursor holds; every later run stops the same way until there is less text to read. Find the documents recently added to or changed in the synced teams and projects (a capture reads the changed ones, or all of them when a document's path changes), then trash, move or shorten them. |
| `linear-response-too-large: <operation>: a Linear answer is over the <bytes>-byte limit and was not read` | One answer from Linear went over 128 MiB. A page of documents over it is read again in smaller pages, so this means one document or another answer alone was that large, more than Linear stores. Run again; report it if it repeats. |
| `security-scratch-budget: the tracked files the security hooks need exceed the <bytes>-byte scratch budget` | Before the security hooks check a document, the tracked branch's files are copied into a temporary repository, up to 4 GiB of regular files and link targets. Move large assets to Git LFS (only their small pointers count) or out of the repository. |
| `security-scratch-listing: the listing of the tracked tree the security hooks need exceeds <bytes> bytes` | The run stops before the security hooks check a document: the tracked branch lists more than 16 MiB of Git tree metadata, the same limit mapping reads. Reduce the number of tracked files on the branch. |
| `git-output-limit: command output exceeded <bytes> bytes` | Mapping can read up to 16 MiB of Git tree metadata. Check the size and integrity of the tree being read. |
| `the direction and confirm inputs belong to an initial sync, and only to it` | Remove `direction` and `confirm` from the sync and check steps. |
| `unknown operation: <name> (expected one of: <operations>)` | Set the action's `operation` to `sync` or `initial-sync`. |
| `unknown security-step: <name> (expected one of: <steps>, or empty)` | Set `security-step` to `stage` or `apply`, or leave it empty. |
| `cleanup-tokens belongs before the stage step, not apply` | Move `cleanup-tokens: true` to the `stage` step. |
| `RUNNER_TEMP is not set; the staged security steps run in a GitHub Actions job` | Use `security-step` only in GitHub Actions; leave it empty on the command line. |
| `the staged candidates come from another version of the action`, `the staged manifest names a file that is not a content hash` | Pin the `stage` and `apply` steps to the same release, and let nothing else write to the runner's temporary folder between them. |
| `invalid security hook configuration` | Fix the hooks marked `alias: security` in `.pre-commit-config.yaml`, and keep the file at most 1 MiB (1048576 bytes). |
| `security hooks require pre-commit on PATH; install pre-commit before capture` | Install `pre-commit` before the mdbisync step (the example workflows do). |
| `a tracked symbolic link leads outside the tree the security hooks check` | The security hooks hold back every document from Linear (a `security` finding on line 1) while a tracked symbolic link resolves outside the repository, into its `.git` folder, or to no file. Point the link at a tracked file, or remove it. |
| `security-scratch-tree: the scratch repository of the security hooks differs from the tracked tree, most often because this file system ignores case or Unicode normalization` | The run stops where the security hooks are first asked about a document, and no document is marked: the copy of the tracked branch the hooks run in could not be made equal to it. Steps before that point, such as recording what came from Linear, may already have run. Most often the run is on a file system that ignores case or Unicode normalization (macOS by default): two tracked paths differ only by case (`Guide.md`, `guide.md`) or by normalization, or a path is stored in decomposed Unicode form. Run the sync on a case-sensitive file system, such as a Linux runner, or rename those paths. Also check that the tracked branch's files are all regular files, symbolic links or submodules, and the branch with `git fsck`. |
| `files stored in Git LFS need a working git-lfs on PATH; install git-lfs before the sync` | Install `git-lfs` on the runner, or repair it so `git lfs version` runs. GitHub's hosted runners have it. |
| `the tracked branch "<branch>" does not exist on remote "<remote>"` | Set `tracked-branch` to a branch that exists. |
| `the suspended lane's recorded head <commit> is not in this clone's shallow history; check out the full history (fetch-depth: 0)` | The suspended branch is gone, and the shallow checkout cannot show whether the tracked branch merged it. Check out with `fetch-depth: 0`, as the example workflows do. |

## `init` errors

`mdbisync init` stops before it writes any file, with exit code 2 and
`init: <message>`:

| Message | What to do |
| --- | --- |
| `run init at the repository root` | Run it in the folder that holds `.git`. |
| `unknown option: <flag>`, `<flag> needs a value`, `<flag> was given twice`, `choose security hooks once`, `choose Git LFS once` | Fix the flags; `mdbisync init --help` lists them. |
| `--release-sha must be a full 40-character commit SHA`, `--release-version must be a version such as v1.2.3` | Give the release commit SHA and version (see [usage.md](usage.md#release-builds-and-pins)). |
| `release <version> is older than <minimum>, the release these workflows are written for and checked against. Use <minimum> or later` | Pick `<minimum>` or a later release (see [`init`](configuration.md#init)): the workflows pass action inputs that the older release lacks. |
| `--create-projects requires a release that supports the create-projects action input. Release <version> does not support it` | Pin a release that supports the input or omit the flag. |
| `paths must stay inside the repository`, `setup destinations must not contain symlinks`, `a setup folder path names a regular file` | A file `init` writes (in `.github/workflows/`, `.pre-commit-config.yaml`, `.gitattributes`) or a folder on its path is a symbolic link, leads outside the repository, or is a regular file where a folder should be. Move it aside and run `init` again. |
| `invalid YAML configuration`, `.pre-commit-config.yaml needs a repos list`, `invalid pre-commit repository entry` | Fix `.pre-commit-config.yaml`. |
| `existing linear-format hook uses a different repository or release` | Update the hook's `rev` by hand to the release you pass, or pass the release it uses. |
| `existing <hook> hook differs from the security example; reconcile it first` | Change or rename your hook, or leave out `--security-hooks`. |
| `existing workflow differs: <name>` | Merge the changes into your workflow by hand, or move it aside. |

## Linear and GitHub request errors

These name the request that failed. They appear in the summary's
**Failed** table, after `Capture partial, will continue`, or as the last
line. A single failure needs nothing: the next run tries again. One that
repeats points to Linear's or GitHub's status, the app's access or the
document named.

| Message | Meaning |
| --- | --- |
| `<operation>: Linear client stopped (<why>)` | Linear's rate limit or a low budget stopped the run; see `stopped` in [Partial sync runs](#partial-sync-runs). |
| `<operation>: Linear error <code> (HTTP <status>, request <id>)` | Linear rejected the request. Linear's own text is left out, since it may quote the request; Linear's support can find it by the request id. `INPUT_ERROR` usually means a document Linear no longer has or does not accept; on `ListDocuments` it can mean Linear forgot a page cursor mid-listing three listings in a row (the run starts a listing again on its own), so run again; `AUTHENTICATION_ERROR` means the app lost access, after the run already tried a fresh token ([sharing a Linear app](configuration.md#sharing-a-linear-app)). |
| `<operation>: Linear answered HTTP <status> (request <id>)` | Linear failed the request. |
| `<operation>: request to Linear failed (<cause>)` | The connection broke or timed out. |
| `<operation>: <field> is <n> characters, Linear accepts at most <limit>` | A title or text is too long for Linear; see `title-too-long` and `content-too-long`. |
| `<operation>: written, but reading back the stored record failed` | Linear took the write but the read that confirms it failed. The next run checks it. |
| `<operation>: written, but the document was edited before its lost answer was recovered` | Linear created the document but its answer was lost, and someone edited the document before the run read it back. The run does not record that text as its own write: a sync skips the file as `edited-in-linear`, an initial sync leaves it out as `changed-during-run`, and the next sync takes the edit in. |
| `CreateDocument: the page kept for <folder> is outside the synchronized projects and teams` | The record names a document for `<folder>` that is not in any project or team the sync maps. The run does not move that document in, and the files under the folder wait. Move the document back into the folder's project or team if it is the folder's page; otherwise report it. |
| `CreateDocument: the page kept for <folder> is in trash or archived` | The page an earlier run made for `<folder>` (or kept for it when git moved the folder) is in trash or archived. The run does not take that document as the folder's page, and the files under the folder wait. Restore the document from trash, or unarchive it, if it is the folder's page; otherwise report it. |
| `<operation>: Linear reported another page without a cursor`, `<operation>: Linear reported success: false` | Linear answered in a way the run cannot use. Run again; report it if it repeats. |
| `Linear did not return the child page check` | The run could not verify whether a document had child pages, so the document stays in Linear. Run again and report it if it repeats. |
| `Linear did not return the comment check` | The run could not verify whether a document had comments, so the document stays in Linear. Run again and report it if it repeats. |
| `Linear did not return who the app is` | The run could not verify that its app created a document, so the document stays in Linear. Run again and report it if it repeats. |
| `Could not create <project> in Linear (<reason>). Check its name and the app’s access, including any renamed or archived project, then run again.` | The job summary names the affected project and team. |
| `Linear did not confirm project creation`, `Linear returned a different name for the created project` | Check the mapped team in Linear. If the project exists, verify its exact name against the folder's `linear-project` annotation before retrying. |
| `oauth.token: Linear refused the token request (<reason>)` | Linear refused the app's credentials; see `linear-credential-failed`. |
| `oauth.revoke: Linear did not confirm the revocation (HTTP <status>)`, `<operation>: request to Linear failed` | Revoking the run's token failed. |
| `the run's Linear token could not be revoked: <error>`, `post: the run's Linear token could not be revoked: <error>` | A warning only: Linear expires the token on its own. The action's post step tries again after the run. |
| `token cleanup revocation failed` | Token cleanup could not revoke an old token. Run again; check the app in Linear if it repeats. |
| `FileUpload: Linear returned no upload target`, `FileUploads: Linear returned no upload target`, `<operation>: storage request failed`, `<operation>: storage answered HTTP <status>` | Uploading a linked file failed. |
| `upload destination is not allowed` | Linear gave an upload address outside its own storage; the run refused to send the file there. |
| `asset destination is not allowed`, `asset could not be downloaded`, `asset destination already exists` | Downloading a file a document embeds failed or was refused (only Linear's own storage, up to 10 MB). An initial sync from Linear leaves the document out with `image-blocked` or `download-failed`. |
| `GitHub answered HTTP <status> while <what>`, `GitHub did not answer while <what>` | A GitHub request failed. `<what>` is one of: listing open pull requests, reading a pull request, opening a pull request, updating a pull request, closing a pull request, sending `<method>` to the pull request API, reading the check runs of the sync pull request, reading the commit statuses of the sync pull request, reading the annotations of a failed check run, merging the sync pull request, pushing the format problems branch. A failed read of a check run's annotations does not stop the run: the suspended documents' comments name that check without them, and the run summary says so. |
| `git <arguments> failed with exit code <n>: <output>` | A git command failed; its own output follows. Often a network problem or missing rights to push. |
| `refusing to move <ref> to a commit that does not descend from its current value` | A state ref or the sync branch was changed by hand. Undo that change, or recover with an initial sync. |
| `previously synchronized project "<project>" of team "<team>" is missing in Linear. Restore access to the project or update its annotation before syncing` | Check whether the project was renamed, archived, or made inaccessible to the app. If the mapping needs to change, review a new [initial sync dry run](#recovery-with-initial-sync). |
| `the recorded state names a Linear place for <folder> that is not a move the tracked branch made and the sync has not recorded yet; the state refs were changed outside the sync` | The state ref `linear` names a team or project for that folder (`<folder>` is the folder, or the repository root) other than its current one. Capture reads an old place only to finish a move: it must be the folder's place just before the tracked branch last changed its annotation, and no sync merged into the tracked branch since may have recorded the new place. Otherwise capture stops before reading any document. A folder the tracked branch moved twice before a sync recorded the first move stops here too: set its annotation back to the place the sync recorded, let a sync run, then move the folder to its new place in one change. Otherwise find out who pushed to the state refs, then recover with an initial sync. |

## Errors that point to a bug

These messages mean the run met a state its own checks rule out. It stopped
without writing more. Run it again once; if the message repeats, report it
as a bug with the message and the job summary (they hold no document
content).

- `a state ref moved while the run was writing`
- `state moved while recording document marks`
- `the planned document for <path> was not listed`
- `the planned document for <path> was not read with its text`
- `document-links: apply before prepare`
- `the uploads transform was not prepared`
- `project "<project>" of team "<team>" was not resolved`, `team "<team>" was not resolved`
- `<folder> is not a folder that holds nested documents`, `<path> is not a Markdown document path`, `<path> cannot become the text of a folder`, `a page under <folder> cannot hold pages of its own`
- `the text of <path> was not read`, `the content of <path> was not read`
- `the recorded tree maps <n> files to other documents`
- `Comment identity does not match its document`
- `Updated comment identity does not match`, `Created comment identity does not match`
- `container documents were not read`
- `Invalid merge-file conflict output`, `git merge-tree gave no tree`
- `invalid repository path "<path>"`
- `git object <id> is missing`, `git object <id> is a <type>, not a blob`
- `a git tree object could not be read`, `invalid tree entry name <name>`, `git object name <name> cannot be asked in a batch`, `git <command> gave an answer that could not be read`
- `the process that starts git commands ended (<reason>)`: something stopped the run's helper process for git commands; run again.
- `a push names the same ref twice`
- `ids.json has an invalid entry for a path`; `reserved-ids.json`, `superseded-ids.json`, `uploads.json` or `written.json` `has an invalid entry`
- `ids.json maps a document id to more than one path`: the recorded state assigns the same Linear document to multiple files. Recover with an initial sync if it repeats.
- `folders.json and ids.json both map the same document id`, `folders.json maps a document id to more than one path`, `folders.json has an invalid entry`: the recorded state assigns one Linear document to a folder and to a file, or to two folders. Recover with an initial sync if it repeats.
- `<file> is missing in state commit <commit>`, `<file> in <commit> is not valid JSON`, `<file> in <commit> is not a JSON object`
- `run initial sync first`
- ``the sync writes to Linear only after initial sync has recorded `linear` ``
- `the previously recorded document places could not be resolved`
- `LFS did not return a pointer`, `LFS returned a pointer to other content than it was given`
- `Document and id entry do not match`
- `Status reconciliation requires document content`
- `A marked document requires a comment target`
- `a document has an invalid update time`
- `no safe destination for a document`
- `a linked file is not in the upload cache`
- `remote "<name>" is not a valid remote name` (no input sets the remote)
- `token cleanup requires exclusive use of the Linear app` (the action
  always runs token cleanup with exclusive use)

A state commit that cannot be read can also be recovered with an initial
sync, below.

## Recovery with initial sync

The sync keeps its state in three refs under `refs/mdbisync/` (or the
`state-ref-prefix` you set): `linear`, what Linear held at the last run;
`ids`, which document each file is; and `uploads`, the Linear address of
each linked file. Lost state is handled like this:

- **`ids` lost:** the next sync rebuilds it by matching titles to paths and
  says so in its summary. A document renamed in Linear since the last run
  comes back as a new file next to its old one.
- **`uploads` lost:** the next sync uploads each linked file again and
  rewrites the documents that link one, once.
- **The sync branch deleted:** the next sync creates it again, except while
  an initial snapshot from Linear remains unmerged; that run refuses and
  writes nothing until a person merges or a new initial sync replaces it.
- **`linear` lost, an initial sync that did not finish, or a state you do
  not trust:** the sync refuses with `initial-sync-required` and writes
  nothing. Recover with an initial sync.

To recover with an initial sync:

1. Disable the sync workflow and stop your own dispatch timer, if you run
   one ([own scheduler](own-scheduler.md#stop-the-timer-during-an-initial-sync)),
   so a sync cannot replace the initial sync while it waits in the queue.
2. Choose the side that is right. `git-to-linear` makes Linear equal to the
   tracked branch: documents keep their ids and comments and get the file's
   text, and documents that match no file go to Linear's trash.
   `linear-to-git` makes the tracked branch equal to Linear through one pull
   request and writes nothing to Linear. The steps of each are in
   [initial-sync-git-to-linear.md](initial-sync-git-to-linear.md#recovery)
   and [initial-sync-linear-to-git.md](initial-sync-linear-to-git.md).
3. Run the initial sync workflow with that direction and `confirm`
   unchecked. This dry run lists what would be created, overwritten,
   removed and left out, and writes nothing. Read it.
4. Run it again with `confirm` checked. If it stops part way, run it again
   with the same inputs until it finishes.
5. For `linear-to-git`, review and merge its pull request with a merge
   commit.
6. Enable the sync workflow, and start your timer again if you run one.

To abandon an initial sync from Linear whose pull request is still open,
close the pull request, delete the sync branch (`mdbisync/linear` by
default) and start again from step 2.

## Report output errors

| Message | Meaning and what to do |
| --- | --- |
| `cannot write report text: expected printable Unicode text of at most <limit> characters` | A report exceeds its output limit or an output field has an unexpected type. Normal Unicode Markdown is preserved, and control characters in display text are shown as Unicode escapes. Reduce the report size; if the message repeats for a small report, report the error with its operation and code. |
| `cannot write report metadata: expected a non-negative safe integer` | A workflow identifier or count has an invalid type or value. Check the upstream response before retrying; an invalid workflow identifier is never used as an evidence directory. |
| `report destination must stay inside the configured output directory` | A derived output path would leave its selected directory. Check the output configuration and file name. |
| `report destination <path> is a symbolic link inside the checkout` | A directory on the `report-file` path is a symbolic link in the checked-out repository, also when the path reaches it through a link outside the checkout, so the run did not write the report or `summary.md` through it. Point `report-file` outside the checkout, for example under `${{ runner.temp }}`, or remove the link. |
| `report destination <path> passes through too many symbolic links` | The `report-file` path, or the `summary.md` beside it, meets more than 40 symbolic links, usually a loop. Point `report-file` at a plain directory. |
| `report destination <path> is not a regular file` | The `report-file` path, or the `summary.md` beside it, names a directory, a device or another special file, or ends in `.` or `..`. Point `report-file` at a file name. |

| Attachment storage error | What to do |
| --- | --- |
| `attachment budget exceeded; reduce attachments and retry`, `temporary attachment storage budget exceeded; reduce attachments and retry` | Reduce attachment count or size, split large documents, then rerun. No partial document is accepted. |
| `temporary attachment content changed; retry the run` | Temporary candidate bytes no longer match their hash. Rerun to download and check them again. |
