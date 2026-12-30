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
  const wiki = {
    store,
    addTiddler(tiddler) {
      store.set(tiddler.fields.title, tiddler);
    },
    addTiddlers(tiddlers) {
      for (const tiddler of tiddlers) wiki.addTiddler(tiddler);
    },
    deleteTiddler(title) {
      store.delete(title);
    },
    getTiddler(title) {
      return store.get(title);
    },
    getTiddlerText(title, fallback) {
      const tiddler = store.get(title);
      return tiddler && typeof tiddler.fields.text === 'string' ? tiddler.fields.text : fallback;
    },
    getCreationFields: () => ({}),
    getModificationFields: () => ({ modified: '20261223000000000' }),
    // TiddlyWiki's all[tiddlers] filter returns titles alphabetically. That is the
    // behaviour that used to put newly created Table-rowN rows above existing rows.
    filterTiddlers(filter) {
      if (filter !== '[all[tiddlers]has[structure-schema]]') {
        throw new Error(`Unexpected filter in test wiki: ${filter}`);
      }
      return [...store.keys()]
        .filter((title) => store.get(title).fields['structure-schema'] !== undefined)
        .sort();
    },
  };
  return wiki;
}

function loadSchema(wiki) {
  const sandbox = {
    exports: {},
    require: () => ({}),
    $tw: { Tiddler: FakeTiddler },
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = {};
  vm.createContext(sandbox);
  new vm.Script(moduleBody(schemaPath), { filename: schemaPath }).runInContext(sandbox);
  return { lib: sandbox.exports, sandbox };
}

function loadWidget(wiki, schemaLib) {
  function Widget() {}
  Widget.prototype.initialise = function () {};
  Widget.prototype.destroy = function () {};
  const requireStub = (id) => {
    if (id === '$:/core/modules/widgets/widget.js') return { widget: Widget };
    if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
    if (id === '$:/plugins/snowgoon88/edit-comptext/completion.js') throw new Error('no completion in test');
    if (id === '$:/lithic/modules/unc-path.js') throw new Error('no unc-path in test');
    throw new Error(`Unexpected require: ${id}`);
  };
  const sandbox = {
    exports: {},
    require: requireStub,
    $tw: { Tiddler: FakeTiddler },
    window: { innerWidth: 1000, innerHeight: 800 },
    document: {},
    console,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(widgetPath), { filename: widgetPath }).runInContext(sandbox);
  return { WidgetClass: sandbox.exports.structuretable, sandbox };
}

const ATTRS = [
  { type: 'Entry', name: 'Label', mask: '' },
  { type: 'Entry', name: 'Note', mask: '' },
  { type: 'Entry', name: 'Extra', mask: '' },
];
const SCHEMA_TITLE = '$:/lithic/schemas/table-test';
const ROW_BODY_STUB = '<$transclude tiddler="$:/lithic/schemas/table-test" field="row-body"/>';
const TABLE_TITLE = 'Table';
const ROW_TITLE_PATTERN = /^Table-[1-9A-HJ-NP-Za-km-z]{2}$/;

function setupWidget({ attrs = ATTRS, rows = [], schemaBody = 'default body' } = {}) {
  const wiki = createWiki();
  const { lib: schemaLib } = loadSchema(wiki);
  const { WidgetClass, sandbox } = loadWidget(wiki, schemaLib);
  wiki.addTiddler(new FakeTiddler({
    title: SCHEMA_TITLE,
    type: 'application/json',
    'row-body': schemaBody,
    text: JSON.stringify({ attributes: attrs }),
  }));
  wiki.addTiddler(new FakeTiddler({ title: TABLE_TITLE, tags: [], text: '<$structuretable schema="Test"/>' }));
  for (const row of rows) {
    wiki.addTiddler(new FakeTiddler({
      tags: [TABLE_TITLE],
      'structure-schema': SCHEMA_TITLE,
      'structure-table': TABLE_TITLE,
      ...row,
    }));
  }
  const widget = Object.create(WidgetClass.prototype);
  delete widget.initialise;
  Object.assign(widget, {
    wiki,
    schemaInfo: { title: SCHEMA_TITLE, schema: { attributes: attrs, body: schemaBody } },
    schemaTitle: SCHEMA_TITLE,
    schemaRef: 'Test',
    tableTitle: TABLE_TITLE,
    rows: plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)),
    editing: null,
    _focusNode: null,
    _rowMenuTitle: null,
    _importNotice: '',
    _destroyed: false,
    _lazyBaseTitle: '$:/state/lithic/structuretable/Table/',
    removeOutsideListener() {},
    scheduleRefresh() {
      this.refreshCalls = (this.refreshCalls || 0) + 1;
    },
  });
  return { wiki, schemaLib, widget, sandbox };
}

