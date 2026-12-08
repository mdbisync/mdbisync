// Step executors: one per `<kind>.<action>` of the spec schema.
//
// git steps commit as a person to the run's tracked branch (or, for the
// sync branch and CI fixes, to the run's sync branch); linear steps edit as
// editor-a or editor-b through their own API keys; run steps start the
// engine or the real workflows; fault steps arm the proxy, the engine's
// checkpoints or a change to the repository that `fault.clear` undoes; ui
// steps are left to the UI session's checklist. Every text a step writes is
// neutral work text with a run token, so I2 can find it on both sides.

import { formatProblemsBranch, type StateConfig } from '../../../src/state/config.ts';
import { HOOK_FIX_IDENTITY, HOOK_FIX_SUBJECT } from '../../../src/sync/fix-hooks.ts';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { delayDistribution, observedTokens } from './soak-report.ts';
import { pathVersions, missingEdits, presenceOf, tokenVerdicts, writeSoakFailure, SoakLedger, type SoakFailureReport, type SoakPresence } from './soak-evidence.ts';
import { cleanupKilledTokens } from './token-cleanup.ts';
import { createdFolderIn, CREATED_FOLDER_BEFORE_MOVE, recordRunView, takeView, tokenActive, watchesRunViews } from './subjects.ts';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMANDS, type CommandName } from '../../../src/commands.ts';
import { FIXED_RULES, type LintRule } from '../../../src/format/rules.ts';
import { LinearError, LinearStoppedError, LinearTokenError, isTransientLinearError } from '../../../src/linear/index.ts';
import { LINEAR_FACTS, linearLength } from '../../../src/linear/facts.ts';
import { resolveStateConfig, stateRef, suspendedBranch, Git } from '../../../src/state/index.ts';
import { STOP_AFTER_ENV, type Checkpoint } from '../../../src/test-hooks.ts';
import { BANK_DIR, goldenMarkdownPath, loadBank, probedFixtures, readOptional } from '../../probe/bank.ts';
import { runProbe } from '../../probe/probe.ts';
import { findDrift, keepReadbacks, recordedBank } from '../../probe/record.ts';
import { I1_DIFFERENCES_FILE, INVARIANT_CHECKS, contentCanaries, fetchRef, editsFound, expectsDocument, holdsToken, lostEdits, readSides, recordRefs, snapshotRefs, bodyOf, type Sides } from './checks.ts';
import { isCheckpoint, KILLED_RUN_CHECKPOINT } from './checkpoints.ts';
import { faultChecks, rerunSuspendedCheck, ageCheck, sleepsByDesign, waitForCheckCompleted, waitForHeadChecks, CHECK_WAIT_MS } from './check-fault.ts';
import { type CheckState, mergeInProgress } from '../../../src/pull-request/merge.ts';
import { CHECK_NAME, CHECK_WORKFLOW_PATH, readCheckState } from '../../corpus/check-workflow.ts';
import { calloutDecoration, editParagraph, markerKindAt, noteSentence, removeMarker, resolveKeeping } from './conflicts.ts';
import { evidenceSecrets, nextToken, type RunContext } from './context.ts';
import { REPO_ROOT, engineEntry, engineEnv, runEngine, startEngine, type EngineCall, type EngineResult } from './engine.ts';
import { ciFixes, ciFixHook, fixtureEdit, paragraphEdit, seededPng, sha256 } from './fixtures.ts';
import { TYPING_METRICS } from './ui-checklist.ts';
import { commentsWithState, destinationKind, findTypedImage, imageGateRecord, imagePlace, imagesIn, placeLabel, typedImage, withoutImage, writtenImagePath, type ImageRepairSource, type TypedImageRecord } from './image-gate.ts';
import { hugeDocument, hugeDocumentRecord, hugeDocumentShortfall } from './huge-document.ts';
import { initFiles } from './init-files.ts';
import { newRunId } from './isolation.ts';
import { fixableSample, hashes, markerLines, offlineInput, parseFindings, readInput, runFormatCommand, writeInput } from './offline.ts';
import { soakDrainSyncs } from './soak-drain.ts';
import { describeServerError, failedOnGitHub, failedWorkflow, pullRequestStepClean, settleServerError, soakServerErrorPolicy } from './soak-recovery.ts';
import { burst, burstDocuments, burstEditCounts, realClock, soak, type Actor, type LoadDriver, type SoakBoundary, type SoakDriver, type SoakResult } from './load.ts';
import { ownedDocuments } from './ownership.ts';
import { EnvBlockedError, HarnessGapError, NotImplementedError, ProductError, runFailure, type CheckOutcome } from './results.ts';
import { commitStaged, HARNESS, repositoryHookEnv, installHooks, personCommit } from './sandbox.ts';
import { LINEAR_FORMAT_HOOK, LOCAL_REPOS, PRE_COMMIT_CONFIG, readHookConfig } from '../../../src/setup/hooks.ts';
import { validateSha } from '../../../src/release/package.ts';
import { parse, stringify } from 'yaml';
import { HOOK_REPOSITORY } from '../../corpus/tree.ts';
import type { Scenario, Step } from './spec.ts';
import { writeError } from './fault-proxy.ts';
import { lfsEndpoint, lfsUrlEnv, startLfsFaultProxy } from './lfs-fault-proxy.ts';
import { field, mutationsBetween, quietFailures, snapshotWorld, untouchedFailures, watchesRunWorld, writesBetween } from './quiet.ts';
import {
  commitAsPerson, createHelperProject, documentId, documentPaths, editorEdit, editorOf, folderTeam, live, MOVE_SOURCE_FOLDER, projectFolders, pull, readRunIds, readWorking, resolveDestination, setTarget, sibling, targetPath,
} from './step-helpers.ts';
import { ENGINE_ENV, UPGRADE_VIEW, pageOf, rememberPage, upgradeEngine } from './nesting.ts';
import { isGeneratedHeading } from '../../../src/mapping/nesting.ts';
import type { SandboxRest, WorkflowJob, WorkflowRun } from './github.ts';
import { blockerEvidence, environmentBlocker, firstFailedStep, hadReplaceableRun, jobsEvidence, jobSpans, latestScheduleTick, maxOverlap, runLogs, runResult, retainWorkflowOutput, safeWorkflowValue, SCHEDULE_PROOF_MAX_AGE_MS, schedulerBlocker, stopScheduledRun, waitForRegistration, waitForRequestTaken, waitForRun, waitForScheduledRun, workflowEvidence } from './workflows.ts';
import { outputCount, outputFile, outputText } from '../../../src/run/output.ts';
import { CANARY_FIXTURE, canaryFacts } from './security-canary.ts';
import { pinnedActionSha, prerequisiteErrors, readTemplate, renderScheduler, runGroup, runWorkflows, SCHEDULER_FILE, syncDispatchOnly, WORKFLOW_FILES, workflowFor } from './workflow-files.ts';

export { documentId, documentPaths, resolveDestination, sibling, targetPath };

export const ENGINE_TIMEOUT_MS = 30 * 60_000;
export const CHECKPOINT_TIMEOUT_MS = 10 * 60_000;
/** The longest one `pre-commit run` in a scratch repository may take; its hook environments are built before. */
export const PRE_COMMIT_TIMEOUT_MS = 10 * 60_000;

const execFileAsync = promisify(execFile);
/** The sync's workflow file in a repository. */
export const SYNC_WORKFLOW = WORKFLOW_FILES.sync;
/** The release commit actions mode runs, in place of the templates' pin. */
export const ACTION_SHA_ENV = 'MDBISYNC_TEST_ACTION_SHA';

/**
 * The format probe stopped for a reason in the environment, not in the probe
 * or the product: Linear stopped the client (rate limit, low budget), the
 * app's token could not be minted, or a request did not complete or met a
 * server error. Any other error is a finding and fails the scenario.
 */
export function isProbeEnvironmentError(error: unknown): boolean {
  if (error instanceof LinearStoppedError || error instanceof LinearTokenError) return true;
  return error instanceof LinearError && isTransientLinearError(error);
}

/** The release commit named by `MDBISYNC_TEST_ACTION_SHA`, or undefined when it is unset. */
export function actionShaUnderTest(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const actionSha = env[ACTION_SHA_ENV]?.trim() ?? '';
  if (actionSha !== '' && !/^[0-9a-f]{40}$/.test(actionSha)) throw new EnvBlockedError(`${ACTION_SHA_ENV} must be a full commit SHA`);
  return actionSha === '' ? undefined : actionSha;
}

/**
 * The release commit every workflow of actions mode runs. Actions mode tests
 * the release under test, never the templates' pin: that pin is the release
 * the templates were last moved to, which can be older than the templates'
 * own inputs, so a run on it fails for a reason the harness cannot tell from
 * the product's. Unset blocks the scenario before it installs anything.
 */
export function requiredActionSha(env: NodeJS.ProcessEnv = process.env): string {
  const actionSha = actionShaUnderTest(env);
  if (actionSha !== undefined) return actionSha;
  // The pin only illustrates the reason; a template without one still blocks for the unset variable.
  let pin = '';
  try {
    pin = ` ${pinnedActionSha(readTemplate(SYNC_WORKFLOW)).slice(0, 7)}`;
  } catch {}
  throw new EnvBlockedError(`${ACTION_SHA_ENV} is unset: actions mode runs the release under test, never the templates' pin${pin}; set it to the release commit's full SHA`);
}

type Executor = (ctx: RunContext, args: Record<string, unknown>) => Promise<void>;

const GAPS = new Set<string>();
/** Actions the harness cannot perform yet; their scenarios fail as harness gaps once the engine reaches them. Empty: every action has an executor. */
export const HARNESS_GAPS: ReadonlySet<string> = GAPS;

// --- the engine ----------------------------------------------------------

async function engineCall(ctx: RunContext, command: CommandName, args: Record<string, unknown>): Promise<EngineCall> {
  const world = live(ctx);
  const index = ctx.engine.results.length + (ctx.engine.pending === undefined ? 0 : 1);
  const dir = join(ctx.runDir, `engine-${index}`);
  mkdirSync(dir, { recursive: true });
  const linear = ctx.engine.badCredential === 'linear' ? { linearClientId: world.engineApp.clientId, linearClientSecret: 'not-a-valid-secret' } : { linearClientId: world.engineApp.clientId, linearClientSecret: world.engineApp.clientSecret };
  return {
    command,
    names: ctx.names,
    ...(typeof args.direction === 'string' ? { direction: args.direction } : {}),
    ...(args.confirm === true ? { confirm: true } : {}),
    ...(typeof args.mergeGraceSeconds === 'number' ? { mergeGraceSeconds: args.mergeGraceSeconds } : {}),
    ...(typeof args.checkDeadlineMinutes === 'number' ? { checkDeadlineMinutes: args.checkDeadlineMinutes } : {}),
    cwd: await ctx.engineClone(),
    repository: world.repository,
    extraEnv: { ...ctx.engine.env, ...(ctx.engine.release === undefined ? {} : { [ENGINE_ENV]: ctx.engine.release }) },
    hooksDir: ctx.checkpoints.dir,
    ...(ctx.engine.badCredential === undefined ? {} : { credentialFault: ctx.engine.badCredential }),
    reportFile: join(dir, 'report.json'),
    summaryFile: join(dir, 'summary.md'),
    evidenceSecrets: () => evidenceSecrets(ctx),
    linearUrl: ctx.proxy?.url ?? 'https://api.linear.app',
    credentials: {
      ...linear,
      githubToken: ctx.engine.badCredential === 'github' ? 'not-a-valid-token' : await world.getGithubToken?.() ?? world.githubToken,
      ...(world.githubAppLogin === undefined ? {} : { appSlug: world.githubAppLogin.replace(/\[bot\]$/, '') }),
    },
    timeoutMs: ENGINE_TIMEOUT_MS,
    signal: ctx.signal,
  };
}

/** Records an engine result as the scenario's next run. */
function recordResult(ctx: RunContext, result: EngineResult): void {
  ctx.engine.results.push(result);
  const n = ctx.engine.results.length - 1 - ctx.engine.setupRuns;
  ctx.observations.set(`harness.runs.${n}.finishedAt`, Date.now());
  ctx.observations.set(`runs.${n}.exitCode`, result.exitCode);
  if (result.report !== null) for (const [key, value] of Object.entries(result.report)) ctx.observations.set(`runs.${n}.${key}`, value);
}

/** Records an engine result; a "not implemented" answer stops the scenario. */
function settleResult(ctx: RunContext, result: EngineResult): void {
  recordResult(ctx, result);
  checkResult(ctx, result);
}

/** Stops on an incomplete invocation after its evidence has been recorded. */
function checkResult(ctx: RunContext, result: EngineResult): void {
  ctx.signal.throwIfAborted();
  if (result.notImplemented) throw new NotImplementedError(result.command, 'the engine command');
  if (result.timedOut) throw new ProductError(`${result.command} did not finish within ${ENGINE_TIMEOUT_MS / 60_000} minutes`);
  // Workflow logs include unrelated steps; their blockers need the failed-step proof in settleWorkflowRun.
  if (result.remote === undefined && result.exitCode !== null && result.exitCode !== 0 && /\bENOSPC\b|No space left on device/.test(result.stderr)) {
    throw new EnvBlockedError(`the engine's ${result.command} run ran out of disk space (ENOSPC: No space left on device)`);
  }
}

/** Starts the engine and waits at `checkpoint`; false (after recording the result) when the engine ended first. */
async function startPaused(ctx: RunContext, call: EngineCall, checkpoint: Checkpoint): Promise<ReturnType<typeof startEngine>> {
  const running = startEngine(call);
  ctx.engine.pending = running;
  const reached = await ctx.checkpoints.waitReached(checkpoint, { timeoutMs: CHECKPOINT_TIMEOUT_MS, exited: running.done });
  if (reached) return running;
  running.kill();
  delete ctx.engine.pending;
  settleResult(ctx, await running.done);
  throw new ProductError(`the engine did not reach checkpoint ${checkpoint}`);
}

/**
 * `lint` or `fix` on an offline input (L0): the outputs the format
 * scenarios assert on, with the expectations of the same input.
 */
async function offlineFormat(ctx: RunContext, command: 'lint' | 'fix', args: Record<string, unknown>): Promise<void> {
  const input = offlineInput(args.input);
  const dir = join(ctx.runDir, `${command}-input`);
  writeInput(dir, input.files, input.assets);
  // Expectations of this input; the bank's recorded forms only for the files that have one.
  // Of the lint errors, fix rewrites those of a rule it writes in Linear's form
  // (the bank test checks what it writes); the others stay byte for byte.
  const rewritten = new Set(loadBank(join(REPO_ROOT, BANK_DIR)).fixtures.filter((fixture) => FIXED_RULES.has(fixture.rule as LintRule)).map((fixture) => fixture.file));
  const compared = args.input === 'lint-errors' ? new Set([...input.files.keys()].filter((path) => !rewritten.has(path))) : new Set(input.golden.keys());
  const only = (files: ReadonlyMap<string, string>) => new Map([...files].filter(([path]) => compared.has(path)));
  ctx.observations.set('input.bytes', args.input === 'lint-errors' ? only(input.files) : input.files);
  ctx.observations.set('input.markerBytes', markerLines(input.files));
  ctx.observations.set('golden.linearForm', input.golden);
  ctx.observations.set('corpus.lintErrors', input.lintErrors);
  const passes = command === 'fix' ? Number(args.passes ?? 1) : 1;
  for (let pass = 0; pass < passes; pass += 1) {
    const result = runFormatCommand(command, dir);
    if (result.status === COMMANDS[command].notImplementedExitCode && result.stderr.includes('not implemented')) throw new NotImplementedError(command);
    // 0: nothing to report; 1: findings or fixed files. Anything else (a crash, a signal, a usage error) is no result to compare.
    if (result.status !== 0 && result.status !== 1) throw new ProductError(`${command} exited with ${String(result.status)} on the ${String(args.input)} input`);
    ctx.observations.set(`${command}.exitCode`, result.status);
    if (command === 'lint') {
      const findings = parseFindings(result.stdout);
      ctx.observations.set('lint.leftOut', [...new Set(findings.map((finding) => finding.file))].sort());
      const fields = (['file', 'line', 'rule', 'message'] as const).filter((field) => findings.length > 0 && findings.every((finding) => finding[field] !== '' && !Number.isNaN(finding[field])));
      ctx.observations.set('lint.diagnostics.fields', fields);
      continue;
    }
    const output = readInput(dir, input.files.keys());
    if (pass === 0) {
      // Compared with Linear's recorded form, a file counts without its front matter, which stays in git.
      const reaching = new Map([...output].filter(([path]) => input.golden.has(path)).map(([path, text]) => [path, bodyOf(text)]));
      ctx.observations.set('fix.output', args.input === 'lint-errors' ? only(output) : reaching);
      ctx.observations.set('fix.validOutput', reaching);
      ctx.observations.set('fix.first.bytes', hashes(output));
      ctx.observations.set('fix.markerBytes', markerLines(output));
    } else {
      ctx.observations.set('fix.second.bytes', hashes(output));
    }
  }
}

async function runCommand(ctx: RunContext, command: CommandName, args: Record<string, unknown>): Promise<void> {
  if (ctx.live === null && (command === 'lint' || command === 'fix') && args.input !== undefined) return offlineFormat(ctx, command, args);
  if (ctx.live === null) {
    // Offline commands (lint, fix) run on the fixture bank and the corpus without credentials.
    const result = spawnSync(process.execPath, [engineEntry(), command], { encoding: 'utf8', cwd: ctx.runDir });
    if (result.status === COMMANDS[command].notImplementedExitCode && result.stderr.includes('not implemented')) throw new NotImplementedError(command);
    ctx.observations.set(`${command}.exitCode`, result.status);
    return;
  }
  const call = await engineCall(ctx, command, args);
  if (args.wait === false) {
    // The documents the run owns before this engine starts: a kill takes the ones the engine created from the rest.
    ctx.observations.set('pause.ownedBefore', new Set(ownedDocuments(ctx.owned).keys()));
    if (ctx.engine.pausedAt === undefined) {
      ctx.engine.pending = startEngine(call);
      return;
    }
    await startPaused(ctx, call, ctx.engine.pausedAt);
    ctx.observations.set('pause.reachedAt', Date.now());
    return;
  }
  const trigger = ctx.engine.trigger;
  if (trigger !== undefined) {
    // A fault that happens in the middle of this run: pause, act, go on. The fault's own
    // writes fall inside the run, so this run gives no quiet verdict.
    delete ctx.engine.trigger;
    ctx.checkpoints.pause(trigger.checkpoint);
    const running = await startPaused(ctx, call, trigger.checkpoint);
    await trigger.action();
    ctx.checkpoints.resume(trigger.checkpoint);
    delete ctx.engine.pending;
    settleResult(ctx, await running.done);
    return;
  }
  await watchRun(ctx, { throughProxy: true }, async () => settleResult(ctx, await runEngine(call)));
}

/** The observation prefix of a watched run's refs before and after it: run → ref → SHA. */
export const RUN_REFS = 'harness.refs.';

/**
 * Runs one engine invocation and snapshots the world around it as the
 * scenario's assertions need: in a scenario that asserts quiet, before and
 * after it, recording why the run was not quiet (`harness.quiet.<n>`, empty
 * when it was) for the `quiet.<n|last>` subject and what it changed
 * (`harness.untouched.<n>`) for `untouched.<n|last>`; in one that asserts on the
 * world right after a run, the view after it (`harness.runView.<n>`) for the
 * `runs.<n|last>.` document subjects.
 */
export async function watchRun(ctx: RunContext, options: { throughProxy: boolean }, run: () => Promise<void>): Promise<void> {
  const worlds = watchesRunWorld(ctx);
  const views = watchesRunViews(ctx);
  if (!worlds && !views) return run();
  const before = worlds ? await snapshotWorld(ctx, options) : undefined;
  const count = ctx.engine.results.length;
  await run();
  const result = ctx.engine.results.at(-1);
  if (ctx.engine.results.length !== count + 1 || result === undefined) throw new Error('a watched invocation recorded no single engine run');
  const n = ctx.engine.results.length - 1 - ctx.engine.setupRuns;
  // The quiet window closes first: the slower full view must not widen it.
  if (before !== undefined) {
    const after = await snapshotWorld(ctx, options);
    ctx.observations.set(`harness.quiet.${n}`, quietFailures({ exitCode: result.exitCode, report: result.report, before, after, documentWrites: writesBetween(ctx, before, after) }));
    ctx.observations.set(`harness.untouched.${n}`, untouchedFailures({ before, after, linearMutations: mutationsBetween(ctx, before, after) }));
    // The raw maps behind that comparison, kept for the run's evidence (`run-refs.json`).
    ctx.observations.set(`${RUN_REFS}${n}`, { before: before.refs, after: after.refs });
  }
  if (views) await recordRunView(ctx, n);
}

/** How many runs of one settle a GitHub server error in the sync pull request step may fail before it fails the settle. */
export const SETTLE_SERVER_ERROR_RETRIES = 2;

/**
 * How many runs of one settle may end on a merge GitHub still has in progress
 * before it fails the settle. Each such run already looked again for a minute.
 */
export const SETTLE_MERGE_IN_PROGRESS_RETRIES = 4;

