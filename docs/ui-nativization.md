# JavaScript UI Inventory and Nativization Log

Status: 2026-12-30. The speech pill controls and the tiddler context menu are converted. This page is the log of JavaScript-built UI in the wiki and the load-bearing code that should stay JavaScript.

## Scope

- This inventory covers the tracked sources under `wiki/local-plugins/` that ship in the default wiki (`prod-tiddlywiki.info` and `lithic-light-tw.info`).
- The launcher (`launcher-ui/`, `src/launcher.html`) is a separate Svelte app and is not part of this pass.
- Third-party plugins fetched through `external.yml` are not part of this pass. Local wrappers and patches of those plugins are noted where they build UI.
- `ephemeral-runner` is not listed in any `*-tiddlywiki.info` and is held back. It is out of scope.
- `lithic-circuitjs` is a library-only store plugin (not in the default wiki, has `"carrier": false`). Its JavaScript is logged in the optional section.

## What "native" means here

A UI element is native when:

1. Its markup lives in a `.tid` wikitext tiddler under `wiki/local-plugins/`, and
2. Core widgets, actions and filters render and operate it, and
3. JavaScript is limited to data that wikitext cannot compute, or to a browser API that wikitext cannot call.

A native control is easier to theme, translate, reorder and inspect. It also removes one place where a JavaScript change can break the interface.

## Already native: no conversion needed

These are the existing native patterns that newer code should copy:

- **Buttons, toolbars and settings**: `$:/lithic/ui/buttons/favorite`, `$:/lithic/ui/RevertButton`, `$:/lithic/ui/Sidebar/LithicSettings`, `$:/lithic/ui/SideBarSegments/Favorites`, `$:/lithic/ui/Favorites/ItemTemplate`.
- **Dialogs**: `$:/lithic/ui/StandaloneTransientRecovery` is a native modal tiddler. The startup module only stores state and reacts to its buttons. The transient-recovery UI is a good model for future dialogs.
- **FreeTable**: `$:/lithic/macros/FreeTable` and `$:/lithic/macros/import-freetable` are native macros. Only the data import is JavaScript.
- **Tiddler context menu**: `$:/plugins/ahanniga/context-menu/menu-template` is a native template that loops over the config tiddlers tagged `$:/tags/tiddlercontextmenu`. It shares the Streams menu classes and `$:/lithic/streams-contextmenu-invert.js` for placement. Only target resolution, editor handling and the special actions stay JavaScript.
- **UniEditor toolbar**: toolbar buttons are native tiddlers under `$:/tags/EditorToolbar`. The editor engine stays JavaScript.
- **Streams templates**: `$:/plugins/sq/streams/templates/stream-row-template` and related templates are native wikitext.
- **Calendar sidebar controls**: `$:/plugins/bj/calendar/sidbar` (Year/Month, previous, next, now) is native. Only the calendar grid is produced by JavaScript macros.
- **Advanced search entry point**: `$:/themes/nico/notebook/ui/Search` is a native button that sends `tm-open-advanced-search`; `$:/plugins/byper/advanced-search/page-control` is an empty native override that removes the old page control.
- **Rich links**: the `richlink` macro, domain templates and iframe card are native. Only the `.txt` viewer widget is JavaScript.
- **Whiteboard chrome**: layout, view/edit templates and the `draw`, `print-pages`, `wb-animate`, `wb-image` macros are native. The whiteboard engine and page rendering stay JavaScript.

## Converted: Speech synthesis pill controls

Done 2026-12-30.

