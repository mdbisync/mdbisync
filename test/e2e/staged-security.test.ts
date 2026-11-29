// End to end against the fake GitHub and Linear worlds: the security hooks
// in a step of their own. Each step of the sync job runs as its own process,
// with the environment the runner would give it: the action's `stage` and
// `apply` steps get the Linear secret and the App token as inputs, the hooks
// step gets only a hook key. A canary hook looks for those secrets, and for
// the run's Linear tokens, in every process it can read under /proc.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lintInTree } from '../../src/format/index.ts';
import { loadMapping } from '../../src/mapping/index.ts';
import { type FakeWorld, FAKE_APP_SLUG, GITHUB_API, LINEAR_API, fakeFetch, fakeWorld, touch } from '../../src/setup/test-helpers.ts';
import { Git, PushedKey, commitIds, commitTree, commitUploads, fetchState, pushAtomic, resolveStateConfig, stateRef, listTree, readBlobs } from '../../src/state/index.ts';
import { type Fixture, IDENTITY, createFixture } from '../../src/state/test-helpers.ts';
import { STAGE_FOLDER } from '../../src/sync/staged.ts';
import { canaryNameLeaks } from './harness/security-canary.ts';
import { MARKS } from '../../src/sync/marks.ts';
import { readCaptureCheckpoints } from '../../src/sync/recorded.ts';

const MAIN = fileURLToPath(new URL('../../src/action/main.ts', import.meta.url));
const linux = process.platform === 'linux' && existsSync('/proc/self/environ');

interface Canary {
  keys: string[];
  hookKey: string | null;
  found: string[];
  read: number;
}

interface Step {
  status: number;
  stdout: string;
  outputs: Record<string, string>;
}

