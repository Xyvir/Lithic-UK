import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// The read-only startup module is a tiddler, not a module the test runner can
// import, so its body runs in a VM over a fake wiki the way a mounted engine
// would run it. The launch decision is the part worth pinning: the read-only
// HTML export opens as a reader from file:// or http(s), and opens for editing
// when the Lithic launcher mounts the same file.
const SOURCE = new URL(
  '../../wiki/local-plugins/lithic-core/$__core_modules_lithic-read-only.js.tid',
  import.meta.url
);
const text = fs.readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');
const body = text.slice(text.indexOf('\n\n') + 2);

type BootOptions = {
  protocol?: string;
  search?: string;
  markers?: string[];
  launcherMode?: string;
};

function boot(options: BootOptions = {}) {
  const store = new Map<string, Record<string, unknown>>();
  for (const title of options.markers ?? []) {
    store.set(title, { title, text: 'yes' });
  }
  if (options.search !== undefined) {
    store.set('$:/info/url/search', { title: '$:/info/url/search', text: options.search });
  }
  const classes: string[] = [];
  const window: Record<string, unknown> = { location: { protocol: options.protocol ?? 'file:' } };
  if (options.launcherMode !== undefined) window.__LITHIC_LAUNCHER_MODE__ = options.launcherMode;
  const wiki = {
    tiddlerExists: (title: string) => store.has(title),
    getTiddlerText: (title: string) => (store.get(title)?.text as string | undefined) ?? '',
    getTiddler: (title: string) => store.get(title) ?? null,
    addTiddler: (tiddler: Record<string, any>) => {
      const title = tiddler?.fields?.title ?? tiddler?.title;
      if (typeof title === 'string') store.set(title, tiddler);
    },
    deleteTiddler: (title: string) => {
      store.delete(title);
      return null;
    }
  };
  class FakeTiddler {
    constructor(...parts: Array<Record<string, unknown>>) {
      Object.assign(this, ...parts);
    }
  }
  const sandbox: Record<string, unknown> = {
    exports: {},
    window,
    document: { body: { classList: { add: (name: string) => classes.push(name) } } },
    $tw: {
      wiki,
      utils: { each: (list: unknown[], fn: (item: unknown) => void) => list.forEach(fn) },
      Tiddler: FakeTiddler,
      rootWidget: { addEventListener: () => {} }
    }
  };
  vm.runInNewContext(body, sandbox);
  (sandbox.exports as { startup: () => void }).startup();
  return {
    readOnly: store.get('$:/status/IsReadOnly')?.text === 'yes',
    bodyMarked: classes.includes('lithic-read-only')
  };
}

test('the read-only export opens in reading mode when launched directly', () => {
  for (const protocol of ['file:', 'http:', 'https:']) {
    const state = boot({ protocol, markers: ['$:/lithic/read-only/direct'] });
    assert.equal(state.readOnly, true, `${protocol} is a direct launch`);
    assert.equal(state.bodyMarked, true);
  }
});

test('the same read-only export opens for editing inside the Lithic launcher', () => {
  for (const protocol of ['file:', 'https:', 'tauri:']) {
    const state = boot({ protocol, markers: ['$:/lithic/read-only/direct'], launcherMode: 'tauri' });
    assert.equal(state.readOnly, false, `${protocol} inside the launcher is an edit session`);
    assert.equal(state.bodyMarked, false);
  }
});

test('a read-only share link stays read-only inside the launcher', () => {
  const state = boot({ markers: ['$:/lithic/read-only'], launcherMode: 'webapp' });
  assert.equal(state.readOnly, true);
});

test('?read-only still asks for reading mode in the launcher', () => {
  const state = boot({
    protocol: 'https:',
    search: '?read-only=true',
    markers: ['$:/lithic/read-only/direct'],
    launcherMode: 'webapp'
  });
  assert.equal(state.readOnly, true);
});

test('a wiki without a marker stays editable when opened directly', () => {
  const state = boot({ protocol: 'file:' });
  assert.equal(state.readOnly, false);
});
