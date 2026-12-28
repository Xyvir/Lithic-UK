import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(repoRoot, 'wiki/local-plugins/lithic-import-handler');
const dropHandlerPath = path.join(pluginDir, 'pdf-drop-handler.js.tid');
const openRequestPath = path.join(pluginDir, 'pdf-open-request.js.tid');

/**
 * The module body of a `.js.tid`: everything after its plain-text header. Both files are
 * CRLF in the repo, and the VM only ever sees the JavaScript.
 */
function moduleBody(file) {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return source.slice(source.indexOf('\n\n') + 2);
}

/**
 * A booted-enough wiki for the importer: a store, a canvas that reports pixels, and a pdf.js
 * that renders one page of text. Shared by both tests so the drop and the open-request are
 * judged against the same engine.
 */
/**
 * One page of the fake document, as the importer sees it: the `/Rotate` a page carries, and the
 * text items with the matrix that says which way each one runs. Everything defaults to one
 * upright portrait page, which is the document the existing tests are about.
 *
 * `viewports` records the rotation each render asks for, which is how the uprighting is judged:
 * the importer never turns the pixels it has already drawn, it asks pdf.js for a turned viewport.
 */
function fakePage(spec, viewports, scales) {
  const rotate = spec.rotate || 0;
  // Long enough to clear the importer's OCR text floor (40 non-space characters), so the
  // ordinary pages in these tests are never handed to OCR.
  const items = spec.items || [{ str: 'Rasterized PDF text that clears the OCR floor on every page', transform: [1, 0, 0, 1, 0, 0] }];
  return {
    rotate,
    getViewport: ({ scale, rotation } = {}) => {
      const applied = (((rotation === undefined ? rotate : rotation) % 360) + 360) % 360;
      viewports.push(applied);
      if (scales) scales.push(scale);
      // A quarter turn swaps the sides, which is what makes a sideways page a wide one.
      return applied % 180 === 0 ? { width: 600, height: 800 } : { width: 800, height: 600 };
    },
    render: () => ({ promise: Promise.resolve() }),
    getTextContent: async () => ({ items }),
  };
}

function createPdfContext({ pages = [{}], window: windowStub, ocrText = '' } = {}) {
  const listeners = {};
  const viewports = [];
  const scales = [];
  // OCR is a stub here: whether it was loaded at all is the half that matters, because a PDF
  // whose pages all have text must never inflate OCRad.
  const ocr = { loads: 0, calls: 0 };
  const tiddlers = new Map();
  const canvasRequests = [];
  const errors = [];
  const saves = [];
  // What the screen looked like at the moment of each save: the layout, and the board it
  // names. This records the live view rather than what the file ends up carrying: a save drops
  // `$:/layout` (view state, not document state), so a written Lith is not where a layout is
  // read back from. A file that carries one is read on mount, which is what the open path shows.
  const saveStates = [];
  let uuid = 0;

  class Tiddler {
    constructor(...parts) {
      this.fields = Object.assign({}, ...parts.map((part) => part?.fields ?? part));
    }
  }

  const documentPages = pages.map((spec) => fakePage(spec, viewports, scales));
  const pdfjsLib = {
    GlobalWorkerOptions: {},
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: documentPages.length,
        getPage: async (number) => documentPages[number - 1],
      }),
    }),
  };
  const wiki = {
    addTiddler(tiddler) {
      tiddlers.set(tiddler.fields.title, tiddler);
    },
    deleteTiddler(title) {
      tiddlers.delete(title);
    },
    getTiddler: (title) => tiddlers.get(title),
    getTiddlerText: (title) => tiddlers.get(title)?.fields.text ?? null,
    generateNewTitle(title) {
      let candidate = title;
      let suffix = 1;
      while (tiddlers.has(candidate)) candidate = `${title} ${suffix++}`;
      return candidate;
    },
    getCreationFields: () => ({}),
    getModificationFields: () => ({}),
    // The boards a Lith carries, which is the fallback the importer's open request asks for when
    // the container it was given holds none. Only real tiddlers count, never the whiteboard
    // plugin's blank template, so it is asked for the file's own boards rather than every board
    // this wiki can see.
    filterTiddlers: (filter) => {
      assert.match(filter, /\[all\[tiddlers\]field:type\[application\/tldr\]/);
      return [...tiddlers.values()]
        .filter((tiddler) => tiddler.fields.type === 'application/tldr')
        .map((tiddler) => tiddler.fields.title);
    },
  };
  const canvas = {
    getContext: () => ({
      drawImage: () => {},
      fillRect: () => {},
      fillStyle: '',
      getImageData: () => ({ data: [220, 25, 20, 255], width: 600, height: 800 }),
    }),
    toDataURL(type, quality) {
      canvasRequests.push([type, quality]);
      return `data:${type};base64,rasterized-pdf-page`;
    },
  };
  const context = {
    exports: {},
    globalThis: {},
    require: (title) => {
      // The drop handler's module scope asks for the archive reader a book and a Word document
      // are both unpacked with. Nothing here imports either, so the names it destructures only
      // have to exist: a test that reached one would be testing a second module.
      if (title === '$:/lithic/modules/unc-path.js') {
        const module = { exports: {} };
        const uncBody = moduleBody(
          path.join(repoRoot, 'wiki/local-plugins/lithic-core/$__lithic_modules_unc-path.js.tid')
        );
        vm.runInNewContext(uncBody, { exports: module.exports, String, RegExp });
        return module.exports;
      }
      if (title === '$:/plugins/lithic/lithic-import-handler/eml.js') {
        const module = { exports: {} };
        const emlBody = moduleBody(path.join(pluginDir, 'eml.js.tid'));
        vm.runInNewContext(emlBody, { exports: module.exports });
        return module.exports;
      }
      if (title === '$:/plugins/lithic/lithic-import-handler/epub.js') {
        // The real archive reader: the office readers below unpack real zip fixtures with it.
        const module = { exports: {} };
        vm.runInNewContext(moduleBody(path.join(pluginDir, 'epub.js.tid')), {
          exports: module.exports,
          TextDecoder,
          DecompressionStream,
          Blob,
          Response,
          console,
        });
        return module.exports;
      }
      if (title === '$:/plugins/lithic/lithic-import-handler/packed.js') {
        return {
          loadPdfJs: async () => pdfjsLib,
          loadPdfWorker: async () => ({}),
          loadOcrad: async () => {
            ocr.loads += 1;
            return (imageData) => {
              ocr.calls += 1;
              return ocrText;
            };
          },
        };
      }
      throw new Error('unexpected require: ' + title);
    },
    $tw: {
      Tiddler,
      wiki,
      // Opening a PDF writes nothing (the save the person presses is what makes the sibling), so
      // the test watches for a dispatch that must not come, and records the view it was taken of.
      rootWidget: {
        dispatchEvent: (event) => {
          saves.push(event && event.type);
          saveStates.push({
            layout: tiddlers.get('$:/layout')?.fields.text ?? null,
            board: tiddlers.get('$:/state/Whiteboard/PageLayout/tiddler')?.fields.text ?? null,
          });
        },
      },
      utils: {
        stringifyList: (items) => items.join(' '),
        parseStringArray: (value) => value ? value.split(/\s+/) : [],
        copyToClipboard: () => {},
      },
    },
    window: windowStub,
    document: {
      addEventListener: (name, listener) => { listeners[name] = listener; },
      createEvent: () => ({
        initEvent() {},
      }),
      createElement: (name) => {
        assert.equal(name, 'canvas');
        return canvas;
      },
      querySelectorAll: () => [],
    },
    crypto: { randomUUID: () => `test-uuid-${++uuid}` },
    // The picture half of a drop: a decoder that reports a size, and a reader that hands back a
    // data URL. Both answer on the next tick, the way a real one does rather than inside the
    // call that asked, which is what lets the importer await them.
    Image: class {
      constructor() {
        this.width = 400;
        this.height = 300;
        this.naturalWidth = 400;
        this.naturalHeight = 300;
      }
      set src(value) {
        this._src = value;
        setTimeout(() => this.onload && this.onload(), 0);
      }
      get src() {
        return this._src;
      }
    },
    FileReader: class {
      readAsDataURL(file) {
        setTimeout(() => {
          this.result = `data:${file.type};base64,stub-picture`;
          if (this.onload) this.onload({ target: this });
        }, 0);
      }
    },
    console: { error: (...args) => errors.push(args), log: () => {} },
    atob,
    btoa,
    TextDecoder,
    DecompressionStream,
    Blob,
    Response,
    Date,
    Math,
    Promise,
    setTimeout,
  };

  return { context, listeners, tiddlers, canvasRequests, errors, saves, saveStates, canvas, viewports, scales, ocr };
}

