// Execute the live specs of editing across runs (L4-21 to L4-24) against local
// git and the same service fakes as the engine tests. The scenario's actions
// and assertions remain the live ones, the standing one-merge-base check
// included; only the services are fakes. As the live check workflow does in a
// scenario with `fault.checks`, the fake CI starts a check on each head when a
// run first reads its checks, except on a head GitHub calls conflicting, and
// `fault.checks` with `passed` passes the open head's check and every later
// one, so a run merges a head whose check passed while it captures newer edits.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { FakeCheck, FakeWorld } from '../../../src/setup/test-helpers.ts';
import { githubMergeTree } from '../../../src/state/test-helpers.ts';
import { ONE_MERGE_BASE } from './checks.ts';
import { DOCUMENTS, runOnFakeServices } from './fake-services.ts';
import { loadScenarios } from './spec.ts';

const PASSED: FakeCheck[] = [{ name: 'ci', status: 'completed', conclusion: 'success' }];

const CONTINUOUS = /^L4-2[1-4]$/;

it('the continuous editing specs are the four scenarios this file runs', () => {
  assert.deepEqual(loadScenarios().filter((s) => CONTINUOUS.test(s.id)).map((s) => s.id), ['L4-21', 'L4-22', 'L4-23', 'L4-24']);
});

for (const scenario of loadScenarios().filter((s) => CONTINUOUS.test(s.id))) {
  it(`${scenario.id}: live steps and assertions on fake services`, { timeout: 180_000 }, async (t) => {
    let world: FakeWorld | undefined;
    let passing = false;
    const outcomes = await runOnFakeServices(t, scenario, DOCUMENTS, {
      prepare: (fakes, { fixture, trackedBranch }) => {
        world = fakes;
        // As live, only a scenario with a `fault.checks` step has the check workflow.
        if (!scenario.steps.some((step) => step.kind === 'fault' && step.action === 'checks')) return;
        fakes.github.ci = async (sha) => {
          if ((await githubMergeTree(fixture, `refs/heads/${trackedBranch}`, sha)) === undefined) return undefined;
          return passing ? PASSED : [{ name: 'ci', status: 'in_progress' }];
        };
      },
      steps: {
        'fault.checks': async (ctx, args) => {
          assert.equal(args.status, 'passed', 'these specs only pass checks');
          passing = true;
          const head = (await ctx.live!.sandbox.runRefs()).find((ref) => ref.ref === `refs/heads/${ctx.names.syncBranch}`)?.oid;
          // A head with no check (GitHub called it conflicting) gets none now either.
          if (head !== undefined && (world!.github.checks!.get(head)?.length ?? 0) > 0) world!.github.checks!.set(head, PASSED);
        },
      },
    });
    assert.ok(outcomes.some((outcome) => outcome.name === ONE_MERGE_BASE), 'the standing check did not run');
    assert.deepEqual(outcomes.filter((outcome) => !outcome.ok), []);
  });
}
