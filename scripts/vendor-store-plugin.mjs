#!/usr/bin/env node
/**
 * scripts/vendor-store-plugin.mjs
 *
 * The updater for STORE plugins: applications that the Lithic Plugin Library offers but the
 * shipped wiki never carries.
 *
 * Its two siblings cover the other shapes. `external.yml` + `mirror.js` fetch a third-party
 * plugin into a gitignored cache and build it into the wiki. `vendored.yml` +
 * `vendor-libraries.mjs` bake ONE library file INTO a Lithic plugin. This covers a third shape:
 * a whole application (a release archive of many files) that a user installs from the store when
 * they want it.
 *
 *   node scripts/vendor-store-plugin.mjs            fetch every entry and rewrite its .tid
 *   node scripts/vendor-store-plugin.mjs --check    offline: does the .tid body match the lock?
 *   node scripts/vendor-store-plugin.mjs --dry-run  fetch, validate and report, write nothing
 *   node scripts/vendor-store-plugin.mjs --from x.zip   use a local archive instead of GitHub
 *   node scripts/vendor-store-plugin.mjs --only name    one entry
 *
 * WHY ONE TIDDLER: a site build is hundreds of files. As tiddlers that is hundreds of files in
 * the repo, hundreds of entries in the library JSON and an unreviewable diff. As one JSON body it
 * is one tracked file, one hash, and the widget that mounts the app parses it once.
 *
 * WHY THE VALIDATION IS STRICT: the app runs inside the wiki, offline, over `file://`. A site
 * build that references a CDN, or that splits its JavaScript into chunks the browser must fetch,
 * cannot work there. Those are facts about the archive, so they are checked here and a bad
 * release fails the build instead of reaching somebody's wiki.
 *
 * Everything this script writes is DERIVED. Do not hand-edit a generated `.tid`: run the script.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const DEFAULT_MANIFEST = path.join(REPO_ROOT, 'store.yml');
const DEFAULT_LOCK = path.join(REPO_ROOT, 'store-lock.json');
const FETCH_TIMEOUT_MS = 120_000;

/** Binary extensions. Everything not listed here is read as UTF-8 and checked for NUL bytes. */
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|pdf|wasm|zip|mp3|ogg|wav|mp4|webm)$/i;

const MIME = {
  html: 'text/html',
  htm: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  txt: 'text/plain',
  csv: 'text/csv',
  map: 'application/json',
  wasm: 'application/wasm',
};

export function mimeOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// ---------------------------------------------------------------------------------------
// Tiddler shape. The same rules as the vendored libraries: CRLF, no trailing newline,
// front matter kept verbatim, body replaced.
// ---------------------------------------------------------------------------------------

export function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n');
}

export function splitTiddler(text) {
  const normalized = normalizeNewlines(text);
  const separator = normalized.indexOf('\r\n\r\n');
  if (separator === -1) return { frontMatter: normalized, body: '' };
  return {
    frontMatter: normalized.slice(0, separator),
    body: normalized.slice(separator + 4).replace(/^(?:\r\n)+/, ''),
  };
}

export function buildTiddler(frontMatter, body) {
  const front = normalizeNewlines(frontMatter).replace(/(?:\r\n)+$/, '');
  const content = normalizeNewlines(body).replace(/(?:\r\n)+$/, '');
  return `${front}\r\n\r\n${content}`;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------------------
// ZIP reading. Node has no zip reader, and the only thing this needs is "name -> bytes", so a
// small reader over the central directory is enough. Deflate and stored are the two methods a
// release archive uses.
// ---------------------------------------------------------------------------------------

function findEndOfCentralDirectory(buf) {
  const lowest = Math.max(0, buf.length - 66_000);
  for (let at = buf.length - 22; at >= lowest; at--) {
    if (buf.readUInt32LE(at) === 0x06054b50) return at;
  }
  throw new Error('not a zip archive: no end-of-central-directory record');
}

export function readZip(buf) {
  const eocd = findEndOfCentralDirectory(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`bad central directory entry at ${offset}`);
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    // Some archivers write Windows separators into the archive (PowerShell's Compress-Archive is
    // one of them), so paths are normalized here rather than trusted.
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/g, '/');
    if (name.endsWith('/')) {
      offset += 46 + nameLength + extraLength + commentLength;
      continue;
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`bad local header for ${name}`);
    }
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buf.subarray(start, start + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    if (uncompressedSize && data.length !== uncompressedSize) {
      throw new Error(`size mismatch for ${name}: ${data.length} vs ${uncompressedSize}`);
    }
    entries.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (entries.length === 0) throw new Error('zip archive is empty');
  return entries;
}

