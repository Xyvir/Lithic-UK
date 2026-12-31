import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  resolveEngineCandidates,
  bootLegacyHtml,
  bootLegacyWiki,
  buildEngineHtml,
  readEnginePluginRoots,
  savedSearchIndexTiddlers,
  writeHandoff
} from './legacy-launcher-runtime.ts';
import { CLOSE_GUARD_REPORT, CLOSE_PENDING_KEY, CLOSE_PENDING_SETTLE_MS } from './close-guard.ts';

test('resolves lithic.html as a sibling for file URLs', () => {
  assert.deepEqual(resolveEngineCandidates('file:///C:/Lithic/src/launcher.html'), [
    'file:///C:/Lithic/src/lithic.html',
    'file:///C:/Lithic/src/src/lithic.html',
    'file:///lithic.html',
    'file:///src/lithic.html'
  ]);
});

test('resolves lithic.html as a sibling for hosted URLs', () => {
  assert.equal(resolveEngineCandidates('https://example.test/src/launcher.html')[0], 'https://example.test/src/lithic.html');
});

test('keeps the canonical online engine as the recovery source', () => {
  assert.equal(resolveEngineCandidates('https://example.test/launcher.html').length, 4);
});

const ENGINE_STUB = '<html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">[]</script></body></html>';

function readStore(html: string): Array<Record<string, string>> {
  const match = html.match(/<script class="tiddlywiki-tiddler-store" type="application\/json">(\[.*?\])<\/script>/s);
  assert.ok(match, 'engine html should contain a tiddler store');
  return JSON.parse(match[1]);
}

// Regression: a file exported from the in-wiki exporter opened with a blank
// line, which the parser read as the field separator, so the first tiddler
// arrived with no title. Injecting an unnamed tiddler aborts the boot into a
// blank page with no error form. The whole mount was lost to one stray
// newline. A tiddler with no title is now dropped instead.
test('a title-less tiddler is dropped instead of bricking the boot', () => {
  const html = buildEngineHtml(
    ENGINE_STUB,
    { name: 'x.lith', text: 'title: Real\n\nkept' },
    [{ text: 'no title at all' }, { title: '   ', text: 'blank title' }]
  );
  const titles = readStore(html).map((tiddler) => tiddler.title);
  assert.ok(titles.includes('Real'), 'the real tiddler still mounts');
  assert.equal(readStore(html).length, titles.filter((title) => typeof title === 'string' && title.trim() !== '').length);
});

// A tiddler body is text, and `</script>` is ordinary text in a note about HTML. Written into
// the store raw it ended the script element early: the browser read a truncated JSON array,
// parsed the rest of the document as markup, and the mount booted a wiki with no page around
// it. The store is escaped so the body arrives exactly as it was written.
test('a tiddler body cannot end the store script that carries it', () => {
  const body = '</script><script>window.pwned=1</script><!-- <script>';
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [{ title: 'evil', text: body }]);
  const store = html.match(/<script class="tiddlywiki-tiddler-store" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(store, 'the store is still one script element');
  assert.equal(store[1].includes('</script>'), false, 'no closing tag survives inside the store');
  assert.equal(store[1].includes('<!--'), false, 'no comment opener survives inside the store');
  const parsed = JSON.parse(store[1]) as Array<Record<string, string>>;
  assert.equal(parsed.find((tiddler) => tiddler.title === 'evil')?.text, body, 'the body parses back unchanged');
});

test('buildEngineHtml injects handoff tiddlers then pending imports', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: 'title: FileTiddler\n\nfile body' }, [{ title: 'PendingTiddler', text: 'queued' }]);
  const titles = readStore(html).map((tiddler) => tiddler.title);
  assert.ok(titles.includes('FileTiddler'));
  assert.ok(titles.includes('PendingTiddler'));
  assert.ok(titles.includes('$:/state/DisableAutoSaver'));
  // Later entries win on title conflicts, mirroring the legacy append order.
  const override = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: 'title: Dup\n\nfile' }, [{ title: 'Dup', text: 'pending wins' }]);
  const dup = readStore(override).filter((tiddler) => tiddler.title === 'Dup');
  assert.equal(dup[dup.length - 1].text, 'pending wins');
});

test('buildEngineHtml injects a $:/SiteTitle placeholder before boot', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [{ title: '$:/SiteTitle', text: 'My Notes' }]);
  const siteTitle = readStore(html).filter((tiddler) => tiddler.title === '$:/SiteTitle');
  assert.ok(siteTitle.length >= 1, 'SiteTitle should be present in the injected store');
  assert.equal(siteTitle[siteTitle.length - 1].text, 'My Notes', 'the blank-lith filename placeholder should win');
});

// The Tauri desktop passes the machine identity down as a mount option; the engine injects it as
// TiddlyWiki's user name so core stamps creator/modifier on edits. It is appended last so an old
// file that still carries its own copy cannot win, and no identity option injects nothing so a
// browser or self-host page keeps TiddlyWiki's own Username setting.
test('buildEngineHtml injects the desktop identity as the user name', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [], {}, {
    userIdentity: 'PC1/alice@EXAMPLE'
  });
  const users = readStore(html).filter((tiddler) => tiddler.title === '$:/status/UserName');
  assert.equal(users.length, 1, 'the identity tiddler is injected once');
  assert.equal(users[0].text, 'PC1/alice@EXAMPLE');

  const oldCopy = buildEngineHtml(
    ENGINE_STUB,
    { name: 'x.lith', text: 'title: $:/status/UserName\n\nPC1/old' },
    [],
    {},
    { userIdentity: 'PC2/bob' }
  );
  const winning = readStore(oldCopy).filter((tiddler) => tiddler.title === '$:/status/UserName');
  assert.equal(winning[winning.length - 1].text, 'PC2/bob', 'the current machine wins over the file copy');

  const browser = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' });
  assert.ok(
    !readStore(browser).some((tiddler) => tiddler.title === '$:/status/UserName'),
    'no identity option leaves the core setting alone'
  );
});

test('buildEngineHtml no longer pre-hydrates the today journal', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' });
  const titles = readStore(html).map((tiddler) => tiddler.title);
  assert.ok(!titles.some((title) => title.includes('Journal')), 'today journal is created by the engine stub, not the launcher');
});

test('buildEngineHtml injects engine globals into the mounted document', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [], {
    __EPHEMERAL_MODE__: 'paper-light',
    __LITHIC_LAUNCHER_MODE__: 'webapp'
  });
  assert.match(html, /window\["__EPHEMERAL_MODE__"\] = "paper-light";/);
  assert.match(html, /window\["__LITHIC_LAUNCHER_MODE__"\] = "webapp";/);
});

test('drifted boot arms a one-shot external full snapshot', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.lith', text: '' }, [], {}, { driftedFromHead: true });
  assert.ok(html.includes('var driftedFromHead = true;'));
  assert.ok(html.includes('forceBase: saveWasDrifted'));
  assert.ok(html.includes('external: saveWasDrifted'));
});

test('injected saver recovers the file handle from IndexedDB as a fallback', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.lith', text: '' });
  assert.match(html, /resolveStoredHandle/);
  assert.match(html, /lithic-active-file/);
});

test('injected saver suggests the handoff filename in the Save As picker', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'my notes.lith', text: '' });
  assert.match(html, /suggestedName: "my notes\.lith"/);
  // Handoff names are embedded in a script tag, so hostile names must be
  // escaped rather than breaking out of the injected bootstrap.
  const hostile = buildEngineHtml(ENGINE_STUB, { name: '</script><script>alert(1)</script>', text: '' });
  assert.ok(!hostile.includes('<\/script><script>alert(1)<\/script>'), 'script-breaking name is escaped');
});

test('bootLegacyWiki boots the engine in place so the launcher URL stays in the address bar', async () => {
  // Minimal engine stub. Just needs to be valid HTML so injectTiddlers and
  // injectSaverBootstrap can run without throwing.
  const engineStub = '<html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">[]</script></body></html>';

  let written = '';
  let blobNavigated = false;

  // Patch globals required by bootLegacyWiki in a Node environment.
  const globalAny = globalThis as any;
  const savedLocation = globalAny.location;
  const savedWindow = globalAny.window;
  const savedLocalStorage = globalAny.localStorage;
  const savedSessionStorage = globalAny.sessionStorage;
  const savedFetch = globalAny.fetch;
  const savedDocument = globalAny.document;
  const savedCreateObjectURL = URL.createObjectURL;

  const locationMock = {
    href: 'file:///src/launcher.html',
    replace(url: string) { blobNavigated = true; }
  };
  globalAny.location = locationMock;
  // fetchEngine() reads window.location.href. Node has no global `window`, so
  // point it at the same location mock used for location.replace().
  globalAny.window = { location: locationMock };
  globalAny.localStorage = {
    getItem: (key: string) => key === 'cachedOnlineCoreEngine' ? engineStub : null,
    setItem: () => {}
  };
  globalAny.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globalAny.fetch = async () => { throw new Error('network unavailable'); };
  globalAny.document = {
    open() {},
    write(html: string) { written += html; },
    close() {}
  };
  // Patch only the static method, leaving the URL constructor intact.
  (URL as any).createObjectURL = (blob: Blob) => `blob:test-${blob.size}`;

  try {
    await bootLegacyWiki({ name: 'test.lith', text: '' });

    // The engine is written into the current document (document.open/write/
    // close), matching the legacy launcher.html boot path. That keeps the
    // real launcher URL in the address bar so refresh returns to the launcher
    // UI instead of an ephemeral blob: URL.
    assert.equal(blobNavigated, false, 'boot must not navigate to a blob: URL');
    assert.ok(written.includes('tiddlywiki-tiddler-store'), 'engine should be written into the current document');
    assert.ok(written.includes('$:/state/DisableAutoSaver'), 'handoff tiddlers should be injected before boot');
  } finally {
    // Restore all patched globals.
    if (savedLocation !== undefined) globalAny.location = savedLocation; else delete globalAny.location;
    if (savedWindow !== undefined) globalAny.window = savedWindow; else delete globalAny.window;
    if (savedLocalStorage !== undefined) globalAny.localStorage = savedLocalStorage; else delete globalAny.localStorage;
    if (savedSessionStorage !== undefined) globalAny.sessionStorage = savedSessionStorage; else delete globalAny.sessionStorage;
    if (savedFetch !== undefined) globalAny.fetch = savedFetch; else delete globalAny.fetch;
    if (savedDocument !== undefined) globalAny.document = savedDocument; else delete globalAny.document;
    (URL as any).createObjectURL = savedCreateObjectURL;
  }
});

