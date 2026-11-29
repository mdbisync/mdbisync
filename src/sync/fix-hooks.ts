import { PRE_COMMIT_CONFIG, readHookConfig } from '../setup/hooks.ts';
import { type Git, type Oid, mapLimit } from '../state/git.ts';

/** Hook ids recorded by CI on the latest commit that changed each left-out file. */
export async function nameFixingHooks(git: Git, tracked: string, files: Array<{ path: string; hooks?: string[] }>): Promise<void> {
  if (files.length === 0) return;
  const config = readHookConfig((await git.showBlob(`${tracked}:${PRE_COMMIT_CONFIG}`)).stdout.toString('utf8').replace(/\n$/, ''));
  const configured = new Set(config.hooks.map((hook) => hook.id));
  await mapLimit(files, 4, async (file) => {
    // Path history follows a merged PR to the commit that supplied its tree.
    // Only the latest change counts: a later human edit must not inherit old attribution.
    const trailers = await git.text(['--literal-pathspecs', 'log', '-1', '--format=%(trailers:key=Pre-commit-fix,valueonly)', tracked, '--', file.path]);
    const hooks = [...new Set(trailers.split('\n').map((id) => id.trim()).filter((id) => configured.has(id)))].sort();
    if (hooks.length > 0) file.hooks = hooks;
  });
}

/**
 * The commit the pre-commit workflow pushes with its fixes: this subject (older workflows add no `Pre-commit-fix`
 * trailers), authored and committed as the workflow token's account. A trailer alone proves nothing: a squash merge
 * of a person's pull request can end with its last commit's trailers.
 */
export const HOOK_FIX_SUBJECT = 'Apply pre-commit fixes';
export const HOOK_FIX_IDENTITY = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' } as const;

/** Commits read for one path before its side counts as edited: a longer history is not judged commit by commit. */
const HOOK_FIX_HISTORY_LIMIT = 64;

/**
 * Whether every change `side` made to `path` since `base` came from fixing hooks: at least one commit that changed
 * the path is the pre-commit workflow's fixing commit (`HOOK_FIX_SUBJECT`, `HOOK_FIX_IDENTITY`), every other one is
 * too, and each merge that changed it holds exactly git's own merge of its two parents at the path. Such a side holds
 * no person's edit of the path, so a conflict there loses nothing when the other side's text is kept; the hooks
 * format it again on the next check. Anything else (a person's commit, a merge resolved by hand, a history too long
 * to read) counts as edited.
 */
export async function onlyHookFixes(git: Git, base: Oid, side: Oid, path: string, depth = 0): Promise<boolean> {
  // Without parent rewriting, a full history lists every commit and merge that differs from a parent at the path.
  const log = await git.text(['--literal-pathspecs', 'log', '--full-history', '-z', `--max-count=${HOOK_FIX_HISTORY_LIMIT + 1}`,
    '--format=%H %P%x1f%s%x1f%an%x1f%ae%x1f%cn%x1f%ce', side, `^${base}`, '--', path]);
  const records = log.split('\0').filter((record) => record !== '');
  if (records.length > HOOK_FIX_HISTORY_LIMIT) return false;
  const bot = (name: string | undefined, email: string | undefined) => name === HOOK_FIX_IDENTITY.name && email === HOOK_FIX_IDENTITY.email;
  let fixes = 0;
  for (const record of records) {
    const fields = record.split('\x1f');
    if (fields.length !== 6) return false;
    const [commit, ...parents] = (fields[0] as string).split(' ');
    if (parents.length <= 1) {
      const [, subject, authorName, authorEmail, committerName, committerEmail] = fields;
      if (subject !== HOOK_FIX_SUBJECT || !bot(authorName, authorEmail) || !bot(committerName, committerEmail)) return false;
      fixes += 1;
    } else if (parents.length > 2 || !(await mergeAddsNothing(git, commit as Oid, parents as [Oid, Oid], path, depth))) return false;
  }
  return fixes > 0;
}

/** How many earlier yields `mergeAddsNothing` follows back before a merge counts as resolved by hand. */
const YIELD_DEPTH = 8;

/**
 * The merge's version of `path` is the one the sync's own merge gives: git's merge of its parents there, or, where
 * git conflicts at the path, one parent's version against a parent that changed it only through fixing hooks (the
 * sync's earlier yield, as `mergeAfterHookFixes` makes it). Any other text is a resolution by hand, also one that
 * keeps a parent's version against git's result. Parents with no common history, or with several merge bases where
 * git conflicts, count as a resolution.
 */
async function mergeAddsNothing(git: Git, merge: Oid, parents: [Oid, Oid], path: string, depth: number): Promise<boolean> {
  const at = async (treeish: string) => (await git.objectInfo(`${treeish}:${path}`))?.oid ?? null;
  const merged = await git.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', parents[0], parents[1]], { okCodes: [0, 1, 128] });
  if (merged.code === 128) return false;
  const [tree, ...unmerged] = merged.stdout.toString('utf8').split('\0');
  if (tree === undefined || tree === '') return false;
  const kept = await at(merge);
  // Another file's conflict in that merge says nothing about this one.
  if (!unmerged.includes(path)) return (await at(tree)) === kept;
  if (depth >= YIELD_DEPTH) return false;
  const bases = (await git.text(['merge-base', '--all', parents[0], parents[1]])).split('\n').filter((line) => line !== '');
  if (bases.length !== 1) return false;
  for (const [index, parent] of parents.entries()) {
    const other = parents[1 - index] as Oid;
    if ((await at(parent)) === kept && (await onlyHookFixes(git, bases[0] as Oid, other, path, depth + 1))) return true;
  }
  return false;
}