- **Before**: `$:/plugins/linonetwo/speech-synthesis/widget.js` (source `wiki/local-plugins/lithic-tweaks/$__plugins_linonetwo_speech-synthesis_widget.js.tid`) drove the `speechSynthesis` API and also built the play/pause button, the `/` spacer and the stop button with `document.createElement` and `innerHTML`.
- **Now**: the widget is action-only and shares playback state across its instances. `$:/plugins/kebi/tiddlystudy-references/filters` (source `wiki/local-plugins/lithic-core/$__plugins_kebi_tiddlystudy-references_filters.tid`) draws the controls with native `<$button>` widgets, calls `<$speech-synthesis streamNode=<<currentTiddler>> action="toggle"/>` and `action="stop"`, and uses `<$reveal>` on `$:/state/speech-synthesis` to show the `/` spacer and stop button only while playing and to swap the play/pause glyph.
- **Probe**: `scripts/test-puppeteer-speech.mjs` (`npm run test:speech`) boots a built artifact, stubs `window.speechSynthesis`, clicks the native play button, checks the state becomes `playing` with the stop button visible, then clicks stop and checks the state becomes `stopped` with the stop button hidden. The workflow runs it after the context-menu probe on prod builds.

## Converted: Tiddler context menu

Done 2026-12-30.

- **Before**: `$:/plugins/ahanniga/context-menu/ContextListener.js` (source `wiki/local-plugins/context-menu-plugin/$__plugins_ahanniga_context-menu_ContextListener.js.tid`) built the menu `<ul><li><a>` markup with `innerHTML`, resolved and sanitised labels, icons and `param-filter` values in JavaScript, and placed the menu with its own popover and flip logic.
- **Now**: the markup is the native template `$:/plugins/ahanniga/context-menu/menu-template` (source `wiki/local-plugins/context-menu-plugin/$__plugins_ahanniga_context-menu_menu-template.tid`). It opens as a TW popup, loops over the tiddlers tagged `$:/tags/tiddlercontextmenu`, renders captions and icons with `$transclude`, and gives each item `data-item`, `data-action` and `data-targ` attributes. The menu uses the Streams menu classes (`tc-drop-down sq-contextmenu`, `tc-menu-list-item`, `sq-contextmenu-itemwrapper/text/icon`) and `$:/lithic/streams-contextmenu-invert.js` places and clamps the popup wrapper. `ContextListener.js` keeps the right-click checks, target resolution (links, stream nodes and editor references), editor selection and highlight, popup state and pointer coordinates, and the special actions (`tm-fold-tiddler`, `tm-copy-to-clipboard` with `param-filter`, `tm-print`, `lithic-copy-share-url`, `lithic-copy-readonly-share-url`, `sp-print-river`, `tm-new-here` and the message fallback).
- **Styles**: `$:/plugins/ahanniga/context-menu/styles.css` now holds only the tiddler-menu geometry, icon sizing and target band; the surface, item ink, hover band and divider come from the shared Streams menu styles and the Lithic contrast sheets.
- **Probe**: `scripts/test-puppeteer-context-menu.mjs` (`npm run test:context-menu`) waits for the native popup and the invert module's fixed placement, counts the native `.sq-ctx-item` buttons, checks their labels render, checks the pointer-anchored and flipped geometry, and clicks the edit item to confirm the action dispatches and the menu closes.

## Later candidates (not free)

These have real UI in JavaScript but need more work than the speech control.

| Element | Current source | What is native already | Why it is not free |
|---|---|---|---|
| Advanced search modal | `$:/plugins/custom/advanced-search/search-modal.js` (`wiki/local-plugins/lithic-patch-advanced-search/`) | The search button is native; the styles are native CSS tiddlers. | The overlay, input, grouped results and preview are built with `document.createElement` and `TreeWalker`. The shell (overlay, input, results container) could become a native modal template with `<$edit-text>` and `<$list>`, but multi-term grouping, highlighting, keyboard selection, scroll-to-match and highlight restoration are DOM logic. Splitting it is a project, not a small edit. |
| Calendar grid and week view | `$:/macros/buggyj/Calendar/base.js`, `$:/macros/bj/Calendar/journalslinked.js`, `$:/macros/lithic/Calendar/weekview.js` (`wiki/local-plugins/lithic-patch-calendar/`) | Sidebar controls and stylesheet are native. | The macros compute month grids, ISO weeks, journal dates, todo detection via regex over stream children and backlinks, and recurring weekday tags, then return wiki-markup strings (some of which contain native `<$button>`, `<$link>` and `<$multi.column>` widgets). The markup could move into native templates, but the date, backlink and todo queries would still need JavaScript. Keep the computation; only presentation is a candidate. |
| Dogear keyboard navigation | `$:/lithic/startup/dogear-keyboard-navigation.js` (`wiki/local-plugins/lithic-core/`) | The pills themselves are native buttons in `$:/plugins/kebi/tiddlystudy-references/filters`. | The module adds a global `keydown` listener, finds the active tiddler frame, finds the pill by its visible label and calls `click()`. A native alternative would use `<$keyboard>` widgets or shortcut tiddlers on the three pill buttons, but the shortcut must act on the current frame and must not fire while an editor or another modal has focus. Needs a prototype before judging. |

