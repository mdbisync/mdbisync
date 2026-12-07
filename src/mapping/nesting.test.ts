import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_LEVELS,
  asFolderText,
  childFolder,
  folderNesting,
  folderTextPath,
  generatedHeading,
  isGeneratedHeading,
  isParentFolder,
  levelUnder,
  nestZone,
  nestingOf,
} from './nesting.ts';

describe('nestingOf', () => {
  it('puts a file under the parent of its folder', () => {
    assert.deepEqual(nestingOf('install.md'), { parent: null, title: 'install' });
    assert.deepEqual(nestingOf('guides/setup/install.md'), { parent: 'guides/setup', title: 'install' });
    assert.deepEqual(nestingOf('a/b/c/d/e.md'), { parent: 'a/b/c/d', title: 'e' });
    // A name of encoded spaces only keeps its spelling: no blank title.
    assert.deepEqual(nestingOf('guides/%20.md'), { parent: 'guides', title: '%20' });
    assert.deepEqual(nestingOf('guides/%20%20.md'), { parent: 'guides', title: '%20%20' });
  });

  it('joins the names past the fourth folder into the fifth-level title with " › "', () => {
    assert.deepEqual(nestingOf('a/b/c/d/e/f.md'), { parent: 'a/b/c/d', title: 'e › f' });
    assert.deepEqual(nestingOf('a/b/c/d/e/f/g.md'), { parent: 'a/b/c/d', title: 'e › f › g' });
    assert.equal(levelUnder(nestingOf('a/b/c/d/e/f/g.md').parent), MAX_LEVELS);
  });

  it('escapes a " › " inside a name of a fifth-level title', () => {
    assert.deepEqual(nestingOf('a/b/c/d/x › y.md'), { parent: 'a/b/c/d', title: 'x \\› y' });
    assert.deepEqual(nestingOf('a/b/c/d/e/x › y.md'), { parent: 'a/b/c/d', title: 'e › x \\› y' });
    // Above the fifth level `›` is an ordinary character.
    assert.deepEqual(nestingOf('a/x › y.md'), { parent: 'a', title: 'x › y' });
  });

  it('reads a README of a parent folder as the folder itself', () => {
    assert.deepEqual(nestingOf('guides/README.md'), { parent: null, title: 'guides' });
    assert.deepEqual(nestingOf('a/b/c/d/README.md'), { parent: 'a/b/c', title: 'd' });
  });

  it('keeps a README of the zone folder or past the cutoff as a document', () => {
    assert.deepEqual(nestingOf('README.md'), { parent: null, title: 'README' });
    assert.deepEqual(nestingOf('a/b/c/d/e/README.md'), { parent: 'a/b/c/d', title: 'e › README' });
  });

  it('reads a name that encodes a title as that title, any other name as it is', () => {
    assert.deepEqual(nestingOf('Ä b/x%2Fy.md'), { parent: 'Ä b', title: 'x/y' });
    assert.deepEqual(nestingOf('Q3%3A goals.md'), { parent: null, title: 'Q3: goals' });
    assert.deepEqual(nestingOf('%2Frooted.md'), { parent: null, title: '/rooted' });
    assert.deepEqual(nestingOf('a/b/c/d/e%2Ff/g.md'), { parent: 'a/b/c/d', title: 'e/f › g' });
    // Not the encoding of any title: `%2f` is never written, `%zz` is no escape, a control character stays encoded.
    assert.deepEqual(nestingOf('x%2fy.md'), { parent: null, title: 'x%2fy' });
    assert.deepEqual(nestingOf('50%zz.md'), { parent: null, title: '50%zz' });
    assert.deepEqual(nestingOf('%00.md'), { parent: null, title: '%00' });
  });

  it('reads other escapes on root names that already start with a dash', () => {
    assert.deepEqual(nestingOf('-draft%3A.md', true), { parent: null, title: '-draft:' });
    assert.deepEqual(nestingOf('-notes%3A/README.md', true), { parent: null, title: '-notes:' });
  });

  it('refuses a path that is not Markdown', () => {
    assert.throws(() => nestingOf('a/b.txt'));
  });
});

