/**
 * The folder crawl's launcher-side names.
 *
 * The crawl writes one file at the top of the folder the person chose, named after that folder:
 * `team` gets `team_search.html`. The engine builds its text; this module only names where it
 * goes and what the folder is called on screen, so the launcher and the engine's title agree.
 */

/** The fallback index name for a folder with no usable name of its own (a filesystem root). */
export const SEARCH_INDEX_NAME = 'search.html';

/** The index file name for `folder`: the folder's own name plus `_search.html`. */
export function crawlIndexName(folder: string): string {
  const raw = crawlFolderName(folder);
  const name = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/[. ]+$/, '');
  return name && name === raw ? `${name}_search.html` : SEARCH_INDEX_NAME;
}

/** Where the crawl writes its index: inside `folder`, keeping the separator the folder uses. */
export function crawlIndexPath(folder: string): string {
  const separator = folder.includes('\\') ? '\\' : '/';
  const trimmed = folder.replace(/[\\/]+$/, '');
  return `${trimmed}${separator}${crawlIndexName(folder)}`;
}

/** The folder's own name, which the crawl shows as the page title. */
export function crawlFolderName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : folder;
}
