// Races inside a sync run and its pull request (L4-01 to L4-09), the run the token
// scenario kills (L5-20) and the run killed before its suspension push (L5-34),
// against a local git remote and a fake GitHub and Linear served over HTTP. Every run is a real engine
// process in its own clone, as a workflow job is: a test pauses it at a
// checkpoint (test hooks on), acts as a person meanwhile, then resumes it or
// kills it; two runs can overlap. After each scenario the next runs settle
// and the usual checks hold: both sides converge (I1), no edit is lost (I2),
// the tracked branch changes only by the person's commits and sync merges
// (I3), refs only move forward (I4), and one more run changes nothing (I6).
// Each scenario has its own remote, fake world and server, so scenarios run
// side by side.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it, type TestContext } from 'node:test';
import { CheckpointControl, KILLED_RUN_CHECKPOINT } from '../../test/e2e/harness/checkpoints.ts';
import { type Served, serveFakes } from '../../test/e2e/harness/fake-server.ts';
import { cleanupKilledTokens } from '../../test/e2e/harness/token-cleanup.ts';
import { runCli } from '../cli.ts';
import { INCOMPLETE_EXIT_CODE } from '../commands.ts';
import { type RunReport } from '../run/finish.ts';
import { type FakeDocument, type FakeWorld, GITHUB_API, LINEAR_API, fakeFetch, fakeWorld, touch } from '../setup/test-helpers.ts';
import { Git } from '../state/index.ts';
import { type Fixture, IDENTITY, createFixture, mergeOnGitHub } from '../state/test-helpers.ts';
import { type Checkpoint, HOOKS_DIR_ENV, HOOKS_ENV } from '../test-hooks.ts';
import { MERGE_RECORD_MESSAGE, PARTIAL_RECORD_MESSAGE } from './write.ts';

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
const CANARY = 'kx-8e2f4c61';
const PRE_COMMIT = `repos:
  - repo: https://github.com/example/mdbisync
    rev: 0123456789abcdef0123456789abcdef01234567
    hooks:
      - id: linear-format
`;

const NOTES = 'eng/backend/notes.md';
const REVIEW = 'eng/notes/review.md';

// Markdown in the form the repository's `linear-format` hook keeps (no final newline).
const TREE: Record<string, string> = {
  'README.md': `# Repository\n\n${CANARY}`,
  'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}`,
  [NOTES]: `# Notes\n\nFirst paragraph.\n\nSecond paragraph. ${CANARY}`,
  'eng/notes/README.md': `---\nlinear-project: Field notes\n---\n\n# Field notes\n\n${CANARY}`,
  'eng/notes/plan.md': `---\nowner: example\n---\n\n# Plan\n\nSteps one and two. ${CANARY}`,
  [REVIEW]: `# Review\n\nFindings of the review. ${CANARY}`,
  '.pre-commit-config.yaml': PRE_COMMIT,
};

const STATE_REFS = ['refs/mdbisync/linear', 'refs/mdbisync/ids', 'refs/mdbisync/uploads', 'refs/heads/mdbisync/linear', 'refs/heads/mdbisync/suspended'] as const;
const RUN_TIMEOUT_MS = 60_000;
/**
 * How many scenarios run side by side. Each has its own repository, fake
 * world and server, and most of a scenario's time is engine processes
 * starting and running git, so a few at once cut the file's time. Half the
 * cores, at most four: the test runner already runs other files beside it.
 */
const CONCURRENCY = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
/**
 * The engine processes share one compile cache: every one of them loads the
 * same TypeScript sources, and the cache saves most of that work after the first.
 */
const COMPILE_CACHE = await mkdtemp(join(tmpdir(), 'mdbisync-compile-cache-'));
after(() => rm(COMPILE_CACHE, { recursive: true, force: true }));

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  summary: string;
  /** Null when the process was killed before it wrote one. */
  report: RunReport | null;
  /** The run's checkpoint files: which checkpoints it reached. */
  hooks: CheckpointControl;
}

interface Running {
  hooks: CheckpointControl;
  ended: Promise<Ended>;
  kill(): void;
}

/**
 * Sets up one scenario: a seeded repository after initial sync, its fake
 * world served over HTTP and a person's clone. Removed when the test ends.
 */