describe('parent folders', () => {
  it('are one to four folders deep', () => {
    assert.equal(isParentFolder(''), false);
    assert.equal(isParentFolder('a'), true);
    assert.equal(isParentFolder('a/b/c/d'), true);
    assert.equal(isParentFolder('a/b/c/d/e'), false);
  });

  it('sit under their own parent folder', () => {
    assert.deepEqual(folderNesting('a'), { parent: null, title: 'a' });
    assert.deepEqual(folderNesting('a/b/c'), { parent: 'a/b', title: 'c' });
    assert.throws(() => folderNesting('a/b/c/d/e'));
    assert.throws(() => folderNesting(''));
  });

  it('count levels from the top of the zone', () => {
    assert.equal(levelUnder(null), 1);
    assert.equal(levelUnder('a'), 2);
    assert.equal(levelUnder('a/b/c/d'), 5);
  });
});

describe('nestZone', () => {
  it('creates parents top-down for every folder with a file below, up to the fourth', () => {
    const zone = nestZone(['a/b/c/d/e/f/g.md', 'x/y.md', 'top.md']);
    assert.deepEqual(zone.folders.map((folder) => folder.folder), ['a', 'x', 'a/b', 'a/b/c', 'a/b/c/d']);
    assert.deepEqual(zone.folders[2], { folder: 'a/b', parent: 'a', title: 'b' });
    assert.deepEqual([...zone.documents], [
      ['a/b/c/d/e/f/g.md', { parent: 'a/b/c/d', title: 'e › f › g' }],
      ['x/y.md', { parent: 'x', title: 'y' }],
      ['top.md', { parent: null, title: 'top' }],
    ]);
    assert.deepEqual(zone.displaced, []);
  });

  it('gives a folder its README as text, and a generated heading without one', () => {
    const zone = nestZone(['guides/README.md', 'guides/install.md', 'notes/today.md']);
    assert.deepEqual(zone.folders, [
      { folder: 'guides', parent: null, title: 'guides', text: 'guides/README.md' },
      { folder: 'notes', parent: null, title: 'notes' },
    ]);
    assert.deepEqual([...zone.documents.keys()], ['guides/install.md', 'notes/today.md']);
  });

  it('makes a README-only folder a parent with its text', () => {
    const zone = nestZone(['guides/README.md']);
    assert.deepEqual(zone.folders, [{ folder: 'guides', parent: null, title: 'guides', text: 'guides/README.md' }]);
    assert.equal(zone.documents.size, 0);
  });

  it('reads a sibling x.md as the text of folder x when x has no README', () => {
    const zone = nestZone(['x.md', 'x/y.md', 'a/b.md', 'a/b/c.md']);
    assert.deepEqual(zone.folders, [
      { folder: 'a', parent: null, title: 'a' },
      { folder: 'x', parent: null, title: 'x', text: 'x.md' },
      { folder: 'a/b', parent: 'a', title: 'b', text: 'a/b.md' },
    ]);
    assert.deepEqual([...zone.documents.keys()], ['x/y.md', 'a/b/c.md']);
  });

  it('shadows a sibling x.md when x/README.md exists', () => {
    const zone = nestZone(['x.md', 'x/README.md', 'x/y.md']);
    assert.deepEqual(zone.folders, [{ folder: 'x', parent: null, title: 'x', text: 'x/README.md' }]);
    assert.deepEqual(zone.displaced, [{ path: 'x.md', by: 'x/README.md' }]);
    assert.deepEqual([...zone.documents.keys()], ['x/y.md']);
  });

  it('keeps a file beside a folder past the cutoff a document of its own', () => {
    const zone = nestZone(['a/b/c/d/e.md', 'a/b/c/d/e/f.md', 'a/b/c/d/e/README.md']);
    assert.deepEqual(zone.folders.map((folder) => folder.folder), ['a', 'a/b', 'a/b/c', 'a/b/c/d']);
    assert.deepEqual([...zone.documents], [
      ['a/b/c/d/e.md', { parent: 'a/b/c/d', title: 'e' }],
      ['a/b/c/d/e/f.md', { parent: 'a/b/c/d', title: 'e › f' }],
      ['a/b/c/d/e/README.md', { parent: 'a/b/c/d', title: 'e › README' }],
    ]);
  });

  it('gives a README to one folder only', () => {
    const zone = nestZone(['x/README.md', 'x/README/y.md']);
    assert.deepEqual(zone.folders, [
      { folder: 'x', parent: null, title: 'x', text: 'x/README.md' },
      { folder: 'x/README', parent: 'x', title: 'README' },
    ]);
    assert.deepEqual([...zone.documents.keys()], ['x/README/y.md']);
  });

  it('displaces a file whose title equals a folder under the same parent apart from case or normalization', () => {
    const zone = nestZone(['Guide/start.md', 'guide.md', 'a/Café/x.md', 'a/café.md', 'a/other.md']);
    assert.deepEqual(zone.folders.map((folder) => [folder.folder, folder.text]), [['Guide', undefined], ['a', undefined], ['a/Café', undefined]]);
    assert.deepEqual(zone.displaced, [{ path: 'guide.md', by: 'Guide' }, { path: 'a/café.md', by: 'a/Café' }]);
    assert.deepEqual([...zone.documents.keys()], ['Guide/start.md', 'a/Café/x.md', 'a/other.md']);
  });

  it('gives one page to two folders that read alike, displacing the other folder\'s files, text and subfolders', () => {
    const byPath = (zone: ReturnType<typeof nestZone>) => zone.displaced.map((file) => `${file.path} < ${file.by}`).sort();
    // A sibling text of the hidden folder goes with it.
    const sibling = nestZone(['Guides/a.md', 'guides/b.md', 'guides.md', 'guides/deep/c.md', '%2Egithub/x.md', '%2EGitHub/y.md']);
    assert.deepEqual(sibling.folders.map((folder) => [folder.folder, folder.title]), [['%2EGitHub', '.GitHub'], ['Guides', 'Guides']]);
    assert.deepEqual(byPath(sibling), ['%2Egithub/x.md < %2EGitHub', 'guides.md < Guides', 'guides/b.md < Guides', 'guides/deep/c.md < Guides']);
    assert.deepEqual([...sibling.documents.keys()].sort(), ['%2EGitHub/y.md', 'Guides/a.md']);
    // So does its README.
    const readme = nestZone(['Guides/a.md', 'guides/README.md', 'guides/b.md']);
    assert.deepEqual(byPath(readme), ['guides/README.md < Guides', 'guides/b.md < Guides']);
  });

  it('leaves out names that are not documents', () => {
    const zone = nestZone(['a/.md', 'a/b.md']);
    assert.deepEqual([...zone.documents.keys()], ['a/b.md']);
    assert.throws(() => nestingOf('a/.md'));
  });

  it('keeps the zone README a top-level document and ignores other files', () => {
    const zone = nestZone(['README.md', 'image.png', 'README.md']);
    assert.deepEqual(zone.folders, []);
    assert.deepEqual([...zone.documents], [['README.md', { parent: null, title: 'README' }]]);
  });
});

