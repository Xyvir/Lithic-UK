import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-patch-advanced-search');
const daisyPath = path.join(pluginDir, '$__plugins_custom_advanced-search_daisy-chain.js.tid');
const modalPath = path.join(pluginDir, '$__plugins_custom_advanced-search_search-modal.js.tid');

function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

function loadDaisy() {
  const module = { exports: {} };
  vm.runInNewContext(moduleBody(daisyPath), {
    exports: module.exports,
    Object,
    Array,
    String,
    RegExp,
    Math,
    encodeURIComponent,
    isFinite,
    console
  });
  return module.exports;
}

function makeWiki(tiddlers) {
  const map = new Map();
  for (const fields of tiddlers) map.set(fields.title, fields);
  return {
    map,
    each(callback) {
      for (const [title, fields] of map) callback({ fields }, title);
    },
    getTiddler(title) {
      const fields = map.get(title);
      return fields ? { fields } : undefined;
    },
    getTiddlerText(title, fallback) {
      const fields = map.get(title);
      return fields && fields.text !== undefined ? fields.text : fallback;
    },
    tiddlerExists(title) {
      return map.has(title);
    }
  };
}

function searchContext(wiki) {
  return {
    wiki,
    config: {
      contentTypeInfo: {
        'image/png': { encoding: 'base64' }
      }
    }
  };
}

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const toPlain = (value) => JSON.parse(JSON.stringify(value));

async function waitFor(predicate, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await wait(5);
  }
  throw new Error('timed out waiting for condition');
}

class FakeWindow {
  constructor() {
    this.parent = this;
    this.listeners = {};
    this.timers = new Set();
    this.location = { search: '', href: '', pathname: '' };
    this.setTimeout = setTimeout;
    this.clearTimeout = clearTimeout;
  }

  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(fn);
    if (index !== -1) list.splice(index, 1);
  }

  dispatch(type, event) {
    const list = (this.listeners[type] || []).slice();
    for (const fn of list) fn(event);
  }

  // Called by a parent hub on a child window: the child receives it from its parent.
  postMessage(data) {
    setTimeout(() => {
      this.dispatch('message', { source: this.parent, data });
    }, 0);
  }

  receiveFrom(sourceWindow, data) {
    setTimeout(() => {
      this.dispatch('message', { source: sourceWindow, data });
    }, 0);
  }
}

function linkChildToParent(childWindow, parentWindow) {
  childWindow.parent = {
    postMessage(data) {
      parentWindow.receiveFrom(childWindow, data);
    }
  };
}

function dirname(file) {
  const index = file.lastIndexOf('/');
  return index === -1 ? '' : file.slice(0, index);
}