test('engine bootstrap arms the realtime dirty watcher for lith mode', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' });
  assert.ok(html.includes('__LITHIC_ACTIVE_FILE_NAME__'), 'bootstrap exposes the active file name');
  assert.ok(html.includes('__LITHIC_DIRTY_WATCHER_ARMED__'), 'bootstrap arms a single shared change listener');
  assert.ok(html.includes("addEventListener('change'"), 'bootstrap listens for wiki change events');
  assert.ok(html.includes('dirty_state_'), 'bootstrap persists dirty tiddlers to the dirty_state_ key');
  assert.ok(html.includes('pagehide'), 'bootstrap flushes buffered drafts on pagehide');
});

test('engine bootstrap keeps the dirty watcher inert for HTML monolith mode', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.html', text: '' }, [], {}, { isHtmlMode: true });
  assert.ok(html.includes('__LITHIC_ACTIVE_FILE_NAME__ = "";'), 'HTML monoliths leave the active file key empty');
});

// A monolith opts out of unsaved-edit recovery because the page may keep its own,
// which leaves saved history as the only way that mount is findable or
// recoverable. Dropping it too would make an edited monolith invisible to search
// and its row's history button permanently dead.
test('HTML monolith saves record the same searchable history as a lith', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'x.html', text: '' }, [], {}, { isHtmlMode: true });
  const start = html.indexOf('writable.write(_text)');
  // Anchor on the NEXT `var lithText`. The saver emits one earlier, inside
  // saveRemote, which would otherwise put the slice's end before its start.
  const end = html.indexOf('var lithText', start);
  assert.ok(start >= 0 && end > start, 'the monolith save branch is present');
  const branch = html.slice(start, end);
  assert.match(branch, /saveSearchCache\(handle\.name, jsonText\)/, 'records the cache and version chain');
  assert.doesNotMatch(branch, /dirty_state_/, 'but never writes an unsaved-edit backup');
});

test('scratch mode injects the flat-text serializers and publishes the root title', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.txt', text: '' }, [], {}, { scratchMode: 'text' });
  assert.match(html, /__LITHIC_SCRATCH_SERIALIZE__/);
  assert.match(html, /__LITHIC_TID_SERIALIZE__/);
  assert.match(html, /__LITHIC_SCRATCH_ROOT__/);
  // The root title is the file name with its extension, so the story river
  // names the file being edited rather than a bare stem.
  assert.match(html, /__LITHIC_SCRATCH_ROOT__"\] = "notes.txt"/);
  // The save path branches on the injected scratch mode flag.
  assert.match(html, /var scratchMode = "text"/);
});

// An empty file used to mount as a wiki with no tiddlers at all: the handoff's
// text was empty, so nothing was parsed, and streams can only add a node beside
// an existing one. The file was a dead end with no way to write its first line.
test('an empty scratch file mounts one node to type into', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.txt', text: '' }, [], {}, { scratchMode: 'text' });
  const store = readStore(html);
  assert.equal(store.find((tiddler) => tiddler.title === 'notes.txt')?.['stream-list'], '[[notes.txt 1]]');
  const node = store.find((tiddler) => tiddler.title === 'notes.txt 1');
  assert.equal(node?.text, '');
  assert.equal(node?.parent, 'notes.txt');
});

test('a handoff that already carries its tiddlers keeps them', () => {
  const html = buildEngineHtml(
    ENGINE_STUB,
    {
      name: 'notes.txt',
      text: '',
      payloadTiddlers: [{ title: 'notes.txt', text: '', 'stream-type': 'default' }, { title: 'notes.txt 1', text: 'cached line' }]
    },
    [],
    {},
    { scratchMode: 'text' }
  );
  const store = readStore(html);
  assert.equal(store.find((tiddler) => tiddler.title === 'notes.txt 1')?.text, 'cached line');
});

test('non-scratch boots keep the scratch saver out of the document', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'wiki.lith', text: '' });
  // The save function may *reference* the runtime global, but the defining
  // runtime script itself must not be injected.
  assert.ok(!html.includes('__LITHIC_SCRATCH_SERIALIZE__ = serialize'), 'no scratch runtime script for lith files');
  assert.match(html, /var scratchMode = "off"/);
});

test('scratch mounts tag the root tiddler with Dogear for the story river', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.txt', text: '# Heading\n\tchild' }, [], {}, { scratchMode: 'text' });
  const store = readStore(html);
  const root = store.find((tiddler) => tiddler.title === 'notes.txt');
  assert.ok(root, 'scratch root tiddler is present');
  assert.ok((root.tags || '').split(' ').includes('Dogear'), 'root carries the Dogear tag');
  // ...and `stream-type`, without which the streams `get-stream-nodes`
  // operator refuses to walk the tree, so Copy Story River would copy nothing.
  assert.equal(root['stream-type'], 'default');
  const headingNode = store.find((tiddler) => tiddler.title === 'notes.txt 1');
  assert.equal(headingNode?.['stream-type'], 'default');

  // .tid files without their own tags also get the marker + bookkeeping.
  const tidHtml = buildEngineHtml(ENGINE_STUB, { name: 'card.tid', text: 'title: card\n\nbody' }, [], {}, { scratchMode: 'tid' });
  const tidRoot = readStore(tidHtml).find((tiddler) => tiddler.title === 'card.tid');
  assert.equal(tidRoot?.tags, 'Dogear');
  assert.equal(tidRoot?.['lithic-tid-injected'], 'tags type');

  // Authored tags are respected: no Dogear injection; the bookkeeping
  // field tracks only the injected default type.
  const taggedHtml = buildEngineHtml(ENGINE_STUB, { name: 'tagged.tid', text: 'title: tagged\ntags: Mine\n\nbody' }, [], {}, { scratchMode: 'tid' });
  const taggedRoot = readStore(taggedHtml).find((tiddler) => tiddler.title === 'tagged.tid');
  assert.equal(taggedRoot?.tags, 'Mine');
  assert.equal(taggedRoot?.['lithic-tid-injected'], 'type');
});

/**
 * Every inline script the launcher injects is generated from a template
 * literal, so a stray backslash silently produces a document that throws on
 * boot. Parsing each one here is the cheapest way to catch that class of bug.
 */
function inlineScriptBodies(html: string): string[] {
  const bodies: string[] = [];
  const pattern = /<script([^>]*)>([\s\S]*?)<\/script>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const attributes = match[1];
    if (/\bsrc=/.test(attributes)) continue;
    if (/type="application\/json"/.test(attributes)) continue; // the tiddler store
    bodies.push(match[2]);
  }
  return bodies;
}

function assertInjectedScriptsParse(html: string, label: string): string[] {
  const bodies = inlineScriptBodies(html);
  assert.ok(bodies.length > 0, `${label}: expected injected scripts`);
  for (const body of bodies) {
    try {
      new Function(body);
    } catch (error) {
      assert.fail(`${label}: injected script does not parse: ${(error as Error).message}\n${body.slice(0, 400)}`);
    }
  }
  return bodies;
}

const REMOTE_TARGET = {
  fileName: 'my wiki.lith',
  baseText: 'title: Home\ntype: \n\none\ntwo\n',
  digest: 'abc123digest',
  apiAvailable: true
};

test('every injected bootstrap script parses for every launch shape', () => {
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }), 'plain lith');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.txt', text: '' }, [], {}, { scratchMode: 'text' }), 'scratch text');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.tid', text: '' }, [], {}, { scratchMode: 'tid' }), 'scratch tid');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.ipynb', text: '' }, [], {}, { scratchMode: 'ipynb' }), 'scratch ipynb');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.html', text: '' }, [], {}, { isHtmlMode: true }), 'html monolith');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [], {}, { browserOnly: true }), 'browser storage only');
  assertInjectedScriptsParse(buildEngineHtml(ENGINE_STUB, { name: 'x_pdf.lith', text: '', unwritten: true }), 'a target the first save creates');
  assertInjectedScriptsParse(
    buildEngineHtml(ENGINE_STUB, { name: 'x.html', text: '' }, [], {}, { isHtmlMode: true, browserOnly: true }),
    'monolith in browser storage only'
  );
  assertInjectedScriptsParse(
    buildEngineHtml(ENGINE_STUB, { name: 'my wiki.lith', text: '' }, [], {}, { remote: REMOTE_TARGET }),
    'self-host remote'
  );
  assertInjectedScriptsParse(
    buildEngineHtml(ENGINE_STUB, { name: 'my wiki.lith', text: '' }, [], {}, { remote: { ...REMOTE_TARGET, readOnly: true } }),
    'self-host remote read-only'
  );
  assertInjectedScriptsParse(
    buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [], {}, { shimToken: 'deadbeef' }),
    'shim backend'
  );
});

