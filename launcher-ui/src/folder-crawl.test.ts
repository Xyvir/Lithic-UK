import assert from 'node:assert/strict';
import test from 'node:test';
import { SEARCH_INDEX_NAME, crawlFolderName, crawlIndexPath } from './folder-crawl.ts';

test('the crawl index sits at the root of the chosen folder', () => {
  assert.equal(SEARCH_INDEX_NAME, 'search.html');
  assert.equal(crawlIndexPath('C:\\docs'), 'C:\\docs\\search.html');
  assert.equal(crawlIndexPath('C:\\docs\\'), 'C:\\docs\\search.html');
  assert.equal(crawlIndexPath('C:\\'), 'C:\\search.html');
  assert.equal(crawlIndexPath('\\\\server\\share\\team'), '\\\\server\\share\\team\\search.html');
  assert.equal(crawlIndexPath('/home/me/docs'), '/home/me/docs/search.html');
});

test('the title is the folder own name', () => {
  assert.equal(crawlFolderName('C:\\docs'), 'docs');
  assert.equal(crawlFolderName('\\\\server\\share\\team\\'), 'team');
  assert.equal(crawlFolderName('/home/me/docs'), 'docs');
  assert.equal(crawlFolderName('/'), '/');
});
