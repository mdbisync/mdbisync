// A setup whose initial sync does not succeed stops as env-blocked before any
// scenario step, and the run keeps that engine run's exit code and stderr.
// Setup runs its initial sync through the harness's own `run.initial-sync`
// step, with a stand-in script as the engine: no Linear or GitHub request is
// made.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cell } from '../../../src/run/summary.ts';
import type { LiveWorld, RunContext } from './context.ts';
import { runEngine, stderrTail, writeEngineEvidence, type EngineCall, type EngineResult } from './engine.ts';
import { startFaultProxy } from './fault-proxy.ts';
import { runNames } from './isolation.ts';
import { writeRunReport } from './report.ts';
import { classify, EnvBlockedError, ProductError, runGate, type ScenarioResult } from './results.ts';
import { SETUP_TIMEOUT_MS, setupDeadlineError, setupState, setupSyncFailure } from './runner.ts';
import type { Step } from './spec.ts';
import { runStep } from './steps.ts';

const root = mkdtempSync(join(tmpdir(), 'setup-sync-gate-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SECRET = 'client-secret-value-123';
const TOKEN = 'ghs_tokenvalue456';
const MINTED = 'ghs_mintedlater789';
const BEARER = 'lin_oauth_0123456789abcdefghijABCD';
const PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const KEY_LINE = PRIVATE_KEY.split('\n')[1]!;
const names = runNames('abc123');
const LINEAR_REF = `${names.refPrefix}/linear`;

/** A stand-in engine that writes stderr and any supplied summary and report before exiting. */
function standIn(name: string, options: { stderr: string; summary?: string; report?: unknown; exitCode: number }): string {
  const file = join(root, `${name}.mjs`);
  writeFileSync(file, [
    "import { writeFileSync } from 'node:fs';",
    `process.stderr.write(${JSON.stringify(options.stderr)});`,
    options.summary === undefined ? '' : `writeFileSync(process.env.GITHUB_STEP_SUMMARY, ${JSON.stringify(options.summary)});`,
    options.report === undefined ? '' : `writeFileSync(process.env.MDBISYNC_REPORT_FILE, ${JSON.stringify(JSON.stringify(options.report))});`,
    `process.exitCode = ${options.exitCode};`,
  ].join('\n'));
  return file;
}

/**
 * A converged setup whose engine is `engine` and whose sandbox lists `refs`.
 * Its steps go to the harness's own executors; the ones it ran are in `steps`.
 */
function setupRun(engine: string, refs: string[], proxyTokens: string[] = []) {
  const runDir = mkdtempSync(join(root, 'run-'));
  const steps: Step[] = [];
  let phase = 'setup state';
  const live = {
    sandbox: { runRefs: async () => refs.map((ref) => ({ ref, oid: '0'.repeat(40), runId: names.runId })) },
    engineApp: { clientId: 'client-id', clientSecret: SECRET },
    repository: 'owner/repo',
    githubToken: TOKEN,
    // A GitHub App token minted after the run started: the engine runs with it.
    getGithubToken: async () => MINTED,
    outputSecrets: new Set([TOKEN, SECRET, MINTED, `\n${PRIVATE_KEY}`]),
  } as unknown as LiveWorld;
  const ctx = {
    scenario: { id: 'L2-00', setup: { state: 'converged', fixtures: [] }, steps: [], checks: { assertions: [] } },
    names, runDir, live, proxy: proxyTokens.length === 0 ? null : { tokens: () => proxyTokens },
    checkpoints: { dir: join(runDir, 'hooks') },
    engine: { results: [], setupRuns: 0, env: {}, restores: [], release: engine },
    observations: new Map(),
    signal: new AbortController().signal,
    engineClone: async () => runDir,
    phase: (next: string) => { phase = next; },
    log: () => {},
  } as unknown as RunContext;
  const tools: { runStep(ctx: RunContext, step: Step): Promise<void> } = { runStep: async (stepCtx, step) => { steps.push(step); await runStep(stepCtx, step); } };
  const setup = async (): Promise<EnvBlockedError> => {
    const error = await setupState(ctx, live, tools).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof EnvBlockedError, `setup should stop as env-blocked, not with ${String(error)}`);
    return error;
  };
  return { ctx, steps, runDir, tools, setup, phase: () => phase };
}

describe('setup initial sync gate', () => {
  it('fails a mixed batch and writes a masked setup failure reason to its reports', async (t) => {
    const engine = standIn('batch-failed-setup', { stderr: `initial-sync: authorization Bearer ${BEARER}\n`, exitCode: 1 });
    const { ctx, runDir, setup } = setupRun(engine, []);
    const proxy = await startFaultProxy('https://example.test', { fetch: async () => Response.json({ data: {} }) });
    t.after(() => proxy.close());
    ctx.proxy = proxy;
    const response = await fetch(`${proxy.url}/graphql`, { method: 'POST', headers: { authorization: `Bearer ${BEARER}` } });
    await response.json();
    assert.deepEqual(proxy.tokens(), [BEARER]);
    const base: Omit<ScenarioResult, 'result'> = {
      id: ctx.scenario.id, level: 'L2', slice: 'smoke', mode: 'local', runId: ctx.names.runId,
      startedAt: new Date().toISOString(), durationMs: 0, engineRequests: 0,
      harnessRequests: 0, harnessAppRequests: 0, budgetWaitMs: 0, checks: [], cleanup: { ok: true },
    };
    const failed = { ...base, ...classify(await setup(), true) };
    const passing = { ...base, id: 'L2-01', ...classify(undefined, false) };
    const blocked = { ...base, id: 'L2-02', ...classify(new EnvBlockedError('budget'), false) };
    assert.deepEqual(runGate([passing, failed, blocked]), {
      ok: false,
      messages: [`setup initial sync failed: ${failed.id}`],
    });
    const files = writeRunReport({ harnessRunId: ctx.names.runId, startedAt: base.startedAt, finishedAt: base.startedAt, host: 'test', selection: {}, results: [failed] }, runDir);
    for (const file of [files.json, files.markdown]) {
      const text = readFileSync(file, 'utf8');
      assert.ok(!text.includes(BEARER));
      assert.match(text, /authorization Bearer \[masked\]/);
    }
  });

  it('stops as env-blocked when the initial sync made no request, wrote no report and exited non-zero', async () => {
    const engine = standIn('no-request', { stderr: `error: could not read the inputs (${SECRET}, ${MINTED})\n`, exitCode: 1 });
    const { ctx, steps, runDir, setup } = setupRun(engine, []);
    const error = await setup();
    assert.equal(error.message, "setup's initial sync did not succeed: exited with 1, wrote no readable report; stderr: error: could not read the inputs ([masked], [masked])");
    assert.equal(classify(error, false).result, 'env-blocked');
    // Only the initial sync ran: no fixture after it, no scenario step, and the setup did not end.
    assert.deepEqual(steps.map((step) => `${step.kind}.${step.action}`), ['run.initial-sync']);
    assert.equal(ctx.observations.has('start.time'), false);
    // The run's evidence keeps the exit code and the masked stderr beside the report.
    const exit = JSON.parse(readFileSync(join(runDir, 'engine-0', 'exit.json'), 'utf8'));
    assert.deepEqual(exit, { command: 'initial-sync', exitCode: 1, signal: null, timedOut: false, durationMs: exit.durationMs, report: 'missing' });
    assert.equal(readFileSync(join(runDir, 'engine-0', 'engine.stderr'), 'utf8'), 'error: could not read the inputs ([masked], [masked])\n');
  });

  it('stops as env-blocked when the initial sync wrote its documents and then stopped with state-moved', async () => {
    const request = JSON.stringify({ operation: 'DocumentCreate', kind: 'mutation', attempt: 1, status: 200, durationMs: 80 });
    const report = { ok: true, code: 'state-moved', initialSync: { complete: false, code: 'state-moved', created: Array.from({ length: 12 }, (_, i) => `docs/${i}.md`) } };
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
    assert.equal((await run.setup()).message, "setup's initial sync did not succeed: ran out of time, wrote no readable report; stderr: initial-sync: writing documents");
  });

  it('marks an unimplemented setup initial sync as a gate failure even for an expected-red scenario', async () => {
    // The engine's answer for a command that has not landed: its declared exit code and message.
    const engine = standIn('not-implemented', { stderr: 'initial-sync: not implemented\n', exitCode: 11 });
    const { setup } = setupRun(engine, []);
    assert.deepEqual(classify(await setup(), true), {
      result: 'env-blocked',
      reason: "setup's initial sync did not succeed: exited with 11, wrote no readable report; stderr: initial-sync: not implemented",
      setupInitialSyncFailed: true,
    });
  });

  it('keeps the step\'s own error when the initial sync succeeded', async () => {
    const ok = standIn('ok', { stderr: '', report: { ok: true, code: null, initialSync: { complete: true } }, exitCode: 0 });
    for (const error of [new Error('failed snapshot'), new EnvBlockedError('failed snapshot')]) {
      const after = setupRun(ok, [LINEAR_REF]);
      after.tools.runStep = async (ctx, next) => { await runStep(ctx, next); throw error; };
      await assert.rejects(setupState(after.ctx, after.ctx.live!, after.tools), (caught) => caught === error);
    }
  });

  it('marks a setup initial sync that cannot start as a gate failure', async () => {
    const run = setupRun('unused', []);
    const error = new EnvBlockedError('the engine clone could not be made');
    run.tools.runStep = async () => { throw error; };
    assert.deepEqual(classify(await run.setup(), false), {
      result: 'env-blocked', reason: error.message, setupInitialSyncFailed: true,
    });
  });

  it('only marks the setup deadline while the initial sync is in progress', async () => {
    const ok = standIn('deadline', { stderr: '', report: { ok: true }, exitCode: 0 });
    const run = setupRun(ok, [LINEAR_REF]);
    const deadlineOutcome = () => classify(setupDeadlineError(run.phase(), SETUP_TIMEOUT_MS, 0, run.ctx.engine), false);
    assert.equal(deadlineOutcome().setupInitialSyncFailed, undefined);
    run.tools.runStep = async (ctx, step) => {
      assert.equal(deadlineOutcome().setupInitialSyncFailed, true);
      await runStep(ctx, step);
      // The step may still be taking a snapshot after the successful engine run.
      assert.equal(deadlineOutcome().setupInitialSyncFailed, undefined);
    };
    const snapshot = new Error('the starting pull requests could not be read');
    const live = run.ctx.live!;
    const runRefs = live.sandbox.runRefs;
    live.sandbox.runRefs = async () => {
      if (run.phase() === 'verify initial sync') assert.equal(deadlineOutcome().setupInitialSyncFailed, true);
      return runRefs.call(live.sandbox);
    };
    Object.assign(live, { rest: { pullRequests: async () => { throw snapshot; } } });
    await assert.rejects(setupState(run.ctx, live, run.tools), (caught) => caught === snapshot);
    assert.equal(deadlineOutcome().setupInitialSyncFailed, undefined);
  });

  it('keeps an out-of-space stop as env-blocked and adds the run\'s exit and stderr', async () => {
    const engine = standIn('no-space', { stderr: `error: ENOSPC: no space left on device, write (${SECRET}, ${BEARER})\n`, exitCode: 1 });
    const { setup } = setupRun(engine, [LINEAR_REF], [BEARER]);
    assert.deepEqual(classify(await setup(), false), {
      result: 'env-blocked',
      reason: "the engine's initial-sync run ran out of disk space (ENOSPC: No space left on device); the initial sync exited with 1; stderr: error: ENOSPC: no space left on device, write ([masked], [masked])",
      setupInitialSyncFailed: true,
    });
  });

  it('stops as env-blocked when the state refs cannot be read after the initial sync', async () => {
    const engine = standIn('refs-unreadable', { stderr: '', report: { ok: true, code: null, initialSync: { complete: true } }, exitCode: 0 });
    const run = setupRun(engine, []);
    // Git's error names the command and its remote; only its first line goes into the reason, masked.
    const live = run.ctx.live!;
    live.sandbox.runRefs = async () => {
      const token = 'ghs_abcdefghij0123456789ABCD';
      live.outputSecrets!.add(token);
      throw new Error(`git ls-remote exited with 128: fatal: could not read from remote (${token})\ngit ls-remote --refs https://example.invalid/repo.git`);
    };
    assert.equal((await run.setup()).message, "setup could not read the run's state refs after its initial sync (git ls-remote exited with 128: fatal: could not read from remote ([masked])); stderr was empty");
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
    assert.equal(await setupSyncFailure([run({ report: null })], present), 'exited with 0 but wrote no readable report');
    assert.equal(await setupSyncFailure([run({ report: { ok: false, code: 'missing-permission' } })], present), 'exited with 0 (missing-permission) but its report does not say ok');
    assert.equal(await setupSyncFailure([run({ report: {} })], present), 'exited with 0 but its report does not say ok');
    assert.equal(await setupSyncFailure([run({ exitCode: 3, report: { ok: false, code: 'linear-credential-failed' } })], present), 'exited with 3 (linear-credential-failed)');
    assert.equal(await setupSyncFailure([run({ exitCode: null, signal: 'SIGKILL', report: null })], present), 'was killed by SIGKILL, wrote no readable report');
    assert.equal(await setupSyncFailure([], present), 'setup recorded 0 engine run(s) (none), not one initial sync');
    assert.equal(await setupSyncFailure([run({ command: 'sync' })], present), 'setup recorded 1 engine run(s) (sync), not one initial sync');
  });
});

describe('engine evidence', () => {
  const files = (dir: string, suffix = '') => ({ reportFile: join(dir, `report.json${suffix}`), summaryFile: join(dir, `summary.md${suffix}`) });
  const result: EngineResult = {
    command: 'sync', exitCode: 5, signal: null, notImplemented: false, timedOut: false, durationMs: 1, stdout: '', stderr: `stopped ${SECRET}\n`, summary: '', report: null,
  };

  it('masks run credentials in the summary and nested report text', async () => {
    const gitCredential = Buffer.from(`x-access-token:${MINTED}`).toString('base64');
    const engine = standIn('credential-evidence', {
      stderr: '',
      summary: `Inputs: ${SECRET}, ${MINTED}\n| ${cell(MINTED)} |\n`,
      report: { ok: false, pushes: [{ stderr: `refused (${gitCredential})` }] },
      exitCode: 5,
    });
    const { runDir, setup } = setupRun(engine, []);
    await setup();
    const evidence = join(runDir, 'engine-0');
    assert.equal(readFileSync(join(evidence, 'summary.md'), 'utf8'), 'Inputs: [masked], [masked]\n| [masked] |\n');
    assert.deepEqual(JSON.parse(readFileSync(join(evidence, 'report.json'), 'utf8')), {
      ok: false, pushes: [{ stderr: 'refused ([masked])' }],
    });
  });

  it('masks a private key with escaped line breaks and an isolated key line', async () => {
    const escapedKey = PRIVATE_KEY.replaceAll('\n', '\\n');
    const engine = standIn('key-evidence', {
      stderr: `key line: ${KEY_LINE}\n`,
      summary: `key: ${escapedKey}\n`,
      report: { ok: false, keys: [PRIVATE_KEY, escapedKey, KEY_LINE] },
      exitCode: 5,
    });
    const { runDir, setup } = setupRun(engine, []);
    await setup();
    const evidence = join(runDir, 'engine-0');
    assert.equal(readFileSync(join(evidence, 'summary.md'), 'utf8'), 'key: [masked]\n');
    assert.deepEqual(JSON.parse(readFileSync(join(evidence, 'report.json'), 'utf8')), {
      ok: false, keys: ['[masked]', '[masked]', '[masked]'],
    });
    assert.equal(readFileSync(join(evidence, 'engine.stderr'), 'utf8'), 'key line: [masked]\n');
  });

  it('gives each parallel run of one step its own files', () => {
    const dir = mkdtempSync(join(root, 'parallel-'));
    writeEngineEvidence(files(dir, '.0'), { ...result, exitCode: 0, stderr: 'first\n' }, []);
    writeEngineEvidence(files(dir, '.1'), result, [SECRET]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'exit.0.json'), 'utf8')).exitCode, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, 'exit.1.json'), 'utf8')).exitCode, 5);
    assert.equal(readFileSync(join(dir, 'engine.0.stderr'), 'utf8'), 'first\n');
    assert.equal(readFileSync(join(dir, 'engine.1.stderr'), 'utf8'), 'stopped [masked]\n');
  });

  it('records a run that ran out of time from the process itself', async () => {
    const dir = mkdtempSync(join(root, 'timeout-'));
    const engine = join(root, 'hangs.mjs');
    writeFileSync(engine, "process.stderr.write('started\\n'); setTimeout(() => {}, 60_000);\n");
    const call: EngineCall = {
      command: 'initial-sync', names, cwd: dir, repository: 'owner/repo', hooksDir: join(dir, 'hooks'), reportFile: join(dir, 'report.json'), summaryFile: join(dir, 'summary.md'),
      linearUrl: 'http://127.0.0.1:9', credentials: { linearClientId: 'client-id', linearClientSecret: SECRET, githubToken: TOKEN }, extraEnv: { MDBISYNC_ENGINE: engine }, timeoutMs: 1_000,
    };
    const ran = await runEngine(call);
    assert.equal(ran.timedOut, true);
    const exit = JSON.parse(readFileSync(join(dir, 'exit.json'), 'utf8'));
    assert.deepEqual({ ...exit, durationMs: 0 }, { command: 'initial-sync', exitCode: null, signal: 'SIGKILL', timedOut: true, durationMs: 0, report: 'missing' });
    assert.equal(readFileSync(join(dir, 'engine.stderr'), 'utf8'), 'started\n');
  });

  it('keeps the exit status and discards an interrupted report and its temporary files', async () => {
    const engine = join(root, 'partial-report.mjs');
    writeFileSync(engine, `
      import { writeFileSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      const report = process.env.MDBISYNC_REPORT_FILE;
      const partial = ${JSON.stringify(`{"error":"${SECRET.slice(0, -1)}`)};
      writeFileSync(report, partial);
      writeFileSync(join(dirname(report), '.report.tmp'), partial);
      process.stdout.write(dirname(report));
      process.exitCode = 5;
    `);
    const { ctx, runDir, setup } = setupRun(engine, []);
    await setup();
    const evidence = join(runDir, 'engine-0');
    assert.equal(JSON.parse(readFileSync(join(evidence, 'exit.json'), 'utf8')).report, 'unreadable');
    assert.equal(existsSync(files(evidence).reportFile), false);
    const rawDir = ctx.engine.results[0]!.stdout;
    assert.ok(rawDir.length > 0);
    assert.equal(existsSync(rawDir), false);
  });

  it('masks short credentials and records an unwritten report', () => {
    const dir = mkdtempSync(join(root, 'unwritten-'));
    const paths = files(dir);
    mkdirSync(paths.reportFile);
    const report = { error: 'key abc used' };
    writeEngineEvidence(paths, { ...result, report, stderr: 'key abc used\n' }, ['abc'], { report: JSON.stringify(report) });
    assert.equal(JSON.parse(readFileSync(join(dir, 'exit.json'), 'utf8')).report, 'unwritten');
    assert.equal(readFileSync(join(dir, 'engine.stderr'), 'utf8'), 'key [masked] used\n');
  });

  it('keeps the end of a long stderr', () => {
    const dir = mkdtempSync(join(root, 'long-'));
    writeEngineEvidence(files(dir), { ...result, stderr: `${'x'.repeat(70 * 1024)}end\n` }, []);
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
    // A secret that holds another one is masked whole.
    assert.equal(stderrTail('token abc123xyz789', ['abc123', 'abc123xyz789']), 'token [masked]');
  });
});
