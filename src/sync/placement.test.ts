import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type LinearDocument } from '../linear/index.ts';
import { nestZone } from '../mapping/nesting.ts';
import { planPlacement } from './placement.ts';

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
});
