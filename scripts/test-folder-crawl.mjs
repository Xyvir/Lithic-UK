import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { MiniDOMParser } from './xml-dom-stub.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-import-handler');
const crawlDir = path.join(repoRoot, 'wiki/local-plugins/lithic-folder-crawl');
const crawlPath = path.join(crawlDir, 'folder-crawl.js.tid');
const lithifyPath = path.join(crawlDir, 'lithify.js.tid');
const uncPathFile = path.join(repoRoot, 'wiki/local-plugins/lithic-core/$__lithic_modules_unc-path.js.tid');
const schemaLibPath = path.join(repoRoot, 'wiki/local-plugins/lithic-tweaks/$__lithic_modules_structuretable_schema.js.tid');
const dropHandlerPath = path.join(pluginDir, 'pdf-drop-handler.js.tid');
const emlPath = path.join(pluginDir, 'eml.js.tid');
const epubPath = path.join(pluginDir, 'epub.js.tid');
const dwgPath = path.join(pluginDir, 'dwg.js.tid');
const sqlitePath = path.join(pluginDir, 'sqlite.js.tid');
const fixtureDir = path.join(repoRoot, 'scripts/fixtures/crawl');
const dwgFixtureDir = path.join(repoRoot, 'scripts/fixtures/libredwg');
const plant3dFixtureDir = path.join(repoRoot, 'scripts/fixtures/plant3d');
const fixtureManifestPath = path.join(repoRoot, 'scripts/fixtures/crawl-manifest.json');

const SCHEMA_TITLE = '$:/lithic/schemas/directory';
const ROW_BODY_STUB = `<$transclude tiddler="${SCHEMA_TITLE}" field="row-body"/>`;
const withRowBody = (text) => (text ? `${ROW_BODY_STUB}\n\n${text}` : ROW_BODY_STUB);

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

function loadLithify() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(lithifyPath), {
    exports: module.exports,
    Object,
    Array,
    String,
    RegExp,
    decodeURIComponent,
    console
  });
  return module.exports;
}

function loadDwg() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(dwgPath), {
    exports: module.exports,
    Uint8Array,
    Object,
    Array,
    String,
    RegExp,
    Math,
    Map,
    console
  });
  return module.exports;
}

function loadSqlite() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(sqlitePath), {
    exports: module.exports,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Object,
    Array,
    String,
    RegExp,
    Math,
    console
  });
  return module.exports;
}

function loadSchemaLib() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(schemaLibPath), {
    exports: module.exports,
    require: () => ({}),
    $tw: { Tiddler: class {} },
    console,
    Date,
    JSON,
    Math,
    String,
    RegExp
  });
  return module.exports;
}

/** The pinned crawl fixtures, as recorded with their source, licence and hash. */
function fixtureManifest() {
  return JSON.parse(readFileSync(fixtureManifestPath, 'utf8')).fixtures;
}

function dwgFixtures() {
  return JSON.parse(readFileSync(fixtureManifestPath, 'utf8')).dwgFixtures || [];
}

function plant3dFixtures() {
  return JSON.parse(readFileSync(fixtureManifestPath, 'utf8')).plant3dFixtures || [];
}

/**
 * The import handler's real text readers, for a crawl test that runs over real files instead of a
 * stub returning canned words. pdf.js is replaced with one fixed page, because the Node test has
 * no browser to render PDF pixels; every other reader unpacks the real fixture bytes.
 */
function loadRealTextReader() {
  const emlModule = { exports: {} };
  vm.runInNewContext(moduleBody(emlPath), { exports: emlModule.exports });
  const fileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((data) => {
        this.result = `data:${blob.type};base64,${Buffer.from(data).toString('base64')}`;
        if (this.onload) this.onload({ target: this });
      });
    }
  };
  const epubModule = { exports: {} };
  vm.runInNewContext(moduleBody(epubPath), {
    exports: epubModule.exports,
    TextDecoder,
    DecompressionStream,
    Blob,
    Response,
    DOMParser: MiniDOMParser,
    FileReader: fileReader,
    console
  });
  const dwgModule = loadDwg();
  const sqliteModule = loadSqlite();
  const context = {
    exports: {},
    require: (title) => {
      if (title === '$:/lithic/modules/unc-path.js') return loadUncPath();
      if (title === '$:/plugins/lithic/lithic-import-handler/eml.js') return emlModule.exports;
      if (title === '$:/plugins/lithic/lithic-import-handler/epub.js') return epubModule.exports;
      if (title === '$:/plugins/lithic/lithic-import-handler/dwg.js') return dwgModule;
      if (title === '$:/plugins/lithic/lithic-import-handler/sqlite.js') return sqliteModule;
      if (title === '$:/plugins/lithic/lithic-import-handler/packed.js') {
        return {
          loadPdfJs: async () => ({
            GlobalWorkerOptions: {},
            getDocument: () => ({
              promise: Promise.resolve({
                numPages: 1,
                getPage: async () => ({
                  rotate: 0,
                  getTextContent: async () => ({
                    items: [{ str: 'PDF attachment words', transform: [1, 0, 0, 1, 0, 0] }]
                  })
                })
              })
            })
          }),
          loadPdfWorker: async () => ({}),
          loadOcrad: async () => () => ''
        };
      }
      throw new Error(`unexpected require ${title}`);
    },
    $tw: {
      Tiddler: class {},
      wiki: { getTiddlerText: () => null },
      utils: { stringifyList: (items) => items.join(' ') }
    },
    window: {},
    TextDecoder,
    DecompressionStream,
    Blob,
    Response,
    DOMParser: MiniDOMParser,
    FileReader: fileReader,
    console,
    atob,
    btoa,
    Uint8Array,
    Promise,
    setTimeout,
    Date,
    Math
  };
  vm.runInNewContext(moduleBody(dropHandlerPath), context, { filename: dropHandlerPath });
  assert.equal(typeof context.$tw.lithic.readFileText, 'function', 'the importer published its text reader');
  return context.$tw.lithic.readFileText;
}

/**
 * Run the crawl startup module over a fake wiki and a fake desktop bridge. The listing, the
 * files' bytes and the text readers are the inputs; the tiddlers, saves and invokes are what
 * the test reads back.
 */
const BS = String.fromCharCode(92);

function loadCrawl({
  folder = 'team',
  folderPath = BS + BS + ['files', 'share', 'team'].join(BS),
  files = [],
  folders = [],
  searchIndexes = [],
  readText = () => null,
  bytesFor = null,
  listError = null,
  existing = [],
  mode = 'fresh',
  lithPath = null,
  lithFileExists = false,
  withBridge = true
} = {}) {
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
    tiddlerExists: (title) => tiddlers.has(title),
    filterTiddlers: (filter) => {
      if (filter === '[all[tiddlers]has[structure-schema]]') {
        return [...tiddlers.values()].filter((entry) => entry.fields['structure-schema']).map((entry) => entry.fields.title);
      }
      if (filter === '[all[tiddlers]tag[Deadend]]') {
        return [...tiddlers.values()]
          .filter((entry) => (entry.fields.tags || []).includes('Deadend'))
          .map((entry) => entry.fields.title);
      }
      return [];
    }
  };

  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'list_crawl_files') {
      if (listError) throw listError;
      return { files, folders, searchIndexes, total: files.length, lithPath: companionLithPath(folder, folderPath), lithExists: lithFileExists };
    }
    if (command === 'read_file_base64') {
      const bytes = typeof bytesFor === 'function' ? bytesFor(args.path) : 'fake bytes';
      return Buffer.from(bytes).toString('base64');
    }
    if (command === 'write_crawl_lith') {
      if (lithFileExists) return null;
      return companionLithPath(folder, args.path);
    }
    throw new Error(`unexpected command ${command}`);
  };

  const context = {
    exports: {},
    require: (title) => {
      if (title === '$:/lithic/modules/unc-path.js') return loadUncPath();
      if (title === '$:/plugins/xyvir/lithic-folder-crawl/lithify.js') return loadLithify();
      throw new Error(`unexpected require ${title}`);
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
            template: options && options.template,
            variables: options && options.variables,
            method: options && options.method,
            status: wiki.getTiddlerText('$:/lithic/folder-crawl/status-text'),
            // What $:/core/save/all keeps: every tiddler except $:/temp and $:/state.
            persisted: [...tiddlers.values()]
              .map((entry) => entry.fields.title)
              .filter((title) => !/^\$:\/(?:temp|state)\//.test(title)),
            files: [...tiddlers.values()].filter((tiddler) => (tiddler.fields.tags || []).includes('File')).map((tiddler) => tiddler.fields.title)
          });
          if (options && typeof options.callback === 'function') options.callback();
          return true;
        }
      },
      lithic: {
        readFileText: async (name, bytes, progress, depth, status) => readText(name, bytes, progress, status)
      }
    },
    window: Object.assign(
      mode === 'fresh' ? { __LITHIC_CRAWL__: JSON.stringify({ folder, path: folderPath }) } : {},
      withBridge ? { __TAURI__: { core: { invoke } } } : {},
      lithPath ? { __LITHIC_LITH_PATH__: lithPath } : {}
    ),
    setTimeout,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    console
  };

  for (const fields of existing) {
    tiddlers.set(fields.title, new Tiddler(fields));
  }
  vm.runInNewContext(moduleBody(crawlPath), context, { filename: crawlPath });
  context.exports.startup();

  const tiddler = (title) => tiddlers.get(title)?.fields;
  const fileTiddler = (title) => {
    const found = [...tiddlers.values()].find((entry) => entry.fields.title === title);
    assert.ok(found, `a file tiddler named ${title}`);
    return found.fields;
  };

  async function settle(minSaves = 2, timeout = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const status = wiki.getTiddlerText('$:/lithic/folder-crawl/status-text');
      const last = saves.at(-1);
      if (
        !tiddlers.has('$:/temp/lithic-crawl/running') &&
        status !== null &&
        saves.length >= minSaves &&
        (!last || last.status === status)
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('the crawl did not finish');
  }

  return { tiddlers, saves, calls, listeners, wiki, tiddler, fileTiddler, settle };
}