async function scenario(t: TestContext) {
  let fixture: Fixture;
  let world: FakeWorld;
  let server: Served;
  let person: Git;
  let personDir: string;
  /** The tracked branch after initial sync: every later commit on it is the person's or a sync merge (I3). */
  let start: string;
  /** The person's commits on the tracked branch. */
  let personCommits: string[];
  /** Every value each state ref held, in order: each only moves forward (I4). */
  let history: Map<string, string[]>;
  let runs = 0;
  /** Engine processes still running when the test ends, a failed test's paused run among them. */
  const live = new Set<ChildProcess>();

  function env(name: string, url: string): Record<string, string> {
    return {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      MDBISYNC_LINEAR_CLIENT_ID: 'client-id',
      MDBISYNC_LINEAR_CLIENT_SECRET: 'client-secret',
      MDBISYNC_LINEAR_API_URL: `${url}/linear`,
      MDBISYNC_MERGE_GRACE_SECONDS: '0', MDBISYNC_MERGE_WITHOUT_CHECKS: 'true', MDBISYNC_GITHUB_TOKEN: 'gh-token',
      MDBISYNC_GITHUB_API_URL: `${url}/github`,
      MDBISYNC_REPOSITORY: 'owner/repo',
      MDBISYNC_REPORT_FILE: join(fixture.root, `${name}.json`),
      NODE_COMPILE_CACHE: COMPILE_CACHE,
      GITHUB_STEP_SUMMARY: join(fixture.root, `${name}.md`),
    };
  }

  /** Starts a sync run in a fresh clone, paused at `pause` when given, with `extra` added to its environment. */
  async function startRun(pause?: Checkpoint, extra: Record<string, string> = {}): Promise<Running> {
    runs += 1;
    const name = `run-${runs}`;
    const clone = await fixture.clone(name);
    const hooks = new CheckpointControl(join(fixture.root, `hooks-${name}`));
    if (pause !== undefined) hooks.pause(pause);
    const child = spawn(process.execPath, [CLI, 'sync'], {
      cwd: clone.dir,
      env: { ...env(name, server.url), ...extra, [HOOKS_ENV]: '1', [HOOKS_DIR_ENV]: hooks.dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    live.add(child);
    child.once('exit', () => live.delete(child));
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    const ended = new Promise<Ended>((resolve, reject) => {
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        // A failed check rejects `ended`, so the test that awaits the run fails with it.
        const finish = async (): Promise<Ended> => {
          const summary = await readFile(join(fixture.root, `${name}.md`), 'utf8').catch(() => '');
          const text = await readFile(join(fixture.root, `${name}.json`), 'utf8').catch(() => null);
          const report = text === null ? null : (JSON.parse(text) as RunReport);
          for (const output of [stderr, summary, text ?? '']) assert.ok(!output.includes(CANARY), 'content reached the output (I5)');
          await observeRefs();
          return { code, signal, stderr, summary, report, hooks };
        };
        finish().then(resolve, reject);
      });
    });
    // Waiting for a checkpoint watches `ended` without awaiting it; a rejection still fails the test that awaits it.
    ended.catch(() => {});
    return { hooks, ended, kill: () => child.kill('SIGKILL') };
  }

  /** A run that goes through without a pause. */
  async function sync(): Promise<Ended> {
    return (await startRun()).ended;
  }

  /** Waits until the paused run reaches its checkpoint. */
  async function reached(running: Running, name: Checkpoint): Promise<void> {
    const ok = await running.hooks.waitReached(name, { timeoutMs: RUN_TIMEOUT_MS, exited: running.ended });
    if (!ok) assert.fail(`the run did not reach ${name}: ${(await running.ended).stderr}`);
  }

  /** Runs until a run finds nothing to do; returns the runs, the last of them the idle one (I6). */
  async function settle(): Promise<Ended[]> {
    const done: Ended[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const run = await sync();
      assert.equal(run.code, 0, run.stderr);
      done.push(run);
      if (run.report?.changed === false && run.report.complete) {
        assert.equal(run.report.atomicPushRefused, false);
        return done;
      }
    }
    assert.fail('the sync did not settle in five runs');
  }

  /** I4: every state ref only moved forward since the last look. */
  async function observeRefs(): Promise<void> {
    for (const ref of STATE_REFS) {
      const value = await remoteRef(ref);
      if (value === null) continue;
      const seen = history.get(ref) ?? [];
      const previous = seen.at(-1);
      if (previous !== undefined && previous !== value) {
        const forward = await fixture.remote.run(['merge-base', '--is-ancestor', previous, value], { okCodes: [0, 1] });
        assert.equal(forward.code, 0, `${ref} moved backwards (I4)`);
      }
      if (previous !== value) seen.push(value);
      history.set(ref, seen);
    }
  }

  /** GitHub's merge with a merge commit, done on the bare remote: parents (base, head), refused when the head moved. */
  function mergeOnRemote(pr: { head: string; base: string; number: number }, sha: string) {
    return mergeOnGitHub(fixture, pr, sha);
  }

  const rev = (spec: string) => fixture.remote.text(['rev-parse', spec]);
  const show = async (spec: string) => (await fixture.remote.run(['show', spec])).stdout.toString('utf8');
  async function remoteRef(ref: string): Promise<string | null> {
    const found = await fixture.remote.run(['rev-parse', '--verify', '--quiet', ref], { okCodes: [0, 1] });
    return found.code === 0 ? found.stdout.toString('utf8').trim() : null;
  }
  const refTips = async () => Object.fromEntries(await Promise.all(STATE_REFS.map(async (ref) => [ref, await remoteRef(ref)] as const)));
  const ids = async () => JSON.parse(await show('refs/mdbisync/ids:ids.json')) as Record<string, { id: string }>;
  const body = (text: string) => text.slice(text.indexOf('# '));
  async function documentOf(path: string): Promise<FakeDocument> {
    const id = (await ids())[path]?.id;
    const document = world.linear.documents.find((candidate) => candidate.id === id);
    assert.ok(document !== undefined, `${path} has no document`);
    return document;
  }

  /** An edit a person makes in Linear: replaces `from` with `to` in the document's text. */
  async function editInLinear(path: string, from: string, to: string): Promise<void> {
    const document = await documentOf(path);
    assert.ok(document.content?.includes(from), `${path} does not hold the text to edit`);
    document.content = (document.content ?? '').replace(from, to);
    touch(document);
  }

  /** A person's commit on the tracked branch: replaces `from` with `to` in a file, then pushes. */
  async function editInGit(path: string, from: string, to: string): Promise<string> {
    await person.run(['pull', '--quiet', '--ff-only']);
    const file = join(personDir, path);
    const text = await readFile(file, 'utf8');
    assert.ok(text.includes(from), `${path} does not hold the text to edit`);
    await writeFile(file, text.replace(from, to));
    await person.run(['commit', '--quiet', '--all', '-m', 'Edit']);
    await person.run(['push', '--quiet', 'origin', 'HEAD:main']);
    const commit = await person.text(['rev-parse', 'HEAD']);
    personCommits.push(commit);
    return commit;
  }

  /** I1 and I2: every document holds its file's body on the tracked branch, which holds each of `edits`. */
  async function assertConverged(edits: readonly string[]): Promise<void> {
    const tracked = await rev('refs/heads/main');
    for (const [path, entry] of Object.entries(await ids())) {
      const document = world.linear.documents.find((candidate) => candidate.id === entry.id);
      assert.ok(document !== undefined && document.trashed !== true, `${path}: no live document`);
      assert.equal(document.content, body(await show(`${tracked}:${path}`)), `${path}: Linear and the tracked branch differ (I1)`);
    }
    const all = (await Promise.all(Object.keys(TREE).map((path) => show(`${tracked}:${path}`)))).join('\n');
    for (const edit of edits) assert.ok(all.includes(edit), `the edit "${edit}" was lost (I2)`);
    const keys = world.linear.documents.filter((document) => document.trashed !== true).map((document) => `${document.projectId ?? document.teamId}/${document.title}`);
    assert.equal(new Set(keys).size, keys.length, 'a document exists twice');
  }

  /** I3: every commit the tracked branch gained is the person's or a merge of the sync or suspended branch. */
  async function assertTrackedHistory(): Promise<void> {
    // A released suspended batch is a sync merge as well, of the suspended branch.
    const syncHeads = [...history.get('refs/heads/mdbisync/linear') ?? [], ...history.get('refs/heads/mdbisync/suspended') ?? []];
    const lines = (await fixture.remote.text(['rev-list', '--first-parent', '--parents', `${start}..refs/heads/main`])).split('\n').filter(Boolean);
    for (const line of lines) {
      const [commit, ...parents] = line.split(' ');
      if (personCommits.includes(commit as string)) continue;
      assert.equal(parents.length, 2, `${commit} on the tracked branch is neither the person's nor a merge (I3)`);
      assert.ok(syncHeads.includes(parents[1] as string), `${commit} merges something other than the sync branch (I3)`);
    }
  }

  /** The checks every scenario ends with. */
  async function assertSettled(edits: readonly string[]): Promise<Ended[]> {
    const settled = await settle();
    await assertConverged(edits);
    await assertTrackedHistory();
    return settled;
  }

  /** A person or CI pushes a normal commit onto the pending sync branch. */
  async function editSyncBranch(path: string, from: string, to: string): Promise<string> {
    await person.run(['fetch', '--quiet', 'origin']);
    await person.run(['checkout', '--quiet', '-B', 'pending', 'origin/mdbisync/linear']);
    const file = join(personDir, path);
    const text = await readFile(file, 'utf8');
    assert.ok(text.includes(from));
    await writeFile(file, text.replace(from, to));
    await person.run(['commit', '--quiet', '--all', '-m', 'Apply review changes']);
    await person.run(['push', '--quiet', 'origin', 'HEAD:refs/heads/mdbisync/linear']);
    await observeRefs();
    return person.text(['rev-parse', 'HEAD']);
  }

  async function assertRetained(commit: string): Promise<void> {
    for (const ref of ['refs/heads/main', 'refs/heads/mdbisync/linear']) {
      assert.equal((await fixture.remote.run(['merge-base', '--is-ancestor', commit, ref], { okCodes: [0, 1] })).code, 0, `${ref} lost the commit`);
    }
  }

  fixture = await createFixture();
  // Stops the runs first, then the server they talk to, then removes the repositories.
  t.after(async () => {
    for (const child of live) child.kill('SIGKILL');
    await server?.close();
    await fixture.cleanup();
  });
  await fixture.seed(TREE);
  world = fakeWorld();
  world.github.checks = new Map();
  world.github.merge = mergeOnRemote;
  server = await serve(world);
  personDir = join(fixture.root, 'person');
  await new Git(fixture.root).run(['clone', '--quiet', fixture.url, personDir]);
  person = new Git(personDir, {
    GIT_AUTHOR_NAME: IDENTITY.name,
    GIT_AUTHOR_EMAIL: IDENTITY.email,
    GIT_COMMITTER_NAME: IDENTITY.name,
    GIT_COMMITTER_EMAIL: IDENTITY.email,
  });
  const engine = await fixture.clone('initial');
  const initial = await runCli(['initial-sync'], {
    env: { ...env('initial', ''), MDBISYNC_LINEAR_API_URL: LINEAR_API, MDBISYNC_GITHUB_API_URL: GITHUB_API, MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true' },
    cwd: engine.dir,
    fetch: fakeFetch(world),
  });
  assert.equal(initial.exitCode, 0, initial.stderr);
  start = await rev('refs/heads/main');
  personCommits = [];
  history = new Map();
  await observeRefs();
  return { fixture, world, server, person, personDir, personCommits, env, startRun, sync, reached, settle, rev, show, remoteRef, refTips, ids, body, documentOf, editInLinear, editInGit, editSyncBranch, assertSettled, assertRetained };
}

describe('sync: races inside a run', { timeout: 240_000, concurrency: CONCURRENCY }, () => {
  it('L4-07: closing a pending pull request opens a replacement from the same branch, retaining its edits', async (t) => {
    const { world, sync, editInLinear, editSyncBranch, assertSettled, assertRetained } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    const opened = await sync();
    assert.equal(opened.report?.pullRequest?.pullRequest?.opened, true);
    const commit = await editSyncBranch(NOTES, 'First paragraph.', 'First paragraph, reviewed by a person.');
    const first = world.github.pullRequests[0];
    assert.ok(first);
    first.state = 'closed';
    const replacement = await sync();
    assert.equal(replacement.code, 0, replacement.stderr);
    assert.equal(replacement.report?.pullRequest?.pullRequest?.opened, true);
    assert.equal(world.github.pullRequests.length, 2);
    assert.equal(world.github.pullRequests[1]?.head, first.head);
    assert.equal(world.github.pullRequests[1]?.base, first.base);
    await assertSettled(['Findings, edited in Linear.', 'First paragraph, reviewed by a person.']);
    await assertRetained(commit);
  });

  it('L4-07: a replacement carries a pending person edit even when Linear has no remaining changes', async (t) => {
    const { world, sync, editInLinear, editSyncBranch, assertSettled, assertRetained } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await sync();
    const commit = await editSyncBranch(NOTES, 'First paragraph.', 'First paragraph, reviewed by a person.');
    const first = world.github.pullRequests[0];
    assert.ok(first);
    first.state = 'closed';
    await editInLinear(REVIEW, 'Findings, edited in Linear.', 'Findings of the review.');
    const replacement = await sync();
    assert.equal(replacement.code, 0, replacement.stderr);
    assert.equal(replacement.report?.pullRequest?.pullRequest?.opened, true);
    assert.deepEqual(replacement.report?.pullRequest?.paths, [NOTES]);
    await assertSettled(['First paragraph, reviewed by a person.', 'Findings of the review.']);
    await assertRetained(commit);
  });

  it('L4-08: a person pushes to the pending sync branch; the commit and a later capture both converge', async (t) => {
    const { world, sync, editInLinear, editSyncBranch, assertSettled, assertRetained } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await sync();
    const commit = await editSyncBranch(NOTES, 'First paragraph.', 'First paragraph, reviewed by a person.');
    await editInLinear(NOTES, 'Second paragraph.', 'Second paragraph, edited in Linear.');
    await assertSettled(['Findings, edited in Linear.', 'First paragraph, reviewed by a person.', 'Second paragraph, edited in Linear.']);
    await assertRetained(commit);
    assert.equal(world.github.pullRequests.length, 1);
  });

  it('L4-09: CI fixes before and after a new capture survive, including a push after the run fetched its head', async (t) => {
    const { world, startRun, sync, reached, editInLinear, editSyncBranch, assertSettled, assertRetained } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await sync();
    const first = await editSyncBranch(REVIEW, 'Findings, edited in Linear.', 'Findings, checked by CI.');
    await editInLinear(NOTES, 'First paragraph.', 'First paragraph, edited in Linear.');
    const captured = await sync();
    assert.equal(captured.code, 0, captured.stderr);
    assert.equal(captured.report?.pullRequest?.branchMoved, true);
    await editInLinear(NOTES, 'Second paragraph.', 'Second paragraph, edited in Linear.');
    const running = await startRun('after-capture-push-before-pr');
    await reached(running, 'after-capture-push-before-pr');
    const second = await editSyncBranch('eng/notes/plan.md', 'Steps one and two.', 'Steps one and two, checked by CI.');
    running.hooks.resume('after-capture-push-before-pr');
    const raced = await running.ended;
    assert.equal(raced.report?.pullRequest?.code, 'state-moved');
    assert.equal(raced.report?.pullRequest?.merged, null);
    await assertSettled(['Findings, checked by CI.', 'Steps one and two, checked by CI.', 'First paragraph, edited in Linear.', 'Second paragraph, edited in Linear.']);
    await assertRetained(first);
    await assertRetained(second);
    assert.equal(world.github.pullRequests.length, 1);
  });

  it('L4-01: of two overlapping runs one lease push is refused, nothing partial is written to the refs, and the next run converges', async (t) => {
    const { startRun, sync, reached, refTips, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    // The first run writes and waits before its record; the second runs from start to end meanwhile.
    const first = await startRun('after-write-before-record');
    await reached(first, 'after-write-before-record');
    const second = await sync();
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.report?.atomicPushRefused, false);
    const afterSecond = await refTips();
    first.hooks.resume('after-write-before-record');
    const refused = await first.ended;

    // The refused run ends cleanly: a warning, a summary that says why, and every ref as the other run left it.
    assert.equal(refused.code, INCOMPLETE_EXIT_CODE, refused.stderr);
    assert.equal(refused.report?.atomicPushRefused, true);
    assert.equal(refused.report?.partialRefUpdates, 0);
    // The report keeps each refused push with git's output and the remote's refs; the other run's move is no own
    // state of this run, so the push was not tried again.
    const pushes = refused.report?.refusedPushes ?? [];
    assert.deepEqual(pushes.map((push) => ({ moved: push.moved, ownState: push.ownState, retry: push.retry })), [{ moved: [], ownState: false, retry: undefined }]);
    assert.ok((pushes[0]?.output.length ?? 0) > 0);
    // Where the remote held each ref after the refusal: as the other run left it.
    for (const [ref, oid] of Object.entries(pushes[0]?.remoteAfter ?? {})) assert.equal(oid, afterSecond[ref] ?? null, ref);
    assert.equal(refused.report?.exitStatus, 'warning');
    assert.equal(refused.report?.code, 'state-moved');
    assert.match(refused.summary, /A state ref moved while this run was writing, so it recorded nothing/);
    assert.deepEqual(await refTips(), afterSecond);
    assert.equal([refused, second].filter((run) => run.report?.atomicPushRefused).length, 1);

    await assertSettled(['Findings, edited in Linear.', 'Second paragraph, edited in git.']);
  });

  it('L4-01: two runs started together both end cleanly, and the next run converges', async (t) => {
    const { startRun, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    const both = await Promise.all([startRun(), startRun()]);
    const ended = await Promise.all(both.map((run) => run.ended));
    for (const run of ended) {
      assert.ok(run.code === 0 || run.code === INCOMPLETE_EXIT_CODE, run.stderr);
      assert.equal(run.report?.partialRefUpdates, 0, run.stderr);
      if (run.code === INCOMPLETE_EXIT_CODE) assert.equal(run.report?.atomicPushRefused, true, run.stderr);
    }
    await assertSettled(['Findings, edited in Linear.', 'Second paragraph, edited in git.']);
  });

  it('L4-01: a run whose new pull request loses to one the other run opened meanwhile uses that one', async (t) => {
    const { world, server, startRun, sync, remoteRef, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    // The first run pushes the sync branch and finds no pull request; that answer reaches it only once the second run,
    // started meanwhile from that branch, has opened one. Its own request to open one then comes second.
    // With no sync branch yet, the first run's only look for the pull request is the one right before it opens it.
    assert.equal(await remoteRef('refs/heads/mdbisync/linear'), null);
    const { promise: found, resolve: listed } = Promise.withResolvers<void>();
    let held = false;
    let secondEnded = false;
    /** Whether the held answer went out once the second run had opened the pull request. */
    let releasedAfterOpen = false;
    let refused = 0;
    server.hold = async (method, path, text) => {
      if (method === 'POST' && path === '/github/repos/owner/repo/pulls' && text.includes('A pull request already exists')) refused += 1;
      if (held || method !== 'GET' || !path.startsWith('/github/repos/owner/repo/pulls?') || !path.includes('head=owner%3Amdbisync%2Flinear&') || text !== '[]') return;
      held = true;
      listed();
      const until = Date.now() + RUN_TIMEOUT_MS / 4;
      while (world.github.pullRequests.length === 0 && !secondEnded && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      releasedAfterOpen = world.github.pullRequests.length > 0;
    };
    const first = await startRun();
    await Promise.race([found, first.ended]);
    if (!held) assert.fail(`the first run did not look for the pull request: ${(await first.ended).stderr}`);
    const second = await sync().finally(() => (secondEnded = true));
    const late = await first.ended;
    delete server.hold;
    assert.ok(releasedAfterOpen, `the second run did not open the pull request while the first waited: ${second.stderr}`);
    assert.equal(second.report?.pullRequest?.pullRequest?.opened, true, second.stderr);
    assert.equal(refused, 1, 'the first run did not try to open a second pull request');
    assert.equal(world.github.pullRequests.length, 1);

    // GitHub refused the late run's pull request as a duplicate: it takes the open one instead of failing.
    assert.equal(late.report?.pullRequest?.code, undefined, late.stderr);
    assert.deepEqual(late.report?.pullRequest?.pullRequest, { number: 1, url: 'https://github.test/owner/repo/pull/1', opened: false });
    // Their write steps still meet each other's records, as in two runs started together.
    for (const run of [second, late]) {
      assert.ok(run.code === 0 || run.code === INCOMPLETE_EXIT_CODE, run.stderr);
      assert.equal(run.report?.partialRefUpdates, 0, run.stderr);
      if (run.code === INCOMPLETE_EXIT_CODE) assert.equal(run.report?.atomicPushRefused, true, run.stderr);
    }
    await assertSettled(['Findings, edited in Linear.', 'Second paragraph, edited in git.']);
  });

  it('L4-02: a document edited in Linear while the run waits to write is skipped; the record is an ordinary commit and the next run merges the edit', async (t) => {
    const { fixture, startRun, reached, rev, documentOf, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    // Another document the run does write, so it records what it did.
    await editInGit(REVIEW, 'Findings of the review.', 'Findings, revised in git.');
    const linearBefore = await rev('refs/mdbisync/linear');
    const running = await startRun('before-write');
    await reached(running, 'before-write');
    await editInLinear(NOTES, 'First paragraph.', 'First paragraph, typed in Linear meanwhile.');
    running.hooks.resume('before-write');
    const run = await running.ended;

    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.report?.skippedConcurrentDocument, true);
    assert.deepEqual(run.report?.sync?.skipped, [{ path: NOTES, reason: 'edited-in-linear' }]);
    assert.deepEqual(run.report?.sync?.updated, [REVIEW]);
    assert.equal(run.report?.record?.kind, 'ordinary');
    assert.equal(run.report?.record?.hasTrackedParent, false);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), PARTIAL_RECORD_MESSAGE);
    assert.deepEqual((await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@'])).split('\n'), [linearBefore]);
    // Her edit stays in Linear: nothing overwrote it.
    assert.match((await documentOf(NOTES)).content ?? '', /typed in Linear meanwhile/);

    await assertSettled(['First paragraph, typed in Linear meanwhile.', 'Second paragraph, edited in git.', 'Findings, revised in git.']);
    assert.equal(await fixture.remote.text(['show', '-s', '--format=%s', 'refs/mdbisync/linear']), MERGE_RECORD_MESSAGE);
  });

  it('L4-19: a document edited in Linear again while the run waits for its sync pull request is skipped; the next run writes its git change, and its sync pull request diff still lists what the tracked branch holds', async (t) => {
    const { fixture, world, startRun, reached, rev, remoteRef, documentOf, editInLinear, editInGit, assertSettled } = await scenario(t);
    // A Linear edit to the document goes to the sync pull request; git changes it and another document meanwhile.
    await editInLinear(NOTES, 'First paragraph.', 'First paragraph, edited in Linear.');
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    await editInGit(REVIEW, 'Findings of the review.', 'Findings, revised in git.');
    // A grace period, so the run waits for its new sync pull request's checks and merges it, as a workflow run does.
    const running = await startRun('after-capture-push-before-pr', { MDBISYNC_MERGE_GRACE_SECONDS: '60' });
    await reached(running, 'after-capture-push-before-pr');
    // The second Linear edit lands while the run waits for its sync pull request.
    await editInLinear(NOTES, 'First paragraph, edited in Linear.', 'First paragraph, edited in Linear again.');
    running.hooks.resume('after-capture-push-before-pr');
    // The pull request's check passes once the run has opened it.
    while (world.github.pullRequests.length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    const pending = await remoteRef('refs/heads/mdbisync/linear');
    assert.ok(pending !== null, 'the run pushed its sync branch');
    world.github.checks?.set(pending, [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    const run = await running.ended;

    assert.equal(run.code, 0, run.stderr);
    assert.notEqual(run.report?.pullRequest?.merged ?? null, null, 'the run merges its sync pull request');
    assert.deepEqual(run.report?.sync?.skipped, [{ path: NOTES, reason: 'edited-in-linear' }]);
    assert.deepEqual(run.report?.sync?.updated, [REVIEW]);
    assert.equal(run.report?.record?.kind, 'ordinary');
    assert.equal(run.report?.record?.hasTrackedParent, false);
    // Linear still lacks the git change; the edit typed during the wait stays.
    const after = (await documentOf(NOTES)).content ?? '';
    assert.match(after, /edited in Linear again/);
    assert.doesNotMatch(after, /edited in git/);

    // The next run captures that edit; its sync pull request, compared with the tracked branch as GitHub
    // shows it (from their merge base), also lists the other document, which the tracked branch already holds.
    const tracked = await rev('refs/heads/main');
    const next = await startRun('after-capture-push-before-pr');
    await reached(next, 'after-capture-push-before-pr');
    const head = await rev('refs/mdbisync/linear');
    const base = await fixture.remote.text(['merge-base', tracked, head]);
    const listed = (await fixture.remote.text(['diff', '--name-only', base, head])).split('\n').filter(Boolean).sort();
    assert.deepEqual(listed, [REVIEW, NOTES].sort());
    assert.equal(await fixture.remote.text(['diff', tracked, head, '--', REVIEW]), '', 'the tracked branch already holds the other document');
    next.hooks.resume('after-capture-push-before-pr');
    const second = await next.ended;
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.report?.sync?.updated, [NOTES]);
    assert.match((await documentOf(NOTES)).content ?? '', /edited in git/);

    // Its sync pull request carries the edit typed during the wait; it merges once its check passes.
    world.github.checks?.set(await rev('refs/heads/mdbisync/linear'), [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    await assertSettled(['First paragraph, edited in Linear again.', 'Second paragraph, edited in git.', 'Findings, revised in git.']);
  });

  it('L4-03: an edit inside the window between re-read and write is overwritten; the run reports the window', async (t: TestContext) => {
    const { startRun, sync, reached, show, documentOf, editInLinear, editInGit, assertSettled } = await scenario(t);
    // The window without a pause: what a run leaves to chance.
    await editInGit(REVIEW, 'Findings of the review.', 'Findings, revised in git.');
    const natural = await sync();
    assert.equal(natural.code, 0, natural.stderr);
    const naturalWindow = natural.report?.rereadWindowMs;
    assert.equal(typeof naturalWindow, 'number');

    // Edits typed while the run is held inside the window.
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    const running = await startRun('after-reread-before-write');
    await reached(running, 'after-reread-before-write');
    const heldFrom = performance.now();
    // Each edit adds its own paragraph and keeps the earlier ones: twenty edits that should all survive.
    const tokens = Array.from({ length: 20 }, (_, index) => `Typed in the window (${index}).`);
    for (const token of tokens) await editInLinear(NOTES, 'First paragraph.', `First paragraph.\n\n${token}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    running.hooks.resume('after-reread-before-write');
    const heldMs = performance.now() - heldFrom;
    const run = await running.ended;
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.report?.skippedConcurrentDocument, false);
    assert.deepEqual(run.report?.sync?.updated, [NOTES]);
    const window = run.report?.rereadWindowMs ?? 0;
    assert.ok(window >= heldMs - 1, `the reported window ${window} ms is shorter than the ${Math.round(heldMs)} ms the run was held`);

    await assertSettled(['Second paragraph, edited in git.']);
    const tracked = await show(`refs/heads/main:${NOTES}`);
    const linearText = (await documentOf(NOTES)).content ?? '';
    const lost = tokens.filter((token) => !tracked.includes(token) && !linearText.includes(token));
    const metrics = { raceWindowMs: Math.round(heldMs), engineWindowMs: window, naturalWindowMs: naturalWindow, raceOutcome: lost.length === 0 ? 'no-loss' : 'edits-lost', lostEditCount: lost.length };
    t.diagnostic(`L4-03 metrics: ${JSON.stringify(metrics)}`);
    // Linear takes the write without a version and this fake replaces the whole text, so every edit typed in the window is
    // lost: the accepted risk of the window. Live Linear merges a write into its stored text and may keep them.
    assert.equal(metrics.lostEditCount, tokens.length);
  });

  it('L4-03: a write retried after a rate limit counts its wait in the reported window', async (t) => {
    const { server, sync, editInGit } = await scenario(t);
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    // The first write is answered with a rate limit and a short Retry-After; the client waits and sends it again.
    let limited = false;
    server.fault = (body) => {
      if (limited || !body.includes('UpdateDocument')) return undefined;
      limited = true;
      return new Response(JSON.stringify({ errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
      });
    };
    const run = await sync();
    delete server.fault;
    assert.equal(run.code, 0, run.stderr);
    assert.ok(limited, 'the write was not rate limited');
    assert.deepEqual(run.report?.sync?.updated, [NOTES]);
    const window = run.report?.rereadWindowMs ?? 0;
    assert.ok(window >= 1000, `the reported window ${window} ms leaves out the one-second retry`);
  });

  it('L4-04: a run killed between write and record heals: the next capture takes the written documents equal to the tracked branch, and they add nothing to the pull request', async (t) => {
    const { startRun, reached, rev, show, body, documentOf, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    const gitEdit = await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    const running = await startRun('after-write-before-record');
    await reached(running, 'after-write-before-record');
    const capturedTip = await rev('refs/mdbisync/linear');
    running.kill();
    const killed = await running.ended;
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(killed.report, null);
    // Written to Linear, not recorded.
    assert.equal((await documentOf(NOTES)).content, body(await show(`${gitEdit}:${NOTES}`)));
    assert.equal(await rev('refs/mdbisync/linear'), capturedTip);

    const [next] = await assertSettled(['Findings, edited in Linear.', 'Second paragraph, edited in git.']);
    assert.ok(next?.report?.capture?.changed.includes(NOTES), 'the next capture did not take the written document');
    assert.equal(body(await show(`refs/mdbisync/linear:${NOTES}`)), body(await show(`${gitEdit}:${NOTES}`)));
    assert.deepEqual(next?.report?.sync?.updated, []);
    // The sync pull request carries only the Linear edit.
    for (const run of [next]) assert.ok(!(run?.report?.pullRequest?.paths ?? []).includes(NOTES), 'the written document reached the pull request');
  });

  it('L4-05: a run killed after its capture push and before the pull request: the next run opens the pull request', async (t) => {
    const { world, startRun, reached, show, editInLinear, editInGit, assertSettled } = await scenario(t);
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    await editInGit(NOTES, 'Second paragraph.', 'Second paragraph, edited in git.');
    const running = await startRun('after-capture-push-before-pr');
    await reached(running, 'after-capture-push-before-pr');
    running.kill();
    const killed = await running.ended;
    assert.equal(killed.signal, 'SIGKILL');
    assert.match(await show(`refs/mdbisync/linear:${REVIEW}`), /edited in Linear/);
    assert.deepEqual(world.github.pullRequests, []);

    const [next] = await assertSettled(['Findings, edited in Linear.', 'Second paragraph, edited in git.']);
    assert.equal(next?.report?.pullRequest?.pullRequest?.opened, true);
    assert.deepEqual(next?.report?.pullRequest?.paths, [REVIEW]);
    assert.equal(world.github.pullRequests.length, 1);
  });

  it('L5-34: a run killed after deciding a suspension and before its push publishes none of it; the next run suspends the whole batch once', async (t) => {
    const { world, startRun, reached, sync, rev, remoteRef, ids, documentOf, editInLinear, assertSettled } = await scenario(t);
    // GitHub shows a pull request's head as its branch on the remote, so the run can close the set-aside normal one.
    world.github.pullRequestHead = async (pr) => (await remoteRef(`refs/heads/${pr.head}`)) ?? '';
    await editInLinear(REVIEW, 'Findings of the review.', 'Findings, edited in Linear.');
    const opened = await sync();
    assert.equal(opened.code, 0, opened.stderr);
    const failed = await rev('refs/heads/mdbisync/linear');
    world.github.checks?.set(failed, [{ name: 'format', status: 'completed', conclusion: 'failure' }]);
    const held = await documentOf(REVIEW);
    const own = { icon: held.icon ?? null, color: held.color ?? null };
    const comments = () => [...world.linear.comments.values()].filter((comment) => comment.documentContentId === `content-${held.id}`);
    const episodes = async () => Object.entries(await ids()).filter(([, entry]) => 'suspended' in entry).map(([path]) => path);
    const before = { ids: await remoteRef('refs/mdbisync/ids'), linear: await remoteRef('refs/mdbisync/linear') };

    const running = await startRun('before-suspension-push');
    await reached(running, 'before-suspension-push');
    running.kill();
    const killed = await running.ended;
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(killed.report, null);
    // Nothing of the suspension is published: no suspended branch, no episodes, the failed batch still on the sync
    // branch with its pull request open, and no mark or comment in Linear.
    assert.equal(await remoteRef('refs/heads/mdbisync/suspended'), null);
    assert.equal(await rev('refs/heads/mdbisync/linear'), failed);
    assert.deepEqual({ ids: await remoteRef('refs/mdbisync/ids'), linear: await remoteRef('refs/mdbisync/linear') }, before);
    assert.deepEqual(await episodes(), []);
    assert.deepEqual(world.github.pullRequests.map((pr) => [pr.head, pr.state]), [['mdbisync/linear', 'open']]);
    const untouched = await documentOf(REVIEW);
    assert.deepEqual({ icon: untouched.icon ?? null, color: untouched.color ?? null }, own);
    assert.deepEqual(comments(), []);

    // The next run publishes the whole suspension and its one comment.
    const rerun = await sync();
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.deepEqual(rerun.report?.pullRequest?.suspended?.paths, [REVIEW]);
    assert.equal(rerun.hooks.reached('before-suspension-push'), 1);
    assert.notEqual(await remoteRef('refs/heads/mdbisync/suspended'), null);
    assert.deepEqual(await episodes(), [REVIEW]);
    assert.deepEqual(rerun.report?.pullRequest?.holdMarks?.set, [REVIEW]);
    assert.equal(comments().length, 1);
    // The failed batch is set aside on the sync branch in the same push and its pull request closed.
    assert.equal(await rev('refs/heads/mdbisync/linear^{tree}'), await rev('refs/heads/main^{tree}'));
    assert.equal(world.github.pullRequests[0]?.state, 'closed');

    // A green suspended head releases the lane; the comment stays the only one.
    world.github.checks?.set(await rev('refs/heads/mdbisync/suspended'), [{ name: 'format', status: 'completed', conclusion: 'success' }]);
    const released = await sync();
    assert.equal(released.code, 0, released.stderr);
    assert.ok(released.report?.pullRequest?.suspended?.released, JSON.stringify(released.report?.pullRequest?.suspended));
    await assertSettled(['Findings, edited in Linear.']);
    assert.equal(comments().length, 1);
    assert.equal(comments()[0]?.resolved, true);
    assert.deepEqual(await episodes(), []);
  });

  it('L5-20: on a converged setup a run killed where the token scenario kills it leaves its token, and post revokes it', async (t) => {
    const { fixture, world, server, env, startRun, reached, settle } = await scenario(t);
    // The precondition of the scenario: a sync with nothing to write still reaches the checkpoint, never before-write.
    const idle = (await settle()).at(-1)!;
    assert.equal(idle.hooks.reached(KILLED_RUN_CHECKPOINT), 1);
    assert.equal(idle.hooks.reached('before-write'), 0);
    assert.equal(world.minted, world.revoked, 'a run that ends revokes its token');

    const running = await startRun(KILLED_RUN_CHECKPOINT);
    await reached(running, KILLED_RUN_CHECKPOINT);
    running.kill();
    const killed = await running.ended;
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(world.minted - world.revoked, 1, 'the killed run leaves one token');

    const output = await cleanupKilledTokens(['fake-token'], { cwd: fixture.root, env: env('post', server.url), linearUrl: `${server.url}/linear`, retryDelayMs: 0 });
    assert.match(output, /revoked the run's Linear token/);
    assert.equal(world.minted - world.revoked, 0, 'post revoked the killed run\'s token');

    // Killed with nothing to write, the run left the sides as they were.
    const [next] = await settle();
    assert.equal(next?.report?.changed, false);
    assert.equal(world.minted, world.revoked);
  });

  it('a document an interrupted run created and a person then edited is not overwritten by a run that adopts it; the next run takes the edit in', async (t) => {
    const { world, person, personDir, personCommits, startRun, reached, show, ids, body, assertSettled } = await scenario(t);
    const path = 'eng/notes/draft.md';
    await person.run(['pull', '--quiet', '--ff-only']);
    await writeFile(join(personDir, path), `# Draft\n\nA new page from git. ${CANARY}`);
    await person.run(['add', path]);
    await person.run(['commit', '--quiet', '-m', 'Add a page']);
    await person.run(['push', '--quiet', 'origin', 'HEAD:main']);
    personCommits.push(await person.text(['rev-parse', 'HEAD']));
    // The recovering run has captured Linear before the interrupted run creates the document, so its capture never saw it.
    const recovering = await startRun('after-capture-push-before-pr');
    await reached(recovering, 'after-capture-push-before-pr');
    const interrupted = await startRun('document-created-before-ids-push');
    await reached(interrupted, 'document-created-before-ids-push');
    interrupted.kill();
    assert.equal((await interrupted.ended).signal, 'SIGKILL');
    const created = world.linear.documents.filter((document) => document.title === 'draft' && document.trashed !== true);
    assert.equal(created.length, 1, 'the interrupted run created the document');
    const orphan = created[0] as FakeDocument;
    assert.equal((await ids())[path], undefined, 'its id is not recorded');
    // A person edits the new document in Linear before the recovering run reads it again.
    orphan.content = (orphan.content ?? '').replace('A new page from git.', 'A new page, typed in Linear.');
    touch(orphan);
    const writesBefore = world.writes.length;
    recovering.hooks.resume('after-capture-push-before-pr');
    const run = await recovering.ended;

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.report?.sync?.adopted, []);
    assert.deepEqual(run.report?.sync?.created, []);
    assert.deepEqual(run.report?.sync?.skipped, [{ path, reason: 'edited-in-linear' }]);
    assert.equal(run.report?.skippedConcurrentDocument, true);
    assert.deepEqual(world.writes.slice(writesBefore).filter((write) => /Document/.test(write)), [], 'the run wrote a document');
    assert.match(orphan.content ?? '', /typed in Linear/);

    await assertSettled([]);
    // Created once, and both versions reach the tracked branch and Linear: none is lost and the conflict is shown.
    assert.deepEqual(world.linear.documents.filter((document) => document.title === 'draft' && document.trashed !== true).map((document) => document.id), [orphan.id]);
    assert.equal((await ids())[path]?.id, orphan.id);
    const tracked = await show(`refs/heads/main:${path}`);
    for (const text of [tracked, orphan.content ?? '']) {
      assert.match(text, /A new page, typed in Linear\./);
      assert.match(text, /A new page from git\./);
    }
    assert.equal(orphan.content, body(tracked));
  });

  it('L4-06: a push to the tracked branch during a run: the record merges the commit the run took in, and the next run takes the new one', async (t) => {
    const { fixture, startRun, reached, rev, documentOf, editInGit, assertSettled } = await scenario(t);
    const first = await editInGit(NOTES, 'First paragraph.', 'First paragraph, edited in git.');
    const linearBefore = await rev('refs/mdbisync/linear');
    const running = await startRun('after-local-merge-before-record');
    await reached(running, 'after-local-merge-before-record');
    const second = await editInGit(REVIEW, 'Findings of the review.', 'Findings, pushed during the run.');
    running.hooks.resume('after-local-merge-before-record');
    const run = await running.ended;

    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.report?.capturedTrackedTip, first);
    assert.equal(run.report?.record?.kind, 'merge');
    assert.deepEqual((await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear^@'])).split('\n'), [linearBefore, first]);
    assert.deepEqual(run.report?.sync?.updated, [NOTES]);
    assert.match((await documentOf(REVIEW)).content ?? '', /Findings of the review/);

    const [next] = await assertSettled(['First paragraph, edited in git.', 'Findings, pushed during the run.']);
    assert.equal(next?.report?.capturedTrackedTip, second);
    assert.deepEqual(next?.report?.sync?.updated, [REVIEW]);
  });
});

/** Serves the fake world over HTTP for engine processes: `/github/...` and `/linear/...`. */
const serve = (world: FakeWorld): Promise<Served> => serveFakes(fakeFetch(world));

it('the fake server logs request failures as a single escaped line', async (t) => {
  const server = await serve(fakeWorld());
  const logged = t.mock.method(console, 'error', () => {});
  server.fault = () => { throw new Error('failed\r\nforged log entry'); };
  try {
    const response = await fetch(`${server.url}/github/test`);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Request failed');
    assert.equal(logged.mock.callCount(), 1);
    const [line] = logged.mock.calls[0]!.arguments as unknown as [string];
    assert.doesNotMatch(line, /[\r\n]/);
    assert.match(JSON.parse(line) as string, /failed\r\nforged log entry/);
  } finally {
    logged.mock.restore();
    await server.close();
  }
});
