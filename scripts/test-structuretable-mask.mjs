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

function loadSchema() {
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

const SCHEMA_TITLE = '$:/lithic/schemas/table-test';
const TABLE_TITLE = 'Table';

function setupWidget({ attrs, rows = [] }) {
  const wiki = createWiki();
  const { lib: schemaLib } = loadSchema(wiki);
  const { WidgetClass } = loadWidget(wiki, schemaLib);
  wiki.addTiddler(new FakeTiddler({ title: SCHEMA_TITLE, type: 'application/json', text: '{}' }));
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
    schemaInfo: { title: SCHEMA_TITLE, schema: { attributes: attrs, body: 'default body' } },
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
  return { wiki, schemaLib, widget };
}

test('mask syntax uses trailing star repeats, letters with accents, and decimal digits', () => {
  const { lib } = loadSchema();
  assert.equal(lib.validateMask('@*', 'Tyler'), true);
  assert.equal(lib.validateMask('@*', 'Tyler37'), false);
  assert.equal(lib.validateMask('@*', 'José'), true);
  assert.equal(lib.validateMask('@*', 'Łukasz'), true);
  assert.equal(lib.validateMask('@*', ''), false);
  assert.equal(lib.validateMask('#*', '12.50'), true);
  assert.equal(lib.validateMask('#*', '7'), true);
  assert.equal(lib.validateMask('#*', '.'), false);
  assert.equal(lib.validateMask('#', '5'), true);
  assert.equal(lib.validateMask('#', '.'), false);
  assert.equal(lib.validateMask('##', '37'), true);
  assert.equal(lib.validateMask('##', '3.7'), false);
  assert.equal(lib.validateMask('?*', 'a b'), true);
  assert.equal(lib.validateMask('$*', '!?'), true);
  assert.equal(lib.validateMask('$*', 'a'), false);
  assert.equal(lib.validateMask('\\@', '@'), true);
  assert.equal(lib.validateMask('\\@', 'a'), false);
  assert.equal(lib.validateMask('*@', '*a'), true);
});

test('Entry attributes accept blank masks and bare * accepts non-whitespace text', () => {
  const { lib } = loadSchema();
  assert.equal(lib.validateMask('*', 'hello'), true);
  assert.equal(lib.validateMask('*', 'hello-world'), true);
  assert.equal(lib.validateMask('*', 'hello world'), false);
  assert.equal(lib.validateMask('*', ''), false);
  assert.equal(lib.validateMask('*', '   '), false);
  assert.equal(lib.validateMask('INV-*', 'INV-123'), true);
  assert.equal(lib.validateMask('INV-*', 'INV-'), false);
  assert.equal(lib.maskInsert('*', 'ab', 2, ' '), null);
  assert.equal(lib.maskInsert('*', 'ab', 2, 'c').value, 'abc');
  const blank = { type: 'Entry', name: 'Note', mask: '' };
  assert.equal(lib.validateValue(blank, 'anything with spaces').valid, true);
  assert.equal(lib.validateValue(blank, 'plain').valid, true);
  assert.equal(lib.validateValue({ type: 'Entry', name: 'Code', mask: '*~##' }, '[[AB]] [[12]]').valid, true);
  assert.equal(lib.validateValue({ type: 'Entry', name: 'Code', mask: '*' }, 'hello world').valid, false);
  const parsed = lib.parseSchemaText(JSON.stringify({ attributes: [
    { type: 'Entry', name: 'Name', mask: '*' },
    { type: 'Choice', name: 'Kind', mask: 'A; B' },
  ] }));
  assert.equal(parsed.attributes[0].type, 'Entry');
  assert.equal(parsed.attributes[1].type, 'Choice');
});

test('tokenized masks validate and store as bracketed TW title lists', () => {
  const { lib } = loadSchema();
  assert.equal(lib.isTokenizedMask('@*~##'), true);
  assert.equal(lib.isTokenizedMask('@*'), false);
  assert.equal(lib.maskTokenCount('@*~@*~#'), 3);
  assert.equal(lib.validateMask('@*~##', '[[Tyler]] [[37]]'), true);
  assert.equal(lib.validateMask('@*~##', 'Tyler~37'), true);
  assert.equal(lib.validateMask('@*~##', '[[José]] [[37]]'), true);
  assert.equal(lib.validateMask('@*~##', '[[Tyler]] [[3a]]'), false);
  assert.equal(lib.validateMask('@*~##', '[[Tyler]]'), false);
  assert.equal(lib.validateMask('@*~##', '[[Tyler]] [[37]] [[x]]'), false);
  assert.equal(lib.validateMask('@*~##', 'Tyler~'), false);
  assert.equal(lib.validateMask('?*~?*', '[[John Doe]] [[Smith]]'), true);
  assert.equal(lib.maskEncodeValue('@*~##', 'Tyler~37'), '[[Tyler]] [[37]]');
  assert.equal(lib.maskEncodeValue('@*~@*', 'John Doe~Smith'), '[[John Doe]] [[Smith]]');
  assert.equal(lib.maskEncodeValue('@*~##', 'Tyler'), '[[Tyler]]');
  assert.equal(lib.maskEncodeValue('@*', 'Tyler'), 'Tyler');
  assert.equal(lib.maskDecodeValue('@*~##', '[[Tyler]] [[37]]'), 'Tyler~37');
  assert.equal(lib.maskDisplayValue('@*~##', '[[Tyler]] [[37]]'), 'Tyler 37');
  assert.equal(lib.maskPrepareValue('@*~##', '[[Tyler]] [[37]]'), 'Tyler~37');
});

test('mask errors reject empty tokens and escaped tildes', () => {
  const { lib } = loadSchema();
  assert.equal(lib.maskError('@*~##'), null);
  assert.equal(lib.maskError('@*~'), 'Each token needs a mask.');
  assert.equal(lib.maskError('~##'), 'Each token needs a mask.');
  assert.equal(lib.maskError('@*~~##'), 'Each token needs a mask.');
  assert.equal(lib.maskError('a\\~b'), 'Tilde is always a token separator and cannot be escaped.');
  assert.equal(lib.maskError('a\\\\~b'), null);
  assert.equal(lib.maskError('   '), 'Mask is empty.');
  assert.equal(lib.maskError('@*'), null);
});

test('tokenized mask hint marks the tilde separator and input keeps trailing-repeat formatting', () => {
  const { lib } = loadSchema();
  const emptyParts = plain(lib.maskDisplay('@*~##', '', 0));
  const sep = emptyParts.find((part) => part.text === '~');
  assert.ok(sep);
  assert.equal(sep.separator, true);
  assert.equal(sep.hint, true);
  const typedParts = plain(lib.maskDisplay('@*~##', 'Tyler~37', 5));
  const typedSep = typedParts.find((part) => part.text === '~');
  assert.ok(typedSep);
  assert.equal(typedSep.separator, true);
  assert.equal(typedSep.hint, false);
  assert.equal(lib.maskInsert('@*~##', 'Tyler', 5, '3').value, 'Tyler~3');
  assert.equal(lib.maskInsert('@*~##', 'Tyler', 5, '~').value, 'Tyler~');
  assert.equal(lib.maskPaste('#*', '12', 2, '.5').value, '12.5');
  assert.equal(lib.maskPaste('@* @*', '', 0, 'Tyler~Doe').value, 'Tyler Doe');
  assert.equal(lib.maskPaste('@*~@*', '', 0, 'Tyler~Doe').value, 'TylerDoe');
});

test('paste import expands tokenized attributes into bracketed title lists and sanitizes tildes on mask cells', () => {
  const tokenAttrs = [
    { type: 'Entry', name: 'Name', mask: '@*~##' },
    { type: 'Entry', name: 'Role', mask: '' },
  ];
  const { wiki, schemaLib, widget } = setupWidget({ attrs: tokenAttrs });
  const count = widget.importClipboardRows([['Tyler', '37', 'Admin']], null);
  assert.equal(count, 1);
  const rowTitle = schemaLib.getRowsForTable(wiki, SCHEMA_TITLE, TABLE_TITLE)[0];
  const row = wiki.getTiddler(rowTitle);
  assert.equal(row.fields.Name, '[[Tyler]] [[37]]');
  assert.equal(row.fields.Role, 'Admin');
  assert.equal(schemaLib.maskDisplayValue(tokenAttrs[0].mask, row.fields.Name), 'Tyler 37');

  const compact = setupWidget({ attrs: tokenAttrs });
  compact.widget.importClipboardRows([['Tyler~37', 'Admin']], null);
  const compactTitle = compact.schemaLib.getRowsForTable(compact.wiki, SCHEMA_TITLE, TABLE_TITLE)[0];
  assert.equal(compact.wiki.getTiddler(compactTitle).fields.Name, '[[Tyler]] [[37]]');

  const sanitized = setupWidget({ attrs: tokenAttrs });
  sanitized.widget.importClipboardRows([['Ty~ler', '37', 'Admin']], null);
  const sanitizedTitle = sanitized.schemaLib.getRowsForTable(sanitized.wiki, SCHEMA_TITLE, TABLE_TITLE)[0];
  assert.equal(sanitized.wiki.getTiddler(sanitizedTitle).fields.Name, '[[Ty ler]] [[37]]');

  const free = setupWidget({
    attrs: [
      { type: 'Entry', name: 'Label', mask: '' },
      { type: 'Entry', name: 'Note', mask: '' },
    ],
  });
  free.widget.importClipboardRows([['A~B', 'x']], null);
  const freeTitle = free.schemaLib.getRowsForTable(free.wiki, SCHEMA_TITLE, TABLE_TITLE)[0];
  assert.equal(free.wiki.getTiddler(freeTitle).fields.Label, 'A~B');
});

test('Choice masks accept a tiddler reference or a literal list, never both', () => {
  const wiki = createWiki();
  wiki.addTiddler(new FakeTiddler({ title: 'Choices', text: 'one; two; three' }));
  wiki.addTiddler(new FakeTiddler({ title: 'Blank', text: '  \n ' }));
  const { lib } = loadSchema();
  assert.equal(lib.choiceListTitle('{{Choices}}'), 'Choices');
  assert.equal(lib.choiceListTitle('one; {{Choices}}'), '');
  assert.deepEqual(plain(lib.resolveChoices(wiki, '{{Choices}}')), {
    choices: ['one', 'two', 'three'],
    sourceTitle: 'Choices',
    error: null,
  });
  assert.deepEqual(plain(lib.resolveChoices(wiki, 'one; {{Choices}}')).choices, ['one', '{{Choices}}']);
  assert.deepEqual(plain(lib.resolveChoices(wiki, 'A; B; A')).choices, ['A', 'B']);
  assert.equal(lib.resolveChoices(wiki, '{{Blank}}').error, 'Blank does not contain a choice list');
  assert.equal(lib.resolveChoices(wiki, '{{Missing}}').error, 'Missing does not contain a choice list');
  const attr = { type: 'Choice', name: 'Kind', mask: '{{Choices}}' };
  assert.equal(lib.validateValue(attr, 'two', { wiki }).valid, true);
  assert.deepEqual(plain(lib.validateValue(attr, 'four', { wiki })), { valid: false, reason: 'Not an allowed choice' });
  assert.deepEqual(plain(lib.validateValue({ type: 'Choice', name: 'Kind', mask: '{{Missing}}' }, 'one', { wiki })), {
    valid: false,
    reason: 'Missing does not contain a choice list',
  });
  assert.equal(
    lib.validationHint('Does not match mask', { mask: 'INV-*' }),
    'Value does not match the column mask "INV-*": change the value to match the required format to fix this warning.',
  );
  assert.equal(
    lib.validationHint('Missing does not contain a choice list'),
    'Choice list "Missing" is missing or empty: check the spelling or create that tiddler with choices separated by semicolons to fix this warning.',
  );
});

test('schema save keeps a Choice tiddler reference verbatim and reports an invalid list', () => {
  const { wiki, widget } = setupWidget({ attrs: [{ type: 'Choice', name: 'Kind', mask: '{{Choices}}' }] });
  wiki.addTiddler(new FakeTiddler({ title: 'Choices', text: 'one; two' }));
  widget.schemaAttributes = [{ type: 'Choice', name: 'Kind', mask: '{{Choices}}', targetSchema: '', originalName: 'Kind' }];
  assert.equal(widget.commitSchema(), true);
  assert.equal(JSON.parse(wiki.getTiddler(SCHEMA_TITLE).fields.text).attributes[0].mask, '{{Choices}}');

  const empty = setupWidget({ attrs: [{ type: 'Choice', name: 'Kind', mask: '{{Blank}}' }] });
  empty.wiki.addTiddler(new FakeTiddler({ title: 'Blank', text: '' }));
  empty.widget.schemaAttributes = [{ type: 'Choice', name: 'Kind', mask: '{{Blank}}', targetSchema: '', originalName: 'Kind' }];
  assert.equal(empty.widget.commitSchema(), false);
  assert.equal(empty.widget.statusMessage, 'Blank does not contain a choice list');
  assert.equal(empty.widget.statusLinkTitle, 'Blank');
});

test('schema save keeps an optional column flag', () => {
  const { wiki, widget } = setupWidget({ attrs: [{ type: 'Relation', name: 'Parent', mask: 'Label', targetSchema: 'Other' }] });
  widget.schemaAttributes = [{ type: 'Relation', name: 'Parent', mask: 'Label', targetSchema: 'Other', optional: true, originalName: 'Parent' }];
  assert.equal(widget.commitSchema(), true);
  const saved = JSON.parse(wiki.getTiddler(SCHEMA_TITLE).fields.text).attributes[0];
  assert.equal(saved.optional, true);
});

test('cell saves encode tokenized mask values as bracketed TW title lists', () => {
  const attrs = [{ type: 'Entry', name: 'Name', mask: '@*~##' }];
  const { wiki, widget } = setupWidget({ attrs, rows: [{ title: 'Row1' }] });
  assert.equal(widget.writeCellValue('Row1', 'Name', 'Tyler~37'), true);
  assert.equal(wiki.getTiddler('Row1').fields.Name, '[[Tyler]] [[37]]');
});

test('Datetime masks select a kind and validate canonical date and time values', () => {
  const { lib } = loadSchema();
  const attr = (mask) => ({ type: 'Datetime', name: 'When', mask });
  assert.deepEqual(plain(lib.datetimeKinds()), ['date', 'monthday', 'datetime', 'time']);
  assert.equal(lib.datetimeKind('date'), 'date');
  assert.equal(lib.datetimeKind(' DATE '), 'date');
  assert.equal(lib.datetimeKind('bogus'), '');
  assert.equal(lib.datetimeKindLabel('monthday'), 'Date (no year)');
  assert.equal(lib.datetimePlaceholder('datetime'), 'YYYY-MM-DDTHH:mm');

  assert.equal(lib.validateValue(attr('date'), '2024-02-29').valid, true);
  assert.equal(lib.validateValue(attr('date'), '2026-02-29').valid, false);
  assert.equal(lib.validateValue(attr('date'), '2026-02-30').valid, false);
  assert.equal(lib.validateValue(attr('date'), '2026-13-01').valid, false);
  assert.equal(lib.validateValue(attr('date'), '26-08-17').valid, false);

  assert.equal(lib.validateValue(attr('monthday'), '--08-17').valid, true);
  assert.equal(lib.validateValue(attr('monthday'), '--02-29').valid, true);
  assert.equal(lib.validateValue(attr('monthday'), '--02-30').valid, false);
  assert.equal(lib.validateValue(attr('monthday'), '2026-08-17').valid, false);

  assert.equal(lib.validateValue(attr('datetime'), '2026-08-17T14:30').valid, true);
  assert.equal(lib.validateValue(attr('datetime'), '2026-08-17T14:30:45').valid, true);
  assert.equal(lib.validateValue(attr('datetime'), '2026-08-17T24:00').valid, false);
  assert.equal(lib.validateValue(attr('datetime'), '2026-08-17 14:30').valid, false);

  assert.equal(lib.validateValue(attr('time'), '14:30').valid, true);
  assert.equal(lib.validateValue(attr('time'), '00:00').valid, true);
  assert.equal(lib.validateValue(attr('time'), '24:00').valid, false);
  assert.equal(lib.validateValue(attr('time'), '14:60').valid, false);
  assert.equal(lib.validateValue(attr('time'), '14:30:45').valid, false);

  assert.deepEqual(plain(lib.validateValue(attr('bogus'), '2026-08-17')), { valid: false, reason: 'Unknown datetime kind' });
  assert.equal(lib.datetimeDisplayValue('date', '2026-08-17'), '2026-08-17');
  assert.equal(lib.journalTitleForDatetime('date', '2026-08-17'), '');
  const parsed = lib.parseSchemaText(JSON.stringify({ attributes: [{ type: 'Datetime', name: 'When', mask: 'date' }] }));
  assert.equal(parsed.attributes[0].type, 'Datetime');
  assert.equal(parsed.attributes[0].mask, 'date');
});

test('schema save stores a Datetime kind in the mask and rejects a missing kind', () => {
  const { wiki, widget } = setupWidget({ attrs: [{ type: 'Datetime', name: 'When', mask: 'date' }] });
  widget.schemaAttributes = [{ type: 'Datetime', name: 'When', mask: 'date', targetSchema: '', originalName: 'When' }];
  assert.equal(widget.commitSchema(), true);
  const saved = JSON.parse(wiki.getTiddler(SCHEMA_TITLE).fields.text).attributes[0];
  assert.equal(saved.type, 'Datetime');
  assert.equal(saved.mask, 'date');

  const bad = setupWidget({ attrs: [{ type: 'Datetime', name: 'When', mask: 'Thursday' }] });
  bad.widget.schemaAttributes = [{ type: 'Datetime', name: 'When', mask: 'Thursday', targetSchema: '', originalName: 'When' }];
  assert.equal(bad.widget.commitSchema(), false);
  assert.match(bad.widget.statusMessage, /needs a kind/);
});