function pasteEvent(text) {
  const event = {
    clipboardData: {
      getData(type) {
        return type === 'text/plain' ? text : '';
      },
    },
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      this.propagationStopped = true;
    },
  };
  return event;
}

function makeInput(value, selectionStart = 0, selectionEnd = 0) {
  const listeners = new Map();
  return {
    value: value || '',
    selectionStart,
    selectionEnd,
    _lithicSaved: false,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    dispatch(type, event) {
      for (const handler of listeners.get(type) || []) handler(event);
    },
  };
}

test('parseClipboardRows parses TSV rows positionally', () => {
  const { lib } = loadSchema(createWiki());
  assert.deepEqual(plain(lib.parseClipboardRows('A\tB\nC\tD')), [['A', 'B'], ['C', 'D']]);
  assert.deepEqual(plain(lib.parseClipboardRows('"a\tb"\tc\n"line1\nline2"\td')), [
    ['a\tb', 'c'],
    ['line1\nline2', 'd'],
  ]);
});

test('parseClipboardRows handles quoted CSV, CRLF, BOM, blank rows and trimming', () => {
  const { lib } = loadSchema(createWiki());
  assert.deepEqual(
    plain(lib.parseClipboardRows('\uFEFF"Name, first","A ""quoted""\r\nline"\r\n\r\nBob,2\r\n')),
    [['Name, first', 'A "quoted"\nline'], ['Bob', '2']]
  );
  assert.deepEqual(plain(lib.parseClipboardRows(' A , B \n , \nC,D')), [['A', 'B'], ['C', 'D']]);
});

test('parseClipboardRows ignores Markdown tables but still parses plain CSV', () => {
  const { lib } = loadSchema(createWiki());
  const markdown = '| Label | Note |\n| --- | --- |\n| A | B |';
  assert.equal(lib.isMarkdownTableText(markdown), true);
  assert.deepEqual(plain(lib.parseClipboardRows(markdown)), []);
  const singleColumn = '| Label |\n| --- |\n| A |';
  assert.equal(lib.isMarkdownTableText(singleColumn), true);
  assert.deepEqual(plain(lib.parseClipboardRows(singleColumn)), []);
  assert.equal(lib.isMarkdownTableText('A | B\n--- | ---\n1 | 2'), true);
  assert.equal(lib.isMarkdownTableText('A,B\n1,2'), false);
  assert.deepEqual(plain(lib.parseClipboardRows('A,B\n1,2')), [['A', 'B'], ['1', '2']]);
});

test('saveSchema stores the row body in the row-body field and keeps JSON attributes only', () => {
  const wiki = createWiki();
  const { lib } = loadSchema(wiki);
  lib.saveSchema(wiki, SCHEMA_TITLE, 'Test', ATTRS, '**Shared** note');
  const tiddler = wiki.getTiddler(SCHEMA_TITLE);
  assert.equal(tiddler.fields['row-body'], '**Shared** note');
  assert.deepEqual(JSON.parse(tiddler.fields.text), { attributes: plain(ATTRS) });
  assert.equal(lib.loadSchema(wiki, SCHEMA_TITLE).body, '**Shared** note');
  lib.saveSchema(wiki, SCHEMA_TITLE, 'Test', ATTRS, '');
  assert.equal(wiki.getTiddler(SCHEMA_TITLE).fields['row-body'], '');
});

test('new rows always get a markdown body transcluding the schema row-body field', () => {
  const blankSetup = setupWidget({ schemaBody: '' });
  const blankTitle = blankSetup.widget.createRow();
  assert.match(blankTitle, ROW_TITLE_PATTERN);
  assert.equal(blankSetup.wiki.getTiddler(blankTitle).fields.type, 'text/markdown');
  assert.equal(blankSetup.wiki.getTiddler(blankTitle).fields.text, ROW_BODY_STUB);
  assert.ok(!ROW_BODY_STUB.startsWith('{{'), 'the row body transclusion keeps currentTiddler as the row');

  const pasteSetup = setupWidget({ schemaBody: '' });
  pasteSetup.widget.importClipboardRows([['First', 'one', 'extra']], null);
  const pastedTitles = plain(pasteSetup.schemaLib.getRowsForTable(pasteSetup.wiki, SCHEMA_TITLE, TABLE_TITLE));
  assert.equal(pastedTitles.length, 1);
  assert.match(pastedTitles[0], ROW_TITLE_PATTERN);
  const pasted = pasteSetup.wiki.getTiddler(pastedTitles[0]);
  assert.equal(pasted.fields.type, 'text/markdown');
  assert.equal(pasted.fields.text, ROW_BODY_STUB);
});

