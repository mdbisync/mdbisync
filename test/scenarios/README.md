# Scenario data contract

Each `L*.yaml` file is a YAML 1.2 document written in its JSON subset. Parse
it with `JSON.parse`; no YAML library is needed. Keep this subset when editing.
The two checks use Node 24 and its standard library:

```sh
node --test test/scenario-schema.test.ts test/scenario-coverage.test.ts
```

These checks validate the specification data; they do not claim that the sync
engine passes the scenarios. An execution harness supplies the adapters below.
Missing adapters, fixtures, observations or golden forms must fail explicitly
(or report an unavailable environment with a reason), never silently pass.

The Actions security canary (`L2-41`) dispatches the copied three-step sync
workflow and uses Actions again while settling. Before running it, configure
`CANARY_HOOK_KEY` as a repository secret and supply the same known value to
the harness as `MDBISYNC_TEST_HOOK_KEY`. The harness does not change repository
settings. Its hook records environment names and own-run secret match flags
in the report artifact; it never records secret values or unrelated process
data. A stage-only Node preload records digests of the actual minted Linear
token for comparison, without changing the released action. The fixture
workflow runs jobs only on dispatch; pushes only register it. It requires a Linux runner with readable `/proc`.

## Setup and execution

`version` selects this contract. `id` must equal the filename without `.yaml`.
`slice` selects `mini`, `bank`, `mid` or `full`. `mode` routes engine invocations
to a local process or real Actions workflow; `ui` combines browser steps with
engine invocations. Editor roles are neutral fixture identities, resolved by
the execution environment, never embedded credentials or account names.

`setup.state` selects the starting baseline:

- `offline`: scratch files and repositories; no remote documents or sync refs.
- `empty`: mapped projects exist, with no documents and no state refs.
- `no-state`: configured repository with no sync state; test refusal to run.
- `converged`: complete initial sync, with matching tracked files and documents.
- `linear-seeded`: existing documents for initial sync matching or import, no state refs.
- `conflicted`: a converged fixture followed by an unresolved conflict, with the
  original icon, color and body saved as `beforeConflict` observations. The
  setup lets the runs settle after the conflict's run, so the sync pull request
  carries the markers to the tracked branch: the scenario starts with them on
  both sides.

`fixtures` names required semantic fixture groups for the slice. Supplemental
fixtures can extend a slice when a scenario needs more documents or constructs. The harness
resolves these groups, including custom images, comments, archived documents,
security hooks and conflict markers; it must reject unknown fixture groups.
Slice membership alone must not substitute for a requested fixture group.
`teamZoneLock` requires serialization for any team zones used by that setup.
`mergeGraceSeconds` (actions mode only, 0 to 120, the action's range) sets the
`merge-grace-seconds` input of the run's own sync workflow, for a scenario whose
pull request checks take longer than the action's default grace. It covers the
run's push and dispatch runs; the shared scheduled workflow keeps the default,
so a scenario with a `run.soak` step may not set it.
Without it the default applies.
Every setup must isolate branches, refs and documents, enforce the shared API
budget and clean up in a finalizer, including after faults or cancellation. Seeded fixture documents exist before
the baseline snapshot; fixture setup writes do not count as scenario writes.
Fixture text written to remote documents must be ordinary work content.

Steps execute in order. `kind`, `action` and `args` form the adapter call:

| Kind | Adapter responsibility |
| --- | --- |
| `git` | Apply and commit the stated file, annotation, branch, ref or PR operation; push normally. Run format hooks unless `bypassHook` is true; `scratch-hook` installs the hook and leaves its fixture uncommitted for the explicit hook invocation. |
| `linear` | Apply the stated document operation using the selected editor role. |
| `run` | Invoke the named command or orchestration operation and collect observations. |
| `fault` | Configure a proxy response, engine checkpoint, setup failure or check result. `clear` removes injected faults; `resume` releases a paused engine. |
| `kill` | Terminate the engine at the named checkpoint; wait for actual termination. |
| `merge` | Merge the initial pull request as the specified person. Git edits whose files the merge removes were accepted as removed and are no longer expected by I2. |
| `ui` | Verify the signed-in editor, perform the stated browser action, and collect DOM evidence. |

A step's `target` names the document it acts on: a path or path suffix,
`<ordinal>-document` or `other-document` by position, or `project-document`
for the first document inside a project folder, which exists under every team
selection of `mini`. Without one, a step acts on the scenario's fixture
document, else the first document, which can sit at team level when only some
teams are selected.

### Folders as nested pages

The nesting journeys (L2-45 to L2-52) check folders as nested pages: a folder is a parent page, five levels at
most; a folder without a text has a generated heading; a page created under a file moves that file to
`x/README.md`; the sync stops with `state-from-1-0` on a repository the title-path release synced, and
writes nothing.

- `team-document` selects the first synchronized document outside every project folder.
- A move or add destination `team/<rest>` puts the file below the run's folder in its first team zone.
- `linear.create-page` records the new page's id and the id of its `target` page, its parent, under that
  selector. A later step still finds that page after its file moves.
- `linear.move-page` sets only the page's parent document. `target` and `parent` each take `created` (the
  page made by `linear.create-page`), `none` (the top level, for `parent`) or a document selector. A parent in
  another container takes the page and its subtree there. Only a project page moves to the top level: a
  team-zone page there would be below no page of the run, where cleanup does not look.