/** Whether a run's report says GitHub refused a merge of either lane because an earlier merge still runs. */
export function mergeStillInProgress(report: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const lane = (path: readonly string[]) => {
    const status = field(report, [...path, 'status']);
    const reason = field(report, [...path, 'reason']);
    return field(report, [...path, 'code']) === 'merge-refused'
      && mergeInProgress({ status: typeof status === 'number' ? status : undefined, reason: typeof reason === 'string' ? reason : undefined });
  };
  return lane(['pullRequest']) || lane(['pullRequest', 'suspended']);
}

/**
 * Runs the sync until a run changes nothing more (at most `limit` runs). A
 * run that changed nothing while its open sync pull request still waits for
 * a check has not settled: the next run, once the check completes, may merge
 * the pull request. Settle waits for the head's checks (bounded, as
 * `fault.checks` waits) and runs again; those runs come on top of `limit`,
 * and settle waits at most `limit` times. A run that merged the sync pull
 * request on the last allowed attempt is not the last either: the engine
 * takes the tracked branch in as it was at the run's start, so the next run
 * records the merge on `linear`. That run changes too (it moves `linear`), so
 * when it is the last allowed attempt, one more run shows whether the sync
 * settled. Both kinds of run come on top of `limit`, at most `limit` times
 * together. A conflict scenario needs five runs: write the marks, open the
 * sync pull request, merge it, record the merge, change nothing.
 *
 * A run that failed only on a GitHub server error in the sync pull request
 * step (`settleServerError`) has not settled either: the engine ends it
 * incomplete on purpose and the next run repeats the step. Settle runs again,
 * on top of `limit`, for at most `SETTLE_SERVER_ERROR_RETRIES` such runs;
 * one more fails the settle with that error. The failed runs stay among the
 * scenario's results for its checks.
 *
 * A run that ended while GitHub still had a merge of the sync pull request in
 * progress (`mergeStillInProgress`, usually after such a server error) has
 * not settled either: the merge may still land, or a later run merges.
 * Settle runs again, on top of `limit`, for at most
 * `SETTLE_MERGE_IN_PROGRESS_RETRIES` such runs; one more fails the settle.
 *
 * With `typingSeconds`, a UI session types while the runs go on (L6-06 to
 * L6-08): settle first runs one sync after another until that many seconds
 * have passed since the step began, whatever they change, and only then
 * settles as above. The checklist has the session finish typing inside that
 * window, so the typing falls among the runs and the settling runs capture
 * its end. The window's start, end and runs are kept as
 * `settle.typingWindow` for the evidence.
 *
 * Every settle records whether it settled (`settle.settled`: a successful
 * last run changed nothing and waits for no check) and the documents any
 * of its runs blocked (`settle.blocked`, their paths), so a scenario can
 * assert both (`settle.settled`, `settle.blockedCount`). A block that a
 * later run clears is still counted.
 */
export async function settle(
  ctx: RunContext, args: Record<string, unknown> = {}, limit = 4, runOnce: () => Promise<void> = () => settleRun(ctx, args), now: () => number = Date.now,
): Promise<void> {
  if (typeof args.typingSeconds === 'number') await typingWindow(ctx, args.typingSeconds, runOnce, now);
  let waits = 0;
  let merges = 0;
  let serverErrors = 0;
  let inProgress = 0;
  let previous: unknown;
  const blocked: string[] = [];
  ctx.observations.set('settle.settled', false);
  ctx.observations.set('settle.blocked', blocked);
  // Settled: a successful run changed nothing and its sync pull request waits for no check.
  const settled = (result: EngineResult | undefined) => {
    const failed = result === undefined || failedOnGitHub(result);
    ctx.observations.set('settle.settled', !failed);
    if (failed) ctx.log('settle: the last run failed; the scenario did not settle');
  };
  for (let attempt = 0; attempt < limit + waits + merges + serverErrors + inProgress; attempt += 1) {
    const count = ctx.engine.results.length;
    await runOnce();
    // Only a run this attempt recorded is judged: an earlier step's failed run is not this settle's.
    const result = ctx.engine.results.length > count ? ctx.engine.results.at(-1) : undefined;
    // Every document any run of the settle blocked, so a block that a later run clears is still seen.
    const newlyBlocked = blockedPaths(result?.report).filter((path) => !blocked.includes(path));
    blocked.push(...newlyBlocked);
    if (newlyBlocked.length > 0) ctx.log(`run.settle: the run blocked ${newlyBlocked.length} more document(s): ${newlyBlocked.join(', ')}`);
    const recordsMerge = mergedSyncPullRequest(previous);
    previous = result?.report;
    const verdict = result === undefined ? undefined : settleServerError(result);
    if (verdict !== undefined && 'recoverable' in verdict) {
      const error = describeServerError(verdict.recoverable);
      if (serverErrors >= SETTLE_SERVER_ERROR_RETRIES) {
        throw new ProductError(`run.settle: ${error} failed ${serverErrors + 1} runs, more than the ${SETTLE_SERVER_ERROR_RETRIES} the settle runs again after`);
      }
      serverErrors += 1;
      ctx.observations.set('settle.serverErrorRetries', Number(ctx.observations.get('settle.serverErrorRetries') ?? 0) + 1);
      ctx.log(`run.settle: ${error}; running again (${serverErrors} of ${SETTLE_SERVER_ERROR_RETRIES})`);
      continue;
    }
    const report = result?.report;
    if (mergeStillInProgress(report)) {
      if (inProgress >= SETTLE_MERGE_IN_PROGRESS_RETRIES) {
        throw new ProductError(`run.settle: GitHub still had a merge of the sync pull request in progress after ${inProgress + 1} runs, more than the ${SETTLE_MERGE_IN_PROGRESS_RETRIES} the settle runs again after`);
      }
      inProgress += 1;
      ctx.observations.set('settle.mergeInProgressRuns', Number(ctx.observations.get('settle.mergeInProgressRuns') ?? 0) + 1);
      ctx.log(`run.settle: GitHub still has a merge of the sync pull request in progress; running again (${inProgress} of ${SETTLE_MERGE_IN_PROGRESS_RETRIES})`);
      continue;
    }
    if (report?.['changed'] !== false) {
      const last = attempt + 1 === limit + waits + merges + serverErrors + inProgress;
      if (last && (mergedSyncPullRequest(report) || recordsMerge) && merges < limit) merges += 1;
      else if (last) ctx.log(`settle: the last of ${String(attempt + 1)} runs still changed; the scenario did not settle`);
      continue;
    }
    if (waits >= limit) {
      // No more waits: the run settled unless its sync pull request still waits for checks.
      if (field(report, ['pullRequest', 'checks', 'state']) === 'pending') {
        ctx.log(`settle: stopped after ${String(limit)} waits for the sync pull request's checks, which are still pending; the scenario did not settle`);
      } else {
        settled(result);
      }
      return;
    }
    if (!(await waitForSyncPullRequestChecks(ctx, report))) {
      settled(result);
      return;
    }
    waits += 1;
  }
}

/** The paths of the documents a run's capture blocked, as its report lists them; none for a run without a capture. */
function blockedPaths(report: unknown): string[] {
  const blocked = field(report, ['capture', 'blocked']);
  return Array.isArray(blocked) ? blocked.map((entry) => String(field(entry, ['path']))) : [];
}

/**
 * Whether a run merged the sync pull request. That run records the merge on
 * `linear` itself, as a run that releases the suspended lane does; the next
 * run may still change something, such as a sync branch it heals, so settle
 * allows it one more run.
 */
function mergedSyncPullRequest(report: unknown): boolean {
  return typeof field(report, ['pullRequest', 'merged']) === 'string';
}

/** Runs syncs back to back until `seconds` have passed, at least one; see `settle`. */
async function typingWindow(ctx: RunContext, seconds: number, runOnce: () => Promise<void>, now: () => number): Promise<void> {
  const start = now();
  const end = start + seconds * 1000;
  ctx.log(`run.settle: running syncs for ${seconds} seconds while the UI session types`);
  let runs = 0;
  let at = start;
  do {
    await runOnce();
    runs += 1;
    at = now();
  } while (at < end);
  const window = { startedAt: new Date(start).toISOString(), endedAt: new Date(at).toISOString(), runs };
  ctx.observations.set('settle.typingWindow', window);
  ctx.log(`run.settle: typing window ${window.startedAt} to ${window.endedAt}, ${runs} run(s); settling now`);
}

async function settleRun(ctx: RunContext, args: Record<string, unknown>): Promise<void> {
  if (ctx.scenario.setup.fixtures.includes(CANARY_FIXTURE)) await workflowRun(ctx, { event: 'workflow_dispatch' });
  else await runCommand(ctx, 'sync', args);
}

/**
 * Waits until the open sync pull request that the run reports with pending
 * checks has none pending on its head, and returns whether it waited. A head
 * that carries the scenario's own `pending` marker sleeps by design, so
 * nothing is waited for there.
 */
async function waitForSyncPullRequestChecks(ctx: RunContext, report: Record<string, unknown>): Promise<boolean> {
  const reported = report['pullRequest'] as { pullRequest?: { number?: number } | null; checks?: Pick<CheckState, 'state' | 'missing'> | null } | null | undefined;
  const number = reported?.pullRequest?.number;
  if (ctx.live === null || typeof number !== 'number' || reported?.checks?.state !== 'pending') return false;
  const world = live(ctx);
  const pr = await world.rest.pullRequest(number);
  if (pr.state !== 'open' || pr.head.ref !== ctx.names.syncBranch) return false;
  const git = await ctx.person();
  await git.run(['fetch', '--quiet', 'origin', `refs/heads/${ctx.names.syncBranch}`]);
  if (await sleepsByDesign(git, pr.head.sha)) return false;
  ctx.log(`waiting up to ${CHECK_WAIT_MS / 60_000} minutes for the checks on the head of sync pull request ${number}`);
  // Also for the expected checks the run found missing: GitHub may not have registered them yet.
  await waitForHeadChecks(world.rest, pr.head.sha, { signal: ctx.signal, pollMs: ctx.checkPollMs, timeoutMs: CHECK_WAIT_MS, expected: reported.checks?.missing ?? [] });
  ctx.observations.set('settle.checkWaits', Number(ctx.observations.get('settle.checkWaits') ?? 0) + 1);
  return true;
}

/**
 * The workflow templates of `examples/`, copied into the repository as a
 * deployer copies them and rendered for this run (its branches, refs,
 * concurrency group and the sandbox's runner and secret names), committed
 * as a person would. `MDBISYNC_TEST_ACTION_SHA` names the release commit
 * under test; without it the scenario is env-blocked (requiredActionSha). Only the command's
 * workflow and the pull request check go in: a sync workflow in an initial
 * sync scenario would start on the scenario's own pushes, as a deployer is
 * told to avoid. The rendered initial sync starts on those pushes too, but
 * only to be registered: every job is skipped and its group is separate
 * (workflow-files.ts), and the harness waits for each command's runs by
 * workflow file.
 */
async function installWorkflows(ctx: RunContext, command: CommandName = 'sync'): Promise<void> {
  const installed = (ctx.observations.get('workflows.installed') as string[] | undefined) ?? [];
  const wanted = [workflowFor(command), WORKFLOW_FILES['pre-commit']].filter((file) => !installed.includes(file));
  if (wanted.length === 0) return;
  const actionSha = requiredActionSha();
  const git = await ctx.person();
  await pull(git, ctx);
  const files = runWorkflows({
    trackedBranch: ctx.names.trackedBranch,
    syncBranch: ctx.names.syncBranch,
    refPrefix: ctx.names.refPrefix,
    group: runGroup(ctx.names.runId),
    ...dispatchOnlyDrivers(ctx),
    ...(ctx.scenario.setup.mergeGraceSeconds === undefined ? {} : { mergeGraceSeconds: ctx.scenario.setup.mergeGraceSeconds }),
    actionSha,
  }, wanted);
  if (files.size === 0) return;
  mkdirSync(join(git.dir, '.github', 'workflows'), { recursive: true });
  for (const [file, text] of files) writeFileSync(join(git.dir, '.github', 'workflows', file), text);
  await git.run(['add', '--all']);
  await git.run(['commit', '--quiet', '--no-verify', '-m', 'Add the sync workflows']);
  await git.run(['push', '--quiet', '--no-verify', 'origin', `HEAD:refs/heads/${ctx.names.trackedBranch}`]);
  ctx.ownCommits.push((await git.text(['rev-parse', 'HEAD'])).trim());
  ctx.observations.set('workflows.installed', [...installed, ...files.keys()]);
}

/** The scenario's drivers that observe requested sync runs only: they render the sync dispatch-only (workflow-files.ts). */
function dispatchOnlyDrivers(ctx: RunContext): { securityCanary: boolean; scheduledOnly: boolean } {
  return {
    securityCanary: ctx.scenario.setup.fixtures.includes(CANARY_FIXTURE),
    scheduledOnly: ctx.scenario.steps.some((step) => step.kind === 'run' && step.action === 'soak'),
  };
}

async function requireWorkflows(ctx: RunContext, command: CommandName = 'sync'): Promise<void> {
  const world = live(ctx);
  // Check-fault runs may already carry the harness's PR check workflow.
  await installWorkflows(ctx, command);
  const file = workflowFor(command);
  if (!(await world.rest.workflowExists(file, ctx.names.trackedBranch))) {
    throw new NotImplementedError(command, `the workflow template ${file} is not in examples/`);
  }
  if (world.githubTokenSource !== 'app') throw new EnvBlockedError('actions mode needs the GitHub App token');
}

/** A dispatch's inputs: the run's branches and refs are in the rendered workflow already. */
function workflowInputs(args: Record<string, unknown>): Record<string, string> {
  return {
    ...(typeof args.direction === 'string' ? { direction: args.direction } : {}),
    ...(args.command === 'initial-sync' ? { confirm: args.confirm === true ? 'true' : 'false' } : {}),
  };
}

function recordWorkflowRun(ctx: RunContext, run: { id: number; event: string }): void {
  const runs = (ctx.observations.get('workflows.runs') as Array<{ id: number; event: string }> | undefined) ?? [];
  ctx.observations.set('workflows.runs', [...runs, { id: run.id, event: run.event }]);
}

function seenRuns(ctx: RunContext): Set<number> {
  return new Set(((ctx.observations.get('workflows.runs') as Array<{ id: number }> | undefined) ?? []).map((run) => run.id));
}

async function trackedTipOnServer(ctx: RunContext): Promise<string> {
  const git = await ctx.person();
  await git.run(['fetch', '--quiet', 'origin', ctx.names.trackedBranch]);
  return (await git.text(['rev-parse', 'FETCH_HEAD'])).trim();
}

/** Starts (dispatch) or finds (push, pull request) a workflow run, waits for it and records its result as an engine run. */
async function workflowRun(ctx: RunContext, args: Record<string, unknown>): Promise<void> {
  live(ctx);
  const event = typeof args.event === 'string' ? args.event : 'workflow_dispatch';
  const command = (typeof args.command === 'string' ? args.command : 'sync') as CommandName;
  if (event === 'schedule' && command !== 'sync') throw new Error(`run.workflow cannot run ${command} on a schedule: the sandbox scheduler only runs sync`);
  await requireWorkflows(ctx, command);
  // Only a dispatched or scheduled run starts after the snapshot before it (a scheduled one once the run asks
  // for it). A push or pull request run started on an earlier step and may already have written, so it gives
  // no quiet verdict.
  if (event === 'workflow_dispatch' || event === 'schedule') await watchRun(ctx, { throughProxy: false }, () => startWorkflowRun(ctx, event, command, args));
  else await startWorkflowRun(ctx, event, command, args);
}

async function startWorkflowRun(ctx: RunContext, event: string, command: CommandName, args: Record<string, unknown>): Promise<void> {
  const world = live(ctx);
  let run;
  if (event === 'workflow_dispatch') {
    // The push that installed the workflow registers it (workflow-files.ts).
    const workflow = workflowFor(command);
    const id = await waitForRegistration(world.rest, workflow);
    const after = Date.now();
    await world.rest.dispatchWorkflow(id, ctx.names.trackedBranch, workflowInputs(args));
    run = await waitForRun(world.rest, { branch: ctx.names.trackedBranch, event, after, exclude: seenRuns(ctx), workflow });
  } else if (event === 'push') {
    // The run the latest push to the tracked branch started, of the command's workflow.
    run = await findPushRun(ctx, command, await trackedTipOnServer(ctx));
  } else if (event === 'pull_request') {
    const pr = ctx.observations.get('ci.pullRequest') as { number: number; head: string; openedAt: number } | undefined;
    if (pr === undefined) throw new Error('run.workflow on pull_request needs git.open-pr first');
    run = await waitForRun(world.rest, { branch: ctx.names.syncBranch, event, after: pr.openedAt, exclude: seenRuns(ctx) });
  } else if (event === 'schedule') {
    const deadlineAt = typeof args.deadlineAt === 'number' ? args.deadlineAt : undefined;
    const rest = deadlineAt === undefined ? world.rest : world.rest.withSignal(AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())));
    const after = Date.now();
    ctx.observations.set('soak.requestAttempted', false);
    try {
      const requestedAt = await requestScheduledRun(ctx, rest, deadlineAt);
      run = await waitForScheduledRun(rest, { workflow: SCHEDULER_FILE, runId: ctx.names.runId, after: requestedAt, exclude: seenRuns(ctx), ...(deadlineAt === undefined ? {} : { deadlineAt }) });
    } catch (error) {
      if (deadlineAt === undefined || Date.now() < deadlineAt) throw error;
      if (ctx.observations.get('soak.requestAttempted') === true) {
        ctx.observations.set('workflows.unstopped', true);
        await stopScheduledRun(world.rest, { workflow: SCHEDULER_FILE, runId: ctx.names.runId, requestBranch: ctx.names.scheduleRequest, after, exclude: seenRuns(ctx) });
        ctx.observations.set('workflows.unstopped', false);
      }
      throw new EnvBlockedError('soak workflow deadline expired; outstanding request or writer stopped');
    }
  } else {
    throw new Error(`run.workflow cannot start a ${event} run`);
  }
  recordWorkflowRun(ctx, run);
  ctx.observations.set('workflows.last', run);
  await settleWorkflowRun(ctx, run, command);
}

/**
 * Waits for the sync workflow runs that the deployment starts on its own
 * after the scenario's steps, and records each one as an engine run. A sync
 * run takes in the tracked branch as it was when the run started, or at its
 * own merge of the sync pull request. A later push waits for the next run,
 * and the merge's push starts one too (the template's push trigger), which
 * reports the merge commit as the tip it took in. In a local scenario,
 * `run.settle` runs it. Without this wait, I6's extra run would record a
 * later push and move `linear`.
 *
 * It waits only once some sync run has taken in a tracked commit. It first
 * takes every sync push run that no step recorded (an earlier
 * merge's run may still be queued); one the concurrency group cancelled did
 * nothing and is only marked seen. It then waits for the tip's push run until
 * some recorded run has taken the tip in. Runs can be recorded out of their
 * order, so any recorded run counts, not only the latest. A failed follow-up
 * run fails the scenario, since it is the deployment's run. The follow-up
 * runs count for the request budgets and the canary scan, but they are not
 * the runs that `runs.<n|last>` name. A sync rendered dispatch-only (a timed
 * soak, the security canary) has no follow-up runs: its push runs only
 * register it and skip its job. Returns how many runs it recorded.
 */
export async function settleFollowUpRuns(ctx: RunContext, limit = 5): Promise<number> {
  const sync = workflowFor('sync');
  const installed = (ctx.observations.get('workflows.installed') as string[] | undefined) ?? [];
  if (ctx.scenario.mode !== 'actions' || ctx.live === null || !installed.includes(sync)) return 0;
  // A dispatch-only sync has no deployment push run: its push runs only register it and skip its job.
  if (syncDispatchOnly(dispatchOnlyDrivers(ctx))) return 0;
  // Before any sync took in a commit there is no sync state to follow (a hook-only scenario on an empty setup):
  // its push runs end with `initial-sync-required`, as a deployer is told to expect.
  if (takenTips(ctx).size === 0) return 0;
  const after = Number(ctx.observations.get('start.time') ?? 0);
  let recorded = 0;
  for (let count = 0; count < limit; count += 1) {
    const unrecorded = (await live(ctx).rest.workflowRuns(ctx.names.trackedBranch))
      .filter((run) => run.event === 'push' && run.path?.split('@')[0] === `.github/workflows/${sync}` && Date.parse(run.created_at) >= after - 5_000 && !seenRuns(ctx).has(run.id))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
    let headSha = unrecorded?.head_sha;
    if (headSha === undefined) {
      const tip = await trackedTipOnServer(ctx);
      if (takenTips(ctx).has(tip)) return recorded;
      headSha = tip;
    }
    const run = await findPushRun(ctx, 'sync', headSha);
    if (run.conclusion === 'cancelled') {
      recordWorkflowRun(ctx, run);
      continue;
    }
    // A follow-up run is the deployment's, not a step's: `runs.<n|last>` keep naming the steps' runs.
    if (!ctx.observations.has('scenario.stepRunsEnd')) ctx.observations.set('scenario.stepRunsEnd', ctx.engine.results.length);
    recordWorkflowRun(ctx, run);
    await settleWorkflowRun(ctx, run, 'sync');
    recorded += 1;
    if (ctx.observations.has('refHistory')) await recordRefs(ctx);
    const result = ctx.engine.results.at(-1);
    if (result?.exitCode !== 0) throw new ProductError(`the deployment's follow-up push run ${run.id} did not succeed (exit ${String(result?.exitCode)})`);
  }
  ctx.log(`the deployment still had follow-up runs after ${limit}: the checks see it moving`);
  return recorded;
}