describe('folder texts', () => {
  it('names the README of a parent folder', () => {
    assert.equal(folderTextPath('a/b'), 'a/b/README.md');
    assert.throws(() => folderTextPath(''));
    assert.throws(() => folderTextPath('a/b/c/d/e'));
  });

  it('moves a plain file that gains pages to its folder README', () => {
    assert.equal(asFolderText('x.md'), 'x/README.md');
    assert.equal(asFolderText('a/b/c/x.md'), 'a/b/c/x/README.md');
    assert.deepEqual(nestingOf(asFolderText('a/b/c/x.md')), { parent: 'a/b/c', title: 'x' });
    assert.equal(asFolderText('assets.md'), '%61ssets/README.md');
    assert.equal(asFolderText('..md'), '%2E/README.md');
    assert.equal(asFolderText('a/.git.md'), 'a/%2Egit/README.md');
    assert.equal(asFolderText('.GitHub.md'), '%2EGitHub/README.md');
    assert.equal(asFolderText('a%20b.md'), 'a%20b/README.md');
    // The zone's own README is a top-level document titled `README`.
    assert.equal(asFolderText('README.md'), 'README/README.md');
  });

  it('refuses a file that cannot become a parent', () => {
    assert.throws(() => asFolderText('a/README.md'));
    assert.throws(() => asFolderText('a/b/c/d/x.md'));
    assert.throws(() => asFolderText('a/b/c/d/e/README.md'));
    assert.throws(() => asFolderText('a/x.txt'));
    assert.throws(() => asFolderText('.md'));
  });

  it('names a parent folder from a title in one encoded name', () => {
    assert.equal(childFolder(null, 'Guides'), 'Guides');
    assert.equal(childFolder('a/b', 'Setup'), 'a/b/Setup');
    assert.equal(childFolder('a', 'x/y'), 'a/x%2Fy');
    assert.equal(childFolder('a', '../..'), 'a/..%2F%2E%2E');
    assert.equal(childFolder('a', 'q: why?'), 'a/q%3A why%3F');
    assert.equal(childFolder('a', 'assets'), 'a/%61ssets');
    assert.equal(childFolder(null, ''), 'Untitled');
    assert.equal(childFolder(null, '-x', true), '%2Dx');
    assert.equal(childFolder(null, '-x'), '-x');
    assert.throws(() => childFolder('a/b/c/d', 'e'));
  });

  it('keeps a long parent title within file-name limits', () => {
    const name = childFolder(null, `${'a'.repeat(170)}/${'b'.repeat(170)}`);
    assert.ok(Buffer.byteLength(name) <= 180, name);
    assert.ok(!name.includes('/'));
  });
});

