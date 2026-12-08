# Test base

mdbisync is tested from the outside in: every behavior the sync promises is
a scenario with an id (`L1-04`, `L3-02`), and a harness runs the scenarios
against a real Git repository and a real Linear workspace. A scenario is
written before the code that makes it pass, so most of them start red.

This page explains how to set up and run the tests, build the test corpus,
run scenarios, read their reports, and which credentials a live run needs.

## What is here

| Path | What |
| --- | --- |
| `fixtures/` | The fixture bank: one small file per Markdown construct and edge case, with Linear's recorded form beside it ([fixtures/README.md](fixtures/README.md)) |
| `probe/` | The format probe that records Linear's form of every fixture ([probe/README.md](probe/README.md)) |
| `corpus/` | The corpus generator: a deterministic, seeded repository tree of about 2,900 files built from the bank |
| `scenarios/` | One spec per scenario id (`L0-01.yaml` and so on): slice, mode, setup, steps and checks; the spec format, step kinds and invariants are in [scenarios/README.md](scenarios/README.md) |
| `e2e/harness/` | The harness: isolation, steps, checks, reports and cleanup |
| `e2e/expected-red.json` | Scenarios whose feature has not landed yet |

Levels go from simple to complex: L0 Markdown format (mostly offline), L1
initial sync from Git to Linear, L1R initial sync from Linear to Git, L2
changes on one side, L3 conflicts, L4 concurrency, L5 errors and recovery,
L6 checks in the Linear UI.

## Set up and run the tests