/** The tracked commits the recorded sync runs took in: a check run or a failed sync names none. */
function takenTips(ctx: RunContext): Set<string> {
  return new Set(ctx.engine.results.map((result) => result.report?.['capturedTrackedTip']).filter((tip): tip is string => typeof tip === 'string'));
}

/** The completed push run of `headSha` of the command's workflow that no step recorded yet. */
function findPushRun(ctx: RunContext, command: CommandName, headSha: string): Promise<WorkflowRun> {
  return waitForRun(live(ctx).rest, { branch: ctx.names.trackedBranch, event: 'push', after: Number(ctx.observations.get('start.time') ?? 0), exclude: seenRuns(ctx), headSha, workflow: workflowFor(command) });
}


/**
 * Asks the sandbox's scheduled workflow for one scheduled sync of this run
 * and returns once a scheduled run has taken the request, with the time
 * before the request. Its job for this run is queued or running then. The
 * scheduled workflow on the default branch must be this template's
 * rendering for the release under test: a run never installs it, since the
 * default branch is every run's (workflow-files.ts).
 */
async function requestScheduledRun(ctx: RunContext, rest: SandboxRest = live(ctx).rest, deadlineAt?: number): Promise<number> {
  const world = live(ctx);
  // Checked before anything is created: a wrong setting must not leave a request behind.
  await checkScheduler(ctx, rest);
  const tip = await trackedTipOnServer(ctx);
  const after = Date.now();
  ctx.observations.set('soak.requestAttempted', true);
  await rest.createBranch(ctx.names.scheduleRequest, tip);
  try {
    const defaultBranch = (await rest.request<{ default_branch: string }>('GET', '')).default_branch;
    await waitForRequestTaken(rest, ctx.names.scheduleRequest, { tick: () => rest.dispatchWorkflow(SCHEDULER_FILE, defaultBranch, {}), ...(deadlineAt === undefined ? {} : { deadlineAt }) });
  } catch (error) {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw error;
    // A request no tick took must not start a sync after the step. When a tick took it just now, the deletion
    // finds nothing: the step goes on to that tick's run rather than leave it writing behind the cleanup.
    if (await world.rest.deleteBranch(ctx.names.scheduleRequest)) throw error;
  }
  return after;
}

/**
 * Checks the sandbox's scheduled workflow before a run asks it for a sync:
 * the default branch holds the rendering for the release under test and
 * the workflow is active. A scenario that asserts `workflows.scheduleProven`
 * also needs GitHub to have run that install on its schedule lately
 * (`latestScheduleTick`); the tick is kept as `workflows.scheduleTick` and in
 * the run folder's `schedule-tick.json`. A missing tick blocks the run; a
 * tick whose request job failed fails it.
 */
export async function checkScheduler(ctx: RunContext, rest: SandboxRest): Promise<void> {
  const blocker = await schedulerBlocker(rest, SCHEDULER_FILE, renderScheduler(readTemplate(SYNC_WORKFLOW), requiredActionSha()));
  if (blocker !== undefined) throw new EnvBlockedError(blocker);
  if (!provesSchedule(ctx.scenario) || ctx.observations.has('workflows.scheduleTick')) return;
  const { tick, failed, installedAt } = await latestScheduleTick(rest, SCHEDULER_FILE);
  if (tick === undefined && failed.length > 0) {
    throw new Error(`GitHub ran the installed ${SCHEDULER_FILE} on its schedule, but its request job failed (runs ${failed.map((run) => run.id).join(', ')})`);
  }
  if (tick === undefined) {
    throw new EnvBlockedError(`GitHub has not run the installed ${SCHEDULER_FILE} on its schedule since its install or in the last ${SCHEDULE_PROOF_MAX_AGE_MS / 3_600_000} hours (it does a few times a day); \`node test/e2e/harness/cli.ts scheduler --check\` says when it has`);
  }
  const evidence = { ...workflowEvidence(tick), requestJob: 'success', installedAt };
  ctx.observations.set('workflows.scheduleTick', evidence);
  mkdirSync(ctx.runDir, { recursive: true });
  writeFileSync(join(ctx.runDir, 'schedule-tick.json'), `${JSON.stringify(evidence, null, 2)}\n`);
}

/** Whether the scenario asserts that GitHub's own schedule starts the sandbox's scheduled workflow. */
export function provesSchedule(scenario: Scenario): boolean {
  return scenario.checks.assertions.some((assertion) => assertion.subject === 'workflows.scheduleProven');
}

/**
 * Records a finished workflow run as an engine run, and keeps its evidence in
 * the run folder: the run's conclusion, its jobs' and steps' conclusions and
 * the log of its first failed step, so a step that ended a run is visible
 * whatever the scenario's checks report. A proven environment blocker
 * (workflows.ts) stops the scenario at this run, with the run's result kept:
 * no later step edits Linear or starts another run, and cleanup runs as after
 * any stop. Any other failure is the run's result for the scenario's checks.
 */
