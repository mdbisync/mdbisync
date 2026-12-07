// The plan of an initial sync from git to Linear: which synchronized files
// are left out and why, which Linear document each remaining file matches by
// title, and what a confirmed run would create, overwrite and move to trash.
// Pure: the caller reads the files and lists the documents.

import { type ContainerCapacity } from '../run/capacity.ts';
import { lintInTree } from '../format/index.ts';
import { LINEAR_FACTS, type LinearDocument, type LinearFacts, lengthRefusal } from '../linear/index.ts';
import { MAX_LEVELS, type MappedDocument, type Place, type RepositoryMapping, type Zone, folderTitle, isMarkdownPath, nestingOf } from '../mapping/index.ts';
import { type ResolvedTargets, projectKey } from '../setup/index.ts';
import { message } from '../messages.ts';
import { documentPath, titleFile, titleFolder } from '../sync/paths.ts';
import { type FileLeftOutRule, type LeftOutAtWriteRule } from '../codes.ts';

/**
 * Why a synchronized file stays in git only: a lint rule, a title collision,
 * or a title Linear refuses; in a dry run also a linked file the write would
 * refuse (`upload-too-large`, `upload-unreadable`, see `leaveOutAtWrite`).
 */
export interface LeftOutEntry {
  path: string;
  /** Sorted, each rule once. */
  rules: FileLeftOutRule[];
  /** 1-based lines of the lint findings, front matter included. */
  lines: number[];
  /** For `duplicate-title`: other files with the same title in the same place, at most a few. */
  collidesWith?: string[];
  /** For `duplicate-title`: how many more files have that title, beyond those `collidesWith` names. */
  collidesWithMore?: number;
  /** The Linear document with the file's title, which the run leaves as it is. */
  documentId?: string;
  /** For a rule found from the files the document links (`upload-too-large`, `upload-unreadable`): those files. */
  files?: string[];
}

export interface CreateEntry {
  path: string;
  title: string;
  place: Place;
}

export interface OverwriteEntry {
  path: string;
  title: string;
  place: Place;
  documentId: string;
}

/**
 * A Linear document no synchronized file matches. `path` is the path of the file of the tracked branch that holds
 * its title (a newer duplicate), and otherwise `<folder>/<document id>.md`: a title from Linear alone is never
 * reported.
 */
export interface TrashEntry {
  path: string;
  title: string;
  place: Place;
  documentId: string;
}

/** A listed page that stands for a folder without a text: kept, and recorded in `folders.json`. */
export interface PageEntry {
  /** The folder, in repository paths. */
  folder: string;
  documentId: string;
}

export interface InitialSyncPlan {
  capacity?: ContainerCapacity[];
  create: CreateEntry[];
  overwrite: OverwriteEntry[];
  trash: TrashEntry[];
  leftOut: LeftOutEntry[];
  /** Absent: none. */
  pages?: PageEntry[];
  /**
   * Files to create whose document an unfinished run created and recorded (`PlanInput.resumedIds`): the confirmed run
   * takes each by its id, so it is no new document in its container. `from`: the path the unfinished run recorded it
   * for, when git renamed that file to `path` since. Absent: none.
   */
  adopted?: Array<{ path: string; documentId: string; from?: string }>;
  /**
   * Files this run leaves out whose document an unfinished run created and left waiting at the top level: the
   * confirmed run keeps that document and moves it under its folder's page. `unchanged` when git's file is what the
   * unfinished run wrote it from (`PlanInput.resumedUnchanged`): proven by its receipt too, the document is recorded as
   * the file's. Else its id is reserved for the file, and the first sync takes it in beside the file.
   * `trashIfUnchanged` when the file is also left out as `duplicate-title` (and is no folder's text): the document cannot
   * go under its folder's page, and the confirmed run moves it to Linear's trash when it still holds only the
   * unfinished run's write, with no comment and no page under it. Absent: none.
   */
  waitingForLeftOut?: Array<{ path: string; documentId: string; unchanged?: true; trashIfUnchanged?: true }>;
  /** Folders without a text that no listed page matches: the run creates a page for each, in its place. */
  newPages?: Array<{ folder: string; place: Place }>;
  /**
   * Documents without a file that have live pages under them: kept in Linear, since trashing one would take its
   * pages along; an import from Linear takes them like any document without a file. Absent: none.
   */
  parents?: TrashEntry[];
}

/** One place's documents; the planner ignores archived and trashed ones. */
export interface PlaceDocuments {
  place: Place;
  documents: readonly LinearDocument[];
}