/**
 * Drop one shared top-level folder (`site/circuitjs.html` -> `circuitjs.html`), which is how both
 * a zipped `site/` directory and GitHub's own source archives arrive.
 */
export function stripCommonRoot(entries) {
  if (entries.length === 0) return entries;
  const roots = new Set(entries.map((e) => (e.name.includes('/') ? e.name.split('/')[0] : '')));
  if (roots.size !== 1) return entries;
  const [root] = [...roots];
  if (!root) return entries;
  return entries.map((e) => ({ name: e.name.slice(root.length + 1), data: e.data }));
}

export function normalisePath(name) {
  const parts = name.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function looksBinary(name, data) {
  if (BINARY_EXT.test(name)) return true;
  const head = data.subarray(0, 8000);
  return head.includes(0);
}

// ---------------------------------------------------------------------------------------
// Validation. Each of these is a way the app would look fine in the archive and fail in a wiki.
// ---------------------------------------------------------------------------------------

/**
 * A load from another host cannot work offline, so it is not an acceptable release artifact.
 *
 * Only things a page FETCHES count. An `<a href="https://…">` is a link a person clicks, which
 * costs nothing offline and is how an About page credits its sources, so it is not a load.
 */
export function findExternalLoads(text) {
  const hits = [];
  const patterns = [
    /<script\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//gi,
    /<link\b[^>]*\bhref\s*=\s*["']\s*(?:https?:)?\/\//gi,
    /<(?:img|source|video|audio|iframe|embed|object)\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//gi,
    /\bsrcset\s*=\s*["'][^"']*(?:https?:)?\/\//gi,
    /url\(\s*["']?\s*(?:https?:)?\/\//gi,
    /@import\s+(?:url\()?["']?\s*(?:https?:)?\/\//gi,
  ];
  for (const pattern of patterns) {
    const found = text.match(pattern);
    if (found) hits.push(...found.map((m) => m.trim()));
  }
  return hits;
}

/**
 * A module build that splits its code into chunks fetches those chunks at run time. Inside a
 * `srcdoc` frame there is nothing to fetch them from, so the only builds that work are ones whose
 * JavaScript is already whole.
 */
export function findChunkImports(text) {
  const hits = [];
  const patterns = [/\bimport\s*\(\s*["']\.{0,2}\//g, /\bimport\s*\(\s*`\.{0,2}\//g];
  for (const pattern of patterns) {
    const found = text.match(pattern);
    if (found) hits.push(...found);
  }
  return hits;
}

/**
 * Turn archive entries into the JSON body the widget reads:
 *   { entry, files: { path: { mime, text } | { mime, b64 } } }
 */
export function buildPayload(entries, entryName) {
  const stripped = stripCommonRoot(entries);
  const files = {};
  let textBytes = 0;
  for (const { name, data } of stripped) {
    const key = normalisePath(name);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (looksBinary(key, data)) {
      files[key] = { mime: mimeOf(key), b64: data.toString('base64') };
    } else {
      const text = data.toString('utf8');
      files[key] = { mime: mimeOf(key), text };
      textBytes += text.length;
    }
  }
  const entry = normalisePath(entryName);
  if (!files[entry] || files[entry].b64 !== undefined) {
    throw new Error(`entry "${entry}" is missing from the archive (or is not text)`);
  }
  return { entry, files, textBytes };
}

/**
 * Everything that must hold before an archive is baked. Returns the payload plus the facts worth
 * printing; throws on anything that would fail in a wiki.
 */
export function validateArchive(entries, spec) {
  const payload = buildPayload(entries, spec.entry);
  const problems = [];

  if (spec.minBytes && payload.textBytes < spec.minBytes) {
    problems.push(`text bytes ${payload.textBytes} is under minBytes ${spec.minBytes}`);
  }

  const entryText = payload.files[payload.entry].text;
  for (const needle of spec.expect ?? []) {
    const found =
      entryText.includes(needle) ||
      Object.entries(payload.files).some(([name, file]) => file.text !== undefined && file.text.includes(needle));
    if (!found) problems.push(`expected string not found anywhere in the archive: ${JSON.stringify(needle)}`);
  }

  for (const [name, file] of Object.entries(payload.files)) {
    if (file.text === undefined) continue;
    const external = findExternalLoads(file.text);
    if (external.length) {
      problems.push(`${name} loads from another host: ${external.slice(0, 3).join(', ')}`);
    }
  }

  for (const [name, file] of Object.entries(payload.files)) {
    if (!/\.(m?js)$/i.test(name) || file.text === undefined) continue;
    const chunks = findChunkImports(file.text);
    if (chunks.length) {
      problems.push(`${name} fetches its own chunks at run time (${chunks[0]}), so inline it in one bundle`);
    }
  }

  // The entry must actually reference files that are in the archive, or the app will 404 itself.
  for (const ref of entryText.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#?]+)["']/gi)) {
    const target = ref[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
    const key = normalisePath(path.posix.join(path.posix.dirname(payload.entry), target));
    if (!payload.files[key]) problems.push(`${payload.entry} references ${target}, which is not in the archive`);
  }

  if (problems.length) throw new Error(problems.join('\n  '));
  return payload;
}

// ---------------------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------------------

function assetUrl(spec) {
  if (spec.url) return spec.url;
  const repo = spec.repo;
  if (!repo) throw new Error(`${spec.name}: needs repo or url`);
  const base = !spec.tag || spec.tag === 'latest'
    ? `https://github.com/${repo}/releases/latest/download`
    : `https://github.com/${repo}/releases/download/${spec.tag}`;
  return `${base}/${spec.asset}`;
}

async function download(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { bytes, etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') };
  } finally {
    clearTimeout(timer);
  }
}

function frontMatterFor(spec) {
  return [
    `title: ${spec.title}`,
    'type: application/x-lithic-store-app',
    'modifier: vendor-store-plugin',
    '',
  ].join('\r\n');
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function refreshEntry(spec, options, lock) {
  const url = assetUrl(spec);
  let bytes;
  let etag;
  let lastModified;
  if (options.from) {
    bytes = fs.readFileSync(options.from);
  } else {
    ({ bytes, etag, lastModified } = await download(url));
  }
  const entries = readZip(bytes);
  const payload = validateArchive(entries, spec);
  const body = JSON.stringify(payload);
  const target = path.join(REPO_ROOT, spec.target);

  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const frontMatter = existing ? splitTiddler(existing).frontMatter : normalizeNewlines(frontMatterFor(spec)).replace(/(?:\r\n)+$/, '');
  const tiddler = buildTiddler(frontMatter, body);

  if (!options.dryRun) writeText(target, tiddler);

  lock[spec.name] = {
    url,
    ...(spec.tag ? { tag: spec.tag } : {}),
    entry: payload.entry,
    files: Object.keys(payload.files).length,
    textBytes: payload.textBytes,
    bytes: bytes.length,
    assetSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    bodySha256: sha256(body),
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
  };

  if (spec.licence) {
    const licenceTarget = path.join(REPO_ROOT, spec.licence.target);
    let licenceText;
    if (options.licence) {
      // A local --from bake has no network, so the licence comes from a file beside the archive.
      licenceText = fs.readFileSync(path.resolve(options.licence), 'utf8');
    } else if (options.from) {
      licenceText = null;
    } else {
      const licenceUrl = spec.licence.url.startsWith('http')
        ? spec.licence.url
        : `https://raw.githubusercontent.com/${spec.repo}/${!spec.tag || spec.tag === 'latest' ? 'HEAD' : spec.tag}/${spec.licence.url}`;
      licenceText = (await download(licenceUrl)).bytes.toString('utf8');
    }
    if (licenceText !== null) {
      const licenceExisting = fs.existsSync(licenceTarget) ? fs.readFileSync(licenceTarget, 'utf8') : '';
      const licenceFront = licenceExisting
        ? splitTiddler(licenceExisting).frontMatter
        : normalizeNewlines([`title: ${spec.licence.title}`, 'type: text/plain', '', ''].join('\r\n')).replace(/(?:\r\n)+$/, '');
      const licenceTiddler = buildTiddler(licenceFront, licenceText);
      if (!options.dryRun) writeText(licenceTarget, licenceTiddler);
      lock[spec.name].licence = {
        target: spec.licence.target,
        bodySha256: sha256(normalizeNewlines(licenceText).replace(/(?:\r\n)+$/, '')),
      };
    }
  }

  const record = lock[spec.name];
  console.log(
    `${options.dryRun ? 'would write' : 'wrote'} ${spec.target}: ${record.files} files, ` +
      `${(record.textBytes / 1024).toFixed(0)} kB text, ${(record.bytes / 1024).toFixed(0)} kB archive`,
  );
}

function checkEntry(spec, lock) {
  const problems = [];
  const record = lock[spec.name];
  if (!record) problems.push(`${spec.name}: no lock entry (run npm run vendor:store)`);
  const target = path.join(REPO_ROOT, spec.target);
  if (!fs.existsSync(target)) {
    problems.push(`${spec.name}: ${spec.target} is missing (run npm run vendor:store once the asset is published)`);
    return problems;
  }
  const body = splitTiddler(fs.readFileSync(target, 'utf8')).body;
  if (record && sha256(body) !== record.bodySha256) {
    problems.push(`${spec.name}: ${spec.target} does not match store-lock.json (edited by hand, or not refreshed)`);
  }
  if (record && record.url !== assetUrl(spec)) {
    problems.push(`${spec.name}: lock was fetched from ${record.url}, manifest now says ${assetUrl(spec)}`);
  }
  if (spec.licence) {
    const licenceFile = path.join(REPO_ROOT, spec.licence.target);
    if (!fs.existsSync(licenceFile)) {
      problems.push(`${spec.name}: ${spec.licence.target} is missing`);
    } else if (record && record.licence) {
      const licenceBody = splitTiddler(fs.readFileSync(licenceFile, 'utf8')).body.replace(/(?:\r\n)+$/, '');
      if (sha256(licenceBody) !== record.licence.bodySha256) {
        problems.push(`${spec.name}: ${spec.licence.target} does not match store-lock.json`);
      }
    }
  }
  return problems;
}

function parseArgs(argv) {
  const options = { check: false, dryRun: false, only: null, from: null, licence: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--only') options.only = argv[++i];
    else if (arg === '--from') options.from = argv[++i];
    else if (arg === '--licence') options.licence = argv[++i];
    else if (arg === '--manifest') options.manifest = argv[++i];
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifestPath = options.manifest ? path.resolve(options.manifest) : DEFAULT_MANIFEST;
  if (!fs.existsSync(manifestPath)) {
    console.error(`store: ${manifestPath} not found`);
    process.exit(1);
  }
  const specs = loadYaml(fs.readFileSync(manifestPath, 'utf8')) || [];
  const selected = options.only ? specs.filter((s) => s.name === options.only) : specs;
  if (selected.length === 0) {
    console.error(`store: no entries${options.only ? ` matched --only ${options.only}` : ''}`);
    process.exit(1);
  }
  const lockPath = path.join(REPO_ROOT, 'store-lock.json');
  const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : {};

  if (options.check) {
    const problems = selected.flatMap((spec) => checkEntry(spec, lock));
    for (const problem of problems) console.error(`store: ${problem}`);
    if (problems.length) process.exit(1);
    console.log(`store: ${selected.length} ${selected.length === 1 ? 'plugin' : 'plugins'} match the lock`);
    return;
  }

  for (const spec of selected) {
    try {
      await refreshEntry(spec, options, lock);
    } catch (error) {
      console.error(`store: ${spec.name}: ${error.message}`);
      process.exit(1);
    }
  }
  if (!options.dryRun) {
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    console.log(`store: wrote ${path.relative(REPO_ROOT, lockPath)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`store: ${error.stack || error.message}`);
    process.exit(1);
  });
}
