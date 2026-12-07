// Folders as nested pages: what the nesting journeys read in Linear and how
// they compare it with the tracked tree.
//
// The expected place of each file comes from the product's own mapping
// (`expectedPageOf`); this module only reads Linear's page tree, by id, and
// reports where the two disagree. The scenarios name pages by selector:
// `created` (the page `linear.create-page` made), `none` (top level), or a
// document target as `targetPath` reads it, remembered by id the first time
// it is used so a later move of its file does not lose it.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { owningFolder, type Folder } from './corpus.ts';
import { pathFitsTitle } from './checks.ts';
import { documentId, live, targetPath } from './step-helpers.ts';
import type { RunContext } from './context.ts';
import { REPO_ROOT } from './engine.ts';
import { EnvBlockedError } from './results.ts';
import type { IdMap } from '../../../src/state/index.ts';
import { childFolder, folderTitle, isGeneratedHeading, nestZone, type ZoneNesting } from '../../../src/mapping/nesting.ts';

/** Levels Linear allows, the top one included ("Page depth exceeded" past it). */
const PAGE_DEPTH = 5;

/** A document as the nesting journeys read it: with its parent. */
export interface Page {
  id: string;
  title: string;
  content: string;
  parentId: string | null;
  projectId: string | null;
  teamId: string | null;
  trashed: boolean;
  archived: boolean;
}

/**
 * Where a synchronized file's document belongs: under `chain` (zone-relative
 * folder names, top level first), titled `title`. For a folder text, `folder`
 * is the zone-relative path of the folder the document represents.
 */
export interface ExpectedPage {
  chain: string[];
  title: string;
  folder?: string;
}

/** The expected page of a path, or null for a path that maps to no document of its own. */
export type ExpectPage = (path: string, folders: readonly Folder[], files: ReadonlySet<string>) => ExpectedPage | null;

const PAGE_FIELDS = 'id title content trashed archivedAt parentDocument { id } project { id } team { id }';

interface PageNode {
  id: string; title: string; content: string | null; trashed: boolean | null; archivedAt: string | null;
  parentDocument: { id: string } | null; project: { id: string } | null; team: { id: string } | null;
}

function toPage(node: PageNode): Page {
  return {
    id: node.id, title: node.title, content: node.content ?? '', parentId: node.parentDocument?.id ?? null,
    projectId: node.project?.id ?? null, teamId: node.team?.id ?? null, trashed: node.trashed === true, archived: node.archivedAt !== null,
  };
}

/** Reads documents by id as the harness's editor (not the app whose budget the engine uses). */
async function readByIds(ctx: RunContext, ids: readonly string[]): Promise<Page[]> {
  const pages: Page[] = [];
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    const data = await live(ctx).world.client.request<{ documents: { nodes: PageNode[] } }>(
      'NestingPages', 'query',
      `query NestingPages($ids: [ID!]) { documents(first: 50, includeArchived: true, filter: { id: { in: $ids } }) { nodes { ${PAGE_FIELDS} } } }`,
      { ids: batch },
    );
    pages.push(...data.documents.nodes.map(toPage));
  }
  return pages;
}