export interface PlanInput {
  mapping: RepositoryMapping;
  /** The text of every mapped document's blob, by path. */
  texts: ReadonlyMap<string, string>;
  places: readonly PlaceDocuments[];
  facts?: LinearFacts;
  /**
   * Listed live documents that changed between the listing and the read of
   * their content (`readPlanSources`), by id, with what that read returned
   * (null: gone). Left out, with every file their listed or current title
   * names, and neither written, trashed nor imported.
   */
  changed?: ReadonlyMap<string, LinearDocument | null>;
  /**
   * The document ids an unfinished initial sync recorded, by path, when this run resumes it. A file's recorded
   * document that waits at the top level of the file's place for its folder's page, with the title this run gives the
   * file, is never matched to another file by its title, which can be that other file's there. The confirmed run takes
   * it by its id. One a person gave another title or moved under a page since is matched by its title.
   */
  resumedIds?: ReadonlyMap<string, string>;
  /**
   * Files git renamed since the tracked commits of the unfinished sync's runs, old path to new: a document recorded for
   * the old path, waiting at the top level, is the renamed file's, unless a live document is recorded for the new path.
   * One recorded for a file gone since stays as it is.
   */
  resumedRenames?: ReadonlyMap<string, string>;
  /**
   * By recorded id, the title path and place its document was created with: those of the first path an id was recorded
   * for, in the tree of the run that recorded it. A waiting document keeps them until the placement pass moves it,
   * whatever git did to its file and its folder's annotation since. Without them, the recorded path's in this tree.
   */
  resumedCreated?: ReadonlyMap<string, { title: string; place: Place }>;
  /** Recorded paths whose file git holds as at every tracked commit of the unfinished sync's runs. */
  resumedUnchanged?: ReadonlySet<string>;
  /**
   * The folders' pages the unfinished sync recorded (`folders.json`), by id, with their folders: never trashed as
   * unmatched, and matched only by their own folder (its text or its page), never by another file of their title.
   */
  resumedPages?: ReadonlyMap<string, string>;
}

/** Every place an annotation makes: each project, and each team zone (a team folder without a project). */
export function annotatedPlaces(zones: ReadonlyMap<string, Zone>): Array<{ place: Place; folder: string }> {
  const places = new Map<string, { place: Place; folder: string }>();
  for (const zone of [...zones.values()].sort((a, b) => compare(zoneFolder(a), zoneFolder(b)))) {
    const place: Place = zone.project !== undefined ? { kind: 'project', team: zone.team, project: zone.project } : { kind: 'team', team: zone.team };
    const key = placeKey(place);
    if (!places.has(key)) places.set(key, { place, folder: zoneFolder(zone) });
  }
  return [...places.values()];
}

/** The Linear id of a place, from the setup check's resolved targets. */
export function placeId(targets: ResolvedTargets, place: Place): { projectId: string } | { teamId: string } {
  if (place.kind === 'project') {
    const key = projectKey(place.team, place.project);
    const project = targets.projects.get(key) ?? targets.pendingProjects?.get(key);
    if (project === undefined) throw new Error(message('initial-sync.project-not-resolved', { project: place.project, team: place.team }));
    return { projectId: project.id };
  }
  const team = targets.teams.get(place.team);
  if (team === undefined) throw new Error(message('initial-sync.team-not-resolved', { team: place.team }));
  return { teamId: team.id };
}

export function placeKey(place: Place): string {
  return place.kind === 'project' ? `project\0${place.team}\0${place.project}` : `team\0${place.team}`;
}

/**
 * Builds the plan. A file is left out when the linter reports it, when its
 * title collides with another file's, when its title is longer than Linear
 * accepts, or when git does not store it as text; a left-out file's
 * document, if any, is neither overwritten nor trashed. A document matches
 * a file by title (see `titleIn`); when several live documents share that
 * title, the oldest is the match and the others go to trash. A document
 * that changed during the run (`changed`) is left out with
 * `changed-during-run`, together with the files its listed and current
 * titles name and the other documents of those titles.
 */
