// Runs the engine's command line for a scenario (local mode): in the run's
// working clone, with the run's own branches and state-ref prefix, Linear
// behind the fault proxy and the test hooks on.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RemoteRequests } from './request-accounting.ts';
import { COMMANDS, type CommandName } from '../../../src/commands.ts';
import { cell } from '../../../src/run/summary.ts';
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
  /** Reads the run's credentials at exit, including tokens learned while the engine ran. */
  evidenceSecrets?: () => readonly string[];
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
  // Keep the engine's raw files and any interrupted report write out of the run folder.
  const rawDir = mkdtempSync(join(tmpdir(), 'mdbisync-engine-'));
  const rawCall = { ...call, reportFile: join(rawDir, 'report.json'), summaryFile: join(rawDir, 'summary.md') };
  // A run's own engine (the `title-paths` fixture's release) comes in the call's extra environment.
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [engineEntry({ ...env, ...call.extraEnv }), call.command], {
      cwd: call.cwd,
      env: engineEnv(rawCall, env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    rmSync(rawDir, { recursive: true, force: true });
    throw error;
  }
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
  const done = new Promise<EngineResult>((resolve, reject) => {
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', stop);
      try {
        const raw = readEngineOutput(rawDir, rawCall);
        const result: EngineResult = {
          command: call.command,
          exitCode,
          signal,
          notImplemented: exitCode === COMMANDS[call.command].notImplementedExitCode && stderr.includes('not implemented'),
          timedOut,
          durationMs: Date.now() - started,
          stdout,
          stderr,
          summary: raw.summary ?? '',
          report: parseReport(raw.report),
          ...(call.credentialFault === undefined ? {} : { credentialFault: call.credentialFault }),
        };
        writeEngineEvidence(call, result, [...engineSecrets(call), ...(call.evidenceSecrets?.() ?? [])], raw);
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
  });
  return { child, done, kill: stop };
}

type EngineOutputFiles = Pick<EngineCall, 'reportFile' | 'summaryFile'>;
type EngineOutput = { report?: string | undefined; summary?: string | undefined };

function readEngineOutput(rawDir: string, files: EngineOutputFiles): EngineOutput {
  const read = (file: string): string | undefined => {
    try { return readFileSync(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  try {
    return { report: read(files.reportFile), summary: read(files.summaryFile) };
  } finally {
    rmSync(rawDir, { recursive: true, force: true });
  }
}

function parseReport(text: string | undefined): EngineResult['report'] {
  if (text === undefined) return null;
  try { return JSON.parse(text) as EngineResult['report']; }
  catch { return null; }
}

/** The call's secrets, which no evidence or log line may hold. */
export function engineSecrets(call: { credentials: Pick<EngineCall['credentials'], 'linearClientSecret' | 'githubToken'> }): string[] {
  return [call.credentials.linearClientSecret, call.credentials.githubToken].filter((secret) => secret !== '');
}

/** `text` with each of `secrets` replaced by `[masked]`, the longest first: a secret inside another does not leave the rest of it. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  return [...secrets].filter((secret) => secret !== '').sort((a, b) => b.length - a.length).reduce((masked, secret) => masked.split(secret).join('[masked]'), text);
}

/**
 * `error` with each of `secrets` masked in its message, its stack, its cause and the errors it aggregates, kept as
 * the same object so its class still decides how the run is classified. A thrown value that is not an Error becomes
 * its masked text.
 */
export function maskError(error: unknown, secrets: readonly string[]): unknown {
  const seen = new Set<Error>();
  const mask = (value: unknown): unknown => {
    if (!(value instanceof Error)) return maskSecrets(String(value), secrets);
    if (seen.has(value)) return value;
    seen.add(value);
    // Own properties: some errors (a DOMException) only have a getter for their message, which an assignment cannot replace.
    const set = (key: string, masked: unknown) => Object.defineProperty(value, key, { value: masked, writable: true, configurable: true, enumerable: false });
    try {
      set('message', maskSecrets(value.message, secrets));
      if (value.stack !== undefined) set('stack', maskSecrets(value.stack, secrets));
      if (value.cause !== undefined) set('cause', mask(value.cause));
      if (value instanceof AggregateError) set('errors', (value.errors as unknown[]).map(mask));
      return value;
    } catch {
      // An error that cannot take its masked text (a frozen one) is replaced by one with that text.
      return new Error(maskSecrets(value.message, secrets));
    }
  };
  return mask(error);
}

/** At most this many characters of an engine run's stderr go into its evidence: the end, where a crash or a stop is. */
export const STDERR_EVIDENCE_CHARS = 64 * 1024;

/** Redacts string literals in valid JSON while preserving its formatting. */
export function maskJsonStrings(text: string, secrets: readonly string[]): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => {
    const value = JSON.parse(literal) as string;
    const masked = maskSecrets(value, secrets);
    return masked === value ? literal : JSON.stringify(masked);
  });
}

/**
 * Masks the local engine's summary and report and keeps `exit.json` (exit code,
 * signal, timeout, duration) and the masked end of stderr. A report file with a suffix (`report.json.1`
 * of a parallel run) gives both files that suffix (`exit.1.json`,
 * `engine.1.stderr`), so parallel runs keep their own. The engine's request log
 * lines hold no content or tokens; the night scan reads the `.stderr` file for
 * content canaries like the run's other logs.
 */
export function writeEngineEvidence({ reportFile, summaryFile }: EngineOutputFiles, result: EngineResult, secrets: readonly string[], raw: EngineOutput = {}): void {
  const keep = (file: string, text: string): boolean => {
    try { writeFileSync(file, text); return true; }
    catch { return false; }
  };
  // Incomplete JSON can end partway through a credential. Keep only the exit status for it.
  const report = raw.report === undefined ? 'missing' : result.report === null ? 'unreadable'
    : keep(reportFile, maskJsonStrings(raw.report, secrets)) ? 'read' : 'unwritten';
  if (raw.summary !== undefined) keep(summaryFile, maskSecrets(raw.summary, [...secrets, ...secrets.map(cell)]));
  const suffix = /^report\.json\.(.+)$/.exec(basename(reportFile))?.[1];
  const name = (stem: string, extension: string) => join(dirname(reportFile), suffix === undefined ? `${stem}.${extension}` : `${stem}.${suffix}.${extension}`);
  // Evidence writes are best effort. Only sanitized text is ever written here.
  const { command, exitCode, signal, timedOut, durationMs } = result;
  keep(name('exit', 'json'), `${JSON.stringify({ command, exitCode, signal, timedOut, durationMs, report }, null, 2)}\n`);
  const stderr = maskSecrets(result.stderr, secrets);
  const kept = stderr.length > STDERR_EVIDENCE_CHARS ? `[first ${stderr.length - STDERR_EVIDENCE_CHARS} characters left out]\n${stderr.slice(-STDERR_EVIDENCE_CHARS)}` : stderr;
  keep(name('engine', 'stderr'), kept);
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
