// Execute the live spec of continuous typing in one Linear document while CI's fixing hooks fix it (L4-20) against
// local git and the same service fakes as the engine tests. The scenario's actions and assertions remain the live
// ones; only the services are fakes.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DOCUMENTS, runOnFakeServices } from './fake-services.ts';
import { loadScenarios } from './spec.ts';

const scenario = loadScenarios().find((s) => s.id === 'L4-20');

it('L4-20: live steps and assertions on fake services', { timeout: 180_000 }, async (t) => {
  assert.ok(scenario !== undefined, 'L4-20 is missing');
  const outcomes = await runOnFakeServices(t, scenario, DOCUMENTS);
  for (const outcome of outcomes) assert.equal(outcome.ok, true, JSON.stringify(outcome));
});
