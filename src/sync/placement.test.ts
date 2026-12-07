import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type LinearDocument } from '../linear/index.ts';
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
      listed: (id) => pages.get(id),
    });
    assert.deepEqual([run.done.has('p'), run.done.has('q'), run.held], [true, false, ['docs/q']]);
  });
});