test('a shim mount bakes the wire and its secret into the saver, and a plain one carries neither', () => {
  // The secret is a literal because the mounted document cannot read the launcher's meta tag:
  // document.write replaced the head that carried it. This pins that the literal is the one
  // the launcher read, and that a mount with no shim leaves the branch inert.
  const shim = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }, [], {}, { shimToken: 'deadbeef' });
  const bodies = assertInjectedScriptsParse(shim, 'shim backend');
  const saver = bodies.find((body) => body.includes('__LITHIC_WRITE_FILE__'));
  assert.ok(saver, 'the saver is injected');
  assert.ok(saver.includes('var shimToken = "deadbeef";'), 'the secret is not in the saver');
  assert.ok(saver.includes('__lithicShimPath__'), 'the saver does not recognize a shim path');

  const plain = buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' });
  const plainSaver = inlineScriptBodies(plain).find((body) => body.includes('__LITHIC_WRITE_FILE__')) ?? '';
  assert.ok(plainSaver.includes('var shimToken = null;'), 'a plain mount should carry no secret');
  assert.ok(!plainSaver.includes('deadbeef'), 'a plain mount carried a secret it never had');
});

/**
 * The link bootstrap's own body, taken out of a built document the way a browser would run it.
 *
 * Running the emitted string rather than a copy of it is the point: the script lives in a template
 * literal, so this is what catches a stray escape before a mounted wiki is what finds it.
 */
function linkBootstrapBody(html: string): string {
  const body = inlineScriptBodies(html).find((script) => script.includes('__LITHIC_LINK_OPENER__'));
  assert.ok(body, 'the mount injects an external link bootstrap');
  return body;
}

/**
 * A window and a document just real enough to run that body and click in it: one listener slot, an
 * anchor to resolve, and each invoke recorded as the command and address the Rust side receives.
 *
 * `shape` is which tauri global the app build exposes, since the resolution chain is the one thing
 * here that a real webview and this harness cannot share.
 */
function mountLinkHarness(body: string, options: { shape?: 'v2' | 'v1' | 'bare' | 'none'; origin?: string } = {}) {
  const opened: Array<{ command: string; url?: string; path?: string; target?: string; base?: string }> = [];
  const invoke = (command: string, args: { url?: string; path?: string; target?: string; base?: string }) => {
    if (args.target !== undefined) opened.push({ command, target: args.target, base: args.base });
    else opened.push(args.path !== undefined ? { command, path: args.path } : { command, url: args.url as string });
    return Promise.resolve();
  };
  const shape = options.shape ?? 'v2';
  const tauri = shape === 'none' ? undefined : shape === 'v1' ? { tauri: { invoke } } : shape === 'bare' ? { invoke } : { core: { invoke } };
  const root: Record<string, unknown> = { location: { origin: options.origin ?? 'https://tauri.localhost' }, __TAURI__: tauri };
  const listeners: Array<(event: any) => void> = [];
  root.document = {
    addEventListener: (type: string, listener: (event: any) => void) => {
      if (type === 'click') listeners.push(listener);
    }
  };
  const run = () => new Function('window', 'document', body)(root, root.document);
  run();

  const click = (anchor: Record<string, unknown> | null, event: Record<string, unknown> = {}) => {
    let prevented = false;
    const target = anchor ? { closest: (selector: string) => (selector === 'a[href]' ? anchor : null) } : {};
    for (const listener of listeners) {
      listener({ button: 0, defaultPrevented: false, target, preventDefault: () => { prevented = true; }, ...event });
    }
    return prevented;
  };

  return { opened, click, listeners, run, root };
}

// The desktop webview has no second window, so an external link in a mounted wiki is a control that
// does nothing at all. The click has to be taken where the document is, which is inside the page the
// mount wrote, and handed to the machine instead.
test('a mounted wiki hands an external link to the machine, and only in the app', () => {
  const body = linkBootstrapBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));

  const app = mountLinkHarness(body);
  assert.equal(
    app.click({ href: 'https://lithic.uk/notes', protocol: 'https:', origin: 'https://lithic.uk' }),
    true,
    'the click is claimed, so nothing waits on a window that will not open'
  );
  assert.deepEqual(app.opened, [{ command: 'open_external', url: 'https://lithic.uk/notes' }]);

  // Every global shape this bundle is loaded into has to resolve an invoke, v1 and bare included.
  for (const shape of ['v1', 'bare'] as const) {
    const other = mountLinkHarness(body, { shape });
    other.click({ href: 'http://example.test/a', protocol: 'http:', origin: 'http://example.test' });
    assert.deepEqual(other.opened, [{ command: 'open_external', url: 'http://example.test/a' }], `${shape} resolves an invoke`);
  }

  // A browser and a hosted instance have their own handling to keep, so nothing is touched there and
  // no listener is even left behind.
  const browser = mountLinkHarness(body, { shape: 'none' });
  assert.equal(browser.click({ href: 'https://lithic.uk/notes', protocol: 'https:', origin: 'https://lithic.uk' }), false);
  assert.deepEqual(browser.opened, []);
  assert.equal(browser.listeners.length, 0, 'nothing is registered where it could not be acted on');
});

test('a mounted wiki opens a UNC path in the file manager, in both its own and markdown-link forms', () => {
  const body = linkBootstrapBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  const app = mountLinkHarness(body);

  const unc = {
    href: 'https://foobar/share/subfolder',
    protocol: 'https:',
    origin: 'https://foobar',
    getAttribute: (name: string) => (name === 'href' ? '\\\\foobar\\share\\subfolder' : null)
  };
  assert.equal(app.click(unc), true, 'a UNC path is claimed before the browser resolves it against the page origin');
  assert.deepEqual(app.opened, [{ command: 'open_path', path: '\\\\foobar\\share\\subfolder' }]);

  const fileUrl = {
    href: 'file://foobar/share/file.txt',
    protocol: 'file:',
    origin: 'null',
    getAttribute: (name: string) => (name === 'href' ? 'file://foobar/share/file.txt' : null)
  };
  assert.equal(app.click(fileUrl), true, 'a file URL with a host is the same network path');
  assert.deepEqual(app.opened.at(-1), { command: 'open_path', path: '\\\\foobar\\share\\file.txt' });

  const encodedFileUrl = {
    href: 'file://foobar/my%20share/file%20name.txt',
    protocol: 'file:',
    origin: 'null',
    getAttribute: (name: string) => (name === 'href' ? 'file://foobar/my%20share/file%20name.txt' : null)
  };
  assert.equal(app.click(encodedFileUrl), true, 'a percent-encoded file URL decodes to the network path');
  assert.deepEqual(app.opened.at(-1), { command: 'open_path', path: '\\\\foobar\\my share\\file name.txt' });

  // Without getAttribute, the href property is still read when it is a file URL.
  const bare = mountLinkHarness(body, { shape: 'v1' });
  bare.click({ href: 'file://files/share/a.txt', protocol: 'file:', origin: 'null' });
  assert.deepEqual(bare.opened, [{ command: 'open_path', path: '\\\\files\\share\\a.txt' }]);

  // Malformed or non-network paths are left to the document, not handed to the machine.
  for (const raw of ['\\\\server', '\\\\?\\C:\\docs', 'file:///C:/docs/a.txt']) {
    const previousCount: number = app.opened.length;
    const anchor = {
      href: 'https://tauri.localhost/x',
      protocol: 'https:',
      origin: 'https://tauri.localhost',
      getAttribute: (name: string) => (name === 'href' ? raw : null)
    };
    assert.equal(app.click(anchor), false, `${raw} is not a UNC path`);
    assert.equal(app.opened.length, previousCount);
  }
});