async function settleWorkflowRun(ctx: RunContext, run: WorkflowRun, command: CommandName): Promise<void> {
  const world = live(ctx);
  const logs = await runLogs(world.rest, run);
  const result = await runResult(world.rest, run, command, logs);
  const dir = outputFile(join(ctx.runDir, 'workflows', String(outputCount(run.id))), String(outputCount(run.run_attempt ?? 1)));
  mkdirSync(dir, { recursive: true });
  const sources = new Set(world.tree.paths.values());
  const forbidden = [world.githubToken, world.engineApp.clientSecret, ...(world.outputSecrets ?? []), ...(world.appTokens?.() ?? []),
    ...contentCanaries(world.manifest.files).filter((file) => sources.has(file.path) && file.canary.length >= 6).map((file) => file.canary)];
  if (!retainWorkflowOutput(dir, logs, result, forbidden)) {
    ctx.observations.set('workflows.outputLeak', true);
    writeFileSync(join(dir, 'run.json'), `${JSON.stringify(safeWorkflowValue(workflowEvidence(run), forbidden), null, 2)}\n`);
    // Keep the failed run without allowing later evidence collection to save the leaking output.
    recordResult(ctx, { ...result, stdout: '', stderr: '', summary: '', report: null, securityCanary: '', remote: safeWorkflowValue(result.remote!, forbidden) });
    throw new ProductError('workflow output contains a secret or content canary; clear output was withheld');
  }
  if (ctx.scenario.setup.fixtures.includes(CANARY_FIXTURE)) {
    const facts = canaryFacts(result.securityCanary ?? '');
    if (/Security hooks: staged sets checked [1-9][0-9]*,/.test(result.stdout) && facts.length === 0) ctx.observations.set('securityCanary.missing', true);
    const previous = (ctx.observations.get('securityCanary.facts') as unknown[] | undefined) ?? [];
    ctx.observations.set('securityCanary.facts', [...previous, ...facts]);
    writeFileSync(join(dir, 'security-canary.json'), `${JSON.stringify(facts, null, 2)}\n`);
  }
  let jobs: WorkflowJob[] | undefined;
  let jobsError: string | undefined;
  try {
    jobs = await world.rest.runJobs(run.id);
  } catch (error) {
    // A failed run needs its jobs to prove a blocker; for another run they are diagnostics only.
    if (run.conclusion === 'failure') throw error;
    jobsError = error instanceof Error ? error.message : String(error);
  }
  const failed = jobs === undefined ? undefined : firstFailedStep(jobs, logs);
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify({ ...workflowEvidence(run), jobs: jobs === undefined ? null : jobsEvidence(jobs), ...(jobsError === undefined ? {} : { jobsError: outputText(jobsError, 4096) }) }, null, 2)}\n`);
  if (failed !== undefined) {
    writeFileSync(join(dir, 'failed-step.txt'), logs.get(failed.logFile) ?? '');
    ctx.log(`workflow run ${run.id}: ${run.conclusion ?? run.status ?? 'unknown'}; first failed step "${failed.step.name}" of job "${failed.job.name}"; evidence in ${dir}`);
  }
  const blocker = jobs === undefined ? undefined : environmentBlocker(run, jobs, logs, prerequisiteErrors());
  if (blocker === undefined) {
    settleResult(ctx, result);
    return;
  }
  recordResult(ctx, result);
  writeFileSync(join(dir, 'blocker.json'), `${JSON.stringify(blockerEvidence(blocker), null, 2)}\n`);
  ctx.observations.set('workflows.blocker', blocker);
  ctx.log(`first environment blocker: ${blocker.reason}; evidence in ${dir}`);
  throw new EnvBlockedError(blocker.reason);
}

// --- the executors -------------------------------------------------------

function loadDriver(ctx: RunContext, sync: LoadDriver['sync']): LoadDriver {
  return {
    ...realClock,
    sleep: (ms) => delay(Math.max(0, ms), undefined, { signal: ctx.signal }),
    linearEdit: async (actor, path) => {
      await editorEdit(ctx, actor, path, (text, token) => paragraphEdit(text, undefined, token));
    },
    gitEdit: async (paths) => {
      const git = await ctx.person();
      for (let attempt = 0; ; attempt += 1) {
        try {
          await pull(git, ctx);
          const changes = new Map<string, string>();
          const edits: RunContext['edits'] = [];
          for (const path of paths) {
            const token = nextToken(ctx);
            changes.set(path, paragraphEdit(await readWorking(git, path), undefined, token));
            edits.push({ side: 'git', path, token });
          }
          await commitAsPerson(ctx, changes, 'Update the review date');
          // Only an edit that reached the tracked branch counts for I2; a refused push's tokens never did.
          ctx.edits.push(...edits);
          return;
        } catch (error) {
          // The sync may push to the tracked branch between the pull and the push: try again on top of it.
          ctx.log(`git edit, try ${attempt + 1}: ${(error as Error).message.split('\n')[0]}`);
          if (attempt >= 3) throw error;
          const reset = await git.run(['reset', '--quiet', '--hard', `origin/${ctx.names.trackedBranch}`], { okCodes: [0, 128] });
          if (reset.code !== 0) ctx.log(`git edit: could not reset the person clone to origin/${ctx.names.trackedBranch}: ${reset.stderr.trim()}`);
        }
      }
    },
    sync,
  };
}

/**
 * Each tracked document's file and Linear content, the versions a load test's edit budget is measured on. A file
 * that I1 expects no document for (one a run left out on purpose, such as a moved file whose image is missing) is
 * not a target; any other file without a document stops the test as a product failure.
 */
async function loadCandidates(ctx: RunContext, test: 'burst' | 'soak'): Promise<Map<string, string[]>> {
  const sides = await readSides(ctx);
  const candidates = new Map<string, string[]>();
  const skipped: string[] = [];
  for (const path of documentPaths(ctx)) {
    if (!expectsDocument(sides, path)) {
      skipped.push(`${path} (${sides.omitted.get(path) ?? 'kept without a document'})`);
      continue;
    }
    const file = sides.files.get(path);
    const id = sides.ids.get(path)?.id;
    const document = id === undefined ? undefined : sides.documents.get(id);
    if (file === undefined || document === undefined) throw new ProductError(`a ${test} target is missing from the tracked files or recorded Linear documents`);
    candidates.set(path, [file, document.content ?? '']);
  }
  if (skipped.length > 0) ctx.log(`${test}: ${skipped.length} file(s) without a document on purpose are not targets: ${skipped.join(', ')}`);
  if (candidates.size === 0) throw new Error(`the ${test} has no target: every synchronized document was left out on purpose`);
  return candidates;
}

/** The widest token a load test can write: git pushes can retry three times, consuming tokens even when their push fails. */
function lastLoadToken(ctx: RunContext, linearEdits: number, gitEdits: number): string {
  return `${ctx.names.runId}-${String(ctx.sequence + linearEdits + 4 * gitEdits).padStart(3, '0')}`;
}

/**
 * The documents left out at write for a linked file over the upload limit, when they are all that keeps an
 * incomplete sync run from completing and the run changed nothing: such a file stays out until git changes it,
 * so another run leaves it out again. An unreadable file (`upload-unreadable`) can become readable with no git
 * change, so a run that still has one resumes. Null otherwise.
 */
export function onlyLeftOutAtWrite(report: Record<string, unknown> | null | undefined): string | null {
  const sync = report?.['sync'] as Record<string, unknown> | null | undefined;
  if (report?.['ok'] !== true || report['changed'] !== false || sync === null || sync === undefined || sync['complete'] !== false) return null;
  const empty = (key: string) => !Array.isArray(sync[key]) || (sync[key] as unknown[]).length === 0;
  if (sync['stopped'] != null || !['failed', 'notAttempted', 'skipped', 'conflicts'].every(empty)) return null;
  const leftOut = Array.isArray(sync['leftOutAtWrite']) ? (sync['leftOutAtWrite'] as Array<{ path?: unknown; rule?: unknown }>) : [];
  if (leftOut.length === 0 || leftOut.some((entry) => entry.rule !== 'upload-too-large')) return null;
  return leftOut.map((entry) => `${String(entry.path)} (${String(entry.rule)})`).join(', ');
}

const RUN: Record<string, Executor> = {
  'run.sync': (ctx, args) => runCommand(ctx, 'sync', args),
  'run.initial-sync': (ctx, args) => runCommand(ctx, 'initial-sync', args),
  // The setup check a deployer runs before the first sync: it reads Linear and the repository and writes nothing.
  // It is a run like the others (`runs.<n>.exitCode`, `runs.<n>.setupChecks`); a failed check is its result, not a stop.
  // A fault armed for the middle of the next run belongs to a sync: the check never reaches its checkpoint.
  'run.check': (ctx) => {
    live(ctx);
    if (ctx.engine.trigger !== undefined || ctx.engine.pausedAt !== undefined) throw new Error('run.check cannot run while a checkpoint fault waits for the next sync run');
    return runCommand(ctx, 'check', {});
  },
  'run.settle': (ctx, args) => settle(ctx, args),
  'run.capture': (ctx) => runCommand(ctx, 'sync', {}),
  'run.upgrade': async (ctx) => {
    // Both sides as the old release left them: the engine under test must keep every document and its text.
    ctx.observations.set(UPGRADE_VIEW, await takeView(ctx, false));
    upgradeEngine(ctx);
  },
  'run.lint': (ctx, args) => runCommand(ctx, 'lint', args),
  'run.fix': (ctx, args) => runCommand(ctx, 'fix', args),
  'run.resume-until-complete': async (ctx, args) => {
    // Recovery continues the sync unless the scenario names the initial sync (L1-16).
    const command = args.command === 'initial-sync' ? 'initial-sync' : 'sync';
    // A run that fails the same way twice in a row (a failed setup check, a refused sync) fails so on every
    // resume: stop there and name it. One such failure may be passing (Linear once showed a token no team).
    let previous: string | null = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await runCommand(ctx, command, args);
      const report = ctx.engine.results.at(-1)?.report;
      if (report?.['complete'] === true) return;
      const leftOut = onlyLeftOutAtWrite(report);
      if (leftOut !== null) throw new ProductError(`the run changed nothing and only left out at write ${leftOut}; resuming cannot clear it`);
      const stop = runFailure(report);
      if (stop !== null && stop === previous) throw new ProductError(`the run failed twice in a row ${stop}; resuming cannot clear it`);
      previous = stop;
    }
    throw new ProductError('the run did not complete after 20 resumes');
  },
  'run.parallel': async (ctx, args) => {
    const count = typeof args.count === 'number' ? args.count : 2;
    // Each run gets its own checkout, as parallel workflow runs do.
    const world = live(ctx);
    const calls = [];
    for (let index = 0; index < count; index += 1) {
      const call = await engineCall(ctx, 'sync', {});
      const cwd = join(ctx.runDir, `engine-parallel-${index}`);
      if (!existsSync(cwd)) await world.sandbox.clone(ctx.names, cwd);
      calls.push({ ...call, cwd, reportFile: `${call.reportFile}.${index}`, summaryFile: `${call.summaryFile}.${index}` });
    }
    const results = await Promise.all(calls.map((call) => runEngine(call)));
    for (const result of results) recordResult(ctx, result);
    for (const result of results) checkResult(ctx, result);
  },
  'run.probe': async (ctx) => {
    // The format probe (a test tool, not the engine) writes the fixture bank to
    // Linear as the OAuth app and reads it back; it cleans up its own projects.
    const world = live(ctx);
    const bankDir = ctx.observations.get('probe.bankDir');
    // A whole-bank comparison: fixtures still waiting for their first record are left out.
    const bank = recordedBank(loadBank(typeof bankDir === 'string' ? bankDir : undefined));
    const index = Number(ctx.observations.get('probe.runs') ?? 0);
    ctx.observations.set('probe.runs', index + 1);
    let run;
    try {
      // The probe's own run-id form, so the probe's sweeper finds a project a killed run left.
      const probeRunId = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${newRunId()}`;
      // No limit measurement: the app client refuses over-limit writes itself, so
      // it cannot measure Linear's limits, and the scenarios check forms and drift only.
      run = await runProbe({ client: world.app, bank, runId: probeRunId, facts: false, log: (line) => ctx.log(`probe: ${line}`) });
    } catch (error) {
      if (isProbeEnvironmentError(error)) throw new EnvBlockedError(`format probe could not finish: ${(error as Error).message}`);
      throw error;
    }
    const drifts = findDrift(bank, run);
    // Linear's forms of the drifted fixtures stay in the run folder: the projects holding them are gone after the run.
    // They are kept before the cleanup verdict, which a leftover of an older run can fail.
    const kept = keepReadbacks(join(ctx.runDir, `probe-${index}`), run, drifts);
    if (kept.length > 0) ctx.log(`probe: kept ${kept.length} files of ${new Set(drifts.map((entry) => entry.file)).size} drifted fixtures in probe-${index}`);
    if (run.cleanup.some((line) => line.includes('NOT deleted'))) throw new EnvBlockedError('format probe left a project behind');
    const constructOf = new Map(run.fixtures.map((fixture) => [fixture.file, fixture.construct]));
    const drift = [...new Set(drifts.map((entry) => constructOf.get(entry.file) ?? entry.file))].sort();
    const probed = run.fixtures.filter((fixture) => fixture.refused === undefined && fixture.first !== undefined);
    const golden = new Map(probed.map((fixture) => [fixture.file, readOptional(join(bank.dir, goldenMarkdownPath(fixture.file))) ?? null]));
    ctx.observations.set('probe.firstReadback', new Map(probed.map((fixture) => [fixture.file, fixture.first])));
    ctx.observations.set('probe.secondReadback', new Map(probed.map((fixture) => [fixture.file, fixture.second])));
    ctx.observations.set('golden.linearForm', golden);
    ctx.observations.set('probe.drift', drift);
    ctx.observations.set(`runs.${index}.probe.drift`, drift);
  },
  'run.pre-commit': async (ctx) => {
    const scratch = join(ctx.runDir, 'scratch');
    if (!existsSync(scratch)) throw new Error('run.pre-commit needs git.scratch-hook first');
    const before = spawnSync('git', ['diff', '--no-ext-diff', '--binary'], { cwd: scratch, encoding: 'utf8' }).stdout;
    const result = await runHooks(scratch, ctx.signal);
    const output = result.output;
    if (output.includes('not implemented')) throw new NotImplementedError('fix', 'through the Linear-format hook');
    const after = spawnSync('git', ['diff', '--no-ext-diff', '--binary'], { cwd: scratch, encoding: 'utf8' }).stdout;
    // Stage what the hook fixed, as a person does before the next try.
    spawnSync('git', ['add', '--all'], { cwd: scratch });
    const n = Number(ctx.observations.get('preCommit.runs') ?? 0);
    ctx.observations.set('preCommit.runs', n + 1);
    ctx.observations.set(`hook.runs.${n}.exitCode`, result.status);
    ctx.observations.set(`runs.${n}.exitCode`, result.status);
    ctx.observations.set(`runs.${n}.filesChanged`, before !== after);
    const rule = ctx.observations.get('fixture.rule');
    const named = typeof rule === 'string' && output.includes(rule) ? rule : (/\brule[: ]+([a-z][a-z-]+)/i.exec(output)?.[1] ?? null);
    ctx.observations.set(`runs.${n}.diagnosticRule`, named);
  },
  'run.scan-canaries': async () => {
    // The scan itself is a check (I5) and the subject scan.canaryMatches; this step marks where the scenario asks for it.
  },
  'run.cleanup': async (ctx) => {
    // The action's post step, which runs after every job, killed ones too: it must revoke the run's Linear token (L5-20).
    if (ctx.live !== null) {
      const call = await engineCall(ctx, 'sync', {});
      // On a runner, `main` keeps its token in the step state and the runner hands it to `post`
      // (checked offline in src/action/action.test.ts). The killed run here ran as the command
      // line, which keeps no step state, so the harness hands over the token the proxy saw it mint.
      const killed = (ctx.observations.get('tokens.byOutcome') as Record<string, string[]> | undefined)?.['killed'] ?? [];
      let before = 0;
      for (const token of killed) if (await tokenActive(token)) before++;
      ctx.observations.set('tokens.activeBeforeCleanup', before);
      const output = await cleanupKilledTokens(killed, { cwd: call.cwd, env: engineEnv(call), linearUrl: call.linearUrl });
      ctx.observations.set('cleanup.output', output);
      ctx.observations.set('cleanup.exitCode', 0);
      let after = 0;
      for (const token of killed) if (await tokenActive(token)) after++;
      ctx.observations.set('tokens.activeAfterCleanup', after);
    }
    ctx.observations.set('tokens.seen', [...(ctx.proxy?.tokens() ?? [])]);
  },
  'run.workflow': (ctx, args) => workflowRun(ctx, args),
  'run.workflow-parallel': async (ctx, args) => {
    const world = live(ctx);
    const events = Array.isArray(args.events) ? (args.events as string[]) : ['push', 'workflow_dispatch'];
    await requireWorkflows(ctx);
    // Start every event at once, plus one more when a pending run must be replaced by a newer one.
    const starts = [...events.filter((event) => event !== 'schedule'), ...(args.replacePending === true ? ['workflow_dispatch'] : [])];
    // The install push registered the sync workflow: its push trigger runs on the run's branch.
    const id = await waitForRegistration(world.rest, SYNC_WORKFLOW);
    // A tick takes the request when the runner is free: the others start once it has, beside its job.
    const scheduledAfter = events.includes('schedule') ? await requestScheduledRun(ctx) : undefined;
    const after = Date.now();
    await Promise.all(starts.map(async (event) => {
      if (event === 'push') await loadDriver(ctx, async () => {}).gitEdit([targetPath(ctx)]);
      else await world.rest.dispatchWorkflow(id, ctx.names.trackedBranch, workflowInputs({}));
    }));
    const runs = [];
    if (scheduledAfter !== undefined) {
      const run = await waitForScheduledRun(world.rest, { workflow: SCHEDULER_FILE, runId: ctx.names.runId, after: scheduledAfter, exclude: seenRuns(ctx) });
      runs.push(run);
      recordWorkflowRun(ctx, run);
    }
    for (const event of starts) {
      const run = await waitForRun(world.rest, { branch: ctx.names.trackedBranch, event, after, exclude: new Set([...seenRuns(ctx), ...runs.map((candidate) => candidate.id)]), workflow: SYNC_WORKFLOW });
      runs.push(run);
      recordWorkflowRun(ctx, run);
    }
    const spans = await jobSpans(world.rest, runs);
    ctx.observations.set('workflows.maxActiveInGroup', maxOverlap(spans));
    // With one runner, jobs never overlap even without the group. Only the group cancels a pending run that a newer
    // one replaced: such a run started no job, unlike a run cancelled while it ran (a timeout or a lost runner).
    const started = new Set(spans.map((span) => span.runId));
    const replaced = runs.filter((run) => run.conclusion === 'cancelled' && !started.has(run.id)).length;
    // A replacement needs, when some run arrived, a job running and another run already waiting. Without that
    // the scenario did not set up its race, and a count of zero says nothing about the group.
    if (replaced === 0 && !hadReplaceableRun(runs, spans)) {
      throw new Error('the runs did not overlap enough: no run arrived while one job ran and another run waited, so the group had nothing to replace');
    }
    ctx.observations.set('workflows.replacedPending', replaced);
    for (const run of runs) {
      if (run.conclusion === 'cancelled') continue; // replaced by a newer run of the group
      await settleWorkflowRun(ctx, run, 'sync');
    }
  },
  'run.token-lifecycle': async (ctx, args) => {
    const proxy = ctx.proxy;
    if (proxy === null) throw new Error('token hygiene needs the Linear proxy');
    const outcomes = Array.isArray(args.outcomes) ? (args.outcomes as string[]) : ['success', 'failure', 'killed'];
    const byOutcome: Record<string, string[]> = {};
    for (const outcome of outcomes) {
      const known = new Set(proxy.tokens());
      if (outcome === 'success') {
        await runCommand(ctx, 'sync', {});
      } else if (outcome === 'failure') {
        // Fail document listing after token setup, leaving revocation available.
        proxy.setFaults([{ kind: 'http', operation: 'ListDocuments', status: 500, requestNumber: 1, retryAfterSeconds: null, times: 10_000 }]);
        try {
          await runCommand(ctx, 'sync', {});
          if (ctx.engine.results.at(-1)?.exitCode === 0) throw new Error('the token failure run unexpectedly succeeded');
        } finally {
          proxy.clearFaults();
        }
      } else if (outcome === 'killed') {
        // A checkpoint every sync reaches with its token in hand: on a converged setup there is nothing to write.
        ctx.checkpoints.pause(KILLED_RUN_CHECKPOINT);
        const running = await startPaused(ctx, await engineCall(ctx, 'sync', {}), KILLED_RUN_CHECKPOINT);
        running.kill();
        ctx.checkpoints.resume(KILLED_RUN_CHECKPOINT);
        delete ctx.engine.pending;
        ctx.engine.results.push(await running.done);
      }
      byOutcome[outcome] = proxy.tokens().filter((token) => !known.has(token));
    }
    ctx.observations.set('tokens.byOutcome', byOutcome);
  },
  'run.burst': async (ctx, args) => {
    const options = {
      durationMs: Number(args.durationSeconds ?? 900) * 1000,
      linearEditsPerMinute: Number(args.linearEditsPerMinute ?? 50),
      gitPushesPerMinute: Number(args.gitPushesPerMinute ?? 1),
    };
    const counts = burstEditCounts(options);
    const documents = burstDocuments(await loadCandidates(ctx, 'burst'), options, lastLoadToken(ctx, counts.linear, counts.git));
    const from = ctx.edits.length;
    let result;
    try {
      result = await burst(loadDriver(ctx, () => runCommand(ctx, 'sync', {})), { ...options, documents });
    } catch (error) {
      // A failed step skips the checks, so the report keeps what the burst left: the edits that landed and,
      // as far as the sides can still be read, where each side stands (not after quiet).
      const made = ctx.edits.slice(from);
      ctx.observations.set('burst.edits', made);
      const metrics = (ctx.observations.get('metrics') as Record<string, unknown> | undefined) ?? {};
      metrics.burstEdits = { made: made.length, afterQuiet: false };
      try {
        const found = editsFound(made, await readSides(ctx));
        metrics.burstEdits = { made: made.length, foundInGit: found.git, foundInLinear: found.linear, afterQuiet: false };
      } catch (readError) {
        ctx.log(`burst: the sides could not be read after the burst stopped: ${(readError as Error).message}`);
      }
      ctx.observations.set('metrics', metrics);
      throw error;
    }
    // The edits the burst made, each recorded once it landed: the report counts them on both sides after quiet.
    ctx.observations.set('burst.edits', ctx.edits.slice(from));
    ctx.observations.set('report.generatedLinearEdits', result.linearEdits);
    ctx.observations.set('report.generatedGitPushes', result.gitPushes);
  },
  'run.soak': async (ctx, args) => {
    // Scheduled runs use the sandbox scheduler's request mechanism, scoped to this run.
    const actions = ctx.scenario.mode === 'actions';
    if (actions) await installWorkflows(ctx);
    const firstRun = ctx.engine.results.length;
    let runnerMs = 0;
    const triggers = new Set<string>();
    const accounted = new Set<number>();
    const collectUsage = async () => {
      const world = live(ctx);
      const runs = await world.rest.workflowRuns(ctx.names.trackedBranch);
      const scheduled = ctx.observations.get('soak.workflow') as WorkflowRun | undefined;
      if (scheduled !== undefined) runs.push(scheduled);
      for (const run of runs) {
        if (run.status !== 'completed' || accounted.has(run.id)) continue;
        const jobs = await world.rest.runJobs(run.id);
        if (jobs.some((job) => job.started_at !== null && job.completed_at === null)) continue;
        for (const job of jobs) if (job.started_at !== null && job.completed_at !== null) runnerMs += Date.parse(job.completed_at) - Date.parse(job.started_at);
        accounted.add(run.id);
      }
    };
    const ledger = new SoakLedger(ctx.runDir);
    const syncOnce: LoadDriver['sync'] = async (deadlineAt) => {
      if (actions) {
        const before = ctx.engine.results.length;
        let failure: unknown;
        try { await workflowRun(ctx, { event: 'schedule', deadlineAt }); }
        catch (error) { failure = error; }
        const result = ctx.engine.results.at(-1)!;
        let started: number | undefined;
        if (ctx.engine.results.length > before) {
          const run = ctx.observations.get('workflows.last') as WorkflowRun;
          triggers.add(run.event);
          ctx.observations.set('soak.workflow', run);
          try {
            await collectUsage();
            const spans = await jobSpans(live(ctx).rest, [run]);
            if (spans.length === 0) throw new EnvBlockedError('scheduled soak workflow has no runner timing evidence');
            started = Math.min(...spans.map((span) => span.started));
          } catch (error) { failure ??= error; }
        }
        const completed = ctx.engine.results.length > before;
        let recoverable: string | undefined;
        let recovers = true;
        if (failure === undefined && completed) {
          if (failedOnGitHub(result)) {
            // Only a GitHub server error in the sync pull request step, with the run's tokens confirmed revoked.
            const failed = failedWorkflow(result);
            failure = failed.error;
            recoverable = failed.recoverable;
            ctx.log(`soak: workflow ${result.remote?.runId ?? 'unknown'} failed; ${failed.note}`);
          } else {
            recovers = pullRequestStepClean(result);
            const tokens = observedTokens(ctx.engine.results.slice(firstRun));
            if (tokens.outstanding === null) failure = new EnvBlockedError('soak stopped: workflow token lifecycle diagnostics are missing');
            else if (tokens.outstanding !== 0) failure = new ProductError('soak stopped: workflow token revocation is unconfirmed');
          }
        }
        return { completed, startedAt: started, error: failure, ...(recoverable === undefined ? {} : { recoverable }), ...(recovers ? {} : { recovers }) };
      } else await runCommand(ctx, 'sync', {});
    };
    // Each invocation goes into the ledger as it ends, with the workflow run and the summary that says what waits.
    // A drain run of an hourly check is the same scheduled run, marked as one.
    const sync: SoakDriver['sync'] = async (deadlineAt, phase) => {
      const invokedAt = new Date().toISOString();
      const before = ctx.engine.results.length;
      let recoverable: string | undefined;
      const record = (error: unknown) => {
        const result = ctx.engine.results.length > before ? ctx.engine.results.at(-1) : undefined;
        ledger.sync({
          ...(phase === undefined ? {} : { phase }),
          invokedAt,
          endedAt: new Date().toISOString(),
          completed: result !== undefined,
          ...(result?.remote === undefined ? {} : { workflowRunId: result.remote.runId }),
          ...(result === undefined ? {} : { exitCode: result.exitCode, summary: result.summary }),
          ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
          ...(recoverable === undefined ? {} : { recoverable }),
        });
      };
      let outcome: Awaited<ReturnType<LoadDriver['sync']>>;
      try {
        outcome = await syncOnce(deadlineAt);
      } catch (error) {
        record(error);
        throw error;
      }
      if (typeof outcome === 'object') recoverable = outcome.recoverable;
      record(typeof outcome === 'object' ? outcome.error : undefined);
      return outcome;
    };
    let finishedAt: number | undefined;
    let last: SoakResult | undefined;
    const progress = async (result: SoakResult) => {
      last = result;
      ctx.observations.set('report.hourlyInvariantChecks', result.invariantChecks);
      ctx.observations.set('soak.maxLostEdits', result.lostEdits);
      const metrics = (ctx.observations.get('metrics') as Record<string, unknown> | undefined) ?? {};
      const own = ctx.engine.results.slice(firstRun);
      const tokens = actions ? observedTokens(own) : null;
      metrics.scheduleDelay = Math.max(0, ...result.scheduleDelays);
      metrics.scheduleDelayDistribution = delayDistribution(result.scheduleDelays);
      metrics.scheduleDelayScope = 'planned slot to runner job start, including dispatch and queue delay';
      metrics.runnerMinutes = Math.round((actions ? runnerMs : own.reduce((sum, run) => sum + run.durationMs, 0)) / 600) / 100;
      metrics.runnerUsageScope = 'completed run-branch workflows and requested scheduler jobs, including request jobs; excludes unrelated idle scheduler ticks';
      metrics.workflowsAccounted = accounted.size;
      metrics.tokenLifecycle = tokens;
      const active = actions ? tokens!.outstanding : ctx.proxy?.unrevokedTokens().length ?? null;
      metrics.activeLinearTokens = active;
      metrics.triggers = [...triggers];
      metrics.trigger = actions ? (triggers.size === 1 ? [...triggers][0] : triggers.size === 0 ? null : 'mixed') : 'local';
      metrics.hourlyLostEditsMax = result.lostEdits;
      metrics.hourlyChecks = ctx.observations.get('soak.checks') ?? [];
      // The clock goes to soakClock only, so the file has one source for its bounds.
      const { clock, ...counts } = result;
      metrics.soak = counts;
      // The wall-clock contract a supervisor stops on: the timed phase starts at startedAt, and a soak with no
      // finishedAt past hardEndAt has overrun.
      const iso = (ms: number) => new Date(ms).toISOString();
      metrics.soakClock = {
        startedAt: iso(clock.startedAt), editsEndAt: iso(clock.editsEndAt), expectedEndAt: iso(clock.expectedEndAt), hardEndAt: iso(clock.hardEndAt),
        elapsedMs: (finishedAt ?? Date.now()) - clock.startedAt,
        ...(finishedAt === undefined ? {} : { finishedAt: iso(finishedAt) }),
      };
      ctx.observations.set('metrics', metrics);
      writeFileSync(join(ctx.runDir, 'soak-progress.json'), `${JSON.stringify({ at: new Date().toISOString(), metrics }, null, 2)}\n`);
    };
    const base = loadDriver(ctx, sync);
    const drainLimit = soakDrainSyncs(args);
    const serverErrors = soakServerErrorPolicy(args);
    // The looks of the current hour that found the sides apart, each before a drain run.
    let looks: Array<{ drainSyncs: number; I1: boolean; lost: number }> = [];
    // Each edit that landed goes into the ledger with its measured write window, before the soak goes on.
    const recorded = async (actor: Actor, write: () => Promise<void>) => {
      const from = ctx.edits.length;
      const commits = ctx.ownCommits.length;
      const syncsBefore = ledger.syncs;
      const startedAt = new Date().toISOString();
      await write();
      const completedAt = new Date().toISOString();
      const commit = ctx.ownCommits.length > commits ? ctx.ownCommits.at(-1) : undefined;
      for (const edit of ctx.edits.slice(from)) {
        ledger.edit({ token: edit.token, actor, side: edit.side, path: edit.path, startedAt, completedAt, ...(commit === undefined ? {} : { commit }), syncsBefore });
      }
    };
    const driver: SoakDriver = {
      ...base,
      linearEdit: (actor: 'editor-a' | 'editor-b', path: string) => recorded(actor, () => base.linearEdit(actor, path)),
      gitEdit: (paths: readonly string[]) => recorded('git', () => base.gitEdit(paths)),
      progress,
      checkInvariants: async (boundary: SoakBoundary) => {
        const sides = await readSides(ctx);
        const lost = lostEdits(ctx, sides);
        const converged = await INVARIANT_CHECKS.I1(ctx, async () => sides);
        const settled = converged.ok && lost.length === 0;
        if (!settled && !boundary.final) {
          // Not yet a verdict: the edits wait while the sync drains what is pending. The look's I1 differences
          // keep their own name, so a run whose drain settles the hour leaves no I1 failure behind.
          const differences = join(ctx.runDir, I1_DIFFERENCES_FILE);
          if (existsSync(differences)) renameSync(differences, join(ctx.runDir, `soak-hour-${boundary.hour}-look-${looks.length + 1}-${I1_DIFFERENCES_FILE}`));
          looks.push({ drainSyncs: boundary.drainSyncs, I1: converged.ok, lost: lost.length });
          ctx.log(`soak: hour ${boundary.hour} not settled after ${boundary.drainSyncs} drain syncs (I1=${String(converged.ok)}, ${lost.length} edits not on both sides); the sync drains before the verdict`);
          return { lostEdits: lost.length, converged: converged.ok };
        }
        // Before the soak stops and cleanup removes the clones, refs and documents.
        const presence = settled ? undefined : await keepSoakFailure(ctx, ledger, sides, { hour: boundary.hour, I1: converged, lost, drainSyncs: boundary.drainSyncs, drainLimit });
        const checks = (ctx.observations.get('soak.checks') as unknown[] | undefined) ?? [];
        ctx.observations.set('soak.checks', [...checks, {
          I1: converged.ok, lost: lost.length, drainSyncs: boundary.drainSyncs, looks,
          ...(presence === undefined ? {} : { retainedPending: presence.retainedPending.length, absentEverywhere: presence.absentEverywhere.length, unknown: presence.unknown.length, unledgered: presence.unledgered.length }),
        }]);
        looks = [];
        return {
          lostEdits: lost.length, converged: converged.ok,
          ...(presence === undefined ? {} : { retained: presence.retainedPending.length, absent: presence.absentEverywhere.length, unknown: presence.unknown.length, unledgered: presence.unledgered.length }),
        };
      },
    };
    const options = {
      durationMs: Number(args.durationSeconds ?? 86_400) * 1000,
      scheduleMs: Number(args.scheduleSeconds ?? 300) * 1000,
      invariantIntervalMs: Number(args.invariantIntervalSeconds ?? 3600) * 1000,
      actors: Array.isArray(args.actors) ? (args.actors as Actor[]) : (['editor-a', 'editor-b', 'git'] as Actor[]),
      seed: String(args.randomSeed ?? ctx.names.runId),
      drainSyncs: drainLimit,
      serverErrors,
    };
    const documents = await loadCandidates(ctx, 'soak');
    const lastToken = (edits: Record<Actor, number>) => lastLoadToken(ctx, edits['editor-a'] + edits['editor-b'], edits.git);
    let failure: unknown;
    try {
      await soak(driver, { ...options, documents, lastToken });
    } catch (error) {
      failure = error;
    }
    // The timed phase is over, passed or not: the saved progress says so before cleanup starts. A failure to
    // save it never replaces the soak's own failure, which decides the run's result.
    finishedAt = Date.now();
    try {
      if (last !== undefined) await progress(last);
    } catch (error) {
      if (failure === undefined) throw error;
      ctx.log(`soak: the final progress was not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (failure !== undefined) throw failure;
  },
};

/**
 * Keeps what a failed hourly soak check needs to be explained offline: each edit's token on each side and on the
 * sync and suspended branches, the versions of every path that holds a lost edit, the run's refs, its sync pull
 * requests and the checks of their heads, and the ledger of sync invocations. A read that fails is named in the
 * report and the rest is still kept; the report never replaces the check's verdict. Returns where each lost
 * edit's token still is (retained on a side or sync lane, absent everywhere, or outside the ledger), or
 * undefined when the report could not be kept.
 */
async function keepSoakFailure(ctx: RunContext, ledger: SoakLedger, sides: Sides, verdict: { hour: number; I1: CheckOutcome; lost: RunContext['edits']; drainSyncs: number; drainLimit: number }): Promise<SoakPresence | undefined> {
  const errors: string[] = [];
  const attempt = async <T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      errors.push(`${what}: ${(error as Error).message.split('\n')[0]}`);
      return fallback;
    }
  };
  try {
    const world = live(ctx);
    const syncBranch = ctx.names.syncBranch;
    const suspended = suspendedBranch(resolveStateConfig(ctx.names));
    const lanes = [...new Set([syncBranch, suspended])];
    const edits = ledger.edits();
    // Every path the soak edited, and every path with a lost edit, the soak's or an earlier step's.
    const paths = [...new Set([...edits.map((edit) => edit.path), ...verdict.lost.map((edit) => edit.path)])];
    const person = await attempt('person clone', () => ctx.person(), null);
    // The run's own branches and state refs only, as `Sandbox.runRefs` lists them, through the person's remote.
    const refs = person === null ? {} : await attempt('refs', async () => {
      const text = await person.text(['ls-remote', '--refs', 'origin', `refs/heads/t/${ctx.names.runId}/*`, `${ctx.names.refPrefix}/*`]);
      return Object.fromEntries(text.split('\n').map((line) => line.split('\t')).filter((parts): parts is [string, string] => parts.length === 2).map(([oid, ref]) => [ref, oid]));
    }, {} as Record<string, string>);
    // Each path on a branch, through a ref of the harness's own, so the person's other refs stay as they were.
    const branchTexts = async (branch: string, lane: 'sync' | 'suspended') => {
      if (person === null || refs[`refs/heads/${branch}`] === undefined) return null;
      return attempt(`${lane} branch`, async () => {
        const local = `refs/soak-evidence/${lane}`;
        await person.run(['fetch', '--quiet', '--no-write-fetch-head', 'origin', `+refs/heads/${branch}:${local}`]);
        const texts = new Map<string, string>();
        for (const path of paths) {
          const shown = await person.run(['show', `${local}:${path}`], { okCodes: [0, 128] });
          if (shown.code === 0) texts.set(path, shown.stdout.toString('utf8'));
        }
        return texts;
      }, null);
    };
    const syncTexts = await branchTexts(syncBranch, 'sync');
    const suspendedTexts = await branchTexts(suspended, 'suspended');
    const pullRequests = await attempt('pull requests', async () => (await world.rest.pullRequests(`t/${ctx.names.runId}/`))
      .filter((pr) => lanes.includes(pr.head.ref))
      .map((pr) => ({ number: pr.number, state: pr.state, title: pr.title, body: pr.body, head: pr.head, base: pr.base.ref, createdAt: pr.created_at, mergedAt: pr.merged_at, mergeCommit: pr.merge_commit_sha ?? null })), [] as unknown[]);
    const heads = new Set(lanes.map((branch) => refs[`refs/heads/${branch}`]).filter((sha): sha is string => sha !== undefined));
    // Each read on its own: one that fails is named, and the runs and jobs read before and after it stay.
    const checks: unknown[] = [];
    for (const branch of lanes) for (const run of await attempt(`workflow runs of ${branch}`, () => world.rest.workflowRuns(branch), [])) {
      // The jobs of the current heads' runs: which check failed or still waits.
      const jobs = run.head_sha !== undefined && heads.has(run.head_sha)
        ? await attempt(`jobs of run ${run.id}`, async () => (await world.rest.runJobs(run.id)).map((job) => ({ name: job.name, conclusion: job.conclusion, startedAt: job.started_at, completedAt: job.completed_at })), null)
        : undefined;
      checks.push({ branch, id: run.id, workflow: run.path ?? null, event: run.event, status: run.status, conclusion: run.conclusion, headSha: run.head_sha ?? null, createdAt: run.created_at, url: run.html_url ?? null, ...(jobs === undefined ? {} : { jobs }) });
    }
    const input = { files: sides.files, documents: sides.documents, ids: sides.ids, syncBranch: syncTexts, suspendedBranch: suspendedTexts };
    const tokens = tokenVerdicts(edits, ledger.syncEntries(), { ...input, lostTokens: new Set(verdict.lost.map((edit) => edit.token)), holdsToken });
    // An I2 loss outside the ledger (an edit made before the soak) is named; its path's versions are in the payloads.
    const unledgered = verdict.lost.filter((edit) => !edits.some((entry) => entry.token === edit.token));
    if (unledgered.length > 0) errors.push(`lost edits not in the soak ledger: ${unledgered.map((edit) => `${edit.side} ${edit.token} ${edit.path}`).join(', ')}`);
    // A lane that exists but could not be read, or refs that could not be listed, leave a token's lanes unknown.
    const refsRead = person !== null && !errors.some((error) => error.startsWith('refs:'));
    const laneRead = (branch: string, texts: ReadonlyMap<string, string> | null) => refs[`refs/heads/${branch}`] === undefined || texts !== null;
    const lanesRead = refsRead && laneRead(syncBranch, syncTexts) && laneRead(suspended, suspendedTexts);
    const presence = presenceOf(tokens, unledgered.map((edit) => edit.token), lanesRead);
    const report: SoakFailureReport = {
      hour: verdict.hour,
      at: new Date().toISOString(),
      verdict: { I1: verdict.I1.ok, ...(verdict.I1.detail === undefined ? {} : { I1Detail: verdict.I1.detail }), lostEdits: verdict.lost.length },
      boundary: { drainSyncs: verdict.drainSyncs, drainLimit: verdict.drainLimit },
      presence,
      trackedTip: sides.tip,
      refs,
      pullRequests,
      checks,
      syncs: ledger.syncEntries(),
      tokens,
      missing: missingEdits(tokens),
      payloads: pathVersions(verdict.lost.map((edit) => edit.path), input),
      evidenceErrors: errors,
    };
    ctx.log(`soak: hour ${verdict.hour} failed; kept ${writeSoakFailure(ctx.runDir, report)}`);
    return presence;
  } catch (error) {
    ctx.log(`soak: the failed hour ${verdict.hour} could not be kept: ${(error as Error).message}${errors.length > 0 ? `; earlier: ${errors.join('; ')}` : ''}`);
    return undefined;
  }
}

/** The sync branch checked out in a worktree of the person's clone; null when it does not exist. */
async function syncBranchWorktree(ctx: RunContext): Promise<Git | null> {
  const git = await ctx.person();
  const fetched = await git.run(['fetch', '--quiet', 'origin', `refs/heads/${ctx.names.syncBranch}`], { okCodes: [0, 128] });
  if (fetched.code !== 0) return null;
  const dir = join(ctx.runDir, `sync-worktree-${nextToken(ctx)}`);
  await git.run(['worktree', 'add', '--quiet', '--detach', dir, 'FETCH_HEAD']);
  return new Git(dir, live(ctx).sandbox.env(HARNESS));
}

async function commitToSyncBranch(ctx: RunContext, change: (git: Git) => Promise<void>, message: string, identity?: { name: string; email: string }): Promise<string> {
  const git = await syncBranchWorktree(ctx);
  if (git === null) throw new ProductError('the run has no sync branch');
  try {
    await change(git);
    const env = identity === undefined ? {} : { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
    await git.run(['commit', '--quiet', '--no-verify', '--all', '-m', message], { env });
    await git.run(['push', '--quiet', '--no-verify', 'origin', `HEAD:refs/heads/${ctx.names.syncBranch}`]);
    return (await git.text(['rev-parse', 'HEAD'])).trim();
  } finally {
    await (await ctx.person()).run(['worktree', 'remove', '--force', git.dir], { okCodes: [0, 128] });
  }
}

/** Files of a merge of three versions, as `git merge-file` makes it (the conflict oracle of L3-08). */
function gitMergeFile(ours: string, base: string, theirs: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'merge-oracle-'));
  try {
    for (const [name, text] of [['ours', ours], ['base', base], ['theirs', theirs]] as const) writeFileSync(join(dir, name), text);
    return spawnSync('git', ['merge-file', '-p', join(dir, 'ours'), join(dir, 'base'), join(dir, 'theirs')], { encoding: 'utf8' }).stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const IMAGE_FOLDER = { lfs: 'media', regular: 'inline' } as const;

const GIT: Record<string, Executor> = {
  'git.edit': async (ctx, args) => {
    if (args.workflows === true) await installWorkflows(ctx);
    const git = await ctx.person();
    await pull(git, ctx);
    if (args.fixture === 'many-conflicts') {
      // Conflicting edits of the first paragraph of N documents and clean edits of M others, in one commit.
      const paths = documentPaths(ctx);
      const conflicting = paths.slice(0, Number(args.conflictingDocuments ?? 20));
      const clean = paths.slice(conflicting.length, conflicting.length + Number(args.cleanEdits ?? 100));
      if (conflicting.length + clean.length < Number(args.conflictingDocuments ?? 20) + Number(args.cleanEdits ?? 100)) throw new EnvBlockedError('the slice has too few documents for the conflicts and clean edits');
      const changes = new Map<string, string>();
      const cleanTokens: string[] = [];
      for (const [index, path] of [...conflicting, ...clean].entries()) {
        const token = nextToken(ctx);
        const text = await readWorking(git, path);
        changes.set(path, index < conflicting.length ? editParagraph(text, 0, token) : paragraphEdit(text, undefined, token));
        ctx.edits.push({ side: 'git', path, token });
        if (index >= conflicting.length) cleanTokens.push(token);
      }
      await commitAsPerson(ctx, changes, 'Update the weekly notes');
      ctx.observations.set('conflict.paths', conflicting);
      ctx.observations.set('edits.clean', cleanTokens);
      return;
    }
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const token = nextToken(ctx);
    const text = await readWorking(git, path);
    const shaped = await fixtureEdit(ctx, args.fixture, 'git', path, text, token);
    const next = shaped?.text ?? paragraphEdit(text, args.target, token);
    const changes = new Map<string, string | Buffer>([[path, next], ...(shaped?.files ?? new Map())]);
    ctx.edits.push({ side: 'git', path, token });
    // Clean edits of other documents in the same commit (L3-02).
    const cleanTokens: string[] = [];
    for (const other of documentPaths(ctx).filter((candidate) => candidate !== path).slice(0, Number(args.cleanEdits ?? 0))) {
      const cleanToken = nextToken(ctx);
      changes.set(other, paragraphEdit(await readWorking(git, other), undefined, cleanToken));
      ctx.edits.push({ side: 'git', path: other, token: cleanToken });
      cleanTokens.push(cleanToken);
    }
    if (cleanTokens.length > 0) ctx.observations.set('edits.clean', cleanTokens);
    if (args.fixture === 'adjacent-paragraphs') ctx.observations.set('fixture.base', bodyOf(text));
    await commitAsPerson(ctx, changes, 'Update the review date');
    // The text as committed: the hooks may have fixed it.
    ctx.observations.set('edited.gitBody', bodyOf(await readWorking(git, path)));
  },
  'git.edit-many': async (ctx, args) => {
    const count = typeof args.documents === 'number' ? args.documents : 10;
    const git = await ctx.person();
    await pull(git, ctx);
    const changes = new Map<string, string>();
    for (const path of documentPaths(ctx).slice(0, count)) {
      const token = nextToken(ctx);
      changes.set(path, paragraphEdit(await readWorking(git, path), undefined, token));
      ctx.edits.push({ side: 'git', path, token });
    }
    await commitAsPerson(ctx, changes, 'Update review dates');
  },
  'git.add': async (ctx, args) => {
    const token = nextToken(ctx);
    if (ctx.live === null) {
      // Offline (L0-08): the file goes into the scratch repository, past the hook.
      const scratch = join(ctx.runDir, 'scratch');
      if (!existsSync(scratch)) throw new Error('git.add offline needs git.scratch-hook first');
      const unfixable = args.fixture === 'unfixable';
      writeFileSync(join(scratch, unfixable ? 'notes.md' : `notes-${token}.md`), unfixable ? '# Notes\n\nSee the note.[^1]\n\n[^1]: Added later.\n' : `# Notes\n\n${noteSentence(token)}\n`);
      if (unfixable) ctx.observations.set('fixture.rule', 'footnote');
      spawnSync('git', ['add', '--all'], { cwd: scratch });
      return;
    }
    const path = typeof args.path === 'string' ? resolveDestination(ctx, targetPath(ctx, args.target), args.path) : sibling(targetPath(ctx, args.target), `notes-${token}.md`);
    // `plus-line`: a lone + below an item's first line, which the Linear-format hook writes with a no-break space after it.
    const text = args.fixture === 'plus-line' ? `# Notes\n\n- Water the beds\n  +\n- ${noteSentence(token)}\n` : `# Notes\n\n${noteSentence(token)}\n`;
    await commitAsPerson(ctx, new Map([[path, text]]), 'Add notes', args.bypassHook === true);
    ctx.edits.push({ side: 'git', path, token });
    ctx.observations.set('git.added', path);
  },
  'git.delete': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    await commitAsPerson(ctx, new Map([[path, null]]), 'Remove an old page');
    ctx.observations.set('git.deleted', path);
  },
  'git.move': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const git = await ctx.person();
    await ctx.personHooks();
    await pull(git, ctx);
    const destination = typeof args.destination === 'string' ? resolveDestination(ctx, path, args.destination) : sibling(path, `moved-${nextToken(ctx)}.md`);
    mkdirSync(join(git.dir, destination.split('/').slice(0, -1).join('/')), { recursive: true });
    await git.run(['mv', path, destination]);
    await commitStaged(git, [path, destination], 'Move a page', true);
    await git.run(['push', '--quiet', 'origin', `HEAD:refs/heads/${ctx.names.trackedBranch}`]);
    ctx.ownCommits.push((await git.text(['rev-parse', 'HEAD'])).trim());
    ctx.observations.set('git.moved', { from: path, to: destination });
  },
  'git.copy': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    const git = await ctx.person();
    await pull(git, ctx);
    const copy = path.replace(/\.md$/, `-copy-${nextToken(ctx)}.md`);
    await commitAsPerson(ctx, new Map([[copy, await readWorking(git, path)]]), 'Copy a page');
    ctx.observations.set('git.copied', { from: path, to: copy });
  },
  'git.front-matter': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const git = await ctx.person();
    await pull(git, ctx);
    const text = await readWorking(git, path);
    const token = nextToken(ctx);
    const next = text.startsWith('---\n') ? text.replace(/^---\n/, `---\nreviewed: "${token}"\n`) : `---\nreviewed: "${token}"\n---\n${text}`;
    await commitAsPerson(ctx, new Map([[path, next]]), 'Mark the page reviewed');
  },
  'git.add-footnote': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const git = await ctx.person();
    await pull(git, ctx);
    const text = await readWorking(git, path);
    await commitAsPerson(ctx, new Map([[path, `${text.replace(/\n*$/, '\n')}\nSee the note.[^1]\n\n[^1]: Added later.\n`]]), 'Add a footnote', args.bypassHook === true);
  },
  'git.remove-footnote': async (ctx, args) => {
    // The left-out document the setup adds, or the target `git.add-footnote` gave a footnote.
    const path = args.target === 'footnoted' ? ctx.observations.get('target.path') as string | undefined : ctx.observations.get('fixture.leftOut') as string | undefined;
    if (path === undefined) throw new Error('git.remove-footnote needs the left-out document its setup adds, or a document git.add-footnote changed');
    const git = await ctx.person();
    await pull(git, ctx);
    const text = await readWorking(git, path);
    const token = nextToken(ctx);
    const fixed = `${text.replace(/\[\^[^\]]+\](?!:)/g, '').replace(/^\[\^[^\]]+\]:.*\n?/gm, '').replace(/\n*$/, '\n')}\n${noteSentence(token)}\n`;
    await commitAsPerson(ctx, new Map([[path, fixed]]), 'Drop the footnote');
    ctx.edits.push({ side: 'git', path, token });
    ctx.observations.set('git.joined', path);
  },
  'git.move-rewrite': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const git = await ctx.person();
    await pull(git, ctx);
    const token = nextToken(ctx);
    const destination = sibling(path, `rewritten-${token}.md`);
    const text = bodyOf(await readWorking(git, path));
    const lines = text.split('\n');
    const keep = Math.floor(lines.length * (1 - Number(args.rewriteFraction ?? 1)));
    const body = [...lines.slice(0, keep), `# Rewritten notes`, '', noteSentence(token), '', 'Everything else on this page was replaced by the new plan.', ''].join('\n');
    await commitAsPerson(ctx, new Map<string, string | null>([[path, null], [destination, body]]), 'Rewrite and move a page');
    ctx.edits.push({ side: 'git', path: destination, token });
    ctx.observations.set('git.moved', { from: path, to: destination });
  },
  'git.move-folder': async (ctx) => {
    const folder = ctx.observations.get('fixture.folder') as { path: string; documents: string[] } | undefined;
    if (folder === undefined) throw new Error('git.move-folder needs the folder its setup prepares');
    const git = await ctx.person();
    await ctx.personHooks();
    await pull(git, ctx);
    const renamed = `${folder.path}-archive`;
    await git.run(['mv', folder.path, renamed]);
    await commitStaged(git, [folder.path, renamed], 'Rename a folder', true);
    await git.run(['push', '--quiet', 'origin', `HEAD:refs/heads/${ctx.names.trackedBranch}`]);
    ctx.ownCommits.push((await git.text(['rev-parse', 'HEAD'])).trim());
    ctx.observations.set('git.movedFolder', folder.documents.map((path) => ({ from: path, to: `${renamed}${path.slice(folder.path.length)}` })));
  },
  'git.annotation': async (ctx) => {
    // The folder moves to a project of its own team that no folder maps yet: the engine refuses a project
    // of another team (annotation-target-not-found, the folder still inherits its team) and one that another
    // folder already maps (annotation-target-shared). The project is a run helper, so cleanup deletes it.
    const own = projectFolders(ctx)[0];
    if (own === undefined) throw new EnvBlockedError('the slice has no project folder');
    const git = await ctx.person();
    await pull(git, ctx);
    const key = folderTeam(git.dir, own.folder);
    if (key === null) throw new EnvBlockedError(`no annotation names the team of ${own.folder}`);
    const target = await createHelperProject(ctx, 'annotation-target', 'ANNOTATION_TARGET', key);
    const readme = `${own.folder}/README.md`;
    await commitAsPerson(ctx, new Map([[readme, (await readWorking(git, readme)).split(own.project).join(target.name)]]), 'Move the folder to the other project');
    ctx.observations.set('git.annotation', { folder: own.folder, project: target.name });
  },
  'git.image-add': async (ctx, args) => {
    const storage = args.storage === 'regular' ? 'regular' : 'lfs';
    const count = Number(args.documents ?? 1);
    const git = await ctx.person();
    await pull(git, ctx);
    const token = nextToken(ctx);
    const bytes = seededPng(token);
    const documents = documentPaths(ctx).slice(0, count);
    const first = documents[0];
    if (first === undefined) throw new EnvBlockedError('the slice has no document');
    setTarget(ctx, first);
    const image = sibling(first, `${IMAGE_FOLDER[storage]}/diagram-${token}.png`);
    const changes = new Map<string, string | Buffer>([[image, bytes]]);
    for (const path of documents) {
      const relativeImage = [...path.split('/').slice(0, -1).map(() => '..'), image].join('/');
      changes.set(path, `${(await readWorking(git, path)).replace(/\n*$/, '\n')}\n![diagram ${token}](${relativeImage})\n`);
    }
    await commitAsPerson(ctx, changes, 'Add a diagram');
    for (const path of documents) ctx.edits.push({ side: 'git', path, token });
    ctx.observations.set('git.imagePath', image);
    ctx.observations.set('git.imageHash', sha256(bytes));
  },
  'git.image-change': async (ctx) => {
    const git = await ctx.person();
    await pull(git, ctx);
    for (const path of documentPaths(ctx)) {
      const text = await readWorking(git, path);
      const link = [...text.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?/g)].map((match) => match[1] as string).find((candidate) => !/^[a-z]+:/i.test(candidate));
      if (link === undefined) continue;
      const image = join(path, '..', decodeURI(link)).replace(/^\.\//, '');
      if (!existsSync(join(git.dir, image))) continue;
      setTarget(ctx, path);
      const bytes = seededPng(nextToken(ctx));
      await commitAsPerson(ctx, new Map([[image, bytes]]), 'Update the diagram');
      ctx.observations.set('git.imagePath', image);
      ctx.observations.set('git.imageHash', sha256(bytes));
      return;
    }
    throw new EnvBlockedError('the slice has no document with an image in the repository');
  },
  'git.delete-refs': async (ctx, args) => {
    const world = live(ctx);
    const stores = Array.isArray(args.names) ? (args.names as string[]) : ['linear', 'ids', 'uploads'];
    await world.sandbox.deleteRunRefs(ctx.names.runId, stores.map((store) => `${ctx.names.refPrefix}/${store}`));
  },
  'git.delete-suspended-branch': async (ctx) => {
    const branch = suspendedBranch(resolveStateConfig(ctx.names));
    await live(ctx).sandbox.deleteRunRefs(ctx.names.runId, [`refs/heads/${branch}`]);
  },
  'git.delete-sync-branch': async (ctx) => {
    await live(ctx).sandbox.deleteRunRefs(ctx.names.runId, [`refs/heads/${ctx.names.syncBranch}`]);
  },
  'git.close-pr': async (ctx) => {
    const world = live(ctx);
    const open = await world.rest.pullRequests(ctx.names.syncBranch, 'open');
    if (open.length === 0) throw new ProductError('no sync pull request is open');
    for (const pr of open) await world.rest.closePullRequest(pr.number);
  },
  'git.open-pr': async (ctx, args) => {
    // A person's pull request with a file the Linear-format hook fixes, for the CI example workflow (L0-09).
    const world = live(ctx);
    if (args.workflows === true) await installWorkflows(ctx);
    const git = await ctx.person();
    await pull(git, ctx);
    const token = nextToken(ctx);
    const folder = projectFolders(ctx)[0]?.folder ?? '';
    const path = `${folder === '' ? '' : `${folder}/`}guides/format-check-${token}.md`;
    const text = args.fixture === 'fixable' ? `${fixableSample().text.replace(/\n*$/, '\n')}\n${noteSentence(token)}\n` : `# Format check\n\n${noteSentence(token)}\n`;
    let commit: string;
    try {
      commit = await personCommit(git, ctx.names, new Map([[path, text]]), 'Add the format check page', { verify: false, branch: ctx.names.syncBranch });
    } finally {
      // The page belongs to the pull request's branch only: never leave it on the person's tracked branch.
      await git.run(['reset', '--quiet', '--hard', `origin/${ctx.names.trackedBranch}`], { okCodes: [0, 128] });
    }
    ctx.ownCommits.push(commit);
    const openedAt = Date.now();
    const pr = await world.rest.openPullRequest(ctx.names.syncBranch, ctx.names.trackedBranch, 'Add the format check page', 'A small page for the weekly review.');
    ctx.observations.set('ci.pullRequest', { number: pr.number, head: commit, openedAt });
  },
  'git.edit-sync-branch': async (ctx, args) => {
    // A person's commit on the pending sync branch: a new paragraph, or with a
    // paragraph target an edit of that paragraph, which a later edit of the
    // same paragraph on another side conflicts with.
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    const token = nextToken(ctx);
    const commit = await commitToSyncBranch(ctx, async (git) => {
      writeFileSync(join(git.dir, path), paragraphEdit(readFileSync(join(git.dir, path), 'utf8'), args.target, token));
    }, 'Add a note to the pending changes');
    ctx.edits.push({ side: 'git', path, token });
    ctx.observations.set('syncBranch.personCommit', commit);
    ctx.observations.set('syncBranch.personEdit', { path, token });
  },
  'git.resolve-sync-branch': async (ctx) => {
    // A person resolves the conflict markers a run merged into the pending sync
    // branch, keeping the git version, before the pull request merges: the
    // document edited on the sync branch, else the scenario's target.
    const path = (ctx.observations.get('syncBranch.personEdit') as { path: string } | undefined)?.path ?? targetPath(ctx);
    setTarget(ctx, path);
    let conflicted = '';
    let committed = '';
    const commit = await commitToSyncBranch(ctx, async (git) => {
      conflicted = readFileSync(join(git.dir, path), 'utf8');
      const resolved = resolveKeeping(conflicted, 'git');
      if (resolved === conflicted) throw new ProductError('the sync branch holds no conflict markers to resolve');
      writeFileSync(join(git.dir, path), resolved);
      committed = resolved;
    }, 'Resolve the conflict');
    retireDiscarded(ctx, conflicted, committed);
    ctx.observations.set('resolved.body', bodyOf(committed));
    ctx.observations.set('syncBranch.resolutionCommit', commit);
  },
  'git.ci-fix': async (ctx, args) => {
    // Fix commits a CI job makes on the sync pull request's branch.
    const path = typeof args.target === 'string' ? targetPath(ctx, args.target) : targetPath(ctx);
    const fixes = ciFixes(args);
    const commits = (ctx.observations.get('ciFix.commits') as string[] | undefined) ?? [];
    const interleavings = (ctx.observations.get('report.interleavingsCovered') as string[] | undefined) ?? [];
    interleavings.push(ctx.engine.pausedAt === 'after-capture-push-before-pr' ? 'capture-before-fix' : 'fix-before-capture');
    for (const fix of fixes) {
      const token = nextToken(ctx);
      const id = ciFixHook(fix);
      const addition = fix === 'linear-would-undo'
        // A footnote, whose text Linear moves into a link: the sync holds the file back. The hook keeps the id
        // the sandbox's pre-commit configuration gives it, so the fix changes no other file.
        ? `\nChecked, ref ${token}.[^1]\n\n[^1]: By the format job.\n`
        // Linear stores a final paragraph without a trailing newline.
        : `\nChecked by the format job, ref ${token}.`;
      commits.push(await commitToSyncBranch(ctx, async (git) => {
        // A CI job runs only hooks the tracked branch configures (STEP_PREPARATION adds them); the fix changes the document alone.
        await git.run(['fetch', '--quiet', 'origin', `refs/heads/${ctx.names.trackedBranch}`]);
        if (!readHookConfig(await git.text(['show', `FETCH_HEAD:${PRE_COMMIT_CONFIG}`])).hooks.some((hook) => hook.id === id)) throw new HarnessGapError(`git.ci-fix: hook ${id} is not configured on the tracked branch`);
        writeFileSync(join(git.dir, path), `${readFileSync(join(git.dir, path), 'utf8').replace(/\n*$/, '\n')}${addition}`);
        // The pre-commit workflow's own commit: its subject, trailer and account.
      }, `${HOOK_FIX_SUBJECT}\n\nPre-commit-fix: ${id}`, HOOK_FIX_IDENTITY));
      ctx.observations.set(fix === 'linear-would-undo' ? 'ciFix.unstable' : 'ciFix.stable', token);
    }
    ctx.observations.set('ciFix.commits', commits);
    ctx.observations.set('report.interleavingsCovered', interleavings);
  },
  'git.resolve': async (ctx) => {
    const path = targetPath(ctx);
    setTarget(ctx, path);
    const git = await ctx.person();
    await pull(git, ctx);
    const text = await readWorking(git, path);
    const resolved = resolveKeeping(text, 'git');
    if (resolved === text) throw new ProductError('the tracked branch holds no conflict markers to resolve');
    await commitAsPerson(ctx, new Map([[path, resolved]]), 'Resolve the conflict');
    // The text as committed: the hooks may have fixed it.
    const committed = await readWorking(git, path);
    retireDiscarded(ctx, text, committed);
    ctx.observations.set('resolved.body', bodyOf(committed));
  },
  'git.conflict-again': async (ctx) => {
    const path = targetPath(ctx);
    const git = await ctx.person();
    await pull(git, ctx);
    const token = nextToken(ctx);
    const next = editInsideMarkers(await readWorking(git, path), 'git', token);
    await commitAsPerson(ctx, new Map([[path, next]]), 'Rework the open question');
    ctx.edits.push({ side: 'git', path, token });
  },
  // A person prepares the repository with `mdbisync init` (init-files.ts); it pins the release under test when the run names one.
  'git.init-files': (ctx) => initFiles(ctx, actionShaUnderTest()),
  'git.remove-security-hooks': async (ctx) => {
    const git = await ctx.person();
    await pull(git, ctx);
    const file = '.pre-commit-config.yaml';
    if (!existsSync(join(git.dir, file))) throw new EnvBlockedError('the slice has no .pre-commit-config.yaml');
    const text = await readWorking(git, file);
    await commitAsPerson(ctx, new Map([[file, text.replace(/^\s*alias:\s*security\s*$/gm, '')]]), 'Drop the hook alias', true);
  },
  'git.scratch-hook': async (ctx, args) => {
    // A scratch repository whose only Linear-format hook is the one the scenario names:
    // `published`, the corpus's own configuration with the released hook it pins, installed
    // by pre-commit; `source`, a local hook that runs this checkout's command line.
    const source = args.source;
    if (source !== 'published' && source !== 'source') throw new Error(`git.scratch-hook needs source "published" or "source", not ${JSON.stringify(source)}`);
    const scratch = join(ctx.runDir, 'scratch');
    mkdirSync(scratch, { recursive: true });
    spawnSync('git', ['init', '--quiet', scratch]);
    if (source === 'published') {
      const text = await ctx.corpusFile(PRE_COMMIT_CONFIG);
      if (text === null) throw new EnvBlockedError(`the corpus has no ${PRE_COMMIT_CONFIG}, or the sandbox's cache could not fetch it`);
      const pin = publishedHookPin(text);
      ctx.log(`scratch hook: ${LINEAR_FORMAT_HOOK} from ${pin.repo} at ${pin.rev}`);
      // The corpus's file as it is, byte for byte: what a person who copies the corpus gets.
      writeFileSync(join(scratch, PRE_COMMIT_CONFIG), text);
    } else {
      writeFileSync(
        join(scratch, PRE_COMMIT_CONFIG),
        `repos:\n  - repo: local\n    hooks:\n      - id: linear-format\n        name: Linear format\n        entry: node ${engineEntry()} fix\n        language: system\n        files: \\.md$\n`,
      );
    }
    // A file the Linear-format hook fixes, from the fixture bank.
    writeFileSync(join(scratch, 'page.md'), fixableSample().text);
    spawnSync('git', ['add', '--all'], { cwd: scratch });
    // pre-commit fetches the pinned hook and builds its environment now, with no harness secret in sight.
    if (source === 'published') await installHooks(new Git(scratch), { signal: ctx.signal, npmDir: join(ctx.runDir, 'hook-npm') });
    // What the scratch repository holds now, not what was asked for: its configuration names the released hook, or not.
    ctx.observations.set('hook.source', hookSourceOf(readFileSync(join(scratch, PRE_COMMIT_CONFIG), 'utf8')));
  },
};

