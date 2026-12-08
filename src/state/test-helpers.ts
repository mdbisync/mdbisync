// Local fixtures for the git state tests: a bare repository reached over a
// file:// URL (git-lfs serves LFS objects from it without a server), a
// seeding working copy, and clones made the way the engine makes them.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Git, type IdEntry, type Oid, PushedKey, signObservation } from './index.ts';

// Keep ownership from allocation, including fixtures whose setup throws before returning.
const temporaryDirectories = new Set<string>();
// Release smoke scripts also import these helpers without running node:test.
if (process.env.NODE_TEST_CONTEXT) {
  after(async () => {
    for (const directory of temporaryDirectories) await rm(directory, { recursive: true, force: true });
  });
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
  temporaryDirectories.delete(directory);
}

export const IDENTITY = { name: 'State Test', email: 'state-test@example.com' };

/**
 * A PATH that has git but not git-lfs, as on a host without git-lfs: one
 * folder with a script that runs this host's git by its full path. `remove`
 * deletes the folder.
 */
export async function pathWithoutGitLfs(): Promise<{ path: string; remove(): Promise<void> }> {
  const git = (process.env.PATH ?? '').split(delimiter).map((entry) => join(entry, 'git')).find((path) => existsSync(path));
  if (git === undefined) throw new Error('git is not on PATH');
  const dir = await temporaryDirectory('no-git-lfs-');
  await writeFile(join(dir, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`, { mode: 0o755 });
  return { path: dir, remove: () => removeTemporaryDirectory(dir) };
}

export interface Fixture {
  root: string;
  url: string;
  /** Clones the remote without checkout and without LFS content. */
  clone(name: string): Promise<Git>;
  /** Commits files in the seeding working copy, without the `remove` paths, and pushes them to `branch`. */
  seed(files: Record<string, Buffer | string>, options?: { lfs?: string[]; branch?: string; executable?: string[]; remove?: string[] }): Promise<void>;
  /** Runs git in the bare remote. */
  remote: Git;
  cleanup(): Promise<void>;
}

/** The empty remote and seeding working copy every fixture starts from, in `root`. */
async function createRepositories(root: string): Promise<void> {
  const top = new Git(root);
  await top.run(['init', '--quiet', '--bare', '--initial-branch=main', join(root, 'remote.git')]);
  const work = join(root, 'seed');
  await top.run(['init', '--quiet', '--initial-branch=main', work]);
  const seedGit = new Git(work);
  await seedGit.run(['lfs', 'install', '--local']);
  await seedGit.run(['config', 'lfs.allowincompletepush', 'true']);
  await seedGit.run(['remote', 'add', 'origin', pathToFileURL(join(root, 'remote.git')).href]);
}

/** Templates by the environment git and git-lfs ran in when they made them. */
const templates = new Map<string, Promise<string>>();

/** What of this process's environment changes how `git init` and `git lfs install` make repositories. */
function templateKey(): string {
  return JSON.stringify(Object.entries(process.env).filter(([name]) => ['PATH', 'HOME', 'XDG_CONFIG_HOME'].includes(name) || name.startsWith('GIT_')).sort());
}

/**
 * In a test process, fixtures copy the repositories one template holds
 * instead of creating them again: the same files, with the seeding copy's
 * remote set to the fixture's own. A change to the environment git runs in
 * gets a template of its own.
 */
async function copyRepositories(root: string): Promise<void> {
  const key = templateKey();
  let template = templates.get(key);
  if (template === undefined) {
    template = (async () => {
      const folder = await temporaryDirectory('state-template-');
      await createRepositories(folder);
      return folder;
    })();
    templates.set(key, template);
    // A template that failed is made again by the next fixture.
    template.catch(() => templates.delete(key));
  }
  const folder = await template;
  await cp(join(folder, 'remote.git'), join(root, 'remote.git'), { recursive: true });
  await cp(join(folder, 'seed'), join(root, 'seed'), { recursive: true });
  await new Git(join(root, 'seed')).run(['remote', 'set-url', 'origin', pathToFileURL(join(root, 'remote.git')).href]);
}

export async function createFixture(): Promise<Fixture> {
  const root = await temporaryDirectory('state-test-');
  // Release smoke scripts run outside node:test, where nothing would remove a template.
  if (process.env.NODE_TEST_CONTEXT) await copyRepositories(root);
  else await createRepositories(root);
  return fixtureAt(root);
}

/**
 * A new fixture holding a copy of everything in `from`'s folder: its remote,
 * seeding copy, clones and other files, as they are now. The repositories'
 * paths are moved to the copy (remote URLs, and the reflogs that name
 * them), so nothing in the copy refers to `from`. A test that needs the same
 * starting state as many others builds it once and copies it for each.
 */
export async function copyFixture(from: Fixture): Promise<Fixture> {
  const root = await temporaryDirectory('state-test-');
  // File by file and synchronously: a fixture is a few hundred small files, which `fs.cp` copies many times slower.
  const moves: Array<[string, string]> = [[pathToFileURL(from.root).href, pathToFileURL(root).href], [from.root, root]];
  /** Copies `source` to `target`; `inGit` is the path of `source` inside a repository's git folder ('' for the folder itself), when it is in one. */
  const copyFolder = (source: string, target: string, inGit: string | undefined) => {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const from = join(source, entry.name);
      const to = join(target, entry.name);
      const gitPath = inGit === undefined ? undefined : inGit === '' ? entry.name : `${inGit}/${entry.name}`;
      if (entry.isDirectory()) copyFolder(from, to, gitPath ?? (entry.name === '.git' || entry.name.endsWith('.git') ? '' : undefined));
      else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
      else if (gitPath !== undefined && (gitPath === 'config' || gitPath === 'FETCH_HEAD' || gitPath.startsWith('logs/'))) {
        // The repository's own paths: its remote's URL, and the clone and fetch lines of FETCH_HEAD and the reflogs.
        writeFileSync(to, moves.reduce((text, [old, now]) => text.split(old).join(now), readFileSync(from, 'utf8')), { mode: statSync(from).mode });
      } else copyFileSync(from, to);
    }
  };
  copyFolder(from.root, root, undefined);
  return fixtureAt(root);
}

/** Fixtures as `seededFixture` first built them, by name, for this process. */
const seededTemplates = new Map<string, Promise<Fixture>>();

/**
 * The fixture `build` makes, made once per process under `name`: the first
 * call returns what `build` made, and each later call a copy of it as it was
 * when `build` finished (`copyFixture`). For setups that many tests of a file
 * share and that only write repositories.
 */
export async function seededFixture(name: string, build: () => Promise<Fixture>): Promise<Fixture> {
  const template = seededTemplates.get(name);
  if (template !== undefined) return copyFixture(await template);
  const built = await build();
  const copy = copyFixture(built);
  seededTemplates.set(name, copy);
  // A template that failed is built again by the next call.
  copy.catch(() => seededTemplates.delete(name));
  await copy;
  return built;
}

/** The fixture whose remote and seeding copy are in `root`. */
function fixtureAt(root: string): Fixture {
  const bare = join(root, 'remote.git');
  const url = pathToFileURL(bare).href;
  const top = new Git(root);
  const remote = new Git(bare);

  const work = join(root, 'seed');
  const seedGit = new Git(work, {
    GIT_AUTHOR_NAME: IDENTITY.name,
    GIT_AUTHOR_EMAIL: IDENTITY.email,
    GIT_COMMITTER_NAME: IDENTITY.name,
    GIT_COMMITTER_EMAIL: IDENTITY.email,
  });

  return {
    root,
    url,
    remote,
    async clone(name) {
      const dir = join(root, name);
      await top.run(['clone', '--quiet', '--no-checkout', url, dir]);
      return new Git(dir);
    },
    async seed(files, options = {}) {
      const branch = options.branch ?? 'main';
      if (options.lfs !== undefined) {
        const lines = options.lfs.map((pattern) => `${pattern} filter=lfs diff=lfs merge=lfs -text\n`).join('');
        await writeFile(join(work, '.gitattributes'), lines);
      }
      for (const path of options.remove ?? []) await rm(join(work, path));
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(work, path)), { recursive: true });
        await writeFile(join(work, path), content, { mode: options.executable?.includes(path) ? 0o755 : 0o644 });
      }
      await seedGit.run(['add', '--all']);
      await seedGit.run(['commit', '--quiet', '--allow-empty', '-m', 'Seed']);
      await seedGit.run(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { env: { GIT_LFS_SKIP_SMUDGE: undefined } });
    },
    async cleanup() {
      await removeTemporaryDirectory(root);
    },
  };
}

/** Counts the LFS objects stored locally in a clone. */
export async function countLocalLfsObjects(git: Git): Promise<number> {
  const dir = join(git.dir, '.git', 'lfs', 'objects');
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

export interface FakeLfsServer {
  /** The LFS endpoint, for a clone's `lfs.url`. */
  url: string;
  /** Requests received, as `METHOD path`: a download is a `GET`. */
  requests: string[];
  /** The `Authorization` header of each request, empty when it had none. */
  authorizations: string[];
  /** An HTTP status the batch API answers the whole request with, instead of an answer per object. */
  failBatch?: number;
  /** HTTP statuses the batch API answers single objects with, by LFS object id, instead of its usual answer. */
  objectErrors: Map<string, number>;
  close(): Promise<void>;
}

/**
 * A Git LFS server on 127.0.0.1 that holds the objects of `contents`: its
 * batch API offers a download for each of them and answers every other
 * object with a 404 error, and it serves the content of those it holds.
 */
export async function fakeLfsServer(contents: readonly Buffer[]): Promise<FakeLfsServer> {
  const held = new Map(contents.map((content) => [createHash('sha256').update(content).digest('hex'), content]));
  let base = '';
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      fake.requests.push(`${request.method} ${request.url}`);
      fake.authorizations.push(request.headers.authorization ?? '');
      if (request.method === 'POST' && request.url === '/info/lfs/objects/batch') {
        if (fake.failBatch !== undefined) {
          response.writeHead(fake.failBatch, { 'content-type': 'application/vnd.git-lfs+json' });
          response.end(JSON.stringify({ message: 'Batch refused' }));
          return;
        }
        const batch = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { objects: Array<{ oid: string; size: number }> };
        const objects = batch.objects.map(({ oid, size }) =>
          fake.objectErrors.has(oid)
            ? { oid, size, error: { code: fake.objectErrors.get(oid), message: 'Object refused' } }
            : held.has(oid)
            ? { oid, size, authenticated: true, actions: { download: { href: `${base}/objects/${oid}` } } }
            : { oid, size, error: { code: 404, message: 'Object does not exist' } },
        );
        response.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
        response.end(JSON.stringify({ transfer: 'basic', objects }));
        return;
      }
      const content = request.method === 'GET' ? held.get((request.url ?? '').replace('/objects/', '')) : undefined;
      response.writeHead(content === undefined ? 404 : 200);
      response.end(content);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fake: FakeLfsServer = {
    url: `${base}/info/lfs`,
    requests: [],
    authorizations: [],
    objectErrors: new Map(),
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
  return fake;
}

/** Reads a ref of the bare remote, or null. */
export async function remoteRef(fixture: Fixture, ref: string): Promise<string | null> {
  const result = await fixture.remote.run(['rev-parse', '--verify', '--quiet', ref], { okCodes: [0, 1] });
  return result.code === 0 ? result.stdout.toString('utf8').trim() : null;
}

/** The author and committer of a merge the fake GitHub makes. */
const GITHUB_MERGER = { GIT_AUTHOR_NAME: 'sync-app[bot]', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@example.com' };

/**
 * The tree GitHub's merge of `sha` into `base` makes, or undefined where
 * GitHub calls the pull request conflicting. GitHub's merge does not pair a
 * rename on one side with an edit of the old path on the other: it refuses
 * such a head, even where git's own merge detects the rename, so the fake
 * merges without rename detection. It also refuses a head with more than one
 * merge base against `base` (a criss-cross), which git's recursive merge
 * merges.
 */
export async function githubMergeTree(fixture: Fixture, base: string, sha: string): Promise<string | undefined> {
  const bases = (await fixture.remote.run(['merge-base', '--all', base, sha], { okCodes: [0, 1] })).stdout.toString('utf8').split('\n').filter(Boolean);
  if (bases.length > 1) return undefined;
  const merged = await fixture.remote.run(['-c', 'merge.renames=false', 'merge-tree', '--write-tree', base, sha], { okCodes: [0, 1] });
  return merged.code === 0 ? merged.stdout.toString('utf8').split('\n')[0] as string : undefined;
}

/**
 * Merges a pull request in the bare remote as GitHub does: a merge commit,
 * only while the head is still `sha` (409 otherwise), and refused as
 * conflicting (405) where `githubMergeTree` finds no merge.
 */
export async function mergeOnGitHub(fixture: Fixture, pr: { head: string; base: string; number: number }, sha: string, message?: string): Promise<{ sha: string } | { status: number; message?: string }> {
  if ((await remoteRef(fixture, `refs/heads/${pr.head}`)) !== sha) return { status: 409 };
  const base = await remoteRef(fixture, `refs/heads/${pr.base}`);
  if (base === null) return { status: 422 };
  const tree = await githubMergeTree(fixture, base, sha);
  if (tree === undefined) return { status: 405, message: 'Pull Request has merge conflicts' };
  const commit = (await fixture.remote.text(['commit-tree', tree, '-p', base, '-p', sha, '-m', message ?? `Merge pull request #${pr.number} from owner/${pr.head}`], { env: GITHUB_MERGER })).trim();
  await fixture.remote.run(['update-ref', `refs/heads/${pr.base}`, commit, base]);
  return { sha: commit };
}

/** Commits by `IDENTITY`, whatever the machine's own git identity is. */
const IDENTITY_ENV = { GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email };

/** The key the run tests' sync holds: their Linear client secret and repository. */
export const TEST_PUSHED_KEY = new PushedKey('client-secret', 'owner/repo');

/**
 * Signs every suspension episode of `entries` as the sync's lane push does (`PushedKey.episodeMac`), for the head it
 * names. Tests that forge one field of an episode call it to reach the check behind the episode's signature.
 */
export function signEpisodes(entries: Iterable<IdEntry>, ref = 'refs/heads/mdbisync/suspended', key: PushedKey = TEST_PUSHED_KEY): void {
  for (const entry of entries) if (entry.suspended !== undefined) {
    delete entry.suspended.mac;
    entry.suspended.mac = key.episodeMac(ref, entry.id, entry.suspended);
  }
}

/**
 * Moves `ref` to a copy of its commit that the sync signed, as its own
 * capture would record it: the same tree, parents and message. Tests that
 * stand in for the sync's capture by pushing to the `linear` state ref call it.
 */
export async function signTip(git: Git, ref = 'refs/mdbisync/linear', key: PushedKey = TEST_PUSHED_KEY): Promise<Oid> {
  const old = await git.text(['rev-parse', ref]);
  const [tree, ...parents] = (await git.text(['show', '-s', '--format=%T %P', old])).split(' ').filter(Boolean) as [Oid, ...Oid[]];
  const raw = (await git.run(['cat-file', 'commit', old])).stdout.toString('utf8');
  const text = signObservation(key)(tree, parents, raw.slice(raw.indexOf('\n\n') + 2));
  const signed = await git.text(['commit-tree', '--no-gpg-sign', tree, ...parents.flatMap((parent) => ['-p', parent]), '-F', '-'], { input: text, env: IDENTITY_ENV });
  await git.run(['update-ref', ref, signed, old]);
  return signed;
}