test('importClipboardRows appends rows after existing rows instead of sorting new titles to the top', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [
      { title: 'Wire 0002', Label: 'B' },
      { title: 'Wire 0001', Label: 'A' },
    ],
  });
  assert.deepEqual(plain(widget.rows), ['Wire 0001', 'Wire 0002']);

  const count = widget.importClipboardRows([['C', 'n1'], ['D', 'n2']], null);
  assert.equal(count, 2);
  assert.equal(widget._importNotice, 'Imported 2 rows.');
  const rows = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(0, 2), ['Wire 0001', 'Wire 0002']);
  assert.match(rows[2], ROW_TITLE_PATTERN);
  assert.match(rows[3], ROW_TITLE_PATTERN);
  assert.notEqual(rows[2], rows[3]);
  assert.equal(wiki.getTiddler(rows[2]).fields.Label, 'C');
  assert.equal(wiki.getTiddler(rows[2]).fields.Note, 'n1');
  assert.equal(wiki.getTiddler(rows[2]).fields.text, ROW_BODY_STUB);
  assert.equal(wiki.getTiddler(rows[2]).fields.type, 'text/markdown');
  assert.deepEqual(plain(wiki.getTiddler(rows[2]).fields.tags), [TABLE_TITLE]);
  assert.equal(wiki.getTiddler(rows[2]).fields['structure-table'], TABLE_TITLE);
});

test('two pasted blocks append in order and keep the existing structure order', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [{ title: 'Item 0001', Label: 'A' }],
  });

  widget.importClipboardRows([['B', 'b1'], ['C', 'c1']], null);
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);
  widget.importClipboardRows([['D', 'd1'], ['E', 'e1']], null);

  const rows = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE));
  assert.equal(rows.length, 5);
  assert.equal(rows[0], 'Item 0001');
  for (const title of rows.slice(1)) assert.match(title, ROW_TITLE_PATTERN);
  assert.equal(wiki.getTiddler(rows[1]).fields.Label, 'B');
  assert.equal(wiki.getTiddler(rows[2]).fields.Label, 'C');
  assert.equal(wiki.getTiddler(rows[3]).fields.Label, 'D');
  assert.equal(wiki.getTiddler(rows[4]).fields.Label, 'E');
  assert.equal(widget._importNotice, 'Imported 2 rows.');
  assert.equal(widget.refreshCalls, 2);
});

test('importClipboardRows preserves a reordered table and appends new rows after its last row', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [
      { title: 'Item 0001', Label: 'A' },
      { title: 'Item 0002', Label: 'B' },
      { title: 'Item 0003', Label: 'C' },
    ],
  });
  wiki.addTiddler(new FakeTiddler(wiki.getTiddler(TABLE_TITLE), {
    'structure-order': JSON.stringify(['Item 0003', 'Item 0001', 'Item 0002']),
  }, wiki.getModificationFields()));
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);
  assert.deepEqual(plain(widget.rows), ['Item 0003', 'Item 0001', 'Item 0002']);

  widget.importClipboardRows([['D', 'd']], null);
  const rows = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(0, 3), ['Item 0003', 'Item 0001', 'Item 0002']);
  assert.match(rows[3], ROW_TITLE_PATTERN);
});

test('importClipboardRows reuses a blank Add Row row and appends the remaining rows after it', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [{ title: 'Item 0001', Label: 'A' }, { title: 'Item 0002', Label: 'B' }],
  });

  const blankTitle = widget.createRow();
  assert.match(blankTitle, ROW_TITLE_PATTERN);
  assert.deepEqual(
    plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)),
    ['Item 0001', 'Item 0002', blankTitle]
  );
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);

  const count = widget.importClipboardRows([['First', 'one'], ['Second', 'two']], blankTitle);
  assert.equal(count, 2);
  assert.equal(wiki.getTiddler(blankTitle).fields.Label, 'First');
  assert.equal(wiki.getTiddler(blankTitle).fields.Note, 'one');
  const rows = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(0, 3), ['Item 0001', 'Item 0002', blankTitle]);
  assert.match(rows[3], ROW_TITLE_PATTERN);
  assert.notEqual(rows[3], blankTitle);
  assert.equal(wiki.getTiddler(rows[3]).fields.Label, 'Second');
  assert.equal(wiki.getTiddler(rows[3]).fields.Note, 'two');
});

