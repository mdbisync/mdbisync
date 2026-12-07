// Brings the documents of a zone to the nesting the folder tree gives them.
//
// Up to 1.0.x every document of a zone was top level, with its folders as a
// `/` prefix of its title. From 1.1.0 each folder is a parent document. This
// pass runs on every sync, before the ordinary writes: it compares each
// document's parent and title in Linear with where the folder tree places it
// and plans the updates that close the difference. On a repository synced by
// 1.0.x the first runs move every document; afterwards the pass places new
// folders and renamed files, and repairs a top-level document whose title
// someone gave a `/` in Linear.
//
// The plan only re-parents and retitles documents, and creates the parents of
// folders without a text. It never removes a document, changes a text or
// moves a file. Each document gets one update with its parent and title
// together, and parents come before their pages, so every state a stopped run
// leaves reads back as the same git paths. It needs no state of its own to go
// on in the next run: what is already in place is skipped.
//
// The plan is pure; the writer runs it.

import { ANNOTATION_FILE } from '../mapping/annotations.ts';
import { type Nesting, type ZoneNesting, childFolder, generatedHeading } from '../mapping/nesting.ts';
import { documentPath, isUntitled, keptPath, titlePath } from './paths.ts';

/** The most updates and creates one run's pass makes; the rest waits for the next run. */
export const MIGRATION_STEPS_PER_RUN = 500;

/** A document of the zone's place as Linear listed it. */
export interface ListedDocument {
  id: string;
  title: string;
  /** Its parent document's id; `null` at the top level of its container. */
  parentId: string | null;
  /** Trashed or archived: the pass never moves it, nor anything under its folder. */
  removed: boolean;
  /**
   * Whether Linear holds the document as the run's capture recorded it. One edited since the capture waits
   * for the next run, whose capture reads the edit first.
   */
  asRecorded: boolean;
}

export interface ZoneMigrationInput {
  nesting: ZoneNesting;
  /** Document ids of synchronized files, by path relative to the zone folder. */
  ids: ReadonlyMap<string, string>;
  /** Ids of parents of folders without a text (`folders.json`), by folder relative to the zone folder. */
  folders: ReadonlyMap<string, string>;
  /** Documents Linear lists in the zone's place, by id. */
  listed: ReadonlyMap<string, ListedDocument>;
  /** Ids reserved for documents a run may not have created yet: one Linear does not list is created, not missing. */
  reservedIds?: ReadonlySet<string>;
  /** Ids reserved for folder texts with no document yet, by path: their page is made under that id. */
  reservedTexts?: ReadonlyMap<string, string>;
  /** Plain files git moved or renamed, by path: their own writes move them; the pass moves one only to fit a deeper move. */
  movedFiles?: ReadonlyMap<string, string>;
  /**
   * Pages live in another synchronized place, as the capture read them: a folder's text page git moved here from
   * there is taken here by the pass, with its pages, so the folders below it are placed in the same run.
   */
  elsewhere?: ReadonlySet<string>;
}

/**
 * Put a document under a parent, with a title, in one update. `parentId` null is the top level of the zone's place
 * (with its project or team). A move Linear refuses with `Page depth exceeded` goes to the top level first, then
 * under its parent; one whose subtree would be too deep goes after its deepest pages are taken out of the way
 * (`fitSteps` in placement.ts).
 */
export interface MoveStep {
  kind: 'move';
  id: string;
  /** The file it holds, or the folder it is the parent of. */
  path: string;
  parentId: string | null;
  title: string;
  /** A folder's text document becoming that folder's parent. */
  folderText: boolean;
  /** The page of a folder without a text yet: a generated heading it still holds follows its new title. */
  heading?: boolean;
  /** A move to the top level out of the way of a deeper move (`fitSteps`): the page goes where git has it after. */
  aside?: boolean;
}

/**
 * Create the parent of a folder without a text. Its id is recorded in `folders.json` before the create, so a run
 * stopped after the create adopts it next time instead of creating a second one.
 */
export interface CreateStep {
  kind: 'create';
  id: string;
  folder: string;
  parentId: string | null;
  title: string;
  text: string;
  /** The id is already reserved: an earlier run recorded it and may have created the document. */
  reserved: boolean;
  /**
   * The folder's text file, when git has one that Linear has no document for yet: the writer creates the parent
   * with that text instead of the heading, and its id is reserved in `ids.json` under this path.
   */
  textPath?: string;
}

export type MigrationStep = (MoveStep | CreateStep) & {
  /** Ids of parents this run creates or moves first: the step waits for them. */
  after: string[];
};

