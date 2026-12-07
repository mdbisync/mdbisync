import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { LinearClient } from '../../../src/linear/index.ts';
import type { EngineResult } from './engine.ts';
import { fakeFetch, fakeWorld, GITHUB_API, LINEAR_API, type FakeWorld } from '../../../src/setup/test-helpers.ts';
import { Git } from '../../../src/state/index.ts';
import { pathWithoutGitLfs } from '../../../src/state/test-helpers.ts';
import { countAppRequest, withAppRequests } from './app-reads.ts';
import { budgetHolds, reportedConflictNotices, reportedHoldChanges, reportedHoldRereads, compare, firstDifference, formattingLinearDrops, gitLinks, pathFitsTitle, sameAsFile, scanCanaries, bodyOf, titleOf } from './checks.ts';
import type { TestConfig } from './config.ts';
import { loadTestConfig, parseEnvFile, parseRepoUrl } from './config.ts';
import { Governor } from './governor.ts';
import { appInstallationToken, appJwt, SandboxRest } from './github.ts';
import { registerRun } from './locks.ts';
import { evidenceSummary, mergeLatest, readLatest, renderRunMarkdown, renderStatusPage, updateStatusPage, type HarnessReport } from './report.ts';
import { blockedBySetupStop, EnvBlockedError, HarnessGapError, NotImplementedError, ProductError, classify, gateExitCode, loadExpectedRed, runGate, type ScenarioResult } from './results.ts';
import { removeRunRefsAndPullRequests, runScenario, runScenarios } from './runner.ts';
import { Sandbox } from './sandbox.ts';
import { SharedAdmission, type StateStore } from './shared-state.ts';
import { loadScenarios } from './spec.ts';
import { ACTION_SHA_ENV, HARNESS_GAPS } from './steps.ts';
import { shouldSweep, sweep, SWEEP_AGE_MS } from './sweeper.ts';
import { generateKeyPairSync, createVerify } from 'node:crypto';

const roots: string[] = [];
const fresh = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scenarios = loadScenarios();
const byId = (id: string) => scenarios.find((scenario) => scenario.id === id) ?? assert.fail(id);