test('a blank row added after a paste stays at the end for the next block', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [{ title: 'Item 0001', Label: 'A' }],
  });
  const firstBlank = widget.createRow();
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);
  widget.importClipboardRows([['B', 'b']], firstBlank);
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);

  const secondBlank = widget.createRow();
  widget.rows = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE);
  assert.match(firstBlank, ROW_TITLE_PATTERN);
  assert.match(secondBlank, ROW_TITLE_PATTERN);
  assert.notEqual(firstBlank, secondBlank);
  assert.deepEqual(
    plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)),
    ['Item 0001', firstBlank, secondBlank]
  );
  widget.importClipboardRows([['C', 'c']], secondBlank);
  assert.deepEqual(
    plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)),
    ['Item 0001', firstBlank, secondBlank]
  );
  assert.equal(wiki.getTiddler(secondBlank).fields.Label, 'C');
});

test('importClipboardRows maps columns by position, truncates extras, and leaves missing or empty cells unset', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [{ title: 'Item 0001', Label: 'A' }],
  });
  wiki.addTiddler(new FakeTiddler({
    title: 'Table-row2',
    tags: ['Other Table'],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': 'Other Table',
    Label: 'Elsewhere',
  }));

  widget.importClipboardRows([
    ['Only one'],
    ['', 'Keep', 'Drop', 'Too many'],
    ['Set', '', 'Extra value'],
  ], null);

  const imported = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)).filter((title) => title !== 'Item 0001');
  assert.equal(imported.length, 3);
  for (const title of imported) assert.match(title, ROW_TITLE_PATTERN);
  const first = wiki.getTiddler(imported[0]).fields;
  assert.equal(first.Label, 'Only one');
  assert.equal(first.Note, undefined);
  assert.equal(first.Extra, undefined);

  const second = wiki.getTiddler(imported[1]).fields;
  assert.equal(second.Label, undefined);
  assert.equal(second.Note, 'Keep');
  assert.equal(second.Extra, 'Drop');

  const third = wiki.getTiddler(imported[2]).fields;
  assert.equal(third.Label, 'Set');
  assert.equal(third.Note, undefined);
  assert.equal(third.Extra, 'Extra value');
});

test('importClipboardRows does not overwrite a non-blank preferred row', () => {
  const { wiki, schemaLib, widget } = setupWidget({
    rows: [{ title: 'Item 0001', Label: 'Original' }],
  });
  widget.importClipboardRows([['Replacement', 'note']], 'Item 0001');
  assert.equal(wiki.getTiddler('Item 0001').fields.Label, 'Original');
  assert.equal(wiki.getTiddler('Item 0001').fields.Note, undefined);
  const added = plain(schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)).filter((title) => title !== 'Item 0001');
  assert.equal(added.length, 1);
  assert.match(added[0], ROW_TITLE_PATTERN);
  assert.equal(wiki.getTiddler(added[0]).fields.Label, 'Replacement');
  assert.notEqual(wiki.getTiddler(added[0]).fields.title, undefined);
});

test('new rows use two-character Base58 table-local shortcodes with collision checks', () => {
  const { wiki, schemaLib, widget } = setupWidget();
  const first = widget.createRow();
  const second = widget.createRow();
  const pattern = /^Table-[1-9A-HJ-NP-Za-km-z]{2}$/;
  assert.match(first, pattern);
  assert.match(second, pattern);
  assert.notEqual(first, second);
  assert.equal(schemaLib.ROW_CODE_CAPACITY, 3364);
  assert.equal(schemaLib.encodeRowCode(0), '11');
  assert.equal(schemaLib.encodeRowCode(3363), 'zz');
  const seed = 1777000000000;
  const probeWiki = createWiki();
  const candidate = schemaLib.createRowTitle(probeWiki, 'Probe', SCHEMA_TITLE, null, seed);
  assert.match(candidate, /^Probe-[1-9A-HJ-NP-Za-km-z]{2}$/);
  probeWiki.addTiddler(new FakeTiddler({
    title: candidate,
    tags: ['Probe'],
    'structure-schema': SCHEMA_TITLE,
    'structure-table': 'Probe',
  }));
  assert.notEqual(schemaLib.createRowTitle(probeWiki, 'Probe', SCHEMA_TITLE, null, seed), candidate);
  assert.notEqual(schemaLib.createRowTitle(probeWiki, 'Probe', SCHEMA_TITLE, { [candidate]: true }, seed), candidate);
});

