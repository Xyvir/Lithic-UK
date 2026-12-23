import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tweaksDir = path.join(repoRoot, 'wiki/local-plugins/lithic-tweaks');
const schemaPath = path.join(tweaksDir, '$__lithic_modules_structuretable_schema.js.tid');
const filterPath = path.join(tweaksDir, '$__lithic_filters_structuretable-child-rows.js.tid');
const cloudPath = path.join(repoRoot, 'wiki/local-plugins/lithic-core/$__plugins_kebi_tiddlystudy-references_filters.tid');

function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

class FakeTiddler {
  constructor(fields) {
    this.fields = { ...fields };
  }
}

function createWiki() {
  const store = new Map();
  return {
    store,
    addTiddler(tiddler) {
      store.set(tiddler.fields.title, tiddler);
    },
    getTiddler(title) {
      return store.get(title);
    },
    getTiddlerText(title, fallback) {
      const tiddler = store.get(title);
      return tiddler && typeof tiddler.fields.text === 'string' ? tiddler.fields.text : fallback;
    },
    filterTiddlers(filter) {
      if (filter !== '[prefix[$:/lithic/schemas/]]') {
        throw new Error(`Unexpected filter in test wiki: ${filter}`);
      }
      return [...store.keys()].filter((title) => title.startsWith('$:/lithic/schemas/')).sort();
    },
  };
}

function loadFilter() {
  const sandbox = { exports: {}, require: () => ({}), console };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(schemaPath), { filename: schemaPath }).runInContext(sandbox);
  const schemaLib = sandbox.exports;
  const filterSandbox = {
    exports: {},
    require(id) {
      if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
      throw new Error(`Unexpected require: ${id}`);
    },
    console,
  };
  vm.createContext(filterSandbox);
  new vm.Script(moduleBody(filterPath), { filename: filterPath }).runInContext(filterSandbox);
  return { schemaLib, filter: filterSandbox.exports['structuretable-child-rows'] };
}

const SCHEMA_TITLE = '$:/lithic/schemas/cloud';
const OTHER_SCHEMA_TITLE = '$:/lithic/schemas/other';
const TABLE_TITLE = 'Cloud Table';
const OTHER_TABLE_TITLE = 'Other Table';

function addSchema(wiki, title, description, text) {
  wiki.addTiddler(new FakeTiddler({
    title,
    description,
    tags: ['$:/tags/StructureSchema'],
    type: 'application/json',
    text: text !== undefined ? text : JSON.stringify({ attributes: [{ type: 'Entry', name: 'Label', mask: '' }] }),
  }));
}

function addRow(wiki, title, fields) {
  wiki.addTiddler(new FakeTiddler({
    title,
    tags: [TABLE_TITLE],
    ...fields,
  }));
}

function setupWiki() {
  const wiki = createWiki();
  addSchema(wiki, SCHEMA_TITLE, 'Cloud Schema');
  addSchema(wiki, OTHER_SCHEMA_TITLE, 'Other Schema');
  wiki.addTiddler(new FakeTiddler({
    title: TABLE_TITLE,
    tags: [],
    type: 'text/vnd.tiddlywiki',
    text: '<$structuretable schema="Cloud Schema"/>',
  }));
  wiki.addTiddler(new FakeTiddler({
    title: OTHER_TABLE_TITLE,
    tags: [],
    type: 'text/vnd.tiddlywiki',
    text: '<$structuretable schema="Other Schema"/>',
  }));
  addRow(wiki, 'Valid Field Row', {
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
    Label: 'Valid',
  });
  addRow(wiki, 'Valid Tag Row', {
    'structure-schema': SCHEMA_TITLE,
    Label: 'Valid tag fallback',
  });
  addRow(wiki, 'Valid Blank Row', {
    'structure-schema': SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
  });
  addRow(wiki, 'Orphan Wrong Schema', {
    'structure-schema': OTHER_SCHEMA_TITLE,
    'structure-table': TABLE_TITLE,
  });
  addRow(wiki, 'Orphan Missing Schema', {
    'structure-table': TABLE_TITLE,
  });
  addRow(wiki, 'Orphan Missing Schema Tiddler', {
    'structure-schema': '$:/lithic/schemas/gone',
    'structure-table': TABLE_TITLE,
  });
  addRow(wiki, 'Orphan Table Conflict', {
    'structure-schema': SCHEMA_TITLE,
    'structure-table': OTHER_TABLE_TITLE,
  });
  addRow(wiki, 'Other Valid Row', {
    tags: [OTHER_TABLE_TITLE],
    'structure-schema': OTHER_SCHEMA_TITLE,
    'structure-table': OTHER_TABLE_TITLE,
  });
  wiki.addTiddler(new FakeTiddler({
    title: 'Plain Tagged Note',
    tags: [TABLE_TITLE],
    text: 'not a row',
  }));
  return wiki;
}

