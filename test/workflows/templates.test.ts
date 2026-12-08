// Contract tests on the workflow templates a deployer copies from
// `examples/`: every action pinned by commit, the shared concurrency group,
// the GitHub App token, a checkout that keeps no credentials, the Linear
// secrets given to the action's steps only, and the security hooks in a
// step of their own that holds none of them.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import initWorkflows from '../../src/init/workflows.json' with { type: 'json' };

const EXAMPLES = new URL('../../examples/', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, EXAMPLES), 'utf8');

const APP_TOKEN = 'actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc';
const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const ACTION = 'mdbisync/mdbisync@';

/** The templates that run the action. */
const SYNC_TEMPLATES = ['mdbisync-initial-sync.yml', 'mdbisync.yml'];

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, { steps: Step[]; permissions?: unknown; environment?: unknown }>;
}

const workflow = (file: string) => parse(read(file)) as Workflow;
const steps = (file: string) => Object.values(workflow(file).jobs).flatMap((job) => job.steps);
/** The action's two steps around the hooks step: `stage`, then `apply`. */
const actionSteps = (file: string) => {
  const found = steps(file).filter((step) => step.uses?.startsWith(ACTION));
  assert.deepEqual(found.map((step) => step.with?.['security-step']), ['stage', 'apply'], `${file}: the stage and apply steps`);
  assert.equal(found[0]?.id, 'stage');
  return found as [Step, Step];
};
const hooksStep = (file: string) => {
  const found = steps(file).filter((step) => step.name === 'Run the security hooks');
  assert.equal(found.length, 1, `${file}: one hooks step`);
  return found[0] as Step;
};

