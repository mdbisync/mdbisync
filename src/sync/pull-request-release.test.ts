// Suspended batches released with their documents, assets, and comment cleanup.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAPPING_BUDGET_BYTES, MAPPING_FILE_BYTES, MAPPING_TREE_BYTES } from '../mapping/blobs.ts';
import { loadMapping } from '../mapping/index.ts';
import { LinearClient } from '../linear/index.ts';
import { detectConflicts } from '../merge/index.ts';
import { MARKS } from './marks.ts';
import { HOLD_FAILED, MESSAGE_WITHHELD } from './hold.ts';
import { GITHUB_API, fakeFetch, touch } from '../setup/test-helpers.ts';
import { commitIds, commitTree, fetchState, type IdEntry, LANE_BASES_FILE, PushedKey, readIds, resolveStateConfig } from '../state/index.ts';
import { IDENTITY, signEpisodes, signTip, TEST_PUSHED_KEY } from '../state/test-helpers.ts';
import { describe, it } from 'node:test';
import { pullRequestFailure, renderPullRequest, syncPullRequest } from './pull-request.ts';
import { pullRequestHarness, SYNC_BRANCH } from './pull-request-test-helpers.ts';

describe('sync: pull request release', () => {
  const h = pullRequestHarness();
  const {
    sync, rev, show, ids, documentOf, editInLinear, checksOn, commentsOf, openPullRequests, gitEdit, SUSPENDED, FAILED, PASSED, suspendOne, releaseHeld, suspendThenTrash, onResolve, linearAnswer, onMutation, refusal,
  } = h;

  it('L5-23/L5-24: another batch merges and recorded bases keep the held batch at release', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const heldHead = await rev(SUSPENDED);
    const episode = await show('refs/mdbisync/ids:ids.json');
    assert.match(episode, /"noticeId"/);
    await editInLinear('combined/guide.md', '# Guide\n\nIndependent edit.\n');
    await sync();
    checksOn(await rev(SYNC_BRANCH), PASSED);
    await sync();
    assert.match(await show('refs/heads/main:combined/guide.md'), /Independent edit/);
    assert.doesNotMatch(await show(`refs/heads/main:${path}`), /Held Linear edit/);
    // This is the dangerous topology: main contains the capture through the
    // set-aside head, so git alone treats the missing batch as a deliberate undo.
    const wrong = await h.fixture.remote.text(['merge-tree', '--write-tree', await rev('refs/heads/main'), heldHead]);
    assert.doesNotMatch(await show(`${wrong.split('\n')[0]}:${path}`), /Held Linear edit/);
    await releaseHeld();
    assert.match(await show(`refs/heads/main:${path}`), /Held Linear edit/);
    assert.match((await documentOf(path)).content ?? '', /Held Linear edit/);
    assert.doesNotMatch(await show('refs/mdbisync/ids:ids.json'), /"suspended"|"releaseBase"/);
    const quiet = await sync();
    assert.deepEqual(quiet.writes, []);
  });

  it('L5-29: a second failed batch joins the one suspended pull request', async () => {
    await suspendOne();
    const first = await rev(SUSPENDED);
    await editInLinear('combined/guide.md', '# Guide\n\nSecond held edit.\n');
    await sync();
    checksOn(await rev(SYNC_BRANCH), FAILED);
    await sync();
    assert.equal(openPullRequests().length, 1);
    assert.equal(openPullRequests()[0]?.head, 'mdbisync/suspended');
    assert.match(await show(`${SUSPENDED}:eng/notes/plan.md`), /Held Linear edit/);
    assert.match(await show(`${SUSPENDED}:combined/guide.md`), /Second held edit/);
    assert.equal((await h.fixture.remote.run(['merge-base', '--is-ancestor', first, await rev(SUSPENDED)], {okCodes:[0,1]})).code, 0);
    await releaseHeld();
    assert.match(await show('refs/heads/main:combined/guide.md'), /Second held edit/);
    assert.match((await documentOf('eng/notes/plan.md')).content ?? '', /Held Linear edit/);
  });

  it('L5-30/L5-31: frozen git edits wait, merge records still advance, and release keeps both versions', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    await gitEdit(path, '# Plan\n\nA conflicting git edit.\n');
    const frozen = await sync();
    assert.equal(frozen.result.exitCode, 0, frozen.result.stderr);
    assert.ok(frozen.report.sync?.skipped.some((entry) => entry.path === path && entry.reason === 'suspended'));
    assert.equal(frozen.report.sync?.record?.kind, 'merge');
    assert.match((await documentOf(path)).content ?? '', /Held Linear edit/);
    assert.doesNotMatch((await documentOf(path)).content ?? '', /conflicting git/);
    assert.match(await show(`${SUSPENDED}:${path}`), /Sync conflict: git version/);
    await releaseHeld();
    const gitText = await show(`refs/heads/main:${path}`);
    const linearText = (await documentOf(path)).content ?? '';
    for (const text of [gitText, linearText]) {
      assert.match(text, /Held Linear edit/);
      assert.match(text, /A conflicting git edit/);
      assert.equal(detectConflicts(text).length, 1);
    }
  });

  it('takes later Linear edits only into the suspended lane with one parent and a Linear-base', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const previous = await rev(SUSPENDED);
    await editInLinear(path, '# Plan\n\nA repaired Linear edit.\n');
    await sync();
    assert.equal(await rev(SYNC_BRANCH), h.normalValues.at(-2));
    const head = await rev(SUSPENDED);
    const parents = (await h.fixture.remote.text(['show', '-s', '--format=%P', head])).split(' ');
    assert.deepEqual(parents, [previous]);
    assert.match(await show(head), /Linear-base: [0-9a-f]+/);
    assert.match(await show(`${SUSPENDED}:${path}`), /A repaired Linear edit/);
    await releaseHeld();
    assert.match(await show(`refs/heads/main:${path}`), /A repaired Linear edit/);
  });

  // Someone who may push to the lane and to the state refs claims the lane already took in the Linear tip, while a
  // Linear edit there waits for its intake: in a commit trailer, in a bases record without a signature, or in both with
  // a record signed under another key.
  for (const forge of ['trailer', 'record', 'both'] as const) {
    it(`reads the lane bases from the signed state, not from a ${forge === 'both' ? 'trailer and a record signed with another key' : forge === 'record' ? 'record without a signature' : forge} that names the Linear tip`, async () => {
      const path = 'eng/notes/plan.md';
      const file = 'tools/tidy.sh';
      await suspendOne();
      // Someone else's file the sync does not merge by itself holds the lane: the next run captures a Linear edit but
      // does not push the lane's intake of it.
      await h.editRef(SUSPENDED, file, 'echo tidy\n', 'Add a tidy script');
      await editInLinear(path, '# Plan\n\nA later Linear edit.\n');
      const held = await sync();
      assert.equal(held.report.pullRequest?.suspended?.code, 'head-unverified');
      const linearTip = await rev('refs/mdbisync/linear');
      assert.match(await show(`${linearTip}:${path}`), /A later Linear edit/);
      assert.doesNotMatch(await show(`${SUSPENDED}:${path}`), /A later Linear edit/);
      // The same person removes the file, and names the Linear tip as the lane's base.
      const remote = h.fixture.remote;
      const lane = await rev(SUSPENDED);
      const tracked = await rev('refs/heads/main');
      const trailers = forge === 'record' ? '' : `\n\nTracked-base: ${tracked}\nLinear-base: ${linearTip}\n`;
      const head = await commitTree(remote, { parents: [lane], base: lane, changes: new Map([[file, null]]), identity: IDENTITY, message: `Remove the tidy script${trailers}` });
      await remote.run(['update-ref', SUSPENDED, head, lane]);
      if (forge !== 'trailer') {
        const idsTip = await rev('refs/mdbisync/ids');
        const record = forge === 'record' ? { head, bases: { tracked, linear: linearTip } } : new PushedKey('another-secret', 'owner/repo').laneBases(SUSPENDED, head, { tracked, linear: linearTip });
        const next = await commitTree(remote, { parents: [idsTip], base: idsTip, changes: new Map([[LANE_BASES_FILE, `${JSON.stringify(record)}\n`]]), identity: IDENTITY, message: 'Edit' });
        await remote.run(['update-ref', 'refs/mdbisync/ids', next, idsTip]);
      }
      const run = await sync();
      if (forge !== 'trailer') {
        // Without the sync's own record, no head of the branch is one it knows: the lane waits for a person.
        assert.equal(run.report.pullRequest?.suspended?.code, 'suspended-bases-unknown', run.result.stderr);
        assert.doesNotMatch(await show(`${SUSPENDED}:${path}`), /A later Linear edit/);
        await remote.run(['update-ref', '-d', SUSPENDED, head]);
        await sync();
      }
      await releaseHeld();
      // The Linear edit survives the release, in Linear and on the tracked branch.
      assert.match((await documentOf(path)).content ?? '', /A later Linear edit/);
      assert.match(await show(`refs/heads/main:${path}`), /A later Linear edit/);
      // The released lane leaves no bases record behind for a later branch to take over.
      assert.equal((await remote.run(['cat-file', '-e', `refs/mdbisync/ids:${LANE_BASES_FILE}`], { okCodes: [0, 128] })).code, 128);
    });
  }

  it('holds a lane reset below the head its bases were recorded for, until a person deletes the branch', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const before = await rev(SUSPENDED);
    await editInLinear(path, '# Plan\n\nA later Linear edit.\n');
    await sync();
    const intake = await rev(SUSPENDED);
    assert.notEqual(intake, before);
    assert.match(await show(`${intake}:${path}`), /A later Linear edit/);
    // A person resets the branch below the intake: the bases recorded for the intake no longer describe it.
    await h.forcePush(SUSPENDED, before);
    const held = await sync();
    assert.equal(held.report.pullRequest?.suspended?.code, 'suspended-bases-unknown');
    assert.equal(pullRequestFailure(held.report.pullRequest)?.code, 'suspended-bases-unknown');
    assert.equal(await rev(SUSPENDED), before);
    assert.match((await documentOf(path)).content ?? '', /A later Linear edit/);
    // Deleting the branch rebuilds the lane from the tracked branch and Linear.
    await h.fixture.remote.run(['update-ref', '-d', SUSPENDED, before]);
    const rebuilt = await sync();
    assert.equal(rebuilt.report.pullRequest?.suspended?.code, undefined);
    assert.match(await show(`${SUSPENDED}:${path}`), /A later Linear edit/);
    await releaseHeld();
    assert.match((await documentOf(path)).content ?? '', /A later Linear edit/);
    assert.match(await show(`refs/heads/main:${path}`), /A later Linear edit/);
  });

  // A head of a branch someone has since replaced: no ref holds it, so a fresh clone never fetches it. The sync's signed
  // record names it, or, in state an earlier version wrote, the sync's signed last push does.
  for (const named of ['bases record', 'last push'] as const) it(`holds the lane when its ${named} names a head this clone does not have`, async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const remote = h.fixture.remote;
    const gone = 'e'.repeat(40);
    const idsTip = await rev('refs/mdbisync/ids');
    let changes: Map<string, string | null>;
    if (named === 'bases record') {
      const recorded = JSON.parse(await show(`${idsTip}:${LANE_BASES_FILE}`)) as { bases: { tracked: string; linear: string; view?: string } };
      changes = new Map([[LANE_BASES_FILE, `${JSON.stringify(TEST_PUSHED_KEY.laneBases(SUSPENDED, gone, recorded.bases))}\n`]]);
    } else {
      const recorded = await ids() as Record<string, { suspended?: { pushed?: string; pushedMac?: string } }>;
      const pushed = TEST_PUSHED_KEY.record(SUSPENDED, gone);
      for (const entry of Object.values(recorded)) if (entry.suspended?.pushed !== undefined) Object.assign(entry.suspended, { pushed: pushed.head, pushedMac: pushed.mac });
      changes = new Map([[LANE_BASES_FILE, null], ['ids.json', `${JSON.stringify(recorded, null, 2)}\n`]]);
    }
    const next = await commitTree(remote, { parents: [idsTip], base: idsTip, changes, identity: IDENTITY, message: 'Edit' });
    await remote.run(['update-ref', 'refs/mdbisync/ids', next, idsTip]);
    const lane = await rev(SUSPENDED);
    const held = await sync();
    // A record signed for another head leaves the episodes, signed for the lane's own, not the lane's; without a record,
    // the branch's head is what is unknown.
    assert.equal(held.report.pullRequest?.suspended?.code, named === 'bases record' ? 'suspended-episode-unverified' : 'suspended-bases-unknown', held.result.stderr);
    assert.equal(await rev(SUSPENDED), lane);
    // With the branch deleted, the record names no merged head either: the lane is built again.
    await remote.run(['update-ref', '-d', SUSPENDED, lane]);
    const rebuilt = await sync();
    assert.equal(rebuilt.report.pullRequest?.suspended?.code, undefined, rebuilt.result.stderr);
    assert.equal(rebuilt.report.pullRequest?.suspended?.released, undefined);
    assert.match(await show(`${SUSPENDED}:${path}`), /Held Linear edit/);
    // The rebuilt lane records its own bases, signed, for its new head.
    const record = JSON.parse(await show(`refs/mdbisync/ids:${LANE_BASES_FILE}`)) as { head: string };
    assert.equal(record.head, await rev(SUSPENDED));
  });

  it('stops rather than rebuild a deleted lane when a shallow clone lacks its recorded head', async (t) => {
    await suspendOne();
    const remote = h.fixture.remote;
    const idsTip = await rev('refs/mdbisync/ids');
    const recorded = JSON.parse(await show(`${idsTip}:${LANE_BASES_FILE}`)) as { bases: { tracked: string; linear: string; view?: string } };
    const record = TEST_PUSHED_KEY.laneBases(SUSPENDED, 'e'.repeat(40), recorded.bases);
    const next = await commitTree(remote, { parents: [idsTip], base: idsTip, changes: new Map([[LANE_BASES_FILE, `${JSON.stringify(record)}\n`]]), identity: IDENTITY, message: 'Edit' });
    await remote.run(['update-ref', 'refs/mdbisync/ids', next, idsTip]);
    await remote.run(['update-ref', '-d', SUSPENDED, await rev(SUSPENDED)]);
    // The engine's clone is shallow: git cannot vouch for the history below its boundary.
    const shallow = join(h.cwd, '.git', 'shallow');
    await writeFile(shallow, '');
    t.after(() => rm(shallow, { force: true }));
    await assert.rejects(sync(), /not in this clone's shallow history/);
    assert.equal((await remote.run(['rev-parse', '--verify', '--quiet', SUSPENDED], { okCodes: [0, 1] })).code, 1, 'rebuilt the lane');
  });

  // State an earlier version wrote has no signed episodes. Its suspended documents stay held, with nothing of that
  // state used, until a person deletes the suspended branch; the next run builds the lane again and signs it.
  for (const earlier of ['episodes', 'episodes and bases record'] as const) it(`stops on unsigned ${earlier} from an earlier version, keeps the documents held, and rebuilds the lane once a person deletes the branch`, async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const remote = h.fixture.remote;
    const exists = async (spec: string) => (await remote.run(['cat-file', '-e', spec], { okCodes: [0, 128] })).code === 0;
    const idsTip = await rev('refs/mdbisync/ids');
    assert.ok(await exists(`${idsTip}:${LANE_BASES_FILE}`));
    const recorded = await ids() as Record<string, { suspended?: { mac?: string } }>;
    for (const entry of Object.values(recorded)) delete entry.suspended?.mac;
    const changes = new Map<string, string | null>([['ids.json', `${JSON.stringify(recorded, null, 2)}\n`]]);
    if (earlier !== 'episodes') changes.set(LANE_BASES_FILE, null);
    const unsigned = await commitTree(remote, { parents: [idsTip], base: idsTip, changes, identity: IDENTITY, message: 'Edit' });
    await remote.run(['update-ref', 'refs/mdbisync/ids', unsigned, idsTip]);
    // Git changes the held document meanwhile: its Linear text stays as the hold keeps it.
    await gitEdit(path, '# Plan\n\nA git edit while held.\n');
    await editInLinear(path, '# Plan\n\nA later Linear edit.\n');
    const lane = await rev(SUSPENDED);
    const held = await sync();
    assert.equal(held.result.exitCode, 3);
    if (earlier === 'episodes') {
      assert.equal(held.report.pullRequest?.suspended?.code, 'suspended-episode-unverified', held.result.stderr);
      assert.deepEqual(held.report.pullRequest?.suspended?.episodes, [path]);
      assert.equal(pullRequestFailure(held.report.pullRequest)?.code, 'suspended-episode-unverified');
      assert.match(held.result.stderr, /suspended-episode-unverified.*eng\/notes\/plan\.md.*delete the suspended branch/);
      assert.match(held.summary, /Setup error: `eng\/notes\/plan\.md`\. The sync did not sign the suspended state/);
    } else {
      // State older still has no signed bases record either: the branch's head is what the sync does not know.
      assert.equal(held.report.pullRequest?.suspended?.code, 'suspended-bases-unknown', held.result.stderr);
    }
    assert.equal(await rev(SUSPENDED), lane);
    assert.match((await documentOf(path)).content ?? '', /A later Linear edit/);
    assert.deepEqual((await ids() as Record<string, { suspended?: { mac?: string } }>)[path]?.suspended?.mac, undefined);
    // A person deletes the branch: the next run builds the lane again, with Linear's text, and signs its episodes.
    await remote.run(['update-ref', '-d', SUSPENDED, lane]);
    const rebuilt = await sync();
    assert.equal(rebuilt.report.pullRequest?.suspended?.code, undefined, rebuilt.result.stderr);
    assert.match(await show(`${SUSPENDED}:${path}`), /A later Linear edit/);
    const entry = (await ids() as Record<string, IdEntry>)[path]!;
    assert.ok(entry.suspended !== undefined && TEST_PUSHED_KEY.verifiesEpisode(SUSPENDED, entry.id, entry.suspended), 'the rebuilt lane did not sign its episode');
    assert.ok(await exists(`refs/mdbisync/ids:${LANE_BASES_FILE}`));
    // The normal lane merges the git edit meanwhile: the lane takes that tracked head in, and its checks run again on
    // the merge.
    for (const checks of [FAILED, PASSED]) {
      checksOn(await rev(SUSPENDED), checks);
      await sync();
    }
    assert.match(await h.fixture.remote.text(['log', '-1', '--format=%s', SUSPENDED]), /^Merge the tracked branch into suspended changes/);
    await releaseHeld();
    assert.match((await documentOf(path)).content ?? '', /A later Linear edit/);
  });

  it('keeps newly captured assets with their suspended document through intake and release', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const url = 'https://uploads.linear.app/workspace/photo.png';
    const bytes = await readFile(new URL('../../test/fixtures/assets/pixel.png', import.meta.url));
    h.world.linear.uploads.push({ filename: 'photo.png', contentType: 'image/png', size: bytes.length, assetUrl: url, bytes });
    await editInLinear(path, `# Plan\n\nA repaired edit.\n\n![Photo](${url})\n`);
    await editInLinear('combined/guide.md', '# Guide\n\nIndependent edit.\n');
    const run = await sync();
    assert.equal(run.result.exitCode, 0, run.result.stderr);
    const captured = await show(`refs/mdbisync/linear:${path}`);
    const link = /!\[Photo\]\(<?([^)>]+)>?\)/.exec(captured)?.[1];
    assert.ok(link, captured);
    const asset = `eng/notes/${link}`;
    assert.deepEqual((await h.fixture.remote.run(['show', `${SUSPENDED}:${asset}`])).stdout, bytes);
    assert.ok((await show('refs/mdbisync/ids:ids.json')).includes(asset));
    assert.equal((await h.fixture.remote.run(['cat-file', '-e', `${SYNC_BRANCH}:${asset}`], { okCodes: [0, 128] })).code, 128);
    assert.match(await show(`${SYNC_BRANCH}:combined/guide.md`), /Independent edit/);
    checksOn(await rev(SUSPENDED), FAILED);
    checksOn(await rev(SYNC_BRANCH), PASSED);
    await sync();
    assert.equal((await h.fixture.remote.run(['cat-file', '-e', `refs/heads/main:${asset}`], { okCodes: [0, 128] })).code, 128);
    await releaseHeld();
    assert.deepEqual((await h.fixture.remote.run(['show', `refs/heads/main:${asset}`])).stdout, bytes);
    assert.match((await documentOf(path)).content ?? '', /Photo/);
  });

  for (const limit of ['file', 'batch', 'output'] as const) {
    it(`keeps a green suspended batch in place when recorded documents exceed the ${limit} limit`, async (t) => {
      const path = 'eng/notes/plan.md';
      await suspendOne(path);
      const remote = h.fixture.remote;
      const head = await rev(SUSPENDED);
      checksOn(head, PASSED);
      const config = resolveStateConfig({});
      const idsRef = 'refs/mdbisync/ids';
      const linearRef = 'refs/mdbisync/linear';
      const previous = await rev(linearRef);
      const previousIds = await rev(idsRef);
      const recordedIds = await readIds(remote, previousIds);
      const changes = new Map<string, string>();
      if (limit === 'file') {
        changes.set(path, 'a'.repeat(MAPPING_FILE_BYTES + 1));
      } else if (limit === 'batch') {
        const body = 'a'.repeat(MAPPING_FILE_BYTES);
        for (let i = 0; i <= Math.floor(MAPPING_BUDGET_BYTES / MAPPING_FILE_BYTES); i++) {
          const extra = `eng/notes/recorded-${i}.md`;
          changes.set(extra, body);
          recordedIds.set(extra, { id: `doc-${i}`, suspended: { noticeId: randomUUID(), head, paths: [extra], checks: [] } });
        }
      } else changes.set(path, '# Plan\n\nAn updated record.\n');
      // The sync's own episodes, as its push records them.
      signEpisodes(recordedIds.values());
      const linear = await commitTree(remote, { parents: [previous], base: previous, changes, identity: IDENTITY, message: 'Record documents' });
      const heldIds = await commitIds(remote, previousIds, recordedIds, IDENTITY);
      await remote.run(['update-ref', linearRef, linear, previous]);
      await remote.run(['update-ref', idsRef, heldIds, previousIds]);

      const git = await h.fixture.clone('intake');
      const fetched = await fetchState(git, config);
      const mapping = await loadMapping(git, fetched.tracked);
      const fetch = fakeFetch(h.world);
      const listTree = git.listTree.bind(git);
      const listings = t.mock.method(git, 'listTree', (treeish: string, maxOutputBytes?: number) =>
        listTree(treeish, limit === 'output' && treeish === linear ? 1 : maxOutputBytes));
      const blobReads = t.mock.method(git, 'readBlobs');
      const result = await syncPullRequest({
        git, fetched, mapping, targets: { teams: new Map(), projects: new Map() },
        linear: new LinearClient({ token: 'test', fetch }), identity: IDENTITY, pushedKey: TEST_PUSHED_KEY,
      }, {
        config, state: fetched.state, github: { repository: 'owner/repo', token: 'test', apiUrl: GITHUB_API, fetch },
        security: { check: async () => [] },
      });

      assert.equal(result.suspended?.code, 'suspended-asset-discovery');
      assert.equal(result.suspended?.released, undefined);
      const reasons = { file: /file limit/, batch: /Markdown budget/, output: /output limit/ };
      assert.match(result.suspended?.reason ?? '', reasons[limit]);
      assert.equal(pullRequestFailure(result)?.code, 'suspended-asset-discovery');
      assert.match(renderPullRequest(result).join('\n'), /The batch stays suspended/);
      assert.equal(await rev(SUSPENDED), head);
      assert.equal(await rev('refs/heads/main'), fetched.tracked);
      assert.equal(await rev(idsRef), heldIds);
      assert.equal(await rev(linearRef), linear);
      assert.ok(listings.mock.calls.some(({ arguments: [treeish, maxOutputBytes] }) => treeish === linear && maxOutputBytes === MAPPING_TREE_BYTES));
      // No blob is read: an empty batch reads nothing.
      assert.ok(blobReads.mock.calls.every(({ arguments: [oids] }) => oids.length === 0));

      if (limit === 'file') {
        const restored = await commitTree(remote, {
          parents: [linear], base: linear, changes: new Map([[path, await show(`${previous}:${path}`)]]),
          identity: IDENTITY, message: 'Restore the recorded plan',
        });
        await remote.run(['update-ref', linearRef, restored, linear]);
        // As the sync's own record would be: a run builds only on a linear commit it signed.
        await signTip(remote);
        await releaseHeld();
        assert.match(await show(`refs/heads/main:${path}`), /Held Linear edit/);
      }
    });
  }

  it('L5-32: a suspended Linear deletion releases as a deletion, and a restore stays in the lane', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne();
    const document = await documentOf(path);
    document.trashed = true;
    touch(document);
    await sync();
    assert.equal((await h.fixture.remote.run(['cat-file', '-e', `${SUSPENDED}:${path}`], {okCodes:[0,128]})).code, 128);
    assert.match(await show('refs/mdbisync/ids:ids.json'), /"suspended"/);
    checksOn(await rev(SUSPENDED), FAILED);
    const idle = await sync();
    assert.equal(idle.report.changed, false);
    document.trashed = false;
    touch(document);
    await sync();
    assert.match(await show(`${SUSPENDED}:${path}`), /Held Linear edit/);
    // Back from the trash, it shows the cross again, with the same one comment.
    assert.equal(document.icon, MARKS.suspended.icon);
    assert.equal(commentsOf(document).length, 1);
    document.trashed = true;
    touch(document);
    await sync();
    const released = await releaseHeld();
    assert.equal((await h.fixture.remote.run(['cat-file', '-e', `refs/heads/main:${path}`], {okCodes:[0,128]})).code, 128);
    assert.equal(document.trashed, true);
    assert.equal((await ids())[path], undefined);
    // Released while in the trash: Linear refuses to resolve its comment, so the
    // release reports the refusal once and the comment stays as it is.
    assert.deepEqual(released.report.pullRequest?.holdMarks?.unresolved?.map(({ path: where }) => where), [path]);
    assert.equal(commentsOf(document).length, 1);
    assert.equal(commentsOf(document)[0]?.resolved, undefined);
  });

  it('L5-32: a comment Linear will not resolve on a released document in the trash is reported once and not tried again', async () => {
    const path = 'eng/notes/plan.md';
    const document = await suspendThenTrash(path);
    // The fake refuses as Linear does; the override only counts the requests.
    const resolve = onResolve(() => undefined);
    const released = await releaseHeld();
    const marks = released.report.pullRequest?.holdMarks;
    assert.equal(marks?.code, undefined);
    assert.deepEqual(marks?.unresolved?.map(({ path: where }) => where), [path]);
    assert.match(marks?.unresolved?.[0]?.error ?? '', /INPUT_ERROR/);
    assert.ok(released.summary.includes(`Linear refused to resolve the suspension comment of released documents: \`${path}\``), released.summary);
    assert.doesNotMatch(released.summary, /a later run goes on/);
    assert.equal(resolve.calls, 1);
    assert.equal((await ids())[path], undefined);
    assert.equal(commentsOf(document)[0]?.resolved, undefined);
    const quiet = await sync();
    assert.equal(quiet.report.pullRequest?.holdMarks, undefined);
    assert.equal(resolve.calls, 1, 'the refused comment was tried again');
  });

  it('a released comment a person deleted gives the document its own icon back and is reported once, without stalling later runs', async () => {
    const path = 'eng/notes/plan.md';
    const own = { icon: (await documentOf(path)).icon ?? null, color: (await documentOf(path)).color ?? null };
    await suspendOne(path);
    const resolve = onResolve(() => linearAnswer(200, 'INPUT_ERROR'));
    const released = await releaseHeld();
    const marks = released.report.pullRequest?.holdMarks;
    assert.equal(marks?.code, undefined);
    assert.deepEqual(marks?.unresolved?.map(({ path: where }) => where), [path]);
    const document = await documentOf(path);
    assert.deepEqual({ icon: document.icon ?? null, color: document.color ?? null }, own);
    assert.equal('saved' in ((await ids())[path] as object), false);
    const quiet = await sync();
    assert.equal(quiet.report.pullRequest?.holdMarks, undefined);
    assert.equal(resolve.calls, 1, 'the refused comment was tried again');
  });

  it('a token refusal or a server failure while resolving a released comment in the trash is not final: the comment waits for a later run', async () => {
    const path = 'eng/notes/plan.md';
    const document = await suspendThenTrash(path);
    // A token refusal, then a server failure Linear reports with HTTP 200: neither is about the comment.
    const answers = [linearAnswer(401, 'AUTHENTICATION_ERROR'), linearAnswer(200, 'DEADLOCK_DETECTED')];
    let refused = true;
    const resolve = onResolve(() => (refused ? answers.shift() : undefined));
    checksOn(await rev(SUSPENDED), FAILED);
    await sync();
    checksOn(await rev(SUSPENDED), PASSED);
    const released = await sync();
    assert.ok(released.report.pullRequest?.suspended?.released);
    assert.equal(released.report.pullRequest?.holdMarks?.code, 'write-failed');
    assert.equal(released.report.pullRequest?.holdMarks?.unresolved, undefined);
    assert.ok(((await ids())[path] as { saved?: { hold?: unknown } } | undefined)?.saved?.hold !== undefined, 'the pending comment was forgotten');
    const again = await sync();
    assert.equal(again.report.pullRequest?.holdMarks?.code, 'write-failed');
    assert.equal(again.report.pullRequest?.holdMarks?.unresolved, undefined);
    // Then Linear answers about the comment itself: it refuses to resolve it
    // in the trash. That answer is final: reported once, not tried again.
    refused = false;
    const next = await sync();
    assert.equal(next.report.pullRequest?.holdMarks?.code, undefined);
    assert.deepEqual(next.report.pullRequest?.holdMarks?.unresolved?.map(({ path: where }) => where), [path]);
    assert.match(next.report.pullRequest?.holdMarks?.unresolved?.[0]?.error ?? '', /INPUT_ERROR/);
    assert.equal(commentsOf(document)[0]?.resolved, undefined);
    assert.equal((await ids())[path], undefined);
    assert.equal(resolve.calls, 3);
    const quiet = await sync();
    assert.equal(quiet.report.pullRequest?.holdMarks, undefined);
    assert.equal(resolve.calls, 3, 'the refused comment was tried again');
  });

  it('L5-32: a comment on a released document in the trash that Linear could not answer for yet is tried by the next run, which reports Linear\'s refusal', async () => {
    const path = 'eng/notes/plan.md';
    const document = await suspendThenTrash(path);
    let outage = true;
    const resolve = onResolve(() => (outage ? linearAnswer(500, 'INTERNAL_SERVER_ERROR') : undefined));
    checksOn(await rev(SUSPENDED), FAILED);
    await sync();
    checksOn(await rev(SUSPENDED), PASSED);
    const released = await sync();
    assert.ok(released.report.pullRequest?.suspended?.released);
    assert.equal(released.report.pullRequest?.holdMarks?.code, 'write-failed');
    assert.match(released.summary, /a later run goes on/);
    assert.equal(released.report.complete, false);
    // The release is recorded, and the comment's id stays until Linear answers about it.
    assert.equal((await h.fixture.remote.run(['cat-file', '-e', `refs/heads/main:${path}`], { okCodes: [0, 128] })).code, 128);
    const kept = (await ids())[path] as { saved?: { hold?: unknown }; releaseBase?: unknown } | undefined;
    assert.ok(kept?.saved?.hold !== undefined, 'the pending comment was forgotten');
    assert.equal(kept?.releaseBase, undefined);
    outage = false;
    const next = await sync();
    assert.equal(next.result.exitCode, 0, next.result.stderr);
    assert.equal(next.report.pullRequest?.holdMarks?.code, undefined);
    assert.deepEqual(next.report.pullRequest?.holdMarks?.unresolved?.map(({ path: where }) => where), [path]);
    assert.ok(next.summary.includes(`Linear refused to resolve the suspension comment of released documents: \`${path}\``), next.summary);
    assert.equal(commentsOf(document)[0]?.resolved, undefined);
    assert.equal(document.trashed, true);
    assert.equal((await ids())[path], undefined);
    assert.equal(resolve.calls, 2);
    const quiet = await sync();
    assert.equal(quiet.report.pullRequest?.holdMarks, undefined);
    assert.deepEqual(quiet.writes, []);
  });

  it('a released comment Linear could not resolve during an outage is resolved by the next run', async () => {
    const path = 'eng/notes/plan.md';
    await suspendOne(path);
    let outage = true;
    const resolve = onResolve(() => (outage ? linearAnswer(500, 'INTERNAL_SERVER_ERROR') : undefined));
    checksOn(await rev(SUSPENDED), FAILED);
    await sync();
    checksOn(await rev(SUSPENDED), PASSED);
    const released = await sync();
    assert.ok(released.report.pullRequest?.suspended?.released);
    assert.equal(released.report.pullRequest?.holdMarks?.code, 'write-failed');
    assert.match(released.summary, /a later run goes on/);
    assert.ok(((await ids())[path] as { saved?: { hold?: unknown } } | undefined)?.saved?.hold !== undefined, 'the pending comment was forgotten');
    outage = false;
    const next = await sync();
    assert.equal(next.result.exitCode, 0, next.result.stderr);
    assert.deepEqual(next.report.pullRequest?.holdMarks?.cleared, [path]);
    assert.match(next.summary, /Suspended documents in Linear: 1 cleared\./);
    assert.equal(commentsOf(await documentOf(path))[0]?.resolved, true);
    assert.equal(resolve.calls, 2);
    const quiet = await sync();
    assert.equal(quiet.report.pullRequest?.holdMarks, undefined);
  });

  it("L5-35: a mark Linear refuses names the document and Linear's code and message, and the next run sets it", async () => {
    const path = 'eng/notes/plan.md';
    await editInLinear(path, '# Plan\n\nHeld Linear edit.\n');
    await sync();
    checksOn(await rev(SYNC_BRANCH), FAILED);
    let refuse = true;
    const marks = onMutation('UpdateDocument', () => (refuse ? refusal('Argument Validation Error: icon') : undefined));
    const held = await sync();
    assert.ok(held.report.pullRequest?.suspended);
    assert.equal(held.report.complete, false);
    const report = held.report.pullRequest?.holdMarks;
    assert.equal(report?.code, 'write-failed');
    assert.deepEqual(report?.failure, { operation: 'UpdateDocument', path, error: 'LinearGraphQLError INPUT_ERROR HTTP 200', code: 'INPUT_ERROR', status: 200, request: 'request-35', message: 'Argument Validation Error: icon' });
    assert.ok(held.summary.includes(`The suspended marks did not finish (\`write-failed\`, \`UpdateDocument\` on \`${path}\`, \`LinearGraphQLError INPUT_ERROR HTTP 200\`: \`Argument Validation Error: icon\`); a later run goes on.`), held.summary);
    assert.equal(marks.calls, 1);
    refuse = false;
    checksOn(await rev(SUSPENDED), FAILED);
    const next = await sync();
    assert.deepEqual(next.report.pullRequest?.holdMarks?.set, [path]);
    assert.equal(next.report.pullRequest?.holdMarks?.failure, undefined);
    assert.equal((await documentOf(path)).icon, MARKS.suspended.icon);
  });

  it("a comment Linear refuses with a message that echoes the comment keeps the code and leaves the message out", async () => {
    const path = 'eng/notes/plan.md';
    await editInLinear(path, '# Plan\n\nHeld Linear edit.\n');
    await sync();
    checksOn(await rev(SYNC_BRANCH), FAILED);
    let refuse = true;
    onMutation('CommentOnDocument', () => (refuse ? refusal(`Variable "$input" got invalid value { body: "${HOLD_FAILED}" }`) : undefined));
    const held = await sync();
    const report = held.report.pullRequest?.holdMarks;
    assert.equal(report?.code, 'write-failed');
    assert.equal(report?.failure?.path, path);
    assert.equal(report?.failure?.code, 'INPUT_ERROR');
    assert.equal(report?.failure?.message, MESSAGE_WITHHELD);
    for (const text of [held.summary, JSON.stringify(held.report)]) assert.ok(!text.includes(HOLD_FAILED.slice(0, 40)), 'the comment was quoted');
    refuse = false;
    checksOn(await rev(SUSPENDED), FAILED);
    const next = await sync();
    assert.deepEqual(next.report.pullRequest?.holdMarks?.set, [path]);
    assert.equal(commentsOf(await documentOf(path)).length, 1);
  });
});
