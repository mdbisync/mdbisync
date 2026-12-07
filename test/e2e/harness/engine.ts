// Runs the engine's command line for a scenario (local mode): in the run's
// working clone, with the run's own branches and state-ref prefix, Linear
// behind the fault proxy and the test hooks on.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RemoteRequests } from './request-accounting.ts';
import { COMMANDS, type CommandName } from '../../../src/commands.ts';
import { HOOKS_DIR_ENV, HOOKS_ENV } from '../../../src/test-hooks.ts';
import type { RunNames } from './isolation.ts';
import { hookNpmEnv, repositoryNpmDir } from './hook-npm.ts';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** The command line under test; MDBISYNC_ENGINE overrides it (for example a built bundle). */
export function engineEntry(env: NodeJS.ProcessEnv = process.env): string {
  return env['MDBISYNC_ENGINE'] || join(REPO_ROOT, 'src/cli.ts');
}

/**
 * The engine reads each input from the environment as MDBISYNC_ followed by
 * the input's name in upper case with "-" replaced by "_"; an unset or empty
 * variable is "not given".
 */
export function inputEnv(name: string): string {
  return `MDBISYNC_${name.toUpperCase().replaceAll('-', '_')}`;
}

export interface EngineCall {
  command: CommandName;
  names: RunNames;
  /** initial-sync only. */
  direction?: string;
  confirm?: boolean;
  /** The merge grace for this call; 0 (deferred merging) when absent. */
  mergeGraceSeconds?: number;
  checkDeadlineMinutes?: number;
  cwd: string;
  /** owner/name of the sandbox repository. */
  repository: string;
  hooksDir: string;
  reportFile: string;
  summaryFile: string;
  linearUrl: string;
  /** `appSlug`: the slug of the App the GitHub token is of; absent for a token of the host's own. */
  credentials: { linearClientId: string; linearClientSecret: string; githubToken: string; appSlug?: string };
  /** The credential the scenario's fault made invalid for this call, if any. */
  credentialFault?: 'linear' | 'github';
  /** Test-hook settings for this call. */
  extraEnv: Record<string, string>;
  timeoutMs: number;
  /** Stops a local engine when its setup or run is cancelled. */
  signal?: AbortSignal;
}

export interface EngineResult {
  /** Present for Actions runs, including failed runs with no diagnostics. */
  remote?: RemoteRequests;
  /** An Actions run's conclusion (`success`, `failure`, `cancelled`, `timed_out`, …). */
  conclusion?: string | null;
  command: CommandName;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The command answered "not implemented": the feature has not landed. */
  notImplemented: boolean;
  timedOut: boolean;
  durationMs: number;
  /** Logs, kept only for the canary scan and failure reasons. */
  stdout: string;
  stderr: string;
  summary: string;
  securityCanary?: string;
  report: Record<string, unknown> | null;
  /** Set when the scenario made this call's credential invalid on purpose: a stop on it is the scenario's. */
  credentialFault?: 'linear' | 'github';
}

/** The engine's inputs for a call, as its environment. */
export function engineInputs(call: EngineCall): Record<string, string> {
  const inputs: Record<string, string> = {
    'linear-client-id': call.credentials.linearClientId,
    'linear-client-secret': call.credentials.linearClientSecret,
    'linear-api-url': call.linearUrl,
    'github-token': call.credentials.githubToken,
    repository: call.repository,
    'tracked-branch': call.names.trackedBranch,
    'sync-branch': call.names.syncBranch,
    'state-ref-prefix': call.names.refPrefix,
    'report-file': call.reportFile,
    // Most scenarios exercise deferred merging; a run's `mergeGraceSeconds` sets a positive grace.
    'merge-grace-seconds': String(call.mergeGraceSeconds ?? 0),
    // The test repository has no CI: its sync pull requests have no checks.
    'merge-without-checks': 'true',
  };
  if (call.checkDeadlineMinutes !== undefined) inputs['check-deadline-minutes'] = String(call.checkDeadlineMinutes);
  // The sync's commits name the App when the engine knows it, as in the workflows.
  if (call.credentials.appSlug !== undefined) inputs['app-slug'] = call.credentials.appSlug;
  if (call.command === 'initial-sync') {
    inputs.direction = call.direction ?? 'git-to-linear';
    if (call.confirm === true) inputs.confirm = 'true';
  }
  return Object.fromEntries(Object.entries(inputs).map(([name, value]) => [inputEnv(name), value]));
}

export interface RunningEngine {
  readonly child: ChildProcess;
  readonly done: Promise<EngineResult>;
  kill(): void;
}

/** A clean environment for the engine: only what it needs, never the harness's own secrets. */
export function engineEnv(call: EngineCall, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: hookNpmEnv(repositoryNpmDir(call.cwd), { PATH: env['PATH'] ?? '' }).PATH,
    HOME: env['HOME'],
    TMPDIR: env['TMPDIR'],
    LANG: 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    [HOOKS_ENV]: '1',
    [HOOKS_DIR_ENV]: call.hooksDir,
    GITHUB_STEP_SUMMARY: call.summaryFile,
    ...call.extraEnv,
    ...engineInputs(call),
  };
}

/** The action's `post` step (it revokes a run's Linear token, also after a killed run); MDBISYNC_ENGINE_POST overrides it. */
export function postEntry(env: NodeJS.ProcessEnv = process.env): string {
  return env['MDBISYNC_ENGINE_POST'] || join(REPO_ROOT, 'src/action/post.ts');
}