export interface ZoneMigrationPlan {
  steps: MigrationStep[];
  /** Ids to record in `folders.json` before the steps run, by folder. */
  reserve: Map<string, string>;
  /** Ids to record in `ids.json` before the steps run, by folder text path. */
  reserveTexts: Map<string, string>;
  /** Places still to correct after this plan: left for a later run by the limit, an edit since the capture, or a parent that waits. */
  remaining: number;
  /** Documents the pass cannot place: their parent folder's document is trashed or archived, or missing. */
  blocked: string[];
  /**
   * Folders whose page needs a correction this run does not make: Linear changed the page since the capture, its
   * parent waits, or the limit cut the plan. The writer keeps their files' moves and records until a later run.
   */
  deferred: string[];
  /**
   * Where each existing page of the zone ends, by id: its parent (null: the top level), its title, its path, and the
   * step it waits for. A page the pass takes out of the way of a deeper move goes there (`fitSteps` in placement.ts).
   */
  finals: Map<string, Final>;
}

export interface Final {
  parentId: string | null;
  title: string;
  path: string;
  /** A folder's page holding only its heading: the heading follows its title. */
  heading?: boolean;
  waitFor?: string;
}

interface Resolved {
  id: string;
  /** The nearest step of this run on the way up, its own included: pages below wait for it. */
  waitFor?: string;
}

/**
 * Plans the pass for one zone. `limit` is what is left of the run's steps; `newId` makes the id of a parent to
 * create. Folders come top-down before files, so a limit that cuts the plan never leaves a page without the
 * parent it needs.
 */