You need Node.js 24.2 or later, npm 11.16.0 or later (CI uses 11.21.2; older
npm rejects pre-commit's install of the hooks from a local repository), Git
and [pre-commit](https://pre-commit.com/): it runs the same hooks as CI, and
the scenarios commit through pre-commit hooks. CI installs the pre-commit
version pinned in
[.github/requirements/pre-commit.txt](../.github/requirements/pre-commit.txt);
to use the same one, install it into a virtual environment with
`pip install --require-hashes --only-binary :all: -r .github/requirements/pre-commit.txt`.

Run these from the repository root, in this order: `npm test` needs the
bundles that `npm run build` writes to `dist/`, and the quick checks fail
sooner than the full suite.

```sh
npm ci                     # exact versions from package-lock.json, no install scripts
npm audit signatures       # registry signatures of the installed packages
npm run check:install-scripts  # no locked package has install scripts
npm run check:fixtures     # the fixture bank matches its index
npm run typecheck
npm run build              # bundles dist/, checks bundled licenses, writes the notices
pre-commit run --all-files # the repository's hooks, including the check for Cyrillic text
npm test
npm run test:hooks         # needs pre-commit; offline scratch hook and CI checks
npm run test:template-install  # needs Python 3.11 to 3.14 with venv, and PyPI; template and repository pre-commit installs
                               # TEMPLATE_INSTALL_PYTHON=<python3.10> checks that templates refuse an older Python
```

`pre-commit install` runs the same hooks on every commit and push.

### Faster runs while you change the code

The full `npm test` takes long: most sync tests run the engine against real
Git repositories, and every Git call starts a process. While you change one
area, run its tests, and run the full `npm test` before you push.

```sh
npm run test:format    # Markdown format: src/format, test/format and the corpus tests
npm run test:format -- --test-name-pattern=table   # only the tests whose names match
node tools/test-temp-cleanup.ts src/sync/write.test.ts   # one file
npm test -- --test-concurrency=2   # leave CPUs to other work
```

Run `npm run check:fixtures` too when you change the fixture bank.
`node tools/test-temp-cleanup.ts` takes the file patterns and options of
`node --test` and fails when the tests leave temporary files behind. Options
given after `--` need the `--name=value` form, unless they take no value.
It runs as many test files at a time as the machine has CPUs, and starts
the files that took longest in the last run first; it keeps their durations
in `node_modules/.cache/test-durations.json`, and its test processes share a
compile cache in `node_modules/.cache/test-compile-cache`. With an option it
does not take (`--experimental-test-coverage`, `--test-only`, ...), it runs
`node --test` itself, with Node's file order and one CPU less.

A file whose recorded duration in `test/durations.json` is long runs as
several parts side by side, each in its own process with every n-th of the
file's tests (`tools/test-parts.ts`); together the parts run each test once.
Reports give `tools/test-parts.ts` as the location of a part's tests, while a
failure's stack names the test file's line. `--test-shard=i/n` splits the
files and parts by the same recorded durations, so CI's shards take about as
long as each other. The recorded durations are what the files take on CI's
runners: the times of a file's top-level tests in the shards' reports add up
to its entry. After a change that makes a file much longer or shorter, update
its entry and commit `test/durations.json`. `npm run test:durations` records
the durations of the last full local run instead; a machine that runs many
test files at once weighs them differently from CI's runners, so its numbers
can leave the shards uneven.

The generated corpus takes about half a minute of CPU to build, so test files
read it through `cachedCorpus` (`test/corpus/cache.ts`), which keeps one copy
in `node_modules/.cache/test-corpus` until the generator, the fixture bank,
`package-lock.json` or `src/` changes. CI builds the copies most files read
before its tests start (`node tools/test-corpus-prebuild.ts`), so that cost
does not land on whichever test comes first. Sync tests that start from the same
repositories and initial sync build them once per process and copy them for
each test (`copyFixture` and `copyWorld`).

`npm test` needs no network or accounts. Scenarios that commit as a person
go through released pre-commit hooks, which need npm 11.16.0 or newer; with
an older npm those runs are reported as blocked by the environment.

The test of the release the templates pin reads the release tags and is
skipped without them. A clone of a fork can lack the newer ones; fetch them
from this repository:

```sh
git fetch https://github.com/mdbisync/mdbisync.git 'refs/tags/v*:refs/tags/v*'
```

### Live tests with your own Linear workspace

Tests that talk to Linear or GitHub are skipped unless you set the variables
below. They create and delete their own data: use a workspace and a
repository made for testing, never ones with real work in them.

1. Create a Linear workspace for testing (the free plan is enough) with at
   least one team.
2. In that workspace, create an OAuth application (Settings, API, OAuth
   applications) and enable client credentials for it, with the `read` and
   `write` scopes. The tests mint a short-lived token from it and revoke it
   at the end.
3. For the state tests, install Git LFS locally and create an empty GitHub
   repository that your local Git credentials can push to.

| Variable | Used by | Meaning |
| --- | --- | --- |
| `LINEAR_TEST_APP_CLIENT_ID` | Linear client contract test, format probe | the OAuth application's client id |
| `LINEAR_TEST_APP_CLIENT_SECRET` | Linear client contract test, format probe | its client secret |
| `LINEAR_TEST_TEAM_KEY` | Linear client contract test, format probe | optional: the team to use (default: the first team) |
| `LINEAR_BASE_URL` | Linear client contract test, format probe | optional: a proxy in front of Linear's API |
| `LINEAR_CONTRACT_REPORT` | Linear client contract test | optional: write the contract test's request report to this file |
| `MDBISYNC_TEST_SANDBOX_URL` | state tests | the URL of your test repository |

```sh
export LINEAR_TEST_APP_CLIENT_ID=... LINEAR_TEST_APP_CLIENT_SECRET=...
export MDBISYNC_TEST_SANDBOX_URL=https://github.com/<you>/<test-repository>.git
npm test
npm run probe:format -- --report report.md   # see probe/README.md
```

Each run works under its own random names: projects in Linear, and a branch
and refs under `refs/mdbisync-t/` in the test repository. It removes them at
the end. The Git LFS objects the state tests upload (a few kilobytes) stay
in the repository's LFS storage.

The scenarios need more credentials; they are in
[Credentials for live runs](#credentials-for-live-runs).

## Build the corpus

The generator needs no network and no account. It writes `corpus/` (the
tree) and `corpus-slices/` (one file list per slice and a manifest that
describes every file) under its output folder:

```sh
node test/corpus/generate.ts --hook-rev <40-character-release-sha> --out test/corpus/out
node test/corpus/check.ts test/corpus/out --lint
```

- `--hook-rev` is the release commit of the Linear-format hook that the
  corpus's `.pre-commit-config.yaml` pins (see
  [Release builds and pins](../docs/usage.md#release-builds-and-pins)).
  To look at the corpus only, any 40-character hex string works.
- `--seed` changes the generated text; the same seed always gives the same
  bytes. `--replace` overwrites an existing output folder.
- `check.ts` checks the tree against the manifest and the composition
  rules. With `--lint`, the files the linter reports must be exactly the
  manifest's lint-error files, and every other synchronized Markdown file
  must already be in Linear's form. With `--git`, run on a checkout made
  without LFS smudging, every LFS file must be a pointer.

The harness does not read a local corpus: live scenarios take their files
from `corpus/` and `corpus-slices/` on the `main` branch of the test
repository. To set one up, commit the generator's output there (with Git
LFS) and run `check.ts --git` on a fresh clone made without LFS smudging
(`GIT_LFS_SKIP_SMUDGE=1 git clone ...`).

A scenario uses one slice of the corpus:

| Slice | What |
| --- | --- |
| `mini` | a few documents in two teams and three projects, a team zone, two images (one in LFS), a PDF, front matter |
| `bank` | every fixture of the bank |
| `mid` | about 300 files across every group of the corpus, always with the documents `MID_REGRESSIONS` in `test/corpus/slices.ts` pins for the seed |
| `full` | the whole corpus |

## Run scenarios

The harness's command line is `test/e2e/harness/cli.ts`. Select scenarios
by id, level, slice or mode; filters combine.

```sh
node test/e2e/harness/cli.ts plan --levels L1 --slices mini   # what would run, with request estimates
node test/e2e/harness/cli.ts run  --levels L1 --slices mini   # run them
node test/e2e/harness/cli.ts run  --ids L1-04,L2-01 --workers 2
node test/e2e/harness/cli.ts checklist --ids L6-05            # print a UI scenario's checklist
node test/e2e/harness/cli.ts ui-result <run folder> <checklist>  # take up a held UI run with its answers
node test/e2e/harness/cli.ts sweep                            # remove leftovers of dead or old runs
```

| Option | Meaning |
| --- | --- |
| `--ids`, `--levels`, `--slices`, `--modes` | comma-separated filters; modes are `local` (the command line), `actions` (the workflows in the test repository) and `ui` (a checklist for a person or a browser session) |
| `--teams` | optional comma-separated team keys for a partial-corpus run; supported for compatible targeted scenarios only, refused for `full`; results do not replace catalog status |
| `--workers` | scenarios at once (default 4); the budget governor still holds back scenarios that Linear's hourly budget cannot cover |
| `--out` | the report folder (default `test/e2e/out/<harness run id>/`) |
| `--defer` | ids to report as skipped instead of running them |
| `--status-page` | a Markdown file to update with each scenario's latest result |
| `--evidence-dir` | a folder for a content-free summary of the run |

`Ctrl-C` lets the running scenarios finish with their cleanup and skips the
rest; a second `Ctrl-C` stops at once and keeps shared reservations for
verified recovery.
`run` exits with 1 when a scenario, its setup initial sync, or its cleanup
fails, or when a scenario on the expected-red list passes. A failed setup
initial sync counts even when the scenario is reported as `env-blocked`.
Rerun the batch if a Linear outage stopped the sync. Other `env-blocked`
results and `expected-red` results allow the run to pass.
On failure, `run` prints a `run fails:` line for each reason, with the
scenario ids. The run report and evidence summary also list failed setup
initial syncs. Any command also exits with 1
when the harness itself stops with an error, 2 for an unknown command and
130 after a second `Ctrl-C`.

### Without credentials

With no test configuration, the L0 format scenarios that need neither
Linear nor the test repository (L0-01 to L0-04 and L0-07) run for real, and
every other scenario ends `env-blocked` with the missing item as its
reason; L0-08 is one of them, because it reads the corpus's hook
configuration from the test repository. This is the quickest way
to see that the harness works:

```sh
node test/e2e/harness/cli.ts run --levels L1 --slices mini
```

Each of the selected scenarios reports `env-blocked: no Linear app is
configured`. `--levels L0` runs the offline format checks and takes a few
minutes.

### Isolation and cleanup

Many runs can share one test repository and one Linear workspace. Each
scenario run gets a six-character run id and works only under names made
from it: branches `t/<run>/main` and `t/<run>/sync`, state refs under
`refs/mdbisync-t/<run>/`, Linear projects with neutral generated names, and
team-zone documents whose titles start with the run id. Live CLI runs reserve shared admission state on the sandbox branch
`scenario-control`. A run claims all teams in its selected corpus before
Linear writes; two runs claiming the same team never overlap. Claims stay
through cleanup. A `full` run excludes all other live runs, including runs
on other apps. App worker limits and request/complexity reservations are
shared across hosts, keyed by app identity rather than configuration labels.

Cleanup runs after every scenario, pass or fail, except a scenario held
for its UI steps, whose data stays for a person or a browser session until
the hold ends (the report's Cleanup column says so). Cleanup closes the run's pull
requests, deletes its branches and refs, and archives its Linear documents
by deleting their run projects. Before writes, the harness requires a readable
census of active and trashed team-zone documents and enough headroom for the
planned documents. Each selected team's trash count is read before and after;
an increased or unreadable after-count fails cleanup.

`sweep` first takes global exclusive admission, then reads shared state and
protects every registered run regardless of age or host. It refuses while
scenario reservations remain, so maintenance cannot alter their team counts. An unavailable or
malformed shared state stops sweeping and new admissions. The control branch
contains only counts, run identities and zone claims; never document content
or credentials. Its updates use ordinary fast-forward-only pushes, without
force, and retry competing updates after rereading state and app budget.

Reservations never expire automatically: failed cleanup, a UI hold or a killed
writer keeps its teams and app capacity reserved. To recover an abandoned
reservation, first prove its writer and any workflow/engine children stopped.
Then use its original local state directory and the explicit recovery command:

```sh
node test/e2e/harness/cli.ts recover <run-id> --writer-stopped
```

`--writer-stopped` confirms that check; the command never infers death from a
timeout. It verifies the registered process is dead on the current host,
refuses remote or unreadable registrations, and locks out UI continuations
throughout recovery. It requires the local ownership record, rotates shared ownership so
old saved UI continuations cannot resume, and cleans only the requested run
through the existing archival recovery. It reads trash before and after and
releases the reservation only after cleanup and census checks pass. Failed
recovery retains both the record and shared reservation for a safe retry.
Do not delete the control branch or release a reservation merely because a
heartbeat is old. Ordinary sweeping leaves shared reservations alone and
continues recovering unreserved older runs by its existing rules. Preserve the
owning run's state/output folders until recovery succeeds.

Shared Git credentials refresh before installation-token expiry. Each command
removes its disposable local control object cache on exit; ownership records,
UI holds and corpus caches stay in the state folder. When a team is busy,
ordinary runs wait with cancellation and a deadline. App-budget shortages wait
for the upstream reset; full/worker contention does not poll Linear budget.

Concurrency is opt-in for the audited local mini contracts that
`AUDITED` in `harness/concurrency.ts` lists. Each is pinned by the digest
of its spec, and it may use only steps and assertion subjects whose reads and
writes were audited to stay in the run's team, projects, ids and refs. Any
change to its setup, steps or assertions returns it to exclusive admission.
All other scenarios exclude every other live reservation. These include full
slices, workspace-wide settings, token, permission, budget and webhook tests,
faults, kills, workflows, trash and restore, uploads and helper projects.
`zone-audit.test.ts` runs every audited contract for two runs in one fake
workspace, with foreign writes between their reads, and requires each run's
solo values.
Editor quotas are reserved atomically across apps using hashed viewer ids,
so different keys for the same account cannot promise its budget twice.
Concurrent results include normalized document mappings and content hashes
for comparison with a solo run of the same selected corpus.

Use one upgraded harness and the same sandbox URL for all cooperating
processes; older harnesses and custom drivers require an exclusive window.
For compatible scenarios that do not require both teams or cross-team links,
start separate processes with separate output/state directories, for example:

```sh
node test/e2e/harness/cli.ts run --ids L1-05 --teams ENG --workers 1 --out test/e2e/out/team-a
node test/e2e/harness/cli.ts run --ids L1-05 --teams DOCS --workers 1 --out test/e2e/out/team-b
```

Choose scenarios and teams present in their slice. Filtering preserves paths,
project-team inheritance and common unannotated assets; it does not repair a
scenario that needs an excluded fixture. Scoped reports explicitly identify
their teams and never replace the latest complete-corpus scenario status.

Each run also keeps an ownership record in the state folder
(`owned/<run>.jsonl`): every document id, project id and name, and team zone
it creates in Linear, written as each is created. The engine's writes are
recorded at the fault proxy and the harness's at its own clients; every
create carries its own id, so it is on record before Linear sees it, even
when Linear's answer is lost. Cleanup archives every recorded document, a
team zone's README without the run's prefix included. When cleanup fails (an
HTTP 503), the run stays registered, and `sweep` recovers it from its record,
not by name patterns; only team-zone documents with the run's prefix that the
record lacks (an engine that ran in Actions, outside the proxy) are added by
name. It first refuses, changing nothing, when the record names a project
that is not the run's (or no longer has its recorded name) or a live
document outside the run's projects and team zones. It never deletes a
project again that Linear already answered it deleted. It forgets the run
only after its refs, open pull requests and projects read back gone and
every document it created reads back archived and not trashed; a document a
scenario deleted for good, or trashed in a project already deleted, is
counted, not cleaned. The run's report keeps its failed cleanup.

Cache locks, ownership records and UI holds live in a state folder on the
host (`MDBISYNC_HARNESS_STATE_DIR`, default `<tmp>/mdbisync-harness`).
The live CLI uses the sandbox control branch for cross-host admission;
local-only governor instances are for offline tests and exclusive legacy
drivers. Shared control updates fail closed when Git access fails.

## Read a report

A run writes `report.md` and `report.json` in its report folder, and one
folder per scenario under `runs/<scenario>-<run id>/` with the harness log,
the engine's inputs and outputs, and the evidence the checks read. Each
local engine run's `engine-<n>/` folder keeps its `report.json`,
`exit.json` (exit code, signal, timeout, duration, and whether its report
was `read`, `unreadable` or `missing`) and `engine.stderr` (the end of its
stderr, with the run's credentials masked); the runs of one parallel step
add their index (`exit.0.json`, `engine.0.stderr`).

When a pull in the person's clone fails, that folder gets a
`person-git-*.txt` file with the clone's state at that moment (HEAD, the
remote branch, merge bases, reflog, a connectivity check). A scenario that
ends in `fail` also keeps the clone itself as `person/`, without
credentials in its remote URL and with its own copy of the objects it
borrowed from the shared cache. Other results remove it.

```text
| pass | fail | expected-red | env-blocked | skipped |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 8 | 0 |

| Scenario | Run | Result | Reason | Engine requests | Harness app reads | Seconds | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L1-01 | b9e23f | env-blocked | test configuration is missing: MDBISYNC_TEST_SANDBOX_URL | 0 | 0 | 0 | ok |
```

| Result | Meaning |
| --- | --- |
| `pass` | every step ran and every check held |
| `fail` | a check failed or a step broke on a scenario that is not on the expected-red list, or the harness itself broke: its reason then starts with `harness:` (a step the harness cannot run yet) or `harness error:` (any other error of the harness) |
| `expected-red` | the scenario is on the expected-red list and failed for a product reason: the engine answered "not implemented", a product step failed, or a check did not hold |
| `env-blocked` | the environment could not run it: missing configuration, Linear budget, runner, corpus or browser, or the engine stopped at its setup check on the test environment's own credentials (`missing-permission`, say) and no later run got past it, unless the scenario's own credentials fault caused it; or the setup's initial sync did not succeed (a non-zero exit such as `state-moved`, a crash, a timeout, no readable report or no `linear` state ref), named with its exit code and the end of its stderr; the reason says which, with the setup item and its detail |
| `skipped` | not run: deferred, or stopped before its turn |

The reason column lists the checks that did not hold, by name. `I1` to
`I9` are the invariants every scenario checks, defined in
[scenarios/README.md](scenarios/README.md); other names are the
scenario's own assertions (for example `fix.output (same-as did not
hold)`), defined in its spec under `checks.assertions`.

`Engine requests` counts what the engine sent through the harness's Linear
proxy; `Harness app reads` counts the harness's own reads through the OAuth
app; `Cleanup` says whether the run left nothing behind.

A scenario on the expected-red list that passes is marked as an unexpected
pass, and it fails the run: `run` (and `ui-result` for a held run) exits with
1 and prints `run fails: unexpected pass: <ids> passed while on the
expected-red list; remove them from test/e2e/expected-red.json` (`it` for a
single id). The run report and the evidence summary list the same ids.
Otherwise a listed scenario could keep passing unnoticed, and a later regression in it would
count as expected-red and stay hidden. The change that made it pass removes
its id from `e2e/expected-red.json`; a listed scenario that still fails for a
product reason stays expected-red and does not fail the run.

## Credentials for live runs

The live scenarios create and delete their own data. Use a Linear
workspace and a GitHub repository made for testing, never ones with real
work in them.

The harness reads its configuration from the environment and from
`secrets.env` (lines of `NAME=value`) in the test configuration folder
that `MDBISYNC_TEST_CONFIG_DIR` names (its default is in
`e2e/harness/config.ts`). The
environment wins. Values are never written to a report or a log.

| Variable | Needed for | Meaning |
| --- | --- | --- |
| `LINEAR_TEST_APP_CLIENT_ID`, `LINEAR_TEST_APP_CLIENT_SECRET` | every live scenario | an OAuth application of the test workspace with client credentials and the `read` and `write` scopes; the harness mints a short-lived token and revokes it at the end |
| `LINEAR_TEST_APP_2_CLIENT_ID`, `..._SECRET` (up to `_9_`) | optional | more OAuth applications; each has its own hourly budget, and the governor spreads workers over them |
| `LINEAR_TEST_ALICE_API_KEY`, `LINEAR_TEST_BOB_API_KEY` | every live scenario | personal API keys of two members of the test workspace, who play the people editing in Linear |
| `MDBISYNC_TEST_SANDBOX_URL` | every live scenario | `https://github.com/<owner>/<repo>` of the test repository, which holds the corpus on `main` |
| `MDBISYNC_TEST_SANDBOX_GIT_URL` | optional | where Git reads and pushes instead, for example a local mirror |
| `SYNC_APP_CLIENT_ID` and the App's private key (`SYNC_APP_PRIVATE_KEY`, `SYNC_APP_PRIVATE_KEY_FILE`, or `sync-app.pem` in the configuration folder) | `actions` mode; optional for `local` | a GitHub App installed on the test repository; without it, local runs use your Git credential for the repository |
| `MDBISYNC_TEST_ACTION_SHA` | `actions` mode and `scheduler`; environment only, not read from `secrets.env` | the full commit SHA of the release under test, which every workflow runs instead of the version the templates pin; unset, an `actions` scenario is env-blocked before it installs anything and `scheduler` stops, since the pin can be an older release than the templates' inputs |

The test workspace needs two teams with the keys `ENG` and `DOCS`; the
corpus's folders map to them. The free plan is enough, with two limits to
keep in mind: about 1,000 documents per team, counting trashed ones, and an
hourly API budget per OAuth application. The harness never trashes
documents to clean up (Linear keeps trashed documents for 30 days); it
archives them with their run project.

`actions` mode runs the workflows in the test repository itself, so that
repository needs its own settings; the local configuration is not
uploaded:

- the repository variables `MDBISYNC_APP_CLIENT_ID` and
  `MDBISYNC_LINEAR_CLIENT_ID`, and repository secrets
  `MDBISYNC_APP_PRIVATE_KEY` and `MDBISYNC_LINEAR_CLIENT_SECRET`.
  The renderer keeps those names and the `mdbisync` environment declaration.
  In the sandbox environment, set **Deployment branches and tags** to
  **No restriction** so jobs can run from the per-run tracked branches and
  the scheduler's default branch. Keep the sandbox credentials at
  repository level. When migrating the sandbox, refresh the scheduled
  workflow and the [format probe](probe/README.md#daily-drift-run) if
  installed before removing settings that older workflows still read;
- a self-hosted runner with the label `mdbisync-sandbox`: every job is
  rewritten to run on `[self-hosted, mdbisync-sandbox]`, so without such a
  runner the jobs stay queued;
- for the scenarios that need a scheduled run, the scheduled sync workflow
  on the repository's default branch. GitHub starts a schedule only from
  the default branch, and a run's branches never are, so that branch holds
  one scheduled workflow, rendered from the sync template: each tick it
  takes one run's request (the branch `t/<run>/schedule`, which it deletes)
  and runs the template's job on that run's branches, as a job named for
  the run. A tick without a request runs only that short request job.
  Install it once, and again when the template, the harness's rendering of
  it or `MDBISYNC_TEST_ACTION_SHA` changes, with `node test/e2e/harness/cli.ts scheduler --install`
  (without `--install` it prints the file). A run never changes the default
  branch: when the workflow there is missing, differs or is disabled, the
  scenario is env-blocked with that reason. GitHub starts the schedule
  only a few times a day, hours apart, so a run does not wait for it: the
  harness dispatches the workflow on the default branch right after the
  request, and again every five minutes while the request waits (a request
  no tick takes within an hour blocks the run). That tick by hand runs the
  same jobs and is recorded as `workflow_dispatch`; when GitHub's own tick
  takes the request first, it is recorded as `schedule`. A scenario that
  asserts `workflows.scheduleProven` (L2-37) proves GitHub's trigger from
  its latest tick instead: before its first write, the run looks for a
  completed `schedule` run of the workflow created since the commit that
  last changed its file and within the last 48 hours, whose request job
  succeeded, and keeps it in the run folder as `schedule-tick.json`.
  Without one the run is env-blocked; when the only such ticks have a
  failed request job, it fails. After a fresh install, wait for GitHub's
  first tick: `node test/e2e/harness/cli.ts scheduler --check` prints it,
  or exits 1 while there is none. A tick of GitHub's that waits behind a
  long sync can be replaced by a tick by hand and cancelled, which only
  delays the proof to GitHub's next tick.

`node test/e2e/harness/cli.ts dispatch-check` checks the dispatch script
of `docs/own-scheduler.md` against the test repository. It takes the
script from the page as published, fills in the repository as the page
tells a reader to, and runs it twice with installation tokens of the
GitHub App that it mints for the check and revokes at the end: one with
only Actions read and Contents read, which must get `HTTP 403` and exit 1
with the page's message, and one with only Actions write, which must start
a run of `mdbisync.yml` on `main` that appears within a minute. Each token
reaches the script as the page says, in a `dispatch-token` file named by
`CREDENTIALS_DIRECTORY` in a private folder that is removed afterwards. The
check cancels the run it started unless given `--keep-run`, and prints a
JSON record of exit codes, HTTP statuses and runs; it exits 0 when both
cases behave as the page says and 1 when not. It needs the GitHub App and
`mdbisync.yml` on the repository's `main`, takes a lock so only one check
runs on a host, and otherwise dispatches nothing and exits 3.

The test repository's `main` normally has no `mdbisync.yml`. With
`--with-workflow` the check brings a stand-in for its own duration: a
`mdbisync.yml` that starts only by hand (`workflow_dispatch`, no
`schedule` or `push`), has no permissions and whose one job is always
skipped, so nothing runs on its own and the dispatched run ends at once.
Before it writes anything the check registers itself on the host, with an
empty ownership record, and takes an exclusive shared reservation, so no
scenario run uses the repository meanwhile; it is refused (exit 3) while
any other run holds one. Since only `recover`, which reads Linear, can
release that reservation after a crash, `--with-workflow` also needs the
whole live test configuration and is refused (exit 3) without it, though
the check itself uses nothing of Linear. The reservation's pushes use App tokens with
only Contents write. A third App token, with only Contents write and
Workflows write, adds the file to `main` in one commit that GitHub
refuses if the file appeared meanwhile; the check waits up to a minute
for GitHub to register it as active, and after the check the same token
removes it in one commit tied to the blob it read, before the
reservation is released. All tokens are revoked at the end. The record's
`standIn` names the reservation and both commits. The check never
touches a `mdbisync.yml` on `main` that is not the stand-in (exit 3); it
knows a stand-in by its first line. A check without `--with-workflow`
refuses (exit 3) while `main` holds a stand-in. If the stand-in or the
reservation may be left behind, the check fails (exit 1) and says so:
after `recover <its run id> --writer-stopped` has released the
reservation, the next `dispatch-check --with-workflow` uses and removes
a stand-in it finds.

`ui` mode is a checklist for a person or a browser session signed in as
the two members.

### UI sessions

A `ui` scenario runs its setup and every step before its first UI step,
then stops: the report says `env-blocked`, the run keeps its branches and
projects for two hours, and its run folder (`out/<harness run>/runs/<scenario>-<run>/`)
holds `ui-checklist.md` and `held-run.json`, which records where the run
stopped (no credentials). The UI session answers the checklist in the file:
`pass` or `fail` and what it saw for each item (never document content),
and a JSON value for each `ui.*` value the checks read. Then:

```sh
node test/e2e/harness/cli.ts ui-result <run folder> <answered checklist> --status-page <file> --evidence-dir <dir>
```

The harness goes on from where the run stopped. It runs the harness steps
between the answered items (such as `run.settle`); when it reaches an item
that is not answered yet, it saves the run and keeps the hold, so the
session answers the next items (and the values) only after that step ran, and
runs `ui-result` again; answers to items after a harness step that has not
run yet are refused. A checklist whose items act on the scenario's target
document names it. Typing items are answered as typing starts, with
`ui-result` handed the answers at once while the session types: the
`run.settle` after them runs syncs for `typingSeconds` before it settles,
at least as long as the item lets the session type, so the typing falls
among the runs. An image pasted in the editor is answered once Linear has
saved it, and `linear.await-image` waits (bounded) until Linear's saved
document holds it before the sync runs. A document longer than the API
accepts is pasted from a file the harness writes next to the checklist
(`huge-document.txt`, its size and sha256 in the item), and
`linear.await-huge-document` checks that Linear stored that text, over the
API's limit, before the sync runs; otherwise the run ends `env-blocked`. When a person resolves a conflict in the UI, the
harness reads the kept version and no longer expects the discarded edits
(I2). Once every item
is answered, it runs the checks, writes the result (pass, fail or
expected-red) over the run's `env-blocked` one in the harness run's report
and in the status page and evidence when given, cleans up and releases the
hold; the result is also kept as `ui-result.json` in the run folder, and
the status page keeps a newer result of the scenario from another run. A
`fail` ends the run at that item. A hold that has ended, a checklist of
another scenario or run, or missing values change nothing. A run that
holds a fault (armed proxy faults, a fault's engine environment or undo
steps) is not kept for the UI session: it is cleaned up and reported
`env-blocked`.

## Change the test base

- A new behavior gets a scenario spec in `scenarios/` and, until the code
  lands, an entry in `e2e/expected-red.json`; its id goes into
  `scenarios/catalog.json`. `npm test` checks every spec against the
  schema (`scenario-schema.test.ts`) and that the catalog and the specs
  name the same ids (`scenario-coverage.test.ts`).
- A new Markdown construct gets a fixture in the bank and its recorded
  Linear form from the probe; the generator picks it up for the corpus.
- A check that fails is a finding: fix the cause, never loosen the check
  to make a run green.
