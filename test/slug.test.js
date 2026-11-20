// Heading slugs must match the ids VS Code's Markdown preview gives headings.
const test = require('node:test');
const assert = require('node:assert');
const { inlineText, slugify, slugsByLine } = require('../slug.js');

const slug = (md) => slugify(inlineText(md));

test('lowercases, drops punctuation, spaces become dashes', () => {
  assert.strictEqual(slug('Hello, World!'), 'hello-world');
  assert.strictEqual(slug('A & B'), 'a--b');
  assert.strictEqual(slug('v1.2: Notes (draft)'), 'v12-notes-draft');
  assert.strictEqual(slug('  Trim me  '), 'trim-me');
});

test('keeps letters in any script, drops emoji', () => {
  assert.strictEqual(slug('Æbler og pærer'), 'æbler-og-pærer');
  assert.strictEqual(slug('Ideas 💡'), 'ideas-');
});

test('inline markdown: link and code text stay, URLs, HTML and markers go', () => {
  assert.strictEqual(slug('See [the docs](https://x.y/z) now'), 'see-the-docs-now');
  assert.strictEqual(slug('Use `npm test`'), 'use-npm-test');
  assert.strictEqual(slug('**Bold** and snake_case'), 'bold-and-snake_case');
  assert.strictEqual(slug('<span>Tagged</span> x'), 'tagged-x');
  assert.strictEqual(slug('Tom &amp; Jerry'), 'tom--jerry');
  assert.strictEqual(slug('\\_literal\\_'), '_literal_');
});

test('Foam tags and wikilinks stay in the slug, as in the preview', () => {
  assert.strictEqual(slug('Art #wishlist'), 'art-wishlist');
  assert.strictEqual(slug('[[Other Note]]'), 'other-note');
});

test('duplicates are numbered like the preview', () => {
  const m = slugsByLine([{ line: 0, text: 'Notes' }, { line: 3, text: 'Notes' }, { line: 5, text: 'notes' }, { line: 9, text: 'Other' }]);
  assert.deepStrictEqual([...m], [[0, 'notes'], [3, 'notes-1'], [5, 'notes-2'], [9, 'other']]);
});

test('code spans are kept as written, escapes inside them stay', () => {
  assert.strictEqual(slug('The `__init__` method'), 'the-__init__-method');
  assert.strictEqual(slug('Use `&amp;`'), 'use-amp');
  assert.strictEqual(slug('See `[a](b)`'), 'see-ab');
  assert.strictEqual(slug('\\`not code\\`'), 'not-code');
});

test('entities: invalid numbers never throw, unknown names give no slug', () => {
  assert.strictEqual(slug('Bad &#99999999; entity'), 'bad-99999999-entity'); // 8 digits: not an entity
  assert.strictEqual(slug('&#0; x'), '-x'); // U+FFFD, removed like punctuation
  assert.strictEqual(slug('&copy; 2024'), '-2024');
  assert.strictEqual(slug('Bl&aring;b&aelig;r'), 'blåbær');
  const m = slugsByLine([{ line: 0, text: '&spades; Cards' }, { line: 1, text: 'Cards' }]);
  assert.deepStrictEqual([...m], [[0, undefined], [1, 'cards']]);
});

test('a heading also nested in a quote or list gets no slug: its number is unknown', () => {
  const text = '> ## Notes\n\n## Notes\n\n- ### Todo\n\n## Todo\n\n## Other';
  const m = slugsByLine([{ line: 2, text: 'Notes' }, { line: 6, text: 'Todo' }, { line: 8, text: 'Other' }], text);
  assert.deepStrictEqual([...m], [[2, undefined], [6, undefined], [8, 'other']]);
});

test('no slug where markdown-it decides: underscores at word edges, multi-line setext', () => {
  const m = slugsByLine([
    { line: 0, text: '__init__ method' },
    { line: 1, text: '_private helpers' },
    { line: 2, text: 'snake_case names' },
    { line: 3, text: 'Use `__x__`' },
    { line: 4, text: 'Line one Line two', lines: 2 },
  ]);
  assert.deepStrictEqual([...m], [[0, undefined], [1, undefined], [2, 'snake_case-names'], [3, 'use-__x__'], [4, undefined]]);
});
