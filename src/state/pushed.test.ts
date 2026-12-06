import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PushedKey } from './pushed.ts';
import { commitIds, LANE_BASES_FILE, readLaneBases, readSyncPushed, readWrittenMacs } from './state.ts';
import { commitTree } from './objects.ts';
import { type Fixture, IDENTITY, createFixture } from './test-helpers.ts';

describe('state: signed records of the sync\'s own pushes', () => {
  const head = 'a'.repeat(40);
  const ref = 'refs/heads/mdbisync/linear';
  const key = new PushedKey('secret', 'Owner/Repo');

  it('takes a record it signed for the same branch and repository', () => {
    const record = key.record(ref, head);
    assert.match(record.mac, /^[0-9a-f]{64}$/);
    assert.equal(key.verified(ref, record), head);
    // GitHub compares repository names without case.
    assert.equal(new PushedKey('secret', 'owner/repo').verified(ref, record), head);
  });

  it('signs an initial sync\'s write receipt for its path, document, text and observed digest only', () => {
    const [path, id, hash, digest] = ['docs/plan.md', 'doc-1', 'b'.repeat(64), 'c'.repeat(64)];
    const mac = key.writtenMac(path, id, hash, digest);
    assert.match(mac, /^[0-9a-f]{64}$/);
    assert.equal(key.verifiesWritten(path, id, hash, digest, mac), true);
    assert.equal(key.verifiesWritten(path, id, hash, digest, undefined), false);
    assert.equal(key.verifiesWritten('docs/other.md', id, hash, digest, mac), false);
    assert.equal(key.verifiesWritten(path, 'doc-2', hash, digest, mac), false);
    assert.equal(key.verifiesWritten(path, id, 'd'.repeat(64), digest, mac), false);
    assert.equal(key.verifiesWritten(path, id, hash, 'e'.repeat(64), mac), false);
    assert.equal(new PushedKey('secret', 'owner/other').verifiesWritten(path, id, hash, digest, mac), false);
    assert.equal(new PushedKey('another secret', 'owner/repo').verifiesWritten(path, id, hash, digest, mac), false);
    assert.equal(key.verifiesWritten(path, id, hash, digest, mac.toUpperCase()), false);
  });

  it('authenticates observed digests for the original repository, path and document', () => {
    const path = 'docs/plan.md';
    const id = 'plan';
    const blob = 'a'.repeat(40);
    const digest = 'a'.repeat(64);
    const mac = key.observedMac(path, id, blob, digest);
    assert.equal(key.verifiesObserved(path, id, blob, digest, mac), true);
    assert.equal(key.verifiesObserved(path, id, blob, digest, undefined), false);
    assert.equal(key.verifiesObserved(path, id, blob, digest, 42), false);
    assert.equal(key.verifiesObserved(path, id, 'b'.repeat(40), digest, mac), false);
    assert.equal(key.verifiesObserved(path, id, blob, 'b'.repeat(64), mac), false);
    assert.equal(key.verifiesObserved('docs/other.md', id, blob, digest, mac), false);
    assert.equal(key.verifiesObserved(path, 'other', blob, digest, mac), false);
    assert.equal(new PushedKey('secret', 'owner/other').verifiesObserved(path, id, blob, digest, mac), false);
    assert.equal(new PushedKey('another secret', 'owner/repo').verifiesObserved(path, id, blob, digest, mac), false);
  });

  it('binds capture checkpoints to their message, commit and repository', () => {
    const parents = ['b'.repeat(40)];
    const text = 'Capture document ids';
    const mac = key.idsTrailersMac(head, parents, text);
    assert.equal(key.verifiesIdsTrailers(head, parents, text, mac), true);
    assert.equal(key.verifiesIdsTrailers(head, parents, 'Record document ids', mac), false);
    assert.equal(key.verifiesIdsTrailers('c'.repeat(40), parents, text, mac), false);
    assert.equal(key.verifiesIdsTrailers(head, [], text, mac), false);
    assert.equal(key.verifiesObservation(head, parents, text, mac), false);
    assert.equal(key.verifiesIdsTrailers(head, parents, text, key.observationMac(head, parents, text)), false);
    assert.equal(new PushedKey('secret', 'owner/other').verifiesIdsTrailers(head, parents, text, mac), false);
  });

  it('refuses a record without its signature, for another head, branch or repository, or under another secret', () => {
    const record = key.record(ref, head);
    assert.equal(key.verified(ref, undefined), undefined);
    assert.equal(key.verified(ref, { head }), undefined);
    assert.equal(key.verified(ref, { head: 'b'.repeat(40), mac: record.mac }), undefined);
    assert.equal(key.verified('refs/heads/mdbisync/suspended', record), undefined);
    assert.equal(new PushedKey('secret', 'owner/other').verified(ref, record), undefined);
    assert.equal(new PushedKey('another secret', 'owner/repo').verified(ref, record), undefined);
    assert.equal(key.verified(ref, { head, mac: `${record.mac.slice(0, 63)}${record.mac.endsWith('0') ? '1' : '0'}` }), undefined);
    assert.equal(key.verified(ref, { head, mac: record.mac.toUpperCase() }), undefined);
    assert.equal(key.verified(ref, { head, mac: 'not hex' }), undefined);
  });

  it('binds the lane bases to their branch, head, bases and repository', () => {
    const lane = 'refs/heads/mdbisync/suspended';
    const bases = { tracked: 'b'.repeat(40), linear: 'c'.repeat(40), view: 'd'.repeat(40) };
    const record = key.laneBases(lane, head, bases);
    assert.deepEqual(key.verifiedLaneBases(lane, record), { head, bases });
    assert.deepEqual(new PushedKey('secret', 'owner/repo').verifiedLaneBases(lane, record), { head, bases });
    const { view: _view, ...plain } = bases;
    for (const forged of [
      { ...record, head: 'e'.repeat(40) },
      { ...record, bases: { ...bases, linear: 'e'.repeat(40) } },
      { ...record, bases: { ...bases, tracked: 'e'.repeat(40) } },
      { ...record, bases: plain },
      { head, bases },
      { ...record, mac: record.mac.toUpperCase() },
    ]) assert.equal(key.verifiedLaneBases(lane, forged), undefined);
    assert.equal(key.verifiedLaneBases(ref, record), undefined);
    assert.equal(new PushedKey('secret', 'owner/other').verifiedLaneBases(lane, record), undefined);
    assert.equal(new PushedKey('other', 'owner/repo').verifiedLaneBases(lane, record), undefined);
  });

  it('binds a suspension episode to its lane, document and every field, not to its path', () => {
    const lane = 'refs/heads/mdbisync/suspended';
    const episode = { noticeId: '0b6f4c1e-8f4c-4c2a-9d7e-2f5a1b3c4d5e', head, pushed: head, pushedMac: 'b'.repeat(64), paths: ['docs/a.md', 'docs/b.png'], checks: ['ci'], timedOut: ['lint'], edited: true as const, editedFiles: ['docs/b.png'] };
    const mac = key.episodeMac(lane, 'doc-a', episode);
    assert.match(mac, /^[0-9a-f]{64}$/);
    assert.equal(key.verifiesEpisode(lane, 'doc-a', { ...episode, mac }), true);
    assert.equal(new PushedKey('secret', 'owner/repo').verifiesEpisode(lane, 'doc-a', { ...episode, mac }), true);
    const { timedOut: _timedOut, edited: _edited, editedFiles: _editedFiles, pushedMac: _pushedMac, ...plain } = episode;
    for (const forged of [
      { ...episode, noticeId: '1b6f4c1e-8f4c-4c2a-9d7e-2f5a1b3c4d5e' },
      { ...episode, head: 'c'.repeat(40) },
      { ...episode, pushed: 'c'.repeat(40) },
      { ...episode, pushedMac: 'c'.repeat(64) },
      { ...episode, paths: ['docs/a.md'] },
      { ...episode, paths: ['docs/b.png', 'docs/a.md'] },
      { ...episode, checks: ['ci', 'deploy'] },
      { ...episode, timedOut: [] },
      { ...episode, editedFiles: [] },
      plain,
    ]) assert.equal(key.verifiesEpisode(lane, 'doc-a', { ...forged, mac }), false);
    for (const value of [undefined, 42, mac.toUpperCase(), 'not hex']) assert.equal(key.verifiesEpisode(lane, 'doc-a', { ...episode, mac: value }), false);
    assert.equal(key.verifiesEpisode(lane, 'doc-b', { ...episode, mac }), false);
    assert.equal(key.verifiesEpisode(ref, 'doc-a', { ...episode, mac }), false);
    assert.equal(new PushedKey('secret', 'owner/other').verifiesEpisode(lane, 'doc-a', { ...episode, mac }), false);
    assert.equal(new PushedKey('other', 'owner/repo').verifiesEpisode(lane, 'doc-a', { ...episode, mac }), false);
    // An episode signed without its edit marks does not take them on later.
    const unmarked = key.episodeMac(lane, 'doc-a', plain);
    assert.equal(key.verifiesEpisode(lane, 'doc-a', { ...plain, mac: unmarked }), true);
    assert.equal(key.verifiesEpisode(lane, 'doc-a', { ...plain, edited: true, mac: unmarked }), false);
  });

  it('keeps the secret out of its serialized form', () => {
    assert.equal(JSON.stringify(key), '{}');
  });

  describe('in the state', () => {
    let fixture: Fixture;
    before(async () => { fixture = await createFixture(); });
    after(() => fixture.cleanup());
    const stored = (text: string) => commitTree(fixture.remote, { parents: [], base: null, changes: new Map([['sync-pushed.json', text]]), message: 'Record', identity: IDENTITY });

    it('reads a record as written and keeps it as it is when the ids change', async () => {
      const record = key.record(ref, head);
      const signed = await commitIds(fixture.remote, null, new Map(), IDENTITY, { syncPushed: record });
      assert.deepEqual(await readSyncPushed(fixture.remote, signed), record);
      const next = await commitIds(fixture.remote, signed, new Map([['docs/a.md', { id: 'doc-a' }]]), IDENTITY);
      assert.deepEqual(await readSyncPushed(fixture.remote, next), record);
    });

    it('reads a signature in any other form as none, so the record counts as none', async () => {
      for (const mac of ['ABC', 'F'.repeat(64), 42]) {
        const record = await readSyncPushed(fixture.remote, await stored(JSON.stringify({ head, mac })));
        assert.deepEqual(record, { head });
        assert.equal(key.verified(ref, record), undefined);
      }
      assert.deepEqual(await readSyncPushed(fixture.remote, await stored(JSON.stringify({ head }))), { head });
    });

    it('keeps the lane bases record when the ids change, and reads one in any other form as none', async () => {
      const record = key.laneBases('refs/heads/mdbisync/suspended', head, { tracked: 'b'.repeat(40), linear: 'c'.repeat(40) });
      const signed = await commitIds(fixture.remote, null, new Map(), IDENTITY, { laneBases: record });
      assert.deepEqual(await readLaneBases(fixture.remote, signed), record);
      const next = await commitIds(fixture.remote, signed, new Map([['docs/a.md', { id: 'doc-a' }]]), IDENTITY);
      assert.deepEqual(await readLaneBases(fixture.remote, next), record);
      const read = (text: string) => commitTree(fixture.remote, { parents: [], base: null, changes: new Map([[LANE_BASES_FILE, text]]), message: 'Record', identity: IDENTITY })
        .then((commit) => readLaneBases(fixture.remote, commit));
      for (const text of ['not json', 'null', '[]', JSON.stringify({ ...record, head: 'x' }), JSON.stringify({ ...record, bases: { tracked: 'b'.repeat(40) } }), JSON.stringify({ ...record, bases: { ...record.bases, view: 42 } })]) {
        assert.equal(await read(text), undefined);
      }
      assert.deepEqual(await read(JSON.stringify({ ...record, mac: 42 })), { head: record.head, bases: record.bases });
      // A file far larger than a record is none, and is not read whole.
      assert.equal(await read(JSON.stringify({ ...record, padding: 'x'.repeat(8192) })), undefined);
      const dropped = await commitIds(fixture.remote, next, new Map([['docs/a.md', { id: 'doc-a' }]]), IDENTITY, { laneBases: null });
      assert.equal(await readLaneBases(fixture.remote, dropped), undefined);
      assert.equal(await readLaneBases(fixture.remote, null), undefined);
    });

    it('reads write receipt signatures in any other form as none, so a resume only compares those documents', async () => {
      const mac = key.writtenMac('docs/a.md', 'doc-a', 'b'.repeat(64), 'c'.repeat(64));
      const macs = (text: string) => commitTree(fixture.remote, { parents: [], base: null, changes: new Map([['written-macs.json', text]]), message: 'Progress', identity: IDENTITY })
        .then((commit) => readWrittenMacs(fixture.remote, commit));
      assert.deepEqual(await macs(JSON.stringify({ 'docs/a.md': mac, 'docs/b.md': '', 'docs/c.md': 42, 'docs/d.md': mac.toUpperCase() })), new Map([['docs/a.md', mac]]));
      for (const text of ['not json', '[]', 'null', '"text"']) assert.deepEqual(await macs(text), new Map());
      const written = await commitIds(fixture.remote, null, new Map([['docs/a.md', { id: 'doc-a' }]]), IDENTITY, { written: new Map([['docs/a.md', 'b'.repeat(64)]]), writtenMacs: new Map([['docs/a.md', mac]]) });
      assert.deepEqual(await readWrittenMacs(fixture.remote, written), new Map([['docs/a.md', mac]]));
      assert.deepEqual(await readWrittenMacs(fixture.remote, null), new Map());
    });
  });
});
