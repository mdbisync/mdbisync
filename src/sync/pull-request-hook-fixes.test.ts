// CI's fixing hooks racing later Linear captures: a hook fix of Linear's earlier text is no person's edit, so the
// capture that changes the same lines wins without conflict markers, and the hooks format it again.

import assert from 'node:assert/strict';
import { MARKERS } from '../merge/index.ts';
import { MARKS } from './marks.ts';
import { fakeFetch } from '../setup/test-helpers.ts';
import { describe, it } from 'node:test';
import { pullRequestHarness, CANARY, SYNC_BRANCH } from './pull-request-test-helpers.ts';
import { HOOK_FIX_IDENTITY, HOOK_FIX_SUBJECT } from './fix-hooks.ts';

const PENDING = [{ name: 'ci', status: 'in_progress' as const }];
const PASSED = [{ name: 'ci', status: 'completed' as const, conclusion: 'success' as const }];

describe('sync: hook fixes racing Linear captures', () => {
  const h = pullRequestHarness();
  const { sync, rev, show, documentOf, editInLinear, checksOn, editRef, settle, isAncestorOn, openPullRequests } = h;
  const LIST = 'eng/notes/plan.md';
  /** The list as Linear exports it: numbered, without a final newline. The hooks' fix (end-of-file-fixer) adds one. */
  const list = (last: string) => `# Plan\n\n1. Write the outline\n2. Review the outline\n3. ${last} ${CANARY}`;
  const withFrontMatter = (body: string) => `---\nowner: example\n---\n\n${body}`;
  const hookFixed = (last: string) => `${withFrontMatter(list(last))}\n`;
  const HOOK_FIX = `${HOOK_FIX_SUBJECT}\n\nPre-commit-fix: end-of-file-fixer`;
  const PERSON = { name: 'Reviewer', email: 'reviewer@example.com' };

  const assertNoMarkers = (text: string | undefined, where: string) => {
    assert.ok(text !== undefined, `${where} holds no text`);
    assert.ok(!text.includes(MARKERS.git) && !text.includes(MARKERS.linear), `${where} holds conflict markers`);
  };

  /** The sequence of the race: a capture, the tracked branch taken in, the hooks' fix pushed on the capture, the next capture. */
  async function race(fix: { message: string; text: (last: string) => string; identity?: { name: string; email: string } }, person?: { message: string; text: string }) {
    await editInLinear(LIST, list('Share it'));
    const opened = await sync();
    assert.equal(opened.report.pullRequest?.pullRequest?.opened, true, JSON.stringify(opened.report.pullRequest));
    const captured = await rev(SYNC_BRANCH);
    // CI is still running on the capture, so the pull request stays open.
    checksOn(captured, PENDING);
    // Another pull request merged to the tracked branch; the sync takes it in.
    await editRef('refs/heads/main', 'combined/guide.md', `# Guide\n\nMerged elsewhere. ${CANARY}\n`);
    const takenIn = await sync();
    assert.equal(takenIn.result.exitCode, 0, takenIn.result.stderr);
    assert.match((await documentOf('combined/guide.md')).content ?? '', /Merged elsewhere/);
    // The hooks job of the capture's run pushes its fix on the capture.
    const fixed = await editRef(SYNC_BRANCH, LIST, fix.text('Share it'), fix.message, undefined, fix.identity ?? HOOK_FIX_IDENTITY);
    checksOn(fixed, PENDING);
    if (person !== undefined) checksOn(await editRef(SYNC_BRANCH, LIST, person.text, person.message), PENDING);
    // The person keeps typing in the same list item.
    await editInLinear(LIST, list('Share it today'));
    const merged = await sync();
    assert.equal(merged.result.exitCode, 0, merged.result.stderr);
    return { merged, fixed };
  }

  it('MDS-011-30: a hook fix on the sync branch yields to the next capture of the same lines: no markers, the edit reaches the tracked branch and Linear', async () => {
    const { merged, fixed } = await race({ message: HOOK_FIX, text: hookFixed });
    assert.deepEqual(merged.report.pullRequest?.marked, [], JSON.stringify(merged.report.pullRequest));
    assert.doesNotMatch(merged.summary, /conflict markers/);
    const head = await rev(SYNC_BRANCH);
    assert.ok(await isAncestorOn(fixed, SYNC_BRANCH), 'the sync branch lost the hook fix commit');
    const branch = await show(`${SYNC_BRANCH}:${LIST}`);
    assertNoMarkers(branch, 'the sync branch');
    assert.equal(branch, withFrontMatter(list('Share it today')), 'the capture did not win');

    // The hooks format the new text again, and the person types once more in the same lines.
    const refixed = await editRef(SYNC_BRANCH, LIST, hookFixed('Share it today'), HOOK_FIX, undefined, HOOK_FIX_IDENTITY);
    checksOn(refixed, PENDING);
    await editInLinear(LIST, list('Share it today with the team'));
    const again = await sync();
    assert.deepEqual(again.report.pullRequest?.marked, [], JSON.stringify(again.report.pullRequest));
    assert.ok(await isAncestorOn(head, SYNC_BRANCH));
    assertNoMarkers(await show(`${SYNC_BRANCH}:${LIST}`), 'the sync branch');

    // CI passes on the final head: the pull request merges and both sides converge on the person's text.
    checksOn(await rev(SYNC_BRANCH), PASSED);
    await settle();
    assert.equal(openPullRequests().length, 0);
    const tracked = await show(`refs/heads/main:${LIST}`);
    assertNoMarkers(tracked, 'the tracked branch');
    assert.match(tracked, /Share it today with the team/);
    assert.match(tracked, /^---\nowner: example\n---\n/, 'front matter was lost');
    const document = await documentOf(LIST);
    assertNoMarkers(document.content, 'Linear');
    assert.equal(document.content, tracked.slice(tracked.indexOf('# ')), 'Linear and the tracked branch differ (I1)');
    assert.notDeepEqual({ icon: document.icon, color: document.color }, MARKS.conflict);
  });

  it('MDS-011-30: a fix commit of an older workflow, without trailers, yields too', async () => {
    const { merged } = await race({ message: HOOK_FIX_SUBJECT, text: hookFixed });
    assert.deepEqual(merged.report.pullRequest?.marked, []);
    assert.equal(await show(`${SYNC_BRANCH}:${LIST}`), withFrontMatter(list('Share it today')));
  });

  const REVIEWED = `${withFrontMatter(list('Share it with the reviewer'))}\n`;

  it('MDS-011-30: a person\'s edit of the same lines on the sync branch still gets conflict markers', async () => {
    const { merged } = await race({ message: 'Number the list', text: () => REVIEWED, identity: PERSON });
    assert.deepEqual(merged.report.pullRequest?.marked, [LIST]);
    const branch = await show(`${SYNC_BRANCH}:${LIST}`);
    assert.ok(branch.includes(MARKERS.git) && branch.includes('with the reviewer') && branch.includes('Share it today'));
  });

  it('MDS-011-30: a person\'s commit with the workflow\'s subject and trailer still gets conflict markers', async () => {
    const { merged } = await race({ message: HOOK_FIX, text: () => REVIEWED, identity: PERSON });
    assert.deepEqual(merged.report.pullRequest?.marked, [LIST]);
    const branch = await show(`${SYNC_BRANCH}:${LIST}`);
    assert.ok(branch.includes(MARKERS.git) && branch.includes('with the reviewer') && branch.includes('Share it today'));
  });

  it('MDS-011-30: a person\'s edit after a hook fix of the same lines still gets conflict markers', async () => {
    const { merged } = await race({ message: HOOK_FIX, text: hookFixed }, { message: 'Edit', text: REVIEWED });
    assert.deepEqual(merged.report.pullRequest?.marked, [LIST]);
    const branch = await show(`${SYNC_BRANCH}:${LIST}`);
    assert.ok(branch.includes(MARKERS.git) && branch.includes('with the reviewer') && branch.includes('Share it today'));
  });

  it('MDS-011-30: a hook fix merged to the tracked branch yields to a capture of the same lines made before the sync wrote it to Linear', async () => {
    await editInLinear(LIST, list('Share it'));
    await sync();
    const fixed = await editRef(SYNC_BRANCH, LIST, hookFixed('Share it'), HOOK_FIX, undefined, HOOK_FIX_IDENTITY);
    checksOn(fixed, PASSED);
    // The pull request merges with the fix; the person keeps typing as it merges, before the run writes the fix to
    // Linear, so the run's write skips the document.
    const transport = fakeFetch(h.world);
    h.fetchOverride = async (input, init) => {
      const answer = await transport(input, init);
      if (init?.method === 'PUT' && /\/pulls\/\d+\/merge$/.test(String(input))) await editInLinear(LIST, list('Share it today'));
      return answer;
    };
    h.overrideKeepsWritesCheck = true;
    const mergedRun = await sync();
    h.fetchOverride = undefined;
    assert.ok(mergedRun.report.pullRequest?.merged, JSON.stringify(mergedRun.report.pullRequest));
    assert.equal(await show(`refs/heads/main:${LIST}`), hookFixed('Share it'));
    assert.deepEqual(mergedRun.report.sync?.skipped, [{ path: LIST, reason: 'edited-in-linear' }], JSON.stringify(mergedRun.report.sync));
    const run = await sync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    assert.deepEqual(run.report.sync?.conflicts ?? [], [], JSON.stringify(run.report.sync));
    assertNoMarkers((await documentOf(LIST)).content, 'Linear');
    assert.match(run.summary, /- 0 documents with conflict markers/);
    assert.doesNotMatch(run.summary, /change the same lines\. The sync branch is left/);
    checksOn(await rev(SYNC_BRANCH), PASSED);
    await settle();
    const tracked = await show(`refs/heads/main:${LIST}`);
    assertNoMarkers(tracked, 'the tracked branch');
    assert.match(tracked, /Share it today/);
    const document = await documentOf(LIST);
    assert.equal(document.content, tracked.slice(tracked.indexOf('# ')), 'Linear and the tracked branch differ (I1)');
    assert.notDeepEqual({ icon: document.icon, color: document.color }, MARKS.conflict);
  });
});
