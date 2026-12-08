// The preflight through the command line, against a local git remote and a
// fake GitHub and Linear: the same situations as the setup scenarios, with
// the writes counted on every side.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type LogEntry } from '../linear/index.ts';
import { runCli } from '../cli.ts';
import { NO_STATE_EXIT_CODE, SETUP_FAILED_EXIT_CODE } from '../commands.ts';
import { CHECK_NAMES } from '../setup/index.ts';
import { stableId } from '../sync/stable-id.ts';
import { type FakeWorld, FAKE_APP_SLUG, GITHUB_API, LINEAR_API, fakeFetch, fakeWorld } from '../setup/test-helpers.ts';
import { PushedKey, commitIds, commitTree, commitUploads, signObservation } from '../state/index.ts';
import { IDENTITY, type Fixture, createFixture } from '../state/test-helpers.ts';
import { type RunReport } from './finish.ts';
import { INPUT_NAMES, environmentName } from './inputs.ts';

const CANARY = 'kx-5e7c0a11';
const PRE_COMMIT = `repos:
  - repo: https://github.com/example/mdbisync
    rev: 0123456789abcdef0123456789abcdef01234567
    hooks:
      - id: linear-format
  - repo: local
    hooks:
      - id: no-test-secrets
        alias: security
        name: no test secrets
        language: pygrep
        entry: 'TESTKEY-[0-9a-f]{24}'
`;

const MINI = {
  'README.md': `# Repository\n\n${CANARY}\n`,
  'loose/notes.md': `# Loose\n\n${CANARY}\n`,
  'eng/README.md': `---\nlinear-team: ENG\n---\n\n# Engineering\n\n${CANARY}\n`,
  'eng/backend/notes.md': `# Notes\n\n${CANARY}\n`,
  'eng/notes/README.md': `---\nlinear-project: Field notes\n---\n\n# Field notes\n\n${CANARY}\n`,
  'eng/notes/plan.md': `# Plan\n\n${CANARY}\n`,
  'combined/README.md': `---\nlinear-team: Docs\nlinear-project: Handbook\n---\n\n# Handbook\n\n${CANARY}\n`,
  'combined/guide.md': `# Guide\n\n${CANARY}\n`,
  '.pre-commit-config.yaml': PRE_COMMIT,
};