- `linear.edit-parent` appends a sentence to the page of the folder its `target` names. That folder must have
  no `README.md` yet, and its page must hold only its generated heading. The sentence is recorded as an edit of `<folder>/README.md`.
- The `title-paths` fixture runs the setup and the steps before `run.upgrade` with the last title-path
  release (`v1.0.4`). That release is extracted from its tag's `dist/` and passed as `MDBISYNC_ENGINE`.
  `run.upgrade` records both sides as they are and switches later runs to the engine under test. A missing
  tag makes the scenario `env-blocked`.

These subjects read Linear's page tree by id:

- `nesting.problems` compares the tree with the product's own placement (`nestZone`) of every file with a
  document. It lists every mismatch: a file's title, its parents, its container, a folder that is more than
  one page, a folder page that holds more than its generated heading, and a page without a file.
- `nesting.lostIds` lists paths whose document from the start is no longer live.
- `nesting.targetFolded` says whether the target file became its folder's `README.md`.
- `nesting.targetDepth` gives the level of the target's page.
- `nesting.createdUnderTarget` says whether the created page is still under the page it was made under, in
  Linear and in git (its file in that page's folder).

- `nesting.readmesAdded` lists folder READMEs the sync added.
- `nesting.createdFolder` gives the folder of the created page's file below its zone (`""` at the top), and
  `nesting.createdFolderBeforeMove` the same as the last `linear.move-page` found it, after the runs before
  that step. A settle may take several runs, so `runs.<n>.` cannot name that moment.

`nesting.changedSinceUpgrade` lists the documents `run.upgrade` recorded that are no longer mapped, and the
files whose text changed since.

`run.args.wait: false` starts an engine asynchronously; a checkpoint is reached
before the following step executes. The harness joins that invocation after
`resume` or `kill`. Ordinary invocations wait for completion. `settle` and
`resume-until-complete` run bounded recovery cycles until quiescence, retaining
per-invocation evidence; `settle` with `typingSeconds` first runs syncs back to
back for that many seconds while a UI session types. `parallel` bypasses workflow serialization on purpose;
`workflow-parallel` tests the actual concurrency group. A timeout is a failure,
not convergence. `probe`, `lint`, `fix`, `pre-commit`, `scan-canaries`, `cleanup`,
`burst`, `soak` and `token-lifecycle` invoke their respective test adapters.
`soak` appends each edit (token, actor, path, measured write window, commit)
to `soak-edits.jsonl` and each sync invocation (workflow run, exit, summary)
to `soak-syncs.jsonl` in the run folder as they end. A failed hourly check
writes `soak-failure-hour-<n>.json` before cleanup, whether the run ends as
a failure or expected red: each token's presence on both sides and on the
sync and suspended branches, the versions of every path with a lost edit, the
run's refs, its sync pull requests and the checks of their heads.
`check` runs the engine's setup check with the run's credentials; it counts as
a run, and a failed check is recorded as that run's result rather than stopping
the scenario. Its report has no sync fields and is never quiet, so a subject
that reads the last run needs a sync after the check. It needs a live setup and
cannot take a checkpoint pause or fault armed for the next sync.

`git.init-files` prepares the repository the way a person does with
`mdbisync init`: it removes the setup's annotation keys and the files `init`
writes, runs `init` (pinned to the release under test when
`MDBISYNC_TEST_ACTION_SHA` names one), checks that the files parse, pin that
release, leave the READMEs as they are and do not change on a second run,
then writes each annotation back by hand, as a person does, and commits them. `linear.image-path` writes a relative image
path into a synced document through the API and records the image's place and
line in the text Linear stored. `linear.inspect-image-repair` reads the unchanged
Linear document, raw observation, proposed link version and pull request
description before merge. The following settle writes the link back; the
scenario checks both sides, image positions, unchanged marks and no image notice.
L6-14 checks the same repair for an external image a person types in the
editor: its checklist gives the exact Markdown to type, with the run id in the
alt text, and `linear.await-typed-image` waits until Linear saved it, records
what Linear stored for it (the image as typed, an upload, another image
destination, or no image) and takes the stored text as the repair's source.
L5-22 needs a document longer than Linear's API accepts (250,000 code
points), which the API refuses on create and on update alike, so a person
makes it in the editor: `ui.create-huge-document` has the harness write the
exact text (`characters` long, over the limit, with the run id in its first
paragraph) to `huge-document.txt` in the run folder, and its checklist item
names the project, the document's title and the file's sha256 for one paste.
The person answers pass once the page has saved, whatever Linear kept.
`linear.await-huge-document` then finds that document, waits until two reads
agree, and requires that Linear stored the text as prepared (final whitespace
aside), so more than the limit. A missing, shorter or changed document, or two
documents with that title, leaves the precondition unmet (`env-blocked`),
never a stand-in.