Other JavaScript that emits small HTML fragments (error panels in `$:/plugins/xyvir/lithic-circuitjs/widget.js`, `$:/plugins/orange/mermaid-tw5/wrapper.js`, and the `<pre>`/iframe in `$:/plugins/richlink/txtviewer-widget.js`) should stay JavaScript. Those fragments are fallback or fetched-content renderers, and in the error cases the wiki rendering path may be what failed.

## Load-bearing JavaScript: keep, with reasons

These entries are the seed for an allowlist. When a file is listed here, a static gate should allow its DOM use until a later round removes it on purpose.

### Core and plugin hooks

| Tiddler / source | Job | Why it must stay JavaScript | What a change could break |
|---|---|---|---|
| `$:/core/modules/widgets/eventcatcher.js` (`lithic-core/`) | Patched core event widget: blocks crashes when React/tldraw detaches nodes mid-event and logs suppressed errors. | It sits in the core event dispatch path. A wikitext version cannot replace the widget class. | Clicks and keyboards in the whiteboard, and noisy console errors. |
| `$:/core/modules/widgets/text.js` (`lithic-core/`) | Patched core text widget for free-link handling (`$:/config/Freelinks/TargetFilter`). | It is a core parser/widget hook. | Free links and inline text rendering across the wiki. |
| `$:/plugins/tobibeer/appear/popup.js` (`lithic-patch-appear/`) | Patches core popup and reveal behaviour (z-index, Escape and context-menu dismissal) and neutralises the older quickview shim. | It wraps core `Popup.show`, `popupInfo` and `reveal.refresh`; it is event and stacking-order logic. | Popups staying open, stacking over other content, Escape not closing. |
| `$:/plugins/tobibeer/preview/link.js` (`lithic-patch-appear/`) | Patched link widget: hover previews use absolute popup coordinates and shift away from the sidebar edge. | It replaces `link.prototype.render` and measures the sidebar live. | Hover previews landing in the wrong place or covering the sidebar. |
| `$:/plugins/sq/streams/streams-edit.js` (`lithic-patch-streams/`) | Widget subclass that picks the editor engine for a tiddler type. | It is a TiddlyWiki widget-subclass extension point. | Editing the wrong engine, or losing mapping for a content type. |
| `$:/lithic/streams-contextmenu-invert.js` (`lithic-patch-streams/`) | Promotes the streams context menu into the browser top layer with the popover API and clamps it to the viewport and sidebar. | It needs a `MutationObserver`, live bounding boxes and `showPopover()`. | The streams menu opening behind a tiddler frame or off screen. |
| `$:/lithic/mobile-keyboard-fix` (`lithic-patch-streams/`) | RawMarkup script that treats CapsLock on touch keyboards as Shift for Enter, so a phone keyboard can make a newline. | It patches keyboard event state in a capture listener. | Newlines on phone keyboards; desktop CapsLock must not change Enter. |
| `$:/lithic/startup/unc-links.js` and `$:/lithic/modules/unc-path.js` (`lithic-core/`) | Extends markdown-it once so UNC paths and local file/Lith links are valid, and renders Lith links as anchors or copyable code. | Parser/renderer extension and host-specific link handling. | Markdown file links on Windows and in the desktop app. |
| `$:/lithic/startup/register-lith-extension.js` (`lithic-core/`) | Registers `.lith` with the JSON deserializer. | Startup file-type registration. | Opening `.lith` files. |
| `$:/plugins/xyvir/lithic-core/read-only.js` (`lithic-core/`) | Decides read-only mode for exported HTML apps from launch context. | It inspects the launch environment and startup state; the UI it guards is native. | Read-only exports becoming editable, or shared files not opening. |
| `$:/plugins/ahanniga/context-menu/ContextListener.js` and `$:/plugins/ahanniga/context-menu/wiki-ref-at-point.js` (`context-menu-plugin/`) | Right-click tiddler menu: resolves target links, non-link targets and references in the UniEditor textarea; opens the native template popup at the pointer; restores editor selection and the highlight; runs the special menu actions and dispatches the rest. | DOM event interception, text hit-testing and pointer coordinates. The menu markup, captions, icons and item loop are the native `menu-template`; placement is shared with Streams through `$:/lithic/streams-contextmenu-invert.js`. | Context menu opening in the wrong place, on the wrong tiddler, editor spell-check being blocked, or the special copy/share/print actions failing. |

