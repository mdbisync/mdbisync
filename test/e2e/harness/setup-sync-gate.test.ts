// A setup whose initial sync does not succeed stops as env-blocked before any
// scenario step, and the run keeps that engine run's exit code and stderr.
// Setup runs its initial sync through the harness's own `run.initial-sync`
// step, with a stand-in script as the engine: no Linear or GitHub request is
// made.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { LiveWorld, RunContext } from './context.ts';
import { stderrTail, writeEngineEvidence, type EngineResult } from './engine.ts';
import { runNames } from './isolation.ts';
import { classify, EnvBlockedError, NotImplementedError, ProductError } from './results.ts';
import { setupState, setupSyncFailure } from './runner.ts';
import type { Step } from './spec.ts';
import { runStep } from './steps.ts';

const root = mkdtempSync(join(tmpdir(), 'setup-sync-gate-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SECRET = 'client-secret-value-123';
const TOKEN = 'ghs_tokenvalue456';
const MINTED = 'ghs_mintedlater789';
const names = runNames('abc123');
const LINEAR_REF = `${names.refPrefix}/linear`;

/** A stand-in engine: a script that writes `stderr`, the report `report` (none when undefined) to the engine's report-file input, and exits with `exitCode`. */
function standIn(name: string, options: { stderr: string; report?: unknown; exitCode: number }): string {
  const file = join(root, `${name}.mjs`);
  writeFileSync(file, [
    "import { writeFileSync } from 'node:fs';",
    `process.stderr.write(${JSON.stringify(options.stderr)});`,
    options.report === undefined ? '' : `writeFileSync(process.env.MDBISYNC_REPORT_FILE, ${JSON.stringify(JSON.stringify(options.report))});`,
    `process.exitCode = ${options.exitCode};`,
  ].join('\n'));
  return file;
}

/**
 * A converged setup whose engine is `engine` and whose sandbox lists `refs`.
 * Its steps go to the harness's own executors; the ones it ran are in `steps`.
 */
function setupRun(engine: string, refs: string[]) {
  const runDir = mkdtempSync(join(root, 'run-'));
  const steps: Step[] = [];
  const live = {
    sandbox: { runRefs: async () => refs.map((ref) => ({ ref, oid: '0'.repeat(40), runId: names.runId })) },
    engineApp: { clientId: 'client-id', clientSecret: SECRET },
    repository: 'owner/repo',
    githubToken: TOKEN,
    // A GitHub App token minted after the run started: the engine runs with it.
    getGithubToken: async () => MINTED,
    outputSecrets: new Set([TOKEN, SECRET, MINTED]),
  } as unknown as LiveWorld;
  const ctx = {
    scenario: { id: 'L2-00', setup: { state: 'converged', fixtures: [] }, steps: [], checks: { assertions: [] } },
    names, runDir, live, proxy: null,
    checkpoints: { dir: join(runDir, 'hooks') },
    engine: { results: [], setupRuns: 0, env: {}, restores: [], release: engine },
    observations: new Map(),
    signal: new AbortController().signal,
    engineClone: async () => runDir,
    log: () => {},
  } as unknown as RunContext;
  const tools: { runStep(ctx: RunContext, step: Step): Promise<void> } = { runStep: async (stepCtx, step) => { steps.push(step); await runStep(stepCtx, step); } };
  const setup = async (): Promise<EnvBlockedError> => {
    const error = await setupState(ctx, live, tools).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof EnvBlockedError, `setup should stop as env-blocked, not with ${String(error)}`);
    return error;
  };
  return { ctx, steps, runDir, tools, setup };
}

describe('setup initial sync gate', () => {
  it('stops as env-blocked when the initial sync made no request, wrote no report and exited non-zero', async () => {
    const engine = standIn('no-request', { stderr: `error: could not read the inputs (${SECRET}, ${MINTED})\n`, exitCode: 1 });
    const { ctx, steps, runDir, setup } = setupRun(engine, []);
    const error = await setup();
    assert.equal(error.message, "setup's initial sync did not succeed: exited with 1, wrote no report; stderr: error: could not read the inputs ([masked], [masked])");
    assert.equal(classify(error, false).result, 'env-blocked');
    // Only the initial sync ran: no fixture after it, no scenario step, and the setup did not end.
    assert.deepEqual(steps.map((step) => `${step.kind}.${step.action}`), ['run.initial-sync']);
    assert.equal(ctx.observations.has('start.time'), false);
    // The run's evidence keeps the exit code and the masked stderr beside the report.
    const exit = JSON.parse(readFileSync(join(runDir, 'engine-0', 'exit.json'), 'utf8'));
    assert.deepEqual(exit, { command: 'initial-sync', exitCode: 1, signal: null, timedOut: false, durationMs: exit.durationMs, report: false });
    assert.equal(readFileSync(join(runDir, 'engine-0', 'engine.stderr'), 'utf8'), 'error: could not read the inputs ([masked], [masked])\n');
  });

  it('stops as env-blocked when the initial sync wrote its documents and then stopped with state-moved', async () => {
    const request = JSON.stringify({ operation: 'DocumentCreate', kind: 'mutation', attempt: 1, status: 200, durationMs: 80 });
    const report = { ok: true, code: null, initialSync: { complete: false, code: 'state-moved', created: Array.from({ length: 12 }, (_, i) => `docs/${i}.md`) } };
    const engine = standIn('state-moved', {
      stderr: `${request}\n${request}\ninitial-sync: the run stopped before it finished (state-moved); run it again\n`,
      report, exitCode: 5,
    });
    // The progress push before the refusal may have left a `linear` ref: the exit code decides either way.
    const { steps, runDir, setup } = setupRun(engine, [LINEAR_REF]);
    const error = await setup();
    assert.equal(error.message, "setup's initial sync did not succeed: exited with 5 (state-moved); stderr: initial-sync: the run stopped before it finished (state-moved); run it again");
    assert.equal(steps.length, 1);
    assert.equal(JSON.parse(readFileSync(join(runDir, 'engine-0', 'exit.json'), 'utf8')).exitCode, 5);
    // The evidence keeps the request log lines that the reason leaves out.
    assert.match(readFileSync(join(runDir, 'engine-0', 'engine.stderr'), 'utf8'), /DocumentCreate[\s\S]*state-moved/);
    assert.ok(existsSync(join(runDir, 'engine-0', 'report.json')));
  });

  it('stops as env-blocked when an initial sync that exited 0 recorded no linear state ref', async () => {
    const engine = standIn('no-ref', { stderr: '', report: { ok: true, code: null, initialSync: { complete: true } }, exitCode: 0 });
    const { setup } = setupRun(engine, []);
    assert.equal((await setup()).message, "setup's initial sync did not succeed: exited with 0 but recorded no linear state ref; stderr was empty");
  });

  it('stops as env-blocked when the step stopped on an initial sync that ran out of time', async () => {
    const engine = standIn('slow', { stderr: 'initial-sync: writing documents\n', exitCode: 0 });
    const run = setupRun(engine, [LINEAR_REF]);
    // The engine step stops on a recorded run that timed out, after its 30 minutes; here the stand-in's run is marked so.
    const step = run.tools.runStep;
    run.tools.runStep = async (ctx, next) => {
      await step(ctx, next);
      Object.assign(ctx.engine.results.at(-1)!, { exitCode: null, signal: 'SIGKILL', timedOut: true });
      throw new ProductError('initial-sync did not finish within 30 minutes');
    };
    assert.equal((await run.setup()).message, "setup's initial sync did not succeed: ran out of time, wrote no report; stderr: initial-sync: writing documents");
  });

  it('keeps a command that is not implemented as it is', async () => {
    const engine = standIn('not-implemented', { stderr: 'initial-sync: not implemented\n', exitCode: 64 });
    const run = setupRun(engine, []);
    run.tools.runStep = async (ctx, next) => {
      await runStep(ctx, next);
      throw new NotImplementedError('initial-sync');
    };
    const error = await setupState(run.ctx, run.ctx.live!, run.tools).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof NotImplementedError);
  });

  it('stops as env-blocked when the state refs cannot be read after the initial sync', async () => {
    const engine = standIn('refs-unreadable', { stderr: '', report: { ok: true, code: null, initialSync: { complete: true } }, exitCode: 0 });
    const run = setupRun(engine, []);
    (run.ctx.live as unknown as { sandbox: { runRefs(): Promise<never> } }).sandbox.runRefs = async () => { throw new Error('ls-remote failed'); };
    assert.equal((await run.setup()).message, "setup could not read the run's state refs after its initial sync: ls-remote failed");
  });
});

