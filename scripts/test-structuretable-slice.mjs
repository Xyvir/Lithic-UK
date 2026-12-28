import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-tweaks');
const schemaPath = path.join(pluginDir, '$__lithic_modules_structuretable_schema.js.tid');
const widgetPath = path.join(pluginDir, '$__lithic_modules_widgets_structuretable.js.tid');
const sliceFilterPath = path.join(pluginDir, '$__lithic_filters_structuretable-slice.js.tid');
const invalidConfigPath = path.join(pluginDir, '$__config_TiddlyTools_Filters_Invalid StructureTables.tid');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

class FakeTiddler {
  constructor(...parts) {
    const fields = {};
    for (const part of parts) {
      if (!part) continue;
      Object.assign(fields, part.fields ? part.fields : part);
    }
    this.fields = fields;
  }
}

function createWiki() {
  const store = new Map();
  return {
    store,
    addTiddler(tiddler) {
      store.set(tiddler.fields.title, tiddler);
    },
    addTiddlers(tiddlers) {
      for (const tiddler of tiddlers) this.addTiddler(tiddler);
    },
    getTiddler(title) {
      return store.get(title);
    },
    getTiddlerText(title, fallback) {
      const tiddler = store.get(title);
      return tiddler && typeof tiddler.fields.text === 'string' ? tiddler.fields.text : fallback;
    },
    filterTiddlers(filter) {
      if (filter === '[all[tiddlers]has[structure-schema]]') {
        return [...store.keys()]
          .filter((title) => store.get(title).fields['structure-schema'] !== undefined)
          .sort();
      }
      if (filter === '[prefix[$:/lithic/schemas/]]') {
        return [...store.keys()].filter((title) => title.startsWith('$:/lithic/schemas/')).sort();
      }
      throw new Error(`Unexpected filter in test wiki: ${filter}`);
    },
  };
}

function loadSchemaLib(wiki) {
  const sandbox = {
    exports: {},
    require: () => ({}),
    $tw: { Tiddler: FakeTiddler },
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(schemaPath), { filename: schemaPath }).runInContext(sandbox);
  return sandbox.exports;
}

function loadSliceFilter(schemaLib) {
  const sandbox = {
    exports: {},
    require(id) {
      if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
      throw new Error(`Unexpected require: ${id}`);
    },
    $tw: { Tiddler: FakeTiddler },
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(sliceFilterPath), { filename: sliceFilterPath }).runInContext(sandbox);
  return sandbox.exports['structuretable-slice'];
}