An argument named `variants` or `orderings` expands into independent subcases,
each with a fresh copy of setup and the complete step sequence and assertions.
All subcases must pass. `fixes` and `outcomes` instead name multiple items in
a single compound operation; their assertions inspect all items together. `before` is captured after setup, before the first step;
`edited`, `input`, `fixtures`, `golden`, `corpus`, `expected`, `oracle` and
`resolved` refer to independent fixture or oracle observations, never values
computed from the actual result being checked. `runs.0` is the first explicit
`kind: run` step, `runs.1` the second, and `runs.last` the final such step.
This includes probe and pre-commit invocations. A compound `settle` or
`resume-until-complete` step exposes a single aggregate result with its recovery
flags and successful upload/write observations, while preserving individual
cycle results under `cycles`. Setup invocations, the deployment's follow-up
runs (below) and invariant idempotency probes do not change those indices.

Samples must cover every requested construct, not just select the first files.
UI steps verify the editor and screen availability before input, collect DOM
assertions and screenshots, and describe what the screenshots show. Race
measurements record observed loss and window duration even when nonzero.

## Checks

Each scenario declares all nine invariants. `required: false` needs a concrete
applicability reason, for example an offline lint check with no synchronized
state. In `actions` mode, the deployment's own follow-up runs end first. A
sync run takes in the tracked branch as it was when it started, or at its own
merge of the sync pull request; a later push waits for the next run, such as
the push run GitHub starts for that merge. The harness waits for those runs,
and for any push run no step recorded, as `settle` runs the next sync in
`local` mode. A failed follow-up run fails
the scenario. Evaluate the required invariants after the final step, before
cleanup; I6 uses an extra read-only-observation probe of an ordinary no-change run.
It requires that run to exit successfully and report a successful, complete
sync and capture before checking that it wrote nothing. A partial capture,
stopped run or missing completion report cannot establish idempotence.
Transient assertions such as `runs.0.writes.total` inspect that invocation,
including failed runs; later recovery must not erase that evidence.
A run's own writes are `runs.<n|last>.writes.linear`, `.git`,
`.pullRequests` and `.total`, summed from its report's `writes`.
`runs.<n|last>.writes.pullRequests.opened`, `.updated`, `.merged` and
`.closed` count one kind of pull request call; a kind the run did not make
is 0. The world-wide `pullRequests.*` subjects count pull requests since
setup instead.
Most `runs.<n|last>.*` subjects come from that run's report. The document
text subjects `runs.<n|last>.documents.content`, `runs.<n|last>.documents.body`
and `runs.<n|last>.linear.body` do not: a report holds no document bodies.
The harness snapshots the world right after each run a scenario names in
one of them, before the next step, and computes the subject on that
snapshot alone. `runs.<n|last>.golden.linearForm` is the golden form of the
files in that same snapshot, so both sides of the comparison describe the
same moment. A run without such a snapshot (one a fault paused, or a push
run started by an earlier step) gives no value, and the world at the end
never stands in for it, since a later step could rewrite the documents.