describe('setupSyncFailure', () => {
  const run = (overrides: Partial<EngineResult>): EngineResult => ({
    command: 'initial-sync', exitCode: 0, signal: null, notImplemented: false, timedOut: false, durationMs: 1, stdout: '', stderr: '', summary: '',
    report: { ok: true, code: null, initialSync: { complete: true } }, ...overrides,
  });
  const present = async () => true;
  const absent = async () => false;

  it('passes a run that exited 0, wrote an ok report and recorded the linear ref', async () => {
    assert.equal(await setupSyncFailure([run({})], present), null);
  });

  it('names each way an initial sync can fail', async () => {
    assert.equal(await setupSyncFailure([run({})], absent), 'exited with 0 but recorded no linear state ref');
    assert.equal(await setupSyncFailure([run({ report: null })], present), 'exited with 0 but wrote no report');
    assert.equal(await setupSyncFailure([run({ report: { ok: false, code: 'missing-permission' } })], present), 'exited with 0 (missing-permission) but its report does not say ok');
    assert.equal(await setupSyncFailure([run({ report: {} })], present), 'exited with 0 but its report does not say ok');
    assert.equal(await setupSyncFailure([run({ exitCode: 3, report: { ok: false, code: 'linear-credential-failed' } })], present), 'exited with 3 (linear-credential-failed)');
    assert.equal(await setupSyncFailure([run({ exitCode: null, signal: 'SIGKILL', report: null })], present), 'was killed by SIGKILL, wrote no report');
    assert.equal(await setupSyncFailure([], present), 'setup recorded 0 engine run(s) (none), not one initial sync');
    assert.equal(await setupSyncFailure([run({ command: 'sync' })], present), 'setup recorded 1 engine run(s) (sync), not one initial sync');
  });
});