function loadWidget(schemaLib, uncPath) {
  function Widget() {}
  Widget.prototype.initialise = function () {};
  Widget.prototype.destroy = function () {};
  const sandbox = {
    exports: {},
    require(id) {
      if (id === '$:/core/modules/widgets/widget.js') return { widget: Widget };
      if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
      if (id === '$:/plugins/snowgoon88/edit-comptext/completion.js') throw new Error('no completion');
      if (id === '$:/lithic/modules/unc-path.js') {
        if (!uncPath) throw new Error('no unc-path');
        return uncPath;
      }
      throw new Error(`Unexpected require: ${id}`);
    },
    $tw: { Tiddler: FakeTiddler },
    window: { innerWidth: 1000, innerHeight: 800 },
    document: {},
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = {};
  vm.createContext(sandbox);
  new vm.Script(moduleBody(widgetPath), { filename: widgetPath }).runInContext(sandbox);
  return sandbox.exports.structuretable;
}

function loadUncPath(desktop) {
  const uncPathFile = path.join(repoRoot, 'wiki/local-plugins/lithic-core/$__lithic_modules_unc-path.js.tid');
  const sandbox = {
    exports: {},
    window: desktop ? { __TAURI__: {} } : {},
    console,
    String,
    RegExp,
    decodeURIComponent,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(uncPathFile), { filename: uncPathFile }).runInContext(sandbox);
  return sandbox.exports;
}

const SCHEMA_TITLE = '$:/lithic/schemas/slice-test';
const SCHEMA_DESCRIPTION = 'Slice Schema';
const TABLE_TITLE = 'Slice Table';
const CLEAN_TABLE_TITLE = 'Clean Table';
const ATTRS = [
  { type: 'Entry', name: 'Label', mask: '@*' },
  { type: 'Entry', name: 'Status', mask: '' },
  { type: 'Entry', name: 'Score', mask: '' },
];

function addSchema(wiki, title, description) {
  wiki.addTiddler(new FakeTiddler({
    title,
    description,
    tags: ['$:/tags/StructureSchema'],
    type: 'application/json',
    text: JSON.stringify({ attributes: ATTRS }),
  }));
}

function setupWiki() {
  const wiki = createWiki();
  addSchema(wiki, SCHEMA_TITLE, SCHEMA_DESCRIPTION);
  wiki.addTiddler(new FakeTiddler({
    title: TABLE_TITLE,
    type: 'text/vnd.tiddlywiki',
    text: `<$structuretable schema="${SCHEMA_DESCRIPTION}"/>`,
  }));
  wiki.addTiddler(new FakeTiddler({
    title: CLEAN_TABLE_TITLE,
    type: 'text/vnd.tiddlywiki',
    text: `<$structuretable schema="${SCHEMA_DESCRIPTION}"/>`,
  }));
  const rows = [
    { title: 'Row Alpha', Label: 'Alpha', Status: 'Open', Score: '10', table: TABLE_TITLE },
    { title: 'Row Beta', Label: 'Beta', Status: 'CLOSED', Score: '2', table: TABLE_TITLE },
    { title: 'Row Broken', Label: 'Gamma 123', Status: 'Open', Score: '100', table: TABLE_TITLE },
    { title: 'Row Gamma', Label: 'Beta', Status: 'Open', Score: '2', table: TABLE_TITLE },
    { title: 'Clean Row', Label: 'Delta', Status: 'Closed', Score: '5', table: CLEAN_TABLE_TITLE },
  ];
  for (const row of rows) {
    wiki.addTiddler(new FakeTiddler({
      title: row.title,
      tags: [row.table],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': row.table,
      Label: row.Label,
      Status: row.Status,
      Score: row.Score,
    }));
  }
  return wiki;
}

function runFilter(wiki, filter, sourceTitles, operand) {
  const results = [];
  const source = (callback) => {
    for (const title of sourceTitles) callback(wiki.getTiddler(title), title);
  };
  const returned = filter(source, { operand }, { wiki });
  for (const title of returned) results.push(title);
  return results;
}

function rowTitlesFor(wiki, tableTitle) {
  return [...wiki.store.keys()].filter((title) => {
    const fields = wiki.getTiddler(title).fields;
    return fields['structure-schema'] === SCHEMA_TITLE && fields['structure-table'] === tableTitle;
  });
}

test('parseSliceSpec accepts invalid mode, Column:value pairs, and sort directives', () => {
  const lib = loadSchemaLib(createWiki());
  assert.deepEqual(plain(lib.parseSliceSpec('invalid')), { mode: 'invalid', raw: 'invalid', sort: null });
  assert.deepEqual(plain(lib.parseSliceSpec('INVALID')), { mode: 'invalid', raw: 'INVALID', sort: null });
  assert.deepEqual(plain(lib.parseSliceSpec('status: Open')), {
    mode: 'value',
    column: 'status',
    value: 'Open',
    raw: 'status: Open',
    sort: null,
  });
  assert.deepEqual(plain(lib.parseSliceSpec('invalid|sort=Score:hi-low')), {
    mode: 'invalid',
    raw: 'invalid|sort=Score:hi-low',
    sort: { column: 'Score', mode: 'numeric-desc', raw: 'Score:hi-low' },
  });
  assert.deepEqual(plain(lib.parseSliceSpec('Status:Open;sort=Label:alpha-asc')), {
    mode: 'value',
    column: 'Status',
    value: 'Open',
    raw: 'Status:Open;sort=Label:alpha-asc',
    sort: { column: 'Label', mode: 'alpha-asc', raw: 'Label:alpha-asc' },
  });
  assert.equal(lib.parseSliceSpec('invalid|sort=Score:lo-hi').sort.mode, 'numeric-asc');
  assert.equal(lib.parseSliceSpec('invalid|sort=Label:alpha-desc').sort.mode, 'alpha-desc');
  assert.equal(lib.parseSliceSpec('invalid|sort=Label:wat'), null);
  assert.equal(lib.parseSliceSpec('invalid|sort=Label'), null);
  assert.equal(lib.parseSliceSpec(''), null);
  assert.equal(lib.parseSliceSpec('Status'), null);
  assert.equal(lib.parseSliceSpec(':Open'), null);
  assert.equal(lib.parseSliceSpec('Status:'), null);
  assert.equal(lib.sliceLabel(lib.parseSliceSpec('invalid')), 'invalid');
  assert.equal(lib.sliceLabel(lib.parseSliceSpec('Status:Open')), 'Status: Open');
  assert.equal(
    lib.sliceLabel(lib.parseSliceSpec('invalid|sort=Score:hi-low')),
    'invalid · sort Score (numeric-desc)'
  );
});

test('structuretable-slice creates a transient slice view only for tables with matching rows', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const filter = loadSliceFilter(schemaLib);

  const invalid = runFilter(wiki, filter, [TABLE_TITLE, CLEAN_TABLE_TITLE], 'invalid');
  assert.equal(invalid.length, 1);
  const slice = wiki.getTiddler(invalid[0]);
  assert.match(slice.fields.title, /^\$:\/state\/lithic\/structuretable-slice\//);
  assert.equal(slice.fields.caption, 'Slice Table — invalid');
  assert.equal(slice.fields['structuretable-slice'], 'yes');
  assert.equal(slice.fields['structuretable-slice-table'], TABLE_TITLE);
  assert.equal(slice.fields['structuretable-slice-spec'], 'invalid');
  assert.match(slice.fields.text, /structuretable-slice=/);

  const open = runFilter(wiki, filter, [TABLE_TITLE], 'status:open');
  assert.equal(open.length, 1);
  assert.equal(wiki.getTiddler(open[0]).fields.caption, 'Slice Table — status: open');

  const sorted = runFilter(wiki, filter, [TABLE_TITLE], 'status:open|sort=Score:hi-low');
  assert.equal(sorted.length, 1);
  assert.notEqual(sorted[0], open[0]);
  assert.equal(wiki.getTiddler(sorted[0]).fields.caption, 'Slice Table — status: open · sort Score (numeric-desc)');
  assert.equal(wiki.getTiddler(sorted[0]).fields['structuretable-slice-spec'], 'status:open|sort=Score:hi-low');

  assert.deepEqual(runFilter(wiki, filter, [TABLE_TITLE], 'Status:missing'), []);
  assert.deepEqual(runFilter(wiki, filter, [CLEAN_TABLE_TITLE], 'invalid'), []);
  assert.deepEqual(runFilter(wiki, filter, ['Not A Table'], 'invalid'), []);
  assert.deepEqual(runFilter(wiki, filter, [TABLE_TITLE], 'not a slice'), []);
});

test('structuretable-slice value matching ignores column and value case', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const filter = loadSliceFilter(schemaLib);

  const upper = runFilter(wiki, filter, [TABLE_TITLE], 'STATUS:OPEN');
  assert.equal(upper.length, 1);
  assert.equal(wiki.getTiddler(upper[0]).fields.caption, 'Slice Table — STATUS: OPEN');

  const rowTitles = rowTitlesFor(wiki, TABLE_TITLE);
  const matches = rowTitles.filter((title) =>
    schemaLib.rowMatchesSlice(
      wiki,
      schemaLib.loadSchema(wiki, SCHEMA_TITLE),
      wiki.getTiddler(title),
      schemaLib.parseSliceSpec('status:open')
    )
  );
  assert.deepEqual(plain(matches), ['Row Alpha', 'Row Broken', 'Row Gamma']);
});

