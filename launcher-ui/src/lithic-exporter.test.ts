import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// The in-wiki .lith exporter is wikitext, so it cannot be unit-tested by
// importing it, but the three mistakes that shipped bugs are all visible in
// its source text, and each one is easy to reintroduce while "simplifying" the
// markup. They are pinned here instead:
//
//   1. Transcluding $:/core/templates/tid-tiddler prefixes every block with a
//      blank line (that template starts with a newline), and an export that
//      begins with a blank line was being read as a file with no title. Which
//      the engine will not boot around, so the mount white-screened.
//   2. A bare `-[prefix[x]]` exclusion run is re-evaluated against non-shadow
//      tiddlers only, so every engine shadow survived it and a baseline tiddler
//      landed in a user's export.
//   3. The export default was the word "tiddlers". TiddlyWiki jargon, and not
//      the name of anything in Lithic.
const EXPORTER = new URL('../../wiki/local-plugins/lithic-core/$__lithic_exporter_lith.tid', import.meta.url);
const source = fs.readFileSync(EXPORTER, 'utf8').replace(/\r\n/g, '\n');
const bodyStart = source.indexOf('\n\n');
const fields = Object.fromEntries(
  source
    .slice(0, bodyStart)
    .split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()])
);
const body = source.slice(bodyStart + 2);

test('the exporter renders blocks itself instead of transcluding the core template', () => {
  assert.ok(!body.includes('$:/core/templates/tid-tiddler'), 'core tid-tiddler template is what prefixed exports with a blank line');
  assert.match(body, /<\$fields exclude="text bag creator modifier"/, 'fields are rendered by the exporter, without the desktop author fields');
  assert.match(body, /<\$view field="text" format="text"\/>/, 'the body is rendered by the exporter');
});

test('the first block cannot open with a blank line', () => {
  assert.ok(!body.startsWith('\n'), 'the exporter body itself must not begin with a newline');
  assert.ok(!/counter="counter">\s*\n/.test(body), 'nothing whitespace-only between the list and the first block');
  assert.match(body, /counter="counter"><\$fields/, 'the first block starts immediately after the list opens');
});