| ID | Required observation |
| --- | --- |
| I1 | Eligible synchronized bodies converge byte for byte, stripping front matter and reversing asset link mapping. |
| I2 | Every generated edit survives on both sides or inside conflict versions. |
| I3 | Only explicit scenario pushes and sync PR merge commits move the tracked branch. |
| I4 | State refs and sync branch move forward; a refused atomic lease changes nothing. |
| I5 | No canary in logs, summaries, PR text or document comments. |
| I6 | An additional unchanged run writes no documents, commits or PRs. |
| I7 | Each synchronized path has one existing document ID with its expected mapped title. An ID without a file requires a matching capture finding for a live document. |
| I8 | No duplicate documents in the isolated project and team-zone scope. |
| I9 | Requests are at most 2.5 per document write plus 5 per invocation. A create, update, trash or restore each counts as a write. |

Assertions address dot-separated observation paths, including array indexes.
`equal` performs deep equality against the literal `expected`; `same-as`
resolves `expected` as another observation path and compares deeply.
`contains-all` tests array membership by deep equality. `at-most` and `at-least`
compare finite numbers. Unresolved paths, wrong operand types or unavailable
measurements are errors, never equal to missing values. Count assertions over
collections such as `uploads.perHash` apply to every member, not an average.
Checks such as `documents.allEditsPreserved` must compare unique seeded edit
markers against both sides rather than assume success from a clean exit.

`quiet.<n|last>` lists why that run was not quiet, and a scenario asserts it
equal to `[]`. Quiet means the run finished a complete sync with zero document
writes (seen by the Linear proxy and counted in its report), captured nothing
into git, opened or updated no pull request, did not move the sync branch and
left the tracked branch and its tree unchanged. A run's `changed` flag also
covers its own state-ref writes, so right after a sync pull request merged, the
next run records that merge (a metadata-only merge record in the state refs)
and reports `changed: true` while staying quiet. That internal catch-up is the
only write a quiet run may make: `changed: true` with no state ref moved is not
quiet. The harness snapshots the world before and after every run of a scenario
that asserts `quiet`; an unwatched run gives no verdict.

`untouched.<n|last>` lists what that run changed in the world, and a scenario
asserts it equal to `[]` for a run that must refuse and write nothing at all:
no Linear request seen by the proxy that may write, whatever its answer (every
request but a recognized GraphQL query, the OAuth calls for the run's token
aside); no ref of the run
created, moved or deleted (the tracked branch, the sync branch and every state
ref, so not even the catch-up a quiet run may make); and no pull request
opened, updated or gone. It uses the same snapshots as `quiet`, taken around
every run of a scenario that asserts either subject.

`runs.<n|last>.tracked.addedFileExists` tells whether the file a `git.add` step
added was on the tracked branch right after that run.