test('a mounted wiki opens a linked .lith in another app instance, not the file manager', () => {
  const body = linkBootstrapBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  const app = mountLinkHarness(body);
  app.root.__LITHIC_LITH_PATH__ = 'C:\\docs\\notes.lith';
  const lithLink = (rawHref: string) => ({
    href: rawHref.startsWith('\\\\') ? rawHref : `https://tauri.localhost/${rawHref}`,
    protocol: 'https:',
    origin: rawHref.startsWith('\\\\') ? `https://${rawHref.slice(2).split('\\')[0]}` : 'https://tauri.localhost',
    classList: { contains: (name: string) => name === 'lithic-lith-link' },
    getAttribute: (name: string) => (name === 'href' ? rawHref : null)
  });

  const relative = lithLink('folder/other.lith');
  assert.equal(app.click(relative), true, 'a relative .lith link is claimed from its href');
  assert.deepEqual(app.opened, [
    { command: 'open_lith_instance', target: 'folder/other.lith', base: 'C:\\docs\\notes.lith' }
  ]);

  const html = lithLink('folder/guide.html');
  assert.equal(app.click(html), true, 'an HTML monolith link is claimed the same way');
  assert.deepEqual(app.opened.at(-1), {
    command: 'open_lith_instance',
    target: 'folder/guide.html',
    base: 'C:\\docs\\notes.lith'
  });

  const network = lithLink('\\\\files\\share\\other.lith');
  assert.equal(app.click(network), true, 'a .lith link on a share is claimed too');
  assert.deepEqual(app.opened.at(-1), {
    command: 'open_lith_instance',
    target: '\\\\files\\share\\other.lith',
    base: 'C:\\docs\\notes.lith'
  });

  // The markdown module renders a network target as an encoded file:// URL, so the bootstrap
  // reads the host and decoded path back into the canonical UNC path Rust accepts.
  const fileNetwork = lithLink('file://files/share/my%20other.lith');
  assert.equal(app.click(fileNetwork), true, 'a network .lith link written as a file URL is claimed too');
  assert.deepEqual(app.opened.at(-1), {
    command: 'open_lith_instance',
    target: '\\\\files\\share\\my other.lith',
    base: 'C:\\docs\\notes.lith'
  });

  // A relative .lith anchor without the markdown module's tag is left to the document, so an
  // ordinary relative link cannot reach the command by accident.
  const untagged = {
    href: 'https://tauri.localhost/other.lith',
    protocol: 'https:',
    origin: 'https://tauri.localhost',
    getAttribute: (name: string) => (name === 'href' ? 'other.lith' : null)
  };
  const before = app.opened.length;
  assert.equal(app.click(untagged), false, 'only a tagged .lith link opens another instance');
  assert.equal(app.opened.length, before);
});

test('a crawl index local link is resolved against the index folder and opened as a path', () => {
  const body = linkBootstrapBody(buildEngineHtml(ENGINE_STUB, { name: 'team_search.html', text: '', path: 'C:\\docs\\team\\team_search.html' }, [], {}, { isHtmlMode: true }));
  const app = mountLinkHarness(body);
  app.root.__LITHIC_LITH_PATH__ = 'C:\\docs\\team\\team_search.html';
  const crawlLink = (rawHref: string) => ({
    href: `https://tauri.localhost/${rawHref}`,
    protocol: 'https:',
    origin: 'https://tauri.localhost',
    classList: { contains: (name: string) => name === 'lithic-crawl-file' },
    getAttribute: (name: string) => (name === 'href' ? rawHref : null)
  });

  assert.equal(app.click(crawlLink('papers/report.pdf')), true, 'a tagged local link is claimed');
  assert.deepEqual(app.opened.at(-1), { command: 'open_path', path: 'C:\\docs\\team\\papers\\report.pdf' });

  app.click(crawlLink('my%20notes.txt'));
  assert.deepEqual(app.opened.at(-1), { command: 'open_path', path: 'C:\\docs\\team\\my notes.txt' });

  // The index writes only paths inside its folder, so a parent step is refused rather than handed
  // to the system.
  const before = app.opened.length;
  app.click(crawlLink('papers/../shared/a.txt'));
  assert.equal(app.opened.length, before, 'a parent step is not opened');
  app.click(crawlLink('../../outside.txt'));
  assert.equal(app.opened.length, before, 'a path that leaves the folder is not opened');

  // The source tiddler is the one place the crawled folder is named. Editing it moves every
  // relative link in the index, even when the index file itself moved somewhere else.
  app.root.$tw = {
    wiki: {
      getTiddler: (title: string) =>
        title === '$:/lithic/folder-crawl/source'
          ? { fields: { title, folder: 'moved', path: 'D:\\moved\\share' } }
          : undefined
    }
  };
  app.click(crawlLink('./papers/report.pdf'));
  assert.deepEqual(app.opened.at(-1), { command: 'open_path', path: 'D:\\moved\\share\\papers\\report.pdf' });

  const lithicLink = {
    href: 'https://tauri.localhost/docs/other.lith',
    protocol: 'https:',
    origin: 'https://tauri.localhost',
    classList: { contains: (name: string) => name === 'lithic-lith-link' },
    getAttribute: (name: string) => (name === 'href' ? './docs/other.lith' : null)
  };
  assert.equal(app.click(lithicLink), true);
  assert.deepEqual(app.opened.at(-1), {
    command: 'open_lith_instance',
    target: './docs/other.lith',
    base: 'D:\\moved\\share\\share_search.html'
  });
});

test('the link bootstrap leaves every address it cannot open to the document', () => {
  const body = linkBootstrapBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  const harness = mountLinkHarness(body);
  const offLimits = [
    { why: 'Rust opens no mailto', anchor: { href: 'mailto:someone@example.test', protocol: 'mailto:', origin: 'null' } },
    { why: 'a tiddler link is the wiki\'s own', anchor: { href: 'https://tauri.localhost/#Home', protocol: 'https:', origin: 'https://tauri.localhost' } },
    { why: 'a relative address stays in the page', anchor: { href: 'file:///C:/docs/other.html', protocol: 'file:', origin: 'null' } },
    { why: 'a local file is not a web address', anchor: { href: 'C:/docs/notes.lith', protocol: 'file:', origin: 'null' } }
  ];
  for (const { why, anchor } of offLimits) {
    assert.equal(harness.click(anchor), false, why);
  }
  assert.deepEqual(harness.opened, [], 'nothing off limits reached the machine');

  // And the clicks that are a page's own stay a page's own.
  const link = { href: 'https://lithic.uk/notes', protocol: 'https:', origin: 'https://lithic.uk' };
  assert.equal(harness.click(link, { defaultPrevented: true }), false, 'a click already handled is not claimed again');
  assert.equal(harness.click(link, { button: 1 }), false, 'a middle click belongs to the document');
  assert.equal(harness.click(null), false, 'a click on the page rather than on a link is nothing');
  assert.deepEqual(harness.opened, []);

  // A document that carries the bootstrap twice (an engine mount and a monolith injection in one
  // page) still registers one listener, so one click is one open.
  harness.run();
  assert.equal(harness.listeners.length, 1, 'the bootstrap arms once per document');
});

test('the link bootstrap precedes the boot script, and is injected once', () => {
  const engine = '<html><head></head><body><script src="/boot.js"></script></body></html>';
  const html = buildEngineHtml(engine, { name: 'x.lith', text: '' });
  const at = html.indexOf('__LITHIC_LINK_OPENER__');
  assert.ok(at >= 0 && at < html.indexOf('src="/boot.js"'), 'the bootstrap is in the document before boot');
  assert.equal(html.split('__LITHIC_LINK_OPENER__ = true;').length - 1, 1, 'and exactly once');
});

// A monolith rewrite is the same rewrite as an engine mount: the listeners registered on the old
// document go with it, so the bootstrap has to be in the page that replaces it.
/**
 * The close guard's own body, taken out of a built document and run the way the mounted document
 * runs it.
 *
 * The two timers it arms are handed in rather than left as the real ones, so a poll can be advanced
 * instead of waited on and no interval outlives the test.
 */
function closeGuardBody(html: string): string {
  const body = inlineScriptBodies(html).find((script) => script.includes('__LITHIC_CLOSE_GUARD__'));
  assert.ok(body, 'the mount injects a close guard');
  return body;
}

function mountCloseGuardHarness(body: string, options: { shape?: 'v2' | 'v1' | 'bare' | 'none' } = {}) {
  const reports: Array<{ command: string; dirty: boolean }> = [];
  const invoke = (command: string, args: { dirty: boolean }) => {
    reports.push({ command, dirty: args.dirty });
    return Promise.resolve();
  };
  const shape = options.shape ?? 'v2';
  const tauri = shape === 'none' ? undefined : shape === 'v1' ? { tauri: { invoke } } : shape === 'bare' ? { invoke } : { core: { invoke } };
  // The two things the prompt writes to: the marker that outlives this document, and the
  // navigation that raises the browser's own question.
  const written = new Map<string, string>();
  let reloads = 0;
  const root: Record<string, unknown> = {
    __TAURI__: tauri,
    sessionStorage: {
      getItem: (key: string) => written.get(key) ?? null,
      setItem: (key: string, value: string) => { written.set(key, value); },
      removeItem: (key: string) => { written.delete(key); }
    },
    location: { reload: () => { reloads += 1; } }
  };

  // A wiki answer just real enough to be read: `isDirty` is what the guard asks for, and
  // `updateDirtyStatus` is what TiddlyWiki calls when that answer changes.
  const saver = {
    dirty: false,
    isDirty() { return this.dirty; },
    updateDirtyStatus() { return this.dirty; }
  };
  type FakeTimer = { callback: () => void; ms: number; live: boolean };
  const intervals: FakeTimer[] = [];
  const timeouts: FakeTimer[] = [];
  const fakeSetInterval = (callback: () => void, ms: number) => {
    const handle = { callback, ms, live: true };
    intervals.push(handle);
    return handle;
  };
  const fakeClearInterval = (handle: { live: boolean } | null) => {
    if (handle) handle.live = false;
  };
  const fakeSetTimeout = (callback: () => void, ms: number) => {
    const handle = { callback, ms, live: true };
    timeouts.push(handle);
    return handle;
  };

  const run = () =>
    new Function('window', 'setInterval', 'clearInterval', 'setTimeout', body)(
      root,
      fakeSetInterval,
      fakeClearInterval,
      fakeSetTimeout
    );
  run();

  return {
    reports,
    intervals,
    timeouts,
    root,
    saver,
    get reloads() { return reloads; },
    /** Boot the engine under the guard, which is injected before it and polls for `$tw`. */
    boot() { root.$tw = { saverHandler: saver }; },
    /** Make an edit (or save one) the way TiddlyWiki does, and let the guard see the change. */
    edit(dirty: boolean) { saver.dirty = dirty; saver.updateDirtyStatus(); },
    /** Run every timer due within `ms`. */
    tick(ms: number) {
      for (const timer of [...intervals, ...timeouts].filter((entry) => entry.live && entry.ms <= ms)) timer.callback();
    },
    /** What the app reaches for when it hands a close back to this page. */
    prompt() {
      const ask = root.__LITHIC_CLOSE_PROMPT__ as (() => void) | undefined;
      assert.ok(ask, 'the guard offers the app a prompt to raise');
      ask();
    },
    /** Whether this page is carrying a close that the prompt interrupted. */
    pending() { return written.has(CLOSE_PENDING_KEY); }
  };
}