### Browser APIs and visual state

| Tiddler / source | Job | Why it must stay JavaScript | What a change could break |
|---|---|---|---|
| `$:/Lithic/Widgets/action-print-river.js` (`lithic-core/`) | Action widget that sets `$:/state/printing`, waits, calls `window.print()`, then restores. | `window.print()` and the delay are browser APIs. The print button is already native. | Printing only part of the page, or the printing state sticking. |
| `$:/Lithic/startup/mobile-pwa-back-handler.js` (`lithic-core/`) | Intercepts the Android PWA back gesture when the wiki has unsaved edits. | History state and `beforeunload` handling. | Losing edits on back swipe, or trapping the user on the page. |
| `$:/lithic/startup/idle-autosaver.js` (`lithic-core/`) | Idle-based autosave. | Timers and storage behaviour. | Autosave not firing or writing too often. |
| `$:/lithic/startup/standalone-transient-recovery.js` (`lithic-core/`) | Stores recent edits for standalone HTML files and offers a one-time recovery copy. Its prompt is the native `$:/lithic/ui/StandaloneTransientRecovery`. | Local storage comparison and export logic. | Recovery prompt missing, or recovering into the wrong copy. |
| `$:/lithic/startup/pill-bar-fit.js` (`lithic-core/`) | Measures the sticky pill band and adds a class so a tall band does not cover the tiddler. | `ResizeObserver`, font readiness and live height measurement. | Backlink cloud covering a tiddler on phones. |
| `$:/lithic/macros/dynaview-startup.js` (`lithic-core/`) | Reads and restores Dynaview scroll position at startup and updates the saved position while scrolling. | Scroll position, `requestAnimationFrame`, frame lookup and a one-time polyfill injection. | The wrong tiddler at the top after reload; view template churn while scrolling. |
| `$:/plugins/xyvir/lithic-core/contrast-publisher.js` and `contrast.js` (`lithic-core/`) | Computes WCAG-derived `--lithic-c-*` CSS variables from the live palette and republishes on palette change. | Palette parsing, contrast math and CSS custom property publication. Consumers stay native CSS and `<<colour>>`. | Derived colours losing contrast; every themed component using them. |
| `$:/lithic/startup/import-tracker.js` (`lithic-core/`) | Stamps imported tiddlers with a modified date. | Import hook. | Imported note dates. |

### Widgets with dynamic data or DOM

