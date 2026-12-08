// Reads what the initial sync plans with: the text of every mapped file of
// the tracked branch (colliding ones included, so they are linted too) and
// all documents of every annotated place, including trash. Reads only.

import { assessCapacity, containerKey, readContainerDocuments } from '../run/capacity.ts';
import { type LinearDocument } from '../linear/index.ts';
import { type RunContext } from '../run/preflight.ts';
import { parseInitialSyncProgress, readBlobs, readFolders, readIds, readInitialSyncProgress, readUploads } from '../state/index.ts';
import { type InitialSyncPlan, type PlaceDocuments, type PlanInput, SEGMENT, annotatedPlaces, leaveOutAtWrite, newFolderPages, pathTitleChain, planInitialSync, plannedAdditions, provenancePlan } from './plan.ts';
import { predictUploadLeaveOuts } from './uploads.ts';
import { readPlainLinkProvenance } from './provenance.ts';
import { renamesBetween } from '../sync/merge.ts';
import { zoneAt } from '../sync/tracked-places.ts';
import { listPaths } from '../state/objects.ts';
import { MAPPING_TREE_BYTES } from '../mapping/blobs.ts';
import { type Place, isMarkdownPath, placeOf, zoneFolder } from '../mapping/index.ts';
import { folderOf } from '../mapping/annotations.ts';

export interface PlanSources {
  input: PlanInput;
  containers: Map<string, LinearDocument[]>;
  /** Every listed document, by id. */
  documents: Map<string, LinearDocument>;
}

/**
 * Lists all documents for counts, then reads live content in batches for a
 * confirmed run. Bodies of trashed and archived documents are not needed.
 * A live document whose read by id no longer matches its listing (another
 * place, title or state, a later edit, or gone) is `changed`, with what
 * the read returned: the plan leaves it out, and its listing, which holds
 * no content, is never a body.
 */
export async function readPlanSources(context: RunContext, options: { withContent?: boolean } = {}): Promise<PlanSources> {
  const { git, mapping, linear } = context;
  const files = [...mapping.documents, ...mapping.leftOut];
  const blobs = await readBlobs(git, files.map((file) => file.oid));
  const texts = new Map(files.map((file) => [file.path, (blobs.get(file.oid) as Buffer).toString('utf8')]));
  const places: PlaceDocuments[] = [];
  const documents = new Map<string, LinearDocument>();
  const changed = new Map<string, LinearDocument | null>();
  const containers = await readContainerDocuments(context);
  if (options.withContent) {
    // A listing can hold one id twice (once per page or place): each copy must match.
    const listed = [...containers.values()].flat().filter((document) => !document.trashed && document.archivedAt === null);
    const read = new Map((await linear.getDocuments([...new Set(listed.map((document) => document.id))], { withContent: true })).map((document) => [document.id, document]));
    for (const document of listed) {
      const live = read.get(document.id);
      if (live === undefined || !unchangedSince(live, document)) changed.set(document.id, live ?? null);
    }
    for (const [id, live] of read) if (!changed.has(id)) documents.set(id, live);
  }
  for (const { place } of annotatedPlaces(mapping.zones)) {
    const listed = containers.get(containerKey(context, place)) as LinearDocument[];
    for (const document of listed) if (!documents.has(document.id)) documents.set(document.id, document);
    places.push({ place, documents: listed });
  }
  return { input: { mapping, texts, places, facts: linear.facts, changed }, documents, containers };
}

/**
 * Whether a document Linear returns now is still the one read before: same
 * place, title and state, and no change since (`updatedAt`).
 */
export function unchangedSince(now: LinearDocument, before: LinearDocument): boolean {
  return now.id === before.id && now.title === before.title && now.projectId === before.projectId && now.teamId === before.teamId
    && now.trashed === before.trashed && now.archivedAt === before.archivedAt && now.updatedAt === before.updatedAt;
}

/**
 * The dry run's plan: what a confirmed run would do, with the container
 * counts it checks before writing and the documents its uploads would leave
 * out already listed as left out. Uploads and downloads nothing.
 *
 * @param options.remote the remote the run reads LFS objects from
 * @param options.cap the document cap of the run's containers
 */
export async function planFromRepository(context: RunContext, options: { remote: string; cap?: number | undefined }): Promise<InitialSyncPlan> {
  const sources = await readPlanSources(context);
  const plan = planInitialSync({ ...sources.input, ...(await resumedIds(context)) });
  // Counted as the confirmed run counts them: before the uploads leave any document out.
  plan.capacity = assessCapacity(context, sources.containers, plannedAdditions(plan), options.cap);
  const uploads = await readUploads(context.git, context.fetched.state.uploads, context.pushedKey);
  // The provenance the confirmed run rebuilds, so the dry run leaves out what it would.
  const { plainFiles, unknown } = await readPlainLinkProvenance(context.git, context.fetched.state, context.fetched.tracked, provenancePlan(plan), 'git-to-linear');
  const predicted = leaveOutAtWrite(plan, await predictUploadLeaveOuts(context.git, context.fetched.tracked, plan, sources.input.texts, uploads, { remote: options.remote, plainFiles, unknownProvenance: unknown }));
  // The folder pages as the confirmed run makes them, after those leave-outs; the counts above stay as they were.
  return { ...predicted, newPages: newFolderPages(context.mapping, predicted) };
}

