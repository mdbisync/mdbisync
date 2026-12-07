// The writer's placement pass: before the ordinary writes, each
// zone's documents are brought under their folders' parent documents, and the
// parents of folders without a text are created. `planZoneMigration` decides
// the steps in zone-relative paths; this module gives it the run's state, turns
// its answer into repository paths, and runs the steps against Linear.

import { createHash } from 'node:crypto';
import { type LinearClient, type LinearDocument, type DocumentPatch, type DocumentPlace } from '../linear/client.ts';
import { LinearError, LinearGraphQLError, LinearStoppedError } from '../linear/errors.ts';
import { type Place, type Zone, type ZoneNesting, generatedHeading, isGeneratedHeading, placeOf, zoneFolder } from '../mapping/index.ts';
import { message } from '../messages.ts';
import { type FolderIds } from '../state/index.ts';
import { PageTree } from './depth.ts';
import { type Final, MIGRATION_STEPS_PER_RUN, type MigrationCounts, type MigrationStep, type ZoneMigrationPlan, migrationCounts, planZoneMigration } from './nesting-migration.ts';
import { titleFolder } from './paths.ts';

export interface PlacementInput {
  /** The merge result's zones, by annotated folder, and their nesting, by zone folder. */
  zones: ReadonlyMap<string, Zone>;
  nesting: ReadonlyMap<string, ZoneNesting>;
  /** Document ids of synchronized files, by repository path. */
  ids: ReadonlyMap<string, string>;
  /** `folders.json`: parents of folders without a text, by repository folder. */
  folders: FolderIds;
  /** The documents Linear lists in a place now, trash and archive included. */
  listed: (place: Place) => readonly LinearDocument[];
  /** The documents as this run's capture read them, by id: one changed since waits for the next run. */
  captured?: ReadonlyMap<string, LinearDocument>;
  /**
   * Documents this run's capture left out or blocked: Git does not hold them as Linear does (a folder page renamed to
   * a name the security hooks refused or have not seen keeps its recorded folder). Their corrections wait.
   */
  unaccepted?: ReadonlySet<string>;
  /** Ids reserved for documents an earlier run may not have created yet. */
  reservedIds: ReadonlySet<string>;
  /** The same reservations by repository path: a folder text's page is made under the id its links already name. */
  reserved?: ReadonlyMap<string, string>;
  /** Folder texts restored by the writer; their descendants wait until the restore brings their pages back. */
  restoringTexts?: ReadonlySet<string>;
  newId: () => string;
  limit?: number;
  /**
   * The files that are synchronized, by repository path. A folder gets a page only while one of them lies below it:
   * a folder whose files are all left out has nothing to hold. A folder whose text file is not one of them is planned
   * as a folder without a text.
   */
  synchronized?: ReadonlySet<string>;
  /**
   * Plain files git moved or renamed in their place, by repository path: their own writes move them, after the pass.
   * The pass moves one first only when a page above it could not move deeper with it (see `postponeOverDepthMoves`).
   */
  movedFiles?: ReadonlyMap<string, string>;
}

/** A step of the pass in repository paths, with the place its document lives in. */
/** A move carries the title and parent the page had in the listing the pass was planned from. */
export type PlacementStep = MigrationStep & { place: Place; seen?: { title: string; parentId: string | null; projectId: string | null; teamId: string | null } };

export interface Placement {
  plans: ZoneMigrationPlan[];
  steps: PlacementStep[];
  /** New `folders.json` entries to record before any step runs, by repository folder. */
  reserve: Map<string, string>;
  /** Ids a folder's text file is to have, by repository path: the folder's parent, made or kept by the pass. */
  reserveTexts: Map<string, string>;
  /** Folders whose page waits for its correction (changed in Linear since the capture), by repository path. */
  deferred: string[];
}