describe('security hooks in a step of their own', { skip: linux ? false : 'needs /proc' }, () => {
  const config = resolveStateConfig({});
  // Every secret of the run starts with the marker, so the canary can find them without being told them.
  const marker = `mdbx${randomBytes(6).toString('hex')}x`;
  const clientSecret = `${marker}linear-client-secret`;
  const appToken = `${marker}app-token`;
  const hookKey = 'hook-key-value';
  let fixture: Fixture;
  let world: FakeWorld;
  let server: Server;
  let bridge: string;
  let home: string;
  let workspace: string;
  let runnerTemp: string;
  let minted: string[];
  /** Every request that reaches Linear's API, by operation, in order. */
  let linearRequests: string[];

  beforeEach(async () => {
    fixture = await createFixture();
    home = join(fixture.root, 'home');
    runnerTemp = join(fixture.root, 'runner-temp');
    await mkdir(home);
    await mkdir(runnerTemp);
    // The required Linear-format hook comes from a repository of its own, as in a deployment.
    const hooksRepo = join(fixture.root, 'format-hook');
    await mkdir(hooksRepo);
    const hooks = new Git(hooksRepo, { GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email });
    await hooks.run(['init', '--quiet', '--initial-branch=main']);
    await writeFile(join(hooksRepo, '.pre-commit-hooks.yaml'), '- id: linear-format\n  name: Linear format\n  entry: "true"\n  language: system\n');
    await hooks.run(['add', '--all']);
    await hooks.run(['commit', '--quiet', '-m', 'Hook']);
    const rev = await hooks.text(['rev-parse', 'HEAD']);
    await fixture.seed({
      'docs/README.md': '---\nlinear-team: ENG\nlinear-project: Field notes\n---\n\n# Notes\n',
      'docs/plan.md': '---\ncategory: work\n---\n\nOriginal.\n',
      '.pre-commit-config.yaml': `repos:
  - repo: ${hooksRepo}
    rev: ${rev}
    hooks:
      - id: linear-format
  - repo: local
    hooks:
      - id: canary
        alias: security
        name: Canary
        entry: node canary.mjs
        language: system
        stages: [pre-commit]
`,
      'canary.mjs': `import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const secret = new RegExp(${JSON.stringify(marker)} + '[0-9a-z-]*', 'g');
const found = new Set();
let read = 0;
for (const pid of readdirSync('/proc')) {
  if (!/^[0-9]+$/.test(pid)) continue;
  for (const name of ['environ', 'cmdline']) {
    let text;
    try { text = readFileSync('/proc/' + pid + '/' + name, 'latin1'); } catch { continue; }
    read += 1;
    for (const match of text.matchAll(secret)) found.add(match[0]);
  }
}
appendFileSync(join(process.env.HOME, 'canary.jsonl'), JSON.stringify({ keys: Object.keys(process.env).sort(), hookKey: process.env.CANARY_HOOK_KEY ?? null, found: [...found], read }) + '\\n');
for (const file of process.argv.slice(2)) {
  if (readFileSync(file, 'utf8').includes('private-' + 'canary')) { console.log(file + ':1: found'); process.exitCode = 1; }
}
`,
    });

    // The sync's state, as an initial sync leaves it.
    const setup = await fixture.clone('setup');
    const fetched = await fetchState(setup, config);
    await loadMapping(setup, fetched.tracked);
    const initial = {
      linear: await commitTree(setup, { parents: [fetched.tracked], base: fetched.tracked, changes: new Map(), message: 'Initial state', identity: IDENTITY }),
      ids: await commitIds(setup, null, new Map([['docs/plan.md', { id: 'plan' }]]), IDENTITY),
      uploads: await commitUploads(setup, null, new Map(), IDENTITY, new PushedKey('client-secret', 'owner/repo')),
    };
    const pushed = await pushAtomic(setup, config, Object.entries(initial).map(([store, next]) => ({ ref: stateRef(config, store as 'ids' | 'linear' | 'uploads'), expected: null, next })));
    assert.equal(pushed.ok, true);
    workspace = (await fixture.clone('workspace')).dir;

    world = fakeWorld();
    world.linear.documents.push({ id: 'plan', title: 'plan', content: 'Original.\n', projectId: 'project-api', createdAt: '2026-01-01T00:00:00Z' });
    // The fake worlds over HTTP, so the steps can run as processes of their own. Each Linear token is a secret of the run.
    minted = [];
    linearRequests = [];
    const answer = fakeFetch(world);
    server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const [, service, ...rest] = (request.url ?? '/').split('/');
        const target = `${service === 'linear' ? LINEAR_API : GITHUB_API}/${rest.join('/')}`;
        if (service === 'linear') linearRequests.push(rest.join('/') === 'graphql' ? (JSON.parse(body.toString('utf8')) as { operationName: string }).operationName : rest.join('/'));
        const headers = Object.fromEntries(Object.entries(request.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        const reply = await answer(target, { method: request.method ?? 'GET', headers, ...(body.length > 0 ? { body: body.toString('utf8') } : {}) });
        let text = Buffer.from(await reply.arrayBuffer());
        if (target === `${LINEAR_API}/oauth/token` && reply.ok) {
          const token = `${marker}linear-token-${minted.length}`;
          minted.push(token);
          text = Buffer.from(text.toString('utf8').replace('"fake-token"', JSON.stringify(token)));
        }
        response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' });
        response.end(text);
      })().catch((error: unknown) => {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    bridge = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fixture.cleanup();
  });

  /** The environment every step of the job gets from the runner. */
  const runnerEnv = async (name: string) => {
    const files = { GITHUB_OUTPUT: join(fixture.root, `${name}.output`), GITHUB_STATE: join(fixture.root, `${name}.state`) };
    for (const file of Object.values(files)) await writeFile(file, '');
    return { PATH: process.env['PATH'] ?? '', HOME: home, LANG: 'C.UTF-8', GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: '', ...files };
  };

  const runProcess = (command: string, args: string[], env: Record<string, string>) =>
    new Promise<{ status: number; stdout: string }>((resolve, reject) => {
      const child = spawn(command, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => resolve({ status: code ?? -1, stdout }));
    });

  const outputsOf = async (file: string) => {
    const outputs: Record<string, string> = {};
    for (const match of (await readFile(file, 'utf8')).matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) outputs[match[1] as string] = match[3] as string;
    return outputs;
  };

  /** One `uses:` step of the action, its inputs as the runner gives them. */
  const action = async (name: string, inputs: Record<string, string>, runner: Record<string, string> = {}): Promise<Step> => {
    const env: Record<string, string> = { ...(await runnerEnv(name)), ...runner };
    const given = {
      'linear-client-id': 'client',
      'linear-client-secret': clientSecret,
      'linear-api-url': `${bridge}/linear`,
      'github-token': appToken,
      'app-slug': FAKE_APP_SLUG,
      'github-api-url': `${bridge}/github`,
      'merge-grace-seconds': '0',
      repository: 'owner/repo',
      'report-file': join(fixture.root, `${name}-report`, 'report.json'),
      ...inputs,
    };
    for (const [input, value] of Object.entries(given)) env[`INPUT_${input.toUpperCase()}`] = value;
    const { status, stdout } = await runProcess(process.execPath, [MAIN], env);
    return { status, stdout, outputs: await outputsOf(env['GITHUB_OUTPUT'] as string) };
  };

  /** The hooks step: a plain `run:` step with the stage step's command and a hook key. */
  const hooksStep = async (stage: Step): Promise<Step> => {
    const env = { ...(await runnerEnv('hooks')), CANARY_HOOK_KEY: hookKey };
    const { status, stdout } = await runProcess(stage.outputs['node'] as string, [stage.outputs['hooks'] as string], env);
    return { status, stdout, outputs: {} };
  };

  const report = async (name: string) => JSON.parse(await readFile(join(fixture.root, `${name}-report`, 'report.json'), 'utf8')) as { capture: { leftOut: Array<{ id: string; rule: string }>; blocked: Array<{ id: string; path: string }> } };
  const canaries = async (): Promise<Canary[]> => {
    const text = await readFile(join(home, 'canary.jsonl'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Canary);
  };
  const remoteRefs = async () => (await fixture.remote.run(['for-each-ref', '--format=%(refname) %(objectname)'])).stdout.toString('utf8');
  const remoteText = async (path: string) => (await fixture.remote.run(['show', `${stateRef(config, 'linear')}:${path}`])).stdout.toString('utf8');
  /** Whether any object of the remote holds the text, reachable or not. */
  const remoteHolds = async (text: string) => (await fixture.remote.run(['cat-file', '--batch-all-objects', '--batch'])).stdout.toString('utf8').includes(text);
  /** An edit typed in Linear, stored as Linear stores it: without a final newline. */
  const edit = (content: string) => {
    const document = world.linear.documents[0]!;
    document.content = content.replace(/\n+$/, '');
    touch(document);
  };

  it('the canary sees its hook key and none of the run\'s secrets, and the change goes through', async () => {
    edit('Edited in Linear.\n');
    const refs = await remoteRefs();
    const stage = await action('stage', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    assert.equal(stage.outputs['node'], process.execPath);
    assert.ok(existsSync(stage.outputs['hooks'] as string));
    // Staging writes nothing: no ref moves, nothing is written to Linear or GitHub, and its token is revoked.
    assert.equal(await remoteRefs(), refs);
    assert.deepEqual(world.writes, []);
    assert.equal(world.linear.writes.count, 0);
    assert.deepEqual([world.minted, world.revoked], [1, 1]);
    assert.ok(!stage.stdout.includes('Edited in Linear'));

    const hooks = await hooksStep(stage);
    assert.equal(hooks.status, 0, hooks.stdout);
    assert.match(hooks.stdout, /Security hooks: staged sets checked 1, with findings 0, without an answer 0\./);
    const [canary, ...more] = await canaries();
    assert.ok(canary !== undefined, 'the canary hook did not run');
    for (const seen of [canary, ...more]) {
      assert.equal(seen.hookKey, hookKey);
      assert.ok(seen.read > 2, 'the canary could not read /proc');
      assert.deepEqual(seen.found, [], 'the hook saw a secret of the run');
      assert.deepEqual(seen.keys.filter(canaryNameLeaks), []);
    }

    const apply = await action('apply', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nEdited in Linear.');
    assert.deepEqual((await report('apply')).capture.leftOut, []);
    // The staged content is gone from the runner's disk.
    assert.equal(existsSync(join(runnerTemp, STAGE_FOLDER)), false);
    assert.equal((await canaries()).length, 1 + more.length, 'a hook ran in the apply step');
    // The apply step took the stage step's reads and had nothing to write to Linear: it needed no token of its own.
    assert.ok(minted.length === 1 && world.revoked === 1);
  });

  /** One staged run: the stage step, the hooks step and the apply step; the Linear requests of each action step. */
  const stagedRun = async (name: string) => {
    const before = linearRequests.length;
    const stage = await action(`${name}-stage`, { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    const staged = linearRequests.slice(before);
    assert.equal((await hooksStep(stage)).status, 0);
    const between = linearRequests.length;
    const apply = await action(`${name}-apply`, { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    return { stage: staged, apply: linearRequests.slice(between) };
  };
  /** The documents written to Linear so far, counted as I9 counts them. */
  const written = () => world.writes.filter((operation) => /document(Create|Update)|(Create|Update)Document/i.test(operation)).length;

  it('staged image repairs keep the observation and propose a lint-clean link version', async () => {
    Object.assign(world.linear.documents[0]!, {icon:'Fire', color:'#123456'});
    const images = [
      '![Image](https://example.com/a.png)',
      '![Image](http://example.com/a.png)',
      '![Image](data:image/png;base64,AAAA)',
      '![Image](relative.png)',
      '![Image](/absolute.png)',
      '![Image]()',
      '![Image][asset]',
      '[![Image](https://example.com/a.png)](https://example.com)',
    ];
    const original = images.join('\n\n') + '\n\n[asset]: relative.png';
    // `fix` would drop the empty paragraphs and make the reference inline: another document to the sync, so the
    // repair keeps this form (without a final newline, as Linear stores the text it repairs).
    const repaired = [
      '[Image](<https://example.com/a.png>)',
      '[Image](<http://example.com/a.png>)',
      '',
      '[Image](<relative.png>)',
      '[Image](</absolute.png>)',
      '',
      '[Image](<relative.png>)',
      '[Image](https://example.com)',
    ].join('\n\n') + '\n\n[asset]: relative.png';
    edit(original);
    const before = written();
    await stagedRun('images');
    assert.deepEqual((await report('images-apply')).capture.blocked, []);
    assert.deepEqual((await report('images-apply')).capture.leftOut, []);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\n' + original);
    assert.equal(world.linear.documents[0]!.content, original, 'a proposal must not write the repair before merge');
    assert.equal(written(), before);
    assert.deepEqual([world.linear.documents[0]!.icon, world.linear.documents[0]!.color], ['Fire', '#123456']);
    assert.equal(world.linear.comments.size, 0);
    const branch = 'refs/heads/mdbisync/linear';
    const proposed = (await fixture.remote.run(['show', `${branch}:docs/plan.md`])).stdout.toString('utf8');
    assert.equal(proposed, '---\ncategory: work\n---\n\n' + repaired);
    const description = world.github.pullRequests[0]!.body!;
    for (let index = 0; index < images.length; index++) assert.ok(description.includes(`image ${index + 1} of 8 (line ${index * 2 + 1})`));
    assert.equal((description.match(/image \d of 8 \(line/g) ?? []).length, 8);
    const tree = await listTree(fixture.remote, branch);
    const files = new Set(tree.map(({path}) => path));
    const markdown = tree.filter(({path}) => path.endsWith('.md'));
    const blobs = await readBlobs(fixture.remote, markdown.map(({oid}) => oid));
    for (const {path, oid} of markdown) assert.deepEqual(lintInTree(path, blobs.get(oid)!.toString(), files), []);
  });

  it('staged file-link rejection preserves a lint-clean tree and keeps its notice open after correction', async () => {
    Object.assign(world.linear.documents[0]!, {icon:'Fire', color:'#123456'});
    const links = ['[File](relative.png)', '[File](other.png)'];
    edit(links.join('\n\n') + '\n');
    await stagedRun('files');
    assert.deepEqual((await report('files-apply')).capture.blocked.map(({id}) => id), ['plan']);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nOriginal.\n');
    assert.deepEqual({icon: world.linear.documents[0]!.icon, color: world.linear.documents[0]!.color}, MARKS.blocked);
    const notice = [...world.linear.comments.values()][0]!;
    assert.equal(world.linear.comments.size, 1);
    assert.equal(notice.body, 'Some files in this document cannot be synchronized. Fix the listed files and sync again.\n\n' + links.map((_, index) => `- File ${index + 1} of 2 (line ${index * 2 + 1}): not uploaded to this workspace. Upload the file instead of linking to it.`).join('\n'));
    await stagedRun('files-again');
    assert.equal(world.linear.comments.size, 1);
    edit('[Site](https://example.com/a.png)\n');
    await stagedRun('files-fixed');
    assert.equal((await report('files-fixed-apply')).capture.blocked.length, 0);
    assert.notEqual(notice.resolved, true);
    assert.equal(world.linear.comments.size, 1);
    assert.equal(world.linear.documents[0]!.icon, 'Fire');
    assert.equal(world.linear.documents[0]!.color, '#123456');
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\n[Site](<https://example.com/a.png>)');
    const tree = await listTree(fixture.remote, stateRef(config, 'linear'));
    const files = new Set(tree.map(({path}) => path));
    const markdown = tree.filter(({path}) => path.endsWith('.md'));
    const blobs = await readBlobs(fixture.remote, markdown.map(({oid}) => oid));
    for (const {path, oid} of markdown) assert.deepEqual(lintInTree(path, blobs.get(oid)!.toString(), files), []);
  });

  it('a staged run reads Linear once: the apply step answers its reads from the stage step, within I9', async () => {
    edit('Edited in Linear.\n');
    const run = await stagedRun('edit');
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nEdited in Linear.');
    // The apply step has nothing to write to Linear: every read it needs, the stage step made.
    assert.deepEqual(run.apply, []);
    const total = run.stage.length + run.apply.length;
    assert.ok(total <= 1.5 * written() + 5, `${total} Linear requests for ${written()} written documents in one run: ${[...run.stage, '|', ...run.apply].join(', ')}`);
    // The record of the reads holds document content: the apply step removes it with the rest of the folder.
    assert.equal(existsSync(join(runnerTemp, STAGE_FOLDER)), false);
  });

  it('a staged run that changes nothing makes at most 5 Linear requests', async () => {
    const run = await stagedRun('settled');
    assert.deepEqual(run.apply, []);
    assert.ok(run.stage.length <= 5, run.stage.join(', '));
    assert.deepEqual([world.minted, world.revoked], [1, 1]);
  });

  it('upgrades unsigned capture checkpoints in a staged sync', async () => {
    const time = '2026-01-01T00:00:00.000Z';
    const ref = stateRef(config, 'ids');
    const parent = await fixture.remote.revParse(ref);
    const key = new PushedKey(clientSecret, 'owner/repo');
    const path = 'docs/plan.md';
    const digest = 'a'.repeat(64);
    const blob = await fixture.remote.revParse(`${stateRef(config, 'linear')}:${path}`);
    const ids = new Map([[path, {id: 'plan', observedDigest: digest, observedMac: key.observedMac(path, 'plan', blob, digest)}]]);
    const legacy = await commitIds(fixture.remote, parent, ids, IDENTITY, {
      message: `Record document ids\n\nDocument-recorded: plan ${time}`,
    });
    await fixture.remote.run(['update-ref', ref, legacy, parent]);

    const run = await stagedRun('checkpoint-upgrade');
    assert.ok(run.stage.includes('GetDocuments'));
    assert.deepEqual(run.apply, []);
    const head = await fixture.remote.revParse(ref);
    const checkpoints = await readCaptureCheckpoints(fixture.remote, head, await fixture.remote.revParse(stateRef(config, 'linear')), key);
    assert.equal(checkpoints.cursor, time);
  });

  it('control: hooks run inside the action\'s own step can read its secrets through /proc', async () => {
    edit('Edited in Linear.\n');
    const sync = await action('sync', { operation: 'sync' });
    assert.equal(sync.status, 0, sync.stdout);
    const found = new Set((await canaries()).flatMap((seen) => seen.found));
    assert.ok(found.has(clientSecret), 'the canary did not find the Linear client secret');
    assert.ok(found.has(appToken), 'the canary did not find the App token');
  });

  it('a change in Linear after the stage step waits for the next run; the apply step pushes what the hooks saw', async () => {
    edit('Seen by the hooks.\n');
    const stage = await action('stage', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal((await hooksStep(stage)).status, 0);
    // Linear changes the document after the hooks ran.
    edit('Unseen secret-like edit.\n');
    const apply = await action('apply', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.deepEqual((await report('apply')).capture.leftOut, []);
    assert.equal(await remoteHolds('Unseen secret-like edit'), false);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nSeen by the hooks.');
    // Linear's newer text stays: nothing from the run's git side was written over it.
    assert.equal(world.linear.documents[0]!.content, 'Unseen secret-like edit.');

    // The next run's hooks see it, and it goes through.
    const again = await action('stage-2', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal((await hooksStep(again)).status, 0);
    const next = await action('apply-2', { operation: 'sync', 'security-step': 'apply' });
    // The fake GitHub has no merge for the first run's pull request, so this run ends at that step; the capture is what counts here.
    assert.ok(next.status === 0 || /partial, will continue \(github-failed\)/.test(next.stdout), next.stdout);
    assert.deepEqual((await report('apply-2')).capture.leftOut, []);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nUnseen secret-like edit.');
  });

  it('without the hooks step, nothing from Linear is pushed', async () => {
    edit('Never checked.\n');
    const stage = await action('stage', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    const apply = await action('apply', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.deepEqual((await report('apply')).capture.leftOut, [{ id: 'plan', rule: 'security-unchecked' }]);
    assert.equal(await remoteHolds('Never checked'), false);
  });

  it('the stage step of an initial sync from git stages nothing and needs no token', async () => {
    const stage = await action('to-linear', { operation: 'initial-sync', direction: 'git-to-linear', confirm: 'true', 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    assert.equal(world.minted, 0, 'from git there is nothing to stage');
    assert.match((await hooksStep(stage)).stdout, /staged sets checked 0,/);
  });

  it('the initial sync from Linear stages, checks and records the same way', async () => {
    edit('Taken from Linear.\n');
    const initial = { operation: 'initial-sync', direction: 'linear-to-git', confirm: 'true' };
    const stage = await action('stage', { ...initial, 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    assert.deepEqual(world.writes, []);
    const hooks = await hooksStep(stage);
    assert.equal(hooks.status, 0, hooks.stdout);
    assert.match(hooks.stdout, /staged sets checked 1,/);
    const seen = await canaries();
    assert.ok(seen.length > 0);
    assert.deepEqual(seen.flatMap((canary) => canary.found), []);
    const apply = await action('apply', { ...initial, 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\nTaken from Linear.');
  });

  /** Every text a step leaves for people and tooling: its log, its report and the job summary beside it. */
  const reportTexts = async (step: Step, name: string) => [
    step.stdout,
    await readFile(join(fixture.root, `${name}-report`, 'report.json'), 'utf8'),
    await readFile(join(fixture.root, `${name}-report`, 'summary.md'), 'utf8'),
  ];
  /** The dry run's plan in its report: the files it would create, and those it leaves out. */
  const planOf = async (name: string) => {
    const { summary } = JSON.parse(await readFile(join(fixture.root, `${name}-report`, 'report.json'), 'utf8')) as { summary: { plan: { create: string[] }; leftOut: string[] } };
    return { create: summary.plan.create, leftOut: summary.leftOut };
  };
  /** Two new documents for a dry run from Linear: one whose title the canary hook refuses, one with a clean title. */
  const newDocuments = () => {
    world.linear.documents.push(
      { id: 'held', title: 'notes private-canary 7', content: 'Clean text.\n', projectId: 'project-api', createdAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-clean', title: 'clean', content: 'Clean text.\n', projectId: 'project-api', createdAt: '2026-01-03T00:00:00Z' },
    );
  };
  const dryRun = { operation: 'initial-sync', direction: 'linear-to-git', confirm: '' };

  it('a dry run from Linear lists a new file whose title the hooks refuse under its id, in one step', async () => {
    newDocuments();
    const dry = await action('dry', dryRun);
    assert.equal(dry.status, 0, dry.stdout);
    for (const text of await reportTexts(dry, 'dry')) assert.ok(!text.includes('private-canary'), text);
    assert.deepEqual(await planOf('dry'), { create: ['docs/clean.md'], leftOut: ['docs/held.md'] });
    assert.deepEqual(world.writes, []);
  });

  it('a dry run from Linear with no new file needs no pre-commit, even with security hooks', async () => {
    // Every program the run needs from PATH, and not pre-commit.
    const bin = join(fixture.root, 'bin-without-pre-commit');
    await mkdir(bin);
    for (const program of ['git', 'git-lfs']) {
      const found = (process.env['PATH'] ?? '').split(':').map((dir) => join(dir, program)).find((path) => existsSync(path));
      if (found !== undefined) await symlink(found, join(bin, program));
    }
    const dry = await action('dry-no-pre-commit', dryRun, { PATH: bin });
    assert.equal(dry.status, 0, dry.stdout);
    assert.deepEqual(await planOf('dry-no-pre-commit'), { create: [], leftOut: [] });
    // A new title needs the hooks, and so pre-commit: the run stops rather than list it unscreened.
    newDocuments();
    const refused = await action('dry-needs-pre-commit', dryRun, { PATH: bin });
    assert.notEqual(refused.status, 0, refused.stdout);
    assert.match(refused.stdout, /require pre-commit on PATH/);
    assert.ok(!refused.stdout.includes('private-canary'), refused.stdout);
  });

  it('a dry run from Linear stages its new titles, and lists one the hooks refuse, or did not answer, under its id', async () => {
    newDocuments();
    const refs = await remoteRefs();
    const stage = await action('dry-stage', { ...dryRun, 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    assert.ok(!stage.stdout.includes('private-canary'), stage.stdout);
    const hooks = await hooksStep(stage);
    assert.equal(hooks.status, 0, hooks.stdout);
    assert.match(hooks.stdout, /staged sets checked 2, with findings 1,/);
    assert.ok(!hooks.stdout.includes('private-canary'));
    const apply = await action('dry-apply', { ...dryRun, 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    for (const text of await reportTexts(apply, 'dry-apply')) assert.ok(!text.includes('private-canary'), text);
    assert.deepEqual(await planOf('dry-apply'), { create: ['docs/clean.md'], leftOut: ['docs/held.md'] });
    // A dry run writes nothing, staged or not.
    assert.equal(await remoteRefs(), refs);
    assert.deepEqual(world.writes, []);

    // Without the hooks step, no new title has an answer: none is listed.
    const unchecked = await action('dry-unchecked', { ...dryRun, 'security-step': 'stage', 'report-file': '' });
    assert.equal(unchecked.status, 0, unchecked.stdout);
    const unanswered = await action('dry-unanswered', { ...dryRun, 'security-step': 'apply' });
    assert.equal(unanswered.status, 0, unanswered.stdout);
    for (const text of await reportTexts(unanswered, 'dry-unanswered')) assert.ok(!text.includes('private-canary') && !text.includes('docs/clean.md'), text);
    assert.deepEqual(await planOf('dry-unanswered'), { create: [], leftOut: ['docs/doc-clean.md', 'docs/held.md'] });
  });

  /** Two Linear documents without a file for an initial sync from git: one whose title the canary hook refuses, one with a clean title. */
  const linearOnlyDocuments = () => {
    world.linear.documents.push(
      { id: 'held', title: 'notes private-canary 7', content: 'Clean text.\n', projectId: 'project-api', createdAt: '2026-01-02T00:00:00Z' },
      { id: 'doc-retired', title: 'retired', content: 'Clean text.\n', projectId: 'project-api', createdAt: '2026-01-03T00:00:00Z' },
    );
  };
  const trashOf = async (name: string) => {
    const report = JSON.parse(await readFile(join(fixture.root, `${name}-report`, 'report.json'), 'utf8')) as { summary: { plan: { trash: string[] } }; initialSync?: { trashed: string[] } };
    return { planned: report.summary.plan.trash, trashed: report.initialSync?.trashed };
  };
  const fromGit = { operation: 'initial-sync', direction: 'git-to-linear' };

  it('an initial sync from git names each document without a file by its id, never by its title from Linear', async () => {
    linearOnlyDocuments();
    const dry = await action('git-dry', { ...fromGit, confirm: '' });
    assert.equal(dry.status, 0, dry.stdout);
    for (const text of await reportTexts(dry, 'git-dry')) assert.ok(!text.includes('private-canary'), text);
    assert.deepEqual(await trashOf('git-dry'), { planned: ['docs/doc-retired.md', 'docs/held.md'], trashed: undefined });
    assert.match(await readFile(join(fixture.root, 'git-dry-report', 'summary.md'), 'utf8'), /^\| `docs\/held\.md` \| `project "Field notes" of team "ENG"` \| `held` \|$/m);
    assert.deepEqual(world.writes, []);

    // The staged steps: the stage step has nothing to stage from git, so the apply step has no answer for any title.
    const stage = await action('git-stage', { ...fromGit, confirm: 'true', 'security-step': 'stage', 'report-file': '' });
    assert.equal(stage.status, 0, stage.stdout);
    assert.equal((await hooksStep(stage)).status, 0);
    const apply = await action('git-apply', { ...fromGit, confirm: 'true', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    for (const text of await reportTexts(apply, 'git-apply')) assert.ok(!text.includes('private-canary'), text);
    assert.deepEqual(await trashOf('git-apply'), { planned: ['docs/doc-retired.md', 'docs/held.md'], trashed: ['docs/doc-retired.md', 'docs/held.md'] });
    assert.match(await readFile(join(fixture.root, 'git-apply-report', 'summary.md'), 'utf8'), /### Moved to trash[\s\S]*^\| `docs\/held\.md` \|$/m);
    for (const id of ['held', 'doc-retired']) assert.equal(world.linear.documents.find((document) => document.id === id)?.trashed, true, id);
  });

  it('a document that links to a blocked rename goes through in the same run, linking the accepted file', async () => {
    const run = async (name: string) => {
      const stage = await action(`${name}-stage`, { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
      assert.equal(stage.status, 0, stage.stdout);
      assert.equal((await hooksStep(stage)).status, 0);
      const apply = await action(`${name}-apply`, { operation: 'sync', 'security-step': 'apply' });
      // The fake GitHub has no merge for the first run's pull request, so a later run ends at that step; the capture is what counts here.
      assert.ok(apply.status === 0 || /partial, will continue \(github-failed\)/.test(apply.stdout), apply.stdout);
      return (await report(`${name}-apply`)).capture;
    };
    const target = { id: 'target', title: 'target', projectId: 'project-api', content: 'Target.\n', createdAt: '2026-01-04T00:00:00Z' };
    world.linear.documents.push(target);
    edit('[Target](https://linear.app/example-team/document/target)\n');
    await run('first');
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\n[Target](<target.md>)');
    // The target is renamed and gets a finding; the linking document changes too.
    Object.assign(target, { title: 'renamed', content: 'A private-canary value.\n' });
    touch(target);
    edit('[Target](https://linear.app/example-team/document/target)\n\nMore.\n');
    const captured = await run('second');
    assert.deepEqual(captured.blocked.map(({ id }) => id), ['target']);
    assert.deepEqual(captured.leftOut, []);
    assert.equal(await remoteText('docs/plan.md'), '---\ncategory: work\n---\n\n[Target](<target.md>)\n\nMore.');
    assert.equal(await remoteHolds('A private-canary value'), false);
  });

  it('a finding of the hooks step blocks the document', async () => {
    edit('A private-canary value.\n');
    const stage = await action('stage', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    const hooks = await hooksStep(stage);
    assert.equal(hooks.status, 0, hooks.stdout);
    assert.match(hooks.stdout, /with findings 1,/);
    assert.ok(!hooks.stdout.includes('private-canary'));
    const apply = await action('apply', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.deepEqual((await report('apply')).capture.blocked.map(({ id, path }) => ({ id, path })), [{ id: 'plan', path: 'docs/plan.md' }]);
    assert.equal(await remoteHolds('A private-canary value'), false);
  });

  it('a mark keeps the icon a person set after the stage step, and clearing it restores that icon', async () => {
    edit('A private-canary value.\n');
    const stage = await action('stage', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal((await hooksStep(stage)).status, 0);
    // A person changes the document's icon while the hooks run.
    const document = world.linear.documents[0]!;
    Object.assign(document, { icon: 'Star', color: '#00aa00' });
    touch(document);
    const apply = await action('apply', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(apply.status, 0, apply.stdout);
    assert.deepEqual((await report('apply')).capture.blocked.map(({ id }) => id), ['plan']);
    assert.notEqual(document.icon, 'Star', 'the document was not marked');

    // The finding is removed in Linear: the next run clears the mark and restores the person's icon, not the stage step's.
    edit('Clean again.\n');
    const again = await action('stage-2', { operation: 'sync', 'security-step': 'stage', 'report-file': '' });
    assert.equal((await hooksStep(again)).status, 0);
    const cleared = await action('apply-2', { operation: 'sync', 'security-step': 'apply' });
    assert.equal(cleared.status, 0, cleared.stdout);
    assert.deepEqual([document.icon, document.color], ['Star', '#00aa00']);
  });
});