describe('engine evidence', () => {
  const result: EngineResult = {
    command: 'sync', exitCode: 5, signal: null, notImplemented: false, timedOut: false, durationMs: 1, stdout: '', stderr: `stopped ${SECRET}\n`, summary: '', report: null,
  };

  it('gives each parallel run of one step its own files', () => {
    const dir = mkdtempSync(join(root, 'parallel-'));
    writeEngineEvidence(join(dir, 'report.json.0'), { ...result, exitCode: 0, stderr: 'first\n' }, []);
    writeEngineEvidence(join(dir, 'report.json.1'), result, [SECRET]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'exit.0.json'), 'utf8')).exitCode, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, 'exit.1.json'), 'utf8')).exitCode, 5);
    assert.equal(readFileSync(join(dir, 'engine.0.stderr'), 'utf8'), 'first\n');
    assert.equal(readFileSync(join(dir, 'engine.1.stderr'), 'utf8'), 'stopped [masked]\n');
  });

  it('keeps the end of a long stderr', () => {
    const dir = mkdtempSync(join(root, 'long-'));
    writeEngineEvidence(join(dir, 'report.json'), { ...result, stderr: `${'x'.repeat(70 * 1024)}end\n` }, []);
    const kept = readFileSync(join(dir, 'engine.stderr'), 'utf8');
    assert.match(kept, /^\[first \d+ characters left out\]\n/);
    assert.ok(kept.endsWith('end\n'));
  });
});

describe('stderrTail', () => {
  it('keeps the last lines without request log entries, masks secrets and caps the length', () => {
    const request = JSON.stringify({ operation: 'Viewer', kind: 'query', attempt: 1, status: 200 });
    const stderr = ['warning: one', request, `error: ${SECRET} went wrong`, '', '{not json'].join('\n');
    assert.equal(stderrTail(stderr, [SECRET]), 'warning: one | error: [masked] went wrong | {not json');
    assert.equal(stderrTail(stderr, [SECRET], { lines: 1 }), '{not json');
    const long = stderrTail('x'.repeat(5_000), [], { chars: 100 });
    assert.equal(long.length, 100);
    assert.ok(long.startsWith('…'));
    assert.equal(stderrTail('x'.repeat(5_000), [], { chars: 1 }), '…x');
  });
});