/**
 * `pre-commit run --all-files` in a scratch repository, without blocking the
 * harness's other workers. The hooks see the allowlisted environment only: a
 * released hook is code from outside this checkout.
 */
async function runHooks(cwd: string, signal: AbortSignal): Promise<{ status: number; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('pre-commit', ['run', '--all-files'], { cwd, env: repositoryHookEnv(cwd), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: PRE_COMMIT_TIMEOUT_MS, signal });
    return { status: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const failure = error as { code?: unknown; killed?: boolean; name?: unknown; stdout?: string; stderr?: string };
    if (failure.name === 'AbortError') throw error;
    if (failure.code === 'ENOENT') throw new EnvBlockedError('pre-commit is not installed on this host');
    if (failure.killed === true) throw new ProductError(`pre-commit did not finish within ${PRE_COMMIT_TIMEOUT_MS / 60_000} minutes`);
    if (typeof failure.code === 'number') return { status: failure.code, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
    throw error;
  }
}

/** `published` when a pre-commit configuration takes the Linear-format hook from its release, else `source`. */
function hookSourceOf(text: string): 'published' | 'source' {
  try {
    publishedHookPin(text);
    return 'published';
  } catch {
    return 'source';
  }
}

/**
 * The released Linear-format hook a corpus pre-commit configuration pins:
 * exactly one entry defines it, from the project's own repository, at a full
 * commit SHA. A local or pre-commit-defined hook, another repository, a tag,
 * a branch or a placeholder is not the released hook, and the run cannot
 * claim to test it.
 */
export function publishedHookPin(text: string): { repo: string; rev: string } {
  let config: unknown;
  try {
    config = parse(text);
  } catch {
    throw new EnvBlockedError(`the corpus's ${PRE_COMMIT_CONFIG} is not valid YAML`);
  }
  const repos = (config as { repos?: unknown } | null)?.repos;
  const entries = (Array.isArray(repos) ? repos : []) as Array<{ repo?: unknown; rev?: unknown; hooks?: unknown } | null>;
  const owners = entries.filter((entry) => Array.isArray(entry?.hooks) && (entry.hooks as Array<{ id?: unknown } | null>).some((hook) => hook?.id === LINEAR_FORMAT_HOOK));
  if (owners.length !== 1) throw new EnvBlockedError(`the corpus's ${PRE_COMMIT_CONFIG} defines ${LINEAR_FORMAT_HOOK} ${owners.length} times, not once`);
  const owner = owners[0] as { repo?: unknown; rev?: unknown };
  const repo = String(owner.repo);
  if (LOCAL_REPOS.has(repo)) throw new EnvBlockedError(`the corpus's ${PRE_COMMIT_CONFIG} defines ${LINEAR_FORMAT_HOOK} as a ${repo} hook, not the released one`);
  if (repo !== HOOK_REPOSITORY) throw new EnvBlockedError(`the corpus's ${PRE_COMMIT_CONFIG} takes ${LINEAR_FORMAT_HOOK} from ${repo}, not from ${HOOK_REPOSITORY}`);
  try {
    validateSha(String(owner.rev));
    // The corpus generator's offline placeholder: no release has this commit.
    if (/^0+$/.test(String(owner.rev))) throw new Error('placeholder');
  } catch {
    throw new EnvBlockedError(`the corpus's ${PRE_COMMIT_CONFIG} pins ${LINEAR_FORMAT_HOOK} to "${String(owner.rev)}", not a released commit SHA`);
  }
  return { repo, rev: owner.rev as string };
}

/**
 * An edit of the first line of one version inside the markers: `git` edits
 * the tracked branch's version, `linear` Linear's. Both sides editing the
 * same line again makes a new conflict (L3-12); one side alone is an edit
 * inside open markers (L3-11).
 */
export function editInsideMarkers(text: string, version: 'git' | 'linear', token: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((_, index) => markerKindAt(lines, index) === version);
  if (start < 0) throw new ProductError('the document holds no conflict markers');
  const line = lines.findIndex((candidate, index) => index > start && candidate.trim() !== '');
  if (line < 0 || markerKindAt(lines, line) !== null || calloutDecoration(lines[line] as string)) throw new ProductError('the conflict has an empty version');
  lines[line] = `${(lines[line] as string).replace(/\s+$/, '')} ${noteSentence(token)}`;
  return lines.join('\n');
}

/**
 * Marks the edits a resolution discarded on purpose: their tokens were in
 * the conflicted text and are not in the version kept. I2 then no longer
 * expects them on either side.
 */
export function retireDiscarded(ctx: RunContext, conflicted: string, resolved: string): void {
  for (const edit of ctx.edits) {
    if (!edit.removal && conflicted.includes(edit.token) && !resolved.includes(edit.token)) edit.retired = true;
  }
}

/** How long `linear.await-huge-document` waits for the pasted document to show up and for Linear to save it. */
const HUGE_DOCUMENT_SAVE_TIMEOUT_SECONDS = 300;

/** How often `linear.await-huge-document` reads when the run sets no poll interval. */
const HUGE_DOCUMENT_POLL_MS = 5_000;

/** How long `linear.await-image` waits for Linear to save a pasted image; it has taken about three minutes. */
export const IMAGE_SAVE_TIMEOUT_SECONDS = 300;

/** How often `linear.await-image` reads the document when the run sets no poll interval. */
const IMAGE_SAVE_POLL_MS = 5_000;

/** Markdown images in a text: `![alt](link)`. */
function imageCount(text: string): number {
  return [...text.matchAll(/!\[[^\]]*\]\([^)\s]+/g)].length;
}