/** The live pages directly under the given parents. */
async function readChildren(ctx: RunContext, parentIds: readonly string[]): Promise<Page[]> {
  const pages: Page[] = [];
  for (let start = 0; start < parentIds.length; start += 50) {
    const batch = parentIds.slice(start, start + 50);
    let after: string | null = null;
    do {
      const data: { documents: { nodes: PageNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await live(ctx).world.client.request(
        'NestingChildren', 'query',
        `query NestingChildren($ids: [ID!], $after: String) { documents(first: 100, after: $after, filter: { parentDocument: { id: { in: $ids } } }) { nodes { ${PAGE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { ids: batch, after },
      );
      pages.push(...data.documents.nodes.map(toPage));
      after = data.documents.pageInfo.hasNextPage ? data.documents.pageInfo.endCursor : null;
    } while (after !== null);
  }
  return pages;
}

/**
 * The run's page tree: every mapped document, each of its ancestors, and the
 * live pages under any of them. Ancestors are read level by level, so a tree
 * of `PAGE_DEPTH` levels takes at most that many rounds.
 */
export async function readTree(ctx: RunContext, ids: IdMap): Promise<Map<string, Page>> {
  const tree = new Map<string, Page>();
  let wanted = [...new Set([...ids.values()].map((entry) => entry.id))];
  for (let round = 0; wanted.length > 0 && round <= PAGE_DEPTH; round += 1) {
    for (const page of await readByIds(ctx, wanted)) tree.set(page.id, page);
    wanted = [...new Set([...tree.values()].flatMap((page) => (page.parentId === null || tree.has(page.parentId) ? [] : [page.parentId])))];
  }
  for (const child of await readChildren(ctx, [...tree.keys()])) if (!tree.has(child.id)) tree.set(child.id, child);
  return tree;
}

/** Titles of a page's ancestors, top level first. */
export function chainOf(tree: ReadonlyMap<string, Page>, page: Page): Page[] {
  const chain: Page[] = [];
  for (let parent = page.parentId; parent !== null; parent = tree.get(parent)?.parentId ?? null) {
    const node = tree.get(parent);
    if (node === undefined || chain.length > PAGE_DEPTH) break;
    chain.unshift(node);
  }
  return chain;
}

/**
 * Whether the parent at `index` of an expected chain of folders fits a page's title: the folder is the title, or
 * the product's folder name for it under the folders before it (`childFolder`).
 */
function segmentFits(chain: readonly string[], index: number, title: string, rootZone: boolean): boolean {
  const name = chain[index] as string;
  if (name === title) return folderTitle(name, rootZone && index === 0) === name;
  try {
    return childFolder(index === 0 ? null : chain.slice(0, index).join('/'), title, rootZone) === chain.slice(0, index + 1).join('/');
  } catch {
    return false;
  }
}

function isLivePage(page: Page | undefined): page is Page {
  return page !== undefined && !page.trashed && !page.archived;
}

function placeKey(page: Page): string {
  return page.projectId !== null ? `project:${page.projectId}` : `team:${page.teamId}`;
}

/**
 * Where Linear's page tree and the tracked tree disagree, one line per
 * problem, by path. Checked for every synchronized file with an id:
 *
 * - its document is live, under parents titled as its folders, with its title;
 * - every folder is one page: all files of a folder share one parent, and a
 *   folder text's document is that parent;
 * - a folder without a text in git holds only the generated heading `# <folder>`;
 * - no live page sits under a mapped page without a file of its own or being a folder.
 *
 * `headingFits` says whether a text is the generated heading of a folder
 * title (the product's normalized comparison).
 */
export function nestingProblems(
  files: ReadonlySet<string>,
  ids: IdMap,
  tree: ReadonlyMap<string, Page>,
  folders: readonly Folder[],
  expect: ExpectPage,
  headingFits: (text: string, title: string) => boolean,
): string[] {
  const problems: string[] = [];
  // Zone-relative folder key → the page ids seen for it.
  const folderPages = new Map<string, Set<string>>();
  const folderTexts = new Map<string, string>();
  const zoneOf = (path: string) => owningFolder(path, folders)?.folder ?? '';
  const note = (key: string, id: string) => {
    const seen = folderPages.get(key) ?? new Set<string>();
    seen.add(id);
    folderPages.set(key, seen);
  };
  for (const path of [...files].sort()) {
    const entry = ids.get(path);
    if (entry === undefined) continue;
    const expected = expect(path, folders, files);
    if (expected === null) continue;
    const page = tree.get(entry.id);
    if (!isLivePage(page)) {
      problems.push(`${path}: its document is not live in Linear`);
      continue;
    }
    // A folder text's title is its folder's name, read as the product names a folder for a title.
    const zone = zoneOf(path);
    const rootZone = zone === '';
    const titled = expected.folder === undefined ? pathFitsTitle(expected.title, page.title, page.id)
      : segmentFits(expected.folder.split('/'), expected.chain.length, page.title, rootZone);
    if (!titled) problems.push(`${path}: titled "${page.title}", not "${expected.title}"`);
    const chain = chainOf(tree, page);
    const fits = chain.length === expected.chain.length && chain.every((node, index) => segmentFits(expected.chain, index, node.title, rootZone));
    if (!fits) {
      const titles = expected.chain.map((name, index) => folderTitle(name, rootZone && index === 0));
      problems.push(`${path}: under ${chain.map((node) => node.title).join(' › ') || 'the top level'}, not ${titles.join(' › ') || 'the top level'}`);
    }
    if (chain.some((node) => placeKey(node) !== placeKey(page))) problems.push(`${path}: a parent is in another container`);
    // Each folder on the way, by its zone and its folders: one page for all files below it. Only a page in its
    // place speaks for its folders: a misplaced one is reported above, not taken for a second page of a folder.
    if (fits) for (const [index, node] of chain.entries()) note(`${zone}|${expected.chain.slice(0, index + 1).join('/')}`, node.id);
    if (expected.folder !== undefined) {
      const key = `${zone}|${expected.folder}`;
      if (fits) note(key, page.id);
      folderTexts.set(key, path);
    }
  }
  for (const [key, pages] of folderPages) {
    const bar = key.indexOf('|');
    const folder = `${key.slice(0, bar)}/${key.slice(bar + 1)}`;
    if (pages.size > 1) {
      problems.push(`folder ${folder} is ${pages.size} pages`);
      continue;
    }
    const page = tree.get([...pages][0] as string) as Page;
    if (!folderTexts.has(key) && !headingFits(page.content, page.title)) problems.push(`folder ${folder} has no text in git, but its page holds more than the generated heading`);
  }
  const mapped = new Set([...ids.values()].map((entry) => entry.id));
  const folderIds = new Set([...folderPages.values()].flatMap((pages) => [...pages]));
  for (const page of tree.values()) {
    if (!isLivePage(page) || mapped.has(page.id) || folderIds.has(page.id)) continue;
    const parent = page.parentId === null ? undefined : tree.get(page.parentId);
    if (parent !== undefined && (mapped.has(parent.id) || folderIds.has(parent.id))) problems.push(`page "${page.title}" under "${parent.title}" has no file`);
  }
  return problems;
}

/** A path relative to its zone folder ('' for the repository root). */
function underZone(path: string, zone: string): string {
  return zone === '' ? path : path.slice(zone.length + 1);
}

const zoneCache = new WeakMap<ReadonlySet<string>, Map<string, ZoneNesting>>();

/** The product's placement (`nestZone`) of every file of a zone, once per tracked tree. */
function zoneNesting(zone: string, folders: readonly Folder[], files: ReadonlySet<string>): ZoneNesting {
  const byZone = zoneCache.get(files) ?? new Map<string, ZoneNesting>();
  zoneCache.set(files, byZone);
  let nesting = byZone.get(zone);
  if (nesting === undefined) {
    const paths = [...files].filter((path) => owningFolder(path, folders)?.folder === zone).map((path) => underZone(path, zone));
    // The zone's own README.md is its annotation, not a document.
    nesting = nestZone(paths.filter((path) => path !== 'README.md'), zone === '');
    byZone.set(zone, nesting);
  }
  return nesting;
}

const chainOfFolder = (folder: string | null): string[] => (folder === null ? [] : folder.split('/'));

/**
 * The expected page of a synchronized path, from the product's own mapping: a folder text takes its
 * folder's place, a document its own; a displaced file, the zone annotation and a path outside every zone map to
 * none.
 */
export const expectedPageOf: ExpectPage = (path, folders, files) => {
  const zone = owningFolder(path, folders);
  if (zone === null) return null;
  const nesting = zoneNesting(zone.folder, folders, files);
  const relative = underZone(path, zone.folder);
  const folder = nesting.folders.find((candidate) => candidate.text === relative);
  if (folder !== undefined) return { chain: chainOfFolder(folder.parent), title: folder.title, folder: folder.folder };
  const document = nesting.documents.get(relative);
  return document === undefined ? null : { chain: chainOfFolder(document.parent), title: document.title };
};

/** Whether a page's text is only the generated heading of its title (`isGeneratedHeading`). */
export function isFolderHeading(text: string, title: string): boolean {
  return isGeneratedHeading(title, text);
}

/** Mapped document ids at the start that no longer map to a live document. */
export function lostIds(before: IdMap, now: IdMap, tree: ReadonlyMap<string, Page>): string[] {
  const present = new Map([...now].map(([path, entry]) => [entry.id, path]));
  return [...before].flatMap(([path, entry]) => (present.has(entry.id) && isLivePage(tree.get(entry.id)) ? [] : [path])).sort();
}

/** Folder READMEs on the tracked branch now that were not at the start and that no scenario git step wrote. */
export function readmesAdded(before: ReadonlySet<string>, now: ReadonlySet<string>, written: ReadonlySet<string>): string[] {
  return [...now].filter((path) => /(^|\/)README\.md$/.test(path) && !before.has(path) && !written.has(path)).sort();
}

// --- page selectors -----------------------------------------------------------------------

const PAGES = 'nesting.pages';

function remembered(ctx: RunContext): Map<string, string> {
  let pages = ctx.observations.get(PAGES) as Map<string, string> | undefined;
  if (pages === undefined) {
    pages = new Map();
    ctx.observations.set(PAGES, pages);
  }
  return pages;
}

/** Remembers the page a selector named, so a later step finds it after its file moved. */
export function rememberPage(ctx: RunContext, selector: string, id: string): void {
  if (!remembered(ctx).has(selector)) remembered(ctx).set(selector, id);
}

/** The page a selector names; null for `none` (the top level). */
export async function pageOf(ctx: RunContext, selector: string): Promise<string | null> {
  if (selector === 'none') return null;
  if (selector === 'created') {
    const created = ctx.observations.get('linear.created');
    if (typeof created !== 'string') throw new Error('the selector "created" needs a linear.create-page or linear.create step before it');
    return created;
  }
  const known = remembered(ctx).get(selector);
  if (known !== undefined) return known;
  const id = await documentId(ctx, targetPath(ctx, selector));
  rememberPage(ctx, selector, id);
  return id;
}

// --- a repository the last title-path release synced -----------------------------------

/** The last release that encodes folders as title paths: a `title-paths` setup syncs with it. */
const TITLE_PATH_RELEASE = 'v1.0.4';

/** The environment variable that names a run's own engine (`engineEntry`). */
export const ENGINE_ENV = 'MDBISYNC_ENGINE';

/**
 * Unpacks the release's `dist/` from its tag into the run folder and returns its command line. The tag
 * must be in the clone the harness runs from (`git fetch --tags`); without it the scenario cannot start.
 */
function releaseEngine(runDir: string, repoRoot: string, tag = TITLE_PATH_RELEASE): string {
  const archive = spawnSync('git', ['archive', '--format=tar', tag, 'dist'], { cwd: repoRoot, maxBuffer: 512 * 1024 * 1024 });
  if (archive.status !== 0) throw new EnvBlockedError(`release ${tag} is not in this clone (fetch its tag): ${archive.stderr.toString().trim()}`);
  const dir = join(runDir, `release-${tag}`);
  mkdirSync(dir, { recursive: true });
  const unpacked = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout });
  if (unpacked.status !== 0) throw new EnvBlockedError(`release ${tag} could not be unpacked: ${unpacked.stderr.toString().trim()}`);
  const entry = join(dir, 'dist', 'cli.js');
  if (!existsSync(entry)) throw new EnvBlockedError(`release ${tag} has no dist/cli.js`);
  return entry;
}

/**
 * Setup fixture `title-paths`: the run syncs with the last title-path release, from the initial sync
 * until the scenario's `run.upgrade` step, which hands the repository to the engine under test.
 */
export const TITLE_PATHS_FIXTURE = {
  async beforeSync(ctx: RunContext): Promise<void> {
    if (!ctx.scenario.steps.some((step) => step.kind === 'run' && step.action === 'upgrade')) throw new Error('the title-paths fixture needs a run.upgrade step');
    // Kept apart from the faults' environment, which a fault step may clear.
    ctx.engine.release = releaseEngine(ctx.runDir, REPO_ROOT);
  },
};

/** Both sides as `run.upgrade` found them, before the engine under test ran (`nesting.changedSinceUpgrade`). */
export const UPGRADE_VIEW = 'nesting.atUpgrade';

/** `run.upgrade`: the following runs use the engine under test. */
export function upgradeEngine(ctx: RunContext): void {
  if (ctx.engine.release === undefined) throw new Error('run.upgrade needs the title-paths setup fixture');
  delete ctx.engine.release;
}
