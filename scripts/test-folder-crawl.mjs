import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-import-handler');
const crawlPath = path.join(pluginDir, 'folder-crawl.js.tid');
const uncPathFile = path.join(repoRoot, 'wiki/local-plugins/lithic-core/$__lithic_modules_unc-path.js.tid');

/** The module body of a `.js.tid`: everything after its plain-text header. */
function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

function loadUncPath() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(uncPathFile), { exports: module.exports, String, RegExp, decodeURIComponent, encodeURIComponent });
  return module.exports;
}

/**
 * Run the crawl startup module over a fake wiki and a fake desktop bridge. The listing, the
 * files' bytes and the text readers are the inputs; the tiddlers, saves and invokes are what
 * the test reads back.
 */
function loadCrawl({ folder = 'team', folderPath = '\\\\files\\share\\team', files = [], readText = () => null, listError = null } = {}) {
  const tiddlers = new Map();
  const saves = [];
  const calls = [];
  const listeners = {};

  class Tiddler {
    constructor(fields) {
      this.fields = Object.assign({}, fields);
    }
  }

  const wiki = {
    addTiddler(tiddler) {
      tiddlers.set(tiddler.fields.title, tiddler);
    },
    deleteTiddler(title) {
      tiddlers.delete(title);
    },
    getTiddler: (title) => tiddlers.get(title),
    getTiddlerText: (title) => tiddlers.get(title)?.fields.text ?? null,
    tiddlerExists: (title) => tiddlers.has(title)
  };

  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_crawl_files') {
      if (listError) throw listError;
      return { files, total: files.length };
    }
    if (command === 'read_file_base64') {
      return Buffer.from('fake bytes').toString('base64');
    }
    throw new Error(`unexpected command ${command}`);
  };

  const context = {
    exports: {},
    require: (title) => {
      assert.equal(title, '$:/lithic/modules/unc-path.js');
      return loadUncPath();
    },
    $tw: {
      Tiddler,
      wiki,
      rootWidget: {
        addEventListener: (type, listener) => {
          listeners[type] = listener;
        }
      },
      saverHandler: {
        saveWiki: (options) => {
          saves.push({
            query: wiki.getTiddlerText('$:/temp/lithic-crawl/query'),
            status: wiki.getTiddlerText('$:/lithic/folder-crawl/status-text'),
            // What $:/core/save/all keeps: every tiddler except $:/temp and $:/state.
            persisted: [...tiddlers.values()]
              .map((entry) => entry.fields.title)
              .filter((title) => !/^\$:\/(?:temp|state)\//.test(title)),
            files: [...tiddlers.values()].filter((tiddler) => String(tiddler.fields.tags || '').includes('File')).map((tiddler) => tiddler.fields.title)
          });
          if (options && typeof options.callback === 'function') options.callback();
          return true;
        }
      },
      lithic: {
        readFileText: async (name, bytes, progress) => readText(name, bytes, progress)
      }
    },
    window: {
      __LITHIC_CRAWL__: JSON.stringify({ folder, path: folderPath }),
      __TAURI__: { core: { invoke } }
    },
    setTimeout,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    console
  };

  vm.runInNewContext(moduleBody(crawlPath), context, { filename: crawlPath });
  context.exports.startup();

  const tiddler = (title) => tiddlers.get(title)?.fields;
  const fileTiddler = (title) => {
    const found = [...tiddlers.values()].find((entry) => entry.fields.title === title);
    assert.ok(found, `a file tiddler named ${title}`);
    return found.fields;
  };

  async function settle(timeout = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const status = wiki.getTiddlerText('$:/lithic/folder-crawl/status-text');
      const last = saves.at(-1);
      if (!tiddlers.has('$:/temp/lithic-crawl/running') && saves.length >= 2 && last && last.status === status) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('the crawl did not finish');
  }

  return { tiddlers, saves, calls, listeners, wiki, tiddler, fileTiddler, settle };
}

