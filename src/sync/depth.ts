/**
 * Linear's depth rule for pages that move. Linear holds at most five levels of pages, and checks a move against the
 * page's whole subtree as it is at that moment: a page that goes deeper with its pages still as deep as before
 * (`a/b/c/d/page.md` moved to `x/a/b/c/d/page.md`) is refused, although where everything ends fits.
 *
 * `PageTree` follows the pages as Linear holds them while a run changes them: every page listed, generated folder
 * pages included, and every move and create the run makes. Before a move that would end below the fifth level, the
 * pages at the level that would be too deep (`cut`) go to the top level of their place first; once the move is made,
 * each goes to where it ends, which the same rule checks again. A page whose folder git no longer has stays at the top
 * level, and the run trashes it after its writes. The placement pass plans its steps through it (`fitSteps` in
 * placement.ts), and the writer checks its own moves of a folder's page with it.
 */
import { MAX_LEVELS } from '../mapping/nesting.ts';

interface Node {
  parentId: string | null;
  title: string;
}

export class PageTree {
  private readonly nodes = new Map<string, Node>();
  private readonly children = new Map<string | null, Set<string>>();

  /** The live pages, as listed. */
  constructor(pages: Iterable<{ id: string; parentId: string | null; title: string; live: boolean }>) {
    const live = [...pages].filter((page) => page.live);
    const ids = new Set(live.map((page) => page.id));
    // A page whose parent is not live hangs nowhere Linear shows: it counts from the top.
    for (const page of live) this.put(page.id, page.parentId !== null && ids.has(page.parentId) ? page.parentId : null, page.title);
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  parentOf(id: string): string | null | undefined {
    return this.nodes.get(id)?.parentId;
  }

  titleOf(id: string): string | undefined {
    return this.nodes.get(id)?.title;
  }

  /** The level a page has under `parentId`: 1 is the top level. A parent the tree does not hold counts as the top. */
  levelUnder(parentId: string | null): number {
    let level = 1;
    const seen = new Set<string>();
    for (let at = parentId; at !== null && this.nodes.has(at) && !seen.has(at); at = this.nodes.get(at)!.parentId) {
      seen.add(at);
      level += 1;
    }
    return level;
  }

  /** The levels a page's subtree spans, the page itself included. */
  height(id: string): number {
    let height = 0;
    let level = [id];
    const seen = new Set<string>();
    while (level.length > 0) {
      height += 1;
      for (const at of level) seen.add(at);
      level = level.flatMap((at) => [...(this.children.get(at) ?? [])].filter((child) => !seen.has(child)));
    }
    return height;
  }

  /** Whether `id` with its subtree, put at `level`, would end below the fifth level. */
  overDepth(id: string, level: number): boolean {
    return level + this.height(id) - 1 > MAX_LEVELS;
  }

  /**
   * The pages to take out of `id`'s subtree so that it fits at `level`: those that would sit just below the fifth
   * level, each with the pages under it. None when it fits.
   */
  cut(id: string, level: number): string[] {
    if (!this.overDepth(id, level)) return [];
    // `id` is at depth 1 of its subtree; depth `keep` lands on the fifth level, and its pages are the cut.
    const keep = MAX_LEVELS - level + 1;
    let at = [id];
    for (let depth = 1; depth < keep; depth += 1) at = at.flatMap((page) => [...(this.children.get(page) ?? [])]);
    return at.flatMap((page) => [...(this.children.get(page) ?? [])]);
  }

  /** A page the run created, or moved: under `parentId` (null: the top level), with its title. */
  put(id: string, parentId: string | null, title: string): void {
    const before = this.nodes.get(id);
    if (before !== undefined) this.children.get(before.parentId)?.delete(id);
    this.nodes.set(id, { parentId, title });
    if (!this.children.has(parentId)) this.children.set(parentId, new Set());
    this.children.get(parentId)!.add(id);
  }
}