export function planZoneMigration(input: ZoneMigrationInput, limit: number, newId: () => string): ZoneMigrationPlan {
  const plan: ZoneMigrationPlan = { steps: [], reserve: new Map(), reserveTexts: new Map(), remaining: 0, blocked: [], deferred: [], finals: new Map() };
  /** Folders whose parent document is known for this run; a missing folder waits or is blocked. */
  const parents = new Map<string, Resolved>();
  const blockedFolders = new Set<string>();

  const parentOf = (folder: string | null): Resolved | null | 'blocked' | 'waiting' => {
    if (folder === null) return null;
    if (blockedFolders.has(folder)) return 'blocked';
    return parents.get(folder) ?? 'waiting';
  };

  const add = (step: MoveStep | CreateStep, parent: Resolved | null): boolean => {
    if (plan.steps.length >= limit) {
      plan.remaining += 1;
      return false;
    }
    plan.steps.push({ ...step, after: parent?.waitFor === undefined ? [] : [parent.waitFor] });
    return true;
  };

  /**
   * Plans a document that exists: whether it is (or will be this run) in place, or why not, and the step its pages
   * wait for. The parent is compared by id. The title is kept while it names the file or folder (`file`), as names encode
   * titles (`q: why?` names `q%3A why%3F.md`); a 1.0.x title path whose folders are now the parents keeps the rest of
   * its spelling; any other title becomes the file's name, as a renamed file's does.
   */
  const place = (path: string, id: string, nesting: Nesting, folderText: boolean, file: string, stem: string, isFolder: boolean, heading = false): { state: 'placed' | 'pending' | 'waiting' | 'blocked'; waitFor?: string } => {
    const document = input.listed.get(id);
    if (document === undefined && isFolder && input.elsewhere?.has(id) === true) return relocate(path, id, nesting);
    if (document === undefined || document.removed) {
      plan.blocked.push(path);
      return { state: 'blocked' };
    }
    const parent = parentOf(nesting.parent);
    if (parent === 'blocked') {
      plan.blocked.push(path);
      return { state: 'blocked' };
    }
    // A file's title names it as file names encode titles; a folder's names it as one folder name, `/` included.
    const names = !isFolder
      ? (title: string) => documentPath(nesting.parent ?? '', title, id, new Set(), file) === file
      : (title: string) => childFolder(nesting.parent, title) === file || (!title.includes('/') && (nesting.parent === null ? title : `${nesting.parent}/${title}`) === file);
    let title = document.title;
    // A file whose title was cleared in Linear keeps its file where it still can (as capture does), so its empty
    // title stays too, wherever the document moves.
    const keptUntitled = !isFolder && isUntitled(title) && keptPath(nesting.parent ?? '', new Set(), file) === file;
    if (!keptUntitled && !names(title)) {
      const legacy = document.parentId === null ? legacyTitle(title, stem, nesting.parent, folderText) : undefined;
      title = legacy !== undefined && names(legacy) ? legacy : nesting.title;
    }
    // A parent that exists takes its pages by id even while its own correction waits; only a parent still to be
    // created (cut by the limit, or below one that is) holds them back.
    const parentId = parent === null ? null : parent === 'waiting' ? undefined : parent.id;
    const above = parent === null || parent === 'waiting' ? undefined : parent.waitFor;
    if (parentId !== undefined && document.asRecorded) plan.finals.set(id, { parentId, title, path, ...(heading ? { heading: true } : {}), ...(above === undefined ? {} : { waitFor: above }) });
    if (parentId !== undefined && document.parentId === parentId && same(document.title, title)) return { state: 'placed', ...(above === undefined ? {} : { waitFor: above }) };
    if (parentId === undefined || !document.asRecorded) {
      plan.remaining += 1;
      if (isFolder) plan.deferred.push(path);
      return { state: 'waiting', ...(above === undefined ? {} : { waitFor: above }) };
    }
    if (add({ kind: 'move', id, path, parentId, title, folderText, ...(heading ? { heading: true } : {}) }, parent as Resolved | null)) return { state: 'pending', waitFor: id };
    if (isFolder) plan.deferred.push(path);
    return { state: 'waiting' };
  };

  /**
   * A folder's text page git moved here from another place: a reserved step takes it here with its pages (as for a
   * folder page without a text), and the writer then writes its text.
   */
  const relocate = (path: string, id: string, nesting: Nesting): ReturnType<typeof place> => {
    const parent = parentOf(nesting.parent);
    if (parent === 'blocked') {
      plan.blocked.push(path);
      return { state: 'blocked' };
    }
    if (parent !== 'waiting') {
      const step: CreateStep = { kind: 'create', id, folder: path, parentId: parent?.id ?? null, title: nesting.title, text: generatedHeading(nesting.title), reserved: true };
      if (add(step, parent)) return { state: 'pending', waitFor: id };
    } else plan.remaining += 1;
    plan.deferred.push(path);
    return { state: 'waiting' };
  };

  const settle = (folder: string, id: string, placed: ReturnType<typeof place>) => {
    if (placed.state === 'blocked') blockedFolders.add(folder);
    else parents.set(folder, { id, ...(placed.waitFor === undefined ? {} : { waitFor: placed.waitFor }) });
  };

  /** A reserved id Linear does not list: its document is still to be created. */
  const unmade = (id: string) => input.reservedIds?.has(id) === true && !input.listed.has(id);

  for (const folder of input.nesting.folders) {
    const textId = folder.text === undefined ? undefined : input.ids.get(folder.text);
    if (folder.text !== undefined && textId !== undefined && !unmade(textId)) {
      // A README's 1.0.x title path is `dir/README`; the title it gets names the folder, as a sibling `dir.md` does.
      const readme = folder.text.endsWith(`/${ANNOTATION_FILE}`);
      settle(folder.folder, textId, place(folder.folder, textId, folder, readme, folder.folder, folder.text.slice(0, -'.md'.length), true));
      continue;
    }
    // A folder text Linear has no document for yet keeps the parent the folder has, or gets one created here; the
    // ordinary writer then writes the text into it, and the text's entry in `ids.json` names that parent.
    const existing = input.folders.get(folder.folder);
    if (existing !== undefined && input.listed.has(existing)) {
      if (folder.text !== undefined && textId !== existing) plan.reserveTexts.set(folder.text, existing);
      // The page holds only its heading (a text going into it is written after the pass): the heading follows its title.
      settle(folder.folder, existing, place(folder.folder, existing, folder, false, folder.folder, folder.folder, true, true));
      continue;
    }
    // An id reserved for the text (an earlier run wrote links to it before the page was made) is the page's.
    const known = textId ?? existing ?? (folder.text === undefined ? undefined : input.reservedTexts?.get(folder.text));
    const parent = parentOf(folder.parent);
    if (parent === 'blocked') {
      blockedFolders.add(folder.folder);
      plan.blocked.push(folder.folder);
      continue;
    }
    if (parent === 'waiting') {
      plan.remaining += 1;
      plan.deferred.push(folder.folder);
      continue;
    }
    // A reserved id whose document Linear does not list: the earlier run stopped before its create, or the
    // document went elsewhere. The writer checks the id before it creates (as it does for any reserved id).
    if (plan.steps.length >= limit) {
      plan.remaining += 1;
      plan.deferred.push(folder.folder);
      continue;
    }
    const reserved = known !== undefined;
    const id = known ?? newId();
    const step: CreateStep = {
      kind: 'create', id, folder: folder.folder, parentId: parent?.id ?? null, title: folder.title, text: generatedHeading(folder.title), reserved,
      ...(folder.text === undefined ? {} : { textPath: folder.text }),
    };
    if (add(step, parent)) {
      if (folder.text !== undefined) {
        if (textId !== id) plan.reserveTexts.set(folder.text, id);
      } else if (!reserved) plan.reserve.set(folder.folder, id);
      parents.set(folder.folder, { id, waitFor: id });
    }
  }

  for (const [path, nesting] of input.nesting.documents) {
    const id = input.ids.get(path);
    // A new file, or one whose create a stopped run reserved: the ordinary writer creates its document in place.
    if (id === undefined || unmade(id)) continue;
    place(path, id, nesting, false, path, path.slice(0, -'.md'.length), false);
  }
  // Plain files git moved: their own writes move them, but a deeper move above them may need them in place first.
  for (const [path, id] of input.movedFiles ?? []) {
    const nesting = input.nesting.documents.get(path);
    // One git moved here from another place is listed there: the pass checks it where it is (`fitSteps`).
    const document = input.listed.get(id);
    if (nesting === undefined || document?.removed === true || document?.asRecorded === false) continue;
    const parent = nesting.parent === null ? null : parents.get(nesting.parent);
    if (parent === undefined) continue;
    const title = document !== undefined && documentPath(nesting.parent ?? '', document.title, id, new Set(), path) === path ? document.title : nesting.title;
    plan.finals.set(id, { parentId: parent?.id ?? null, title, path, ...(parent?.waitFor === undefined ? {} : { waitFor: parent.waitFor }) });
  }
  return plan;
}