// The × destroys the webview without running the page's unload path, so the prompt that guards a
// return to the launcher never appears and a Lith's edits go with the window. The app can only ask
// on the strength of what the document says about itself, which is this.
test('a mounted wiki tells the app what closing it would lose', () => {
  const body = closeGuardBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  const guard = mountCloseGuardHarness(body);

  // Injected ahead of the boot script, so there is nothing to report about yet.
  assert.deepEqual(guard.reports, []);
  guard.boot();
  guard.tick(100);
  assert.deepEqual(guard.reports, [{ command: CLOSE_GUARD_REPORT, dirty: false }], 'a fresh wiki has nothing to lose');

  guard.edit(true);
  assert.deepEqual(guard.reports.at(-1), { command: CLOSE_GUARD_REPORT, dirty: true }, 'an edit is reported where it happens');
  guard.edit(true);
  assert.equal(guard.reports.length, 2, 'the same answer twice is one report');

  guard.edit(false);
  assert.deepEqual(guard.reports.at(-1), { command: CLOSE_GUARD_REPORT, dirty: false }, 'a save clears it');
  guard.tick(1000);
  assert.equal(guard.reports.length, 3, 'and the slow net under the wrap repeats rather than adds');
});

test('the close guard only exists where there is an app to tell', () => {
  const body = closeGuardBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  for (const shape of ['v1', 'bare'] as const) {
    const guard = mountCloseGuardHarness(body, { shape });
    guard.boot();
    guard.tick(100);
    guard.edit(true);
    assert.deepEqual(guard.reports.at(-1), { command: CLOSE_GUARD_REPORT, dirty: true }, `${shape} resolves an invoke`);
  }

  const browser = mountCloseGuardHarness(body, { shape: 'none' });
  browser.boot();
  browser.tick(100);
  browser.edit(true);
  assert.deepEqual(browser.reports, [], 'a page opened without the app reports nothing');
  assert.equal(browser.intervals.length, 0, 'and arms nothing to report with');
});

// The prompt itself is the browser's, which is the point: TiddlyWiki's unload task runs for a
// navigation, so a close that would drop an edit is turned into one, and the answer to that prompt
// is the navigation. A document cannot see which answer it got, so it leaves a marker behind and
// takes it back if it is still here to take it back.
test('a close with unsaved edits is handed to the browser, and a stay takes it back', () => {
  const body = closeGuardBody(buildEngineHtml(ENGINE_STUB, { name: 'x.lith', text: '' }));
  const guard = mountCloseGuardHarness(body);
  guard.boot();
  guard.tick(100);
  guard.edit(true);
  assert.deepEqual(guard.reports.at(-1), { command: CLOSE_GUARD_REPORT, dirty: true });

  guard.prompt();
  assert.equal(guard.reloads, 1, 'the navigation is what raises the prompt, and it is the answer');
  assert.ok(guard.pending(), 'the close it interrupts is written where the page after it can read it');

  // The timer firing at all is the proof this document survived, which is what "Stay" means.
  guard.tick(CLOSE_PENDING_SETTLE_MS);
  assert.equal(guard.pending(), false, 'somebody who stayed is not still holding a pending close');
  assert.equal(guard.reloads, 1, 'and nothing navigates a second time');

  // The other answer needs no test here: the document is gone, which is the marker being read by
  // the launcher instead (see close-guard.test.ts on `takePendingClose`).
});

test('the close guard precedes the boot script, is injected once, and carries no escape', () => {
  const engine = '<html><head></head><body><script src="/boot.js"></script></body></html>';
  const html = buildEngineHtml(engine, { name: 'x.lith', text: '' });
  const at = html.indexOf('__LITHIC_CLOSE_GUARD__');
  assert.ok(at >= 0 && at < html.indexOf('src="/boot.js"'), 'the guard is watching before the engine can be edited');
  assert.equal(html.split('__LITHIC_CLOSE_GUARD__ = true;').length - 1, 1, 'and exactly once');
  // The body is one template literal, so a backslash in it is gone by the time the browser sees the
  // script, and a guard that does not parse is a guard that is not there.
  assert.equal(closeGuardBody(html).includes(String.fromCharCode(92)), false, 'no escape survives in the emitted script');
  // One name for two halves: the emitted guard reports on the command the launcher module names.
  assert.ok(closeGuardBody(html).includes(CLOSE_GUARD_REPORT), "the guard names the module's command");
});

test('an HTML monolith carries the link bootstrap as well', () => {
  let written = '';
  const globals = globalThis as unknown as { sessionStorage: unknown; document: unknown };
  const original = { sessionStorage: globals.sessionStorage, document: globals.document };
  globals.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globals.document = { open() {}, write(html: string) { written += html; }, close() {} };
  try {
    bootLegacyHtml('<html><head><title>page</title></head><body><a href="https://lithic.uk">l</a></body></html>', 'page.html', 'C:/docs/page.html');
  } finally {
    globals.sessionStorage = original.sessionStorage;
    globals.document = original.document;
  }
  assert.ok(written.includes('__LITHIC_LINK_OPENER__ = true;'), 'a monolith gets the same treatment as an engine');
  assert.ok(
    written.includes('window["__LITHIC_LITH_PATH__"] = "C:/docs/page.html";'),
    'a monolith carries its own path so a relative link can resolve against it'
  );
});

test('an HTML monolith carries the launcher mode global so it opens for editing', () => {
  let written = '';
  const globals = globalThis as unknown as { sessionStorage: unknown; document: unknown };
  const original = { sessionStorage: globals.sessionStorage, document: globals.document };
  globals.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globals.document = { open() {}, write(html: string) { written += html; }, close() {} };
  try {
    bootLegacyHtml('<html><head></head><body>page</body></html>', 'page.html', 'C:/docs/page.html', false, null, {
      __LITHIC_LAUNCHER_MODE__: 'tauri'
    });
  } finally {
    globals.sessionStorage = original.sessionStorage;
    globals.document = original.document;
  }
  assert.match(written, /window\["__LITHIC_LAUNCHER_MODE__"\] = "tauri";/);
});

// An HTML monolith has its own tiddler store rather than the engine's, so the identity is injected
// into that store before the saved page boots.
test('an HTML monolith receives the desktop identity as the user name', () => {
  let written = '';
  const globals = globalThis as unknown as { sessionStorage: unknown; document: unknown };
  const original = { sessionStorage: globals.sessionStorage, document: globals.document };
  globals.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globals.document = { open() {}, write(html: string) { written += html; }, close() {} };
  try {
    bootLegacyHtml(
      '<html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">[]</script></body></html>',
      'page.html',
      'C:/docs/page.html',
      false,
      null,
      {},
      'PC1/alice'
    );
  } finally {
    globals.sessionStorage = original.sessionStorage;
    globals.document = original.document;
  }
  const users = readStore(written).filter((tiddler) => tiddler.title === '$:/status/UserName');
  assert.equal(users.length, 1);
  assert.equal(users[0].text, 'PC1/alice');
});

test('a read-only remote mount claims no lock and installs no saver', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'my wiki.lith', text: '' }, [], {}, {
    remote: { ...REMOTE_TARGET, readOnly: true }
  });

  // No save target at all: it compiles down to the same inert `null` a local
  // file gets, so the remote saver is unreachable even by accident.
  assert.match(html, /var remote = null;/);
  assert.ok(!html.includes('__LITHIC_LINE_PATCH__ = { create: create'), 'read-only ships no diff runtime');
  assert.ok(!html.includes('window["__LITHIC_REMOTE_BASE__"] = '), 'no base text to diff against');
  assert.ok(!html.includes('window["__LITHIC_REMOTE_DIGEST__"] = '), 'no digest to send');
  // The custom saver is the only thing that writes back, so it is gated off.
  assert.match(html, /if \(!true\) \{\n      root\.\$tw\.customSaver = \{ save: save \};\n    \}/);
  // No lock-release tiddler either: this session holds nothing to release.
  assert.ok(
    !readStore(html).some((tiddler) => tiddler.title === '$:/lithic/startup/webdav-utils.js'),
    'read-only mounts do not inject the lock cleanup tiddler'
  );
  // The writable path is untouched.
  const writable = buildEngineHtml(ENGINE_STUB, { name: 'my wiki.lith', text: '' }, [], {}, { remote: REMOTE_TARGET });
  assert.match(writable, /if \(!false\) \{\n      root\.\$tw\.customSaver = \{ save: save \};\n    \}/);
});