/** Plans the pass for every zone, in the order of their folders. */
export function planPlacement(input: PlacementInput): Placement {
  const placement: Placement = { plans: [], steps: [], reserve: new Map(), reserveTexts: new Map(), deferred: [] };
  const finals = new Map<string, Final & { place: Place }>();
  let left = input.limit ?? MIGRATION_STEPS_PER_RUN;
  const zoneOf = new Map<string, Zone>();
  for (const zone of input.zones.values()) zoneOf.set(zoneFolder(zone), zone);
  // Every folder above a synchronized file, found once.
  const above = new Set<string>();
  for (const path of input.synchronized ?? []) for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) above.add(path.slice(0, at));
  for (const folder of [...input.nesting.keys()].sort()) {
    const zone = zoneOf.get(folder);
    if (zone === undefined) continue;
    const all = input.nesting.get(folder) as ZoneNesting;
    const synchronized = input.synchronized;
    const holds = (parent: string) => synchronized === undefined || above.has(inZoneOf(folder, parent));
    // A folder whose text file is left out is a folder without a text here: its page holds only its heading.
    const textSynchronized = (text: string) => synchronized === undefined || synchronized.has(inZoneOf(folder, text));
    const restoring = new Set<string>();
    const nesting: ZoneNesting = {
      ...all,
      folders: all.folders.filter((parent) => {
        if (!holds(parent.folder)) return false;
        if (parent.parent !== null && restoring.has(parent.parent)) {
          restoring.add(parent.folder);
          placement.deferred.push(inZoneOf(folder, parent.folder));
          return false;
        }
        if (parent.text === undefined || input.restoringTexts?.has(inZoneOf(folder, parent.text)) !== true) return true;
        restoring.add(parent.folder);
        return false;
      }).map(({ text, ...parent }) => (text === undefined || !textSynchronized(text) ? parent : { ...parent, text })),
      documents: new Map([...all.documents].filter(([, file]) => file.parent === null || !restoring.has(file.parent))),
    };
    const place = placeOf(zone);
    const inZone = (path: string) => inZoneOf(folder, path);
    const paths = new Set([...nesting.documents.keys(), ...nesting.folders.flatMap((parent) => (parent.text === undefined ? [] : [parent.text]))]);
    const ids = new Map<string, string>();
    for (const path of paths) {
      const id = input.ids.get(inZone(path));
      if (id !== undefined) ids.set(path, id);
    }
    const reservedTexts = new Map<string, string>();
    for (const parent of nesting.folders) {
      const id = parent.text === undefined ? undefined : input.reserved?.get(inZone(parent.text));
      if (parent.text !== undefined && id !== undefined) reservedTexts.set(parent.text, id);
    }
    const movedFiles = new Map<string, string>();
    for (const path of nesting.documents.keys()) {
      const id = input.movedFiles?.get(inZone(path));
      if (id !== undefined) movedFiles.set(path, id);
    }
    const folders = new Map<string, string>();
    for (const parent of nesting.folders) {
      const entry = input.folders.get(inZone(parent.folder));
      if (entry !== undefined) folders.set(parent.folder, entry.id);
    }
    const captured = input.captured;
    const listed = new Map(input.listed(place).map((document) => [document.id, {
      id: document.id,
      title: document.title,
      parentId: document.parentId,
      removed: document.trashed || document.archivedAt !== null,
      asRecorded: input.unaccepted?.has(document.id) !== true && (captured === undefined || sameAsCaptured(document, captured.get(document.id))),
    }]));
    // A folder capture named for a page whose title another parent there took first (`guides~<hash of its id>`) reads
    // as that page's title: the page keeps it, and is not renamed to the folder's spelling.
    nesting.folders = nesting.folders.map((parent) => {
      const id = folders.get(parent.folder) ?? (parent.text === undefined ? undefined : ids.get(parent.text));
      const page = id === undefined ? undefined : listed.get(id);
      const name = parent.folder.slice(parent.folder.lastIndexOf('/') + 1);
      return page !== undefined && page.title !== parent.title && name === suffixedFolder(titleFolder(page.title, folder === '' && parent.parent === null), page.id) ? { ...parent, title: page.title } : parent;
    });
    const seenDocuments = new Map(input.listed(place).map((document) => [document.id, document]));
    const seen = (id: string) => {
      const document = seenDocuments.get(id);
      return document === undefined ? undefined : { seen: { title: document.title, parentId: document.parentId, projectId: document.projectId, teamId: document.teamId } };
    };
    const elsewhere = new Set<string>();
    for (const other of input.zones.values()) {
      if (placeKey(placeOf(other)) === placeKey(place)) continue;
      for (const document of input.listed(placeOf(other))) {
        const before = input.captured?.get(document.id);
        if (!document.trashed && document.archivedAt === null && input.unaccepted?.has(document.id) !== true && (before === undefined || sameAsCaptured(document, before))) elsewhere.add(document.id);
      }
    }
    const plan = planZoneMigration({ nesting, zoneFolder: folder, ids, folders, listed, reservedIds: input.reservedIds, reservedTexts, movedFiles, elsewhere }, left, input.newId);
    for (const [id, final] of plan.finals) finals.set(id, { ...final, path: inZone(final.path), place });
    left -= plan.steps.length;
    placement.plans.push(plan);
    for (const step of plan.steps) {
      placement.steps.push(step.kind === 'create'
        ? { ...step, folder: inZone(step.folder), place, ...(step.textPath === undefined ? {} : { textPath: inZone(step.textPath) }) }
        : { ...step, path: inZone(step.path), place, ...(seen(step.id) ?? {}) });
    }
    for (const [parent, id] of plan.reserve) placement.reserve.set(inZone(parent), id);
    for (const [path, id] of plan.reserveTexts) placement.reserveTexts.set(inZone(path), id);
    placement.deferred.push(...plan.deferred.map(inZone));
  }
  fitSteps(placement, input, finals);
  return placement;
}