function companionLithPath(folder, folderPath) {
  const clean = String(folderPath || '').replace(/[\\/]+$/, '');
  const sep = String(folderPath || '').includes(BS) ? BS : '/';
  const safe = folder && folder !== '/' && !/[<>:"/\\|?*\u0000-\u001f]/.test(folder) && !/[. ]$/.test(folder);
  return clean + sep + (safe ? `${folder}.lith` : 'search.lith');
}

/** Parse the text `.lith` writer format back into field maps, keeping each body as `text`. */
function parseLith(text) {
  const blocks = String(text).split(/\n⁂⁂⁂\n/);
  assert.equal(blocks.shift(), 'To experience this content interactively, navigate to https://lithic.uk and paste this entire text document there.');
  return blocks.map((block) => {
    const lines = block.split('\n');
    const fields = {};
    let index = 0;
    for (; index < lines.length; index++) {
      if (lines[index] === '') {
        index += 1;
        break;
      }
      const colon = lines[index].indexOf(':');
      assert.notEqual(colon, -1, `field line ${lines[index]}`);
      fields[lines[index].slice(0, colon)] = lines[index].slice(colon + 1).trim();
    }
    const body = lines.slice(index).join('\n');
    if (body.trim()) fields.text = body;
    return fields;
  });
}

const file = (relative, overrides = {}) => {
  const name = relative.split('/').pop();
  return {
    path: BS + BS + ['files', 'share', 'team', ...relative.split('/')].join(BS),
    relative,
    name,
    size: 120,
    modified: 1700000000000,
    ...overrides
  };
};

test('a crawl creates the index first, then lists each file as a valid schema row with its text in the body', async () => {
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
  // carries no file rows at all.
  assert.equal(crawl.tiddler('$:/SiteTitle').text, 'team');
  assert.equal(crawl.tiddler('$:/DefaultTiddlers').text, '[[Search]]');
  assert.equal(crawl.saves[0].files.length, 0, 'the index file is saved before any source file is read');
  assert.ok(crawl.saves.length >= 2, 'the finished index is saved at the end');
  assert.ok(crawl.saves.every((save) => save.template === '$:/lithic/exporters/html-app-readonly-search'), 'every index save uses the minimal read-only search export');
  assert.ok(crawl.saves.every((save) => save.variables && save.variables.exportFilter === '[!is[system]sort[title]]'), 'the read-only export carries every user tiddler');
  assert.equal(crawl.saves.at(-1).files.length, 5);

  const searchTiddler = crawl.tiddler('Search');
  const search = searchTiddler.text;
  assert.deepEqual([...searchTiddler.tags], ['Favorite'], 'Search is a Favorite so it appears on open');
  assert.equal(searchTiddler['stream-type'], 'default', 'the Search page is a stream parent node');
  assert.equal(searchTiddler['stream-list'], '[[Search Graph]] [[Search Table]]', 'the graph is the first child and the table the second child');
  assert.match(search, /\$:\/lithic\/folder-crawl\/status/);
  assert.ok(!/<\$structuretable/.test(search), 'the table lives in the second stream child');
  const graph = crawl.tiddler('Search Graph');
  assert.equal(graph.parent, 'Search');
  assert.equal(graph['stream-type'], 'default');
  assert.match(graph.text, /<\$parentgraph schema="Directory" folders="Status=Folder" collapse="yes"\/>/);
  const table = crawl.tiddler('Search Table');
  assert.equal(table.parent, 'Search');
  assert.equal(table['stream-type'], 'default');
  assert.match(table.text, /<\$structuretable schema="Directory" link-base="\$:\/lithic\/folder-crawl\/source"\/>/);
  assert.match(table.text, /name="currentTiddler" value="Search"/, 'the table keeps the Search table title for existing rows');
  assert.ok(!/search\{\$:\/temp\/lithic-crawl\/query\}/.test(search), 'the old query-driven list is gone');
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status').text, /\{\{\$:\/lithic\/folder-crawl\/status-text\}\}/);
  assert.ok(!/\$:\/temp\/lithic-crawl\/status/.test(search), 'the status tiddlers are not under $:/temp');
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status').text, /tm-lithic-crawl-cancel/);
  const styles = crawl.tiddler('$:/lithic/folder-crawl/styles');
  assert.equal(styles.type, 'text/css');
  assert.deepEqual([...styles.tags], ['$:/tags/Stylesheet']);
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(styles.text), 'the stylesheet carries no colour literal');

  const schema = crawl.tiddler(SCHEMA_TITLE);
  assert.equal(schema.description, 'Directory');
  assert.equal(schema.type, 'application/json');
  assert.deepEqual([...schema.tags], ['$:/tags/StructureSchema']);
  assert.match(schema['row-body'], /<\$parentgraph root=<<currentTiddler>> walk="up" direction="TD"\/>/, 'the schema body declaration puts the subject row at the bottom');
  const attributes = JSON.parse(schema.text).attributes;
  assert.deepEqual(attributes.map((attribute) => attribute.name), ['File', 'Path', 'Parent', 'Extension', 'Size', 'Modified', 'Status', 'Link']);
  const statusAttr = attributes.find((attribute) => attribute.name === 'Status');
  assert.equal(statusAttr.type, 'Choice');
  assert.equal(statusAttr.mask, 'Indexed; No text; Cut; Too large; Failed; Search index; Folder');
  const parentAttr = attributes.find((attribute) => attribute.name === 'Parent');
  assert.deepEqual(
    { type: parentAttr.type, mask: parentAttr.mask, targetSchema: parentAttr.targetSchema, optional: parentAttr.optional },
    { type: 'Relation', mask: 'Path', targetSchema: SCHEMA_TITLE, optional: true }
  );

  const notes = crawl.fileTiddler('notes.txt');
  assert.equal(notes.text, withRowBody('hello network words'));
  assert.deepEqual([...notes.tags], ['File', 'ext/txt']);
  assert.equal(notes['structure-schema'], SCHEMA_TITLE);
  assert.equal(notes['structure-table'], 'Search');
  assert.equal(notes.File, 'notes.txt');
  assert.equal(notes.Path, 'notes.txt');
  assert.equal(notes.Parent, '/');
  assert.equal(notes.Folder, undefined, 'Folder is not stored; Parent carries the folder');
  assert.equal(notes.Extension, 'txt');
  assert.equal(notes.Size, '120');
  assert.match(notes.Modified, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(notes.Status, 'Indexed');
  assert.equal(notes.Link, '[Open](./notes.txt)', 'a network file link is relative to the source folder');
  assert.equal(notes['link-html'], undefined, 'the old rendered link field is gone');

  const report = crawl.fileTiddler('papers/report.pdf');
  assert.equal(report.text, withRowBody('pdf words here'));
  assert.equal(report.File, 'report.pdf');
  assert.equal(report.Path, 'papers/report.pdf');
  assert.equal(report.Parent, 'papers');
  assert.equal(report.Extension, 'pdf');

  const root = crawl.tiddler('(root)');
  assert.equal(root.File, 'team');
  assert.equal(root.Path, '/');
  assert.equal(root.Parent, '');
  assert.equal(root.Extension, '-');
  assert.equal(root.Status, 'Folder');
  assert.equal(root.Link, '-');
  assert.equal(root.text, ROW_BODY_STUB);
  assert.deepEqual([...root.tags], ['Folder']);
  const papers = crawl.tiddler('papers');
  assert.equal(papers.File, 'papers');
  assert.equal(papers.Path, 'papers');
  assert.equal(papers.Parent, '/');
  assert.equal(papers.Status, 'Folder');
  assert.equal(papers.text, ROW_BODY_STUB);
  assert.deepEqual([...papers.tags], ['Folder']);
  assert.equal(report.Size, '2048');
  assert.equal(report.Status, 'Indexed');
  assert.equal(report.Link, '[Open](./papers/report.pdf)');

  const scan = crawl.fileTiddler('papers/scan.png');
  assert.equal(scan.text, ROW_BODY_STUB);
  assert.equal(scan.Status, 'No text');
  assert.equal(scan.Modified, '-');
  assert.equal(scan.Link, '[Open](./papers/scan.png)');

  const big = crawl.fileTiddler('big.bin');
  assert.equal(big.text, ROW_BODY_STUB);
  assert.equal(big.Status, 'Too large');
  assert.equal(big.Size, String(30 * 1024 * 1024));
  assert.ok(
    !crawl.calls.some((call) => call.command === 'read_file_base64' && call.args.path.endsWith('big.bin')),
    'an oversized file is counted before reading'
  );

  const broken = crawl.fileTiddler('broken.pdf');
  assert.equal(broken.text, ROW_BODY_STUB);
  assert.equal(broken.Status, 'Failed');
  assert.equal(broken.Modified, '-');

  // Every row satisfies the schema the table resolves, so the table shows no invalid cells.
  const schemaLib = loadSchemaLib();
  const loaded = schemaLib.loadSchema(crawl.wiki, SCHEMA_TITLE);
  assert.ok(loaded, 'the schema loads with the shared schema library');
  for (const title of ['(root)', 'papers', 'notes.txt', 'papers/report.pdf', 'papers/scan.png', 'big.bin', 'broken.pdf']) {
    const fields = crawl.tiddlers.get(title).fields;
    const invalid = schemaLib.validateRow(loaded, fields, { wiki: crawl.wiki, schemaTitle: SCHEMA_TITLE, rowTitle: title });
    assert.equal(invalid.length, 0, `${title} row is valid: ${JSON.stringify(invalid)}`);
  }

  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined, 'the running mark is gone when done');
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Indexed 5 files. 1 file could not be read. 1 file has no text. 1 file was cut.'
  );
  assert.equal(crawl.saves.at(-1).status, crawl.tiddler('$:/lithic/folder-crawl/status-text').text);
  assert.ok(crawl.saves.at(-1).persisted.includes('$:/lithic/folder-crawl/status'), 'the saved index keeps the status page');
  assert.ok(crawl.saves.at(-1).persisted.includes('$:/lithic/folder-crawl/status-text'), 'the saved index keeps the summary line');
  assert.ok(crawl.saves.at(-1).persisted.includes(SCHEMA_TITLE), 'the saved index keeps the file schema');
  assert.ok(crawl.saves.at(-1).persisted.includes('papers'), 'the saved index keeps folder rows');
  const source = crawl.tiddler('$:/lithic/folder-crawl/source');
  assert.deepEqual({ folder: source.folder, path: source.path }, { folder: 'team', path: BS + BS + ['files', 'share', 'team'].join(BS) });
  assert.ok(crawl.saves.at(-1).persisted.includes('$:/lithic/folder-crawl/source'), 'the saved index keeps its source folder');
  assert.ok(!crawl.saves.at(-1).persisted.includes('$:/temp/lithic-crawl/running'), 'the running mark is not saved');
  assert.ok(crawl.listeners['tm-lithic-crawl-cancel'], 'the cancel message has a listener');
});