function loadPdfImportPlugin(options) {
  const loaded = createPdfContext(options);
  vm.runInNewContext(moduleBody(dropHandlerPath), loaded.context, { filename: dropHandlerPath });
  loaded.context.exports.startup();
  return loaded;
}

/**
 * Both modules run in one context, in boot order: the drop handler's module scope publishes
 * the render path, and the open-request module is the one whose `startup` is called.
 *
 * `handoff` is what the launcher leaves on the window: the PDF's bytes when it is importing one,
 * the container the import wrote when the Lith beside the PDF is what opens, and nothing at all
 * when that Lith is opened on its own. `tiddlers` is the file being opened, standing in for the
 * store the launcher would have written it from.
 */
function loadPdfOpenRequest({
  pages = [{}],
  handoff = { __LITHIC_PDF_IMPORT__: { filename: 'imported-doc.pdf', base64: 'AAAAAQ==' } },
  tiddlers = [],
} = {}) {
  const loaded = createPdfContext({ pages });
  tiddlers.forEach((fields) => loaded.tiddlers.set(fields.title, { fields }));
  loaded.context.window = handoff;
  vm.runInNewContext(moduleBody(dropHandlerPath), loaded.context, { filename: dropHandlerPath });
  vm.runInNewContext(moduleBody(openRequestPath), loaded.context, { filename: openRequestPath });
  return loaded;
}

/** The Lith a PDF's pages were imported into, as its own file holds it. */
const SIBLING_LITH = [
  { title: '$:/layout', text: '$:/core/ui/PageTemplate' },
  { title: 'thesis', 'stream-list': 'thesis-text thesis-whiteboard', 'stream-type': 'default', text: '' },
  { title: 'thesis-text', type: 'text/x-markdown', text: '## thesis' },
  { title: 'thesis-whiteboard', type: 'application/tldr', 'whiteboard-height': '1056px', text: '{"document":{}}' },
];

// The white board page layout, and the state that says which board it shows. Named here
// rather than imported from the module under test: this is the contract with the whiteboard
// plugin, so the test is the second place it is written down.
const FULLSCREEN_LAYOUT = '$:/plugins/linonetwo/tw-whiteboard/tiddlywiki-ui/PageLayout/WhiteBoard';
const BOARD_STATE = '$:/state/Whiteboard/PageLayout/tiddler';