function resolveRelative(fromFile, relative) {
  const target = String(relative || '').replace(/^\.\//, '');
  const base = dirname(fromFile);
  return base ? `${base}/${target}` : target;
}

/**
 * A tiny file:// site: each page has a wiki, a fake window and a fake document whose
 * appended iframe loads another page from the site map. Child pages run the real
 * daisy responder module over their own wiki.
 */
function createSite(daisy, pages) {
  function loadPage(file, parentWindow, frame, timers) {
    const factory = pages[file];
    if (!factory) return;
    const win = frame.contentWindow;
    linkChildToParent(win, parentWindow);
    const wiki = makeWiki(factory.tiddlers || []);
    const page = { file, win, wiki };
    const doc = createDocument(page, timers);
    page.doc = doc;
    daisy.createResponder({
      window: win,
      document: doc,
      findChildren: () => daisy.findChildIndexes(wiki),
      search: (query) => daisy.searchWiki(searchContext(wiki), query, { compact: true }),
      readyTimeout: timers.readyTimeout,
      queryTimeout: timers.queryTimeout
    });
  }

  function createDocument(page, timers) {
    const body = {
      children: [],
      appendChild(node) {
        node.parentNode = body;
        body.children.push(node);
        if (node.isFrame) {
          node.contentWindow = new FakeWindow();
          const target = resolveRelative(page.file, node.src);
          setTimeout(() => loadPage(target, page.win, node, timers), 0);
        }
        return node;
      },
      removeChild(node) {
        const index = body.children.indexOf(node);
        if (index !== -1) body.children.splice(index, 1);
        node.parentNode = null;
        return node;
      }
    };
    return {
      body,
      documentElement: body,
      createElement(tag) {
        assert.equal(tag, 'iframe');
        const frame = {
          isFrame: true,
          style: {},
          attrs: {},
          title: '',
          src: '',
          parentNode: null,
          contentWindow: null,
          setAttribute(name, value) {
            frame.attrs[name] = value;
          }
        };
        return frame;
      }
    };
  }

  function createRoot(file, timers = {}) {
    const options = {
      readyTimeout: 150,
      queryTimeout: 150,
      ...timers
    };
    const win = new FakeWindow();
    const wiki = makeWiki(pages[file].tiddlers || []);
    const page = { file, win, wiki };
    const doc = createDocument(page, options);
    page.doc = doc;
    page.hub = daisy.createHub({
      window: win,
      document: doc,
      findChildren: () => daisy.findChildIndexes(wiki),
      readyTimeout: options.readyTimeout,
      queryTimeout: options.queryTimeout
    });
    return page;
  }

  return { createRoot };
}

const indexRow = (title, relativePath) => ({
  title,
  Status: 'Search index',
  Path: relativePath,
  'structure-schema': '$:/lithic/schemas/directory'
});

test('daisy helpers find child index rows and keep paths relative', () => {
  const daisy = loadDaisy();
  assert.equal(daisy.normalizeIndexPath('sub/foo_search.html'), 'sub/foo_search.html');
  assert.equal(daisy.normalizeIndexPath('sub\\foo_search.html'), 'sub/foo_search.html');
  assert.equal(daisy.normalizeIndexPath('./sub/foo_search.html'), 'sub/foo_search.html');
  assert.equal(daisy.normalizeIndexPath('../escape.html'), '');
  assert.equal(daisy.normalizeIndexPath('/absolute/search.html'), '');
  assert.equal(daisy.normalizeIndexPath('https://host/search.html'), '');
  assert.equal(daisy.normalizeIndexPath('C:\\folder\\search.html'), '');
  assert.equal(daisy.encodeRelativePath('sub dir/a b_search.html'), 'sub%20dir/a%20b_search.html');
  assert.equal(
    daisy.childResultUrl('sub dir/foo_search.html', 'A note: 1'),
    './sub%20dir/foo_search.html#A%20note%3A%201',
    'a child result uses the TiddlyWiki hash permalink'
  );

  const wiki = makeWiki([
    indexRow('Sub index', 'sub/foo_search.html'),
    indexRow('Duplicate', 'sub/foo_search.html'),
    { title: 'Note', Status: 'Indexed', Path: 'notes.md' },
    { title: 'Bad index', Status: 'Search index', Path: '../outside.html' }
  ]);
  const children = daisy.findChildIndexes(wiki);
  assert.deepEqual(toPlain(children), ['sub/foo_search.html']);
});

test('daisy search keeps the byper matching rules and compact child results', () => {
  const daisy = loadDaisy();
  const wiki = makeWiki([
    { title: 'Alpha beta note', text: 'nothing', modified: '20260101000000000' },
    { title: 'Body note', text: 'alpha one\n\nsecond block beta two', modified: '20260102000000000' },
    { title: 'Unrelated', text: 'gamma' },
    { title: 'Picture', type: 'image/png', text: 'alpha beta pictures' },
    { title: '$:/system', text: 'alpha beta system' }
  ]);
  const context = searchContext(wiki);
  const groups = daisy.searchWiki(context, 'alpha beta');
  assert.deepEqual(toPlain(groups.map((group) => group.title)), ['Alpha beta note', 'Body note']);
  assert.equal(groups[0].titleMatched, true);
  assert.equal(groups[0].matches.length, 0);
  assert.equal(groups[1].titleMatched, false);
  assert.equal(groups[1].matches.length, 2);

  const bodyGroups = daisy.searchWiki(context, 'block beta two');
  assert.equal(bodyGroups.length, 1);
  assert.equal(bodyGroups[0].title, 'Body note');
  assert.equal(bodyGroups[0].matches.length, 1);
  assert.equal(bodyGroups[0].matches[0].text, 'second block beta two');
  assert.deepEqual(toPlain(bodyGroups[0].matches[0].contexts), ['second block beta two']);

  const compactWiki = makeWiki([
    {
      title: 'Huge note',
      text: 'x'.repeat(1000) + ' alpha ' + 'y'.repeat(1000) + '\n\n' + Array.from({ length: 20 }, (_, i) => `block ${i} alpha`).join('\n\n')
    }
  ]);
  const compact = daisy.searchWiki(searchContext(compactWiki), 'alpha', { compact: true });
  assert.equal(compact.length, 1);
  assert.equal(compact[0].matches.length, 10);
  assert.ok(compact[0].matches[0].text.length <= 410, 'compact snippets stay short');
  assert.match(compact[0].matches[0].text, /alpha/);
});

test('a parent index searches a child and grandchild index through hidden iframes', async () => {
  const daisy = loadDaisy();
  const site = createSite(daisy, {
    'root_search.html': {
      tiddlers: [
        indexRow('sub/child_search.html', 'sub/child_search.html'),
        { title: 'Parent note', text: 'alpha parent' }
      ]
    },
    'sub/child_search.html': {
      tiddlers: [
        indexRow('deep/grand_search.html', 'deep/grand_search.html'),
        { title: 'Child note', text: 'alpha child\n\nbeta child' }
      ]
    },
    'sub/deep/grand_search.html': {
      tiddlers: [{ title: 'Grand note', text: 'alpha grand\n\nbeta grand' }]
    }
  });
  const root = site.createRoot('root_search.html');
  const batches = {};
  let doneCount = 0;
  const started = root.hub.start(
    'alpha',
    0,
    (sourcePath, groups) => {
      batches[sourcePath] = (batches[sourcePath] || []).concat(groups);
    },
    () => {
      doneCount += 1;
    }
  );
  assert.equal(started, true);
  await waitFor(() => doneCount === 1);

  assert.deepEqual(toPlain(Object.keys(batches).sort()), [
    'sub/child_search.html',
    'sub/deep/grand_search.html'
  ]);
  assert.deepEqual(toPlain(batches['sub/child_search.html'].map((group) => group.title)), ['Child note']);
  assert.deepEqual(toPlain(batches['sub/deep/grand_search.html'].map((group) => group.title)), ['Grand note']);
  assert.equal(root.doc.body.children.length, 1, 'the direct child index loads in one hidden iframe');
  assert.equal(root.doc.body.children[0].src, './sub/child_search.html');
  assert.ok(root.doc.body.children.every((frame) => frame.style.display === 'none'));

  // A second query reuses the loaded indexes and reaches the same sources.
  const second = {};
  let secondDone = 0;
  assert.equal(
    root.hub.start(
      'beta',
      0,
      (sourcePath, groups) => {
        second[sourcePath] = (second[sourcePath] || []).concat(groups.map((group) => group.title));
      },
      () => {
        secondDone += 1;
      }
    ),
    true
  );
  await waitFor(() => secondDone === 1);
  assert.deepEqual(toPlain(second), {
    'sub/child_search.html': ['Child note'],
    'sub/deep/grand_search.html': ['Grand note']
  });
  assert.equal(root.doc.body.children.length, 1, 'no extra iframes are created for a new query');

  root.hub.destroy();
  assert.equal(root.doc.body.children.length, 0, 'closing the modal removes child iframes');
});

test('a child index that never answers times out and does not block other children', async () => {
  const daisy = loadDaisy();
  const site = createSite(daisy, {
    'root_search.html': {
      tiddlers: [
        indexRow('gone/old_search.html', 'gone/old_search.html'),
        indexRow('sub/child_search.html', 'sub/child_search.html')
      ]
    },
    'sub/child_search.html': {
      tiddlers: [{ title: 'Child note', text: 'alpha child' }]
    }
    // gone/old_search.html is absent: an older child index with no daisy module.
  });
  const root = site.createRoot('root_search.html', { readyTimeout: 40, queryTimeout: 40 });
  const seen = [];
  let done = 0;
  assert.equal(
    root.hub.start(
      'alpha',
      0,
      (sourcePath, groups) => seen.push({ sourcePath, titles: groups.map((group) => group.title) }),
      () => {
        done += 1;
      }
    ),
    true
  );
  await waitFor(() => done === 1);
  assert.deepEqual(toPlain(seen), [{ sourcePath: 'sub/child_search.html', titles: ['Child note'] }]);
  root.hub.destroy();
});

test('the modal responder answers a message from its parent window', async () => {
  const daisy = loadDaisy();

  const childWin = new FakeWindow();
  const parentWin = new FakeWindow();
  linkChildToParent(childWin, parentWin);
  const messages = [];
  parentWin.addEventListener('message', (event) => messages.push(event.data));
  const wiki = makeWiki([{ title: 'Child note', text: 'alpha child text' }]);
  const documentStub = {
    addEventListener() {},
    createElement() {
      throw new Error('no DOM element should be created');
    }
  };
  const rootWidgetListeners = {};
  const context = {
    exports: {},
    require(title) {
      assert.equal(title, '$:/plugins/custom/advanced-search/daisy-chain.js');
      return daisy;
    },
    $tw: {
      wiki,
      config: { contentTypeInfo: {} },
      rootWidget: {
        addEventListener(type, listener) {
          rootWidgetListeners[type] = listener;
        }
      },
      Story: class {
        navigateTiddler() {}
      }
    },
    window: childWin,
    document: documentStub,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console
  };
  vm.runInNewContext(moduleBody(modalPath), context, { filename: modalPath });
  context.exports.startup();
  await waitFor(() => messages.some((message) => message.type === 'lithic-daisy-ready'));
  childWin.postMessage(
    { type: 'lithic-daisy-query', requestId: 'req-1', query: 'alpha', depth: 0 },
    '*'
  );
  await waitFor(() => messages.some((message) => message.type === 'lithic-daisy-results' && message.done));
  const resultMessage = messages.find((message) => message.type === 'lithic-daisy-results');
  assert.equal(resultMessage.requestId, 'req-1');
  assert.equal(resultMessage.sourcePath, '');
  assert.deepEqual(toPlain(resultMessage.groups.map((group) => group.title)), ['Child note']);
});