test('a nested search index is logged without indexing its branch', async () => {
  const crawled = [];
  const crawl = loadCrawl({
    files: [file('notes.txt'), file('papers/keep.txt')],
    searchIndexes: [
      {
        path: [BS + BS + ['files', 'share', 'team', 'papers', 'archive'].join(BS), 'archive_search.html'].join(BS),
        relative: 'papers/archive/archive_search.html',
        name: 'archive_search.html',
        size: 4096,
        modified: 1704117600000
      }
    ],
    readText: (name) => {
      crawled.push(name);
      return `${name} words`;
    }
  });
  await crawl.settle();

  const index = crawl.fileTiddler('papers/archive/archive_search.html');
  assert.equal(index.Status, 'Search index');
  assert.equal(index.text, ROW_BODY_STUB, 'the index file content is not extracted');
  assert.equal(index.File, 'archive_search.html');
  assert.equal(index.Path, 'papers/archive/archive_search.html');
  assert.equal(index.Parent, 'papers/archive');
  assert.equal(index.Extension, 'html');
  assert.equal(index.Size, '4096');
  assert.equal(index.Link, '[Open](./papers/archive/archive_search.html)');
  assert.deepEqual([...index.tags], ['File', 'ext/html']);
  assert.equal(crawl.tiddler('papers').Status, 'Folder', 'the parent folder row is kept');
  assert.equal(crawl.tiddler('papers/archive').Status, 'Folder', 'the stopped branch folder is kept');
  assert.ok(!crawled.includes('archive_search.html'), 'the index file bytes are never read');
  assert.deepEqual(crawled.sort(), ['keep.txt', 'notes.txt'], 'only the listed files are read');
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Indexed 2 files. 1 search index was left unindexed.'
  );

  const schemaLib = loadSchemaLib();
  const schema = schemaLib.loadSchema(crawl.wiki, SCHEMA_TITLE);
  for (const title of ['papers/archive', 'papers/archive/archive_search.html']) {
    const invalid = schemaLib.validateRow(schema, crawl.tiddlers.get(title).fields, { wiki: crawl.wiki, schemaTitle: SCHEMA_TITLE, rowTitle: title });
    assert.equal(invalid.length, 0, `${title} row is valid: ${JSON.stringify(invalid)}`);
  }
});

