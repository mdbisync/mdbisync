// Pages (nested documents) through the client, against the fake world's
// model of what Linear does with them, as measured on 2026-12-05.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LINEAR_API, fakeFetch, fakeWorld, type FakeWorld } from '../setup/test-helpers.ts';
import { LinearClient } from './client.ts';
import { LinearGraphQLError } from './errors.ts';

const PROJECT = { projectId: 'project-api' };
const OTHER_PROJECT = { projectId: 'project-handbook' };
const TEAM = { teamId: 'team-eng' };

function setup(): { world: FakeWorld; client: LinearClient } {
  const world = fakeWorld();
  return { world, client: new LinearClient({ token: 'test', baseUrl: LINEAR_API, fetch: fakeFetch(world) }) };
}

async function refusal(write: Promise<unknown>): Promise<string> {
  try {
    await write;
  } catch (error) {
    assert.ok(error instanceof LinearGraphQLError, String(error));
    return error.detail ?? error.message;
  }
  assert.fail('the write was not refused');
}

/** A chain of `levels` documents in `place`, top first. */
async function chain(client: LinearClient, place: typeof PROJECT | typeof TEAM, levels: number, prefix = 'Level') {
  const documents = [await client.createDocument(place, { title: `${prefix} 1` })];
  for (let level = 2; level <= levels; level += 1) {
    documents.push(await client.createDocument(place, { title: `${prefix} ${level}`, parentDocumentId: documents.at(-1)!.id }));
  }
  return documents;
}

describe('pages', () => {
  it('are created under a parent in its place, and read back with it', async () => {
    const { client } = setup();
    const parent = await client.createDocument(PROJECT, { title: 'Handbook' });
    assert.equal(parent.parentId, null);
    const page = await client.createDocument(PROJECT, { title: 'Onboarding', parentDocumentId: parent.id, id: 'b2f1c3d4-0000-4000-8000-000000000001' });
    assert.deepEqual([page.parentId, page.projectId], [parent.id, PROJECT.projectId]);
    const listed = await client.listDocuments(PROJECT);
    assert.deepEqual(listed.map((d) => [d.title, d.parentId]), [['Handbook', null], ['Onboarding', parent.id]]);
    assert.equal((await client.getDocument(page.id))?.parentId, parent.id);
  });

  it('are refused in another place than their parent', async () => {
    const { client } = setup();
    const parent = await client.createDocument(PROJECT, { title: 'Handbook' });
    assert.match(await refusal(client.createDocument(OTHER_PROJECT, { title: 'Stray', parentDocumentId: parent.id })), /Page container mismatch/);
  });

  it('nest five levels deep and no deeper, for a create and for a move', async () => {
    const { client } = setup();
    const levels = await chain(client, TEAM, 5);
    assert.match(await refusal(client.createDocument(TEAM, { title: 'Level 6', parentDocumentId: levels[4]!.id })), /Page depth exceeded/);
    const pair = await chain(client, TEAM, 2, 'Pair');
    assert.match(await refusal(client.updateDocument(pair[0]!.id, { parentDocumentId: levels[3]!.id })), /Page depth exceeded/);
    assert.match(await refusal(client.updateDocument(levels[0]!.id, { parentDocumentId: levels[2]!.id })), /Page parent invalid/);
  });

  it('move with their pages into the new parent\'s place, and only the moved one changes', async () => {
    const { world, client } = setup();
    const [top, middle, bottom] = await chain(client, PROJECT, 3);
    const other = await client.createDocument(OTHER_PROJECT, { title: 'Recipes' });
    const before = world.linear.documents.find((d) => d.id === bottom!.id)!.updatedAt;
    const moved = await client.updateDocument(middle!.id, { parentDocumentId: other.id });
    assert.deepEqual([moved.parentId, moved.projectId], [other.id, OTHER_PROJECT.projectId]);
    const below = world.linear.documents.find((d) => d.id === bottom!.id)!;
    assert.deepEqual([below.projectId, below.parentDocumentId, below.updatedAt], [OTHER_PROJECT.projectId, middle!.id, before]);
    const toTop = await client.updateDocument(middle!.id, { parentDocumentId: null });
    assert.deepEqual([toTop.parentId, toTop.projectId], [null, OTHER_PROJECT.projectId]);
    const unmoved = world.linear.documents.find((d) => d.id === top!.id)!;
    assert.deepEqual([unmoved.parentDocumentId, unmoved.projectId, unmoved.updatedAt ?? unmoved.createdAt], [undefined, PROJECT.projectId, top!.updatedAt]);
  });

  it('are detached by a place set without a parent, and their pages follow', async () => {
    const { world, client } = setup();
    const [, page, below] = await chain(client, PROJECT, 3);
    const detached = await client.updateDocument(page!.id, TEAM);
    assert.deepEqual([detached.parentId, detached.projectId, detached.teamId], [null, null, TEAM.teamId]);
    assert.deepEqual(world.linear.documents.find((d) => d.id === below!.id)!.teamId, TEAM.teamId);
  });

  it('are archived with a trashed parent and restored with it, unless trashed on their own', async () => {
    const { world, client } = setup();
    const [top, page, below] = await chain(client, PROJECT, 3);
    const sibling = await client.createDocument(PROJECT, { title: 'Sibling', parentDocumentId: top!.id });
    await client.trashDocument(sibling.id);
    await client.trashDocument(top!.id);
    const state = (id: string) => {
      const d = world.linear.documents.find((document) => document.id === id)!;
      return [d.trashed === true, d.archivedAt !== undefined];
    };
    assert.deepEqual([state(top!.id), state(page!.id), state(below!.id), state(sibling.id)], [[true, true], [false, true], [false, true], [true, true]]);
    assert.match(await refusal(client.createDocument(PROJECT, { title: 'Late', parentDocumentId: top!.id })), /Entity is trashed/);
    await client.restoreDocument(top!.id);
    assert.deepEqual([state(top!.id), state(page!.id), state(below!.id), state(sibling.id)], [[false, false], [false, false], [false, false], [true, true]]);
  });
});
