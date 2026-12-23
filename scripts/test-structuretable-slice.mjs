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

function loadWidget(schemaLib) {
  function Widget() {}
  Widget.prototype.initialise = function () {};
  Widget.prototype.destroy = function () {};
  const sandbox = {
    exports: {},
    require(id) {
      if (id === '$:/core/modules/widgets/widget.js') return { widget: Widget };
      if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
      if (id === '$:/plugins/snowgoon88/edit-comptext/completion.js') throw new Error('no completion');
      if (id === '$:/lithic/modules/unc-path.js') throw new Error('no unc-path');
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
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener() {},
    setAttribute() {},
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

test('Invalid StructureTables saved filter chains structuretable-slice', () => {
  const text = readFileSync(invalidConfigPath, 'utf8');
  assert.match(text, /filter: \[structuretable-invalid\[\]structuretable-slice\[invalid\]\]/);
});
