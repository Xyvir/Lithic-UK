import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-core');
const uncPathFile = path.join(pluginDir, '$__lithic_modules_unc-path.js.tid');
const uncLinksFile = path.join(pluginDir, '$__lithic_startup_unc-links.js.tid');

/** The module body of a `.js.tid`: everything after its plain-text header. */
function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

/** A markdown-it link_open token with the three attribute methods the module calls. */
function linkToken(attrs) {
  const map = new Map(Object.entries(attrs));
  return {
    type: 'link_open',
    attrGet: (name) => (map.has(name) ? map.get(name) : null),
    attrSet: (name, value) => map.set(name, value),
    attrJoin: (name, value) => map.set(name, map.has(name) ? `${map.get(name)} ${value}` : value),
  };
}

/**
 * Boot the markdown extension over a fake markdown-it parser, the way the real plugin boots
 * it. `desktop` is whether the app's Tauri global exists, and `lithPath` is the open Lith's
 * saved path (`window.__LITHIC_LITH_PATH__`).
 */
function loadMarkdown({ desktop = false, lithPath = '' } = {}) {
  const window = desktop ? { __TAURI__: {}, __LITHIC_LITH_PATH__: lithPath } : {};
  const unc = { exports: {} };
  vm.runInNewContext(moduleBody(uncPathFile), { exports: unc.exports, window }, { filename: uncPathFile });
  const uncPath = unc.exports;

  const rules = {};
  const renderers = {};
  const md = {
    __lithicUncLinks: false,
    validateLink: (url) => !/^file:/i.test(url),
    renderer: { rules: renderers },
    core: {
      ruler: {
        after: (afterName, name, fn) => {
          rules[name] = { after: afterName, fn };
        },
      },
    },
  };
  const MarkdownParser = function () {};
  MarkdownParser.prototype.md = md;
  const context = {
    exports: {},
    require: (title) => {
      assert.equal(title, '$:/lithic/modules/unc-path.js');
      return uncPath;
    },
    $tw: { Wiki: { parsers: { 'text/markdown': MarkdownParser } } },
    window,
  };
  vm.runInNewContext(moduleBody(uncLinksFile), context, { filename: uncLinksFile });
  context.exports.startup();

  const run = (children) => {
    const block = { type: 'inline', children };
    rules.lithic_unc_links.fn({ tokens: [block] });
    return block.children;
  };
  return { uncPath, md, renderers, run };
}

test('a relative .lith link is a copyable code block outside the desktop app', () => {
  const { run, renderers } = loadMarkdown({ desktop: false });
  const out = run([
    linkToken({ href: 'my%20notes.lith', class: 'tc-tiddlylink-external _codified_' }),
    { type: 'text', content: 'notes' },
    { type: 'link_close' },
  ]);

  assert.equal(JSON.stringify(out), JSON.stringify([{ type: 'lithic_lith', content: 'my notes.lith' }]));
  assert.equal(
    renderers.lithic_lith(out, 0),
    '<$codeblock code=e"my notes.lith" language="text"/>',
    'the fallback shows the path so it can be copied'
  );
});

test('a relative .lith link opens through the app bootstrap when the open Lith has a path', () => {
  const { run } = loadMarkdown({ desktop: true, lithPath: 'C:\\docs\\notes.lith' });
  const link = linkToken({ href: 'folder/my%20other.lith', class: 'tc-tiddlylink-external _codified_' });
  const label = { type: 'text', content: 'other' };
  const close = { type: 'link_close' };
  const out = run([link, label, close]);

  assert.equal(out.length, 3, 'the label is kept');
  assert.equal(out[0], link);
  assert.equal(out[1], label);
  assert.equal(out[2], close);
  assert.equal(link.attrGet('href'), 'folder/my other.lith');
  assert.match(link.attrGet('class'), /\blithic-lith-link\b/, 'the bootstrap tags the anchor');
  assert.equal(link.attrGet('target'), '_blank');
  assert.equal(link.attrGet('rel'), 'noopener noreferrer');
});

test('an HTML monolith link opens in the app and stays a navigable anchor in a browser', () => {
  const app = loadMarkdown({ desktop: true, lithPath: 'C:\\docs\\notes.lith' });
  for (const target of ['guide.html', '../shared/guide.htm', 'GUIDE.HTML']) {
    const link = linkToken({ href: target, class: 'tc-tiddlylink-external _codified_' });
    const out = app.run([link, { type: 'text', content: 'guide' }, { type: 'link_close' }]);
    assert.equal(out[0], link, `${target} stays an anchor in the app`);
    assert.equal(link.attrGet('href'), target);
    assert.match(link.attrGet('class'), /\blithic-lith-link\b/, `${target} is tagged for the app`);
  }

  const browser = loadMarkdown({ desktop: false });
  const link = linkToken({ href: 'my%20guide.html', class: 'tc-tiddlylink-external _codified_' });
  const label = { type: 'text', content: 'guide' };
  const close = { type: 'link_close' };
  const out = browser.run([link, label, close]);
  assert.equal(out.length, 3, 'the browser keeps the link instead of a code block');
  assert.equal(out[0], link, 'the opener is still the anchor');
  assert.equal(out[1], label);
  assert.equal(out[2], close);
  assert.equal(link.attrGet('href'), 'my%20guide.html', 'a relative HTML target stays relative');
  assert.equal(link.attrGet('target'), '_blank');
  assert.equal(link.attrGet('rel'), 'noopener noreferrer');
});