`runs.<n|last>.setupFailure.item` and `runs.<n|last>.setupFailure.fixLink` are
computed by the harness, not read from the report, although they start with
`runs.`. `item` is the first entry of the report's `setupChecks` in state
`failed` (the one whose code the report gives), and the job summary must show
it as a `FAILED` row. `fixLink` is the fix link of that row; the summary's stop
line and the run's terminal stop line, both naming the report's `code`, must
give the same link. A missing item, row, stop line or link, or links that
differ, are product errors.

Same-run merge scenarios set a positive merge grace with
`run.sync.args.mergeGraceSeconds` (0 to 120; the harness otherwise passes 0,
deferring every merge). A starting tree holds the pull request check workflow
only for a scenario with a `fault.checks` step or the `check-workflow` fixture;
without either it has no checks. The `pending-check` fixture publishes the
workflow and holds its check pending with a marker committed before the
initial sync. The workflow also runs on pushes to the tracked branch. Once a
`fault.checks` step has run, every `git` step that moves the tracked branch's
tip waits until that push's check has completed, whatever its result, so the
next sync does not see it still running there and wait one run before it
suspends. A pending marker on the new tip is a harness gap, since its check
never completes in time.

`proposedRule` records a testable proposed behavior. The concrete checks remain
binding until the behavior and its specification are deliberately revised.
The unsafe-title proposal preserves the original title. Its independent inputs
and expected relative paths are in `unsafe-title-samples.json`, written by hand
from the path rule; the harness unit tests check the harness oracle
`encodeTitlePath` against them. `fixtures.unsafeTitlePaths` is that oracle's
title-to-path map for the seeded unsafe titles, below the mapped project folder.
A title is one name, a `/` in it included. After Unicode NFC: percent-encode
`%`, `/`, `\`, control characters and `:*?"<>|`; encode the leading character
of `.`, `..`, `.git`, `.github` (case-insensitive) and Windows device names;
encode trailing periods and spaces. Leading spaces stay as they are. Append
`.md`. For a collision (including a case-only match) the older document keeps
the plain name; the other gets `~` and the first twelve hex digits of the
SHA-256 of its document ID before the extension, as in `notes~<hash>.md`. For
the seeded titles, which are NFC, decoding must recover the original title;
unique arbitrary filenames
cannot satisfy the mapping and reverse-mapping assertions.

## Catalog maintenance

`catalog.json` contains IDs only, extracted in source order from scenario
headings of the form `- **L1-01 Title.**`. It is independent of the spec directory,
so removing a spec cannot make coverage pass by regenerating IDs from filenames.
Given a Markdown scenario catalog as `scenario-catalog.md`, regenerate with:

```sh
node --input-type=module - scenario-catalog.md <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const source = readFileSync(process.argv[2], 'utf8');
const ids = [...source.matchAll(/^- \*\*(L(?:[0-6]|1R)-\d{2}) /gm)].map(m => m[1]);
if (!ids.length || new Set(ids).size !== ids.length) throw Error('Invalid catalog');
writeFileSync('test/scenarios/catalog.json', JSON.stringify(ids, null, 2) + '\n');
JS
```

To verify the committed catalog directly against that source as well:

```sh
SCENARIO_CATALOG_SOURCE=scenario-catalog.md node --test test/scenario-coverage.test.ts
```

Commit only the IDs, never the source catalog itself. Schema validation rejects
unknown fields, actions, kinds, modes, slices, missing invariants, empty steps
or assertions, and the absence of any required proposed rule. Coverage validation
rejects missing, extra, duplicate and misnamed specs and duplicate catalog IDs.

HTTP faults default to GraphQL. `fault.http` accepts `operation` to select an exact operation name; `requestNumber` counts only matching requests after arming. Use `target: "oauth"` explicitly to fault the token exchange instead.

## Suspended batches