describe('generated heading', () => {
  it('is the folder title as a level-1 heading', () => {
    assert.equal(generatedHeading('guides'), '# guides\n');
    assert.equal(isGeneratedHeading('guides', generatedHeading('guides')), true);
  });

  it('ignores white space around it and Markdown escapes Linear adds', () => {
    assert.equal(isGeneratedHeading('guides', '\n# guides  \n\n'), true);
    assert.equal(isGeneratedHeading('my_notes *v2*', '# my\\_notes \\*v2\\*\n'), true);
    assert.equal(isGeneratedHeading('Café', '# Café'), true);
  });

  it('reads any other text, an empty one included, as a text', () => {
    assert.equal(isGeneratedHeading('guides', ''), false);
    assert.equal(isGeneratedHeading('guides', '# guides\n\nMore text.'), false);
    assert.equal(isGeneratedHeading('guides', '# Guides'), false);
    assert.equal(isGeneratedHeading('guides', '## guides'), false);
    assert.equal(isGeneratedHeading('guides', '\\# guides'), false);
  });

  it('escapes Markdown in the name and reads it back', () => {
    assert.equal(generatedHeading('C #'), '# C \\#\n');
    assert.equal(generatedHeading('my *v2*'), '# my \\*v2\\*\n');
    assert.equal(generatedHeading('Fish &copy;'), '# Fish \\&copy;\n');
    assert.equal(isGeneratedHeading('Fish &copy;', '# Fish &copy;\n'), true);
    for (const title of ['C #', 'my *v2*', ' notes', 'a\\*b', '[x](y)', 'Café', 'Fish &copy;']) {
      assert.equal(isGeneratedHeading(title, generatedHeading(title)), true, title);
    }
    assert.equal(isGeneratedHeading('a\\*b', '# a*b'), false);
  });
});