test('file URL and UNC HTML monolith links become file URLs in the browser fallback', () => {
  const browser = loadMarkdown({ desktop: false });
  const fileLink = linkToken({ href: 'file://files/share/my%20guide.html', class: 'tc-tiddlylink-external _codified_' });
  const label = { type: 'text', content: 'guide' };
  const fileOut = browser.run([fileLink, label, { type: 'link_close' }]);
  assert.equal(fileOut[0], fileLink, 'a file URL stays an anchor');
  assert.equal(fileLink.attrGet('href'), 'file://files/share/my%20guide.html');
  assert.equal(fileLink.attrGet('target'), '_blank');
  assert.equal(fileLink.attrGet('rel'), 'noopener noreferrer');

  const uncLink = linkToken({ href: '\\\\files\\share\\my guide.htm', class: 'tc-tiddlylink-external _codified_' });
  browser.run([uncLink, { type: 'text', content: 'guide' }, { type: 'link_close' }]);
  assert.equal(
    uncLink.attrGet('href'),
    'file://files/share/my%20guide.htm',
    'a UNC target becomes a file URL the browser can follow'
  );

  const app = loadMarkdown({ desktop: true });
  const appLink = linkToken({ href: 'file://files/share/my%20guide.html', class: 'tc-tiddlylink-external _codified_' });
  app.run([appLink, { type: 'text', content: 'guide' }, { type: 'link_close' }]);
  assert.equal(appLink.attrGet('href'), 'file://files/share/my%20guide.html', 'the app anchor carries the encoded file URL');
  assert.match(appLink.attrGet('class'), /\blithic-lith-link\b/);

  const appUnc = linkToken({ href: '\\\\files\\share\\my guide.html', class: 'tc-tiddlylink-external _codified_' });
  app.run([appUnc, { type: 'text', content: 'guide' }, { type: 'link_close' }]);
  assert.equal(appUnc.attrGet('href'), 'file://files/share/my%20guide.html', 'a UNC target becomes the same encoded file URL in the app');
  assert.match(appUnc.attrGet('class'), /\blithic-lith-link\b/);
});

test('a relative Lithic link falls back to a code block in the app when no Lith path exists', () => {
  const { run } = loadMarkdown({ desktop: true, lithPath: '' });
  for (const target of ['other.lith', 'guide.html']) {
    const out = run([
      linkToken({ href: target, class: 'tc-tiddlylink-external _codified_' }),
      { type: 'text', content: 'other' },
      { type: 'link_close' },
    ]);
    assert.equal(JSON.stringify(out), JSON.stringify([{ type: 'lithic_lith', content: target }]));
  }
});

test('a UNC .lith link is tagged in the app and a code block elsewhere', () => {
  const shared = '\\\\files\\share\\other.lith';
  const app = loadMarkdown({ desktop: true });
  const appLink = linkToken({ href: shared });
  const appOut = app.run([appLink, { type: 'text', content: 'shared' }, { type: 'link_close' }]);
  assert.equal(appOut[0], appLink);
  assert.equal(appLink.attrGet('href'), 'file://files/share/other.lith');
  assert.match(appLink.attrGet('class'), /\blithic-lith-link\b/);

  const browser = loadMarkdown({ desktop: false });
  const browserOut = browser.run([linkToken({ href: shared }), { type: 'text', content: 'shared' }, { type: 'link_close' }]);
  assert.equal(JSON.stringify(browserOut), JSON.stringify([{ type: 'lithic_lith', content: shared }]));
});

test('a UNC link to a local file renders as an encoded file:// anchor everywhere', () => {
  const shared = '\\\\files\\share\\paper.pdf';
  const app = loadMarkdown({ desktop: true });
  const appLink = linkToken({ href: shared });
  const appLabel = { type: 'text', content: 'paper' };
  const appClose = { type: 'link_close' };
  const appOut = app.run([appLink, appLabel, appClose]);
  assert.equal(appOut[0], appLink, 'the app keeps the anchor');
  assert.equal(appLink.attrGet('class'), 'tc-tiddlylink-external _codified_', 'no Lith tag');
  assert.equal(appLink.attrGet('href'), 'file://files/share/paper.pdf');
  assert.equal(appLink.attrGet('target'), '_blank');
  assert.equal(appLink.attrGet('rel'), 'noopener noreferrer');

  const browser = loadMarkdown({ desktop: false });
  const browserLink = linkToken({ href: shared });
  const browserLabel = { type: 'text', content: 'paper' };
  const browserClose = { type: 'link_close' };
  const browserOut = browser.run([browserLink, browserLabel, browserClose]);
  assert.equal(browserOut.length, 3, 'the browser keeps the anchor instead of a code block');
  assert.equal(browserOut[0], browserLink);
  assert.equal(browserOut[1], browserLabel);
  assert.equal(browserOut[2], browserClose);
  assert.equal(browserLink.attrGet('href'), 'file://files/share/paper.pdf');
  assert.equal(browserLink.attrGet('target'), '_blank');
  assert.equal(browserLink.attrGet('rel'), 'noopener noreferrer');
});