test('subfolders become rows whose Parent column points at their parent folder row', async () => {
  const crawl = loadCrawl({
    files: [
      file('notes.txt'),
      file('papers/2026/report.pdf'),
      file('papers/2026/deep/scan.png'),
      file('papers/summary.txt')
    ],
    folders: [
      { path: BS + BS + ['files', 'share', 'team', 'empty'].join(BS), relative: 'empty', name: 'empty', modified: 1704117600000 }
    ],
    readText: (name) => (name.endsWith('.txt') ? 'words' : null)
  });
  await crawl.settle();

  const root = crawl.tiddler('(root)');
  const papers = crawl.tiddler('papers');
  const year = crawl.tiddler('papers/2026');
  const deep = crawl.tiddler('papers/2026/deep');
  const empty = crawl.tiddler('empty');
  assert.equal(empty.Path, 'empty');
  assert.equal(empty.Parent, '/');
  assert.equal(empty.Modified, '2024-01-01');
  assert.equal(empty.Status, 'Deadend');
  assert.deepEqual([...empty.tags], ['Folder', 'Deadend']);
  assert.equal(empty['structure-schema'], undefined, 'a Deadend folder is not a table row');
  assert.equal(empty['structure-table'], undefined, 'a Deadend folder does not belong to the table');
  assert.equal(empty[`lithic-crawl-deadend`], 'yes');
  assert.equal(empty.text, 'Deadend folder: empty\n\nNo files in this folder branch.');
  assert.equal(root.Path, '/');
  assert.equal(root.Parent, '');
  assert.equal(papers.Parent, '/');
  assert.equal(year.Parent, 'papers');
  assert.equal(deep.Parent, 'papers/2026');
  assert.equal(crawl.fileTiddler('papers/2026/report.pdf').Parent, 'papers/2026');
  assert.equal(crawl.fileTiddler('papers/2026/report.pdf').Path, 'papers/2026/report.pdf');
  assert.equal(crawl.fileTiddler('papers/summary.txt').Parent, 'papers');
  assert.equal(crawl.fileTiddler('notes.txt').Parent, '/');

  const schemaLib = loadSchemaLib();
  const schema = schemaLib.loadSchema(crawl.wiki, SCHEMA_TITLE);
  const parent = schema.attributes.find((attribute) => attribute.name === 'Parent');
  const rows = [
    '(root)',
    'papers',
    'papers/2026',
    'papers/2026/deep',
    'notes.txt',
    'papers/summary.txt',
    'papers/2026/report.pdf',
    'papers/2026/deep/scan.png'
  ];
  for (const title of rows) {
    const fields = crawl.tiddlers.get(title).fields;
    const invalid = schemaLib.validateRow(schema, fields, { wiki: crawl.wiki, schemaTitle: SCHEMA_TITLE, rowTitle: title });
    assert.equal(invalid.length, 0, `${title} row is valid: ${JSON.stringify(invalid)}`);
  }
  assert.deepEqual([...schemaLib.getRelationMatches(crawl.wiki, schema, SCHEMA_TITLE, parent, 'papers/2026')], ['papers/2026']);
  assert.deepEqual([...schemaLib.getRelationMatches(crawl.wiki, schema, SCHEMA_TITLE, parent, '/')], ['(root)']);
});

test('zero-file folder branches become Deadend tiddlers, including parents of empty children', async () => {
  const folder = (relative) => ({
    path: BS + BS + ['files', 'share', 'team', ...relative.split('/')].join(BS),
    relative,
    name: relative.split('/').pop(),
    modified: 1704117600000
  });
  const crawl = loadCrawl({
    files: [
      file('notes.txt'),
      file('papers/report.pdf'),
      file('mixed/full/keep.txt')
    ],
    folders: [
      folder('empty'),
      folder('archive'),
      folder('archive/old'),
      folder('archive/old/deep'),
      folder('mixed'),
      folder('mixed/empty'),
      folder('mixed/full')
    ],
    readText: () => 'words'
  });
  await crawl.settle();

  const deadends = ['empty', 'archive', 'archive/old', 'archive/old/deep', 'mixed/empty'];
  for (const title of deadends) {
    const tiddler = crawl.tiddler(title);
    assert.ok(tiddler, `${title} has a Deadend tiddler`);
    assert.deepEqual([...tiddler.tags], ['Folder', 'Deadend']);
    assert.equal(tiddler['lithic-crawl-deadend'], 'yes');
    assert.equal(tiddler['structure-schema'], undefined, `${title} is not a table row`);
    assert.equal(tiddler['structure-table'], undefined, `${title} is outside the table`);
    assert.equal(tiddler.File, title.split('/').pop());
    assert.equal(tiddler.Path, title);
    assert.equal(tiddler.Parent, title.includes('/') ? title.slice(0, title.lastIndexOf('/')) : '/');
    assert.equal(tiddler.Status, 'Deadend');
    assert.equal(tiddler.Modified, '2024-01-01');
    assert.ok(tiddler.text.includes(title), `${title} is findable by its folder name`);
  }
  for (const title of ['papers', 'mixed', 'mixed/full']) {
    const tiddler = crawl.tiddler(title);
    assert.equal(tiddler.Status, 'Folder');
    assert.equal(tiddler['structure-schema'], SCHEMA_TITLE);
    assert.deepEqual([...tiddler.tags], ['Folder']);
  }

  const rowTitles = crawl.wiki.filterTiddlers('[all[tiddlers]has[structure-schema]]');
  for (const title of deadends) {
    assert.ok(!rowTitles.includes(title), `${title} does not count as a StructureTable row`);
  }
  for (const title of ['(root)', 'papers', 'mixed', 'mixed/full', 'notes.txt', 'papers/report.pdf', 'mixed/full/keep.txt']) {
    assert.ok(rowTitles.includes(title), `${title} remains a row`);
  }
  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, 'Indexed 3 files.');
  assert.ok(crawl.saves.at(-1).persisted.includes('archive/old/deep'), 'Deadend tiddlers are saved with the index');
});

test('a local folder crawl writes relative links so the app can resolve them beside the index', async () => {
  const files = ['a.txt', 'sub/my report.pdf', 'notes (draft).txt', 'docs/other.lith', 'guide.html'].map((relative) => ({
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

  assert.equal(crawl.fileTiddler('a.txt').Link, '[Open](./a.txt)');
  const spaced = crawl.fileTiddler('sub/my report.pdf');
  assert.equal(spaced.Link, '[Open](./sub/my%20report.pdf)');
  const parens = crawl.fileTiddler('notes (draft).txt');
  assert.equal(parens.Link, '[Open](./notes%20%28draft%29.txt)');
  assert.equal(crawl.fileTiddler('docs/other.lith').Link, '[Open](./docs/other.lith)');
  assert.equal(crawl.fileTiddler('guide.html').Link, '[Open](./guide.html)');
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
  assert.equal(huge.text.length, ROW_BODY_STUB.length + 2 + 120000);
  assert.equal(huge.Status, 'Cut');
  assert.equal(crawl.fileTiddler('small.txt').text, withRowBody('small words'));
  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, 'Indexed 2 files. 1 file was cut.');
});

test('a reader that reports its own clip makes the crawl row Cut', async () => {
  const databaseText = 'database row '.repeat(6000);
  const crawl = loadCrawl({
    files: [file('project.dcf')],
    readText: (name, bytes, progress, status) => {
      status.clipped = true;
      return databaseText;
    }
  });
  await crawl.settle();

  const row = crawl.fileTiddler('project.dcf');
  assert.equal(row.Status, 'Cut');
  assert.equal(row.text, withRowBody(databaseText), 'the text is kept when the reader clipped it below the crawl cap');
  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, 'Indexed 1 file. 1 file was cut.');
});

test('a folder over the file limit shows the refusal and indexes nothing', async () => {
  const message = 'This folder holds 3365 files. The limit is 3364 files.';
  const crawl = loadCrawl({ listError: message });
  await crawl.settle();

  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, message);
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.equal(crawl.saves.at(-1).status, message);
  assert.equal(crawl.saves.at(-1).files.length, 0);
  assert.ok(crawl.saves.at(-1).persisted.includes(SCHEMA_TITLE), 'the empty index still carries its schema');
  assert.ok(!crawl.calls.some((call) => call.command === 'read_file_base64'), 'nothing is read after the refusal');

  const schemaLib = loadSchemaLib();
  const rust = readFileSync(path.join(repoRoot, 'src-tauri/src/lib.rs'), 'utf8');
  const limit = /pub\(crate\) const CRAWL_FILE_LIMIT: usize = (\d+);/.exec(rust);
  assert.ok(limit, 'the crawl file limit is a named constant');
  assert.equal(Number(limit[1]), schemaLib.ROW_CODE_CAPACITY, 'the crawl file limit matches the StructureTable row-code capacity');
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
  assert.equal(crawl.fileTiddler('one.txt').text, withRowBody('words of one.txt'));
  assert.equal(crawl.fileTiddler('two.txt').text, withRowBody('words of two.txt'));
  assert.equal(crawl.tiddlers.has('three.txt'), false);
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Stopped. 2 of 4 files are listed.'
  );
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.equal(crawl.saves.at(-1).status, 'Stopped. 2 of 4 files are listed.');
});

