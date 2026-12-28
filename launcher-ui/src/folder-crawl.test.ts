import assert from 'node:assert/strict';
import test from 'node:test';
import { SEARCH_INDEX_NAME, crawlFolderName, crawlIndexName, crawlIndexPath } from './folder-crawl.ts';

test('the crawl index is named after its folder and sits at the chosen root', () => {
  assert.equal(SEARCH_INDEX_NAME, 'search.html', 'a folder with no usable name keeps the plain fallback');
  assert.equal(crawlIndexName('C:\\docs'), 'docs_search.html');
  assert.equal(crawlIndexPath('C:\\docs'), 'C:\\docs\\docs_search.html');
  assert.equal(crawlIndexPath('C:\\docs\\'), 'C:\\docs\\docs_search.html');
  assert.equal(crawlIndexPath('C:\\'), 'C:\\search.html', 'a drive root has no folder name to borrow');
  assert.equal(crawlIndexPath('/'), '/search.html');
  assert.equal(crawlIndexPath('\\\\server\\share\\team'), '\\\\server\\share\\team\\team_search.html');
  assert.equal(crawlIndexPath('/home/me/docs'), '/home/me/docs/docs_search.html');
});

test('the title is the folder own name', () => {
  assert.equal(crawlFolderName('C:\\docs'), 'docs');
  assert.equal(crawlFolderName('\\\\server\\share\\team\\'), 'team');
  assert.equal(crawlFolderName('/home/me/docs'), 'docs');
  assert.equal(crawlFolderName('/'), '/');
});
