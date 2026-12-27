/**
 * The folder crawl's launcher-side names.
 *
 * The crawl writes one file, `search.html`, at the top of the folder the person chose. The
 * engine builds its text; this module only names where it goes and what the folder is called
 * on screen, so the launcher and the engine's title agree.
 */

/** The index a crawl writes, at the root of the chosen folder. */
export const SEARCH_INDEX_NAME = 'search.html';

/** Where the crawl writes its index: inside `folder`, keeping the separator the folder uses. */
export function crawlIndexPath(folder: string): string {
  const separator = folder.includes('\\') ? '\\' : '/';
  const trimmed = folder.replace(/[\\/]+$/, '');
  return `${trimmed}${separator}${SEARCH_INDEX_NAME}`;
}

/** The folder's own name, which the crawl shows as the page title. */
export function crawlFolderName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : folder;
}