test('opening a saved crawl index in the app refreshes it in place and keeps stream notes', async () => {
  const folderPath = BS + BS + ['files', 'share', 'team'].join(BS);
  const noteTitle = '28th December 2026 note';
  const existing = [
    { title: '$:/SiteTitle', text: 'team' },
    { title: 'Search', type: 'text/vnd.tiddlywiki', text: 'custom search page' },
    { title: SCHEMA_TITLE, description: 'Directory', tags: ['$:/tags/StructureSchema'], type: 'application/json', text: '{"attributes":[]}' },
    { title: '$:/lithic/schemas/folder-crawl-file', description: 'Directory', tags: ['$:/tags/StructureSchema'], type: 'application/json', text: '{"attributes":[]}', 'row-body': 'old body' },
    { title: '$:/lithic/folder-crawl/status-text', text: 'Indexed 2 files.' },
    { title: '$:/lithic/folder-crawl/source', folder: 'team', path: folderPath },
    {
      title: 'notes.txt',
      type: 'text/x-markdown',
      tags: ['File', 'ext/old', 'Keep'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      File: 'notes.txt',
      Folder: '(root)',
      Extension: 'old',
      Size: '10',
      Modified: '2023-11-14',
      Status: 'Indexed',
      Link: '[Open](file://files/share/team/notes.txt)',
      text: 'old words',
      'stream-list': '[[' + noteTitle + ']]',
      'stream-type': 'default',
      'custom-field': 'keep me'
    },
    { title: noteTitle, parent: 'notes.txt', text: 'my note', tags: ['Journal'] },
    {
      title: 'broken.pdf',
      tags: ['File', 'ext/pdf'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      File: 'broken.pdf',
      Status: 'Indexed',
      text: 'old pdf words'
    },
    {
      title: 'gone.txt',
      tags: ['File', 'ext/txt'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      File: 'gone.txt',
      Status: 'Indexed',
      text: 'gone words',
      'stream-list': '[[Gone note]]'
    },
    {
      title: 'legacy-only.txt',
      tags: ['File', 'ext/txt'],
      'structure-schema': '$:/lithic/schemas/folder-crawl-file',
      'structure-table': 'Search',
      File: 'legacy-only.txt',
      Status: 'Indexed',
      text: '{{$:/lithic/schemas/folder-crawl-file!!row-body}}'
    },
    { title: 'Gone note', parent: 'gone.txt', text: 'note on a gone file' },
    {
      title: 'old-empty',
      tags: ['Folder', 'Deadend'],
      'lithic-crawl-deadend': 'yes',
      Path: 'old-empty',
      Status: 'Deadend',
      text: 'old deadend',
      'stream-list': '[[Old empty note]]'
    },
    { title: 'Old empty note', parent: 'old-empty', text: 'note on an old deadend' },
    { title: 'My own Deadend note', tags: ['Deadend'], text: 'not a crawl tiddler' }
  ];
  const crawl = loadCrawl({
    mode: 'refresh',
    folderPath,
    existing,
    files: [
      file('notes.txt', { size: 77, modified: 1704117600000 }),
      file('added.txt', { size: 42 }),
      file('broken.pdf', { size: 9 })
    ],
    readText: (name) => {
      if (name === 'notes.txt') return 'new words';
      if (name === 'added.txt') return 'added words';
      throw new Error('locked');
    }
  });
  await crawl.settle(1);

  const notes = crawl.fileTiddler('notes.txt');
  assert.equal(notes.text, withRowBody('new words'), 'the row body is refreshed from the file');
  assert.equal(notes.Size, '77');
  assert.equal(notes.Modified, '2024-01-01');
  assert.equal(notes.Status, 'Indexed');
  assert.deepEqual([...notes.tags], ['File', 'ext/txt'], 'the rebuilt row carries fresh crawl tags');
  assert.equal(notes['stream-list'], '[[' + noteTitle + ']]', 'the stream child list is put back on the rebuilt row');
  assert.equal(notes['stream-type'], 'default', 'the stream row mode is put back too');
  assert.equal(notes['custom-field'], undefined, 'the old row was deleted and rebuilt');
  assert.deepEqual(crawl.tiddler(noteTitle), { title: noteTitle, parent: 'notes.txt', text: 'my note', tags: ['Journal'] }, 'the child note tiddler is untouched and stays attached');

  const added = crawl.fileTiddler('added.txt');
  assert.equal(added.text, withRowBody('added words'));
  assert.equal(added.Status, 'Indexed');
  assert.deepEqual([...added.tags], ['File', 'ext/txt']);

  const broken = crawl.fileTiddler('broken.pdf');
  assert.equal(broken.Status, 'Failed');
  assert.equal(broken.text, ROW_BODY_STUB, 'a fresh crawl does not keep old row text');
  assert.equal(broken.Size, '9');

  assert.equal(crawl.tiddlers.has('gone.txt'), false, 'the row of a vanished file is gone');
  assert.equal(crawl.tiddlers.has('legacy-only.txt'), false, 'a row from the old crawl schema is cleared on refresh');
  assert.equal(crawl.tiddlers.has('$:/lithic/schemas/folder-crawl-file'), false, 'the old crawl schema is removed on refresh');
  assert.deepEqual(
    crawl.tiddler('Gone note'),
    { title: 'Gone note', parent: 'gone.txt', text: 'note on a gone file' },
    'the child note of a vanished file is left hanging as an orphan'
  );
  assert.equal(crawl.tiddlers.has('old-empty'), false, 'a vanished Deadend tiddler is removed on refresh');
  assert.deepEqual(
    crawl.tiddler('My own Deadend note'),
    { title: 'My own Deadend note', tags: ['Deadend'], text: 'not a crawl tiddler' },
    'a user tiddler tagged Deadend is left alone'
  );

  assert.equal(crawl.tiddler('Search').text, 'custom search page', 'the page tiddlers are not replaced on refresh');
  assert.deepEqual(
    JSON.parse(crawl.tiddler(SCHEMA_TITLE).text).attributes.map((attribute) => attribute.name),
    ['File', 'Path', 'Parent', 'Extension', 'Size', 'Modified', 'Status', 'Link'],
    'the schema is kept current on refresh'
  );
  assert.equal(crawl.saves.length, 1, 'an update saves once, at the end');
  assert.equal(crawl.saves[0].status, 'Updated 3 files. 1 file could not be read.');
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.ok(crawl.saves[0].persisted.includes('$:/lithic/folder-crawl/source'));
  assert.ok(crawl.saves[0].persisted.includes(noteTitle), 'child notes are saved with the index');
  assert.ok(crawl.saves[0].persisted.includes('Gone note'), 'orphaned notes are saved too');
  assert.equal(crawl.calls.filter((call) => call.command === 'list_crawl_files').length, 1);
  assert.equal(crawl.calls.find((call) => call.command === 'list_crawl_files').args.path, folderPath);
});

test('a saved folder-named index without a source tiddler refreshes from its folder in the app', async () => {
  const folderPath = ['C:', 'docs', 'team'].join(BS);
  const indexPath = [folderPath, 'team_search.html'].join(BS);
  const existing = [
    { title: '$:/SiteTitle', text: 'team' },
    { title: 'Search', type: 'text/vnd.tiddlywiki', text: 'old page' },
    { title: SCHEMA_TITLE, description: 'Directory', tags: ['$:/tags/StructureSchema'], type: 'application/json', text: '{"attributes":[]}' },
    { title: '$:/lithic/folder-crawl/status-text', text: 'Indexed 1 file.' },
    {
      title: 'notes.txt',
      tags: ['File', 'ext/txt'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      File: 'notes.txt',
      Status: 'Indexed',
      text: 'old words'
    }
  ];
  const crawl = loadCrawl({
    mode: 'refresh',
    folderPath,
    lithPath: indexPath,
    existing,
    files: [file('notes.txt')],
    readText: () => 'fresh words'
  });
  await crawl.settle(1);

  assert.equal(crawl.fileTiddler('notes.txt').text, withRowBody('fresh words'));
  const source = crawl.tiddler('$:/lithic/folder-crawl/source');
  assert.deepEqual({ folder: source.folder, path: source.path }, { folder: 'team', path: folderPath });
  assert.equal(crawl.saves.length, 1);
});

test('a legacy saved search.html without a source tiddler still refreshes from the index folder in the app', async () => {
  const folderPath = ['C:', 'docs', 'team'].join(BS);
  const indexPath = [folderPath, 'search.html'].join(BS);
  const existing = [
    { title: '$:/SiteTitle', text: 'team' },
    { title: 'Search', type: 'text/vnd.tiddlywiki', text: 'old page' },
    { title: SCHEMA_TITLE, description: 'Directory', tags: ['$:/tags/StructureSchema'], type: 'application/json', text: '{"attributes":[]}' },
    { title: '$:/lithic/folder-crawl/status-text', text: 'Indexed 1 file.' },
    {
      title: 'notes.txt',
      tags: ['File', 'ext/txt'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      File: 'notes.txt',
      Status: 'Indexed',
      text: 'old words'
    }
  ];
  const crawl = loadCrawl({
    mode: 'refresh',
    folderPath,
    lithPath: indexPath,
    existing,
    files: [
      { path: [folderPath, 'notes.txt'].join(BS), relative: 'notes.txt', name: 'notes.txt', size: 12, modified: 0 },
      { path: [folderPath, 'sub', 'new page.pdf'].join(BS), relative: 'sub/new page.pdf', name: 'new page.pdf', size: 20, modified: 0 }
    ],
    readText: (name) => (name === 'notes.txt' ? 'local new words' : 'pdf words')
  });
  await crawl.settle(1);

  assert.equal(crawl.fileTiddler('notes.txt').text, withRowBody('local new words'));
  assert.equal(crawl.fileTiddler('notes.txt').Link, '[Open](./notes.txt)');
  assert.equal(crawl.fileTiddler('sub/new page.pdf').Link, '[Open](./sub/new%20page.pdf)');
  const source = crawl.tiddler('$:/lithic/folder-crawl/source');
  assert.deepEqual({ folder: source.folder, path: source.path }, { folder: 'team', path: folderPath });
  assert.equal(crawl.tiddler('Search').text, 'old page', 'the saved page tiddler is left as it is');
  assert.equal(crawl.saves.length, 1);
  assert.equal(crawl.saves[0].status, 'Updated 2 files.');
});

test('a saved crawl index opened without the desktop bridge does not refresh itself', async () => {
  const notes = {
    title: 'notes.txt',
    tags: ['File', 'ext/txt'],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': 'Search',
    text: 'saved words'
  };
  const crawl = loadCrawl({
    mode: 'refresh',
    withBridge: false,
    lithPath: ['C:', 'docs', 'team', 'search.html'].join(BS),
    existing: [
      { title: '$:/SiteTitle', text: 'team' },
      { title: SCHEMA_TITLE, description: 'Directory', tags: ['$:/tags/StructureSchema'], type: 'application/json', text: '{"attributes":[]}' },
      { title: '$:/lithic/folder-crawl/status-text', text: 'Indexed 1 file.' },
      { title: '$:/lithic/folder-crawl/source', type: 'application/json', text: JSON.stringify({ folder: 'team', path: ['C:', 'docs', 'team'].join(BS) }) },
      notes
    ],
    files: [file('notes.txt')],
    readText: () => 'new words'
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(crawl.calls.length, 0, 'the standalone page makes no desktop calls');
  assert.equal(crawl.saves.length, 0, 'the standalone page saves nothing on open');
  assert.equal(crawl.fileTiddler('notes.txt').text, 'saved words');
  assert.equal(crawl.tiddlers.has('$:/temp/lithic-crawl/running'), false);
});

test('a failed refresh leaves the saved index unchanged and says why', async () => {
  const existing = [
    { title: '$:/SiteTitle', text: 'team' },
    { title: '$:/lithic/folder-crawl/status-text', text: 'Indexed 1 file.' },
    { title: '$:/lithic/folder-crawl/source', type: 'application/json', text: JSON.stringify({ folder: 'team', path: BS + BS + ['files', 'share', 'team'].join(BS) }) },
    {
      title: 'notes.txt',
      tags: ['File', 'ext/txt'],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': 'Search',
      text: 'old words',
      'stream-list': '[[A note]]'
    },
    { title: 'A note', parent: 'notes.txt', text: 'still here' }
  ];
  const crawl = loadCrawl({
    mode: 'refresh',
    existing,
    files: [file('notes.txt')],
    listError: 'share is offline'
  });
  await crawl.settle(0);

  assert.equal(crawl.saves.length, 0, 'the index file is not saved when the folder cannot be listed');
  assert.equal(crawl.fileTiddler('notes.txt').text, 'old words');
  assert.equal(crawl.fileTiddler('notes.txt')['stream-list'], '[[A note]]');
  assert.equal(crawl.tiddler('A note').text, 'still here');
  assert.equal(crawl.tiddler('$:/temp/lithic-crawl/running'), undefined);
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, /Could not update the index: share is offline/);
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, /left unchanged/);
});

test('every pinned crawl fixture matches its recorded CC0 licence, size and SHA-256', () => {
  const entries = fixtureManifest();
  assert.ok(entries.length >= 20, 'the fixture set is large enough to cover the readers');
  for (const entry of entries) {
    assert.equal(entry.license, 'CC0-1.0', `${entry.file} is CC0`);
    assert.match(entry.url, /^https:\/\//, `${entry.file} records its source URL`);
    const bytes = readFileSync(path.join(fixtureDir, entry.file));
    assert.equal(bytes.length, entry.bytes, `${entry.file} byte length`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `${entry.file} SHA-256`);
  }
  assert.deepEqual(
    readdirSync(fixtureDir).sort(),
    entries.map((entry) => entry.file).sort(),
    'the crawl fixture folder holds exactly the files in the manifest'
  );
});

test('a crawl reads the real mixed-media fixtures through the real readers', async () => {
  const readFileText = loadRealTextReader();
  // The Node readers cannot render a real PDF page without a browser; PDF rendering is covered
  // by test-pdf-import-artifact.mjs. The other real files are read end to end here, with a tiny
  // XML DOM standing in for the browser DOMParser the DOCX and EPUB readers use.
  const browserOnly = new Set(['loremfile-pdf-a4-1page.pdf']);
  const entries = fixtureManifest().filter((entry) => !browserOnly.has(entry.file));
  const folderPath = BS + BS + ['files', 'share', 'fixtures'].join(BS);
  const filePath = (name) => [folderPath, name].join(BS);
  const bytes = new Map(entries.map((entry) => [filePath(entry.file), readFileSync(path.join(fixtureDir, entry.file))]));
  const files = entries.map((entry) => ({
    path: filePath(entry.file),
    relative: entry.file,
    name: entry.file,
    size: bytes.get(filePath(entry.file)).length,
    modified: 1700000000000
  }));
  const crawl = loadCrawl({
    folder: 'fixtures',
    folderPath,
    files,
    bytesFor: (file) => bytes.get(file),
    readText: async (name, data, progress) => readFileText(name, data, progress)
  });
  await crawl.settle();

  const text = (name) => {
    const body = crawl.fileTiddler(name).text;
    assert.ok(body.startsWith(ROW_BODY_STUB), `${name} carries the branch declaration in its body`);
    return body === ROW_BODY_STUB ? '' : body.slice(ROW_BODY_STUB.length + 2);
  };
  const expectIndexed = (name, pattern) => {
    assert.equal(crawl.fileTiddler(name).Status, 'Indexed', `${name} is indexed`);
    assert.match(text(name), pattern, `${name} carries its extracted text`);
  };

  expectIndexed('loremfile-docx-1page.docx', /^# Loremfile sample document\n\nAutem aute laborum/);
  expectIndexed('loremfile-xlsx-1sheet-10rows.xlsx', /^## People\n\n\| id \| first_name \|/);
  expectIndexed('loremfile-xlsx-1sheet-10rows.xlsx', /\| 1 \| Karin \| Lambert \|/);
  expectIndexed('exceltool-macro-extension.xlsm', /^## Summary\n\n\| Category \| Budget \| Actual \| Variance \|/);
  expectIndexed('exceltool-macro-extension.xlsm', /\| Housing \| 1800 \| 1800 \| 0 \|/);
  expectIndexed('loremfile-pptx-1slide.pptx', /^## Slide 1\n\nSlide 1\n\nProident culpa/);
  expectIndexed('loremfile-epub3.epub', /^Chapter 1\n\nSapiente perferendis architecto/);
  expectIndexed('loremfile-epub3.epub', /\n\nChapter 2\n\nAute molestiae/);
  expectIndexed('loremfile-epub3.epub', /\n\nChapter 3\n\nAspernatur doloremque/);
  expectIndexed('openpreserve-libreoffice-writer.odt', /^This is an example document$/);
  expectIndexed('openpreserve-libreoffice-calc.ods', /^## Sheet1\n\n\| This \| is \| an \| example \| spreadsheet \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| 0 \| 1 \| 2 \| 3 \| 4 \|$/);
  expectIndexed('openpreserve-libreoffice-impress.odp', /^## page1\n\nThis is\n\nAn example Impress file$/);
  expectIndexed('loremfile-rtf-sample.rtf', /^Sint laboris in reprehenderit/);
  expectIndexed('loremfile-rtf-sample.rtf', /\n\nAspernatur totam quae nesciunt/);
  expectIndexed('loremfile-eml-plain.eml', /From: Alex Fixture <alex@example\.com>/);
  expectIndexed('loremfile-eml-plain.eml', /Subject: A plain text message/);
  expectIndexed('loremfile-eml-plain.eml', /Lorem ipsum dolor sit amet/);
  expectIndexed('loremfile-eml-attachments.eml', /## Attachment: minimal\.pdf/);
  expectIndexed('loremfile-eml-attachments.eml', /PDF attachment words/);
  expectIndexed('loremfile-html-all-elements.html', /Every common element/);
  assert.ok(!text('loremfile-html-all-elements.html').includes('<h1>'), 'HTML tags are stripped');
  expectIndexed('loremfile-html-inline-css.html', /^Inline styles/);
  assert.ok(!text('loremfile-html-inline-css.html').includes('font-size'), 'inline CSS is stripped');
  expectIndexed('loremfile-html-inline-js.html', /^Inline script/);
  assert.ok(!text('loremfile-html-inline-js.html').includes('console.log'), 'inline JS is stripped');

  const plain = [
    ['loremfile-ipynb.ipynb', 'loremfile-ipynb.ipynb'],
    ['loremfile-ics.ics', 'loremfile-ics.ics'],
    ['loremfile-vcf.vcf', 'loremfile-vcf.vcf'],
    ['loremfile-md.md', 'loremfile-md.md'],
    ['loremfile-txt.txt', 'loremfile-txt.txt'],
    ['loremfile-csv.csv', 'loremfile-csv.csv'],
    ['loremfile-json.json', 'loremfile-json.json'],
    ['loremfile-xml.xml', 'loremfile-xml.xml'],
    ['loremfile-svg.svg', 'loremfile-svg.svg']
  ];
  for (const [name, fixture] of plain) {
    assert.equal(text(name), readFileSync(path.join(fixtureDir, fixture), 'utf8'), `${name} is read unchanged`);
  }
  for (const image of ['loremfile-png.png', 'loremfile-jpg.jpg', 'loremfile-webp.webp']) {
    assert.equal(crawl.fileTiddler(image).Status, 'No text', `${image} is listed without text`);
    assert.equal(text(image), '');
  }
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    `Indexed ${files.length} files. 3 files have no text.`
  );
});

test('a folder with two Markdown files writes a companion .lith beside the index with Jekyll posts and pages', async () => {
  const folderPath = BS + BS + ['files', 'share', 'team'].join(BS);
  const crawl = loadCrawl({
    folderPath,
    files: [
      file('_posts/2026-12-28-hello-world.md'),
      file('about.md'),
      file('_layouts/default.html')
    ],
    readText: (name) => {
      if (name === '2026-12-28-hello-world.md') {
        return '---\ntitle: Hello World\ndate: 2026-12-28\ntags: [News, Release]\nlayout: post\n---\n# Hello\n\nBody with {{ site.title }}.\n';
      }
      if (name === 'about.md') return '---\ntitle: About\ntags: Info\n---\nAbout text.\n';
      return null;
    }
  });
  await crawl.settle();

  const write = crawl.calls.find((call) => call.command === 'write_crawl_lith');
  assert.ok(write, 'the companion .lith is written');
  assert.equal(write.args.path, folderPath);
  assert.equal(write.args.replace, false);
  assert.match(write.args.text, /^To experience this content interactively, navigate to https:\/\/lithic\.uk and paste this entire text document there\.\n⁂⁂⁂\n/);
  const tiddlers = parseLith(write.args.text);
  const byTitle = Object.fromEntries(tiddlers.map((tiddler) => [tiddler.title, tiddler]));

  assert.equal(byTitle['$:/SiteTitle'].text, 'team');
  assert.equal(byTitle['$:/DefaultTiddlers'].text, '[[team]]');
  assert.equal(byTitle.team.tags, 'Favorite');
  assert.equal(byTitle.team['stream-type'], 'default');
  assert.equal(byTitle.team['stream-list'], '[[Hello World]] [[About]]');

  const post = byTitle['Hello World'];
  assert.equal(post.type, 'text/x-markdown');
  assert.equal(post.parent, 'team');
  assert.equal(post['stream-type'], 'default');
  assert.equal(post.tags, 'News Release Post');
  assert.equal(post.date, '2026-12-28');
  assert.equal(post['source-kind'], 'jekyll');
  assert.equal(post['source-path'], '_posts/2026-12-28-hello-world.md');
  assert.equal(post.text, '# Hello\n\nBody with &#123;&#123; site.title &#125;&#125;.');

  const about = byTitle.About;
  assert.equal(about.tags, 'Info');
  assert.equal(about['source-kind'], 'jekyll');
  assert.equal(about.text, 'About text.');
  assert.ok(!tiddlers.some((tiddler) => (tiddler['source-path'] || '') === '_layouts/default.html'), 'layout files are not converted');
  assert.equal(
    crawl.tiddler('$:/lithic/folder-crawl/status-text').text,
    'Indexed 3 files. 1 file has no text. Saved team.lith from 2 Markdown files.'
  );
});

test('Logseq pages and journals become Streams nodes in the companion .lith', async () => {
  const folderPath = BS + BS + ['files', 'share', 'team'].join(BS);
  const crawl = loadCrawl({
    folderPath,
    files: [
      file('journals/2026_12_29.md'),
      file('pages/Projects.md'),
      file('logseq/bak/Projects.md')
    ],
    readText: (name) => {
      if (name === '2026_12_29.md') return '- First journal\n  - Nested\n- Second\n';
      if (name === 'Projects.md') return 'tags:: Work\n\n- Project A\n  - Task 1\n- Project B\n';
      return '- Old backup';
    }
  });
  await crawl.settle();

  const write = crawl.calls.find((call) => call.command === 'write_crawl_lith');
  assert.ok(write, 'the companion .lith is written');
  const tiddlers = parseLith(write.args.text);
  const byTitle = Object.fromEntries(tiddlers.map((tiddler) => [tiddler.title, tiddler]));

  assert.equal(byTitle.team['stream-list'], '[[29th Dec 2026]] [[Projects]]');
  const journal = byTitle['29th Dec 2026'];
  assert.equal(journal.tags, 'Journal');
  assert.equal(journal['raw-date'], '20261229000000000');
  assert.equal(journal.parent, 'team');
  assert.equal(journal['source-kind'], 'logseq');
  assert.equal(journal['source-path'], 'journals/2026_12_29.md');
  assert.equal(journal['stream-list'], '[[29th Dec 2026 · 1]] [[29th Dec 2026 · 3]]');
  assert.equal(byTitle['29th Dec 2026 · 1'].text, 'First journal');
  assert.equal(byTitle['29th Dec 2026 · 1'].parent, '29th Dec 2026');
  assert.equal(byTitle['29th Dec 2026 · 1']['stream-list'], '[[29th Dec 2026 · 2]]');
  assert.equal(byTitle['29th Dec 2026 · 2'].text, 'Nested');
  assert.equal(byTitle['29th Dec 2026 · 2'].parent, '29th Dec 2026 · 1');
  assert.equal(byTitle['29th Dec 2026 · 3'].text, 'Second');

  const projects = byTitle.Projects;
  assert.equal(projects.tags, 'Work');
  assert.equal(projects['source-kind'], 'logseq');
  assert.equal(projects['source-path'], 'pages/Projects.md');
  assert.equal(projects['stream-list'], '[[Projects · 1]] [[Projects · 3]]');
  assert.equal(byTitle['Projects · 1'].text, 'Project A');
  assert.equal(byTitle['Projects · 1']['stream-list'], '[[Projects · 2]]');
  assert.equal(byTitle['Projects · 2'].text, 'Task 1');
  assert.equal(byTitle['Projects · 2'].parent, 'Projects · 1');
  assert.equal(byTitle['Projects · 3'].text, 'Project B');
  assert.ok(!tiddlers.some((tiddler) => (tiddler['source-path'] || '').startsWith('logseq/')), 'Logseq app data is not converted');
  assert.match(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, /Saved team\.lith from 2 Markdown files\.$/);
});

test('a crawl does not write a companion .lith below two Markdown files or over an existing one', async () => {
  let crawl = loadCrawl({
    files: [file('pages/One.md'), file('logseq/bak/Two.md'), file('_layouts/three.md')],
    readText: () => '- One'
  });
  await crawl.settle();
  assert.ok(!crawl.calls.some((call) => call.command === 'write_crawl_lith'), 'one content Markdown file is below the threshold');
  assert.doesNotMatch(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, /\.lith/);

  crawl = loadCrawl({
    files: [file('one.md'), file('two.md')],
    readText: () => 'words',
    lithFileExists: true
  });
  await crawl.settle();
  assert.ok(!crawl.calls.some((call) => call.command === 'write_crawl_lith'), 'an existing companion is kept on refresh');
  assert.equal(crawl.tiddler('$:/lithic/folder-crawl/status-text').text, 'Indexed 2 files.');
});

test('every pinned LibreDWG drawing matches its GPL licence, size and SHA-256', () => {
  const entries = dwgFixtures();
  assert.equal(entries.length, 4, 'the DWG set covers R2004, R2010, R2013 and R2018');
  for (const entry of entries) {
    assert.equal(entry.license, 'GPL-3.0-or-later', `${entry.file} is GPL-3.0-or-later`);
    assert.match(entry.url, /^https:\/\//, `${entry.file} records its source URL`);
    const bytes = readFileSync(path.join(dwgFixtureDir, entry.file));
    assert.equal(bytes.length, entry.bytes, `${entry.file} byte length`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `${entry.file} SHA-256`);
  }
  assert.deepEqual(
    readdirSync(dwgFixtureDir).sort(),
    entries.map((entry) => entry.file).sort(),
    'the LibreDWG fixture folder holds exactly the files in the manifest'
  );
});

test('a crawl reads LibreDWG DWG samples through the real reader', async () => {
  const readFileText = loadRealTextReader();
  const needle = 'This a multiline text to check if libredwg is able to read this in the current file format version';
  const entries = dwgFixtures();
  const folderPath = BS + BS + ['files', 'share', 'drawings'].join(BS);
  const filePath = (name) => [folderPath, name].join(BS);
  const bytes = new Map(entries.map((entry) => [filePath(entry.file), readFileSync(path.join(dwgFixtureDir, entry.file))]));
  const files = entries.map((entry) => ({
    path: filePath(entry.file),
    relative: entry.file,
    name: entry.file,
    size: bytes.get(filePath(entry.file)).length,
    modified: 1700000000000
  }));
  const crawl = loadCrawl({
    folder: 'drawings',
    folderPath,
    files,
    bytesFor: (file) => bytes.get(file),
    readText: async (name, data, progress) => readFileText(name, data, progress)
  });
  await crawl.settle();

  for (const entry of entries) {
    const row = crawl.fileTiddler(entry.file);
    assert.equal(row.Status, 'Indexed', `${entry.file} is indexed`);
    assert.ok(row.text.startsWith(ROW_BODY_STUB), `${entry.file} carries the branch declaration in its body`);
    const text = row.text.slice(ROW_BODY_STUB.length + 2);
    assert.ok(text.includes(needle), `${entry.file} carries the multiline text entity`);
    assert.match(text, /ACAD_(?:MATERIAL|COLOR)/, `${entry.file} carries drawing names`);
  }
  assert.equal(
    await readFileText('old.dwg', new Uint8Array([0x41, 0x43, 0x31, 0x30, 0x31, 0x35]).buffer, null),
    null,
    'older DWG versions are not read'
  );
});

test('every synthetic Plant 3D fixture matches its CC0 licence, size and SHA-256', () => {
  const entries = plant3dFixtures();
  assert.equal(entries.length, 2, 'the Plant 3D set covers the .dcf database and .pcf piping file');
  for (const entry of entries) {
    assert.equal(entry.license, 'CC0-1.0', `${entry.file} is CC0`);
    assert.match(entry.source, /Synthetic fixture/, `${entry.file} records its synthetic source`);
    const bytes = readFileSync(path.join(plant3dFixtureDir, entry.file));
    assert.equal(bytes.length, entry.bytes, `${entry.file} byte length`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `${entry.file} SHA-256`);
  }
  assert.deepEqual(
    readdirSync(plant3dFixtureDir).sort(),
    entries.map((entry) => entry.file).sort(),
    'the Plant 3D fixture folder holds exactly the files in the manifest'
  );
});

test('a crawl reads Plant 3D databases, PCF piping files and DWG templates through the real readers', async () => {
  const readFileText = loadRealTextReader();
  const needle = 'This a multiline text to check if libredwg is able to read this in the current file format version';
  const folderPath = BS + BS + ['files', 'share', 'plant3d'].join(BS);
  const filePath = (name) => [folderPath, name].join(BS);
  const bytes = new Map([
    [filePath('plant3d-sample.dcf'), readFileSync(path.join(plant3dFixtureDir, 'plant3d-sample.dcf'))],
    [filePath('plant3d-sample.pcf'), readFileSync(path.join(plant3dFixtureDir, 'plant3d-sample.pcf'))],
    [filePath('plant3d-template.dwt'), readFileSync(path.join(dwgFixtureDir, 'libredwg-2018-text.dwg'))]
  ]);
  const files = [...bytes.keys()].map((fullPath) => {
    const name = fullPath.slice(fullPath.lastIndexOf(BS) + 1);
    return { path: fullPath, relative: name, name, size: bytes.get(fullPath).length, modified: 1700000000000 };
  });
  const crawl = loadCrawl({
    folder: 'plant3d',
    folderPath,
    files,
    bytesFor: (file) => bytes.get(file),
    readText: async (name, data, progress) => readFileText(name, data, progress)
  });
  await crawl.settle();

  const rowText = (name) => {
    const row = crawl.fileTiddler(name);
    assert.equal(row.Status, 'Indexed', `${name} is indexed`);
    assert.ok(row.text.startsWith(ROW_BODY_STUB), `${name} carries the branch declaration in its body`);
    return row.text.slice(ROW_BODY_STUB.length + 2);
  };

  const database = rowText('plant3d-sample.dcf');
  assert.match(database, /^## Project\nProjectName \| ProjectNumber \| Description\nNorth Plant Expansion \| P-2026-014 \| Synthetic Plant 3D project database for folder-crawl tests$/m);
  assert.match(database, /^## TagRegister\nId \| TagNumber \| Description \| LineNumber \| Service$/m);
  assert.match(database, / \| P-101A \| Feed transfer pump \| 100-CW-01 \| Cooling Water/);
  assert.match(database, / \| V-900 \| Café vessel — 2" nozzle \|  \| Process/);
  assert.match(database, / \| PSV-402 \| Pressure safety valve \| 300-P-04 \| Process/);
  assert.match(database, /^## Specs\nSpecName \| Size \| Quantity \| Note\nCS150 \| 6\.5 \| 12 \| Insulation and tracing requirements/m);
  assert.match(database, /SS300 \| 2 \|/);
  assert.ok(database.includes('Insulation and tracing requirements for the main process line. Insulation and tracing requirements'));
  assert.match(database, /^Key \| Value\n/m);
  assert.match(database, /TagPrefix \| P-/);
  assert.match(database, /LineNumberFormat \| Area-Service-Sequence/);
  assert.ok(database.indexOf('## TagRegister') < database.indexOf('## Specs'), 'tables keep schema order');
  assert.ok(!database.includes('EmptyTable'), 'empty tables are omitted');
  assert.ok(!database.includes('ActiveTags'), 'views are omitted');

  assert.equal(rowText('plant3d-sample.pcf'), readFileSync(path.join(plant3dFixtureDir, 'plant3d-sample.pcf'), 'utf8'));
  assert.ok(rowText('plant3d-template.dwt').includes(needle), '.dwt templates use the DWG reader');
});