/**
 * The ids an unfinished initial sync recorded, by path, while the `ids` ref is at its progress commit: a resumed run
 * keeps its documents by them, and matches none that waits at the top level for its file to another file by its title
 * (`PlanInput.resumedIds`). With them, the files git renamed since the stopped run's tracked commit
 * (`PlanInput.resumedRenames`).
 */
export async function resumedIds(context: RunContext): Promise<Pick<PlanInput, 'resumedIds' | 'resumedRenames' | 'resumedCreated' | 'resumedUnchanged'>> {
  const { git, fetched } = context;
  const progress = await readInitialSyncProgress(git, fetched.state.ids);
  if (progress === null) return {};
  const ids = new Map([...(await readIds(git, fetched.state.ids))].map(([path, entry]) => [path, entry.id]));
  // The folders' pages it recorded: a README's document that became its folder's page left `ids` for `folders.json`.
  const pages = new Map([...(await readFolders(git, fetched.state.ids))].map(([folder, entry]) => [entry.id, folder]));
  // Each run of the unfinished sync recorded the commit it wrote from, newest first, until the first commit that is not
  // its progress. A path recorded by an earlier run may have been renamed since that commit, also when a later run
  // stopped before it took the rename in; and the first path an id was recorded for, in that run's tree, is the title
  // and place its document was created with.
  const tracked = new Set<string>();
  const firstRecorded = new Map<string, { path: string; tracked: string }>();
  const BATCH = 64;
  walk: for (let skip = 0; ; skip += BATCH) {
    const log = (await git.text(['log', `--max-count=${BATCH}`, `--skip=${skip}`, '--format=%H%x00%B%x00', fetched.state.ids as string])).split('\0');
    if (log.length < 2) break;
    for (let index = 0; index + 1 < log.length; index += 2) {
      const commit = (log[index] as string).trim();
      const recorded = parseInitialSyncProgress(log[index + 1] as string);
      if (recorded === null) break walk;
      if (recorded.tracked === null) continue;
      if (recorded.tracked !== fetched.tracked) tracked.add(recorded.tracked);
      for (const [path, entry] of await readIds(git, commit)) firstRecorded.set(entry.id, { path, tracked: recorded.tracked });
    }
  }
  const renames = new Map<string, string>();
  const commits = new Map<string, boolean>();
  const isCommit = async (oid: string) => commits.get(oid) ?? commits.set(oid, (await git.objectInfo(oid))?.type === 'commit').get(oid)!;
  for (const from of tracked) {
    // Without that commit (the branch was rewritten), no rename since it is known: its documents stay as they are.
    if (!(await isCommit(from))) continue;
    for (const [old, renamed] of await renamesBetween(git, from, fetched.tracked)) if (!renames.has(old)) renames.set(old, renamed);
  }
  // The recorded files git holds as at every run's tracked commit: what the unfinished sync wrote them from.
  const blobsAt = async (commit: string) => new Map((await listPaths(git, commit, [...ids.keys()], MAPPING_TREE_BYTES)).map((entry) => [entry.path, entry.oid]));
  const now = await blobsAt(fetched.tracked);
  const unchanged = new Set([...now.keys()]);
  for (const from of tracked) {
    if (!(await isCommit(from))) {
      unchanged.clear();
      break;
    }
    const then = await blobsAt(from);
    for (const path of [...unchanged]) if (then.get(path) !== now.get(path)) unchanged.delete(path);
  }
  const created = new Map<string, { title: string; place: Place }>();
  const zones = new Map<string, Awaited<ReturnType<typeof zoneAt>>>();
  for (const id of new Set(ids.values())) {
    const first = firstRecorded.get(id);
    if (first === undefined || !isMarkdownPath(first.path) || !(await isCommit(first.tracked))) continue;
    const folder = folderOf(first.path);
    const key = `${first.tracked}\0${folder}`;
    if (!zones.has(key)) zones.set(key, await zoneAt(git, first.tracked, folder));
    const zone = zones.get(key);
    if (zone === undefined || zone === null) continue;
    created.set(id, { title: pathTitleChain(zoneFolder(zone), first.path).join(SEGMENT), place: placeOf(zone) });
  }
  return { resumedIds: ids, ...(pages.size === 0 ? {} : { resumedPages: pages }), ...(renames.size === 0 ? {} : { resumedRenames: renames }), ...(created.size === 0 ? {} : { resumedCreated: created }),
    ...(unchanged.size === 0 ? {} : { resumedUnchanged: unchanged }) };
}