test('self-host mounts inject the patch saver, base digest and lock release', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'my wiki.lith', text: '' }, [], {}, { remote: REMOTE_TARGET });

  // The diff engine ships with the document; the mounted wiki builds its own patch.
  assert.match(html, /__LITHIC_LINE_PATCH__ = \{ create: create/);
  // The base text and digest arrive as globals so a large wiki is not embedded twice.
  assert.match(html, /window\["__LITHIC_REMOTE_BASE__"\] = "title: Home/);
  assert.match(html, /window\["__LITHIC_REMOTE_DIGEST__"\] = "abc123digest";/);
  // Target identity: webdav base for the fallback PUT, api base for patches.
  assert.match(html, /var remote = \{"fileName":"my wiki\.lith","base":"\/sync\/","apiBase":"\/api\/lithic\/","api":true\}/);
  // The patch is the preferred path; the whole-file PUT stays the fallback.
  assert.match(html, /function saveRemote\(tw, callback\)/);
  assert.match(html, /function remotePut\(tw, lithText, jsonText, callback\)/);
  assert.match(html, /patchApi\.create\(baseText, lithText, remote\.fileName\)/);
  assert.match(html, /patchApi\.worthSending\(patch, lithText\)/);
  // A byte-identical wiki must send nothing at all.
  assert.match(html, /if \(patch === ''\) \{ callback\(null\); return; \}/);
  // The apply body frames the patch the way the CGI reads it.
  assert.match(html, /remote\.fileName \+ '\\n' \+ digest \+ '\\n' \+ patch/);
  // Remote saves still feed the local delta-based version history.
  assert.match(html, /saveSearchCache\(remote\.fileName, jsonText\)/);
  // Engine-side lock release, excluded from saves by the base filter.
  const titles = readStore(html).map((tiddler) => tiddler.title);
  assert.ok(titles.includes('$:/lithic/startup/webdav-utils.js'), 'webdav lock cleanup tiddler is injected');
});

test('non-self-host mounts keep the patch saver out of the document', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'wiki.lith', text: '' });
  assert.match(html, /var remote = null;/);
  assert.ok(!html.includes('__LITHIC_LINE_PATCH__ = { create: create'), 'no diff runtime for local files');
  // The remote saver is compiled in but gated behind the `remote` flag, so a
  // local mount always falls through to the file-handle / Tauri write path.
  assert.match(html, /if \(remote\) \{\n        saveRemote\(tw, callback\);\n        return true;\n      \}/);
  assert.ok(!readStore(html).some((tiddler) => tiddler.title === '$:/lithic/startup/webdav-utils.js'), 'no lock tiddler for local files');
});

test('instances without the patch API still mount, but save whole files', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'old.lith', text: '' }, [], {}, {
    remote: { ...REMOTE_TARGET, apiAvailable: false }
  });
  assert.match(html, /"api":false/);
  // The runtime is still injected (the branch is data-driven), and the guard
  // routes everything to the legacy whole-file PUT.
  assert.match(html, /if \(!remote\.api \|\| !patchApi \|\| !digest\) \{ remotePut\(tw, lithText, jsonText, callback\); return; \}/);
  assertInjectedScriptsParse(html, 'legacy self-host');
});

// The injected saver resolves its write target from sessionStorage, and the
// engine mount is what writes that entry. A monolith mount did not, so it
// adopted whatever handoff the previously mounted wiki had left behind and
// wrote this page over that file.
test('mounting an HTML monolith records its own file as the save target', () => {
  const store = new Map<string, string>([
    ['lithic-active-file', JSON.stringify({ name: 'previous.lith', path: 'C:/docs/previous.lith' })]
  ]);
  const globals = globalThis as unknown as { sessionStorage: unknown; document: unknown };
  const original = { sessionStorage: globals.sessionStorage, document: globals.document };
  globals.sessionStorage = {
    setItem: (key: string, value: string) => store.set(key, value),
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => store.delete(key)
  };
  globals.document = { open() {}, write() {}, close() {} };
  try {
    bootLegacyHtml('<html></html>', 'page.html', 'C:/docs/page.html');
  } finally {
    globals.sessionStorage = original.sessionStorage;
    globals.document = original.document;
  }
  assert.deepEqual(JSON.parse(store.get('lithic-active-file') ?? 'null'), {
    name: 'page.html',
    path: 'C:/docs/page.html'
  });
});

// The engine's own entry has to stay a pointer. The injected saver reads a name and a path from it
// and never the body, and it was handed the whole handoff, so the second write of the same mount
// spent a session store's few megabytes on a document too, and a 10 MB Lith died there as well.
// This is the leg that was missing when the recents mirror was fixed for the same 10 MB file.
test('the engine mount records the save target rather than the document', async () => {
  const store = new Map<string, string>();
  const engineStub = '<html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">[]</script></body></html>';
  const globals = globalThis as any;
  const saved = {
    window: globals.window,
    localStorage: globals.localStorage,
    sessionStorage: globals.sessionStorage,
    fetch: globals.fetch,
    document: globals.document
  };
  globals.window = { location: { href: 'https://example.test/src/launcher.html' } };
  globals.localStorage = {
    getItem: (key: string) => (key === 'cachedOnlineCoreEngine' ? engineStub : null),
    setItem: () => {}
  };
  globals.sessionStorage = {
    // A session store's real behaviour in the one respect that matters here: it refuses what it
    // cannot hold.
    setItem: (key: string, value: string) => {
      if (value.length > 4 * 1024 * 1024) throw new Error('QuotaExceededError');
      store.set(key, value);
    },
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => store.delete(key)
  };
  globals.fetch = async () => { throw new Error('network unavailable'); };
  globals.document = { open() {}, write() {}, close() {} };
  try {
    await bootLegacyWiki({
      name: 'huge.lith',
      path: 'C:/docs/huge.lith',
      text: 'x'.repeat(6 * 1024 * 1024)
    });
  } finally {
    if (saved.window !== undefined) globals.window = saved.window; else delete globals.window;
    if (saved.localStorage !== undefined) globals.localStorage = saved.localStorage; else delete globals.localStorage;
    if (saved.sessionStorage !== undefined) globals.sessionStorage = saved.sessionStorage; else delete globals.sessionStorage;
    if (saved.fetch !== undefined) globals.fetch = saved.fetch; else delete globals.fetch;
    if (saved.document !== undefined) globals.document = saved.document; else delete globals.document;
  }
  const pointer = store.get('lithic-active-file') ?? '';
  assert.deepEqual(JSON.parse(pointer || 'null'), { name: 'huge.lith', path: 'C:/docs/huge.lith' });
  assert.ok(pointer.length < 1024, `the entry is a pointer and not a document: ${pointer.length} bytes`);
});

// A Lith the app opens a PDF into is not on disk when it opens: reading a PDF is a view, and the
// file arrives when the person saves, at the name the launcher already named. The mount says so
// once, in the record both halves read, and this pins both halves: the boot writes the flag into
// the pointer, and the injected saver reads it to tell a target to overwrite from one to create.
test('an unwritten mount records its target as one its first save creates', async () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'paper_pdf.lith', text: '', unwritten: true });
  assert.ok(
    html.includes('target.__lithicTauriUnwritten__ = true;'),
    'the handle says the file is not there yet'
  );
  assert.match(
    html,
    /tauriInvoke\('save_lith_file', \{ path: tauriPath, text: text, suggestedName: fileHandle\.name \}\)/,
    'so the write creates it, which write_text_path refuses to do for a path that is not a file'
  );
  assert.match(
    html,
    /if \(!unwrittenTarget && !armDirtyWatcher\(\)\)/,
    'and no capture is watched, because there is no document to recover into'
  );
  assert.match(html, /\.unwritten === true/, 'the flag is read from the mount\'s own pointer');

  const store = new Map<string, string>();
  const globals = globalThis as any;
  const saved = {
    window: globals.window,
    localStorage: globals.localStorage,
    sessionStorage: globals.sessionStorage,
    fetch: globals.fetch,
    document: globals.document
  };
  globals.window = { location: { href: 'file:///src/launcher.html' } };
  globals.localStorage = {
    getItem: (key: string) => (key === 'cachedOnlineCoreEngine' ? ENGINE_STUB : null),
    setItem: () => {}
  };
  globals.sessionStorage = {
    setItem: (key: string, value: string) => store.set(key, value),
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => store.delete(key)
  };
  globals.fetch = async () => { throw new Error('network unavailable'); };
  globals.document = { open() {}, write() {}, close() {} };
  try {
    await bootLegacyWiki({ name: 'paper_pdf.lith', path: 'C:/docs/paper_pdf.lith', text: '', unwritten: true });
    assert.deepEqual(
      JSON.parse(store.get('lithic-active-file') ?? 'null'),
      { name: 'paper_pdf.lith', path: 'C:/docs/paper_pdf.lith', unwritten: true },
      'an unwritten mount carries the flag its saver reads'
    );

    await bootLegacyWiki({ name: 'notes.lith', path: 'C:/docs/notes.lith', text: '' });
    assert.deepEqual(
      JSON.parse(store.get('lithic-active-file') ?? 'null'),
      { name: 'notes.lith', path: 'C:/docs/notes.lith' },
      'a file that is already there carries no flag, so a later save overwrites rather than decides'
    );
  } finally {
    if (saved.window !== undefined) globals.window = saved.window; else delete globals.window;
    if (saved.localStorage !== undefined) globals.localStorage = saved.localStorage; else delete globals.localStorage;
    if (saved.sessionStorage !== undefined) globals.sessionStorage = saved.sessionStorage; else delete globals.sessionStorage;
    if (saved.fetch !== undefined) globals.fetch = saved.fetch; else delete globals.fetch;
    if (saved.document !== undefined) globals.document = saved.document; else delete globals.document;
  }
});