L5-17 and L5-23 through L5-35 use the sandbox marker workflow. Publish the
updated corpus workflow before live execution. Its checks run on pull
requests and the run's tracked branch, annotate the selected document, and
can fail only on the first workflow attempt or wait without finishing.
`fault.checks` requests a state with an empty commit whose trailers
(`Harness-check`, `Harness-check-target`, `Harness-check-sequence`) the
workflow reads from the head's history: the latest request wins. No file
of the harness rides a sync branch, since the sync merges only
synchronized documents and their assets by itself. The sync's set-aside
head keeps only the tracked branch's history, as it keeps only its tree,
so a suspended batch's state leaves the normal lane with its documents.
`git.rerun-suspended-check` uses a separate host credential with Actions write
permission; the sync App never receives it. `fault.check-age` ages only the
fixture pull request's persisted head timestamp so the ten-minute shortened
check deadline can be tested without a wall-clock wait.

Run the same steps and I1–I9 assertions against local Git and fake services:

```sh
node --test test/e2e/harness/suspended-specs.test.ts
```

L5-34 pauses a run at `before-suspension-push`, where the failed batch's whole
suspension is decided and its one atomic push is next, and kills it there. The
killed run leaves no suspended branch, no episodes and no mark or comment; the
next run suspends the whole batch and posts one comment per document. Offline,
the run that the scenario does not wait for is an engine process that reaches
the same fakes through a local server, so the kill is a real one.

## Sync-branch reconciliation

L4-14 to L4-18 leave a person's commit pending on the sync branch and then
edit the same paragraph again: in Linear (L4-14, L4-16, L4-18) or on the
tracked branch (L4-15, L4-17), with the sync pull request open or, in L4-16
and L4-17, closed by a person first. `git.edit-sync-branch` with a paragraph
target edits that paragraph on the sync branch; the next sync must report the
document in `pullRequest.marked` and merge both versions between conflict
markers, which reach the tracked branch and Linear with the conflict mark.
In L4-18 a person resolves the markers on the sync branch
(`git.resolve-sync-branch`, keeping the git version) before the pull request
merges; the resolution reaches Linear without markers. The scenarios need no
check workflow. Run their steps and assertions against local Git and fake
services:

```sh
node --test test/e2e/harness/reconcile-specs.test.ts
```

L4-20 is the opposite case: a person keeps typing at the end of one Linear
document while `git.ci-fix` adds the fixing hooks' commits there, before and
after the sync pull request merges. A fix is no person's edit, so no run may
write conflict markers (`sides.markerSetCount` is 0, no conflict mark), and
every Linear edit reaches both sides. It runs on the fakes with
`node --test test/e2e/harness/hook-fix-specs.test.ts`.

L4-21 is a person editing one document across runs: in Linear, in git (a
different paragraph) and in Linear again, the last edit landing as the run
merges the earlier head, whose check passed. The run that merges records
Linear's state with that merge as its second parent
(`runs.1.sync.record.parents.1` is `runs.1.pullRequest.merged`), so the next
head builds on it; every sync pull request merges, and each merged head
shared one merge base with the tracked branch (`pullRequests.mostMergeBases`
is 1). Its unit counterpart is `src/sync/pull-request-continuous.test.ts`.

L4-22 to L4-24 vary it. In L4-22 a person merges the sync pull request by
hand after a git edit of another paragraph, then edits in Linear: the next
pull request merges too. L4-23 makes the git edit in the same paragraph as
the Linear edits: the merge carries conflict markers, which reach both sides
once (`sides.markerSetCount` is 2) with the conflict mark set. L4-24 goes on
from there: a person resolves the markers in Linear and the mark clears.

Every scenario, whatever its assertions, also passes the standing check
`standing.oneMergeBase`: after each step and follow-up run, a sync branch the
tracked branch has not taken in yet shares exactly one merge base with it. A
criss-cross is a conflict for GitHub, though git merges it, and GitHub runs
no pull request checks on it, so that pull request would wait for good.

L3-17 (renamed in Linear, edited in git) and L3-18 (moved in git, edited in
Linear) run the same way. Their fake GitHub merges as GitHub does, without
pairing a rename on one side with an edit on the other, so the sync pull
request merges only after the sync branch has taken in the tracked branch:

```sh
node --test test/e2e/harness/rename-edit-specs.test.ts
```
