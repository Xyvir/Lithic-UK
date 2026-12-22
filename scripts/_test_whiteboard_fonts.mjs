#!/usr/bin/env node
/**
 * Headless validation of the whiteboard Font style row.
 * Boots the built wiki, opens a board with a selected text shape, opens the
 * Styles menu, and checks that serif, sans and monospace change both the live
 * rendered font-family and the stored shape style.
 *
 * Run: node scripts/_test_whiteboard_fonts.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import puppeteer from "puppeteer";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = process.env.ARTIFACT ? path.resolve(ROOT, process.env.ARTIFACT) : path.join(ROOT, "src", "lithic.html");
const SAMPLE = "Hamburgefonstiv 123";
const BOARD = {
  document: {
    id: "doc-font",
    name: "Font Board",
    version: 15.5,
    pages: {
      page: {
        id: "page",
        name: "Page 1",
        childIndex: 1,
        shapes: {
          text1: {
            id: "text1",
            type: "text",
            name: "Text",
            parentId: "page",
            childIndex: 1,
            point: [120, 160],
            rotation: 0,
            text: SAMPLE,
            style: { color: "black", size: "medium", isFilled: false, dash: "draw", scale: 1, font: "sans", textAlign: "start" },
          },
        },
        bindings: {},
      },
    },
    pageStates: { page: { id: "page", selectedIds: ["text1"], camera: { point: [0, 0], zoom: 1 } } },
    assets: {},
  },
  updatedCount: 0,
};

function findSystemChrome() {
  if (process.env.CHROME && existsSync(process.env.CHROME)) return process.env.CHROME;
  if (process.platform === "win32") {
    for (const c of ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"]) {
      if (existsSync(c)) return c;
    }
  }
  return null;
}

async function sampleMetrics(page) {
  return page.evaluate((sample) => {
    const root = document.querySelector('[data-shape="text"]');
    if (!root) return null;
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = null;
    while (tw.nextNode()) {
      if (tw.currentNode.textContent && tw.currentNode.textContent.includes(sample)) {
        node = tw.currentNode;
        break;
      }
    }
    if (!node) return null;
    const parent = node.parentElement;
    const cs = getComputedStyle(parent);
    const range = document.createRange();
    range.selectNodeContents(node);
    const textRect = range.getBoundingClientRect();
    const shapeRect = root.getBoundingClientRect();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const measured = ctx.measureText(sample).width;
    return {
      family: cs.fontFamily,
      font: cs.font,
      textWidth: textRect.width,
      shapeWidth: shapeRect.width,
      canvasWidth: measured,
      visible: shapeRect.width > 0 && shapeRect.height > 0,
    };
  }, SAMPLE);
}

async function storedFont(page) {
  return page.evaluate(() => {
    try {
      const data = JSON.parse($tw.wiki.getTiddlerText("Font Board") || "{}");
      return data.document.pages.page.shapes.text1.style.font;
    } catch {
      return null;
    }
  });
}

async function main() {
  if (!existsSync(SRC)) throw new Error("missing artifact " + SRC);
  const browser = await puppeteer.launch({
    headless: process.env.HEADED === "1" ? false : "new",
    ...(findSystemChrome() ? { executablePath: findSystemChrome() } : {}),
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    defaultViewport: { width: 1400, height: 900 },
  });
  const results = [];
  const check = (name, ok, detail) => results.push(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? " | " + detail : ""}`);
  const pageErrors = [];
  try {
    const page = await browser.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !/Failed to load resource|net::ERR_/.test(message.text())) pageErrors.push(message.text());
    });
    await page.goto("file:///" + SRC.replace(/\\/g, "/"), { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.$tw && !!$tw.wiki && !!$tw.rootWidget, { timeout: 180000 });
    await page.evaluate((board) => {
      $tw.wiki.addTiddler(new $tw.Tiddler({ title: "Font Board", type: "application/tldr", text: JSON.stringify(board) }));
      $tw.wiki.setText("$:/state/Whiteboard/PageLayout/tiddler", undefined, undefined, "Font Board");
      $tw.wiki.setText("$:/layout", undefined, undefined, "$:/plugins/linonetwo/tw-whiteboard/tiddlywiki-ui/PageLayout/WhiteBoard");
    }, BOARD);
    await page.waitForSelector(".tw-whiteboard-tldraw-container .tl-canvas", { timeout: 60000 });
    check("board-mounted", true);
    await page.waitForFunction((sample) => {
      const root = document.querySelector('[data-shape="text"]');
      return !!root && root.textContent.includes(sample);
    }, { timeout: 15000 }, SAMPLE);
    let metrics = await sampleMetrics(page);
    check("text-shape-rendered", !!metrics && metrics.visible, metrics ? `width=${metrics.textWidth.toFixed(1)}` : "missing");

    await page.click("#TD-Styles");
    await page.waitForSelector("#TD-Styles-Font-Container", { timeout: 5000 });
    check("font-row-present", true);
    const items = await page.$$eval('#TD-Styles-Font-Container [id^="TD-Styles-Font-"]', (els) => els.map((el) => el.id).sort());
    check("three-font-options", items.length === 3 && items.join(",") === "TD-Styles-Font-mono,TD-Styles-Font-sans,TD-Styles-Font-serif", items.join(","));
    const rowText = await page.$eval("#TD-Styles-Font-Container", (el) => el.textContent.replace(/\s+/g, " ").trim());
    check("font-row-labeled", rowText.startsWith("Font") && (rowText.match(/Aa/g) || []).length === 3, rowText);
    const activeOf = (font) =>
      page.$eval(`#TD-Styles-Font-${font}`, (el) => ({
        checked: el.getAttribute("aria-checked"),
        state: el.getAttribute("data-state"),
      }));

    const defaults = await activeOf("sans");
    const selected = (a) => !!a && (a.checked === "true" || a.state === "checked" || a.state === "on");
    check("default-font-sans-active", selected(defaults), JSON.stringify(defaults));

    const expected = {
      serif: /Georgia|Times New Roman/i,
      sans: /system-ui|Segoe UI|Roboto|Arial/i,
      mono: /ui-monospace|Consolas|Cascadia Mono|Menlo|Courier New|monospace/i,
    };
    const measured = {};
    for (const font of ["serif", "sans", "mono"]) {
      if (!(await page.$("#TD-Styles-Font-Container"))) {
        await page.click("#TD-Styles");
        await page.waitForSelector("#TD-Styles-Font-Container", { timeout: 5000 });
      }
      await page.click(`#TD-Styles-Font-${font}`);
      await new Promise((r) => setTimeout(r, 350));
      const m = await sampleMetrics(page);
      measured[font] = m;
      check(`font-family-${font}`, !!m && expected[font].test(m.family), m ? m.family : "no sample");
      check(`font-size-width-${font}`, !!m && m.textWidth > 10, m ? `text=${m.textWidth.toFixed(1)} shape=${m.shapeWidth.toFixed(1)} canvas=${m.canvasWidth.toFixed(1)}` : "no sample");
      await page.click("#TD-Save");
      await new Promise((r) => setTimeout(r, 500));
      const stored = await storedFont(page);
      check(`stored-style-${font}`, stored === font, `stored=${stored}`);
      if (!(await page.$("#TD-Styles-Font-Container"))) {
        await page.click("#TD-Styles");
        await page.waitForSelector("#TD-Styles-Font-Container", { timeout: 5000 });
      }
      const active = await activeOf(font);
      check(`font-active-${font}`, selected(active), JSON.stringify(active));
    }
    const widths = ["serif", "sans", "mono"].map((f) => (measured[f] ? Math.round(measured[f].textWidth) : null));
    const uniqueWidths = new Set(widths.filter((w) => w !== null));
    check("fonts-render-differently", uniqueWidths.size >= 2, `text widths=${widths.join(", ")}`);
  } finally {
    await browser.close();
  }
  console.log(results.join("\n"));
  if (pageErrors.length) {
    console.log("--- page errors ---");
    for (const e of pageErrors) console.log(e);
  }
  process.exit(results.some((r) => r.startsWith("FAIL")) || pageErrors.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