describe('workflow templates', () => {
  it('declares the mdbisync environment on every job that references a sync secret', () => {
    const examples = readdirSync(EXAMPLES).filter((file) => /\.ya?ml$/.test(file));
    const copies = [
      ['examples', Object.fromEntries(examples.map((file) => [file, read(file)]))],
      ['src/init/workflows.json', initWorkflows],
    ] as const;
    const syncSecret = /\bsecrets\s*(?:\.\s*|\[\s*['"])(?:MDBISYNC_APP_PRIVATE_KEY|MDBISYNC_LINEAR_CLIENT_ID|MDBISYNC_LINEAR_CLIENT_SECRET)\b/i;
    for (const [source, workflows] of copies) {
      for (const file of SYNC_TEMPLATES) assert.ok(Object.hasOwn(workflows, file), `${source}: ${file} is missing`);
      for (const [file, text] of Object.entries(workflows)) {
        const jobs = Object.entries((parse(text) as Workflow).jobs);
        const secretJobs = jobs.filter(([, job]) => syncSecret.test(JSON.stringify(job).replaceAll('\\"', '"')));
        if (SYNC_TEMPLATES.includes(file)) {
          assert.ok(secretJobs.length > 0, `${source}: ${file} has no sync secret references`);
        }
        for (const [name, job] of secretJobs) {
          assert.equal(job.environment, 'mdbisync', `${source}: ${file} job ${name} must use the mdbisync environment`);
        }
      }
    }
  });

  // The sync merges its pull requests (both lanes) itself, and it does not
  // read the tracked branch's rules; without this check a document edit
  // pushed to a sync branch merges before the security hooks ran in CI.
  it('every distributed sync step that merges waits for the pre-commit check', () => {
    const examples = readdirSync(EXAMPLES).filter((file) => /\.ya?ml$/.test(file));
    const copies = [
      ['examples', Object.fromEntries(examples.map((file) => [file, read(file)]))],
      ['src/init/workflows.json', initWorkflows],
    ] as const;
    // The job that publishes the check under that name.
    const preCommitJob = (parse(read('pre-commit.yml')) as Workflow).jobs['pre-commit'] as { name?: string } | undefined;
    assert.ok(preCommitJob !== undefined && preCommitJob.name === undefined, 'pre-commit.yml publishes no check named pre-commit');
    for (const [source, workflows] of copies) {
      const merging = Object.entries(workflows).flatMap(([file, text]) =>
        Object.values((parse(text) as Workflow).jobs).flatMap((job) => job.steps)
          // The initial sync's pull request is merged by a person; the sync merges its own.
          .filter((step) => step.uses?.startsWith(ACTION) && step.with?.['operation'] === 'sync' && step.with?.['security-step'] !== 'stage')
          .map((step) => [file, step] as const));
      assert.deepEqual(merging.map(([file]) => file), ['mdbisync.yml'], `${source}: the merging sync steps`);
      for (const [file, step] of merging) {
        const checks = String(step.with?.['required-checks'] ?? '').split('\n').map((line) => line.trim());
        assert.ok(checks.includes('pre-commit @ actions'), `${source}: ${file}: the merging sync step does not require pre-commit @ actions`);
      }
    }
  });

  it('every template in examples/ pins each action to a full commit with its version beside it', () => {
    const files = readdirSync(EXAMPLES).filter((file) => file.endsWith('.yml'));
    for (const name of SYNC_TEMPLATES) assert.ok(files.includes(name), `${name} is missing`);
    for (const file of files) {
      for (const line of read(file).split('\n')) {
        const uses = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
        if (uses === null) continue;
        assert.match(uses[1] as string, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${file}: ${line.trim()}`);
        assert.match(uses[2] as string, /^\s+# v\d+\.\d+\.\d+(?:-[\w.]+)?$/, `${file}: ${line.trim()} has no version comment`);
      }
    }
  });

  it('every template installs Python packages only from hash-checked wheels, the same list everywhere', () => {
    const lists = new Set<string>();
    for (const file of readdirSync(EXAMPLES).filter((name) => name.endsWith('.yml'))) {
      for (const step of steps(file)) {
        const run = step.run ?? '';
        assert.doesNotMatch(run, /\b(?:pipx|uvx?|easy_install)\b/, `${file}: ${step.name}: an installer other than pip`);
        const installs = run.match(/\bpip(?:\d+(?:\.\d+)?)?\b[^\n]*?\b(?:install|download)\b.*/g) ?? [];
        if (installs.length === 0) continue;
        assert.deepEqual(installs, ["pip install --require-hashes --only-binary :all: -r /dev/stdin <<'REQUIREMENTS'; then"], `${file}: ${step.name}`);
        const list = /<<'REQUIREMENTS'; then\n([\s\S]*?)\nREQUIREMENTS\n/.exec(run)?.[1];
        assert.ok(list !== undefined, `${file}: ${step.name}: no requirements list`);
        const requirements = list.replace(/ \\\n\s*/g, ' ').split('\n');
        for (const requirement of requirements) {
          assert.match(requirement, /^[a-z0-9-]+==\d+(?:\.\d+)+(?: --hash=sha256:[0-9a-f]{64})+$/, `${file}: ${requirement}`);
        }
        assert.ok(requirements.some((requirement) => requirement.startsWith('pre-commit==')), `${file}: pre-commit is not in the list`);
        lists.add(list);
      }
    }
    assert.equal(lists.size, 1, 'the templates install different requirements lists');
  });

  it('every template installs npm by exact version, without scripts, at a release with patched tar and undici', () => {
    for (const file of readdirSync(EXAMPLES).filter((name) => name.endsWith('.yml'))) {
      for (const step of steps(file)) {
        for (const install of (step.run ?? '').match(/\bnpm (?:install|i|add)\b.*/g) ?? []) {
          const version = /^npm install --global --ignore-scripts npm@(\d+)\.(\d+)\.(\d+)$/.exec(install);
          assert.ok(version !== null, `${file}: ${install}`);
          const [major, minor, patch] = version.slice(1).map(Number) as [number, number, number];
          // 11.21.2 is the first npm 11 whose bundled tar and undici have no published advisory.
          assert.ok(major > 11 || (major === 11 && (minor > 21 || (minor === 21 && patch >= 2))), `${file}: ${install}`);
        }
      }
    }
  });

  for (const file of SYNC_TEMPLATES) {
    describe(file, () => {
      it('grants the workflow token nothing and runs one at a time in the shared group, never cancelled', () => {
        const parsed = workflow(file);
        assert.deepEqual(parsed.permissions, {});
        for (const job of Object.values(parsed.jobs)) assert.equal(job.permissions, undefined);
        assert.deepEqual(parsed.concurrency, { group: 'mdbisync', 'cancel-in-progress': false });
      });

      it('refuses any branch but main, then mints the GitHub App token and checks out without stored credentials', () => {
        const [guard, variables, token, checkout] = steps(file);
        assert.equal(guard?.name, 'Refuse a branch other than main');
        assert.equal(variables?.name, 'Check sync variables');
        assert.equal(token?.uses, APP_TOKEN);
        assert.equal(token?.id, 'app-token');
        assert.deepEqual(token?.with, { 'client-id': '${{ vars.MDBISYNC_APP_CLIENT_ID }}', 'private-key': '${{ secrets.MDBISYNC_APP_PRIVATE_KEY }}' });
        assert.equal(checkout?.uses, CHECKOUT);
        assert.equal(checkout?.with?.['persist-credentials'], false);
        assert.equal(checkout?.with?.['fetch-depth'], 0);
        // The workflow token has no permissions, so a private repository is read with the App's.
        assert.equal(checkout?.with?.['token'], '${{ steps.app-token.outputs.token }}');
      });

      it('names an unset or blank GitHub Actions variable before requesting the App token', () => {
        const check = steps(file).find((step) => step.name === 'Check sync variables');
        assert.deepEqual(check?.env, {
          MDBISYNC_APP_CLIENT_ID: '${{ vars.MDBISYNC_APP_CLIENT_ID }}',
          MDBISYNC_LINEAR_CLIENT_ID: '${{ vars.MDBISYNC_LINEAR_CLIENT_ID }}',
        });
        assert.ok(check?.run);
        const good = { MDBISYNC_APP_CLIENT_ID: 'app-id', MDBISYNC_LINEAR_CLIENT_ID: 'linear-id' };
        const run = (env: NodeJS.ProcessEnv) => spawnSync('bash', ['-e', '-c', check.run!], { encoding: 'utf8', env });
        assert.equal(run(good).status, 0);
        for (const name of Object.keys(good)) {
          for (const value of [undefined, '', ' \t']) {
            const result = run({ ...good, [name]: value });
            assert.equal(result.status, 1, result.stderr);
            assert.equal(result.stdout, `::error::Set the ${name} GitHub Actions variable.\n`);
          }
        }
      });

      it('stops before the App token expires', () => {
        for (const job of Object.values(workflow(file).jobs) as Array<{ 'timeout-minutes'?: number }>) {
          assert.ok(typeof job['timeout-minutes'] === 'number' && job['timeout-minutes'] < 60, `${file}: timeout-minutes`);
        }
      });

      it('gives the App token to checkout and mdbisync and the Linear secret to mdbisync only', () => {
        const actions = actionSteps(file);
        assert.equal(actions[0].with?.['cleanup-tokens'], false);
        assert.equal(actions[1].with?.['cleanup-tokens'], undefined);
        for (const action of actions) {
          assert.equal(action.with?.['github-token'], '${{ steps.app-token.outputs.token }}');
          // The App's slug from the step that minted its token, so the sync's commits name the App.
          assert.equal(action.with?.['app-slug'], '${{ steps.app-token.outputs.app-slug }}');
          assert.equal(action.with?.['linear-client-id'], '${{ vars.MDBISYNC_LINEAR_CLIENT_ID }}');
          assert.equal(action.with?.['linear-client-secret'], '${{ secrets.MDBISYNC_LINEAR_CLIENT_SECRET }}');
          // The same inputs in both steps, so the apply step runs the operation the stage step staged;
          // only the step that merges takes the checks to wait for.
          const { 'security-step': _stage, 'cleanup-tokens': _cleanup, ...same } = actions[0].with ?? {};
          const { 'security-step': _apply, 'cleanup-tokens': _otherCleanup, 'required-checks': _checks, ...other } = action.with ?? {};
          assert.deepEqual(other, same);
        }
        for (const step of steps(file)) {
          if (step.uses?.startsWith(ACTION)) continue;
          const text = JSON.stringify(step);
          const label = step.name ?? step.uses ?? 'a step';
          assert.ok(!/secrets\.MDBISYNC_LINEAR/.test(text), `${file}: ${label} sees the Linear secret`);
          if (step.name !== 'Check sync variables') assert.ok(!/vars\.MDBISYNC_LINEAR_CLIENT_ID/.test(text), `${file}: ${label} sees the Linear client ID`);
          if (step.uses !== CHECKOUT) assert.ok(!/steps\.app-token/.test(text), `${file}: ${label} sees the App token`);
        }
      });

      it('runs the security hooks between stage and apply, in a step that gets only the stage step\'s command', () => {
        const order = steps(file).map((step) => (step.uses?.startsWith(ACTION) ? step.with?.['security-step'] : step.name)).filter((name) => ['stage', 'Run the security hooks', 'apply'].includes(String(name)));
        assert.deepEqual(order, ['stage', 'Run the security hooks', 'apply'], `${file}: step order`);
        const hooks = hooksStep(file);
        assert.equal(hooks.uses, undefined);
        // Skipped only when the pinned release gives no command; the apply step then has no answers and pushes nothing unchecked.
        assert.equal((hooks as Step & { if?: string }).if, "steps.stage.outputs.hooks != ''");
        assert.equal(hooks.run, '"$MDBISYNC_NODE" "$MDBISYNC_HOOKS"');
        // Hook keys the deployer adds go into this env; the template adds none.
        assert.deepEqual(hooks.env, { MDBISYNC_NODE: '${{ steps.stage.outputs.node }}', MDBISYNC_HOOKS: '${{ steps.stage.outputs.hooks }}' });
        assert.ok(!/secrets\.|github\.token|steps\.app-token/.test(JSON.stringify(hooks)), `${file}: the hooks step sees a secret`);
      });

      it('installs a pinned pre-commit before mdbisync, for the security hooks on content from Linear', () => {
        const all = steps(file);
        const action = all.findIndex((step) => step.uses?.startsWith(ACTION));
        // A runner that brings its own pre-commit keeps it; otherwise the pinned version is installed.
        const install = all.findIndex((step) => step.name === 'Install pre-commit' && /^pre-commit==\d+\.\d+\.\d+ --hash=/m.test(step.run ?? ''));
        assert.ok(install >= 0 && install < action, `${file}: pre-commit is not installed before the sync`);
        assert.equal(all[install]?.env, undefined, `${file}: the install step gets an environment`);
      });
    });
  }

  describe('mdbisync.yml', () => {
    const file = 'mdbisync.yml';

    it('runs on pushes to main and by dispatch', () => {
      const on = workflow(file).on;
      assert.deepEqual(Object.keys(on).sort(), ['push', 'workflow_dispatch']);
      assert.deepEqual(on['push'], { branches: ['main'] });
      assert.equal(on['workflow_dispatch'], null);
    });

    it('runs the sync entry point', () => {
      for (const action of actionSteps(file)) {
        assert.equal(action.with?.['operation'], 'sync');
        assert.equal(action.with?.['direction'], undefined);
      }
    });
  });

  it('the sync and the initial sync share one concurrency group', () => {
    const groups = new Set(SYNC_TEMPLATES.map((file) => workflow(file).concurrency?.group));
    assert.deepEqual([...groups], ['mdbisync']);
  });

  describe('mdbisync-initial-sync.yml', () => {
    const file = 'mdbisync-initial-sync.yml';

    it('starts only by hand, with a direction that has no default and a confirm that defaults to a dry run', () => {
      const parsed = workflow(file);
      assert.deepEqual(Object.keys(parsed.on), ['workflow_dispatch']);
      const inputs = (parsed.on['workflow_dispatch'] as { inputs: Record<string, Record<string, unknown>> }).inputs;
      assert.deepEqual(Object.keys(inputs).sort(), ['confirm', 'direction']);
      assert.equal(inputs['direction']?.['required'], true);
      assert.equal(inputs['direction']?.['default'], undefined);
      assert.equal(inputs['confirm']?.['type'], 'boolean');
      assert.equal(inputs['confirm']?.['default'], false);
    });

    it('runs the initial sync entry point with the dispatch inputs', () => {
      for (const action of actionSteps(file)) {
        assert.equal(action.with?.['operation'], 'initial-sync');
        assert.equal(action.with?.['direction'], '${{ inputs.direction }}');
        assert.equal(action.with?.['confirm'], '${{ inputs.confirm }}');
      }
    });
  });
});
