// Names from Linear and git in the pull request descriptions and the job summary read as text: no mention, issue
// reference, closing keyword or link, and no backtick or line break that ends a code span or starts a new block.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHECK_NAME } from '../../test/corpus/check-workflow.ts';
import { pullRequestBody as initialSyncBody, type ReversePlan, type ReverseResult } from '../initial-sync/reverse.ts';
import { type FakeCheck } from '../setup/test-helpers.ts';
import { type CaptureResult, renderCapture } from './capture.ts';
import { headNote } from './deadline.ts';
import { codePath, DescriptionTooLong, unverifiedNote, withUnverifiedNote } from './head-check.ts';
import { type PullRequestResult, pullRequestBody, renderPullRequest } from './pull-request.ts';
import { pullRequestHarness, CANARY, SYNC_BRANCH } from './pull-request-test-helpers.ts';
import { suspendedPullRequestBody } from './suspended.ts';

/** A title that would mention someone, reference and close issue 12 and link a site if it rendered as Markdown. */
const LIVE_TITLE = '@user #12 fixes #12 www.example.test';
const LIVE = `eng/notes/${LIVE_TITLE}.md`;
/** A name with a backtick and a line break: either would end a code span or the line. */
const BROKEN = 'eng/notes/a`b\nc\u2028d.md';