export function startEngine(call: EngineCall, env: NodeJS.ProcessEnv = process.env): RunningEngine {
  call.signal?.throwIfAborted();
  const started = Date.now();
  // A run's own engine (the `title-paths` fixture's release) comes in the call's extra environment.
  const child = spawn(process.execPath, [engineEntry({ ...env, ...call.extraEnv }), call.command], {
    cwd: call.cwd,
    env: engineEnv(call, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  // Git children must stop too, before cleanup removes their remote refs.
  const stop = () => {
    if (process.platform === 'win32' || child.pid === undefined) { child.kill('SIGKILL'); return; }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  call.signal?.addEventListener('abort', stop, { once: true });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, call.timeoutMs);
  child.on('error', (error) => {
    stderr += `could not start the engine: ${error.message}\n`;
  });
  const done = new Promise<EngineResult>((resolve) => {
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', stop);
      const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
      let report: Record<string, unknown> | null = null;
      try {
        const text = read(call.reportFile);
        report = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
      } catch {
        report = null;
      }
      const result: EngineResult = {
        command: call.command,
        exitCode,
        signal,
        notImplemented: exitCode === COMMANDS[call.command].notImplementedExitCode && stderr.includes('not implemented'),
        timedOut,
        durationMs: Date.now() - started,
        stdout,
        stderr,
        summary: read(call.summaryFile),
        report,
        ...(call.credentialFault === undefined ? {} : { credentialFault: call.credentialFault }),
      };
      writeEngineEvidence(call.reportFile, result, engineSecrets(call));
      resolve(result);
    });
  });
  return { child, done, kill: stop };
}

/** The call's secrets, which no evidence or log line may hold. */
export function engineSecrets(call: { credentials: Pick<EngineCall['credentials'], 'linearClientSecret' | 'githubToken'> }): string[] {
  return [call.credentials.linearClientSecret, call.credentials.githubToken].filter((secret) => secret !== '');
}

/** `text` with each of `secrets` replaced by `[masked]`, the longest first: a secret inside another does not leave the rest of it. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  return [...secrets].filter((secret) => secret !== '').sort((a, b) => b.length - a.length).reduce((masked, secret) => masked.split(secret).join('[masked]'), text);
}

/** At most this many characters of an engine run's stderr go into its evidence: the end, where a crash or a stop is. */
export const STDERR_EVIDENCE_CHARS = 64 * 1024;

/**
 * Keeps how a local engine run ended beside its report: `exit.json` (exit
 * code, signal, timeout, duration) and `engine.stderr`, the end of its stderr
 * with the call's secrets masked. A report file with a suffix (`report.json.1`
 * of a parallel run) gives both files that suffix (`exit.1.json`,
 * `engine.1.stderr`), so parallel runs keep their own. The engine's request log
 * lines hold no content or tokens; the night scan reads the `.stderr` file for
 * content canaries like the run's other logs.
 */
export function writeEngineEvidence(reportFile: string, result: EngineResult, secrets: readonly string[]): void {
  const suffix = /^report\.json\.(.+)$/.exec(basename(reportFile))?.[1];
  const name = (stem: string, extension: string) => join(dirname(reportFile), suffix === undefined ? `${stem}.${extension}` : `${stem}.${suffix}.${extension}`);
  try {
    const { command, exitCode, signal, timedOut, durationMs } = result;
    // `unreadable`: the engine wrote a report file that is empty or not JSON.
    const report = result.report !== null ? 'read' : existsSync(reportFile) ? 'unreadable' : 'missing';
    writeFileSync(name('exit', 'json'), `${JSON.stringify({ command, exitCode, signal, timedOut, durationMs, report }, null, 2)}\n`);
    const stderr = maskSecrets(result.stderr, secrets);
    const kept = stderr.length > STDERR_EVIDENCE_CHARS ? `[first ${stderr.length - STDERR_EVIDENCE_CHARS} characters left out]\n${stderr.slice(-STDERR_EVIDENCE_CHARS)}` : stderr;
    writeFileSync(name('engine', 'stderr'), kept);
  } catch {
    // Evidence is best effort: a run whose directory is gone still has its result.
  }
}

/** Whether a stderr line is one of the engine's request log entries (JSON with an `operation`). */
function isRequestLog(line: string): boolean {
  if (!line.startsWith('{')) return false;
  try { return typeof (JSON.parse(line) as { operation?: unknown }).operation === 'string'; }
  catch { return false; }
}

/**
 * The end of an engine run's stderr for a log line or a failure reason: its
 * last `lines` lines other than request log entries, joined by " | ", at most
 * `chars` characters (at least 2), with `secrets` masked. Empty when nothing is left.
 */
export function stderrTail(stderr: string, secrets: readonly string[], options: { lines?: number; chars?: number } = {}): string {
  const kept = maskSecrets(stderr, secrets).split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !isRequestLog(line));
  const text = kept.slice(-(options.lines ?? 10)).join(' | ');
  const chars = Math.max(options.chars ?? 1_000, 2);
  return text.length > chars ? `…${text.slice(-(chars - 1))}` : text;
}

export async function runEngine(call: EngineCall, env?: NodeJS.ProcessEnv): Promise<EngineResult> {
  return startEngine(call, env).done;
}
