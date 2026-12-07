// Reads what the initial sync plans with: the text of every mapped file of
// the tracked branch (colliding ones included, so they are linted too) and
// all documents of every annotated place, including trash. Reads only.

import { assessCapacity, containerKey, readContainerDocuments } from '../run/capacity.ts';
import { type LinearDocument } from '../linear/index.ts';
import { type RunContext } from '../run/preflight.ts';
import { parseInitialSyncProgress, readBlobs, readIds, readInitialSyncProgress, readUploads } from '../state/index.ts';
import { type InitialSyncPlan, type PlaceDocuments, type PlanInput, annotatedPlaces, leaveOutAtWrite, newFolderPages, planInitialSync, plannedAdditions, provenancePlan } from './plan.ts';
import { predictUploadLeaveOuts } from './uploads.ts';
import { readPlainLinkProvenance } from './provenance.ts';
import { renamesBetween } from '../sync/merge.ts';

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
export async function resumedIds(context: RunContext): Promise<Pick<PlanInput, 'resumedIds' | 'resumedRenames'>> {
  const { git, fetched } = context;
  const progress = await readInitialSyncProgress(git, fetched.state.ids);
  if (progress === null) return {};
  const ids = new Map([...(await readIds(git, fetched.state.ids))].map(([path, entry]) => [path, entry.id]));
  // Each run of the unfinished sync recorded the commit it wrote from: a path recorded by an earlier one may have been
  // renamed since that commit, also when a later run stopped before it took the rename in.
  const messages = (await git.text(['log', '--format=%B%x00', fetched.state.ids as string])).split('\0\n');
  const tracked = new Set<string>();
  for (const message of messages) {
    const recorded = parseInitialSyncProgress(message.replace(/\0$/, ''));
    if (recorded === null) break;
    if (recorded.tracked !== null && recorded.tracked !== fetched.tracked) tracked.add(recorded.tracked);
  }
  const renames = new Map<string, string>();
  for (const from of tracked) {
    // Without that commit (the branch was rewritten), no rename since it is known: its documents stay as they are.
    if ((await git.objectInfo(from))?.type !== 'commit') continue;
    for (const [old, renamed] of await renamesBetween(git, from, fetched.tracked)) if (!renames.has(old)) renames.set(old, renamed);
  }
  return { resumedIds: ids, ...(renames.size === 0 ? {} : { resumedRenames: renames }) };
}
