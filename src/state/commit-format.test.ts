import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ancestorWithin, showCommit } from './commit-format.ts';
import { Git } from './git.ts';
import { runScaleScript } from '../scale-test-helpers.ts';

const IDENTITY = { GIT_AUTHOR_NAME: 'Author Name', GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: 'c@example.invalid' };

describe('Commit fields read from the commit object', () => {
  it('match what git show prints, for unusual messages and commits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'commit-format-'));
    try {
      const git = new Git(dir);
      await git.run(['init', '--quiet', '--bare']);
      const tree = await git.text(['mktree'], { input: '' });
      const commit = (message: string, parents: string[] = [], config: string[] = []) =>
        git.text([...config, 'commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-F', '-'], { input: message, env: IDENTITY });
      const raw = (content: string) => git.text(['hash-object', '-w', '-t', 'commit', '--literally', '--stdin'], { input: content });
      const root = await commit('Root\n');
      const other = await commit('Other\n');
      const names = [
        root,
        await commit('Subject\n\nBody line\n', [root]),
        await commit('Merge\n', [root, other]),
        await commit('\n\n  \nAfter blank lines  \nsecond subject line\t\n\nbody\n', [root]),
        await commit('Windows\r\nline\r\n\r\nbody\r\n', [root]),
        await commit('Trailer only\n\nKey: value\n', [root]),
        await raw(`tree ${tree}\nauthor Author <a@example.invalid> 1 +0000\ncommitter C <c@example.invalid> 1 +0000\n\nno final newline`),
        await raw(`tree ${tree}\nauthor Author <a@example.invalid> 1 +0000\ncommitter C <c@example.invalid> 1 +0000\nencoding ISO-8859-1\n\nLatin \xe9\n`),
        await commit('Unicode — subject ✓\n', [root]),
        // Headers out of git's order, or given twice: git reads them its own way.
        await raw(`tree ${tree}\nauthor Author <a@example.invalid> 1 +0000\ncommitter C <c@example.invalid> 1 +0000\nparent ${root}\n\nParent after the committer\n`),
        await raw(`tree ${tree}\nparent ${root}\nauthor First <first@example.invalid> 1 +0000\nauthor Second <second@example.invalid> 1 +0000\ncommitter C <c@example.invalid> 1 +0000\n\nTwo authors\n`),
        `${root}^{commit}`,
        'refs/heads/none',
      ];
      await git.run(['tag', '-a', '-m', 'tag message', 'annotated', root], { env: IDENTITY });
      names.push('annotated');
      for (const name of names) {
        for (const format of ['%T', '%P', '%B', '%s', '%ae', '%T%n%P', '%T %P%n%B', '%s%n%ae%n%P', 'literal %% sign']) {
          let expected: string | Error;
          try {
            expected = await git.text(['show', '-s', `--format=${format}`, name]);
          } catch (error) {
            expected = error as Error;
          }
          if (expected instanceof Error) await assert.rejects(showCommit(git, format, name), `${name} ${format}`);
          else assert.equal(await showCommit(git, format, name), expected, `${name} ${format}`);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves messages to git when the repository sets another message encoding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'commit-format-'));
    try {
      const git = new Git(dir);
      await git.run(['init', '--quiet', '--bare']);
      await git.run(['config', 'i18n.logOutputEncoding', 'ISO-8859-1']);
      const tree = await git.text(['mktree'], { input: '' });
      const oid = await git.text(['commit-tree', tree, '-m', 'Accent é'], { env: IDENTITY });
      assert.equal(await git.plainMessages(), false);
      assert.equal(await showCommit(git, '%s', oid), await git.text(['show', '-s', '--format=%s', oid]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves parents to git in a shallow repository, whose boundary commits show none', async () => {
    const source = await mkdtemp(join(tmpdir(), 'commit-format-'));
    const shallow = await mkdtemp(join(tmpdir(), 'commit-format-'));
    try {
      const git = new Git(source);
      await git.run(['init', '--quiet', '--bare', '--initial-branch=main']);
      const tree = await git.text(['mktree'], { input: '' });
      const first = await git.text(['commit-tree', tree, '-m', 'First'], { env: IDENTITY });
      const second = await git.text(['commit-tree', tree, '-p', first, '-m', 'Second'], { env: IDENTITY });
      await git.run(['update-ref', 'refs/heads/main', second]);
      const clone = new Git(shallow);
      await clone.run(['clone', '--quiet', '--bare', '--depth', '1', `file://${source}`, shallow]);
      assert.equal(await clone.rewritesHistory(), true);
      assert.equal(await git.rewritesHistory(), false);
      for (const format of ['%P', '%T %P%n%B', '%s%n%ae%n%P']) {
        assert.equal(await showCommit(clone, format, second), await clone.text(['show', '-s', `--format=${format}`, second]), format);
      }
      // A boundary commit's parents are not read either.
      assert.equal(await ancestorWithin(clone, second, second), undefined);
    } finally {
      await rm(source, { recursive: true, force: true });
      await rm(shallow, { recursive: true, force: true });
    }
  });

  // Each line of the message lost its trailing white space through a pattern
  // not anchored at its start, which rescanned a long run inside the line
  // from every character of the run.
  it('read the subject of a line holding a long run of white space in about the time git takes', { timeout: 160_000 }, () => {
    const timings = runScaleScript<Array<{ ms: number; gitMs: number; same: boolean }>>({
      fs: new URL('node:fs/promises'),
      os: new URL('node:os'),
      path: new URL('node:path'),
      format: new URL('./commit-format.ts', import.meta.url),
      git: new URL('./git.ts', import.meta.url),
    }, `
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'commit-format-'));
      const timings = [];
      try {
        // Without the machine's configuration, which could make git print the subject itself.
        const repo = new git.Git(dir, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
        await repo.run(['init', '--quiet', '--bare']);
        if (!await repo.plainMessages() || await repo.rewritesHistory()) throw new Error('the subject would come from git');
        const tree = await repo.text(['mktree'], { input: '' });
        const env = ${JSON.stringify(IDENTITY)};
        for (const run of [' ', '\\t', ' \\r']) {
          const commit = await repo.text(['commit-tree', tree, '-F', '-'], { input: 'a' + run.repeat(250000 / run.length) + 'b\\n', env });
          let start = performance.now();
          const ours = await format.showCommit(repo, '%s', commit);
          const ms = performance.now() - start;
          start = performance.now();
          const theirs = await repo.text(['show', '-s', '--format=%s', commit]);
          timings.push({ ms, gitMs: performance.now() - start, same: ours === theirs });
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
      console.log(JSON.stringify(timings));
    `, 150_000);
    for (const { ms, gitMs, same } of timings) {
      assert.ok(same, 'the subject differs from what git shows');
      assert.ok(ms < 4 * gitMs + 1_000, `subject ${Math.round(ms)} ms, git ${Math.round(gitMs)} ms`);
    }
  });
});

describe('Ancestry read from the commit objects', () => {
  it('answers as git merge-base --is-ancestor does, and leaves to git what it cannot read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ancestry-'));
    try {
      const git = new Git(dir);
      await git.run(['init', '--quiet', '--bare', '--initial-branch=main']);
      const tree = await git.text(['mktree'], { input: '' });
      const commit = (message: string, parents: string[]) => git.text(['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message], { env: IDENTITY });
      const root = await commit('root', []);
      const left = await commit('left', [root]);
      const right = await commit('right', [root]);
      const merged = await commit('merge', [left, right]);
      const after = await commit('after', [merged]);
      const other = await commit('unrelated', []);
      await git.run(['update-ref', 'refs/heads/main', after]);
      await git.run(['tag', '-a', '-m', 'tag', 'v1', left], { env: IDENTITY });
      const names = [root, left, right, merged, after, other, 'refs/heads/main', 'v1'];
      for (const ancestor of names) {
        for (const descendant of names) {
          const expected = (await git.run(['merge-base', '--is-ancestor', ancestor, descendant], { okCodes: [0, 1] })).code === 0;
          assert.equal(await ancestorWithin(git, ancestor, descendant), expected, `${ancestor} ${descendant}`);
        }
      }
      assert.equal(await ancestorWithin(git, 'refs/heads/none', after), undefined);
      // Grafts replace parents for git: in the repository or in a file the environment names.
      await mkdir(join(dir, 'info'), { recursive: true });
      await writeFile(join(dir, 'info', 'grafts'), `${merged} ${left}\n`);
      assert.equal(await ancestorWithin(git, right, after), undefined);
      await rm(join(dir, 'info', 'grafts'));
      assert.equal(await ancestorWithin(new Git(dir, { GIT_GRAFT_FILE: join(dir, 'elsewhere') }), right, after), undefined);
      assert.equal(await ancestorWithin(git, right, after), true);
      assert.equal(await ancestorWithin(git, tree, after), undefined);
      // A history longer than the walk reads is left to git.
      let tip = root;
      for (let index = 0; index < 40; index++) tip = await commit(`step ${index}`, [tip]);
      assert.equal(await ancestorWithin(git, other, tip), undefined);
      assert.equal(await ancestorWithin(git, tip, tip), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