export function planInitialSync(input: PlanInput): InitialSyncPlan {
  const facts = input.facts ?? LINEAR_FACTS;
  const { mapping } = input;
  const leftOut = new Map<string, LeftOutEntry>();
  const leaveOut = (path: string, rules: readonly FileLeftOutRule[], lines: number[] = [], collidesWith?: string[], collidesWithMore?: number) => {
    const entry = leftOut.get(path) ?? { path, rules: [], lines: [] };
    entry.rules = [...new Set([...entry.rules, ...rules])].sort();
    entry.lines = [...new Set([...entry.lines, ...lines])].sort((a, b) => a - b);
    if (collidesWith !== undefined) entry.collidesWith = [...collidesWith].sort(compare);
    if (collidesWithMore !== undefined) entry.collidesWithMore = collidesWithMore;
    leftOut.set(path, entry);
  };

  const textOf = (path: string): string => {
    const text = input.texts.get(path);
    if (text === undefined) throw new Error(message('initial-sync.text-not-read', { path }));
    return text;
  };
  // Every reason a file stays in git only, so that fixing one does not reveal the
  // next. A file over the content limit is not linted further: content-too-long
  // comes alone. `title` is the one Linear would get: below the fourth folder, the tail title.
  const lint = (path: string, title: string) => {
    const findings = lintInTree(path, textOf(path), mapping.files);
    if (findings.length > 0) leaveOut(path, findings.map((f) => f.rule), findings.map((f) => f.line));
    if (lengthRefusal({ title }, facts) !== undefined) leaveOut(path, ['title-too-long']);
  };

  // A document is matched by its title path: the titles of its parents and its own, as a list (`SEGMENT` joins
  // them in a key, so a page titled `a/b` is not the page `b` under `a`; reports join them by `/`). A file has the
  // titles of its folders' pages and its own; a folder's text has its folder's title path, and so has the page of a
  // folder without a text.
  const titlePaths = new Map<string, string>();
  const pageSlots = new Map<string, string>();
  /** Folders' texts (each its folder's page): never a file whose waiting document the run may trash. */
  const folderTexts = new Set<string>();
  /** Each parent folder's text, by folder. */
  const textOfFolder = new Map<string, string>();
  for (const { place, folder } of annotatedPlaces(mapping.zones)) {
    const nesting = mapping.nesting.get(folder);
    if (nesting === undefined) continue;
    const pathOf = new Map<string, string>();
    const parentAt = new Map(nesting.folders.map((candidate) => [candidate.folder, candidate]));
    const folderPath = (relative: string): string => {
      const known = pathOf.get(relative);
      if (known !== undefined) return known;
      const parent = parentAt.get(relative) as (typeof nesting.folders)[number];
      const path = parent.parent === null ? parent.title : `${folderPath(parent.parent)}${SEGMENT}${parent.title}`;
      pathOf.set(relative, path);
      return path;
    };
    const inZone = (relative: string) => (folder === '' ? relative : `${folder}/${relative}`);
    // A displaced file that is a folder's text too: the folder's `README.md`, or `dir.md` beside a `dir/` without one
    // (a folder shadowed by another of its Linear title is displaced with its text).
    const zonePaths = [...nesting.documents.keys(), ...nesting.displaced.map((file) => file.path),
      ...nesting.folders.flatMap((parent) => (parent.text === undefined ? [] : [parent.text]))];
    const holdsFiles = (folderPath: string) => zonePaths.some((path) => path.startsWith(`${folderPath}/`));
    for (const { path } of nesting.displaced) {
      const name = path.split('/').at(-1) as string;
      const sibling = path.slice(0, -'.md'.length);
      const text = name === 'README.md' ? holdsFiles(path.slice(0, -'/README.md'.length))
        : holdsFiles(sibling) && !zonePaths.includes(`${sibling}/README.md`);
      if (text) folderTexts.add(inZone(path));
    }
    for (const parent of nesting.folders) {
      if (parent.text !== undefined) folderTexts.add(inZone(parent.text));
      if (parent.text !== undefined) textOfFolder.set(inZone(parent.folder), inZone(parent.text));
      if (parent.text !== undefined) titlePaths.set(inZone(parent.text), folderPath(parent.folder));
      else {
        pageSlots.set(titleIn(place, folderPath(parent.folder)), inZone(parent.folder));
      }
    }
    for (const [relative, own] of nesting.documents) {
      if (!titlePaths.has(inZone(relative))) titlePaths.set(inZone(relative), own.parent === null ? own.title : `${folderPath(own.parent)}${SEGMENT}${own.title}`);
    }
  }
  const zoneFolders = new Map(annotatedPlaces(mapping.zones).map(({ place, folder }) => [placeKey(place), folder]));
  /** A file's title path, also for a file the zone's nesting leaves out: its folders' titles and its own. */
  const nestedTitle = (place: Place, path: string): string | undefined => {
    const known = titlePaths.get(path);
    if (known !== undefined) return known;
    const zone = zoneFolders.get(placeKey(place));
    if (zone === undefined || (zone !== '' && !path.startsWith(`${zone}/`)) || !isMarkdownPath(path)) return undefined;
    return pathTitleChain(zone, path).join(SEGMENT);
  };
  const changed = input.changed ?? new Map<string, LinearDocument | null>();
  // The file each document an unfinished run recorded is for (`resumedIds`): any file it maps, synchronized or not.
  // Its place and title path are those of the path the stopped run wrote it for: where it waits. Its file is that path
  // now (`resumedRenames` follows a file git renamed since), absent when the file is gone.
  const mappedFiles = new Map([...mapping.documents, ...mapping.leftOut, ...mapping.unsynced].map((file) => [file.path, file]));
  // Each zone folder with its place, deepest first: a place may take more than one folder.
  const zoneList = [...mapping.zones.values()].map((zone) => ({
    folder: zoneFolder(zone),
    place: (zone.project !== undefined ? { kind: 'project', team: zone.team, project: zone.project } : { kind: 'team', team: zone.team }) as Place,
  })).sort((a, b) => b.folder.length - a.folder.length);
  const zoneOf = (path: string) => zoneList.find(({ folder }) => folder === '' || path.startsWith(`${folder}/`));
  // A path the mapping no longer holds (deleted or renamed since) takes its title path from its own zone folder.
  const titleOf = (path: string) => {
    const zone = zoneOf(path);
    return titlePaths.get(path) ?? (zone !== undefined && isMarkdownPath(path) ? pathTitleChain(zone.folder, path).join(SEGMENT) : undefined);
  };
  // A file renamed onto a path whose recorded document is live keeps that path's own document. An id recorded there
  // with no live document (its create never happened) does not.
  const listedIds = new Set(input.places.flatMap(({ documents }) => documents.map((document) => document.id)));
  const recordedLive = new Set([...(input.resumedIds ?? [])].filter(([, id]) => listedIds.has(id)).map(([path]) => path));
  const recordedOwners = new Map<string, { recorded: string; file?: string; place: Place; titles: string[] }>();
  for (const [path, id] of input.resumedIds ?? []) {
    const created = input.resumedCreated?.get(id);
    const place = created?.place ?? mappedFiles.get(path)?.place ?? zoneOf(path)?.place;
    if (place === undefined) continue;
    const renamed = input.resumedRenames?.get(path);
    const now = renamed !== undefined && !recordedLive.has(renamed) ? renamed : path;
    const file = mappedFiles.get(now);
    const titles = created !== undefined ? [created.title] : (titleOf(path) === undefined ? [] : [titleOf(path) as string]);
    recordedOwners.set(id, { recorded: path, ...(file === undefined ? {} : { file: now }), place, titles });
  }
  /**
   * Whether a listed document recorded for a file waits for that file's folder's page: at the top level of the file's
   * place, with the file's own title, while the file lies below a folder. There titles would not find it for that
   * file, and may find it for another.
   */
  const waiting = (place: Place, document: LinearDocument, titlePath: string) => {
    const owner = recordedOwners.get(document.id);
    if (owner === undefined || placeKey(owner.place) !== placeKey(place) || titlePath.includes(SEGMENT)) return false;
    return owner.titles.some((title) => {
      const own = title.split(SEGMENT);
      return own.length > 1 && document.title.normalize('NFC') === (own.at(-1) as string).normalize('NFC');
    });
  };
  // A changed document that waits for its file's folder's page leaves out only that file (below), not the files of the
  // title it holds at the top level.
  const changedRecorded = new Set(input.places.flatMap(({ place, documents }) => {
    const titlePath = listedTitlePaths(documents, SEGMENT);
    return documents.filter((document) => changed.has(document.id) && waiting(place, document, titlePath(document))).map((document) => document.id);
  }));
  // Its title there is exempt; a title it holds now elsewhere (renamed or moved during the read) is touched as usual.
  const touchedByOthers = touchedTitles({ places: input.places, changed: new Map([...changed].filter(([id]) => !changedRecorded.has(id))) });
  const waitingNow = new Set(input.places.flatMap(({ documents }) => {
    const titlePath = listedTitlePaths(documents, SEGMENT);
    return documents.flatMap((document) => {
      const current = changedRecorded.has(document.id) ? changed.get(document.id) : undefined;
      if (!current || (current.title === document.title && current.parentId === document.parentId && current.projectId === document.projectId && current.teamId === document.teamId)) return [];
      return [titlePath({ ...current, id: document.id }).normalize('NFC')];
    });
  }));
  const touched = (place: Place, title: string) => touchedByOthers(place, title) || waitingNow.has(title.normalize('NFC'));
  // Titles of left-out files, by place: their documents stay untouched.
  const leftOutTitles = new Map<string, string>();
  const holdTitles = (place: Place, path: string) => {
    const nested = nestedTitle(place, path);
    if (nested !== undefined && !leftOutTitles.has(titleIn(place, nested))) leftOutTitles.set(titleIn(place, nested), path);
  };
  /** Whether a file's document changed during the run, by the title path that names it. */
  const touchedFile = (place: Place, path: string) => {
    const nested = nestedTitle(place, path);
    return nested !== undefined && touched(place, nested);
  };
  for (const file of mapping.leftOut) {
    leaveOut(file.path, [file.rule], [], file.collidesWith, file.collidesWithMore);
    lint(file.path, pathTitleChain(zoneFolders.get(placeKey(file.place)) ?? '', file.path).at(-1) as string);
    holdTitles(file.place, file.path);
  }
  // A Markdown file under an annotation that git does not store as text (in LFS, binary, a link).
  for (const file of mapping.unsynced) {
    if (file.place === undefined || file.title === undefined) continue;
    leaveOut(file.path, [file.reason]);
    holdTitles(file.place, file.path);
  }
  const live = (document: LinearDocument) => !document.trashed && document.archivedAt === null;
  const synced: MappedDocument[] = [];
  // A file whose recorded document changed away from its title path during this run's read waits too, so it gets no
  // second document.
  const changedOwners = new Set([...changedRecorded].map((id) => recordedOwners.get(id)?.file));
  for (const document of mapping.documents) {
    lint(document.path, document.nesting.title);
    if (touchedFile(document.place, document.path)) leaveOut(document.path, ['changed-during-run']);
    if (changedOwners.has(document.path)) leaveOut(document.path, ['changed-during-run']);
    if (leftOut.has(document.path)) holdTitles(document.place, document.path);
    else synced.push(document);
  }

  const pages: PageEntry[] = [];
  const plan: InitialSyncPlan = { create: [], overwrite: [], trash: [], leftOut: [], pages };
  const folders = new Map(annotatedPlaces(mapping.zones).map(({ place, folder }) => [placeKey(place), folder]));
  const filesByTitle = new Map<string, MappedDocument>();
  for (const document of synced) {
    const nested = titlePaths.get(document.path);
    if (nested !== undefined) filesByTitle.set(titleIn(document.place, nested), document);
  }
  const matched = new Set<string>();
  const matchedPages = new Set<string>();
  // The documents an unfinished run recorded for files that wait for those files' folders' pages (`waiting`): neither
  // they nor their files are matched by title. The confirmed run takes such a document by its id as a document it
  // created; one whose file is not synchronized this run stays as it is. One a person gave another title or moved
  // under a page is matched by its title, like any document.
  const held = new Set<string>();
  const heldFiles = new Set<string>();
  for (const { place, documents } of input.places) {
    const titlePath = listedTitlePaths(documents, SEGMENT);
    for (const document of documents) {
      const owner = recordedOwners.get(document.id);
      if (owner === undefined || !live(document) || changed.has(document.id) || !waiting(place, document, titlePath(document))) continue;
      held.add(document.id);
      // A file gone since or moved to another place leaves its document as it is; one not synchronized now keeps it.
      const file = owner.file === undefined ? undefined : mappedFiles.get(owner.file);
      if (file === undefined || file.place === undefined || placeKey(file.place) !== placeKey(place)) continue;
      if (leftOut.has(file.path)) {
        const unchanged = owner.recorded === file.path && input.resumedUnchanged?.has(file.path) === true;
        // Its title collides under its folder's page: it cannot go there. Unchanged, it may go to the trash.
        const collides = leftOut.get(file.path)?.rules.includes('duplicate-title') === true && !folderTexts.has(file.path);
        (plan.waitingForLeftOut ??= []).push({ path: file.path, documentId: document.id,
          ...(unchanged ? { unchanged: true as const } : {}), ...(unchanged && collides ? { trashIfUnchanged: true as const } : {}) });
        continue;
      }
      heldFiles.add(file.path);
      (plan.adopted ??= []).push({ path: file.path, documentId: document.id, ...(owner.recorded === file.path ? {} : { from: owner.recorded }) });
    }
  }
  const occupied = new Set([...mapping.documents, ...mapping.leftOut, ...mapping.unsynced].map((file) => file.path));
  for (const { place, documents } of input.places) {
    const folder = folders.get(placeKey(place)) ?? '';
    // A title no file of the tracked branch holds comes from Linear alone and reaches the job summary and the report,
    // which no security hook reads: such a document is named by its id, at a path no mapped file takes. A newer
    // duplicate of a file's title is reported at that file's path, the repository's own text.
    const wouldBeAt = (key: string, document: LinearDocument) => {
      const own = filesByTitle.get(key)?.path ?? leftOutTitles.get(key);
      if (own !== undefined) return own;
      const path = documentPath(folder, document.id, document.id, occupied);
      occupied.add(path);
      return path;
    };
    const titlePath = listedTitlePaths(documents, SEGMENT);
    const shown = (document: LinearDocument) => titlePath(document).replaceAll(SEGMENT, '/');
    const oldestFirst = [...documents].sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.id, b.id));
    for (const document of oldestFirst) {
      if (!live(document) || held.has(document.id) || changedRecorded.has(document.id)) continue;
      const key = titleIn(place, titlePath(document));
      // A title a changed document holds is taken by nothing this run: no document of it is written, trashed or
      // imported. A changed document without a file is reported by its id (see `wouldBeAt`).
      if (touched(place, titlePath(document))) {
        const leftOutPath = leftOutTitles.get(key);
        const entry = leftOutPath === undefined ? undefined : leftOut.get(leftOutPath);
        if (entry !== undefined) {
          entry.documentId ??= document.id;
          // A file left out by another rule too, such as one stored in LFS.
          if (changed.has(document.id)) leaveOut(entry.path, ['changed-during-run']);
        } else if (changed.has(document.id)) {
          const path = wouldBeAt(key, document);
          leaveOut(path, ['changed-during-run']);
          (leftOut.get(path) as LeftOutEntry).documentId ??= document.id;
        }
        continue;
      }
      // A folder's page an unfinished run recorded is its folder's only: its text, or its page slot, may match it; a
      // file of another folder with its title leaves it as it is.
      const pageFolder = input.resumedPages?.get(document.id);
      if (pageFolder !== undefined) {
        const own = textOfFolder.get(pageFolder);
        const owner = filesByTitle.get(key)?.path ?? leftOutTitles.get(key);
        if (!(owner !== undefined && owner === own) && pageSlots.get(key) !== pageFolder) continue;
      }
      const file = filesByTitle.get(key);
      // A document with the title path of a file whose waiting document the run adopts stays as it is: the run
      // writes that file into the adopted one.
      if (file !== undefined && heldFiles.has(file.path)) continue;
      if (file !== undefined && !matched.has(file.path)) {
        matched.add(file.path);
        plan.overwrite.push({ path: file.path, title: file.title, place, documentId: document.id });
        continue;
      }
      const page = pageSlots.get(key);
      if (page !== undefined && !matchedPages.has(page)) {
        matchedPages.add(page);
        pages.push({ folder: page, documentId: document.id });
        continue;
      }
      const leftOutPath = leftOutTitles.get(key);
      if (leftOutPath !== undefined) {
        const entry = leftOut.get(leftOutPath) as LeftOutEntry;
        if (entry.documentId === undefined) {
          entry.documentId = document.id;
          continue;
        }
      }
      // A folder's page an unfinished run recorded stays: the confirmed run takes it from `folders.json`, also when a
      // person renamed it since, or it still waits at the top level for its parent's page.
      if (input.resumedPages?.has(document.id) === true) continue;
      // A page with live pages under it is kept: trashing it would take them along, matched or not.
      if (documents.some((child) => child.parentId === document.id && live(child))) {
        (plan.parents ??= []).push({ path: wouldBeAt(key, document), title: shown(document), place, documentId: document.id });
        continue;
      }
      plan.trash.push({ path: wouldBeAt(key, document), title: shown(document), place, documentId: document.id });
    }
  }
  // A page kept only for pages the plan trashes goes to the trash with them: up the tree until none is left so.
  const children = new Map<string, string[]>();
  for (const { documents } of input.places) {
    for (const child of documents) if (child.parentId !== null && live(child)) children.set(child.parentId, [...(children.get(child.parentId) ?? []), child.id]);
  }
  const trashed = new Set(plan.trash.map((entry) => entry.documentId));
  for (let emptied = true; emptied && plan.parents !== undefined;) {
    emptied = false;
    for (const parent of [...plan.parents]) {
      if (!(children.get(parent.documentId) ?? []).every((id) => trashed.has(id))) continue;
      plan.parents.splice(plan.parents.indexOf(parent), 1);
      plan.trash.push(parent);
      trashed.add(parent.documentId);
      emptied = true;
    }
  }
  if (plan.parents?.length === 0) delete plan.parents;
  for (const document of synced) {
    if (!matched.has(document.path)) plan.create.push({ path: document.path, title: document.title, place: document.place });
  }

  const byPath = <T extends { path: string }>(entries: T[]) => entries.sort((a, b) => compare(a.path, b.path));
  plan.create = byPath(plan.create);
  plan.overwrite = byPath(plan.overwrite);
  plan.trash = byPath(plan.trash);
  if (plan.parents !== undefined) plan.parents = byPath(plan.parents);
  plan.leftOut = byPath([...leftOut.values()]);
  pages.sort((a, b) => compare(a.folder, b.folder));
  plan.newPages = newFolderPages(mapping, plan, changed);
  return plan;
}