test('PDF import embeds a compressed raster image in its whiteboard page', async () => {
  const { listeners, tiddlers, canvasRequests, errors, canvas, viewports } = loadPdfImportPlugin();
  const file = {
    name: 'raster-regression.pdf',
    type: 'application/pdf',
    arrayBuffer: async () => new ArrayBuffer(8),
  };
  const event = {
    type: 'drop',
    dataTransfer: { files: [file] },
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  };

  listeners.drop(event);
  for (let attempt = 0; attempt < 100 && !tiddlers.has('$:/Import'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  assert.deepEqual(errors, [], 'the importer should finish without reporting an error');
  assert.deepEqual(canvasRequests, [['image/webp', 0.75]], 'PDF pages must use WebP so a deck does not embed PNG-sized pages');
  assert.deepEqual(viewports, [0], 'an upright document is drawn at the angle it already has');
  assert.deepEqual(canvas.getContext('2d').getImageData().data, [220, 25, 20, 255], 'the canvas should contain rendered page pixels');

  const container = tiddlers.get('raster-regression');
  assert.ok(container, 'the PDF import should create its parent stream');
  const childTitles = container.fields['stream-list'].split(' ');
  const textTiddler = tiddlers.get(childTitles.find((title) => title.endsWith('-text')));
  const whiteboard = tiddlers.get(childTitles.find((title) => title.endsWith('-whiteboard')));
  assert.match(textTiddler.fields.text, /Rasterized PDF text/);
  assert.ok(whiteboard, 'the import should create a whiteboard tiddler');

  const document = JSON.parse(whiteboard.fields.text).document;
  const asset = Object.values(document.assets)[0];
  const shape = Object.values(document.pages.page.shapes)[0];
  assert.equal(asset.fileName, 'page_1.webp');
  assert.match(asset.src, /^data:image\/webp;base64,/);
  assert.deepEqual(shape.size, [600, 800]);
  assert.equal(document.assets[shape.assetId].src, asset.src);
  // A drop is an edit to the wiki already on screen, so it stays on the page it was dropped
  // on. Only a file the desktop app opened in a window of its own takes the screen over.
  assert.equal(tiddlers.has('$:/layout'), false, 'a drop leaves the layout alone, so the river keeps the page');
  assert.equal(tiddlers.has(BOARD_STATE), false, 'and names no board, because no board is full screen');
});

test('a PDF the desktop app opens becomes a new Lith beside it, full screen and unwritten', async () => {
  const { context, tiddlers, saves, saveStates } = loadPdfOpenRequest();

  context.exports.startup();
  for (let attempt = 0; attempt < 100 && !tiddlers.has('$:/StoryList'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  assert.equal(
    context.window.__LITHIC_PDF_IMPORT__,
    null,
    'the payload is taken off the window, so it cannot be read a second time or saved into the Lith'
  );
  assert.equal(
    tiddlers.get('$:/StoryList')?.fields.list,
    'imported-doc-whiteboard',
    'the board is what opens, because it is the whole point of the double-click'
  );
  assert.deepEqual(
    saves,
    [],
    'nothing is written: reading a PDF is a view, and the sibling is created by the save a person presses'
  );
  // The board opens full screen: the same four tiddlers `$:/lithic/buttons/FullscreenWhiteboard`
  // sets, so a double-click lands where the button lands rather than on a tiddler in the river.
  assert.equal(
    tiddlers.get('$:/layout')?.fields.text,
    FULLSCREEN_LAYOUT,
    'the white board layout is what draws the page, not the story river'
  );
  assert.equal(
    tiddlers.get(BOARD_STATE)?.fields.text,
    'imported-doc-whiteboard',
    'and the layout is told which board to draw, rather than falling back to the newest one'
  );
  assert.deepEqual(
    [tiddlers.get('$:/state/sidebar')?.fields.text, tiddlers.get('$:/state/notebook-sidebar')?.fields.text],
    ['no', 'no'],
    'both sidebars are out of the way, the way the control leaves them'
  );
  assert.deepEqual(
    saveStates,
    [],
    'and no view was recorded for a save, because there was none to take one of'
  );
  assert.ok(tiddlers.get('imported-doc'), 'the container tiddler still exists beside the board');
  const whiteboard = tiddlers.get('imported-doc-whiteboard');
  assert.equal(whiteboard.fields.type, 'application/tldr');
  assert.equal(whiteboard.fields['whiteboard-height'], '1056px', 'the page height follows the page shape, the same rule a drop takes');
  assert.match(tiddlers.get('imported-doc-text').fields.text, /Rasterized PDF text/);
});

// The PDF on its second visit. The Lith beside it already exists, so the launcher mounts that file
// rather than importing over it and hands over the container the import wrote instead of any bytes.
// The gesture is still opening the PDF, so the board the pages are under is what opens, over
// whatever layout that Lith was last saved in -- the river, here.
test('a PDF whose Lith already exists opens on the board its pages are under', () => {
  const { context, tiddlers, saves } = loadPdfOpenRequest({
    handoff: { __LITHIC_OPEN_BOARD__: { container: 'thesis' } },
    tiddlers: SIBLING_LITH,
  });

  context.exports.startup();

  assert.equal(
    context.window.__LITHIC_OPEN_BOARD__,
    null,
    'the ask is taken off the window, so it cannot fire a second time'
  );
  assert.equal(
    tiddlers.get('$:/layout')?.fields.text,
    FULLSCREEN_LAYOUT,
    'the board layout overrules the layout the Lith was saved in'
  );
  assert.equal(
    tiddlers.get(BOARD_STATE)?.fields.text,
    'thesis-whiteboard',
    'and the board named is the one the pages are under, rather than whichever board is newest'
  );
  assert.equal(
    tiddlers.get('$:/StoryList')?.fields.list,
    'thesis-whiteboard',
    'leaving the board hands the river back to the board, not to the page the PDF came from'
  );
  assert.deepEqual(
    [tiddlers.get('$:/state/sidebar')?.fields.text, tiddlers.get('$:/state/notebook-sidebar')?.fields.text],
    ['no', 'no'],
    'both sidebars are out of the way, the way the control leaves them'
  );
  assert.equal(tiddlers.get('thesis-text')?.fields.text, '## thesis', 'the text child is left alone');
  assert.deepEqual(
    saves,
    [],
    'nothing is saved: the file is its own text, so a save would write it over itself for nothing'
  );
});

// A Lith with no board in it: an import interrupted before its board landed, or a save pressed
// while the converter was still working. There is nothing to open, so the file is left as it
// stands rather than being given the plugin's blank template to draw.
test('an ask for a board the Lith does not hold leaves it as it stands', () => {
  const { context, tiddlers, saves } = loadPdfOpenRequest({
    handoff: { __LITHIC_OPEN_BOARD__: { container: 'half-imported' } },
    tiddlers: [
      { title: '$:/layout', text: '$:/core/ui/PageTemplate' },
      { title: 'half-imported', text: '' },
    ],
  });

  context.exports.startup();

  assert.equal(tiddlers.get('$:/layout')?.fields.text, '$:/core/ui/PageTemplate', 'the layout is not touched');
  assert.equal(tiddlers.has(BOARD_STATE), false, 'and no board is named');
  assert.equal(tiddlers.has('$:/StoryList'), false, 'nor is the river moved');
  assert.deepEqual(saves, [], 'and the file is not written');
});

// And the half that keeps the forcing honest: the same Lith opened on its own, from the launcher or
// a recents row, is not a PDF being opened and carries no ask, so it keeps what it says.
test('a Lith opened on its own keeps the layout it was saved in', () => {
  const { context, tiddlers, saves } = loadPdfOpenRequest({ handoff: {}, tiddlers: SIBLING_LITH });

  context.exports.startup();

  assert.equal(tiddlers.get('$:/layout')?.fields.text, '$:/core/ui/PageTemplate', 'the saved layout stands');
  assert.equal(tiddlers.has(BOARD_STATE), false, 'no board is forced on it');
  assert.equal(tiddlers.has('$:/StoryList'), false, 'and the river is left as the file left it');
  assert.deepEqual(saves, [], 'a plain mount writes nothing by itself');
});

// A document printed sideways is drawn upright, and the page geometry is what proves it: pdf.js
// is asked for a turned viewport rather than the pixels being turned afterwards, so the page the
// board gets is already wide rather than a tall page with a sideways picture in it.
test('a document whose text runs sideways is drawn upright', async () => {
  const sideways = { str: 'Everything on this page is written bottom to top', transform: [0, 1, -1, 0, 0, 0] };
  const { context, errors, viewports } = loadPdfImportPlugin({
    pages: [{ items: [sideways] }, { items: [sideways] }],
  });

  const imported = await context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'sideways-doc.pdf',
    () => {}
  );

  assert.deepEqual(errors, [], 'the import finishes without reporting an error');
  assert.deepEqual(viewports, [90, 90], 'both pages are asked for a quarter turn clockwise');
  const whiteboard = imported.find((tiddler) => tiddler.title === 'sideways-doc-whiteboard');
  const document = JSON.parse(whiteboard.text).document;
  const shape = Object.values(document.pages.page.shapes)[0];
  assert.deepEqual(shape.size, [800, 600], 'the page is wide, because it was turned before it was drawn');
  assert.equal(
    whiteboard['whiteboard-height'],
    '540px',
    'and the board is laid out for a landscape page, the same rule an upright document takes'
  );
});

// The other half of that rule: a page that leans one way and a page that leans another is a
// jumbled file, and straightening it would leave pages facing different ways. Nothing is turned.
test('a Tauri PDF import stores a relative external reference by default', async () => {
  const invocations = [];
  const loaded = loadPdfImportPlugin({
    pages: [{}, {}],
    window: {
      __LITHIC_LITH_PATH__: 'C:\\work\\paper_pdf.lith',
      __TAURI__: {
        core: {
          invoke: async (command, args) => {
            invocations.push({ command, args });
            if (command === 'lith_relative_path') return 'paper.pdf';
            throw new Error('unexpected command ' + command);
          },
        },
      },
    },
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'paper.pdf',
    () => {},
    { sourcePath: 'C:\\work\\paper.pdf' }
  );

  assert.equal(invocations[0].command, 'lith_relative_path');
  assert.equal(invocations[0].args.lithPath, 'C:\\work\\paper_pdf.lith');
  assert.equal(invocations[0].args.targetPath, 'C:\\work\\paper.pdf');
  const container = imported.find((tiddler) => tiddler.title === 'paper');
  const whiteboard = imported.find((tiddler) => tiddler.title === 'paper-whiteboard');
  assert.equal(container['external-pdf'], 'paper.pdf', 'the container records the relative PDF path');
  assert.equal(whiteboard['external-pdf'], 'paper.pdf', 'and so does the board');
  const document = JSON.parse(whiteboard.text).document;
  const assets = Object.values(document.assets);
  assert.equal(assets.length, 2, 'both pages have an asset');
  for (const asset of assets) {
    assert.equal(asset.src, '', 'no image bytes are stored in the board');
    assert.equal(asset.lithicExternalPdf.path, 'paper.pdf');
  }
  assert.deepEqual(assets.map((asset) => asset.lithicExternalPdf.page), [1, 2]);
  assert.equal(loaded.canvasRequests.length, 0, 'the import does not rasterize pages for an external reference');
});

test('a UNC PDF on another filesystem stores and resolves its absolute network path', async () => {
  const invocations = [];
  const shared = '\\\\fileserver\\papers\\statement.pdf';
  const loaded = loadPdfImportPlugin({
    pages: [{}],
    window: {
      __LITHIC_LITH_PATH__: 'C:\\work\\notes.lith',
      __TAURI__: {
        core: {
          invoke: async (command, args) => {
            invocations.push({ command, args });
            if (command === 'lith_relative_path') throw new Error('not on the same filesystem');
            if (command === 'read_file_base64') return 'AAAAAQ==';
            throw new Error('unexpected command ' + command);
          },
        },
      },
    },
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'statement.pdf',
    () => {},
    { sourcePath: shared }
  );
  const container = imported.find((tiddler) => tiddler.title === 'statement');
  const whiteboard = imported.find((tiddler) => tiddler.title === 'statement-whiteboard');
  assert.equal(container['external-pdf'], shared, 'the container records the absolute UNC PDF path');
  assert.equal(whiteboard['external-pdf'], shared, 'and so does the board');
  const asset = Object.values(JSON.parse(whiteboard.text).document.assets)[0];
  assert.equal(asset.src, '', 'no image bytes are stored in the board');
  assert.equal(asset.lithicExternalPdf.path, shared, 'the page descriptor carries the UNC path');
  assert.equal(invocations[0].command, 'lith_relative_path', 'a relative path is tried first when a Lith path exists');

  loaded.context.window.__TAURI__.core.invoke = async (command, args) => {
    invocations.push({ command, args });
    if (command === 'read_file_base64') return 'AAAAAQ==';
    throw new Error('unexpected command ' + command);
  };
  const rendered = await loaded.context.$tw.lithic.resolveExternalPdfPage(asset.lithicExternalPdf);
  const read = invocations.find((call) => call.command === 'read_file_base64');
  assert.ok(read, 'resolving a UNC page reads the PDF from the network path');
  assert.equal(read.args.path, shared, 'and passes the absolute UNC path to Rust');
  assert.match(rendered, /^data:image\/webp;base64,/, 'the page is rendered from the network PDF');
});

test('resolving a linked PDF page shows an import-style progress alert until it finishes', async () => {
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  const loaded = loadPdfImportPlugin({
    pages: [{}],
    window: {
      __LITHIC_LITH_PATH__: 'C:\\work\\notes.lith',
      __TAURI__: {
        core: {
          invoke: async (command) => {
            if (command === 'lith_relative_path') return 'paper.pdf';
            if (command === 'read_file_base64') return readGate.then(() => 'AAAAAQ==');
            throw new Error('unexpected command ' + command);
          },
        },
      },
    },
  });

  const title = '$:/temp/alerts/lithic-whiteboard-progress';
  const resolving = loaded.context.$tw.lithic.resolveExternalPdfPage({ path: 'paper.pdf', page: 1 });
  const alert = loaded.tiddlers.get(title);
  assert.ok(alert, 'the progress alert is added while the linked page is pending');
  assert.equal(alert.fields.tags, '$:/tags/Alert', 'the alert uses the TiddlyWiki alert window');
  assert.equal(alert.fields.component, 'whiteboard');
  assert.match(alert.fields.text, /lithic-pdf-loading-spinner/);
  assert.match(alert.fields.text, /Loading linked PDF page 1 from paper\.pdf/);

  releaseRead();
  const rendered = await resolving;
  assert.match(rendered, /^data:image\/webp;base64,/, 'the page still renders');
  assert.equal(loaded.tiddlers.has(title), false, 'the progress alert is removed when resolution finishes');
});

test('a UNC PDF with no saved Lith path still links by its absolute network path', async () => {
  const shared = '\\\\fileserver\\papers\\statement.pdf';
  const loaded = loadPdfImportPlugin({
    pages: [{}],
    window: {
      __TAURI__: { core: { invoke: async () => { throw new Error('unexpected command'); } } },
    },
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'statement.pdf',
    () => {},
    { sourcePath: shared }
  );
  const whiteboard = imported.find((tiddler) => tiddler.title === 'statement-whiteboard');
  assert.equal(whiteboard['external-pdf'], shared, 'an absolute UNC reference needs no Lith folder');
  assert.equal(loaded.canvasRequests.length, 0, 'the import does not rasterize pages for an external reference');
});

test('the embed-PDFs setting forces the embedded WebP path on Tauri', async () => {
  const loaded = loadPdfImportPlugin({
    pages: [{}],
    window: {
      __LITHIC_LITH_PATH__: 'C:\\work\\paper_pdf.lith',
      __TAURI__: { core: { invoke: async () => 'paper.pdf' } },
    },
  });
  loaded.tiddlers.set('$:/config/lithic/embed-pdf-pages', {
    fields: { title: '$:/config/lithic/embed-pdf-pages', text: 'yes' },
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'paper.pdf',
    () => {},
    { sourcePath: 'C:\\work\\paper.pdf' }
  );
  const whiteboard = imported.find((tiddler) => tiddler.title === 'paper-whiteboard');
  assert.equal(whiteboard['external-pdf'], undefined, 'no external reference is recorded');
  const asset = Object.values(JSON.parse(whiteboard.text).document.assets)[0];
  assert.match(asset.src, /^data:image\/webp;base64,/, 'the page is embedded as WebP');
  assert.equal(asset.lithicExternalPdf, undefined);
});

test('a document whose pages disagree about direction is left as it is', async () => {
  const upright = { str: 'x'.repeat(100), transform: [1, 0, 0, 1, 0, 0] };
  const sideways = { str: 'x'.repeat(100), transform: [0, 1, -1, 0, 0, 0] };
  const { context, viewports } = loadPdfImportPlugin({
    pages: [{ items: [upright] }, { items: [sideways] }],
  });

  await context.$tw.lithic.convertPdfToTiddlers(new ArrayBuffer(8), 'jumbled-doc.pdf', () => {});

  assert.deepEqual(viewports, [0, 0], 'a file that cannot be straightened as a whole is not touched');
});

// And the floor under the judgement: a page with too little text on it for a direction to mean
// anything (a stamp, a form field, a scan of a picture) is left alone rather than turned on the
// strength of two words.
test('a page with almost no text is not turned', async () => {
  const stamp = { str: 'DRAFT', transform: [0, 1, -1, 0, 0, 0] };
  const { context, viewports, ocr } = loadPdfImportPlugin({ pages: [{ items: [stamp] }] });

  const imported = await context.$tw.lithic.convertPdfToTiddlers(new ArrayBuffer(8), 'stamped-doc.pdf', () => {});

  assert.ok(viewports.every((turn) => turn === 0), 'five letters on one page are not a document direction');
  assert.equal(ocr.loads, 1, 'five letters are below the OCR floor, so OCR is offered the page');
  assert.match(
    imported.find((tiddler) => tiddler.title === 'stamped-doc-text').text,
    /#### Page 1\n\nDRAFT/,
    'an empty OCR answer leaves the original text unmarked'
  );
});

// --- One gesture, one document ------------------------------------------------
//
// A selection is one thing to the person making it, so it has to be one thing in the wiki: two
// PDFs dropped together used to become two Liths, and reading them in order meant opening each
// one. The page names are what the page menu is read from, and the file names are what tells two
// documents' page ones apart in the text extract.
function dropFiles(loaded, files) {
  const event = {
    type: 'drop',
    dataTransfer: { files },
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  };
  loaded.listeners.drop(event);
  return new Promise((resolve) => {
    const poll = () => {
      if (loaded.tiddlers.has('$:/Import')) resolve();
      else setTimeout(poll, 0);
    };
    poll();
  });
}

function pdfFile(name) {
  return { name, type: 'application/pdf', arrayBuffer: async () => new ArrayBuffer(8) };
}

test('two PDFs dropped together become one Lith with a page each', async () => {
  // Two pages in each, so the page names have to tell the two documents' page ones apart rather
  // than only being numbered once per board.
  const loaded = loadPdfImportPlugin({ pages: [{}, {}] });

  await dropFiles(loaded, [pdfFile('first.pdf'), pdfFile('second.pdf')]);

  assert.deepEqual(loaded.errors, [], 'the import finishes without reporting an error');
  assert.ok(loaded.tiddlers.get('first'), 'the selection lands under one container, named for its first file');
  assert.equal(loaded.tiddlers.has('second'), false, 'and the second file does not get a Lith of its own');

  const container = loaded.tiddlers.get('first');
  assert.deepEqual(
    container.fields['stream-list'].split(' '),
    ['first-text', 'first-whiteboard'],
    'one text extract and one board, in that order'
  );

  const document = JSON.parse(loaded.tiddlers.get('first-whiteboard').fields.text).document;
  const pages = Object.values(document.pages);
  assert.equal(pages.length, 4, 'every page of every document is on the one board');
  assert.deepEqual(
    pages.map((page) => page.name),
    ['first 1', 'first 2', 'second 1', 'second 2'],
    'the page menu names the file each page came from, so two page ones are told apart'
  );
  assert.equal(
    loaded.tiddlers.get('first-whiteboard').fields['whiteboard-height'],
    '1056px',
    'a portrait page sets the height even when it is not the first one'
  );

  const text = loaded.tiddlers.get('first-text').fields.text;
  assert.match(text, /^## first\n\n### first\.pdf/, 'the extract opens with the container, then the file');
  assert.match(text, /### second\.pdf/, 'and each document is named before its words');
  assert.equal(text.match(/#### Page 1/g).length, 2, 'both documents number their pages from their own first');
  assert.equal(text.match(/#### Page 2/g).length, 2, 'and their own second');
});

test('pictures dropped together become one multi-page board rather than one board each', async () => {
  const loaded = loadPdfImportPlugin();
  const pictures = ['one.png', 'two.png', 'three.png'].map((name) => ({
    name,
    type: 'image/png',
    arrayBuffer: async () => new ArrayBuffer(8),
  }));

  await dropFiles(loaded, pictures);

  assert.deepEqual(loaded.errors, [], 'the import finishes without reporting an error');
  assert.ok(loaded.tiddlers.get('one'), 'the pictures land under one container');
  assert.deepEqual(
    ['two', 'three'].filter((title) => loaded.tiddlers.has(title)),
    [],
    'a picture beside others is a page of that board, not a board of its own'
  );
  assert.equal(
    loaded.tiddlers.has('one-text'),
    false,
    'pictures have no words to extract, so no empty text node is invented for them'
  );

  const document = JSON.parse(loaded.tiddlers.get('one-whiteboard').fields.text).document;
  const pages = Object.values(document.pages);
  assert.equal(pages.length, 3, 'one page per picture');
  assert.deepEqual(
    pages.map((page) => page.name),
    ['one', 'two', 'three'],
    'each page wears the name of the picture on it'
  );
  assert.deepEqual(
    Object.values(document.assets).map((asset) => asset.fileName),
    ['one.webp', 'two.webp', 'three.webp'],
    'and each asset is the re-encoded picture, in the order the gesture carried them'
  );
  assert.equal(
    loaded.tiddlers.get('one-whiteboard').fields['whiteboard-height'],
    '540px',
    'a wide picture sets the height, the same rule a single dropped picture takes'
  );
});

// --- The launcher's gesture ---------------------------------------------------
//
// A selection dropped on the launcher has no open document to land in, so it travels as a list
// and the mounted page imports it. The tests below are the handoff that list arrives on.
async function settle(tiddlers) {
  for (let attempt = 0; attempt < 200 && !tiddlers.has('$:/StoryList'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test('several files dropped on the launcher become one Lith with a page each', async () => {
  const { context, tiddlers, errors } = loadPdfOpenRequest({
    handoff: {
      __LITHIC_IMPORT_FILES__: [
        { filename: 'deck.pdf', base64: 'AAAA' },
        { filename: 'photo.png', base64: 'AAAA' },
      ],
    },
  });

  context.exports.startup();
  await settle(tiddlers);

  assert.deepEqual(errors, [], 'the import finishes without reporting an error');
  assert.equal(
    context.window.__LITHIC_IMPORT_FILES__,
    null,
    'the gesture is taken off the window, so a later mount cannot import it again'
  );
  assert.ok(tiddlers.get('deck'), 'the document is named for the first file in the gesture');
  assert.equal(tiddlers.has('photo'), false, 'and the picture beside it is a page, not a Lith of its own');

  const document = JSON.parse(tiddlers.get('deck-whiteboard').fields.text).document;
  assert.deepEqual(
    Object.values(document.pages).map((page) => page.name),
    ['deck', 'photo'],
    'one board holding the PDF page and the picture, in the order they were dropped'
  );
  assert.match(tiddlers.get('deck-text').fields.text, /### deck\.pdf/, 'the words are extracted beside the board');
  assert.equal(
    tiddlers.get('$:/StoryList').fields.list,
    'deck-whiteboard',
    'and the board is what opens, the way a dropped PDF opens'
  );
});

// The launcher's queue, drained into a Lith the person chose rather than into one started for
// the files: the pages arrive all the same, and the view they were already reading is not taken
// over. `openBoard` is where the launcher answers which of the two a mount is.
test('a queued gesture imported into an open Lith leaves its view alone', async () => {
  const { context, tiddlers, errors } = loadPdfOpenRequest({
    handoff: {
      __LITHIC_IMPORT_FILES__: {
        files: [
          { filename: 'deck.pdf', base64: 'AAAA' },
          { filename: 'photo.png', base64: 'AAAA' },
        ],
        openBoard: false,
      },
    },
    tiddlers: SIBLING_LITH,
  });

  context.exports.startup();
  await settle(tiddlers);

  assert.deepEqual(errors, [], 'the import finishes without reporting an error');
  assert.ok(tiddlers.get('deck'), 'the pages are imported into the document that was opened');
  assert.equal(
    tiddlers.get('$:/layout')?.fields.text,
    '$:/core/ui/PageTemplate',
    'the layout the Lith was saved in stands, rather than a board being laid over it'
  );
  assert.equal(tiddlers.has(BOARD_STATE), false, 'and no board is named as the one to draw');
  assert.match(
    tiddlers.get('$:/Import')?.fields.text ?? '',
    /\[\[deck\]\]/,
    'the engine\'s own import list says what arrived, which is what a drop shows as well'
  );
  assert.equal(
    tiddlers.get('$:/StoryList')?.fields.list,
    '$:/Import',
    'and that list is what the river opens on, above the page the Lith was reading'
  );
});

// The same merge of one file: the queue holds a single PDF, so it is read the way a double-click
// reads it rather than becoming a merged board of one page.
test('one queued file keeps the one-file shape when it is merged', async () => {
  const { context, tiddlers } = loadPdfOpenRequest({
    handoff: { __LITHIC_IMPORT_FILES__: { files: [{ filename: 'solo.pdf', base64: 'AAAA' }], openBoard: false } },
    tiddlers: SIBLING_LITH,
  });

  context.exports.startup();
  await settle(tiddlers);

  assert.equal(tiddlers.get('$:/layout')?.fields.text, '$:/core/ui/PageTemplate', 'the view is untouched');
  const document = JSON.parse(tiddlers.get('solo-whiteboard').fields.text).document;
  assert.deepEqual(
    Object.values(document.pages).map((page) => page.name),
    ['Page 1'],
    'the one-file page naming, not the merged one that names pages after their file'
  );
  assert.equal(tiddlers.has('solo-text'), true, 'and the words are extracted beside the board');
});

// A gesture is not only pages. A book and a Word document queued together are documents of their
// own, and the queue has to route each entry by its own name: an entry this module does not
// recognise falls through to the picture reader, which imports it as a page of a board nobody
// asked for. The converters are stubbed because unpacking either is the archive reader's job.
test('a queued book and Word document are read by their own converters', async () => {
  const loaded = loadPdfOpenRequest({
    handoff: {
      __LITHIC_IMPORT_FILES__: {
        files: [
          { filename: 'book.epub', base64: 'AAAA' },
          { filename: 'report.docx', base64: 'AAAA' },
        ],
        openBoard: false,
      },
    },
    tiddlers: SIBLING_LITH,
  });
  const read = [];
  loaded.context.$tw.lithic.convertEpubToTiddlers = async (buffer, name) => {
    read.push(name);
    return { entry: 'book 1', tiddlers: [{ title: 'book 1', 'stream-type': 'default', text: 'chapter' }] };
  };
  loaded.context.$tw.lithic.convertDocxToTiddlers = async (buffer, name) => {
    read.push(name);
    return [
      { title: 'report', 'stream-list': 'report-text', 'stream-type': 'default', text: '' },
      { title: 'report-text', parent: 'report', type: 'text/x-markdown', text: 'the words' },
    ];
  };

  loaded.context.exports.startup();
  await settle(loaded.tiddlers);

  assert.deepEqual(
    [...read].sort(),
    ['book.epub', 'report.docx'],
    'each file is read by the converter its own name asks for, not by the picture reader'
  );
  assert.ok(loaded.tiddlers.get('book 1'), 'the chapter a book is entered at lands in the wiki');
  assert.ok(loaded.tiddlers.get('report'), 'and the Word document keeps the container its importer writes');
  assert.equal(loaded.tiddlers.get('report-text').fields.text, 'the words');
  assert.equal(
    loaded.tiddlers.get('$:/layout')?.fields.text,
    '$:/core/ui/PageTemplate',
    'neither of them takes the view over, because this mount is a Lith the person opened'
  );
  const report = loaded.tiddlers.get('$:/Import')?.fields.text ?? '';
  assert.match(report, /\[\[report\]\]/, 'both documents are named in the import list');
  assert.match(report, /\[\[book 1\]\]/);
});

// One file on the gesture property is answered by the one-file route, so dropping a single PDF
// and double-clicking it produce the same document rather than two layouts of one import.
test('one file on the gesture route is read the way a double-click reads it', async () => {
  const { context, tiddlers } = loadPdfOpenRequest({
    handoff: { __LITHIC_IMPORT_FILES__: [{ filename: 'solo.pdf', base64: 'AAAA' }] },
  });

  context.exports.startup();
  await settle(tiddlers);

  assert.ok(tiddlers.get('solo'), 'the container is named for the file, as a double-click names it');
  const document = JSON.parse(tiddlers.get('solo-whiteboard').fields.text).document;
  assert.deepEqual(
    Object.values(document.pages).map((page) => page.name),
    ['Page 1'],
    'the one-file page naming, not the merged one that names pages after their file'
  );
  assert.equal(tiddlers.has('solo-text'), true, 'and the words are extracted, which a single PDF always gets');
});


// --- Emails --------------------------------------------------------------------
//
// An .eml is a header block and a tree of MIME parts. The reader is the real module, so these
// tests exercise both halves: the parser that turns bytes into headers, body and attachments,
// and the converter that makes the container, text and board a Word document also makes.
const SAMPLE_EML = [
  'From: Alice <alice@example.com>',
  'To: Bob <bob@example.com>',
  'Cc: Carol <carol@example.com>',
  'Date: Mon, 21 Dec 2026 10:00:00 +0000',
  'Subject: =?UTF-8?Q?Quarterly_report_=E2=80=94_review?=',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="frontier"',
  '',
  '--frontier',
  'Content-Type: multipart/alternative; boundary="choices"',
  '',
  '--choices',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Hello Bob,',
  'the quarter closed above plan.',
  '--choices',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hello Bob,<br>the quarter closed above plan.</p>',
  '--choices--',
  '--frontier',
  'Content-Type: application/octet-stream; name="notes.bin"',
  'Content-Disposition: attachment; filename="notes.bin"',
  'Content-Transfer-Encoding: base64',
  '',
  'aGVsbG8=',
  '--frontier--',
  '',
].join('\r\n');

test('an EML dropped in the wiki becomes a Lith with its headers, body and attachments', async () => {
  const { context, errors, tiddlers } = loadPdfImportPlugin({
    pages: [{}],
    window: { __TAURI__: { core: { invoke: async (command) => { throw new Error('unexpected command ' + command); } } } },
  });
  const bytes = new TextEncoder().encode(SAMPLE_EML);

  const imported = await context.$tw.lithic.convertEmlToTiddlers(bytes.buffer, 'update.eml', () => {});

  assert.deepEqual(errors, []);
  assert.ok(tiddlers, 'the context loads');
  const container = imported.find((tiddler) => tiddler.title === 'update');
  assert.ok(container, 'the container is named for the file');
  assert.equal(container['stream-list'], 'update-text', 'a text-only message carries no board');
  const text = imported.find((tiddler) => tiddler.title === 'update-text');
  assert.match(text.text, /\*\*From:\*\* Alice <alice@example\.com>/, 'the sender is kept');
  assert.match(text.text, /\*\*Subject:\*\* Quarterly report \u2014 review/, 'an encoded-word subject is decoded');
  assert.match(text.text, /Hello Bob,/, 'the plain-text body is used over the markup alternative');
  assert.match(text.text, /the quarter closed above plan\./);
  assert.match(text.text, /## Attachments/);
  assert.match(text.text, /notes\.bin \(application\/octet-stream, 5 bytes\)/, 'the attachment is listed with its size');
});

test('an EML the desktop app opens becomes a new Lith showing its words', async () => {
  const base64 = Buffer.from(SAMPLE_EML, 'utf8').toString('base64');
  const { context, tiddlers, saves } = loadPdfOpenRequest({
    handoff: { __LITHIC_EML_IMPORT__: { filename: 'update.eml', base64 } },
  });

  context.exports.startup();
  for (let attempt = 0; attempt < 200 && !tiddlers.has('$:/StoryList'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  assert.equal(context.window.__LITHIC_EML_IMPORT__, null, 'the payload is taken off the window');
  assert.equal(tiddlers.get('$:/StoryList')?.fields.list, 'update-text', 'the message words open in the river');
  assert.equal(tiddlers.has('$:/layout'), false, 'and the view is left alone');
  assert.equal(tiddlers.has('update-whiteboard'), false, 'no board is made for a message with no pictures');
  assert.match(tiddlers.get('update-text').fields.text, /the quarter closed above plan/);
  assert.deepEqual(saves, [], 'nothing is saved by opening the message');
});

test('the folder crawl reads PDF page text and plain text through the shared readers', async () => {
  const { context } = loadPdfImportPlugin({
    pages: [{ items: [{ str: 'Crawl words that comfortably clear the OCR text floor', transform: [1, 0, 0, 1, 0, 0] }] }],
  });
  const pdfText = await context.$tw.lithic.readFileText('doc.pdf', new ArrayBuffer(8), null);
  assert.equal(pdfText, 'Crawl words that comfortably clear the OCR text floor', 'a PDF answers with its pages words and draws nothing');

  const bytes = new TextEncoder().encode('plain file words');
  assert.equal(await context.$tw.lithic.readFileText('notes.txt', bytes.buffer, null), 'plain file words');
  assert.equal(
    await context.$tw.lithic.readFileText('photo.png', bytes.buffer, null),
    null,
    'a type with no reader answers null rather than failing'
  );
});

// --- OCR on pages with no text layer -----------------------------------------
//
// The page image OCR reads is drawn at about 350 DPI on a temporary canvas and thrown away;
// the marker in the extract is how a reader knows those words are a best effort.
test('a page with no text layer is read with OCR and marked in the extract', async () => {
  const loaded = loadPdfImportPlugin({ pages: [{ items: [] }], ocrText: 'Scanned page words' });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(new ArrayBuffer(8), 'scan.pdf', () => {});

  assert.equal(loaded.ocr.loads, 1, 'OCR is loaded for the page with no text');
  assert.equal(loaded.ocr.calls, 1, 'and asked for the page once');
  assert.equal(loaded.scales[0], 2, 'the display page is still drawn at the normal scale');
  assert.equal(loaded.scales[1], 350 / 72, 'the OCR page is drawn at 350 DPI');
  const text = imported.find((tiddler) => tiddler.title === 'scan-text');
  assert.match(text.text, /#### Page 1 \(OCR\)\n\nScanned page words/);
});

test('a PDF whose pages all have text never loads OCR', async () => {
  const loaded = loadPdfImportPlugin({ pages: [{}, {}], ocrText: 'should not be used' });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(new ArrayBuffer(8), 'typed.pdf', () => {});

  assert.equal(loaded.ocr.loads, 0, 'OCRad stays packed and unloaded when every page has words');
  assert.equal(loaded.ocr.calls, 0);
  const text = imported.find((tiddler) => tiddler.title === 'typed-text');
  assert.equal(/\(OCR\)/.test(text.text), false, 'and no page is marked as OCR');
  assert.equal(loaded.scales.length, 2, 'only the two display pages are drawn');
});

test('a page with only a few words keeps them when OCR finds nothing', async () => {
  const loaded = loadPdfImportPlugin({
    pages: [{ items: [{ str: 'Page 7', transform: [1, 0, 0, 1, 0, 0] }] }],
    ocrText: '',
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(new ArrayBuffer(8), 'sparse.pdf', () => {});

  assert.equal(loaded.ocr.calls, 1, 'a page number is below the text floor, so OCR is offered the page');
  const text = imported.find((tiddler) => tiddler.title === 'sparse-text');
  assert.match(text.text, /#### Page 1\n\nPage 7/, 'the words the PDF carried are kept, unmarked, when OCR answers nothing');
});

test('a linked PDF import reads an image-only page with OCR and saves no page image', async () => {
  const loaded = loadPdfImportPlugin({
    pages: [{ items: [] }],
    ocrText: 'Linked scan words',
    window: {
      __LITHIC_LITH_PATH__: 'C:\\work\\notes.lith',
      __TAURI__: { core: { invoke: async (command) => {
        if (command === 'lith_relative_path') return 'scan.pdf';
        throw new Error('unexpected command ' + command);
      } } },
    },
  });

  const imported = await loaded.context.$tw.lithic.convertPdfToTiddlers(
    new ArrayBuffer(8),
    'scan.pdf',
    () => {},
    { sourcePath: 'C:\\work\\scan.pdf' }
  );

  assert.equal(loaded.ocr.calls, 1, 'the image-only page is read at import time even in linked-PDF mode');
  assert.equal(loaded.canvasRequests.length, 0, 'no page image is encoded or saved for a linked PDF');
  const text = imported.find((tiddler) => tiddler.title === 'scan-text');
  assert.match(text.text, /#### Page 1 \(OCR\)\n\nLinked scan words/);
  const whiteboard = imported.find((tiddler) => tiddler.title === 'scan-whiteboard');
  const asset = Object.values(JSON.parse(whiteboard.text).document.assets)[0];
  assert.equal(asset.src, '', 'the board still references the PDF rather than storing pixels');
});

// --- The packed loader ---------------------------------------------------------
//
// pdf.js, its worker and OCRad ship gzipped; `packed.js` inflates each once with the browser's
// DecompressionStream and evaluates it. These tests use tiny stand-ins for the three sources
// (the real bundles are exercised in a browser by scripts/test-pdf-import-artifact.mjs) and
// check the contract: first use inflates and evaluates, later uses reuse the same result, a
// failure is not cached, and creating the loader inflates nothing.
function gzipSource(source) {
  return zlib.gzipSync(Buffer.from(source, 'utf8'), { level: 9 }).toString('base64');
}

const PACKED_TITLES = {
  pdfjs: '$:/plugins/lithic/lithic-import-handler/pdf.js',
  pdfjsWorker: '$:/plugins/lithic/lithic-import-handler/pdf.worker.js',
  ocrad: '$:/plugins/lithic/lithic-import-handler/ocrad.js',
};

function loadPackedModule(tiddlers) {
  const reads = [];
  const context = {
    $tw: {
      wiki: {
        getTiddlerText(title) {
          reads.push(title);
          return tiddlers[title] ?? '';
        },
      },
    },
    atob,
    Blob,
    Response,
    DecompressionStream,
    TextDecoder,
    Uint8Array,
    Promise,
    Error,
    console,
  };
  const module = { exports: {} };
  vm.runInNewContext(
    moduleBody(path.join(pluginDir, 'packed.js.tid')),
    { ...context, exports: module.exports },
    { filename: 'packed.js.tid' }
  );
  return { packed: module.exports, reads };
}

test('the packed loader inflates and evaluates a library once, then reuses it', async () => {
  const { packed, reads } = loadPackedModule({
    [PACKED_TITLES.pdfjsWorker]: gzipSource('globalThis.pdfjsWorker = { worker: true };'),
    [PACKED_TITLES.pdfjs]: gzipSource('globalThis.pdfjsLib = { getDocument: function() { return "fake"; } };'),
  });

  const first = await packed.loadPdfJs();
  const second = await packed.loadPdfJs();
  assert.equal(first, second, 'the evaluated library is kept for the session');
  assert.equal(first.getDocument(), 'fake');
  assert.equal(
    reads.filter((title) => title === PACKED_TITLES.pdfjs).length,
    1,
    'the packed API tiddler is read once'
  );
});

test('the packed loader inflates OCRad only when asked, and keeps the loaded function', async () => {
  const { packed, reads } = loadPackedModule({
    [PACKED_TITLES.ocrad]: gzipSource('var OCRAD = function(image) { return "words:" + (image ? 1 : 0); };'),
  });

  assert.equal(reads.length, 0, 'creating the loader inflates nothing');
  const ocrad = await packed.loadOcrad();
  const again = await packed.loadOcrad();
  assert.equal(ocrad, again);
  assert.equal(ocrad({}), 'words:1');
  assert.equal(reads.length, 1, 'one inflate for the session');
});

test('a failed packed load is not cached, so a later attempt can try again', async () => {
  const tiddlers = {};
  const { packed } = loadPackedModule(tiddlers);
  await assert.rejects(packed.loadOcrad(), /Packed library is missing/);

  tiddlers[PACKED_TITLES.ocrad] = gzipSource('var OCRAD = function() { return "ok"; };');
  const ocrad = await packed.loadOcrad();
  assert.equal(ocrad({}), 'ok', 'the retry succeeds once the tiddler is there');
});

// --- Office documents, OpenDocument, RTF, HTML and crawl OCR ------------------
//
// The zip formats are built here as real archives (stored and deflated entries), so the tests
// exercise the plugin's own zip reader and XML tag reader end to end. XML is read with a small
// tag reader rather than a DOM parser, which is why these run in the same VM as the rest.
function zipOf(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const names = Object.keys(entries);
  for (const name of names) {
    const raw = entries[name];
    const entry = typeof raw === 'string' ? { data: Buffer.from(raw, 'utf8') } : raw;
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, payload);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + payload.length;
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...locals, ...centrals, end]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length);
}

function bytesOfText(text) {
  return new TextEncoder().encode(text).buffer;
}

const XLSX_FIXTURE = zipOf({
  'xl/sharedStrings.xml': '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>Amount</t></si><si><t>Widget &amp; Co</t></si></sst>',
  'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': {
    deflate: true,
    data: Buffer.from('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><f>2*21</f><v>42</v></c></row></sheetData></worksheet>', 'utf8'),
  },
});

const PPTX_FIXTURE = zipOf({
  'ppt/presentation.xml': '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
  'ppt/_rels/presentation.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
  'ppt/slides/slide1.xml': '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Quarterly review</a:t></a:r></a:p><a:p><a:r><a:t>Revenue &amp; costs</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
});

const ODT_FIXTURE = zipOf({
  'content.xml': '<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h text:outline-level="1">Report title</text:h><text:p>First <text:span>paragraph</text:span> here.</text:p><text:list><text:list-item><text:p>Item one</text:p></text:list-item></text:list></office:text></office:body></office:document-content>',
});

const ODS_FIXTURE = zipOf({
  'content.xml': '<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet><table:table table:name="Sheet1"><table:table-row><table:table-cell office:value-type="string"><text:p>Item</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>Widget</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="12"/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
});

const ODP_FIXTURE = zipOf({
  'content.xml': '<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:presentation><draw:page draw:name="Opening"><draw:frame><draw:text-box><text:p>Welcome to the deck</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>',
});

test('the crawl reads spreadsheets, presentations and OpenDocument files with the existing zip reader', async () => {
  const { context } = loadPdfImportPlugin();
  assert.equal(
    await context.$tw.lithic.readFileText('budget.xlsx', XLSX_FIXTURE, null),
    '## Budget\n\n| Name | Amount |\n| --- | --- |\n| Widget & Co | 42 |'
  );
  assert.equal(
    await context.$tw.lithic.readFileText('plan.xlsm', XLSX_FIXTURE, null),
    '## Budget\n\n| Name | Amount |\n| --- | --- |\n| Widget & Co | 42 |'
  );
  assert.equal(
    await context.$tw.lithic.readFileText('deck.pptx', PPTX_FIXTURE, null),
    '## Slide 1\n\nQuarterly review\n\nRevenue & costs'
  );
  assert.equal(
    await context.$tw.lithic.readFileText('report.odt', ODT_FIXTURE, null),
    '# Report title\n\nFirst paragraph here.\n\nItem one'
  );
  assert.equal(
    await context.$tw.lithic.readFileText('sheet.ods', ODS_FIXTURE, null),
    '## Sheet1\n\n| Item | 7 |\n| --- | --- |\n| Widget | 12 |'
  );
  assert.equal(
    await context.$tw.lithic.readFileText('slides.odp', ODP_FIXTURE, null),
    '## Opening\n\nWelcome to the deck'
  );
});

test('the crawl reads RTF and strips HTML to its words', async () => {
  const { context } = loadPdfImportPlugin();
  const rtf = bytesOfText(
    String.raw`{\rtf1\ansi\ansicpg1252{\fonttbl{\f0 Arial;}}{\*\generator Test;}{\colortbl;\red0\green0\blue0;}\f0\fs24 Hello \b bold\b0  text\par Second \'93quoted\'94 \u8364? line}`
  );
  assert.equal(
    await context.$tw.lithic.readFileText('letter.rtf', rtf, null),
    'Hello bold text\n\nSecond \u201cquoted\u201d \u20ac line'
  );
  const html = bytesOfText('<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello &amp; welcome</p></body></html>');
  assert.equal(await context.$tw.lithic.readFileText('page.html', html, null), 'Title\nHello & welcome');
});

test('the crawl reads attachments inside emails and the text formats added with them', async () => {
  const { context } = loadPdfImportPlugin();
  const eml = bytesOfText([
    'From: Alice <alice@example.com>',
    'Subject: Files',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="frontier"',
    '',
    '--frontier',
    'Content-Type: text/plain',
    '',
    'See attached.',
    '--frontier',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'YXR0YWNobWVudCB3b3Jkcw==',
    '--frontier--',
    '',
  ].join('\r\n'));
  const text = await context.$tw.lithic.readFileText('mail.eml', eml, null);
  assert.match(text, /See attached\./);
  assert.match(text, /## Attachment: notes\.txt/);
  assert.match(text, /attachment words/);
  assert.equal(await context.$tw.lithic.readFileText('book.ipynb', bytesOfText('{"cells":[]}'), null), '{"cells":[]}');
  assert.equal(await context.$tw.lithic.readFileText('cal.ics', bytesOfText('BEGIN:VCALENDAR'), null), 'BEGIN:VCALENDAR');
  assert.equal(await context.$tw.lithic.readFileText('card.vcf', bytesOfText('BEGIN:VCARD'), null), 'BEGIN:VCARD');
});

test('the crawl reads a PDF page with no text layer through OCR', async () => {
  const { context, ocr, scales } = loadPdfImportPlugin({ pages: [{ items: [] }], ocrText: 'Scanned crawl words' });
  const text = await context.$tw.lithic.readFileText('scan.pdf', new ArrayBuffer(8), null);
  assert.equal(text, 'Scanned crawl words');
  assert.equal(ocr.loads, 1, 'OCR is loaded for the page with no text');
  assert.equal(ocr.calls, 1, 'and asked for the page once');
  assert.deepEqual(scales, [350 / 72], 'the OCR page is drawn at 350 DPI');
});

test('the crawl leaves a PDF whose pages carry text out of OCR', async () => {
  const { context, ocr, scales } = loadPdfImportPlugin({
    pages: [{ items: [{ str: 'This page already has far more than forty non-space characters', transform: [1, 0, 0, 1, 0, 0] }] }],
    ocrText: 'should not be used',
  });
  const text = await context.$tw.lithic.readFileText('typed.pdf', new ArrayBuffer(8), null);
  assert.match(text, /far more than forty/);
  assert.equal(ocr.loads, 0, 'OCRad stays packed when the text layer is enough');
  assert.equal(scales.length, 0, 'the crawl draws no page when the text layer is enough');
});

test('the crawl replaces a short text layer with OCR words when OCR finds them', async () => {
  const { context } = loadPdfImportPlugin({
    pages: [{ items: [{ str: 'Page 1', transform: [1, 0, 0, 1, 0, 0] }] }],
    ocrText: 'Real scanned words',
  });
  assert.equal(await context.$tw.lithic.readFileText('sparse.pdf', new ArrayBuffer(8), null), 'Real scanned words');
});

test('office documents become containers with their words, and a drop is routed to them', async () => {
  const loaded = loadPdfImportPlugin();
  const cases = [
    ['budget.xlsm', XLSX_FIXTURE, /\| Widget & Co \| 42 \|/],
    ['deck.pptx', PPTX_FIXTURE, /## Slide 1/],
    ['report.odt', ODT_FIXTURE, /# Report title/],
    ['sheet.ods', ODS_FIXTURE, /\| Widget \| 12 \|/],
    ['slides.odp', ODP_FIXTURE, /## Opening/],
  ];
  for (const [fileName, bytes, pattern] of cases) {
    const imported = await loaded.context.$tw.lithic.convertOfficeToTiddlers(bytes, fileName, () => {});
    assert.equal(imported.length, 2, `${fileName} becomes a container and one text tiddler`);
    assert.equal(imported[0].title, fileName.replace(/\.[^.]+$/, ''));
    assert.equal(imported[0]['stream-list'], imported[1].title);
    assert.equal(imported[1].parent, imported[0].title);
    assert.equal(imported[1].type, 'text/x-markdown');
    assert.match(imported[1].text, pattern);
  }
  const rtf = bytesOfText(String.raw`{\rtf1\ansi Hello \b rich\b0  text}`);
  const letter = await loaded.context.$tw.lithic.convertOfficeToTiddlers(rtf, 'letter.rtf', () => {});
  assert.equal(letter[1].text, 'Hello rich text');

  await dropFiles(loaded, [
    { name: 'budget.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', arrayBuffer: async () => XLSX_FIXTURE },
  ]);
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.tiddlers.get('budget'), 'the dropped spreadsheet makes its container');
  assert.match(loaded.tiddlers.get('budget-text').fields.text, /\| Widget & Co \| 42 \|/);
  assert.match(loaded.tiddlers.get('$:/Import').fields.text, /\[\[budget\]\]/);
});

test('an office document the desktop app opens becomes a new Lith showing its words', async () => {
  const base64 = Buffer.from(new Uint8Array(XLSX_FIXTURE)).toString('base64');
  const { context, tiddlers, saves } = loadPdfOpenRequest({
    handoff: { __LITHIC_OFFICE_IMPORT__: { filename: 'budget.xlsx', base64 } },
  });
  context.exports.startup();
  await settle(tiddlers);
  assert.equal(context.window.__LITHIC_OFFICE_IMPORT__, null, 'the payload is taken off the window');
  assert.equal(tiddlers.get('$:/StoryList')?.fields.list, 'budget-text', 'the words open in the river');
  assert.equal(tiddlers.has('$:/layout'), false, 'and the view is left alone');
  assert.deepEqual(saves, [], 'nothing is saved by opening the document');
});

test('an office file queued on the launcher is read by the office converter', async () => {
  const base64 = Buffer.from(new Uint8Array(XLSX_FIXTURE)).toString('base64');
  const { context, tiddlers } = loadPdfOpenRequest({
    handoff: { __LITHIC_IMPORT_FILES__: { files: [{ filename: 'budget.xlsx', base64 }], openBoard: false } },
    tiddlers: SIBLING_LITH,
  });
  context.exports.startup();
  await settle(tiddlers);
  assert.ok(tiddlers.get('budget-text'), 'the spreadsheet words land in the wiki');
  assert.match(tiddlers.get('$:/Import')?.fields.text ?? '', /\[\[budget\]\]/);
});
