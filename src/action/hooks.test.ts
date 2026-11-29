// The hooks step's failure line: an error with a line break stays one workflow command.

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runHooksStep } from './hooks.ts';

it('reports a failure as one escaped error command, whatever lines its message holds', async () => {
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    // A stage folder that does not exist, named with a line break and a command after it.
    code = await runHooksStep({ RUNNER_TEMP: '/nonexistent-stage\n::warning::injected', GITHUB_WORKSPACE: process.cwd() });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(code, 1);
  // The test runner reports on the same stream in chunks of its own; the step's are its workflow commands.
  const lines = written.filter((chunk) => chunk.startsWith('::')).join('').split(/\r?\n/).filter((line) => line !== '');
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0] ?? '', /^::error::security hooks: .*%0A::warning::injected/);
});
