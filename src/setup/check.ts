// The setup check, run before any write in both workflows: both
// tokens work and have their rights, merge commits are allowed, the
// Linear-format hook is configured, every annotation is usable and its team
// and project exist. Missing security hooks, and sync branches anyone who
// can push may create or delete, are warnings. Nothing here writes, and the
// report holds names and states only.

import { type LinearClient } from '../linear/index.ts';
import { type RepositoryMapping } from '../mapping/index.ts';
import { type GitHubCheck } from './github.ts';
import { type HookConfig, checkLinearFormatHook, checkSecurityHooks, securityHooks } from './hooks.ts';
import { type ResolvedTargets, checkLinearScopes, linearCredentialFailure, resolveTargets } from './linear.ts';
import { type CheckResult, type SetupReport, buildReport, failed, notChecked, passed, warning } from './report.ts';
import { message } from '../messages.ts';

export interface SetupInput {
  /** The tracked branch's mapping. */
  mapping: RepositoryMapping;
  /** The tracked branch's pre-commit configuration. */
  hooks: HookConfig;
  /** The run's Linear client and its token's scopes, or why no token could be had. */
  linear: { client: LinearClient; scope?: readonly string[] | undefined } | { error: string };
  github: GitHubCheck;
  createProjects?: boolean | undefined;
}

export interface SetupResult {
  report: SetupReport;
  /** The annotated teams and projects as Linear ids; present when they all resolved. */
  targets?: ResolvedTargets;
}

export async function runSetupCheck(input: SetupInput): Promise<SetupResult> {
  const annotations = checkAnnotations(input.mapping);
  let credentials: CheckResult;
  let targets: { result: CheckResult; targets?: ResolvedTargets } = { result: notChecked('annotation-targets', 'needs working Linear credentials') };

  if ('error' in input.linear) {
    credentials = linearCredentialFailure(input.linear.error);
  } else {
    credentials = checkLinearScopes(input.linear.scope);
    if (credentials.state === 'passed' && annotations.state === 'passed') {
      const client = input.linear.client;
      const zones = input.mapping.zones.values();
      const createProjects = input.createProjects;
      let resolved = await resolveTargets(client, zones, { createProjects, validateDocumentSchema: true });
      // A project may have appeared between stage and apply. Recheck before planning any creation.
      if (client.transport.reads?.mode === 'replay' && resolved.targets?.pendingProjects?.size) {
        resolved = await resolveTargets(client, input.mapping.zones.values(), { createProjects, live: true, validateDocumentSchema: true });
      }
      if (resolved.credentials !== undefined) credentials = resolved.credentials;
      targets = resolved;
    } else if (annotations.state !== 'passed') {
      targets = { result: notChecked('annotation-targets', 'needs usable annotations') };
    }
  }

  const checks: CheckResult[] = [
    credentials,
    input.github.access,
    input.github.app,
    input.github.mergeCommits,
    input.github.syncBranchRules,
    checkLinearFormatHook(input.hooks),
    annotations,
    targets.result,
    checkLeftOut(input.mapping),
    checkSecurityHooks(input.hooks),
  ];
  const report = buildReport(checks, securityHooks(input.hooks));
  return report.ok && targets.targets !== undefined ? { report, targets: targets.targets } : { report };
}

/** Paths named in the summary; the rest are counted. */
export const LEFT_OUT_NAMED = 20;

/**
 * Files the mapping leaves out (title collisions) do not stop the run, but
 * the report names them and the rule, so a passing check never hides them.
 */
function checkLeftOut(mapping: RepositoryMapping): CheckResult {
  const files = [...mapping.leftOut].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) return passed('left-out-files', 'no files left out');
  const named = files.slice(0, LEFT_OUT_NAMED).map((file) => `${file.path} (${file.rule})`);
  const more = files.length > LEFT_OUT_NAMED ? message('setup.left-out-more', { count: files.length - LEFT_OUT_NAMED }) : '';
  return warning('left-out-files', message('setup.left-out', { count: files.length, files: named.join(', '), more }));
}

function checkAnnotations(mapping: RepositoryMapping): CheckResult {
  if (mapping.problems.length > 0) {
    return failed('annotations', 'invalid-annotation', mapping.problems.map((problem) => problem.message).join('; '));
  }
  if (mapping.annotations.length === 0) {
    return failed('annotations', 'no-annotations', message('setup.no-annotations'));
  }
  return passed('annotations', `${mapping.annotations.length} annotated folders, ${mapping.documents.length} files to sync`);
}