const file = (relative, overrides = {}) => {
  const name = relative.split('/').pop();
  return {
    path: `\\\\files\\share\\team\\${relative.split('/').join('\\')}`,
    relative,
    name,
    size: 120,
    modified: 1700000000000,
    ...overrides
  };
};

test('a crawl creates the index first, then lists each file with its text and a UNC link', async () => {
  const crawl = loadCrawl({
    files: [
      file('notes.txt'),
      file('papers/report.pdf', { size: 2048 }),
      file('papers/scan.png', { size: 5000, modified: 0 }),
      file('big.bin', { size: 30 * 1024 * 1024, modified: 0 }),
      file('broken.pdf', { size: 10, modified: 0 })
    ],
    readText: (name) => {
      if (name === 'notes.txt') return 'hello network words';
      if (name === 'report.pdf') return 'pdf words here';
      if (name === 'broken.pdf') throw new Error('damaged');
      return null;
    }
  });
  await crawl.settle();

  // The page is there before the crawl starts, and so is the file on disk: the first save
  // carries no file entries at all.
  assert.equal(crawl.tiddler('$:/SiteTitle').text, 'team');
  assert.equal(crawl.tiddler('$:/DefaultTiddlers').text, '[[Search]]');
  assert.equal(crawl.saves[0].files.length, 0, 'the index file is saved before any source file is read');
  assert.ok(crawl.saves.length >= 2, 'the finished index is saved at the end');
  assert.equal(crawl.saves.at(-1).files.length, 5);

  const search = crawl.tiddler('Search').text;
  assert.match(search, /\$:\/lithic\/folder-crawl\/status/);
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status').text, /\{\{\$:\/lithic\/folder-crawl\/status-text\}\}/);
  assert.ok(!/\$:\/temp\/lithic-crawl\/status/.test(search), 'the status tiddlers are not under $:/temp');
  assert.match(search, /tag\[File\]search\{\$:\/temp\/lithic-crawl\/query\}sort\[title\]limit\[200\]/);
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status').text, /tm-lithic-crawl-cancel/);
  const styles = crawl.tiddler('$:/lithic/folder-crawl/styles');
  assert.equal(styles.type, 'text/css');
  assert.deepEqual([...styles.tags], ['$:/tags/Stylesheet']);
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(styles.text), 'the stylesheet carries no colour literal');

  const notes = crawl.fileTiddler('notes.txt');
  assert.equal(notes.text, 'hello network words');
  assert.deepEqual([...notes.tags], ['File', 'ext/txt']);
  assert.match(notes['link-html'], /^<a class="lithic-crawl-hit-title" href="file:\/\/files\/share\/team\/notes\.txt">notes\.txt<\/a>$/);
  assert.match(notes['file-summary'], /^120 B\b.*\.txt$/);

  const report = crawl.fileTiddler('papers/report.pdf');
  assert.equal(report.text, 'pdf words here');
  assert.match(report['link-html'], /href="file:\/\/files\/share\/team\/papers\/report\.pdf"/);
  assert.equal(report['file-path'], '\\\\files\\share\\team\\papers\\report.pdf');

  const scan = crawl.fileTiddler('papers/scan.png');
  assert.equal(scan.text, '');
  assert.match(scan['file-summary'], /no text in this file type/);

  const big = crawl.fileTiddler('big.bin');
  assert.equal(big.text, '');
  assert.match(big['file-summary'], /too large to read/);
  assert.ok(
    !crawl.calls.some((call) => call.command === 'read_file_base64' && call.args.path.endsWith('big.bin')),
    'an oversized file is counted before reading'
  );

  const broken = crawl.fileTiddler('broken.pdf');
  assert.equal(broken.text, '');
  assert.match(broken['file-summary'], /could not be read/);

  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined, 'the running mark is gone when done');
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Indexed 5 files. 1 file could not be read. 1 file has no text. 1 file was cut.'
  );
  assert.equal(crawl.saves.at(-1).status, crawl.tiddler('$:/lithic/folder-crawl/status-text').text);
  assert.ok(crawl.saves.at(-1).persisted.includes('$:/lithic/folder-crawl/status'), 'the saved index keeps the status page');
  assert.ok(crawl.saves.at(-1).persisted.includes('$:/lithic/folder-crawl/status-text'), 'the saved index keeps the summary line');
  assert.ok(!crawl.saves.at(-1).persisted.includes('$:/temp/lithic-crawl/running'), 'the running mark is not saved');
  assert.ok(crawl.listeners['tm-lithic-crawl-cancel'], 'the cancel message has a listener');
});