describe('results', () => {
  it('classifies by the expected-red list and the kind of failure', () => {
    assert.deepEqual(classify(new NotImplementedError('sync'), true).result, 'expected-red');
    assert.deepEqual(classify(new ProductError('I1 failed'), true).result, 'expected-red');
    assert.deepEqual(classify(new NotImplementedError('sync'), false).result, 'fail');
    assert.deepEqual(classify(new ProductError('I1 failed'), false).result, 'fail');
    assert.deepEqual(classify(new EnvBlockedError('budget'), true), { result: 'env-blocked', reason: 'budget' });
    assert.equal(classify(new HarnessGapError('git.ci-fix'), true).result, 'fail');
    assert.equal(classify(new Error('boom'), true).result, 'fail');
    assert.deepEqual(classify(undefined, false), { result: 'pass' });
    assert.equal(classify(undefined, true).unexpectedPass, true);
  });

  it('gates a run on failures, failed cleanups and passes of scenarios on the expected-red list', () => {
    const result = (id: string, outcome: ScenarioResult['result'], extra: Partial<ScenarioResult> = {}): ScenarioResult => ({
      id, level: id.split('-')[0] as string, slice: 'mini', mode: 'local', runId: '4f1a9c', result: outcome, startedAt: '2026-11-08T23:00:00.000Z',
      durationMs: 1000, engineRequests: 0, harnessRequests: 0, harnessAppRequests: 0, budgetWaitMs: 0, checks: [], cleanup: { ok: true }, ...extra,
    });
    assert.deepEqual(runGate([result('L1-04', 'expected-red'), result('L1-05', 'pass'), result('L6-01', 'env-blocked'), result('L2-02', 'skipped')]), { ok: true, messages: [] });
    assert.deepEqual(runGate([
      result('L1-04', 'fail'),
      result('L1-05', 'pass', { cleanup: { ok: false, detail: 'left a branch' } }),
      result('L3-07', 'pass', { unexpectedPass: true }),
      result('L4-14', 'pass', { unexpectedPass: true }),
    ]), {
      ok: false,
      messages: [
        'failed: L1-04',
        'cleanup failed: L1-05',
        'unexpected pass: L3-07, L4-14 passed while on the expected-red list; remove them from test/e2e/expected-red.json',
      ],
    });
  });

  describe('an engine stopped at its setup check on its credentials', () => {
    const stopped = (code: string, item: string, detail: string, command: EngineResult['command'] = 'initial-sync'): EngineResult => ({
      command, exitCode: 3, signal: null, notImplemented: false, timedOut: false, durationMs: 10, stdout: '', stderr: '', summary: '',
      report: { operation: command, ok: false, code, complete: false, setupChecks: [{ name: 'linear-credentials', state: 'passed' }, { name: item, state: 'failed', detail }] },
    });
    const permission = stopped('missing-permission', 'github-access', 'the GitHub token lacks checks:read, statuses:read');
    const complete: EngineResult = { ...permission, command: 'sync', exitCode: 0, report: { operation: 'sync', ok: true, code: null, complete: true, setupChecks: [] } };
    const killed: EngineResult = { ...permission, command: 'sync', exitCode: null, signal: 'SIGKILL', report: null };
    const checksFailed = new ProductError('checks failed: I1 (no sync); I6 (no sync); I7 (no sync)');
    const reason = (results: EngineResult[], setupRuns = 0) => (blockedBySetupStop(checksFailed, results, setupRuns) as Error).message;

    it('reports the scenario env-blocked, with the setup item and its detail, instead of its failed checks', () => {
      const outcome = classify(blockedBySetupStop(checksFailed, [permission], 0), false);
      assert.deepEqual(outcome, {
        result: 'env-blocked',
        reason: "the engine's run 0 (initial-sync) stopped at the setup check github-access (missing-permission): the GitHub token lacks checks:read, statuses:read; the test environment's credentials do not let the scenario run",
      });
      // On the expected-red list too: the scenario did not run, so it is not red.
      assert.equal(classify(blockedBySetupStop(checksFailed, [permission], 0), true).result, 'env-blocked');
    });

    it('names the run: a setup run, a scenario run after setup, and the last one that wrote a report', () => {
      assert.match(reason([permission], 1), /^the engine's setup run 0 \(initial-sync\) stopped at the setup check github-access/);
      assert.match(reason([complete, permission, killed], 1), /^the engine's run 0 \(initial-sync\) stopped/);
      const linear = stopped('linear-credential-failed', 'linear-credentials', 'Linear refused the client credentials', 'sync');
      assert.match(reason([linear]), /at the setup check linear-credentials \(linear-credential-failed\)/);
      const noItem: EngineResult = { ...permission, report: { operation: 'sync', ok: false, code: 'github-app-not-found', setupChecks: [] } };
      assert.match(reason([noItem]), /stopped with github-app-not-found;/);
    });

    it('keeps the failure when the scenario made that credential invalid itself', () => {
      const armed = { ...stopped('linear-credential-failed', 'linear-credentials', 'Linear refused the client credentials', 'sync'), credentialFault: 'linear' as const };
      assert.equal(blockedBySetupStop(checksFailed, [armed], 0), checksFailed);
      // A Linear fault does not explain a stop on the GitHub token.
      assert.match(reason([{ ...permission, credentialFault: 'linear' }]), /github-access \(missing-permission\)/);
    });

    it('keeps the failure when a later run got past the stop', () => {
      assert.equal(blockedBySetupStop(checksFailed, [permission, complete], 0), checksFailed);
    });

    it('leaves other stops, passing scenarios, harness errors and env-blocked runs as they are', () => {
      const annotation = stopped('annotation-target-not-found', 'annotation-targets', 'not found in Linear');
      assert.equal(blockedBySetupStop(checksFailed, [annotation], 0), checksFailed);
      assert.equal(blockedBySetupStop(undefined, [permission], 0), undefined);
      for (const error of [new EnvBlockedError('budget'), new HarnessGapError('git.ci-fix'), new TypeError('boom'), new NotImplementedError('sync')]) {
        assert.equal(blockedBySetupStop(error, [permission], 0), error);
      }
    });
  });

  it('lists only known scenarios as expected-red, and none of the offline format scenarios that pass', () => {
    const list = loadExpectedRed();
    const known = new Set(scenarios.map((scenario) => scenario.id));
    for (const id of list) assert.ok(known.has(id), id);
    for (const id of ['L0-01', 'L0-02', 'L0-03', 'L0-04', 'L0-07', 'L0-08']) assert.ok(!list.has(id), id);
  });

  it('has an executor for every step action', () => {
    assert.equal(HARNESS_GAPS.size, 0);
  });
});

describe('I1 differences', () => {
  it('names where a file and its document first differ, and a final newline on its own', () => {
    // As in the live L4-12 burst: a conflict block at the end, the file with a final newline, Linear without.
    const marked = '**Sync conflict: git version**\n\nOurs.\n\n**Sync conflict: Linear version**\n\nTheirs.\n\n**Sync conflict: end**';
    assert.equal(firstDifference(`${marked}\n`, marked), 'only the line breaks at the end differ (file ends "\\n", document ends "")');
    assert.equal(firstDifference('x\n\n', 'x\n'), 'only the line breaks at the end differ (file ends "\\n\\n", document ends "\\n")');
    assert.equal(firstDifference('a\r\n', 'a'), 'only the line breaks at the end differ (file ends "\\r\\n", document ends "")');
    assert.equal(firstDifference('One.\n\nTwo.', 'One.\n\nTwo, edited.'), 'line 3: file "Two.", document "Two, edited."');
    assert.equal(firstDifference('One.\n\nTwo.', 'One.'), 'line 2: file "", document (end)');
    assert.match(firstDifference(`a\n${'x'.repeat(300)}`, 'a\ny'), /^line 2: file "x{300}", document "y"$/);
  });
});

describe('check helpers', () => {
  it('compare files and documents the way I1 needs', () => {
    assert.equal(bodyOf('---\na: 1\n---\n# Title\n'), '# Title\n');
    assert.equal(bodyOf('# No front matter\n'), '# No front matter\n');
    assert.equal(bodyOf('---\na: 1\n---\n\n\n# Title\n'), '# Title\n', 'blank lines after the front matter stay with it');
    assert.equal(bodyOf('﻿---\r\na: 1\r\n---\r\n\r\n# Title\r\n'), '# Title\r\n');
    assert.equal(bodyOf('﻿# No front matter\n'), '# No front matter\n', 'the byte order mark never reaches Linear');
    assert.equal(bodyOf('--- \na: 1\n---\t\n# Title\n'), '# Title\n', 'fence lines may end in spaces');
    assert.equal(bodyOf('---\n---\n# Title\n\n---\n'), '# Title\n\n---\n', 'an empty block ends at its own fence');
    assert.equal(titleOf('eng/4f1a9c/guides/start.md', 'eng'), '4f1a9c/guides/start');
    assert.equal(titleOf('eng/alpha/plan.md', 'eng/alpha'), 'plan');
    assert.equal(gitLinks('![x](https://uploads.example.com/a)', 'eng/guides/start.md', { ids: new Map(), documentUrlBase: 'https://linear.app/acme/document', uploads: new Map([['https://uploads.example.com/a', 'eng/img/a.png']]) }), '![x](../img/a.png)');
  });

  it('fit a file name to its document title by the documented path rule (I7)', () => {
    // Suffixes written by hand: the first twelve hex digits of SHA-256('doc-notes') and SHA-256('doc-other').
    const own = 'e9949a68bede';
    const other = '14dad63bd741';
    assert.equal(pathFitsTitle('Notes: draft?*', 'Notes: draft?*', 'doc-notes'), true, 'a git spelling of the title is kept');
    assert.equal(pathFitsTitle('Notes%3A draft%3F%2A', 'Notes: draft?*', 'doc-notes'), true, 'encoded punctuation');
    assert.equal(pathFitsTitle('notes%2Fpipe %7C table', 'notes/pipe | table', 'doc-notes'), true, 'a `/` encoded in the one name');
    assert.equal(pathFitsTitle('notes/pipe %7C table', 'notes/pipe | table', 'doc-notes'), false, 'a `/` names no folder');
    assert.equal(pathFitsTitle('trailing dot%2E', 'trailing dot.', 'doc-notes'), true);
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${own}`, 'Notes: draft?*', 'doc-notes'), true, 'a collision name');
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${own}-2`, 'Notes: draft?*', 'doc-notes'), true, 'a collision name with a numeric suffix');
    assert.equal(pathFitsTitle(`notes%2Fpipe %7C table~${own}`, 'notes/pipe | table', 'doc-notes'), true, 'a collision name flattens the title');
    assert.equal(pathFitsTitle('Q3%3A goals', 'Q3: goals', 'doc-notes'), true);
    assert.equal(pathFitsTitle('Q3%253A goals', 'Q3%3A goals', 'doc-notes'), true, 'an encoded-looking title is encoded again');
    // What must not fit.
    assert.equal(pathFitsTitle('Notes%3A draft%3F%2A', 'Notes: draft?', 'doc-notes'), false, 'a different title');
    assert.equal(pathFitsTitle('Notes%3a draft%3f%2a', 'Notes: draft?*', 'doc-notes'), false, 'escapes are upper-case');
    assert.equal(pathFitsTitle('Notes%3A draft%3F%2A', 'Notes%3A draft%3F%2A~x', 'doc-notes'), false);
    assert.equal(pathFitsTitle('Q3%3A goals', 'Q3%3A goals extra', 'doc-notes'), false);
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${other}`, 'Notes: draft?*', 'doc-notes'), false, "another document's collision suffix");
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${own}-01`, 'Notes: draft?*', 'doc-notes'), true, 'any digits the rule keeps');
    // Encoded, the name is 203 bytes: 40 characters, `~` and SHA-256('a' x 100 + '/' + 'b' x 100), then the id suffix.
    const long = `${'a'.repeat(100)}/${'b'.repeat(100)}`;
    assert.equal(pathFitsTitle(`${'a'.repeat(40)}~68aff0810e4c7b11`, long, 'doc-notes'), true, 'a long name is cut');
    assert.equal(pathFitsTitle(`${'a'.repeat(40)}~68aff0810e4c7b11~${own}`, long, 'doc-notes'), true, 'a long collision name');
    assert.equal(pathFitsTitle(`${'a'.repeat(100)}%2F${'b'.repeat(100)}~${own}`, long, 'doc-notes'), false, 'an uncut long collision name');
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${own}-`, 'Notes: draft?*', 'doc-notes'), false);
    assert.equal(pathFitsTitle(`Notes%3A draft%3F%2A~${own}-x`, 'Notes: draft?*', 'doc-notes'), false);
    assert.equal(pathFitsTitle(`notes/pipe %7C table~${own}`, 'notes/pipe | table', 'doc-notes'), false, 'a collision name is flat');
    assert.equal(pathFitsTitle(`sub/Notes%3A draft%3F%2A~${own}`, 'Notes: draft?*', 'doc-notes'), false, 'a collision name below the folder');
  });

  it('compare a file with front matter to its document by the body the engine sends (I1)', () => {
    const file = '---\nowner: platform\n---\n\n# Runbook\n\nRestart the worker.\n';
    const sides = { hashes: new Map(), uploadsByHash: new Map() };
    assert.equal(sameAsFile(file, '# Runbook\n\nRestart the worker.\n', 'eng/runbook.md', sides), true);
    assert.equal(sameAsFile(file, '# Runbook\n\nRestart the queue.\n', 'eng/runbook.md', sides), false, 'a real body difference still fails I1');
    assert.equal(sameAsFile(file, '\n# Runbook\n\nRestart the worker.\n', 'eng/runbook.md', sides), false);
  });

  it('a file in the hook\'s form of its document holds the document (I1)', () => {
    const sides = { hashes: new Map(), uploadsByHash: new Map() };
    // Linear can store a cell with a trailing space; the sync writes it as the hook does and leaves Linear's spelling.
    const stored = '| Step | State |\n| -- | -- |\n| Draft  | tbd |';
    assert.equal(sameAsFile('| Step | State |\n| -- | -- |\n| Draft | tbd |\n', stored, 'eng/plan.md', sides), true);
    assert.equal(sameAsFile('| Step | State |\n| -- | -- |\n| Drafted | tbd |\n', stored, 'eng/plan.md', sides), false, 'a real body difference still fails I1');
  });

  it('a document that differs from its file only by formatting Linear drops holds the file until the sync pull request brings that back (I1)', () => {
    const sides = { hashes: new Map(), uploadsByHash: new Map() };
    const file = '| Step | State |\n| :-- | --: |\n| Draft | tbd |\n';
    assert.equal(formattingLinearDrops(file, '| Step | State |\n| -- | -- |\n| Draft | tbd |', 'eng/plan.md', sides), true);
    assert.equal(formattingLinearDrops(file, '| Step | State |\n| -- | -- |\n| Drafted | tbd |', 'eng/plan.md', sides), false, 'a real body difference still fails I1');
    assert.equal(formattingLinearDrops('| Step | State |\n| -- | -- |\n| Draft | tbd |\n', '| Step | State |\n| -- | -- |\n| Draft | tbd |', 'eng/plan.md', sides), false, 'only a file with a construct Linear drops');
  });

  it('find canaries without quoting the text around them', () => {
    const hits = scanCanaries(new Map([['run 0 stdout', 'wrote kx-4f1a9c2e'], ['summary', 'clean']]), ['kx-4f1a9c2e', 'kx-00000000']);
    assert.deepEqual(hits, [{ source: 'run 0 stdout', canary: 'kx-4f1a9c2e' }]);
  });

  it('keep new files of a root document at the root', async () => {
    const { sibling } = await import('./steps.ts');
    assert.equal(sibling('plan.md', 'notes.md'), 'notes.md');
    assert.equal(sibling('eng/plan.md', 'notes.md'), 'eng/notes.md');
  });

  it('read comments in small pages, under Linear\'s complexity limit', async () => {
    const { commentsOf, COMMENT_DOCUMENTS_PER_PAGE, COMMENTS_PER_DOCUMENT } = await import('./checks.ts');
    assert.ok(COMMENT_DOCUMENTS_PER_PAGE * COMMENTS_PER_DOCUMENT <= 2_500, 'a page must stay far below the 250 x 50 that Linear refused');
    const pages = [
      { nodes: [{ id: 'd1', title: 'Plan', trashed: null, archivedAt: null, team: { id: 't' }, project: { id: 'p' }, comments: { nodes: [{ body: 'one' }] } }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
      { nodes: [{ id: 'd2', title: 'README', trashed: true, archivedAt: '2026-11-13T00:00:00.000Z', team: { id: 't' }, project: null, comments: { nodes: [] } }], pageInfo: { hasNextPage: false, endCursor: null } },
    ];
    const afters: unknown[] = [];
    const client = {
      request: async (_operation: string, _kind: string, query: string, variables?: Record<string, unknown>) => {
        assert.match(query, new RegExp(`documents\\(first: ${COMMENT_DOCUMENTS_PER_PAGE}, after: \\$after`));
        afters.push(variables?.after);
        return { documents: pages[afters.length - 1] } as never;
      },
    };
    const documents = await commentsOf(client as never, { project: { id: { eq: 'p' } } });
    assert.deepEqual(afters, [null, 'c1']);
    assert.deepEqual(documents, [
      { id: 'd1', title: 'Plan', teamId: 't', projectId: 'p', trashed: false, archived: false, bodies: ['one'] },
      { id: 'd2', title: 'README', teamId: 't', projectId: null, trashed: true, archived: true, bodies: [] },
    ]);
  });

  it('look only for canaries in content, since paths may be listed', async () => {
    const { contentCanaries } = await import('./checks.ts');
    const files = [
      { path: 'a.md', canary: 'kx-00000001', canary_in: 'content' as const },
      { path: 'empty-kx-00000002.md', canary: 'kx-00000002', canary_in: 'name' as const },
      { path: 'b.png', canary: null, canary_in: null },
      { path: 'c.md', canary: 'kx-00000003' },
    ];
    assert.deepEqual(contentCanaries(files).map((file) => file.canary), ['kx-00000001', 'kx-00000003']);
  });

  it('hold I9 at 2.5 requests per written document plus 5 per run', () => {
    assert.ok(budgetHolds(255, 100, 1));
    assert.ok(!budgetHolds(256, 100, 1));
  });

  it('allows I9 2 more requests per document whose suspended mark or comment changed', () => {
    assert.ok(budgetHolds(105, 0, 1, 50));
    assert.ok(!budgetHolds(106, 0, 1, 50));
    // The marks step's read of its documents again: one request per run that has it.
    assert.ok(budgetHolds(106, 0, 1, 50, 0, 1));
    assert.ok(!budgetHolds(107, 0, 1, 50, 0, 1));
    assert.equal(reportedHoldRereads([{ pullRequest: { holdMarks: { set: [] } } }, { pullRequest: {} }, null]), 1);
    const reports = [
      { pullRequest: { holdMarks: { set: ['a.md', 'b.md'], updated: ['c.md'], cleared: [], deferred: 3, removed: ['d.md'] } } },
      { pullRequest: null },
      null,
      { pullRequest: { holdMarks: { set: [], updated: [], cleared: ['a.md'], deferred: 0, removed: [] } } },
    ];
    assert.equal(reportedHoldChanges(reports), 4);
  });

  it('allows I9 2 more requests per conflict notice set or resolved, and nothing for a report without one', () => {
    assert.ok(budgetHolds(9, 0, 1, 0, 2));
    assert.ok(!budgetHolds(10, 0, 1, 0, 2));
    const reports = [
      { conflictNotices: { set: ['a.md', 'b.md'], resolved: [] } },
      { conflictNotices: { set: [], resolved: [] }, pullRequest: { holdMarks: { set: ['c.md'], updated: [], cleared: [] } } },
      null,
      {},
      { conflictNotices: { set: ['a.md'], resolved: ['a.md', 'b.md'] } },
    ];
    assert.equal(reportedConflictNotices(reports), 5);
    // A suspended mark change is not a conflict notice change, nor the other way round.
    assert.equal(reportedHoldChanges(reports), 1);
  });

  it('evaluate every assertion operator', () => {
    assert.ok(compare('equal', 0, 0));
    assert.ok(compare('same-as', new Set(['b', 'a']), ['a', 'b']));
    assert.ok(compare('contains-all', ['a', 'b', 'c'], ['a', 'c']));
    assert.ok(!compare('contains-all', ['a'], ['a', 'c']));
    assert.ok(compare('at-most', 3, 3) && !compare('at-most', 4, 3));
    assert.ok(compare('at-least', 3, 3) && !compare('at-least', 2, 3));
  });
});

describe('configuration and GitHub App', () => {
  it('reads secrets files and sandbox URLs', () => {
    assert.deepEqual(parseEnvFile('A_B=1\nexport C="two"\n# note\nlower=x\n'), { A_B: '1', C: 'two' });
    assert.deepEqual(parseRepoUrl('https://github.com/acme/sandbox.git'), { owner: 'acme', repo: 'sandbox' });
    assert.equal(parseRepoUrl('git@github.com:acme/sandbox.git'), null);
  });

  it('signs an App JWT that the public key verifies', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = appJwt('Iv1.test', privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, 1_000_000);
    const [header, payload, signature] = jwt.split('.') as [string, string, string];
    assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), { iat: 999_940, exp: 1_000_540, iss: 'Iv1.test' });
    assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url')));
  });

  it('name the App\'s bot login, from its installation, with the installation token', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const config = { owner: 'acme', repo: 'sandbox', githubApp: { clientId: 'Iv1.test', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string } } as TestConfig;
    const paths: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return path === '/repos/acme/sandbox/installation' ? Response.json({ id: 7, app_slug: 'sync-app' }) : Response.json({ token: 'installation-token' }, { status: 201 });
    }) as typeof fetch;
    assert.deepEqual(await appInstallationToken(config, fetchImpl), { token: 'installation-token', appLogin: 'sync-app[bot]', appClientId: 'Iv1.test' });
    assert.deepEqual(paths, ['/repos/acme/sandbox/installation', '/app/installations/7/access_tokens']);
  });
});

describe('reports', () => {
  const result = (id: string, outcome: ScenarioResult['result'], extra: Partial<ScenarioResult> = {}): ScenarioResult => ({
    id, level: id.split('-')[0] as string, slice: 'mini', mode: 'local', runId: '4f1a9c', result: outcome, startedAt: '2026-11-08T23:00:00.000Z',
    durationMs: 1000, engineRequests: 3, harnessRequests: 2, harnessAppRequests: 4, budgetWaitMs: 0, checks: [], cleanup: { ok: true }, ...extra,
  });
  const report: HarnessReport = {
    harnessRunId: '2026-11-08-abc123', startedAt: '2026-11-08T23:00:00.000Z', finishedAt: '2026-11-08T23:10:00.000Z', host: 'test', selection: {},
    results: [result('L1-04', 'expected-red', { reason: 'not implemented: initial-sync' }), result('L2-01', 'pass', { unexpectedPass: true }), result('L6-01', 'env-blocked', { reason: 'ui | browser' })],
  };

  it('write a run report with counts and the passing expected-red scenarios', () => {
    const markdown = renderRunMarkdown(report);
    assert.match(markdown, /\| 1 \| 0 \| 1 \| 1 \| 0 \|/);
    assert.match(markdown, /ui \\\| browser/);
    assert.match(markdown, /remove them from the list\): L2-01/);
  });

  it('names failed setup initial syncs in the report and evidence summary', () => {
    const withFailedSetup = {
      ...report,
      results: [...report.results, result('L2-02', 'env-blocked', { setupInitialSyncFailed: true })],
    };
    for (const rendered of [renderRunMarkdown(withFailedSetup), evidenceSummary(withFailedSetup)]) {
      assert.match(rendered, /Setup initial sync failures \(fail the run\): L2-02\./);
    }
  });

  it('rewrite the status page from the latest result of each scenario, keeping other sections', () => {
    const dir = fresh('status-');
    const file = join(dir, 'test-status.md');
    writeFileSync(file, '---\ntitle: test-status\nstatus: generated\n---\n\n# Test status\n\nold text\n\n## UI environment (L6)\n\nReady.\n');
    const catalog = scenarios.map((scenario) => scenario.id);
    updateStatusPage(file, catalog, report);
    const page = readFileSync(file, 'utf8');
    assert.ok(page.startsWith('---\ntitle: test-status\n'));
    assert.match(page, /## UI environment \(L6\)\n\nReady\./);
    assert.match(page, /\| L1 Initial sync git → Linear \| 23 \| 0 \| 1 \| 0 \| 0 \| 0 \| 22 \|/);
    assert.match(page, /\| L1-04 \| expected-red \| not implemented: initial-sync \|/);
    assert.doesNotMatch(page, /old text/);
    // A later run keeps earlier results it did not repeat; a skipped result does not replace a real one.
    updateStatusPage(file, catalog, { ...report, harnessRunId: 'later', results: [result('L1-04', 'skipped'), result('L1-05', 'expected-red')] });
    const latest = readLatest(readFileSync(file, 'utf8'));
    assert.equal(latest.find((entry) => entry.id === 'L1-04')?.result, 'expected-red');
    assert.equal(latest.find((entry) => entry.id === 'L1-05')?.harnessRunId, 'later');
    assert.equal(latest.find((entry) => entry.id === 'L6-01')?.result, 'env-blocked');
    assert.equal(mergeLatest([], report).length, 3);
    assert.match(renderStatusPage(catalog, [], { frontMatter: '---\n---\n', preserved: '' }), /\| L0-01 \| not run \|/);
  });

  it('summarize evidence with counts and no content', () => {
    const summary = evidenceSummary(report);
    assert.match(summary, /Scenarios: 3; pass: 1, fail: 0, expected-red: 1, env-blocked: 1, skipped: 0/);
    assert.match(summary, /engine 9, harness editors 6, harness app reads 12;/);
    assert.match(summary, /Unexpected passes \(fail the run; remove them from the expected-red list\): L2-01\./);
    assert.match(summary, /\| L1-04 \| expected-red \| 4 \| not implemented: initial-sync \|/);
    assert.match(renderRunMarkdown(report), /\| L2-01 \| 4f1a9c \| pass \(expected red\) \|  \| 3 \| 4 \| 1 \| ok \|/);
  });

  it('count the harness\'s requests through the app per scenario, even when scenarios run in parallel', async () => {
    const world = fakeWorld();
    world.linear.documents.push({ id: 'doc-1', title: 'Plan', teamId: 'team-eng', createdAt: '2026-02-01T00:00:00.000Z' });
    // One app client shared by every scenario, as the harness has it.
    const app = new LinearClient({ token: 'fake-token', baseUrl: LINEAR_API, fetch: fakeFetch(world), hooks: { beforeRequest: countAppRequest } });
    const reads = (count: number) => async () => {
      for (let index = 0; index < count; index += 1) {
        await app.getDocument('doc-1');
        await new Promise((resolve) => setImmediate(resolve));
      }
      return count;
    };
    const [one, two] = await Promise.all([withAppRequests(reads(2)), withAppRequests(reads(5))]);
    assert.deepEqual([one, two], [{ result: 2, requests: 2 }, { result: 5, requests: 5 }]);
    // A request outside any scenario counts for none.
    await app.getDocument('doc-1');
    assert.equal(app.stats.total, 8);
  });
});

function deps(config: Partial<TestConfig> = {}) {
  return {
    config: { sandboxUrl: '', gitUrl: '', owner: '', repo: '', linearApps: [], editors: { 'editor-a': '', 'editor-b': '' }, githubApp: null, githubAppMissing: ['SYNC_APP_CLIENT_ID'], missing: ['LINEAR_TEST_APP_CLIENT_ID'], ...config },
    governor: null,
    appClients: new Map(),
    stateDir: fresh('runner-state-'),
    outDir: fresh('runner-out-'),
    // Every scenario on the list, so runner tests do not depend on which features have landed.
    expectedRed: new Set(scenarios.map((scenario) => scenario.id)),
    log: () => {},
  };
}

/** Runs `body` with MDBISYNC_ENGINE pointing at a stub engine script. */
async function withStubEngine<T>(script: string, body: () => Promise<T>): Promise<T> {
  const file = join(fresh('stub-engine-'), 'engine.mjs');
  writeFileSync(file, script);
  const before = process.env.MDBISYNC_ENGINE;
  process.env.MDBISYNC_ENGINE = file;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.MDBISYNC_ENGINE;
    else process.env.MDBISYNC_ENGINE = before;
  }
}
const NOT_IMPLEMENTED = `const codes = { sync: 10, 'initial-sync': 11, lint: 12, fix: 13, init: 14, check: 15 };
const command = process.argv[2];
process.stderr.write(command + ': not implemented\\n');
process.exitCode = codes[command];
`;

describe('runner', () => {
  it('fails the run when a scenario on the expected-red list passes, naming it and the list to remove it from', async () => {
    const [result] = await withStubEngine('process.exitCode = 0;\n', () => runScenarios([byId('L0-04')], deps(), 1));
    assert.equal(result?.result, 'pass');
    assert.equal(result?.unexpectedPass, true);
    const logged: string[] = [];
    assert.equal(gateExitCode([result!], (line) => logged.push(line)), 1);
    assert.deepEqual(logged, ['run fails: unexpected pass: L0-04 passed while on the expected-red list; remove it from test/e2e/expected-red.json']);
  });

  it('keeps the run green when a scenario on the expected-red list fails for a product reason', async () => {
    // "Not implemented" from the engine, and a check that does not hold (a `fix` that is not idempotent).
    const growing = [
      "const { readdirSync, readFileSync, writeFileSync, statSync } = await import('node:fs');",
      "const walk = (dir) => readdirSync(dir).flatMap((name) => statSync(`${dir}/${name}`).isDirectory() ? walk(`${dir}/${name}`) : [`${dir}/${name}`]);",
      "for (const file of walk('.').filter((path) => path.endsWith('.md'))) writeFileSync(file, readFileSync(file, 'utf8') + 'x');",
      '',
    ].join('\n');
    for (const engine of [NOT_IMPLEMENTED, growing]) {
      const [result] = await withStubEngine(engine, () => runScenarios([byId('L0-01')], deps(), 1));
      assert.equal(result?.result, 'expected-red');
      const logged: string[] = [];
      assert.equal(gateExitCode([result!], (line) => logged.push(line)), 0);
      assert.deepEqual(logged, []);
    }
  });

  it('runs an offline scenario to expected-red when the engine answers "not implemented"', async () => {
    const result = await withStubEngine(NOT_IMPLEMENTED, () => runScenario(byId('L0-01'), deps()));
    assert.equal(result.result, 'expected-red');
    assert.match(result.reason ?? '', /not implemented: fix/);
    assert.equal(result.cleanup.ok, true);
  });

  it('fails a scenario, as the harness\'s gap, when it cannot observe an assertion\'s subject', async () => {
    const base = byId('L0-04');
    const scenario = { ...base, checks: { ...base.checks, assertions: [{ subject: 'nothing.known', operator: 'equal' as const, expected: 0 }] } };
    const result = await withStubEngine('process.exitCode = 0;\n', () => runScenario(scenario, deps()));
    assert.equal(result.result, 'fail');
    assert.match(result.reason ?? '', /harness: .*assertion subject nothing\.known/);
  });

  it('computes the offline format subjects and fails a fix that is not idempotent', async () => {
    // A stub `fix` that changes every file again on each pass.
    const growing = [
      "const { readdirSync, readFileSync, writeFileSync, statSync } = await import('node:fs');",
      "const walk = (dir) => readdirSync(dir).flatMap((name) => statSync(`${dir}/${name}`).isDirectory() ? walk(`${dir}/${name}`) : [`${dir}/${name}`]);",
      "for (const file of walk('.').filter((path) => path.endsWith('.md'))) writeFileSync(file, readFileSync(file, 'utf8') + 'x');",
      '',
    ].join('\n');
    const result = await withStubEngine(growing, () => runScenario(byId('L0-01'), deps()));
    assert.equal(result.result, 'expected-red');
    assert.match(result.reason ?? '', /checks failed: fix\.second\.bytes/);
    assert.ok(result.checks.some((check) => check.name === 'fix.second.bytes' && !check.ok), 'a failing scenario keeps its check outcomes');
    assert.ok(result.checks.some((check) => check.ok), 'and the ones that held');
    const idempotent = await withStubEngine('process.exitCode = 0;\n', () => runScenario(byId('L0-04'), deps()));
    assert.equal(idempotent.result, 'pass');
  });

  it('reports a live scenario env-blocked, with the reason, when the configuration is missing', async () => {
    const [result] = await runScenarios([byId('L1-04')], deps(), 4);
    assert.equal(result?.result, 'env-blocked');
    assert.match(result?.reason ?? '', /test configuration is missing: LINEAR_TEST_APP_CLIENT_ID/);
  });

  it('reports a live scenario env-blocked when no Linear app is configured', async () => {
    const [result] = await runScenarios([byId('L1-04')], deps({ missing: [] }), 4);
    assert.equal(result?.result, 'env-blocked');
    assert.match(result?.reason ?? '', /no Linear app is configured/);
  });

  it('blocks a live scenario on a host without git-lfs before admission', async () => {
    // Without git-lfs every image of the slice is unreadable, so each sync stays partial: the conflicted setup
    // of L6-03 then never reaches the tracked branch.
    const noLfs = await pathWithoutGitLfs();
    const saved = process.env.PATH;
    process.env.PATH = noLfs.path;
    try {
      const [result] = await runScenarios([byId('L6-03')], deps({ missing: [] }), 1);
      assert.equal(result?.result, 'env-blocked');
      assert.match(result?.reason ?? '', /git-lfs does not run on this host/);
    } finally {
      if (saved === undefined) delete process.env.PATH;
      else process.env.PATH = saved;
      await noLfs.remove();
    }
  });

  it('blocks a live scenario without the sandbox repository before it touches the shared admission', async () => {
    const touched: string[] = [];
    const store: StateStore = {
      async read() { touched.push('read'); throw new Error('shared admission state unavailable or invalid'); },
      async update() { touched.push('update'); throw new Error('shared admission state unavailable or invalid'); },
    };
    const governor = new Governor({
      apps: [{ name: 'app1', key: 'k', readBudget: async () => { touched.push('budget'); throw new Error('not read'); } }],
      stateDir: fresh('runner-governor-'), shared: new SharedAdmission(store),
    });
    for (const sandboxUrl of ['', 'https://github.com/only-owner']) {
      // What loadTestConfig makes of an unset URL and of one without an owner and a name.
      const config = loadTestConfig({ MDBISYNC_TEST_CONFIG_DIR: fresh('runner-config-'), MDBISYNC_TEST_SANDBOX_URL: sandboxUrl,
        LINEAR_TEST_APP_CLIENT_ID: 'id', LINEAR_TEST_APP_CLIENT_SECRET: 'secret', LINEAR_TEST_ALICE_API_KEY: 'a', LINEAR_TEST_BOB_API_KEY: 'b' });
      const app = config.linearApps[0]!;
      const [result] = await runScenarios([byId('L1-04')], { ...deps(config), governor, appClients: new Map([[app.name, {} as LinearClient]]) }, 4);
      assert.equal(result?.result, 'env-blocked', sandboxUrl);
      assert.match(result?.reason ?? '', /test configuration is missing: MDBISYNC_TEST_SANDBOX_URL/, sandboxUrl);
      assert.equal(result?.cleanup.ok, true, sandboxUrl);
    }
    assert.deepEqual(touched, [], 'neither the shared admission nor the app budget was read');
  });

  it('blocks an actions scenario without the release under test before it touches the shared admission or the sandbox', async () => {
    const touched: string[] = [];
    const store: StateStore = {
      async read() { touched.push('read'); throw new Error('not read'); },
      async update() { touched.push('update'); throw new Error('not updated'); },
    };
    const governor = new Governor({
      apps: [{ name: 'app1', key: 'k', readBudget: async () => { touched.push('budget'); throw new Error('not read'); } }],
      stateDir: fresh('runner-governor-'), shared: new SharedAdmission(store),
    });
    const config = loadTestConfig({ MDBISYNC_TEST_CONFIG_DIR: fresh('runner-config-'), MDBISYNC_TEST_SANDBOX_URL: 'https://github.com/example/sandbox',
      LINEAR_TEST_APP_CLIENT_ID: 'id', LINEAR_TEST_APP_CLIENT_SECRET: 'secret', LINEAR_TEST_ALICE_API_KEY: 'a', LINEAR_TEST_BOB_API_KEY: 'b' });
    const app = config.linearApps[0]!;
    const saved = process.env[ACTION_SHA_ENV];
    delete process.env[ACTION_SHA_ENV];
    try {
      assert.equal(byId('L4-10').mode, 'actions');
      const [result] = await runScenarios([byId('L4-10')], { ...deps(config), governor, appClients: new Map([[app.name, {} as LinearClient]]) }, 4);
      assert.equal(result?.result, 'env-blocked');
      assert.match(result?.reason ?? '', new RegExp(`${ACTION_SHA_ENV} is unset`));
      assert.equal(result?.cleanup.ok, true);
    } finally {
      if (saved === undefined) delete process.env[ACTION_SHA_ENV];
      else process.env[ACTION_SHA_ENV] = saved;
    }
    assert.deepEqual(touched, [], 'neither the shared admission nor the app budget was read');
  });

  it('blocks the published-hook scenario without the sandbox\'s corpus, instead of testing a local hook', async () => {
    const result = await runScenario(byId('L0-08'), deps());
    assert.equal(result.result, 'env-blocked');
    assert.match(result.reason ?? '', /corpus is on the sandbox repository/);
  });

  it('reports a UI scenario env-blocked when the configuration is missing', async () => {
    const result = await runScenario(byId('L6-01'), deps());
    assert.equal(result.result, 'env-blocked');
  });

  it('runs many scenarios on parallel workers and keeps their order', async () => {
    const ids = ['L0-01', 'L0-02', 'L0-03', 'L0-04'];
    const results = await withStubEngine(NOT_IMPLEMENTED, () => runScenarios(ids.map(byId), deps(), 3));
    assert.deepEqual(results.map((result) => result.id), ids);
    assert.ok(results.every((result) => result.result === 'expected-red'));
  });
});

describe('sweeper', () => {
  it('sweeps dead runs at once, old runs after two hours, and never live ones', () => {
    const now = 10 * SWEEP_AGE_MS;
    const live = new Set(['aaaaaa']);
    const dead = new Set(['bbbbbb']);
    assert.equal(shouldSweep('aaaaaa', 0, now, live, dead), false);
    assert.equal(shouldSweep('bbbbbb', now, now, live, dead), true);
    assert.equal(shouldSweep('cccccc', now - SWEEP_AGE_MS - 1, now, live, dead), true);
    assert.equal(shouldSweep('cccccc', now - 1000, now, live, dead), false);
    assert.equal(shouldSweep('cccccc', null, now, live, dead), false);
    assert.equal(shouldSweep('not-a-run', 0, now, live, dead), false);
  });

  it('removes a killed run\'s leftovers and leaves a live run and other refs alone', async () => {
    const root = fresh('sweep-');
    const remote = join(root, 'sandbox.git');
    const git = new Git(root, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });
    await git.run(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const bare = new Git(remote, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });
    const tree = (await bare.text(['hash-object', '-t', 'tree', '-w', '--stdin'], { input: '' })).trim();
    const commit = (await bare.text(['commit-tree', tree, '-m', 'x'])).trim();
    for (const ref of ['refs/heads/main', 'refs/heads/t/111111/main', 'refs/mdbisync-t/111111/ids', 'refs/heads/t/222222/main', 'refs/heads/t/333333/main']) {
      await bare.run(['update-ref', ref, commit]);
    }
    const stateDir = join(root, 'state');
    // 111111: a run of this host whose process died (a killed scenario). 222222: live. 333333: unknown and young.
    const killed = registerRun(stateDir, '111111');
    writeFileSync(join(stateDir, 'runs', '111111.json'), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname(), runId: '111111', since: '', heartbeatAt: new Date().toISOString() }));
    void killed;
    const live = registerRun(stateDir, '222222');
    const sandbox = new Sandbox({ url: remote, token: 'unused', stateDir, runId: 'sweep0' });
    await sandbox.refreshCache();
    const archived: string[] = [];
    const deleted: string[] = [];
    const report = await sweep({
      sandbox,
      rest: { pullRequests: async () => [], closePullRequest: async () => {} } as never,
      world: {
        runProjects: async () => [
          { id: 'p1', name: 'Field notes 111111', createdAt: new Date().toISOString(), runId: '111111' },
          { id: 'p2', name: 'Field notes 222222', createdAt: new Date(0).toISOString(), runId: '222222' },
        ],
        deleteProject: async (project: { name: string }) => void deleted.push(project.name),
        runTeamDocuments: async () => [{ id: 'd1', title: '111111/guides/start', projectId: null, createdAt: new Date().toISOString(), runId: '111111' }],
        // Leftover team-zone documents are archived through a run project, never trashed.
        archiveRunTeamDocuments: async (documents: Array<{ id: string }>, runId: string, projectName: string) => {
          archived.push(...documents.map((document) => `${runId}:${projectName}:${document.id}`));
          return documents.length;
        },
      } as never,
      teamIds: ['team-1'],
    }, stateDir);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.removedRefs.sort(), ['refs/heads/t/111111/main', 'refs/mdbisync-t/111111/ids']);
    assert.deepEqual(deleted, ['Field notes 111111']);
    assert.deepEqual(archived, ['111111:Spare shelf 111111:d1']);
    assert.equal(report.archivedDocuments, 1);
    const left = (await bare.text(['for-each-ref', '--format=%(refname)'])).split('\n').sort();
    assert.deepEqual(left, ['refs/heads/main', 'refs/heads/t/222222/main', 'refs/heads/t/333333/main']);
    live.done();
  });

  it('leaves an unregistered run\'s pages together while any of them is young', async () => {
    const root = fresh('sweep-');
    const remote = join(root, 'sandbox.git');
    const identity = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
    await new Git(root, identity).run(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const bare = new Git(remote, identity);
    const tree = (await bare.text(['hash-object', '-t', 'tree', '-w', '--stdin'], { input: '' })).trim();
    await bare.run(['update-ref', 'refs/heads/main', (await bare.text(['commit-tree', tree, '-m', 'x'])).trim()]);
    const stateDir = join(root, 'state');
    const sandbox = new Sandbox({ url: remote, token: 'unused', stateDir, runId: 'sweep0' });
    await sandbox.refreshCache();
    const old = new Date(0).toISOString();
    const archived: string[] = [];
    const deleted: string[] = [];
    const report = await sweep({
      sandbox,
      rest: { pullRequests: async () => [], closePullRequest: async () => {} } as never,
      world: {
        runProjects: async () => [{ id: 'p4', name: 'Field notes 444444', createdAt: old, runId: '444444' }],
        deleteProject: async (project: { name: string }) => void deleted.push(project.name),
        // The run page is old, a page below it was made just now.
        runTeamDocuments: async () => [
          { id: 'root', title: '444444', projectId: null, createdAt: old, runId: '444444' },
          { id: 'page', title: 'notes', projectId: null, createdAt: new Date().toISOString(), runId: '444444' },
        ],
        archiveRunTeamDocuments: async (documents: Array<{ id: string }>) => {
          archived.push(...documents.map((document) => document.id));
          return documents.length;
        },
      } as never,
      teamIds: ['team-1'],
    }, stateDir);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(archived, []);
    // Its project is the evidence a later sweep finds the run page by.
    assert.deepEqual(deleted, []);
  });

  it('keeps a run\'s refs and projects when its team-zone pages could not be archived or listed', async () => {
    const root = fresh('sweep-');
    const remote = join(root, 'sandbox.git');
    const identity = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
    await new Git(root, identity).run(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const bare = new Git(remote, identity);
    const tree = (await bare.text(['hash-object', '-t', 'tree', '-w', '--stdin'], { input: '' })).trim();
    const commit = (await bare.text(['commit-tree', tree, '-m', 'x'])).trim();
    for (const ref of ['refs/heads/main', 'refs/heads/t/111111/main']) await bare.run(['update-ref', ref, commit]);
    const stateDir = join(root, 'state');
    // A run of this host whose process died, and whose bare-id run page is only known through its refs and project.
    registerRun(stateDir, '111111');
    writeFileSync(join(stateDir, 'runs', '111111.json'), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname(), runId: '111111', since: '', heartbeatAt: new Date().toISOString() }));
    for (const failure of ['archive', 'list'] as const) {
      const sandbox = new Sandbox({ url: remote, token: 'unused', stateDir, runId: 'sweep0' });
      await sandbox.refreshCache();
      const deleted: string[] = [];
      const report = await sweep({
        sandbox,
        rest: { pullRequests: async () => [], closePullRequest: async () => {} } as never,
        world: {
          runProjects: async () => [{ id: 'p1', name: 'Field notes 111111', createdAt: new Date().toISOString(), runId: '111111' }],
          deleteProject: async (project: { name: string }) => void deleted.push(project.name),
          runTeamDocuments: async () => {
            if (failure === 'list') throw new Error('zone unreadable');
            return [{ id: 'd1', title: '111111', projectId: null, createdAt: new Date().toISOString(), runId: '111111' }];
          },
          archiveRunTeamDocuments: async () => { throw new Error('archive failed'); },
        } as never,
        teamIds: ['team-1'],
      }, stateDir);
      assert.equal(report.errors.length > 0, true, failure);
      assert.deepEqual(report.removedRefs, [], failure);
      assert.deepEqual(deleted, [], failure);
      const left = (await bare.text(['for-each-ref', '--format=%(refname)'])).split('\n').sort();
      assert.deepEqual(left, ['refs/heads/main', 'refs/heads/t/111111/main'], failure);
    }
  });

});

describe('run cleanup on GitHub', () => {
  const identity = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };

  /**
   * A sandbox remote with run 444444's sync branch and store ref, its open
   * pull request, and another run's open pull request. REST goes to the fake
   * world, where deleting a head branch makes GitHub close its pull request
   * after `openReads` more reads and refuse the close meanwhile, as the live
   * sandbox did.
   */
  const setup = async (openReads: number) => {
    const root = fresh('cleanup-');
    const remote = join(root, 'sandbox.git');
    await new Git(root, identity).run(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const bare = new Git(remote, identity);
    const tree = (await bare.text(['hash-object', '-t', 'tree', '-w', '--stdin'], { input: '' })).trim();
    const commit = (await bare.text(['commit-tree', tree, '-m', 'x'])).trim();
    for (const ref of ['refs/heads/main', 'refs/heads/t/444444/sync', 'refs/mdbisync-t/444444/ids', 'refs/heads/t/555555/sync']) await bare.run(['update-ref', ref, commit]);
    const world: FakeWorld = fakeWorld();
    world.github.pullRequests.push(
      { number: 1, title: 'Sync', body: '', head: 't/444444/sync', base: 'main', state: 'open', merged: false },
      { number: 2, title: 'Sync', body: '', head: 't/555555/sync', base: 'main', state: 'open', merged: false },
    );
    const fake = fakeFetch(world);
    const fetchImpl: typeof fetch = async (input, init) => {
      const heads = new Set((await bare.text(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'])).split('\n'));
      for (const pr of world.github.pullRequests) {
        if (pr.headDeleted !== true && !heads.has(pr.head)) Object.assign(pr, { headDeleted: true, openReadsLeft: openReads });
      }
      return fake(String(input).replace('https://api.github.com', GITHUB_API), init);
    };
    const sandbox = new Sandbox({ url: remote, token: 'unused', stateDir: join(root, 'state'), runId: '444444' });
    await sandbox.refreshCache();
    const rest = new SandboxRest({ owner: 'owner', repo: 'repo' }, 'token', fetchImpl);
    const refs = async () => (await bare.text(['for-each-ref', '--format=%(refname)'])).split('\n').filter((ref) => ref !== '').sort();
    return { world, sandbox, rest, refs };
  };

  it('closes the run\'s pull requests while their head branches exist, then deletes its refs', async () => {
    const { world, sandbox, rest, refs } = await setup(1);
    assert.deepEqual(await removeRunRefsAndPullRequests('444444', sandbox, rest), []);
    assert.deepEqual(world.github.pullRequests.map((pr) => [pr.number, pr.state, pr.headDeleted]), [[1, 'closed', undefined], [2, 'open', undefined]]);
    assert.deepEqual(await refs(), ['refs/heads/main', 'refs/heads/t/555555/sync']);
  });

  it('counts GitHub\'s own close after a step deleted the head branch, and stays clean when repeated', async () => {
    // The open listing still shows the pull request, the close answers 422, and it then reads back closed.
    const { world, sandbox, rest, refs } = await setup(1);
    await sandbox.deleteRunRefs('444444', ['refs/heads/t/444444/sync']);
    assert.deepEqual(await removeRunRefsAndPullRequests('444444', sandbox, rest), []);
    assert.ok(world.requests.some((request) => request.startsWith('PATCH ') && request.endsWith('/pulls/1')));
    assert.deepEqual(await refs(), ['refs/heads/main', 'refs/heads/t/555555/sync']);
    assert.deepEqual(world.github.pullRequests.map((pr) => [pr.number, pr.state]), [[1, 'closed'], [2, 'open']]);
    world.requests.length = 0;
    assert.deepEqual(await removeRunRefsAndPullRequests('444444', sandbox, rest), []);
    assert.equal(world.requests.some((request) => request.startsWith('PATCH ')), false);
    assert.deepEqual(await refs(), ['refs/heads/main', 'refs/heads/t/555555/sync']);
  });

  it('closes a pull request whose head branch is still there', async () => {
    const { world, rest } = await setup(0);
    assert.deepEqual(await rest.closeOpenPullRequests('t/555555/'), [2]);
    assert.equal(world.github.pullRequests[1]?.state, 'closed');
  });

  it('keeps a refused close visible while the pull request still reads open', async () => {
    const { world, sandbox, rest } = await setup(Infinity);
    await sandbox.deleteRunRefs('444444', ['refs/heads/t/444444/sync']);
    await assert.rejects(rest.closePullRequest(1, 0), /pull request 1 is still open \(PATCH \/repos\/owner\/repo\/pulls\/1: HTTP 422\)/);
    assert.equal(world.github.pullRequests[0]?.state, 'open');
  });

  it('closes the other pull requests when one close fails', async () => {
    const { world, sandbox, rest } = await setup(Infinity);
    await sandbox.deleteRunRefs('444444', ['refs/heads/t/444444/sync']);
    await assert.rejects(rest.closeOpenPullRequests('t/', 0), /^Error: pull request 1 is still open \(PATCH [^)]*: HTTP 422\)$/);
    assert.equal(world.github.pullRequests[1]?.state, 'closed');
  });

  it('reads a pull request again when a read fails while GitHub closes it', async () => {
    const { world, sandbox, rest } = await setup(0);
    await sandbox.deleteRunRefs('444444', ['refs/heads/t/444444/sync']);
    let broken = 0;
    world.github.reset = (request) => (request === 'GET /pulls/1' && broken++ === 0 ? 'before' : undefined);
    await rest.closePullRequest(1, 5_000, 10);
    assert.equal(broken, 2);
    assert.equal(world.github.pullRequests[0]?.state, 'closed');
  });

  it('reports a cleanup that fails, and run refs that stay', async () => {
    const { world, sandbox, rest } = await setup(0);
    world.github.reset = (request) => (request.startsWith('PATCH ') ? 'before' : undefined);
    const problems = await removeRunRefsAndPullRequests('444444', { runRefs: () => sandbox.runRefs(), deleteRunRefs: async () => {} }, rest);
    assert.equal(problems.length, 2);
    assert.match(problems[0] ?? '', /^pull requests: fetch failed$/);
    assert.match(problems[1] ?? '', /^refs: still on the sandbox: refs\/heads\/t\/444444\/sync, refs\/mdbisync-t\/444444\/ids$/);
  });
});

describe('setup deadline', () => {
  it('lets full convergence finish after 22 minutes while smaller slices retain their deadline', async (t) => {
    const { setupTimeoutMs, withDeadline } = await import('./runner.ts');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const slice of ['mini', 'bank', 'mid'] as const) {
      const smaller = withDeadline(new Promise(() => {}), setupTimeoutMs(slice), () => new EnvBlockedError('setup deadline'));
      const rejected = assert.rejects(smaller, EnvBlockedError);
      t.mock.timers.tick(15 * 60_000);
      await rejected;
    }
    const setup = new Promise<string>((resolve) => setTimeout(() => resolve('converged'), 22 * 60_000));
    const full = withDeadline(setup, setupTimeoutMs('full'), () => new EnvBlockedError('setup deadline'));
    t.mock.timers.tick(22 * 60_000);
    assert.equal(await full, 'converged');

    const stuck = withDeadline(new Promise(() => {}), setupTimeoutMs('full'), () => new EnvBlockedError('full setup deadline'));
    const rejected = assert.rejects(stuck, EnvBlockedError);
    t.mock.timers.tick(45 * 60_000);
    await rejected;
  });

  it('gives up on work that does not settle in time, and keeps the result of work that does', async () => {
    const { withDeadline } = await import('./runner.ts');
    assert.equal(await withDeadline(Promise.resolve(7), 1_000, () => new Error('late')), 7);
    await assert.rejects(withDeadline(new Promise(() => {}), 20, () => new EnvBlockedError('setup did not finish')), EnvBlockedError);
  });

  it('stops a setup past its deadline: a lock wait ends, and cleanup knows whether setup stopped', async () => {
    const { settlesWithin } = await import('./runner.ts');
    const { acquireLock } = await import('./locks.ts');
    const stateDir = fresh('setup-abort-');
    const held = await acquireLock('team-eng', { stateDir, runId: '555555', timeoutMs: 0 });
    const abort = new AbortController();
    const waiting = acquireLock('team-eng', { stateDir, runId: '666666', timeoutMs: 60_000, pollMs: 20, signal: abort.signal });
    abort.abort();
    assert.equal(await settlesWithin(waiting, 1_000), true);
    await assert.rejects(waiting);
    held.release();
    assert.equal(await settlesWithin(new Promise(() => {}), 20), false);
  });

  it('does not count the waits for a held team zone, but counts the rest of setup', async (t) => {
    const { SetupDeadline } = await import('./runner.ts');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const pending = () => {
      let settle!: () => void;
      return { settle: () => settle(), promise: new Promise<void>((resolve) => { settle = resolve; }) };
    };
    const start = () => {
      const deadline = new SetupDeadline(15 * 60_000, () => Date.now());
      const done = pending();
      const setup = deadline.race(done.promise.then(() => 'ready'), () => new EnvBlockedError(`setup did not finish (not counted: ${deadline.creditedMs / 60_000} minutes)`));
      t.mock.timers.tick(10 * 60_000);
      return { deadline, done, setup };
    };
    // An hour's wait for a zone that another live run holds: each attempt that found it held is given back.
    const heldForAnHour = (deadline: InstanceType<typeof SetupDeadline>) => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        t.mock.timers.tick(30_000);
        deadline.credit(30_000);
      }
    };

    const finishes = start();
    heldForAnHour(finishes.deadline);
    t.mock.timers.tick(4 * 60_000);
    finishes.done.settle();
    assert.equal(await finishes.setup, 'ready', 'ten minutes before the wait and four after are within the limit');

    const late = start();
    heldForAnHour(late.deadline);
    const rejected = assert.rejects(late.setup, /setup did not finish \(not counted: 60 minutes\)/, 'the time before and after the wait still counts');
    t.mock.timers.tick(5 * 60_000);
    await rejected;
  });
});
