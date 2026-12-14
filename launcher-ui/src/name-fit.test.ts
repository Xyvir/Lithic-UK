import test from 'node:test';
import assert from 'node:assert/strict';
import { TRUNCATION_MARK, fitLithName } from './name-fit.ts';

/** Every character is ten pixels wide, so a width is a character count and the maths is checkable. */
const tenPerCharacter = (text: string) => text.length * 10;

test('a name that fits is drawn whole', () => {
  assert.equal(fitLithName('notes.lith', 1000, tenPerCharacter), 'notes.lith');
  // Exactly the width of the name is still a fit: nothing is over the line.
  assert.equal(fitLithName('notes.lith', 100, tenPerCharacter), 'notes.lith');
});

test('a long title keeps its extension and marks the cut with a tilde', () => {
  // Ten characters of room, six of them taken by `~.lith`.
  assert.equal(fitLithName('a-very-long-title.lith', 100, tenPerCharacter), `a-ve${TRUNCATION_MARK}.lith`);
});

test('the longest prefix that fits is the one drawn', () => {
  const fitted = fitLithName('abcdefghijklmnopqrst.lith', 100, tenPerCharacter);
  assert.equal(fitted, `abcd${TRUNCATION_MARK}.lith`);
  assert.ok(tenPerCharacter(fitted) <= 100);
  // One more character of title would be over the line.
  assert.ok(tenPerCharacter(`abcde${TRUNCATION_MARK}.lith`) > 100);
});

test('a space at the cut is dropped rather than floated in front of the marker', () => {
  assert.equal(fitLithName('my notes and more.lith', 140, tenPerCharacter), `my notes${TRUNCATION_MARK}.lith`);
});

test('a name with no extension is cut the same way', () => {
  assert.equal(fitLithName('abcdefghijklmnop', 50, tenPerCharacter), `abcd${TRUNCATION_MARK}`);
});

test('a row too narrow for any title keeps the marker and the extension', () => {
  assert.equal(fitLithName('a-very-long-title.lith', 30, tenPerCharacter), '~.lith');
});

/**
 * A zero width is a row that has not been laid out (a closed dialog, a hidden branch), not a row
 * with no room, so the name comes back whole rather than as a marker with nothing in front of it.
 */
test('a width that was never measured leaves the name alone', () => {
  assert.equal(fitLithName('a-very-long-title.lith', 0, tenPerCharacter), 'a-very-long-title.lith');
});

test('the fitted name is never wider than the row it was measured for', () => {
  const names = ['notes.lith', 'long title with spaces and words.lith', 'a.b.c.lith', 'plain', '.hidden'];
  for (const name of names) {
    for (const width of [10, 25, 47, 80, 130, 400]) {
      const fitted = fitLithName(name, width, tenPerCharacter);
      assert.ok(
        tenPerCharacter(fitted) <= Math.max(width, tenPerCharacter('~.lith')),
        `${name} at ${width} gave ${fitted}`
      );
    }
  }
});