test('StructureTable widget slices rows for invalid and value modes', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    tableTitle: TABLE_TITLE,
  });
  const allRows = rowTitlesFor(wiki, TABLE_TITLE);

  widget.sliceSpec = 'invalid';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Broken']);

  widget.sliceSpec = 'STATUS:open';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Alpha', 'Row Broken', 'Row Gamma']);

  widget.sliceSpec = 'STATUS:open|sort=Label:alpha-asc';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Alpha', 'Row Gamma', 'Row Broken']);

  widget.sliceSpec = 'STATUS:open|sort=Label:alpha-desc';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Broken', 'Row Gamma', 'Row Alpha']);

  widget.sliceSpec = 'STATUS:open|sort=Score:hi-low';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Broken', 'Row Alpha', 'Row Gamma']);

  widget.sliceSpec = 'STATUS:open|sort=Score:lo-hi';
  assert.deepEqual(plain(widget.getSlicedRows(allRows)), ['Row Gamma', 'Row Alpha', 'Row Broken']);
});

function fakeElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    children: [],
    className: '',
    textContent: '',
    style: {},
    listeners: {},
    classList: { add() {}, remove() {} },
    appendChild(child) {
      this.children.push(child);
      if (!this.firstChild) this.firstChild = child;
      return child;
    },
    addEventListener(type, handler) {
      this.listeners[type] = handler;
    },
    setAttribute() {},
    querySelector() {
      return null;
    },
  };
}

