// A release base in the ids state chooses the merge base of the released paths, so it decides which side of a
// merge wins. The ids ref is taken as any writer left it: only a release the sync signed when its suspended batch
// merged may choose that base.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type IdEntry, PushedKey } from '../state/index.ts';
import { TEST_PUSHED_KEY } from '../state/test-helpers.ts';
import { pullRequestHarness, SYNC_BRANCH } from './pull-request-test-helpers.ts';
import { dropUnverifiedReleases } from './release-provenance.ts';

const PATH = 'eng/notes/plan.md';
const EDIT = '# Plan\n\nA Linear edit the tracked branch has not taken in yet.\n';

describe('sync: release metadata in the ids state', () => {
  const h = pullRequestHarness();

  /** Captures a Linear edit into the `linear` ref while the tracked branch still holds the older text. */
  async function unmergedLinearEdit(): Promise<void> {
    await h.editInLinear(PATH, EDIT);
    await h.sync();
    assert.match(await h.show(`refs/mdbisync/linear:${PATH}`), /has not taken in yet/);
    assert.doesNotMatch(await h.show(`refs/heads/main:${PATH}`), /has not taken in yet/);
  }

  async function editIds(change: (ids: Record<string, IdEntry>) => void): Promise<void> {
    const ids = JSON.parse(await h.show('refs/mdbisync/ids:ids.json')) as Record<string, IdEntry>;
    change(ids);
    await h.editRef('refs/mdbisync/ids', 'ids.json', JSON.stringify(ids));
  }

  it('a forged release base does not let the older tracked text replace an unmerged Linear edit', async () => {
    await unmergedLinearEdit();
    const linear = await h.rev('refs/mdbisync/linear');
    const tracked = await h.rev('refs/heads/main');
    // The `linear` tip as the base: Linear's side looks unchanged, so git's older text would win the merge.
    await editIds((ids) => { ids[PATH] = { ...ids[PATH]!, releaseBase: linear, releasePaths: [PATH], releaseHead: tracked, releaseMac: 'f'.repeat(64) } as IdEntry; });
    await h.sync();
    assert.match((await h.documentOf(PATH)).content ?? '', /has not taken in yet/);
    // The unauthenticated fields are not carried into the state the sync writes.
    assert.doesNotMatch(await h.show('refs/mdbisync/ids:ids.json'), /"release(Base|Paths|Head|Mac)"/);
    // The edit still reaches the tracked branch the ordinary way.
    h.checksOn(await h.rev(SYNC_BRANCH), h.PASSED);
    await h.sync();
    assert.match(await h.show(`refs/heads/main:${PATH}`), /has not taken in yet/);
    assert.match((await h.documentOf(PATH)).content ?? '', /has not taken in yet/);
  });

  it('a genuine release is signed and merges as before; a changed one is not used, and a used one put back changes nothing', async () => {
    await h.suspendOne();
    await h.releaseHeld();
    // The released batch merges as before, and its write is recorded.
    assert.match(await h.show(`refs/heads/main:${PATH}`), /Held Linear edit/);
    assert.match((await h.documentOf(PATH)).content ?? '', /Held Linear edit/);
    assert.doesNotMatch(await h.show('refs/mdbisync/ids:ids.json'), /"release(Base|Paths|Head|Mac)"/);

    let signed: IdEntry | undefined;
    for (const commit of (await h.fixture.remote.text(['log', '--format=%H', 'refs/mdbisync/ids'])).split('\n').filter(Boolean)) {
      const entry = (JSON.parse(await h.show(`${commit}:ids.json`)) as Record<string, IdEntry>)[PATH];
      if (entry?.releaseBase !== undefined) { signed = entry; break; }
    }
    assert.ok(signed?.releaseMac !== undefined && signed.releaseHead !== undefined, 'the release was not signed');
    const git = h.fixture.remote;
    const tracked = await h.rev('refs/heads/main');
    const kept = async (entry: IdEntry, at = tracked, key = TEST_PUSHED_KEY) => {
      const ids = new Map([[PATH, structuredClone(entry)]]);
      await dropUnverifiedReleases(git, ids, key, at);
      return ids.get(PATH)!.releaseBase !== undefined;
    };
    // The signed release holds; with any part changed, under another key, or off the tracked branch, it does not.
    assert.equal(await kept(signed), true);
    assert.equal(await kept({ ...signed, releaseBase: tracked }), false);
    assert.equal(await kept({ ...signed, releasePaths: [PATH, 'combined/guide.md'] }), false);
    assert.equal(await kept({ ...signed, id: 'another-document' }), false);
    assert.equal(await kept(signed, tracked, new PushedKey('another-secret', 'owner/repo')), false);
    assert.equal(await kept(signed, await h.rev(`${signed.releaseHead}^1`)), false);
    // A copy of the used release put back only gives an older base the sync chose: a new Linear edit stays.
    await editIds((ids) => { ids[PATH] = { ...ids[PATH]!, releaseBase: signed.releaseBase, releasePaths: signed.releasePaths, releaseHead: signed.releaseHead, releaseMac: signed.releaseMac } as IdEntry; });
    await h.editInLinear(PATH, EDIT);
    await h.sync();
    assert.match((await h.documentOf(PATH)).content ?? '', /has not taken in yet/);
    assert.doesNotMatch(await h.show('refs/mdbisync/ids:ids.json'), /"release(Base|Paths|Head|Mac)"/);
  });

  it('a release recorded after its merge is already in the `linear` tip still merges (a deferred close)', async () => {
    await h.suspendOne();
    const head = await h.editRef(h.SUSPENDED, PATH, '# Plan\n\nReviewed version from the suspended branch.\n');
    const [normal, suspended] = h.world.github.pullRequests;
    assert.equal(suspended?.head, 'mdbisync/suspended');
    // The set-aside pull request is still open: the run finishes its close before it releases.
    normal!.state = 'open';
    const merge = await h.mergeOnRemote(suspended!, head);
    assert.ok('sha' in merge);
    suspended!.state = 'closed';
    suspended!.merged = true;
    h.world.github.reset = (request: string) => request === 'GET /pulls/1' ? 'before' : undefined;
    const deferred = await h.sync();
    assert.equal(deferred.report.pullRequest?.suspended?.normalClosePending, true);
    // This run records the merge, so the `linear` tip holds the merged head before the release is recorded.
    assert.equal(await h.isAncestorOn(merge.sha, 'refs/mdbisync/linear'), true);
    delete h.world.github.reset;
    const healed = await h.sync();
    assert.ok(healed.report.pullRequest?.suspended?.released, JSON.stringify(healed.report));
    assert.match((await h.documentOf(PATH)).content ?? '', /Reviewed version/);
  });

  it('a release from an earlier version, without a signature, reads as none', async () => {
    await unmergedLinearEdit();
    const linear = await h.rev('refs/mdbisync/linear');
    await editIds((ids) => { ids[PATH] = { ...ids[PATH]!, releaseBase: linear, releasePaths: [PATH] }; });
    await h.sync();
    assert.match((await h.documentOf(PATH)).content ?? '', /has not taken in yet/);
    assert.doesNotMatch(await h.show('refs/mdbisync/ids:ids.json'), /"release(Base|Paths|Head|Mac)"/);
  });
});