/** A tracked document's current content in Linear, read as an editor. */
async function linearContent(ctx: RunContext, path: string): Promise<{ id: string; content: string; icon: string | null; color: string | null }> {
  const world = live(ctx);
  const id = await documentId(ctx, path);
  const [document] = await world.editors['editor-a'].getDocuments([id], { withContent: true });
  if (document === undefined) throw new ProductError('a recorded document does not exist in Linear');
  return { id, content: document.content ?? '', icon: document.icon, color: document.color };
}

const LINEAR: Record<string, Executor> = {
  'linear.edit': async (ctx, args) => {
    const conflicting = ctx.observations.get('conflict.paths') as string[] | undefined;
    if (args.fixture === 'many-conflicts' && conflicting !== undefined) {
      for (const path of conflicting) await editorEdit(ctx, editorOf(args), path, (text, token) => editParagraph(text, 0, token));
      return;
    }
    const path = targetPath(ctx, args.target);
    await editorEdit(ctx, editorOf(args), path, async (text, token) => args.fixture === 'check-fix' ? `${text}\nApproved for review. ${token}\n` : (await fixtureEdit(ctx, args.fixture, 'linear', path, text, token))?.text ?? paragraphEdit(text, args.target, token));
    if (args.fixture === 'adjacent-paragraphs') {
      const base = ctx.observations.get('fixture.base') as string | undefined;
      const gitBody = ctx.observations.get('edited.gitBody') as string | undefined;
      if (base !== undefined && gitBody !== undefined) ctx.observations.set('oracle.gitMerge', gitMergeFile(gitBody, base, ctx.observations.get('edited.linearBody') as string));
    }
  },
  'linear.edit-many': async (ctx, args) => {
    const count = typeof args.documents === 'number' ? args.documents : 10;
    let paths = documentPaths(ctx);
    if (args.teams === 2) {
      // Spread over the two teams' folders.
      const byTeam = new Map<string, string[]>();
      for (const path of paths) byTeam.set(path.split('/')[0] as string, [...(byTeam.get(path.split('/')[0] as string) ?? []), path]);
      const lists = [...byTeam.values()];
      paths = [];
      for (let index = 0; paths.length < count && lists.some((list) => index < list.length); index += 1) for (const list of lists) if (list[index] !== undefined && paths.length < count) paths.push(list[index] as string);
    }
    if (paths.length < count) throw new EnvBlockedError(`the slice has only ${paths.length} documents; ${count} are required`);
    for (const path of paths.slice(0, count)) await editorEdit(ctx, editorOf(args), path, (text, token) => paragraphEdit(text, undefined, token));
  },
  'linear.repeated-edit': async (ctx, args) => {
    const count = typeof args.count === 'number' ? args.count : 5;
    const path = targetPath(ctx);
    const tokens: string[] = [];
    for (let index = 0; index < count; index += 1) tokens.push(await editorEdit(ctx, editorOf(args), path, (text, token) => paragraphEdit(text, undefined, token)));
    const reachedAt = Number(ctx.observations.get('pause.reachedAt') ?? Date.now());
    ctx.observations.set('race', { reachedAt, resumedAt: Date.now(), tokens });
  },
  'linear.rename': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const id = await documentId(ctx, path);
    setTarget(ctx, path, id);
    const title = String(args.title ?? `notes/renamed-${nextToken(ctx)}`);
    await world.editors[editorOf(args)].updateDocument(id, { title });
    ctx.observations.set('linear.renamed', { from: path, title });
  },
  'linear.trash': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const id = await documentId(ctx, path);
    setTarget(ctx, path, id);
    await world.editors[editorOf(args)].trashDocument(id);
    ctx.observations.set('linear.trashed', path);
    const trashed = (ctx.observations.get('linear.trashedDocuments') as Map<string, string> | undefined) ?? new Map<string, string>();
    trashed.set(path, id);
    const prior = (ctx.observations.get('linear.editsBeforeTrash') as Map<string, Set<string>> | undefined) ?? new Map<string, Set<string>>();
    prior.set(path, new Set(ctx.edits.filter((edit) => edit.path === path).map((edit) => edit.token)));
    ctx.observations.set('linear.editsBeforeTrash', prior);
    ctx.observations.set('linear.trashedDocuments', trashed);
  },
  'linear.restore': async (ctx, args) => {
    const world = live(ctx);
    const trashed = ctx.observations.get('fixture.trashedDocument') as { path: string; id: string } | undefined;
    const path = args.fixture === 'trashed-document' && trashed !== undefined ? trashed.path : targetPath(ctx, args.target);
    const trashedDocuments = ctx.observations.get('linear.trashedDocuments') as Map<string, string> | undefined;
    const id = args.fixture === 'trashed-document' && trashed !== undefined ? trashed.id : trashedDocuments?.get(path) ?? await documentId(ctx, path);
    setTarget(ctx, path, id);
    await world.editors[editorOf(args)].restoreDocument(id);
    trashedDocuments?.delete(path);
    (ctx.observations.get('linear.editsBeforeTrash') as Map<string, Set<string>> | undefined)?.delete(path);
  },
  'linear.create-page': async (ctx, args) => {
    const editor = live(ctx).editors[editorOf(args)];
    const path = targetPath(ctx, args.target);
    const parentDocumentId = await documentId(ctx, path);
    const parent = await editor.getDocument(parentDocumentId);
    if (parent === null) throw new EnvBlockedError('the page needs a live parent document');
    setTarget(ctx, path, parentDocumentId);
    // Team-zone documents carry the run prefix so cleanup can archive them.
    const title = `${parent.projectId === null ? ctx.names.teamZonePrefix : ''}Checklist`;
    const token = nextToken(ctx);
    const { documentCreate } = await editor.request<{ documentCreate: { document: { id: string } } }>(
      'CreatePage', 'mutation',
      'mutation CreatePage($input: DocumentCreateInput!) { documentCreate(input: $input) { document { id } } }',
      { input: { id: randomUUID(), parentDocumentId, title, content: noteSentence(token) } },
    );
    ctx.observations.set('linear.created', documentCreate.document.id);
    ctx.observations.set('linear.createdUnder', parentDocumentId);
    ctx.edits.push({ side: 'linear', path: title, token });
    // The parent's file moves into a folder once it has a page: later steps find it by id.
    rememberPage(ctx, String(args.target ?? 'document'), parentDocumentId);
  },
  // A person moves a page under another page (`parent`: a selector, or `none` for the top level of its container).
  'linear.move-page': async (ctx, args) => {
    const editor = live(ctx).editors[editorOf(args)];
    const id = await pageOf(ctx, String(args.target ?? 'document'));
    if (id === null) throw new Error('linear.move-page needs a page to move');
    const parentDocumentId = await pageOf(ctx, String(args.parent));
    if (parentDocumentId === id) throw new Error('linear.move-page cannot move a page under itself');
    if (parentDocumentId === null) {
      // A team-zone page at the top of the zone is below no page of the run, so cleanup would not find it.
      const { document } = await editor.request<{ document: { project: { id: string } | null } }>('PagePlace', 'query',
        'query PagePlace($id: String!) { document(id: $id) { project { id } } }', { id });
      if (document.project === null) throw new Error('linear.move-page moves only a project page to the top level');
    }
    // Where the runs so far left the created page's file: a settle may take several runs, so `runs.<n>` cannot say.
    if (ctx.observations.has('linear.created')) ctx.observations.set(CREATED_FOLDER_BEFORE_MOVE, createdFolderIn(ctx, await takeView(ctx, false)));
    // parentDocumentId alone: a parent in another container takes the page and its subtree there; null keeps the container.
    await editor.request('MovePage', 'mutation', 'mutation MovePage($id: String!, $input: DocumentUpdateInput!) { documentUpdate(id: $id, input: $input) { success } }',
      { id, input: { parentDocumentId } });
    if (!ctx.observations.has('target.id')) ctx.observations.set('target.id', id);
    ctx.observations.set('linear.moved', { id, parentDocumentId });
  },
  // A person writes text into a folder's page (`target`: the folder, as `git.add` paths name it), which has none in git.
  'linear.edit-parent': async (ctx, args) => {
    const editor = live(ctx).editors[editorOf(args)];
    const folder = resolveDestination(ctx, targetPath(ctx, 'project-document'), String(args.target));
    const ids = await readRunIds(ctx);
    // The folder has no text in git yet: the runs before did not write one from its generated heading.
    if (ids?.has(`${folder}/README.md`)) throw new ProductError(`${folder}/README.md exists before its page holds any text`);
    const below = [...(ids ?? new Map())].filter(([path]) => path.startsWith(`${folder}/`) && !path.slice(folder.length + 1).includes('/'));
    if (below.length === 0) throw new ProductError(`no synchronized file directly in ${folder}`);
    const { document: child } = await editor.request<{ document: { parentDocument: { id: string } | null } }>('FolderPage', 'query',
      'query FolderPage($id: String!) { document(id: $id) { parentDocument { id } } }', { id: below[0]![1].id });
    const id = child.parentDocument?.id;
    if (id === undefined) throw new ProductError(`the files in ${folder} have no parent page`);
    const [page] = await editor.getDocuments([id], { withContent: true });
    if (page === undefined) throw new ProductError(`the page of ${folder} is not readable`);
    if (!isGeneratedHeading(page.title, page.content ?? '')) throw new ProductError(`the page of ${folder} holds more than its generated heading before the edit`);
    const token = nextToken(ctx);
    await editor.updateDocument(id, { content: `${(page.content ?? '').trimEnd()}\n\n${noteSentence(token)}\n` });
    ctx.edits.push({ side: 'linear', path: `${folder}/README.md`, token });
    ctx.observations.set('linear.editedFolder', folder);
  },
  'linear.create': async (ctx, args) => {
    const world = live(ctx);
    const project = [...world.projects.values()][0];
    if (project === undefined) throw new EnvBlockedError('the slice maps no project');
    const token = nextToken(ctx);
    const title = typeof args.title === 'string' ? args.title : `guides/page-${token}`;
    const characters = typeof args.characters === 'number' ? args.characters : 0;
    const body = characters > 0 ? `${noteSentence(token)}\n\n${'Plain text line. '.repeat(Math.ceil(characters / 17)).slice(0, characters)}\n` : `${noteSentence(token)}\n`;
    // The API refuses more: a longer document is made in the editor (ui.create-huge-document).
    if (linearLength(body) > LINEAR_FACTS.maxContentLength) throw new Error(`linear.create cannot write ${linearLength(body)} characters: Linear's API refuses content over ${LINEAR_FACTS.maxContentLength}; use ui.create-huge-document`);
    const document = await world.editors[editorOf(args)].createDocument({ projectId: project.id }, { id: randomUUID(), title, content: body });
    const folder = projectFolders(ctx).find((candidate) => candidate.project === project.name)?.folder;
    setTarget(ctx, folder === undefined ? `${title}.md` : `${folder}/${title}.md`, document.id);
    ctx.observations.set('linear.created', document.id);
    ctx.edits.push({ side: 'linear', path: title, token });
  },
  // L5-22: the document a person pasted in the editor (`ui.create-huge-document`), longer than the API accepts.
  'linear.await-huge-document': async (ctx, args) => {
    const creating = ctx.scenario.steps.find((step) => step.kind === 'ui' && step.action === 'create-huge-document');
    if (creating === undefined) throw new Error('linear.await-huge-document needs a ui.create-huge-document step');
    const prepared = hugeDocument(creating.args, ctx.names.runId);
    const world = live(ctx);
    // The project the checklist names: the first, as for linear.create.
    const project = [...world.projects.values()][0];
    if (project === undefined) throw new EnvBlockedError('the slice maps no project');
    const editor = world.editors[editorOf(args)];
    const timeoutSeconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : HUGE_DOCUMENT_SAVE_TIMEOUT_SECONDS;
    const deadline = Date.now() + timeoutSeconds * 1000;
    let id: string | undefined;
    let content: string | undefined;
    let previous: string | undefined;
    // The same text read twice ends the wait: Linear may still be saving the paste. The project is listed until the
    // document shows up, then only the document is read.
    for (;;) {
      if (id === undefined) {
        const named = (await editor.listDocuments({ projectId: project.id })).filter((document) => document.title === prepared.title);
        // A retried paste that left its first attempt: which one is the paste is not the harness's guess.
        if (named.length > 1) throw new EnvBlockedError(`precondition not met: project "${project.name}" has ${named.length} documents titled ${prepared.title}`);
        id = named[0]?.id;
      }
      if (id !== undefined) {
        const [document] = await editor.getDocuments([id], { withContent: true });
        if (document === undefined) throw new EnvBlockedError(`precondition not met: the document titled ${prepared.title} was deleted while the harness read it`);
        previous = content;
        content = document.content ?? '';
        if (content === previous && hugeDocumentShortfall(content, prepared) === undefined) break;
      }
      if (Date.now() >= deadline) break;
      await delay(ctx.checkPollMs ?? HUGE_DOCUMENT_POLL_MS, undefined, { signal: ctx.signal });
    }
    // Without the document over the limit, L5-22's precondition is not met; nothing shorter stands in for it.
    if (id === undefined || content === undefined) throw new EnvBlockedError(`precondition not met: no document titled ${prepared.title} in project "${project.name}" ${timeoutSeconds} seconds after the UI session answered`);
    const record = hugeDocumentRecord(content, prepared);
    ctx.observations.set('hugeDocument.record', record);
    // A text still changing says nothing yet about what Linear keeps, whatever its length.
    if (content !== previous) throw new EnvBlockedError(`precondition not met: Linear's saved document was still changing ${timeoutSeconds} seconds after the UI session answered`);
    const shortfall = hugeDocumentShortfall(content, prepared);
    if (shortfall !== undefined) throw new EnvBlockedError(`precondition not met: ${shortfall}`);
    ctx.log(`linear.await-huge-document: Linear stored ${record.stored} code points (prepared ${record.prepared}; ${record.sameAsPrepared ? 'the text as prepared' : 'not the text as prepared'})`);
    const folder = projectFolders(ctx).find((candidate) => candidate.project === project.name)?.folder;
    setTarget(ctx, folder === undefined ? `${prepared.title}.md` : `${folder}/${prepared.title}.md`, id);
    ctx.observations.set('linear.created', id);
    ctx.edits.push({ side: 'linear', path: prepared.title, token: prepared.token });
  },
  'linear.move-project': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const { id } = await linearContent(ctx, path);
    setTarget(ctx, path, id);
    const own = projectFolders(ctx).filter((candidate) => path.startsWith(`${candidate.folder}/`))[0];
    const other = projectFolders(ctx).find((candidate) => candidate.project !== own?.project);
    const project = [...world.projects.values()].find((candidate) => candidate.name === other?.project);
    if (own === undefined || other === undefined || project === undefined) throw new EnvBlockedError('the slice needs a document in a project and a second project');
    await world.editors[editorOf(args)].updateDocument(id, { projectId: project.id });
    ctx.observations.set(MOVE_SOURCE_FOLDER, own.folder);
    ctx.observations.set('expected.destinationPath', [other.folder, path.slice(own.folder.length + 1)].filter((part) => part !== '').join('/'));
  },
  'linear.metadata': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const id = await documentId(ctx, path);
    setTarget(ctx, path, id);
    const editor = world.editors[editorOf(args)];
    const variants = Array.isArray(args.variants) ? (args.variants as string[]) : ['icon', 'color', 'comment'];
    if (variants.includes('icon')) await editor.updateDocument(id, { icon: 'Fire' });
    if (variants.includes('color')) await editor.updateDocument(id, { color: '#f2c94c' });
    if (variants.includes('comment')) {
      const [document] = await editor.getDocuments([id]);
      if (document?.documentContentId) await editor.commentOnDocument(document.documentContentId, 'Looks good to me.');
    }
  },
  'linear.out-of-scope': async (ctx, args) => {
    const world = live(ctx);
    const editor = world.editors[editorOf(args)];
    const variants = Array.isArray(args.variants) ? (args.variants as string[]) : ['unmapped-project', 'trash'];
    for (const [index, variant] of variants.entries()) {
      const path = targetPath(ctx, undefined, index);
      const id = await documentId(ctx, path);
      setTarget(ctx, path, id);
      if (variant === 'unmapped-project') {
        // A run project that no folder names; cleanup deletes it with the run's projects.
        const unmapped = await createHelperProject(ctx, 'unmapped', 'UNMAPPED');
        await editor.updateDocument(id, { projectId: unmapped.id });
      } else if (variant === 'trash') {
        await editor.trashDocument(id);
      }
    }
  },
  'linear.delete-permanently': async (ctx, args) => {
    const world = live(ctx);
    const trashed = ctx.observations.get('fixture.trashedDocument') as { path: string; id: string } | undefined;
    if (trashed === undefined) throw new Error('linear.delete-permanently needs the trashed-document fixture');
    setTarget(ctx, trashed.path, trashed.id);
    try {
      await world.editors[editorOf(args)].request('DeleteDocumentForGood', 'mutation', 'mutation DeleteDocumentForGood($id: String!) { documentDelete(id: $id, permanentlyDelete: true) { success } }', { id: trashed.id });
      ctx.observations.set('fault.documentGone', 'linear');
    } catch {
      // Linear's API cannot delete a document for good: the engine, which reaches Linear only
      // through the proxy, is told what Linear answers for such a document.
      if (ctx.proxy === null) throw new EnvBlockedError('Linear\'s API cannot delete a document for good and the run has no proxy');
      ctx.proxy.setFaults([{ kind: 'document-gone', id: trashed.id }]);
      ctx.observations.set('fault.documentGone', 'proxy');
    }
  },
  'linear.image-add': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const editor = world.editors[editorOf(args)];
    if (args.fixture === 'bmp') {
      // This attachment is expected to stay in Linear while its document is blocked.
      const bytes = readFileSync(join(REPO_ROOT, 'test/fixtures/assets/pixel.bmp'));
      await editorEdit(ctx, editorOf(args), path, async (text) => {
        const upload = await editor.uploadFile({ filename: 'diagram.bmp', contentType: 'image/bmp', bytes });
        return `${text.replace(/\n*$/, '\n')}\n![diagram](${upload.assetUrl})\n`;
      });
      return;
    }
    await editorEdit(ctx, editorOf(args), path, async (text, token) => {
      const bytes = seededPng(token);
      const upload = await editor.uploadFile({ filename: `diagram-${token}.png`, contentType: 'image/png', bytes: new Uint8Array(bytes) });
      ctx.observations.set('linear.imageUrl', upload.assetUrl);
      ctx.observations.set('linear.image', { path, sha256: sha256(bytes) });
      return `${text.replace(/\n*$/, '\n')}\n${noteSentence(token)}\n\n![diagram](${upload.assetUrl})\n`;
    });
    ctx.observations.set('linear.imageCapturedAtRequest', ctx.proxy?.requests.length ?? 0);
  },
  // An integration writes a relative image path into a synced document through the API (L2-42). The image's
  // place and line in the text Linear stored are the notice line the sync must give; Linear may keep the path
  // or turn it into an upload of its own, and which it did is recorded (the kind only, never the URL).
  'linear.image-path': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    let written = '';
    await editorEdit(ctx, editorOf(args), path, (text, token) => {
      written = token;
      return `${text.replace(/\n*$/, '\n')}\n${noteSentence(token)}\n\n![plan ${token}](${writtenImagePath(token)})\n`;
    });
    const stored = ctx.observations.get('edited.linearStoredBody') as string;
    const place = imagePlace(stored, written);
    // Linear dropping the image is no answer about the sync: the scenario cannot check its gate.
    if (place === null) throw new Error('Linear stored the document without the written image');
    ctx.observations.set('imageGate.blocked', { path, token: written });
    // The report's record until linear.remove-image reads the text the sync blocked; a run that stops before then keeps this one.
    ctx.observations.set('imageGate.record', { storedDestination: destinationKind(place.url, writtenImagePath(written)) });
    ctx.observations.set('expected.blockedImageLines', [placeLabel(place)]);
    const at = stored.indexOf(`![plan ${written}]`);
    if (at === -1) throw new Error('the stored image has no inline spelling for the expected link');
    const document = await linearContent(ctx, path);
    ctx.observations.set('imageRepair.source', {
      path, token: written, body: stored, expected: stored.slice(0, at) + stored.slice(at + 1),
      image: place.image, total: place.total, line: place.line, icon: document.icon, color: document.color,
    } satisfies ImageRepairSource);

  },
  // Inspect the original observation and checked proposal without editing either side.
  'linear.inspect-image-repair': async (ctx) => {
    const source = ctx.observations.get('imageRepair.source') as ImageRepairSource;
    if (source === undefined) throw new Error('image inspection needs linear.image-path first');
    const world = live(ctx);
    const document = await linearContent(ctx, source.path);
    // The image-gate record speaks of the path `linear.image-path` wrote; a typed image has its own record.
    const record = ctx.observations.has('imageGate.blocked') ? await imageGateRecord(world.app, document.content, source.token) : null;
    if (record !== null) ctx.observations.set('imageGate.record', record);
    const git = await ctx.person();
    const config = resolveStateConfig({trackedBranch: ctx.names.trackedBranch, syncBranch: ctx.names.syncBranch, refPrefix: ctx.names.refPrefix});
    const observed = await fetchRef(git, stateRef(config, 'linear'));
    const proposed = await fetchRef(git, `refs/heads/${ctx.names.syncBranch}`);
    if (observed === null || proposed === null) throw new ProductError('the image repair has no observation or proposal');
    const pr = (await world.rest.pullRequests(ctx.names.syncBranch)).find(pr => pr.state === 'open' && pr.head.sha === proposed);
    if (pr === undefined) throw new ProductError('the image repair has no open pull request for its proposal');
    ctx.observations.set('imageRepair.proposal', {
      content: document.content,
      recorded: bodyOf(await git.text(['show', `${observed}:${source.path}`])),
      proposed: bodyOf(await git.text(['show', `${proposed}:${source.path}`])),
      icon: document.icon, color: document.color,
      comments: (await commentsWithState(world.app, document.id)).map(comment => comment.body),
      number: pr.number, description: pr.body ?? '',
    });
  },
  // L6-14: a person typed an external image in the editor (`ui.type-external-image`). Wait, bounded, until Linear's
  // saved document holds it, record what Linear stored for it (the kind only), and record the text before any sync
  // as the repair's independent source, as `linear.image-path` does for an API write.
  'linear.await-typed-image': async (ctx, args) => {
    const typing = ctx.scenario.steps.find((step) => step.kind === 'ui' && step.action === 'type-external-image');
    if (typing === undefined) throw new Error('linear.await-typed-image needs a ui.type-external-image step');
    const typed = typedImage(typing.args, ctx.names.runId);
    // The scenario's default target: the document the checklist names.
    const path = targetPath(ctx);
    const id = await documentId(ctx, path);
    setTarget(ctx, path, id);
    // The images the document had before the typing: its tracked file's, the run being converged.
    const git = await ctx.person();
    await pull(git, ctx);
    const imagesBefore = imagesIn(await readWorking(git, path)).length;
    const timeoutSeconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : IMAGE_SAVE_TIMEOUT_SECONDS;
    const deadline = Date.now() + timeoutSeconds * 1000;
    const editor = live(ctx).editors[editorOf(args)];
    let content: string;
    let previous: string | undefined;
    let found: ReturnType<typeof findTypedImage>;
    // An image read twice in the same text ends the wait: text without one may be the typing saved before the editor
    // made it an image, and a text still changing would make a stale source for the repair's checks.
    for (;;) {
      const [document] = await editor.getDocuments([id], { withContent: true });
      if (document === undefined) throw new ProductError('a recorded document does not exist in Linear');
      content = document.content ?? '';
      found = findTypedImage(content, typed, imagesBefore);
      if ((found?.place !== undefined && content === previous) || Date.now() >= deadline) break;
      previous = content;
      await delay(ctx.checkPollMs ?? IMAGE_SAVE_POLL_MS, undefined, { signal: ctx.signal });
    }
    // Nothing of the typing in the saved text: Linear dropped the image or never saved the typing, which the
    // harness cannot tell apart.
    ctx.observations.set('typedImage.record', { stored: found?.stored ?? 'not-observed' } satisfies TypedImageRecord);
    if (found === null) throw new Error(`linear.await-typed-image: Linear's saved document held neither the typed image, its URL nor a new image ${timeoutSeconds} seconds after the typing was answered`);
    // Only an external image is the case the repair is for: a link, an upload or another destination is Linear's
    // answer about its editor, recorded in the result, not a verdict on the sync.
    if (found.stored !== 'external' || found.place === undefined) throw new Error(`Linear stored the typed image as ${found.stored}, not as the external image typed`);
    const { place } = found;
    if (!place.inline || content[place.offset] !== '!') throw new Error('the stored image has no inline spelling for the expected link');
    if (content !== previous) throw new Error(`linear.await-typed-image: Linear's saved document was still changing ${timeoutSeconds} seconds after the typing was answered`);
    ctx.log(`linear.await-typed-image: Linear saved the typed image as an external image (image ${place.image} of ${place.total}, line ${place.line})`);
    // The link the repair writes: the image without its `!`, with the URL as its text when Linear kept no alt text.
    const emptyAlt = content.startsWith('![]', place.offset);
    const expected = emptyAlt
      ? `${content.slice(0, place.offset)}[${typed.url}]${content.slice(place.offset + 3)}`
      : content.slice(0, place.offset) + content.slice(place.offset + 1);
    const document = await linearContent(ctx, path);
    ctx.observations.set('imageRepair.source', {
      path, token: typed.alt, body: content, expected,
      image: place.image, total: place.total, line: place.line, icon: document.icon, color: document.color,
    } satisfies ImageRepairSource);
  },
  // How the blocked document looks before the editor fixes it (L2-42), then the fix: the image is removed.
  'linear.remove-image': async (ctx, args) => {
    const world = live(ctx);
    const blocked = ctx.observations.get('imageGate.blocked') as { path: string; token: string } | undefined;
    if (blocked === undefined) throw new Error('linear.remove-image needs a linear.image-path step first');
    const { id, icon, color } = await linearContent(ctx, blocked.path);
    ctx.observations.set('blocked.icon', icon);
    ctx.observations.set('blocked.color', color);
    ctx.observations.set('blocked.comments', (await commentsWithState(world.app, id)).map((comment) => comment.body));
    // The text the sync blocked, read as the app the sync runs as: what Linear stored for the image and, for an
    // upload, the status the sync's download gets for that URL.
    const [seen] = await world.app.getDocuments([id], { withContent: true });
    const record = await imageGateRecord(world.app, seen?.content ?? '', blocked.token);
    if (record !== null) ctx.observations.set('imageGate.record', record);
    await editorEdit(ctx, editorOf(args), blocked.path, (text) => {
      const fixed = withoutImage(text, blocked.token);
      // A fix that changes nothing would leave the document blocked for a reason in the harness, not the sync.
      if (fixed === null) throw new Error('linear.remove-image found no image with the written alt text in the blocked document');
      return fixed;
    });
  },
  'linear.rich-edit': async (ctx, args) => {
    const world = live(ctx);
    const path = targetPath(ctx, args.target);
    const constructs = Array.isArray(args.constructs) ? (args.constructs as string[]) : ['table', 'mermaid', 'task-list'];
    await editorEdit(ctx, editorOf(args), path, (text, token) => {
      const blocks = [noteSentence(token)];
      if (constructs.includes('table')) blocks.push(`| Item | Owner |\n| -- | -- |\n| Budget ${token} | Ana |`);
      if (constructs.includes('mermaid')) blocks.push('```mermaid\nflowchart LR\n  Plan --> Review\n```');
      if (constructs.includes('task-list')) blocks.push(`- [ ] Send the notes ${token}\n- [x] Book the room`);
      return `${text.replace(/\n*$/, '\n')}\n${blocks.join('\n\n')}\n`;
    });
    // What Linear made of it: the form git must end up with.
    const [document] = await world.editors['editor-a'].getDocuments([await documentId(ctx, path)], { withContent: true });
    ctx.observations.set('golden.linearForm', document?.content ?? null);
  },
  'linear.resolve': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    await editorEdit(ctx, editorOf(args), path, (text) => {
      const resolved = resolveKeeping(text, 'linear');
      if (resolved === text) throw new ProductError('the document holds no conflict markers to resolve');
      ctx.observations.set('resolved.body', resolved);
      retireDiscarded(ctx, text, resolved);
      return resolved;
    });
  },
  // L6-09: Linear can hold an image pasted in its editor as an unsaved change for minutes, so a settle at once
  // finds nothing to capture. Wait, bounded, until the document's saved content holds more images than its
  // tracked file.
  'linear.await-image': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    const git = await ctx.person();
    await pull(git, ctx);
    const tracked = imageCount(await readWorking(git, path));
    const timeoutSeconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : IMAGE_SAVE_TIMEOUT_SECONDS;
    const deadline = Date.now() + timeoutSeconds * 1000;
    const id = await documentId(ctx, path);
    const editor = live(ctx).editors[editorOf(args)];
    for (;;) {
      const [document] = await editor.getDocuments([id], { withContent: true });
      if (document === undefined) throw new ProductError('a recorded document does not exist in Linear');
      const saved = imageCount(document.content ?? '');
      if (saved > tracked) {
        ctx.log(`linear.await-image: Linear saved the document with ${saved} image(s), its file has ${tracked}`);
        return;
      }
      if (Date.now() >= deadline) throw new Error(`linear.await-image: Linear's saved document held no image beyond the ${tracked} of its file ${timeoutSeconds} seconds after the paste was answered`);
      await delay(ctx.checkPollMs ?? IMAGE_SAVE_POLL_MS, undefined, { signal: ctx.signal });
    }
  },
  'linear.remove-one-marker': async (ctx, args) => {
    await editorEdit(ctx, editorOf(args), targetPath(ctx, args.target), (text) => {
      const removed = removeMarker(text, 'end');
      if (removed === null) throw new ProductError('the document holds no end marker');
      return removed;
    });
  },
  'linear.edit-inside-markers': async (ctx, args) => {
    await editorEdit(ctx, editorOf(args), targetPath(ctx, args.target), (text, token) => editInsideMarkers(text, 'linear', token));
  },
  'linear.conflict-again': async (ctx, args) => {
    // The same line as git.conflict-again: the first line of the git version.
    await editorEdit(ctx, editorOf(args), targetPath(ctx, args.target), (text, token) => editInsideMarkers(text, 'git', token));
  },
  'linear.remove-secret': async (ctx, args) => {
    const world = live(ctx);
    const secret = ctx.observations.get('secret.value') as string | undefined;
    const path = ctx.observations.get('secret.path') as string | undefined;
    if (secret === undefined || path === undefined) throw new Error('linear.remove-secret needs an edit with the fake-secret fixture first');
    // How the blocked document looks before alice fixes it (L2-35).
    const { id, icon, color } = await linearContent(ctx, path);
    ctx.observations.set('blocked.icon', icon);
    ctx.observations.set('blocked.color', color);
    const data = await world.app.request<{ document: { comments: { nodes: Array<{ body: string }> } } | null }>(
      'BlockedComments', 'query', 'query BlockedComments($id: String!) { document(id: $id) { comments(first: 100) { nodes { body } } } }', { id },
    );
    ctx.observations.set('blocked.comments', (data.document?.comments.nodes ?? []).map((comment) => comment.body));
    await editorEdit(ctx, editorOf(args), path, (text) => {
      const fixed = text.replace(` Access key ${secret}.`, '');
      // A fix that changes nothing would leave the document blocked for a reason in the harness, not the sync.
      if (fixed === text) throw new Error('linear.remove-secret found no access key sentence in the blocked document');
      return fixed;
    });
  },
};

