/**
 * Do the speech pill buttons change the speech state and show the stop button?
 *
 * The play/pause and stop controls used to be built as DOM nodes by the speech
 * widget. They are now native TiddlyWiki buttons in the pill-bar tiddler, and
 * the widget is action-only. This probe boots a built artifact, opens a tiddler
 * that has a sibling so the pill bar appears, replaces window.speechSynthesis
 * with a small stub, clicks the native play button and asserts the state
 * becomes "playing" and the stop button becomes visible. Then it clicks the
 * native stop button and asserts the state becomes "stopped" and the stop
 * button hides again.
 *
 * Usage:
 *   node scripts/test-puppeteer-speech.mjs                       # src/lithic.html
 *   node scripts/test-puppeteer-speech.mjs wiki/output/index.html
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifact = path.resolve(repoRoot, process.argv[2] || 'src/lithic.html');
assert.ok(existsSync(artifact), `no artifact at ${artifact}`);
const artifactUrl = pathToFileURL(artifact).href;

const PARENT_TIDDLER = 'Speech Probe Parent';
const PREV_TIDDLER = 'Speech Probe A';
const CURRENT_TIDDLER = 'Speech Probe B';
const CURRENT_TEXT = 'Speech probe body text for the synthesis probe.';

const SEED = async ([parentTitle, prevTitle, currentTitle, text]) => {
  const boot = Date.now() + 60000;
  while (Date.now() < boot && !window.$tw?.wiki) await new Promise((done) => setTimeout(done, 100));
  const wiki = window.$tw?.wiki;
  if (!wiki) return { status: 'no-wiki' };
  wiki.addTiddler({ title: prevTitle, text: 'Previous sibling' });
  wiki.addTiddler({
    title: parentTitle,
    text: '',
    'stream-list': $tw.utils.stringifyList([prevTitle, currentTitle])
  });
  wiki.addTiddler({ title: currentTitle, text, parent: parentTitle });
  wiki.addToStory(currentTitle);
  const frameOf = () => document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !(frameOf()?.querySelector('.speech-play-button'))) {
    await new Promise((done) => setTimeout(done, 100));
  }
  const frame = frameOf();
  if (!frame) return { status: 'no-frame' };
  if (!frame.querySelector('.speech-play-button')) return { status: 'no-play-button', html: frame.innerHTML.slice(0, 500) };
  return { status: 'ok' };
};

const STUB_SPEECH = () => {
  const probe = { spoken: 0, cancelled: 0, speaking: false };
  window.__speechProbe = probe;
  function Utterance(text) {
    this.text = text;
    this.onstart = null;
    this.onend = null;
    this.onerror = null;
    this.onpause = null;
    this.onresume = null;
  }
  const fake = {
    get speaking() { return probe.speaking; },
    speak(utterance) {
      probe.spoken += 1;
      probe.speaking = true;
      if (utterance && typeof utterance.onstart === 'function') utterance.onstart();
    },
    cancel() {
      probe.cancelled += 1;
      probe.speaking = false;
    },
    pause() {},
    resume() {}
  };
  try {
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, get: () => fake });
  } catch (error) {
    window.speechSynthesis = fake;
  }
  try {
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, writable: true, value: Utterance });
  } catch (error) {
    window.SpeechSynthesisUtterance = Utterance;
  }
  return { stubInstalled: typeof window.speechSynthesis.speak === 'function' && typeof window.SpeechSynthesisUtterance === 'function' };
};

const SNAPSHOT = (currentTitle) => {
  const frame = document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
  const play = frame && frame.querySelector('.speech-play-button');
  const stop = frame && frame.querySelector('.speech-stop-button');
  const visible = (element) => !!(element && element.getClientRects().length > 0);
  return {
    state: window.$tw.wiki.getTiddlerText('$:/state/speech-synthesis', ''),
    playVisible: visible(play),
    stopVisible: visible(stop),
    stopCount: frame ? frame.querySelectorAll('.speech-stop-button').length : 0,
    nestedButtons: play ? play.querySelectorAll('button').length : 0,
    playText: play ? play.textContent.trim() : '',
    spoken: window.__speechProbe ? window.__speechProbe.spoken : null,
    cancelled: window.__speechProbe ? window.__speechProbe.cancelled : null
  };
};

const browser = await puppeteer.launch({
  headless: true,
  args: ['--no-sandbox', '--allow-file-access-from-files']
});
let failure = null;
try {
  const pageErrors = [];
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.setViewport({ width: 1100, height: 900 });
  await page.goto(artifactUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });

  const seeded = await page.evaluate(SEED, [PARENT_TIDDLER, PREV_TIDDLER, CURRENT_TIDDLER, CURRENT_TEXT]);
  assert.equal(seeded.status, 'ok', `the probe tiddler or its pill bar did not render: ${JSON.stringify(seeded)}`);

  const stubbed = await page.evaluate(STUB_SPEECH);
  assert.ok(stubbed.stubInstalled, `could not install the speechSynthesis stub: ${JSON.stringify(stubbed)}`);

  const initial = await page.evaluate(SNAPSHOT, CURRENT_TIDDLER);
  console.log(`  initial      state ${JSON.stringify(initial.state)} play ${initial.playVisible} stop ${initial.stopVisible}`);
  assert.notEqual(initial.state, 'playing', `the probe started in playing state: ${JSON.stringify(initial)}`);
  assert.equal(initial.playVisible, true, `the native play button is not visible: ${JSON.stringify(initial)}`);
  assert.equal(initial.stopVisible, false, `the stop button should start hidden: ${JSON.stringify(initial)}`);

  await page.evaluate((currentTitle) => {
    const frame = document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
    frame.querySelector('.speech-play-button').click();
  }, CURRENT_TIDDLER);
  await page.waitForFunction((currentTitle) => {
    const wiki = window.$tw && window.$tw.wiki;
    const frame = document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
    const stop = frame && frame.querySelector('.speech-stop-button');
    return wiki && wiki.getTiddlerText('$:/state/speech-synthesis', '') === 'playing' && stop && stop.getClientRects().length > 0;
  }, { timeout: 5000 }, CURRENT_TIDDLER).catch(() => {});

  const playing = await page.evaluate(SNAPSHOT, CURRENT_TIDDLER);
  console.log(`  playing      state ${JSON.stringify(playing.state)} play ${playing.playVisible} stop ${playing.stopVisible} glyph ${JSON.stringify(playing.playText)}`);
  assert.equal(playing.state, 'playing', `clicking play did not set the playing state: ${JSON.stringify(playing)}`);
  assert.equal(playing.stopVisible, true, `the stop button is not visible while playing: ${JSON.stringify(playing)}`);
  assert.equal(playing.stopCount, 1, `expected one stop button, found ${playing.stopCount}: ${JSON.stringify(playing)}`);
  assert.equal(playing.nestedButtons, 0, `the play button contains a nested button: ${JSON.stringify(playing)}`);
  assert.ok(playing.spoken > 0, `the speech action did not call speechSynthesis.speak: ${JSON.stringify(playing)}`);

  await page.evaluate((currentTitle) => {
    const frame = document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
    frame.querySelector('.speech-stop-button').click();
  }, CURRENT_TIDDLER);
  await page.waitForFunction((currentTitle) => {
    const wiki = window.$tw && window.$tw.wiki;
    const frame = document.querySelector(`.tc-story-river .tc-tiddler-frame[data-tiddler-title="${currentTitle}"]`);
    const stop = frame && frame.querySelector('.speech-stop-button');
    return wiki && wiki.getTiddlerText('$:/state/speech-synthesis', '') === 'stopped' && stop && stop.getClientRects().length === 0;
  }, { timeout: 5000 }, CURRENT_TIDDLER).catch(() => {});

  const stopped = await page.evaluate(SNAPSHOT, CURRENT_TIDDLER);
  console.log(`  stopped      state ${JSON.stringify(stopped.state)} play ${stopped.playVisible} stop ${stopped.stopVisible} glyph ${JSON.stringify(stopped.playText)}`);
  assert.equal(stopped.state, 'stopped', `clicking stop did not set the stopped state: ${JSON.stringify(stopped)}`);
  assert.equal(stopped.stopVisible, false, `the stop button is still visible after stopping: ${JSON.stringify(stopped)}`);
  assert.equal(stopped.playVisible, true, `the play button disappeared after stopping: ${JSON.stringify(stopped)}`);
  assert.ok(stopped.cancelled > 0, `clicking stop did not call speechSynthesis.cancel: ${JSON.stringify(stopped)}`);

  assert.deepEqual(pageErrors, [], 'the artifact threw while the speech controls were used');
  await context.close();
  console.log(`PASS: the native speech pill buttons change state and show the stop button (${path.relative(repoRoot, artifact)})`);
} catch (error) {
  failure = error;
  console.error(`\nFAIL: ${error.message}`);
} finally {
  await browser.close();
}
if (failure) process.exit(1);