test('baseline exclusions are source-qualified so shadows are subtracted too', () => {
  const sourced = [...body.matchAll(/-\[all\[tiddlers\+shadows\]prefix\[([^\]]+)\]/g)].map((m) => m[1]);
  for (const prefix of ['~', '$:/plugins/lithic/ephemeral/', '$:/boot/', '$:/core', '$:/themes', '$:/temp', '$:/state', '$:/status', '$:/HistoryList']) {
    assert.ok(sourced.includes(prefix), `exclusion for ${prefix} must name a source, else shadows survive it`);
  }
  assert.ok(!/-\s*\[prefix\[/.test(body), 'a bare -[prefix[..]] run is evaluated against tiddlers only and misses every shadow');
});

// The Tauri desktop injects the machine identity as TiddlyWiki's user name, so core stamps
// `creator` and `modifier` on every tiddler edited there. An exported file leaves this device,
// so the exporter drops both fields from every block while keeping the timestamps.
test('the .lith export strips creator and modifier from every tiddler', () => {
  assert.match(body, /<\$fields exclude="text bag creator modifier"/);
});

// The three HTML app exporters render whole tiddlers through core's JSON store templates. They
// set `stripAuthorFields`, and the templates owned by lithic-core add creator/modifier to the
// `$jsontiddler` exclude list only while that flag is set, so Save Wiki and every other export
// keep their fields.
test('every HTML app exporter strips creator and modifier through the overridden store templates', () => {
  for (const file of [
    '$__lithic_exporters_export-to-new-wiki.tid',
    '$__lithic_exporters_html-app-readonly.tid',
    '$__lithic_exporters_html-app-readonly-no-queries.tid',
    '$__lithic_exporters_html-app-readonly-search.tid'
  ]) {
    const exporter = fs
      .readFileSync(new URL(`../../wiki/local-plugins/lithic-core/${file}`, import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    assert.match(exporter, /\\define stripAuthorFields\(\) yes/, `${file} sets the strip flag`);
    assert.match(exporter, /\{\{\$:\/core\/templates\/tiddlywiki5\.html\}\}/, `${file} still renders the core template`);
  }
  const jsonTemplate = fs.readFileSync(
    new URL('../../wiki/local-plugins/lithic-core/$__core_templates_html-json-tiddler.tid', import.meta.url),
    'utf8'
  );
  assert.match(
    jsonTemplate,
    /exclude=\{\{\{ \[<stripAuthorFields>match\[yes\]then\[creator modifier\]\] \}\}\}/,
    'the JSON template strips creator/modifier only when the exporter asks'
  );
  const skinnyTemplate = fs.readFileSync(
    new URL('../../wiki/local-plugins/lithic-core/$__core_templates_html-json-skinny-tiddler.tid', import.meta.url),
    'utf8'
  );
  assert.match(
    skinnyTemplate,
    /exclude=\{\{\{ \[<stripAuthorFields>match\[yes\]then\[text creator modifier\]else\[text\]\] \}\}\}/,
    'the skinny template keeps excluding text and adds the author fields only when asked'
  );
});

// Collapsed nodes belong to the Lith, so the .lith export keeps Streams' visibility state
// while still dropping the rest of `$:/state`.
test('the export keeps the Streams collapsed-node state but drops other state', () => {
  assert.match(body, /-\[all\[tiddlers\+shadows\]prefix\[\$:\/state\]!prefix\[\$:\/state\/sq\/streams\/visibility\/\]\]/);
});

// Story-river fold state travels only for tiddlers on the default home stream and
// the top Favorite, through the shared filter the save and export paths all name.
test('the export keeps home and top-favorite story-river fold state through the shared filter', () => {
  assert.match(body, /\[subfilter\{\$:\/lithic\/config\/FoldedStateFilter\}\]/);
});

test('the shared fold-state filter covers the default home stream and the top Favorite only', () => {
  const helper = fs
    .readFileSync(new URL('../../wiki/local-plugins/lithic-core/$__lithic_config_FoldedStateFilter.tid', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const helperBody = helper.slice(helper.indexOf('\n\n') + 2);
  assert.match(helperBody, /\[subfilter\{\$:\/DefaultTiddlers\}\]/);
  assert.match(helperBody, /\[tag\[Favorite\]first\[\]\]/);
  assert.match(helperBody, /\+\[addprefix\[\$:\/state\/folded\/\]\]/);
  assert.match(helperBody, /\+\[is\[tiddler\]\]/);
});

// Per-table StructureTable row-code column state travels through the same shared filter.
test('the export keeps StructureTable row-code column state through the shared filter', () => {
  assert.match(body, /\[subfilter\{\$:\/lithic\/config\/StructureTableStateFilter\}\]/);
});

test('the shared table-state filter covers only the row-code state family', () => {
  const helper = fs
    .readFileSync(new URL('../../wiki/local-plugins/lithic-core/$__lithic_config_StructureTableStateFilter.tid', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const helperBody = helper.slice(helper.indexOf('\n\n') + 2);
  assert.match(helperBody, /\[all\[tiddlers\]prefix\[\$:\/state\/lithic\/structuretable\/rowcode\/\]\]/);
});

// The layout is view state: which layout a Lith was last looked at in says nothing about
// what the document holds, and the whiteboard writes `$:/layout` on every press. A separate
// filter (the engine's `$:/config/SaverFilter`, `$:/core/save/all`, and the launcher's own
// save filter) carries the same exclusion; this pins the export half.
test('the export drops the layout, which is view state rather than content', () => {
  assert.match(body, /-\[\[\$:\/layout\]\]/, 'the exported document must not carry the layout it was viewed in');
});

test('the exported file is named after the query, never "tiddlers"', () => {
  assert.ok(fields.filename, 'the exporter declares a filename');
  assert.match(fields.filename, /prefix\[\$:\/config\/TiddlyTools\/Filters\/\]/, 'a saved query supplies the name');
  assert.match(fields.filename, /field:filter<exportFilter>/, 'matched against the filter being exported');
  assert.match(fields.filename, /~\[\[export\]\]/, 'and falls back to "export"');
  // The old default was the literal filename `tiddlers`; `all[tiddlers+shadows]`
  // is a filter operator and says nothing about the name the user sees.
  assert.ok(!/\b(tiddlers|untitled)\b(?![+\]])/i.test(fields.filename), 'no TiddlyWiki jargon as a literal name');
});