function http(ctx: RunContext): NonNullable<RunContext['proxy']> {
  if (ctx.proxy === null) throw new Error('this fault needs the Linear proxy');
  return ctx.proxy;
}

/** Commits a change to a file and registers the commit that puts it back for `fault.clear`. */
async function changeUntilClear(ctx: RunContext, path: string, change: (text: string) => string, message: string): Promise<void> {
  const git = await ctx.person();
  await pull(git, ctx);
  const original = await readWorking(git, path);
  const next = change(original);
  if (next === original) throw new Error(`the fault found nothing to change in ${path}`);
  await commitAsPerson(ctx, new Map([[path, next]]), message, true);
  ctx.engine.restores.push(async () => {
    await commitAsPerson(ctx, new Map([[path, original]]), 'Put the setting back', true);
  });
}

const FAULT: Record<string, Executor> = {
  'fault.pause': async (ctx, args) => {
    if (!isCheckpoint(args.checkpoint)) throw new Error(`unknown checkpoint ${String(args.checkpoint)}`);
    ctx.checkpoints.pause(args.checkpoint);
    ctx.engine.pausedAt = args.checkpoint;
  },
  'fault.resume': async (ctx) => {
    const pending = ctx.engine.pending;
    if (ctx.engine.pausedAt !== undefined) ctx.checkpoints.resume(ctx.engine.pausedAt);
    delete ctx.engine.pausedAt;
    if (pending !== undefined) {
      delete ctx.engine.pending;
      settleResult(ctx, await pending.done);
    }
  },
  'fault.clear': async (ctx) => {
    ctx.proxy?.clearFaults();
    ctx.engine.env = {};
    // An engine already started through the LFS proxy goes on through it; the run closes it at its end.
    ctx.engine.lfsProxy?.clear();
    delete ctx.engine.badCredential;
    delete ctx.engine.trigger;
    for (const restore of ctx.engine.restores.splice(0).reverse()) await restore();
  },
  'fault.http': async (ctx, args) => {
    if (args.target !== undefined && args.target !== 'graphql' && args.target !== 'oauth') throw new Error('unknown HTTP fault target');
    if (args.target === 'oauth' && args.operation !== undefined) throw new Error('OAuth faults cannot select a GraphQL operation');
    http(ctx).setFaults([{
      kind: 'http',
      target: args.target === 'oauth' ? 'oauth' : 'graphql',
      ...(typeof args.operation === 'string' ? { operation: args.operation } : {}),
      status: Number(args.status),
      requestNumber: typeof args.requestNumber === 'number' ? args.requestNumber : 1,
      retryAfterSeconds: typeof args.retryAfterSeconds === 'number' ? args.retryAfterSeconds : null,
      times: typeof args.times === 'number' ? args.times : 1,
    }]);
  },
  'fault.write-error': async (ctx, args) => {
    const variants = Array.isArray(args.variants) ? (args.variants as string[]) : ['server-error'];
    http(ctx).setFaults(variants.map((variant) => writeError(variant)));
  },
  'fault.budget-headers': async (ctx, args) => {
    http(ctx).setFaults([{ kind: 'budget-headers', remaining: typeof args.remaining === 'number' ? args.remaining : 10, includeEndpointLimits: args.includeEndpointLimits === true }]);
  },
  'fault.reject-document': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    // A create names the document by its title; an update of an existing one may carry only its id.
    const id = (await readRunIds(ctx))?.get(path)?.id;
    if (id === undefined && ['converged', 'conflicted'].includes(ctx.scenario.setup.state)) {
      throw new ProductError('the engine recorded no id for the document to reject, though the run started converged');
    }
    const name = path.replace(/\.md$/, '').split('/').pop() as string;
    http(ctx).setFaults([{ kind: 'reject-document', ids: id === undefined ? [] : [id], titles: [name] }]);
  },
  'fault.upload-error': async (ctx) => {
    http(ctx).setFaults([{ kind: 'upload-error', times: 1 }]);
  },
  'fault.budget': async (ctx, args) => {
    ctx.engine.env[STOP_AFTER_ENV] = String(args.stopAfterDocuments ?? 80);
  },
  'fault.credentials': async (ctx, args) => {
    if (args.valid === true) delete ctx.engine.badCredential;
    else ctx.engine.badCredential = args.service === 'github' ? 'github' : 'linear';
  },
  'fault.permissions': async () => {
    throw new EnvBlockedError('needs a second GitHub App without a permission; the harness does not create GitHub Apps');
  },
  'fault.merge-policy': async () => {
    throw new EnvBlockedError('needs the sandbox to refuse merge commits; the harness does not change repository settings');
  },
  'fault.checks': faultChecks,
  'fault.check-age': ageCheck,
  'git.rerun-suspended-check': rerunSuspendedCheck,
  'fault.stale-lease': async (ctx, args) => {
    // Someone else moves a state ref while the run is between its reads and its atomic push.
    const store = typeof args.ref === 'string' ? args.ref : 'ids';
    const ref = `${ctx.names.refPrefix}/${store}`;
    ctx.engine.trigger = {
      checkpoint: 'after-write-before-record',
      action: async () => {
        const git = await ctx.person();
        await git.run(['fetch', '--quiet', '--no-write-fetch-head', 'origin', `+${ref}:${ref}`]);
        const tip = (await git.text(['rev-parse', ref])).trim();
        const tree = (await git.text(['rev-parse', `${tip}^{tree}`])).trim();
        const moved = (await git.text(['commit-tree', tree, '-p', tip, '-m', 'Unrelated update'])).trim();
        await git.run(['push', '--quiet', '--no-verify', 'origin', `${moved}:${ref}`]);
        ctx.observations.set('fault.staleLease', { ref: store, from: tip, to: moved });
      },
    };
  },
  'fault.hooks': async (ctx, args) => {
    if (args.linearFormat !== false) return;
    // The repository's pre-commit configuration without the Linear-format hook.
    await changeUntilClear(ctx, '.pre-commit-config.yaml', (text) => {
      const blocks = text.split(/(?=^ {2}- repo:)/m);
      return blocks.filter((block) => !/^\s*- id: linear-format\s*$/m.test(block)).join('');
    }, 'Drop the format hook');
  },
  'fault.annotation-target': async (ctx, args) => {
    const world = live(ctx);
    const variants = Array.isArray(args.variants) ? (args.variants as string[]) : ['missing-team', 'missing-project'];
    if (variants.includes('renamed-team')) throw new EnvBlockedError('renaming a team changes it for every run in the workspace; the harness does not change shared teams');
    const git = await ctx.person();
    await pull(git, ctx);
    if (variants.includes('missing-team')) {
      const readme = [...world.tree.teamZones.values()].map((folder) => `${folder.split('/').slice(0, -1).join('/')}/README.md`.replace(/^\//, ''))[0];
      const key = 'QZX';
      if (readme === undefined || !existsSync(join(git.dir, readme))) throw new EnvBlockedError('the slice has no team-zone annotation');
      if (world.teams.has(key)) throw new Error('the made-up team key exists');
      await changeUntilClear(ctx, readme, (text) => text.replace(/^linear-team:\s*\S+/m, `linear-team: ${key}`), 'Point the folder at another team');
    }
    if (variants.includes('missing-project')) {
      const folder = projectFolders(ctx)[0];
      if (folder === undefined) throw new EnvBlockedError('the slice has no project folder');
      await changeUntilClear(ctx, `${folder.folder}/README.md`, (text) => text.split(folder.project).join(`Retired plans ${ctx.names.runId}`), 'Point the folder at another project');
    }
    if (variants.includes('renamed-project')) {
      const folder = projectFolders(ctx).at(-1);
      const project = [...world.projects.values()].find((candidate) => candidate.name === folder?.project);
      if (project === undefined) throw new EnvBlockedError('the slice has no project to rename');
      const rename = (name: string) => world.world.client.request('RenameProject', 'mutation', 'mutation RenameProject($id: String!, $name: String!) { projectUpdate(id: $id, input: { name: $name }) { success } }', { id: project.id, name });
      await rename(`${project.name} old`);
      ctx.engine.restores.push(async () => {
        await rename(project.name);
      });
    }
  },
  'fault.missing-lfs-object': async (ctx) => {
    // The image changes to an LFS object the engine cannot download. GitHub refuses a push whose pointer names an
    // object it never received, so the object is uploaded with the push and the engine's clone reaches the LFS
    // server through a local proxy that answers 404 for that one object.
    const world = live(ctx);
    const image = ctx.observations.get('git.imagePath') as string | undefined;
    if (image === undefined) throw new Error('fault.missing-lfs-object needs git.image-add first');
    const bytes = seededPng(`missing ${nextToken(ctx)}`);
    const oid = sha256(bytes);
    const commit = await commitAsPerson(ctx, new Map([[image, bytes]]), 'Update the diagram', true);
    const pointer = await (await ctx.person()).run(['cat-file', 'blob', `${commit}:${image}`]);
    if (!pointer.stdout.toString('latin1').includes(`oid sha256:${oid}\n`)) throw new Error(`${image} is not stored in LFS`);
    const engine = new Git(await ctx.engineClone());
    const upstream = await lfsEndpoint(engine);
    if (upstream === null) throw new EnvBlockedError('the sandbox has no LFS server to pass on to');
    // The engine's own GitHub credential at the time of each request, as the engine would send it.
    const authorization = () => `basic ${Buffer.from(`x-access-token:${ctx.engine.badCredential === 'github' ? 'not-a-valid-token' : world.githubToken}`).toString('base64')}`;
    await ctx.engine.lfsProxy?.close();
    ctx.engine.lfsProxy = await startLfsFaultProxy(upstream, authorization, new Set([oid]));
    ctx.engine.env = { ...ctx.engine.env, ...lfsUrlEnv(ctx.engine.lfsProxy.url, ctx.engine.env) };
    ctx.observations.set('fault.missingLfsOid', oid);
  },
  'fault.golden-drift': async (ctx, args) => {
    // A recorded Linear form edited by hand, in a copy of the bank, so the next probe must report drift.
    const copy = join(ctx.runDir, 'bank');
    cpSync(BANK_DIR, copy, { recursive: true });
    const construct = String(args.construct ?? 'table');
    // The probe reports drift by construct, so the edited fixture's construct must be exactly the one asked for.
    // Only fixtures the probe writes have a recorded Linear form.
    const fixture = probedFixtures(loadBank(copy)).find((candidate) => candidate.construct === construct && existsSync(join(copy, goldenMarkdownPath(candidate.file))));
    // A construct no probed fixture has is a mistake in the scenario, not in the environment.
    if (fixture === undefined) throw new Error(`no recorded Linear form for a ${construct} fixture`);
    const golden = join(copy, goldenMarkdownPath(fixture.file));
    writeFileSync(golden, `${readFileSync(golden, 'utf8')}\nEdited by hand.\n`);
    ctx.observations.set('probe.bankDir', copy);
  },
};

const OTHER: Record<string, Executor> = {
  'kill.engine': async (ctx, args) => {
    const pending = ctx.engine.pending;
    if (pending === undefined || !isCheckpoint(args.checkpoint)) throw new Error('kill needs a paused asynchronous run');
    // The documents Linear confirmed creating for the paused engine, by their exact ids from the run's ownership
    // record (the proxy writes each answer there before the engine sees it), read before the kill.
    const before = ctx.observations.get('pause.ownedBefore') as Set<string> | undefined;
    if (before === undefined) throw new Error('kill needs the documents the run owned before the engine started');
    ctx.observations.set('kill.created', [...ownedDocuments(ctx.owned)].filter(([id, confirmed]) => confirmed && !before.has(id)).map(([id]) => id));
    pending.kill();
    delete ctx.engine.pending;
    ctx.checkpoints.resume(args.checkpoint as Checkpoint);
    delete ctx.engine.pausedAt;
    const result = await pending.done;
    ctx.engine.results.push(result);
    ctx.observations.set(`runs.${ctx.engine.results.length - 1 - ctx.engine.setupRuns}.killed`, true);
    await recordRunView(ctx, ctx.engine.results.length - 1 - ctx.engine.setupRuns);
  },
  'merge.format-problems': async (ctx) => {
    // A person reviews the format problems pull request and merges it; what it held is kept for the assertions.
    const world = live(ctx);
    const branch = formatProblemsBranch({ syncBranch: ctx.names.syncBranch } as StateConfig);
    const open = await world.rest.pullRequests(branch, 'open');
    const [pr] = open.filter((candidate) => candidate.head.ref === branch);
    if (pr === undefined) throw new ProductError('no format problems pull request is open to merge');
    const added = ctx.observations.get('git.added') as string | undefined;
    const target = ctx.observations.get('target.path') as string | undefined;
    const rewritten = added === undefined ? undefined : await world.rest.fileText(added, pr.head.sha);
    ctx.observations.set('formatProblems.beforeMerge', {
      open: open.filter((candidate) => candidate.head.ref === branch).length,
      rewroteAdded: rewritten !== undefined && /^ {2}\+\u00a0$/m.test(rewritten),
      // The path is escaped for a table; the footnote row is this scenario's only one.
      listsFootnote: target !== undefined && /\| footnote \| yes \|/.test(pr.body ?? ''),
    });
    const merged = await world.rest.mergePullRequest(pr.number);
    ctx.observations.set('merge.commit', merged.sha);
  },
  'merge.pull-request': async (ctx) => {
    // A person merges the sync pull request (Linear → git initial sync).
    const world = live(ctx);
    const [pr] = await world.rest.pullRequests(ctx.names.syncBranch, 'open');
    if (pr === undefined) throw new ProductError('no sync pull request is open to merge');
    const merged = await world.rest.mergePullRequest(pr.number);
    ctx.observations.set('merge.commit', merged.sha);
    await retireMergedRemovals(ctx, merged.sha);
  },
};

const UI_ACTIONS = [
  'ui.assert-dom', 'ui.create-huge-document', 'ui.follow-document-links', 'ui.inspect-blocked', 'ui.inspect-cleared', 'ui.inspect-conflict', 'ui.inspect-released', 'ui.inspect-rendering',
  'ui.inspect-suspended', 'ui.inspect-typed-link', 'ui.paste-image', 'ui.rename-trash-restore', 'ui.resolve-markers', 'ui.type-during-write',
  'ui.type-external-image', 'ui.type-two-editors', 'ui.verify-editor',
];

/** Every step action the schema knows, with its executor. UI steps are run by the UI session, not here. */
export const STEP_ACTIONS: Record<string, Executor> = {
  ...RUN,
  ...GIT,
  ...LINEAR,
  ...FAULT,
  ...OTHER,
  ...Object.fromEntries(UI_ACTIONS.map((action) => [action, async () => {
    throw new EnvBlockedError('UI steps run in the UI session from its checklist');
  }])),
};

/**
 * Marks the git edits whose files a person's merge of the initial pull
 * request removed: the initial sync from Linear removes files Linear does
 * not hold, and the person who merged it accepted that. I2 then no longer
 * expects them; every other edit stays checked.
 */
export async function retireMergedRemovals(ctx: RunContext, mergeCommit: string): Promise<void> {
  const git = await ctx.person();
  await git.run(['fetch', '--quiet', '--no-write-fetch-head', 'origin', mergeCommit]);
  for (const edit of ctx.edits) {
    if (edit.side !== 'git' || edit.removal === true) continue;
    const kept = await git.run(['cat-file', '-e', `${mergeCommit}:${edit.path}`], { okCodes: [0, 1, 128] });
    if (kept.code !== 0) edit.retired = true;
  }
}

/**
 * Marks the edits of a document that the version kept no longer holds, when
 * a person resolved its conflict in the UI: the harness did not see the
 * conflicted text, but the conflict's edits are the document's own, and the
 * ones missing from the kept version were discarded on purpose. I2 then no
 * longer expects them.
 */
export function retireMissingFrom(ctx: Pick<RunContext, 'edits'>, path: string, kept: string): void {
  for (const edit of ctx.edits) {
    if (edit.path === path && !edit.removal && !kept.includes(edit.token)) edit.retired = true;
  }
}

/** What the harness does once the UI session answered a UI step with pass. */
const UI_AFTERMATH: Record<string, Executor> = {
  // The session kept one version of the conflict: the other version's edits are gone on purpose. The resolved
  // document (the setup's conflicted one by default) becomes the scenario's target unless a step recorded one
  // before, so its subjects (`tracked.body`) read that one file.
  'ui.resolve-markers': async (ctx, args) => {
    const path = targetPath(ctx, args.target);
    setTarget(ctx, path);
    retireMissingFrom(ctx, path, (await linearContent(ctx, path)).content);
  },
  // No check reads whether the anchored link scrolled: keep the session's answer in the report (null when not given).
  'ui.follow-document-links': async (ctx) => {
    const metrics = (ctx.observations.get('metrics') as Record<string, unknown> | undefined) ?? {};
    metrics.anchorScrolls = ctx.observations.get('ui.anchorScrolls') ?? null;
    ctx.observations.set('metrics', metrics);
  },
};

export async function afterUiStep(ctx: RunContext, step: Step): Promise<void> {
  await UI_AFTERMATH[`${step.kind}.${step.action}`]?.(ctx, step.args);
  reportTypingMetrics(ctx);
}

/**
 * The typing outcome a session measured where the sync writes (L6-07), with the run's typing window, goes into the
 * report once the session recorded it, whichever item it answered with the values.
 */
function reportTypingMetrics(ctx: RunContext): void {
  const measured = Object.entries(TYPING_METRICS).filter(([, subject]) => ctx.observations.has(subject));
  if (measured.length === 0) return;
  const metrics = (ctx.observations.get('metrics') as Record<string, unknown> | undefined) ?? {};
  for (const [name, subject] of measured) metrics[name] = ctx.observations.get(subject);
  const window = ctx.observations.get('settle.typingWindow');
  if (window !== undefined) metrics.typingWindow = window;
  ctx.observations.set('metrics', metrics);
}

export async function runStep(ctx: RunContext, step: Step): Promise<void> {
  const executor = STEP_ACTIONS[`${step.kind}.${step.action}`];
  if (executor === undefined) throw new HarnessGapError(`${step.kind}.${step.action}`);
  // A person's push to the tracked branch starts the marker check there. Once
  // a check fault is in play, the next sync would see that check still
  // running on the tracked tip and wait one run before it suspends; wait for
  // the check here so the scenario's run numbers hold.
  const settle = step.kind === 'git' && ctx.live !== null && ctx.observations.has('fault.checks');
  const before = settle ? await trackedTipOnServer(ctx) : null;
  await executor(ctx, step.args);
  if (before !== null) await waitForTrackedTipCheck(ctx, before);
}

/** Waits for the marker check on the tracked tip when the step moved it. */
async function waitForTrackedTipCheck(ctx: RunContext, before: string): Promise<void> {
  const tip = await trackedTipOnServer(ctx);
  if (tip === before) return;
  const git = await ctx.person();
  const workflow = await git.run(['cat-file', '-e', `${tip}:${CHECK_WORKFLOW_PATH}`], { okCodes: [0, 128] });
  if (workflow.code !== 0) return;
  // A pending marker's job sleeps past every wait: the scenario cannot settle here.
  if ((await readCheckState(git.dir, tip)).mode === 'pending') throw new HarnessGapError(`a git step moved the tracked branch while its ${CHECK_NAME} marker is pending`);
  ctx.log(`waiting up to ${CHECK_WAIT_MS / 60_000} minutes for ${CHECK_NAME} to complete on the tracked branch's new tip`);
  await waitForCheckCompleted(live(ctx).rest, tip, { signal: ctx.signal, pollMs: ctx.checkPollMs, timeoutMs: CHECK_WAIT_MS });
}

export { snapshotRefs };