function hasClass(node, className) {
  const own = typeof node.className === 'string' && node.className.split(/\s+/).includes(className);
  return own || (node.children || []).some((child) => hasClass(child, className));
}

test('StructureTable widget hides Add Row when a slice is active', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  function makeWidget(sliceSpec) {
    const widget = Object.create(WidgetClass.prototype);
    delete widget.initialise;
    Object.assign(widget, {
      wiki,
      document: {
        createElement: fakeElement,
        createTextNode: (text) => ({ textContent: text, children: [] }),
      },
      schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
      schemaTitle: SCHEMA_TITLE,
      tableTitle: TABLE_TITLE,
      sliceSpec,
      rows: [],
      allRows: [],
    });
    return widget;
  }
  assert.equal(hasClass(makeWidget('invalid').buildTable(), 'lithic-structure-add'), false);
  assert.equal(hasClass(makeWidget('Status:open').buildTable(), 'lithic-structure-add'), false);
  assert.equal(hasClass(makeWidget('').buildTable(), 'lithic-structure-add'), true);
});

test('StructureTable widget adds a leftmost id column only when row codes are shown', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  function makeTableWidget(showRowCodes) {
    const widget = Object.create(WidgetClass.prototype);
    delete widget.initialise;
    Object.assign(widget, {
      wiki,
      document: {
        createElement: fakeElement,
        createTextNode: (text) => ({ textContent: text, children: [] }),
      },
      schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
      schemaTitle: SCHEMA_TITLE,
      tableTitle: TABLE_TITLE,
      sliceSpec: '',
      showRowCodes,
      rows: [],
      allRows: [],
    });
    return widget;
  }
  const hidden = makeTableWidget(false).buildTable();
  assert.equal(hasClass(hidden, 'lithic-structure-rowcode-col'), false);
  const shown = makeTableWidget(true).buildTable();
  assert.equal(hasClass(shown, 'lithic-structure-rowcode-col'), true);
  const headRow = shown.children[0].children[0];
  assert.equal(headRow.children[0].textContent, 'id');
  const tbody = shown.children[1];
  const addRow = tbody.children[tbody.children.length - 1];
  assert.equal(addRow.children[0].colSpan, ATTRS.length + 2);
});

test('parseFilterTerms splits on whitespace, lowercases, and dedupes terms', () => {
  const lib = loadSchemaLib(createWiki());
  assert.deepEqual(plain(lib.parseFilterTerms('  Alpha   beta  ALPHA ')), ['alpha', 'beta']);
  assert.deepEqual(plain(lib.parseFilterTerms('   ')), []);
  assert.deepEqual(plain(lib.parseFilterTerms(null)), []);
});

test('textMatchesFilter requires every term as a case-insensitive substring', () => {
  const lib = loadSchemaLib(createWiki());
  assert.equal(lib.textMatchesFilter('Alpha\nOpen', lib.parseFilterTerms('alp pen')), true);
  assert.equal(lib.textMatchesFilter('gAMMA 123', lib.parseFilterTerms('amm 12')), true);
  assert.equal(lib.textMatchesFilter('Alpha\nClosed', lib.parseFilterTerms('alp pen')), false);
  assert.equal(lib.textMatchesFilter('anything', []), true);
});

test('highlightMatchSegments marks midword matches and merges overlaps', () => {
  const lib = loadSchemaLib(createWiki());
  assert.deepEqual(plain(lib.highlightMatchSegments('Gamma 123', lib.parseFilterTerms('amm 23'))), [
    { text: 'G', match: false },
    { text: 'amm', match: true },
    { text: 'a 1', match: false },
    { text: '23', match: true },
  ]);
  assert.deepEqual(plain(lib.highlightMatchSegments('Alpha', lib.parseFilterTerms('alp pha'))), [
    { text: 'Alpha', match: true },
  ]);
  assert.equal(lib.highlightMatchSegments('Alpha', lib.parseFilterTerms('zzz')), null);
  assert.equal(lib.highlightMatchSegments('', lib.parseFilterTerms('a')), null);
});