test('a UNC link renders as a percent-encoded file:// URL', () => {
  const { run } = loadMarkdown({ desktop: false });
  const cases = [
    ['\\\\foobar\\file\\foobar', 'file://foobar/file/foobar'],
    ['\\\\files\\share\\Reports 2026\\Q#1\\café.pdf', 'file://files/share/Reports%202026/Q%231/caf%C3%A9.pdf'],
    ['\\\\files\\share\\a?b\\100%.png', 'file://files/share/a%3Fb/100%25.png'],
    ['file://files/share/Reports%202026/Q%231/caf%C3%A9.pdf', 'file://files/share/Reports%202026/Q%231/caf%C3%A9.pdf'],
  ];
  for (const [href, expected] of cases) {
    const link = linkToken({ href });
    run([link, { type: 'text', content: 'file' }, { type: 'link_close' }]);
    assert.equal(link.attrGet('href'), expected, `${href} becomes ${expected}`);
  }
});

test('links that are not local Lithic document paths are left untouched', () => {
  const { run } = loadMarkdown({ desktop: true, lithPath: 'C:\\docs\\notes.lith' });
  for (const href of ['https://example.test/other.lith', 'https://example.test/page.html', 'other.pdf', 'mailto:someone@example.test']) {
    const link = linkToken({ href, class: 'tc-tiddlylink-external _codified_' });
    const label = { type: 'text', content: 'x' };
    const out = run([link, label, { type: 'link_close' }]);
    assert.equal(out[0], link, `${href} stays the document's own link`);
    assert.equal(link.attrGet('class'), 'tc-tiddlylink-external _codified_');
  }
});

test('only relative and network Lithic document targets are recognised', () => {
  const { uncPath } = loadMarkdown();

  for (const path of ['notes.lith', 'NOTES.LITH', 'guide.html', 'GUIDE.HTML', 'guide.htm']) {
    assert.equal(uncPath.isLithicDocumentPath(path), true, `${path} is a Lithic document`);
  }
  for (const path of ['notes.lith.txt', 'page.xhtml', 'notes.pdf']) {
    assert.equal(uncPath.isLithicDocumentPath(path), false, `${path} is not a Lithic document`);
  }

  for (const path of ['guide.html', 'GUIDE.HTML', 'guide.htm']) {
    assert.equal(uncPath.isHtmlMonolithPath(path), true, `${path} is an HTML monolith`);
  }
  for (const path of ['page.xhtml', 'notes.lith', 'notes.html.txt']) {
    assert.equal(uncPath.isHtmlMonolithPath(path), false, `${path} is not an HTML monolith`);
  }

  assert.equal(uncPath.fileUrlFromUncPath('\\\\files\\share\\my guide.html'), 'file://files/share/my%20guide.html');
  assert.equal(uncPath.fileUrlFromUncPath('\\\\files\\share\\a#b.htm'), 'file://files/share/a%23b.htm');
  assert.equal(uncPath.fileUrlFromUncPath('notes.html'), null);

  assert.equal(uncPath.relativeLithicDocumentPathFromHref('my%20notes.lith'), 'my notes.lith');
  assert.equal(uncPath.relativeLithicDocumentPathFromHref('my%20guide.html'), 'my guide.html');
  assert.equal(uncPath.relativeLithicDocumentPathFromHref('../shared/OTHER.LITH'), '../shared/OTHER.LITH');
  assert.equal(uncPath.relativeLithicDocumentPathFromHref('../shared/OTHER.HTM'), '../shared/OTHER.HTM');
  for (const href of [
    'https://example.test/notes.lith',
    'https://example.test/guide.html',
    'file://host/share/notes.lith',
    'C:/docs/notes.lith',
    '/docs/notes.lith',
    '\\\\files\\share\\notes.lith',
    'notes.pdf',
  ]) {
    assert.equal(
      uncPath.relativeLithicDocumentPathFromHref(href),
      null,
      `${href} is not a relative Lithic document path`
    );
  }
});

test('the markdown validator accepts network targets and still refuses local file URLs', () => {
  const { md } = loadMarkdown();
  assert.equal(md.__lithicUncLinks, true);
  assert.equal(md.validateLink('file://host/share/notes.lith'), true);
  assert.equal(md.validateLink('file://host/share/guide.html'), true);
  assert.equal(md.validateLink('file:///C:/docs/notes.lith'), false);
  assert.equal(md.validateLink('https://example.test/notes.lith'), true);
});