/**
 * The plan as the link provenance reads it: a file whose recorded document the run adopts has an existing document,
 * as an overwritten file has, so its links are checked the same way.
 */
export function provenancePlan(plan: InitialSyncPlan): { create: CreateEntry[]; overwrite: Array<{ path: string; documentId: string }> } {
  return { create: newDocuments(plan), overwrite: [...plan.overwrite, ...(plan.adopted ?? [])] };
}

/** The files a run creates a document for: those it plans to create but for those whose document it adopts. */
export function newDocuments(plan: Pick<InitialSyncPlan, 'create' | 'adopted'>): CreateEntry[] {
  const adopted = new Set((plan.adopted ?? []).map((entry) => entry.path));
  return plan.create.filter((entry) => !adopted.has(entry.path));
}

/** What a confirmed run adds to its containers: the files it creates, but for those it adopts, and the new pages. */
export function plannedAdditions(plan: InitialSyncPlan): Array<{ place: Place }> {
  return [...newDocuments(plan), ...(plan.newPages ?? [])];
}

/**
 * The folders a run gives a new page, as the writer makes them: while a file the plan writes lies below one, when its
 * text is not written (none, or left out) and no page in Linear is kept for it or matched by its left-out text. A page
 * that changed between the listing and the read (`PlanInput.changed`) is not one the writer takes, so its folder gets
 * a new page.
 */
