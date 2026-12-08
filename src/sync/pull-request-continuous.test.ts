// Continuous editing across runs: a person edits one document in Linear, in git and in Linear again while sync runs
// come and go, and a run or a person merges the previous sync pull request in the middle of it. GitHub here merges by
// its own rules: a head with more than one merge base against the tracked branch is conflicting, and no pull request
// checks run on it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MARKERS } from '../merge/index.ts';
import { MARKS } from './marks.ts';
import { pullRequestHarness, CANARY, SYNC_BRANCH } from './pull-request-test-helpers.ts';

describe('sync: continuous editing across runs', () => {
  const h = pullRequestHarness();
  const { sync, rev, show, documentOf, editInLinear, openPullRequests, gitEdit, isAncestorOn, editRef, mergeOnRemote, mergeBases, githubCi, WITH_CI, finishChecks } = h;
  const PATH = 'eng/backend/notes.md';
  // Three paragraphs: Linear edits the first, git the last, so the two merge cleanly.
  const linearText = (first: string) => `# Notes\n\n${first}\n\nMiddle paragraph.\n\nLast paragraph. ${CANARY}`;

  /** The open sync pull request's head shares exactly one merge base with the tracked branch, so GitHub can merge it. */
  async function assertOneMergeBase(when: string) {
    if (openPullRequests().length === 0) return;
    const bases = await mergeBases(await rev(SYNC_BRANCH));
    assert.equal(bases.length, 1, `${when}: the sync pull request's head has ${bases.length} merge bases with the tracked branch`);
  }

  /** One run with CI, which must succeed and leave a head GitHub can merge. */
  async function run(when = 'a run') {
    const result = await sync(WITH_CI);
    assert.equal(result.result.exitCode, 0, result.result.stderr);
    await assertOneMergeBase(when);
    return result;
  }

  /** Runs, with CI finishing between them, until no pull request is open and a run changes nothing. */
  async function drain(limit = 6) {
    for (let attempt = 0; attempt < limit; attempt += 1) {
      await finishChecks();
      const result = await run(`drain run ${attempt + 1}`);
      if (openPullRequests().length === 0 && result.report.changed === false) return;
    }
    assert.fail(`the sync pull request did not merge in ${limit} runs`);
  }

  async function assertBothSidesEqual(...texts: string[]) {
    const tracked = await show(`refs/heads/main:${PATH}`);
    for (const text of texts) assert.ok(tracked.includes(text), `the tracked branch lost "${text}"`);
    assert.equal((await documentOf(PATH)).content, tracked.slice(tracked.indexOf('# ')).trimEnd());
    assert.ok(h.world.github.pullRequests.every((pr) => pr.merged), 'a sync pull request was left unmerged');
  }

  /** The document in three paragraphs on both sides, with no pull request open, in a repository with CI. */
  async function threeParagraphs() {
    githubCi();
    await editInLinear(PATH, linearText('First paragraph.'));
    await drain();
  }

  /** A person merges the open sync pull request on GitHub at its current head. */
  async function mergeByHand() {
    const pr = openPullRequests()[0];
    assert.ok(pr !== undefined, 'no sync pull request is open');
    const merge = await mergeOnRemote(pr, await rev(SYNC_BRANCH));
    if (!('sha' in merge)) return merge;
    Object.assign(pr, { state: 'closed', merged: true, mergeCommit: merge.sha });
    return merge;
  }

  it('the fake GitHub refuses a head with two merge bases and runs no checks on it', async () => {
    githubCi();
    await editInLinear(PATH, linearText('Linear one.'));
    await sync(WITH_CI);
    const older = await rev(SYNC_BRANCH);
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('Last paragraph.', 'Last paragraph, edited in git.'));
    const gitEdited = await rev('refs/heads/main');
    assert.ok('sha' in await mergeByHand());
    // A commit on the merged head that also takes in the git edit, without the merge: a criss-cross.
    const both = (await show(`${older}:${PATH}`)).replace('Last paragraph.', 'Last paragraph, edited in git.');
    const crossed = await editRef(SYNC_BRANCH, PATH, both, 'Edit', gitEdited);
    assert.equal((await mergeBases(crossed)).length, 2);
    assert.deepEqual(await mergeOnRemote({ head: 'mdbisync/linear', base: 'main', number: 9 }, crossed), { status: 405, message: 'Pull Request has merge conflicts' });
    assert.equal(await h.world.github.ci?.(crossed), undefined);
    assert.deepEqual(await h.world.github.ci?.(gitEdited), [{ name: 'ci', status: 'in_progress' }]);
  });

  it('takes in its own merge, so the pull request after a Linear, git and Linear edit merges', async () => {
    await threeParagraphs();
    await editInLinear(PATH, linearText('Linear one.'));
    const opened = await run();
    assert.equal(opened.report.pullRequest?.pullRequest?.opened, true);
    const first = await rev(SYNC_BRANCH);
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('Last paragraph.', 'Last paragraph, edited in git.'));
    await finishChecks();
    // The next Linear edit lands while the run merges the head whose checks passed.
    await editInLinear(PATH, linearText('Linear one. Linear two.'));
    const merging = await run('the run that merges');
    const merged = merging.report.pullRequest?.merged;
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
    assert.ok('sha' in await mergeByHand());
    h.syncValues.push(older);
    // A later Linear edit on top of the older head, with the git edit taken in.
    const both = (await show(`${older}:${PATH}`)).replace('Linear one.', 'Linear one. Linear two.').replace('Last paragraph.', 'Last paragraph, edited in git.');
    await editRef(SYNC_BRANCH, PATH, both, 'Edit', gitEdited);
    assert.equal((await mergeBases(await rev(SYNC_BRANCH))).length, 2, 'the branch is not in the criss-cross state');
    await drain();
    await assertBothSidesEqual('Linear two.', 'edited in git');
  });

  it('a person merges the sync pull request by hand while the tracked branch has a newer git commit, then edits in Linear', async () => {
    await threeParagraphs();
    await editInLinear(PATH, linearText('Linear one.'));
    await run();
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('Last paragraph.', 'Last paragraph, edited in git.'));
    await finishChecks();
    const merge = await mergeByHand();
    assert.ok('sha' in merge, JSON.stringify(merge));
    await editInLinear(PATH, linearText('Linear one. Linear two.'));
    const next = await run('the run after the hand merge');
    assert.ok(await isAncestorOn(merge.sha, 'refs/mdbisync/linear'), "Linear's state did not take in the person's merge");
    assert.equal(next.report.pullRequest?.pullRequest?.opened, true, 'the Linear edit opened no new pull request');
    await drain();
    assert.equal(h.world.github.pullRequests.length, 3);
    await assertBothSidesEqual('Linear two.', 'edited in git');
  });

  it('the Linear, git and Linear sequence with the git edit in the same paragraph: markers reach both sides once, then a resolution clears the mark', async () => {
    await threeParagraphs();
    await editInLinear(PATH, linearText('Linear one.'));
    await run();
    const tracked = await show(`refs/heads/main:${PATH}`);
    await gitEdit(PATH, tracked.replace('First paragraph.', 'Edited in git.'));
    await finishChecks();
    await editInLinear(PATH, linearText('Linear one. Linear two.'));
    await run('the run after the conflicting git edit');
    await drain();
    const conflicted = await show(`refs/heads/main:${PATH}`);
    h.assertOneConflict(conflicted, 'Edited in git.', 'Linear one. Linear two.');
    const document = await documentOf(PATH);
    assert.equal(document.content, conflicted.slice(conflicted.indexOf('# ')).trimEnd(), 'Linear and the tracked branch differ');
    assert.deepEqual({ icon: document.icon, color: document.color }, MARKS.conflict);
    // A person resolves the conflict in Linear.
    await editInLinear(PATH, linearText('Edited in git. Linear one. Linear two.'));
    await drain();
    await assertBothSidesEqual('Edited in git. Linear one. Linear two.');
    assert.ok(!(await show(`refs/heads/main:${PATH}`)).includes(MARKERS.git), 'markers stayed after the resolution');
    const resolved = await documentOf(PATH);
    assert.notDeepEqual({ icon: resolved.icon, color: resolved.color }, MARKS.conflict, 'the conflict mark stayed after the resolution');
  });

  describe('random interleaving', () => {
    /** A small seeded generator (mulberry32): the same seed gives the same sequence. */
    const generator = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    /** Seeds from `MDBISYNC_TEST_SEEDS` (comma-separated), to replay a failure; otherwise a fixed set. */
    const given = process.env.MDBISYNC_TEST_SEEDS?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
    for (const entry of given) if (!/^\d+$/.test(entry)) throw new Error(`MDBISYNC_TEST_SEEDS holds "${entry}", not a seed (a whole number)`);
    const seeds = given.length > 0 ? given.map(Number) : Array.from({ length: 6 }, (_, i) => i + 1);
    const STEPS = 14;
    /** Appends `word` to paragraph `index` (negative from the end) of `text`. */
    const append = (text: string, index: number, word: string) => {
      const paragraphs = text.split('\n\n');
      const at = index < 0 ? paragraphs.length + index : index;
      paragraphs[at] = paragraphs[at]!.replace(/(\S)(\s*)$/, `$1 ${word}$2`);
      return paragraphs.join('\n\n');
    };

    for (const seed of seeds) {
      it(`seed ${seed}: Linear edits, git edits, runs, finished checks and a person's merges keep one merge base and converge`, async () => {
        await threeParagraphs();
        const random = generator(seed);
        const trace: string[] = [];
        const words: string[] = [];
        try {
          for (let step = 0; step < STEPS; step += 1) {
            const pick = random();
            if (pick < 0.25) {
              const word = `linear${step}`;
              // A person edits the first paragraph of what Linear shows; the canary stays in the last.
              await editInLinear(PATH, append((await documentOf(PATH)).content ?? '', 1, word));
              words.push(word);
              trace.push(`Linear edit ${word}`);
            } else if (pick < 0.45) {
              const word = `git${step}`;
              await gitEdit(PATH, append(await show(`refs/heads/main:${PATH}`), -1, word));
              words.push(word);
              trace.push(`git edit ${word}`);
            } else if (pick < 0.6) {
              await finishChecks();
              trace.push('checks finish');
            } else if (pick < 0.68) {
              if (openPullRequests().length === 0) continue;
              const merge = await mergeByHand();
              trace.push(`person merges: ${'sha' in merge ? 'merged' : `refused ${merge.status}`}`);
            } else {
              trace.push('run');
              await run(`step ${step}`);
            }
          }
          trace.push('drain');
          await drain(10);
          await assertBothSidesEqual(...words);
        } catch (error) {
          const replay = `seed ${seed} (replay with MDBISYNC_TEST_SEEDS=${seed}); steps: ${trace.join(', ')}`;
          throw Object.assign(error as Error, { message: `${replay}\n${(error as Error).message}`, stack: `${replay}\n${(error as Error).stack}` });
        }
      });
    }
  });
});