function runFilter(wiki, filter, titles, { operand = '', currentTiddler = TABLE_TITLE } = {}) {
  const results = [];
  const source = (callback) => {
    for (const title of titles) callback(wiki.getTiddler(title), title);
  };
  const returned = filter(source, { operand }, {
    wiki,
    widget: { getVariable: (name) => (name === 'currentTiddler' ? currentTiddler : undefined) },
  });
  for (const title of returned) results.push(title);
  return results;
}

test('structuretable-child-rows returns shown rows and leaves orphans and other tiddlers alone', () => {
  const wiki = setupWiki();
  const { filter } = loadFilter();
  const titles = [...wiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(
    runFilter(wiki, filter, titles).sort(),
    ['Valid Blank Row', 'Valid Field Row', 'Valid Tag Row']
  );
});

test('structuretable-child-rows accepts an operand table title and ignores other tables', () => {
  const wiki = setupWiki();
  const { filter } = loadFilter();
  const titles = [...wiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(runFilter(wiki, filter, titles, { operand: OTHER_TABLE_TITLE }), ['Other Valid Row']);
  assert.deepEqual(runFilter(wiki, filter, titles, { operand: 'Missing Table' }), []);
  assert.deepEqual(runFilter(wiki, filter, titles, { currentTiddler: '' }), []);
});

test('structuretable-child-rows keeps rows when the table schema is unresolved or does not match', () => {
  const { filter } = loadFilter();

  const missingSchemaWiki = setupWiki();
  missingSchemaWiki.getTiddler(TABLE_TITLE).fields.text = '<$structuretable schema="Missing Schema"/>';
  const titles = [...missingSchemaWiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(runFilter(missingSchemaWiki, filter, titles), []);

  const mismatchedWiki = setupWiki();
  mismatchedWiki.getTiddler(TABLE_TITLE).fields.text = '<$structuretable schema="Other Schema"/>';
  const mismatchTitles = [...mismatchedWiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(runFilter(mismatchedWiki, filter, mismatchTitles), ['Orphan Wrong Schema']);

  const brokenSchemaWiki = setupWiki();
  brokenSchemaWiki.getTiddler(SCHEMA_TITLE).fields.text = '{ not json';
  const brokenTitles = [...brokenSchemaWiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(runFilter(brokenSchemaWiki, filter, brokenTitles), []);
});

test('structuretable-child-rows reads the parse tree and falls back to quoted widgets', () => {
  const { filter } = loadFilter();

  const parsedWiki = setupWiki();
  parsedWiki.getTiddler(TABLE_TITLE).fields.text = 'table rendered through a variable';
  parsedWiki.parseText = () => ({
    tree: [{
      type: 'widget',
      widget: 'structuretable',
      attributes: { schema: { type: 'string', value: 'Cloud Schema' } },
      children: [],
    }],
  });
  const parsedTitles = [...parsedWiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(
    runFilter(parsedWiki, filter, parsedTitles).sort(),
    ['Valid Blank Row', 'Valid Field Row', 'Valid Tag Row']
  );

  const quotedWiki = setupWiki();
  quotedWiki.getTiddler(TABLE_TITLE).fields.text = "<$structuretable\n  class='demo'\n  schema='Cloud Schema'/>";
  const quotedTitles = [...quotedWiki.store.keys()].filter((title) => !title.startsWith('$:/lithic/schemas/'));
  assert.deepEqual(
    runFilter(quotedWiki, filter, quotedTitles).sort(),
    ['Valid Blank Row', 'Valid Field Row', 'Valid Tag Row']
  );
});

test('backlink cloud subtracts StructureTable child rows from every list', () => {
  const text = readFileSync(cloudPath, 'utf8');
  const uses = text.match(/ -\[structuretable-child-rows\[\]\]/g) || [];
  assert.equal(uses.length, 4);
});