/** The Markdown outside code spans, which is where a name may hold nothing that renders. */
function outsideCode(line: string): string {
  return line.replace(/`[^`\n]*`/g, '');
}

describe('sync: names in pull request descriptions and the summary', () => {
  const h = pullRequestHarness();

  it('lists Linear-derived names as code in the sync and suspended pull requests and in the summary', async () => {
    h.world.linear.documents.push({ id: 'live', title: LIVE_TITLE, content: `# Notes\n\n${CANARY}\n`, projectId: 'project-api', createdAt: '2026-02-01T00:00:00Z' });
    h.world.linear.documents.push({ id: 'ticks', title: 'a`b\nc', content: `# Notes\n\n${CANARY}\n`, projectId: 'project-api', createdAt: '2026-02-01T00:00:00Z' });
    const listed = ['- `eng/notes/@user #12 fixes #12 www.example.test.md`', '- `eng/notes/a?b%0Ac.md`'];
    const opened = await h.sync();
    assert.equal(opened.result.exitCode, 0, opened.result.stderr);
    const normal = h.openPullRequests()[0]?.body ?? '';
    for (const line of listed) assert.ok(normal.split('\n').includes(line), normal);
    h.checksOn(await h.rev(SYNC_BRANCH), [{ name: CHECK_NAME, status: 'completed', conclusion: 'failure' }]);
    const failed = await h.sync();
    assert.equal(failed.result.exitCode, 0, failed.result.stderr);
    const suspended = h.openPullRequests()[0];
    assert.equal(suspended?.head, 'mdbisync/suspended');
    for (const line of listed) assert.ok(suspended?.body.split('\n').includes(line), suspended?.body);
    const summary = failed.summary.split('\n').find((line) => line.startsWith('Suspended changes'));
    assert.equal(summary, `Suspended changes [#${suspended?.number}](https://github.test/owner/repo/pull/${suspended?.number}): ${listed.map((line) => line.slice(2)).join(', ')}.`);
  });

  it('limits the file list when opening and updating a suspended pull request', async () => {
    const titles = Array.from({ length: 203 }, (_, index) =>
      `Note ${String(index).padStart(3, '0')} from the latest draft`);
    for (const [index, title] of titles.entries()) {
      h.world.linear.documents.push({ id: `note-${index}`, title, content: '# Notes\n\nDraft.\n', projectId: 'project-api', createdAt: '2026-02-01T00:00:00Z' });
    }
    const expected = titles.map((title) => `- ${codePath(`eng/notes/${title}.md`)}`);
    const opened = await h.sync();
    assert.equal(opened.result.exitCode, 0, opened.result.stderr);
    const failedCheck: FakeCheck = { name: CHECK_NAME, status: 'completed', conclusion: 'failure' };
    h.checksOn(await h.rev(SYNC_BRANCH), [failedCheck]);

    for (const introduction of ['Changes on hold:', 'Changes on hold until their checks pass.']) {
      const run = await h.sync();
      assert.equal(run.result.exitCode, 0, run.result.stderr);
      const suspended = h.openPullRequests().find((pr) => pr.head === 'mdbisync/suspended');
      assert.ok(suspended);
      assert.ok(suspended.body.startsWith(introduction));
      const listed = suspended.body.split('\n').filter((line) => line.startsWith('- '));
      assert.equal(listed.length, 201);
      assert.equal(listed.at(-1), '- and 3 more');
      assert.deepEqual(listed.slice(0, -1), expected.slice(0, 200));
      h.checksOn(await h.rev('refs/heads/mdbisync/suspended'), [failedCheck]);
    }
  });

  it('leaves room for suspended check notes when long paths fill the description', () => {
    const directory = 'field notes and reference material/'.repeat(10);
    const paths = Array.from({ length: 200 }, (_, index) => `${directory}Note ${index}.md`);
    const intro = 'Changes on hold until their checks pass.';
    const notes = `\n<!-- head: sha=${'a'.repeat(40)} since=2026-02-01T00:00:00Z checks=ci -->\n`;
    const fullList = paths.map((path) => `- ${codePath(path)}`);
    assert.ok(fullList.join('\n').length > 65_536);

    const body = suspendedPullRequestBody(intro, paths, [], notes);
    assert.ok(body.length <= 65_536, `Suspended body is ${body.length} characters`);
    assert.ok(body.endsWith(notes));
    const listed = body.split('\n').filter((line) => line.startsWith('- '));
    const shown = listed.length - 1;
    assert.ok(shown > 0 && shown < paths.length);
    assert.equal(listed.at(-1), `- and ${paths.length - shown} more`);
    assert.deepEqual(listed.slice(0, shown), fullList.slice(0, shown));
  });

  it('caps the image notes of a suspended description too, with a count of the rest', () => {
    const directory = 'field notes and reference material/'.repeat(10);
    const paths = Array.from({ length: 200 }, (_, index) => `${directory}Note ${index}.md`);
    const repairs = Array.from({ length: 600 }, (_, index) => `- ${codePath(`${directory}Image ${index}.md`)}: image 1 of 1 (line 3).`);
    const intro = 'Changes on hold until their checks pass.';
    const tail = `\n<!-- head: sha=${'a'.repeat(40)} since=2026-02-01T00:00:00Z checks=ci -->\n`;
    assert.ok(repairs.join('\n').length > 65_536);

    const body = suspendedPullRequestBody(intro, paths, repairs, tail);
    assert.ok(body.length <= 65_536, `Suspended body is ${body.length} characters`);
    assert.ok(body.endsWith(tail));
    const [files, notes] = body.split('\nImages converted to links or removed:\n') as [string, string];
    const listed = files.split('\n').filter((line) => line.startsWith('- '));
    assert.equal(listed.at(-1), `- and ${paths.length - listed.length + 1} more`);
    const noted = notes.split('\n').filter((line) => line.startsWith('- '));
    const shown = noted.length - 1;
    assert.ok(shown < repairs.length);
    assert.equal(noted.at(-1), `- and ${repairs.length - shown} more`);
    assert.deepEqual(noted.slice(0, shown), repairs.slice(0, shown));
  });

  it('fits the sync pull request description: many image notes, with a count of the rest', () => {
    const directory = 'field notes and reference material/'.repeat(10);
    const paths = Array.from({ length: 20 }, (_, index) => `${directory}Note ${index}.md`);
    const rewriteNotes = Array.from({ length: 600 }, (_, index) => `- ${codePath(`${directory}Image ${index}.md`)}: image 1 of 1 (line 3).`);
    const head = 'a'.repeat(40);
    const refusal = { head, base: 'b'.repeat(40), status: 405, reason: 'Base branch was modified' };
    const body = pullRequestBody(paths, refusal, { head, since: new Date('2026-02-01T00:00:00Z'), held: null, checks: [], rewriteNotes });
    assert.ok(body.length <= 65_536, `Sync body is ${body.length} characters`);
    // The hidden notes the sync reads back stay whole.
    assert.match(body, /^<!-- merge refused: head=a{40} base=b{40} status=405 reason=Base%20branch%20was%20modified -->$/m);
    assert.ok(body.endsWith(`<!-- head: sha=${head} since=2026-02-01T00:00:00.000Z -->\n`));
    const [files, notes] = body.split('\nImages converted to links or removed:\n') as [string, string];
    const listed = files.split('\n').filter((line) => line.startsWith('- '));
    assert.deepEqual(listed, paths.map((path) => `- ${codePath(path)}`));
    const noted = notes.split('\n').filter((line) => line.startsWith('- '));
    const shown = noted.length - 1;
    assert.ok(shown > 0 && shown < rewriteNotes.length);
    assert.equal(noted.at(-1), `- and ${rewriteNotes.length - shown} more`);
    assert.deepEqual(noted.slice(0, shown), rewriteNotes.slice(0, shown));

    // Long file names alone fill it too: the list stops with a count, and the notes keep theirs.
    const many = Array.from({ length: 200 }, (_, index) => `${directory}Note ${index}.md`);
    const full = pullRequestBody(many, null, { head, since: new Date('2026-02-01T00:00:00Z'), held: null, checks: [], rewriteNotes });
    assert.ok(full.length <= 65_536, `Sync body is ${full.length} characters`);
    assert.ok(full.endsWith(`<!-- head: sha=${head} since=2026-02-01T00:00:00.000Z -->\n`));
    assert.match(full, /^- and \d+ more\n\nImages converted to links or removed:\n- and 600 more\n/m);
  });

  it('fits the "does not merge" note into a description already at the limit, and keeps the counts right', () => {
    const directory = 'field notes and reference material/'.repeat(10);
    const paths = Array.from({ length: 20 }, (_, index) => `${directory}Note ${index}.md`);
    const rewriteNotes = Array.from({ length: 600 }, (_, index) => `- ${codePath(`${directory}Image ${index}.md`)}: image 1 of 1 (line 3).`);
    const head = 'a'.repeat(40);
    const full = pullRequestBody(paths, null, { head, since: new Date('2026-02-01T00:00:00Z'), held: null, checks: [], rewriteNotes });
    assert.ok(full.length > 65_000);
    const body = withUnverifiedNote(full, ['.github/workflows/build.yml']);
    assert.ok(body.length <= 65_536, `Sync body is ${body.length} characters`);
    assert.ok(body.endsWith(`\n\n${unverifiedNote(['.github/workflows/build.yml'])}\n`));
    assert.match(body, new RegExp(`^<!-- head: sha=${head} since=2026-02-01T00:00:00.000Z -->$`, 'm'));
    const noted = body.split('\nImages converted to links or removed:\n')[1]!.split('\n').filter((line) => line.startsWith('- '));
    const shown = noted.length - 1;
    assert.equal(noted.at(-1), `- and ${rewriteNotes.length - shown} more`);
    assert.deepEqual(noted.slice(0, shown), rewriteNotes.slice(0, shown));
    // Noted again on the next push: the paragraph is replaced, and the description still fits.
    assert.equal(withUnverifiedNote(body, ['.github/workflows/build.yml']), body);
  });

  it('fits the "does not merge" note into a description stored with CRLF, or one without lists to cut', () => {
    const directory = 'field notes and reference material/'.repeat(10);
    const rewriteNotes = Array.from({ length: 600 }, (_, index) => `- ${codePath(`${directory}Image ${index}.md`)}: image 1 of 1 (line 3).`);
    const head = 'a'.repeat(40);
    const workflow = ['.github/workflows/build.yml'];
    const full = pullRequestBody(['notes/one.md'], null, { head, since: new Date('2026-02-01T00:00:00Z'), held: null, checks: [], rewriteNotes }).replaceAll('\n', '\r\n');
    const body = withUnverifiedNote(full, workflow);
    assert.ok(body.length <= 65_536, `Sync body is ${body.length} characters`);
    const counts = body.split('\n').filter((line) => /^- and \d+ more\r?$/.test(line));
    assert.equal(counts.length, 1, counts.join(' | '));
    const shown = body.split('\n').filter((line) => line.startsWith('- `') && line.includes('Image ')).length;
    assert.equal(counts[0], `- and ${rewriteNotes.length - shown} more\r`);

    // A long text someone wrote, with no list lines: only the hidden notes stay, with the note.
    // A comment over several lines is not kept: its opening line alone would hide the note after it.
    const written = `<!--\nsomeone's draft\n-->\n${'A paragraph someone wrote. '.repeat(3_000)}\n\n<!-- head: sha=${head} since=2026-02-01T00:00:00.000Z -->\n`;
    const kept = withUnverifiedNote(written, workflow);
    assert.ok(kept.length <= 65_536, `Sync body is ${kept.length} characters`);
    assert.equal(kept, `<!-- head: sha=${head} since=2026-02-01T00:00:00.000Z -->\n\n${unverifiedNote(workflow)}\n`);
  });

  it('refuses a description whose hidden notes alone exceed GitHub\'s limit, rather than cutting the checks they name', () => {
    // A 256-job matrix with names near GitHub's 255-character limit: the head note names every check it waits for.
    const checks = Array.from({ length: 256 }, (_, index) => ({ name: `${'build and test on every platform '.repeat(7)}${index}`, publisher: { kind: 'run' as const, id: 15368 } }));
    const head = 'a'.repeat(40);
    const notes = { head, since: new Date('2026-02-01T00:00:00Z'), held: null, checks };
    assert.throws(() => pullRequestBody(['notes/one.md'], null, notes), DescriptionTooLong);
    assert.throws(() => suspendedPullRequestBody('Changes on hold.', ['notes/one.md'], [], `\n${headNote(head, notes.since, checks)}\n`), DescriptionTooLong);
    assert.throws(() => withUnverifiedNote(headNote(head, notes.since, checks), ['.github/workflows/build.yml']), DescriptionTooLong);
    // A note that fits leaves the scope paragraph room for its count when the names do not fit.
    const nearly = headNote(head, notes.since, checks.slice(0, 196));
    const long = Array.from({ length: 3 }, (_, index) => `.github/${'workflow folder '.repeat(20)}${index}.yml`);
    assert.ok(nearly.length + unverifiedNote(long).length > 65_536 && nearly.length + unverifiedNote(long, false).length < 65_536);
    const counted = withUnverifiedNote(nearly, long);
    assert.ok(counted.length <= 65_536, `Sync body is ${counted.length} characters`);
    assert.ok(counted.endsWith(`\n\n${unverifiedNote(long, false)}\n`));
    assert.ok(counted.includes(nearly));
    // At the limit's edge, the same checks fit with the file list cut to its count.
    const fewer = checks.slice(0, 150);
    const body = pullRequestBody(Array.from({ length: 50 }, (_, index) => `notes/${'long name '.repeat(20)}${index}.md`), null, { ...notes, checks: fewer });
    assert.ok(body.length <= 65_536, `Sync body is ${body.length} characters`);
    assert.ok(body.endsWith(`${headNote(head, notes.since, fewer)}\n`));
  });

  it('writes every name in the summary as one code span on its line', () => {
    const base: PullRequestResult = { needed: true, pullRequest: null, branchMoved: false, checks: null, merged: null, paths: [], marked: [], decided: [] };
    const lines = renderPullRequest({
      ...base,
      marked: [LIVE, BROKEN],
      decided: [LIVE, BROKEN],
      suspended: { paths: [LIVE, BROKEN], checks: [], conflicts: [LIVE, BROKEN], code: 'merge-misplaced', misplaced: { branch: `x\`${LIVE_TITLE}\ny`, commit: 'c'.repeat(40) } },
      holdMarks: {
        set: [], updated: [], cleared: [], deferred: 0, changed: [LIVE, BROKEN], removed: [LIVE, BROKEN],
        unresolved: [{ path: BROKEN, error: `Error ${LIVE_TITLE}\`\n` }], unreadAnnotations: [`${LIVE_TITLE}\`\n\u2029`],
        code: 'write-failed', failure: { operation: 'commentCreate', path: BROKEN, error: 'LinearError', message: `Title ${LIVE_TITLE}\` is taken\n\u2028` },
      },
    });
    const named = lines.filter((line) => line.includes('@user'));
    assert.equal(named.length, 10, lines.join('\n'));
    for (const line of named) {
      assert.doesNotMatch(outsideCode(line), /[`@]|#12|www\./, line);
      assert.doesNotMatch(line, /[\n\u2028\u2029]/, line);
    }
    assert.ok(named.some((line) => line.includes('`eng/notes/a?b%0Ac%E2%80%A8d.md`')), named.join('\n'));
  });

  it("lists removed files as code in the initial sync's pull request", () => {
    const plan: ReversePlan = { overwrite: [], create: [], remove: [LIVE, BROKEN], kept: [], leftOut: [], pages: [] };
    const body = initialSyncBody(plan, { leftOutAtRecord: [] } as unknown as ReverseResult).split('\n');
    assert.ok(body.includes(`- \`${LIVE}\``), body.join('\n'));
    assert.ok(body.includes('- `eng/notes/a?b%0Ac%E2%80%A8d.md`'), body.join('\n'));
  });

  it("names held removals and oversized documents as code in the capture's summary", () => {
    const summary = renderCapture({
      changed: [], removed: [], blocked: [], leftOut: [], heldRemovals: [LIVE, BROKEN],
      writeBackWarnings: [{ path: LIVE, code: 'linear-content-too-large-to-write-back', length: 300_000, limit: 250_000 }],
    } as unknown as CaptureResult, true);
    const named = summary.split('\n').filter((line) => line.includes('@user'));
    assert.equal(named.length, 2, summary);
    for (const line of named) assert.doesNotMatch(outsideCode(line), /[`@]|#12|www\./, line);
    assert.ok(named[0]?.includes('`eng/notes/a?b%0Ac%E2%80%A8d.md`'), summary);
  });

  it('a file name in code holds no backtick, line break or separator', () => {
    assert.equal(codePath(BROKEN), '`eng/notes/a?b%0Ac%E2%80%A8d.md`');
    assert.equal(codePath(`${LIVE}\u2029`), `\`${LIVE}%E2%80%A9\``);
  });
});