export function newFolderPages(mapping: RepositoryMapping, plan: Pick<InitialSyncPlan, 'create' | 'overwrite' | 'leftOut' | 'pages'>, changed: PlanInput['changed'] = new Map()): Array<{ folder: string; place: Place }> {
  const kept = new Set((plan.pages ?? []).map((page) => page.folder));
  const written = new Set([...plan.create, ...plan.overwrite].map((entry) => entry.path));
  const leftOut = new Map(plan.leftOut.map((entry) => [entry.path, entry]));
  const pages: Array<{ folder: string; place: Place }> = [];
  for (const { place, folder: zone } of annotatedPlaces(mapping.zones)) {
    const inZone = (relative: string) => (zone === '' ? relative : `${zone}/${relative}`);
    for (const parent of mapping.nesting.get(zone)?.folders ?? []) {
      const folder = inZone(parent.folder);
      const text = parent.text === undefined ? undefined : inZone(parent.text);
      if (kept.has(folder) || ![...written].some((path) => path.startsWith(`${folder}/`))) continue;
      const matched = text === undefined ? undefined : leftOut.get(text)?.documentId;
      if (text === undefined || (!written.has(text) && (matched === undefined || changed.has(matched)))) pages.push({ folder, place });
    }
  }
  return pages.sort((a, b) => compare(a.folder, b.folder));
}