test('StructureTable widget filters rows with AND terms and hides Add Row', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  function makeFilterWidget(query) {
    const widget = Object.create(WidgetClass.prototype);
    delete widget.initialise;
    Object.assign(widget, {
      wiki,
      document: {
        createElement: fakeElement,
        createTextNode: (text) => ({ textContent: text, children: [] }),
      },
      schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
      schemaTitle: SCHEMA_TITLE,
      tableTitle: TABLE_TITLE,
      sliceSpec: '',
      showRowCodes: false,
      _filterQuery: query,
      filterTerms: schemaLib.parseFilterTerms(query),
    });
    widget.index = schemaLib.createRowIndex(wiki);
    widget.allRows = rowTitlesFor(wiki, TABLE_TITLE);
    widget.rows = widget.getFilteredRows(widget.allRows, widget.filterTerms);
    return widget;
  }

  const alphaOpen = makeFilterWidget('alp open');
  assert.deepEqual(plain(alphaOpen.rows), ['Row Alpha']);
  wiki.addTiddler(new FakeTiddler({ title: `$:/state/lithic/structuretable/${encodeURIComponent(TABLE_TITLE)}/0`, text: '1' }));
  const alphaTable = alphaOpen.buildTable();
  const alphaBody = alphaTable.children[1];
  assert.equal(alphaBody.children.length, 1);
  assert.equal(alphaBody.children[0]._lithicRowTitle, 'Row Alpha');
  assert.equal(hasClass(alphaTable, 'lithic-structure-add'), false);

  const midword = makeFilterWidget('amm 12');
  assert.deepEqual(plain(midword.rows), ['Row Broken']);

  const none = makeFilterWidget('zzzz');
  assert.deepEqual(plain(none.rows), []);
  const noneTable = none.buildTable();
  assert.equal(hasClass(noneTable, 'lithic-structure-add'), false);
  assert.equal(hasClass(noneTable, 'lithic-structure-empty-row'), true);
  const noneBody = noneTable.children[1];
  assert.equal(noneBody.children.length, 1);
  assert.equal(noneBody.children[0].children[0].textContent, 'No rows match the filter.');
});

test('StructureTable subtitle shows filtered row counts', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    tableTitle: TABLE_TITLE,
    sliceSpec: '',
    _subtitleNode: { textContent: '' },
  });
  widget.allRows = rowTitlesFor(wiki, TABLE_TITLE);
  widget.filterTerms = schemaLib.parseFilterTerms('alp open');
  widget.rows = widget.getFilteredRows(widget.allRows, widget.filterTerms);
  widget.updateSubtitle();
  assert.equal(widget._subtitleNode.textContent, '1 of 4 rows');
  widget.filterTerms = schemaLib.parseFilterTerms('');
  widget.rows = widget.allRows;
  widget.updateSubtitle();
  assert.equal(widget._subtitleNode.textContent, '4 rows');
});

test('tableToCsv and tableToMarkdown quote and escape cells', () => {
  const lib = loadSchemaLib(createWiki());
  assert.equal(
    lib.tableToCsv(['A', 'B'], [['x,y', 'say "hi"'], ['line1\nline2', 'plain']]),
    'A,B\n"x,y","say ""hi"""\n"line1\nline2",plain'
  );
  assert.equal(
    lib.tableToMarkdown(['A', 'B'], [['x|y', 'line1\nline2']]),
    '| A | B |\n| --- | --- |\n| x\\|y | line1<br>line2 |'
  );
  assert.equal(lib.tableToCsv([], []), '');
  assert.equal(lib.tableToMarkdown([], []), '');
});

