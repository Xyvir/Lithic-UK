export type LithicTiddler = Record<string, string>;

/**
 * The reminder every `.lith` file carries at the top.
 *
 * It tells a person who found the file alone how to open it as a wiki: go to the site and
 * paste the whole document there, where the launcher reads it back into TiddlyWiki. The
 * serializer writes it, the launcher parser skips it, and the paste path looks for it so an
 * ordinary paste into a field stays an ordinary paste.
 */
export const LITH_REMINDER =
  'To experience this content interactively, navigate to https://lithic.uk and paste this entire text document there.';

/** Whether text starts with the reminder, ignoring a leading BOM or blank lines. */
export function hasLithReminder(text: string): boolean {
  return text.replace(/^\uFEFF/, '').replace(/^[\r\n]+/, '').startsWith(LITH_REMINDER);
}

export function parseLithToJSON(lithText: string): LithicTiddler[] {
  const blocks = lithText.replace(/^\uFEFF/, '').split(/(?:\r?\n)*⁂⁂⁂(?:\r?\n)*/);
  const tiddlers: LithicTiddler[] = [];

  for (const rawBlock of blocks) {
    if (!rawBlock.trim()) continue;

    // A block can open with blank lines and still be a well-formed tiddler: the
    // in-wiki exporter emits one before its first block. Searching from the raw
    // start would take that blank line as the field separator, swallow the whole
    // field section into the body, and produce a tiddler with no title. Which
    // the engine will not boot around, so the mount died on what looked like a
    // mangled file rather than a stray newline.
    let block = rawBlock.replace(/^[\r\n]+/, '');
    // The reminder leads every serialized file. It is advice for a person reading the text,
    // not a tiddler, so it is skipped before any fields are read.
    if (block.trim() === LITH_REMINDER) continue;
    if (block.startsWith(LITH_REMINDER)) {
      block = block.slice(LITH_REMINDER.length).replace(/^[\r\n]+/, '');
      if (!block.trim()) continue;
    }

    let delimiterIdx = block.indexOf('\n\n');
    let delimiterLen = 2;
    const altRN = block.indexOf('\r\n\r\n');
    if (altRN !== -1 && (delimiterIdx === -1 || altRN < delimiterIdx)) {
      delimiterIdx = altRN;
      delimiterLen = 4;
    }

    let fieldsStr = '';
    let text = '';
    if (delimiterIdx !== -1) {
      fieldsStr = block.substring(0, delimiterIdx);
      text = block.substring(delimiterIdx + delimiterLen);
    } else {
      fieldsStr = block;
    }

    const tiddler: LithicTiddler = {};
    if (text) tiddler.text = text;

    for (const line of fieldsStr.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon !== -1) {
        const key = line.substring(0, colon).trim();
        const value = line.substring(colon + 1).trim();
        if (key) tiddler[key] = value;
      }
    }

    if (Object.keys(tiddler).length > 0) tiddlers.push(tiddler);
  }

  return tiddlers;
}

export function serializeJsonToLith(jsonArrayText: string): string {
  try {
    const tiddlers = JSON.parse(jsonArrayText) as LithicTiddler[];
    tiddlers.sort((a, b) => {
      const isBulky = (tiddler: LithicTiddler) =>
        (tiddler.type?.startsWith('image/') || tiddler.type === 'application/pdf' || tiddler.type === 'application/tldr' ||
          (tiddler.text?.length ?? 0) > 50000) ?? false;
      const bulkyDifference = Number(isBulky(a)) - Number(isBulky(b));
      if (bulkyDifference) return bulkyDifference;
      return (a.title || '').localeCompare(b.title || '');
    });

    const blocks = tiddlers.map((tiddler) => {
      let text = '';
      for (const key of Object.keys(tiddler).filter((key) => key !== 'text').sort()) {
        const value = tiddler[key];
        if (value !== undefined && value !== null && value !== '') text += `${key}: ${value}\n`;
      }
      return text + (tiddler.text ? `\n${tiddler.text}` : '\n');
    });
    return [LITH_REMINDER, ...blocks].join('\n⁂⁂⁂\n');
  } catch (error) {
    console.error('Failed to serialize array to .lith format:', error);
    return '';
  }
}
