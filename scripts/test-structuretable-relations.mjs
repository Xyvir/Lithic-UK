import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tweaksDir = path.join(repoRoot, 'wiki/local-plugins/lithic-tweaks');
const schemaPath = path.join(tweaksDir, '$__lithic_modules_structuretable_schema.js.tid');
const graphPath = path.join(tweaksDir, '$__lithic_modules_parentgraph_graph.js.tid');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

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
    filterTiddlers(filter) {
      if (filter === '[all[tiddlers]has[structure-schema]]') {
        return [...store.keys()].filter((title) => store.get(title).fields['structure-schema'] !== undefined).sort();
      }
      if (filter === '[prefix[$:/lithic/schemas/]]') {
        return [...store.keys()].filter((title) => title.startsWith('$:/lithic/schemas/')).sort();
      }
      throw new Error(`Unexpected filter in test wiki: ${filter}`);
    },
  };
}

function loadSchemaLib() {
  const sandbox = {
    exports: {},
    require: () => ({}),
    $tw: { Tiddler: FakeTiddler },
    console,
  };
  sandbox.window = {};
  vm.createContext(sandbox);
  new vm.Script(moduleBody(schemaPath), { filename: schemaPath }).runInContext(sandbox);
  return sandbox.exports;
}

function loadGraphLib(schemaLib) {
  const sandbox = {
    exports: {},
    require(id) {
      if (id === '$:/lithic/modules/structuretable/schema.js') return schemaLib;
      throw new Error(`Unexpected require: ${id}`);
    },
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(moduleBody(graphPath), { filename: graphPath }).runInContext(sandbox);
  return sandbox.exports;
}

const PARENT_SCHEMA = '$:/lithic/schemas/parent-case';
const CHILD_SCHEMA = '$:/lithic/schemas/child-case';

function addSchema(wiki, title, description, attributes) {
  wiki.addTiddler(new FakeTiddler({
    title,
    description,
    type: 'application/json',
    text: JSON.stringify({ attributes }),
  }));
}

function addRow(wiki, title, fields) {
  wiki.addTiddler(new FakeTiddler({ title, ...fields }));
}

function setupWiki() {
  const wiki = createWiki();
  addSchema(wiki, PARENT_SCHEMA, 'Parent Schema', [
    { type: 'Entry', name: 'Code', mask: '' },
  ]);
  addSchema(wiki, CHILD_SCHEMA, 'Child Schema', [
    { type: 'Entry', name: 'Label', mask: '' },
    { type: 'Relation', name: 'Parent', mask: 'Code', targetSchema: PARENT_SCHEMA },
  ]);
  addRow(wiki, 'Parent 1', { 'structure-schema': PARENT_SCHEMA, Code: 'Alpha' });
  addRow(wiki, 'Parent 2', { 'structure-schema': PARENT_SCHEMA, Code: 'Beta' });
  addRow(wiki, 'Parent 3', { 'structure-schema': PARENT_SCHEMA, Code: 'alpha' });
  addRow(wiki, 'Child 1', { 'structure-schema': CHILD_SCHEMA, Label: 'One', Parent: 'beta' });
  addRow(wiki, 'Child 2', { 'structure-schema': CHILD_SCHEMA, Label: 'Two', Parent: 'ALPHA' });
  return wiki;
}

function relationAttr(lib, wiki) {
  const schema = lib.loadSchema(wiki, CHILD_SCHEMA);
  return {
    schema,
    attr: schema.attributes.find((attribute) => attribute.name === 'Parent'),
  };
}

test('Parent matching and validation ignore case but keep exact spacing', () => {
  const wiki = setupWiki();
  const lib = loadSchemaLib();
  const { schema, attr } = relationAttr(lib, wiki);

  assert.deepEqual(plain(lib.getRelationMatches(wiki, schema, CHILD_SCHEMA, attr, 'BETA')), ['Parent 2']);
  assert.deepEqual(plain(lib.getRelationMatches(wiki, schema, CHILD_SCHEMA, attr, 'aLpHa')), ['Parent 1', 'Parent 3']);
  assert.deepEqual(plain(lib.getRelationMatches(wiki, schema, CHILD_SCHEMA, attr, 'alpha ')), []);

  const context = { wiki, schema, schemaTitle: CHILD_SCHEMA, rowTitle: 'Child 1' };
  assert.deepEqual(plain(lib.validateValue(attr, 'beta', context)), { valid: true });
  assert.deepEqual(plain(lib.validateValue(attr, 'Gamma', context)), { valid: false, reason: 'No matching row' });
  assert.equal(
    lib.validationHint('No matching row', attr),
    'Parent does not exist: double check the spelling or create a matching parent to fix this warning.',
  );
});

test('relation options dedupe case variants and keep the first spelling', () => {
  const wiki = setupWiki();
  const lib = loadSchemaLib();
  const { schema, attr } = relationAttr(lib, wiki);

  assert.deepEqual(plain(lib.getRelationValues(wiki, schema, CHILD_SCHEMA, attr, 'Child 1')), ['Alpha', 'Beta']);
  assert.equal(wiki.getTiddler('Parent 1').fields.Code, 'Alpha');
  assert.equal(wiki.getTiddler('Parent 2').fields.Code, 'Beta');
  assert.equal(wiki.getTiddler('Parent 3').fields.Code, 'alpha');
});

test('Parent graph links rows whose values differ only by case', () => {
  const wiki = setupWiki();
  const lib = loadSchemaLib();
  const graph = loadGraphLib(lib).buildGraph(wiki, { rootTitle: 'Child 1', walk: 'up' });

  assert.equal(graph.error, null);
  assert.equal(graph.edgeCount, 1);
  assert.equal(graph.nodeCount, 2);
  assert.match(graph.source, /\["One"\]/);
  assert.match(graph.source, /\["Beta"\]/);

  const multi = loadGraphLib(lib).buildGraph(wiki, { rootTitle: 'Child 2', walk: 'up' });
  assert.equal(multi.error, null);
  assert.equal(multi.edgeCount, 2);
  assert.equal(multi.nodeCount, 3);
});

test('an optional Parent column accepts a blank root value and keeps the flag through parsing', () => {
  const wiki = setupWiki();
  const lib = loadSchemaLib();
  const { schema } = relationAttr(lib, wiki);
  const parent = schema.attributes.find((attribute) => attribute.name === 'Parent');
  const optional = { ...plain(parent), optional: true };
  assert.deepEqual(
    plain(lib.validateValue(optional, '', { wiki, schema, schemaTitle: CHILD_SCHEMA })),
    { valid: true }
  );
  assert.deepEqual(plain(lib.validateValue(optional, 'Gamma', { wiki, schema, schemaTitle: CHILD_SCHEMA })), {
    valid: false,
    reason: 'No matching row'
  });
  const parsed = lib.parseSchemaText(JSON.stringify({ attributes: [optional] }));
  assert.equal(parsed.attributes[0].optional, true);
});

test('folder graphs show a per-folder summary with file count and total size', () => {
  const wiki = createWiki();
  const schemaTitle = '$:/lithic/schemas/folder-tree';
  addSchema(wiki, schemaTitle, 'Folder Tree', [
    { type: 'Entry', name: 'File', mask: '' },
    { type: 'Entry', name: 'Path', mask: '' },
    { type: 'Relation', name: 'Parent', mask: 'Path', targetSchema: schemaTitle, optional: true },
    { type: 'Choice', name: 'Status', mask: 'Indexed; Folder' },
  ]);
  const addFolderRow = (title, fields) => addRow(wiki, title, { 'structure-schema': schemaTitle, ...fields });
  addFolderRow('(root)', { File: 'team', Path: '/', Parent: '', Status: 'Folder' });
  addFolderRow('papers', { File: 'papers', Path: 'papers', Parent: '/', Status: 'Folder' });
  addFolderRow('papers/2026', { File: '2026', Path: 'papers/2026', Parent: 'papers', Status: 'Folder' });
  addFolderRow('empty', { File: 'empty', Path: 'empty', Parent: '/', Status: 'Folder' });
  addFolderRow('empty/deep', { File: 'deep', Path: 'empty/deep', Parent: 'empty', Status: 'Folder' });
  addFolderRow('notes.txt', { File: 'notes.txt', Path: 'notes.txt', Parent: '/', Status: 'Indexed', Size: String(2 * 1024 * 1024) });
  addFolderRow('papers/summary.txt', { File: 'summary.txt', Path: 'papers/summary.txt', Parent: 'papers', Status: 'Indexed', Size: String(512 * 1024) });
  addFolderRow('papers/2026/report.pdf', { File: 'report.pdf', Path: 'papers/2026/report.pdf', Parent: 'papers/2026', Status: 'Indexed', Size: String(1536 * 1024) });

  const graph = loadGraphLib(loadSchemaLib()).buildGraph(wiki, { schemaRef: 'Folder Tree', folders: 'Status=Folder' });
  assert.equal(graph.error, null);
  assert.equal(graph.nodeCount, 3);
  assert.equal(graph.edgeCount, 2);
  assert.match(graph.source, /\["team<br\/>Contains 3 files totalling 4 MB"\]/);
  assert.match(graph.source, /\["papers<br\/>Contains 2 files totalling 2 MB"\]/);
  assert.match(graph.source, /\["2026<br\/>Contains 1 file totalling 1.5 MB"\]/);
  assert.ok(!/empty/.test(graph.source), 'folders with no files below them are hidden');
  assert.ok(!/notes\.txt|summary\.txt|report\.pdf/.test(graph.source), 'file leaves are counted, not drawn');
});

test('collapsed folder graphs fold non-branch folders into the nearest drawn parent', () => {
  const wiki = createWiki();
  const schemaTitle = '$:/lithic/schemas/folder-tree';
  addSchema(wiki, schemaTitle, 'Folder Tree', [
    { type: 'Entry', name: 'File', mask: '' },
    { type: 'Entry', name: 'Path', mask: '' },
    { type: 'Relation', name: 'Parent', mask: 'Path', targetSchema: schemaTitle, optional: true },
    { type: 'Choice', name: 'Status', mask: 'Indexed; Folder' },
  ]);
  const addFolderRow = (title, fields) => addRow(wiki, title, { 'structure-schema': schemaTitle, ...fields });
  addFolderRow('(root)', { File: 'team', Path: '/', Parent: '', Status: 'Folder' });
  addFolderRow('bak', { File: 'bak', Path: 'bak', Parent: '/', Status: 'Folder' });
  addFolderRow('bak/journals', { File: 'journals', Path: 'bak/journals', Parent: 'bak', Status: 'Folder' });
  addFolderRow('bak/journals/2025_08_13', { File: '2025_08_13', Path: 'bak/journals/2025_08_13', Parent: 'bak/journals', Status: 'Folder' });
  addFolderRow('bak/journals/2025_08_14', { File: '2025_08_14', Path: 'bak/journals/2025_08_14', Parent: 'bak/journals', Status: 'Folder' });
  addFolderRow('bak/journals/2025_08_15', { File: '2025_08_15', Path: 'bak/journals/2025_08_15', Parent: 'bak/journals', Status: 'Folder' });
  addFolderRow('bak/draws', { File: 'draws', Path: 'bak/draws', Parent: 'bak', Status: 'Folder' });
  addFolderRow('bak/draws/2025-10-21', { File: '2025-10-21', Path: 'bak/draws/2025-10-21', Parent: 'bak/draws', Status: 'Folder' });
  addFolderRow('plugins', { File: 'plugins', Path: 'plugins', Parent: '/', Status: 'Folder' });
  addFolderRow('plugins/one', { File: 'one', Path: 'plugins/one', Parent: 'plugins', Status: 'Folder' });
  addFolderRow('plugins/one/deep', { File: 'deep', Path: 'plugins/one/deep', Parent: 'plugins/one', Status: 'Folder' });
  const MB = String(1024 * 1024);
  addFolderRow('bak/journals/2025_08_13/a.md', { File: 'a.md', Path: 'bak/journals/2025_08_13/a.md', Parent: 'bak/journals/2025_08_13', Status: 'Indexed', Size: MB });
  addFolderRow('bak/journals/2025_08_14/b.md', { File: 'b.md', Path: 'bak/journals/2025_08_14/b.md', Parent: 'bak/journals/2025_08_14', Status: 'Indexed', Size: MB });
  addFolderRow('bak/journals/2025_08_15/c.md', { File: 'c.md', Path: 'bak/journals/2025_08_15/c.md', Parent: 'bak/journals/2025_08_15', Status: 'Indexed', Size: MB });
  addFolderRow('bak/draws/2025-10-21/d.excalidraw', { File: 'd.excalidraw', Path: 'bak/draws/2025-10-21/d.excalidraw', Parent: 'bak/draws/2025-10-21', Status: 'Indexed', Size: MB });
  addFolderRow('plugins/one/deep/e.bin', { File: 'e.bin', Path: 'plugins/one/deep/e.bin', Parent: 'plugins/one/deep', Status: 'Indexed', Size: MB });

  const graph = loadGraphLib(loadSchemaLib()).buildGraph(wiki, { schemaRef: 'Folder Tree', folders: 'Status=Folder', collapse: 'yes' });
  assert.equal(graph.error, null);
  assert.equal(graph.nodeCount, 3, 'only the root, bak and journals branch are drawn');
  assert.equal(graph.edgeCount, 2);
  assert.match(graph.source, /\["team<br\/>Contains 5 files totalling 5 MB"\]/);
  assert.match(graph.source, /\["bak<br\/>Contains 4 files totalling 4 MB"\]/);
  assert.match(graph.source, /\["journals<br\/>Contains 3 files totalling 3 MB"\]/);
  assert.ok(!/2025_|draws|plugins|deep|one/.test(graph.source), 'non-branch folders are folded into their drawn parent');
  assert.match(graph.source, /n0 --> n1/);
  assert.match(graph.source, /n1 --> n2/);
});