test('StructureTable copy buttons copy filtered rows as CSV and Markdown', () => {
  const wiki = setupWiki();
  wiki.addTiddler(new FakeTiddler({
    title: 'Row Extra',
    tags: [TABLE_TITLE],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'A, "quoted"',
    Status: 'Open | closed',
    Score: '7',
  }));
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const messages = [];
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    document: {
      createElement: fakeElement,
      createTextNode: (text) => ({ textContent: text, children: [] }),
    },
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    schemaRef: SCHEMA_DESCRIPTION,
    tableTitle: TABLE_TITLE,
    sliceSpec: '',
    showRowCodes: false,
    _filterQuery: 'alp extra',
    filterTerms: schemaLib.parseFilterTerms('alp extra'),
    allRows: rowTitlesFor(wiki, TABLE_TITLE),
    rows: ['Row Alpha', 'Row Extra'],
    dispatchEvent(event) {
      messages.push(event);
    },
  });
  widget.index = schemaLib.createRowIndex(wiki);
  const container = fakeElement('div');
  widget.buildTableToolbar(container);
  const nodes = [];
  const collect = (node) => {
    nodes.push(node);
    for (const child of node.children || []) collect(child);
  };
  collect(container);
  const csvButton = nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === 'CSV');
  const mdButton = nodes.find((node) => node.tagName === 'BUTTON' && node.textContent === 'MD');
  assert.ok(csvButton);
  assert.ok(mdButton);
  assert.equal(csvButton.title, 'Copy as CSV');
  assert.equal(mdButton.title, 'Copy as Markdown');
  const clickEvent = { preventDefault() {}, stopPropagation() {} };
  csvButton.listeners.click(clickEvent);
  mdButton.listeners.click(clickEvent);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, 'tm-copy-to-clipboard');
  assert.equal(messages[0].param, 'Label,Status,Score\nAlpha,Open,10\n"A, ""quoted""",Open | closed,7');
  assert.equal(
    messages[1].param,
    '| Label | Status | Score |\n| --- | --- | --- |\n| Alpha | Open | 10 |\n| A, "quoted" | Open \\| closed | 7 |'
  );
});

test('StructureTable copy exports include id codes when row codes are shown', () => {
  const wiki = setupWiki();
  wiki.addTiddler(new FakeTiddler({
    title: 'Slice Table-k7',
    tags: [TABLE_TITLE],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'Alpha',
    Status: 'Open',
    Score: '10',
  }));
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    tableTitle: TABLE_TITLE,
    rows: ['Slice Table-k7'],
    showRowCodes: true,
  });
  assert.equal(widget.getExportCsv(), 'id,Label,Status,Score\nk7,Alpha,Open,10');
  assert.equal(
    widget.getExportMarkdown(),
    '| id | Label | Status | Score |\n| --- | --- | --- | --- |\n| k7 | Alpha | Open | 10 |'
  );
  widget.showRowCodes = false;
  assert.equal(widget.getExportCsv(), 'Label,Status,Score\nAlpha,Open,10');
  assert.equal(
    widget.getExportMarkdown(),
    '| Label | Status | Score |\n| --- | --- | --- |\n| Alpha | Open | 10 |'
  );
});

function collectNodes(node, out = []) {
  out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

function findNodeByClass(root, className, tagName) {
  return collectNodes(root).find(
    (node) =>
      typeof node.className === 'string' &&
      node.className.split(/\s+/).includes(className) &&
      (!tagName || node.tagName === tagName)
  );
}

test('StructureTable header sort orders numeric, decimal, text, mixed, and empty values', () => {
  const wiki = setupWiki();
  wiki.addTiddler(new FakeTiddler({
    title: 'Row Decimal',
    tags: [TABLE_TITLE],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'Decimal',
    Status: 'Open',
    Score: '2.5',
  }));
  wiki.addTiddler(new FakeTiddler({
    title: 'Row Text',
    tags: [TABLE_TITLE],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'Text',
    Status: 'Open',
    Score: 'N/A',
  }));
  wiki.addTiddler(new FakeTiddler({
    title: 'Row Blank',
    tags: [TABLE_TITLE],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'Blank',
    Status: 'Open',
    Score: '',
  }));
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    tableTitle: TABLE_TITLE,
  });
  const rows = rowTitlesFor(wiki, TABLE_TITLE);

  widget._sortColumn = 'Score';
  widget._sortDir = 'asc';
  assert.deepEqual(plain(widget.sortRowsByHeader(rows)), [
    'Row Beta',
    'Row Gamma',
    'Row Decimal',
    'Row Alpha',
    'Row Broken',
    'Row Text',
    'Row Blank',
  ]);
  widget._sortDir = 'desc';
  assert.deepEqual(plain(widget.sortRowsByHeader(rows)), [
    'Row Broken',
    'Row Alpha',
    'Row Decimal',
    'Row Beta',
    'Row Gamma',
    'Row Text',
    'Row Blank',
  ]);

  widget._sortColumn = 'Label';
  widget._sortDir = 'asc';
  assert.deepEqual(plain(widget.sortRowsByHeader(rows)), [
    'Row Alpha',
    'Row Beta',
    'Row Gamma',
    'Row Blank',
    'Row Decimal',
    'Row Broken',
    'Row Text',
  ]);
  widget._sortDir = 'desc';
  assert.deepEqual(plain(widget.sortRowsByHeader(rows)), [
    'Row Text',
    'Row Broken',
    'Row Decimal',
    'Row Blank',
    'Row Beta',
    'Row Gamma',
    'Row Alpha',
  ]);
});