test('a local folder crawl writes relative links so the app can resolve them beside the index', async () => {
  const files = ['a.txt', 'sub/my report.pdf', 'docs/other.lith', 'guide.html'].map((relative) => ({
    path: `C:\\docs\\team\\${relative.split('/').join('\\')}`,
    relative,
    name: relative.split('/').pop(),
    size: 10,
    modified: 0
  }));
  const crawl = loadCrawl({
    folderPath: 'C:\\docs\\team',
    files,
    readText: (name) => (name.endsWith('.txt') ? 'local words' : null)
  });
  await crawl.settle();

  const plain = crawl.fileTiddler('a.txt');
  assert.match(plain['link-html'], /class="lithic-crawl-hit-title lithic-crawl-file" href="a\.txt"/);
  const spaced = crawl.fileTiddler('sub/my report.pdf');
  assert.match(spaced['link-html'], /class="lithic-crawl-hit-title lithic-crawl-file" href="sub\/my%20report\.pdf"/);
  const lith = crawl.fileTiddler('docs/other.lith');
  assert.match(lith['link-html'], /class="lithic-crawl-hit-title lithic-lith-link" href="docs\/other\.lith"/);
  const html = crawl.fileTiddler('guide.html');
  assert.match(html['link-html'], /class="lithic-crawl-hit-title lithic-lith-link" href="guide\.html"/);
  assert.ok(!crawl.calls.some((call) => call.command === 'open_path'), 'the engine never opens files itself');
});

test('a crawl cuts one huge text to the per-file cap and says so', async () => {
  const bigText = 'word '.repeat(30000);
  const crawl = loadCrawl({
    files: [file('huge.txt'), file('small.txt')],
    readText: (name) => (name === 'huge.txt' ? bigText : 'small words')
  });
  await crawl.settle();

  const huge = crawl.fileTiddler('huge.txt');
  assert.equal(huge.text.length, 120000);
  assert.match(huge['file-summary'], /text was cut to fit/);
  assert.equal(crawl.fileTiddler('small.txt').text, 'small words');
  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, 'Indexed 2 files. 1 file was cut.');
});

test('a folder over the file limit shows the refusal and indexes nothing', async () => {
  const message = 'This folder holds 2001 files. The limit is 2000 files.';
  const crawl = loadCrawl({ listError: message });
  await crawl.settle();

  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, message);
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.equal(crawl.saves.at(-1).status, message);
  assert.equal(crawl.saves.at(-1).files.length, 0);
  assert.ok(!crawl.calls.some((call) => call.command === 'read_file_base64'), 'nothing is read after the refusal');
});

test('Cancel stops the crawl and keeps the files already listed', async () => {
  let reads = 0;
  let crawl;
  // The cancel message arrives while the second file is being read: the first two are listed,
  // and the loop sees the flag before it starts the third.
  const readText = (name) => {
    reads += 1;
    if (reads === 2) crawl.listeners['tm-lithic-crawl-cancel']();
    return `words of ${name}`;
  };
  crawl = loadCrawl({ files: [file('one.txt'), file('two.txt'), file('three.txt'), file('four.txt')], readText });
  await crawl.settle();

  assert.equal(reads, 2, 'the loop checked the cancel flag before the third file');
  assert.equal(crawl.fileTiddler('one.txt').text, 'words of one.txt');
  assert.equal(crawl.fileTiddler('two.txt').text, 'words of two.txt');
  assert.equal(crawl.tiddlers.has('three.txt'), false);
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Stopped. 2 of 4 files are listed.'
  );
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.equal(crawl.saves.at(-1).status, 'Stopped. 2 of 4 files are listed.');
});