/**
 * Whether a title in a place is one a changed document held or holds now
 * (`PlanInput.changed`): its listed title in its listed place and, when it
 * was renamed or moved, its current title in any place (the plan knows
 * places by name, the read by id). No file or document of such a title is
 * written, trashed or imported.
 */
export function touchedTitles(input: Pick<PlanInput, 'places' | 'changed'>): (place: Place, title: string) => boolean {
  const changed = input.changed ?? new Map<string, LinearDocument | null>();
  const listed = new Set(input.places.flatMap(({ place, documents }) => {
    const titlePath = listedTitlePaths(documents, SEGMENT);
    return documents.filter((document) => changed.has(document.id)).map((document) => titleIn(place, titlePath(document)));
  }));
  const anywhere = new Set(input.places.flatMap(({ documents }) => {
    const titlePath = listedTitlePaths(documents, SEGMENT);
    return documents.flatMap((document) => {
      const current = changed.get(document.id);
      if (!current || (current.title === document.title && current.parentId === document.parentId && current.projectId === document.projectId && current.teamId === document.teamId)) return [];
      return [titlePath({ ...current, id: document.id }).normalize('NFC')];
    });
  }));
  return (place, title) => listed.has(titleIn(place, title)) || anywhere.has(title.normalize('NFC'));
}

