// What a scenario run holds while its steps execute.

import type { LinearClient } from '../../../src/linear/index.ts';
import type { Git } from '../../../src/state/index.ts';
import type { Checkpoint } from '../../../src/test-hooks.ts';
import type { CheckpointControl } from './checkpoints.ts';
import type { Manifest, RunTree } from './corpus.ts';
import type { EngineResult, RunningEngine } from './engine.ts';
import type { FaultProxy } from './fault-proxy.ts';
import type { SandboxRest } from './github.ts';
import type { RunNames } from './isolation.ts';
import type { LinearWorld, Project, Team } from './linear-world.ts';
import type { OwnershipLedger } from './ownership.ts';
import type { Sandbox } from './sandbox.ts';
import type { LfsFaultProxy } from './lfs-fault-proxy.ts';
import type { Scenario } from './spec.ts';

export type Editor = 'editor-a' | 'editor-b';

/** An edit a step made, for I2: its token must end up on both sides. */
export interface EditRecord {
  side: 'git' | 'linear';
  path: string;
  token: string;
  /** The edit was a removal: the token must be gone on both sides. */
  removal?: boolean;
  /** A conflict resolution discarded this edit on purpose (it kept the other version): I2 does not expect it. */
  retired?: boolean;
}

export interface LiveWorld {
  sandbox: Sandbox;
  rest: SandboxRest;
  githubToken: string;
  /** Known credential values, retained only in memory for output scanning. */
  outputSecrets?: Set<string>;
  /**
   * Every Linear token the harness's own app clients minted in this process, kept in memory only. Linear hands
   * concurrent mints of one app the same token, so these include any earlier token of the app that is still active.
   */
  appTokens?: () => readonly string[];
  getGithubToken?: () => Promise<string>;
  githubTokenSource: 'app' | 'host';
  /** The bot login of the App the harness and the workflows authenticate as (`<slug>[bot]`); App tokens only. */
  githubAppLogin?: string;
  /** The client id of that App, which the workflows' App token steps must name; App tokens only. */
  githubAppClientId?: string;
  /** owner/name of the sandbox. */
  repository: string;
  manifest: Manifest;
  tree: RunTree;
  /** Placeholder → the run's project in Linear. */
  projects: Map<string, Project>;
  /** Team key → team. */
  teams: Map<string, Team>;
  /** The harness's reads, as the OAuth app (its requests count against the app's budget). */
  app: LinearClient;
  editors: Record<Editor, LinearClient>;
  /** Project creation and cleanup, as editor-a. */
  world: LinearWorld;
  /** The OAuth app the engine uses in this run. */
  engineApp: { clientId: string; clientSecret: string };
  /** Team-zone documents seeded by the harness, for cleanup. */
  seededDocuments: string[];
  /** The URL prefix of the test workspace's documents (`https://linear.app/<url key>/document`). */
  documentUrlBase: string;
  /** Downloads an upload URL as editor-a (uploads need an authenticated request). */
  download(url: string): Promise<Buffer>;
}

