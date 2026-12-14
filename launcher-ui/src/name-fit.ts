/**
 * How much of a Lith's name a row can draw, and how it says what it left out.
 *
 * A file name has no spaces to break at and a row has one line, so a title longer than the
 * row is a title that either runs under the buttons beside it or is cut somewhere arbitrary.
 * Both are wrong, and the second is the one a stylesheet can do alone (`text-overflow`), which
 * is why the cut is measured here instead: the extension stays whole, and a `~` says the title
 * was shortened. `Jdjhdhdh~.lith` is still a file name at a glance; `Jdjhdhdh…` is not.
 *
 * The width is passed in rather than looked up, so the same rule answers for a phone and a
 * desktop without either being special-cased here: the caller measures the row it has.
 */

import { lithTitle } from './name-match.ts';

/** What a shortened title ends with, immediately before the extension. */
export const TRUNCATION_MARK = '~';

/** A width in pixels for a string, as the row's own font draws it. */
export type MeasureText = (text: string) => number;

/**
 * The widest prefix of `name`'s title that fits `maxWidth` with `~` and the whole extension.
 *
 * A name that already fits is returned untouched, extension and all. Otherwise the extension is
 * never cut (it is what says this is a Lith), and the title is searched for the longest prefix
 * that still fits: the search is a binary one because the answer is monotonic, and because a
 * row is redrawn on every keystroke of a search. A trailing space on the kept prefix is dropped
 * so the marker does not float away from the word (`my notes ~.lith`).
 *
 * A width too small even for the marker falls back to `~.lith`: the row clips it, and the one
 * thing worth keeping on a row narrower than its own file name is the extension.
 */
export function fitLithName(name: string, maxWidth: number, measure: MeasureText): string {
  if (!(maxWidth > 0) || measure(name) <= maxWidth) return name;

  const title = lithTitle(name);
  const suffix = name.slice(title.length);
  let low = 0;
  let high = title.length;
  let best = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (measure(`${title.slice(0, mid)}${TRUNCATION_MARK}${suffix}`) <= maxWidth) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (best < 0) return `${TRUNCATION_MARK}${suffix}`;
  return `${title.slice(0, best).replace(/\s+$/, '')}${TRUNCATION_MARK}${suffix}`;
}