/**
 * The plan with documents that the write would leave out (a linked file over
 * the upload limit) moved from create and overwrite to the left-out files,
 * with their rule and the files that cause it. An overwritten document stays
 * as it is, as the confirmed run leaves it. The rest of the plan (the
 * container counts) is kept as it is.
 */
export function leaveOutAtWrite(plan: InitialSyncPlan, entries: ReadonlyArray<{ path: string; rule: LeftOutAtWriteRule; files: readonly string[] }>): InitialSyncPlan {
  if (entries.length === 0) return plan;
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const leftOut = [...plan.leftOut];
  const add = (path: string, documentId?: string) => {
    const found = byPath.get(path);
    if (found === undefined) return;
    leftOut.push({ path, rules: [found.rule], lines: [], files: [...found.files], ...(documentId !== undefined ? { documentId } : {}) });
  };
  for (const entry of plan.create) add(entry.path);
  for (const entry of plan.overwrite) add(entry.path, entry.documentId);
  return {
    ...plan,
    create: plan.create.filter((entry) => !byPath.has(entry.path)),
    overwrite: plan.overwrite.filter((entry) => !byPath.has(entry.path)),
    leftOut: leftOut.sort((a, b) => compare(a.path, b.path)),
  };
}

/**
 * A listed document's title path: its parents' titles and its own, joined by `/`. A parent that is not a live listed
 * document of the place ends the path there, as at the top level.
 */