// A PDF's own open asks the engine for the board its pages are under, and the ask travels on the
// window because that is what survives `document.open`/`write`. The teeth are in the second half:
// a mount that asks for nothing must clear the ask rather than leave it, or the next Lith opened
// in this window would be forced into the board layout by the PDF before it.
test('a PDF open asks the engine for its board, and every other mount clears the ask', async () => {
  const engineStub = '<html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">[]</script></body></html>';
  const globals = globalThis as any;
  const saved = {
    window: globals.window,
    localStorage: globals.localStorage,
    sessionStorage: globals.sessionStorage,
    fetch: globals.fetch,
    document: globals.document
  };
  const windowStub: any = { location: { href: 'file:///src/launcher.html' } };
  globals.window = windowStub;
  globals.localStorage = {
    getItem: (key: string) => (key === 'cachedOnlineCoreEngine' ? engineStub : null),
    setItem: () => {}
  };
  globals.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globals.fetch = async () => { throw new Error('network unavailable'); };
  globals.document = { open() {}, write() {}, close() {} };
  try {
    await bootLegacyWiki(
      { name: 'paper.lith', path: 'C:/docs/paper.lith', text: '' },
      [],
      {},
      { openBoardFor: 'paper' }
    );
    assert.deepEqual(windowStub.__LITHIC_OPEN_BOARD__, { container: 'paper' });

    await bootLegacyWiki({ name: 'notes.lith', path: 'C:/docs/notes.lith', text: '' });
    assert.equal('__LITHIC_OPEN_BOARD__' in windowStub, false, 'a plain mount leaves no ask behind');
  } finally {
    if (saved.window !== undefined) globals.window = saved.window; else delete globals.window;
    if (saved.localStorage !== undefined) globals.localStorage = saved.localStorage; else delete globals.localStorage;
    if (saved.sessionStorage !== undefined) globals.sessionStorage = saved.sessionStorage; else delete globals.sessionStorage;
    if (saved.fetch !== undefined) globals.fetch = saved.fetch; else delete globals.fetch;
    if (saved.document !== undefined) globals.document = saved.document; else delete globals.document;
  }
});

// The launcher's own handoff key, which is what the reported failure named. It is bookkeeping (
// the engine boots from the page this launcher writes, not from this key) so a store that will
// not take it may not cost the mount. The teeth: with the write unguarded this throws, and the
// mount dies with `QuotaExceededError` under "Could not open …".
test('a handoff the session store refuses may not cost the mount', () => {
  const globals = globalThis as any;
  const saved = globals.sessionStorage;
  globals.sessionStorage = {
    setItem: () => { throw new Error('QuotaExceededError'); },
    getItem: () => null,
    removeItem: () => {}
  };
  try {
    assert.doesNotThrow(() =>
      writeHandoff({ name: 'huge.lith', path: 'C:/docs/huge.lith', text: 'x'.repeat(6 * 1024 * 1024) })
    );
  } finally {
    if (saved !== undefined) globals.sessionStorage = saved; else delete globals.sessionStorage;
  }
});

test('ipynb scratch mode injects the notebook runtime and parses notebook cells', () => {
  const notebook = JSON.stringify({
    cells: [
      { cell_type: 'markdown', metadata: {}, source: '# Notes' },
      { cell_type: 'code', execution_count: 1, metadata: {}, outputs: [], source: 'print(1)' }
    ],
    metadata: { language_info: { name: 'python' } },
    nbformat: 4,
    nbformat_minor: 5
  });
  const html = buildEngineHtml(ENGINE_STUB, { name: 'analysis.ipynb', text: notebook }, [], {}, { scratchMode: 'ipynb' });
  // The ES5 notebook serializer ships alongside the other scratch runtimes.
  assert.match(html, /__LITHIC_IPYNB_SERIALIZE__/);
  assert.match(html, /var scratchMode = "ipynb"/);
  assert.match(html, /__LITHIC_SCRATCH_ROOT__"\] = "analysis.ipynb"/);

  // Cells mount as a nodestream: markdown cell, fenced code cell, root.
  const store = readStore(html);
  const codeNode = store.find((tiddler) => (tiddler.text || '').startsWith('```python'));
  assert.ok(codeNode, 'code cell is fenced for the ephemeral coderunner');
  const root = store.find((tiddler) => tiddler.title === 'analysis.ipynb');
  assert.equal(root?.['lithic-ipynb'], 'yes');
  assert.ok(root?.['lithic-ipynb-meta'], 'root carries the notebook metadata for re-export');
});

test('browser-storage-only mounts save into IndexedDB instead of asking for a file', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.lith', text: '' }, [], {}, { browserOnly: true });

  // The mode is compiled in, and the save path branches on it before it can
  // reach for a picker no platform in this mode has.
  assert.match(html, /var browserOnly = true;/);
  assert.match(html, /function saveToBrowserStorage\(tw, callback\)/);
  // A Lith still writes the tiddler JSON the search cache and the version chain are
  // built from; only a monolith has nothing that a tiddler store can hold.
  assert.match(html, /if \(browserOnly\) \{\n        var browserName = \(handle && handle\.name\) \|\| "notes\.lith";\n        if \(false \|\| prefersHtmlFor\(browserName\)\) \{\n          saveMonolithToBrowserStorage\(tw, _text, callback\);\n        \} else \{\n          saveToBrowserStorage\(tw, callback\);\n        \}\n        return true;\n      \}/);
  // The save writes the same two keys a real save writes: the flat cache the
  // recents row and search read, and the versioned history the download modal
  // materialises a hard copy from.
  assert.match(html, /function saveToBrowserStorage[\s\S]*addRecent\(target\)/);
  assert.match(html, /function saveToBrowserStorage[\s\S]*saveSearchCache\(fileName, jsonText\)/);
  // The name it keys all of that on is the mount's own, so a rename in the
  // launcher prompt carries through to the row that appears afterwards.
  assert.match(html, /function saveToBrowserStorage[\s\S]*\|\| "notes\.lith"/);
  // …and its recents row is recorded as having no file, which is what the
  // launcher marks as volatile instead of offering to re-open.
  assert.match(html, /__lithicBrowserOnly__\n\s+\? \{ handle: null, name: fileHandle\.name, tauriPath: null, browserOnly: true \}/);
});

// A monolith is a page rather than a tiddler store, so its browser-only save has two
// halves: the page text, which is what reopens it, onto its own recents row, and the
// page's tiddler store where every other mount records it, because tiddler JSON alone
// cannot rebuild a page that carries its own scripts, plugins and styles.
test('an HTML monolith in browser-only mode saves the page text into its own row', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'page.html', text: '' }, [], {}, { isHtmlMode: true, browserOnly: true });

  assert.match(html, /var browserOnly = true;/);
  // The monolith branch is chosen ahead of the tiddler-JSON saver, and before anything
  // can reach for a picker that this mode's platforms do not have.
  assert.match(html, /if \(browserOnly\) \{\n        var browserName = \(handle && handle\.name\) \|\| "page\.html";\n        if \(true \|\| prefersHtmlFor\(browserName\)\) \{\n          saveMonolithToBrowserStorage\(tw, _text, callback\);\n        \} else \{/);

  // What it writes first is the browser-only row the launcher reads back, with the page
  // text on the row itself, keyed on the mount's own name and laid over the row it replaces.
  const start = html.indexOf('function saveMonolithToBrowserStorage');
  const end = html.indexOf('var save = function(_text, _method, callback)');
  assert.ok(start >= 0 && end > start, 'the monolith saver is present');
  const saver = html.slice(start, end);
  assert.match(saver, /browserOnly: true, text: pageText/, 'the page text travels on the row');
  assert.match(saver, /\|\| "page\.html"/, 'keyed on the mount name rather than a leftover handoff');
  assert.match(saver, /!== fileName/, 'and written in place of the row it supersedes');
  // The second half is the one the file path already records for a monolith, so a
  // browser-only monolith stays findable by search and keeps its version chain.
  assert.match(saver, /saveSearchCache\(fileName, jsonText\)/, 'the tiddler store is still indexed');
  assert.doesNotMatch(saver, /dirty_state_/, 'but never writes an unsaved-edit backup');
  assertInjectedScriptsParse(html, 'monolith browser-only');
});

// A browser-only monolith has no picker anywhere in its future (Firefox and Safari ship
// none at all), so the mount has to carry the mode in with it.
test('a browser-only monolith mount compiles the browser-storage saver in', () => {
  let written = '';
  const globals = globalThis as unknown as { sessionStorage: unknown; document: unknown };
  const original = { sessionStorage: globals.sessionStorage, document: globals.document };
  globals.sessionStorage = { setItem: () => {}, getItem: () => null, removeItem: () => {} };
  globals.document = { open() {}, write(html: string) { written += html; }, close() {} };
  try {
    bootLegacyHtml('<html><head></head><body>page</body></html>', 'page.html', undefined, true);
  } finally {
    globals.sessionStorage = original.sessionStorage;
    globals.document = original.document;
  }
  assert.match(written, /var browserOnly = true;/);
  assert.match(written, /saveMonolithToBrowserStorage\(tw, _text, callback\)/);
});