/** The folder name capture gives a parent whose title's folder another parent took first. */
export function suffixedFolder(folder: string, id: string): string {
  return `${folder}~${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

function inZoneOf(zone: string, path: string): string {
  return zone === '' ? path : `${zone}/${path}`;
}

/**
 * Keeps every step within Linear's five levels (see depth.ts). The steps are followed on the pages as Linear lists
 * them, in order. Before a step whose page would take pages below the fifth level, those pages go to the top level of
 * their place; after it, each goes where it ends (`finals`): its own later step takes it there, or one added at the
 * end. A page of a folder git no longer has stays at the top level: the run trashes it after its writes. A step with a
 * page in the way that the run cannot place (changed in Linear since the capture, or out of the synchronized
 * folders) waits for a later run, and so do the steps that wait for it.
 */
function fitSteps(placement: Placement, input: PlacementInput, finals: ReadonlyMap<string, Final & { place: Place }>): void {
  const listed = new Map<string, { document: LinearDocument; place: Place }>();
  const places = [...input.zones.values()].map(placeOf).filter((place, at, all) => all.findIndex((other) => placeKey(other) === placeKey(place)) === at);
  for (const place of places) for (const document of input.listed(place)) if (!listed.has(document.id)) listed.set(document.id, { document, place });
  const tree = new PageTree([...listed.values()].map(({ document }) => ({ id: document.id, parentId: document.parentId, title: document.title, live: !document.trashed && document.archivedAt === null })));
  // The place of a top-level page; a page below one is in its place.
  const topPlaces = new Map([...listed].map(([id, { place }]) => [id, place]));
  const placeOfPage = (id: string): Place | undefined => {
    let at = id;
    for (let parent = tree.parentOf(at); parent !== null && parent !== undefined; parent = tree.parentOf(at)) at = parent;
    return topPlaces.get(at);
  };
  const obsolete = new Map(places.flatMap((place) => obsoletePages(input, place)).map((page) => [page.id, page]));
  /** A page as the capture read it and took it in: the pass may take it out of the way and put it back. */
  const settled = (id: string): boolean => {
    const document = listed.get(id)?.document;
    const captured = input.captured?.get(id);
    return document !== undefined && input.unaccepted?.has(id) !== true && (captured === undefined || sameAsCaptured(document, captured));
  };
  const steps = placement.steps;
  // The moves out of the way and back count against the run's limit too; the first deeper move always goes, so a
  // subtree wider than the limit still moves, one per run.
  let room = (input.limit ?? MIGRATION_STEPS_PER_RUN) - steps.length;
  let fitted = false;
  for (let at = 0; at < steps.length; at += 1) {
    const step = steps[at] as PlacementStep;
    if (step.kind === 'create' && !tree.has(step.id)) {
      tree.put(step.id, step.parentId, step.title);
      topPlaces.set(step.id, step.place);
      continue;
    }
    const cut = tree.cut(step.id, tree.levelUnder(step.parentId));
    const extra = cut.length + cut.filter((id) => finals.has(id)).length;
    if (cut.some((id) => !settled(id) || (!finals.has(id) && !obsolete.has(id))) || (extra > 0 && extra > room && fitted)) {
      steps.splice(at, 1);
      at -= 1;
      placement.deferred.push(step.kind === 'create' ? step.folder : step.path);
      continue;
    }
    if (extra > 0) {
      room -= extra;
      fitted = true;
    }
    const aside: PlacementStep[] = cut.map((id) => {
      const document = listed.get(id)?.document;
      return {
        kind: 'move', id, path: finals.get(id)?.path ?? (obsolete.get(id) as { folder: string }).folder, parentId: null, title: tree.titleOf(id) as string,
        folderText: false, aside: true, after: [...step.after], place: placeOfPage(id) as Place,
        ...(document === undefined ? {} : { seen: { title: document.title, parentId: document.parentId, projectId: document.projectId, teamId: document.teamId } }),
      };
    });
    for (const id of cut) {
      topPlaces.set(id, placeOfPage(id) as Place);
      tree.put(id, null, tree.titleOf(id) as string);
    }
    // The deeper move waits for the pages it needs out of the way: made without one of them, Linear refuses it.
    if (cut.length > 0) steps[at] = { ...step, after: [...step.after, ...cut] };
    steps.splice(at, 0, ...aside);
    at += aside.length;
    tree.put(step.id, step.parentId, step.title);
    if (step.parentId === null) topPlaces.set(step.id, step.place);
    for (const id of cut) {
      const final = finals.get(id);
      if (final === undefined || steps.slice(at + 1).some((later) => later.id === id)) continue;
      steps.push({
        kind: 'move', id, path: final.path, parentId: final.parentId, title: final.title, folderText: false, place: final.place,
        after: [step.id, ...(final.waitFor === undefined || final.waitFor === step.id ? [] : [final.waitFor])], ...(final.heading === true ? { heading: true } : {}),
      });
    }
  }
}

/**
 * The pages of folders git no longer has, live in a place and as the capture read them: `folders.json` still names
 * them, and the run trashes them after its writes (see `correctFirst`).
 */
function obsoletePages(input: PlacementInput, place: Place): { id: string; folder: string; title: string; projectId: string | null; teamId: string | null }[] {
  const kept = new Set<string>();
  for (const [zone, nesting] of input.nesting) for (const parent of nesting.folders) kept.add(inZoneOf(zone, parent.folder));
  const listed = new Map(input.listed(place).map((document) => [document.id, document]));
  const pages = [];
  for (const [folder, entry] of input.folders) {
    const document = listed.get(entry.id);
    if (kept.has(folder) || document === undefined || document.trashed || document.archivedAt !== null || input.unaccepted?.has(entry.id) === true) continue;
    const captured = input.captured?.get(entry.id);
    if (captured !== undefined && !sameAsCaptured(document, captured)) continue;
    pages.push({ id: entry.id, folder, title: document.title, projectId: document.projectId, teamId: document.teamId });
  }
  return pages;
}

const placeKey = (place: Place): string => (place.kind === 'project' ? `project:${place.team}/${place.project}` : `team:${place.team}`);

/** Whether Linear holds a document as the capture read it: nothing about it changed since. */
export function sameAsCaptured(document: LinearDocument, captured: LinearDocument | undefined): boolean {
  return captured !== undefined && captured.updatedAt === document.updatedAt && captured.title === document.title && captured.parentId === document.parentId
    && captured.projectId === document.projectId && captured.teamId === document.teamId;
}

export interface PlacementRun {
  /** Ids whose step succeeded. */
  done: Set<string>;
  /** Steps Linear refused or that waited for one that failed: their documents are placed by a later run. */
  failed: Array<{ path: string; operation: string; error: string }>;
  /** Parents created with their folder's text file, by that file's repository path. */
  createdTexts: Map<string, LinearDocument>;
  /** The body each of those was created with. */
  sentTexts: Map<string, string>;
  /** Documents the pass moved, as Linear returned them after the move (without their text). */
  moved: Map<string, LinearDocument>;
  /** Pages the pass moved to another place, their pages with them. */
  relocated: Set<string>;
  /** Pages whose move to the top level (the depth detour) was sent and not answered: they may be there. */
  detaching: Set<string>;
  /** Steps held because their page changed in Linear since the run read it, by folder or path: they wait. */
  held: string[];
  counts: MigrationCounts;
}

export interface PlacementDeps {
  linear: LinearClient;
  where: (place: Place) => DocumentPlace;
  /**
   * The body to create a folder's text file's parent with, in Linear's form; `undefined` when the text is left out
   * at write (a linked file over the upload limit, an unreadable one, past the Markdown limits). The page is then
   * created with its generated heading, and the writer reports the text when it writes it.
   */
  textBody: (path: string) => Promise<string | undefined>;
  describe: (error: LinearError) => string;
  /**
   * The document as the run listed it in one of the synchronized places, or as it made it itself: only such a page is
   * taken as a folder's, and only while it is still as listed.
   */
  listed: (id: string) => LinearDocument | undefined;
  /** The document as this run's capture read it, when it did: a page changed since then waits for the next capture. */
  captured?: (id: string) => LinearDocument | undefined;
  /** Records a page about to go to the top level with the parent it has now, durably, before it goes (`parked.json`). */
  park: (id: string) => Promise<void>;
}

const DEPTH_EXCEEDED = /Page depth exceeded/;

/** A step the pass refuses itself: its message names the folder and says why, and is reported as it is. */
class PageRefused extends LinearError {}

/**
 * Runs the steps in order: parents before their pages. A step waits for the steps in its `after`; when one of them
 * failed it is not tried. A stop of the Linear client is passed on: the writer stops the run there.
 */
export async function runPlacement(placement: Placement, deps: PlacementDeps, run: PlacementRun = emptyPlacementRun()): Promise<PlacementRun> {
  const failedIds = new Set<string>();
  // A page can have two steps: out of the way of a deeper move, then where it ends (`fitSteps`). It is done, and its
  // pages may follow it, only while its last step so far finished.
  const unfinished = (id: string) => {
    failedIds.add(id);
    run.done.delete(id);
  };
  for (const step of placement.steps) {
    const path = step.kind === 'create' ? step.folder : step.path;
    if (step.after.some((id) => failedIds.has(id) || !run.done.has(id))) {
      unfinished(step.id);
      continue;
    }
    try {
      if (!(await (step.kind === 'create' ? create(step) : move(step)))) {
        unfinished(step.id);
        run.held.push(path);
        continue;
      }
      failedIds.delete(step.id);
      run.done.add(step.id);
    } catch (error) {
      if (error instanceof LinearStoppedError || !(error instanceof LinearError)) throw error;
      unfinished(step.id);
      run.failed.push({ path, operation: error.operation, error: error instanceof PageRefused ? error.message : deps.describe(error) });
    }
  }
  run.counts = migrationCounts(placement.plans, run.done);
  return run;

  /**
   * Whether a page reread now differs from how the run read it (its listing, or its capture): renamed, put under
   * another parent, or moved to another place. A page this pass carried to the step's place with its parent is where
   * the step puts it.
   */
  function changedSince(page: LinearDocument, step: PlacementStep, before: LinearDocument | { title: string; parentId: string | null; projectId: string | null; teamId: string | null }): boolean {
    const where = deps.where(step.place);
    const inPlace = where.projectId !== undefined ? page.projectId === where.projectId : page.teamId === where.teamId && page.projectId === null;
    return page.title !== before.title || page.parentId !== before.parentId || ((page.projectId !== before.projectId || page.teamId !== before.teamId) && !inPlace);
  }

  /** Whether the page is still as the run read it: listed (or seen by the planner) and captured. */
  function asRead(page: LinearDocument, step: PlacementStep, listed: { title: string; parentId: string | null; projectId: string | null; teamId: string | null } | undefined): boolean {
    // A page an earlier step of this pass moved (out of the way of a deeper move): as that step left it.
    const last = run.moved.get(step.id);
    if (last !== undefined) return !changedSince(page, step, last);
    const captured = deps.captured?.(step.id);
    return (listed === undefined || !changedSince(page, step, listed)) && (captured === undefined || !changedSince(page, step, captured));
  }

  /** False when the reserved page changed in Linear since the run read it: it waits, and the next capture reads it. */
  async function create(step: Extract<PlacementStep, { kind: 'create' }>): Promise<boolean> {
    // A reserved id may name the document an earlier run created and lost the answer for: one that is live under
    // the right parent is this step's; any other use of the id refuses the create, as for every reserved id.
    if (step.reserved) {
      const existing = await deps.linear.getDocument(step.id, { withContent: true });
      if (existing !== null) {
        if (existing.trashed || existing.archivedAt !== null) {
          throw new PageRefused('CreateDocument', message('sync.parent-id-taken', { folder: step.folder }));
        }
        // The record is repository data: a document outside the synchronized projects and teams is never moved in.
        const listed = deps.listed(step.id);
        if (listed === undefined) throw new PageRefused('CreateDocument', message('sync.parent-id-elsewhere', { folder: step.folder }));
        // Renamed or moved since the run read it, out of the synchronized places too: no write over it.
        if (!asRead(existing, step, listed)) return false;
        // The folder's page, made by an earlier run or carried here from the folder git moved: it takes the folder's
        // title, parent and place (its pages follow it in Linear), and a heading it still holds follows its title.
        const where = deps.where(step.place);
        const there = where.projectId !== undefined ? existing.projectId === where.projectId : existing.teamId === where.teamId && existing.projectId === null;
        const patch: DocumentPatch = {};
        if (existing.title !== step.title) {
          patch.title = step.title;
          if (isGeneratedHeading(existing.title, existing.content ?? '')) patch.content = generatedHeading(step.title);
        }
        if (existing.parentId !== step.parentId || !there) patch.parentDocumentId = step.parentId;
        if (!there && step.parentId === null) Object.assign(patch, where.projectId !== undefined ? { projectId: where.projectId } : { teamId: where.teamId, projectId: null });
        if (Object.keys(patch).length > 0) run.moved.set(step.id, await deps.linear.updateDocument(step.id, patch));
        if (!there) run.relocated.add(step.id);
        return true;
      }
    }
    const text = step.textPath === undefined ? undefined : await deps.textBody(step.textPath);
    const input = { id: step.id, title: step.title, content: text ?? step.text, ...(step.parentId === null ? {} : { parentDocumentId: step.parentId }) };
    const document = await deps.linear.createDocument(deps.where(step.place), input);
    if (step.textPath !== undefined && text !== undefined) {
      run.createdTexts.set(step.textPath, document);
      run.sentTexts.set(step.textPath, text);
    }
    return true;
  }

  /** False when the page changed in Linear since the pass was planned: it waits, and the next capture reads it. */
  async function move(step: Extract<PlacementStep, { kind: 'move' }>): Promise<boolean> {
    const patch: { title: string; parentDocumentId: string | null; content?: string } = { title: step.title, parentDocumentId: step.parentId };
    const page = await deps.linear.getDocument(step.id, { withContent: step.heading === true });
    // Renamed, moved, trashed or archived in Linear since the run read it (the listing the pass was planned from, or
    // the capture): no write over it.
    if (page === null || page.trashed || page.archivedAt !== null || !asRead(page, step, step.seen)) return false;
    // A renamed folder's page keeps reading as generated: its heading follows the title, unless someone wrote in it.
    if (step.heading === true && page.title !== step.title && isGeneratedHeading(page.title, page.content ?? '')) patch.content = generatedHeading(step.title);
    try {
      run.moved.set(step.id, await deps.linear.updateDocument(step.id, patch));
    } catch (error) {
      // A page whose subtree would end below the fifth level under its new parent: Linear checks the move against
      // where the page is now, so it goes to the top level first and then under its parent.
      // It is parked first, as a page taken out of the way is: when the move under its parent is refused again or the
      // run stops, the next capture does not read the top level as a person's move, and the next run puts it back.
      if (!(error instanceof LinearGraphQLError) || !DEPTH_EXCEEDED.test(error.detail ?? '') || step.parentId === null) throw error;
      await deps.park(step.id);
      // Sent until answered: a move Linear made without an answer reaching the run may have left it at the top level.
      run.detaching.add(step.id);
      run.moved.set(step.id, await deps.linear.updateDocument(step.id, { parentDocumentId: null }));
      run.detaching.delete(step.id);
      run.moved.set(step.id, await deps.linear.updateDocument(step.id, patch));
    }
    return true;
  }
}

/** A pass that made no step yet: the writer holds it, so a run stopped inside the pass knows which steps it made. */
export function emptyPlacementRun(): PlacementRun {
  return { done: new Set(), failed: [], createdTexts: new Map(), sentTexts: new Map(), moved: new Map(), relocated: new Set(), detaching: new Set(), held: [], counts: migrationCounts([], new Set()) };
}