export interface RunContext {
  scenario: Scenario;
  names: RunNames;
  runDir: string;
  live: LiveWorld | null;
  /** The sandbox, known before the live world is complete, so cleanup can remove an early branch. */
  sandbox?: Sandbox;
  /** Set before the first remote write, including a push whose answer may be lost. Absent means unknown. */
  remoteWritesStarted?: boolean;
  proxy: FaultProxy | null;
  /** What the run created in Linear, on disk as it is created, for cleanup and for a recovery after a failed one. */
  owned: OwnershipLedger;
  checkpoints: CheckpointControl;
  engine: {
    results: EngineResult[];
    /** The result slot for setup's initial sync while its step is running. */
    setupInitialSyncIndex?: number;
    /** How many of `results` the setup made; `runs.N` in assertions counts from the scenario's first own run. */
    setupRuns: number;
    pending?: RunningEngine;
    pausedAt?: Checkpoint;
    /** Extra environment for the engine set by faults (test hooks only). */
    env: Record<string, string>;
    /** The released engine a `title-paths` setup runs until `run.upgrade` (`nesting.ts`). */
    release?: string;
    /** The LFS proxy a fault put between the engine's clone and the LFS server; closed with the run. */
    lfsProxy?: LfsFaultProxy;
    /** Credentials override set by a credentials fault. */
    badCredential?: 'linear' | 'github';
    /** Something the harness does while the next run waits at a checkpoint (a fault in the middle of a run). */
    trigger?: { checkpoint: Checkpoint; action: () => Promise<void> };
    /** Undo steps of faults that changed the repository or Linear; `fault.clear` runs them. */
    restores: Array<() => Promise<void>>;
  };
  edits: EditRecord[];
  /** Commits the scenario's own git steps pushed to the tracked branch (I3). */
  ownCommits: string[];
  /** Values the steps observed, for assertions by subject. */
  observations: Map<string, unknown>;
  /** UI steps the scenario holds, for the checklist. */
  uiSteps: number;
  /** Counter for edit tokens. */
  sequence: number;
  log(line: string): void;
  /** Names the setup phase now running, for the log and for a setup that does not finish. Throws once setup was told to stop. */
  phase(name: string): void;
  /** Aborted when setup missed its deadline. */
  signal: AbortSignal;
  /** Poll interval of the waits for marker checks; offline tests shorten it. */
  checkPollMs?: number;
  /** A clone of the tracked branch where people commit; made on first use. */
  person(): Promise<Git>;
  /** Installs the repository's pre-commit hooks in the person's clone, once; commits that do not bypass the hooks call it first. */
  personHooks(): Promise<void>;
  /** The working clone the engine runs in; made on first use. */
  engineClone(): Promise<string>;
  /**
   * A file of the corpus on the sandbox's main branch (path relative to
   * `corpus/`), null when the corpus has no such file. Offline scenarios read
   * it too (the released hook's pin); without a sandbox it blocks the run.
   */
  corpusFile(path: string): Promise<string | null>;
}

export function nextToken(ctx: RunContext): string {
  ctx.sequence += 1;
  return `${ctx.names.runId}-${String(ctx.sequence).padStart(3, '0')}`;
}

/**
 * Every credential of the run, minted GitHub tokens included (they are among the output secrets): what run
 * evidence masks. A Git `Authorization` header carries a GitHub token as Base64 of `x-access-token:<token>`,
 * so that form is masked too; for an output secret that is not a GitHub token it is only an unused pattern.
 */
export function runSecrets(live: LiveWorld): string[] {
  return [live.engineApp.clientSecret, ...secretForms([live.githubToken, ...(live.outputSecrets ?? []), ...(live.appTokens?.() ?? [])])].filter((secret) => secret !== '');
}

/** `secrets` and the forms output may quote them in: a Git credential's Base64 and a private key's escaped breaks and lines. */
export function secretForms(secrets: readonly string[]): string[] {
  const tokens = secrets.filter((secret) => secret !== '');
  const keys = tokens.map((secret) => secret.trim()).filter((secret) => /^-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\r?\n/.test(secret));
  const keyForms = keys.flatMap((key) => {
    const lines = key.split(/\r?\n/);
    // Error messages may escape the line breaks or quote only a line of key material.
    const blocks = ['\n', '\r\n', '\\n', '\\r\\n'].flatMap((separator) => {
      const block = lines.join(separator);
      return [block, block + separator];
    });
    // A very short final Base64 line can occur in unrelated diagnostic text.
    return [...blocks, ...lines.slice(1, -1).filter((line) => line.length >= 16)];
  });
  return [...tokens, ...tokens.map((token) => Buffer.from(`x-access-token:${token}`).toString('base64')), ...keyForms];
}

/** The run's credentials and the Linear bearer tokens its proxy saw the engine use: what a run's kept output masks. */
export function evidenceSecrets(ctx: Pick<RunContext, 'live' | 'proxy'>): string[] {
  return [...(ctx.live === null ? [] : runSecrets(ctx.live)), ...(ctx.proxy?.tokens() ?? [])];
}
