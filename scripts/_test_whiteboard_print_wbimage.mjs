#!/usr/bin/env node
/**
 * Validates two whiteboard print/embed changes against the built monolith:
 * 1. wb-image macro/widget `page` parameter (1-based page number, page id, page name)
 *    and refresh when the page variable changes.
 * 2. The in-layout print preview: no story/layout mutation, no temporary
 *    "Print Sequential Whiteboard" tiddler, per-page print blocks, print CSS,
 *    Print action, and Close returning to the board.
 *
 * Run: ARTIFACT=wiki/output/index.html node scripts/_test_whiteboard_print_wbimage.mjs
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import puppeteer from "puppeteer";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = process.env.ARTIFACT
  ? path.resolve(ROOT, process.env.ARTIFACT)
  : path.join(ROOT, "wiki", "output", "index.html");
const LAYOUT = "$:/plugins/linonetwo/tw-whiteboard/tiddlywiki-ui/PageLayout/WhiteBoard";
const P1_URI = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect width='4' height='4' fill='red'/%3E%3C/svg%3E";
const P2_URI = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect width='4' height='4' fill='blue'/%3E%3C/svg%3E";
const BOARD = JSON.stringify({
  document: {
    id: "doc-print-test",
    name: "Print Board",
    version: 15.5,
    pages: {
      p2: {
        id: "p2",
        name: "Second Page",
        childIndex: 2,
        shapes: {
          s2: { id: "s2", type: "image", name: "Image", parentId: "p2", childIndex: 1, point: [0, 0], size: [400, 300], rotation: 0, style: { color: "black", size: "small", isFilled: false, dash: "draw", scale: 1 }, assetId: "assetTwo", isLocked: true }
        },
        bindings: {}
      },
      p1: {
        id: "p1",
        name: "First Page",
        childIndex: 1,
        shapes: {
          s1: { id: "s1", type: "image", name: "Image", parentId: "p1", childIndex: 1, point: [0, 0], size: [400, 300], rotation: 0, style: { color: "black", size: "small", isFilled: false, dash: "draw", scale: 1 }, assetId: "assetOne", isLocked: true }
        },
        bindings: {}
      }
    },
    pageStates: {
      p1: { id: "p1", selectedIds: [], camera: { point: [0, 0], zoom: 1 } },
      p2: { id: "p2", selectedIds: [], camera: { point: [0, 0], zoom: 1 } }
    },
    // assetTwo is inserted first on purpose: legacy no-page lookup picks it,
    // while page=1 must still pick assetOne from page order (childIndex 1).
    assets: {
      assetTwo: { id: "assetTwo", type: "image", fileName: "two.svg", src: P2_URI, size: [400, 300] },
      assetOne: { id: "assetOne", type: "image", fileName: "one.svg", src: P1_URI, size: [400, 300] }
    }
  },
  updatedCount: 1
});
const TEST_TIDDLER = [
  '<div class="test-page-1"><<wb-image "Print Board" "80%" "1">></div>',
  '<div class="test-page-2"><<wb-image "Print Board" "80%" "2">></div>',
  '<div class="test-page-id"><<wb-image "Print Board" "80%" "p2">></div>',
  '<div class="test-page-name"><<wb-image "Print Board" "80%" "Second Page">></div>',
  '<div class="test-page-missing"><<wb-image "Print Board" "80%" "99">></div>',
  '<div class="test-page-legacy"><<wb-image "Print Board" "80%">></div>',
  '<div class="test-page-dynamic"><$let p={{$:/temp/test-wb-page}}><$wb-image board="Print Board" page=<<p>> width="80%"/></$let></div>',
  '<div class="test-page-external"><$wb-image board="External Board" page="1" width="80%"/></div>'
].join("\n");
const EXTERNAL_BOARD = JSON.stringify({
  document: {
    id: "doc-external",
    name: "External Board",
    version: 15.5,
    pages: {
      extPage: { id: "extPage", name: "External Page", childIndex: 1, shapes: { extShape: { id: "extShape", type: "image", parentId: "extPage", childIndex: 1, assetId: "extAsset" } }, bindings: {} }
    },
    assets: { extAsset: { id: "extAsset", type: "image", fileName: "ext.webp", src: "", lithicExternalPdf: { relativePath: "doc.pdf", page: 1 } } }
  }
});

function findSystemChrome() {
  if (process.env.CHROME && existsSync(process.env.CHROME)) return process.env.CHROME;
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
    ];
    for (const c of candidates) if (existsSync(c)) return c;
  } else if (process.platform === "darwin") {
    const c = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(c)) return c;
  }
  return null;
}

async function main() {
  if (!existsSync(SRC)) throw new Error("missing " + SRC);
  const systemChrome = findSystemChrome();
  const browser = await puppeteer.launch({
    headless: process.env.HEADED === "1" ? false : "new",
    ...(systemChrome ? { executablePath: systemChrome } : {}),
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    defaultViewport: { width: 1400, height: 900 }
  });
  const pageErrors = [];
  const results = [];
  const check = (name, ok, detail = "") => results.push(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? " | " + detail : ""}`);
  try {
    const page = await browser.newPage();
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error" && !/Failed to load resource|net::ERR_/.test(message.text())) {
        pageErrors.push(message.text());
      }
    });
    await page.goto("file:///" + SRC.replace(/\\/g, "/"), { waitUntil: "domcontentloaded", timeout: 180000 });
    await page.waitForFunction(() => window.$tw && $tw.wiki && $tw.rootWidget, { timeout: 180000 });

    await page.evaluate(({ BOARD, EXTERNAL_BOARD, TEST_TIDDLER, P2_URI }) => {
      window.print = function() { window.__printCalled = (window.__printCalled || 0) + 1; };
      $tw.lithic = $tw.lithic || {};
      $tw.lithic.resolveExternalPdfPage = function() { return Promise.resolve(P2_URI); };
      const wiki = $tw.wiki;
      wiki.addTiddler(new $tw.Tiddler({ title: "Print Board", type: "application/tldr", text: BOARD }));
      wiki.addTiddler(new $tw.Tiddler({ title: "External Board", type: "application/tldr", text: EXTERNAL_BOARD }));
      wiki.addTiddler(new $tw.Tiddler({ title: "WbImage Test", text: TEST_TIDDLER }));
      wiki.addTiddler(new $tw.Tiddler({ title: "$:/temp/test-wb-page", text: "1" }));
      wiki.addTiddler(new $tw.Tiddler({ title: "$:/StoryList", list: ["WbImage Test"] }));
      wiki.setText("$:/layout", undefined, undefined, "$:/core/ui/PageTemplate");
    }, { BOARD, EXTERNAL_BOARD, TEST_TIDDLER, P2_URI });

    await page.waitForSelector(".test-page-dynamic img", { timeout: 60000 });
    const wb = await page.evaluate(({ P1_URI, P2_URI }) => {
      const src = sel => {
        const el = document.querySelector(sel + " img");
        return el ? el.getAttribute("src") : null;
      };
      const alt = sel => {
        const el = document.querySelector(sel + " img");
        return el ? el.getAttribute("alt") : null;
      };
      return {
        page1: src(".test-page-1"),
        page2: src(".test-page-2"),
        pageId: src(".test-page-id"),
        pageName: src(".test-page-name"),
        missingAlt: alt(".test-page-missing"),
        legacy: src(".test-page-legacy"),
        dynamicBefore: src(".test-page-dynamic"),
        p1: P1_URI,
        p2: P2_URI
      };
    }, { P1_URI, P2_URI });
    check("wb-image page=1 uses page order", wb.page1 === wb.p1);
    check("wb-image page=2 uses second page", wb.page2 === wb.p2);
    check("wb-image page=id selects page", wb.pageId === wb.p2);
    check("wb-image page=name selects page", wb.pageName === wb.p2);
    check("wb-image invalid page shows missing", wb.missingAlt === "Whiteboard image not found", "alt=" + wb.missingAlt);
    check("wb-image legacy no-page lookup unchanged", wb.legacy === wb.p2);
    check("wb-image dynamic initial page", wb.dynamicBefore === wb.p1);

    await page.evaluate(() => $tw.wiki.setText("$:/temp/test-wb-page", undefined, undefined, "2"));
    await page.waitForFunction((P2_URI) => {
      const img = document.querySelector(".test-page-dynamic img");
      return img && img.getAttribute("src") === P2_URI;
    }, { timeout: 5000 }, P2_URI);
    const dynamicAfter = await page.evaluate(() => document.querySelector(".test-page-dynamic img").getAttribute("src"));
    check("wb-image refreshes when page changes", dynamicAfter === P2_URI);
    await page.waitForFunction((P2_URI) => {
      const img = document.querySelector(".test-page-external img");
      return img && img.getAttribute("src") === P2_URI;
    }, { timeout: 5000 }, P2_URI);
    check("wb-image resolves external PDF page", true);

    // Switch to the whiteboard layout and exercise the print preview.
    await page.evaluate((LAYOUT) => {
      $tw.wiki.setText("$:/state/Whiteboard/PageLayout/tiddler", undefined, undefined, "Print Board");
      $tw.wiki.setText("$:/layout", undefined, undefined, LAYOUT);
    }, LAYOUT);
    await page.waitForSelector("#TD-Print", { timeout: 60000 });
    await page.waitForSelector(".tw-whiteboard-layout-main-area .tw-whiteboard-tldraw-container", { timeout: 60000 });

    await page.evaluate(() => {
      $tw.wiki.addTiddler(new $tw.Tiddler({
        title: "$:/temp/alerts/lithic-whiteboard-progress",
        text: '<span class="lithic-pdf-loading-spinner" aria-hidden="true"></span>Loading linked PDF page 2 from paper.pdf...',
        component: "whiteboard",
        tags: "$:/tags/Alert",
        modified: new Date()
      }));
    });
    await page.waitForSelector(".tw-whiteboard-layout-container .tc-alerts .tc-alert", { timeout: 5000 });
    const progress = await page.evaluate(() => {
      const alert = document.querySelector(".tw-whiteboard-layout-container .tc-alerts .tc-alert");
      const spinner = alert ? alert.querySelector(".lithic-pdf-loading-spinner") : null;
      const body = alert ? alert.querySelector(".tc-alert-body") : null;
      const alertStyle = alert ? getComputedStyle(alert) : null;
      const regionStyle = alert && alert.parentElement ? getComputedStyle(alert.parentElement) : null;
      const spinnerStyle = spinner ? getComputedStyle(spinner) : null;
      return {
        present: !!alert,
        text: body ? body.textContent.trim() : "",
        background: alertStyle ? alertStyle.backgroundColor : "",
        position: regionStyle ? regionStyle.position : "",
        spinner: !!spinner,
        animation: spinnerStyle ? spinnerStyle.animationName : ""
      };
    });
    check("whiteboard layout mirrors import alert for linked PDF loading",
      progress.present && progress.position === "fixed" && progress.text.includes("Loading linked PDF page 2 from paper.pdf") &&
      progress.background !== "rgba(0, 0, 0, 0)" && progress.background !== "transparent",
      `bg=${progress.background} pos=${progress.position} text=${progress.text}`);
    check("linked PDF progress alert shows a spinner", progress.spinner && progress.animation !== "none", `animation=${progress.animation}`);
    await page.evaluate(() => $tw.wiki.deleteTiddler("$:/temp/alerts/lithic-whiteboard-progress"));
    await page.waitForFunction(() => !document.querySelector(".tw-whiteboard-layout-container .tc-alerts .tc-alert"), { timeout: 5000 });
    check("linked PDF progress alert clears when loading ends", true);

    const before = await page.evaluate(() => ({
      layout: $tw.wiki.getTiddlerText("$:/layout"),
      story: JSON.stringify(($tw.wiki.getTiddler("$:/StoryList") || {}).fields.list || []),
      printTiddler: !!$tw.wiki.getTiddler("Print Sequential Whiteboard")
    }));
    await page.click("#TD-Print");
    await page.waitForSelector(".lithic-wb-print-view", { timeout: 10000 });
    await page.waitForFunction(() => {
      const imgs = document.querySelectorAll(".lithic-print-page img.lithic-print-page-image");
      const button = document.querySelector(".lithic-wb-print-actions button");
      const loading = document.querySelector(".lithic-print-loading");
      return imgs.length === 2 && Array.from(imgs).every(img => img.complete && img.naturalWidth > 0) && !loading && button && !button.disabled;
    }, { timeout: 60000 });

    const opened = await page.evaluate(() => {
      const view = document.querySelector(".lithic-wb-print-view");
      const main = document.querySelector(".tw-whiteboard-layout-main-area");
      const top = document.querySelector(".tw-whiteboard-layout-top-bar");
      const pages = Array.from(document.querySelectorAll(".lithic-print-page"));
      return {
        title: (document.querySelector(".lithic-wb-print-title") || {}).textContent,
        pages: pages.length,
        rasterImages: pages.filter(p => p.querySelector("img.lithic-print-page-image")).length,
        liveWidgets: pages.filter(p => p.querySelector(".tw-whiteboard-tldraw-container, .tl-canvas")).length,
        pageUI: pages.reduce((n, p) => n + p.querySelectorAll('[id^="TD-"]').length, 0),
        mainHidden: getComputedStyle(main).visibility === "hidden",
        topHidden: getComputedStyle(top).visibility === "hidden",
        layout: $tw.wiki.getTiddlerText("$:/layout"),
        story: JSON.stringify(($tw.wiki.getTiddler("$:/StoryList") || {}).fields.list || []),
        tempPrintTiddler: !!$tw.wiki.getTiddler("Print Sequential Whiteboard"),
        printState: $tw.wiki.getTiddlerText("$:/temp/Whiteboard/PageLayout/print"),
        viewVisible: !!view && getComputedStyle(view).display !== "none"
      };
    });
    check("print preview opens in layout", opened.viewVisible && opened.pages === 2 && opened.rasterImages === 2 && opened.liveWidgets === 0,
      `pages=${opened.pages} images=${opened.rasterImages} live=${opened.liveWidgets}`);
    check("print preview hides whiteboard UI", opened.pageUI === 0, "TD elements=" + opened.pageUI);
    check("print preview shows board title", opened.title === "Print Board", "title=" + opened.title);
    check("print preview hides board chrome on screen", opened.mainHidden && opened.topHidden);
    check("print starts without changing layout", opened.layout === LAYOUT, "layout=" + opened.layout);
    check("print starts without changing story list", opened.story === before.story, "before=" + before.story + " after=" + opened.story);
    check("print creates no temp story tiddler", !opened.tempPrintTiddler && !before.printTiddler);
    check("print preview state holds current board", opened.printState === "Print Board", "state=" + opened.printState);

    await page.emulateMediaType("print");
    const printCss = await page.evaluate(() => {
      const bar = document.querySelector(".lithic-wb-print-bar");
      const view = document.querySelector(".lithic-wb-print-view");
      const main = document.querySelector(".tw-whiteboard-layout-main-area");
      const top = document.querySelector(".tw-whiteboard-layout-top-bar");
      const pages = Array.from(document.querySelectorAll(".lithic-print-page"));
      return {
        barNone: getComputedStyle(bar).display === "none",
        viewStatic: getComputedStyle(view).position === "static",
        mainNone: getComputedStyle(main).display === "none",
        topNone: getComputedStyle(top).display === "none",
        pageBreakAfterFirst: pages[0] ? getComputedStyle(pages[0]).breakAfter : "",
        pageBreakBeforeSecond: pages[1] ? getComputedStyle(pages[1]).breakBefore : ""
      };
    });
    check("print CSS hides preview bar", printCss.barNone);
    check("print CSS makes print view static", printCss.viewStatic);
    check("print CSS hides board and top bar", printCss.mainNone && printCss.topNone);
    check("print CSS splits pages", /page|always/.test(printCss.pageBreakBeforeSecond) || /page|always/.test(printCss.pageBreakAfterFirst),
      `after=${printCss.pageBreakAfterFirst} before=${printCss.pageBreakBeforeSecond}`);
    await page.emulateMediaType("screen");

    await page.evaluate(() => { window.__printCalled = 0; });
    const printButtons = await page.$$(".lithic-wb-print-actions button");
    await printButtons[0].click();
    await page.waitForFunction(() => window.__printCalled > 0, { timeout: 5000 });
    check("preview Print button calls window.print", true);

    await page.click(".lithic-wb-print-actions button:last-child");
    await page.waitForFunction(() => !document.querySelector(".lithic-wb-print-view"), { timeout: 5000 });
    const closed = await page.evaluate(() => ({
      layout: $tw.wiki.getTiddlerText("$:/layout"),
      state: $tw.wiki.getTiddlerText("$:/temp/Whiteboard/PageLayout/print", ""),
      boardStillMounted: !!document.querySelector(".tw-whiteboard-layout-main-area .tw-whiteboard-tldraw-container"),
      topVisible: getComputedStyle(document.querySelector(".tw-whiteboard-layout-top-bar")).visibility !== "hidden"
    }));
    check("Close deletes print state", closed.state === "");
    check("Close returns to same layout and board", closed.layout === LAYOUT && closed.boardStillMounted && closed.topVisible,
      `layout=${closed.layout} board=${closed.boardStillMounted} top=${closed.topVisible}`);

    console.log(results.join("\n"));
    if (pageErrors.length) {
      console.log("--- page errors ---");
      for (const e of pageErrors) console.log(e);
    }
    const failed = results.some(r => r.startsWith("FAIL")) || pageErrors.length > 0;
    process.exit(failed ? 1 : 0);
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});