/** What a run's pass did, for the job summary and the run report. */
export interface MigrationCounts {
  /** Documents re-parented or retitled. */
  moved: number;
  /** Parents created for folders without a text. */
  parentsCreated: number;
  /** Folder texts that became their folder's parent. */
  parentsFromText: number;
  /** Corrections left for a later run. */
  remaining: number;
  /** Documents and folders that cannot be placed: their folder's document is trashed, archived or missing. */
  blocked: number;
}

/** Counts the steps of a plan that ran, by the ids that succeeded, plus what is left. */
export function migrationCounts(plans: readonly ZoneMigrationPlan[], done: ReadonlySet<string>): MigrationCounts {
  const counts: MigrationCounts = { moved: 0, parentsCreated: 0, parentsFromText: 0, remaining: 0, blocked: 0 };
  for (const plan of plans) {
    counts.remaining += plan.remaining;
    counts.blocked += plan.blocked.length;
    for (const step of plan.steps) {
      if (!done.has(step.id)) {
        counts.remaining += 1;
        continue;
      }
      if (step.kind === 'create') counts.parentsCreated += 1;
      else {
        counts.moved += 1;
        if (step.folderText) counts.parentsFromText += 1;
      }
    }
  }
  return counts;
}

/** The job summary's line for the pass, or none when it had nothing to do. */
export function migrationSummaryLine(counts: MigrationCounts): string | undefined {
  if (counts.moved + counts.parentsCreated + counts.remaining + counts.blocked === 0) return undefined;
  const fromText = counts.parentsFromText === 0 ? '' : `, ${counts.parentsFromText} of them folder ${counts.parentsFromText === 1 ? 'text' : 'texts'}`;
  const left = counts.remaining === 0 ? '' : `; ${counts.remaining} ${counts.remaining === 1 ? 'remains' : 'remain'} for the next run`;
  const blocked = counts.blocked === 0 ? '' : `; ${counts.blocked} wait under a folder page that is in the trash, archived or missing`;
  return `- nested ${plural(counts.moved, 'document')} under ${counts.moved === 1 ? 'its folder' : 'their folders'}${fromText}; created ${plural(counts.parentsCreated, 'folder page')}${left}${blocked}.`;
}

function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * The title a 1.0.x document keeps below its new parent, or none when its title is not the title path 1.0.x gave
 * the file `stem` (the zone-relative path without `.md`). Its folder segments must name the file's folders, as is
 * or as file names encode them; the rest of the title stays as the user spelled it. A folder text `dir/README`
 * keeps `dir`.
 */
function legacyTitle(title: string, stem: string, parent: string | null, folderText: boolean): string | undefined {
  let words = title.split('/');
  let names = stem.split('/');
  if (folderText && names.at(-1) === ANNOTATION_FILE.slice(0, -'.md'.length)) {
    if (!same(words.at(-1) ?? '', names.at(-1)!)) return undefined;
    words = words.slice(0, -1);
    names = names.slice(0, -1);
  }
  const depth = parent === null ? 0 : parent.split('/').length;
  if (words.length !== names.length || words.length <= depth) return undefined;
  for (let index = 0; index < depth; index += 1) {
    if (!same(words[index]!, names[index]!) && titlePath(words[index]!) !== names[index]!.normalize('NFC')) return undefined;
  }
  return words.slice(depth).join('/');
}

function same(a: string, b: string): boolean {
  return a.normalize('NFC') === b.normalize('NFC');
}