test('row codes are read from row titles and the id toggle keeps per-table state', () => {
  const { wiki, schemaLib, widget } = setupWidget();
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Table-k7'), 'k7');
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Table-1A'), '1A');
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Other-k7'), '');
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Table-k'), '');
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Table-0O'), '');
  assert.equal(schemaLib.rowCodeFromTitle('Table', 'Table-k77'), '');

  assert.equal(widget.getRowCodeStateTitle(), '$:/state/lithic/structuretable/rowcode/Table');
  assert.equal(widget.isRowCodeVisible(), false);
  widget.setShowRowCodes(true);
  assert.equal(widget.showRowCodes, true);
  assert.equal(widget.isRowCodeVisible(), true);
  assert.equal(wiki.getTiddlerText('$:/state/lithic/structuretable/rowcode/Table', ''), 'yes');
  widget.setShowRowCodes(false);
  assert.equal(widget.showRowCodes, false);
  assert.equal(widget.isRowCodeVisible(), false);
  assert.equal(wiki.getTiddler('$:/state/lithic/structuretable/rowcode/Table'), undefined);

  const spaced = setupWidget();
  spaced.widget.tableTitle = 'My Table/A';
  assert.equal(spaced.widget.getRowCodeStateTitle(), '$:/state/lithic/structuretable/rowcode/My%20Table%2FA');
});

test('long cell text is truncated with a trailing tilde and keeps the full value in its title', () => {
  const long = 'This is a very long note that should stay on one line in the table';
  const attrs = [{ type: 'Entry', name: 'Note', mask: '' }];
  const { wiki, schemaLib, widget } = setupWidget({ attrs, rows: [{ title: 'Projects-k7', Note: long }] });
  assert.equal(schemaLib.truncateCellText('short'), 'short');
  assert.equal(schemaLib.truncateCellText('x'.repeat(schemaLib.CELL_TEXT_MAX_CHARS)), 'x'.repeat(schemaLib.CELL_TEXT_MAX_CHARS));
  assert.equal(
    schemaLib.truncateCellText('x'.repeat(schemaLib.CELL_TEXT_MAX_CHARS + 1)),
    'x'.repeat(schemaLib.CELL_TEXT_MAX_CHARS - 1) + '~',
  );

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
  widget.index = schemaLib.createRowIndex(wiki);
  widget.document = {
    createElement: fakeElement,
    createTextNode: (text) => ({ textContent: text, children: [] }),
  };
  const td = fakeElement('td');
  widget.renderCell(td, 'Projects-k7', attrs[0]);
  const cell = td.children[0];
  assert.equal(cell.textContent, long.slice(0, schemaLib.CELL_TEXT_MAX_CHARS - 1) + '~');
  assert.equal(cell.title, long);
});

test('full tables report a clear message and stop adding rows', () => {
  const { wiki, widget } = setupWidget();
  const originalGetTiddler = wiki.getTiddler.bind(wiki);
  wiki.getTiddler = (title) => {
    if (title.startsWith(TABLE_TITLE + '-')) return new FakeTiddler({ title });
    return originalGetTiddler(title);
  };
  const before = wiki.store.size;
  widget.addRow();
  assert.equal(widget._importNotice, 'Table is full (3,364 rows max).');
  assert.equal(widget.refreshCalls, 1);
  assert.equal(wiki.store.size, before);
});