describe('preflight', () => {
  let fixture: Fixture;
  let cwd: string;

  before(async () => {
    fixture = await createFixture();
    await fixture.seed(MINI);
    cwd = (await fixture.clone('work')).dir;
  });
  after(() => fixture.cleanup());

  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    MDBISYNC_LINEAR_CLIENT_ID: 'client-id',
    MDBISYNC_LINEAR_CLIENT_SECRET: 'client-secret',
    MDBISYNC_LINEAR_API_URL: LINEAR_API,
    MDBISYNC_GITHUB_TOKEN: 'gh-token',
    MDBISYNC_GITHUB_API_URL: GITHUB_API,
    MDBISYNC_REPOSITORY: 'owner/repo',
    MDBISYNC_REPORT_FILE: join(fixture.root, 'report.json'),
    ...extra,
  });

  const run = async (command: string, world: FakeWorld, extra: Record<string, string> = {}) => {
    const result = await runCli([command], { env: env(extra), cwd, fetch: fakeFetch(world) });
    const report = JSON.parse(await readFile(join(fixture.root, 'report.json'), 'utf8')) as RunReport;
    assert.ok(!result.stdout.includes(CANARY) && !result.stderr.includes(CANARY), 'the output holds content');
    assert.ok(!JSON.stringify(report).includes(CANARY), 'the report holds content');
    assert.deepEqual(world.writes, [], 'the run wrote');
    return { result, report };
  };

  it('summary controls do not turn a completed dry run into a failure', async () => {
    const isolated = await createFixture();
    try {
      await isolated.seed({ ...MINI, 'eng/control\x85.md': '# Notes\n' });
      const work = (await isolated.clone('work')).dir;
      const summary = join(isolated.root, 'summary.md');
      const report = join(isolated.root, 'report.json');
      const world = fakeWorld();
      const result = await runCli(['initial-sync'], {
        cwd: work, fetch: fakeFetch(world),
        env: env({ MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_REPORT_FILE: report, GITHUB_STEP_SUMMARY: summary }),
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(await readFile(summary, 'utf8'), /control\\u0085\.md/);
      assert.doesNotMatch(await readFile(summary, 'utf8'), /\x85/);
      assert.equal((JSON.parse(await readFile(report, 'utf8')) as RunReport).exitStatus, 'success');
      assert.deepEqual(world.writes, []);
    } finally {
      await isolated.cleanup();
    }
  });

  it('L1-01: the sync without state writes nothing, asks for initial sync and talks to no service', async () => {
    const world = fakeWorld();
    const { result, report } = await run('sync', world);
    assert.equal(result.exitCode, NO_STATE_EXIT_CODE);
    assert.equal(report.code, 'initial-sync-required');
    assert.match(result.stdout, /run initial sync first/);
    assert.deepEqual(world.requests, []);
    assert.deepEqual(await fixture.remote.text(['for-each-ref', '--format=%(refname)']), 'refs/heads/main');
  });

  it('L1-02: a correct setup passes; the summary lists every item and the security hooks', async () => {
    const world = fakeWorld();
    const { result, report } = await run('initial-sync', world, { MDBISYNC_DIRECTION: 'git-to-linear' });
    assert.equal(report.ok, true);
    assert.equal(report.code, null);
    assert.deepEqual(report.setupChecks.map((check) => check.name), [...CHECK_NAMES]);
    assert.deepEqual(report.securityHooks, ['no-test-secrets']);
    assert.match(result.stdout, /\| security-hooks \| passed \| security hooks present: no-test-secrets \|/);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(world.minted, 1);
    assert.equal(world.revoked, 1);
  });

  it('lists missing projects in both initial sync dry runs without creating them', async () => {
    const world = fakeWorld();
    world.linear.projects = [];
    for (const direction of ['git-to-linear', 'linear-to-git']) {
      const { result, report } = await run('initial-sync', world, {
        MDBISYNC_DIRECTION: direction, MDBISYNC_CREATE_PROJECTS: 'true',
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /would create project "Field notes" of team "ENG"/);
      assert.match(result.stdout, /would create project "Handbook" of team "Docs"/);
      assert.deepEqual(report.summary?.projectsToCreate, [
        { name: 'Handbook', team: 'Docs' }, { name: 'Field notes', team: 'ENG' },
      ]);
    }
    assert.deepEqual(world.linear.projects, []);
  });

  it('reuses an existing project whose mapped team is beyond the first page of memberships', async () => {
    const world = fakeWorld();
    world.linear.projects[0]!.teamIds.unshift(...Array.from({ length: 50 }, (_, i) => `other-team-${i}`));
    const { result, report } = await run('initial-sync', world, { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CREATE_PROJECTS: 'true' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(report.summary?.projectsToCreate, undefined);
    assert.doesNotMatch(result.stdout, /would create project/);
  });

  it('creates a missing project in its mapped team before writing documents and reuses it on rerun', async (t) => {
    const world = fakeWorld();
    world.linear.projects[0]!.teamIds = ['team-docs'];
    const extra = { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true' };
    const off = await run('initial-sync', world, extra);
    assert.equal(off.report.code, 'annotation-target-not-found');
    const capped = await run('initial-sync', world, { ...extra, MDBISYNC_CREATE_PROJECTS: 'true', MDBISYNC_DOCUMENT_CAP: '1' });
    assert.equal(capped.report.code, 'container-cap');
    const isolated = await createFixture();
    t.after(() => isolated.cleanup());
    await isolated.seed(MINI);
    const work = (await isolated.clone('work')).dir;
    const configure = env({ ...extra, MDBISYNC_CREATE_PROJECTS: 'true' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(world) });
      assert.equal(result.exitCode, 0, result.stderr);
    }
    const project = world.linear.projects.find((entry) => entry.name === 'Field notes' && entry.teamIds.includes('team-eng'));
    assert.ok(project);
    assert.deepEqual(project.teamIds, ['team-eng']);
    assert.equal(world.writes.filter((write) => write === 'CreateProject').length, 1);
    assert.equal(world.writes[0], 'CreateProject');
    assert.ok(world.linear.documents.some((document) => document.title === 'plan' && document.projectId === project.id));
    assert.equal(world.linear.projects.length, 3);

    await isolated.seed({
      ...MINI,
      'eng/studio/README.md': '---\nlinear-project: Studio handbook\n---\n\n# Studio handbook\n',
      'eng/studio/schedule.md': '# Schedule\n',
    });
    const recurring = await runCli(['sync'], { env: configure, cwd: work, fetch: fakeFetch(world) });
    assert.equal(recurring.exitCode, 0, recurring.stderr);
    const studio = world.linear.projects.find((entry) => entry.name === 'Studio handbook');
    assert.ok(studio);
    assert.deepEqual(studio.teamIds, ['team-eng']);
    assert.ok(world.linear.documents.some((document) => document.title === 'schedule' && document.projectId === studio.id));

    studio.name = 'Workshop handbook';
    const writes = world.writes.length;
    await assert.rejects(runCli(['sync'], { env: configure, cwd: work, fetch: fakeFetch(world) }), /previously synchronized project "Studio handbook"/);
    assert.equal(world.writes.length, writes);
    const reinitialize = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(world) });
    assert.equal(reinitialize.exitCode, 0, reinitialize.stderr);
    const replacement = world.linear.projects.find((entry) => entry.name === 'Studio handbook');
    assert.ok(replacement && replacement.id !== studio.id);
    assert.equal(studio.name, 'Workshop handbook');
  });

  it('creates a missing project under a new id when its earlier project of the same name is in the trash', async (t) => {
    const world = fakeWorld();
    world.linear.projects[0]!.teamIds = ['team-docs'];
    const firstId = stableId('project', 'team-eng', 'Field notes');
    const trashed = { id: firstId, name: 'Field notes', teamIds: ['team-eng'] };
    world.linear.deletedProjects = [trashed];
    const isolated = await createFixture();
    t.after(() => isolated.cleanup());
    await isolated.seed(MINI);
    const work = (await isolated.clone('work')).dir;
    const configure = env({ MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', MDBISYNC_CREATE_PROJECTS: 'true' });
    const result = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(world) });
    assert.equal(result.exitCode, 0, result.stderr);
    const project = world.linear.projects.find((entry) => entry.name === 'Field notes' && entry.teamIds.includes('team-eng'));
    assert.equal(project?.id, stableId('project', firstId));
    assert.deepEqual(world.linear.deletedProjects, [trashed], 'the trashed project stays in the trash');
    assert.deepEqual(world.writes.filter((write) => write === 'CreateProject'), ['CreateProject', 'CreateProject']);
    assert.ok(world.linear.documents.some((document) => document.title === 'plan' && document.projectId === project.id));
  });

  it('a workspace with the leftovers of an earlier sync: the deleted project of the same name and its archived documents stay as they are', async (t) => {
    // A person deleted the projects of an earlier sync to start again: each project is in the trash, its documents
    // archived with it, under the titles the files have.
    const world = fakeWorld();
    world.linear.projects[0]!.teamIds = ['team-docs'];
    const firstId = stableId('project', 'team-eng', 'Field notes');
    world.linear.deletedProjects = [{ id: firstId, name: 'Field notes', teamIds: ['team-eng'] }];
    world.linear.documents = [
      { id: 'doc-old-plan', title: 'plan', projectId: firstId, createdAt: '2026-01-01T00:00:01Z', content: 'Old plan.', archivedAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-old-notes', title: 'backend/notes', teamId: 'team-eng', createdAt: '2026-01-01T00:00:02Z', content: 'Old notes.', trashed: true, archivedAt: '2026-01-02T00:00:00Z' },
    ];
    const leftovers = structuredClone(world.linear.documents);
    const isolated = await createFixture();
    t.after(() => isolated.cleanup());
    await isolated.seed(MINI);
    const work = (await isolated.clone('work')).dir;
    const configure = env({ MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', MDBISYNC_CREATE_PROJECTS: 'true' });
    const result = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(world) });
    assert.equal(result.exitCode, 0, result.stderr);
    const project = world.linear.projects.find((entry) => entry.name === 'Field notes' && entry.teamIds.includes('team-eng'));
    assert.ok(project !== undefined && project.id !== firstId, 'no new project for Field notes');
    for (const leftover of leftovers) assert.deepEqual(world.linear.documents.find((d) => d.id === leftover.id), leftover, `${leftover.id} changed`);
    const plans = world.linear.documents.filter((d) => d.title === 'plan' && d.archivedAt === undefined && d.trashed !== true);
    assert.deepEqual(plans.map((d) => d.projectId), [project.id], 'the plan has no live document of its own in the new project');
  });

  it('passes over a chain of trashed ids but stops on a live project of the same name holding the id', async (t) => {
    const isolated = await createFixture();
    t.after(() => isolated.cleanup());
    await isolated.seed(MINI);
    const work = (await isolated.clone('work')).dir;
    const configure = env({ MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', MDBISYNC_CREATE_PROJECTS: 'true' });
    const firstId = stableId('project', 'team-eng', 'Field notes');
    const secondId = stableId('project', firstId);

    const chain = fakeWorld();
    chain.linear.projects[0]!.teamIds = ['team-docs'];
    chain.linear.deletedProjects = [firstId, secondId].map((id) => ({ id, name: 'Field notes', teamIds: ['team-eng'] }));
    const passed = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(chain) });
    assert.equal(passed.exitCode, 0, passed.stderr);
    assert.ok(chain.linear.projects.some((entry) => entry.id === stableId('project', secondId) && entry.name === 'Field notes'));

    // A live project of the same name on the id may be this run's own landed write: it is never duplicated.
    const live = fakeWorld();
    live.linear.projects[0] = { id: firstId, name: 'Field notes', teamIds: ['team-docs'] };
    const stopped = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: fakeFetch(live) });
    assert.match(stopped.stdout, /Could not create project "Field notes"/);
    assert.deepEqual(live.writes, ['CreateProject']);
    assert.equal(live.linear.projects.filter((entry) => entry.name === 'Field notes').length, 1);
  });

  it('refuses the write when the project team is missing or the destination is ambiguous', async () => {
    const missing = fakeWorld();
    missing.linear.projects = [];
    missing.linear.teams.pop();
    const extra = { MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', MDBISYNC_CREATE_PROJECTS: 'true' };
    assert.equal((await run('initial-sync', missing, extra)).report.code, 'annotation-target-not-found');
    const ambiguous = fakeWorld();
    ambiguous.linear.projects.push({ ...ambiguous.linear.projects[0]!, id: 'project-duplicate' });
    ambiguous.linear.projects.splice(1, 1);
    assert.equal((await run('initial-sync', ambiguous, extra)).report.code, 'annotation-target-ambiguous');
  });

  for (const status of [429, 403]) it(`reports a partial project batch stopped by HTTP ${status} and resumes without duplicates`, async (t) => {
    const isolated = await createFixture();
    t.after(() => isolated.cleanup());
    await isolated.seed(MINI);
    const work = (await isolated.clone('work')).dir;
    const world = fakeWorld();
    world.linear.projects = [];
    const request = fakeFetch(world);
    let creates = 0;
    const fetch: typeof globalThis.fetch = (input, init) => {
      if (String(input) === `${LINEAR_API}/graphql` &&
          JSON.parse(String(init?.body)).operationName === 'CreateProject' && ++creates === 2) {
        return Promise.resolve(new Response('{}', { status, headers: { 'retry-after': '600' } }));
      }
      return request(input, init);
    };
    const configure = env({ MDBISYNC_DIRECTION: 'git-to-linear', MDBISYNC_CONFIRM: 'true', MDBISYNC_CREATE_PROJECTS: 'true' });
    const stopped = await runCli(['initial-sync'], { env: configure, cwd: work, fetch });
    assert.match(stopped.stdout, status === 429 ? /Stopped while creating projects/ : /Could not create project "Field notes"/);
    const report = JSON.parse(await readFile(configure.MDBISYNC_REPORT_FILE, 'utf8')) as RunReport;
    assert.equal(report.code, status === 429 ? 'stopped' : 'write-failed');
    assert.equal(report.changed, true);
    assert.deepEqual(report.writes.linear, { CreateProject: 1 });
    assert.deepEqual(world.writes, ['CreateProject']);
    const resumed = await runCli(['initial-sync'], { env: configure, cwd: work, fetch: request });
    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.equal(world.writes.filter((write) => write === 'CreateProject').length, 2);
    assert.equal(world.linear.projects.length, 2);
  });

  it('a Linear outage while minting is an error of the run, not a credential failure', async () => {
    const world = fakeWorld();
    world.linear.unavailable = true;
    await assert.rejects(runCli(['check'], { env: env(), cwd, fetch: fakeFetch(world) }), /oauth\.token: Linear refused the token request/);
    assert.deepEqual(world.writes, []);
  });

  it('emits safe complete lifecycle diagnostics from the setup caller', async () => {
    const entries: LogEntry[] = [];
    const log = (entry: LogEntry) => { entries.push(entry); };
    const world = fakeWorld();
    const request = fakeFetch(world);
    let next = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await request(input, init);
      if (String(input).startsWith(LINEAR_API)) {
        response.headers.set('x-request-id', `setup-request-${++next}`);
        response.headers.set('x-ratelimit-requests-limit', '5000');
        response.headers.set('x-ratelimit-requests-remaining', '4500');
        response.headers.set('set-cookie', 'private-cookie-canary');
      }
      return response;
    };
    const result = await runCli(['check'], { env: env(), cwd, fetch, log });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(entries.map(e => e.operation), ['oauth.token', 'SetupTargets', 'oauth.revoke']);
    for (const [index, entry] of entries.entries()) {
      assert.equal(entry.status, 200);
      assert.equal(entry.requestId, `setup-request-${index + 1}`);
      assert.equal(entry.grantType, 'client_credentials');
      assert.deepEqual(entry.requestedScopes, ['read', 'write']);
      assert.deepEqual(entry.returnedScopes, ['read', 'write']);
      assert.equal(new Date(entry.startedAt).toISOString(), entry.startedAt);
      assert.equal(new Date(entry.finishedAt).toISOString(), entry.finishedAt);
      assert.equal(entry.rateLimitHeaders['x-ratelimit-requests-remaining'], '4500');
    }
    assert.equal(entries.at(-1)?.revocationConfirmed, true);
    for (const secret of ['client-id', 'client-secret', 'fake-token', 'gh-token', 'private-cookie-canary', CANARY, 'Field notes', 'Handbook', 'team-eng', 'project-api']) {
      assert.ok(!JSON.stringify(entries).includes(secret), secret);
    }
    assert.deepEqual(world.writes, []);
    assert.equal(world.revoked, 1);
  });

  it('passes the setup check when another run of the same Linear app revoked the shared token', async () => {
    const entries: LogEntry[] = [];
    const world = fakeWorld();
    const request = fakeFetch(world);
    // Linear hands both runs `fake-token`; the other run ends and revokes it before this run's first read.
    let ended = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `${LINEAR_API}/oauth/token` && ended) {
        world.minted += 1;
        return Response.json({ access_token: 'fresh-token', expires_in: 3600, scope: 'read write' });
      }
      if (url === `${LINEAR_API}/graphql` && new Headers(init?.headers).get('authorization') === 'Bearer fake-token') {
        ended = true;
        return Response.json({ errors: [{ message: 'Authentication required', extensions: { code: 'AUTHENTICATION_ERROR' } }] }, { status: 401 });
      }
      return request(input, init);
    };
    const result = await runCli(['check'], { env: env(), cwd, fetch, log: (entry: LogEntry) => { entries.push(entry); } });
    assert.equal(result.exitCode, 0, result.stdout);
    assert.deepEqual(entries.map(e => [e.operation, e.status]), [['oauth.token', 200], ['SetupTargets', 401], ['oauth.token', 200], ['SetupTargets', 200], ['oauth.revoke', 200]]);
    assert.equal(world.minted, 2);
    assert.equal(world.revoked, 1);
  });

  it('emits the rejected mint even when setup returns a credential failure', async () => {
    const entries: LogEntry[] = [];
    const log = (entry: LogEntry) => { entries.push(entry); };
    const world = fakeWorld();
    world.linear.credentialsValid = false;
    const result = await runCli(['check'], { env: env(), cwd, fetch: fakeFetch(world), log });
    assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.operation, 'oauth.token');
    assert.equal(entries[0]?.status, 401);
    assert.deepEqual(entries[0]?.errorCodes, ['invalid_client']);
    assert.equal(world.minted, 0);
    assert.equal(world.revoked, 0);
  });

  it('retains query and failed-revocation diagnostics when setup throws', async () => {
    const entries: LogEntry[] = [];
    const log = (entry: LogEntry) => { entries.push(entry); };
    const world = fakeWorld();
    const request = fakeFetch(world);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `${LINEAR_API}/graphql`) return new Response(JSON.stringify({ errors: [{ message: 'Entity not found: User', extensions: { code: 'INPUT_ERROR' } }] }), { status: 400, headers: { 'x-request-id': 'setup-query-failed' } });
      if (url === `${LINEAR_API}/oauth/revoke`) return new Response('{}', { status: 401, headers: { 'x-request-id': 'setup-revoke-failed' } });
      return request(input, init);
    };
    const warnings: string[] = [];
    await assert.rejects(runCli(['check'], { env: env(), cwd, fetch, log, warn: message => { warnings.push(message); } }), (error: Error) => /^SetupTargets: Linear error INPUT_ERROR \(HTTP 400, request setup-query-failed\)$/.test(error.message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /token could not be revoked/);
    assert.deepEqual(entries.map(e => [e.operation, e.status]), [['oauth.token', 200], ['SetupTargets', 400], ['oauth.revoke', 401]]);
    assert.equal(entries[1]?.requestId, 'setup-query-failed');
    assert.deepEqual(entries[1]?.errorCodes, ['INPUT_ERROR']);
    assert.equal(entries[2]?.requestId, 'setup-revoke-failed');
    assert.equal(entries[2]?.revocationConfirmed, false);
    assert.deepEqual(world.writes, []);
  });

  for (const [entry, action] of [['../cli.ts', false], ['../../dist/cli.js', false], ['../action/main.ts', true], ['../../dist/action-main.js', true]] as const) {
    it(`the entry process retains diagnostics and cleanup warnings on failure (${entry})`, async () => {
      const injection = join(fixture.root, 'setup-fake-fetch.mjs');
      const helpers = new URL('../setup/test-helpers.ts', import.meta.url).href;
      await writeFile(injection, `
        import { fakeFetch, fakeWorld } from ${JSON.stringify(helpers)};
        const original = fakeFetch(fakeWorld());
        globalThis.fetch = async (input, init) => {
          if (String(input).endsWith('/graphql')) return new Response(JSON.stringify({ errors: [{ message: 'Entity not found: User', extensions: { code: 'INPUT_ERROR' } }] }), { status: 400 });
          if (String(input).endsWith('/oauth/revoke')) return new Response('{}', { status: 401 });
          return original(input, init);
        };
      `);
      await writeFile(join(fixture.root, 'action-state'), '');
      const fakeEnv: Record<string, string> = env();
      const actionEnv = { ...Object.fromEntries(INPUT_NAMES.map(name => [`INPUT_${name.toUpperCase()}`, fakeEnv[environmentName(name)] ?? ''])), 'INPUT_APP-SLUG': FAKE_APP_SLUG };
      const child = spawnSync(process.execPath, ['--import', injection, fileURLToPath(new URL(entry, import.meta.url)), 'check'], {
        cwd, env: action ? { ...fakeEnv, ...actionEnv, INPUT_OPERATION: 'initial-sync', INPUT_DIRECTION: 'git-to-linear', GITHUB_WORKSPACE: cwd, GITHUB_OUTPUT: '', GITHUB_STATE: join(fixture.root, 'action-state'), GITHUB_STEP_SUMMARY: '' } : fakeEnv,
        encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(child.status, 1, child.stderr);
      const stream = action ? child.stdout : child.stderr;
      const lines = stream.trim().split('\n');
      const events = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line) as LogEntry);
      assert.deepEqual(events.map(e => [e.operation, e.status]), [['oauth.token', 200], ['SetupTargets', 400], ['oauth.revoke', 401]]);
      const warning = lines.findIndex(line => line.startsWith(action ? '::warning' : 'warning:'));
      const primary = lines.findIndex(line => line.startsWith(action ? '::error' : 'error:'));
      assert.ok(warning >= 0 && primary > warning, child.stderr);
      assert.match(lines[warning]!, /token could not be revoked/);
      assert.match(lines[primary]!, /SetupTargets: Linear error INPUT_ERROR \(HTTP 400, request unknown\)$/);
      assert.ok(!`${child.stdout}${child.stderr}`.includes('Entity not found'), "Linear's own text is not printed");
      // The runner consumes mask commands; it never logs them.
      const logged = `${child.stdout.replace(/^::add-mask::.*$/gm, '')}${child.stderr}`;
      for (const secret of ['client-id', 'client-secret', 'fake-token', 'gh-token', CANARY]) assert.ok(!logged.includes(secret), secret);
    });
  }

  it('the programmatic CLI does not write diagnostic events to the global console', async (t) => {
    const consoleError = t.mock.method(console, 'error', () => {});
    const { result } = await run('check', fakeWorld());
    assert.equal(result.exitCode, 0);
    assert.equal(consoleError.mock.callCount(), 0);
  });

  it('check passes with exit code 0', async () => {
    const { result } = await run('check', fakeWorld());
    assert.equal(result.exitCode, 0);
  });

  describe('with sync state', () => {
    before(async () => {
      // Any commit stands in for the recorded state: the preflight only needs the ref. The map and the cache are
      // empty, as an initial sync of no documents records them; a missing one would be recovered as lost.
      await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', 'refs/heads/main']);
      await fixture.remote.run(['update-ref', 'refs/mdbisync/ids', await commitIds(fixture.remote, null, new Map(), IDENTITY)]);
      await fixture.remote.run(['update-ref', 'refs/mdbisync/uploads', await commitUploads(fixture.remote, null, new Map(), IDENTITY, new PushedKey('client-secret', 'owner/repo'))]);
    });

    const cases: Array<[string, (world: FakeWorld) => void, string, RegExp]> = [
      ['L5-01 bad Linear credentials', (world) => (world.linear.credentialsValid = false), 'linear-credential-failed', /client credentials/],
      ['L5-02 GitHub App without contents:write', (world) => world.github.missing.add('contents:write'), 'missing-permission', /lacks contents:write/],
      ['L5-03 merge commits not allowed', (world) => (world.github.allowMergeCommit = false), 'merge-commits-required', /merge commits are not allowed/],
      ['L5-05 annotated team missing', (world) => (world.linear.teams = world.linear.teams.filter((team) => team.key !== 'ENG')), 'annotation-target-not-found', /team "ENG"/],
      ['L5-05 annotated project renamed', (world) => ((world.linear.projects[1] as { name: string }).name = 'Guide'), 'annotation-target-not-found', /project "Handbook"/],
    ];
    for (const [label, change, code, named] of cases) {
      it(`${label}: stops before any write and names it`, async () => {
        const world = fakeWorld();
        change(world);
        const { result, report } = await run('sync', world);
        assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
        assert.equal(report.code, code);
        assert.ok(report.setupChecks.some((check) => check.state === 'failed' && named.test(check.detail)), JSON.stringify(report.setupChecks));
        // It did not look at the files, so it says neither that none are left out nor how it names them.
        assert.equal(report.leftOutRules, null);
        assert.equal(report.paths, null);
        // The run's own error line names what failed too: the job summary is not always at hand.
        const line = result.stderr.split('\n').find((text) => text.startsWith('sync: stopped before any write')) ?? '';
        assert.ok(line.startsWith(`sync: stopped before any write (${code}): `), result.stderr);
        assert.match(line, named);
        assert.equal(world.minted, world.revoked, 'a minted token was not revoked');
      });
    }

    for (const field of ['Document.team', 'DocumentFilter.team', 'DocumentCreateInput.teamId', 'DocumentUpdateInput.teamId', 'Document.parentDocument', 'DocumentCreateInput.parentDocumentId', 'DocumentUpdateInput.parentDocumentId'] as const) {
      it(`stops before writing when Linear removes ${field}`, async () => {
        const world = fakeWorld();
        world.linear.missingDocumentField = field;
        const { result, report } = await run('sync', world);
        assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
        assert.equal(report.code, 'linear-document-schema-unsupported');
        assert.ok(result.stderr.includes(`sync: stopped before any write (linear-document-schema-unsupported): Linear no longer accepts ${field}`), result.stderr);
        assert.deepEqual(report.writes, { linear: {}, git: {}, pullRequests: {} });
        assert.equal(world.minted, world.revoked);
      });
    }

    it('L5-04 no Linear-format hook: stops before any write and names it', async () => {
      const hookless = PRE_COMMIT.slice(PRE_COMMIT.indexOf('  - repo: local'));
      assert.ok(!hookless.includes('linear-format'));
      await fixture.seed({ '.pre-commit-config.yaml': `repos:\n${hookless}` });
      try {
        const world = fakeWorld();
        const result = await runCli(['sync'], { env: env(), cwd, fetch: fakeFetch(world) });
        const report = JSON.parse(await readFile(join(fixture.root, 'report.json'), 'utf8')) as RunReport;
        assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
        assert.equal(report.code, 'linear-format-hook-required');
        assert.ok(report.setupChecks.some((check) => check.name === 'linear-format-hook' && check.state === 'failed' && /no linear-format hook/.test(check.detail)));
        assert.match(result.stderr, /sync: stopped before any write \(linear-format-hook-required\): .*no linear-format hook/);
        assert.deepEqual(world.writes, []);
      } finally {
        await fixture.seed({ '.pre-commit-config.yaml': PRE_COMMIT });
      }
    });

    it('a correct setup lets the sync past the preflight; with the state at the tracked branch it has nothing to do', async () => {
      // Earlier cases commit to the tracked branch; the state takes it in again.
      await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', 'refs/heads/main']);
      const { result, report } = await run('sync', fakeWorld());
      assert.equal(report.ok, true);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(report.complete, true);
      assert.equal(report.changed, false);
      assert.match(result.stdout, /nothing to write/);
    });

    it('a commit someone else pushed to the linear state ref stops the sync before it talks to any service', async () => {
      const main = await fixture.remote.text(['rev-parse', 'refs/heads/main']);
      const key = new PushedKey('client-secret', 'owner/repo');
      const forged = await commitTree(fixture.remote, { parents: [main], base: main, changes: new Map([['eng/x.md', '# X\n\nplanted\n']]), message: 'Capture Linear changes', identity: IDENTITY });
      // The sync's own signature, copied from a commit it wrote, does not cover another tree.
      const signed = await commitTree(fixture.remote, { parents: [main], base: main, changes: new Map([['eng/x.md', '# X\n']]), message: 'Capture Linear changes', identity: IDENTITY, sign: signObservation(key) });
      const copied = await fixture.remote.text(['commit-tree', (await fixture.remote.text(['rev-parse', `${forged}^{tree}`])), '-p', main, '-m', (await fixture.remote.text(['show', '-s', '--format=%B', signed]))], { env: { GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email } });
      try {
        for (const tip of [forged, copied]) {
          await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', tip]);
          const world = fakeWorld();
          const { result, report } = await run('sync', world);
          assert.equal(result.exitCode, NO_STATE_EXIT_CODE);
          assert.equal(report.code, 'initial-sync-required');
          assert.match(result.stdout, /refs\/mdbisync\/linear is at a commit the sync did not sign/);
          assert.deepEqual(world.requests, []);
          assert.equal(await fixture.remote.text(['rev-parse', 'refs/mdbisync/linear']), tip);
          assert.equal((await fixture.remote.run(['rev-parse', '--verify', '--quiet', 'refs/heads/mdbisync/linear'], { okCodes: [0, 1] })).code, 1);
        }
      } finally {
        await fixture.remote.run(['update-ref', 'refs/mdbisync/linear', 'refs/heads/main']);
      }
    });

    /** The fake world with every Linear query's operation name recorded. */
    const counted = (change: (world: FakeWorld) => void) => {
      const world = fakeWorld();
      change(world);
      const operations: string[] = [];
      world.linear.beforeQuery = (operation) => operations.push(operation);
      return { world, operations };
    };

    it('a token that once sees no team is asked again, and the sync goes on when it then sees them', async () => {
      const { world, operations } = counted((world) => (world.linear.teamsHidden = 1));
      const { result, report } = await run('sync', world);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(report.ok, true);
      assert.match(result.stdout, /nothing to write/);
      assert.equal(operations.filter((operation) => operation === 'SetupTargets').length, 2);
    });

    it('a token that sees no team in two lookups stops the sync and says the app sees no team, not that every team is missing', async () => {
      const { world, operations } = counted((world) => (world.linear.teamsHidden = Infinity));
      const { result, report } = await run('sync', world);
      assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
      assert.equal(report.code, 'linear-teams-not-visible');
      assert.equal(operations.filter((operation) => operation === 'SetupTargets').length, 2);
      const detail = report.setupChecks.find((check) => check.name === 'annotation-targets')?.detail ?? '';
      assert.match(detail, /the Linear app saw no team in two lookups/);
      assert.match(detail, /"Docs", "ENG"/);
      assert.match(detail, /check the app's team access in Linear/);
      assert.doesNotMatch(detail, /not found in Linear/);
      assert.match(result.stderr, /sync: stopped before any write \(linear-teams-not-visible\): the Linear app saw no team/);
      assert.equal(world.minted, world.revoked, 'a minted token was not revoked');
    });

    it('when the token sees teams but none of the annotated ones, the teams are named as not found', async () => {
      const { world, operations } = counted((world) => (world.linear.teams = [{ id: 'team-other', key: 'OPS', name: 'Operations' }]));
      const { result, report } = await run('sync', world);
      assert.equal(result.exitCode, SETUP_FAILED_EXIT_CODE);
      assert.equal(report.code, 'annotation-target-not-found');
      assert.equal(operations.filter((operation) => operation === 'SetupTargets').length, 1, 'a token that sees teams is asked once');
      assert.match(result.stderr, /not found in Linear: team "Docs", team "ENG"/);
    });
  });
});
