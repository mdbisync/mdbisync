// L2-22, L2-23, L2-24, L3-17 and L6-10 rename a document in Linear. The
// rename keeps the document under its parent page, so its file stays in its
// folder under the new name: `./<new title>.md`. Under a team selection the
// mini slice is only part of the corpus, and the document the rename picks
// sits in another folder (with ENG alone, in another project, or at team
// level when the spec names no target). These tests build the real mini slice
// for every selection and check that a `project-document` rename picks a
// project document and that each oracle tells a correct rename from a wrong
// one equally well under each selection.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCorpus } from '../../corpus/generate.ts';
import type { RunContext } from './context.ts';
import { annotatedFolders, buildRunTree, inheritedTeam, selectTeams } from './corpus.ts';
import { runNames } from './isolation.ts';
import { loadScenarios } from './spec.ts';
import { projectFolderOf, projectFolders, targetPath } from './step-helpers.ts';
import { encodeTitlePath, renamedPath } from './subjects.ts';

const corpus = buildCorpus('0'.repeat(40));
const readmes = new Map(corpus.files.filter((file) => file.path.endsWith('README.md')).map((file) => [file.path, file.content.toString('utf8')]));
const names = runNames('abc123');
const scenarios = loadScenarios();

/** The context a run of the mini slice has after setup, for the selected teams (all when none). */
function miniRun(teams?: readonly string[]): RunContext {
  const slice = { slice: 'mini' as const, paths: corpus.slices.mini };
  const tree = buildRunTree(teams === undefined ? slice : selectTeams(slice, readmes, teams), readmes, names);
  return { live: { tree, manifest: corpus.manifest }, observations: new Map() } as unknown as RunContext;
}

/** The team the corpus annotates for a folder of the run's tree. */
function teamOf(folder: string): string {
  const team = inheritedTeam(folder, annotatedFolders(readmes));
  assert.ok(team !== null, folder);
  return team;
}

for (const id of ['L2-22', 'L2-23', 'L2-24', 'L3-17', 'L6-10']) {
  const scenario = scenarios.find((candidate) => candidate.id === id)!;
  // L6-10 renames in the browser, then trashes and restores the document, which keeps its place.
  const rename = scenario.steps.find((step) => step.action === 'rename' || step.action === 'rename-trash-restore')!;
  const assertion = scenario.checks.assertions.find((item) => item.subject === 'tracked.renamedPath')!;
  const title = String(rename.args.title);
  const projectDocument = rename.args.target === 'project-document';
  // A `/` in the title is a character of its one file name; the other unsafe characters are encoded too.
  const file = encodeTitlePath(title);

  /** Whether the renamed-path assertion holds for a document that started at `origin` and ended at `landed`. */
  const holds = (ctx: RunContext, origin: string, landed: string): boolean => {
    ctx.observations.set('target.path', origin);
    return renamedPath(ctx, landed) === assertion.expected;
  };

  describe(`${id} under team selection`, () => {
    for (const teams of [undefined, ['ENG'], ['DOCS']]) {
      const label = teams === undefined ? 'every team' : `${teams.join(', ')} only`;

      if (projectDocument) {
        // Below a folder, so the top of its project, where a title path put the file, is a wrong place the oracle must refuse.
        it(`${label}: the rename targets a project document below a folder of its project`, () => {
          const ctx = miniRun(teams);
          const origin = targetPath(ctx, rename.args.target);
          const own = projectFolderOf(ctx, origin);
          assert.notEqual(own, undefined, origin);
          assert.notEqual(origin.slice(0, origin.lastIndexOf('/')), own, origin);
        });
      }

      it(`${label}: a rename in the document's own folder passes, and every wrong place fails`, () => {
        const ctx = miniRun(teams);
        const origin = targetPath(ctx, rename.args.target);
        const own = projectFolderOf(ctx, origin);
        const folder = origin.slice(0, origin.lastIndexOf('/'));
        assert.equal(holds(ctx, origin, `${folder}/${file}.md`), true);
        // The old path, or the right folder under another name, fails.
        assert.equal(holds(ctx, origin, origin), false);
        assert.equal(holds(ctx, origin, `${folder}/${file}-2.md`), false);
        // The new title split at its `/` into folders fails.
        if (title.includes('/')) assert.equal(holds(ctx, origin, `${folder}/${title}.md`), false);
        // The same title at the top of its project, where a 1.0 title path put it, fails. Specs without a target
        // rename a team-level document under ENG alone; the other selections and the project-document specs cover this.
        if (own !== undefined && own !== folder) assert.equal(holds(ctx, origin, `${own}/${file}.md`), false);
        // The same title at team level fails.
        const team = `${origin.split('/')[0]}/abc123`;
        if (team !== folder) assert.equal(holds(ctx, origin, `${team}/${file}.md`), false);
        // The same title in any other project fails, also when the slice has several.
        for (const other of projectFolders(ctx).filter((candidate) => candidate.folder !== folder)) {
          assert.equal(holds(ctx, origin, `${other.folder}/${file}.md`), false, other.folder);
        }
      });
    }

    if (projectDocument) {
      it('the project document is the same one whichever team selection holds it', () => {
        const all = miniRun();
        const path = targetPath(all, rename.args.target);
        assert.equal(targetPath(miniRun([teamOf(projectFolderOf(all, path)!)]), rename.args.target), path);
      });
    }
  });
}

describe('the project-document target', () => {
  it('ENG alone has a second project, so the wrong-project case is exercised', () => {
    assert.ok(projectFolders(miniRun(['ENG'])).length >= 2);
  });

  it('steps through the project documents by offset, never to a team-level one', () => {
    const ctx = miniRun(['ENG']);
    const picked = [0, 1, 2].map((offset) => targetPath(ctx, 'project-document', offset));
    for (const path of picked) assert.notEqual(projectFolderOf(ctx, path), undefined, path);
    assert.notEqual(picked[0], picked[1]);
    // With two project documents, the third offset wraps around to the first.
    assert.equal(picked[2], picked[0]);
  });
});
