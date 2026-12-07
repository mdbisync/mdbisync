import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type LinearDocument } from '../linear/index.ts';
import { LinearGraphQLError } from '../linear/errors.ts';
import { nestZone } from '../mapping/nesting.ts';
import { type Placement, type PlacementStep, planPlacement, runPlacement } from './placement.ts';

const zone = { team: 'ENG', teamFolder: 'docs' };

const document = (id: string, title: string, parentId: string | null): LinearDocument => ({
  id, title, parentId, teamId: 'team-eng', projectId: null, trashed: false, archivedAt: null, updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as LinearDocument);

describe('the placement pass', () => {
  // A folder page renamed in Linear whose new folder name the security hooks refused or have not seen: capture keeps
  // the recorded folder and leaves the page out, so the pass must not rename it back to the folder's name.
  it('leaves a page capture did not take in as it is, also when Linear still holds it as capture read it', () => {
    const page = document('g', 'manuals', null);
    const install = document('i', 'install', 'g');
    const input = (unaccepted?: ReadonlySet<string>) => planPlacement({
      zones: new Map([['docs', zone]]),
      nesting: new Map([['docs', nestZone(['guides/install.md'])]]),
      ids: new Map([['docs/guides/install.md', 'i']]),
      folders: new Map([['docs/guides', { id: 'g' }]]),
      listed: () => [page, install],
      captured: new Map([['g', page], ['i', install]]),
      reservedIds: new Set(),
      newId: () => 'new',
      ...(unaccepted === undefined ? {} : { unaccepted }),
    });
    // Taken in by capture, the page is renamed to its folder's name, as for any page whose rename git made.
    assert.deepEqual(input().steps.map((step) => [step.kind, step.id, step.kind === 'move' ? step.title : '']), [['move', 'g', 'guides']]);
    const held = input(new Set(['g']));
    assert.deepEqual(held.steps, []);
    assert.deepEqual(held.deferred, ['docs/guides']);
  });

  // A page taken out of the way of a deeper move (to the top level) and then put where it ends shares its id across
  // both steps: when the second does not finish, the page is not in place, and the run must not count it as done.
  it('counts a page taken out of the way as done only once its last step finished', async () => {
    const pages = new Map([['p', document('p', 'p', null)], ['q', document('q', 'q', 'p')], ['x', document('x', 'x', null)]]);
    const place = { kind: 'team', team: 'ENG' } as const;
    const move = (id: string, parentId: string | null, after: string[] = []): PlacementStep => ({ kind: 'move', id, path: `docs/${id}`, parentId, title: id, folderText: false, after, place });
    const placement: Placement = { plans: [], steps: [move('q', null), move('p', 'x'), move('q', 'p', ['p'])], reserve: new Map(), reserveTexts: new Map(), deferred: [] };
    const linear = {
      getDocument: async (id: string) => ({ ...pages.get(id)! }),
      updateDocument: async (id: string, patch: { title?: string; parentDocumentId?: string | null }) => {
        const page = pages.get(id)!;
        Object.assign(page, patch.title === undefined ? {} : { title: patch.title }, patch.parentDocumentId === undefined ? {} : { parentId: patch.parentDocumentId });
        // Someone renames the page in Linear while it waits at the top level: its last step is held.
        if (id === 'p') pages.get('q')!.title = 'renamed';
        return { ...page };
      },
    };
    const run = await runPlacement(placement, {
      linear: linear as never, where: () => ({ teamId: 'team-eng' }), textBody: async () => undefined, describe: (error) => error.message,
      listed: (id) => pages.get(id), park: async () => {},
    });
    assert.deepEqual([run.done.has('p'), run.done.has('q'), run.held], [true, false, ['docs/q']]);
  });

  /** A Linear that holds five levels of pages: a move that would put a page below the fifth is refused. */
  const fiveLevels = (pages: Map<string, LinearDocument>, refuse: (id: string) => boolean = () => false) => {
    const updates: Array<[string, string | null | undefined]> = [];
    const levelOf = (id: string | null): number => (id === null ? 0 : 1 + levelOf(pages.get(id)!.parentId));
    const height = (id: string): number => 1 + Math.max(0, ...[...pages.values()].filter((page) => page.parentId === id).map((page) => height(page.id)));
    const linear = {
      getDocument: async (id: string) => ({ ...pages.get(id)! }),
      updateDocument: async (id: string, patch: { title?: string; parentDocumentId?: string | null }) => {
        updates.push([id, patch.parentDocumentId]);
        const parentId = patch.parentDocumentId;
        if (parentId !== undefined && parentId !== null && (refuse(id) || levelOf(parentId) + height(id) > 5)) {
          throw new LinearGraphQLError('UpdateDocument', 200, { message: 'Page depth exceeded', extensions: { code: 'INVALID_INPUT' } });
        }
        const page = pages.get(id)!;
        Object.assign(page, patch.title === undefined ? {} : { title: patch.title }, parentId === undefined ? {} : { parentId });
        return { ...page };
      },
    };
    return { linear, updates };
  };

  // Git moved `a/` (a five-level chain a/b/c/d/page) under `x/`: `page` would end on the sixth level, so it goes to the
  // top level first. When that move is held (renamed in Linear since the run read it), the move of `a` must wait: made
  // anyway, Linear refuses it, and the depth detour left `a` at the top level, where the next capture read a move
  // nobody made.
  it('does not make a deeper move whose page taken out of the way was held', async () => {
    const chain = [document('x', 'x', null), document('a', 'a', null), document('b', 'b', 'a'), document('c', 'c', 'b'), document('d', 'd', 'c'), document('page', 'page', 'd')];
    const placement = planPlacement({
      zones: new Map([['docs', zone]]),
      nesting: new Map([['docs', nestZone(['x/a/b/c/d/page.md'])]]),
      ids: new Map([['docs/x/a/b/c/d/page.md', 'page']]),
      folders: new Map([['docs/x', { id: 'x' }], ['docs/x/a', { id: 'a' }], ['docs/x/a/b', { id: 'b' }], ['docs/x/a/b/c', { id: 'c' }], ['docs/x/a/b/c/d', { id: 'd' }]]),
      listed: () => chain,
      captured: new Map(chain.map((page) => [page.id, page])),
      reservedIds: new Set(),
      newId: () => 'new',
    });
    assert.deepEqual(placement.steps.map((step) => [step.id, step.parentId, step.after]), [['page', null, []], ['a', 'x', ['page']], ['page', 'c', ['a']]]);
    const pages = new Map(chain.map((page) => [page.id, { ...page }]));
    pages.get('page')!.title = 'renamed';
    const { linear, updates } = fiveLevels(pages);
    const run = await runPlacement(placement, {
      linear: linear as never, where: () => ({ teamId: 'team-eng' }), textBody: async () => undefined, describe: (error) => error.message,
      listed: (id) => chain.find((page) => page.id === id), park: async () => {},
    });
    assert.deepEqual(updates, []);
    assert.deepEqual([run.done.size, run.held, run.failed], [0, ['docs/x/a/b/c/d/page.md'], []]);
    assert.equal(pages.get('a')!.parentId, null);
  });

  // A move Linear refuses for depth goes through the top level. The page is recorded as parked before it leaves its
  // parent, and left there as the pass took it: when the move under the new parent is refused again (or the run stops),
  // the next capture reads it under the parent it had, and the next run puts it where git has it.
  it('parks a page before the depth detour and leaves it parked when the move after it is refused', async () => {
    const pages = new Map([['p', document('p', 'p', null)], ['a', document('a', 'a', 'p')], ['x', document('x', 'x', null)]]);
    const place = { kind: 'team', team: 'ENG' } as const;
    const placement: Placement = {
      plans: [], steps: [{ kind: 'move', id: 'a', path: 'docs/x/a', parentId: 'x', title: 'a', folderText: false, after: [], place }],
      reserve: new Map(), reserveTexts: new Map(), deferred: [],
    };
    const { linear, updates } = fiveLevels(pages, (id) => id === 'a');
    const parked: Array<[string, string | null]> = [];
    const run = await runPlacement(placement, {
      linear: linear as never, where: () => ({ teamId: 'team-eng' }), textBody: async () => undefined, describe: (error) => error.message,
      listed: (id) => pages.get(id),
      park: async (id) => {
        parked.push([id, pages.get(id)!.parentId]);
      },
    });
    assert.deepEqual(parked, [['a', 'p']]);
    assert.deepEqual(updates, [['a', 'x'], ['a', null], ['a', 'x']]);
    assert.deepEqual([run.done.size, run.failed.map((entry) => entry.path)], [0, ['docs/x/a']]);
    // Where the pass left it: the writer keeps the parked record only for a page it left at the top level.
    assert.equal(run.moved.get('a')?.parentId, null);
  });
});