export function listedTitlePaths(documents: readonly LinearDocument[], separator = '/'): (document: LinearDocument) => string {
  const chain = listedTitleChains(documents);
  return (document) => chain(document).join(separator);
}

/** A listed document's titles, its parents' first and its own last, as `listedTitlePaths` finds them. */
export function listedTitleChains(documents: readonly LinearDocument[]): (document: LinearDocument) => string[] {
  const byId = new Map(documents.filter((document) => !document.trashed && document.archivedAt === null).map((document) => [document.id, document]));
  return (document) => {
    const titles = [document.title];
    const seen = new Set([document.id]);
    for (let parent = document.parentId === null ? undefined : byId.get(document.parentId); parent !== undefined && !seen.has(parent.id); parent = parent.parentId === null ? undefined : byId.get(parent.parentId)) {
      seen.add(parent.id);
      titles.unshift(parent.title);
    }
    return titles;
  };
}

/**
 * The plain file a chain of titles names below its zone folder: a folder per parent title, named as a parent's folder
 * is, and the file its own title names, split at the tail separator at the fifth level. No collision suffix.
 */
export function titleChainPath(zone: string, titles: readonly string[]): string {
  return titleFile(titleChainFolder(zone, titles.slice(0, -1)), titles.at(-1) as string, titles.length === MAX_LEVELS);
}

/** The folder a chain of parent titles names below its zone folder. */
export function titleChainFolder(zone: string, parents: readonly string[]): string {
  const folders = parents.map((title, index) => titleFolder(title, zone === '' && index === 0));
  return [zone, ...folders].filter((part) => part !== '').join('/');
}

/** The titles a file's path below its zone folder gives: its folders' page titles and its own title. */
export function pathTitleChain(zone: string, path: string): string[] {
  const rootZone = zone === '';
  const own = nestingOf(rootZone ? path : path.slice(zone.length + 1), rootZone);
  const parents = own.parent?.split('/').map((name, index) => folderTitle(name, rootZone && index === 0)) ?? [];
  return [...parents, own.title];
}

/**
 * Joins the titles of a title path in a matching key: a character no title holds, so a page titled `a/b` and the
 * page `b` under `a` stay apart.
 */
export const SEGMENT = '\u0001';

/**
 * A document matches a file when its title equals the file's title in the
 * same place, compared in Unicode NFC (a file name may be stored decomposed)
 * and with case: a title that differs only in case is another document.
 */
function titleIn(place: Place, title: string): string {
  return `${placeKey(place)}\0${title.normalize('NFC')}`;
}

function zoneFolder(zone: Zone): string {
  return zone.projectFolder ?? zone.teamFolder;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
