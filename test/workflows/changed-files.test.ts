import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';

// Both passes use the pull request's range when available and all files on dispatch.

type Step = { name?: string; run?: string; if?: string; env?: Record<string, string> };
const workflow = parse(await readFile(new URL('../../examples/pre-commit.yml', import.meta.url), 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
const script = (name: string) => {
  const run = steps.find((step) => step.name === name)?.run;
  assert.ok(run, name);
  return run;
};

const CONFIG = `repos:
  - repo: local
    hooks:
      - id: stable-fix
        name: Stable text
        language: system
        entry: node fix.mjs
        files: '[.]md$'
      - id: person-only
        name: Person-only finding
        language: system
        entry: node check.mjs
        files: '[.]md$'
`;
// Each hook records the files it was given, outside the checkout.
const FIX = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
for (const file of process.argv.slice(2)) {
  appendFileSync(process.env.SEEN_FILE, file + '\\n');
  writeFileSync(file, readFileSync(file, 'utf8').replace('Draft', 'Ready'));
}
`;
const CHECK = `import { readFileSync } from 'node:fs';
const found = process.argv.slice(2).filter((file) => readFileSync(file, 'utf8').includes('[^1]'));
for (const file of found) console.log(file + ': footnote: only a person can fix this');
process.exit(found.length > 0 ? 1 : 0);
`;

describe('pre-commit template: file selection in both hook passes', () => {
  let dir: string;
  let remote: string;
  let env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const bash = (name: string, cwd: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script(name)], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'changed-files-'));
    env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PRE_COMMIT_HOME: join(dir, 'cache') };
    remote = join(dir, 'remote.git');
    git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
    const seed = join(dir, 'seed');
    git(dir, 'clone', '--quiet', remote, seed);
    git(seed, 'checkout', '--quiet', '-b', 'main');
    // Files on the default branch the hooks would fix if they saw them.
    const files: Record<string, string> = { '.pre-commit-config.yaml': CONFIG, 'fix.mjs': FIX, 'check.mjs': CHECK, 'old.md': '# Draft\n', 'notes.txt': 'Notes\n', 'page.md': '# Page\n', 'guide.md': '# Guide[^1]\n\n[^1]: Note.\n' };
    for (const [name, text] of Object.entries(files)) await writeFile(join(seed, name), text);
    git(seed, 'add', '.');
    git(seed, 'commit', '--quiet', '-m', 'Base');
    git(seed, 'push', '--quiet', 'origin', 'main');
    const branch = async (name: string, changes: Record<string, string>) => {
      git(seed, 'checkout', '--quiet', '-b', name, 'main');
      for (const [file, text] of Object.entries(changes)) await writeFile(join(seed, file), text);
      git(seed, 'add', '.');
      git(seed, 'commit', '--quiet', '-m', name);
      git(seed, 'push', '--quiet', 'origin', name);
    };
    await branch('one-page', { 'page.md': '# Draft page\n' });
    await branch('no-markdown', { 'notes.txt': 'More notes\n' });
    await branch('footnote', { 'page.md': '# Draft page[^1]\n\n[^1]: Note.\n' });
    await branch('dispatch-finding', { 'old.md': '# Ready\n' });
    await branch('config-change', { '.pre-commit-config.yaml': `${CONFIG}# A new hook release.\n` });
    // The default branch moves on after the branches left it.
    git(seed, 'checkout', '--quiet', 'main');
    await writeFile(join(seed, 'later.md'), '# Draft later\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '--quiet', '-m', 'Later');
    git(seed, 'push', '--quiet', 'origin', 'main');
  });
  after(() => rm(dir, { recursive: true, force: true }));

  /** A runner's checkout of `ref` with full history, as the template makes it, and the steps run in it. */
  async function runner(name: string, ref: string) {
    const work = join(dir, name);
    git(dir, 'clone', '--quiet', remote, work);
    git(work, 'checkout', '--quiet', '--detach', `origin/${ref}`);
    const temp = join(dir, `${name}-temp`);
    await mkdir(temp);
    const seen = join(temp, 'seen');
    const output = join(temp, 'output');
    // The runner creates the step's output file before the step runs.
    await writeFile(output, '');
    const vars = { RUNNER_TEMP: temp, GITHUB_OUTPUT: output, SEEN_FILE: seen, SAME_REPOSITORY: 'true' };
    return {
      work,
      chooseRaw(base: string) {
        return bash('Choose the files to check', work, { ...vars, BASE_SHA: base });
      },
      choose(base: string) {
        const result = this.chooseRaw(base);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return /^from=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1] ?? '';
      },
      async step(step: string, from: string) {
        await writeFile(seen, '');
        const result = bash(step, work, { ...vars, FROM_REF: from });
        return { status: result.status, log: result.stdout + result.stderr, seen: [...new Set((await readFile(seen, 'utf8')).split('\n').filter(Boolean))].sort() };
      },
    };
  }

  it('a pull request changing one page runs the hooks on that page only, and its fix is committed', async () => {
    const ci = await runner('pull-request', 'one-page');
    const from = ci.choose(git(dir, '--git-dir', remote, 'rev-parse', 'main'));
    assert.match(from, /^[0-9a-f]{40}$/);
    const first = await ci.step('Run the hooks and collect fixes', from);
    assert.deepEqual(first.seen, ['page.md'], first.log);
    assert.equal((await ci.step('Commit fixes or show the fork patch', from)).status, 0);
    assert.equal(git(ci.work, 'log', '-1', '--format=%s'), 'Apply pre-commit fixes');
    assert.equal(git(ci.work, 'show', '--name-only', '--format=', 'HEAD'), 'page.md');
    assert.equal(await readFile(join(ci.work, 'page.md'), 'utf8'), '# Ready page\n');
    assert.equal(await readFile(join(ci.work, 'old.md'), 'utf8'), '# Draft\n');
    const second = await ci.step('Check the fixed files in the same job', from);
    assert.equal(second.status, 0, second.log);
    assert.deepEqual(second.seen, ['page.md']);
  });

  it('a pull request without Markdown changes passes without running a Markdown hook', async () => {
    const ci = await runner('no-markdown', 'no-markdown');
    const from = ci.choose(git(dir, '--git-dir', remote, 'rev-parse', 'main'));
    assert.deepEqual((await ci.step('Run the hooks and collect fixes', from)).seen, []);
    assert.equal((await ci.step('Commit fixes or show the fork patch', from)).status, 0);
    assert.equal(git(ci.work, 'status', '--porcelain'), '');
    assert.equal((await ci.step('Check the fixed files in the same job', from)).status, 0);
  });

  it('a finding only a person can fix still fails the check after the fix', async () => {
    const ci = await runner('person-only', 'footnote');
    const from = ci.choose(git(dir, '--git-dir', remote, 'rev-parse', 'main'));
    await ci.step('Run the hooks and collect fixes', from);
    assert.equal((await ci.step('Commit fixes or show the fork patch', from)).status, 0);
    const second = await ci.step('Check the fixed files in the same job', from);
    assert.notEqual(second.status, 0);
    assert.match(second.log, /page\.md: footnote/);
    assert.deepEqual(second.seen, ['page.md']);
  });

  it('dispatch checks every file in both passes and fails on a hook finding', async () => {
    const selection = steps.find((step) => step.name === 'Choose the files to check');
    assert.equal(selection?.if, "${{ github.event_name == 'pull_request' }}");
    assert.deepEqual(selection.env, { BASE_SHA: '${{ github.event.pull_request.base.sha }}' });
    for (const name of ['Run the hooks and collect fixes', 'Check the fixed files in the same job']) {
      assert.equal(steps.find((step) => step.name === name)?.env?.FROM_REF, '${{ steps.files.outputs.from }}');
    }

    const ci = await runner('dispatch-branch', 'dispatch-finding');
    // The selection step is skipped on dispatch, so its output is empty.
    const first = await ci.step('Run the hooks and collect fixes', '');
    assert.equal(first.status, 0, first.log);
    assert.deepEqual(first.seen, ['guide.md', 'old.md', 'page.md'], first.log);
    const second = await ci.step('Check the fixed files in the same job', '');
    assert.equal(second.status, 1, second.log);
    assert.match(second.log, /guide\.md: footnote/);
    assert.deepEqual(second.seen, ['guide.md', 'old.md', 'page.md'], second.log);
  });

  it('a branch that changes the pre-commit configuration checks every file', async () => {
    const ci = await runner('config-change', 'config-change');
    const result = ci.chooseRaw(git(dir, '--git-dir', remote, 'rev-parse', 'main'));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /the branch changes \.pre-commit-config\.yaml/);
    assert.equal(ci.choose(git(dir, '--git-dir', remote, 'rev-parse', 'main')), '');
    assert.deepEqual((await ci.step('Run the hooks and collect fixes', '')).seen, ['guide.md', 'old.md', 'page.md']);
  });

  it('a pull request base must be a full commit SHA', async () => {
    const ci = await runner('bad-base', 'one-page');
    for (const base of ['main', '--output=x', 'f'.repeat(39)]) {
      const result = ci.chooseRaw(base);
      assert.notEqual(result.status, 0, base);
      assert.match(result.stdout, /The base must be a full commit SHA/);
    }
  });

  it('a base the checkout lacks, as for some forks, checks every file', async () => {
    const ci = await runner('fork', 'one-page');
    assert.equal(ci.choose('f'.repeat(40)), '');
    assert.deepEqual((await ci.step('Run the hooks and collect fixes', '')).seen, ['guide.md', 'old.md', 'page.md']);
  });
});
