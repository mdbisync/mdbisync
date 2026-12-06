import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runScaleScript } from '../scale-test-helpers.ts';
import { DEFAULT_STATE_CONFIG, StateConfigError, localRef, refNameProblem, resolveStateConfig, stateRef, suspendedBranch, formatProblemsBranch } from './index.ts';

describe('state config', () => {
  it('uses the default names when nothing is given', () => {
    assert.deepEqual(resolveStateConfig(), DEFAULT_STATE_CONFIG);
    assert.deepEqual(resolveStateConfig({ trackedBranch: '', syncBranch: '  ', refPrefix: '' }), DEFAULT_STATE_CONFIG);
    assert.equal(stateRef(resolveStateConfig(), 'linear'), 'refs/mdbisync/linear');
  });

  it('accepts names for an isolated test run', () => {
    const config = resolveStateConfig({ trackedBranch: 't/4f1a9c/main', syncBranch: 't/4f1a9c/sync', refPrefix: 'refs/mdbisync-t/4f1a9c/' });
    assert.equal(config.refPrefix, 'refs/mdbisync-t/4f1a9c');
    assert.equal(stateRef(config, 'ids'), 'refs/mdbisync-t/4f1a9c/ids');
    assert.equal(stateRef(config, 'uploads'), 'refs/mdbisync-t/4f1a9c/uploads');
  });

  it('rejects repeated internal slashes in a ref prefix within a bound', () => {
    const result = runScaleScript<{ rejected: boolean; elapsedMs: number }>({ config: new URL('./config.ts', import.meta.url) }, `
      const refPrefix = 'refs/namespace/' + '/'.repeat(100_000) + 'state';
      let rejected = false;
      const start = performance.now();
      try {
        config.resolveStateConfig({ refPrefix });
      } catch (error) {
        rejected = error instanceof config.StateConfigError && error.message.includes('contains "//"');
      }
      console.log(JSON.stringify({ rejected, elapsedMs: performance.now() - start }));
    `, 10_000);
    assert.equal(result.rejected, true);
    assert.ok(result.elapsedMs < 1_000, `State config validation took ${result.elapsedMs} ms`);
  });

  it('keeps custom suspended lane names in the configured namespace', () => {
    assert.equal(suspendedBranch(resolveStateConfig()), 'mdbisync/suspended');
    assert.equal(suspendedBranch(resolveStateConfig({syncBranch:'linear-sync'})), 'linear-sync-suspended');
    assert.equal(suspendedBranch(resolveStateConfig({syncBranch:'suspended'})), 'suspended-suspended');
  });

  it('keeps the format problems branch in the configured namespace, apart from the tracked branch', () => {
    assert.equal(formatProblemsBranch(resolveStateConfig()), 'mdbisync/format-problems');
    assert.equal(formatProblemsBranch(resolveStateConfig({syncBranch:'t/4f1a9c/sync'})), 't/4f1a9c/format-problems');
    assert.equal(formatProblemsBranch(resolveStateConfig({syncBranch:'linear-sync'})), 'linear-sync-format-problems');
    assert.throws(() => resolveStateConfig({trackedBranch:'mdbisync/format-problems'}), StateConfigError);
    assert.throws(() => resolveStateConfig({trackedBranch:'mdbisync/format-problems/main'}), StateConfigError);
  });

  it('maps branches to remote-tracking refs and keeps state refs as they are', () => {
    const config = resolveStateConfig();
    assert.equal(localRef(config, 'refs/heads/mdbisync/linear'), 'refs/remotes/origin/mdbisync/linear');
    assert.equal(localRef(config, 'refs/mdbisync/ids'), 'refs/mdbisync/ids');
  });

  const invalid: [string, Parameters<typeof resolveStateConfig>[0]][] = [
    ['a prefix outside refs/', { refPrefix: 'mdbisync' }],
    ['a prefix that is refs/ itself', { refPrefix: 'refs' }],
    ['a prefix under refs/heads', { refPrefix: 'refs/heads/state' }],
    ['a prefix under refs/tags', { refPrefix: 'refs/tags' }],
    ['a prefix with ".."', { refPrefix: 'refs/a..b' }],
    ['a branch with a space', { trackedBranch: 'my branch' }],
    ['a branch with ".lock"', { syncBranch: 'sync.lock' }],
    ['a branch starting with "-"', { trackedBranch: '-main' }],
    ['a branch with "@{"', { syncBranch: 'a@{1}' }],
    ['the same tracked and sync branch', { trackedBranch: 'main', syncBranch: 'main' }],
    ['a tracked branch using the suspended lane name', { trackedBranch: 'mdbisync/suspended' }],
    ['a remote with a slash', { remote: 'a/b' }],
    ['a sync branch inside the tracked branch', { trackedBranch: 'main', syncBranch: 'main/sync' }],
    ['a tracked branch that is the sync branch folder', { trackedBranch: 'mdbisync' }],
  ];
  for (const [name, input] of invalid) {
    it(`refuses ${name}`, () => {
      assert.throws(() => resolveStateConfig(input), StateConfigError);
    });
  }

  it('checks ref names like git does', () => {
    assert.equal(refNameProblem('refs/mdbisync/linear'), null);
    assert.notEqual(refNameProblem('refs/x/.hidden'), null);
    assert.notEqual(refNameProblem('refs/x//y'), null);
    assert.notEqual(refNameProblem('refs/x/y.'), null);
    assert.notEqual(refNameProblem('refs/x/a~b'), null);
    assert.notEqual(refNameProblem('refs/x/a\tb'), null);
  });
});