test('StructureTable header buttons toggle sort arrows and clear back to default', () => {
  const wiki = setupWiki();
  const schemaLib = loadSchemaLib(wiki);
  const WidgetClass = loadWidget(schemaLib);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    document: {
      createElement: fakeElement,
      createTextNode: (text) => ({ textContent: text, children: [] }),
    },
    schemaInfo: { title: SCHEMA_TITLE, schema: schemaLib.loadSchema(wiki, SCHEMA_TITLE) },
    schemaTitle: SCHEMA_TITLE,
    tableTitle: TABLE_TITLE,
    sliceSpec: '',
    showRowCodes: false,
    _filterQuery: '',
    filterTerms: [],
    allRows: rowTitlesFor(wiki, TABLE_TITLE),
  });
  widget.rows = widget.allRows.slice();
  widget.index = schemaLib.createRowIndex(wiki);
  const clickEvent = { preventDefault() {}, stopPropagation() {} };
  const sortButtons = (table) =>
    collectNodes(table).filter(
      (node) => node.tagName === 'BUTTON' && hasClass(node, 'lithic-structure-sort-btn')
    );

  let table = widget.buildTable();
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-clear'), undefined);
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-arrow'), undefined);
  sortButtons(table)[0].listeners.click(clickEvent);
  assert.equal(widget._sortColumn, 'Label');
  assert.equal(widget._sortDir, 'asc');
  assert.deepEqual(plain(widget.rows), ['Row Alpha', 'Row Beta', 'Row Gamma', 'Row Broken']);

  table = widget.buildTable();
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-arrow').textContent, '▲');
  assert.ok(findNodeByClass(table, 'lithic-structure-sort-clear'));
  sortButtons(table)[0].listeners.click(clickEvent);
  assert.equal(widget._sortDir, 'desc');
  assert.deepEqual(plain(widget.rows), ['Row Broken', 'Row Beta', 'Row Gamma', 'Row Alpha']);

  table = widget.buildTable();
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-arrow').textContent, '▼');
  findNodeByClass(table, 'lithic-structure-sort-clear').listeners.click(clickEvent);
  assert.equal(widget._sortColumn, '');
  assert.equal(widget._sortDir, 'asc');
  assert.deepEqual(plain(widget.rows), ['Row Alpha', 'Row Beta', 'Row Broken', 'Row Gamma']);
  table = widget.buildTable();
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-clear'), undefined);
  assert.equal(findNodeByClass(table, 'lithic-structure-sort-arrow'), undefined);
});

test('Invalid StructureTables saved filter chains structuretable-slice', () => {
  const text = readFileSync(invalidConfigPath, 'utf8');
  assert.match(text, /filter: \[structuretable-invalid\[\]structuretable-slice\[invalid\]\]/);
});

function fakeLinkElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    children: [],
    className: '',
    textContent: '',
    title: '',
    attributes: {},
    listeners: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      if (!this.firstChild) this.firstChild = child;
      return child;
    },
    addEventListener(type, handler) {
      this.listeners[type] = handler;
    },
  };
}

function renderMarkdownLink(desktop, rawTarget, options = {}) {
  const uncPath = loadUncPath(desktop);
  const schemaLib = loadSchemaLib(createWiki());
  const WidgetClass = loadWidget(schemaLib, uncPath);
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  if (options.wiki) widget.wiki = options.wiki;
  if (options.linkBase) widget.getAttribute = (name, fallback) => (name === 'link-base' ? options.linkBase : fallback);
  if (options.variable) widget.getVariable = (name) => (name === 'structuretable-link-base' ? options.variable : '');
  widget.document = {
    createElement: fakeLinkElement,
    createTextNode: (text) => ({ textContent: text, children: [] }),
  };
  widget.openCellEditor = () => {};
  const cell = fakeLinkElement('div');
  widget.appendMarkdownCellLink(cell, 'Open', rawTarget, 'Row', 'Link');
  return cell;
}