// The bootstrap runs inside the mounted document, where the launcher's own `copy` module
// does not exist. A failure message read out of it throws a ReferenceError instead of
// reaching the user, so every one of them is baked in as a literal at build time.
test('injected failure copy is a literal the mounted document can read', () => {
  const scratch = buildEngineHtml(ENGINE_STUB, { name: 'notes.txt', text: '' }, [], {}, { scratchMode: 'text' });
  assert.doesNotMatch(scratch, /copy\.status\./, 'no launcher module reference survives into the mounted document');
  assert.match(scratch, /new Error\("Could not save this draft; the file is unchanged\."\)/);
  const monolith = buildEngineHtml(ENGINE_STUB, { name: 'page.html', text: '' }, [], {}, { isHtmlMode: true, browserOnly: true });
  assert.match(monolith, /new Error\("Could not save this page; the stored copy is unchanged\."\)/);
});

test('an ordinary mount does not get the browser-storage save path', () => {
  const html = buildEngineHtml(ENGINE_STUB, { name: 'notes.lith', text: '' });
  assert.match(html, /var browserOnly = false;/);
  assert.match(html, /return root\.showSaveFilePicker \? root\.showSaveFilePicker\(saveOptions\) : Promise\.reject/);
});

/** A store tiddler list, wrapped in the script tag the engine carries it in. */
function engineWithStore(tiddlers: Array<Record<string, string>>): string {
  return `<!doctype html><html><head></head><body><script class="tiddlywiki-tiddler-store" type="application/json">${JSON.stringify(tiddlers)}</script></body></html>`;
}

// The exclusions are read out of the base being mounted, which is what makes the launcher
// correct beside a base that is not Lithic: a base ships what it ships, and a hardcoded list
// either misses one (writing the base's own tiddlers into a user's file) or names one that is
// not there. Read from the same store the mount already splices into.
test('the plugin roots come out of the base own store', () => {
  const engine = engineWithStore([
    { title: '$:/plugins/acme/base-a', 'plugin-type': 'plugin' },
    { title: '$:/themes/acme/theme', 'plugin-type': 'plugin' },
    { title: '$:/plugins/acme/base-b', 'plugin-type': 'plugin' },
    { title: 'My Note', text: 'hello' },
    // A shadow a plugin bundles is escaped inside that plugin's own text field, so it is not
    // a root of its own; only the tiddler titled $:/plugins/... is.
    {
      title: '$:/plugins/acme/base-c',
      'plugin-type': 'plugin',
      text: '{"tiddlers":{"$:/plugins/acme/shadow":{}}}'
    }
  ]);
  assert.deepEqual(readEnginePluginRoots(engine), ['acme/base-a', 'acme/base-b', 'acme/base-c']);
});

test('a base with no readable store answers with no roots so the fallback stands', () => {
  assert.deepEqual(readEnginePluginRoots('<html><body>no store here</body></html>'), []);
  assert.deepEqual(
    readEnginePluginRoots(engineWithStore([]).replace('[]', 'not json')),
    [],
    'an unreadable store must not stop a mount'
  );
  assert.deepEqual(readEnginePluginRoots(engineWithStore([]).replace('[]', '{"title":"a"}')), []);
});

test('a saved search index hands every saved tiddler to the bundled full engine for refresh', () => {
  const html = engineWithStore([
    { title: '$:/core', 'plugin-type': 'plugin', text: '{}' },
    { title: '$:/plugins/xyvir/lithic-tweaks', 'plugin-type': 'plugin', text: '{}' },
    { title: '$:/themes/nico/notebook', 'plugin-type': 'theme', text: '{}' },
    { title: '$:/lithic/read-only/direct', text: 'yes' },
    { title: '$:/config/PageControlButtons/Visibility/$:/core/ui/Buttons/edit', text: 'hide' },
    { title: '$:/SiteTitle', text: 'team' },
    { title: '$:/DefaultTiddlers', text: '[[Search]]' },
    { title: '$:/lithic/schemas/directory', text: '{"attributes":[]}' },
    { title: '$:/lithic/folder-crawl/source', folder: 'team', path: 'C:/docs/team' },
    { title: '$:/lithic/folder-crawl/status', text: 'status' },
    { title: 'Search', text: 'page' },
    { title: 'notes.md', text: 'body' },
    { title: 'Attached note', parent: 'notes.md', text: 'note' }
  ]);
  const tiddlers = savedSearchIndexTiddlers(html, 'team_search.html');
  assert.ok(tiddlers, 'the saved crawl index is recognised');
  assert.deepEqual(tiddlers.map((tiddler) => tiddler.title).sort(), [
    '$:/DefaultTiddlers',
    '$:/SiteTitle',
    '$:/config/PageControlButtons/Visibility/$:/core/ui/Buttons/edit',
    '$:/core',
    '$:/lithic/folder-crawl/source',
    '$:/lithic/folder-crawl/status',
    '$:/lithic/read-only/direct',
    '$:/lithic/schemas/directory',
    '$:/plugins/xyvir/lithic-tweaks',
    '$:/themes/nico/notebook',
    'Attached note',
    'Search',
    'notes.md'
  ]);
});

test('ordinary HTML monoliths and files with no crawl tiddlers are not search indexes', () => {
  const ordinary = engineWithStore([{ title: 'Search', text: 'not a crawl' }]);
  assert.equal(savedSearchIndexTiddlers(ordinary, 'page.html'), null);
  assert.equal(savedSearchIndexTiddlers(ordinary, 'team_search.html'), null);
  const crawl = engineWithStore([{ title: '$:/lithic/folder-crawl/source', path: 'C:/docs/team' }]);
  assert.equal(savedSearchIndexTiddlers(crawl, 'page.html'), null);
  assert.equal(savedSearchIndexTiddlers('<html><body>no store</body></html>', 'team_search.html'), null);
});

/**
 * Assemble and run the injected saver's filter builder against a stub wiki.
 *
 * The filter only exists at save time and is built inside the mounted document, so this
 * evaluates the shipped text rather than a port of it: the definitions are sliced off before
 * the parts that touch IndexedDB, and the one function under test is handed back out.
 */
function evaluateInjectedFilter(html: string, tiddlerTexts: Record<string, string>): () => string {
  const start = html.indexOf('(function(){\n    var root = window;');
  assert.ok(start >= 0, 'the injected saver bootstrap is present');
  const stop = html.indexOf('var idbKeyval', start);
  assert.ok(stop > start, 'the filter definitions come before the storage layer');
  const script = `${html.slice(start, stop)}    root.__TEST_FILTER__ = userTiddlerFilter;\n  })();`;

  const sandbox: Record<string, unknown> = {};
  sandbox.window = sandbox;
  sandbox.$tw = {
    wiki: {
      getTiddlerText: (title: string, fallback = '') => tiddlerTexts[title] ?? fallback
    }
  };
  vm.runInNewContext(script, sandbox);
  return sandbox.__TEST_FILTER__ as () => string;
}

test('the injected saver builds its filter from the base it is in', () => {
  const engine = engineWithStore([
    { title: '$:/plugins/acme/base-a', 'plugin-type': 'plugin' },
    { title: '$:/plugins/acme/base-b', 'plugin-type': 'plugin' }
  ]);
  const html = buildEngineHtml(engine, { name: 'notes.lith', text: '' });

  const filter = evaluateInjectedFilter(html, {
    '$:/lithic/config/PublishFilterPatch':
      '\\define publishFilter()\r\n-[prefix[$:/acme/private/]]\r\n\\end'
  })();

  assert.ok(filter.includes('-[[$:/plugins/acme/base-a]]'), 'the base plugins are excluded');
  assert.ok(filter.includes('-[[$:/plugins/acme/base-b]]'));
  assert.ok(
    !filter.includes('-[[$:/plugins/sq/streams]]'),
    'the committed fallback is not consulted when the base answers'
  );
  assert.ok(
    filter.includes('-[prefix[$:/acme/private/]]'),
    'the base own declaration reaches the filter it is saved through'
  );
});

test('a mount that declares nothing but a store still excludes that store', () => {
  const engine = engineWithStore([{ title: '$:/plugins/acme/base-a', 'plugin-type': 'plugin' }]);
  const filter = evaluateInjectedFilter(buildEngineHtml(engine, { name: 'notes.lith', text: '' }), {})();
  assert.ok(filter.includes('-[[$:/plugins/acme/base-a]]'));
  assert.ok(!filter.includes('-[prefix[$:/acme/private/]]'), 'no declaration appends nothing');
});

test('a mount into a base with no store falls back to the list the build carries', () => {
  const filter = evaluateInjectedFilter(buildEngineHtml(ENGINE_STUB, { name: 'notes.lith', text: '' }), {})();
  assert.ok(filter.includes('-[[$:/plugins/sq/streams]]'), 'the committed list is the floor');
  assert.ok(!filter.includes('-[[$:/plugins/acme/base-a]]'));
});