| Tiddler / source | Job | Why it must stay JavaScript | What a change could break |
|---|---|---|---|
| `$:/lithic/modules/widgets/structuretable.js` with `$:/lithic/modules/structuretable/schema.js` and the `structuretable-*` filters (`lithic-tweaks/`) | Schema-driven table: lazy rows, inline cell editing, sorting, schema editor, relation handling. | Thousands of lines of row virtualization, schema mutation, completion integration and DOM event handling. The table is an application, not a presentational control. | Table editing, relations, paste/import tests (`scripts/test-structuretable-*.mjs`). |
| `$:/lithic/modules/widgets/parentgraph.js` with `$:/lithic/modules/parentgraph/graph.js` (`lithic-tweaks/`) | Walks StructureTable Parent links and feeds a Mermaid flowchart to the mermaid widget. | Graph traversal, cycle/depth logic, watched tiddler refresh and container lifecycle. | Parent graphs not drawing or not updating when a row changes. |
| `$:/lithic/modules/action-highlight.js` (`lithic-core/`) | Ephemeral search highlight in the story river. | Text-node walking, `MutationObserver` for Dynaview renders, and highlight removal on click. | Highlights sticking around or corrupting rendered text. |
| `$:/lithic/modules/widgets/action-import-freetable.js` (`lithic-tweaks/`) | Action widget that turns pasted tabular text into a FreeTable. | Data parsing and tiddler creation. The visible conversion button is native (`$:/lithic/macros/import-freetable`). | FreeTable import button doing nothing or creating bad tiddlers. |
| `$:/plugins/linonetwo/speech-synthesis/widget.js` (`lithic-tweaks/`) | Speech synthesis action widget and state machine (chunking, pause/resume, visibility resume, stopping). | `window.speechSynthesis`, timers, async utterance state. Its buttons are native now (see Converted above); the engine and the shared playback state stay here. | Playback not pausing/stopping, or resuming after screen unlock. |
| `$:/plugins/linonetwo/tw-whiteboard/widget.js`, `tldr-parser.js`, `widget-loader.js`, `register-file-type.js`, `whiteboard-page-filter.js`, `action-dispatch-paste.js` (`lithic-whiteboard/`) | Whiteboard port on React 19/tldraw, page handling, `.tldr` file type and paste handoff. | The whiteboard is an application with its own React DOM; the wikitext chrome around it is already native. | Loading a board, page filters, file import, paste. |
| `.../lithic/widgets/wb-image.js`, `multi-wb-image.js`, `wb-animate.js` (`lithic-whiteboard/`) | Extract images from board JSON; replay a board page as animation. | JSON parsing, pixel/data extraction and canvas/DOM animation. | `wb-image`, whiteboard print previews, animations. |
| `$:/plugins/orange/mermaid-tw5/wrapper.js` (`lithic-patch-mermaid/`) | Mermaid widget on the vendored pele engine: rendering, links, sizing, error panel. | Rendering engine integration and DOM container management. | Diagrams, parent graph links, diagram sizing. |
| `$:/plugins/snowgoon88/edit-comptext/completion.js`, `cursor-position.js` (`lithic-patch-comptext/`) | Completion popup and textarea caret measurement. | Popup positioning over an editor, keyboard/input events, hidden measurement element. | Link/tag completion in the editor. |
| `$:/plugins/bj/unieditor/unieditor.js`, `edit-uni.js`, `md-highlight.js`, `unicode/libs.js` (`lithic-unieditor/`) | Layered text editor core with highlighting and toolbar bridge. | Editing surface, selection, caret, keyboard handling. The toolbar items are native. | Editing wikitext/markdown, save/cancel shortcuts, highlighting. |
| `$:/plugins/richlink/txtviewer-widget.js` (`lithic-richlinks/`) | Fetches `.txt` content inline with a styled `<pre>`, with an iframe fallback when CORS blocks it. | Fetch, CORS fallback, iframe and palette-resolved inline styles. | `.txt` rich links rendering empty or failing over. |
| `$:/plugins/xyvir/tw-jspython/widget.js` with `jspython-interpreter.js` (`tw-jspython/`) | Action widget that runs JSpython and writes output to a tiddler or a DOM target. | Interpreter integration and async execution. It renders no custom control. | JSpython code blocks and output targets. |
| `$:/plugins/xyvir/lithic-wikitext-highlight/wikitext-highlighter.js` (`lithic-wikitext-highlight/`) | Registers additional highlight.js grammars (`tw`, `matlab`, science languages). | highlight.js plugin API. It renders no UI of its own. | Code block syntax highlighting. |
| `$:/plugins/xyvir/lithic-circuitjs/widget.js` and `codeblock.js` (optional store plugin) | Builds a self-contained iframe document from the baked CircuitJS archive and mounts it on scroll; wraps the core code block for `circuitjs`/`falstad` fences. | Baked archive parsing, iframe `srcdoc` assembly, fetch/XHR shim, scroll mounting. Must stay offline. | Circuit blocks and `<$circuitjs>` mounting, offline playback. |