test('StructureTable markdown link cells open share links in a browser and local files in the app', () => {
  const shared = 'file://files/share/team/papers/report.pdf';
  const browserShare = renderMarkdownLink(false, shared).children[0];
  assert.equal(browserShare.tagName, 'A');
  assert.equal(browserShare.attributes.href, shared);
  assert.equal(browserShare.attributes.target, '_blank');
  assert.match(browserShare.className, /lithic-structure-file-link/);
  assert.equal(browserShare.textContent, 'Open');

  const desktopShare = renderMarkdownLink(true, shared).children[0];
  assert.equal(desktopShare.attributes.href, '\\\\files\\share\\team\\papers\\report.pdf');
  assert.match(desktopShare.className, /lithic-structure-file-link/);

  const localPdf = renderMarkdownLink(false, './sub/my%20report.pdf').children[0];
  assert.equal(localPdf.attributes.href, './sub/my%20report.pdf');
  assert.match(localPdf.className, /\blithic-crawl-file\b/);
  assert.doesNotMatch(localPdf.className, /\blithic-lith-link\b/);
  assert.equal(localPdf.title, 'sub/my report.pdf');

  const localLith = renderMarkdownLink(true, './docs/other.lith').children[0];
  assert.equal(localLith.attributes.href, './docs/other.lith');
  assert.match(localLith.className, /\blithic-lith-link\b/);
  assert.doesNotMatch(localLith.className, /\blithic-crawl-file\b/);

  const other = renderMarkdownLink(false, 'not/a/file').children[0];
  assert.equal(other.tagName, undefined, 'a relative target without ./ keeps the old literal text');
  assert.equal(other.textContent, '[Open](not/a/file)');
});

test('StructureTable relative file links take their folder from the link-base tiddler', () => {
  const sourceTitle = '$:/lithic/folder-crawl/source';
  const wiki = createWiki();
  wiki.addTiddler(new FakeTiddler({ title: sourceTitle, folder: 'team', path: 'C:\\docs\\team' }));

  const browser = renderMarkdownLink(false, './sub/my%20report.pdf', { wiki, linkBase: sourceTitle }).children[0];
  assert.equal(browser.attributes.href, 'file:///C:/docs/team/sub/my%20report.pdf');
  assert.match(browser.className, /\blithic-crawl-file\b/);
  assert.equal(browser.title, 'sub/my report.pdf');

  const desktop = renderMarkdownLink(true, './sub/my%20report.pdf', { wiki, linkBase: sourceTitle }).children[0];
  assert.equal(desktop.attributes.href, './sub/my%20report.pdf', 'the desktop link is resolved at click time');

  // Fixing the one source tiddler moves the rendered link: no row has a baked folder path.
  wiki.addTiddler(new FakeTiddler({ title: sourceTitle, folder: 'moved', path: 'D:\\moved\\share' }));
  const moved = renderMarkdownLink(false, './sub/my%20report.pdf', { wiki, linkBase: sourceTitle }).children[0];
  assert.equal(moved.attributes.href, 'file:///D:/moved/share/sub/my%20report.pdf');

  // A UNC source folder in a browser becomes the file URL with a host.
  wiki.addTiddler(new FakeTiddler({ title: sourceTitle, folder: 'team', path: '\\\\files\\share\\team' }));
  const network = renderMarkdownLink(false, './papers/report.pdf', { wiki, linkBase: sourceTitle }).children[0];
  assert.equal(network.attributes.href, 'file://files/share/team/papers/report.pdf');

  // The older JSON text form of the source tiddler is still read, and the variable form of
  // the link-base reference works too.
  wiki.addTiddler(new FakeTiddler({ title: sourceTitle, text: JSON.stringify({ folder: 'team', path: 'C:\\docs\\team' }) }));
  const legacy = renderMarkdownLink(false, './a.txt', { wiki, variable: sourceTitle }).children[0];
  assert.equal(legacy.attributes.href, 'file:///C:/docs/team/a.txt');

  // A target that steps up out of the source folder falls back to the relative href.
  const escaped = renderMarkdownLink(false, './../outside.txt', { wiki, linkBase: sourceTitle }).children[0];
  assert.equal(escaped.attributes.href, './../outside.txt');
});
