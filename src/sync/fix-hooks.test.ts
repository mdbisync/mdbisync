// Which side of a merge changed a file only through fixing hooks: such a side holds no person's edit of it.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Git, commitTree, type Oid } from '../state/index.ts';
import { type Fixture, IDENTITY, createFixture } from '../state/test-helpers.ts';
import { HOOK_FIX_IDENTITY, HOOK_FIX_SUBJECT, onlyHookFixes } from './fix-hooks.ts';
import { mergeWithMarkers } from './merge.ts';

const PLAN = 'eng/plan.md';
const plan = (first: string, last: string, newline = '') => `# Plan\n\n- ${first}\n- Pick a date\n- ${last}${newline}`;
const SEED = plan('Order the parts', 'Book the room');
const TREE: Record<string, string> = {
  'eng/README.md': '---\nlinear-team: ENG\n---\n',
  [PLAN]: SEED,
  'eng/other.md': '# Other\n\nFirst draft.\n',
};
const FIX = `${HOOK_FIX_SUBJECT}\n\nPre-commit-fix: end-of-file-fixer`;
const BOT = HOOK_FIX_IDENTITY;

describe('sync: sides changed only by fixing hooks', () => {
  let fixture: Fixture;
  let git: Git;
  let seed: Oid;
  let tick = 0;

  beforeEach(async () => {
    fixture = await createFixture();
    await fixture.seed(TREE);
    git = await fixture.clone('engine');
    await git.run(['fetch', '--quiet', 'origin', 'main']);
    seed = await git.revParse('FETCH_HEAD');
    tick = 0;
  });
  afterEach(() => fixture.cleanup());

  const commit = async (parents: Oid[], changes: Record<string, string>, message: string, identity: { name: string; email: string } = IDENTITY): Promise<Oid> => {
    tick += 1;
    const date = `${1_800_000_000 + tick * 60} +0000`;
    const timed = new Git(git.dir, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    return commitTree(timed, { parents, base: parents[0] as Oid, changes: new Map(Object.entries(changes)), message, identity, skipIfUnchanged: false });
  };
  /** The workflow's fix of `parent`'s plan: a final newline (end-of-file-fixer). */
  const fixed = (parent: Oid, text: string) => commit([parent], { [PLAN]: `${text}\n` }, FIX, BOT);
  const blob = async (tree: Oid) => (await git.run(['cat-file', 'blob', `${tree}:${PLAN}`])).stdout.toString('utf8');

  it('the workflow\'s commit is a hook fix by its subject and account; a trailer or subject alone is not', async () => {
    assert.equal(await onlyHookFixes(git, seed, await fixed(seed, SEED), PLAN), true);
    const older = await commit([seed], { [PLAN]: `${SEED}\n` }, HOOK_FIX_SUBJECT, BOT);
    assert.equal(await onlyHookFixes(git, seed, older, PLAN), true, 'an older workflow writes no trailers');
    // A squash merge of a person's pull request can end with the fix commit's trailers.
    const squashed = await commit([seed], { [PLAN]: `${SEED}\n` }, 'Review the plan\n\nPre-commit-fix: end-of-file-fixer', BOT);
    assert.equal(await onlyHookFixes(git, seed, squashed, PLAN), false);
    const person = await commit([seed], { [PLAN]: `${SEED}\n` }, FIX);
    assert.equal(await onlyHookFixes(git, seed, person, PLAN), false);
  });

  it('a side with a person\'s commit, or no commit at the path, counts as edited', async () => {
    const edited = await commit([seed], { [PLAN]: plan('Order the parts today', 'Book the room') }, 'Edit');
    assert.equal(await onlyHookFixes(git, seed, edited, PLAN), false);
    const afterFix = await commit([await fixed(seed, SEED)], { [PLAN]: plan('Order the parts today', 'Book the room', '\n') }, 'Edit');
    assert.equal(await onlyHookFixes(git, seed, afterFix, PLAN), false);
    const elsewhere = await commit([seed], { 'eng/other.md': '# Other\n\nSecond draft.\n' }, FIX, BOT);
    assert.equal(await onlyHookFixes(git, seed, elsewhere, PLAN), false);
  });

  it('a merge counts only when it holds git\'s own merge, or the sync\'s yield of a fix to a capture', async () => {
    const fix = await fixed(seed, SEED);
    const capture = await commit([seed], { [PLAN]: plan('Order the parts today', 'Book the room') }, 'Capture');
    // Both parents changed the path in different lines: git merges them cleanly.
    const combining = await commit([fix, capture], { [PLAN]: plan('Order the parts today', 'Book the room', '\n') }, 'Merge');
    assert.equal(await onlyHookFixes(git, capture, await fixed(combining, plan('Order the parts today', 'Book the room', '\n')), PLAN), true);
    // Keeping one parent's version where git would merge both is a person's decision.
    const keptFix = await commit([fix, capture], { [PLAN]: `${SEED}\n` }, 'Merge');
    assert.equal(await onlyHookFixes(git, capture, keptFix, PLAN), false);
    const own = await commit([fix, capture], { [PLAN]: plan('Order the parts', 'Book the room with a view', '\n') }, 'Merge');
    assert.equal(await onlyHookFixes(git, capture, own, PLAN), false);

    // The second round of typing: the sync's merge kept the capture's text against the fix it conflicted with, the
    // hooks fixed that text again, and the next capture meets the new fix.
    const typed = await commit([seed], { [PLAN]: plan('Order the parts', 'Book the room today') }, 'Capture');
    const yielded = await commit([fix, typed], { [PLAN]: plan('Order the parts', 'Book the room today') }, 'Merge');
    const refixed = await fixed(yielded, plan('Order the parts', 'Book the room today'));
    assert.equal(await onlyHookFixes(git, typed, refixed, PLAN), true);
    // The same merge kept against a person's commit (not a fix) is a resolution by hand.
    const reviewed = await commit([seed], { [PLAN]: plan('Order the parts', 'Book the big room', '\n') }, 'Edit');
    const resolved = await commit([reviewed, typed], { [PLAN]: plan('Order the parts', 'Book the room today') }, 'Merge');
    assert.equal(await onlyHookFixes(git, typed, await fixed(resolved, plan('Order the parts', 'Book the room today')), PLAN), false);
  });

  it('the merge keeps the other side\'s text where a hook-only side conflicts, and markers where a person edited', async () => {
    const capture = await commit([seed], { [PLAN]: plan('Order the parts', 'Book the room today') }, 'Capture');
    const ids = new Map([[PLAN, { id: 'doc-plan' }]]);
    const merged = await mergeWithMarkers(git, capture, await fixed(seed, SEED), ids);
    assert.deepEqual(merged.resolved.unresolved, []);
    assert.deepEqual(merged.resolved.marked, []);
    assert.equal(await blob(merged.resolved.tree), plan('Order the parts', 'Book the room today'));
    const person = await commit([seed], { [PLAN]: plan('Order the parts', 'Book the big room', '\n') }, 'Edit');
    assert.deepEqual((await mergeWithMarkers(git, capture, person, ids)).resolved.marked, [PLAN]);
  });

  it('a path whose given merge base is not the sides\' own (a released batch\'s earlier text) keeps its markers', async () => {
    const capture = await commit([seed], { [PLAN]: plan('Order the parts', 'Book the room today') }, 'Capture');
    const ids = new Map([[PLAN, { id: 'doc-plan' }]]);
    const earlier = await commit([seed], { [PLAN]: plan('Order the parts', 'Book a room') }, 'Merge input');
    const merged = await mergeWithMarkers(git, capture, await fixed(seed, SEED), ids, undefined, earlier);
    assert.deepEqual(merged.resolved.marked, [PLAN]);
  });
});