test('cell paste imports multi-cell data, gates single-row CSV, and leaves ordinary text alone', () => {
  const { widget } = setupWidget();
  const imported = [];
  widget.importClipboardRows = (rows, preferred) => {
    imported.push({ rows, preferred });
    return rows.length;
  };

  const labelInput = makeInput('');
  widget.bindCellImportPaste(labelInput, 'Item 0001', 'Label');

  const tsv = pasteEvent('A\tB');
  labelInput.dispatch('paste', tsv);
  assert.equal(imported.length, 1);
  assert.deepEqual(plain(imported[0].rows), [['A', 'B']]);
  assert.equal(tsv.defaultPrevented, true);
  assert.equal(tsv.propagationStopped, true);

  const noteInput = makeInput('');
  widget.bindCellImportPaste(noteInput, 'Item 0001', 'Note');
  const noteCsv = pasteEvent('A,B');
  noteInput.dispatch('paste', noteCsv);
  assert.equal(imported.length, 1);
  assert.equal(noteCsv.defaultPrevented, false);

  const nonEmptyFirst = makeInput('Keep');
  widget.bindCellImportPaste(nonEmptyFirst, 'Item 0001', 'Label');
  const rejectedCsv = pasteEvent('A,B');
  nonEmptyFirst.dispatch('paste', rejectedCsv);
  assert.equal(imported.length, 1);
  assert.equal(rejectedCsv.defaultPrevented, false);

  const selectedFirst = makeInput('Replace', 0, 7);
  widget.bindCellImportPaste(selectedFirst, 'Item 0001', 'Label');
  const selectedCsv = pasteEvent('A,B');
  selectedFirst.dispatch('paste', selectedCsv);
  assert.equal(imported.length, 2);
  assert.equal(selectedCsv.defaultPrevented, true);

  const prose = pasteEvent('Hello, world');
  labelInput.dispatch('paste', prose);
  assert.equal(imported.length, 2);
  assert.equal(prose.defaultPrevented, false);

  const quotedCsv = pasteEvent('"Hello, world",x');
  labelInput.dispatch('paste', quotedCsv);
  assert.equal(imported.length, 3);
  assert.equal(quotedCsv.defaultPrevented, true);

  const markdownInput = makeInput('');
  widget.bindCellImportPaste(markdownInput, 'Item 0001', 'Label');
  const markdown = pasteEvent('| A | B |\n| --- | --- |\n| 1 | 2 |');
  markdownInput.dispatch('paste', markdown);
  assert.equal(imported.length, 3);
  assert.equal(markdown.defaultPrevented, false);

  const singleCell = pasteEvent('one value');
  labelInput.dispatch('paste', singleCell);
  assert.equal(imported.length, 3);
  assert.equal(singleCell.defaultPrevented, false);
});

test('fillVisibleLazyChunks fills visible placeholders even without a DynaView pass', () => {
  const { wiki, widget, sandbox } = setupWidget();
  widget.document = {};
  const filled = [];
  widget._chunkPlaceholders = {
    0: { getBoundingClientRect: () => ({ left: 0, right: 600, top: 100, bottom: 500 }) },
    1: { getBoundingClientRect: () => ({ left: 0, right: 600, top: 5000, bottom: 5400 }) },
  };
  widget.fillLazyChunk = function (chunkIndex) {
    filled.push(chunkIndex);
    delete this._chunkPlaceholders[chunkIndex];
  };
  sandbox.window.innerWidth = 1000;
  sandbox.window.innerHeight = 800;

  assert.equal(widget.fillVisibleLazyChunks(), 1);
  assert.deepEqual(filled, [0]);
  assert.equal(wiki.getTiddlerText('$:/state/lithic/structuretable/Table/0'), '2');
  assert.equal(wiki.getTiddlerText('$:/state/lithic/structuretable/Table/1', ''), '');
  assert.equal(widget._chunkPlaceholders[1] !== undefined, true);
});

test('fillVisibleLazyChunks skips disconnected placeholders and schema mode cancels a pending frame', () => {
  const { wiki, widget } = setupWidget();
  widget.mode = 'table';
  widget.document = {};
  widget.refreshSelf = () => {};
  const filled = [];
  widget.fillLazyChunk = (chunkIndex) => filled.push(chunkIndex);
  widget._chunkPlaceholders = {
    0: {
      isConnected: false,
      getBoundingClientRect: () => ({ left: 0, right: 600, top: 100, bottom: 500 }),
    },
  };
  assert.equal(widget.fillVisibleLazyChunks(), 0);
  assert.deepEqual(filled, []);
  assert.equal(wiki.getTiddlerText('$:/state/lithic/structuretable/Table/0', ''), '');

  widget.scheduleLazyChunkCheck();
  assert.notEqual(widget._lazyChunkFrame, null);
  widget.enterSchemaMode();
  assert.equal(widget._lazyChunkFrame, null);
  widget.scheduleLazyChunkCheck();
  assert.equal(widget._lazyChunkFrame, null);
});
