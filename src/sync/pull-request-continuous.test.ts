// Continuous editing across runs: a person edits one document in Linear, in git and in Linear again while sync runs
// come and go, and a run merges the previous sync pull request in the middle of it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fakeFetch } from '../setup/test-helpers.ts';
import { pullRequestHarness, CANARY, SYNC_BRANCH } from './pull-request-test-helpers.ts';

describe('sync: continuous editing across runs', () => {
  const h = pullRequestHarness();
  const { sync, rev, show, documentOf, editInLinear, checksOn, openPullRequests, gitEdit, isAncestorOn, editRef, mergeOnRemote } = h;
  const PATH = 'eng/backend/notes.md';
  // Three paragraphs: Linear edits the first, git the last, so the two merge cleanly.
  const linearText = (first: string) => `# Notes\n\n${first}\n\nMiddle paragraph.\n\nLast paragraph. ${CANARY}`;
  // The repository has CI: a head merges only once its check passed.
  const WITH_CI = { MDBISYNC_MERGE_WITHOUT_CHECKS: 'false', MDBISYNC_MERGE_GRACE_SECONDS: '20' };

  const mergeBases = async (head: string) => (await h.fixture.remote.text(['merge-base', '--all', 'refs/heads/main', head])).split('\n').filter(Boolean);

  /**
   * GitHub as a real repository met it: a head with more than one merge base against the tracked branch is a conflict there,
   * though git merges it. GitHub then refuses the merge and runs no pull request checks on it.
   */
  function githubWithCriss() {
    const transport = fakeFetch(h.world);
    h.fetchOverride = async (input, init) => {
      const match = String(input).match(/\/commits\/([0-9a-f]+)\/check-runs/);
      if (match && !h.world.github.checks?.has(match[1]!) && (await mergeBases(match[1]!)).length === 1) {
        checksOn(match[1]!, [{ name: 'ci', status: 'in_progress' }]);
      }
      return transport(input, init);
    };
    h.overrideKeepsWritesCheck = true;
    h.world.github.merge = async (pr, sha) => (await mergeBases(sha)).length > 1 ? { status: 405, message: 'Pull Request has merge conflicts' } : mergeOnRemote(pr, sha);
  }

  /** CI finishes on the open pull request's head between runs. */
  async function finishChecks() {
    if (openPullRequests().length === 0) return;
    const head = await rev(SYNC_BRANCH);
    if (h.world.github.checks?.has(head)) checksOn(head, [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
  }

  /** Runs, with CI finishing between them, until no pull request is open and a run changes nothing. */
  async function drain(limit = 6) {
    for (let attempt = 0; attempt < limit; attempt += 1) {
      await finishChecks();
      const run = await sync(WITH_CI);
      assert.equal(run.result.exitCode, 0, run.result.stderr);
      if (openPullRequests().length === 0 && run.report.changed === false) return;
    }
    assert.fail(`the sync pull request did not merge in ${limit} runs`);
  }

  async function assertBothSidesEqual(...texts: string[]) {
    const tracked = await show(`refs/heads/main:${PATH}`);
    for (const text of texts) assert.ok(tracked.includes(text), `the tracked branch lost "${text}"`);
    assert.equal((await documentOf(PATH)).content, tracked.slice(tracked.indexOf('# ')).trimEnd());
    assert.ok(h.world.github.pullRequests.every((pr) => pr.merged), 'a sync pull request was left unmerged');
  }

  /** The document in three paragraphs on both sides, with no pull request open. */
  async function threeParagraphs() {
    githubWithCriss();
    await editInLinear(PATH, linearText('First paragraph.'));
    await drain();
  }

  it('takes in its own merge, so the pull request after a Linear, git and Linear edit merges', async () => {
    await threeParagraphs();
    await editInLinear(PATH, linearText('Linear one.'));
    const opened = await sync(WITH_CI);
    assert.equal(opened.report.pullRequest?.pullRequest?.opened, true);
    const first = await rev(SYNC_BRANCH);
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('Last paragraph.', 'Last paragraph, edited in git.'));
    await finishChecks();
    // The next Linear edit lands while the run merges the head whose checks passed.
    await editInLinear(PATH, linearText('Linear one. Linear two.'));
    const run = await sync(WITH_CI);
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    const merged = run.report.pullRequest?.merged;
    assert.ok(merged, 'the run did not merge the passed head');
    assert.equal((await h.fixture.remote.text(['show', '-s', '--format=%P', merged])).split(' ')[1], first);
    assert.ok(await isAncestorOn(merged, 'refs/mdbisync/linear'), "Linear's state took in the tracked branch from before the run's own merge");
    await drain();
    await assertBothSidesEqual('Linear two.', 'edited in git');
  });

  it('heals a sync branch that took in the tracked branch from before a merge of its older head', async () => {
    await threeParagraphs();
    await editInLinear(PATH, linearText('Linear one.'));
    await sync(WITH_CI);
    const older = await rev(SYNC_BRANCH);
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('Last paragraph.', 'Last paragraph, edited in git.'));
    const gitEdited = await rev('refs/heads/main');
    // The older head merges; the branch then holds that head and the git edit, as a run before this fix left it.
    const pr = openPullRequests()[0]!;
    const merge = await mergeOnRemote(pr, older);
    assert.ok('sha' in merge);
    Object.assign(pr, { state: 'closed', merged: true, mergeCommit: merge.sha });
    h.syncValues.push(older);
    // A later Linear edit on top of the older head, with the git edit taken in.
    const both = (await show(`${older}:${PATH}`)).replace('Linear one.', 'Linear one. Linear two.').replace('Last paragraph.', 'Last paragraph, edited in git.');
    await editRef(SYNC_BRANCH, PATH, both, 'Edit', gitEdited);
    assert.equal((await mergeBases(await rev(SYNC_BRANCH))).length, 2, 'the branch is not in the criss-cross state');
    await drain();
    await assertBothSidesEqual('Linear two.', 'edited in git');
  });
});