### Not UI, but production JavaScript (out of scope for conversion)

These are listed so the pass is complete. They do not draw interface elements, so there is nothing to nativize:

- **Filter operators**: `$:/lithic/filters/favorite-results.js`, `$:/lithic/filters/stream-indent.js`, the `structuretable-*` filters and `$:/plugins/linonetwo/tw-whiteboard/lithic/whiteboard-page-filter.js`.
- **Computation macros**: `$:/lithic/macros/calc` evaluates arithmetic and returns text or KaTeX; `$:/lithic/macros/datecode` computes a date code.
- **Import and conversion handlers**: `$:/plugins/lithic/lithic-import-handler/*` (PDF drop, EPUB/EML/DWG/SQLite, OCR, packed, open request). These use a canvas to rasterize pages and prepare tiddlers; the visible UI they feed is native. These are vendored/library files except the Lithic-written handlers. The folder crawl and its `lithify` helper live in `$:/plugins/xyvir/lithic-folder-crawl`.
- **Vendored or upstream libraries**: `tw-react`, `pele.js`, `jspython-interpreter.js`, `pdf.js`/`pdf.worker.js`, `ocrad.js`, highlight.js, the uniEditor Unicode libs. Do not edit these for UI nativization.
- **Upgrader**: `$:/plugins/wikilabs/bundler/import-image.js` renames imported images and stamps dates.

## Long-term test plan

The goal is a ratchet: nativize one UI element, pin its behaviour, and stop new JavaScript UI from appearing without a logged reason.

1. **Static boundary gate (start here).**
   Add a script (for example `scripts/check-js-ui.mjs`) that scans the shipped plugin sources for DOM UI construction: `document.createElement` of interface tags, `innerHTML` containing markup, `insertBefore`/`appendChild` of interface nodes, and similar calls. Each hit must match an entry in a manifest (for example `scripts/js-ui-allowlist.json`) that names the tiddler, the category, a short reason and, if it exists, the test that covers it. The first manifest is this page's load-bearing tables plus the speech widget until it is converted.
2. **Wire the gate into the existing checks.**
   Run it from `npm run check:push` next to `vendor:check` and `check-colors.js`, so a new JavaScript-drawn control fails on the developer's machine before push. Vendor bundles and `archive/` need explicit exclusions. Like `check-colors.js`, an allowlist entry should have a reason that would survive review.
3. **Behaviour probes for converted controls.**
   For each nativized element, add a small Puppeteer probe against the built artifact, in the shape of `scripts/test-puppeteer-context-menu.mjs`. It should check that the native control is present and does its job (state change, visible stop button, menu geometry, modal open/close). Put probes in the existing browser test command and CI workflow.
4. **Unit tests for JavaScript that stays.**
   For data/render widgets that remain JavaScript, follow the VM-with-fake-wiki pattern of `scripts/test-pdf-import.mjs` and the StructureTable suites where practical. This is cheaper than a browser for parsing, graph, and state logic.
5. **Remove entries as they convert.**
   When a control moves to wikitext, remove its manifest entry and add its probe in the same change. The gate then prevents a JavaScript fallback from creeping back in.

Do not make the noisy monkey harness (`scripts/monkey-launcher.mjs`) a gate. The boundary gate and small deterministic probes belong in the normal check path.

## Suggested order

1. ~~Convert the speech pill controls to native buttons and add the probe for them.~~ Done 2026-12-30.
2. Add the static boundary gate seeded from this log.
3. Choose the next candidate (advanced search shell, context menu template, or calendar markup) by user value, not by line count alone.
4. Only then consider the Dogear keyboard listener.
