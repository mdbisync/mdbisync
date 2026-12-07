/**
 * Linear's depth rule for a page that moves. Linear checks a move against the page's whole subtree as it is now, so a
 * page that goes deeper with its pages still as deep as before (`a/b/c/d/page.md` moved to `x/a/b/c/d/page.md`:
 * `page` goes under `c` as `d/page`) fits only once those pages are corrected. Every step that moves or re-parents a
 * page asks here whether it fits, and which of its pages to correct first: the placement pass's moves in a place
 * (`postponeOverDepthMoves`), its reserved folder pages taken to another place, and the writer's folder-text pages
 * taken to another place.
 */
import { MAX_LEVELS } from '../mapping/nesting.ts';

/** The live pages of one place, as Linear lists them now. */
export interface DepthListing {
  /** Live pages by parent. */
  children: ReadonlyMap<string, readonly string[]>;
}

export function depthListing(documents: Iterable<{ id: string; parentId: string | null; live: boolean }>): DepthListing {
  const children = new Map<string, string[]>();
  for (const document of documents) {
    if (!document.live || document.parentId === null) continue;
    children.set(document.parentId, [...(children.get(document.parentId) ?? []), document.id]);
  }
  return { children };
}

/** Whether `id`'s subtree, as Linear holds it now, ends below the fifth level when `id` is at `level` (1 is the top). */
export function overDepth(listing: DepthListing, id: string, level: number): boolean {
  const height = (at: string, seen: Set<string>): number => {
    if (seen.has(at)) return 0;
    seen.add(at);
    return 1 + Math.max(0, ...(listing.children.get(at) ?? []).map((child) => height(child, seen)));
  };
  return level + height(id, new Set()) - 1 > MAX_LEVELS;
}

/** A page that goes, and a document below it that git moved: the parent and title it is to have. */
export interface Correction {
  id: string;
  parentId: string;
  title: string;
  /** Where Linear holds it now. */
  current: { parentId: string | null; title: string };
}

/**
 * The corrections to make before `id` moves to `level` (1 is the top level), or none when its subtree fits there.
 * Only documents below it whose new parent is below it too: the move then carries them. `done` holds what an earlier
 * step corrected first, so each document is corrected once, before the first step that needs it.
 */
export function correctFirst(listing: DepthListing, id: string, level: number, candidates: Iterable<Correction>, done: Set<string>): Correction[] {
  if (!overDepth(listing, id, level)) return [];
  const below = new Set([id]);
  for (const at of below) for (const child of listing.children.get(at) ?? []) below.add(child);
  const first: Correction[] = [];
  for (const candidate of candidates) {
    if (candidate.id === id || done.has(candidate.id) || !below.has(candidate.id) || !below.has(candidate.parentId)) continue;
    if (candidate.current.parentId === candidate.parentId && candidate.current.title === candidate.title) continue;
    done.add(candidate.id);
    first.push(candidate);
  }
  return first;
}
